import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Context } from "effect";
import { dormant } from "./pr-batch.ts";
import { parsePrRef } from "./pr-activity.ts";

/** The event types a PR listener subscribes to. Only their arrival matters: the batch read supplies the details. */
export const LISTEN_EVENT_TYPES = [
  "com.github.pull_request.review.submitted.v1",
  "com.github.pull_request.state.changed.v1",
  "com.github.pull_request.head.changed.v1",
  "com.github.pull_request.merge_conflict.v1",
  "com.github.pull_request.check_suite.status.changed.v1",
] as const;

/** `gh` prints this to stderr each time the event stream is (re)attached. */
const ATTACHED = /listening for events/i;
/** What a refusal of the preview looks like: the account is not enrolled, or the token cannot use it. */
const REFUSED = /\b403\b|not[ _]enabled|preview|enrol/i;
/** The exit code `gh` uses for an authentication failure. */
const EXIT_AUTH = 4;

/** Where listener restarts back off, in milliseconds. */
const RESTART_BASE_MS = 5_000;
const RESTART_MAX_MS = 5 * 60_000;

/** What a spawned listener reports back. */
export type ListenHandlers = {
  /** One line the child printed. Events arrive on stdout, status messages on stderr. */
  onLine: (stream: "stdout" | "stderr", line: string) => void;
  /** The child ended (or never started: code 127). Called once, after its last line. */
  onExit: (code: number) => void;
};

/** A running listener child. */
export type ListenChild = { kill: () => void };

/** Starts one listener child with an explicit environment; injectable so tests run no `gh`. */
export type ListenSpawn = (
  argv: readonly string[],
  env: Record<string, string>,
  handlers: ListenHandlers,
) => ListenChild;

/**
 * The service that starts listener children. It defaults to none, so a test or a caller that
 * provides nothing never starts `gh`; the CLI's real layer provides {@link realListenSpawn}.
 */
export const ListenSpawnService = Context.Reference<ListenSpawn | undefined>(
  "coordinate/ListenSpawn",
  { defaultValue: () => undefined },
);

/**
 * The argv that listens to one pull request until stopped.
 * @param url The PR's web URL.
 * @returns The argv.
 */
export const listenArgv = (url: string): string[] => [
  "gh",
  "event",
  "listen",
  "--resource",
  url,
  "--event",
  LISTEN_EVENT_TYPES.join(","),
  "--follow",
];

const pump = async (
  stream: ReadableStream<Uint8Array> | null | undefined,
  onLine: (line: string) => void,
): Promise<void> => {
  if (stream === null || stream === undefined) return;
  const decoder = new TextDecoder();
  let pending = "";
  try {
    for await (const chunk of stream) {
      pending += decoder.decode(chunk, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) onLine(line.replace(/\r$/, ""));
    }
  } catch {
    // A closed pipe ends the stream; the exit code tells the rest.
  }
  if (pending !== "") onLine(pending);
};

/** The real spawn: one `gh` process per PR, both pipes read line by line. */
export const realListenSpawn: ListenSpawn = (argv, env, handlers) => {
  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = Bun.spawn([...argv], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  } catch (cause) {
    queueMicrotask(() => {
      handlers.onLine("stderr", cause instanceof Error ? cause.message : String(cause));
      handlers.onExit(127);
    });
    return { kill: () => undefined };
  }
  const reads = Promise.all([
    pump(child.stdout as ReadableStream<Uint8Array>, (line) => handlers.onLine("stdout", line)),
    pump(child.stderr as ReadableStream<Uint8Array>, (line) => handlers.onLine("stderr", line)),
  ]);
  void Promise.all([child.exited, reads]).then(([code]) => handlers.onExit(code));
  return {
    kill: () => {
      try {
        child.kill();
      } catch {
        // Already gone.
      }
    },
  };
};

/** One PR to listen to. */
export type ListenTarget = { id: string; url: string };

/** Whether the watcher holds listeners, and for which subscriptions. */
export type ListenStatus = {
  /** `listening`: some PR has a healthy listener; `polling`: none yet; `disabled`: listening was refused for the run. */
  mode: "listening" | "polling" | "disabled";
  /** Why listening is disabled. */
  reason?: string;
  /** The subscription ids with a healthy listener. */
  listening: string[];
  /** The watcher that wrote this, so a reader can tell a dead watcher's file from a live one's. */
  pid: number;
};

