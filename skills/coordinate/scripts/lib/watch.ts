import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { Console, Effect, Exit, Fiber, Option, Result, Schema } from "effect";
import { editsClear, findingAdd, readDocument } from "./backlog-doc.ts";
import {
  blockerDomains,
  blockerStates,
  FINDING_DETAIL_SHAPE,
  isAnswer,
  isBlocking,
  isDiscussion,
  parseBlockerRef,
  proseSource,
  questionOf,
} from "./backlog-store/schema.ts";
import { answerDecision } from "./backlog-store/ops.ts";
import type { Backlog, Item, RecordEdit } from "./backlog-store/schema.ts";
import { normalizePersistedWatchEvent } from "./backlog-store/outbox.ts";
import type { Config } from "./config.ts";
import { checkDomainName, L, readEnded, Refused, sessionOf } from "./fleet.ts";
import * as hc from "./herdr.ts";
import { parsePrRef, readPr } from "./pr-activity.ts";
import type { Proc } from "./proc.ts";
import { readSharedPassBatch } from "./forge-share.ts";
import { staleSubscriptionIds } from "./item-staleness.ts";
import {
  clearListenStatus,
  createPrListener,
  listenStatusPath,
  ListenSpawnService,
  listenTargets,
  writeListenStatus,
} from "./pr-listen.ts";
import {
  batchActivities,
  batchKey,
  fullRefreshMs,
  dormant,
  type PassBatch,
  pollDelayMs,
  pollDueAt,
} from "./pr-batch.ts";
import { domainRepos } from "./status.ts";
import { acquireLock, clearStale, markStale, releaseLock, releaseLockSync } from "./watch-lock.ts";
import type { WatchLogEntry, WatchView } from "./watch-terminal.ts";
import {
  capacityItemEligible,
  pruneCapacityWaits,
  readCapacityQueue,
  type CapacityWait,
} from "./capacity-queue.ts";
import {
  canonicalMachine,
  liveDelegateCount,
  localMachine,
  machineDelegateBudget,
  remoteMachineOf,
} from "./delegate-capacity.ts";
import { DEFAULT_DELEGATE_ROLES, resolveEffectiveHarnessPolicy } from "./harness-policy.ts";
import { stateStore } from "./state.ts";
import { updateWaitingIndicatorBestEffort } from "./waiting-indicator.ts";
import { isMinimumReaderVersionError, isOffline, keys, type StoreOffline } from "./state-store.ts";
import { outboxPath } from "./remote-launch.ts";
import { lastLint, LINT_INTERVAL_DAYS, settledWikiPages, wikiCreated } from "./wiki.ts";
import { renewWatchedLease } from "./lease.ts";
import {
  fleetEvents,
  fleetSummary,
  joinFleet,
  LEASE_BLIND_READS,
  LEASE_INTERVAL_MS,
  readFleet,
  readLeaseFleet,
  unattendedAnswerEvents,
  type FleetSnapshot,
  type LeaseSource,
} from "./fleet-watch.ts";
import { markSettled, readSession, retroDue, type RetroMarker } from "./sessions.ts";
import {
  digestDelta,
  readDigest,
  readLastMessage,
  sameDigest,
  type BacklogDigest,
} from "./fleet-digest.ts";
import { environment, ProcessExit } from "./cli-runtime.ts";

/**
 * What the watcher remembers about one delegate terminal.
 */
export type SeenDelegate = { name: string; status: string | undefined; turn: number };

/**
 * What the watcher remembers about one pull request.
 */
export type SeenPr = {
  state: string;
  checks: string;
  review: string;
  url: string;
  /** Absent in cursors and baselines from before drafts were recorded. */
  draft?: boolean | undefined;
  /** The PR's title, for display only; `prEvents` ignores it. Absent in older cursors and baselines. */
  title?: string | undefined;
};

/** A subscription generation's last complete read and current outage. */
export type PrCursor = {
  pr: string;
  status: SeenPr;
  ids: string[];
  error: string | undefined;
  /** The forge's change fingerprint at the last poll: activity lists are re-read only when it moves. */
  fingerprint?: string | undefined;
  /** When the activity lists were last read in full (or the cursor was first fed by a batch), for the six-hour safety net. */
  fullAt?: number | undefined;
  /**
   * The newest creation time among activities that fell out of `ids`: a full read treats an
   * unseen activity at or before it as already seen, so a PR over the id cap re-emits nothing.
   */
  evictedThrough?: string | undefined;
  /** Consecutive polls that found nothing new: pacing slows a quiet PR. */
  quiet?: number | undefined;
  /** The earliest time the next poll is due. */
  nextAt?: number | undefined;
  /** When the last poll ran: a subscription of only stale items waits an hour after it. */
  polledAt?: number | undefined;
};

/** A reminder schedule belongs to one uninterrupted delegate state and turn. */
export type IdleReminder = {
  status: string;
  turn: number;
  since: number;
  next: number;
  interval: number;
};

/**
 * One watcher event before it is queued: its kind, identifying attributes, free-text fields (titles,
 * answers, errors) rendered as child elements, and the action text for the coordinator. A field
 * holding a list renders one child element per entry, such as a settled event's `<wiki>` pages.
 */
export type WatchEventData = {
  kind: string;
  attrs: Record<string, string>;
  fields: Record<string, string | readonly string[]>;
  text: string;
};

/**
 * One pending event with its stable delivery identifier.
 */
export type WatchEvent = WatchEventData & { id: string };

const watchEvent = (
  kind: string,
  attrs: Record<string, string>,
  text = "",
  fields: WatchEventData["fields"] = {},
): WatchEventData => ({ kind, attrs, fields, text });

const oneLine = (value: string): string => value.replace(/[\r\n]+/gu, " ").trim();
const escapeText = (value: string): string =>
  oneLine(value).replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
const escapeAttr = (value: string): string => escapeText(value).replace(/"/gu, "&quot;");

/**
 * Fixed dialog texts of Pi and Claude Code, by kind, checked in order. Each is UI chrome the
 * harness prints itself, not prose an agent writes, so a match is the dialog and not a mention.
 */
const dialogTexts: ReadonlyArray<readonly [kind: string, text: RegExp]> = [
  // Pi's folder trust, Claude Code's folder trust and its project MCP server approval.
  ["trust", /Trust project folder\?|Yes, I trust this folder|Use this MCP server/u],
  // Claude Code's usage limit banner, and its menu for what to do while the limit holds.
  ["limit", /Usage limit reached|What do you want to do\?[\s\S]*Stop and wait for limit to reset/u],
  // Pi's and Claude Code's login method pickers, Pi's browser login, Claude Code's expired login.
  ["login", /Select [\w ]*login method:|Complete login in your browser|Please run \/login/u],
  // Claude Code's tool approval (its footer too), Pi's new model approval.
  [
    "permission",
    /Do you want to (?:proceed|make this edit to)|Allow this \w+[^?\n]*\?|Approve new model\?|Tab to amend/u,
  ],
  // The question tools' options and footers.
  ["question", /n to add notes|Chat about this|Type something\.|Tab to switch questions/u],
];

/**
 * Classify the dialog a blocked terminal shows by the harness's fixed dialog text in the last 15
 * non-blank lines, after dropping separator lines and `[hc]` notes. Scrollback above them is
 * ignored, so a word like "login" in earlier output does not decide the kind.
 * @param screen Terminal screen.
 * @returns `trust`, `limit`, `login`, `permission`, `question` or `unknown`.
 */
export const dialogKind = (screen: string): string => {
  const text = screen
    .split("\n")
    .map((line) => line.trimEnd())
    .filter(
      (line) => line.trim() !== "" && !/^[\s─━╌▔-]+$/u.test(line) && !/^\s*\[hc\]/u.test(line),
    )
    .slice(-15)
    .join("\n");
  return dialogTexts.find(([, pattern]) => pattern.test(text))?.[0] ?? "unknown";
};

/**
 * Render one event as a single-line `<event>` element, escaping every value so free text such as a
 * backlog title cannot close the element or forge another one.
 * @param event Queued event.
 * @returns The element.
 */
export const renderEvent = (event: WatchEvent): string => {
  const attrs = Object.entries({ id: `e${event.id}`, kind: event.kind, ...event.attrs })
    .map(([name, value]) => ` ${name}="${escapeAttr(value)}"`)
    .join("");
  const body = [
    ...Object.entries(event.fields).flatMap(([name, value]) =>
      (typeof value === "string" ? [value] : value).map(
        (entry) => `<${name}>${escapeText(entry)}</${name}>`,
      ),
    ),
    escapeText(event.text),
  ].join("");
  return body === "" ? `<event${attrs}/>` : `<event${attrs}>${body}</event>`;
};

/**
 * A plain one-line summary of an event for the watcher's own terminal view.
 * @param event Queued event.
 * @returns Kind, attribute and field values, then the action text.
 */
export const eventSummary = (event: WatchEvent): string => {
  const head = [event.kind, ...Object.values(event.attrs), ...Object.values(event.fields).flat()]
    .map(oneLine)
    .join(" ");
  const text = oneLine(event.text);
  return text === "" ? head : `${head}: ${text}`;
};

/**
 * Read a persisted outbox entry, wrapping an entry from before events were structured as a
 * `legacy` event whose text is the old line, so a re-armed watcher still delivers it.
 */
const persistedEvent = (entry: WatchEvent | { id: string; line: string }): WatchEvent =>
  normalizePersistedWatchEvent(entry);

/** The watcher's last committed snapshot, separate from its staged update. */
export type WatchSnapshot = {
  delegates: Record<string, SeenDelegate>;
  prs: Record<string, SeenPr>;
  /** Subscription cursors are keyed by immutable generation ID. */
  prCursors: Record<string, PrCursor>;
  /** Last polled generation, for fair bounded rotation. */
  prRotation: string | undefined;
  /**
   * The PR recheck request (`prRecheckRequestedAt`) last acted on, or "" once a read found none.
   * Undefined until the first read, which seeds it silently, so a request that predates this
   * state never fires; a newer one polls every subscription.
   */
  prRecheckHandled: string | undefined;
  /**
   * Due events already fired, keyed `<item id> <date>`.
   */
  due: string[];
  /**
   * Answers already fired, keyed `<item id> <date> #<ordinal> <decision text>`. Null until the first
   * read seeds historical answers; answers whose items remain `answered` still fire on first arm.
   */
  answered: string[] | null;
  /**
   * Whether `answered` holds every user answer read, on items in any status and on findings. A state
   * file from before it existed recorded only answers seen on `answered` items, so its first read
   * seeds the rest instead of firing them.
   */
  answeredComplete: boolean;
  /** Answered keys still awaiting coordinator pickup, with the last notification time. */
  answeredPending: Record<string, number>;
  /**
   * Discussion requests already fired, keyed like answers.
   */
  discussed: string[] | null;
  /**
   * Start requests already fired, keyed `<item id> <request time>`. Only requests still pending
   * are kept, and none is seeded on arm: a pending request is live, so a first read fires it.
   */
  started: string[];
  /**
   * Each item still blocked on the last read, by id, with the blocker refs that held it back. Null
   * until the first read seeds it.
   */
  blocked: Record<string, string[]> | null;
  /**
   * Open items whose blockers have all closed and that were already handled, keyed by
   * `unblockedKey`. Only items still unblocked (or held back only by an unreadable backlog) are
   * kept. Null until a read seeds it, so arming without it (a fresh or lost state file) never fires
   * for items unblocked earlier.
   */
  unblocked: string[] | null;
  /**
   * The user's edits already queued, keyed `<edit id> <time>`. Only edits still in the document are
   * kept; none is seeded on arm, since a pending edit is undelivered.
   */
  edited: string[];
  idle: Record<string, IdleReminder>;
  capacity: Record<string, { order: number; ready: boolean }>;
  /** Last effective policy signature, or its current read error. */
  harnessPolicy: string | undefined;
  /** The last `lint-due` date that fired; absent until the first one. */
  lintDue: string | undefined;
  /** Eligible delegate sessions settled in the domain, each counted once, for every-5th retro sampling. */
  settled: number;
  /** Unattended answered-domain signatures already reported, cleared when no longer applicable. */
  unattendedAnswers: string[];
  /**
   * Machines already reported unreachable in their current outage, so each outage fires once.
   */
  unreachable: string[];
  /** How far each remote delegate's outbox has been applied, by session. */
  remoteOutboxes: Record<string, OutboxCursor>;
};

/** The watcher's committed snapshot, pending events, and recovery point. */
export type WatchState = WatchSnapshot & {
  outbox: WatchEvent[];
  /** Finding lines being added this tick; cleared when the tick commits. */
  outboxIntents: OutboxIntent[];
  nextEventId: number;
  staged: WatchSnapshot | undefined;
};

/**
 * An empty state.
 */
export const emptyState = (): WatchState => ({
  delegates: {},
  prs: {},
  prCursors: {},
  prRotation: undefined,
  prRecheckHandled: undefined,
  due: [],
  answered: null,
  answeredComplete: false,
  answeredPending: {},
  discussed: null,
  started: [],
  blocked: null,
  unblocked: null,
  edited: [],
  idle: {},
  capacity: {},
  harnessPolicy: undefined,
  lintDue: undefined,
  settled: 0,
  unattendedAnswers: [],
  unreachable: [],
  remoteOutboxes: {},
  outbox: [],
  outboxIntents: [],
  nextEventId: 1,
  staged: undefined,
});

/**
 * Events for delegate changes between two snapshots. A delegate that settles (or takes another settled
 * turn) fires; so do blocked, errored and gone ones.
 * @param previous Last snapshot.
 * @param next Current snapshot.
 * @returns Events.
 */
export const delegateEvents = (
  previous: Readonly<Record<string, SeenDelegate>>,
  next: Readonly<Record<string, SeenDelegate>>,
): WatchEventData[] => {
  const lines: WatchEventData[] = [];
  for (const [address, now] of Object.entries(next)) {
    const before = previous[address];
    const changed =
      before === undefined || before.status !== now.status || before.turn !== now.turn;
    if (!changed) continue;
    if (now.status === "blocked")
      lines.push(watchEvent("blocked", { delegate: now.name, address }, "read its terminal"));
    else if (now.status === "error")
      lines.push(watchEvent("error", { delegate: now.name, address }, "read its terminal"));
    else if (
      (now.status === "idle" || now.status === "done") &&
      before !== undefined &&
      (before.status === "working" || before.turn !== now.turn)
    )
      lines.push(
        watchEvent(
          "settled",
          { delegate: now.name, address },
          "read its REPORT.md, verify, then report",
        ),
      );
  }
  for (const [address, before] of Object.entries(previous))
    if (next[address] === undefined)
      lines.push(
        watchEvent(
          "gone",
          { delegate: before.name, address },
          `resume with coordinate resume ${before.name}, or record it ended`,
        ),
      );
  return lines;
};

/**
 * Drop the `gone` events of delegates `coordinate end` ended: their ended records name the address.
 * @param events Delegate events.
 * @param ended Addresses ended records name.
 * @returns The events a coordinator still needs.
 */
export const withoutEndedGone = (
  events: readonly WatchEventData[],
  ended: ReadonlySet<string>,
): WatchEventData[] =>
  events.filter((event) => event.kind !== "gone" || !ended.has(event.attrs.address ?? ""));

/**
 * How long after the window last focused a coordinator's tab the manager holds that coordinator's
 * settle and blocked events, taking the focus as the user working in it.
 */
export const USER_ACTIVE_MS = 10 * 60_000;

/** How long after a delegate's terminal starts no idle reminder fires: it is still starting up. */
export const LAUNCH_QUIET_MS = 120_000;

/** What an idle reminder reads about one delegate terminal. */
export type IdleDetail = {
  session: string;
  statusMs: number | undefined;
  createdMs?: number | undefined;
};

/** Calculate idle reminders with an injected clock. */
export const idleEvents = (
  delegates: Readonly<Record<string, SeenDelegate>>,
  details: Readonly<Record<string, IdleDetail>>,
  items: readonly Item[],
  reminders: Record<string, IdleReminder>,
  now: number,
): WatchEventData[] => {
  const lines: WatchEventData[] = [];
  for (const address of Object.keys(reminders))
    if (delegates[address] === undefined) delete reminders[address];
  for (const [address, delegate] of Object.entries(delegates)) {
    if (delegate.status !== "idle" && delegate.status !== "done" && delegate.status !== "blocked") {
      delete reminders[address];
      continue;
    }
    const detail = details[address];
    if (detail?.createdMs !== undefined && now - detail.createdMs < LAUNCH_QUIET_MS) {
      delete reminders[address];
      continue;
    }
    const associated = detail?.session
      ? items.filter((item) => item.delegates.some((ref) => ref.session === detail.session))
      : [];
    const suppressed =
      associated.length > 0 &&
      associated.every(
        (item) =>
          item.status === "parked" ||
          item.status === "in-review" ||
          (item.status === "waiting-user" && item.ask !== null),
      );
    if (suppressed) {
      delete reminders[address];
      continue;
    }
    let reminder = reminders[address];
    if (!reminder || reminder.status !== delegate.status || reminder.turn !== delegate.turn) {
      reminder = {
        status: delegate.status,
        turn: delegate.turn,
        since: detail?.statusMs ?? now,
        next: now,
        interval: 15,
      };
      reminders[address] = reminder;
    }
    if (now < reminder.next) continue;
    const minutes = Math.max(0, now - reminder.since) / 60_000;
    if (delegate.status === "blocked" && minutes === 0) {
      reminder.next = now + reminder.interval * 60_000;
      continue;
    }
    const age =
      minutes < 60
        ? `${Math.round(minutes)}m`
        : minutes < 60 * 48
          ? `${Math.round(minutes / 60)}h`
          : `${Math.round(minutes / 1440)}d`;
    const next =
      delegate.status === "blocked"
        ? `read its terminal with hc read ${address}`
        : "read its REPORT.md and give it a next step or end it";
    lines.push(watchEvent("idle", { delegate: delegate.name, address, age }, next));
    reminder.next = now + reminder.interval * 60_000;
    reminder.interval = Math.min(reminder.interval * 2, 60);
  }
  return lines;
};

/**
 * Events for PR changes. Only PRs seen before fire, so arming never floods with history.
 * @param previous Last snapshot.
 * @param next Current snapshot.
 * @returns Events.
 */
export const prEvents = (
  previous: Readonly<Record<string, SeenPr>>,
  next: Readonly<Record<string, SeenPr>>,
): WatchEventData[] => {
  const lines: WatchEventData[] = [];
  for (const [key, now] of Object.entries(next)) {
    const change = (name: string, text = "") =>
      lines.push(watchEvent("pr", { pr: key, change: name, url: now.url }, text));
    const before = previous[key];
    if (before === undefined) continue;
    if (before.state === "open" && now.state === "merged") change("merged", "sweep its worktree");
    else if (before.state === "open" && now.state === "closed") change("closed-unmerged");
    if (now.state !== "open") continue;
    if (before.draft === true && now.draft === false) change("ready-for-review");
    if (now.checks === "fail" && before.checks !== "fail") change("checks-failed");
    if (now.review === "changes_requested" && before.review !== "changes_requested")
      change("changes-requested");
    if (now.review === "approved" && before.review !== "approved") change("approved");
  }
  return lines;
};

/**
 * A one-line count of the fleet, printed beside a settle event.
 * @param delegates Current snapshot.
 * @returns The status beat.
 */
export const statusBeat = (delegates: Readonly<Record<string, SeenDelegate>>): WatchEventData => {
  const counts = new Map<string, number>();
  for (const delegate of Object.values(delegates))
    counts.set(
      delegate.status ?? "no status",
      (counts.get(delegate.status ?? "no status") ?? 0) + 1,
    );
  const parts = [...counts]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([status, count]) => `${count} ${status}`);
  return watchEvent(
    "status",
    { fleet: parts.length === 0 ? "no live delegates" : parts.join(", ") },
    "give the user a short status in your next reply",
  );
};

