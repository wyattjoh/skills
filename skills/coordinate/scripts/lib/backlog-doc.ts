import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Clock, Effect, Option } from "effect";
import { staleSubscriptionIds } from "./item-staleness.ts";
import { prWatchState, type WatchCursor } from "./pr-batch.ts";
import {
  addAskToFinding,
  answerFinding,
  discussionNoteFromAnswer,
  addBoundary,
  addCheckout,
  addFinding,
  addItem,
  addPolicy,
  addPrSubscription,
  addRetro,
  type BoundaryList,
  closeRetro,
  endRetro,
  filedUnder,
  closeFinding,
  promoteFinding,
  closeItem,
  clearEdits,
  editDecision,
  editFinding,
  editItem,
  emptyBacklog,
  fileDelegate,
  idleDelegated,
  type ItemAskInput,
  type ItemUpdate,
  matchingPrSubscriptions,
  type OpResult,
  recordEdit,
  removeBoundary,
  removeCheckout,
  removePolicy,
  removePrSubscription,
  replaceBoundary,
  replacePolicy,
  requestPrRecheck,
  requestStart,
  RETAINED_CLOSED,
  retain,
  setFocus,
  unfileable,
  unfileDelegate,
  updateItem,
} from "./backlog-store/ops.ts";
import { archivePath } from "./backlog-store/paths.ts";
import {
  policyCitation,
  renderBacklog,
  renderBacklogRecord,
  renderRetro,
  retroLine,
} from "./backlog-store/render.ts";
import {
  type BacklogViewOptions,
  findBacklogRecord,
  retroView,
  shapeBacklog,
} from "./backlog-view.ts";
import {
  type Ask,
  type Backlog,
  blockedItems,
  type DelegateRef,
  FINDING_DETAIL_SHAPE,
  findingDetailProblem,
  type Finding,
  type Item,
  type Policy,
  type PrSubscription,
  parseBlockerRef,
  proseSource,
  readerVersionMessage,
  type RecordEdit,
  type RetroReason,
  unsupportedReaderVersion,
  validateBacklog,
} from "./backlog-store/schema.ts";

const policyBodyOf = (policy: Policy): string => proseSource(policy.text, policy.markdown);
import { absolutePath, type Config } from "./config.ts";
import { canonicalMachine, localMachine } from "./delegate-capacity.ts";
import { backlogPath, members, Refused } from "./fleet.ts";
import { machineNames } from "./herdr.ts";
import { stateStore } from "./state.ts";
import {
  BacklogError,
  keys,
  optionUnlessOffline,
  runCommand,
  type CommandStep,
  type StateStore,
  type StoreOffline,
  type StoreUnreadable,
} from "./state-store.ts";
import { environment, homeOf } from "./cli-runtime.ts";
import { fetchPrActivity, parsePrRef } from "./pr-activity.ts";
import {
  claimPrSubscription,
  prLinkNeeds,
  reconcilePrLinks,
  unsubscribedLinks,
} from "./backlog-store/pr-links.ts";

export { BacklogError };

const storeOf = (config: Config): StateStore => stateStore(config.stateDir);

const unreadable = (error: StoreUnreadable): BacklogError =>
  new BacklogError({
    path: error.location,
    message:
      error.stage === "parse" ? `${error.location} is not JSON: ${error.detail}` : error.message,
  });

const decode = (path: string, value: unknown): Effect.Effect<Backlog, BacklogError> => {
  const unsupportedVersion = unsupportedReaderVersion(value);
  if (unsupportedVersion !== undefined)
    return Effect.fail(
      Object.assign(
        new BacklogError({
          path,
          message: `${path}: ${readerVersionMessage(unsupportedVersion)}`,
        }),
        { minimumReaderVersion: unsupportedVersion },
      ),
    );
  const checked = validateBacklog(value);
  return checked.ok
    ? Effect.succeed(checked.backlog)
    : Effect.fail(
        new BacklogError({ path, message: `${path} is invalid: ${checked.errors.join("; ")}` }),
      );
};

export { archivePath };

const missing = (location: string, domain: string) =>
  new Refused({
    message: `no backlog for ${domain} at ${location}; run coordinate start ${domain}`,
  });

/**
 * Run a backlog command through the store, reporting an unreadable document as a `BacklogError`.
 */
const command = <A>(
  config: Config,
  domain: string,
  step: (
    current: unknown,
    path: string,
  ) => Effect.Effect<CommandStep<A>, BacklogError | Refused | StoreOffline>,
): Effect.Effect<A, BacklogError | Refused | StoreOffline> => {
  const store = storeOf(config);
  const key = keys.backlog(domain);
  const path = store.location(key);
  const refusal = store.refusal(key);
  if (refusal !== undefined) return Effect.fail(new Refused({ message: refusal }));
  return runCommand(store, key, (current) => step(current.value, path)).pipe(
    Effect.mapError((error) => (error._tag === "StoreUnreadable" ? unreadable(error) : error)),
  );
};

/**
 * What a refusable backlog command returns from inside the store: a reason, or its value.
 */
type Outcome<A> = { ok: false; reason: string } | { ok: true; value: A };

/**
 * Whether the domain has a backlog document. One that exists but cannot be read still counts.
 * @param config Config.
 * @param domain Domain.
 * @returns True when present.
 */
export const documentExists = (
  config: Config,
  domain: string,
): Effect.Effect<boolean, StoreOffline> =>
  storeOf(config)
    .read(keys.backlog(domain))
    .pipe(
      Effect.map((stored) => stored.value !== null),
      Effect.catchTag("StoreUnreadable", () => Effect.succeed(true)),
    );

/**
 * The domains with a backlog document, in name order.
 * @param config Config.
 * @returns Domain names.
 */
export const listDomains = (config: Config): Effect.Effect<string[], StoreOffline> =>
  storeOf(config)
    .list("backlog")
    .pipe(
      Effect.map((domains) => [...domains].toSorted()),
      Effect.catchTag("StoreUnreadable", () => Effect.succeed([] as string[])),
    );

/**
 * Create the domain's document when it is missing. An existing document is left untouched.
 * @param config Config.
 * @param domain Domain.
 * @returns The path, whether it was created, and the legacy Markdown path recorded.
 */
export const createDocument = Effect.fn("createDocument")(function* (
  config: Config,
  domain: string,
) {
  const markdown = backlogPath(config.backlogDir, domain);
  return yield* command<{ path: string; created: boolean; legacy: string | null }>(
    config,
    domain,
    (current, path) =>
      Effect.sync(() => {
        if (current !== null)
          return { write: false as const, value: { path, created: false, legacy: null } };
        const legacy = existsSync(markdown) ? markdown : null;
        return {
          write: true as const,
          next: emptyBacklog(domain, legacy),
          value: { path, created: true, legacy },
        };
      }),
  );
});

const refused = <T>(reason: string): CommandStep<Outcome<T>> => ({
  write: false,
  value: { ok: false, reason },
});

/**
 * Seed the backlog of a coordinator about to start, in one write under the lock: create the
 * document when missing, add the folder to the owned Boundary when absent, and add each title as an
 * open item unless an item not yet closed already has it, so a retry adds nothing twice. A refused
 * step writes nothing, and an unchanged document is not rewritten.
 * @param config Config.
 * @param domain Domain.
 * @param input The owned folder, the item titles, and the time as an ISO string.
 * @returns The path, whether the document was created, whether the folder was added, the items
 *   added, and the items already present.
 */
