import { afterAll, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { Layer } from "effect";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { commitFile, g, initRepo, tempDir, withProc } from "./fixture.ts";
import { Proc, realProc } from "./proc.ts";
import {
  branchCreationBase,
  excludeScratch,
  git,
  hasCommitsSince,
  landedOn,
  type Landing,
  type LandingVerdicts,
  mainCheckout,
  neverCommitted,
  parseWorktrees,
  unsavedCommits,
} from "./git.ts";

const made: string[] = [];
const repo = (): string => {
  const path = initRepo();
  made.push(path);
  return path;
};
afterAll(() => {
  for (const path of made) rmSync(path, { recursive: true, force: true });
});

describe("parseWorktrees", () => {
  it("reads branches, detached heads, and prunable markers", () => {
    expect(
      parseWorktrees(
        "worktree /r\nHEAD aaa\nbranch refs/heads/main\n\nworktree /r/.claude/worktrees/x\nHEAD bbb\ndetached\nprunable gitdir file points to non-existent location\n",
      ),
    ).toEqual([
      { path: "/r", branch: "main", head: "aaa", prunable: false },
      { path: "/r/.claude/worktrees/x", branch: undefined, head: "bbb", prunable: true },
    ]);
  });
});

describe("git", () => {
  it.effect("disables optional locks even when the inherited environment enables them", () =>
    Effect.gen(function* () {
      const r = repo();
      const saved = process.env.GIT_OPTIONAL_LOCKS;
      process.env.GIT_OPTIONAL_LOCKS = "1";
      const layer = Layer.succeed(
        Proc,
        Proc.of({
          run: (argv, options) => {
            expect(options?.env?.GIT_OPTIONAL_LOCKS).toBe("0");
            expect(options?.env?.GIT_DIR).toBe(undefined);
            return realProc(process.env).run(argv, options);
          },
        }),
      );
      yield* Effect.gen(function* () {
        expect((yield* withProc(git(r, ["status", "--porcelain"]), layer)).exitCode).toBe(0);
        // Optional locks do not prevent requested writes.
        expect(
          (yield* withProc(git(r, ["update-ref", "refs/heads/explicit-write", "HEAD"]), layer))
            .exitCode,
        ).toBe(0);
        expect(g(r, "rev-parse", "explicit-write")).toBe(g(r, "rev-parse", "HEAD"));
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (saved === undefined) delete process.env.GIT_OPTIONAL_LOCKS;
            else process.env.GIT_OPTIONAL_LOCKS = saved;
          }),
        ),
      );
    }),
  );
});

