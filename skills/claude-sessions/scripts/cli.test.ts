import { it } from "@effect/vitest";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect } from "vitest";
import { runCli as runCliProgram } from "./cli.ts";
import { type CliResult, runInProcess, spawnCli } from "./test-support.ts";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { routeGlobalFlags } from "./cli.ts";
import { openDb } from "./lib/db.ts";
import { sync } from "./lib/ingest.ts";
import { buildDocument, renderOutput } from "./lib/output.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, "cli.ts");
const FIXTURES_ROOT = join(HERE, "testdata", "corpus");

let seededDbDir: string;
let seededDbPath: string;
let homeDir: string;

function runCli(args: string[], env: Record<string, string> = {}): Effect.Effect<CliResult> {
  return runInProcess(runCliProgram(args), {
    HOME: homeDir,
    CLAUDE_SESSIONS_DB: seededDbPath,
    ...env,
  });
}

function spawn(args: string[]): Promise<CliResult> {
  return spawnCli(CLI, args, { ...process.env, HOME: homeDir, CLAUDE_SESSIONS_DB: seededDbPath });
}

async function makeDatabase(): Promise<{ dir: string; path: string }> {
  const dir = await mkdtemp(join(process.env.TMPDIR ?? "/tmp", "claude-sessions-cli-db-"));
  const path = join(dir, "index.db");
  return { dir, path };
}

async function writeSession(root: string, project: string, session: string): Promise<void> {
  const projectDir = join(root, project);
  await mkdir(projectDir, { recursive: true });
  await writeFile(
    join(projectDir, `${session}.jsonl`),
    `${JSON.stringify({
      type: "user",
      uuid: `${session}-user`,
      timestamp: "2026-01-01T00:00:00.000Z",
      sessionId: session,
      cwd: ".",
      version: "2.1.0",
      message: { role: "user", content: "alternate corpus" },
    })}\n`,
  );
}

beforeAll(async () => {
  seededDbDir = (await makeDatabase()).dir;
  seededDbPath = join(seededDbDir, "index.db");
  homeDir = await mkdtemp(join(process.env.TMPDIR ?? "/tmp", "claude-sessions-cli-home-"));

  const db = openDb(seededDbPath);
  try {
    await sync({ root: FIXTURES_ROOT, db }, process.env);
  } finally {
    db.close();
  }
});

afterAll(async () => {
  await rm(seededDbDir, { recursive: true, force: true });
  await rm(homeDir, { recursive: true, force: true });
});