export const seedDocument = Effect.fn("seedDocument")(function* (
  config: Config,
  domain: string,
  input: { owned: string; titles: readonly string[]; now: string },
) {
  const markdown = backlogPath(config.backlogDir, domain);
  type Seeded = {
    path: string;
    created: boolean;
    added: boolean;
    items: Item[];
    present: Item[];
  };
  const result = yield* command<Outcome<Seeded>>(config, domain, (stored, path) =>
    Effect.gen(function* () {
      const created = stored === null;
      const current = created
        ? emptyBacklog(domain, existsSync(markdown) ? markdown : null)
        : yield* decode(path, stored);
      const bounded = addBoundary(current, { path: input.owned, list: "owned" });
      if (!bounded.ok) return refused<Seeded>(bounded.reason);
      const seeded = input.titles.reduce<OpResult<{ items: Item[]; present: Item[] }>>(
        (previous, title) => {
          if (!previous.ok) return previous;
          const present = previous.backlog.items.find(
            (item) =>
              item.title === title.trim() && item.status !== "done" && item.status !== "dismissed",
          );
          if (present)
            return {
              ...previous,
              value: { ...previous.value, present: [...previous.value.present, present] },
            };
          const added = addItem(previous.backlog, { title, now: input.now });
          if (!added.ok) return { ok: false, reason: `--item: ${added.reason}` };
          return {
            ok: true,
            backlog: added.backlog,
            value: { ...previous.value, items: [...previous.value.items, added.value] },
          };
        },
        { ok: true, backlog: bounded.backlog, value: { items: [], present: [] } },
      );
      if (!seeded.ok) return refused<Seeded>(seeded.reason);
      const value: Outcome<Seeded> = {
        ok: true,
        value: { path, created, added: bounded.value.added, ...seeded.value },
      };
      if (!created && !bounded.value.added && seeded.value.items.length === 0)
        return { write: false as const, value };
      const checked = validateBacklog(seeded.backlog);
      if (!checked.ok) return refused<Seeded>(checked.errors.join("; "));
      return { write: true as const, next: checked.backlog, value };
    }),
  );
  if (!result.ok) return yield* new Refused({ message: result.reason });
  return result.value;
});

/**
 * Read and validate the domain's document.
 * @param config Config.
 * @param domain Domain.
 * @returns The document and its path; refused when missing, a `BacklogError` when unreadable.
 */
export const readDocument = Effect.fn("readDocument")(function* (config: Config, domain: string) {
  const store = storeOf(config);
  const key = keys.backlog(domain);
  const path = store.location(key);
  const stored = yield* store
    .read(key)
    .pipe(Effect.catchTag("StoreUnreadable", (error) => Effect.fail(unreadable(error))));
  if (stored.value === null) return yield* missing(path, domain);
  const backlog = yield* decode(path, stored.value);
  return { path, backlog, version: stored.version };
});

/**
 * Apply a pure operation under the lock: read, apply, validate, archive closed records beyond the
 * newest `RETAINED_CLOSED`, write. A refused operation or an invalid result writes nothing.
 * @param config Config.
 * @param domain Domain.
 * @param operation Pure operation.
 * @returns The operation's value.
 */
const change = <A>(config: Config, domain: string, operation: (backlog: Backlog) => OpResult<A>) =>
  Effect.gen(function* () {
    // Checked before the lock too, so a missing domain is refused without touching the state dir.
    if (!(yield* documentExists(config, domain)))
      return yield* missing(storeOf(config).location(keys.backlog(domain)), domain);
    const result = yield* command<Outcome<A>>(config, domain, (stored, path) =>
      Effect.gen(function* () {
        if (stored === null) return yield* missing(path, domain);
        const applied = operation(yield* decode(path, stored));
        if (!applied.ok)
          return { write: false as const, value: { ok: false as const, reason: applied.reason } };
        const checked = validateBacklog(applied.backlog);
        if (!checked.ok)
          return {
            write: false as const,
            value: { ok: false as const, reason: checked.errors.join("; ") },
          };
        const kept = retain(checked.backlog, RETAINED_CLOSED);
        // Before the write, so a crash between the two repeats a line rather than losing one.
        yield* storeOf(config).appendArchive(
          domain,
          kept.archived.map((record) => JSON.stringify(record)),
        );
        return {
          write: true as const,
          next: kept.backlog,
          value: { ok: true as const, value: applied.value },
        };
      }),
    );
    if (!result.ok) return yield* new Refused({ message: result.reason });
    return result.value;
  });

const json = (value: unknown): string[] => [JSON.stringify(value, null, 2)];

/**
 * A new subscription for a PR, from its complete initial snapshot, read outside the backlog lock.
 * @param config Config.
 * @param ref Parsed PR ref.
 * @returns The subscription, refused when the read times out.
 */
const fetchBaseline = Effect.fn("fetchBaseline")(function* (
  config: Config,
  ref: NonNullable<ReturnType<typeof parsePrRef>>,
) {
  const snapshot = yield* fetchPrActivity(config, ref).pipe(Effect.timeoutOption(120_000));
  if (Option.isNone(snapshot))
    return yield* new Refused({
      message: `timed out fetching the complete baseline for ${ref.key} after 120 seconds; this attempt did not add a subscription`,
    });
  const baseline = snapshot.value;
  return {
    id: randomUUID(),
    pr: ref.key,
    baseline: {
      status: baseline.status,
      ids: baseline.activities.map((entry) => `${entry.kind}:${entry.id}`),
    },
  } satisfies PrSubscription;
});

/**
 * Canonical item PR links from the refs a caller typed: GitHub hosts lowercased, as subscriptions are.
 * @param config Config.
 * @param flag The flag name, for the refusal.
 * @param refs Refs as typed.
 * @returns Canonical refs, refused on one that is not host/owner/repo#number.
 */
export const canonicalPrRefs = Effect.fn("canonicalPrRefs")(function* (
  config: Config,
  flag: string,
  refs: readonly string[],
) {
  const out: string[] = [];
  for (const input of refs) {
    const parsed = parsePrRef(input);
    if (parsed === undefined)
      return yield* new Refused({
        message: `--${flag} ${JSON.stringify(input)} must look like host/owner/repo#number`,
      });
    out.push(config.forges[parsed.host] === "github" ? parsed.key.toLowerCase() : parsed.key);
  }
  return out;
});

/**
 * Apply an item operation and keep PR subscriptions in step with its links in the same write: the
 * baselines of newly linked PRs are read first, outside the lock, and each subscription the
 * operation orphans is removed with it. A link whose baseline could not be read stays linked and is
 * reported as unsubscribed.
 * @param config Config.
 * @param domain Domain.
 * @param operation The item operation.
 * @returns Its value; refused after the write when a baseline was missing.
 */
const changeWithPrLinks = <A>(
  config: Config,
  domain: string,
  operation: (backlog: Backlog) => OpResult<A>,
  requested: readonly string[] = [],
) =>
  Effect.gen(function* () {
    const isGithub = (host: string): boolean => config.forges[host] === "github";
    const { backlog } = yield* readDocument(config, domain);
    const dry = operation(backlog);
    const baselines = new Map<string, PrSubscription>();
    const failures = new Map<string, string>();
    for (const ref of dry.ok ? prLinkNeeds(backlog, dry.backlog, isGithub, requested) : []) {
      const parsed = parsePrRef(ref);
      if (parsed === undefined) continue;
      const fetched = yield* fetchBaseline(config, parsed).pipe(
        Effect.map((subscription) => ({ subscription }) as const),
        Effect.catchTags({
          Refused: (error) => Effect.succeed({ failure: error.message }),
          PrActivityError: (error) => Effect.succeed({ failure: error.message }),
        }),
      );
      if ("subscription" in fetched) baselines.set(ref, fetched.subscription);
      else failures.set(ref, fetched.failure);
    }
    let unconfirmed: string[] = [];
    const value = yield* change(config, domain, (current) => {
      const applied = operation(current);
      if (!applied.ok) return applied;
      const synced = reconcilePrLinks(current, applied.backlog, baselines, isGithub, requested);
      unconfirmed = synced.unconfirmed;
      return { ok: true as const, backlog: synced.backlog, value: applied.value };
    });
    if (unconfirmed.length > 0)
      return yield* new Refused({
        message: `linked, but not subscribed (subscription unconfirmed): ${unconfirmed
          .map((ref) => `${ref} (${failures.get(ref) ?? "no baseline"})`)
          .join("; ")}; repeat --pr with the same ref to retry`,
      });
    return value;
  });

