import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, rename } from "node:fs/promises";
import { loadavg, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { Console, Effect, Exit, Option } from "effect";
import { inspectPlacement, placementChoice, placementLines } from "./placement.ts";
import {
  BacklogError,
  checkFileable,
  createDocument,
  itemUpdate,
  normalizeBoundary,
  readDocument,
  recordDelegate,
  recordRetro,
  refSessions,
  retroEnded,
  retroSubject,
  seedDocument,
  documentExists,
} from "./backlog-doc.ts";
import {
  abandonedLease,
  leaseLive,
  leaseRefusal,
  releaseLease,
  takeLease,
  verifiedLease,
} from "./lease.ts";
import { startOwner, withCoordinatorClaim } from "./coordinator-owner.ts";
import { stateStore } from "./state.ts";
import { keys, optionUnlessOffline } from "./state-store.ts";
import {
  filedUnder,
  idleDelegated,
  retroOf,
  updateItem,
  type ItemUpdate,
} from "./backlog-store/ops.ts";
import type { DelegateRef, ItemStatus, RetroReason } from "./backlog-store/schema.ts";
import { absolutePath, type Config } from "./config.ts";
import {
  backlogPath,
  checkDomainName,
  coordinators,
  domainNamePart,
  L,
  callerRole,
  members,
  ownCoordinator,
  readEnded,
  findTerminal,
  Refused,
  removeEnded,
  writeEnded,
  type EndedRecord,
} from "./fleet.ts";
import { excludeScratch, gitOk, gitTry, mainCheckout, real, refExists, worktrees } from "./git.ts";
import {
  agentArgv,
  CLAUDE_EFFORTS,
  type DelegateFirstMessage,
  firstMessage,
  type Harness,
  harnessOf,
  inLoginShell,
  PI_THINKING,
} from "./harness.ts";
import * as hc from "./herdr.ts";
import { coordinatorTabTitle } from "./tab-title.ts";
import {
  defaultStop,
  localHost,
  remoteHost,
  type StopOptions,
  teardownEnded,
} from "./processes.ts";
import {
  outboxPath,
  preflightRemote,
  remoteBrief,
  remoteCheckout,
  remoteFolderExists,
  remoteMainCheckout,
  remoteProc,
  remoteWorktree,
} from "./remote-launch.ts";
import { seedRemoteCommits } from "./remote-seed.ts";
import { countResume, markRetroSession, readSession } from "./sessions.ts";
import {
  armWatcher,
  stopWatcher,
  WATCHER_DOMAIN_LABEL,
  watcherInfoLine,
} from "./watch-terminal.ts";
import { writeDelegateWiki } from "./wiki.ts";
import { localSetupHost, remoteSetupHost, runWorktreeSetup } from "./worktree-setup.ts";
import { shouldTrustWorktree } from "./claude-trust.ts";
import {
  capacityItemEligible,
  enqueueCapacityWait,
  pruneCapacityWaits,
  readCapacityQueue,
  removeCapacityWait,
  withCapacityClaim,
} from "./capacity-queue.ts";
import {
  canonicalMachine,
  liveDelegateCount,
  localMachine,
  machineDelegateBudget,
  machineOfAddress,
  remoteMachineOf,
} from "./delegate-capacity.ts";
import { Proc } from "./proc.ts";
import {
  harnessPolicyStatus,
  requireRecordedHarnessEnabled,
  requireRecordedMachineEnabled,
  resolveHarnessForLaunch,
  resolveEffectiveHarnessPolicy,
  rolesText,
  validDelegateRoleName,
  resolveMachineForLaunch,
} from "./harness-policy.ts";
import { environment, envVar, terminalId } from "./cli-runtime.ts";

const loginShell = Effect.map(envVar("SHELL"), (shell): string => {
  try {
    return userInfo().shell ?? shell ?? "/bin/sh";
  } catch {
    return shell ?? "/bin/sh";
  }
});

/**
 * Make sure the domain's backlog exists, take its coordinator lease for this terminal (refused
 * while another coordinator's lease is live), then label this terminal as the domain's coordinator.
 * @param config Config.
 * @param domain Domain.
 * @param now Milliseconds since the epoch, for the lease.
 * @returns Lines to print.
 */
export const start = Effect.fn("start")(function* (
  config: Config,
  domain: string,
  now: number = Date.now(),
) {
  const env = yield* environment;
  yield* checkDomainName(domain);
  const address = env.HC_TERMINAL_ID;
  if (!address)
    return yield* new Refused({
      message: "HC_TERMINAL_ID is unset: run this inside a Herdr terminal",
    });
  yield* startOwner(config, domain, address, now);
  return yield* withCoordinatorClaim(
    config,
    domain,
    Effect.gen(function* () {
      const { machine, abandoned } = yield* startOwner(config, domain, address, now);
      const made = yield* createDocument(config, domain);
      yield* takeLease(stateStore(config.stateDir), domain, { machine, address }, now, abandoned);
      yield* hc.label(address, { [L.role]: "coordinator", [L.domain]: domain });
      const lines = [`labelled ${address}: fleet.role=coordinator fleet.domain=${domain}`];
      if (!made.created) lines.push(`backlog ${made.path}`);
      else {
        lines.push(`created backlog ${made.path}`);
        if (made.legacy)
          lines.push(`recorded legacy Markdown backlog ${made.legacy} (reference only, not read)`);
      }
      lines.push(watcherInfoLine(yield* armWatcher(config, domain, address, false)));
      lines.push(...(yield* harnessPolicyStatus(config, domain)));
      return lines;
    }),
  );
});

/**
 * Stop this coordinator without ending its delegates.
 * @param config Config.
 * @returns Lines describing stopped coordination and work left running.
 */
export const stopCoordinator = Effect.fn("stopCoordinator")(function* (config: Config) {
  const { terminal, domain } = yield* ownCoordinator();
  return yield* withCoordinatorClaim(
    config,
    domain,
    stopOwnedCoordinator(config, domain, terminal.address),
  );
});

const stopOwnedCoordinator = Effect.fn("stopOwnedCoordinator")(function* (
  config: Config,
  domain: string,
  address: string,
) {
  const machine = yield* localMachine();
  const heldBefore = yield* verifiedLease(stateStore(config.stateDir), domain);
  if (
    heldBefore !== undefined &&
    leaseLive(heldBefore, Date.now()) &&
    (heldBefore.machine !== machine || heldBefore.address !== address)
  )
    return yield* new Refused({
      message: `cannot stop ${domain}: coordinator lease belongs to ${heldBefore.machine}/${heldBefore.address}`,
    });
  const watcher = yield* stopWatcher(config, domain, address);

  const document = yield* readDocument(config, domain);
  const active = yield* members(domain, yield* refSessions(config, domain));
  const activeSessions = new Set(active.map((delegate) => delegate.session));
  const queued = yield* pruneCapacityWaits(config, domain, new Set());
  const lines = [...watcher];
  for (const entry of queued)
    lines.push(`removed queued launch for ${entry.item} on ${entry.machine}`);

  for (const item of document.backlog.items) {
    if (item.status === "done" || item.status === "dismissed" || item.status === "parked") continue;
    const working = item.delegates.some((delegate) => activeSessions.has(delegate.session));
    const status =
      item.ask !== null
        ? "waiting-user"
        : working
          ? "delegated"
          : item.status === "building" || item.status === "delegated"
            ? "open"
            : undefined;
    if (status === undefined || status === item.status) continue;
    yield* itemUpdate(config, domain, {
      id: item.id,
      status,
      outcome: undefined,
      decided: [],
      touch: [],
      untouch: [],
      due: undefined,
      ask: undefined,
      context: undefined,
      options: [],
      rec: undefined,
      why: undefined,
      answer: undefined,
      now: new Date().toISOString(),
      json: false,
    });
    lines.push(`reset ${item.id} [${item.status}] to [${status}]`);
  }

  const held = yield* releaseLease(stateStore(config.stateDir), domain, { machine, address });
  yield* hc.label(address, { [L.role]: "", [L.domain]: "" });
  if (held === undefined) lines.push(`released ${domain} coordinator lease (none was present)`);
  else if (held.machine === machine && held.address === address)
    lines.push(`released ${domain} coordinator lease`);
  else lines.push(`left coordinator lease held by ${held.machine}/${held.address}`);
  lines.push(`removed coordinator labels from ${address}`);
  if (active.length > 0)
    lines.push(
      `left delegates running, now unwatched: ${active.map((delegate) => `${delegate.name} (${delegate.address}, ${delegate.status ?? "status unknown"})`).join(", ")}`,
    );
  return lines;
});

/**
 * Options for `coordinate delegate`.
 */
export type DelegateOptions = {
  name: string;
  task: string;
  repo: string | undefined;
  seedCommits?: readonly string[];
  worktree?: string | undefined;
  cwd: string | undefined;
  base: string | undefined;
  harness: Harness | undefined;
  model: string | undefined;
  role?: string | undefined;
  effort: string | undefined;
  message: DelegateFirstMessage;
  space: boolean;
  domain: string | undefined;
  /**
   * Item to file the delegate under: required from a coordinator, refused from a delegate.
   */
  item: string | undefined;
  /**
   * `--retro`: the retro launch's subject (an item id or a delegate session id); files the
   * delegate as a new retro record instead of under an item. Only for a coordinator's retro launch.
   */
  retro?: string | undefined;
  /**
   * `--retro-reason`: why the retro runs; `manual` when omitted.
   */
  retroReason?: RetroReason | undefined;
  overBudget: boolean;
  /**
   * `--trust-setup`: run the worktree's setup commands even when its declaration differs from the
   * main checkout's.
   */
  trustSetup?: boolean;
  queueIfFull: boolean;
  retryQueued: boolean;
  /**
   * `--machine`: the Herdr machine to start the delegate on; undefined (or a name for this
   * machine) starts it here.
   */
  machine: string | undefined;
  autoPlacement?: boolean;
  requirements?: readonly string[];
};

/**
 * Wait until the agent reports a status, or its terminal ends.
 * @param address Terminal.
 * @param seconds Budget.
 * @returns True when the agent showed.
 */
const STARTUP_SCREENS: readonly [string, RegExp][] = [
  ["Claude theme picker", /choose.*(?:theme|color)|select.*(?:theme|color)/i],
  ["folder trust prompt", /trust.*(?:folder|directory)|(?:folder|directory).*trust/i],
  ["MCP server prompt", /(?:new|unknown).*mcp|trust.*mcp/i],
  ["Pi is not logged in", /no models available|not logged in/i],
];

export const startupScreen = (text: string): string | undefined =>
  STARTUP_SCREENS.find(([, pattern]) => pattern.test(text))?.[0];

const agentShowed = Effect.fn("agentShowed")(function* (address: string, seconds: number) {
  for (let elapsed = 0; elapsed < seconds; elapsed += 1) {
    const terminal = yield* hc.get(address).pipe(Effect.catch(() => Effect.succeed(undefined)));
    if (terminal === undefined || !terminal.live) return { showed: false };
    if (terminal.status === "blocked") {
      const screen = yield* hc.read(address, 40).pipe(Effect.catch(() => Effect.succeed("")));
      const detected = startupScreen(screen);
      if (detected !== undefined) return { showed: false, screen: detected };
    }
    if (terminal.status !== undefined && terminal.status !== "blocked") return { showed: true };
    yield* Effect.sleep("1 second");
  }
  return { showed: false };
});

/**
 * Start a terminal in a new unfocused space of its own: the space's placeholder shell is closed
 * and its tab renamed. Assumes no worktree, delegate labels or parent; the caller supplies them.
 * @param spec What to run and where. `parent` undefined starts it with no parent link;
 *   `recordSpace` adds `fleet.space` so `coordinate end` closes the space with the terminal;
 *   `machine` makes the space and terminal on another Herdr machine, whose login `shell` runs it.
 * @returns Address and the new space id (machine-qualified for another machine).
 */
export const launchInOwnSpace = Effect.fn("launchInOwnSpace")(function* (spec: {
  name: string;
  cwd: string;
  tabLabel: string;
  spaceName: string;
  labels: Record<string, string>;
  parent: string | undefined;
  argv: string[];
  recordSpace: boolean;
  machine: string | undefined;
  shell: string | undefined;
}) {
  const made = yield* hc.newSpace(spec.spaceName, spec.cwd, spec.machine);
  // Another machine's ids come back as `machine/id`; its own core places terminals by the bare id.
  const bare = (id: string): string =>
    spec.machine !== undefined && id.startsWith(`${spec.machine}/`)
      ? id.slice(spec.machine.length + 1)
      : id;
  const address = yield* hc
    .run({
      name: spec.name,
      cwd: spec.cwd,
      machine: spec.machine,
      labels: {
        "herdr.space": bare(made.space),
        "herdr.tab": bare(made.tab),
        ...(spec.recordSpace ? { [L.space]: made.space } : {}),
        ...spec.labels,
      },
      parent: spec.parent,
      outliveParent: true,
      notifyParent: false,
      argv: inLoginShell(spec.shell ?? (yield* loginShell), spec.argv),
    })
    .pipe(Effect.tapError(() => hc.closeSpace(made.space).pipe(Effect.ignore)));
  // The space came with a placeholder shell; close its pane so the agent has the tab to itself.
  const spaces = yield* hc.appSpaces().pipe(Effect.catch(() => Effect.succeed([])));
  const pane = spaces
    .find((space) => space.id === made.space)
    ?.tabs.flatMap((tab) => tab.terminals)
    .find((terminal) => terminal.terminal === made.terminal)?.pane;
  if (pane) yield* hc.appDo("pane.close", { pane }).pipe(Effect.ignore);
  yield* hc.end(made.terminal).pipe(Effect.ignore);
  yield* hc.appDo("tab.rename", { id: made.tab, name: spec.tabLabel }).pipe(Effect.ignore);
  return { address, space: made.space };
});

/**
 * Options for `coordinate spawn`.
 */
export type SpawnOptions = {
  domain: string;
  /**
   * Folder the new coordinator starts in.
   */
  cwd: string | undefined;
  harness: Harness | undefined;
  model: string | undefined;
  /**
   * pi `--thinking` level or Claude `--effort`.
   */
  effort: string | undefined;
  /**
   * Titles added to the domain's backlog as open items before launch.
   */
  items: readonly string[];
  /**
   * The time as an ISO string, for the seeded items.
   */
  now: string;
};

/**
 * Refuse an effort the harness does not have: a pi `--thinking` level or a Claude `--effort`.
 * @param harness Harness.
 * @param effort Effort, when given.
 */
const checkEffort = Effect.fn("checkEffort")(function* (
  harness: Harness,
  effort: string | undefined,
) {
  const efforts = harness === "pi" ? PI_THINKING : CLAUDE_EFFORTS;
  if (effort !== undefined && !efforts.has(effort))
    return yield* new Refused({
      message: `${effort} is not a ${harness} ${harness === "pi" ? "thinking level" : "effort"}: ${[...efforts].join(", ")}`,
    });
});

/**
 * A spawned coordinator's terminal name, `<domain>-coordinator`, with the domain fitted the way a
 * watcher's name fits it, so every valid domain has one.
 * @param domain Domain.
 * @returns Terminal name.
 */
const coordinatorName = (domain: string): string => `${domainNamePart(domain, 20, 11)}-coordinator`;

/**
 * The tab title a coordinator starts with, per the manager's tab-title convention.
 * @param domain Domain.
 * @returns `<Domain> · No active focus`.
 */
const idleTabTitle = (domain: string): string => coordinatorTabTitle(domain, null);

/**
 * Decide the folder a spawned coordinator starts in, before anything is written or launched:
 * `--cwd`, or else the first owned Boundary path of the domain's existing backlog.
 * @param config Config.
 * @param options Spawn options.
 * @returns An existing folder, spelled as the owned Boundary stores it.
 */
const spawnFolder = Effect.fn("spawnFolder")(function* (config: Config, options: SpawnOptions) {
  const { domain } = options;
  const passCwd = `pass --cwd <dir>: the folder the ${domain} coordinator starts in`;
  const owned =
    options.cwd === undefined
      ? yield* Effect.gen(function* () {
          if (!(yield* documentExists(config, domain)))
            return yield* new Refused({ message: `${domain} has no backlog yet; ${passCwd}` });
          const { backlog } = yield* readDocument(config, domain);
          return (
            backlog.boundary.owned[0] ??
            (yield* new Refused({
              message: `the ${domain} backlog has no owned Boundary path; ${passCwd}`,
            }))
          );
        })
      : undefined;
  // The spelling `backlog boundary add` stores (a symlink kept), so a path is not listed twice
  // and the coordinator starts in the folder its Boundary names.
  const folder = owned ?? normalizeBoundary(options.cwd ?? "", yield* environment);
  if (!existsSync(folder)) return yield* new Refused({ message: `${folder} does not exist` });
  return folder;
});

type SeedItem = { id: string; title: string };

/**
 * What spawn seeded before the launch: the backlog, the owned folder when it added one, the items
 * it added, and the `--item` titles an item not yet closed already had.
 */
type SpawnSeed = {
  path: string;
  created: boolean;
  owned: string | null;
  items: readonly SeedItem[];
  present: readonly SeedItem[];
};

/**
 * Turn a seeded backlog into the lines spawn prints before the launch.
 * @param seeded What spawn seeded.
 * @returns Lines to print.
 */
const seedLines = (seeded: SpawnSeed): string[] => [
  seeded.created ? `created backlog ${seeded.path}` : `backlog ${seeded.path}`,
  ...(seeded.owned === null ? [] : [`owned: added ${seeded.owned}`]),
  ...seeded.items.map((item) => `added ${item.id}: ${item.title}`),
  ...seeded.present.map((item) => `already present ${item.id}: ${item.title}`),
];

/**
 * Whether the new coordinator became ready: `ready` once a live watcher terminal it started is
 * found, otherwise its last observed state. `watcher` is on every outcome, null when not ready.
 */
type SpawnReadiness =
  | { status: "ready"; watcher: string }
  /**
   * `agentStatus`: the agent status Herdr last reported for the new terminal.
   */
  | { status: "working"; watcher: null; agentStatus: string | null }
  /**
   * `tab`: where the blocking dialog is.
   */
  | { status: "blocked"; watcher: null; tab: string }
  | { status: "gone"; watcher: null };

/**
 * What `coordinate spawn` started and whether it became ready.
 */
type SpawnResult = {
  name: string;
  domain: string;
  terminal: string;
  space: string;
  harness: Harness;
  session: string;
  backlog: SpawnSeed;
  /**
   * The readiness bound spawn waited within.
   */
  timeoutMs: number;
} & SpawnReadiness;

/**
 * How long and how often spawn polls for the new coordinator's watcher.
 */
type SpawnWait = {
  timeoutMs: number;
  intervalMs: number;
  sleep: (ms: number) => Effect.Effect<void>;
};

const SPAWN_WAIT: SpawnWait = {
  timeoutMs: 120_000,
  intervalMs: 2_000,
  sleep: (ms) => Effect.sleep(ms),
};

/**
 * Describe why a spawned coordinator is not ready.
 * @param result A result whose status is not `ready`.
 * @returns One line.
 */
const notReadyLine = (result: SpawnResult & { status: "working" | "blocked" | "gone" }): string => {
  const who = `${result.name} (${result.terminal})`;
  if (result.status === "gone")
    return `not ready: ${who} is gone, it ended before arming its watcher`;
  const after = `not ready after ${Math.round(result.timeoutMs / 1000)}s: ${who}`;
  if (result.status === "blocked")
    return `${after} is blocked on a dialog, which is the user's to answer in "${result.tab}" (hc read ${result.terminal}); left running`;
  return `${after} is still ${result.agentStatus ?? "starting"} with no watcher armed; left running`;
};

/**
 * Turn a spawn result into the lines spawn prints: what it seeded, the started line, then ready or
 * the last state.
 * @param result What started.
 * @returns Lines to print.
 */
export const spawnOutput = (result: SpawnResult): string[] => [
  ...seedLines(result.backlog),
  `started coordinator ${result.name} for ${result.domain} (${result.terminal}) in its own space ${result.space}, ${result.harness} session ${result.session}`,
  result.status === "ready"
    ? `ready: ${result.name} (${result.terminal}) armed watcher ${result.watcher}`
    : notReadyLine(result),
];

/**
 * Poll until a live watcher terminal for the domain is found whose parent is the new coordinator:
 * its own `coordinate start` arms it as its child, so a leftover watcher of another owner does not
 * count. Stops early when the new terminal is gone; never ends it.
 * @param domain Domain.
 * @param address The new coordinator's terminal.
 * @param wait Bound, interval and sleep.
 * @returns The readiness fields of the result.
 */
const awaitWatcher = Effect.fn("awaitWatcher")(function* (
  domain: string,
  address: string,
  wait: SpawnWait,
) {
  const attempts = Math.max(1, Math.ceil(wait.timeoutMs / wait.intervalMs));
  let last: SpawnReadiness = { status: "working", watcher: null, agentStatus: null };
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) yield* wait.sleep(wait.intervalMs);
    const watchers = yield* hc
      .list([`${WATCHER_DOMAIN_LABEL}=${domain}`])
      .pipe(Effect.catch(() => Effect.succeed([])));
    const watcher = watchers.find((candidate) => candidate.live && candidate.parent === address);
    if (watcher) return { status: "ready", watcher: watcher.address } satisfies SpawnReadiness;
    // A transient hc failure keeps the last observation; only a missing or ended terminal is gone.
    const terminal = yield* hc.get(address).pipe(
      Effect.map((got) => ({ got })),
      Effect.catch(() => Effect.succeed(undefined)),
    );
    if (terminal === undefined) continue;
    if (terminal.got === undefined || !terminal.got.live)
      return { status: "gone", watcher: null } satisfies SpawnReadiness;
    if (terminal.got.status !== "blocked") {
      last = { status: "working", watcher: null, agentStatus: terminal.got.status ?? null };
      continue;
    }
    // `hc ls` carries the terminal's space and tab; the title spawn set is the fallback.
    const listed = yield* hc.list().pipe(Effect.catch(() => Effect.succeed([])));
    const where = listed.find((candidate) => candidate.address === address)?.where;
    last = { status: "blocked", watcher: null, tab: where || idleTabTitle(domain) };
  }
  return last;
});

