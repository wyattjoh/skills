import { Context, Data, Effect, Layer } from "effect";
import { type GitResult, spawnGit } from "./git-env.ts";

/**
 * Runs git with the given arguments. Every git call in this skill goes through
 * it, so a test can answer git from a fake instead of a real repository.
 */
export class GitExec extends Context.Service<
  GitExec,
  { run(args: readonly string[]): Effect.Effect<GitResult> }
>()("workspaces/GitExec") {
  /**
   * The real runner: spawns git through `spawnGit`, which sanitizes `env`
   * (the caller's environment, read once at the entry point).
   */
  static readonly layer = (env: Record<string, string | undefined>) =>
    Layer.succeed(GitExec, {
      run: (args) => Effect.sync(() => spawnGit([...args], { env })),
    });
}

/**
 * Raised when a git command exits with a failing status. `stderr` carries
 * git's own diagnostic so callers can surface it verbatim.
 */
export class GitCommandError extends Data.TaggedError("GitCommandError")<{
  repo: string;
  args: string[];
  exitCode: number;
  stderr: string;
}> {}

/**
 * One branch stack read from a member repo's git config, as written by the
 * stacked-prs plugin (`stack.<name>.*` and `branch.<branch>.stack-name`).
 */
export type StackInfo = {
  name: string;
  baseBranch: string | undefined;
  mergeStrategy: string | undefined;
  archived: boolean;
  branches: string[];
};

// `-C` alone does not pin the repository: an inherited GIT_DIR wins over it.
// `spawnGit` strips those variables so a skill command invoked from inside a
// git hook still reads `repo` and not the hook's repository.
const runGitRaw = (repo: string, args: string[]): Effect.Effect<GitResult, never, GitExec> =>
  Effect.gen(function* () {
    const git = yield* GitExec;
    return yield* git.run(["-C", repo, ...args]);
  });

/**
 * Runs a git command against `repo` (via `git -C`) and returns trimmed
 * stdout, failing with `GitCommandError` on a non-zero exit.
 */
export const runGit = (
  repo: string,
  args: string[],
): Effect.Effect<string, GitCommandError, GitExec> =>
  Effect.gen(function* () {
    const result = yield* runGitRaw(repo, args);
    if (result.exitCode !== 0) {
      return yield* new GitCommandError({
        repo,
        args,
        exitCode: result.exitCode,
        stderr: result.stderr.trim(),
      });
    }
    return result.stdout.trim();
  });

/**
 * Like `runGit` but treats exit code 1 with empty output as an empty result,
 * matching `git config --get-regexp` and `git ls-files` semantics when
 * nothing matches.
 */
export const runGitAllowEmpty = (
  repo: string,
  args: string[],
): Effect.Effect<string, GitCommandError, GitExec> =>
  Effect.gen(function* () {
    const result = yield* runGitRaw(repo, args);
    if (result.exitCode === 0) return result.stdout.trim();
    if (result.exitCode === 1 && result.stdout.trim() === "") return "";
    return yield* new GitCommandError({
      repo,
      args,
      exitCode: result.exitCode,
      stderr: result.stderr.trim(),
    });
  });

/**
 * Returns true when the directory is inside a git work tree.
 */
export const isGitRepo = (repo: string): Effect.Effect<boolean, never, GitExec> =>
  Effect.map(
    runGitRaw(repo, ["rev-parse", "--is-inside-work-tree"]),
    (result) => result.stdout.trim() === "true",
  );

/**
 * Returns the main working tree of the repository containing `dir`, or
 * undefined when `dir` is not inside a git work tree.
 *
 * `git worktree list` prints the main working tree first and always prints
 * absolute paths, so this answers the same from a linked worktree as from the
 * main tree itself. A bare main repository is reported too; the caller decides
 * whether the path it gets back is usable.
 */
export const mainWorktree = (dir: string): Effect.Effect<string | undefined, never, GitExec> =>
  Effect.map(runGitRaw(dir, ["worktree", "list", "--porcelain"]), (result) => {
    if (result.exitCode !== 0) return undefined;
    for (const line of result.stdout.split("\n")) {
      if (line.startsWith("worktree ")) return line.slice("worktree ".length).trim();
    }
    return undefined;
  });

/**
 * Returns the currently checked-out branch name (or "HEAD" when detached).
 */
export const currentBranch = (repo: string): Effect.Effect<string, GitCommandError, GitExec> =>
  runGit(repo, ["rev-parse", "--abbrev-ref", "HEAD"]);

/**
 * Returns the SHA of the repository's current HEAD.
 */
export const headSha = (repo: string): Effect.Effect<string, GitCommandError, GitExec> =>
  runGit(repo, ["rev-parse", "HEAD"]);

/**
 * Returns true when the work tree has uncommitted changes (staged, unstaged,
 * or untracked).
 */
export const isDirty = (repo: string): Effect.Effect<boolean, GitCommandError, GitExec> =>
  Effect.map(runGit(repo, ["status", "--porcelain"]), (output) => output !== "");

/**
 * Parses one `git config --get-regexp` output block into key/value pairs.
 * Keys may contain dots inside subsections; the value starts after the first
 * space.
 */
const parseConfigLines = (output: string): Array<{ key: string; value: string }> =>
  output
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      const space = line.indexOf(" ");
      if (space === -1) return { key: line, value: "" };
      return { key: line.slice(0, space), value: line.slice(space + 1) };
    });

/**
 * Reads every stacked-prs stack recorded in the repo's git config. Because
 * the metadata lives in the common dir, this works from the hub via
 * `git -C` without entering any worktree.
 */
export const listStacks = (repo: string): Effect.Effect<StackInfo[], GitCommandError, GitExec> =>
  Effect.gen(function* () {
    const stackConfig = yield* runGitAllowEmpty(repo, ["config", "--get-regexp", "^stack\\."]);
    const branchConfig = yield* runGitAllowEmpty(repo, [
      "config",
      "--get-regexp",
      "^branch\\..*\\.stack-name$",
    ]);

    const stacks = new Map<string, StackInfo>();
    const ensure = (name: string): StackInfo => {
      const existing = stacks.get(name);
      if (existing) return existing;
      const created: StackInfo = {
        name,
        baseBranch: undefined,
        mergeStrategy: undefined,
        archived: false,
        branches: [],
      };
      stacks.set(name, created);
      return created;
    };

    for (const { key, value } of parseConfigLines(stackConfig)) {
      const body = key.slice("stack.".length);
      const lastDot = body.lastIndexOf(".");
      if (lastDot === -1) continue;
      const name = body.slice(0, lastDot);
      const field = body.slice(lastDot + 1);
      if (name === "") continue;
      const stack = ensure(name);
      if (field === "base-branch") stack.baseBranch = value;
      if (field === "merge-strategy") stack.mergeStrategy = value;
      if (field === "archived") stack.archived = value === "true";
    }

    for (const { key, value } of parseConfigLines(branchConfig)) {
      const branch = key.slice("branch.".length, key.length - ".stack-name".length);
      ensure(value).branches.push(branch);
    }

    return [...stacks.values()].toSorted((a, b) => a.name.localeCompare(b.name));
  });

/**
 * Lists committed paths under the workflow-runtime directories that must
 * never be tracked in a member repo (`.claude/worktrees`). A non-empty
 * result is workspace drift.
 */
export const trackedWorkflowArtifacts = (
  repo: string,
): Effect.Effect<string[], GitCommandError, GitExec> =>
  Effect.map(runGitAllowEmpty(repo, ["ls-files", "--", ".claude/worktrees"]), (output) =>
    output.split("\n").filter((line) => line.trim() !== ""),
  );