/**
 * Subscribe to a PR only after reading its complete initial snapshot. Existing subscriptions are
 * returned without polling, and a concurrent duplicate never replaces the winning baseline.
 * @param config Config.
 * @param domain Domain.
 * @param input PR reference.
 * @returns Human-readable result.
 */
export const prSubscribe = Effect.fn("prSubscribe")(function* (
  config: Config,
  domain: string,
  input: string,
) {
  const parsed = parsePrRef(input);
  if (parsed === undefined)
    return yield* new Refused({ message: `invalid PR reference ${JSON.stringify(input)}` });
  const github = config.forges[parsed.host] === "github";
  const ref = github ? parsePrRef(parsed.key.toLowerCase())! : parsed;
  const { backlog } = yield* readDocument(config, domain);
  const existing = matchingPrSubscriptions(backlog, ref.key, github);
  if (existing.length > 1)
    return yield* new Refused({
      message: `multiple subscriptions match ${ref.key}: ${existing.map((entry) => `${entry.pr} (${entry.id})`).join(", ")}; remove a specific generation with coordinate pr unsubscribe ${ref.key} --id <id> --domain ${domain}`,
    });
  if (existing.length === 1) {
    // Subscribing by hand claims a subscription an item link made, so closing the item keeps it.
    const [only] = existing;
    if (only?.linked)
      yield* change(config, domain, (current) => claimPrSubscription(current, only.id));
    return [`already subscribed to ${ref.key}`];
  }
  const subscription = yield* fetchBaseline(config, ref);
  const result = yield* change(config, domain, (current) =>
    addPrSubscription(current, subscription, github),
  );
  return [result.added ? `subscribed to ${ref.key}` : `already subscribed to ${ref.key}`];
});

/**
 * Remove an explicit PR watch without contacting the forge.
 * @param config Config.
 * @param domain Domain.
 * @param input PR reference.
 * @param id Optional generation UUID to remove when legacy aliases conflict.
 * @returns Human-readable result.
 */
export const prUnsubscribe = Effect.fn("prUnsubscribe")(function* (
  config: Config,
  domain: string,
  input: string,
  id?: string,
) {
  const ref = parsePrRef(input);
  if (ref === undefined)
    return yield* new Refused({ message: `invalid PR reference ${JSON.stringify(input)}` });
  const github = config.forges[ref.host] === "github";
  yield* change(config, domain, (backlog) => removePrSubscription(backlog, ref.key, github, id));
  return [`unsubscribed from ${ref.key}`];
});

/**
 * `coordinate pr recheck`: record a request that the watcher poll every PR subscription on its
 * next tick, bypassing pacing and cached batches. The watcher acts on it; nothing is polled here.
 * First subscribes each PR an open item links without a subscription (baselines read outside the
 * lock); when a baseline cannot be read the rest and the request are still recorded, then refused.
 * @param config Config.
 * @param domain Domain.
 * @param now ISO time of the request.
 * @returns Human-readable result.
 */
export const prRecheck = Effect.fn("prRecheck")(function* (
  config: Config,
  domain: string,
  now: string,
) {
  const isGithub = (host: string): boolean => config.forges[host] === "github";
  const { backlog: before } = yield* readDocument(config, domain);
  const fetched = new Map<string, PrSubscription>();
  const failed: string[] = [];
  for (const ref of unsubscribedLinks(before, isGithub)) {
    const parsed = parsePrRef(ref);
    if (parsed === undefined) continue;
    const result = yield* fetchBaseline(config, parsed).pipe(
      Effect.map((subscription) => ({ subscription }) as const),
      Effect.catchTags({
        Refused: (error) => Effect.succeed({ failure: error.message }),
        PrActivityError: (error) => Effect.succeed({ failure: error.message }),
      }),
    );
    if ("subscription" in result) fetched.set(ref, result.subscription);
    else failed.push(`could not subscribe ${ref}: ${result.failure}`);
  }
  let added: string[] = [];
  const { count } = yield* change(config, domain, (backlog) => {
    const fresh = new Set(unsubscribedLinks(backlog, isGithub));
    const adding = [...fetched].filter(([ref]) => fresh.has(ref));
    added = adding.map(([ref]) => ref);
    const next = {
      ...backlog,
      prSubscriptions: [
        ...(backlog.prSubscriptions ?? []),
        ...adding.map(([, subscription]) => ({ ...subscription, linked: true as const })),
      ],
    };
    return requestPrRecheck(next, now);
  });
  const lines = [
    `${count} subscription${count === 1 ? "" : "s"} marked for recheck`,
    ...added.map((ref) => `subscribed ${ref}`),
    ...failed,
  ];
  if (failed.length > 0) return yield* new Refused({ message: lines.join("\n") });
  return lines;
});

/**
 * List explicit PR watches in a domain.
 * @param config Config.
 * @param domain Domain.
 * @param asJson Whether to output JSON.
 * @param latest The watcher's latest seen status by subscription id; JSON adds each entry's
 * `status` from it, else from the entry's baseline, with `statusSource` naming which.
 * @param cursors The watcher's cursor by subscription id; JSON adds each entry's `lastCheckedAt`,
 * `nextCheckAt` and `paceReason` from it (see {@link prWatchState}).
 * @param listening The subscription ids a live watcher holds an event listener for; JSON marks each
 * `listening: true` and reports its `paceReason` as "listening".
 * @returns Lines to print.
 */
export const prList = Effect.fn("prList")(function* (
  config: Config,
  domain: string,
  asJson: boolean,
  latest: Readonly<Record<string, PrSubscription["baseline"]["status"]>> = {},
  cursors: Readonly<Record<string, WatchCursor | undefined>> = {},
  listening: readonly string[] = [],
) {
  const { backlog } = yield* readDocument(config, domain);
  const subscriptions = backlog.prSubscriptions ?? [];
  const now = yield* Clock.currentTimeMillis;
  const stale = staleSubscriptionIds(backlog, now, (host) => config.forges[host] === "github");
  return asJson
    ? json(
        subscriptions.map((entry) => {
          const seen = latest[entry.id];
          return {
            ...entry,
            status: seen ?? entry.baseline.status,
            statusSource: seen === undefined ? "baseline" : "watch",
            ...prWatchState(
              cursors[entry.id],
              entry.baseline.status,
              stale.has(entry.id),
              listening.includes(entry.id) ? { id: entry.id } : undefined,
            ),
            ...(listening.includes(entry.id) ? { listening: true } : {}),
          };
        }),
      )
    : subscriptions.length === 0
      ? ["(none)"]
      : subscriptions.map((entry) => entry.pr);
});

/**
 * An applied operation with the user's change recorded beside it, when `editedAt` is set (the
 * caller is outside every Herdr terminal) and the text really changed. The coordinator's own
 * edits pass no time and record nothing: it made them.
 */
const withEdit = <A>(
  applied: OpResult<A>,
  editedAt: string | undefined,
  edit: (value: A) => Omit<RecordEdit, "id" | "at">,
): OpResult<A> => {
  if (!applied.ok || editedAt === undefined) return applied;
  const changed = edit(applied.value);
  if (changed.old === changed.new) return applied;
  return { ...applied, backlog: recordEdit(applied.backlog, { ...changed, at: editedAt }) };
};

/**
 * The backlog with the closed items its archive holds added back, for `--done`. The archive is
 * read on the home (herdr-doc). A line repeated by a retried write counts once, a record the
 * document still holds is not doubled, and an archive that does not validate is left out.
 */
const withArchivedItems = Effect.fn("withArchivedItems")(function* (
  config: Config,
  backlog: Backlog,
) {
  const text = yield* storeOf(config).readArchive(backlog.domain);
  if (text === undefined) return backlog;
  const held = new Set([...backlog.items, ...backlog.findings].map((record) => record.id));
  const archived = new Map<string, unknown>();
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const record = JSON.parse(line) as { id?: unknown; kind?: unknown };
      if (typeof record.id === "string" && record.kind === undefined && !held.has(record.id))
        archived.set(record.id, record);
    } catch {
      // A torn last line from a crash mid-append reads as nothing.
    }
  }
  if (archived.size === 0) return backlog;
  const checked = validateBacklog({ ...backlog, items: [...backlog.items, ...archived.values()] });
  return checked.ok ? checked.backlog : backlog;
});

