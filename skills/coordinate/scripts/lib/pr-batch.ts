import { Effect, Result } from "effect";
import type { Config } from "./config.ts";
import type { PullRequest } from "./forge.ts";
import {
  forgeFailureDetail,
  link,
  normalize,
  obj,
  parsePrRef,
  type PrActivity,
  type PrRef,
  type PrStatus,
} from "./pr-activity.ts";
import { Proc } from "./proc.ts";

/** The most PRs one GraphQL query reads; keeps each query far below GitHub's node and cost limits. */
export const BATCH_SIZE = 25;
/** Stop spending the hourly budget below this many remaining GraphQL points. */
const LOW_BUDGET = 100;

/** How many of the newest reviews and conversation comments the query returns per PR. */
export const ACTIVITY_WINDOW = 5;
/** How many comments of each windowed review the query returns. */
const REVIEW_COMMENTS = 20;

/**
 * The activity a batched query returned for one PR: its newest reviews, conversation comments and
 * the inline comments of those reviews (every inline comment belongs to a review, and a reply in a
 * thread is a new review), as the same metadata a full read produces.
 */
export type BatchActivity = {
  /** Reviews, then conversation comments, then inline comments, each ascending by id. */
  items: PrActivity[];
  /** The newest reviews' keys, and whether older reviews exist beyond the window. */
  reviews: { keys: string[]; more: boolean };
  /** The newest conversation comments' keys, and whether older ones exist beyond the window. */
  comments: { keys: string[]; more: boolean };
  /** Keys of windowed reviews that hold more inline comments than the query returned. */
  truncated: string[];
};

/** One PR as a batched query reports it. */
export type BatchEntry =
  | { kind: "ok"; status: PrStatus; fingerprint: string; activity?: BatchActivity | undefined }
  | { kind: "error"; message: string }
  /** The query could not answer for this PR (schema or output the batch does not understand): read it the long way. */
  | { kind: "fallback" };

/** What one forge pass learned for a set of PRs, keyed by lowercased PR key. */
export type PassBatch = {
  entries: Map<string, BatchEntry>;
  /** Set when GitHub asked clients to wait; the watcher pauses forge passes until then. */
  pauseUntil: number | undefined;
};

/** The key a PR has in a `PassBatch`: GitHub identities are case insensitive. */
export const batchKey = (ref: Pick<PrRef, "key">): string => ref.key.toLowerCase();

const FRAGMENT = `fragment F on PullRequest {
  state url updatedAt reviewDecision isDraft title
  reviews(last: ${ACTIVITY_WINDOW}) {
    totalCount
    nodes {
      fullDatabaseId state submittedAt lastEditedAt url author { __typename login }
      comments(first: ${REVIEW_COMMENTS}) {
        totalCount
        nodes { fullDatabaseId createdAt lastEditedAt url author { __typename login } }
      }
    }
  }
  comments(last: ${ACTIVITY_WINDOW}) {
    totalCount
    nodes { fullDatabaseId createdAt lastEditedAt url author { __typename login } }
  }
  reviewThreads { totalCount }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
}`;

/**
 * The query and `gh api` field arguments that read PRs in one request. Owner, name and number go
 * through variables, never into the query text.
 * @param refs PRs on one host, at most `BATCH_SIZE`.
 * @returns The argv tail after `gh api graphql`.
 */
export const batchQuery = (refs: readonly PrRef[]): string[] => {
  const decls = refs.map((_, i) => `$o${i}: String!, $n${i}: String!, $p${i}: Int!`).join(", ");
  const reads = refs
    .map(
      (_, i) =>
        `r${i}: repository(owner: $o${i}, name: $n${i}) { pullRequest(number: $p${i}) { ...F } }`,
    )
    .join("\n");
  const query = `query(${decls}) {\nrateLimit { cost remaining resetAt }\n${reads}\n}\n${FRAGMENT}`;
  return [
    "-f",
    `query=${query}`,
    ...refs.flatMap((ref, i) => {
      const [owner, name] = ref.slug.split("/");
      return ["-f", `o${i}=${owner}`, "-f", `n${i}=${name}`, "-F", `p${i}=${ref.number}`];
    }),
  ];
};

const CHECKS: Record<string, PullRequest["checks"]> = {
  SUCCESS: "pass",
  FAILURE: "fail",
  ERROR: "fail",
  PENDING: "pending",
  EXPECTED: "pending",
};

const idOf = (value: unknown): number => {
  const n = typeof value === "string" && /^[1-9][0-9]*$/.test(value) ? Number(value) : value;
  if (typeof n !== "number" || !Number.isSafeInteger(n)) throw new Error("id");
  return n;
};

