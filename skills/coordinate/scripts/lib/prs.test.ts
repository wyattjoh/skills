import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { branchState, forEachRepo } from "./prs.ts";
import { commitFile, g, initRepo, withProc } from "./fixture.ts";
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