type SettleMark = { session: string; retro: RetroMarker | undefined };

/**
 * Decide retro sampling for each settled event: count each eligible delegate session once toward
 * the domain's settled counter, and add `retro="due"`, `reason`, `session` and, for a re-retro,
 * `since-turn` when a retro is due. Retro sessions are left unchanged and do not count.
 * @param stateDir State dir.
 * @param events Delegate events of this tick.
 * @param delegates Current snapshot, for each settle's turn.
 * @param settled The domain's settled-delegate counter before this tick.
 * @param now Clock, for the marker time.
 * @returns The events, the new counter, and the session writes to make once the events are committed.
 */
const sampleRetros = Effect.fn("sampleRetros")(function* (
  stateDir: string,
  events: readonly WatchEventData[],
  delegates: Readonly<Record<string, SeenDelegate>>,
  settled: number,
  now: number,
) {
  let count = settled;
  const marks: SettleMark[] = [];
  const sampled: WatchEventData[] = [];
  const warnings: WatchEventData[] = [];
  for (const event of events) {
    const address = event.attrs.address ?? "";
    const terminal =
      event.kind === "settled"
        ? yield* hc.get(address).pipe(Effect.catch(() => Effect.succeed(undefined)))
        : undefined;
    const session = terminal ? sessionOf(terminal) : "";
    if (session === "") {
      sampled.push(event);
      continue;
    }
    const state = yield* readSession(stateDir, session).pipe(
      Effect.catchTag("BacklogError", (error) =>
        Effect.succeed(
          watchEvent(
            "session-unreadable",
            { session },
            "a delegate's session state could not be read, so its settle is not counted toward a retro; fix or remove the file",
            { error: error.message },
          ),
        ),
      ),
    );
    if ("kind" in state) {
      warnings.push(state);
      sampled.push(event);
      continue;
    }
    if (state.isRetro === true) {
      sampled.push(event);
      continue;
    }
    if (state.counted !== true) count += 1;
    const due = retroDue(state, state.counted !== true && count % 5 === 0);
    const turn = delegates[address]?.turn ?? 0;
    marks.push({
      session,
      retro:
        due === undefined
          ? undefined
          : { turn, reason: due.reason, at: new Date(now).toISOString() },
    });
    sampled.push(
      due === undefined
        ? event
        : {
            ...event,
            attrs: {
              ...event.attrs,
              retro: "due",
              reason: due.reason,
              session,
              ...(due.since === undefined ? {} : { "since-turn": String(due.since) }),
            },
          },
    );
  }
  return { events: sampled, settled: count, marks, warnings };
});

const CLOSED: ReadonlySet<Item["status"]> = new Set(["done", "dismissed"]);

/**
 * Produce one coalesced wake for the oldest eligible queued launch per target machine.
 * @param entries Current capacity queue entries.
 * @param observations Live and budget counts by machine; missing entries mean the machine could not be checked.
 * @param previous Previously committed readiness state.
 * @returns Wake events and the next durable readiness snapshot.
 */
export const capacityWakeEvents = (
  entries: readonly CapacityWait[],
  observations: Readonly<Record<string, { live: number; budget: number } | undefined>>,
  previous: Readonly<Record<string, { order: number; ready: boolean }>>,
): { events: WatchEventData[]; capacity: Record<string, { order: number; ready: boolean }> } => {
  const oldestByMachine = new Map<string, CapacityWait>();
  for (const entry of entries.toSorted((left, right) => left.order - right.order))
    if (!oldestByMachine.has(entry.machine)) oldestByMachine.set(entry.machine, entry);
  const capacity: Record<string, { order: number; ready: boolean }> = {};
  const events: WatchEventData[] = [];
  for (const [machine, entry] of oldestByMachine) {
    const observed = observations[machine];
    if (observed === undefined) {
      if (previous[machine] !== undefined) capacity[machine] = previous[machine];
      continue;
    }
    const ready = observed.live < observed.budget;
    capacity[machine] = { order: entry.order, ready };
    if (ready && (previous[machine]?.order !== entry.order || previous[machine]?.ready !== true))
      events.push(
        watchEvent(
          "capacity",
          { machine, item: entry.item, order: String(entry.order) },
          "retry it with coordinate delegate --retry-queued; the regular budget gate still applies",
        ),
      );
  }
  return { events, capacity };
};

const DAY_MS = 86_400_000;

/**
 * The weekly wiki-hygiene event: once the latest lapsed interval since the last marked lint (or,
 * before any, the wiki's creation) is due on or before `today`, fire it unless that due date, or
 * a later one, already fired. Only the latest lapsed date fires, so weeks missed while no watcher
 * ran do not flood.
 * @param base The last lint date, or the wiki's creation date; undefined when there is no wiki.
 * @param last The last lint date, or undefined when none is recorded.
 * @param today Today, `YYYY-MM-DD`.
 * @param fired The last due date that fired.
 * @returns The events and the fired due date to keep.
 */
const lintDueEvents = (
  base: string | undefined,
  last: string | undefined,
  today: string,
  fired: string | undefined,
) => {
  if (base === undefined) return { events: [], fired };
  const start = Date.parse(`${base}T00:00:00Z`);
  const days = Math.floor((Date.parse(`${today}T00:00:00Z`) - start) / DAY_MS);
  const intervals = Math.floor(days / LINT_INTERVAL_DAYS);
  if (!Number.isFinite(intervals) || intervals < 1) return { events: [], fired };
  const due = new Date(start + intervals * LINT_INTERVAL_DAYS * DAY_MS).toISOString().slice(0, 10);
  if (fired !== undefined && fired >= due) return { events: [], fired };
  return {
    events: [
      watchEvent(
        "lint-due",
        { due, last: last ?? "never" },
        "run wiki lint, close stale findings and look for contradictions between pages, then run wiki lint --mark",
      ),
    ],
    fired: due,
  };
};

/** Keep the fired keys (`<record id> ...`) whose record is still in the backlog. */
const pruneFired = (fired: readonly string[], recordIds: ReadonlySet<string>) =>
  fired.filter((key) => recordIds.has(key.split(" ", 1)[0] ?? ""));

/**
 * Due events for open items due on or before `today`, oldest first, skipping keys already fired.
 * The key is the item id plus its date, so a title edit never re-fires and a new date fires once.
 * Fired keys are only ever added, so a date that fired once never fires again.
 */
const dueEvents = (items: readonly Item[], today: string, fired: readonly string[]) => {
  const due = items
    .filter((item) => !CLOSED.has(item.status) && item.due !== null && item.due <= today)
    .toSorted((a, b) => (a.due ?? "").localeCompare(b.due ?? ""));
  const seen = new Set(fired);
  const fresh = due.filter((item) => !seen.has(`${item.id} ${item.due}`));
  return {
    events: fresh.map((item) =>
      watchEvent("due", { item: item.id, due: item.due ?? "" }, "", { title: item.title }),
    ),
    fired: [...fired, ...fresh.map((item) => `${item.id} ${item.due}`)],
  };
};

/**
 * Key each dated answer of one record. Decisions are dated by day, so the same answer twice in a day
 * needs its ordinal to stay distinct.
 */
const keyedAnswers = <T extends { text: string; at: string }>(
  id: string,
  entries: readonly T[],
) => {
  const seen = new Map<string, number>();
  return entries.map((entry) => {
    const base = `${id} ${entry.at} ${entry.text}`;
    const ordinal = (seen.get(base) ?? 0) + 1;
    seen.set(base, ordinal);
    return { ...entry, key: `${id} ${entry.at} #${ordinal} ${entry.text}` };
  });
};

const ANSWERED_REDELIVERY_MS = 10 * 60_000;

/**
 * Answers awaiting coordinator pickup: every user answer not relayed by the coordinator, on an item
 * or a finding, fires once when first read, whatever status its record has moved to since. The
 * latest one on an item still `answered` also redelivers every ten minutes until the status moves
 * on or the coordinator records any later decision on the item (it has picked the answer up).
 * Coordinator-authored answers are ignored. A first read still fires the answers items hold as
 * `answered` so an arm cannot lose them, and seeds the rest silently; so does a state file from a
 * watcher that only recorded answers seen on `answered` items (`complete` false), so upgrading
 * never replays history.
 */
const answeredEvents = (
  backlog: Pick<Backlog, "items" | "findings">,
  fired: readonly string[] | null,
  complete: boolean,
  pending: Readonly<Record<string, number>>,
  now: number,
) => {
  const itemAnswers = backlog.items.flatMap((item) =>
    keyedAnswers(
      item.id,
      item.decided.flatMap(({ text, at, source, relayed }, index) =>
        isAnswer(text) && source !== "coordinator"
          ? [{ text, at, relayed, recorded: index < item.decided.length - 1 }]
          : [],
      ),
    ).map(({ key, text, relayed, recorded }) => ({
      key,
      item: item.id,
      // The coordinator wrote a decision after the answer, so it has picked the answer up.
      answeredStatus: item.status === "answered" && !recorded,
      relayed,
      event: watchEvent("answered", { item: item.id }, "", { title: item.title, answer: text }),
    })),
  );
  const findingAnswers = backlog.findings.flatMap((finding) =>
    keyedAnswers(
      finding.id,
      (finding.answered ?? []).map((entry) => ({
        text: answerDecision(questionOf(entry), entry.answer ?? entry.answerMarkdown ?? ""),
        at: entry.answeredAt,
        relayed: entry.relayed,
      })),
    ).map(({ key, text, relayed }) => ({
      key,
      relayed,
      event: watchEvent("answered", { finding: finding.id }, "", {
        title: finding.title,
        answer: text,
      }),
    })),
  );
  const answers = [...itemAnswers, ...findingAnswers];
  const latest = new Map<string, string>();
  for (const answer of itemAnswers) if (answer.answeredStatus) latest.set(answer.item, answer.key);
  // A relayed answer supersedes any older answer still pending, but is never delivered itself.
  const current = new Set(
    itemAnswers
      .filter(({ item, key, relayed }) => !relayed && latest.get(item) === key)
      .map(({ key }) => key),
  );
  const userAnswers = answers.filter(({ relayed }) => !relayed);
  const answeredPending = Object.fromEntries(
    Object.entries(pending).filter(([key]) => current.has(key)),
  );
  if (fired === null)
    return {
      events: userAnswers.filter(({ key }) => current.has(key)).map(({ event }) => event),
      fired: userAnswers.map(({ key }) => key),
      answeredPending: Object.fromEntries([...current].map((key) => [key, now])),
    };
  const seen = new Set(fired);
  const events: WatchEventData[] = [];
  for (const answer of userAnswers) {
    const fresh = !seen.has(answer.key);
    if (!current.has(answer.key)) {
      if (fresh && complete) events.push(answer.event);
      continue;
    }
    const last = answeredPending[answer.key];
    if (fresh || last === undefined || now - last >= ANSWERED_REDELIVERY_MS) {
      events.push(answer.event);
      answeredPending[answer.key] = now;
    }
  }
  return {
    events,
    fired: [...fired, ...userAnswers.filter(({ key }) => !seen.has(key)).map(({ key }) => key)],
    answeredPending,
  };
};