/**
 * Start a new coordinator for a domain in its own unfocused Herdr space, from a coordinator.
 * The domain's backlog is seeded with the folder and `--item` titles after the ownership checks,
 * then the coordinator is launched under the lifecycle claim. The new terminal has no parent, so
 * it outlives the caller, and is labelled as the domain's coordinator at launch, so a second spawn
 * for the domain is refused even before the first has started. After launch it waits, bounded, for
 * the new coordinator to arm the domain's watcher, and leaves the terminal running either way.
 * @param config Config.
 * @param options Spawn options.
 * @param wait Readiness bound, poll interval and sleep, injectable for tests.
 * @returns What started and whether it became ready.
 */
export const spawn = Effect.fn("spawn")(function* (
  config: Config,
  options: SpawnOptions,
  wait: SpawnWait = SPAWN_WAIT,
) {
  const env = yield* environment;
  const { domain } = options;
  yield* checkDomainName(domain);
  if (!env.HC_TERMINAL_ID)
    return yield* new Refused({
      message:
        "spawn runs from a coordinator terminal, and HC_TERMINAL_ID is unset: this is not a Herdr terminal",
    });
  const caller = yield* callerRole();
  if (caller.kind !== "coordinator")
    return yield* new Refused({
      message: `spawn runs from a coordinator terminal, and ${caller.address} is not labelled as one (fleet.role=coordinator)`,
    });
  const harness = yield* resolveHarnessForLaunch(config, domain, options.harness, false);
  yield* checkEffort(harness, options.effort);
  const name = coordinatorName(domain);
  const cwd = yield* spawnFolder(config, options);
  const prepared = yield* withCoordinatorClaim(
    config,
    domain,
    Effect.gen(function* () {
      const running = (yield* coordinators(domain)).find((terminal) => terminal.live);
      if (running)
        return yield* new Refused({
          message: `${domain} already has a live coordinator: ${running.name ?? running.address} (${running.address}); go to it instead of spawning another`,
        });
      const store = stateStore(config.stateDir);
      const lease = yield* verifiedLease(store, domain);
      const abandoned =
        lease !== undefined && leaseLive(lease, Date.parse(options.now))
          ? yield* abandonedLease(lease, yield* localMachine())
          : undefined;
      if (
        lease !== undefined &&
        leaseLive(lease, Date.parse(options.now)) &&
        abandoned === undefined
      )
        return yield* new Refused({ message: leaseRefusal(domain, lease) });
      const taken = (yield* hc.list()).find((terminal) => terminal.live && terminal.name === name);
      if (taken)
        return yield* new Refused({
          message: `a live terminal is already named ${name} (${taken.address})`,
        });

      const seeded = yield* seedDocument(config, domain, {
        owned: cwd,
        titles: options.items,
        now: options.now,
      });
      const session = crypto.randomUUID();
      const launched = yield* launchInOwnSpace({
        name,
        cwd,
        tabLabel: idleTabTitle(domain),
        spaceName: domain,
        labels: {
          [L.role]: "coordinator",
          [L.domain]: domain,
          [L.session]: session,
          [L.harness]: harness,
        },
        parent: undefined,
        argv: agentArgv({
          harness,
          name,
          session,
          model: options.model,
          effort: options.effort,
          extraArgs: [],
          disableQuestionTool: false,
          message: firstMessage(harness, { kind: "skill", skill: "coordinate", args: domain }),
          resume: false,
        }),
        recordSpace: false,
        machine: undefined,
        shell: undefined,
      });
      // Release the lifecycle claim before waiting for the launched terminal's own start.
      const machine = yield* localMachine();
      yield* takeLease(
        store,
        domain,
        { machine, address: launched.address },
        Date.parse(options.now),
        abandoned,
      ).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            const cleared = yield* hc
              .label(launched.address, { [L.role]: "", [L.domain]: "" })
              .pipe(Effect.exit);
            return yield* new Refused({
              message: `launched ${launched.address} but could not verify its lease: ${error.message}; left the agent running${Exit.isFailure(cleared) ? ", inspect its provisional labels" : " without coordinator labels"}`,
            });
          }),
        ),
      );
      return { seeded, session, launched };
    }),
  );
  const { seeded: backlog, session: sessionId, launched: terminal } = prepared;
  const ready = yield* awaitWatcher(domain, terminal.address, wait);
  const result: SpawnResult = {
    name,
    domain,
    terminal: terminal.address,
    space: terminal.space,
    harness,
    session: sessionId,
    backlog: {
      path: backlog.path,
      created: backlog.created,
      owned: backlog.added ? cwd : null,
      items: backlog.items.map((item) => ({ id: item.id, title: item.title })),
      present: backlog.present.map((item) => ({ id: item.id, title: item.title })),
    },
    ...ready,
    timeoutMs: wait.timeoutMs,
  };
  return result;
});

