import { afterEach, expect, layer } from "@effect/vitest";
import { Effect } from "effect";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  currentBranch,
  GitExec,
  isDirty,
  isGitRepo,
  listStacks,
  mainWorktree,
  runGitAllowEmpty,
  trackedWorkflowArtifacts,
} from "./git.ts";
import { spawnGit } from "./git-env.ts";

const created: string[] = [];

const makeRepo = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "workspaces-git-"));
  created.push(dir);
  const init = spawnGit(["init", "-q", "-b", "main", dir]);
  expect(init.exitCode).toBe(0);
  const configureUser = spawnGit([
    "-C",
    dir,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "--allow-empty",
    "-q",
    "-m",
    "init",
  ]);
  expect(configureUser.exitCode).toBe(0);
  return dir;
};

// A dir Git places in no repository, even when TMPDIR sits inside a checkout: discovery stops at
// the `.git` file in its parent, which names no repository. GIT_CEILING_DIRECTORIES cannot bound
// it, since spawnGit strips that variable on purpose.
const makePlainDir = (): string => {
  const boundary = mkdtempSync(join(tmpdir(), "workspaces-plain-"));
  created.push(boundary);
  writeFileSync(join(boundary, ".git"), `gitdir: ${join(boundary, "no-repository")}\n`);
  const dir = join(boundary, "plain");
  mkdirSync(dir);
  return dir;
};

afterEach(() => {
  for (const dir of created.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const gitLayer = GitExec.layer(process.env);

layer(gitLayer)("repo state helpers", (test) => {
  test.effect("reports repo membership, branch, and cleanliness", () =>
    Effect.gen(function* () {
      const repo = makeRepo();
      expect(yield* isGitRepo(repo)).toBe(true);
      expect(yield* currentBranch(repo)).toBe("main");
      expect(yield* isDirty(repo)).toBe(false);

      writeFileSync(join(repo, "untracked.txt"), "content\n");
      expect(yield* isDirty(repo)).toBe(true);
    }),
  );

  test.effect("treats a plain directory as not a repo", () =>
    Effect.gen(function* () {
      expect(yield* isGitRepo(makePlainDir())).toBe(false);
    }),
  );
});

layer(gitLayer)("mainWorktree", (test) => {
  test.effect("returns the main working tree from the main tree and from a linked worktree", () =>
    Effect.gen(function* () {
      const repo = makeRepo();
      const linked = join(repo, ".claude", "worktrees", "feature");
      const add = spawnGit(["-C", repo, "worktree", "add", "-q", "-b", "feature", linked]);
      expect(add.exitCode).toBe(0);

      expect(yield* mainWorktree(repo)).toBe(realpathSync(repo));
      expect(yield* mainWorktree(linked)).toBe(realpathSync(repo));
    }),
  );

  test.effect("returns undefined outside a git repository", () =>
    Effect.gen(function* () {
      expect(yield* mainWorktree(makePlainDir())).toBe(undefined);
    }),
  );
});

layer(gitLayer)("runGitAllowEmpty", (test) => {
  test.effect("returns empty output when a config regexp matches nothing", () =>
    Effect.gen(function* () {
      const repo = makeRepo();
      expect(yield* runGitAllowEmpty(repo, ["config", "--get-regexp", "^stack\\."])).toBe("");
    }),
  );
});

layer(gitLayer)("listStacks", (test) => {
  test.effect("returns an empty list for a repo without stacks", () =>
    Effect.gen(function* () {
      const repo = makeRepo();
      expect(yield* listStacks(repo)).toEqual([]);
    }),
  );

  test.effect("parses stacked-prs git config into stacks", () =>
    Effect.gen(function* () {
      const repo = makeRepo();
      const config = (key: string, value: string) => {
        const result = spawnGit(["-C", repo, "config", key, value]);
        expect(result.exitCode).toBe(0);
      };
      config("stack.cw/feature.base-branch", "main");
      config("stack.cw/feature.merge-strategy", "squash");
      config("stack.other.base-branch", "main");
      config("branch.cw/feature-1.stack-name", "cw/feature");
      config("branch.cw/feature-2.stack-name", "cw/feature");
      config("stack.default-merge-strategy", "squash");

      expect(yield* listStacks(repo)).toEqual([
        {
          name: "cw/feature",
          baseBranch: "main",
          mergeStrategy: "squash",
          archived: false,
          branches: ["cw/feature-1", "cw/feature-2"],
        },
        {
          name: "other",
          baseBranch: "main",
          mergeStrategy: undefined,
          archived: false,
          branches: [],
        },
      ]);
    }),
  );
});

layer(gitLayer)("trackedWorkflowArtifacts", (test) => {
  test.effect("lists committed workflow runtime files", () =>
    Effect.gen(function* () {
      const repo = makeRepo();
      mkdirSync(join(repo, ".claude", "worktrees"), { recursive: true });
      writeFileSync(join(repo, ".claude", "worktrees", "leak.txt"), "leak\n");
      const add = spawnGit(["-C", repo, "add", "-f", ".claude/worktrees/leak.txt"]);
      expect(add.exitCode).toBe(0);
      const commit = spawnGit([
        "-C",
        repo,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-q",
        "-m",
        "leak",
      ]);
      expect(commit.exitCode).toBe(0);

      expect(yield* trackedWorkflowArtifacts(repo)).toEqual([".claude/worktrees/leak.txt"]);
    }),
  );

  test.effect("returns an empty list for a clean member", () =>
    Effect.gen(function* () {
      const repo = makeRepo();
      expect(yield* trackedWorkflowArtifacts(repo)).toEqual([]);
    }),
  );
});
