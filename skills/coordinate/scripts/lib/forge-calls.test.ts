import { afterAll, describe, expect, it } from "@effect/vitest";
import { appendFileSync, rmSync } from "node:fs";
import { Effect } from "effect";
import { resolveConfig } from "./config.ts";
import { tempDir } from "./fixture.ts";
import { fakeProc, ok, type RunOutput } from "./proc.ts";
import { repoPullRequests } from "./prs.ts";
import { readPassBatch } from "./pr-batch.ts";
import { pollSubscriptions, type SeenPr } from "./watch.ts";

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

const date = "2025-01-02T03:04:05Z";
const row = (n: number, id: number) => ({
  id,
  user: { login: "alice" },
  html_url: `https://github.com/o/r/pull/${n}#discussion_r${id}`,
  created_at: date,
});
const http = (body: unknown) => `HTTP/2 200 OK\r\n\r\n${JSON.stringify(body)}`;
const seen: SeenPr = {
  state: "open",
  checks: "pass",
  review: "none",
  url: "https://github.com/o/r/pull/1",
};

/** A steady-state GitHub: every PR open with checks passing and one review, comment and inline comment. */
const github =
  (calls: string[]) =>
  (argv: readonly string[]): RunOutput => {
    const line = argv.join(" ");
    calls.push(line);
    const n = Number(
      /pull\/(\d+)|pulls\/(\d+)|issues\/(\d+)|view (\d+)/.exec(line)?.slice(1).find(Boolean) ?? 0,
    );
    if (argv[1] === "pr" && argv[2] === "view")
      return ok(
        JSON.stringify({
          state: "OPEN",
          url: `https://github.com/o/r/pull/${n}`,
          reviewDecision: "",
          statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
        }),
      );
    const path = argv.at(-1)!;
    if (path.includes("/reviews?"))
      return ok(http([{ ...row(n, 1), state: "COMMENTED", submitted_at: date }]));
    if (path.includes("/issues/")) return ok(http([row(n, 2)]));
    return ok(http([{ ...row(n, 3), pull_request_review_id: 1 }]));
  };

/** What the stubbed GitHub reports for one PR. */
type Remote = {
  updatedAt: string;
  reviews: number;
  comments: number;
  threads: number;
  rollup: string | null;
};
const quiet: Remote = { updatedAt: date, reviews: 1, comments: 1, threads: 1, rollup: "SUCCESS" };

/** Answers the batched GraphQL query (every alias in it) and the REST reads. */
const batched =
  (calls: string[], remote: (n: number) => Remote) =>
  (argv: readonly string[]): RunOutput => {
    if (argv[2] !== "graphql") return github(calls)(argv);
    calls.push(argv.join(" "));
    const field = (name: string) =>
      argv.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
    const data: Record<string, unknown> = {
      rateLimit: { cost: 1, remaining: 4000, resetAt: "2099-01-01T00:00:00Z" },
    };
    for (let i = 0; field(`p${i}`) !== undefined; i++) {
      const n = Number(field(`p${i}`));
      const r = remote(n);
      data[`r${i}`] = {
        pullRequest: {
          state: "OPEN",
          url: `https://github.com/o/r/pull/${n}`,
          updatedAt: r.updatedAt,
          reviewDecision: null,
          reviews: { totalCount: r.reviews },
          comments: { totalCount: r.comments },
          reviewThreads: { totalCount: r.threads },
          commits: {
            nodes: [
              { commit: { statusCheckRollup: r.rollup === null ? null : { state: r.rollup } } },
            ],
          },
        },
      };
    }
    return ok(JSON.stringify({ data }));
  };

const fingerprintOf = (r: Remote) => [r.updatedAt, r.reviews, r.comments, r.threads].join("|");

const watchPass = (
  count: number,
  remote: (n: number) => Remote,
  known: (n: number) => Remote | undefined,
  now = Date.parse(date),
) =>
  Effect.gen(function* () {
    const state = tempDir("coordinate-forge-calls-");
    made.push(state);
    const config = yield* resolveConfig(
      { state_dir: state, forges: { "github.com": "github" } },
      "/c",
    );
    const calls: string[] = [];
    const fake = fakeProc(batched(calls, remote));
    const subscriptions = Array.from({ length: count }, (_, i) => ({
      id: String(i + 1),
      pr: `github.com/o/r#${i + 1}`,
      baseline: { status: { ...seen, url: `https://github.com/o/r/pull/${i + 1}` }, ids: [] },
    }));
    const previous = Object.fromEntries(
      subscriptions.flatMap((sub, i) => {
        const was = known(i + 1);
        return was === undefined
          ? []
          : [
              [
                sub.id,
                {
                  pr: sub.pr,
                  status: sub.baseline.status,
                  ids: ["review:1", "conversation-comment:2", "review-comment:3"],
                  error: undefined,
                  fingerprint: fingerprintOf(was),
                  fullAt: now,
                },
              ],
            ];
      }),
    );
    const result = yield* Effect.gen(function* () {
      const batch = yield* Effect.cached(readPassBatch(config, subscriptions, now));
      return yield* Effect.forEach(
        subscriptions,
        (sub) =>
          pollSubscriptions(
            config,
            [sub],
            previous[sub.id] === undefined ? {} : { [sub.id]: previous[sub.id]! },
            undefined,
            {
              batch,
              now,
              forgeIntervalMs: 60_000,
            },
          ),
        { concurrency: 4 },
      );
    }).pipe(Effect.provide(fake.layer));
    return { calls, result };
  });