/**
 * Launch a delegate terminal, in its own space or as a tab in the coordinator's space.
 * @param spec What to run and where.
 * @returns Address, tab label, and the space id when one was made.
 */
const launch = Effect.fn("launch")(function* (spec: {
  name: string;
  cwd: string;
  tabLabel: string;
  spaceName: string;
  labels: Record<string, string>;
  parent: string | undefined;
  argv: string[];
  ownSpace: boolean;
  coordinatorSpace: string | undefined;
  machine: string | undefined;
  shell: string | undefined;
}) {
  if (spec.ownSpace || spec.machine !== undefined)
    return yield* launchInOwnSpace({
      name: spec.name,
      cwd: spec.cwd,
      tabLabel: spec.tabLabel,
      spaceName: spec.spaceName,
      labels: spec.labels,
      parent: spec.parent,
      argv: spec.argv,
      recordSpace: true,
      machine: spec.machine,
      shell: spec.shell,
    });
  const labels = spec.coordinatorSpace
    ? { "herdr.space": spec.coordinatorSpace, ...spec.labels }
    : spec.labels;
  const address = yield* hc.run({
    name: spec.name,
    cwd: spec.cwd,
    labels,
    parent: spec.parent,
    outliveParent: true,
    notifyParent: false,
    argv: inLoginShell(yield* loginShell, spec.argv),
    machine: undefined,
  });
  const tab = (yield* hc.get(address).pipe(Effect.catch(() => Effect.succeed(undefined))))?.labels[
    "herdr.tab"
  ];
  if (tab) yield* hc.appDo("tab.rename", { id: tab, name: spec.tabLabel }).pipe(Effect.ignore);
  return { address, space: undefined };
});