/**
 * `coordinate backlog show`: the document rendered as Markdown, or printed as JSON.
 * @param config Config.
 * @param domain Domain.
 * @param asJson Print the document instead.
 * @param live Session ids of the live delegates when the caller already has them; otherwise
 * they are read, only when an item is delegated. Unreadable liveness marks nothing.
 * @param showDone Include closed items in text output; JSON output is unchanged.
 * @param verbose Render full context, options and recommendations for answered asks.
 * @returns Lines to print.
 */
export const showBacklog = Effect.fn("showBacklog")(function* (
  config: Config,
  domain: string,
  asJson: boolean,
  live: ReadonlySet<string> | undefined = undefined,
  showDone = false,
  verbose = false,
) {
  const { backlog } = yield* readDocument(config, domain);
  if (asJson) return json(backlog);
  const sessions =
    live ??
    (backlog.items.some((item) => item.status === "delegated")
      ? yield* members(domain, yield* refSessions(config, domain)).pipe(
          Effect.map((found) => new Set(found.map((delegate) => delegate.session))),
          Effect.catch(() => Effect.succeed(undefined)),
        )
      : undefined);
  const idle = sessions ? idleDelegated(backlog, sessions).map((item) => item.id) : [];
  const shown = showDone ? yield* withArchivedItems(config, backlog) : backlog;
  const blockers = yield* blockerContext(config, backlog);
  return [renderBacklog(shown, new Set(idle), showDone, verbose, blockers).trimEnd()];
});

/**
 * Read the backlog for MCP or a single record for the CLI. Closed items come from the archive
 * when `done` is set.
 * @param config Config.
 * @param domain Domain.
 * @param options What to include.
 * @param format Markdown for one record, otherwise the JSON agent view.
 * @returns The rendered view; refused when `id` names no record.
 */
const backlogSource = Effect.fn("backlogSource")(function* (
  config: Config,
  domain: string,
  options: BacklogViewOptions,
) {
  const { backlog } = yield* readDocument(config, domain);
  return options.done &&
    (options.id === undefined || findBacklogRecord(backlog, options.id) === undefined)
    ? yield* withArchivedItems(config, backlog)
    : backlog;
});

const shapedView = (source: Backlog, options: BacklogViewOptions) => {
  const shaped = shapeBacklog(source, options);
  return typeof shaped === "string" ? new Refused({ message: shaped }) : shaped;
};

/**
 * The backlog shaped for an agent, as a value.
 * @param config Config.
 * @param domain Domain.
 * @param options What to include.
 * @returns The shaped view; refused when `id` names no record.
 */
export const backlogViewValue = Effect.fn("backlogViewValue")(function* (
  config: Config,
  domain: string,
  options: BacklogViewOptions,
) {
  const shaped = shapedView(yield* backlogSource(config, domain, options), options);
  return shaped instanceof Refused ? yield* shaped : shaped;
});

export const backlogView = Effect.fn("backlogView")(function* (
  config: Config,
  domain: string,
  options: BacklogViewOptions,
  format: "json" | "markdown" = "json",
) {
  const source = yield* backlogSource(config, domain, options);
  if (format === "markdown" && options.id !== undefined) {
    const record = findBacklogRecord(source, options.id);
    if (record !== undefined) return [renderBacklogRecord(record, source)];
  }
  const shaped = shapedView(source, options);
  return shaped instanceof Refused ? yield* shaped : [JSON.stringify(shaped)];
});

/**
 * Every other domain's backlog, read side by side, for blockers named there and the items there
 * that wait on this backlog's. A domain that cannot be read is left out, so its blockers show as
 * unknown.
 * @param config Config.
 * @param backlog The shown backlog.
 * @returns The other backlogs by domain, and what waits on each item of the shown one.
 */
const blockerContext = Effect.fn("blockerContext")(function* (config: Config, backlog: Backlog) {
  const domains = yield* listDomains(config).pipe(Effect.orElseSucceed(() => [] as string[]));
  const reads = yield* Effect.forEach(
    domains.filter((domain) => domain !== backlog.domain),
    (domain) =>
      readDocument(config, domain).pipe(
        Effect.map((read) => [domain, read.backlog] as const),
        Effect.option,
      ),
    { concurrency: 8 },
  );
  const others = new Map(reads.flatMap((read) => (Option.isSome(read) ? [read.value] : [])));
  const all = [backlog, ...others.values()];
  return {
    other: (domain: string) => others.get(domain),
    blocks: (id: string) => all.flatMap((source) => blockedItems(source, backlog.domain, id)),
  };
});

/**
 * Refuse a blocker ref to another domain with no backlog, or to an item that backlog does not
 * hold. Refs to this domain are checked by the update itself.
 * @param config Config.
 * @param domain The updated item's domain.
 * @param refs The refs `--blocked-by` adds.
 */
const checkForeignBlockers = Effect.fn("checkForeignBlockers")(function* (
  config: Config,
  domain: string,
  refs: readonly string[],
) {
  for (const ref of refs) {
    const parsed = parseBlockerRef(ref);
    if (parsed?.domain === undefined || parsed.domain === domain) continue;
    if (!(yield* documentExists(config, parsed.domain)))
      return yield* new Refused({
        message: `no backlog for domain ${parsed.domain}, so ${ref.trim()} names no item`,
      });
    const { backlog } = yield* readDocument(config, parsed.domain);
    if (!backlog.items.some((item) => item.id === parsed.id))
      return yield* new Refused({ message: `no item ${parsed.id} in ${parsed.domain}` });
  }
});

/**
 * `coordinate item add`: add an open item.
 * @param config Config.
 * @param domain Domain.
 * @param input Title, touched repos, optional due date, `--json`, and the time.
 * @returns Lines to print.
 */
export const itemAddValue = Effect.fn("itemAddValue")(function* (
  config: Config,
  domain: string,
  input: {
    title: string;
    touch?: readonly string[];
    due?: string | undefined;
    prs?: readonly string[];
    now: string;
  },
) {
  const prs = yield* canonicalPrRefs(config, "pr", input.prs ?? []);
  return yield* changeWithPrLinks(
    config,
    domain,
    (backlog) => addItem(backlog, { ...input, prs }),
    prs,
  );
});

export const itemAdd = Effect.fn("itemAdd")(function* (
  config: Config,
  domain: string,
  input: Parameters<typeof itemAddValue>[2] & { json: boolean },
) {
  const item = yield* itemAddValue(config, domain, input);
  return input.json ? json(item) : [`added ${item.id}: ${item.title}`];
});

/**
 * `coordinate item close`: close an item as done or dismissed with an outcome.
 * @param config Config.
 * @param domain Domain.
 * @param input Item id, outcome, `--dismissed`, `--json`, and the time.
 * @returns Lines to print.
 */
export const itemCloseValue = Effect.fn("itemCloseValue")(function* (
  config: Config,
  domain: string,
  input: {
    id: string;
    outcome: string;
    outcomeMarkdown?: string | undefined;
    dismissed: boolean;
    now: string;
  },
) {
  return yield* changeWithPrLinks(config, domain, (backlog) =>
    closeItem(backlog, {
      id: input.id,
      outcome: input.outcome,
      outcomeMarkdown: input.outcomeMarkdown,
      dismissed: input.dismissed,
      now: input.now,
    }),
  );
});

export const itemClose = Effect.fn("itemClose")(function* (
  config: Config,
  domain: string,
  input: Parameters<typeof itemCloseValue>[2] & { json: boolean },
) {
  const item = yield* itemCloseValue(config, domain, input);
  return input.json
    ? json(item)
    : [`${item.status} ${item.id}: ${proseSource(item.outcome, item.outcomeMarkdown)}`];
});

/**
 * `coordinate item start`: record the user's request that the coordinator start an item now. The
 * watcher delivers it as a `start` event. A request already pending is kept as it was.
 * @param config Config.
 * @param domain Domain.
 * @param input Item id, the optional note's Markdown, `--json`, and the time.
 * @returns Lines to print.
 */