/**
 * Discussion events for requests recorded since the last read, in document order, skipping keys
 * already fired. A null snapshot seeds existing events without notifying on arm.
 */
const discussionEvents = (
  backlog: Pick<Backlog, "items" | "findings">,
  fired: readonly string[] | null,
) => {
  const itemDiscussions = backlog.items.flatMap((item) => {
    const seen = new Map<string, number>();
    return item.decided
      .flatMap(({ text, at }) => (isDiscussion(text) ? [{ text, at }] : []))
      .map((decision) => {
        const base = `${item.id} ${decision.at} ${decision.text}`;
        const ordinal = (seen.get(base) ?? 0) + 1;
        seen.set(base, ordinal);
        return {
          key: `${item.id} ${decision.at} #${ordinal} ${decision.text}`,
          event: watchEvent("discuss", { item: item.id }, "", {
            title: item.title,
            request: decision.text.slice("Discuss ".length),
          }),
        };
      });
  });
  const findingDiscussions = backlog.findings.flatMap((finding) => {
    const seen = new Map<string, number>();
    return (finding.discussions ?? []).map(({ text, at }) => {
      const base = `${finding.id} ${at} ${text}`;
      const ordinal = (seen.get(base) ?? 0) + 1;
      seen.set(base, ordinal);
      return {
        key: `${finding.id} ${at} #${ordinal} ${text}`,
        event: watchEvent("discuss", { finding: finding.id }, "", {
          title: finding.title,
          request: text.startsWith("Discuss ") ? text.slice("Discuss ".length) : text,
        }),
      };
    });
  });
  const discussions = [...itemDiscussions, ...findingDiscussions];
  if (fired === null) return { events: [], fired: discussions.map((entry) => entry.key) };
  const seen = new Set(fired);
  const fresh = discussions.filter((entry) => !seen.has(entry.key));
  return {
    events: fresh.map((entry) => entry.event),
    fired: [...fired, ...fresh.map((entry) => entry.key)],
  };
};

/**
 * Start events for the user's pending start requests (`item start`, the Backlog panel's Start),
 * in document order, skipping keys already fired. Unlike answers and discussions, a request is
 * pending state rather than history, so a first read fires every pending one instead of seeding
 * it, and the fired keys keep only requests still pending. A new request after one clears has a
 * new time, so it fires again. A note given with Start rides as a `<note>` child.
 */
export const startEvents = (items: readonly Item[], fired: readonly string[]) => {
  const pending = items.flatMap((item) =>
    item.startRequested === undefined
      ? []
      : [
          {
            key: `${item.id} ${item.startRequested.at}`,
            event: watchEvent(
              "start",
              { item: item.id },
              "the user asked you to start this item: route it per the skill and policies",
              {
                title: item.title,
                requested: item.startRequested.at,
                ...(item.startRequested.noteMarkdown === undefined
                  ? {}
                  : { note: item.startRequested.noteMarkdown }),
              },
            ),
          },
        ],
  );
  const seen = new Set(fired);
  return {
    events: pending.filter((entry) => !seen.has(entry.key)).map((entry) => entry.event),
    fired: pending.map((entry) => entry.key),
  };
};

/**
 * The key an unblocked item is handled under: its id and its blockers' ids. A blocker's domain is
 * left out, so renaming that domain (which rewrites `old:iN` to `new:iN`) keeps the key. The known
 * cost: swapping one closed blocker for another with the same id in a different domain (closed
 * `ops:i1` for closed `web:i1`) between two reads fires nothing.
 * @param id The item's id.
 * @param refs Its blocker refs.
 * @returns The key.
 */
const unblockedKey = (id: string, refs: readonly string[]): string =>
  `${id} ${refs
    .map((ref) => parseBlockerRef(ref)?.id ?? ref)
    .toSorted()
    .join(",")}`;

/**
 * Unblocked events, one per open item whose current blockers have all closed, in document order.
 * A blocker counts as closed once its item is done or dismissed, or gone from its backlog
 * (archived); one whose backlog cannot be read still blocks. Each item fires once per blocker set,
 * deduped through `fired`, whether or not a read saw it blocked: a blocker already closed when
 * `--blocked-by` named it, set and closed between two reads, or left as the only kind after
 * `--unblock` removed the open ones, still fires.
 *
 * `fired` null (a first arm, or a lost state file) seeds every unblocked item without firing, except
 * one the last read saw blocked (`blocked`, kept by a state file from before `fired`). An item held
 * back only by an unreadable backlog is seeded too, by its key, so it stays quiet if that backlog
 * later reads closed and fires if it reads open first. An unreadable blocker is recorded in
 * `blocked` only when it held the item on the last read, and an item held back only by unreadable
 * blockers keeps its `fired` key, so a backlog that cannot be read for a while neither refires a
 * handled item nor seeds a closed one as blocked.
 *
 * Each blocker rides as a `<resolved>` child with its state and outcome; a dismissed one is also
 * named in `<dismissed>`, since the work it stood for may not have happened.
 * @param backlog The domain's backlog.
 * @param other Another domain's backlog, undefined when it could not be read.
 * @param blocked The items blocked on the last read, or null before the first.
 * @param fired The unblocked items already handled, or null before the first read.
 * @returns The events, the items still blocked, and the unblocked items handled.
 */
export const unblockedEvents = (
  backlog: Backlog,
  other: (domain: string) => Pick<Backlog, "items"> | undefined,
  blocked: Readonly<Record<string, readonly string[]>> | null,
  fired: readonly string[] | null,
) => {
  const still: Record<string, string[]> = {};
  const handled: string[] = [];
  const seen = fired ?? [];
  const events: WatchEventData[] = [];
  for (const item of backlog.items) {
    if (item.status === "done" || item.status === "dismissed") continue;
    const states = blockerStates(item, backlog, other);
    if (states.length === 0) continue;
    const before = blocked?.[item.id] ?? [];
    const key = unblockedKey(
      item.id,
      states.map((blocker) => blocker.ref),
    );
    if (states.some(isBlocking)) {
      const holding = states
        .filter((blocker) =>
          blocker.state === "unknown" ? before.includes(blocker.ref) : isBlocking(blocker),
        )
        .map((blocker) => blocker.ref);
      if (holding.length > 0) still[item.id] = holding;
      if (states.every((blocker) => blocker.state !== "open")) {
        handled.push(...seen.filter((kept) => kept.startsWith(`${item.id} `)));
        if (fired === null && holding.length === 0) handled.push(key);
      }
      continue;
    }
    handled.push(key);
    if (seen.includes(key)) continue;
    if (fired === null && !states.some((blocker) => before.includes(blocker.ref))) continue;
    const dismissed = states.filter((blocker) => blocker.state === "dismissed");
    events.push(
      watchEvent(
        "unblocked",
        { item: item.id },
        dismissed.length === 0
          ? "every item this one waited on has closed: route it per the skill and policies"
          : "every item this one waited on has closed, but a blocker was dismissed rather than done: check the item still stands, then route it per the skill and policies",
        {
          title: item.title,
          resolved: states.map((blocker) => {
            const outcome =
              blocker.item === undefined
                ? ""
                : proseSource(blocker.item.outcome, blocker.item.outcomeMarkdown);
            return `${blocker.ref} ${blocker.state}${outcome === "" ? "" : `: ${outcome}`}`;
          }),
          ...(dismissed.length === 0
            ? {}
            : { dismissed: dismissed.map((blocker) => blocker.ref).join(", ") }),
        },
      ),
    );
  }
  return { events, blocked: still, unblocked: handled };
};

/**
 * How much of an edit's old or new text an `edited` event carries; the new text stays in the
 * document, so a longer value is cut with an ellipsis.
 */
export const EDIT_TEXT_LIMIT = 2000;

const clip = (value: string): string =>
  value.length > EDIT_TEXT_LIMIT ? `${value.slice(0, EDIT_TEXT_LIMIT)}…` : value;

/**
 * Edited events for the user's pending edits (the Backlog panel's Edit and Delete), in document
 * order, skipping keys already queued. Like start requests, a pending edit is undelivered state, so
 * a first read queues every pending one, and the queued keys keep only edits still pending.
 * @param edits The document's pending edits.
 * @param fired Keys already queued.
 * @returns The events to queue and the keys queued so far.
 */
export const editEvents = (edits: readonly RecordEdit[], fired: readonly string[]) => {
  const pending = edits.map((edit) => ({
    key: `${edit.id} ${edit.at}`,
    event: watchEvent(
      "edited",
      {
        change: edit.id,
        record: edit.record,
        field: edit.field,
        action: edit.new === null ? "delete" : "edit",
      },
      "the user changed this record: adjust any running work or brief that relied on the old text",
      {
        ...(edit.old === null ? {} : { old: clip(edit.old) }),
        ...(edit.new === null ? {} : { new: clip(edit.new) }),
        at: edit.at,
      },
    ),
  }));
  const seen = new Set(fired);
  return {
    events: pending.filter((entry) => !seen.has(entry.key)).map((entry) => entry.event),
    fired: pending.map((entry) => entry.key),
  };
};

/**
 * The watcher's snapshot for a domain.
 * @param stateDir State dir.
 * @param domain Domain.
 * @returns Path.
 */
export const statePath = (stateDir: string, domain: string): string =>
  join(stateDir, "watch", `${domain}.json`);

const readState = (path: string) =>
  Effect.promise(async (): Promise<WatchState | undefined> => {
    if (!existsSync(path)) return undefined;
    try {
      const parsed = JSON.parse(await readFile(path, "utf8")) as Partial<WatchState>;
      return {
        delegates: parsed.delegates ?? {},
        prs: parsed.prs ?? {},
        prCursors: parsed.prCursors ?? {},
        prRotation: parsed.prRotation,
        prRecheckHandled: parsed.prRecheckHandled,
        due: parsed.due ?? [],
        answered: parsed.answered ?? null,
        answeredComplete: parsed.answeredComplete ?? false,
        answeredPending: parsed.answeredPending ?? {},
        discussed: parsed.discussed ?? null,
        started: parsed.started ?? [],
        blocked: parsed.blocked ?? null,
        unblocked: parsed.unblocked ?? null,
        edited: parsed.edited ?? [],
        idle: parsed.idle ?? {},
        capacity: parsed.capacity ?? {},
        harnessPolicy: parsed.harnessPolicy,
        lintDue: parsed.lintDue,
        settled: parsed.settled ?? 0,
        unattendedAnswers: parsed.unattendedAnswers ?? [],
        unreachable: parsed.unreachable ?? [],
        remoteOutboxes: parsed.remoteOutboxes ?? {},
        outbox: (parsed.outbox ?? []).map(persistedEvent),
        outboxIntents: parsed.outboxIntents ?? [],
        nextEventId: parsed.nextEventId ?? 1,
        staged: parsed.staged,
      };
    } catch {
      return undefined;
    }
  });

/**
 * The watcher's cursor for each PR subscription, by subscription id. Read-only: no lock is taken,
 * and a missing or unreadable state file reads as none. A cursor may predate any later field.
 * @param config Coordinate config.
 * @param domain Domain name.
 * @returns The cursors by subscription id.
 */
export const readPrCursors = Effect.fn("readPrCursors")(function* (config: Config, domain: string) {
  yield* checkDomainName(domain);
  const state = yield* readState(statePath(config.stateDir, domain));
  return (state?.prCursors ?? {}) as Record<string, PrCursor | undefined>;
});

/**
 * The latest status the watcher saw for each PR subscription, by subscription id. Read-only: no
 * lock is taken, and a missing or unreadable state file, or a cursor with no usable status, adds
 * nothing.
 * @param config Coordinate config.
 * @param domain Domain name.
 * @returns The seen status by subscription id.
 */
export const latestPrStatuses = Effect.fn("latestPrStatuses")(function* (
  config: Config,
  domain: string,
) {
  const cursors = yield* readPrCursors(config, domain);
  const seen: Record<string, SeenPr> = {};
  for (const [id, cursor] of Object.entries(cursors)) {
    const status = cursor?.status;
    if (typeof status?.state === "string" && typeof status.url === "string") seen[id] = status;
  }
  return seen;
});

/**
 * Show the events the watcher has queued but not yet delivered to the coordinator. Read-only: no
 * lock is taken and nothing is written, so a missing or unreadable state file shows no events.
 * @param config Coordinate config.
 * @param domain Domain name.
 * @param json Print `{ domain, events, unreachable }` as JSON; unreachable names machines hosting
 * delegates that the latest successful watcher check found disconnected.
 * @returns Output lines.
 */
export const showOutbox = Effect.fn("showOutbox")(function* (
  config: Config,
  domain: string,
  json: boolean,
) {
  yield* checkDomainName(domain);
  const state = yield* readState(statePath(config.stateDir, domain));
  const events = (state?.outbox ?? []).map(({ id, kind, attrs, fields, text }) => ({
    id,
    kind,
    attrs,
    fields,
    text,
  }));
  if (json) return [JSON.stringify({ domain, events, unreachable: state?.unreachable ?? [] })];
  if (events.length === 0) return [`no undelivered watcher events in ${domain}`];
  return events.map((event) => `e${event.id} ${eventSummary(event)}`);
});

/**
 * Read the latest watcher snapshot's unreachable machines without loading or rendering its outbox.
 * @param config Coordinate config.
 * @param domain Domain name.
 * @returns Unique, sorted machine names, or an empty list when the snapshot is unreadable.
 */
export const readUnreachableMachines = Effect.fn("readUnreachableMachines")(function* (
  config: Config,
  domain: string,
) {
  yield* checkDomainName(domain);
  const state = yield* readState(statePath(config.stateDir, domain));
  const unreachable = state?.unreachable;
  if (!Array.isArray(unreachable)) return [];
  return [
    ...new Set(
      unreachable.filter(
        (machine): machine is string => typeof machine === "string" && machine !== "",
      ),
    ),
  ].toSorted();
});