/**
 * The base a `--repo` launch starts from in a checkout on this machine: the given base, else the
 * origin default branch (local branch first), else main or master, falling back to origin's copy
 * of a named branch missing locally.
 * @param repo Main checkout.
 * @param requested The --base value, if any.
 * @returns The base name (undefined when no default is found) and its commit (undefined when it
 * is not a commit here).
 */
const localBase = Effect.fn("localBase")(function* (repo: string, requested: string | undefined) {
  let base = requested;
  if (base === undefined) {
    const remoteHead = yield* gitTry(repo, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
    const defaultBranch = remoteHead?.startsWith("origin/")
      ? remoteHead.slice("origin/".length)
      : undefined;
    if (defaultBranch && (yield* refExists(repo, `refs/heads/${defaultBranch}`)))
      base = defaultBranch;
    else if (remoteHead && (yield* refExists(repo, `refs/remotes/${remoteHead}`)))
      base = remoteHead;
    else if (yield* refExists(repo, "refs/heads/main")) base = "main";
    else if (yield* refExists(repo, "refs/heads/master")) base = "master";
  }
  if (base === undefined) return { base: undefined, sha: undefined };
  const sha = yield* gitTry(repo, ["rev-parse", "--verify", `${base}^{commit}`]);
  if (sha || base.startsWith("origin/") || base.startsWith("refs/")) return { base, sha };
  const originBase = `origin/${base}`;
  const originSha = yield* gitTry(repo, ["rev-parse", "--verify", `${originBase}^{commit}`]);
  return originSha ? { base: originBase, sha: originSha } : { base, sha: undefined };
});

/**
 * Create the worktree, copy the brief, and start a delegate.
 * @param config Config.
 * @param options Delegate options.
 * @param readLoadAverage Read the 1-minute load average, injectable for tests.
 * @returns Lines to print.
 */
export const delegate = Effect.fn("delegate")(function* (
  config: Config,
  options: DelegateOptions,
  readLoadAverage: () => number = () => loadavg()[0] ?? 0,
) {
  if (!hc.TERMINAL_NAME.test(options.name))
    return yield* new Refused({
      message: `${options.name} is not a terminal name: 1 to 32 of a-z, 0-9, - and _`,
    });
  if (options.autoPlacement && options.machine !== undefined)
    return yield* new Refused({ message: "--machine cannot be combined with --placement auto" });
  if (options.autoPlacement && options.retryQueued)
    return yield* new Refused({
      message: "--retry-queued must use its original machine, not --placement auto",
    });
  if (options.autoPlacement && (options.repo === undefined || !options.space))
    return yield* new Refused({ message: "--placement auto requires --repo and a new space" });
  if (!options.autoPlacement && options.requirements?.length)
    return yield* new Refused({ message: "--require needs --placement auto" });
  if (options.seedCommits?.length && options.cwd !== undefined)
    return yield* new Refused({
      message: "--seed-commit cannot be combined with --cwd; use --repo",
    });
  if (options.seedCommits?.length && options.repo === undefined)
    return yield* new Refused({ message: "--seed-commit requires --repo, not --worktree" });
  if (
    [options.repo, options.worktree, options.cwd].filter((value) => value !== undefined).length !==
    1
  )
    return yield* new Refused({
      message:
        "pass exactly one of --repo (new worktree), --worktree (existing linked worktree), or --cwd (a folder with no repo work)",
    });
  if (options.worktree !== undefined && options.base !== undefined)
    return yield* new Refused({ message: "--base applies only to a new worktree, not --worktree" });
  if (options.harness !== undefined) yield* checkEffort(options.harness, options.effort);
  const retroLaunch =
    options.role === "retro" ||
    (options.message.kind === "skill" && options.message.skill === "retro");
  if (options.retro !== undefined && options.item !== undefined)
    return yield* new Refused({
      message:
        "pass --retro <subject> or --item <id>, not both: a retro is filed as its own record",
    });
  if (options.retro !== undefined && !retroLaunch)
    return yield* new Refused({
      message: "--retro is for a retro launch: pass --role retro or --skill retro",
    });
  if (options.retroReason !== undefined && options.retro === undefined)
    return yield* new Refused({ message: "--retro-reason needs --retro <subject>" });
  if (options.retro !== undefined && (options.queueIfFull || options.retryQueued))
    return yield* new Refused({
      message:
        "the capacity queue holds items, not retros: drop --queue-if-full and --retry-queued",
    });
  // Fails closed: a caller whose role cannot be checked is neither filed nor exempt.
  const caller = yield* callerRole();
  const coordinator = caller.kind === "coordinator" ? caller : undefined;
  if (coordinator !== undefined && options.item === undefined && options.retro === undefined)
    return yield* new Refused({
      message:
        "a coordinator files every delegate under an item: pass --item <id> (coordinate item add prints one), or --retro <subject> for a retro",
    });
  if (coordinator === undefined && options.item !== undefined)
    return yield* new Refused({
      message: "--item is for the coordinator; a delegate starting a child review passes no --item",
    });
  if (coordinator === undefined && options.retro !== undefined)
    return yield* new Refused({
      message:
        "--retro is for the coordinator; a delegate starting a child retro passes no --retro",
    });
  const domain =
    options.domain ??
    coordinator?.domain ??
    (yield* new Refused({ message: "no coordinator label on this terminal; pass --domain" }));
  yield* checkDomainName(domain);
  const allowClosed = options.role === "retro";
  if (options.item !== undefined) yield* checkFileable(config, domain, options.item, allowClosed);
  const subject =
    options.retro === undefined ? undefined : yield* retroSubject(config, domain, options.retro);
  if (options.retryQueued && coordinator === undefined)
    return yield* new Refused({ message: "--retry-queued is for the coordinator" });
  if (options.queueIfFull && coordinator === undefined)
    return yield* new Refused({ message: "--queue-if-full is for the coordinator" });
  if ((options.retryQueued || options.queueIfFull) && options.overBudget)
    return yield* new Refused({
      message: "--over-budget cannot be combined with a capacity queue",
    });
  if (options.retryQueued && options.item === undefined)
    return yield* new Refused({ message: "--retry-queued needs --item <id>" });
  if (options.retryQueued && options.harness === undefined)
    return yield* new Refused({
      message: `--retry-queued requires the original authorized harness explicitly: pass --harness pi|claude when retrying ${domain}'s queued item`,
    });

  let seedRepo: string | undefined;
  const seedCommits: string[] = [];
  if (options.seedCommits?.length) {
    seedRepo = yield* mainCheckout(absolutePath(options.repo ?? ".", yield* environment));
    if (!seedRepo) return yield* new Refused({ message: `${options.repo} is not a Git checkout` });
    for (const rev of options.seedCommits) {
      if (!rev || rev.startsWith("-"))
        return yield* new Refused({ message: `invalid --seed-commit revision: ${rev}` });
      const oid = yield* gitTry(seedRepo, [
        "rev-parse",
        "--verify",
        "--end-of-options",
        `${rev}^{commit}`,
      ]);
      if (oid === undefined || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid))
        return yield* new Refused({
          message: `--seed-commit ${rev} is not a commit in ${seedRepo}`,
        });
      if (!seedCommits.includes(oid)) seedCommits.push(oid);
    }
  }

  const core = yield* localMachine();
  // `--machine` naming this machine (`local`, its hostname or its Herdr name) is a local launch.
  // Without it, the policy's default machine places a coordinator's `--repo` launch in its own
  // space; any other launch can only start on the caller's machine. Either way the machine must be
  // one the domain's policy enables.
  const callerMachine = machineOfAddress(caller.address, core);
  let requestedMachine = options.machine;
  if (options.autoPlacement) {
    const placement = yield* inspectPlacement(config, domain, core, options.requirements ?? []);
    if (placement.chosen === undefined)
      return yield* new Refused({
        message: `no eligible machine for --placement auto\n${placementLines(domain, placement).join("\n")}`,
      });
    yield* Console.log(placementChoice(placement));
    requestedMachine = placement.chosen.machine;
  }
  const resolved = yield* resolveMachineForLaunch(config, domain, {
    requested:
      requestedMachine === undefined ? undefined : canonicalMachine(requestedMachine, core),
    caller: callerMachine,
    core,
    defaultApplies:
      coordinator !== undefined &&
      options.repo !== undefined &&
      options.worktree === undefined &&
      options.space,
  });
  const remote =
    resolved !== core && (requestedMachine !== undefined || resolved !== callerMachine)
      ? resolved
      : undefined;
  if (remote !== undefined) {
    if (options.repo === undefined)
      return yield* new Refused({
        message:
          options.worktree !== undefined
            ? `--machine cannot be combined with --worktree; remote launches require --repo`
            : `--machine starts the delegate in a worktree of the repo's checkout on ${remote}: pass --repo, not --cwd`,
      });
    if (!options.space)
      return yield* new Refused({
        message: `--no-space opens a tab in this coordinator's space; a delegate on ${remote} gets its own space there`,
      });
    const known = yield* hc.machineNames();
    if (!known.includes(remote))
      return yield* new Refused({
        message: `unknown Herdr machine ${remote}; known machines: ${known.length > 0 ? known.join(", ") : "(none)"}`,
      });
  }
  const targetMachine = remote ?? callerMachine;
  const perform = Effect.gen(function* () {
    const queue = options.retryQueued ? yield* readCapacityQueue(config, domain) : undefined;
    const queued = queue?.entries.find((entry) => entry.item === options.item);
    if (options.retryQueued && queued === undefined)
      return yield* new Refused({
        message: `item ${options.item} is not in the capacity queue for ${domain}; ignore this stale wake`,
      });
    if (queued && canonicalMachine(queued.machine, core) !== targetMachine)
      return yield* new Refused({
        message: `item ${queued.item} is queued for machine ${queued.machine}, not ${targetMachine}; retry it with --machine ${queued.machine}`,
      });
    if (queued && queue) {
      const { backlog } = yield* readDocument(config, domain);
      const item = backlog.items.find((candidate) => candidate.id === queued.item);
      if (item && !capacityItemEligible(item.status))
        return yield* new Refused({
          message: `queued item ${item.id} is ${item.status}; resolve or resume it before retrying`,
        });
      const eligibleItems = new Set(
        backlog.items
          .filter((candidate) => capacityItemEligible(candidate.status))
          .map((candidate) => candidate.id),
      );
      const oldest = queue.entries
        .filter(
          (entry) =>
            canonicalMachine(entry.machine, core) === targetMachine &&
            eligibleItems.has(entry.item),
        )
        .toSorted((left, right) => left.order - right.order)[0];
      if (oldest?.item !== queued.item)
        return yield* new Refused({
          message: `item ${queued.item} is queued but is not the oldest eligible launch for machine ${targetMachine}; retry ${oldest?.item ?? "the queue's oldest item"} first`,
        });
    }

    const listing = yield* hc.listing([], queued !== undefined);
    const terminals = listing.terminals;
    if (queued) {
      const marker = `${domain}:${queued.item}:${queued.order}`;
      for (const listed of terminals) {
        if (machineOfAddress(listed.address, core) !== targetMachine) continue;
        const terminal = yield* hc.get(listed.address);
        if (terminal?.labels[L.queue] !== marker) continue;
        yield* removeCapacityWait(config, domain, queued.item);
        return [
          `already started queued delegate ${terminal.name ?? terminal.address} (${terminal.address}) for ${queued.item} order ${queued.order}; no duplicate launch; verify it is filed under the item`,
        ];
      }
    }
    const harness = yield* resolveHarnessForLaunch(
      config,
      domain,
      options.harness,
      options.retryQueued,
    );
    const effectivePolicy = yield* resolveEffectiveHarnessPolicy(config, domain);
    const impliedRole =
      coordinator === undefined && options.message.kind === "skill"
        ? options.message.skill === "retro"
          ? "retro"
          : options.message.skill === "pr-review" || options.message.skill === "code-review"
            ? "reviewer"
            : undefined
        : undefined;
    const role = options.role ?? impliedRole;
    const isRetro =
      role === "retro" || (options.message.kind === "skill" && options.message.skill === "retro");
    if (
      coordinator !== undefined &&
      role === undefined &&
      effectivePolicy.selection.roles.length > 0
    )
      return yield* new Refused({
        message: `coordinator delegates require --role: available roles: ${rolesText(effectivePolicy.selection.roles)}`,
      });
    if (role !== undefined && !validDelegateRoleName(role))
      return yield* new Refused({
        message: `invalid --role ${role}: use a lowercase kebab-case role name up to 32 characters`,
      });
    const roleEntry =
      role === undefined
        ? undefined
        : effectivePolicy.selection.roles.find((entry) => entry.name === role);
    if (role !== undefined && roleEntry === undefined)
      return yield* new Refused({
        message: `unknown delegate role ${role} for ${domain}; available roles: ${rolesText(effectivePolicy.selection.roles)}`,
      });
    const roleModel = roleEntry?.models[harness];
    const model = options.model ?? roleModel;
    yield* checkEffort(harness, options.effort);

    const taken = terminals.find((terminal) => terminal.live && terminal.name === options.name);
    if (taken)
      return yield* new Refused({
        message: `a live terminal is already named ${options.name} (${taken.address})`,
      });

    let linkedWorktree: { cwd: string; checkout: string; branch: string | undefined } | undefined;
    if (options.worktree !== undefined) {
      const cwd = real(absolutePath(options.worktree, yield* environment));
      const checkout = existsSync(cwd) ? yield* mainCheckout(cwd) : undefined;
      const entries = checkout === undefined ? [] : yield* worktrees(checkout);
      const entry = entries.slice(1).find((candidate) => real(candidate.path) === cwd);
      if (checkout === undefined || entry === undefined)
        return yield* new Refused({
          message: `${options.worktree} is not a linked Git worktree root`,
        });
      for (const listed of terminals) {
        if (!listed.live || machineOfAddress(listed.address, core) !== targetMachine) continue;
        const terminal = yield* hc.get(listed.address);
        if (
          terminal?.live &&
          terminal.labels[L.domain] &&
          terminal.labels[L.role] !== "coordinator" &&
          terminal.labels[L.worktree] &&
          real(terminal.labels[L.worktree]) === cwd
        )
          return yield* new Refused({
            message: `a live delegate already uses worktree ${cwd} (${listed.address})`,
          });
      }
      linkedWorktree = { cwd, checkout, branch: entry.branch };
    }

    // Before the budget gate, so a machine that cannot host the delegate never queues one.
    let away:
      | {
          machine: string;
          checkout: string;
          shell: string;
          local: { base: string | undefined; sha: string };
        }
      | undefined;
    if (remote !== undefined) {
      const repo = yield* mainCheckout(absolutePath(options.repo ?? ".", yield* environment));
      if (!repo) return yield* new Refused({ message: `${options.repo} is not a Git checkout` });
      const { backlog } = yield* readDocument(config, domain);
      const key =
        [repo, normalizeBoundary(options.repo ?? ".", yield* environment)].find(
          (candidate) => backlog.boundary.checkouts?.[candidate]?.[remote] !== undefined,
        ) ?? repo;
      const checkoutThere = yield* remoteCheckout(backlog.boundary, key, remote);
      const shell = yield* preflightRemote(remote, harness, checkoutThere);
      // The base this machine would start from, so the machine never starts silently from another;
      // without one here there is nothing to compare, so refuse before anything exists there.
      const local = yield* localBase(repo, options.base);
      if (local.sha === undefined)
        return yield* new Refused({
          message:
            local.base === undefined
              ? `cannot determine the default branch in ${repo}, so ${remote}'s base cannot be checked against a local commit; create or fetch the default branch in ${repo}, or pass a --base this checkout has`
              : `${local.base} is not a commit in ${repo}, so ${remote}'s base cannot be checked against a local commit; fetch or create ${local.base} in ${repo}, or pass a --base this checkout has`,
        });
      away = {
        machine: remote,
        checkout: checkoutThere,
        shell,
        local: { base: local.base, sha: local.sha },
      };
    }

    const liveDelegates = yield* liveDelegateCount(targetMachine, listing, core).pipe(
      Effect.mapError((error) =>
        error._tag === "Refused"
          ? new Refused({
              message: `${error.message}; refusing ${options.name} for item ${options.item ?? "?"}`,
            })
          : error,
      ),
    );
    const { budget, warning: budgetWarning } = yield* machineDelegateBudget(
      config,
      targetMachine,
      core,
      coordinator !== undefined && !options.overBudget,
    );

    const load = readLoadAverage();
    const lines: string[] = [];
    if (away === undefined && load > config.cores)
      lines.push(
        `warning: 1-minute load average ${load} exceeds ${config.cores} cores; native gates may be slow`,
      );
    if (budgetWarning && liveDelegates < budget) lines.push(budgetWarning);
    if (coordinator !== undefined && liveDelegates >= budget && !options.overBudget) {
      if (options.queueIfFull || options.retryQueued) {
        if (!queued) {
          const { backlog } = yield* readDocument(config, domain);
          const item = backlog.items.find((candidate) => candidate.id === options.item);
          if (item && !capacityItemEligible(item.status))
            return yield* new Refused({
              message:
                allowClosed && (item.status === "done" || item.status === "dismissed")
                  ? `closed item ${item.id} cannot hold a capacity queue entry; create a holder with coordinate item add "Retro for ${item.id}", then retry with --item <holder-id>`
                  : `item ${item.id} is ${item.status}; resolve or resume it before queueing a delegate`,
            });
        }
        const entry =
          queued ??
          (yield* enqueueCapacityWait(config, domain, {
            item: options.item ?? "",
            machine: targetMachine,
          }));
        lines.push(
          `queued delegate for item ${entry.item} on machine ${entry.machine} (order ${entry.order}); no launch was started; the domain watcher will wake this coordinator when capacity is available`,
        );
        if (budgetWarning) lines.push(budgetWarning);
        if (seedCommits.length)
          lines.push(
            `retry with ${seedCommits.map((oid) => `--seed-commit ${oid}`).join(" ")}; queued launches retain only item and machine`,
          );
        return lines;
      }
      return yield* new Refused({
        message: `machine ${targetMachine} has ${liveDelegates} live delegates (budget ${budget}); refusing ${options.name} for item ${options.item ?? "?"}; pass --over-budget to start anyway${budgetWarning ? `; ${budgetWarning}` : ""}`,
      });
    }
    if (seedCommits.length)
      lines.push(`seed commits (use these OIDs in the brief): ${seedCommits.join(" ")}`);
    if (role !== undefined) {
      if (options.model !== undefined)
        lines.push(`role ${role} on ${harness}: --model ${options.model} overrides its role model`);
      else if (roleModel === undefined)
        lines.push(
          `role ${role} on ${harness} has no model configured; using the ${harness} default model`,
        );
      else lines.push(`role ${role} on ${harness}: using model ${roleModel}`);
    }
    let cwd: string;
    let branch: string | undefined;
    let baseSha: string | undefined;
    let checkout: string | undefined;
    if (away !== undefined) {
      if (seedRepo !== undefined && seedCommits.length)
        yield* seedRemoteCommits(away.machine, away.checkout, seedRepo, seedCommits);
      branch = `${config.branchPrefix}${options.name}`;
      const local = away.local;
      const made = yield* remoteWorktree(away.machine, {
        checkout: away.checkout,
        name: options.name,
        branch,
        base: options.base,
        localSha: local.sha,
      });
      checkout = away.checkout;
      cwd = made.cwd;
      baseSha = made.baseSha;
      lines.push(`worktree ${cwd} on ${branch} from ${made.base} on ${away.machine}`);
      if (made.remoteSha !== undefined)
        lines.push(
          `${away.machine}'s ${made.base} is at ${made.remoteSha}; started from the local ${local.base} at ${made.baseSha} instead`,
        );
      if (made.excluded)
        lines.push(`added .scratch/ to the repo's info/exclude on ${away.machine}`);
    } else if (linkedWorktree !== undefined) {
      cwd = linkedWorktree.cwd;
      checkout = linkedWorktree.checkout;
      branch = linkedWorktree.branch;
      lines.push(`existing worktree ${cwd}${branch ? ` on ${branch}` : " (detached HEAD)"}`);
    } else if (options.repo !== undefined) {
      const repo = yield* mainCheckout(absolutePath(options.repo, yield* environment));
      if (!repo) return yield* new Refused({ message: `${options.repo} is not a Git checkout` });
      checkout = repo;
      branch = `${config.branchPrefix}${options.name}`;
      cwd = join(repo, ".claude", "worktrees", options.name);
      if (existsSync(cwd)) return yield* new Refused({ message: `${cwd} already exists` });
      if (yield* refExists(repo, `refs/heads/${branch}`))
        return yield* new Refused({ message: `branch ${branch} already exists in ${repo}` });
      const local = yield* localBase(repo, options.base);
      if (local.base === undefined)
        return yield* new Refused({
          message: `cannot determine the default branch in ${repo}; pass --base`,
        });
      const base = local.base;
      baseSha = local.sha;
      if (!baseSha) return yield* new Refused({ message: `${base} is not a commit in ${repo}` });
      yield* gitOk(repo, ["worktree", "add", cwd, "-b", branch, baseSha]);
      lines.push(`worktree ${cwd} on ${branch} from ${base}`);
      // After the name and collision checks, so a refused start changes nothing in the repo.
      if (yield* excludeScratch(cwd)) lines.push("added .scratch/ to the repo's info/exclude");
    } else {
      cwd = real(absolutePath(options.cwd ?? ".", yield* environment));
      if (!existsSync(cwd)) return yield* new Refused({ message: `${cwd} does not exist` });
    }

    // --repo and --worktree use the repo worktree's shared scratch folder; --cwd gets a delegate subfolder.
    const scratch =
      options.repo !== undefined || linkedWorktree !== undefined
        ? join(cwd, ".scratch")
        : join(cwd, ".scratch", options.name);
    let brief: string | undefined;
    let message = options.message;
    const briefSource = message.kind === "brief" ? message.path : message.brief;
    if (briefSource !== undefined && away !== undefined) {
      const source = absolutePath(briefSource, yield* environment);
      if (!existsSync(source)) return yield* new Refused({ message: `no brief at ${source}` });
      brief = join(scratch, "BRIEF.md");
      const content = yield* Effect.promise(() => readFile(source, "utf8"));
      const helper = join(scratch, "outbox.ts");
      const helperContent = yield* Effect.promise(() =>
        readFile(new URL("../outbox.ts", import.meta.url), "utf8"),
      );
      yield* hc.writeFileOn(away.machine, helper, helperContent);
      yield* hc.writeFileOn(
        away.machine,
        brief,
        remoteBrief(content, away.machine, outboxPath(cwd), helper, options.item),
      );
      message = message.kind === "brief" ? { kind: "brief", path: brief } : { ...message, brief };
    } else if (briefSource !== undefined) {
      const source = absolutePath(briefSource, yield* environment);
      if (!existsSync(source)) return yield* new Refused({ message: `no brief at ${source}` });
      brief = join(scratch, "BRIEF.md");
      const destination = brief;
      if (real(source) !== real(destination)) {
        const preserved = yield* Effect.promise(async () => {
          await mkdir(dirname(destination), { recursive: true });
          if (existsSync(destination)) {
            const [incoming, existing] = await Promise.all([
              readFile(source),
              readFile(destination),
            ]);
            if (incoming.equals(existing)) return undefined;
            const backup = join(
              dirname(destination),
              `BRIEF.${Date.now()}.${crypto.randomUUID()}.md`,
            );
            await rename(destination, backup);
            try {
              await copyFile(source, destination);
            } catch (error) {
              await rename(backup, destination);
              throw error;
            }
            return backup;
          }
          await copyFile(source, destination);
          return undefined;
        });
        if (preserved) lines.push(`preserved existing brief at ${preserved}`);
      }
      message = message.kind === "brief" ? { kind: "brief", path: brief } : { ...message, brief };
    }
    // The wiki pages live on this machine, so a delegate elsewhere gets no WIKI.md.
    const wiki =
      away !== undefined
        ? undefined
        : yield* writeDelegateWiki(config, domain, {
            name: options.name,
            scratch,
            place: checkout !== undefined ? { repo: checkout } : { cwd },
          });
    if (wiki !== undefined) message = { ...message, wiki };
    // The repo's declared setup runs in the new worktree, where it lives, before any harness starts.
    if (options.repo !== undefined) {
      const local = yield* Proc;
      lines.push(
        ...(yield* runWorktreeSetup(
          away === undefined ? localSetupHost(local) : remoteSetupHost(away.machine, local),
          cwd,
          away === undefined ? "" : ` on ${away.machine}`,
          { checkout: checkout ?? "", accept: options.trustSetup === true },
        )),
      );
    }
    if (
      harness === "claude" &&
      checkout !== undefined &&
      (options.repo !== undefined || linkedWorktree !== undefined)
    ) {
      const local = yield* Proc;
      const host =
        away === undefined ? localSetupHost(local) : remoteSetupHost(away.machine, local);
      yield* shouldTrustWorktree(host, checkout, cwd);
    }
    const report = brief ? join(scratch, "REPORT.md") : undefined;
    const session = crypto.randomUUID();
    if (isRetro) yield* markRetroSession(config.stateDir, session);
    const tabLabel = options.task;
    const labels: Record<string, string> = {
      [L.domain]: domain,
      [L.task]: options.task,
      [L.session]: session,
      [L.harness]: harness,
      [L.worktree]: cwd,
      [L.machine]: away?.machine ?? core,
      ...(queued ? { [L.queue]: `${domain}:${queued.item}:${queued.order}` } : {}),
      ...(model ? { [L.model]: model } : {}),
      ...(options.effort ? { [L.effort]: options.effort } : {}),
      ...(branch ? { [L.branch]: branch } : {}),
      ...(baseSha ? { [L.base]: baseSha } : {}),
    };
    const argv = agentArgv({
      harness,
      name: options.name,
      session,
      model,
      effort: options.effort,
      extraArgs: harness === "pi" ? config.delegatePiArgs : config.delegateClaudeArgs,
      disableQuestionTool: true,
      message: firstMessage(harness, message),
      resume: false,
    });
    const coordinatorTerminal = coordinator?.terminal;
    const launched = yield* launch({
      name: options.name,
      cwd,
      tabLabel,
      spaceName: `${domain} [${options.task}]`,
      labels,
      parent: coordinatorTerminal?.address ?? (yield* terminalId),
      argv,
      ownSpace: options.space,
      coordinatorSpace: coordinatorTerminal?.labels["herdr.space"],
      machine: away?.machine,
      shell: away?.shell,
    });
    if (coordinator !== undefined && options.item !== undefined)
      yield* removeCapacityWait(config, domain, options.item);
    const unfiled = (why: string): string =>
      `started ${options.name} (${launched.address}, session ${session}) but could not file it under ${options.item}: ${why}`;
    const ref: DelegateRef = {
      name: options.name,
      session,
      branch: branch ?? null,
      worktree: cwd,
      brief: brief ?? "",
      report: report ?? "",
      ...(away !== undefined ? { machine: away.machine } : {}),
    };
    // Filed before the status wait, so a slow start is still on its retro.
    const retro =
      subject === undefined
        ? undefined
        : yield* recordRetro(config, domain, {
            ...subject,
            reason: options.retroReason ?? "manual",
            ref,
            now: new Date().toISOString(),
          }).pipe(
            Effect.catchTags({
              Refused: (error) =>
                Effect.fail(
                  new Refused({
                    message: `started ${options.name} (${launched.address}, session ${session}) but could not record its retro: ${error.message}`,
                  }),
                ),
              BacklogError: (error) =>
                Effect.fail(
                  new BacklogError({
                    path: error.path,
                    message: `started ${options.name} (${launched.address}, session ${session}) but could not record its retro: ${error.message}`,
                  }),
                ),
            }),
          );
    // Filed before the status wait, so a slow start is still on the item.
    const filed =
      options.item === undefined
        ? undefined
        : yield* recordDelegate(config, domain, {
            id: options.item,
            allowClosed,
            ref,
          }).pipe(
            Effect.catchTags({
              Refused: (error) =>
                Effect.fail(new Refused({ message: `${unfiled(error.message)}` })),
              BacklogError: (error) =>
                Effect.fail(
                  new BacklogError({ path: error.path, message: unfiled(error.message) }),
                ),
            }),
          );
    const startup = yield* agentShowed(launched.address, 20);
    if (startup.screen !== undefined)
      return yield* new Refused({
        message: `blocked at start: ${startup.screen}; the user answers it in tab ${options.name} (${launched.address})`,
      });
    if (!startup.showed) {
      const text = yield* hc
        .read(launched.address, 40)
        .pipe(Effect.catch(() => Effect.succeed("")));
      lines.push(
        `warning: no agent status in ${launched.address} within 20s; it shows:\n${text.trim().slice(-1500)}`,
      );
    }
    lines.push(
      `started ${options.name} (${launched.address})${launched.space ? ` in its own space ${launched.space}` : ""}`,
      retro
        ? `filed ${options.name} as retro ${retro.id} on ${[retro.item, retro.session].filter((part) => part !== undefined).join(", ")} [${retro.reason}]`
        : filed
          ? `filed ${options.name} under ${filed.id} [${filed.status}]`
          : `session ${session}${report ? ` report ${report}` : ""}`,
    );
    return lines;
  });
  return options.retryQueued && options.item !== undefined
    ? yield* withCapacityClaim(config, domain, options.item, perform)
    : yield* perform;
});