/** A node's author as the REST rows spell it: bots carry a [bot] suffix there and not in GraphQL. */
const userOf = (author: unknown): { login: string } | null => {
  if (author == null) return null;
  const a = obj(author);
  if (typeof a.login !== "string") throw new Error("login");
  return { login: a["__typename"] === "Bot" ? `${a.login}[bot]` : a.login };
};

const totalCount = (value: unknown): number => {
  const n = obj(value).totalCount;
  if (typeof n !== "number" || !Number.isSafeInteger(n)) throw new Error("count");
  return n;
};

const nodesOf = (value: unknown): Record<string, unknown>[] => {
  const nodes = obj(value).nodes;
  if (!Array.isArray(nodes)) throw new Error("nodes");
  return nodes.map(obj);
};

const dedupe = (items: PrActivity[]): PrActivity[] => [
  ...new Map(items.map((item) => [item.id, item])).values(),
];

const keys = (items: PrActivity[]): string[] => items.map((a) => `${a.kind}:${a.id}`);

const byId = (a: PrActivity, b: PrActivity): number => Number(a.id) - Number(b.id);

/**
 * Read the activity windows of one PR. Every field goes through the same validation a full read
 * applies, on rows shaped like the REST ones.
 * @param p The PR's GraphQL object.
 * @param ref The PR asked for.
 * @returns The activity and the newest edit time in it, or undefined when the answer has none.
 */
const activityOf = (
  p: Record<string, unknown>,
  ref: PrRef,
): { activity: BatchActivity; edited: string } | undefined => {
  try {
    if (!Array.isArray(obj(p.reviews).nodes) || !Array.isArray(obj(p.comments).nodes))
      return undefined;
    let edited = "";
    const edit = (node: Record<string, unknown>) => {
      if (typeof node.lastEditedAt === "string" && node.lastEditedAt > edited)
        edited = node.lastEditedAt;
    };
    const reviews: PrActivity[] = [];
    const inline: PrActivity[] = [];
    const truncated: string[] = [];
    for (const node of nodesOf(p.reviews)) {
      edit(node);
      const review = normalize(
        {
          id: idOf(node.fullDatabaseId),
          state: node.state,
          submitted_at: node.submittedAt,
          user: userOf(node.author),
          html_url: node.url,
        },
        "review",
        "github",
        ref,
      );
      // A pending review, and the comments it holds, are not submitted activity.
      if (review === undefined) continue;
      reviews.push(review);
      const held = nodesOf(node.comments);
      if (totalCount(node.comments) > held.length) truncated.push(`review:${review.id}`);
      for (const comment of held) {
        edit(comment);
        const row = normalize(
          {
            id: idOf(comment.fullDatabaseId),
            created_at: comment.createdAt,
            user: userOf(comment.author),
            html_url: comment.url,
          },
          "review-comment",
          "github",
          ref,
        );
        if (row !== undefined) inline.push(row);
      }
    }
    const comments: PrActivity[] = [];
    for (const node of nodesOf(p.comments)) {
      edit(node);
      const row = normalize(
        {
          id: idOf(node.fullDatabaseId),
          created_at: node.createdAt,
          user: userOf(node.author),
          html_url: node.url,
        },
        "conversation-comment",
        "github",
        ref,
      );
      if (row !== undefined) comments.push(row);
    }
    return {
      edited,
      activity: {
        items: [
          ...dedupe(reviews).toSorted(byId),
          ...dedupe(comments).toSorted(byId),
          ...dedupe(inline).toSorted(byId),
        ],
        reviews: { keys: keys(reviews), more: totalCount(p.reviews) > nodesOf(p.reviews).length },
        comments: {
          keys: keys(comments),
          more: totalCount(p.comments) > nodesOf(p.comments).length,
        },
        truncated,
      },
    };
  } catch {
    return undefined;
  }
};

/**
 * The activity of a batched read that a cursor has not seen, or undefined when the batch cannot
 * vouch for it: more new reviews or comments arrived than the window holds (every windowed item is
 * new, so older ones may be missing), a new review has more inline comments than were returned, or
 * the answer carried no activity. The caller reads the lists the long way then.
 * @param activity What the batch returned.
 * @param seen Keys (`kind:id`) the cursor already holds.
 * @returns Every activity in the windows (the caller skips the ones it has seen).
 */
export const batchActivities = (
  activity: BatchActivity | undefined,
  seen: ReadonlySet<string>,
): PrActivity[] | undefined => {
  if (activity === undefined) return undefined;
  for (const window of [activity.reviews, activity.comments])
    if (window.more && window.keys.every((key) => !seen.has(key))) return undefined;
  if (activity.truncated.some((key) => !seen.has(key))) return undefined;
  return activity.items;
};