describe("cli", () => {
  it.effect("prints root help with every registered command and exits successfully", () =>
    Effect.gen(function* () {
      const result = yield* runCli(["--help"]);

      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      for (const name of [
        "sync",
        "projects",
        "sessions",
        "search",
        "messages",
        "tools",
        "errors",
        "interruptions",
        "stats",
        "sql",
        "plans",
      ]) {
        expect(result.stdout.includes(`  ${name}`)).toBe(true);
      }
    }),
  );

  it.effect("prints command-specific help without running the command", () =>
    Effect.gen(function* () {
      const result = yield* runCli(["sync", "--help"]);

      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe(
        [
          "sync: Incrementally index the conversation corpus into the sqlite index database.",
          "",
          "Usage: bun scripts/cli.ts sync [options]",
          "",
          "Options:",
          "  --root=<value>                   Corpus root (default: ~/.claude/projects)",
          "  --projects=<value> (repeatable)  Only sync exact canonical project roots or case-sensitive globs (repeatable)",
          "  --vacuum                         Run VACUUM on the index database after syncing",
          "  --quiet                          Suppress progress lines on stderr",
          "  --table                          Print a human-readable table instead of JSON",
          "  --no-redact                      Redact secrets in output (default: on; use --no-redact to disable)",
        ].join("\n") + "\n",
      );
    }),
  );

  it.effect("documents the search query or regex requirement in help", () =>
    Effect.gen(function* () {
      const result = yield* runCli(["search", "--help"]);

      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toContain(
        "Usage: bun scripts/cli.ts search <query> [options]  |  search --regex=<pattern> [options]",
      );
      expect(result.stdout).toContain("--regex=<value>");
    }),
  );

  it("preserves --no-sync after -- as a literal search query", () => {
    expect(routeGlobalFlags(["--", "--no-sync"])).toEqual({
      noSync: false,
      forwardedArgv: ["--", "--no-sync"],
    });
  });

  it("reports an unknown command with a clean error and exit code 1", async () => {
    const result = await spawn(["does-not-exist"]);

    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      'Unknown command: does-not-exist\nRun "bun scripts/cli.ts --help" to list commands.\n',
    );
  });

  it.effect("runs the projects command with a clean JSON response", () =>
    Effect.gen(function* () {
      const result = yield* runCli(["projects", "--no-sync"]);
      const document = JSON.parse(result.stdout) as {
        command: string;
        count: number;
        rows: unknown[];
      };

      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      expect(document.command).toBe("projects");
      expect(document.count).toBe(1);
      expect(document.rows).toHaveLength(1);
    }),
  );

  it("renders read-command rows in the JSON envelope", () => {
    const document = buildDocument("projects", [{ dir: "-Users-testuser-Code-sample-project" }]);

    expect(JSON.parse(renderOutput(document))).toEqual({
      command: "projects",
      count: 1,
      rows: [{ dir: "-Users-testuser-Code-sample-project" }],
    });
  });

  it.effect("strips --no-sync before forwarding arguments to the command", () =>
    Effect.gen(function* () {
      const database = yield* Effect.promise(() => makeDatabase());
      try {
        const result = yield* runCli(["sync", "--no-sync", "--root", FIXTURES_ROOT, "--quiet"], {
          CLAUDE_SESSIONS_DB: database.path,
        });
        const document = JSON.parse(result.stdout) as {
          command: string;
          rows: Array<Record<string, number>>;
        };

        expect(result.code).toBe(0);
        expect(result.stderr).toBe("");
        expect(document.command).toBe("sync");
        expect(document.rows[0]?.scanned).toBe(12);
        expect(document.rows[0]?.added).toBe(12);
        expect(document.rows[0]?.removed).toBe(0);
      } finally {
        yield* Effect.promise(() => rm(database.dir, { recursive: true, force: true }));
      }
    }),
  );

  it.effect("runs automatic sync before read commands and honors --no-sync", () =>
    Effect.gen(function* () {
      const database = yield* Effect.promise(() => makeDatabase());
      const home = yield* Effect.promise(() =>
        mkdtemp(join(process.env.TMPDIR ?? "/tmp", "claude-sessions-cli-auto-read-")),
      );
      try {
        yield* Effect.promise(() =>
          writeSession(join(home, ".claude", "projects"), "-Users-test-auto", "auto-session"),
        );
        const synced = yield* runCli(["projects"], {
          CLAUDE_SESSIONS_DB: database.path,
          HOME: home,
        });
        const skipped = yield* runCli(["projects", "--no-sync"], {
          CLAUDE_SESSIONS_DB: database.path,
          HOME: home,
        });

        expect(synced.code).toBe(0);
        expect(synced.stderr).toBe("sync: 1 added, 0 updated, 0 removed\n");
        expect(JSON.parse(synced.stdout)).toMatchObject({ command: "projects", count: 1 });
        expect(skipped.code).toBe(0);
        expect(skipped.stderr).toBe("");
        expect(JSON.parse(skipped.stdout)).toMatchObject({ command: "projects", count: 1 });
      } finally {
        yield* Effect.promise(() => rm(database.dir, { recursive: true, force: true }));
        yield* Effect.promise(() => rm(home, { recursive: true, force: true }));
      }
    }),
  );

  it.effect("does not run the automatic sync before the sync command", () =>
    Effect.gen(function* () {
      const database = yield* Effect.promise(() => makeDatabase());
      const home = yield* Effect.promise(() =>
        mkdtemp(join(process.env.TMPDIR ?? "/tmp", "claude-sessions-cli-auto-")),
      );
      try {
        yield* Effect.promise(() =>
          writeSession(join(home, ".claude", "projects"), "-Users-test-alternate", "alternate"),
        );
        const result = yield* runCli(["sync", "--root", FIXTURES_ROOT, "--quiet"], {
          CLAUDE_SESSIONS_DB: database.path,
          HOME: home,
        });
        const document = JSON.parse(result.stdout) as {
          command: string;
          rows: Array<Record<string, number>>;
        };

        expect(result.code).toBe(0);
        expect(result.stderr).toBe("");
        expect(document.command).toBe("sync");
        expect(document.rows[0]?.scanned).toBe(12);
        expect(document.rows[0]?.added).toBe(12);
        expect(document.rows[0]?.removed).toBe(0);
      } finally {
        yield* Effect.promise(() => rm(database.dir, { recursive: true, force: true }));
        yield* Effect.promise(() => rm(home, { recursive: true, force: true }));
      }
    }),
  );
});