const repoCalls =
  (calls: string[]) =>
  (argv: readonly string[]): RunOutput => {
    const line = argv.join(" ");
    if (argv[0] === "git")
      return ok(line.includes("get-url") ? "git@github.com:o/r.git" : "origin");
    calls.push(line);
    if (argv[1] === "pr" && argv[2] === "list")
      return ok(
        JSON.stringify(
          Array.from({ length: 7 }, (_, i) => ({
            number: i + 1,
            url: `https://github.com/o/r/pull/${i + 1}`,
            state: i < 5 ? "OPEN" : "MERGED",
            headRefName: `b${i + 1}`,
            headRefOid: String(i + 1).padStart(40, "a"),
            baseRefName: "main",
            reviewDecision: "",
            ...(line.includes("statusCheckRollup")
              ? { statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }] }
              : {}),
          })),
        ),
      );
    return ok(
      JSON.stringify({
        data: {
          repository: {
            pullRequests: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: Array.from({ length: 5 }, (_, i) => ({
                number: i + 1,
                url: `https://github.com/o/r/pull/${i + 1}`,
                headRefName: `b${i + 1}`,
                headRefOid: String(i + 1).padStart(40, "a"),
                baseRefName: "main",
                commits: {
                  totalCount: 1,
                  nodes: [{ commit: { oid: "b".repeat(40), tree: { oid: "c".repeat(40) } } }],
                },
              })),
            },
          },
        },
      }),
    );
  };

describe("forge request counts", () => {
  for (const count of [1, 5, 20])
    it.effect(`one steady-state watch pass over ${count} subscriptions is one request`, () =>
      Effect.gen(function* () {
        const { calls, result } = yield* watchPass(
          count,
          () => quiet,
          () => quiet,
        );
        appendFileSync(
          process.env.COUNT_FILE ?? "/dev/null",
          `COUNT watch N=${count} ${calls.length}\n`,
        );
        expect(calls.length).toBe(1);
        expect(result.flatMap((r) => r.events)).toEqual([]);
      }),
    );

  it.effect("reads the activity lists of only the PR whose fingerprint moved", () =>
    Effect.gen(function* () {
      const { calls, result } = yield* watchPass(
        5,
        (n) => (n === 3 ? { ...quiet, comments: 2, updatedAt: "2025-01-03T00:00:00Z" } : quiet),
        () => quiet,
      );
      appendFileSync(
        process.env.COUNT_FILE ?? "/dev/null",
        `COUNT watch N=5 one changed ${calls.length}\n`,
      );
      expect(calls.length).toBe(4);
      expect(calls.filter((call) => call.includes("pulls/3/reviews")).length).toBe(1);
      expect(result.flatMap((r) => r.events).length).toBe(0);
    }),
  );

  it.effect("reads every list once for a subscription with no fingerprint yet", () =>
    Effect.gen(function* () {
      const { calls } = yield* watchPass(
        5,
        () => quiet,
        () => undefined,
      );
      appendFileSync(
        process.env.COUNT_FILE ?? "/dev/null",
        `COUNT watch N=5 first read ${calls.length}\n`,
      );
      expect(calls.length).toBe(16);
    }),
  );

  for (const [name, checks, history, expected] of [
    ["status", true, false, 1],
    ["sweep", false, true, 2],
  ] as const)
    it.effect(`one ${name} read of a repo with 5 open and 2 merged PRs`, () =>
      Effect.gen(function* () {
        const state = tempDir("coordinate-forge-calls-");
        made.push(state);
        const config = yield* resolveConfig(
          { state_dir: state, forges: { "github.com": "github" } },
          "/c",
        );
        const calls: string[] = [];
        const fake = fakeProc(repoCalls(calls));
        const result = yield* repoPullRequests(config, "/repo", checks, history).pipe(
          Effect.provide(fake.layer),
        );
        appendFileSync(process.env.COUNT_FILE ?? "/dev/null", `COUNT ${name} ${calls.length}\n`);
        expect(result.ok).toBe(true);
        expect(calls.length).toBe(expected);
      }),
    );

  it.effect("a status read and a sweep read within a minute share one snapshot per need", () =>
    Effect.gen(function* () {
      const state = tempDir("coordinate-forge-calls-");
      made.push(state);
      const config = yield* resolveConfig(
        { state_dir: state, forges: { "github.com": "github" } },
        "/c",
      );
      const calls: string[] = [];
      const fake = fakeProc(repoCalls(calls));
      const read = (checks: boolean, history: boolean) =>
        repoPullRequests(config, "/repo", checks, history).pipe(Effect.provide(fake.layer));
      yield* read(true, false);
      expect(calls.length).toBe(1);
      yield* read(true, false);
      expect(calls.length).toBe(1);
      // Sweep needs history the first read lacks: one read for both, then everything is served.
      yield* read(false, true);
      expect(calls.length).toBe(3);
      yield* read(true, false);
      yield* read(false, true);
      yield* read(true, true);
      appendFileSync(
        process.env.COUNT_FILE ?? "/dev/null",
        `COUNT status then sweep then both ${calls.length}\n`,
      );
      expect(calls.length).toBe(3);
    }),
  );
});