export const itemStart = Effect.fn("itemStart")(function* (
  config: Config,
  domain: string,
  input: { id: string; noteMarkdown?: string | undefined; json: boolean; now: string },
) {
  const { item, requested } = yield* change(config, domain, (backlog) =>
    requestStart(backlog, { id: input.id, noteMarkdown: input.noteMarkdown, now: input.now }),
  );
  if (input.json) return json(item);
  const at = item.startRequested?.at ?? input.now;
  return [
    requested
      ? `start requested for ${item.id} at ${at}${item.startRequested?.noteMarkdown === undefined ? "" : " with a note"}: ${item.title}`
      : `start already requested for ${item.id} at ${at}: ${item.title}`,
  ];
});

/**
 * `coordinate item edit`: change an item's title, a closed item's outcome, or one decision (by
 * its `decisionKey`), or delete that decision. With `editedAt` (outside a terminal) the change is
 * recorded for the watcher's `edited` event.
 * @param config Config.
 * @param domain Domain.
 * @param input Item id, the field and its value (`null` deletes a decision), the decision key,
 * `--json`, and the time to record the user's edit at.
 * @returns Lines to print.
 */
export const itemEdit = Effect.fn("itemEdit")(function* (
  config: Config,
  domain: string,
  input: {
    id: string;
    edit:
      | { field: "title" | "outcome"; value: string }
      | { field: "decision"; key: string; markdown: string | null };
    json: boolean;
    editedAt: string | undefined;
  },
) {
  const { edit } = input;
  const { item } = yield* change(config, domain, (backlog) =>
    withEdit(
      edit.field === "decision"
        ? editDecision(backlog, {
            id: input.id,
            key: edit.key,
            markdown: edit.markdown,
            now: new Date().toISOString(),
          })
        : editItem(backlog, {
            id: input.id,
            field: edit.field,
            value: edit.value,
            now: new Date().toISOString(),
          }),
      input.editedAt,
      ({ change: changed }) => ({ record: input.id, field: edit.field, ...changed }),
    ),
  );
  if (input.json) return json(item);
  if (edit.field === "decision")
    return [
      edit.markdown === null
        ? `removed decision ${edit.key} from ${item.id}`
        : `replaced decision ${edit.key} on ${item.id}`,
    ];
  return [`edited ${edit.field} of ${item.id}: ${item.title}`];
});

/**
 * `coordinate finding edit`: change a finding's title, detail, or a closed finding's outcome.
 * With `editedAt` (outside a terminal) the change is recorded for the watcher's `edited` event.
 * @param config Config.
 * @param domain Domain.
 * @param input Finding id, the field and its value, `--json`, and the time to record the user's
 * edit at.
 * @returns Lines to print.
 */
export const findingEdit = Effect.fn("findingEdit")(function* (
  config: Config,
  domain: string,
  input: {
    id: string;
    field: "title" | "detail" | "outcome";
    value: string;
    json: boolean;
    editedAt: string | undefined;
  },
) {
  const { finding } = yield* change(config, domain, (backlog) =>
    withEdit(
      editFinding(backlog, { id: input.id, field: input.field, value: input.value }),
      input.editedAt,
      ({ change: changed }) => ({ record: input.id, field: input.field, ...changed }),
    ),
  );
  return input.json ? json(finding) : [`edited ${input.field} of ${finding.id}: ${finding.title}`];
});

/**
 * Drop the user's edits the watcher has queued for delivery.
 * @param config Config.
 * @param domain Domain.
 * @param ids The delivered edits' ids.
 * @returns How many it dropped.
 */
export const editsClear = Effect.fn("editsClear")(function* (
  config: Config,
  domain: string,
  ids: readonly string[],
) {
  return yield* change(config, domain, (backlog) => clearEdits(backlog, ids));
});

/**
 * `coordinate finding add`: record an open issue or opportunity. Delegates may run it. A new
 * finding needs a detail (`--detail-md`, or the deprecated `--detail`); findings stored without one
 * stay valid.
 * @param config Config.
 * @param domain Domain.
 * @param input Kind, title, detail, path, source item and source reference, and `--json`.
 * @returns Lines to print.
 */
export const findingAddValue = Effect.fn("findingAddValue")(function* (
  config: Config,
  domain: string,
  input: {
    kind: Finding["kind"];
    title: string;
    detail: string | undefined;
    detailMarkdown?: string | undefined;
    path: string | undefined;
    from: string | undefined;
    source: string | undefined;
    now: string | undefined;
  },
) {
  if (input.detail === undefined && input.detailMarkdown === undefined)
    return yield* new Refused({
      message: `a finding needs a detail: pass --detail-md with ${FINDING_DETAIL_SHAPE}`,
    });
  // The deprecated plain-text detail predates the sections and stays accepted as written.
  const detailProblem =
    input.detailMarkdown === undefined || input.detailMarkdown.trim() === ""
      ? undefined
      : findingDetailProblem(input.detailMarkdown);
  if (detailProblem !== undefined) return yield* new Refused({ message: detailProblem });
  return yield* change(config, domain, (backlog) =>
    addFinding(backlog, {
      kind: input.kind,
      title: input.title,
      detail: input.detail,
      detailMarkdown: input.detailMarkdown,
      path: input.path,
      from: input.from,
      source: input.source,
      now: input.now,
    }),
  );
});

export const findingAdd = Effect.fn("findingAdd")(function* (
  config: Config,
  domain: string,
  input: Parameters<typeof findingAddValue>[2] & { json: boolean },
) {
  const finding = yield* findingAddValue(config, domain, input);
  return input.json ? json(finding) : [`added ${finding.id}: ${finding.title}`];
});

/**
 * `coordinate finding close`: close a finding as acted on (or dismissed) with an outcome.
 * @param config Config.
 * @param domain Domain.
 * @param input Finding id, outcome, `--dismissed`, `--json`, and the time.
 * @returns Lines to print.
 */
export const findingAskValue = Effect.fn("findingAskValue")(function* (
  config: Config,
  domain: string,
  input: ItemAskInput & { id: string },
) {
  return yield* change(config, domain, (backlog) => addAskToFinding(backlog, input));
});

export const findingAsk = Effect.fn("findingAsk")(function* (
  config: Config,
  domain: string,
  input: ItemAskInput & { id: string; json: boolean },
) {
  const finding = yield* findingAskValue(config, domain, input);
  const ask = finding.asks?.at(-1);
  return input.json ? json(finding) : askPrompt(finding.id, ask);
});

export const findingAnswerValue = Effect.fn("findingAnswerValue")(function* (
  config: Config,
  domain: string,
  input: {
    id: string;
    askId: string;
    expectedAsk?: string;
    answer: string;
    relayed?: boolean;
    now: string;
  },
) {
  return yield* change(config, domain, (backlog) => answerFinding(backlog, input));
});

export const findingAnswer = Effect.fn("findingAnswer")(function* (
  config: Config,
  domain: string,
  input: Parameters<typeof findingAnswerValue>[2] & { json: boolean },
) {
  const finding = yield* findingAnswerValue(config, domain, input);
  if (input.json) return json(finding);
  const verb =
    discussionNoteFromAnswer(input.answer) === undefined ? "answered" : "discussion requested for";
  return [`${verb} ${input.askId} on ${finding.id}: ${input.answer}`];
});

export const findingCloseValue = Effect.fn("findingCloseValue")(function* (
  config: Config,
  domain: string,
  input: {
    id: string;
    outcome: string;
    outcomeMarkdown?: string | undefined;
    dismissed: boolean;
    now: string;
  },
) {
  return yield* change(config, domain, (backlog) =>
    closeFinding(backlog, {
      id: input.id,
      outcome: input.outcome,
      outcomeMarkdown: input.outcomeMarkdown,
      dismissed: input.dismissed,
      now: input.now,
    }),
  );
});

