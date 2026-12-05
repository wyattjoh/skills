import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Git, Prompt, runAddCli } from "./add.ts";
import { cleanGitEnv, spawnGit } from "./git-env.ts";
import { runCli } from "./testing.ts";

const script = fileURLToPath(new URL("./add.ts", import.meta.url));
let sandbox: string;
let host: string;
let upstream: string;
let env: NodeJS.ProcessEnv;
let pin: string;
let head: string;

const git = (cwd: string, ...args: string[]) =>
  Effect.promise(() =>
    spawnGit(
      [
        "-c",
        "commit.gpgsign=false",
        "-c",
        "tag.gpgsign=false",
        "-c",
        `core.hooksPath=${join(sandbox, "no-hooks")}`,
        ...args,
      ],
      cwd,
      env,
    ),
  ).pipe(
    Effect.flatMap((result) =>
      result.exitCode === 0
        ? Effect.succeed(result.stdout.trim())
        : Effect.die(new Error(result.stderr)),
    ),
  );
/** Runs the CLI in-process from the host, with Git seeing the fixture environment. */
const run = (
  args: string[],
  extraEnv: NodeJS.ProcessEnv = {},
  prompt: (question: string) => Promise<string | undefined> = async () => undefined,
) =>
  runCli(
    runAddCli(args, host).pipe(
      Effect.provideService(Git, (gitArgs, cwd) => spawnGit(gitArgs, cwd, { ...env, ...extraEnv })),
      Effect.provideService(Prompt, prompt),
    ),
  );
/** Runs the real entry point in a child process. */
const spawnAdd = (args: string[], extraEnv: NodeJS.ProcessEnv = {}) =>
  Effect.promise(
    () =>
      new Promise<{
        exitCode: number;
        stdout: string;
        stderr: string;
      }>((resolve) => {
        execFile(
          process.execPath,
          [script, ...args],
          {
            cwd: host,
            env: { ...env, ...extraEnv },
            timeout: 20_000,
          },
          (error, stdout, stderr) =>
            resolve({
              exitCode: error ? (typeof error.code === "number" ? error.code : 1) : 0,
              stdout,
              stderr,
            }),
        );
      }),
  );
const addArgs = (options: string[]) => [
  pathToFileURL(upstream).href,
  "--repo",
  host,
  "--name",
  "source",
  "--tag",
  "v1.0.0",
  "--yes",
  ...options,
];
const add = (options: string[] = [], prompt?: (question: string) => Promise<string | undefined>) =>
  run(addArgs(options), {}, prompt);

beforeEach(() =>
  Effect.gen(function* () {
    sandbox = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "reference-submodules-")));
    host = join(sandbox, "host repo");
    upstream = join(sandbox, "upstream");
    env = {
      ...cleanGitEnv(),
      GIT_ALLOW_PROTOCOL: "file",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };
    for (const dir of [host, upstream]) {
      yield* Effect.promise(() => mkdir(dir));
      yield* git(dir, "init", "-q", "-b", "main");
      yield* Effect.promise(() => writeFile(join(dir, "README.md"), "initial\n"));
      yield* git(dir, "add", "README.md");
      yield* git(dir, "commit", "-qm", "initial");
    }
    pin = yield* git(upstream, "rev-parse", "HEAD");
    yield* git(upstream, "tag", "-a", "v1.0.0", "-m", "release");
    yield* git(upstream, "tag", "@scope/pkg@1.0.0");
    yield* Effect.promise(() => writeFile(join(upstream, "README.md"), "newer\n"));
    yield* git(upstream, "add", "README.md");
    yield* git(upstream, "commit", "-qm", "newer");
    head = yield* git(upstream, "rev-parse", "HEAD");
  }),
);

afterEach(async () => {
  await rm(sandbox, { recursive: true, force: true });
});

