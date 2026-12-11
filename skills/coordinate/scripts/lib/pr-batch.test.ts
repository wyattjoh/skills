import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { parsePrRef } from "./pr-activity.ts";
import {
  batchActivities,
  batchKey,
  batchQuery,
  BATCH_SIZE,
  fullRefreshMs,
  pollDelayMs,
  prWatchState,
  readGithubBatch,
  STALE_POLL_MS,
} from "./pr-batch.ts";
import { fakeProc, ok, type RunOutput } from "./proc.ts";

const ref = (n: number) => parsePrRef(`github.com/o/r#${n}`)!;
const pull = (n: number, extra: Record<string, unknown> = {}) => ({
  state: "OPEN",
  url: `https://github.com/o/r/pull/${n}`,
  updatedAt: "2025-01-02T03:04:05Z",
  reviewDecision: "APPROVED",
  reviews: { totalCount: 2 },
  comments: { totalCount: 3 },
  reviewThreads: { totalCount: 4 },
  commits: { nodes: [{ commit: { statusCheckRollup: { state: "PENDING" } } }] },
  ...extra,
});
const answer =
  (pulls: Record<number, unknown>, extra: Record<string, unknown> = {}) =>
  (argv: readonly string[]): RunOutput =>
    ok(
      JSON.stringify({
        data: {
          rateLimit: { cost: 1, remaining: 4000, resetAt: "2099-01-01T00:00:00Z" },
          ...Object.fromEntries(
            argv
              .filter((arg) => /^p\d+=/.test(arg))
              .map((arg) => {
                const [name, value] = arg.split("=");
                return [name!.replace("p", "r"), { pullRequest: pulls[Number(value)] ?? null }];
              }),
          ),
          ...extra,
        },
      }),
    );