export const findingClose = Effect.fn("findingClose")(function* (
  config: Config,
  domain: string,
  input: Parameters<typeof findingCloseValue>[2] & { json: boolean },
) {
  const finding = yield* findingCloseValue(config, domain, input);
  return input.json
    ? json(finding)
    : [`${finding.status} ${finding.id}: ${proseSource(finding.outcome, finding.outcomeMarkdown)}`];
});

/**
 * `coordinate finding promote`: turn an open finding into an open item in the same domain and
 * close the finding with the outcome "promoted to <item id>", in one locked write.
 * @param config Config.
 * @param domain Domain.
 * @param input Finding id, optional title override, `--json`, and the time.
 * @returns Lines to print.
 */
export const findingPromoteValue = Effect.fn("findingPromoteValue")(function* (
  config: Config,
  domain: string,
  input: { id: string; title: string | undefined; now: string },
) {
  return yield* change(config, domain, (backlog) =>
    promoteFinding(backlog, { id: input.id, title: input.title, now: input.now }),
  );
});

export const findingPromote = Effect.fn("findingPromote")(function* (
  config: Config,
  domain: string,
  input: Parameters<typeof findingPromoteValue>[2] & { json: boolean },
) {
  const promoted = yield* findingPromoteValue(config, domain, input);
  return input.json
    ? json(promoted)
    : [`promoted ${promoted.finding.id} to ${promoted.item.id}: ${promoted.item.title}`];
});

export const askPrompt = (recordId: string, ask: Ask | undefined): string[] => {
  if (ask === undefined) return [`Open ask on ${recordId}:`];
  const lines = [
    `Open ask ${ask.id ?? ""} on ${recordId}:`,
    `Question: ${proseSource(ask.question, ask.questionMarkdown)}`,
  ];
  const context = proseSource(ask.context, ask.contextMarkdown);
  if (context) lines.push(`Context: ${context}`);
  if (ask.options.length > 0) {
    lines.push("Options:");
    for (const [index, option] of ask.options.entries()) {
      const detail = ask.optionDetailsMarkdown?.[index] ?? ask.optionDetails?.[index];
      lines.push(`- ${option}${detail ? `: ${detail}` : ""}`);
    }
  }
  if (ask.rec !== null) {
    const reason = proseSource(ask.recReason, ask.recReasonMarkdown);
    lines.push(`Recommended: ${ask.rec}${reason ? `, ${reason}` : ""}`);
  }
  return lines;
};

/**
 * `coordinate item update`: change an item's status, touches, due date, decisions or ask.
 * @param config Config.
 * @param domain Domain.
 * @param input The changes, `--json`, and the time.
 * @returns Lines to print.
 */
export const itemUpdateValue = Effect.fn("itemUpdateValue")(function* (
  config: Config,
  domain: string,
  input: ItemUpdate,
) {
  yield* checkForeignBlockers(config, domain, input.blockedBy ?? []);
  const pr = yield* canonicalPrRefs(config, "pr", input.pr ?? []);
  const removePr = yield* canonicalPrRefs(config, "remove-pr", input.removePr ?? []);
  return yield* changeWithPrLinks(
    config,
    domain,
    (backlog) => updateItem(backlog, { ...input, pr, removePr }),
    pr,
  );
});

export const itemUpdate = Effect.fn("itemUpdate")(function* (
  config: Config,
  domain: string,
  input: ItemUpdate & { json: boolean; prompt?: boolean },
) {
  const item = yield* itemUpdateValue(config, domain, input);
  return input.json
    ? json(item)
    : input.prompt === true
      ? askPrompt(item.id, item.ask ?? undefined)
      : [`updated ${item.id} [${item.status}] ${item.title}`];
});

/**
 * A Boundary path as stored: `~` expanded, made absolute, trailing slashes dropped.
 * @param path Path as given.
 * @param home Home directory for `~`.
 * @returns The stored form; an empty or multi-line path is returned as given, for the op to refuse.
 */
export const normalizeBoundary = (
  path: string,
  env: Record<string, string | undefined>,
  home: string = homeOf(env),
): string => {
  if (path.trim() === "" || /[\r\n]/.test(path)) return path.trim() === "" ? "" : path;
  const expanded = path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path;
  const absolute = absolutePath(expanded, env);
  return absolute === "/" ? absolute : absolute.replace(/\/+$/, "");
};

/**
 * `coordinate backlog boundary add`: add an existing path to the owned (or adjacent) Boundary.
 * @param config Config.
 * @param domain Domain.
 * @param input Path, `--adjacent`, `--json`, and whether the caller is outside a Herdr terminal.
 * @returns Lines to print.
 */
export const boundaryAdd = Effect.fn("boundaryAdd")(function* (
  config: Config,
  domain: string,
  input: { path: string; adjacent: boolean; json: boolean; outsideTerminal: boolean },
) {
  const path = normalizeBoundary(input.path, yield* environment);
  const list: BoundaryList = input.adjacent ? "adjacent" : "owned";
  if (path.startsWith("/") && !/[\r\n]/.test(path) && !existsSync(path))
    return yield* new Refused({ message: `${path} does not exist` });
  let boundary: Backlog["boundary"] | undefined;
  const result = yield* change(config, domain, (backlog) => {
    const applied = addBoundary(backlog, { path, list });
    if (!applied.ok) return applied;
    if (input.outsideTerminal && !applied.value.added)
      return { ok: false as const, reason: `${path} is already in the ${list} Boundary` };
    boundary = applied.backlog.boundary;
    return applied;
  });
  if (input.json) return json(boundary);
  return [result.added ? `${list}: added ${path}` : `${list}: ${path} is already listed`];
});

/**
 * `coordinate backlog boundary rm`: remove a path from the owned (or adjacent) Boundary.
 * @param config Config.
 * @param domain Domain.
 * @param input Path, `--adjacent`, `--json`, and whether the caller is outside a Herdr terminal.
 * @returns Lines to print.
 */
export const boundaryRm = Effect.fn("boundaryRm")(function* (
  config: Config,
  domain: string,
  input: {
    path: string;
    adjacent: boolean;
    json: boolean;
    outsideTerminal: boolean;
    editedAt?: string | undefined;
  },
) {
  const path = normalizeBoundary(input.path, yield* environment);
  const list: BoundaryList = input.adjacent ? "adjacent" : "owned";
  let boundary: Backlog["boundary"] | undefined;
  yield* change(config, domain, (backlog) => {
    const other: BoundaryList = list === "owned" ? "adjacent" : "owned";
    const selected =
      input.outsideTerminal &&
      !backlog.boundary[list].includes(path) &&
      backlog.boundary[other].includes(path)
        ? other
        : list;
    const applied = withEdit(
      removeBoundary(backlog, { path, list: selected }),
      input.editedAt,
      () => ({ record: "boundary", field: selected, old: path, new: null }),
    );
    if (applied.ok) boundary = applied.backlog.boundary;
    return applied;
  });
  return input.json ? json(boundary) : [`${list}: removed ${path}`];
});

/**
 * `coordinate backlog boundary replace`: list another existing path in place of one, keeping
 * its position and an owned path's checkouts.
 * @param config Config.
 * @param domain Domain.
 * @param input The listed path, the path to list instead, `--adjacent`, `--json`, and the time
 * to record the user's edit at (outside a terminal only).
 * @returns Lines to print.
 */
export const boundaryReplace = Effect.fn("boundaryReplace")(function* (
  config: Config,
  domain: string,
  input: {
    from: string;
    to: string;
    adjacent: boolean;
    json: boolean;
    editedAt: string | undefined;
  },
) {
  const from = normalizeBoundary(input.from, yield* environment);
  const to = normalizeBoundary(input.to, yield* environment);
  const list: BoundaryList = input.adjacent ? "adjacent" : "owned";
  if (to.startsWith("/") && !/[\r\n]/.test(to) && !existsSync(to))
    return yield* new Refused({ message: `${to} does not exist` });
  let boundary: Backlog["boundary"] | undefined;
  yield* change(config, domain, (backlog) => {
    const applied = withEdit(replaceBoundary(backlog, { list, from, to }), input.editedAt, () => ({
      record: "boundary",
      field: list,
      old: from,
      new: to,
    }));
    if (applied.ok) boundary = applied.backlog.boundary;
    return applied;
  });
  return input.json ? json(boundary) : [`${list}: replaced ${from} with ${to}`];
});