/** The watch state file could not be written; the loop retries on its next tick. */
export class StateWriteFailed extends Schema.TaggedError<StateWriteFailed>()("StateWriteFailed", {
  message: Schema.String,
}) {}

const writeState = (path: string, state: WatchState) =>
  Effect.tryPromise({
    try: () => writeStateFile(path, state),
    catch: (error) =>
      new StateWriteFailed({ message: error instanceof Error ? error.message : String(error) }),
  });

const writeStateFile = async (path: string, state: WatchState) => {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  let created = false;
  let renamed = false;
  try {
    const file = await open(temporary, "wx", 0o600);
    created = true;
    try {
      await file.writeFile(`${JSON.stringify(state, null, 1)}\n`);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
    renamed = true;
    const parent = await open(directory, "r");
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
  } finally {
    if (created && !renamed) await unlink(temporary).catch(() => undefined);
  }
};

/**
 * Carry a remote delegate through its machine's outage: a machine that is not connected lists none
 * of its terminals, so its delegates keep their last state instead of reading as gone. Each machine
 * hosting a delegate fires one `machine-unreachable` event per outage.
 * @param previous Last delegate snapshot.
 * @param listed Delegates listed now.
 * @param down Machines Herdr lists as not connected.
 * @param reported Machines already reported in their current outage.
 * @returns The delegate snapshot, the outage events, and the machines now reported.
 */
export const outageEvents = (
  previous: Readonly<Record<string, SeenDelegate>>,
  listed: Readonly<Record<string, SeenDelegate>>,
  down: readonly string[],
  reported: readonly string[],
) => {
  const delegates: Record<string, SeenDelegate> = { ...listed };
  for (const [address, seen] of Object.entries(previous)) {
    const machine = remoteMachineOf(address);
    if (machine !== undefined && down.includes(machine) && delegates[address] === undefined)
      delegates[address] = seen;
  }
  const hosting = new Set(Object.keys(delegates).map(remoteMachineOf));
  const unreachable = down.filter((machine) => hosting.has(machine)).toSorted();
  const events = unreachable
    .filter((machine) => !reported.includes(machine))
    .map((machine) =>
      watchEvent(
        "machine-unreachable",
        { machine },
        "its delegates keep their last state until it reconnects",
      ),
    );
  return { delegates, events, unreachable };
};

/**
 * How far the watcher has applied one remote delegate's outbox: whole lines read, and where the file
 * is. `address` is null once the delegate is gone and its outbox was read a last time; a resume
 * under the same session picks the cursor up again.
 */
export type OutboxCursor = {
  delegate: string;
  machine: string;
  path: string;
  address: string | null;
  read: number;
};

/**
 * A finding line about to be added, saved before the backlog write so a watcher stopped between
 * that write and committing its cursor recognizes the finding instead of adding it again.
 */
export type OutboxIntent = { session: string; line: number; at: string };

type OutboxLine =
  | { type: "notify"; text: string }
  | {
      type: "finding";
      kind: "issue" | "opportunity";
      title: string;
      detail: string | undefined;
      detailMarkdown: string;
      path: string | undefined;
      from: string | undefined;
    }
  | { type: "invalid"; error: string };

const parseOutboxLine = (line: string): OutboxLine => {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return { type: "invalid", error: "not a JSON object" };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return { type: "invalid", error: "not a JSON object" };
  const record = value as Record<string, unknown>;
  const text = (key: string): string | undefined => {
    const field = record[key];
    return typeof field === "string" && field.trim() !== "" ? field : undefined;
  };
  if (record.type === "notify") {
    const said = text("text");
    return said === undefined
      ? { type: "invalid", error: "a notify line needs text" }
      : { type: "notify", text: said };
  }
  if (record.type === "finding") {
    if (record.kind !== "issue" && record.kind !== "opportunity")
      return { type: "invalid", error: "a finding line needs kind issue or opportunity" };
    const title = text("title");
    if (title === undefined) return { type: "invalid", error: "a finding line needs a title" };
    const detailMarkdown = text("detailMarkdown");
    if (detailMarkdown === undefined)
      return {
        type: "invalid",
        error: `a finding line needs detailMarkdown: ${FINDING_DETAIL_SHAPE}`,
      };
    return {
      type: "finding",
      kind: record.kind,
      title,
      detail: text("detail"),
      detailMarkdown,
      path: text("path"),
      from: text("from"),
    };
  }
  return {
    type: "invalid",
    error: typeof record.type === "string" ? `unknown type ${record.type}` : "a line needs a type",
  };
};

/**
 * Drain each remote delegate's outbox (`OUTBOX.jsonl` in its scratch folder on its machine) into
 * the backlog: a finding line becomes an open finding whose source is the delegate, a notify line
 * becomes a `notify` event, and a line that cannot be applied becomes a `delegate-outbox-invalid` event.
 * Only newline-terminated lines count, so a line still being written waits. A machine that is down
 * or a file that cannot be read keeps its cursor for the next tick.
 * @param config Config.
 * @param domain Domain.
 * @param tick This tick's delegate snapshot (`delegates`), the machines Herdr lists as not
 * connected (`down`), the cursors by session from the last committed snapshot (`cursors`), the
 * finding lines a stopped watcher may already have added (`intents`), the clock for each new
 * finding's time (`now`), and `recordIntent`, which saves an intent durably before its finding is
 * added.
 * @returns The new cursors and the events to queue with them.
 */
export const drainOutboxes = Effect.fn("drainOutboxes")(function* (
  config: Config,
  domain: string,
  tick: {
    delegates: Readonly<Record<string, SeenDelegate>>;
    down: readonly string[];
    cursors: Readonly<Record<string, OutboxCursor>>;
    intents: readonly OutboxIntent[];
    now: () => number;
    recordIntent: (intent: OutboxIntent) => Effect.Effect<void>;
  },
) {
  const { delegates, down, cursors, intents, now, recordIntent } = tick;
  const next: Record<string, OutboxCursor> = Object.fromEntries(
    Object.entries(cursors).map(([session, cursor]) => [session, { ...cursor }]),
  );
  const tracked = new Set(Object.values(next).map((cursor) => cursor.address));
  for (const [address, seen] of Object.entries(delegates)) {
    const machine = remoteMachineOf(address);
    if (machine === undefined || down.includes(machine) || tracked.has(address)) continue;
    const terminal = yield* hc.get(address).pipe(Effect.catch(() => Effect.succeed(undefined)));
    const worktree = terminal?.labels[L.worktree];
    const session = terminal === undefined ? "" : sessionOf(terminal);
    if (worktree === undefined || session === "") continue;
    const known = next[session];
    next[session] = known
      ? { ...known, delegate: seen.name, address }
      : { delegate: seen.name, machine, path: outboxPath(worktree), address, read: 0 };
  }
  const events: WatchEventData[] = [];
  for (const [session, cursor] of Object.entries(next)) {
    if (cursor.address === null || down.includes(cursor.machine)) continue;
    const address = cursor.address;
    const read = yield* hc.readFileOn(cursor.machine, cursor.path).pipe(Effect.result);
    if (Result.isFailure(read)) continue;
    const complete = (read.success ?? "").split("\n").slice(0, -1);
    const attrs = { delegate: cursor.delegate, address };
    // A backlog that cannot be written stops this outbox at that line, to retry next tick.
    let stopped: number | undefined;
    for (let index = cursor.read; index < complete.length; index += 1) {
      const raw = (complete[index] ?? "").trim();
      if (raw === "") continue;
      const line = index + 1;
      const parsed = parseOutboxLine(raw);
      const invalid = (error: string) =>
        watchEvent(
          "delegate-outbox-invalid",
          { ...attrs, line: String(line) },
          "skipped; ask the delegate to append a corrected line",
          { error },
        );
      if (parsed.type === "invalid") {
        events.push(invalid(parsed.error));
        continue;
      }
      if (parsed.type === "notify") {
        events.push(watchEvent("notify", attrs, parsed.text));
        continue;
      }
      const source = `delegate:${cursor.delegate}`;
      // Every watcher stopped on this line left an intent; any one of them may have added it.
      const tried = new Set(
        intents
          .filter((entry) => entry.session === session && entry.line === line)
          .map((entry) => entry.at),
      );
      if (tried.size > 0) {
        const document = yield* readDocument(config, domain).pipe(Effect.option);
        const added =
          Option.isSome(document) &&
          document.value.backlog.findings.some(
            (finding) =>
              finding.source === source &&
              finding.createdAt !== undefined &&
              tried.has(finding.createdAt) &&
              finding.title === parsed.title.trim(),
          );
        if (added) continue;
      }
      const at = new Date(now()).toISOString();
      yield* recordIntent({ session, line, at });
      const added = yield* findingAdd(config, domain, {
        kind: parsed.kind,
        title: parsed.title,
        detail: parsed.detail,
        detailMarkdown: parsed.detailMarkdown,
        path: parsed.path,
        from: parsed.from,
        source,
        json: false,
        now: at,
      }).pipe(Effect.result);
      if (Result.isSuccess(added)) continue;
      // An unreachable home is retried next tick like an unwritable backlog, never skipped.
      if (added.failure._tag === "BacklogError" || added.failure._tag === "StoreOffline") {
        stopped = index;
        break;
      }
      events.push(invalid(added.failure.message));
    }
    next[session] = {
      ...cursor,
      read: stopped ?? Math.max(cursor.read, complete.length),
      // A gone delegate's outbox was just read a last time.
      address: delegates[address] === undefined && stopped === undefined ? null : address,
    };
  }
  return { cursors: next, events };
});

/**
 * One delegate snapshot: two `hc ls --label` calls (domain members, minus coordinators), no `hc get` per terminal.
 * Connected machines' terminals come back as `machine/tN`.
 * @param domain Domain.
 * @returns Snapshot by address, and the machines Herdr lists as not connected.
 */
export const snapshotDelegates = Effect.fn("snapshotDelegates")(function* (domain: string) {
  const [listing, coordinators] = yield* Effect.all([
    hc.listing([`${L.domain}=${domain}`]),
    hc.list([`${L.role}=coordinator`]),
  ]);
  const members = listing.terminals;
  const skip = new Set(coordinators.map((terminal) => terminal.address));
  const snapshot: Record<string, SeenDelegate> = {};
  for (const terminal of members)
    if (terminal.live && !skip.has(terminal.address))
      snapshot[terminal.address] = {
        name: terminal.name ?? terminal.address,
        status: terminal.status,
        turn: terminal.turn,
      };
  const down = listing.machines
    .filter((machine) => machine.state !== "connected")
    .map((machine) => machine.name);
  return { delegates: snapshot, down };
});

/** The forge pass a poll belongs to. */
export type PollPass = {
  /** The pass's one shared batched read; each subscription takes its PR's entry from it. */
  batch: Effect.Effect<PassBatch, never, Proc> | undefined;
  now: number;
  /** The configured forge interval: the fastest a PR is polled. */
  forgeIntervalMs: number;
};

/**
 * When a cursor's PR is polled next: after its pacing delay, never for a merged or closed PR (no
 * time, which `dormant` reads as never due).
 */
const nextPollAt = (
  cursor: Parameters<typeof pollDelayMs>[0],
  pass: PollPass,
  id: string,
): number | undefined => {
  const delay = pollDelayMs(cursor, pass.forgeIntervalMs, id);
  return Number.isFinite(delay) ? pass.now + delay : undefined;
};

/**
 * Poll at most four generations concurrently, rotating fairly between them. The watcher runs
 * each selected generation in a child fiber and commits its result on a later tick. A complete
 * subscription baseline is captured at registration, so the first poll can report newer posts.
 * @param config Config.
 * @param subscriptions Current explicit subscriptions.
 * @param previous Committed generation cursors.
 * @param rotation Last polled generation.
 * @param pass The forge pass these polls belong to: its shared batched read, its time and its
 * base interval. Without one every PR is read on its own, as a manual call does.
 * @returns Updated cursors, rotation, and events to commit atomically together.
 */
export const pollSubscriptions = Effect.fn("pollSubscriptions")(function* (
  config: Config,
  subscriptions: readonly { id: string; pr: string; baseline: { status: SeenPr; ids: string[] } }[],
  previous: Readonly<Record<string, PrCursor>>,
  rotation: string | undefined,
  pass: PollPass = { batch: undefined, now: Date.now(), forgeIntervalMs: 60_000 },
) {
  const batch = pass.batch === undefined ? undefined : yield* pass.batch;
  const sorted = subscriptions.toSorted((a, b) => a.id.localeCompare(b.id));
  const start = rotation === undefined ? 0 : sorted.findIndex(({ id }) => id > rotation);
  const ordered = [
    ...sorted.slice(start < 0 ? 0 : start),
    ...sorted.slice(0, start < 0 ? 0 : start),
  ];
  const active = new Set(sorted.map(({ id }) => id));
  const cursors = Object.fromEntries(Object.entries(previous).filter(([id]) => active.has(id)));
  const events: WatchEventData[] = [];
  const results = yield* Effect.all(
    ordered.slice(0, 4).map((subscription) =>
      Effect.gen(function* () {
        const { id, pr, baseline } = subscription;
        const before =
          cursors[id]?.pr === pr
            ? cursors[id]!
            : { pr, status: baseline.status, ids: baseline.ids, error: undefined };
        const ref = parsePrRef(pr);
        const entry = ref === undefined ? undefined : batch?.entries.get(batchKey(ref));
        const batchError = entry?.kind === "error" ? entry.message : undefined;
        const netDue = before.fullAt !== undefined && pass.now - before.fullAt >= fullRefreshMs(id);
        // A batched read carries the newest activity: it answers on its own unless the safety net
        // is due or more arrived than it holds; the lists are read the long way then.
        const fromBatch =
          entry?.kind !== "ok" || netDue
            ? undefined
            : before.fingerprint === entry.fingerprint
              ? { activities: undefined }
              : (() => {
                  const found = batchActivities(entry.activity, new Set(before.ids));
                  return found === undefined ? undefined : { activities: found };
                })();
        const fullDue = before.fullAt === undefined || netDue;
        const timed =
          ref === undefined || batchError !== undefined
            ? undefined
            : fromBatch !== undefined && entry?.kind === "ok"
              ? Option.some(
                  Result.succeed({
                    status: entry.status,
                    fingerprint: entry.fingerprint,
                    activities: fromBatch.activities,
                  }),
                )
              : yield* readPr(config, ref, {
                  known:
                    entry?.kind === "ok"
                      ? { status: entry.status, fingerprint: entry.fingerprint }
                      : undefined,
                  since: fullDue ? undefined : before.fingerprint,
                }).pipe(Effect.result, Effect.timeoutOption(120_000));
        const result = timed === undefined || Option.isNone(timed) ? undefined : timed.value;
        if (result === undefined || Result.isFailure(result)) {
          const error =
            batchError ??
            (result === undefined
              ? ref === undefined
                ? "invalid PR reference"
                : "PR polling timed out after 120s"
              : failureText(result.failure));
          return {
            id,
            cursor: {
              ...before,
              error,
              polledAt: pass.now,
              nextAt: nextPollAt({ ...before, error }, pass, id),
            },
            events:
              before.error === error ? [] : [watchEvent("pr-unavailable", { pr }, "", { error })],
          };
        }
        const { status, fingerprint, activities } = result.success;
        const prChanges = prEvents({ [pr]: before.status }, { [pr]: status });
        const seen = new Set(before.ids);
        const known = before.evictedThrough;
        for (const activity of activities ?? []) {
          const key = `${activity.kind}:${activity.id}`;
          if (seen.has(key)) continue;
          if (known !== undefined && activity.at <= known) {
            seen.add(key);
            continue;
          }
          seen.add(key);
          prChanges.push(
            watchEvent("pr-activity", {
              pr,
              activity: activity.kind,
              "source-id": activity.id,
              author: activity.author,
              url: activity.url,
              "created-at": activity.at,
              ...(activity.reviewState === undefined ? {} : { state: activity.reviewState }),
            }),
          );
        }
        const quiet = prChanges.length === 0 ? (before.quiet ?? 0) + 1 : 0;
        const kept = boundCursorIds([...seen]);
        const keptSet = new Set(kept);
        const evictedAt = (activities ?? [])
          .filter((activity) => !keptSet.has(`${activity.kind}:${activity.id}`))
          .map((activity) => activity.at);
        const cursor: PrCursor = {
          pr,
          status,
          ids: kept,
          evictedThrough: evictedAt.reduce<string | undefined>(
            (newest, at) => (newest === undefined || at > newest ? at : newest),
            known,
          ),
          error: undefined,
          fingerprint,
          // A batch-fed poll that read no lists starts the safety net clock the first time only.
          fullAt:
            fromBatch !== undefined
              ? (before.fullAt ?? pass.now)
              : activities === undefined
                ? before.fullAt
                : pass.now,
          quiet,
          polledAt: pass.now,
        };
        cursor.nextAt = nextPollAt(cursor, pass, id);
        return { id, cursor, events: prChanges };
      }),
    ),
    { concurrency: 4 },
  );
  for (const result of results) {
    cursors[result.id] = result.cursor;
    events.push(...result.events);
  }
  return {
    cursors,
    rotation: ordered.slice(0, 4).at(-1)?.id ?? rotation,
    events,
    polled: ordered.slice(0, 4).map(({ id }) => id),
  };
});

/**
 * What a watcher watches: a `coordinator` its domain, a `manager` its domain and the coordinator
 * fleet too.
 */
export type WatchRole = "coordinator" | "manager";

/** Every watcher role, the default first. */
export const WATCH_ROLES: readonly WatchRole[] = ["coordinator", "manager"];

const failureText = (error: unknown): string =>
  typeof error === "object" && error !== null && "message" in error
    ? String(error.message)
    : String(error);

/**
 * Options for one watch loop.
 */
export type WatchOptions = {
  domain: string;
  /** Defaults to `coordinator`. */
  role?: WatchRole;
  /**
   * Where a manager reads coordinator leases (tests inject it); defaults to the home store on
   * herdr-doc and none on files, where labels alone find the fleet.
   */
  fleetLeases?: LeaseSource;
  intervalMs: number;
  forgeIntervalMs: number;
  /** One-shot deadline: unfinished PR reads are cancelled and retried on the next arm. */
  maxMs: number;
  owner: string | undefined;
  replace: boolean;
  deliver: boolean;
  today: () => string;
  now?: () => number;
  /**
   * Wait between ticks (tests inject it); defaults to `Effect.sleep`.
   */
  sleep?: (ms: number) => Effect.Effect<void>;
  /**
   * Keep polling and emit every event batch until stopped or the owner is gone.
   */
  follow: boolean;
  /**
   * Write one rendered `<event>` element, or a plain control line, to stdout. A rejected promise
   * leaves the event pending.
   */
  emit: (line: string) => void | Promise<void>;
  /**
   * The CLI entry whose scripts the stale check hashes (tests inject it); defaults to
   * `process.argv[1]`.
   */
  cliPath?: string;
  /**
   * Best-effort read-only view, invoked only for delivery watchers.
   * @param view Current watcher snapshot.
   */
  render?: (view: WatchView) => void;
};

// The newest activity ids a PR cursor keeps; older ones fall out so a busy PR cannot grow the state.
const MAX_PR_CURSOR_IDS = 2000;

/** The newest activity ids a PR cursor keeps, in the order they were seen. */
export const boundCursorIds = (ids: readonly string[]) => ids.slice(-MAX_PR_CURSOR_IDS);

// Consecutive failed state writes before the watcher says so, once, through a path needing no state.
const WRITE_FAILURE_NOTICE_AFTER = 3;

// Failed lease renewals (one try a minute) before the watcher warns, well inside the lease TTL.
const LEASE_RENEW_WARN_AFTER = 2;

// Keep a watcher alive through a Herdr restart without retrying more than once per minute.
const MAX_RETRY_DELAY_MS = 60_000;

export const cliScriptHash = (path: string | undefined): string | undefined => {
  if (path === undefined) return undefined;
  try {
    const root = dirname(path);
    const files: string[] = [];
    const collect = (directory: string): void => {
      for (const entry of readdirSync(directory, { withFileTypes: true }).toSorted((a, b) =>
        a.name.localeCompare(b.name),
      )) {
        const child = join(directory, entry.name);
        if (entry.isDirectory()) collect(child);
        else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts"))
          files.push(child);
      }
    };
    collect(root);
    const hash = createHash("sha256");
    hash.update("../package.json\0").update(readFileSync(join(root, "..", "package.json")));
    for (const file of files.toSorted())
      hash.update(file.slice(root.length)).update("\0").update(readFileSync(file));
    return hash.digest("hex");
  } catch {
    return undefined;
  }
};

const noop = (): void => {};

/**
 * Watch one domain, durably queuing each event before committing its snapshot. Events are removed
 * only after stdout accepts them or Herdr confirms a send.
 * @param config Config.
 * @param options Watch options.
 * @returns Control lines such as `alive`, `blind`, or `owner gone`.
 */
export const watch = Effect.fn("watch")(function* (config: Config, options: WatchOptions) {
  yield* checkDomainName(options.domain);
  if (options.deliver && !options.owner)
    return yield* new Refused({ message: "watch --deliver requires an explicit --owner address" });
  if (options.deliver) {
    const owner = yield* hc.get(options.owner ?? "");
    if (
      !owner?.live ||
      owner.labels[L.role] !== "coordinator" ||
      owner.labels[L.domain] !== options.domain
    )
      return yield* new Refused({
        message: `--owner ${options.owner} is not a live coordinator for ${options.domain}`,
      });
  }
  const pid = process.pid;
  const lock = yield* acquireLock(config.stateDir, options.domain, pid);
  if (!lock.ok)
    return yield* new Refused({
      message: `a watcher for ${options.domain} already runs (pid ${lock.holder ?? "?"}); ${options.replace ? "a watch loop cannot replace an existing watcher; " : ""}only its coordinator may run coordinate watch --arm --replace`,
    });
  // A marker an earlier watcher left when it went stale no longer describes the lock holder.
  yield* clearStale(config.stateDir, options.domain);
  const release = releaseLock(config.stateDir, options.domain, pid);
  let unfollow: () => void = noop;
  let nudge: () => void = noop;
  const listenPath = listenStatusPath(config.stateDir, options.domain);
  const listener = createPrListener({
    spawn: yield* ListenSpawnService,
    env: yield* environment,
    enabled: config.prListen,
    max: config.prListenMax,
    now: options.now ?? Date.now,
    onWake: () => nudge(),
    publish: (status) => writeListenStatus(listenPath, status),
  });
  const stopListening = () => {
    listener.stop();
    clearListenStatus(listenPath);
  };
  const prJobs = new Map<string, Fiber.Fiber<void>>();
  const console = yield* Console.Console;
  const exitProcess = yield* ProcessExit;
  let stopping = false;
  const onSignal = () => {
    if (stopping) return;
    stopping = true;
    unfollow();
    stopListening();
    void Effect.runPromise(Fiber.interruptAll(prJobs.values()))
      .catch(() => undefined)
      .finally(() => {
        releaseLockSync(config.stateDir, options.domain, pid);
        console.log("stopped");
        exitProcess(0);
      });
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  process.once("SIGHUP", onSignal);
  // Whatever ends the process, no gh listener outlives it.
  process.once("exit", stopListening);

  return yield* Effect.gen(function* () {
    const path = statePath(config.stateDir, options.domain);
    // A write that fails (disk full, a directory briefly unwritable) is retried by the next tick's
    // write of the in-memory state; it never ends the watcher. True when the write landed.
    let writeFailures = 0;
    // The notice for the write failure that crossed the threshold, until the tick has told someone.
    let writeNotice: string | undefined;
    // Whether the file on disk lags the in-memory state (never written, or a write failed).
    let unsaved = true;
    let lastWriteError = "";
    const commit = (next: WatchState) =>
      writeState(path, next).pipe(
        Effect.as(true),
        Effect.catchTag("StateWriteFailed", (failure) => {
          lastWriteError = failure.message;
          return Effect.succeed(false);
        }),
        Effect.tap((written) =>
          Effect.sync(() => {
            writeFailures = written ? 0 : writeFailures + 1;
            unsaved = !written;
            if (writeFailures === WRITE_FAILURE_NOTICE_AFTER)
              writeNotice = `state write failed ${writeFailures} times: ${lastWriteError} (${path}); events are held until a write succeeds`;
          }),
        ),
      );
    const saved = yield* readState(path);
    unsaved = saved === undefined;
    let state: WatchState = saved ?? emptyState();
    if (state.staged !== undefined) {
      state = { ...state, ...state.staged, staged: undefined };
      yield* commit(state);
    }
    const clock = options.now ?? Date.now;
    const sleep = options.sleep ?? ((ms: number) => Effect.sleep(ms));
    // On the home (herdr-doc), a change to a shared document this watcher reads ends the wait
    // between ticks early. Every tick still reads them, so polling alone sees the same changes.
    let changed = false;
    let wake: (() => void) | undefined;
    const followed = yield* (
      stateStore(config.stateDir).follow?.(
        [keys.backlog(options.domain), keys.policy(), keys.queue(options.domain)],
        () => {
          changed = true;
          wake?.();
        },
      ) ?? Effect.succeed(undefined)
    );
    unfollow = () => followed?.close();
    nudge = () => {
      changed = true;
      wake?.();
    };
    const pause = (ms: number) =>
      Effect.suspend(() =>
        changed
          ? Effect.void
          : Effect.race(
              sleep(ms),
              Effect.callback<void>((resume) => {
                wake = () => resume(Effect.void);
                // A change may land while the wait is starting.
                if (changed) wake();
              }),
            ),
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            wake = undefined;
            changed = false;
          }),
        ),
      );
    const started = clock();
    let lastForge = Number.NEGATIVE_INFINITY;
    // GitHub asked for a pause (rate limit): no forge pass starts before then.
    let forgePausedUntil = Number.NEGATIVE_INFINITY;
    // The current pass's one shared batched read, memoized across the jobs that use it.
    let passBatch: { ids: Set<string>; effect: Effect.Effect<PassBatch, never, Proc> } | undefined;
    // PRs an event or reconnect marked due: their read bypasses every cached batch.
    const eventDue = new Set<string>();
    // PRs whose last poll was event-driven: their next poll keeps the interval pacing.
    const afterEvent = new Set<string>();
    let finishing: string[] | undefined;
    let knownSubscriptions = new Set<string>();
    let pendingSubscriptions = new Set<string>();
    const completedPrs = new Map<
      string,
      { cursors: Record<string, PrCursor>; events: WatchEventData[] }
    >();
    let repos: readonly string[] = [];
    let lastLease = Number.NEGATIVE_INFINITY;
    let lastTick: number | undefined;
    let viewOwnerState: WatchView["ownerState"] = "live";
    let lastDelivery = state.outbox.length > 0 ? "pending from outbox" : "not sent yet";
    const log: WatchLogEntry[] = [];
    let failures = 0;
    let failureMessage = "";
    // Consecutive ticks whose shared-state reads found the home unreachable (herdr-doc backend).
    let homeFailures = 0;
    let homeMessage = "";
    let homeDown: StoreOffline | undefined;
    // A read of shared state that gives `fallback` and marks this tick blind when the home is
    // unreachable; any other failure is the read's own.
    const homeRead = <A, E, R>(effect: Effect.Effect<A, E, R>, fallback: A) =>
      effect.pipe(
        Effect.catch((error) => {
          if (!isOffline(error)) return Effect.fail(error as Exclude<E, StoreOffline>);
          homeDown = error;
          return Effect.succeed(fallback);
        }),
      );
    let first = saved === undefined;
    // A manager also watches the coordinator fleet. Its first good reading is a silent baseline in
    // each watcher process, as is a coordinator entering working.
    const manager = options.role === "manager";
    const leaseSource: LeaseSource | undefined = !manager
      ? undefined
      : (options.fleetLeases ??
        (config.stateBackend !== "herdr-doc" || config.stateHome === undefined
          ? undefined
          : {
              read: Effect.suspend(() =>
                Effect.flatMap(localMachine(), (reader) =>
                  readLeaseFleet(stateStore(config.stateDir), reader, clock()),
                ),
              ),
              everyMs: LEASE_INTERVAL_MS,
              home: config.stateHome,
            }));
    const fleetExclude: ReadonlySet<string> = new Set(options.owner ? [options.owner] : []);
    let fleet: FleetSnapshot | undefined;
    let fleetLeases: FleetSnapshot = new Map();
    const fleetDomains = new Map<string, string>();
    // Addresses whose lookup succeeded (a terminal that is gone counts); a failed one is retried.
    const fleetLooked = new Set<string>();
    let fleetMachine: string | undefined;
    let lastLeaseRead = Number.NEGATIVE_INFINITY;
    let leaseFailures = 0;
    // Consecutive failed renewals of the owner's coordinator lease; one warning per outage.
    let renewFailures = 0;
    // Each domain's backlog digest as of the manager's last wake about it, and each coordinator's tab.
    const fleetDigests = new Map<string, BacklogDigest>();
    const fleetTabs = new Map<string, string>();
    // When the open window last had each tab focused, the proxy for the user typing in it (Herdr
    // exposes no input source), and the settle or blocked event held for each coordinator meanwhile.
    const tabFocused = new Map<string, number>();
    const fleetHeld = new Map<string, WatchEventData>();
    const userActive = (address: string) => {
      const tab = fleetTabs.get(address);
      const seen = tab === undefined ? undefined : tabFocused.get(tab);
      return seen !== undefined && clock() - seen < USER_ACTIVE_MS;
    };
    const noteDigest = (domain: string, digest: BacklogDigest | undefined) => {
      if (digest === undefined) fleetDigests.delete(domain);
      else fleetDigests.set(domain, digest);
    };
    // Give a fleet event the coordinator's last message and backlog delta, or hold back a settle
    // whose domain changed nothing since the last wake (undefined: recorded silently).
    const fleetWake = (event: WatchEventData) =>
      Effect.gen(function* () {
        const domain = event.attrs.domain;
        const address = event.attrs.address;
        if (event.attrs.source !== "terminal" || domain === undefined || address === undefined)
          return event;
        if (event.kind === "fleet-arrived") {
          noteDigest(domain, yield* readDigest(config, domain));
          return event;
        }
        const settled = event.kind === "fleet-settled";
        const blocked = event.kind === "fleet-state" && event.attrs.to === "blocked";
        if (!settled && !blocked) return event;
        const before = fleetDigests.get(domain);
        const digest = yield* readDigest(config, domain);
        if (settled && sameDigest(before, digest))
          return "recorded silently: its backlog is unchanged since the last wake";
        if (userActive(address)) {
          fleetHeld.set(address, event);
          return "held: the user is active in its tab; its open asks follow after 10m away";
        }
        fleetHeld.delete(address);
        noteDigest(domain, digest);
        const delta = digest === undefined ? [] : digestDelta(before, digest);
        const message = yield* readLastMessage(address);
        return {
          ...event,
          fields: {
            ...event.fields,
            ...(message === "" ? {} : { "last-message": message }),
            ...(delta.length === 0 ? {} : { delta }),
          },
        };
      });
    // A wiki's creation date never changes, so it is read from git once, after the wiki exists.
    let wikiStart: string | undefined;

    const appendLog = (event: WatchEvent, delivery: string, at: number) => {
      log.push({ at, event, delivery });
      if (log.length > 500) log.splice(0, log.length - 500);
    };

    const renderView = (items: readonly Item[]) => {
      if (!options.deliver || options.render === undefined) return;
      try {
        options.render({
          domain: options.domain,
          owner: options.owner ?? "unknown",
          ownerState: viewOwnerState,
          pid,
          started,
          intervalMs: options.intervalMs,
          forgeIntervalMs: options.forgeIntervalMs,
          lastTick,
          nextForge: Number.isFinite(lastForge) ? lastForge + options.forgeIntervalMs : started,
          nextDue: (lastTick ?? started) + options.intervalMs,
          outboxDepth: state.outbox.length,
          lastDelivery,
          delegates: state.delegates,
          repos,
          prs: Object.fromEntries(
            Object.values(state.prCursors).map(({ pr, status }) => [pr, status]),
          ),
          items,
          log: [...log],
          ...(manager ? { fleet: fleetSummary(fleet, fleetDomains) } : {}),
        });
      } catch {
        // The terminal view is observational; a renderer failure must never affect delivery.
      }
    };

    if (options.deliver && options.render !== undefined)
      repos = yield* homeRead(domainRepos(config, options.domain), repos);
    renderView([]);

    let sendInFlight = false;
    let completedSend:
      | { ids: string[]; result: Result.Result<void, { kind: string; message: string }> }
      | undefined;
    let lastSendFailure: { kind: string; message: string } | undefined;
    let deliveredThisTick = new Set<string>();
    const deliverPending = () =>
      Effect.gen(function* () {
        deliveredThisTick = new Set();
        let failedThisTick = false;
        if (completedSend !== undefined) {
          const completed = completedSend;
          completedSend = undefined;
          sendInFlight = false;
          if (Result.isSuccess(completed.result)) {
            lastSendFailure = undefined;
            const delivered = new Set(completed.ids);
            deliveredThisTick = delivered;
            const completedAt = clock();
            for (const event of state.outbox)
              if (delivered.has(event.id))
                appendLog(event, `sent to ${options.owner}`, completedAt);
            state = { ...state, outbox: state.outbox.filter((event) => !delivered.has(event.id)) };
            yield* commit(state);
          } else {
            lastSendFailure = completed.result.failure;
            failedThisTick = true;
          }
        }
        if (failedThisTick) return { sent: false, failure: lastSendFailure };
        if (state.outbox.length === 0) return { sent: true, failure: undefined };
        if (options.deliver) {
          if (sendInFlight) return { sent: false, failure: undefined };
          const pending = [...state.outbox];
          if (!options.follow) {
            const result = yield* hc
              .send(options.owner ?? "", pending.map(renderEvent).join("\n"))
              .pipe(Effect.result);
            if (Result.isFailure(result))
              return {
                sent: false,
                failure: { kind: result.failure.kind, message: result.failure.message },
              };
            const delivered = new Set(pending.map((event) => event.id));
            state = { ...state, outbox: state.outbox.filter((event) => !delivered.has(event.id)) };
            yield* commit(state);
            return { sent: true, failure: undefined };
          }
          sendInFlight = true;
          yield* Effect.forkChild(
            hc.send(options.owner ?? "", pending.map(renderEvent).join("\n")).pipe(
              Effect.result,
              Effect.tap((result) =>
                Effect.sync(() => {
                  completedSend = {
                    ids: pending.map((event) => event.id),
                    result: Result.isFailure(result)
                      ? Result.fail({ kind: result.failure.kind, message: result.failure.message })
                      : result,
                  };
                }),
              ),
            ),
          );
          return { sent: false, failure: lastSendFailure };
        }
        for (const event of state.outbox) {
          yield* Effect.promise(async () => {
            await options.emit(renderEvent(event));
          });
          state = { ...state, outbox: state.outbox.filter((pending) => pending.id !== event.id) };
          yield* commit(state);
        }
        return { sent: true, failure: undefined };
      });

    const ownerState = () =>
      Effect.gen(function* () {
        if (!options.owner) return { state: "live" as const, terminal: undefined };
        const result = yield* hc.get(options.owner).pipe(Effect.result);
        if (Result.isFailure(result)) return { state: "unknown" as const, terminal: undefined };
        if (result.success === undefined || !result.success.live)
          return { state: "gone" as const, terminal: undefined };
        return { state: "live" as const, terminal: result.success };
      });

    const cliPath = options.cliPath ?? process.argv[1];
    const installedCliHash = cliScriptHash(cliPath);
    for (;;) {
      if (stopping) return [];
      const currentCliHash = cliScriptHash(cliPath);
      // An undeterminable hash (a script mid-write, an unreadable file) is unknown, not changed.
      if (
        installedCliHash !== undefined &&
        currentCliHash !== undefined &&
        currentCliHash !== installedCliHash
      ) {
        const notice =
          "watcher stale: installed coordinate CLI changed; run coordinate watch --arm to restart it";
        // Marked before the notice, so watch --arm never reports a watcher that lingers as running.
        yield* markStale(config.stateDir, options.domain, pid);
        if (options.follow) {
          yield* Effect.promise(async () => options.emit(notice));
          return [];
        }
        return [notice];
      }
      homeDown = undefined;
      const snapshot: WatchSnapshot = {
        delegates: state.delegates,
        prs: state.prs,
        prCursors: state.prCursors ?? {},
        prRotation: state.prRotation,
        prRecheckHandled: state.prRecheckHandled,
        due: [...state.due],
        answered: state.answered === null ? null : [...state.answered],
        answeredComplete: state.answeredComplete,
        answeredPending: { ...state.answeredPending },
        discussed: state.discussed === null ? null : [...state.discussed],
        started: [...state.started],
        blocked: state.blocked === null ? null : { ...state.blocked },
        unblocked: state.unblocked === null ? null : [...state.unblocked],
        edited: [...state.edited],
        idle: Object.fromEntries(
          Object.entries(state.idle).map(([address, reminder]) => [address, { ...reminder }]),
        ),
        capacity: Object.fromEntries(
          Object.entries(state.capacity).map(([machine, ready]) => [machine, { ...ready }]),
        ),
        harnessPolicy: state.harnessPolicy,
        lintDue: state.lintDue,
        settled: state.settled,
        unattendedAnswers: [...state.unattendedAnswers],
        unreachable: [...state.unreachable],
        remoteOutboxes: state.remoteOutboxes,
      };
      const lines: WatchEventData[] = [];
      let marks: SettleMark[] = [];
      let nextFleet = fleet;
      const policy = yield* resolveEffectiveHarnessPolicy(config, options.domain).pipe(
        Effect.result,
      );
      if (Result.isFailure(policy) && isOffline(policy.failure)) homeDown = policy.failure;
      const policySignature = Result.isSuccess(policy)
        ? JSON.stringify({
            enabled: policy.success.selection.enabled,
            default: policy.success.selection.default,
            // A global change that a domain replacement keeps re-enabled leaves the effective
            // selection alone, so the re-enable list is part of the signature too. An empty list
            // is left out so signatures saved before it existed still match.
            ...(policy.success.reenabled.length > 0 ? { reenabled: policy.success.reenabled } : {}),
            // Legacy machines are left out for the same reason.
            ...(policy.success.selection.machines.enabled === "any" &&
            policy.success.selection.machines.default === null
              ? {}
              : { machines: policy.success.selection.machines }),
            ...(policy.success.reenabledMachines.length > 0
              ? { reenabledMachines: policy.success.reenabledMachines }
              : {}),
            // The seeded empty role list is omitted so snapshots written before roles existed
            // remain stable. Any explicit role or model change participates in the signature.
            ...(JSON.stringify(policy.success.selection.roles) ===
            JSON.stringify(DEFAULT_DELEGATE_ROLES)
              ? {}
              : { roles: policy.success.selection.roles }),
          })
        : `error:${policy.failure.message}`;
      if (
        homeDown === undefined &&
        snapshot.harnessPolicy !== undefined &&
        snapshot.harnessPolicy !== policySignature
      ) {
        if (Result.isSuccess(policy)) {
          const enabled = policy.success.selection.enabled.join(", ") || "none";
          const machines = policy.success.selection.machines;
          const reenabledMachines = policy.success.reenabledMachines;
          lines.push(
            watchEvent("harness-policy", {
              domain: options.domain,
              enabled,
              default: policy.success.selection.default ?? "none",
              // Machine attributes appear once a machine policy exists anywhere in the effective
              // selection or its re-enables, so a harness-only setup reads as before.
              ...(machines.enabled === "any" &&
              machines.default === null &&
              reenabledMachines.length === 0
                ? {}
                : {
                    machines:
                      machines.enabled === "any" ? "any" : machines.enabled.join(", ") || "none",
                    "default-machine": machines.default ?? "none",
                  }),
              ...(policy.success.source === "domain"
                ? { reenabled: policy.success.reenabled.join(", ") || "none" }
                : {}),
              ...(policy.success.source === "domain" && reenabledMachines.length > 0
                ? {
                    "reenabled-machines":
                      reenabledMachines === "any" ? "any" : reenabledMachines.join(", "),
                  }
                : {}),
              ...(JSON.stringify(policy.success.selection.roles) ===
              JSON.stringify(DEFAULT_DELEGATE_ROLES)
                ? {}
                : {
                    roles: policy.success.selection.roles
                      .map(
                        ({ name, models }) =>
                          `${name}[pi=${models.pi ?? "default"}, claude=${models.claude ?? "default"}]`,
                      )
                      .join("; "),
                  }),
            }),
          );
        } else {
          lines.push(
            watchEvent("harness-policy-unavailable", { domain: options.domain }, "", {
              error: policy.failure.message,
            }),
          );
        }
      }
      if (homeDown === undefined) snapshot.harnessPolicy = policySignature;
      const polled = yield* snapshotDelegates(options.domain).pipe(Effect.result);
      if (Result.isFailure(polled)) {
        failures += 1;
        failureMessage = polled.failure.message;
      } else {
        failures = 0;
        failureMessage = "";
        const outage = outageEvents(
          snapshot.delegates,
          polled.success.delegates,
          polled.success.down,
          snapshot.unreachable,
        );
        const seen = outage.delegates;
        snapshot.unreachable = outage.unreachable;
        lines.push(...outage.events);
        const delegateChanges = first ? [] : delegateEvents(snapshot.delegates, seen);
        // A delegate `coordinate end` ended leaves an ended record naming its address: not news.
        const ended = delegateChanges.some((event) => event.kind === "gone")
          ? yield* readEnded(config.stateDir).pipe(
              Effect.map(
                ({ records }) =>
                  new Set(
                    records.flatMap(({ record }) => (record.address ? [record.address] : [])),
                  ),
              ),
              Effect.catch(() => Effect.succeed(new Set<string>())),
            )
          : new Set<string>();
        const events = withoutEndedGone(delegateChanges, ended);
        if (first)
          for (const [address, current] of Object.entries(seen))
            if (current.status === "blocked" || current.status === "error")
              events.push(
                watchEvent(
                  current.status,
                  { delegate: current.name, address },
                  "read its terminal",
                ),
              );
        for (const [index, event] of events.entries()) {
          if (event.kind !== "blocked") continue;
          const address = event.attrs.address ?? "";
          const screen = yield* hc.read(address).pipe(Effect.catch(() => Effect.succeed("")));
          const prompt = screen.trim().slice(-4000);
          events[index] = {
            ...event,
            attrs: { ...event.attrs, dialog: dialogKind(prompt) },
            fields: prompt === "" ? {} : { prompt },
          };
        }
        for (const [index, event] of events.entries()) {
          if (event.kind !== "settled") continue;
          const terminal = yield* hc
            .get(event.attrs.address ?? "")
            .pipe(Effect.catch(() => Effect.succeed(undefined)));
          if (!terminal) continue;
          const machine = remoteMachineOf(terminal.address);
          if (machine !== undefined) {
            const report = `${terminal.cwd}/.scratch/REPORT.md`;
            events[index] = {
              ...event,
              text: `read its report with hc file read --on ${machine} ${report}, verify, then report`,
            };
            continue;
          }
          const pages = yield* settledWikiPages(
            config,
            options.domain,
            terminal.cwd,
            terminal.labels[L.base],
          );
          if (pages.length > 0)
            events[index] = { ...event, fields: { ...event.fields, wiki: pages } };
        }
        const sampled = yield* sampleRetros(
          config.stateDir,
          events,
          seen,
          snapshot.settled,
          clock(),
        );
        snapshot.settled = sampled.settled;
        marks = sampled.marks;
        if (events.some((event) => event.kind === "settled")) sampled.events.push(statusBeat(seen));
        lines.push(...sampled.events, ...sampled.warnings);
        snapshot.delegates = seen;
        const drained = yield* drainOutboxes(config, options.domain, {
          delegates: seen,
          down: polled.success.down,
          cursors: snapshot.remoteOutboxes,
          intents: state.outboxIntents,
          now: clock,
          recordIntent: (intent) =>
            Effect.gen(function* () {
              state = { ...state, outboxIntents: [...state.outboxIntents, intent] };
              yield* commit(state);
            }),
        });
        snapshot.remoteOutboxes = drained.cursors;
        lines.push(...drained.events);
      }
      if (options.owner !== undefined) {
        const renewal = yield* renewWatchedLease(
          config,
          options.domain,
          options.owner,
          clock(),
          lastLease,
        );
        lastLease = renewal.at;
        if (renewal.outcome === "lost") {
          // Another coordinator holds the lease, so this watcher no longer serves its owner.
          const notice = `watcher stale: coordinator lease for ${options.domain} is held by ${renewal.holder.address} on ${renewal.holder.machine}; run coordinate watch --arm to restart it`;
          yield* markStale(config.stateDir, options.domain, pid);
          if (options.follow) {
            yield* Effect.promise(async () => options.emit(notice));
            return [];
          }
          return [notice];
        }
        if (renewal.outcome === "failed") {
          renewFailures += 1;
          if (renewFailures === LEASE_RENEW_WARN_AFTER)
            lines.push(
              watchEvent(
                "lease-renewal-failed",
                { domain: options.domain, failures: String(renewFailures) },
                "the coordinator lease is not being renewed and lapses after its TTL; check the state home, then re-arm the watcher",
                { error: renewal.message },
              ),
            );
        } else if (renewal.outcome !== "skipped") renewFailures = 0;
      }
      // The local backlog is read every tick, so an answer wakes within one interval, not forge cadence.
      const document =
        homeDown === undefined
          ? yield* homeRead(
              readDocument(config, options.domain).pipe(
                Effect.map(Option.some),
                Effect.catch((error) =>
                  isMinimumReaderVersionError(error) || isOffline(error)
                    ? Effect.fail(error)
                    : Effect.succeed(Option.none()),
                ),
              ),
              Option.none(),
            )
          : Option.none();
      if (Option.isSome(document)) {
        if (options.deliver && options.render !== undefined)
          repos = yield* homeRead(domainRepos(config, options.domain), repos);
        const subscriptions = document.value.backlog.prSubscriptions ?? [];
        const active = new Set(subscriptions.map(({ id }) => id));
        snapshot.prCursors = Object.fromEntries(
          Object.entries(snapshot.prCursors).filter(([id]) => active.has(id)),
        );
        pendingSubscriptions = new Set([...pendingSubscriptions].filter((id) => active.has(id)));
        const identities = new Map<string, number>();
        for (const subscription of subscriptions) {
          const host = subscription.pr.split("/")[0] ?? "";
          const key =
            config.forges[host] === "github" ? subscription.pr.toLowerCase() : subscription.pr;
          identities.set(key, (identities.get(key) ?? 0) + 1);
        }
        // Read each tick, so an item update puts normal pacing back on the next pass.
        const staleIds = staleSubscriptionIds(
          document.value.backlog,
          clock(),
          (host) => config.forges[host] === "github",
        );
        // Pending checks of a PR a healthy listener holds wait the quiet cap, except for the poll
        // after an event: the rollup can lag the event by seconds, so that one stays at the interval.
        const relaxed = (id: string) =>
          listener.healthy(id) && !afterEvent.has(id)
            ? { id, baseMs: options.forgeIntervalMs }
            : undefined;
        const conflict = "duplicate subscription identity; remove the duplicate before polling";
        const conflicted = new Set<string>();
        for (const subscription of subscriptions) {
          const { id, pr, baseline } = subscription;
          const host = pr.split("/")[0] ?? "";
          const key = config.forges[host] === "github" ? pr.toLowerCase() : pr;
          if ((identities.get(key) ?? 0) < 2) {
            if (
              !prJobs.has(id) &&
              finishing === undefined &&
              ((!knownSubscriptions.has(id) &&
                !dormant(
                  snapshot.prCursors[id]?.status ?? baseline.status,
                  snapshot.prCursors[id]?.error,
                ) &&
                pollDueAt(snapshot.prCursors[id], staleIds.has(id), relaxed(id)) <= clock()) ||
                snapshot.prCursors[id]?.error === conflict)
            )
              pendingSubscriptions.add(id);
            continue;
          }
          conflicted.add(id);
          pendingSubscriptions.delete(id);
          const before = snapshot.prCursors[id] ?? {
            pr,
            status: baseline.status,
            ids: baseline.ids,
            error: undefined,
          };
          if (before.error !== conflict)
            lines.push(watchEvent("pr-unavailable", { pr }, "", { error: conflict }));
          snapshot.prCursors[id] = { ...before, error: conflict };
        }
        // Events and reconnects mark a PR due; the normal batch read below fetches it.
        listener.sync(listenTargets(subscriptions, snapshot.prCursors, staleIds));
        if (finishing === undefined)
          for (const id of listener.takeDue())
            if (active.has(id) && !conflicted.has(id)) {
              pendingSubscriptions.add(id);
              eventDue.add(id);
            }
        // An explicit recheck polls every subscription, dormant ones too, past pacing and the shared batch.
        const recheckAt = document.value.backlog.prRecheckRequestedAt;
        if (recheckAt === undefined) snapshot.prRecheckHandled ??= "";
        else if (finishing === undefined) {
          const handled = snapshot.prRecheckHandled;
          snapshot.prRecheckHandled = recheckAt;
          if (
            handled === "" ||
            (handled !== undefined && Date.parse(recheckAt) > Date.parse(handled))
          )
            for (const { id } of subscriptions)
              if (!conflicted.has(id)) {
                pendingSubscriptions.add(id);
                eventDue.add(id);
              }
        }
        const listenNotice = listener.takeNotice();
        if (listenNotice !== undefined) console.error(listenNotice);
        knownSubscriptions = active;
        for (const [id, fiber] of prJobs) {
          if (active.has(id) && !conflicted.has(id)) continue;
          prJobs.delete(id);
          completedPrs.delete(id);
          yield* Fiber.interrupt(fiber);
          completedPrs.delete(id);
        }
        for (const [id, result] of completedPrs) {
          completedPrs.delete(id);
          prJobs.delete(id);
          snapshot.prCursors = { ...snapshot.prCursors, ...result.cursors };
          lines.push(...result.events);
        }
        if (
          finishing === undefined &&
          clock() - lastForge >= options.forgeIntervalMs &&
          clock() >= forgePausedUntil
        ) {
          // A PR polls again once its last poll's pacing says so: quiet PRs wait longer, finished ones are not polled.
          for (const { id, baseline } of subscriptions)
            if (
              !conflicted.has(id) &&
              !prJobs.has(id) &&
              !dormant(
                snapshot.prCursors[id]?.status ?? baseline.status,
                snapshot.prCursors[id]?.error,
              ) &&
              pollDueAt(snapshot.prCursors[id], staleIds.has(id), relaxed(id)) <= clock()
            )
              pendingSubscriptions.add(id);
          passBatch = undefined;
          lastForge = clock();
        }
        // Under a forge pause, pending subscriptions wait, new ones included: no read starts.
        const waiting = (clock() < forgePausedUntil ? [] : subscriptions)
          .filter(({ id }) => pendingSubscriptions.has(id) && !prJobs.has(id))
          .toSorted((a, b) => a.id.localeCompare(b.id));
        const after = waiting.findIndex(
          ({ id }) => snapshot.prRotation === undefined || id > snapshot.prRotation,
        );
        const ordered = [
          ...waiting.slice(after < 0 ? 0 : after),
          ...waiting.slice(0, after < 0 ? 0 : after),
        ];
        if (
          ordered.length > 0 &&
          (passBatch === undefined ||
            !waiting.every(({ id }) => passBatch?.ids.has(id)) ||
            waiting.some(({ id }) => eventDue.has(id)))
        ) {
          const fresh = waiting.some(({ id }) => eventDue.has(id));
          const effect = yield* Effect.cached(
            readSharedPassBatch(config, waiting, clock(), {
              domain: options.domain,
              passMs: options.forgeIntervalMs,
              force: fresh,
            }).pipe(
              Effect.tap((read) =>
                Effect.sync(() => {
                  if (read.pauseUntil !== undefined)
                    forgePausedUntil = Math.max(forgePausedUntil, read.pauseUntil);
                }),
              ),
            ),
          );
          passBatch = { ids: new Set(waiting.map(({ id }) => id)), effect };
        }
        for (const subscription of ordered.slice(0, 4 - prJobs.size)) {
          if (stopping || (!options.follow && clock() - started >= options.maxMs)) break;
          const id = subscription.id;
          pendingSubscriptions.delete(id);
          if (eventDue.delete(id)) afterEvent.add(id);
          else afterEvent.delete(id);
          snapshot.prRotation = id;
          const before = snapshot.prCursors[id];
          const fiber = yield* Effect.forkChild(
            pollSubscriptions(
              config,
              [subscription],
              before === undefined ? {} : { [id]: before },
              undefined,
              {
                batch: passBatch?.effect,
                now: clock(),
                forgeIntervalMs: options.forgeIntervalMs,
              },
            ).pipe(
              Effect.exit,
              Effect.tap((exit) =>
                Effect.sync(() => {
                  if (Exit.isSuccess(exit)) completedPrs.set(id, exit.value);
                  else {
                    const cursor = before ?? {
                      pr: subscription.pr,
                      status: subscription.baseline.status,
                      ids: subscription.baseline.ids,
                      error: undefined,
                    };
                    const error = "PR polling failed unexpectedly";
                    completedPrs.set(id, {
                      cursors: { [id]: { ...cursor, error } },
                      events:
                        cursor.error === error
                          ? []
                          : [watchEvent("pr-unavailable", { pr: subscription.pr }, "", { error })],
                    });
                  }
                  wake?.();
                }),
              ),
              Effect.asVoid,
            ),
          );
          prJobs.set(id, fiber);
        }
      }
      // With the home unreachable, reminders wait: the backlog that would suppress them is unread.
      if (Result.isSuccess(polled) && homeDown === undefined) {
        const details: Record<string, IdleDetail> = {};
        // A delegate on a machine that is down is neither asked about nor reminded of; its
        // reminder waits for the machine to reconnect.
        const down = (address: string) =>
          snapshot.unreachable.includes(remoteMachineOf(address) ?? "");
        const reachable = Object.fromEntries(
          Object.entries(snapshot.delegates).filter(([address]) => !down(address)),
        );
        const waiting = Object.entries(snapshot.idle).filter(([address]) => down(address));
        for (const [address, delegate] of Object.entries(reachable)) {
          if (
            delegate.status !== "idle" &&
            delegate.status !== "done" &&
            delegate.status !== "blocked"
          )
            continue;
          const terminal = yield* hc
            .get(address)
            .pipe(Effect.catch(() => Effect.succeed(undefined)));
          if (terminal)
            details[address] = {
              session: sessionOf(terminal),
              statusMs: terminal.statusMs,
              createdMs: terminal.createdMs,
            };
        }
        const idle = idleEvents(
          reachable,
          details,
          Option.isSome(document) ? document.value.backlog.items : [],
          snapshot.idle,
          clock(),
        );
        for (const [address, reminder] of waiting) snapshot.idle[address] = reminder;
        lines.push(...idle);
        if (idle.length > 0 && !lines.some((event) => event.kind === "status"))
          lines.push(statusBeat(snapshot.delegates));
      }
      if (Option.isSome(document)) {
        const due = dueEvents(document.value.backlog.items, options.today(), snapshot.due);
        lines.push(...due.events);
        snapshot.due = due.fired;
        const answered = answeredEvents(
          document.value.backlog,
          snapshot.answered,
          snapshot.answeredComplete,
          snapshot.answeredPending,
          clock(),
        );
        lines.push(...answered.events);
        snapshot.answered = answered.fired;
        snapshot.answeredComplete = true;
        snapshot.answeredPending = answered.answeredPending;
        const discussed = discussionEvents(document.value.backlog, snapshot.discussed);
        lines.push(...discussed.events);
        snapshot.discussed = discussed.fired;
        // Fired keys of records no longer in the backlog (archived or removed) are dropped, so the
        // state stays bounded; a record that comes back from the archive fires its events again.
        const recordIds = new Set([
          ...document.value.backlog.items.map(({ id }) => id),
          ...document.value.backlog.findings.map(({ id }) => id),
        ]);
        snapshot.due = pruneFired(snapshot.due, recordIds);
        snapshot.answered =
          snapshot.answered === null ? null : pruneFired(snapshot.answered, recordIds);
        snapshot.discussed =
          snapshot.discussed === null ? null : pruneFired(snapshot.discussed, recordIds);
        const startRequests = startEvents(document.value.backlog.items, snapshot.started);
        lines.push(...startRequests.events);
        snapshot.started = startRequests.fired;
        const others = new Map<string, Backlog>();
        for (const domain of blockerDomains(document.value.backlog)) {
          const read = yield* readDocument(config, domain).pipe(Effect.option);
          if (Option.isSome(read)) others.set(domain, read.value.backlog);
        }
        const unblocked = unblockedEvents(
          document.value.backlog,
          (domain) => others.get(domain),
          snapshot.blocked,
          snapshot.unblocked,
        );
        lines.push(...unblocked.events);
        snapshot.blocked = unblocked.blocked;
        snapshot.unblocked = unblocked.unblocked;
        const edited = editEvents(document.value.backlog.edits ?? [], snapshot.edited);
        lines.push(...edited.events);
        snapshot.edited = edited.fired;
      }
      // The lint clock is read every tick: `wiki lint --mark` writes it while this watcher runs.
      // No wiki, no lint-due, even when a lint was marked.
      wikiStart ??= yield* wikiCreated(config, options.domain);
      const linted = wikiStart === undefined ? undefined : yield* lastLint(config, options.domain);
      const lint = lintDueEvents(
        wikiStart === undefined ? undefined : (linted ?? wikiStart),
        linted,
        options.today(),
        snapshot.lintDue,
      );
      lines.push(...lint.events);
      snapshot.lintDue = lint.fired;
      const readQueue =
        homeDown === undefined
          ? yield* readCapacityQueue(config, options.domain).pipe(Effect.result)
          : undefined;
      if (readQueue !== undefined && Result.isFailure(readQueue) && isOffline(readQueue.failure))
        homeDown = readQueue.failure;
      if (readQueue === undefined || homeDown !== undefined) {
        // The queue lives on the home: capacity is checked once it answers again.
      } else if (Result.isFailure(readQueue)) {
        lines.push(
          watchEvent("capacity-unavailable", {}, "capacity was not checked", {
            error: readQueue.failure.message,
          }),
        );
      } else {
        let waits = readQueue.success.entries;
        if (waits.length > 0 && Option.isSome(document)) {
          const keep = new Set(
            document.value.backlog.items
              .filter((item) => !CLOSED.has(item.status))
              .map((item) => item.id),
          );
          const removed = yield* homeRead(
            pruneCapacityWaits(config, options.domain, keep),
            [] as readonly CapacityWait[],
          );
          lines.push(
            ...removed.map((entry) =>
              watchEvent(
                "capacity-removed",
                { item: entry.item },
                "its backlog item is closed or missing, so its queued delegate was removed",
              ),
            ),
          );
          if (removed.length > 0)
            waits = yield* homeRead(
              readCapacityQueue(config, options.domain).pipe(Effect.map((queue) => queue.entries)),
              waits,
            );
          const eligibleItems = new Set(
            document.value.backlog.items
              .filter((item) => capacityItemEligible(item.status))
              .map((item) => item.id),
          );
          waits = waits.filter((entry) => eligibleItems.has(entry.item));
        }
        const observations: Record<string, { live: number; budget: number } | undefined> = {};
        let previous = snapshot.capacity;
        // Without this core's name, waits cannot be keyed: keep the snapshot as it is.
        let keyed = waits.length === 0;
        if (waits.length > 0) {
          const resolved = yield* localMachine().pipe(Effect.result);
          if (Result.isFailure(resolved)) {
            lines.push(
              watchEvent("capacity-unavailable", {}, "", { error: resolved.failure.message }),
            );
          } else {
            const core = resolved.success;
            keyed = true;
            // Entries and snapshots written under `local` or the OS hostname name this core.
            waits = waits.map((entry) => ({
              ...entry,
              machine: canonicalMachine(entry.machine, core),
            }));
            previous = Object.fromEntries(
              Object.entries(previous).map(([machine, seen]) => [
                canonicalMachine(machine, core),
                seen,
              ]),
            );
            const listed = yield* hc.listing().pipe(Effect.result);
            if (Result.isFailure(listed)) {
              lines.push(
                watchEvent("capacity-unavailable", {}, "", { error: listed.failure.message }),
              );
            } else {
              const machines = [...new Set(waits.map((entry) => entry.machine))];
              for (const machine of machines) {
                const count = yield* liveDelegateCount(machine, listed.success, core).pipe(
                  Effect.result,
                );
                if (Result.isFailure(count)) {
                  lines.push(
                    watchEvent("capacity-unavailable", { machine }, "", {
                      error: count.failure.message,
                    }),
                  );
                  continue;
                }
                const budget = yield* machineDelegateBudget(config, machine, core);
                observations[machine] = { live: count.success, budget: budget.budget };
              }
            }
          }
        }
        if (keyed) {
          const wakes = capacityWakeEvents(waits, observations, previous);
          lines.push(...wakes.events);
          snapshot.capacity = wakes.capacity;
        }
      }
      if (manager) {
        if (leaseSource !== undefined && clock() - lastLeaseRead >= leaseSource.everyMs) {
          lastLeaseRead = clock();
          const read = yield* leaseSource.read.pipe(Effect.result);
          if (Result.isSuccess(read)) {
            if (leaseFailures >= LEASE_BLIND_READS)
              lines.push(
                watchEvent(
                  "fleet-blind-cleared",
                  { home: leaseSource.home },
                  "lease entries are current again; rediscover the fleet",
                ),
              );
            leaseFailures = 0;
            fleetLeases = read.success;
          } else {
            // An unreachable home also counts toward the watcher's own blind ticks.
            if (isOffline(read.failure)) homeDown ??= read.failure;
            leaseFailures += 1;
            if (leaseFailures === LEASE_BLIND_READS)
              lines.push(
                watchEvent(
                  "fleet-blind",
                  { home: leaseSource.home, reads: String(LEASE_BLIND_READS) },
                  "lease entries are from the last good read; treat every lease-only coordinator as stale",
                  { error: failureText(read.failure) },
                ),
              );
          }
        }
        // A failed or empty reading keeps the last good one.
        const labelled = yield* readFleet(fleetExclude).pipe(Effect.option);
        const current = Option.map(labelled, (listed) =>
          joinFleet(listed, fleetLeases, fleetExclude),
        );
        let lookupFailed = false;
        if (Option.isSome(current) && leaseFailures === 0) {
          const liveDomains = new Set<string>([options.domain]);
          for (const [key] of current.value)
            if (key.startsWith("l:")) liveDomains.add(key.slice(2));
            else if (key.startsWith("t:")) {
              const address = key.slice(2);
              let domain = fleetDomains.get(address);
              if (domain === undefined && !fleetLooked.has(address)) {
                const looked = yield* hc.get(address).pipe(Effect.result);
                if (Result.isFailure(looked)) lookupFailed = true;
                else {
                  fleetLooked.add(address);
                  domain = looked.success?.labels[L.domain];
                  if (domain !== undefined) fleetDomains.set(address, domain);
                  const tab = looked.success?.labels["herdr.tab"];
                  if (tab !== undefined) fleetTabs.set(address, tab);
                }
              }
              if (domain !== undefined) liveDomains.add(domain);
            }
          const store = stateStore(config.stateDir);
          // A coordinator whose terminal could not be read may be live: report nothing this tick.
          const domains = lookupFailed
            ? Option.none<string[]>()
            : yield* store.list("backlog").pipe(Effect.option);
          if (Option.isSome(domains)) {
            const backlogs = new Map<string, { id: string; status: string }[]>();
            for (const domain of domains.value) {
              const domainDocument = yield* readDocument(config, domain).pipe(Effect.option);
              if (Option.isSome(domainDocument))
                backlogs.set(
                  domain,
                  domainDocument.value.backlog.items.map(({ id, status }) => ({ id, status })),
                );
            }
            const unattended = unattendedAnswerEvents(backlogs, liveDomains);
            const active = new Set(unattended.map(({ attrs }) => `${attrs.domain} ${attrs.items}`));
            lines.push(
              ...unattended.filter(
                ({ attrs }) =>
                  !snapshot.unattendedAnswers.includes(`${attrs.domain} ${attrs.items}`),
              ),
            );
            snapshot.unattendedAnswers = [...active].toSorted();
          }
        }
        if (Option.isSome(current) && current.value.size > 0) {
          for (const [key, address] of fleetLeases) fleetDomains.set(address, key.slice(2));
          for (const key of current.value.keys()) {
            const address = key.slice(2);
            if (!key.startsWith("t:") || fleetDomains.has(address) || fleetLooked.has(address))
              continue;
            const looked = yield* hc.get(address).pipe(Effect.result);
            if (Result.isFailure(looked)) continue;
            fleetLooked.add(address);
            const domain = looked.success?.labels[L.domain];
            if (domain !== undefined) fleetDomains.set(address, domain);
            const tab = looked.success?.labels["herdr.tab"];
            if (tab !== undefined) fleetTabs.set(address, tab);
          }
          for (const address of fleetLooked)
            if (!current.value.has(`t:${address}`)) fleetLooked.delete(address);
          // The silent baseline also takes each domain's digest, so a first settle that changed
          // nothing stays silent too.
          if (fleet === undefined)
            for (const domain of new Set(fleetDomains.values()))
              if (!fleetDigests.has(domain)) noteDigest(domain, yield* readDigest(config, domain));
          if (fleet !== undefined) {
            const changes = fleetEvents(fleet, current.value, {
              domains: fleetDomains,
              machine: (fleetMachine ??= yield* localMachine().pipe(
                Effect.option,
                Effect.map(Option.getOrUndefined),
              )),
            });
            const focused = yield* hc.focusedTab().pipe(Effect.option);
            if (Option.isSome(focused) && focused.value !== undefined)
              tabFocused.set(focused.value, clock());
            for (const change of changes) {
              const woken = yield* fleetWake(change);
              if (typeof woken !== "string") lines.push(woken);
              else appendLog({ ...change, id: "-" }, woken, clock());
            }
            // Once the user has left a held coordinator's tab for 10 minutes, relay its open asks once.
            for (const [address, held] of fleetHeld) {
              const heldState = current.value.get(`t:${address}`);
              if (heldState !== undefined && userActive(address)) continue;
              fleetHeld.delete(address);
              const domain = held.attrs.domain;
              if (heldState === undefined || domain === undefined) continue;
              const before = fleetDigests.get(domain);
              const digest = yield* readDigest(config, domain);
              const asks = Object.entries(digest?.asks ?? {}).map(([id, ask]) => `${id}: ${ask}`);
              if (asks.length === 0 && heldState !== "blocked") continue;
              noteDigest(domain, digest);
              const delta = digest === undefined ? [] : digestDelta(before, digest);
              const message = yield* readLastMessage(address);
              const about = Object.fromEntries(
                Object.entries(held.attrs).filter(([name]) => name !== "from" && name !== "to"),
              );
              lines.push(
                watchEvent(
                  "fleet-relay",
                  { ...about, state: heldState },
                  "the user left its tab 10m ago; relay its open asks and any question it shows, once",
                  {
                    ...(message === "" ? {} : { "last-message": message }),
                    ...(asks.length === 0 ? {} : { ask: asks }),
                    ...(delta.length === 0 ? {} : { delta }),
                  },
                ),
              );
            }
          }
          nextFleet = current.value;
        }
      }
      const wasFirst = first;
      first = false;
      homeFailures = homeDown === undefined ? 0 : homeFailures + 1;
      homeMessage = homeDown?.message ?? "";

      const owner = yield* ownerState();
      if (
        Option.isSome(document) &&
        owner.terminal !== undefined &&
        owner.terminal.labels[L.role] === "coordinator" &&
        owner.terminal.labels[L.domain] === options.domain
      ) {
        // The document was read this tick, so the count is current; the owner's labels are already
        // in hand, which keeps this to one hc call, and only when the count changed.
        yield* updateWaitingIndicatorBestEffort(config, options.domain);
      }
      const ownerGone = owner.state === "gone";
      const ownerNotice = ownerGone
        ? `owner gone: ${options.owner} no longer runs; nothing will read these events`
        : undefined;
      const events: WatchEvent[] = lines.map((event, index) => ({
        ...event,
        id: (state.nextEventId + index).toString(36),
      }));
      const newEventIds = new Set(events.map((event) => event.id));
      const staged: WatchState = {
        ...state,
        outbox: [...state.outbox, ...events],
        nextEventId: state.nextEventId + events.length,
        staged: snapshot,
      };
      // The outbox and staged snapshot are one atomic write. Recovery commits the staged snapshot
      // before another poll, so a crash cannot regenerate and enqueue the same snapshot transition.
      const committed: WatchState = {
        ...staged,
        ...snapshot,
        staged: undefined,
        outboxIntents: [],
      };
      // A tick that found nothing new and changed nothing leaves the file as it is.
      const unchanged =
        !unsaved && events.length === 0 && JSON.stringify(committed) === JSON.stringify(state);
      const stagedWritten = unchanged || (yield* commit(staged));
      if (unchanged) {
        state = committed;
        fleet = nextFleet;
      } else if (!stagedWritten) {
        // Nothing advanced: the next tick regenerates this tick's events from the same state.
        first = wasFirst;
      } else {
        state = committed;
        yield* commit(state);
        fleet = nextFleet;
      }
      // The notice needs no state: it goes out through the emit channel, or the delivery status.
      if (writeNotice !== undefined) {
        const notice = writeNotice;
        writeNotice = undefined;
        lastDelivery = notice;
        if (options.follow) yield* Effect.promise(async () => options.emit(notice));
      }
      // The user's edits leave the document only once their events are committed to the outbox. A
      // failed clear retries next tick; the fired keys keep the events from queuing twice.
      if (stagedWritten && Option.isSome(document) && snapshot.edited.length > 0)
        yield* editsClear(
          config,
          options.domain,
          snapshot.edited.map((key) => key.split(" ")[0] ?? ""),
        ).pipe(Effect.ignore);
      // Markers follow the committed events: a crash before them re-samples the session later,
      // duplicating a retro rather than losing one.
      if (stagedWritten)
        for (const mark of marks) yield* markSettled(config.stateDir, mark.session, mark.retro);

      const items = Option.isSome(document) ? document.value.backlog.items : [];
      lastTick = clock();
      viewOwnerState = owner.state;
      if (ownerGone && options.deliver && !sendInFlight) {
        lastDelivery =
          state.outbox.length > 0 ? "error: owner gone; events remain queued" : "owner gone";
        for (const event of state.outbox) appendLog(event, "error: owner gone", lastTick);
        renderView(items);
        return [];
      }
      if (owner.state === "unknown" && options.deliver && !sendInFlight) {
        const retryMs = Math.min(
          options.intervalMs * 2 ** Math.max(0, failures),
          MAX_RETRY_DELAY_MS,
        );
        lastDelivery = `error: owner status unavailable; retry in ${Math.ceil(retryMs / 1000)}s`;
        for (const event of state.outbox) appendLog(event, lastDelivery, lastTick);
        renderView(items);
        yield* sleep(retryMs);
        continue;
      }
      const pendingEvents = [...state.outbox];
      const pending = pendingEvents.length > 0;
      const delivery = yield* deliverPending();
      if (options.deliver && pending && !sendInFlight) {
        const retrySeconds = Math.ceil(options.intervalMs / 1000);
        lastDelivery = delivery.sent
          ? `sent to ${options.owner}`
          : `${delivery.failure?.kind === "blocked" ? "refused" : "error"}: ${delivery.failure?.message ?? "delivery failed"}; retry in ${retrySeconds}s`;
        for (const event of pendingEvents) {
          if (deliveredThisTick.has(event.id)) continue;
          const replayed = newEventIds.has(event.id) ? "" : "replayed from outbox, ";
          appendLog(
            event,
            delivery.sent ? `${replayed}sent to ${options.owner}` : `${replayed}${lastDelivery}`,
            lastTick,
          );
        }
      }
      renderView(items);
      if (options.follow && ownerNotice !== undefined)
        yield* Effect.promise(async () => options.emit(ownerNotice));
      if (ownerGone) return options.follow ? [] : [ownerNotice ?? "owner gone"];
      if (!options.follow && (pending || events.length > 0)) finishing = [];

      if (failures >= 3 || homeFailures >= 3) {
        const blind =
          failures >= 3
            ? `blind: herdr-core unreadable 3 times: ${failureMessage}; re-arm the watcher`
            : `blind: state home ${homeDown?.home ?? "?"} unreachable 3 times: ${homeMessage}; re-arm the watcher`;
        if (!options.deliver) {
          if (options.follow) {
            yield* Effect.promise(async () => options.emit(blind));
            return [];
          }
          return [blind];
        }
        // Stay alive through Herdr restarts, backing off to at most one retry per minute.
        yield* sleep(
          Math.min(
            options.intervalMs * 2 ** (Math.max(failures, homeFailures) - 1),
            MAX_RETRY_DELAY_MS,
          ),
        );
        continue;
      }
      if (options.follow) {
        yield* pause(options.intervalMs);
        continue;
      }
      const remaining = options.maxMs - (clock() - started);
      if (remaining <= 0) {
        // A read may have completed during delivery, after this tick drained results. Commit it
        // on the next tick before returning; no further jobs can start beyond the deadline.
        if (completedPrs.size > 0 && Option.isSome(document)) continue;
        return (
          finishing ?? [
            `alive: no events in ${Math.round(options.maxMs / 60_000)}m; re-arm the watcher`,
          ]
        );
      }
      if (
        finishing !== undefined &&
        prJobs.size === 0 &&
        pendingSubscriptions.size === 0 &&
        completedPrs.size === 0
      )
        return finishing;
      yield* pause(Math.min(options.intervalMs, remaining));
    }
  }).pipe(
    Effect.ensuring(
      Effect.gen(function* () {
        process.removeListener("SIGTERM", onSignal);
        process.removeListener("SIGINT", onSignal);
        process.removeListener("SIGHUP", onSignal);
        process.removeListener("exit", stopListening);
        unfollow();
        stopListening();
        yield* Fiber.interruptAll(prJobs.values());
        yield* release;
      }),
    ),
  );
});
