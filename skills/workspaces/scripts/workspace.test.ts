import { afterEach, expect, layer } from "@effect/vitest";
import { Console, Effect, Layer } from "effect";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderClaudeMd } from "./lib/generate.ts";
import { spawnGit } from "./lib/git-env.ts";
import { GitExec } from "./lib/git.ts";
import { loadManifest } from "./lib/manifest.ts";
import { runWorkspaceCli } from "./workspace.ts";

const SCRIPT = join(import.meta.dirname, "workspace.ts");
// The context command separates path and description with this character.
const DASH = String.fromCodePoint(0x2014);

const created: string[] = [];

afterEach(() => {
  for (const dir of created.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const git = (dir: string, ...args: string[]): string => {
  const result = spawnGit([
    "-C",
    dir,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    ...args,
  ]);
  expect(result.exitCode).toBe(0);
  return result.stdout.trim();
};

const MANIFEST_YAML = [
  "version: 1",
  "name: Demo",
  "slug: demo",
  "description: Demo workspace.",
  "members:",
  "  - name: app",
  "    path: ../app",
  "context:",
  "  layers:",
  "    - name: constitution",
  "      path: docs/constitution.md",
  "      description: Invariant principles",
  "",
].join("\n");

/**
 * A healthy, committed workspace hub beside one member repo. Temp dirs are
 * realpath'd because git reports resolved paths and macOS puts TMPDIR behind a
 * symlink.
 */
const makeHub = () =>
  Effect.gen(function* () {
    const parent = realpathSync(mkdtempSync(join(tmpdir(), "workspaces-cli-")));
    created.push(parent);
    const app = join(parent, "app");
    expect(spawnGit(["init", "-q", "-b", "main", app]).exitCode).toBe(0);
    git(app, "commit", "--allow-empty", "-q", "-m", "init");

    const root = join(parent, "hub");
    expect(spawnGit(["init", "-q", "-b", "main", root]).exitCode).toBe(0);
    writeFileSync(join(root, "workspace.yaml"), MANIFEST_YAML);
    mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(join(root, "docs", "constitution.md"), "# Constitution\n");
    writeFileSync(join(root, "docs", "index.md"), "- [Constitution](constitution.md)\n");
    writeFileSync(join(root, "JOURNAL.md"), "# Journal\n");
    mkdirSync(join(root, ".claude", "memory"), { recursive: true });
    writeFileSync(join(root, ".claude", "memory", "MEMORY.md"), "# Memory index\n");
    writeFileSync(join(root, "CLAUDE.md"), renderClaudeMd(yield* loadManifest(root)));
    symlinkSync("CLAUDE.md", join(root, "AGENTS.md"));
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "seed");
    return { root, app };
  });

const ignore = () => {};

const captureConsole = () => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const console: Console.Console = {
    assert: ignore,
    clear: ignore,
    count: ignore,
    countReset: ignore,
    debug: ignore,
    dir: ignore,
    dirxml: ignore,
    error: (...args) => stderr.push(args.join(" ")),
    group: ignore,
    groupCollapsed: ignore,
    groupEnd: ignore,
    info: ignore,
    log: (...args) => stdout.push(args.join(" ")),
    table: ignore,
    time: ignore,
    timeEnd: ignore,
    timeLog: ignore,
    trace: ignore,
    warn: ignore,
  };
  return { stdout, stderr, console };
};

/**
 * Runs the CLI in-process and returns what a user would see: the exit code
 * and the stdout and stderr lines.
 */
const runCli = (argv: string[]) =>
  Effect.gen(function* () {
    const captured = captureConsole();
    const code = yield* runWorkspaceCli(argv).pipe(
      Effect.provideService(Console.Console, captured.console),
      Effect.as(0),
      Effect.catchTag("CliExit", (exit) => Effect.succeed(exit.code)),
    );
    return { code, stdout: captured.stdout.join("\n"), stderr: captured.stderr.join("\n") };
  });

layer(GitExec.layer(process.env))("workspace CLI in-process", (test) => {
  test.effect("manifest sync writes CLAUDE.md, then reports it current", () =>
    Effect.gen(function* () {
      const { root } = yield* makeHub();
      rmSync(join(root, "CLAUDE.md"));

      expect(yield* runCli(["manifest", "sync", "--workspace", root])).toEqual({
        code: 0,
        stdout: `✓ wrote ${join(root, "CLAUDE.md")}`,
        stderr: "",
      });
      expect(yield* runCli(["manifest", "sync", "--workspace", root])).toEqual({
        code: 0,
        stdout: "✓ CLAUDE.md already up to date",
        stderr: "",
      });
      expect(yield* runCli(["manifest", "sync", "--check", "--workspace", root])).toEqual({
        code: 0,
        stdout: "✓ generated files match workspace.yaml",
        stderr: "",
      });
    }),
  );

  test.effect("manifest sync --check fails on a stale CLAUDE.md", () =>
    Effect.gen(function* () {
      const { root } = yield* makeHub();
      writeFileSync(join(root, "CLAUDE.md"), "# Hand edited\n");

      expect(yield* runCli(["manifest", "sync", "--check", "--workspace", root])).toEqual({
        code: 1,
        stdout: "",
        stderr: "workspaces: CLAUDE.md is stale; run `just sync` to regenerate it",
      });
      expect(readFileSync(join(root, "CLAUDE.md"), "utf8")).toBe("# Hand edited\n");
    }),
  );

  test.effect("manifest freeze captures member HEAD SHAs", () =>
    Effect.gen(function* () {
      const { root, app } = yield* makeHub();
      const sha = git(app, "rev-parse", "HEAD");

      expect(yield* runCli(["manifest", "freeze", "--workspace", root])).toEqual({
        code: 0,
        stdout: `✓ froze 1 member(s) into ${join(root, "workspace.lock")}`,
        stderr: "",
      });
      expect(readFileSync(join(root, "workspace.lock"), "utf8")).toBe(
        `version: 1\nmembers:\n  - name: app\n    ref: main\n    sha: ${sha}\n`,
      );
    }),
  );

  test.effect("manifest freeze refuses a missing member", () =>
    Effect.gen(function* () {
      const { root, app } = yield* makeHub();
      rmSync(app, { recursive: true, force: true });

      expect(yield* runCli(["manifest", "freeze", "--workspace", root])).toEqual({
        code: 1,
        stdout: "",
        stderr: `workspaces: cannot freeze: member "app" missing at ${app}`,
      });
    }),
  );

  test.effect("status reports each member's branch, dirtiness and bound stacks", () =>
    Effect.gen(function* () {
      const { root, app } = yield* makeHub();
      writeFileSync(join(app, "untracked.txt"), "dirty\n");

      expect(yield* runCli(["status", "--workspace", root])).toEqual({
        code: 0,
        stdout: "✓ app: main [dirty] stacks: (no bound stacks)",
        stderr: "",
      });
      rmSync(app, { recursive: true, force: true });
      expect(yield* runCli(["status", "--workspace", root])).toEqual({
        code: 0,
        stdout: `✗ app: missing at ${app}`,
        stderr: "",
      });
    }),
  );

  test.effect("status reports a failing git command", () =>
    Effect.gen(function* () {
      const { root, app } = yield* makeHub();
      const failingBranch = Layer.succeed(GitExec, {
        run: (args) =>
          Effect.succeed(
            args.includes("--is-inside-work-tree")
              ? { exitCode: 0, stdout: "true\n", stderr: "" }
              : { exitCode: 128, stdout: "", stderr: "fatal: broken HEAD\n" },
          ),
      });

      expect(
        yield* runCli(["status", "--workspace", root]).pipe(Effect.provide(failingBranch)),
      ).toEqual({
        code: 1,
        stdout: "",
        stderr: `workspaces: git rev-parse --abbrev-ref HEAD failed in ${app} (exit 128): fatal: broken HEAD`,
      });
    }),
  );

  test.effect("stacks lists only stacks bound to the workspace prefix", () =>
    Effect.gen(function* () {
      const { root, app } = yield* makeHub();
      expect(yield* runCli(["stacks", "--workspace", root])).toEqual({
        code: 0,
        stdout: 'no stacks bound to prefix "demo/"',
        stderr: "",
      });

      git(app, "config", "stack.demo/feature.base-branch", "main");
      git(app, "config", "branch.demo/feature-1.stack-name", "demo/feature");
      git(app, "config", "stack.other.base-branch", "main");
      expect(yield* runCli(["stacks", "--workspace", root])).toEqual({
        code: 0,
        stdout: "app :: demo/feature [squash] demo/feature-1",
        stderr: "",
      });
    }),
  );

  test.effect("member-dir prints a member's path and rejects an unknown member", () =>
    Effect.gen(function* () {
      const { root, app } = yield* makeHub();
      expect(yield* runCli(["member-dir", "--member", "app", "--workspace", root])).toEqual({
        code: 0,
        stdout: app,
        stderr: "",
      });
      expect(yield* runCli(["member-dir", "--member", "nope", "--workspace", root])).toEqual({
        code: 1,
        stdout: "",
        stderr: 'workspaces: unknown member "nope" (declared: app)',
      });
    }),
  );

  test.effect("context lists the layers and fails when one is missing", () =>
    Effect.gen(function* () {
      const { root } = yield* makeHub();
      const layerPath = join(root, "docs", "constitution.md");
      expect(yield* runCli(["context", "--workspace", root])).toEqual({
        code: 0,
        stdout: `✓ 1. constitution: ${layerPath} ${DASH} Invariant principles`,
        stderr: "",
      });

      rmSync(layerPath);
      expect(yield* runCli(["context", "--workspace", root])).toEqual({
        code: 1,
        stdout: `✗ 1. constitution: ${layerPath} ${DASH} Invariant principles`,
        stderr: "workspaces: 1 context layer path(s) missing: docs/constitution.md",
      });
    }),
  );

  test.effect("audit passes a healthy hub and exits 1 on an error finding", () =>
    Effect.gen(function* () {
      const { root } = yield* makeHub();
      expect(yield* runCli(["audit", "--workspace", root])).toEqual({
        code: 0,
        stdout: "✓ workspace audit passed with no findings",
        stderr: "",
      });

      rmSync(join(root, "JOURNAL.md"));
      expect(yield* runCli(["audit", "--workspace", root])).toEqual({
        code: 1,
        stdout:
          "✗ [journal-missing] JOURNAL.md is missing; the deviation journal is a required workspace artifact",
        stderr: "",
      });
    }),
  );

  test.effect("journal add appends an entry under today's date", () =>
    Effect.gen(function* () {
      const { root } = yield* makeHub();
      const argv = ["journal", "add", "--workspace", root, "--title", "Adopt squash"];

      expect(
        yield* runCli([
          ...argv,
          "--category",
          "decision",
          "--links",
          "adr/0001, phase 1",
          "--body",
          "Why.",
        ]),
      ).toEqual({ code: 0, stdout: "✓ journaled decision: Adopt squash", stderr: "" });
      // it.effect runs on the TestClock, which starts at the epoch.
      expect(readFileSync(join(root, "JOURNAL.md"), "utf8")).toBe(
        "# Journal\n\n## 1970-01-01\n\n### Decision: Adopt squash\n\n**Links:** adr/0001, phase 1\n\nWhy.\n",
      );
      expect(yield* runCli([...argv, "--category", "misc"])).toEqual({
        code: 1,
        stdout: "",
        stderr:
          'workspaces: unknown journal category "misc" (expected decision|deviation|scope|cross-repo)',
      });
    }),
  );

  test.effect("compact inventory and archive work through the live ADRs", () =>
    Effect.gen(function* () {
      const { root } = yield* makeHub();
      mkdirSync(join(root, "docs", "adr"), { recursive: true });
      writeFileSync(join(root, "docs", "adr", "0001-a.md"), "# A\n");
      git(root, "add", "-A");
      git(root, "commit", "-q", "-m", "adr");

      expect(yield* runCli(["compact", "inventory", "--workspace", root])).toEqual({
        code: 0,
        stdout: [
          "Context layers (load order):",
          "  1. constitution: docs/constitution.md",
          "",
          "Live ADRs (1):",
          "  0001-a.md: A",
          "",
          "Journal switches (0):",
          "  (none)",
        ].join("\n"),
        stderr: "",
      });
      expect(yield* runCli(["compact", "archive", "--workspace", root])).toEqual({
        code: 0,
        stdout: [
          "✓ archived 1 ADR(s) into docs/adr/archive/",
          "  0001-a.md",
          "Next: write the minimal renumbered ADRs into docs/adr/, add docs/adr/archive/README.md, reconcile docs, then audit and commit.",
        ].join("\n"),
        stderr: "",
      });
      expect(readFileSync(join(root, "docs", "adr", "archive", "0001-a.md"), "utf8")).toBe("# A\n");
    }),
  );

  test.effect("reports a directory outside any workspace", () =>
    Effect.gen(function* () {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), "workspaces-nowhere-")));
      created.push(dir);
      expect(yield* runCli(["status", "--workspace", dir])).toEqual({
        code: 1,
        stdout: "",
        stderr: `workspaces: no workspace.yaml found walking up from ${dir}`,
      });
    }),
  );

  test.effect("reports usage errors with commander's exit codes", () =>
    Effect.gen(function* () {
      expect(yield* runCli(["status", "--bogus"])).toEqual({
        code: 1,
        stdout: "",
        stderr: "error: unknown option '--bogus'",
      });
      expect(yield* runCli(["member-dir"])).toEqual({
        code: 1,
        stdout: "",
        stderr: "error: required option '--member <name>' not specified",
      });
      const bare = yield* runCli([]);
      expect([bare.code, bare.stdout, bare.stderr.split("\n")[0]]).toEqual([
        1,
        "",
        "Usage: workspace [options] [command]",
      ]);
      const help = yield* runCli(["--help"]);
      expect([help.code, help.stdout.split("\n")[0], help.stderr]).toEqual([
        0,
        "Usage: workspace [options] [command]",
        "",
      ]);
    }),
  );
});

