import { basename, join } from "node:path";
import { Effect } from "effect";
import { configPath, currentFolder, type Config } from "./config.ts";
import { checkDomainName, domainNamePart, L, Refused } from "./fleet.ts";
import * as hc from "./herdr.ts";
import { clearStale, stalePid, verifiedWatcherPid, watcherAlive } from "./watch-lock.ts";
import { questionOf, type Item } from "./backlog-store/schema.ts";
import {
  eventSummary,
  type SeenDelegate,
  type SeenPr,
  type WatchEvent,
  type WatchRole,
} from "./watch.ts";
import { MANAGER_DOMAIN } from "./wiki.ts";
import { environment, envVar, homeOf } from "./cli-runtime.ts";

/**
 * One watcher event as displayed in the terminal's append-only log.
 */
export type WatchLogEntry = {
  at: number;
  event: WatchEvent;
  delivery: string;
};

/**
 * Data displayed by the read-only live watcher view.
 */
export type WatchView = {
  domain: string;
  owner: string;
  ownerState: "live" | "unknown" | "gone";
  pid: number;
  started: number;
  intervalMs: number;
  forgeIntervalMs: number;
  lastTick: number | undefined;
  nextForge: number;
  nextDue: number;
  outboxDepth: number;
  lastDelivery: string;
  delegates: Readonly<Record<string, SeenDelegate>>;
  repos: readonly string[];
  prs: Readonly<Record<string, SeenPr>>;
  items: readonly Item[];
  log: readonly WatchLogEntry[];
  /** A manager watcher's coordinator fleet, one entry each; absent for a coordinator's. */
  fleet?: readonly string[];
};

/** A watcher-domain label that is deliberately separate from the delegate fleet label. */
export const WATCHER_DOMAIN_LABEL = "coordinate.watch-domain";

/**
 * What a coordinator can observe about its domain watcher. `stale` is a watcher that marked itself
 * stale when its installed CLI changed: it has exited or is exiting, whatever its pid or terminal.
 */
export type WatcherInfo = {
  state: "running" | "starting" | "stale" | "missing" | "unavailable";
  terminal: string | undefined;
  pid: number | undefined;
  detail: string | undefined;
};

/**
 * Render watcher state for status and lifecycle command output.
 * @param info Observed watcher state.
 * @returns A concise status line.
 */
export const watcherInfoLine = (info: WatcherInfo): string => {
  if (info.state === "running")
    return `watcher running (${info.terminal ? `${info.terminal}, ` : ""}pid ${info.pid})`;
  if (info.state === "starting") return `watcher starting (${info.terminal})`;
  if (info.state === "stale")
    return `watcher stale (${[info.terminal, info.pid === undefined ? undefined : `pid ${info.pid}`].filter((part) => part !== undefined).join(", ")}): installed coordinate CLI changed; run coordinate watch --arm to restart it`;
  if (info.state === "unavailable")
    return `watcher unavailable: ${info.detail ?? "Herdr could not launch it"}; use the Watch fallback in coordinate/SKILL.md`;
  return "no watcher running";
};

const pad2 = (part: number): string => String(part).padStart(2, "0");

const time = (value: number | undefined): string => {
  if (value === undefined) return "not yet";
  const date = new Date(value);
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
};

