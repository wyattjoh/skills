import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BunServices } from "@effect/platform-bun";
import { Effect, Layer } from "effect";
import { type BeamOptions, RemoteFor, beam, runBeamCli } from "./beam.ts";
import { CliExit } from "./cli.ts";
import { runCli } from "./testing.ts";
import { Remote } from "./remote.ts";
import { encodeProjectDir } from "./session.ts";

const SESSION = "0f0e0d0c-0b0a-4908-8706-050403020100";

let root = "";
let srcHome = "";
let dstHome = "";
let worktree = "";
let projects = "";

const git = (cwd: string, ...args: Array<string>): string => {
  const env = { ...process.env };
  for (const key of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_CEILING_DIRECTORIES",
  ]) {
    delete env[key];
  }
  const result = Bun.spawnSync(["git", ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
  }
  return result.stdout.toString().trim();
};

const write = (path: string, content: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};

const run = (overrides: Partial<BeamOptions> = {}) =>
  beam({
    source: SESSION,
    includes: [".scratch"],
    dryRun: false,
    forceTranscript: false,
    forceIncludes: false,
    allowLive: false,
    herdr: false,
    home: srcHome,
    ...overrides,
  }).pipe(Effect.provide(Layer.provideMerge(Remote.local(dstHome), BunServices.layer)));

