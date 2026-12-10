import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { afterAll } from "@effect/vitest";
import { rmSync } from "node:fs";
import { resolveConfig } from "./config.ts";
import { writeSnapshot } from "./forge-snapshot.ts";
import { fakeProc, ok } from "./proc.ts";
import { branchState, forEachRepo, repoPullRequests } from "./prs.ts";
import { commitFile, g, initRepo, tempDir, withProc } from "./fixture.ts";
import type { PullRequest } from "./forge.ts";

describe("branchState", () => {
  it.effect("reports an exact commit-history mirror with its open PR number", () =>
    Effect.gen(function* () {
      const repo = initRepo();
      g(repo, "checkout", "-q", "-b", "review-copy");
      commitFile(repo, "copy.txt", "copied work\n");
      const tip = g(repo, "rev-parse", "HEAD");
      const pr: PullRequest = {
        number: 42,
        url: "https://github.com/o/r/pull/42",
        state: "open",
        headRef: "feature",
        headSha: "f".repeat(40),
        base: "main",
        checks: "none",
        review: "none",
        history: [{ sha: tip, treeSha: "e".repeat(40) }],
      };
      const state = yield* withProc(branchState(repo, "review-copy", [], [pr]));
      expect(state.mirroredPr?.number).toBe(42);
      expect(state.prLabel).toBe("mirrored by #42");
      expect(state.prState).toBe("open");
    }),
  );

  it.effect("reports a matching PR tree even when commit history was rewritten", () =>
    Effect.gen(function* () {
      const repo = initRepo();
      g(repo, "checkout", "-q", "-b", "review-copy");
      commitFile(repo, "copy.txt", "copied work\n");
      const tree = g(repo, "rev-parse", "HEAD^{tree}");
      const pr: PullRequest = {
        number: 43,
        url: "https://github.com/o/r/pull/43",
        state: "open",
        headRef: "feature",
        headSha: "f".repeat(40),
        base: "main",
        checks: "none",
        review: "none",
        history: [{ sha: "d".repeat(40), treeSha: tree }],
      };
      const state = yield* withProc(branchState(repo, "review-copy", [], [pr]));
      expect(state.mirroredPr?.number).toBe(43);
      expect(state.prLabel).toBe("mirrored by #43");
    }),
  );
});

describe("forEachRepo", () => {
  it.effect("runs repository work concurrently with a fixed bound", () =>
    Effect.gen(function* () {
      let active = 0;
      let peak = 0;
      const results = yield* forEachRepo(["a", "b", "c", "d", "e", "f", "g"], (repo) =>
        Effect.promise(
          () =>
            new Promise<string>((resolve) => {
              active += 1;
              peak = Math.max(peak, active);
              setTimeout(() => {
                active -= 1;
                resolve(repo);
              }, 5);
            }),
        ),
      );
      expect(results).toEqual(["a", "b", "c", "d", "e", "f", "g"]);
      expect(peak).toBe(4);
    }),
  );
});

const pr = (checks: boolean) => ({
  number: 1,
  url: "https://github.com/o/r/pull/1",
  state: "OPEN",
  headRefName: "b1",
  headRefOid: "a".repeat(40),
  baseRefName: "main",
  reviewDecision: "",
  ...(checks ? { statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }] } : {}),
});
describe("repoPullRequests snapshot reuse", () => {
  const made: string[] = [];
  afterAll(() => {
    for (const dir of made) rmSync(dir, { recursive: true, force: true });
  });

  const ref = { host: "github.com", slug: "o/r" };
  const cachedPr = {
    number: 9,
    url: "https://github.com/o/r/pull/9",
    state: "open" as const,
    headRef: "cached",
    headSha: "c".repeat(40),
    base: "main",
    checks: "none" as const,
    review: "none" as const,
  };

  const setup = Effect.gen(function* () {
    const state = tempDir("coordinate-prs-snapshot-");
    made.push(state);
    const config = yield* resolveConfig(
      { state_dir: state, forges: { "github.com": "github" } },
      "/c",
    );
    const calls: string[] = [];
    const fake = fakeProc((argv) => {
      const line = argv.join(" ");
      if (argv[0] === "git")
        return ok(line.includes("get-url") ? "git@github.com:o/r.git" : "origin");
      calls.push(line);
      return ok(JSON.stringify([pr(line.includes("statusCheckRollup"))]));
    });
    return { config, calls, fake };
  });

  it.effect("serves a fresh snapshot without calling the forge", () =>
    Effect.gen(function* () {
      const { config, calls, fake } = yield* setup;
      yield* writeSnapshot(config.stateDir, ref, {
        at: Date.now(),
        checks: false,
        history: false,
        prs: [cachedPr],
      });
      const result = yield* repoPullRequests(config, "/repo").pipe(Effect.provide(fake.layer));
      expect(result.ok && result.prs).toEqual([cachedPr]);
      expect(calls).toEqual([]);
    }),
  );

  it.effect("refetches a cached read without checks when checks are requested", () =>
    Effect.gen(function* () {
      const { config, calls, fake } = yield* setup;
      yield* writeSnapshot(config.stateDir, ref, {
        at: Date.now(),
        checks: false,
        history: false,
        prs: [cachedPr],
      });
      const result = yield* repoPullRequests(config, "/repo", true).pipe(
        Effect.provide(fake.layer),
      );
      expect(calls.length).toBe(1);
      expect(calls[0]?.includes("statusCheckRollup")).toBe(true);
      expect(result.ok && result.prs.map((p) => [p.number, p.checks])).toEqual([[1, "pass"]]);
    }),
  );

  it.effect("serves a cached read with checks when checks are requested", () =>
    Effect.gen(function* () {
      const { config, calls, fake } = yield* setup;
      yield* writeSnapshot(config.stateDir, ref, {
        at: Date.now(),
        checks: true,
        history: false,
        prs: [cachedPr],
      });
      yield* repoPullRequests(config, "/repo", true).pipe(Effect.provide(fake.layer));
      expect(calls).toEqual([]);
    }),
  );

  it.effect("refetches a stale snapshot", () =>
    Effect.gen(function* () {
      const { config, calls, fake } = yield* setup;
      yield* writeSnapshot(config.stateDir, ref, {
        at: Date.now() - 61_000,
        checks: false,
        history: false,
        prs: [cachedPr],
      });
      const result = yield* repoPullRequests(config, "/repo").pipe(Effect.provide(fake.layer));
      expect(calls.length).toBe(1);
      expect(result.ok && result.prs.map((p) => p.number)).toEqual([1]);
    }),
  );

  it.effect("refetches a future-dated snapshot", () =>
    Effect.gen(function* () {
      const { config, calls, fake } = yield* setup;
      yield* writeSnapshot(config.stateDir, ref, {
        at: Date.now() + 3_600_000,
        checks: false,
        history: false,
        prs: [cachedPr],
      });
      yield* repoPullRequests(config, "/repo").pipe(Effect.provide(fake.layer));
      expect(calls.length).toBe(1);
    }),
  );

  it.effect("a refetch for history keeps the checks the fresh snapshot already covered", () =>
    Effect.gen(function* () {
      const { config, calls, fake } = yield* setup;
      yield* writeSnapshot(config.stateDir, ref, {
        at: Date.now(),
        checks: true,
        history: false,
        prs: [cachedPr],
      });
      yield* repoPullRequests(config, "/repo", false, true).pipe(Effect.provide(fake.layer));
      expect(calls[0]?.includes("statusCheckRollup")).toBe(true);
    }),
  );
});