/**
 * The home to relay a send through, when this core cannot reach the target's machine itself: on
 * herdr-doc only, off the home, for an address on a machine other than this core and the home is
 * the one route the fleet guarantees (every coordinator machine reaches the home). Undefined means
 * send directly.
 * @param config Config, or undefined for a caller without one (always direct).
 * @param target Name or address.
 * @returns The home's Herdr machine name, or undefined.
 */
const relayHome = Effect.fn("relayHome")(function* (config: Config | undefined, target: string) {
  const machine = remoteMachineOf(target);
  if (config?.stateBackend !== "herdr-doc" || config.stateHome === undefined) return undefined;
  if (machine === undefined) return undefined;
  const core = yield* localMachine();
  const home = canonicalMachine(config.stateHome, core);
  if (home === core || machine === core) return undefined;
  const { machines } = yield* hc.listing();
  const reached = machines.some((known) => known.name === machine && known.state === "connected");
  return reached ? undefined : home;
});

/**
 * Send to a terminal on another machine through the home: `hc get` and `hc send` run there by
 * `hc exec --on <home>`, naming the target as the home does (bare on the home itself, else
 * `<machine>/<address>`, which assumes the home names each machine by its own core name).
 * @param home The home's Herdr machine name.
 * @param target `<machine>/<address>`.
 * @param text Message.
 * @returns Lines to print.
 */