/**
 * Read one aliased result.
 * @param value The alias's `pullRequest` object.
 * @param ref The PR asked for.
 * @returns The status and the change fingerprint.
 */
const entryOf = (value: unknown, ref: PrRef): BatchEntry => {
  try {
    const p = obj(value);
    if (!["OPEN", "CLOSED", "MERGED"].includes(String(p.state))) return { kind: "fallback" };
    const count = (field: string): number => {
      const total = obj(p[field]).totalCount;
      if (typeof total !== "number" || !Number.isSafeInteger(total)) throw new Error("count");
      return total;
    };
    const decision = p.reviewDecision;
    if (
      decision != null &&
      (typeof decision !== "string" ||
        !["", "APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED"].includes(decision))
    )
      return { kind: "fallback" };
    const nodes = obj(p.commits).nodes;
    const last = Array.isArray(nodes) ? nodes[0] : undefined;
    const rollup = last == null ? undefined : obj(obj(last).commit).statusCheckRollup;
    const rolled = rollup == null ? undefined : String(obj(rollup).state).toUpperCase();
    if (rolled !== undefined && CHECKS[rolled] === undefined) return { kind: "fallback" };
    if (typeof p.updatedAt !== "string") return { kind: "fallback" };
    const read = activityOf(p, ref);
    return {
      kind: "ok",
      // The newest edit time in the windows joins the fingerprint, so an edit moves it.
      fingerprint: [
        p.updatedAt,
        count("reviews"),
        count("comments"),
        count("reviewThreads"),
        ...(read === undefined ? [] : [read.edited]),
      ].join("|"),
      activity: read?.activity,
      status: {
        state: String(p.state).toLowerCase() as PullRequest["state"],
        url: link(p.url, ref, "github"),
        ...(typeof p.isDraft === "boolean" ? { draft: p.isDraft } : {}),
        ...(typeof p.title === "string" && p.title !== "" ? { title: p.title } : {}),
        review:
          decision === "APPROVED"
            ? "approved"
            : decision === "CHANGES_REQUESTED"
              ? "changes_requested"
              : "none",
        checks: rolled === undefined ? "none" : CHECKS[rolled]!,
      },
    };
  } catch {
    return { kind: "fallback" };
  }
};

/**
 * Read many GitHub PRs on one host with one aliased GraphQL request per `BATCH_SIZE` PRs.
 * Request failures never fail the effect: each PR gets an `error` entry (authentication, rate
 * limit, timeout) or a `fallback` entry (the answer was not understood).
 * @param host GitHub host.
 * @param refs PRs on that host.
 * @param now Epoch milliseconds, for the rate-limit pause.
 * @returns A batch over every PR asked for.
 */
export const readGithubBatch = Effect.fn("readGithubBatch")(function* (
  host: string,
  refs: readonly PrRef[],
  now: number,
) {
  const proc = yield* Proc;
  const batch: PassBatch = { entries: new Map(), pauseUntil: undefined };
  for (let at = 0; at < refs.length; at += BATCH_SIZE) {
    const chunk = refs.slice(at, at + BATCH_SIZE);
    const out = yield* proc
      .run(["gh", "api", "graphql", "--hostname", host, ...batchQuery(chunk)], {
        timeoutMs: 60_000,
      })
      .pipe(Effect.result);
    const failed = (message: string) => {
      for (const ref of chunk) batch.entries.set(batchKey(ref), { kind: "error", message });
    };
    if (Result.isFailure(out)) {
      failed(`forge command ${out.failure.timedOut === true ? "timed out" : "could not start"}`);
      continue;
    }
    // A partial answer (one repository missing) exits non-zero but still prints its data.
    let body: Record<string, unknown> | undefined;
    try {
      const parsed = obj(JSON.parse(out.success.stdout));
      body = parsed.data == null ? undefined : obj(parsed.data);
    } catch {
      body = undefined;
    }
    if (body === undefined) {
      const detail = forgeFailureDetail(`${out.success.stderr}\n${out.success.stdout}`);
      if (detail === "rate limited") batch.pauseUntil = now + 60_000;
      if (detail === "unclassified failure") {
        for (const ref of chunk) batch.entries.set(batchKey(ref), { kind: "fallback" });
        continue;
      }
      failed(`forge command failed (exit ${out.success.exitCode}): ${detail}`);
      continue;
    }
    try {
      const limit = obj(body.rateLimit);
      const reset = typeof limit.resetAt === "string" ? Date.parse(limit.resetAt) : Number.NaN;
      if (typeof limit.remaining === "number" && limit.remaining < LOW_BUDGET && reset > now)
        batch.pauseUntil = Math.max(batch.pauseUntil ?? 0, reset);
    } catch {
      // No budget report: carry on.
    }
    chunk.forEach((ref, i) => {
      const alias = body[`r${i}`];
      const pull = alias == null ? undefined : (alias as Record<string, unknown>).pullRequest;
      batch.entries.set(
        batchKey(ref),
        pull == null
          ? {
              kind: "error",
              message: `forge command failed (exit 1): ${forgeFailureDetail("not found")}`,
            }
          : entryOf(pull, ref),
      );
    });
  }
  return batch;
});