describe("batched GitHub reads", () => {
  it("passes owner, name and number as variables, never in the query text", () => {
    const args = batchQuery([ref(7)]);
    expect(args.slice(2)).toEqual(["-f", "o0=o", "-f", "n0=r", "-F", "p0=7"]);
    expect(args[1]!.includes('"o"')).toBe(false);
  });

  it.effect("reads status and a change fingerprint for every PR in one request", () =>
    Effect.gen(function* () {
      const fake = fakeProc(
        answer({
          1: pull(1),
          2: pull(2, { state: "MERGED", reviewDecision: null, commits: { nodes: [] } }),
        }),
      );
      const batch = yield* readGithubBatch("github.com", [ref(1), ref(2)], 0).pipe(
        Effect.provide(fake.layer),
      );
      expect(fake.calls.length).toBe(1);
      expect(fake.calls[0]!.argv.slice(0, 5)).toEqual([
        "gh",
        "api",
        "graphql",
        "--hostname",
        "github.com",
      ]);
      expect(batch.entries.get(batchKey(ref(1)))).toEqual({
        kind: "ok",
        fingerprint: "2025-01-02T03:04:05Z|2|3|4",
        status: {
          state: "open",
          url: "https://github.com/o/r/pull/1",
          review: "approved",
          checks: "pending",
        },
      });
      expect(batch.entries.get(batchKey(ref(2)))).toEqual({
        kind: "ok",
        fingerprint: "2025-01-02T03:04:05Z|2|3|4",
        status: {
          state: "merged",
          url: "https://github.com/o/r/pull/2",
          review: "none",
          checks: "none",
        },
      });
    }),
  );

  it.effect("reads draft state from isDraft and omits it when the answer has none", () =>
    Effect.gen(function* () {
      const fake = fakeProc(
        answer({ 1: pull(1, { isDraft: true }), 2: pull(2, { isDraft: false }), 3: pull(3) }),
      );
      const batch = yield* readGithubBatch("github.com", [ref(1), ref(2), ref(3)], 0).pipe(
        Effect.provide(fake.layer),
      );
      const draftOf = (n: number) => {
        const entry = batch.entries.get(batchKey(ref(n)));
        return entry?.kind === "ok" ? entry.status : undefined;
      };
      expect([draftOf(1)?.draft, draftOf(2)?.draft, draftOf(3)?.draft]).toEqual([
        true,
        false,
        undefined,
      ]);
      expect(Object.keys(draftOf(3) ?? {}).includes("draft")).toBe(false);
      expect(String(fake.calls[0]!.argv.join(" ")).includes("isDraft")).toBe(true);
    }),
  );

  it.effect("reads the title and omits it when the answer has none", () =>
    Effect.gen(function* () {
      const fake = fakeProc(answer({ 1: pull(1, { title: "Add the thing" }), 2: pull(2) }));
      const batch = yield* readGithubBatch("github.com", [ref(1), ref(2)], 0).pipe(
        Effect.provide(fake.layer),
      );
      const titleOf = (n: number) => {
        const entry = batch.entries.get(batchKey(ref(n)));
        return entry?.kind === "ok" ? entry.status : undefined;
      };
      expect(titleOf(1)?.title).toBe("Add the thing");
      expect(Object.keys(titleOf(2) ?? {}).toSorted()).toEqual([
        "checks",
        "review",
        "state",
        "url",
      ]);
      expect(fake.calls[0]!.argv.join(" ").includes("isDraft title")).toBe(true);
    }),
  );

  it.effect("splits more PRs than one query holds into several requests", () =>
    Effect.gen(function* () {
      const refs = Array.from({ length: BATCH_SIZE + 1 }, (_, i) => ref(i + 1));
      const fake = fakeProc(
        answer(Object.fromEntries(refs.map((r) => [r.number, pull(r.number)]))),
      );
      const batch = yield* readGithubBatch("github.com", refs, 0).pipe(Effect.provide(fake.layer));
      expect(fake.calls.length).toBe(2);
      expect(batch.entries.size).toBe(BATCH_SIZE + 1);
    }),
  );

  it.effect("reports a PR the query could not find as unavailable, and the rest as read", () =>
    Effect.gen(function* () {
      const fake = fakeProc((argv) => ({ ...answer({ 1: pull(1) })(argv), exitCode: 1 }));
      const batch = yield* readGithubBatch("github.com", [ref(1), ref(2)], 0).pipe(
        Effect.provide(fake.layer),
      );
      expect(batch.entries.get(batchKey(ref(1)))?.kind).toBe("ok");
      expect(batch.entries.get(batchKey(ref(2)))).toEqual({
        kind: "error",
        message:
          "forge command failed (exit 1): not found, inaccessible, or API operation not advertised",
      });
    }),
  );

  it.effect("pauses the pass when GitHub rate limits, and fails every PR in it", () =>
    Effect.gen(function* () {
      const fake = fakeProc(() => ({
        exitCode: 1,
        stdout: "",
        stderr: "gh: API rate limit exceeded (HTTP 403)",
      }));
      const batch = yield* readGithubBatch("github.com", [ref(1)], 1_000).pipe(
        Effect.provide(fake.layer),
      );
      expect(batch.pauseUntil).toBe(61_000);
      expect(batch.entries.get(batchKey(ref(1)))).toEqual({
        kind: "error",
        message: "forge command failed (exit 1): rate limited",
      });
    }),
  );

  it.effect("pauses until the reset when the remaining budget runs low", () =>
    Effect.gen(function* () {
      const fake = fakeProc(
        answer(
          { 1: pull(1) },
          { rateLimit: { cost: 1, remaining: 10, resetAt: "2025-01-02T04:00:00Z" } },
        ),
      );
      const batch = yield* readGithubBatch("github.com", [ref(1)], 0).pipe(
        Effect.provide(fake.layer),
      );
      expect(batch.pauseUntil).toBe(Date.parse("2025-01-02T04:00:00Z"));
      expect(batch.entries.get(batchKey(ref(1)))?.kind).toBe("ok");
    }),
  );

  it.effect("leaves a PR to the per-PR read when the answer is not understood", () =>
    Effect.gen(function* () {
      const fake = fakeProc(answer({ 1: pull(1, { state: "DRAFT" }) }));
      const batch = yield* readGithubBatch("github.com", [ref(1)], 0).pipe(
        Effect.provide(fake.layer),
      );
      expect(batch.entries.get(batchKey(ref(1)))).toEqual({ kind: "fallback" });
      const broken = fakeProc(() => ({ exitCode: 1, stdout: "", stderr: "unknown field" }));
      const other = yield* readGithubBatch("github.com", [ref(1)], 0).pipe(
        Effect.provide(broken.layer),
      );
      expect(other.entries.get(batchKey(ref(1)))).toEqual({ kind: "fallback" });
    }),
  );
});

const read = (extra: Record<string, unknown>) =>
  Effect.gen(function* () {
    const fake = fakeProc(answer({ 1: pull(1, extra) }));
    const batch = yield* readGithubBatch("github.com", [ref(1)], 0).pipe(
      Effect.provide(fake.layer),
    );
    const entry = batch.entries.get(batchKey(ref(1)));
    if (entry?.kind !== "ok") throw new Error("expected an ok entry");
    return entry;
  });