const relayTo = Effect.fn("relayTo")(function* (home: string, target: string, text: string) {
  const onHome = remoteMachineOf(target) === home ? target.slice(home.length + 1) : target;
  const there = Effect.provideService(Proc, remoteProc(home, yield* Proc));
  const terminal = yield* there(hc.get(onHome));
  if (!terminal || !terminal.live)
    return yield* new Refused({ message: `no live terminal ${target} (asked through ${home})` });
  if (terminal.status === "blocked")
    return yield* new Refused({
      message: `${target} is blocked on a dialog in "${terminal.labels.where ?? target}"; read it with hc exec --on ${home} -- sh -lc 'hc read ${onHome}'. For a question dialog resolved by the brief, policy or item decisions, use coordinate answer-dialog; permission and folder-trust dialogs are the user's to answer.`,
    });
  yield* there(hc.send(onHome, text));
  return [
    `sent to ${terminal.name ?? target} (${target} through ${home}, ${terminal.status ?? "no status"})`,
  ];
});

/**
 * Send a message to a terminal. Refuses a terminal blocked on a dialog; hc itself waits for a
 * draft. With the herdr-doc backend, off the home, a `<machine>/<address>` this core does not
 * reach is relayed through the home.
 * @param target Name or address.
 * @param text Message.
 * @param config Config (relaying needs it); omitted, the send is always direct.
 * @returns Lines to print.
 */