describe("landedOn", () => {
  it.effect("sees a fast-forwarded branch as an ancestor", () =>
    Effect.gen(function* () {
      const r = repo();
      g(r, "checkout", "-q", "-b", "ff");
      commitFile(r, "a.txt", "a\n");
      g(r, "checkout", "-q", "main");
      g(r, "merge", "-q", "--ff-only", "ff");
      const objects = g(r, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)");
      expect(yield* withProc(landedOn(r, "ff", ["main"], undefined, undefined, new Map()))).toBe(
        "ancestor",
      );
      expect(g(r, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)")).toBe(objects);
    }),
  );

  it.effect("sees a rebase merge through git cherry", () =>
    Effect.gen(function* () {
      const r = repo();
      g(r, "checkout", "-q", "-b", "rb");
      commitFile(r, "a.txt", "a\n");
      g(r, "checkout", "-q", "main");
      commitFile(r, "other.txt", "o\n");
      g(r, "cherry-pick", "rb");
      const objects = g(r, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)");
      expect(yield* withProc(landedOn(r, "rb", ["main"], undefined, undefined, new Map()))).toBe(
        "rebase",
      );
      expect(g(r, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)")).toBe(objects);
    }),
  );

  it.effect("sees a squash merge", () =>
    Effect.gen(function* () {
      const r = repo();
      g(r, "checkout", "-q", "-b", "sq");
      commitFile(r, "a.txt", "a\n");
      commitFile(r, "b.txt", "b\n");
      g(r, "checkout", "-q", "main");
      commitFile(r, "other.txt", "o\n");
      g(r, "merge", "-q", "--squash", "sq");
      g(r, "-c", "user.name=T", "-c", "user.email=t@e", "commit", "-q", "-m", "squash sq");
      const home = tempDir("coordinate-home-");
      writeFileSync(join(home, ".gitconfig"), "[user]\n\tuseConfigOnly = true\n");
      const layer = Layer.succeed(
        Proc,
        Proc.of({
          run: (argv, options) =>
            realProc(process.env).run(argv, {
              ...options,
              env: { ...options?.env, HOME: home, XDG_CONFIG_HOME: home },
            }),
        }),
      );
      const objects = g(r, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)");
      yield* Effect.gen(function* () {
        expect(
          yield* withProc(landedOn(r, "sq", ["main"], undefined, undefined, new Map()), layer),
        ).toBe("squash");
        expect(g(r, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)")).toBe(
          objects,
        );
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            rmSync(home, { recursive: true, force: true });
          }),
        ),
      );
    }),
  );

  it.effect.each(["squashed", "unlanded"])(
    "checks a branch containing a merge without writing objects (%s)",
    (landing) =>
      Effect.gen(function* () {
        const squashed = landing === "squashed";
        const r = repo();
        g(r, "checkout", "-q", "-b", "task");
        commitFile(r, "a.txt", "a\n");
        g(r, "checkout", "-q", "-b", "side", "main");
        commitFile(r, "b.txt", "b\n");
        g(r, "checkout", "-q", "task");
        g(r, "merge", "-q", "--no-ff", "side", "-m", "merge side");
        g(r, "checkout", "-q", "main");
        commitFile(r, "other.txt", "other\n");
        if (squashed) {
          g(r, "merge", "-q", "--squash", "task");
          g(r, "commit", "-q", "-m", "squash task");
        }
        const objects = g(r, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)");
        expect(
          yield* withProc(landedOn(r, "task", ["main"], undefined, undefined, new Map())),
        ).toBe(squashed ? "squash" : undefined);
        expect(g(r, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)")).toBe(
          objects,
        );
      }),
  );

  it.effect("finds a squash on a merged side branch of the base", () =>
    Effect.gen(function* () {
      const r = repo();
      g(r, "checkout", "-q", "-b", "task");
      commitFile(r, "a.txt", "first\n");
      commitFile(r, "a.txt", "final\n");
      g(r, "checkout", "-q", "-b", "landed", "main");
      g(r, "merge", "-q", "--squash", "task");
      g(r, "commit", "-q", "-m", "squash task");
      g(r, "checkout", "-q", "main");
      commitFile(r, "other.txt", "other\n");
      g(r, "merge", "-q", "--no-ff", "landed", "-m", "merge landed");
      const objects = g(r, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)");
      expect(yield* withProc(landedOn(r, "task", ["main"], undefined, undefined, new Map()))).toBe(
        "squash",
      );
      expect(g(r, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)")).toBe(objects);
    }),
  );

  it.effect.each([
    ["text without a final newline", "first\n", "final  "],
    ["binary", "\0first", "\0final"],
  ])("sees a squash of %s changes", ([_name, first, final]) =>
    Effect.gen(function* () {
      const r = repo();
      g(r, "checkout", "-q", "-b", "task");
      commitFile(r, "data", first);
      commitFile(r, "data", final);
      g(r, "checkout", "-q", "main");
      commitFile(r, "other.txt", "other\n");
      g(r, "merge", "-q", "--squash", "task");
      g(r, "commit", "-q", "-m", "squash task");
      const objects = g(r, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)");
      expect(yield* withProc(landedOn(r, "task", ["main"], undefined, undefined, new Map()))).toBe(
        "squash",
      );
      expect(g(r, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)")).toBe(objects);
    }),
  );

  it.effect("does not treat a base merge's own changes as a squash", () =>
    Effect.gen(function* () {
      const r = repo();
      g(r, "checkout", "-q", "-b", "task");
      commitFile(r, "a.txt", "first\n");
      commitFile(r, "a.txt", "final\n");
      g(r, "checkout", "-q", "-b", "side", "main");
      g(r, "commit", "-q", "--allow-empty", "-m", "side");
      g(r, "checkout", "-q", "main");
      commitFile(r, "other.txt", "other\n");
      g(r, "merge", "-q", "--no-ff", "--no-commit", "side");
      writeFileSync(join(r, "a.txt"), "final\n");
      g(r, "add", "a.txt");
      g(r, "commit", "-q", "-m", "merge with task changes");
      const objects = g(r, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)");
      expect(yield* withProc(landedOn(r, "task", ["main"], undefined, undefined, new Map()))).toBe(
        undefined,
      );
      expect(g(r, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)")).toBe(objects);
    }),
  );

  it.effect("does not treat a net-empty branch as a squash", () =>
    Effect.gen(function* () {
      const r = repo();
      g(r, "checkout", "-q", "-b", "task");
      commitFile(r, "README.md", "changed\n");
      commitFile(r, "README.md", "hello\n");
      g(r, "checkout", "-q", "main");
      commitFile(r, "other.txt", "other\n");
      const objects = g(r, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)");
      expect(yield* withProc(landedOn(r, "task", ["main"], undefined, undefined, new Map()))).toBe(
        undefined,
      );
      expect(g(r, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)")).toBe(objects);
    }),
  );

  it.effect("does not call an empty branch landed", () =>
    Effect.gen(function* () {
      const r = repo();
      g(r, "branch", "fresh", "main");
      expect(yield* withProc(branchCreationBase(r, "fresh"))).toBe(g(r, "rev-parse", "main"));
      expect(yield* withProc(hasCommitsSince(r, "fresh", undefined))).toBe(false);
      expect(yield* withProc(landedOn(r, "fresh", ["main"]))).toBe(undefined);
    }),
  );

  it.effect("reuses landing verdicts while branch and base tips are unchanged", () =>
    Effect.gen(function* () {
      const r = repo();
      g(r, "checkout", "-q", "-b", "cached");
      commitFile(r, "cached.txt", "cached\n");
      const cachedTip = g(r, "rev-parse", "cached");
      g(r, "checkout", "-q", "main");
      commitFile(r, "other.txt", "other\n");
      g(r, "cherry-pick", cachedTip);
      let cherryCalls = 0;
      const layer = Layer.succeed(
        Proc,
        Proc.of({
          run: (argv, options) => {
            if (argv.includes("cherry")) cherryCalls += 1;
            return realProc(process.env).run(argv, options);
          },
        }),
      );
      expect(yield* withProc(landedOn(r, "cached", ["main"]), layer)).toBe("rebase");
      const callsAfterFirstVerdict = cherryCalls;
      expect(callsAfterFirstVerdict).toBeGreaterThan(0);
      expect(yield* withProc(landedOn(r, "cached", ["main"]), layer)).toBe("rebase");
      expect(cherryCalls).toBe(callsAfterFirstVerdict);
    }),
  );

  it.effect("caches a negative landing verdict for unchanged tips", () =>
    Effect.gen(function* () {
      const r = repo();
      g(r, "checkout", "-q", "-b", "unknown");
      commitFile(r, "unknown.txt", "unknown\n");
      let cherryCalls = 0;
      const layer = Layer.succeed(
        Proc,
        Proc.of({
          run: (argv, options) => {
            if (argv.includes("cherry")) cherryCalls += 1;
            return realProc(process.env).run(argv, options);
          },
        }),
      );
      const cache: LandingVerdicts = new Map();
      expect(
        yield* withProc(landedOn(r, "unknown", ["main"], undefined, undefined, cache), layer),
      ).toBe(undefined);
      const afterFirst = cherryCalls;
      expect(afterFirst).toBeGreaterThan(0);
      expect(
        yield* withProc(landedOn(r, "unknown", ["main"], undefined, undefined, cache), layer),
      ).toBe(undefined);
      expect(cherryCalls).toBe(afterFirst);
    }),
  );

  it.effect("checks identical base tips only once", () =>
    Effect.gen(function* () {
      const r = repo();
      g(r, "branch", "same-main", "main");
      g(r, "checkout", "-q", "-b", "unknown");
      commitFile(r, "unknown.txt", "unknown\n");
      let logCalls = 0;
      const layer = Layer.succeed(
        Proc,
        Proc.of({
          run: (argv, options) => {
            if (argv.includes("log")) logCalls += 1;
            return realProc(process.env).run(argv, options);
          },
        }),
      );
      expect(
        yield* withProc(
          landedOn(
            r,
            "unknown",
            ["main", "same-main"],
            undefined,
            undefined,
            new Map<string, Landing | undefined>(),
          ),
          layer,
        ),
      ).toBe(undefined);
      expect(logCalls).toBe(1);
    }),
  );

  it.effect("reports unlanded work as undefined", () =>
    Effect.gen(function* () {
      const r = repo();
      g(r, "checkout", "-q", "-b", "wip");
      commitFile(r, "a.txt", "a\n");
      expect(yield* withProc(landedOn(r, "wip", ["main"]))).toBe(undefined);
      expect(yield* withProc(neverCommitted(r, "wip"))).toBe(false);
      g(r, "branch", "fresh", "main");
      expect(yield* withProc(neverCommitted(r, "fresh"))).toBe(true);
    }),
  );
});

describe("unsavedCommits", () => {
  it.effect("counts commits on no remote or base", () =>
    Effect.gen(function* () {
      const r = repo();
      g(r, "checkout", "-q", "-b", "wip");
      commitFile(r, "a.txt", "a\n");
      expect(yield* withProc(unsavedCommits(r, ["main"]))).toBe(1);
    }),
  );
});

describe("excludeScratch", () => {
  it.effect("adds .scratch/ to info/exclude once, from a linked worktree", () =>
    Effect.gen(function* () {
      const r = repo();
      const wt = join(r, ".claude", "worktrees", "x");
      g(r, "worktree", "add", "-q", wt, "-b", "x");
      expect(yield* withProc(excludeScratch(wt))).toBe(true);
      expect(yield* withProc(excludeScratch(wt))).toBe(false);
      expect(readFileSync(join(r, ".git", "info", "exclude"), "utf8").endsWith(".scratch/\n")).toBe(
        true,
      );
      expect(yield* withProc(mainCheckout(wt))).toBe(r);
    }),
  );
});

describe("GIT_DIR decoy", () => {
  it.effect("leaves a repository named by GIT_DIR untouched", () =>
    Effect.gen(function* () {
      const decoy = repo();
      const target = repo();
      const saved = process.env.GIT_DIR;
      process.env.GIT_DIR = join(decoy, ".git");
      yield* Effect.gen(function* () {
        g(target, "checkout", "-q", "-b", "wip");
        writeFileSync(join(target, "x.txt"), "x\n");
        g(target, "add", "x.txt");
        g(target, "commit", "-q", "-m", "x");
        expect(yield* withProc(unsavedCommits(target, ["main"]))).toBe(1);
        expect(yield* withProc(excludeScratch(target))).toBe(true);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (saved === undefined) delete process.env.GIT_DIR;
            else process.env.GIT_DIR = saved;
          }),
        ),
      );
      expect(g(decoy, "rev-list", "--count", "HEAD")).toBe("1");
      expect(g(decoy, "branch", "--list")).toBe("* main");
      expect(
        readFileSync(join(decoy, ".git", "info", "exclude"), "utf8").includes(".scratch/"),
      ).toBe(false);
    }),
  );
});

describe("tempDir", () => {
  it("is a real path", () => {
    const dir = tempDir();
    made.push(dir);
    expect(dir.startsWith("/")).toBe(true);
  });
});