/**
 * The subscriptions worth a listener: open PRs on github.com (the one host the feature serves)
 * that are not on the hourly idle cap. A manual subscription is never stale, so it counts. Merged
 * and closed PRs are not polled and get no listener.
 * @param subscriptions The domain's subscriptions.
 * @param cursors The watcher's cursors by subscription id.
 * @param staleIds Subscriptions on the hourly idle cap ({@link staleSubscriptionIds}).
 * @returns Targets in id order, one per distinct PR.
 */
export const listenTargets = (
  subscriptions: readonly {
    id: string;
    pr: string;
    baseline: { status: { state: string } };
  }[],
  cursors: Readonly<
    Record<string, { status: { state: string }; error: string | undefined } | undefined>
  >,
  staleIds: ReadonlySet<string>,
): ListenTarget[] => {
  const byUrl = new Map<string, ListenTarget>();
  for (const { id, pr, baseline } of subscriptions.toSorted((a, b) => a.id.localeCompare(b.id))) {
    const ref = parsePrRef(pr);
    if (ref === undefined || ref.host !== "github.com" || staleIds.has(id)) continue;
    if (dormant(cursors[id]?.status ?? baseline.status, cursors[id]?.error)) continue;
    const url = `https://${ref.host}/${ref.slug}/pull/${ref.number}`;
    if (!byUrl.has(url.toLowerCase())) byUrl.set(url.toLowerCase(), { id, url });
  }
  return [...byUrl.values()];
};

type Entry = {
  url: string;
  child: ListenChild | undefined;
  connected: boolean;
  failures: number;
  retryAt: number;
  stderr: string[];
};

/** What {@link createPrListener} needs. */
export type ListenerOptions = {
  /** Starts a child; undefined means listening is unavailable, so every PR polls. */
  spawn: ListenSpawn | undefined;
  /** The environment each child runs with. */
  env: Record<string, string>;
  /** The opt-out switch (`pr_listen`). */
  enabled: boolean;
  /** At most this many children run (`pr_listen_max`); the rest of the PRs poll. */
  max: number;
  now: () => number;
  /** Called when an event or a reconnect marks a PR due, so the watcher can wake early. */
  onWake?: () => void;
  /** Called whenever the status changes, to record it for `pr list --json`. */
  publish?: (status: ListenStatus) => void;
};

/**
 * The supervisor of PR listeners: one `gh event listen --follow` child per target PR, started and
 * stopped as the target set changes. An event line, and every (re)attach, marks that PR due; the
 * watcher's normal batch read then fetches it. A PR is healthy while its child is attached. A
 * child that exits restarts with backoff and its PR polls normally meanwhile; an authentication
 * failure or a refusal of the preview disables listening for the run.
 * @param options Seams and settings.
 * @returns The supervisor.
 */