export const sendTo = Effect.fn("sendTo")(function* (
  target: string,
  text: string,
  config?: Config,
) {
  const home = yield* relayHome(config, target);
  if (home !== undefined) return yield* relayTo(home, target, text);
  const terminal = yield* findTerminal(target);
  if (!terminal || !terminal.live)
    return yield* new Refused({ message: `no live terminal ${target}` });
  if (terminal.status === "blocked")
    return yield* new Refused({
      message: `${target} is blocked on a dialog in "${terminal.labels.where ?? target}"; read it with hc read ${terminal.address}. For a question dialog resolved by the brief, policy or item decisions, use coordinate answer-dialog; permission and folder-trust dialogs are the user's to answer.`,
    });
  yield* hc.send(terminal.address, text);
  return [
    `sent to ${terminal.name ?? terminal.address} (${terminal.address}, ${terminal.status ?? "no status"})`,
  ];
});

/**
 * Wake the caller's coordinator with one line, through `sendTo` (refused while it is blocked on a
 * dialog; hc waits for the user's draft). Run from a delegate terminal: the coordinator it was started
 * under when that one lives, else any live coordinator of its domain. With none, nothing is sent and
 * it still succeeds, since the delegate's turn ends either way.
 * @param text One line.
 * @returns Lines to print.
 */
export const notifyCoordinator = Effect.fn("notifyCoordinator")(function* (text: string) {
  const caller = yield* callerRole();
  if (caller.kind === "coordinator")
    return yield* new Refused({
      message: `terminal ${caller.address} is the coordinator; notify is for delegates, use coordinate send`,
    });
  const domain = caller.terminal?.labels[L.domain];
  if (!domain)
    return yield* new Refused({
      message: `terminal ${caller.address} carries no ${L.domain} label, so it has no coordinator to notify`,
    });
  const live = (yield* coordinators(domain)).filter(
    (terminal) => terminal.live && terminal.address !== caller.address,
  );
  const target = live.find((terminal) => terminal.address === caller.terminal?.parent) ?? live[0];
  if (!target) return [`no live coordinator for ${domain}; nothing sent: ${text}`];
  return yield* sendTo(target.address, text);
});

/**
 * The statuses `end --item-status` sets: where an item rests when its last delegate is gone.
 * Closing is `item close`, and `delegated` needs a delegate.
 */
export const NEXT_STATUSES = ["waiting-user", "building", "in-review", "open", "parked"] as const;

const statusUpdate = (id: string, status: ItemStatus, now: string): ItemUpdate => ({
  id,
  status,
  outcome: undefined,
  decided: [],
  touch: [],
  untouch: [],
  due: undefined,
  ask: undefined,
  context: undefined,
  options: [],
  rec: undefined,
  why: undefined,
  answer: undefined,
  now,
});

/**
 * End a settled delegate: record what resuming needs, end its terminal, close its space. When it
 * was the last live delegate filed under a delegated item, set the item's next status, or say that
 * it still needs one.
 * @param config Config.
 * @param target Name or address.
 * @param now End even while working.
 * @param itemStatus Next status for the item left with no live delegate.
 * @param stop How the delegate's left-over processes are stopped.
 * @returns Lines to print.
 */
