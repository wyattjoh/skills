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
/** What gh prints when the account is not enrolled in the preview. */
const REFUSED = /event subscriptions are in preview and not enabled for this account/i;
/** Output of a gh that predates `gh event listen` (or lacks a flag), or no gh at all. */
const UNSUPPORTED =
  /unknown (command|flag|shorthand flag)|executable file not found|command not found/i;
/** The stream dropped and gh is reconnecting by itself: the attach line follows when it is back. */
const DETACHED = /event stream (ended|closed|failed)[^\n]*reconnecting/i;
/** gh could not create the subscription: the request was rejected or the account's limit is reached. */
const LIMITED = /request rejected|subscription limit/i;
/** A listener that stayed attached this long was healthy: a later drop restarts its backoff. */
const STABLE_MS = 60_000;
/** How long a PR whose subscription was rejected is left to poll before listening is tried again. */
const LIMITED_RETRY_MS = 60 * 60_000;
/** The exit code a spawn failure reports (the shell convention for command not found). */
const EXIT_UNSTARTED = 127;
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
    child = Bun.spawn([...argv], {
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      // Its own process group, so a stop reaches gh's descendants too, as Proc's does.
      detached: process.platform !== "win32",
    });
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
        if (process.platform === "win32") child.kill();
        else process.kill(-child.pid, "SIGTERM");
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
  /** When the listener last attached, while it is attached. */
  attachedAt: number | undefined;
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
        if (stream === "stdout") return markDue(id);
        if (ATTACHED.test(text)) {
          entry.connected = true;
          entry.attachedAt = options.now();
          markDue(id);
          publish();
          return;
        }
        if (DETACHED.test(text)) {
          entry.connected = false;
          entry.attachedAt = undefined;
          markDue(id);
          publish();
          return;
        }
        entry.stderr = [...entry.stderr, text].slice(-5);
      },
      onExit: (code) => {
        if (ended) return;
        ended = true;
        if (entries.get(id) !== entry) return;
        entry.child = undefined;
        entry.connected = false;
        const now = options.now();
        const stable = entry.attachedAt !== undefined && now - entry.attachedAt >= STABLE_MS;
        entry.attachedAt = undefined;
        const tail = entry.stderr.join(" ");
        const refusal =
          code === EXIT_AUTH
            ? "gh event listen: authentication failed (exit 4)"
            : REFUSED.test(tail)
              ? tail.slice(0, 200)
              : code === EXIT_UNSTARTED || UNSUPPORTED.test(tail)
                ? "gh event listen is unavailable: " + (tail.slice(0, 160) || "gh did not start")
                : undefined;
        if (refusal !== undefined) {
          disable(refusal);
          publish();
          return;
        }
        if (LIMITED.test(tail)) {
          entry.retryAt = now + LIMITED_RETRY_MS;
          markDue(id);
          publish();
          return;
        }
        entry.failures = (stable ? 0 : entry.failures) + 1;
        entry.retryAt = now + Math.min(RESTART_BASE_MS * 2 ** (entry.failures - 1), RESTART_MAX_MS);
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
          attachedAt: undefined,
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
 * The subscription ids a live watcher holds a healthy listener for. A missing or unreadable file,
 * a dead writer, and a writer that is not the domain's watcher (its lock holder) read as none.
 * Read-only: no lock is taken.
 * @param path The status file.
 * @param holder The pid holding the domain's watcher lock, when there is one.
 * @returns The ids.
 */
export const readListeningIds = (path: string, holder: number | undefined): string[] => {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<ListenStatus>;
    if (typeof parsed.pid !== "number" || parsed.pid !== holder || !alive(parsed.pid)) return [];
    return Array.isArray(parsed.listening)
      ? parsed.listening.filter((id): id is string => typeof id === "string")
      : [];
  } catch {
    return [];
  }
};