/**
 * One shared read for a forge pass: every configured-GitHub PR among the subscriptions, one
 * aliased query per host (chunked). Other forges and unconfigured hosts read on their own.
 * @param config Config.
 * @param subscriptions The subscriptions about to be polled.
 * @param now Epoch milliseconds.
 * @returns The pass's batch.
 */
export const readPassBatch = Effect.fn("readPassBatch")(function* (
  config: Pick<Config, "forges">,
  subscriptions: readonly { pr: string }[],
  now: number,
) {
  const byHost = new Map<string, Map<string, PrRef>>();
  for (const { pr } of subscriptions) {
    const ref = parsePrRef(pr);
    if (ref === undefined || config.forges[ref.host] !== "github") continue;
    const refs = byHost.get(ref.host) ?? new Map<string, PrRef>();
    refs.set(batchKey(ref), ref);
    byHost.set(ref.host, refs);
  }
  const merged: PassBatch = { entries: new Map(), pauseUntil: undefined };
  for (const [host, refs] of byHost) {
    const part = yield* readGithubBatch(host, [...refs.values()], now);
    for (const [key, entry] of part.entries) merged.entries.set(key, entry);
    if (part.pauseUntil !== undefined)
      merged.pauseUntil = Math.max(merged.pauseUntil ?? 0, part.pauseUntil);
  }
  return merged;
});

const hash = (id: string): number => {
  let h = 0;
  for (const char of id) h = (h * 31 + char.codePointAt(0)!) >>> 0;
  return h;
};

/** A fixed per-subscription factor of 0.9 to 1.1, spreading polls apart. */
const jitterOf = (id: string): number => 1 + ((hash(id) % 21) - 10) / 100;

/** How often every PR's lists are re-read in full whatever its fingerprint says. */
const FULL_REFRESH_MS = 6 * 60 * 60_000;
/** The slowest a quiet open PR is polled, unless the configured interval is slower. */
const QUIET_MAX_MS = 15 * 60_000;

/**
 * When a subscription's lists are next read in full whatever its fingerprint says: a safety net
 * every six hours (plus up to half an hour, spread per subscription).
 * @param id Subscription id.
 * @returns Milliseconds between full reads.
 */
export const fullRefreshMs = (id: string): number => FULL_REFRESH_MS + (hash(id) % 30) * 60_000;

/** The slowest a PR linked only from stale items is polled: once an hour. */
export const STALE_POLL_MS = 60 * 60_000;

/**
 * The earliest time a subscription is due: its pacing's `nextAt`, and, while every open item
 * linking it is stale, no sooner than an hour after its last poll. Staleness is read now rather
 * than stored in `nextAt`, so an item update puts normal pacing back on the next pass.
 * @param cursor The subscription's cursor, when it has one.
 * While a healthy event listener holds the subscription (`listening`), pending checks wait the
 * quiet cap after the last poll rather than the interval: a completed check suite arrives as an
 * event. That too is read now and never stored, so a watcher without a listener, including the
 * next one after a restart, paces by the interval.
 * @param cursor The subscription's cursor, when it has one.
 * @param stale Whether the subscription is stale ({@link staleSubscriptionIds}).
 * @param listening The subscription's id and the forge interval, when a healthy listener holds it.
 * @returns Epoch milliseconds, negative infinity when due at once.
 */
export const pollDueAt = (
  cursor:
    | {
        nextAt?: number | undefined;
        polledAt?: number | undefined;
        error?: string | null | undefined;
        status?: { checks?: string } | undefined;
      }
    | undefined,
  stale: boolean,
  listening?: { id: string; baseMs: number },
): number =>
  Math.max(
    cursor?.nextAt ?? Number.NEGATIVE_INFINITY,
    stale && cursor?.polledAt !== undefined
      ? cursor.polledAt + STALE_POLL_MS
      : Number.NEGATIVE_INFINITY,
    listening !== undefined &&
      cursor?.polledAt !== undefined &&
      (cursor.error ?? undefined) === undefined &&
      cursor.status?.checks === "pending"
      ? cursor.polledAt +
          Math.round(Math.max(listening.baseMs, QUIET_MAX_MS) * jitterOf(listening.id))
      : Number.NEGATIVE_INFINITY,
  );