const MACHINE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const machineProblem = (machine: string): string | undefined =>
  MACHINE_NAME.test(machine)
    ? undefined
    : `machine name ${machine} must be letters, digits, . _ or -`;

/**
 * `coordinate backlog boundary add <path> --machine <m> --checkout <p>`: record where an owned
 * path's repo is checked out on another Herdr machine. The machine must be one `hc machine ls`
 * lists; this machine (`local`, its hostname or its Herdr name) is refused, since its checkout is
 * the owned path itself. The checkout path is stored as given (trailing slashes dropped), never
 * checked against this machine's disk.
 * @param config Config.
 * @param domain Domain.
 * @param input Owned path, machine, checkout path, `--json`, and whether the caller is outside a
 * Herdr terminal.
 * @returns Lines to print.
 */
export const checkoutAdd = Effect.fn("checkoutAdd")(function* (
  config: Config,
  domain: string,
  input: {
    path: string;
    machine: string;
    checkout: string;
    json: boolean;
    outsideTerminal: boolean;
  },
) {
  const path = normalizeBoundary(input.path, yield* environment);
  const problem = machineProblem(input.machine);
  if (problem) return yield* new Refused({ message: problem });
  const core = yield* localMachine();
  if (canonicalMachine(input.machine, core) === core)
    return yield* new Refused({
      message: `${input.machine} is this machine (${core}); its checkout is the owned path itself`,
    });
  const known = yield* machineNames();
  if (!known.includes(input.machine))
    return yield* new Refused({
      message: `unknown Herdr machine ${input.machine}; known machines: ${known.length > 0 ? known.join(", ") : "(none)"}`,
    });
  const checkout = input.checkout.length > 1 ? input.checkout.replace(/\/+$/, "") : input.checkout;
  let boundary: Backlog["boundary"] | undefined;
  const result = yield* change(config, domain, (backlog) => {
    const applied = addCheckout(backlog, { path, machine: input.machine, checkout });
    if (!applied.ok) return applied;
    if (input.outsideTerminal && !applied.value.added)
      return {
        ok: false as const,
        reason: `checkout of ${path} on ${input.machine} is already listed`,
      };
    boundary = applied.backlog.boundary;
    return applied;
  });
  if (input.json) return json(boundary);
  return [
    result.added
      ? `owned: added checkout of ${path} on ${input.machine}: ${checkout}`
      : `owned: checkout of ${path} on ${input.machine} is already listed`,
  ];
});

/**
 * `coordinate backlog boundary rm <path> --machine <m>`: remove an owned path's checkout on one
 * machine. The machine need not still be registered with Herdr.
 * @param config Config.
 * @param domain Domain.
 * @param input Owned path, machine and `--json`.
 * @returns Lines to print.
 */
export const checkoutRm = Effect.fn("checkoutRm")(function* (
  config: Config,
  domain: string,
  input: { path: string; machine: string; json: boolean },
) {
  const path = normalizeBoundary(input.path, yield* environment);
  const problem = machineProblem(input.machine);
  if (problem) return yield* new Refused({ message: problem });
  let boundary: Backlog["boundary"] | undefined;
  yield* change(config, domain, (backlog) => {
    const applied = removeCheckout(backlog, { path, machine: input.machine });
    if (applied.ok) boundary = applied.backlog.boundary;
    return applied;
  });
  return input.json ? json(boundary) : [`owned: removed checkout of ${path} on ${input.machine}`];
});

/**
 * `coordinate backlog policy ls`: list policies in document order.
 * @param config Config.
 * @param domain Domain.
 * @param asJson Print the policies as JSON.
 * @returns Lines to print.
 */
export const policyList = Effect.fn("policyList")(function* (config: Config, domain: string) {
  const { backlog } = yield* readDocument(config, domain);
  return backlog.policies;
});

export const policyLs = Effect.fn("policyLs")(function* (
  config: Config,
  domain: string,
  asJson: boolean,
) {
  const policies = yield* policyList(config, domain);
  return asJson
    ? json(policies)
    : policies.length === 0
      ? ["(none)"]
      : policies.map(
          (policy) => `${policy.id} ${policy.at}: ${policyBodyOf(policy)}${policyCitation(policy)}`,
        );
});

/**
 * `coordinate backlog policy add`: add a reusable policy with its date and, with `--wiki`, the
 * wiki page that explains it. The caller checks the page exists first.
 * @param config Config.
 * @param domain Domain.
 * @param input Text, `--at`, `--wiki`, `--json`, and the time.
 * @returns Lines to print.
 */
export const policyAdd = Effect.fn("policyAdd")(function* (
  config: Config,
  domain: string,
  input: {
    text: string | undefined;
    markdown?: string | undefined;
    at: string | undefined;
    wiki: string | undefined;
    json: boolean;
    now: string;
  },
) {
  const policy = yield* change(config, domain, (backlog) =>
    addPolicy(backlog, {
      text: input.text,
      markdown: input.markdown,
      at: input.at ?? input.now.slice(0, 10),
      wiki: input.wiki,
    }),
  );
  return input.json
    ? json(policy)
    : [`added policy ${policy.id}: ${policyBodyOf(policy)}${policyCitation(policy)}`];
});

/**
 * `coordinate backlog policy rm`: remove a policy by id.
 * @param config Config.
 * @param domain Domain.
 * @param input Policy id and `--json`.
 * @returns Lines to print.
 */
export const policyRm = Effect.fn("policyRm")(function* (
  config: Config,
  domain: string,
  input: { id: string; json: boolean; editedAt?: string | undefined },
) {
  const policy = yield* change(config, domain, (backlog) =>
    withEdit(removePolicy(backlog, input.id), input.editedAt, (removed) => ({
      record: removed.id,
      field: "policy",
      old: policyBodyOf(removed),
      new: null,
    })),
  );
  return input.json ? json(policy) : [`removed policy ${policy.id}: ${policyBodyOf(policy)}`];
});

/**
 * `coordinate backlog policy replace`: replace text and date while preserving the id.
 * @param config Config.
 * @param domain Domain.
 * @param input Policy id, text, `--at`, `--wiki` (undefined keeps the citation), `--json`, and
 * the time.
 * @returns Lines to print.
 */
export const policyReplace = Effect.fn("policyReplace")(function* (
  config: Config,
  domain: string,
  input: {
    id: string;
    text: string | undefined;
    markdown?: string | undefined;
    at: string | undefined;
    wiki: string | undefined;
    json: boolean;
    now: string;
    editedAt?: string | undefined;
  },
) {
  const policy = yield* change(config, domain, (backlog) => {
    const before = backlog.policies.find((entry) => entry.id === input.id);
    return withEdit(
      replacePolicy(backlog, {
        id: input.id,
        text: input.text,
        markdown: input.markdown,
        at: input.at ?? input.now.slice(0, 10),
        wiki: input.wiki,
      }),
      input.editedAt,
      (replaced) => ({
        record: replaced.id,
        field: "policy",
        old: before === undefined ? null : policyBodyOf(before),
        new: policyBodyOf(replaced),
      }),
    );
  });
  return input.json
    ? json(policy)
    : [`replaced policy ${policy.id}: ${policyBodyOf(policy)}${policyCitation(policy)}`];
});

/**
 * `coordinate backlog focus`: set the domain's focus line, or clear it with null.
 * @param config Config.
 * @param domain Domain.
 * @param input Focus line or null, `--json`.
 * @returns Lines to print.
 */
export const focusSetValue = Effect.fn("focusSetValue")(function* (
  config: Config,
  domain: string,
  input: {
    focus: string | null;
    markdown?: string | undefined;
    editedAt?: string | undefined;
  },
) {
  return yield* change(config, domain, (backlog) =>
    withEdit(
      setFocus(backlog, { focus: input.focus, markdown: input.markdown }),
      input.editedAt,
      (after) => ({
        record: "focus",
        field: "focus",
        old: proseSource(backlog.focus, backlog.focusMarkdown) || null,
        new: after,
      }),
    ),
  );
});