beforeAll(() => {
  // Isolate from the developer's Git config (signing, hooks, aliases).
  process.env["GIT_CONFIG_GLOBAL"] = "/dev/null";
  process.env["GIT_CONFIG_NOSYSTEM"] = "1";
  process.env["GIT_AUTHOR_NAME"] = process.env["GIT_COMMITTER_NAME"] = "test";
  process.env["GIT_AUTHOR_EMAIL"] = process.env["GIT_COMMITTER_EMAIL"] = "test@example.com";
  delete process.env["HERDR_ENV"];

  root = realpathSync(mkdtempSync(join(tmpdir(), "beam-me-up-")));
  srcHome = join(root, "src");
  dstHome = join(root, "dst");
  mkdirSync(dstHome, { recursive: true });

  const origin = join(root, "origin.git");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  const repo = join(srcHome, "Code", "repo");
  git(root, "clone", "-q", origin, repo);
  write(join(repo, "a.txt"), "one\n");
  write(join(repo, ".gitignore"), ".scratch/\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  git(repo, "push", "-q", "origin", "HEAD:main");
  git(repo, "remote", "set-head", "origin", "main");

  // A linked worktree with an unpushed commit, staged and unstaged changes, and an ignored file.
  worktree = join(repo, ".claude", "worktrees", "feat+x");
  git(repo, "worktree", "add", "-q", "-b", "feat", worktree);
  write(join(worktree, "b.txt"), "unpushed\n");
  git(worktree, "add", "b.txt");
  git(worktree, "commit", "-q", "-m", "unpushed");
  write(join(worktree, "c.txt"), "staged\n");
  git(worktree, "add", "c.txt");
  write(join(worktree, "a.txt"), "one\ntwo\n");
  write(join(worktree, ".scratch", "notes.md"), "keep me\n");

  projects = join(srcHome, ".claude", "projects", encodeProjectDir(worktree));
  // Stray files beside the project folders (macOS drops .DS_Store) must not break lookup;
  // "!" sorts before "-" so readdir visits it first.
  write(join(srcHome, ".claude", "projects", "!stray"), "");
  write(join(srcHome, ".claude", "projects", ".DS_Store"), "");
  write(
    join(projects, `${SESSION}.jsonl`),
    [
      // Like a real session that started in the repository and moved into the worktree.
      JSON.stringify({ type: "user", cwd: repo, gitBranch: "main" }),
      JSON.stringify({ type: "user", cwd: worktree, gitBranch: "feat" }),
      JSON.stringify({ type: "assistant", cwd: join(worktree, ".scratch"), gitBranch: "feat" }),
    ].join("\n") + "\n",
  );
  write(join(projects, SESSION, "subagents", "agent-1.jsonl"), "{}\n");
});

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

const dst = (path: string) => path.replace(srcHome, dstHome);
// The target's folder is named after the target's own worktree path.
const dstProjects = () => join(dstHome, ".claude", "projects", encodeProjectDir(dst(worktree)));

describe("beam", () => {
  it.live("plans without changing anything on --dry-run", () =>
    Effect.gen(function* () {
      const result = yield* run({ dryRun: true });
      expect(result).toMatchObject({
        dryRun: true,
        actions: { code: "create", includes: [".scratch"], session: "copy" },
      });
      expect(Bun.file(dst(worktree)).size).toBe(0);
    }),
  );

  it.live("recreates the worktree, ignored files and transcript, then verifies them", () =>
    Effect.gen(function* () {
      const result = yield* run();
      expect(result).toMatchObject({
        actions: { code: "create", session: "copy" },
        moved: { code: "branch and uncommitted changes" },
      });

      const target = dst(worktree);
      expect(git(target, "rev-parse", "HEAD")).toBe(git(worktree, "rev-parse", "HEAD"));
      expect(git(target, "symbolic-ref", "--short", "HEAD")).toBe("feat");
      expect(git(target, "diff", "--cached", "--name-only")).toBe("c.txt");
      expect(git(target, "diff", "--name-only")).toBe("a.txt");
      expect(readFileSync(join(target, ".scratch", "notes.md"), "utf8")).toBe("keep me\n");
      const transcript = join(dstProjects(), `${SESSION}.jsonl`);
      expect(readFileSync(transcript, "utf8")).toBe(
        readFileSync(join(projects, `${SESSION}.jsonl`), "utf8"),
      );
      expect(readFileSync(join(dstProjects(), SESSION, "subagents", "agent-1.jsonl"), "utf8")).toBe(
        "{}\n",
      );
      expect(git(join(srcHome, "Code", "repo"), "for-each-ref", "refs/beam-me-up")).toBe("");
    }),
  );

  it.live("is a no-op when run again", () =>
    Effect.gen(function* () {
      const result = yield* run();
      expect(result).toMatchObject({
        actions: { code: "in-sync", session: "in-sync" },
        moved: { code: "nothing" },
      });
    }),
  );

  it.live("re-syncs a session that kept going on the source without --force", () =>
    Effect.gen(function* () {
      const source = join(projects, `${SESSION}.jsonl`);
      writeFileSync(source, `${readFileSync(source, "utf8")}{"cwd":"${worktree}","more":1}\n`);
      const result = yield* run();
      expect(result).toMatchObject({ actions: { session: "copy", transcript: "behind" } });
      expect(readFileSync(join(dstProjects(), `${SESSION}.jsonl`), "utf8")).toBe(
        readFileSync(source, "utf8"),
      );
    }),
  );

  it.live("refuses to overwrite a transcript that gained turns on the target unless forced", () =>
    Effect.gen(function* () {
      const transcript = join(dstProjects(), `${SESSION}.jsonl`);
      writeFileSync(transcript, `${readFileSync(transcript, "utf8")}{"cwd":"resumed"}\n`);
      expect((yield* Effect.flip(run())).message).toContain("has turns this machine does not");

      const forced = yield* run({ forceTranscript: true });
      expect(forced).toMatchObject({ actions: { session: "copy" } });
      expect(readFileSync(transcript, "utf8")).toBe(
        readFileSync(join(projects, `${SESSION}.jsonl`), "utf8"),
      );
    }),
  );

  it.live("re-copies an included file edited only on the source", () =>
    Effect.gen(function* () {
      write(join(worktree, ".scratch", "notes.md"), "keep me\nedited here\n");
      const result = yield* run();
      expect(result).toMatchObject({ actions: { includeConflicts: [] } });
      expect(readFileSync(join(dst(worktree), ".scratch", "notes.md"), "utf8")).toBe(
        "keep me\nedited here\n",
      );
    }),
  );

  it.live("refuses to clobber included files edited or created on the target unless forced", () =>
    Effect.gen(function* () {
      write(join(dst(worktree), ".scratch", "notes.md"), "edited on target\n");
      write(join(dst(worktree), ".scratch", "new.md"), "created on target\n");
      expect((yield* Effect.flip(run())).message).toContain(
        "changed on local since the last move: .scratch/new.md, .scratch/notes.md",
      );

      yield* run({ forceIncludes: true });
      expect(readFileSync(join(dst(worktree), ".scratch", "notes.md"), "utf8")).toBe(
        "keep me\nedited here\n",
      );
      // Moves never delete; the target-only file stays and is recorded as target-only.
      expect(readFileSync(join(dst(worktree), ".scratch", "new.md"), "utf8")).toBe(
        "created on target\n",
      );
      expect(yield* run()).toMatchObject({ actions: { includeConflicts: [] } });

      // It is still protected once the source would overwrite it.
      write(join(worktree, ".scratch", "new.md"), "created on source\n");
      expect((yield* Effect.flip(run())).message).toContain("since the last move: .scratch/new.md");
      rmSync(join(worktree, ".scratch", "new.md"));
    }),
  );

  it.live("refuses a target worktree with different uncommitted changes", () =>
    Effect.gen(function* () {
      write(join(dst(worktree), "a.txt"), "diverged\n");
      expect((yield* Effect.flip(run())).message).toContain("has different uncommitted changes");
    }),
  );
});

describe("beam from a main checkout on a clean branch at its base", () => {
  const MAIN_SESSION = "2f0e0d0c-0b0a-4908-8706-050403020100";

  it.live("clones, checks out the session branch, and sends no bundle", () =>
    Effect.gen(function* () {
      const origin = join(root, "main-origin.git");
      git(root, "init", "-q", "--bare", "-b", "main", origin);
      const repo = join(srcHome, "Code", "main-checkout");
      git(root, "clone", "-q", origin, repo);
      write(join(repo, "readme.md"), "hi\n");
      git(repo, "add", ".");
      git(repo, "commit", "-q", "-m", "init");
      git(repo, "push", "-q", "origin", "HEAD:main");
      git(repo, "remote", "set-head", "origin", "main");
      // The session's branch has no commits of its own: HEAD equals the bundle base.
      git(repo, "checkout", "-q", "-b", "topic");
      write(
        join(srcHome, ".claude", "projects", encodeProjectDir(repo), `${MAIN_SESSION}.jsonl`),
        `${JSON.stringify({ cwd: repo, gitBranch: "topic" })}\n`,
      );

      const result = yield* run({ source: MAIN_SESSION, includes: [] });
      expect(result).toMatchObject({
        actions: { repo: "clone", code: "create" },
        moved: { code: "branch" },
      });
      const target = dst(repo);
      expect(git(target, "symbolic-ref", "--short", "HEAD")).toBe("topic");
      expect(git(target, "rev-parse", "HEAD")).toBe(git(repo, "rev-parse", "HEAD"));
      expect(git(target, "for-each-ref", "refs/beam-me-up")).toBe("");
      expect(yield* run({ source: MAIN_SESSION, includes: [] })).toMatchObject({
        actions: { code: "in-sync", session: "in-sync" },
      });
    }),
  );
});

describe("beam from a repository with no remote", () => {
  const LOCAL_SESSION = "1f0e0d0c-0b0a-4908-8706-050403020100";

  it.live("seeds the target with every local branch and no remote", () =>
    Effect.gen(function* () {
      const repo = join(srcHome, "Code", "local-only");
      git(root, "init", "-q", "-b", "main", repo);
      write(join(repo, "readme.md"), "local\n");
      git(repo, "add", ".");
      git(repo, "commit", "-q", "-m", "init");
      git(repo, "branch", "side");
      const wt = join(repo, ".claude", "worktrees", "feat");
      git(repo, "worktree", "add", "-q", "-b", "wyattjoh/feat", wt);
      write(join(wt, "feature.md"), "wip\n");
      git(wt, "add", ".");
      git(wt, "commit", "-q", "-m", "feature");
      write(
        join(srcHome, ".claude", "projects", encodeProjectDir(wt), `${LOCAL_SESSION}.jsonl`),
        `${JSON.stringify({ cwd: wt, gitBranch: "wyattjoh/feat" })}\n`,
      );

      const result = yield* run({ source: LOCAL_SESSION, includes: [] });
      expect(result).toMatchObject({ actions: { repo: "seed", code: "create" } });

      const target = dst(repo);
      expect(git(target, "remote")).toBe("");
      expect(git(target, "symbolic-ref", "--short", "HEAD")).toBe("main");
      expect(readFileSync(join(target, "readme.md"), "utf8")).toBe("local\n");
      expect(git(target, "branch", "--format=%(refname:short)")).toBe("main\nside\nwyattjoh/feat");
      expect(git(dst(wt), "rev-parse", "HEAD")).toBe(git(wt, "rev-parse", "HEAD"));
      expect(git(dst(wt), "status", "--porcelain")).toBe("");
    }),
  );
});

describe("beam a worktree without a session", () => {
  it.live("moves a Pando worktree, its changes and includes, and no transcript", () =>
    Effect.gen(function* () {
      const repo = join(srcHome, "Code", "repo");
      // Pando nests slash-named branches under its worktree root.
      const wt = join(repo, ".claude", "worktrees", "wyattjoh", "topic");
      git(repo, "worktree", "add", "-q", "-b", "wyattjoh/topic", wt);
      write(join(wt, "topic.md"), "wip\n");
      git(wt, "add", "topic.md");
      write(join(wt, ".scratch", "plan.md"), "plan\n");

      // A subdirectory resolves to the worktree that contains it.
      const result = yield* run({ source: join(wt, ".scratch") });
      expect(result).toMatchObject({
        destination: { worktree: dst(wt), projectsDir: "" },
        actions: { repo: "present", code: "create", includes: [".scratch"], session: "none" },
        moved: { code: "branch and uncommitted changes", session: "none" },
      });
      expect(result).toHaveProperty("resume", undefined);
      expect(git(dst(wt), "symbolic-ref", "--short", "HEAD")).toBe("wyattjoh/topic");
      expect(git(dst(wt), "status", "--porcelain", "--untracked-files=all")).toBe("A  topic.md");
      expect(readFileSync(join(dst(wt), ".scratch", "plan.md"), "utf8")).toBe("plan\n");
      expect(existsSync(join(dstHome, ".claude", "projects", encodeProjectDir(dst(wt))))).toBe(
        false,
      );

      expect(yield* run({ source: wt })).toMatchObject({
        actions: { code: "in-sync", session: "none" },
      });
    }),
  );

  it.live("refuses a path that is neither a session ID nor a directory", () =>
    Effect.gen(function* () {
      expect((yield* Effect.flip(run({ source: join(root, "nowhere") }))).message).toContain(
        "is neither a session ID (UUID) nor an existing directory",
      );
    }),
  );
});

/** Runs the CLI in-process, with a fresh local stand-in machine as every SSH target. */
const cli = (args: ReadonlyArray<string>, env: Record<string, string> = {}) =>
  runCli(
    runBeamCli(args).pipe(
      Effect.catch((error) => (error instanceof CliExit ? Effect.fail(error) : Effect.die(error))),
      Effect.provideService(RemoteFor, () => Remote.local(join(root, "cli-dst"))),
      Effect.provide(BunServices.layer),
    ),
    env,
  );
/** Runs the real entry point in a child process with `HOME` as the source machine's home. */
const spawnCli = (args: ReadonlyArray<string>) => {
  const env: Record<string, string | undefined> = { ...process.env, HOME: srcHome };
  delete env["HERDR_ENV"];
  const result = Bun.spawnSync(
    [process.execPath, fileURLToPath(new URL("./beam.ts", import.meta.url)), ...args],
    { env, stdout: "pipe", stderr: "pipe", timeout: 10_000 },
  );
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
};

describe("beam-me-up CLI", () => {
  it.live("inspect prints where a session lives, from $HOME", () =>
    Effect.gen(function* () {
      const result = yield* cli(["inspect", SESSION], { HOME: srcHome });
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toMatchObject({
        home: srcHome,
        worktree,
        branch: "feat",
        session: { sessionId: SESSION },
      });
    }),
  );

  it.live("beam --dry-run prints the plan for the target", () =>
    Effect.gen(function* () {
      const result = yield* cli(
        ["beam", SESSION, "host.example", "--include", ".scratch", "--dry-run"],
        { HOME: srcHome },
      );
      expect(result.stderr).toBe("");
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        dryRun: true,
        sessionId: SESSION,
        target: "local",
        destination: { worktree: worktree.replace(srcHome, join(root, "cli-dst")) },
        actions: { code: "create", includes: [".scratch"], session: "copy" },
      });
    }),
  );

  it.live("reports a failure on stderr and exits 1", () =>
    Effect.gen(function* () {
      const nowhere = join(root, "nowhere");
      const result = yield* cli(["beam", nowhere, "host.example"], { HOME: srcHome });
      expect(result).toEqual({
        stdout: "",
        stderr: `beam-me-up: "${nowhere}" is neither a session ID (UUID) nor an existing directory\n`,
        exitCode: 1,
      });
    }),
  );

  it("smoke: inspect runs through the real entry point", () => {
    const result = spawnCli(["inspect", SESSION]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toMatchObject({ worktree, session: { sessionId: SESSION } });
  });

  it("smoke: beam reports a failure through the real entry point", () => {
    const nowhere = join(root, "nowhere");
    expect(spawnCli(["beam", nowhere, "host.example"])).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: `beam-me-up: "${nowhere}" is neither a session ID (UUID) nor an existing directory\n`,
    });
  });
});
