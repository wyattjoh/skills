import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { parsePrRef } from "./pr-activity.ts";
import {
  batchKey,
  batchQuery,
  BATCH_SIZE,
  fullRefreshMs,
  pollDelayMs,
  readGithubBatch,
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

  it("slows a quiet open PR to twice, then four times the interval", () => {
    within(pollDelayMs(open("pass", 3), 60_000, "a"), 120_000);
    within(pollDelayMs(open("pass", 6), 60_000, "a"), 240_000);
  });

  it("checks a merged or closed PR every half hour, and never faster than a slow interval", () => {
    within(
      pollDelayMs({ status: { state: "merged", checks: "pass" }, error: undefined }, 60_000, "a"),
      1_800_000,
    );
    within(
      pollDelayMs(
        { status: { state: "closed", checks: "none" }, error: undefined },
        3_600_000,
        "a",
      ),
      3_600_000,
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
    within(fullRefreshMs("a"), 750_000 + 0);
  });
});