export const focusSet = Effect.fn("focusSet")(function* (
  config: Config,
  domain: string,
  input: Parameters<typeof focusSetValue>[2] & { json: boolean },
) {
  const focus = yield* focusSetValue(config, domain, input);
  if (input.json) return json({ focus });
  return [focus === null ? "focus cleared" : `focus: ${focus}`];
});

/**
 * Refuse, before anything is created, an item a delegate cannot be filed under.
 * @param config Config.
 * @param domain Domain.
 * @param id Item id.
 * @param allowClosed Whether this is a retro launch.
 */
export const checkFileable = Effect.fn("checkFileable")(function* (
  config: Config,
  domain: string,
  id: string,
  allowClosed = false,
) {
  const { backlog } = yield* readDocument(config, domain);
  const problem = unfileable(backlog, id, allowClosed);
  if (problem === undefined) return;
  if (allowClosed) {
    const full = yield* withArchivedItems(config, backlog);
    if (full.items.some((item) => item.id === id))
      return yield* new Refused({
        message: `${id} is archived; create a holder with coordinate item add "Retro for ${id}", then retry with --item <holder-id>`,
      });
  }
  return yield* new Refused({ message: problem });
});

/**
 * Record a delegate ref on an item, leaving it closed if this is a retro launch on a closed item.
 * @param config Config.
 * @param domain Domain.
 * @param input Item id, the delegate ref, and whether this is a retro launch.
 * @returns The updated item.
 */
export const recordDelegate = Effect.fn("recordDelegate")(function* (
  config: Config,
  domain: string,
  input: { id: string; ref: DelegateRef; allowClosed?: boolean },
) {
  return yield* change(config, domain, (backlog) =>
    fileDelegate(backlog, { ...input, now: new Date().toISOString() }),
  );
});

/**
 * Remove a delegate ref from an item, matched by session id or name; an item left delegated with
 * no delegates goes back to open.
 * @param config Config.
 * @param domain Domain.
 * @param input Item id, and the delegate's session id or name.
 * @returns The updated item and the removed ref.
 */
export const releaseDelegate = Effect.fn("releaseDelegate")(function* (
  config: Config,
  domain: string,
  input: { id: string; key: string },
) {
  return yield* change(config, domain, (backlog) =>
    unfileDelegate(backlog, { ...input, now: new Date().toISOString() }),
  );
});

/**
 * The session ids every item's delegate refs name, or an empty set when the domain has no document.
 * @param config Config.
 * @param domain Domain.
 * @returns Session ids.
 */
export const refSessions = Effect.fn("refSessions")(function* (config: Config, domain: string) {
  const read = yield* readDocument(config, domain).pipe(optionUnlessOffline);
  if (Option.isNone(read)) return new Set<string>();
  return new Set([
    ...read.value.backlog.items.flatMap((item) => item.delegates.map((ref) => ref.session)),
    ...(read.value.backlog.retros ?? []).map((retro) => retro.delegate.session),
  ]);
});

/**
 * A retro launch's subject, checked before anything is created: an item id (closed and archived
 * items included), or the session of a delegate filed under one, recorded with that item.
 * @param config Config.
 * @param domain Domain.
 * @param subject `--retro`'s value.
 * @returns The item id, the session, or both.
 */
export const retroSubject = Effect.fn("retroSubject")(function* (
  config: Config,
  domain: string,
  subject: string,
) {
  const value = subject.trim();
  if (value === "" || /\s/.test(value))
    return yield* new Refused({
      message: `--retro takes an item id or a delegate session id, not ${JSON.stringify(subject)}`,
    });
  const { backlog } = yield* readDocument(config, domain);
  if (/^i[1-9]\d*$/.test(value)) {
    const full = yield* withArchivedItems(config, backlog);
    if (!full.items.some((item) => item.id === value))
      return yield* new Refused({ message: `no item ${value} in ${domain}` });
    return { item: value, session: undefined };
  }
  const filed = filedUnder(yield* withArchivedItems(config, backlog), value);
  if (filed === undefined)
    return yield* new Refused({
      message: `no item in ${domain} files session ${value}; pass the item id the retro reviews instead`,
    });
  return { item: filed.id, session: value };
});

/**
 * File a retro delegate as a running retro; no item changes.
 * @param config Config.
 * @param domain Domain.
 * @param input The checked subject, why it runs, the delegate's ref and the time.
 * @returns The new retro.
 */
export const recordRetro = Effect.fn("recordRetro")(function* (
  config: Config,
  domain: string,
  input: {
    item: string | undefined;
    session: string | undefined;
    reason: RetroReason;
    ref: DelegateRef;
    now: string;
  },
) {
  return yield* change(config, domain, (backlog) => addRetro(backlog, input));
});

/**
 * Mark the running retro an ended delegate files as done.
 * @param config Config.
 * @param domain Domain.
 * @param input The delegate's session and the time.
 * @returns The retro.
 */
export const retroEnded = Effect.fn("retroEnded")(function* (
  config: Config,
  domain: string,
  input: { session: string; now: string },
) {
  return yield* change(config, domain, (backlog) => endRetro(backlog, input));
});

/**
 * `coordinate retro list`: running retros, or every retro with `--done`.
 * @param config Config.
 * @param domain Domain.
 * @param input `--done` and `--json`.
 * @returns Lines to print.
 */
export const retroListValue = Effect.fn("retroListValue")(function* (
  config: Config,
  domain: string,
  input: { done: boolean },
) {
  const { backlog } = yield* readDocument(config, domain);
  return (backlog.retros ?? []).filter((retro) => input.done || retro.status === "running");
});

export const retroList = Effect.fn("retroList")(function* (
  config: Config,
  domain: string,
  input: { done: boolean; json: boolean },
) {
  const retros = yield* retroListValue(config, domain, input);
  if (input.json) return json(retros.map(retroView));
  return retros.length === 0 ? ["(none)"] : retros.map(retroLine);
});

/**
 * `coordinate retro show`: one retro by id, open or closed.
 * @param config Config.
 * @param domain Domain.
 * @param input Retro id and `--json`.
 * @returns Lines to print.
 */
export const retroShow = Effect.fn("retroShow")(function* (
  config: Config,
  domain: string,
  input: { id: string; json: boolean },
) {
  const { backlog } = yield* readDocument(config, domain);
  const retro = backlog.retros?.find((entry) => entry.id === input.id);
  if (retro === undefined)
    return yield* new Refused({ message: `no retro ${input.id} in ${domain}` });
  return input.json ? json(retroView(retro)) : [renderRetro(retro)];
});

/**
 * `coordinate retro close`: close a running retro as done (or dismissed) with an outcome and,
 * with `--wiki`, the page written from its report. The caller checks the page exists first.
 * @param config Config.
 * @param domain Domain.
 * @param input Retro id, outcome Markdown, `--dismissed`, `--wiki`, `--json`, and the time.
 * @returns Lines to print.
 */
export const retroCloseValue = Effect.fn("retroCloseValue")(function* (
  config: Config,
  domain: string,
  input: {
    id: string;
    outcomeMarkdown: string;
    dismissed: boolean;
    wiki: string | undefined;
    now: string;
  },
) {
  return yield* change(config, domain, (backlog) =>
    closeRetro(backlog, {
      id: input.id,
      outcomeMarkdown: input.outcomeMarkdown,
      dismissed: input.dismissed,
      wiki: input.wiki,
      now: input.now,
    }),
  );
});

export const retroClose = Effect.fn("retroClose")(function* (
  config: Config,
  domain: string,
  input: Parameters<typeof retroCloseValue>[2] & { json: boolean },
) {
  const retro = yield* retroCloseValue(config, domain, input);
  return input.json
    ? json(retroView(retro))
    : [`${retro.status} ${retro.id}: ${retro.outcomeMarkdown ?? ""}`];
});