describe("batched activity", () => {
  const user = { __typename: "User", login: "alice" };
  const review = (id: number, extra: Record<string, unknown> = {}) => ({
    fullDatabaseId: String(id),
    state: "APPROVED",
    submittedAt: "2025-01-02T03:04:05Z",
    lastEditedAt: null,
    url: `https://github.com/o/r/pull/1#pullrequestreview-${id}`,
    author: user,
    comments: { totalCount: 0, nodes: [] },
    ...extra,
  });
  const comment = (id: number, extra: Record<string, unknown> = {}) => ({
    fullDatabaseId: String(id),
    createdAt: "2025-01-02T03:04:05Z",
    lastEditedAt: null,
    url: `https://github.com/o/r/pull/1#issuecomment-${id}`,
    author: user,
    ...extra,
  });
  it.effect("reads the windows as the metadata a full read produces, bots included", () =>
    Effect.gen(function* () {
      const entry = yield* read({
        reviews: {
          totalCount: 2,
          nodes: [
            review(10, {
              comments: {
                totalCount: 1,
                nodes: [comment(30, { url: "https://github.com/o/r/pull/1#discussion_r30" })],
              },
            }),
            review(11, { state: "PENDING", submittedAt: null }),
          ],
        },
        comments: {
          totalCount: 2,
          nodes: [
            comment(21, { author: null, lastEditedAt: "2025-01-03T00:00:00Z" }),
            comment(20, { author: { __typename: "Bot", login: "dependabot" } }),
          ],
        },
      });
      expect(entry.fingerprint).toBe("2025-01-02T03:04:05Z|2|2|4|2025-01-03T00:00:00Z");
      expect(entry.activity?.items).toEqual([
        {
          kind: "review",
          id: "10",
          author: "alice",
          url: "https://github.com/o/r/pull/1#pullrequestreview-10",
          at: "2025-01-02T03:04:05Z",
          reviewState: "APPROVED",
        },
        {
          kind: "conversation-comment",
          id: "20",
          author: "dependabot[bot]",
          url: "https://github.com/o/r/pull/1#issuecomment-20",
          at: "2025-01-02T03:04:05Z",
        },
        {
          kind: "conversation-comment",
          id: "21",
          author: "[deleted]",
          url: "https://github.com/o/r/pull/1#issuecomment-21",
          at: "2025-01-02T03:04:05Z",
        },
        {
          kind: "review-comment",
          id: "30",
          author: "alice",
          url: "https://github.com/o/r/pull/1#discussion_r30",
          at: "2025-01-02T03:04:05Z",
        },
      ]);
    }),
  );

  it.effect("keeps the status but no activity when the nodes are not understood", () =>
    Effect.gen(function* () {
      const entry = yield* read({
        reviews: { totalCount: 1, nodes: [review(10, { fullDatabaseId: null })] },
        comments: { totalCount: 0, nodes: [] },
      });
      expect(entry.activity).toBe(undefined);
      expect(entry.fingerprint).toBe("2025-01-02T03:04:05Z|1|0|4");
      expect(batchActivities(entry.activity, new Set())).toBe(undefined);
    }),
  );

  it.effect("vouches for the windows unless every windowed item is new and older ones exist", () =>
    Effect.gen(function* () {
      const nodes = [1, 2, 3, 4, 5].map((id) => comment(id));
      const entry = yield* read({
        reviews: { totalCount: 0, nodes: [] },
        comments: { totalCount: 9, nodes },
      });
      const keys = nodes.map((_, i) => `conversation-comment:${i + 1}`);
      expect(batchActivities(entry.activity, new Set(keys))?.length).toBe(5);
      expect(batchActivities(entry.activity, new Set(keys.slice(0, 1)))?.length).toBe(5);
      expect(batchActivities(entry.activity, new Set())).toBe(undefined);
      const all = yield* read({
        reviews: { totalCount: 0, nodes: [] },
        comments: { totalCount: 5, nodes },
      });
      expect(batchActivities(all.activity, new Set())?.length).toBe(5);
    }),
  );

  it.effect("does not vouch for a new review with more inline comments than were returned", () =>
    Effect.gen(function* () {
      const entry = yield* read({
        reviews: {
          totalCount: 1,
          nodes: [review(10, { comments: { totalCount: 30, nodes: [comment(30)] } })],
        },
        comments: { totalCount: 0, nodes: [] },
      });
      expect(batchActivities(entry.activity, new Set())).toBe(undefined);
      expect(batchActivities(entry.activity, new Set(["review:10"]))?.length).toBe(2);
    }),
  );
});

const open = (checks: string, quiet: number) => ({
  status: { state: "open", checks },
  error: undefined,
  quiet,
});

const within = (delay: number, base: number) =>
  expect(delay >= base * 0.9 && delay <= base * 1.1).toBe(true);