/**
 * Runs the real entry point, one smoke test per top-level command group, from
 * inside the hub so the upward manifest walk is covered too.
 */
const spawnCli = (cwd: string, args: string[]) =>
  Effect.promise(async () => {
    const proc = Bun.spawn(["bun", SCRIPT, ...args], {
      cwd,
      env: process.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr };
  });

layer(GitExec.layer(process.env))("workspace CLI smoke", (test) => {
  test.effect("manifest", () =>
    Effect.gen(function* () {
      const { root } = yield* makeHub();
      writeFileSync(join(root, "CLAUDE.md"), "# Hand edited\n");
      expect(yield* spawnCli(root, ["manifest", "sync", "--check"])).toEqual({
        code: 1,
        stdout: "",
        stderr: "workspaces: CLAUDE.md is stale; run `just sync` to regenerate it\n",
      });
    }),
  );

  test.effect("status", () =>
    Effect.gen(function* () {
      const { root } = yield* makeHub();
      expect(yield* spawnCli(root, ["status"])).toEqual({
        code: 0,
        stdout: "✓ app: main [clean] stacks: (no bound stacks)\n",
        stderr: "",
      });
    }),
  );

  test.effect("stacks", () =>
    Effect.gen(function* () {
      const { root } = yield* makeHub();
      expect(yield* spawnCli(root, ["stacks", "--json"])).toEqual({
        code: 0,
        stdout: "[]\n",
        stderr: "",
      });
    }),
  );

  test.effect("member-dir", () =>
    Effect.gen(function* () {
      const { root, app } = yield* makeHub();
      expect(yield* spawnCli(root, ["member-dir", "--member", "app"])).toEqual({
        code: 0,
        stdout: `${app}\n`,
        stderr: "",
      });
    }),
  );

  test.effect("context", () =>
    Effect.gen(function* () {
      const { root } = yield* makeHub();
      rmSync(join(root, "docs", "constitution.md"));
      expect(yield* spawnCli(root, ["context"])).toEqual({
        code: 1,
        stdout: `✗ 1. constitution: ${join(root, "docs", "constitution.md")} ${DASH} Invariant principles\n`,
        stderr: "workspaces: 1 context layer path(s) missing: docs/constitution.md\n",
      });
    }),
  );

  test.effect("audit", () =>
    Effect.gen(function* () {
      const { root } = yield* makeHub();
      rmSync(join(root, "JOURNAL.md"));
      expect(yield* spawnCli(root, ["audit"])).toEqual({
        code: 1,
        stdout:
          "✗ [journal-missing] JOURNAL.md is missing; the deviation journal is a required workspace artifact\n",
        stderr: "",
      });
    }),
  );

  test.effect("journal", () =>
    Effect.gen(function* () {
      const { root } = yield* makeHub();
      expect(
        yield* spawnCli(root, ["journal", "add", "--category", "scope", "--title", "Smoke"]),
      ).toEqual({ code: 0, stdout: "✓ journaled scope: Smoke\n", stderr: "" });
    }),
  );

  test.effect("compact", () =>
    Effect.gen(function* () {
      const { root } = yield* makeHub();
      expect(yield* spawnCli(root, ["compact", "archive"])).toEqual({
        code: 1,
        stdout: "",
        stderr: "workspaces: docs/adr/ does not exist; nothing to compact\n",
      });
    }),
  );

  test.effect("usage errors", () =>
    Effect.gen(function* () {
      const { root } = yield* makeHub();
      expect(yield* spawnCli(root, ["status", "--bogus"])).toEqual({
        code: 1,
        stdout: "",
        stderr: "error: unknown option '--bogus'\n",
      });
    }),
  );
});