const startedTime = (value: number): string => {
  const date = new Date(value);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${time(value)}`;
};

const repoName = (repo: string): string => basename(repo) || repo;

const interval = (value: number): string => `${Math.round(value / 1000)}s`;

/**
 * Format watcher data as a header, status line and event log.
 * @param view Current watcher snapshot.
 * @returns Display lines in screen order.
 */
export const watchViewLines = (view: WatchView): string[] => {
  const delegates = Object.entries(view.delegates).map(
    ([address, delegate]) => `${delegate.name} [${delegate.status ?? "unknown"}] (${address})`,
  );
  const prs = Object.entries(view.prs).map(
    ([key, pr]) => `${key} ${pr.state}/${pr.checks}/${pr.review}`,
  );
  const due = view.items
    .filter((item) => item.due !== null && item.status !== "done" && item.status !== "dismissed")
    .toSorted((a, b) => (a.due ?? "").localeCompare(b.due ?? ""))
    .map((item) => `${item.due} ${item.id} ${item.title}`);
  const asks = view.items
    .filter((item) => item.status === "waiting-user" && item.ask !== null)
    .map(
      (item) => `${item.id} ${item.title}: ${item.ask ? questionOf(item.ask) : "question pending"}`,
    );
  const lines = [
    `coordinate watch: ${view.domain}`,
    `owner: ${view.owner} (${view.ownerState}) | pid ${view.pid} | started ${startedTime(view.started)}`,
    `poll: delegates/backlog ${interval(view.intervalMs)} | forge/PRs ${interval(view.forgeIntervalMs)}`,
    `live delegates (${delegates.length}): ${delegates.join(", ") || "none"}`,
    // A manager owns no repos; its watcher shows the coordinator fleet in that row instead.
    view.fleet === undefined
      ? `owned repos (${view.repos.length}): ${view.repos.map(repoName).join(", ") || "none"}`
      : `coordinators (${view.fleet.length}): ${view.fleet.join(", ") || "none"}`,
    `PRs (${prs.length}): ${prs.join(", ") || "none"}`,
    `due dates (${due.length}): ${due.join(", ") || "none"}`,
    `asks waiting on user (${asks.length}): ${asks.join(", ") || "none"}`,
    `last tick ${time(view.lastTick)} | next forge ${time(view.nextForge)} | next due ${time(view.nextDue)} | outbox ${view.outboxDepth} | delivery ${view.lastDelivery}`,
    "events (newest at bottom):",
    ...view.log.map(
      (entry) =>
        `${time(entry.at)} ${eventSummary(entry.event)} [e${entry.event.id}] | ${entry.delivery}`,
    ),
  ];
  return lines;
};

const terminalRows = (rows: number): number => Math.max(11, rows);

const clipped = (line: string, columns: number): string => [...line].slice(0, columns).join("");

const headerOutput = (
  lines: readonly string[],
  rows: number,
  columns: number,
  logCount: number,
): string => {
  const logRows = Math.max(1, rows - 10);
  const cursorRow = logCount >= logRows ? rows : 11 + logCount;
  return `\u001b[r\u001b[1;1H${lines
    .slice(0, 10)
    .map((line) => `\u001b[2K${clipped(line, columns)}\r\n`)
    .join("")}\u001b[11;${rows}r\u001b[${cursorRow};1H`;
};

const eventLine = (entry: WatchLogEntry): string =>
  `${time(entry.at)} ${eventSummary(entry.event)} [e${entry.event.id}] | ${entry.delivery}`;

const appendLogOutput = (
  entries: readonly WatchLogEntry[],
  existingCount: number,
  rows: number,
  columns: number,
): string => {
  const logRows = Math.max(1, rows - 10);
  let count = existingCount;
  let output = "";
  for (const entry of entries) {
    if (count >= logRows) output += "\r\n";
    output += clipped(eventLine(entry), columns);
    count += 1;
    if (count < logRows) output += "\r\n";
  }
  return output;
};

/**
 * Render the initial live view with a fixed header and a scrolling event region.
 * @param view Current watcher snapshot.
 * @param options Terminal color and dimensions.
 * @returns Text for the terminal.
 */
export const renderWatchView = (
  view: WatchView,
  options: { ansi: boolean; columns: number; rows: number },
): string => {
  const lines = watchViewLines(view);
  if (!options.ansi) return `${lines.join("\n")}\n`;
  const rows = terminalRows(options.rows);
  const entries = view.log.slice(-Math.max(1, rows - 10));
  const output = `${headerOutput(lines, rows, options.columns, 0)}${appendLogOutput(entries, 0, rows, options.columns)}`;
  return `\u001b[2J${output}`;
};

/**
 * Create a renderer that appends plain status and new event lines, or redraws an ANSI view.
 * @param write Output sink.
 * @param options Terminal color and dimensions.
 * @returns A writer for successive watcher snapshots.
 */
export const createWatchViewWriter = (
  write: (output: string) => void,
  options: { ansi: boolean; columns: number; rows: number },
): ((view: WatchView) => void) => {
  let rendered = false;
  let lastLogEntry: WatchLogEntry | undefined;
  return (view) => {
    const lines = watchViewLines(view);
    if (options.ansi && !rendered) {
      write(renderWatchView(view, options));
    } else if (options.ansi) {
      const rows = terminalRows(options.rows);
      const previousLogIndex = lastLogEntry === undefined ? -1 : view.log.indexOf(lastLogEntry);
      const existingCount = Math.max(0, previousLogIndex + 1);
      const newEntries = previousLogIndex < 0 ? view.log : view.log.slice(previousLogIndex + 1);
      write(
        `${headerOutput(lines, rows, options.columns, existingCount)}${appendLogOutput(newEntries, existingCount, rows, options.columns)}`,
      );
    } else if (!rendered) {
      write(`${lines.join("\n")}\n`);
    } else {
      const previousLogIndex = lastLogEntry === undefined ? -1 : view.log.indexOf(lastLogEntry);
      const newLogLines = lines.slice(10 + previousLogIndex + 1);
      const status = [lines[1], ...lines.slice(3, 9)].join(" | ");
      write(`${status}\n${newLogLines.length > 0 ? `${newLogLines.join("\n")}\n` : ""}`);
    }
    rendered = true;
    lastLogEntry = view.log.at(-1);
  };
};

/**
 * Whether the domain's watcher marked itself stale: the marker names the lock's live pid, or, with no
 * live pid, a watcher terminal lingers after its stale exit. A launch clears the marker, so a
 * terminal still live beside one is the watcher that wrote it.
 * @param config Coordinate config.
 * @param domain Domain.
 * @param pid The live watcher pid, if any.
 * @param terminal The live watcher terminal, if any.
 * @returns True when stale.
 */
const watcherStale = Effect.fn("watcherStale")(function* (
  config: Config,
  domain: string,
  pid: number | undefined,
  terminal: string | undefined,
) {
  const marked = yield* stalePid(config.stateDir, domain);
  if (marked === undefined) return false;
  return pid === undefined ? terminal !== undefined : marked === pid;
});

/**
 * Find the live watcher terminal and verify its process lock.
 * @param config Coordinate config.
 * @param domain Domain.
 * @returns Terminal, process and startup state.
 */
export const watcherInfo = Effect.fn("watcherInfo")(function* (config: Config, domain: string) {
  const terminals = yield* hc.list([`${WATCHER_DOMAIN_LABEL}=${domain}`]);
  const terminal = terminals.find((candidate) => candidate.live);
  const pid = yield* watcherAlive(config.stateDir, domain);
  if (yield* watcherStale(config, domain, pid, terminal?.address))
    return {
      state: "stale",
      terminal: terminal?.address,
      pid,
      detail: undefined,
    } satisfies WatcherInfo;
  if (pid !== undefined)
    return {
      state: "running",
      terminal: terminal?.address,
      pid,
      detail: undefined,
    } satisfies WatcherInfo;
  if (terminal !== undefined)
    return {
      state: "starting",
      terminal: terminal.address,
      pid: undefined,
      detail: undefined,
    } satisfies WatcherInfo;
  return {
    state: "missing",
    terminal: undefined,
    pid: undefined,
    detail: undefined,
  } satisfies WatcherInfo;
});

/** Verify that a live watcher is this coordinator's child, not merely a domain PID. */
export const ownedWatcherInfo = Effect.fn("ownedWatcherInfo")(function* (
  config: Config,
  domain: string,
  owner: string,
) {
  const live = (yield* hc.list([`${WATCHER_DOMAIN_LABEL}=${domain}`])).filter((t) => t.live);
  const terminal = live[0];
  if (live.length > 1 || (terminal !== undefined && terminal.parent !== owner))
    return yield* new Refused({
      message: `watcher conflict for ${domain}: ${live.map((t) => `${t.address} (parent ${t.parent ?? "unknown"})`).join(", ")}; expected a child of ${owner}. Use coordinate takeover ${domain} for an explicit handoff`,
    });
  const pid = yield* verifiedWatcherPid(config.stateDir, domain);
  if (pid !== undefined) {
    const child = terminal === undefined ? undefined : yield* hc.get(terminal.address);
    if (
      !child?.live ||
      child.parent !== owner ||
      child.labels[WATCHER_DOMAIN_LABEL] !== domain ||
      (child.pid !== pid && child.foregroundPid !== pid)
    )
      return yield* new Refused({
        message: `cannot verify watcher pid ${pid} for ${domain} belongs to ${owner}; inspect the watcher before retrying`,
      });
  }
  const stale = yield* watcherStale(config, domain, pid, terminal?.address);
  return {
    state: stale
      ? "stale"
      : pid !== undefined
        ? "running"
        : terminal !== undefined
          ? "starting"
          : "missing",
    terminal: terminal?.address,
    pid,
    detail: undefined,
  } satisfies WatcherInfo;
});

/** Wait for the owner-verified watcher to exit before allowing another launch. */
export const awaitWatcherExit = Effect.fn("awaitWatcherExit")(function* (
  config: Config,
  domain: string,
  owner: string,
) {
  return yield* Effect.gen(function* () {
    for (;;) {
      const live = (yield* hc.list([`${WATCHER_DOMAIN_LABEL}=${domain}`])).filter((t) => t.live);
      if (live.some((t) => t.parent !== owner))
        return yield* new Refused({
          message: `a foreign watcher appeared while stopping the watcher for ${domain}`,
        });
      if (live.length === 0 && (yield* verifiedWatcherPid(config.stateDir, domain)) === undefined)
        return;
      yield* Effect.sleep("250 millis");
    }
  }).pipe(
    Effect.timeoutOrElse({
      duration: "10 seconds",
      orElse: () =>
        Effect.fail(
          new Refused({ message: `watcher for ${domain} did not stop within 10 seconds` }),
        ),
    }),
  );
});

/**
 * The role a domain's watcher runs with.
 * @param domain Domain.
 * @returns `manager` for the manager domain, else `coordinator`.
 */
export const watcherRole = (domain: string): WatchRole =>
  domain === MANAGER_DOMAIN ? "manager" : "coordinator";

const watcherName = (domain: string): string => `watch-${domainNamePart(domain, 26, 14)}`;

/**
 * Ensure the domain has one long-lived child terminal delivering watcher events to its coordinator.
 * Its role follows the domain: the manager domain's watcher also watches the coordinator fleet.
 * @param config Coordinate config.
 * @param domain Domain to watch.
 * @param owner Coordinator terminal address, passed explicitly to the child.
 * @param replace Stop existing watcher terminals and replace the process holding the watch lock.
 * @param envOverride Environment: a set `COORDINATE_CONFIG` is passed on, since Herdr starts the watcher's
 * terminal with its own environment, and a watcher reading another config would watch other state.
 * @returns The resulting watcher state.
 */
export const armWatcher = Effect.fn("armWatcher")(function* (
  config: Config,
  domain: string,
  owner: string,
  replace = false,
  envOverride?: Record<string, string | undefined>,
) {
  const env = envOverride ?? (yield* environment);
  yield* checkDomainName(domain);
  const coordinator = yield* hc.get(owner);
  if (
    !coordinator?.live ||
    coordinator.labels[L.role] !== "coordinator" ||
    coordinator.labels[L.domain] !== domain
  )
    return yield* new Refused({
      message: `owner ${owner} is not a live coordinator for ${domain}`,
    });

  const info = yield* ownedWatcherInfo(config, domain, owner);
  // A stale watcher has exited or is exiting, so it is replaced like --replace would.
  if (!replace && info.state !== "missing" && info.state !== "stale") return info;

  if ((replace || info.state === "stale") && info.terminal !== undefined) {
    yield* hc.end(info.terminal);
    yield* awaitWatcherExit(config, domain, owner);
  }

  const envPath = env.COORDINATE_CONFIG
    ? Bun.which("env", { PATH: env.PATH ?? (yield* envVar("PATH")) ?? "" })
    : undefined;
  if (env.COORDINATE_CONFIG && envPath === null)
    return {
      state: "unavailable",
      terminal: undefined,
      pid: undefined,
      detail: "could not find env in PATH to pass COORDINATE_CONFIG to the watcher",
    } satisfies WatcherInfo;

  const argv = [
    ...(env.COORDINATE_CONFIG ? [envPath!, `COORDINATE_CONFIG=${configPath(env)}`] : []),
    process.execPath,
    join(import.meta.dirname, "..", "coordinate.ts"),
    "watch",
    "--deliver",
    "--domain",
    domain,
    "--owner",
    owner,
    "--role",
    watcherRole(domain),
  ];
  yield* clearStale(config.stateDir, domain);
  const launched = yield* hc
    .run({
      name: watcherName(domain),
      // A removed current folder cannot host the watcher terminal; home always exists.
      cwd: coordinator.cwd || currentFolder() || homeOf(env),
      labels: { [WATCHER_DOMAIN_LABEL]: domain, [L.role]: "watcher" },
      parent: owner,
      outliveParent: false,
      notifyParent: true,
      argv,
      machine: undefined,
    })
    .pipe(
      Effect.map((address) => ({ address, detail: undefined as string | undefined })),
      Effect.catchTag("HerdrError", (error) =>
        Effect.succeed({ address: undefined, detail: error.message }),
      ),
    );
  if (launched.address === undefined)
    return {
      state: "unavailable",
      terminal: undefined,
      pid: undefined,
      detail: launched.detail ?? "Herdr could not launch the watcher terminal",
    } satisfies WatcherInfo;

  return {
    state: "starting",
    terminal: launched.address,
    pid: undefined,
    detail: undefined,
  } satisfies WatcherInfo;
});

/**
 * Stop this coordinator's verified watcher terminal, never another coordinator's watcher.
 * @param config Coordinate config.
 * @param domain Domain.
 * @param owner Coordinator terminal address.
 * @returns A line describing what stopped.
 */
export const stopWatcher = Effect.fn("stopWatcher")(function* (
  config: Config,
  domain: string,
  owner: string,
) {
  yield* checkDomainName(domain);
  const coordinator = yield* hc.get(owner);
  if (
    !coordinator?.live ||
    coordinator.labels[L.role] !== "coordinator" ||
    coordinator.labels[L.domain] !== domain
  )
    return yield* new Refused({
      message: `owner ${owner} is not a live coordinator for ${domain}`,
    });
  const info = yield* ownedWatcherInfo(config, domain, owner);
  if (info.terminal === undefined) return ["no watcher running"];
  yield* hc.end(info.terminal);
  yield* awaitWatcherExit(config, domain, owner);
  return [`stopped watcher ${info.terminal}`];
});