describe("poll pacing", () => {
  // Jitter is fixed per subscription id, within 10 percent either side.

  it("polls pending checks, fresh activity and failures at the configured interval", () => {
    within(pollDelayMs(open("pending", 99), 60_000, "a"), 60_000);
    within(pollDelayMs(open("pass", 0), 60_000, "a"), 60_000);
    within(pollDelayMs(open("pass", 2), 60_000, "a"), 60_000);
    within(pollDelayMs({ ...open("pass", 9), error: "x" }, 60_000, "a"), 60_000);
  });

  it("doubles a quiet open PR's delay every three quiet polls, up to fifteen minutes", () => {
    within(pollDelayMs(open("pass", 3), 60_000, "a"), 120_000);
    within(pollDelayMs(open("pass", 6), 60_000, "a"), 240_000);
    within(pollDelayMs(open("pass", 9), 60_000, "a"), 480_000);
    for (const id of ["a", "b", "c", "d", "e"]) {
      expect(pollDelayMs(open("pass", 12), 60_000, id) <= 900_000).toBe(true);
      expect(pollDelayMs(open("pass", 99), 60_000, id) <= 900_000).toBe(true);
    }
    within(pollDelayMs(open("pass", 99), 60_000, "a"), 900_000);
  });

  it("never slows a quiet open PR below a slower configured interval", () => {
    within(pollDelayMs(open("pass", 99), 3_600_000, "a"), 3_600_000);
  });

  it("never polls a merged or closed PR again, unless its last poll failed", () => {
    expect(
      pollDelayMs({ status: { state: "merged", checks: "pass" }, error: undefined }, 60_000, "a"),
    ).toBe(Number.POSITIVE_INFINITY);
    expect(
      pollDelayMs({ status: { state: "closed", checks: "none" }, error: undefined }, 60_000, "a"),
    ).toBe(Number.POSITIVE_INFINITY);
    within(
      pollDelayMs({ status: { state: "closed", checks: "none" }, error: "x" }, 60_000, "a"),
      60_000,
    );
  });

  it("is deterministic per subscription and spreads subscriptions apart", () => {
    expect(pollDelayMs(open("pass", 0), 60_000, "a")).toBe(
      pollDelayMs(open("pass", 0), 60_000, "a"),
    );
    expect(
      new Set(["a", "b", "c", "d", "e"].map((id) => pollDelayMs(open("pass", 0), 60_000, id)))
        .size > 1,
    ).toBe(true);
    expect(fullRefreshMs("a")).toBe(6 * 3_600_000 + 7 * 60_000);
    expect(fullRefreshMs("b")).toBe(6 * 3_600_000 + 8 * 60_000);
  });
});

const at = (ms: number) => new Date(ms).toISOString();

describe("prWatchState", () => {
  const openStatus = { state: "open", checks: "pass" };

  it("reports a fresh cursor's last and next check", () => {
    expect(
      prWatchState({ status: openStatus, polledAt: 1_000, nextAt: 61_000 }, undefined, false),
    ).toEqual({
      lastCheckedAt: at(1_000),
      nextCheckAt: at(61_000),
      paceReason: "watching",
    });
  });

  it("names pending checks, quiet pacing and an outage", () => {
    const base = { polledAt: 1_000, nextAt: 2_000 };
    expect(
      prWatchState({ ...base, status: { state: "open", checks: "pending" } }, undefined, false)
        .paceReason,
    ).toBe("pending checks");
    expect(
      prWatchState({ ...base, status: openStatus, quiet: 3 }, undefined, false).paceReason,
    ).toBe("quiet");
    expect(
      prWatchState({ ...base, status: openStatus, error: "boom" }, undefined, false).paceReason,
    ).toBe("outage");
  });

  it("applies the hourly cap of a stale item", () => {
    expect(
      prWatchState({ status: openStatus, polledAt: 500, nextAt: 1_000 }, undefined, true),
    ).toEqual({
      lastCheckedAt: at(500),
      nextCheckAt: at(500 + STALE_POLL_MS),
      paceReason: "idle item (hourly)",
    });
  });

  it("does not poll a merged or closed PR again", () => {
    expect(
      prWatchState(
        { status: { state: "merged", checks: "pass" }, polledAt: 1_000 },
        undefined,
        false,
      ),
    ).toEqual({
      lastCheckedAt: at(1_000),
      paceReason: "not polled: merged",
    });
    expect(prWatchState(undefined, { state: "closed" }, false)).toEqual({
      paceReason: "not polled: closed",
    });
  });

  it("falls back to the last full read and handles no cursor", () => {
    expect(prWatchState({ status: openStatus, fullAt: 7_000 }, undefined, false)).toEqual({
      lastCheckedAt: at(7_000),
      paceReason: "watching",
    });
    expect(prWatchState(undefined, { state: "open" }, false)).toEqual({
      paceReason: "not yet checked",
    });
  });
});