export const endDelegate = Effect.fn("endDelegate")(function* (
  config: Config,
  target: string,
  now: boolean,
  itemStatus: ItemStatus | undefined = undefined,
  stop: StopOptions = defaultStop(),
) {
  if (itemStatus !== undefined && !NEXT_STATUSES.some((known) => known === itemStatus))
    return yield* new Refused({
      message: `--item-status ${itemStatus} is not one of ${NEXT_STATUSES.join(", ")}; close an item with coordinate item close`,
    });
  const terminal = yield* findTerminal(target);
  if (!terminal) return yield* new Refused({ message: `no terminal ${target}` });
  if (terminal.labels[L.role] === "coordinator")
    return yield* new Refused({ message: `${target} is a coordinator` });
  if (terminal.status === "working" && !now)
    return yield* new Refused({
      message: `${target} is working; wait for it to settle, or pass --now`,
    });
  const session = terminal.labels[L.session] ?? "";
  const domain = terminal.labels[L.domain];
  if (!session || !domain)
    return yield* new Refused({
      message: `${target} carries no ${L.session}/${L.domain} label, so it could not be resumed; end it with hc kill if the user agrees`,
    });
  // Before anything ends: find the item left with no live delegate, and refuse a status it cannot take.
  const read = yield* readDocument(config, domain).pipe(optionUnlessOffline);
  const filed = Option.isSome(read) ? filedUnder(read.value.backlog, session) : undefined;
  let orphan: string | undefined;
  if (Option.isSome(read) && filed?.status === "delegated") {
    const others = (yield* members(domain, yield* refSessions(config, domain))).filter(
      (member) => member.session !== session,
    );
    const idle = idleDelegated(read.value.backlog, new Set(others.map((member) => member.session)));
    orphan = idle.find((item) => item.id === filed.id)?.id;
  }
  if (filed?.status === "waiting-user" && itemStatus !== undefined) orphan = filed.id;
  if (Option.isSome(read) && orphan !== undefined && itemStatus !== undefined) {
    const dry = updateItem(
      read.value.backlog,
      statusUpdate(orphan, itemStatus, new Date().toISOString()),
    );
    if (!dry.ok) return yield* new Refused({ message: dry.reason });
  }
  const sessionState = yield* readSession(config.stateDir, session);
  const machine = machineOfAddress(terminal.address, yield* localMachine());
  // A remote terminal (machine/address) has its folders, git and processes on its own machine.
  const remote = terminal.address.includes("/");
  const host = remote ? remoteHost(machine) : localHost;
  const folder = terminal.labels[L.worktree] ?? terminal.cwd;
  const repo = remote
    ? yield* remoteMainCheckout(machine, folder).pipe(Effect.catch(() => Effect.succeed(undefined)))
    : yield* mainCheckout(terminal.cwd).pipe(Effect.catch(() => Effect.succeed(undefined)));
  const record: EndedRecord = {
    name: terminal.name ?? terminal.address,
    task: terminal.labels[L.task] ?? null,
    domain,
    tab_label: terminal.labels[L.task] ?? null,
    session,
    program: terminal.labels[L.harness] ?? harnessOf(terminal.app) ?? null,
    model: terminal.labels[L.model] ?? null,
    effort: terminal.labels[L.effort] ?? null,
    cwd: folder,
    repo: repo ?? null,
    branch: terminal.labels[L.branch] ?? null,
    base_sha: terminal.labels[L.base] ?? null,
    ended_at: new Date().toISOString(),
    quiet_since: terminal.statusMs ? new Date(terminal.statusMs).toISOString() : null,
    space: terminal.labels[L.space] !== undefined,
    verdict: sessionState.verdict,
    resumes: sessionState.resumes,
    machine,
    address: terminal.address,
  };
  const path = yield* writeEnded(config.stateDir, record);
  // Read the terminal's process tree while it still has one: once it ends, survivors are adopted
  // by launchd (or, on a Linux machine, the user's service manager).
  const before = yield* host.scan().pipe(Effect.option);
  yield* hc
    .end(terminal.address)
    .pipe(Effect.tapError(() => removeEnded(config.stateDir, record.session)));
  const space = terminal.labels[L.space];
  if (space) yield* hc.closeSpace(space).pipe(Effect.ignore);
  // Only a worktree coordinate made for it (`delegate --repo` sets the base label): a --cwd folder or
  // an attached session's folder may be shared, and its processes anyone's.
  const worktree = terminal.labels[L.worktree];
  // On another machine the path is that machine's, and only a known main checkout other than it
  // shows it is a linked worktree.
  const ownWorktree =
    worktree === undefined || terminal.labels[L.base] === undefined
      ? undefined
      : remote
        ? record.repo !== null && record.repo !== undefined && record.repo !== worktree
          ? worktree
          : undefined
        : real(worktree) !== real(record.repo ?? "")
          ? real(worktree)
          : undefined;
  const stopped = yield* teardownEnded(
    { name: record.name, rootPid: terminal.pid, worktree: ownWorktree },
    Option.getOrUndefined(before),
    stop,
    host,
  ).pipe(
    Effect.catch((error) =>
      Effect.succeed([
        `stopped no processes${host.where}: the process scan failed (${error.message})`,
      ]),
    ),
  );
  const lines = [
    `ended ${record.name} (${terminal.address}); record ${path}`,
    `worktree, branch and session stay; resume with: coordinate resume ${record.name}`,
    ...stopped,
  ];
  // A retro delegate's end closes its running retro record, never an item.
  const retro = Option.isSome(read) ? retroOf(read.value.backlog, session) : undefined;
  if (retro?.status === "running")
    lines.push(
      yield* retroEnded(config, domain, { session, now: new Date().toISOString() }).pipe(
        Effect.map((closed) => `retro ${closed.id} done`),
        Effect.catch((error) =>
          Effect.succeed(`could not mark retro ${retro.id} done: ${error.message}`),
        ),
      ),
    );
  if (orphan === undefined) {
    if (
      itemStatus !== undefined &&
      filed?.status !== "delegated" &&
      filed?.status !== "waiting-user"
    )
      lines.push(`--item-status ignored: ${record.name} is not filed under a delegated item`);
    return lines;
  }
  if (itemStatus === undefined)
    return [
      ...lines,
      `${orphan} is still delegated with no live delegate; set its next status (coordinate item update ${orphan} --status ...)`,
    ];
  return [
    ...lines,
    ...(yield* itemUpdate(config, domain, {
      ...statusUpdate(orphan, itemStatus, new Date().toISOString()),
      json: false,
    })),
  ];
});

/**
 * Delegates settled for longer than `quiet_hours`, each with the command that ends it.
 * @param config Config.
 * @param domain Domain.
 * @param nowMs Current time.
 * @returns Lines to print.
 */
export const listIdle = Effect.fn("listIdle")(function* (
  config: Config,
  domain: string,
  nowMs: number,
) {
  if (config.keepRunning.includes(domain))
    return [`${domain} is in keep_running: its delegates are never ended`];
  const limit = config.quietHours * 3_600_000;
  const quiet = (yield* members(domain, undefined)).filter(
    (member) =>
      member.status !== undefined &&
      hc.SETTLED.has(member.status) &&
      member.status !== "blocked" &&
      member.statusMs !== undefined &&
      nowMs - member.statusMs >= limit,
  );
  if (quiet.length === 0)
    return [`no delegate of ${domain} has been quiet for ${config.quietHours}h`];
  return quiet.map(
    (member) =>
      `${member.name} (${member.address}) ${member.status} for ${Math.round((nowMs - (member.statusMs ?? nowMs)) / 3_600_000)}h: coordinate end ${member.name}`,
  );
});

/**
 * Resume an ended delegate in a new terminal with the same name, labels and session.
 * @param config Config.
 * @param name Delegate name.
 * @param space Give it its own space (default: what it had).
 * @returns Lines to print.
 */
export const resumeDelegate = Effect.fn("resumeDelegate")(function* (
  config: Config,
  name: string,
  space: boolean | undefined,
) {
  const { records } = yield* readEnded(config.stateDir);
  const found = records
    .filter((entry) => entry.record.name === name)
    .toSorted((a, b) => b.record.ended_at.localeCompare(a.record.ended_at))[0];
  if (!found)
    return yield* new Refused({
      // Where the ended records live: the ended folder, or the home's document store.
      message: `no ended record for ${name} in ${dirname(stateStore(config.stateDir).location(keys.ended(name)))}`,
    });
  const { record } = found;
  // Fail on a corrupt session file before anything is launched, not when the resume is counted.
  yield* readSession(config.stateDir, record.session);
  const harness = harnessOf(record.program ?? "claude");
  if (!harness)
    return yield* new Refused({
      message: `${name} ran ${record.program}, which this skill cannot resume`,
    });
  yield* requireRecordedHarnessEnabled(config, record.domain, harness, name);
  const core = yield* localMachine();
  const machine = record.machine ? canonicalMachine(record.machine, core) : core;
  yield* requireRecordedMachineEnabled(config, record.domain, machine, core, name);
  // A delegate that ran on another machine resumes there, in its worktree on that machine.
  const away = machine === core ? undefined : machine;
  if (away === undefined ? !existsSync(record.cwd) : !(yield* remoteFolderExists(away, record.cwd)))
    return yield* new Refused({
      message: `${name}'s folder is gone${away === undefined ? "" : ` on ${away}`}: ${record.cwd}`,
    });
  const taken = (yield* hc.list()).find((terminal) => terminal.name === name);
  if (taken)
    return yield* new Refused({
      message: `a live terminal is already named ${name} (${taken.address})`,
    });
  const shell = away === undefined ? undefined : yield* preflightRemote(away, harness, record.cwd);
  const coordinator = yield* ownCoordinator().pipe(Effect.option);
  const coordinatorTerminal = Option.isSome(coordinator) ? coordinator.value.terminal : undefined;
  const task = record.task ?? name;
  const labels: Record<string, string> = {
    [L.domain]: record.domain,
    [L.task]: task,
    [L.session]: record.session,
    [L.harness]: harness,
    [L.worktree]: record.cwd,
    [L.machine]: machine,
    ...(record.model ? { [L.model]: record.model } : {}),
    ...(record.effort ? { [L.effort]: record.effort } : {}),
    ...(record.branch ? { [L.branch]: record.branch } : {}),
    ...(record.base_sha ? { [L.base]: record.base_sha } : {}),
  };
  const launched = yield* launch({
    name,
    cwd: record.cwd,
    tabLabel: task,
    spaceName: `${record.domain} [${task}]`,
    labels,
    parent: coordinatorTerminal?.address ?? (yield* terminalId),
    machine: away,
    shell,
    argv: agentArgv({
      harness,
      name,
      session: record.session,
      model: record.model ?? undefined,
      effort: record.effort ?? undefined,
      extraArgs: harness === "pi" ? config.delegatePiArgs : config.delegateClaudeArgs,
      disableQuestionTool: true,
      message: undefined,
      resume: true,
    }),
    ownSpace: space ?? record.space ?? true,
    coordinatorSpace: coordinatorTerminal?.labels["herdr.space"],
  });
  const showed = yield* agentShowed(launched.address, 60);
  if (!showed.showed)
    return yield* new Refused({
      message: `${name} did not show an agent status in ${launched.address} within 60s; read it with hc read ${launched.address}`,
    });
  yield* removeEnded(config.stateDir, found.id);
  const counted = yield* countResume(config.stateDir, record.session);
  return [
    `resumed ${name} in ${launched.address} (resume ${counted.resumes} of session ${record.session})`,
    `send it what arrived: coordinate send ${name} "<message>"`,
  ];
});

/**
 * Refuse a domain that has neither a backlog document nor a legacy Markdown backlog. Neither file
 * is read: the document has its own readers, and the legacy file is a pointer only.
 * @param config Config.
 * @param domain Domain.
 * @returns Nothing; refused when the domain was never started.
 */
export const requireBacklog = Effect.fn("requireBacklog")(function* (
  config: Config,
  domain: string,
) {
  const document = stateStore(config.stateDir).location(keys.backlog(domain));
  if ((yield* documentExists(config, domain)) || existsSync(backlogPath(config.backlogDir, domain)))
    return;
  return yield* new Refused({
    message: `no backlog for ${domain} at ${document}; run coordinate start ${domain}`,
  });
});
