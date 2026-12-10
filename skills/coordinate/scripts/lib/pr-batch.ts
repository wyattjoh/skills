import { Effect, Result } from "effect";
import type { Config } from "./config.ts";
import type { PullRequest } from "./forge.ts";
import {
  forgeFailureDetail,
  link,
  obj,
  parsePrRef,
  type PrRef,
  type PrStatus,
} from "./pr-activity.ts";
import { Proc } from "./proc.ts";

/** The most PRs one GraphQL query reads; keeps each query far below GitHub's node and cost limits. */
export const BATCH_SIZE = 25;
/** Stop spending the hourly budget below this many remaining GraphQL points. */
const LOW_BUDGET = 100;

/** One PR as a batched query reports it. */
export type BatchEntry =
  | { kind: "ok"; status: PrStatus; fingerprint: string }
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
  state url updatedAt reviewDecision
  reviews { totalCount } comments { totalCount } reviewThreads { totalCount }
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
    return {
      kind: "ok",
      fingerprint: [p.updatedAt, count("reviews"), count("comments"), count("reviewThreads")].join(
        "|",
      ),
      status: {
        state: String(p.state).toLowerCase() as PullRequest["state"],
        url: link(p.url, ref, "github"),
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

/** How often every PR's lists are re-read in full whatever its fingerprint says. */
const FULL_REFRESH_MS = 10 * 60_000;
/** A merged or closed PR is looked at this rarely; it rides along in a batch already being sent. */
const TERMINAL_MS = 30 * 60_000;
/** The slowest a quiet open PR is polled, unless the configured interval is slower. */
const QUIET_MAX_MS = 15 * 60_000;

/**
 * When a subscription's lists are next read in full whatever its fingerprint says: every ten to
 * fifteen minutes, spread per subscription.
 * @param id Subscription id.
 * @returns Milliseconds between full reads.
 */
export const fullRefreshMs = (id: string): number => FULL_REFRESH_MS + (hash(id) % 5) * 60_000;

/**
 * How long until a subscription is polled again. Pending checks and failures poll at the
 * configured interval; an open PR with nothing new slows to twice, then four times that; a
 * merged or closed PR is checked every half hour. A fixed per-subscription jitter of up to
 * 10 percent spreads polls apart.
 * @param cursor What the last poll found.
 * @param baseMs The configured forge interval.
 * @param id Subscription id.
 * @returns Milliseconds.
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
  const delay =
    cursor.error !== undefined || cursor.status.checks === "pending"
      ? baseMs
      : cursor.status.state !== "open"
        ? Math.max(baseMs, TERMINAL_MS)
        : quiet < 3
          ? baseMs
          : quiet < 6
            ? baseMs * 2
            : Math.min(baseMs * 4, Math.max(baseMs, QUIET_MAX_MS));
  return Math.round(delay * jitter);
};