describe("add reference CLI", () => {
  it.effect("pins an annotated tag as one shallow detached gitlink and stages the table", () =>
    Effect.gen(function* () {
      yield* Effect.promise(() => writeFile(join(host, "README.md"), "unrelated edit\n"));
      const result = yield* add(["--dependency", "example"]);
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toContain(`Pin: ${pin}`);
      const checkout = join(host, ".claude/references/source");
      expect(yield* git(checkout, "rev-parse", "HEAD")).toBe(pin);
      expect(yield* git(checkout, "rev-parse", "--is-shallow-repository")).toBe("true");
      expect(
        (yield* Effect.promise(() => spawnGit(["symbolic-ref", "-q", "HEAD"], checkout, env)))
          .exitCode,
      ).toBe(1);
      expect(
        (yield* Effect.promise(() =>
          spawnGit(
            [
              "config",
              "--file",
              ".gitmodules",
              "--get",
              "submodule..claude/references/source.branch",
            ],
            host,
            env,
          ),
        )).exitCode,
      ).toBe(1);
      expect(yield* git(host, "ls-files", "--stage", ".claude/references/source")).toBe(
        `160000 ${pin} 0\t.claude/references/source`,
      );
      expect(yield* git(host, "diff", "--cached", "--name-only")).toBe(
        ".claude/references/source\n.gitmodules\nCLAUDE.md",
      );
      expect(yield* git(host, "diff", "--", "README.md")).toContain("+unrelated edit");
      expect(yield* Effect.promise(() => readFile(join(host, "CLAUDE.md"), "utf8"))).toBe(
        "## Dependency References\n\n| Dependency | Version | Path |\n| ---------- | ------- | ---- |\n| example | 1.0.0 | `.claude/references/source` |\n",
      );
    }),
  );

  it.effect("handles a scoped monorepo tag and explicit version", () =>
    Effect.gen(function* () {
      const result = yield* run([
        pathToFileURL(upstream).href,
        "--tag",
        "@scope/pkg@1.0.0",
        "--yes",
        "--version",
        "custom",
      ]);
      expect(result.exitCode).toBe(0);
      expect(yield* git(join(host, ".claude/references/upstream"), "rev-parse", "HEAD")).toBe(pin);
      expect(yield* Effect.promise(() => readFile(join(host, "CLAUDE.md"), "utf8"))).toContain(
        "| upstream | custom | `.claude/references/upstream` |",
      );
    }),
  );

  it.effect("pins default branch HEAD and records branch@sha", () =>
    Effect.gen(function* () {
      const result = yield* run([pathToFileURL(upstream).href, "--default-branch", "--yes"]);
      expect(result.exitCode).toBe(0);
      expect(yield* git(join(host, ".claude/references/upstream"), "rev-parse", "HEAD")).toBe(head);
      expect(yield* Effect.promise(() => readFile(join(host, "CLAUDE.md"), "utf8"))).toContain(
        `| upstream | main@${head.slice(0, 7)} |`,
      );
    }),
  );

  it.effect("dry-runs without modifying host files or the index", () =>
    Effect.gen(function* () {
      const result = yield* add(["--dry-run"]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Dry run: nothing changed.");
      expect(yield* git(host, "status", "--porcelain")).toBe("");
    }),
  );

  it.effect("requires confirmation outside a terminal", () =>
    Effect.gen(function* () {
      const result = yield* run([pathToFileURL(upstream).href, "--tag", "v1.0.0"]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toBe(
        "Confirmation requires a terminal. Review --dry-run, then use --yes to apply.\n",
      );
      expect(yield* git(host, "status", "--porcelain")).toBe("");
    }),
  );

  it.effect("rejects a nonexistent tag before mutation", () =>
    Effect.gen(function* () {
      const result = yield* run([pathToFileURL(upstream).href, "--tag", "v9.9.9", "--yes"]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("Tag v9.9.9 does not exist");
      expect(yield* git(host, "status", "--porcelain")).toBe("");
    }),
  );

  it.effect("refuses existing submodules rather than retrying", () =>
    Effect.gen(function* () {
      expect((yield* add()).exitCode).toBe(0);
      const before = yield* git(host, "status", "--porcelain");
      const result = yield* add();
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("already registered");
      expect(yield* git(host, "status", "--porcelain")).toBe(before);
    }),
  );

  it.effect("rejects occupied paths and path traversal", () =>
    Effect.gen(function* () {
      yield* Effect.promise(() =>
        mkdir(join(host, ".claude/references/source"), { recursive: true }),
      );
      const result = yield* add();
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("already exists");
      const traversal = yield* add(["--name", "../escape"]);
      expect(traversal.exitCode).toBe(1);
      expect(traversal.stderr).toContain("single directory name");
      expect(yield* git(host, "status", "--porcelain")).toBe("");
    }),
  );

  it.effect("refuses staged or untracked host metadata rather than staging unrelated work", () =>
    Effect.gen(function* () {
      yield* Effect.promise(() => writeFile(join(host, "CLAUDE.md"), "# Existing work\n"));
      expect((yield* add()).exitCode).toBe(1);
      yield* git(host, "add", "CLAUDE.md");
      const result = yield* add();
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("Commit or stash existing changes");
      expect(yield* git(host, "diff", "--cached", "--name-only")).toBe("CLAUDE.md");
      expect(yield* Effect.promise(() => readFile(join(host, "CLAUDE.md"), "utf8"))).toBe(
        "# Existing work\n",
      );
    }),
  );

  it.effect("supports in-repo CLAUDE.md symlinks and stages their target", () =>
    Effect.gen(function* () {
      yield* Effect.promise(() => writeFile(join(host, "AGENTS.md"), "# Project\n"));
      yield* Effect.promise(() => symlink("AGENTS.md", join(host, "CLAUDE.md")));
      yield* git(host, "add", "AGENTS.md", "CLAUDE.md");
      yield* git(host, "commit", "-qm", "instructions");
      const result = yield* add();
      expect(result.exitCode).toBe(0);
      expect(yield* git(host, "diff", "--cached", "--name-only")).toBe(
        ".claude/references/source\n.gitmodules\nAGENTS.md",
      );
      expect(yield* Effect.promise(() => readFile(join(host, "AGENTS.md"), "utf8"))).toContain(
        "## Dependency References",
      );
    }),
  );

  it.effect("rejects malformed documentation before adding", () =>
    Effect.gen(function* () {
      const document = "## Dependency References\n\n| Name | Path |\n| ---- | ---- |\n";
      yield* Effect.promise(() => writeFile(join(host, "CLAUDE.md"), document));
      yield* git(host, "add", "CLAUDE.md");
      yield* git(host, "commit", "-qm", "instructions");
      const result = yield* add();
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("needs Dependency, Version, and Path columns");
      expect(yield* git(host, "status", "--porcelain")).toBe("");
    }),
  );

  it.effect(
    "smoke: the real entry point isolates the host from inherited repository selectors",
    () =>
      Effect.gen(function* () {
        const before = yield* git(upstream, "rev-parse", "HEAD");
        const result = yield* spawnAdd(addArgs([]), {
          GIT_DIR: join(upstream, ".git"),
          GIT_WORK_TREE: upstream,
          GIT_INDEX_FILE: join(upstream, ".git/index"),
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "core.bare",
          GIT_CONFIG_VALUE_0: "true",
        });
        expect(result.exitCode).toBe(0);
        expect(result.stderr).toBe("");
        expect(result.stdout).toContain(`Added .claude/references/source at ${pin}.`);
        expect(yield* git(upstream, "rev-parse", "HEAD")).toBe(before);
        expect(yield* git(upstream, "config", "--get", "core.bare")).toBe("false");
        expect(yield* git(upstream, "status", "--porcelain")).toBe("");
      }),
  );

  it.effect("asks for confirmation and cancels on anything but yes", () =>
    Effect.gen(function* () {
      const questions: string[] = [];
      const result = yield* run(
        addArgs([]).filter((arg) => arg !== "--yes"),
        {},
        async (question) => {
          questions.push(question);
          return "n";
        },
      );
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout.endsWith("Cancelled: nothing changed.\n")).toBe(true);
      expect(questions).toEqual(["Add this reference? [y/N] "]);
      expect(yield* git(host, "status", "--porcelain")).toBe("");
    }),
  );

  it.effect("adds after a yes at the prompt", () =>
    Effect.gen(function* () {
      const result = yield* run(
        addArgs([]).filter((arg) => arg !== "--yes"),
        {},
        async () => "yes",
      );
      expect(result.exitCode).toBe(0);
      expect(
        result.stdout.endsWith(
          `Added .claude/references/source at ${pin}. Changes are staged; review and commit when ready.\n`,
        ),
      ).toBe(true);
      expect(yield* git(host, "ls-files", "--stage", ".claude/references/source")).toBe(
        `160000 ${pin} 0\t.claude/references/source`,
      );
    }),
  );

  it.effect("guards a previously confirmed pin", () =>
    Effect.gen(function* () {
      const rejected = yield* add(["--expected-commit", head]);
      expect(rejected.exitCode).toBe(1);
      expect(rejected.stderr).toContain("differs from --expected-commit");
      expect(yield* git(host, "status", "--porcelain")).toBe("");
      expect((yield* add(["--expected-commit", pin])).exitCode).toBe(0);
    }),
  );

  it.effect("rejects ignored documentation before any mutation", () =>
    Effect.gen(function* () {
      yield* Effect.promise(() => writeFile(join(host, ".gitignore"), "CLAUDE.md\n"));
      const result = yield* add();
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("CLAUDE.md is ignored");
      expect(yield* git(host, "status", "--porcelain")).toBe("?? .gitignore");
    }),
  );

  it.effect("refuses stored module state from an earlier failed add", () =>
    Effect.gen(function* () {
      yield* Effect.promise(() =>
        mkdir(join(host, ".git/modules/.claude/references/source"), { recursive: true }),
      );
      const result = yield* add();
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("Stored module");
      expect(yield* git(host, "status", "--porcelain")).toBe("");
    }),
  );

  it.effect("rejects reference-directory symlinks instead of writing outside the host", () =>
    Effect.gen(function* () {
      yield* Effect.promise(() => symlink(upstream, join(host, ".claude")));
      const result = yield* add();
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(".claude must be a directory");
      expect(yield* git(upstream, "status", "--porcelain")).toBe("");
    }),
  );

  it.effect("rejects an external CLAUDE.md symlink", () =>
    Effect.gen(function* () {
      yield* Effect.promise(() => symlink(join(upstream, "README.md"), join(host, "CLAUDE.md")));
      const result = yield* add();
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("points outside the repository");
      expect(yield* Effect.promise(() => readFile(join(upstream, "README.md"), "utf8"))).toBe(
        "newer\n",
      );
    }),
  );

  it.effect("retains and reports partial state when a tag does not point to a commit", () =>
    Effect.gen(function* () {
      yield* git(upstream, "tag", "blob", "HEAD:README.md");
      const result = yield* run([pathToFileURL(upstream).href, "--tag", "blob", "--yes"]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("The add may have left partial state");
      expect(yield* git(host, "diff", "--cached", "--name-only")).toBe(
        ".claude/references/upstream\n.gitmodules",
      );
      const retry = yield* run([pathToFileURL(upstream).href, "--tag", "blob", "--yes"]);
      expect(retry.exitCode).toBe(1);
      expect(retry.stderr).toContain("already registered");
    }),
  );

  it.effect("supports relative local URLs and selecting a host from outside its root", () =>
    Effect.gen(function* () {
      yield* Effect.promise(() => mkdir(join(host, "nested")));
      const result = yield* run([
        "../upstream",
        "--tag",
        "v1.0.0",
        "--repo",
        join(host, "nested"),
        "--yes",
      ]);
      expect(result.exitCode).toBe(0);
      expect(yield* git(join(host, ".claude/references/upstream"), "rev-parse", "HEAD")).toBe(pin);
    }),
  );

  it.effect("adds safely inside a linked worktree without changing the main index", () =>
    Effect.gen(function* () {
      const worktree = join(sandbox, "worktree");
      yield* git(host, "worktree", "add", "-q", "-b", "feature", worktree);
      const result = yield* add(["--repo", worktree]);
      expect(result.exitCode).toBe(0);
      expect(yield* git(worktree, "ls-files", "--stage", ".claude/references/source")).toBe(
        `160000 ${pin} 0\t.claude/references/source`,
      );
      expect(yield* git(host, "status", "--porcelain")).toBe("");
    }),
  );

  it.effect("preserves existing references when adding a second one", () =>
    Effect.gen(function* () {
      expect((yield* add()).exitCode).toBe(0);
      yield* git(host, "commit", "-qm", "first reference");
      expect((yield* add(["--name", "second"])).exitCode).toBe(0);
      expect(
        yield* git(
          host,
          "config",
          "--file",
          ".gitmodules",
          "--get-regexp",
          "^submodule\\..*\\.path$",
        ),
      ).toBe(
        "submodule..claude/references/source.path .claude/references/source\nsubmodule..claude/references/second.path .claude/references/second",
      );
      expect(yield* Effect.promise(() => readFile(join(host, "CLAUDE.md"), "utf8"))).toBe(
        "## Dependency References\n\n| Dependency | Version | Path |\n| ---------- | ------- | ---- |\n| second | 1.0.0 | `.claude/references/second` |\n| source | 1.0.0 | `.claude/references/source` |\n",
      );
    }),
  );

  it.effect("rejects a host with no commits", () =>
    Effect.gen(function* () {
      const empty = join(sandbox, "empty");
      yield* Effect.promise(() => mkdir(empty));
      yield* git(empty, "init", "-q", "-b", "main");
      const result = yield* add(["--repo", empty]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("needs at least one commit");
      expect(yield* git(empty, "status", "--porcelain")).toBe("");
    }),
  );

  it.effect("provides help and rejects ambiguous pin selection", () =>
    Effect.gen(function* () {
      expect((yield* run(["--help"])).exitCode).toBe(0);
      const missing = yield* run([pathToFileURL(upstream).href, "--yes"]);
      expect(missing.exitCode).toBe(1);
      expect(missing.stderr).toContain("Choose exactly one");
      expect((yield* add(["--default-branch"])).exitCode).toBe(1);
    }),
  );
});