/** A merged or closed PR whose last poll succeeded is not polled again; it stays subscribed. */
export const dormant = (status: { state: string }, error: string | undefined): boolean =>
  error === undefined && (status.state === "merged" || status.state === "closed");

/** What the watcher's cursor says about one subscription's checks, as `pr list --json` reports it. */
export type PrWatchState = {
  /** When the subscription was last checked (ISO), when the cursor records a time. */
  lastCheckedAt?: string;
  /** When the watcher will next check it (ISO), when it is ever due again; a past time is due now. */
  nextCheckAt?: string;
  /** Why it is paced as it is, such as "pending checks" or "not polled: merged". */
  paceReason: string;
};

/** The cursor fields the watch state reads; all optional so an old cursor works. */
export type WatchCursor = {
  status?: { state?: string; checks?: string };
  error?: string | null | undefined;
  quiet?: number | undefined;
  nextAt?: number | undefined;
  polledAt?: number | undefined;
  fullAt?: number | undefined;
};

const iso = (ms: number): string | undefined =>
  Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;

/**
 * A subscription's last and next check and the reason for its pacing, from the watcher's cursor,
 * read the way the watcher reads it ({@link pollDueAt}, with the stale-item hourly cap).
 * @param cursor The subscription's cursor, when the watcher has one.
 * @param baseline The status captured at subscribe time, used while there is no cursor.
 * @param stale Whether every open item linking it is stale ({@link staleSubscriptionIds}).
 * @param listening The subscription's id when a live watcher holds a healthy event listener for it.
 * @returns The watch state.
 */
export const prWatchState = (
  cursor: WatchCursor | undefined,
  baseline: { state?: string } | undefined,
  stale: boolean,
  listening?: { id: string },
): PrWatchState => {
  const error = cursor?.error ?? undefined;
  const state = cursor?.status?.state ?? baseline?.state ?? "open";
  const checked = cursor?.polledAt ?? cursor?.fullAt;
  const last = checked === undefined ? undefined : iso(checked);
  const lastField = last === undefined ? {} : { lastCheckedAt: last };
  if (dormant({ state }, error)) return { ...lastField, paceReason: `not polled: ${state}` };
  if (cursor === undefined) return { paceReason: "not yet checked" };
  const due = pollDueAt(
    cursor,
    stale,
    listening === undefined ? undefined : { id: listening.id, baseMs: 0 },
  );
  const next = iso(due);
  const nextField = next === undefined ? {} : { nextCheckAt: next };
  const capped = stale && cursor.polledAt !== undefined && due === cursor.polledAt + STALE_POLL_MS;
  const paceReason =
    error !== undefined && error !== null
      ? "outage"
      : capped
        ? "idle item (hourly)"
        : listening !== undefined
          ? "listening"
          : cursor.status?.checks === "pending"
            ? "pending checks"
            : (cursor.quiet ?? 0) >= 3
              ? "quiet"
              : "watching";
  return { ...lastField, ...nextField, paceReason };
};

/**
 * How long until a subscription is polled again. Pending checks and failures poll at the
 * configured interval; an open PR with nothing new doubles its delay every three quiet polls, up
 * to fifteen minutes (or the interval, when that is slower); a merged or closed PR is never
 * polled again (infinity). A fixed per-subscription jitter of up to 10 percent spreads polls
 * apart.
 * @param cursor What the last poll found.
 * @param baseMs The configured forge interval.
 * @param id Subscription id.
 * @returns Milliseconds, or infinity.
 */
export const pollDelayMs = (
  cursor: {
    status: { state: string; checks: string };
    error: string | undefined;
    quiet?: number | undefined;
  },
  baseMs: number,
  id: string,
): number => {
  const jitter = 1 + ((hash(id) % 21) - 10) / 100;
  const quiet = cursor.quiet ?? 0;
  if (cursor.error !== undefined || cursor.status.checks === "pending")
    return Math.round(baseMs * jitter);
  if (cursor.status.state !== "open") return Number.POSITIVE_INFINITY;
  const cap = Math.max(baseMs, QUIET_MAX_MS);
  const delay = quiet < 3 ? baseMs : Math.min(baseMs * 2 ** Math.floor(quiet / 3), cap);
  return Math.min(Math.round(delay * jitter), quiet < 3 ? Number.POSITIVE_INFINITY : cap);
};