export const createPrListener = (options: ListenerOptions) => {
  const entries = new Map<string, Entry>();
  const due = new Set<string>();
  let disabled: string | undefined;
  let notice: string | undefined;
  let published: string | undefined;

  const active = () => options.enabled && options.spawn !== undefined && disabled === undefined;

  const status = (): ListenStatus => {
    const listening = [...entries]
      .filter(([, entry]) => entry.connected)
      .map(([id]) => id)
      .toSorted();
    return {
      mode: disabled !== undefined ? "disabled" : listening.length > 0 ? "listening" : "polling",
      ...(disabled === undefined ? {} : { reason: disabled }),
      listening,
      pid: process.pid,
    };
  };

  const publish = () => {
    if (options.publish === undefined) return;
    const next = status();
    const key = JSON.stringify(next);
    if (key === published) return;
    published = key;
    options.publish(next);
  };

  const markDue = (id: string) => {
    due.add(id);
    options.onWake?.();
  };

  const stopEntry = (entry: Entry) => {
    const child = entry.child;
    entry.child = undefined;
    entry.connected = false;
    child?.kill();
  };

  const disable = (reason: string) => {
    if (disabled !== undefined) return;
    disabled = reason;
    notice = `pr listen disabled for this run (${reason}); PRs are polled`;
    for (const [id, entry] of entries) {
      stopEntry(entry);
      markDue(id);
    }
    entries.clear();
  };

  const start = (id: string, entry: Entry) => {
    const spawn = options.spawn;
    if (spawn === undefined) return;
    entry.stderr = [];
    let ended = false;
    const handlers: ListenHandlers = {
      onLine: (stream, line) => {
        if (ended || entries.get(id) !== entry) return;
        const text = line.trim();
        if (text === "") return;
        if (ATTACHED.test(text)) {
          entry.connected = true;
          entry.failures = 0;
          markDue(id);
          publish();
          return;
        }
        if (stream === "stdout") return markDue(id);
        entry.stderr = [...entry.stderr, text].slice(-5);
      },
      onExit: (code) => {
        if (ended) return;
        ended = true;
        if (entries.get(id) !== entry) return;
        entry.child = undefined;
        entry.connected = false;
        const tail = entry.stderr.join(" ");
        if (code === EXIT_AUTH || REFUSED.test(tail)) {
          disable(
            code === EXIT_AUTH
              ? "gh event listen: authentication failed (exit 4)"
              : tail.slice(0, 200),
          );
          publish();
          return;
        }
        entry.failures += 1;
        entry.retryAt =
          options.now() + Math.min(RESTART_BASE_MS * 2 ** (entry.failures - 1), RESTART_MAX_MS);
        markDue(id);
        publish();
      },
    };
    const child = spawn(listenArgv(entry.url), options.env, handlers);
    if (!ended) entry.child = child;
  };

  return {
    /**
     * Reconcile the running children with the wanted PRs: stop those that left, start new ones up
     * to the cap (those already running keep their place), and restart failed ones once their
     * backoff passes.
     * @param targets The PRs worth a listener, in priority order.
     */
    sync: (targets: readonly ListenTarget[]) => {
      if (!active()) {
        for (const entry of entries.values()) stopEntry(entry);
        entries.clear();
        publish();
        return;
      }
      const wanted = new Map(targets.map((target) => [target.id, target]));
      for (const [id, entry] of entries)
        if (wanted.get(id)?.url !== entry.url) {
          stopEntry(entry);
          entries.delete(id);
          markDue(id);
        }
      const room = Math.max(0, options.max) - entries.size;
      for (const target of targets.filter(({ id }) => !entries.has(id)).slice(0, room))
        entries.set(target.id, {
          url: target.url,
          child: undefined,
          connected: false,
          failures: 0,
          retryAt: Number.NEGATIVE_INFINITY,
          stderr: [],
        });
      const now = options.now();
      for (const [id, entry] of entries)
        if (entry.child === undefined && entry.retryAt <= now) start(id, entry);
      publish();
    },
    /** The subscriptions marked due by an event, a (re)attach or a lost listener since the last call. */
    takeDue: (): string[] => {
      const ids = [...due];
      due.clear();
      return ids;
    },
    /** Whether this subscription has an attached listener, so its pending checks need no fast poll. */
    healthy: (id: string): boolean => entries.get(id)?.connected === true,
    status,
    /** One line to tell the operator about, once: why listening was disabled. */
    takeNotice: (): string | undefined => {
      const text = notice;
      notice = undefined;
      return text;
    },
    /** Kill every child; the watcher calls it on exit. */
    stop: () => {
      for (const entry of entries.values()) stopEntry(entry);
      entries.clear();
    },
  };
};

/**
 * Where a watcher records its listener status for `pr list --json`.
 * @param stateDir State dir.
 * @param domain Domain.
 * @returns Path.
 */
export const listenStatusPath = (stateDir: string, domain: string): string =>
  join(stateDir, "watch", `${domain}.listen.json`);

/** Record a watcher's listener status. A write failure is ignored: the status is observational. */
export const writeListenStatus = (path: string, status: ListenStatus): void => {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(status));
    renameSync(temp, path);
  } catch {
    // Observational only.
  }
};

/** Forget a watcher's listener status, as it exits. */
export const clearListenStatus = (path: string): void => {
  rmSync(path, { force: true });
};

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * The subscription ids a live watcher holds a healthy listener for. A missing, unreadable or dead
 * watcher's file reads as none. Read-only: no lock is taken.
 * @param path The status file.
 * @returns The ids.
 */
export const readListeningIds = (path: string): string[] => {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<ListenStatus>;
    if (typeof parsed.pid !== "number" || !alive(parsed.pid)) return [];
    return Array.isArray(parsed.listening)
      ? parsed.listening.filter((id): id is string => typeof id === "string")
      : [];
  } catch {
    return [];
  }
};
