import { resolveProjectIdentity } from "../lib/project-identity.ts";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect } from "vitest";
import { runCli as runCliProgram } from "../cli.ts";
import { type CliResult, runInProcess, spawnCli } from "../test-support.ts";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { command } from "./messages.ts";
import { openDb } from "../lib/db.ts";
import { sync } from "../lib/ingest.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_IDENTITY = resolveProjectIdentity(".", process.env)!;
const CLI = join(HERE, "..", "cli.ts");
const FIXTURES_ROOT = join(HERE, "..", "testdata", "corpus");

type MessagesDocument = {
  command: string;
  count: number;
  rows: Array<Record<string, unknown>>;
};

let databaseDir: string;
let databasePath: string;
let homeDir: string;

function runCli(args: string[], dbPath = databasePath): Effect.Effect<CliResult> {
  return runInProcess(runCliProgram(args), { HOME: homeDir, CLAUDE_SESSIONS_DB: dbPath });
}

function spawn(args: string[]): Promise<CliResult> {
  return spawnCli(CLI, args, { ...process.env, HOME: homeDir, CLAUDE_SESSIONS_DB: databasePath });
}

async function makeDatabase(): Promise<{ dir: string; path: string }> {
  const dir = await mkdtemp(join(process.env.TMPDIR ?? "/tmp", "claude-sessions-messages-db-"));
  return { dir, path: join(dir, "index.db") };
}

function aroundRecord(sessionId: string, uuid: string, timestamp: string, text: string): string {
  return JSON.stringify({
    type: "user",
    uuid,
    timestamp,
    sessionId,
    cwd: "/tmp/around-project",
    message: { role: "user", content: text },
  });
}

function runMessages(argv: string[], dbPath = databasePath): Effect.Effect<MessagesDocument> {
  return Effect.gen(function* () {
    const result = yield* runCli(["messages", "--no-sync", ...argv], dbPath);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    return JSON.parse(result.stdout) as MessagesDocument;
  });
}

beforeAll(async () => {
  const database = await makeDatabase();
  databaseDir = database.dir;
  databasePath = database.path;
  homeDir = await mkdtemp(join(process.env.TMPDIR ?? "/tmp", "claude-sessions-messages-home-"));

  const db = openDb(databasePath);
  try {
    await sync({ root: FIXTURES_ROOT, db }, process.env);
  } finally {
    db.close();
  }
});

afterAll(async () => {
  await rm(databaseDir, { recursive: true, force: true });
  await rm(homeDir, { recursive: true, force: true });
});

describe("messages command", () => {
  it("declares the message flags used by the CLI contract", () => {
    expect(command.options.map((option) => option.name).toSorted()).toEqual([
      "around",
      "include-subagents",
      "include-thinking",
      "include-tools",
      "limit",
      "model",
      "project",
      "redact",
      "session",
      "since",
      "table",
      "until",
    ]);
  });

  it("runs as a real process", async () => {
    const result = await spawn(["messages", "--no-sync", "--session=session-string-content"]);

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toMatchObject({ command: "messages", count: 1 });
  });

  it.effect("shows a string-content user message", () =>
    Effect.gen(function* () {
      const document = yield* runMessages(["--session=session-string-content"]);

      expect(document).toEqual({
        command: "messages",
        count: 1,
        rows: [
          {
            session_id: "session-string-content",
            project_dir: "-Users-testuser-Code-sample-project",
            project_identity: PROJECT_IDENTITY,
            timestamp: "2026-07-02T22:12:36.611Z",
            uuid: "uuid-0002",
            parent_uuid: "uuid-0001",
            type: "user",
            role: "user",
            text: "Juliet grove.lima amber onyx sierra kelp amber ember inlet onyx onyx juliet",
            is_injected: false,
            is_interrupt_marker: false,
            is_sidechain: false,
            model: null,
            effort: null,
          },
        ],
      });
    }),
  );

  it.effect("returns turns in timestamp order and omits tool-only turns by default", () =>
    Effect.gen(function* () {
      const document = yield* runMessages(["--session=sample-parent-session"]);

      expect(document.rows.map((row) => row.uuid)).toEqual(["uuid-0001", "uuid-0003"]);
      expect(document.rows.map((row) => row.timestamp)).toEqual([
        "2026-02-18T11:10:44.424Z",
        "2026-02-18T11:10:46.734Z",
      ]);
    }),
  );

  it.effect("adds tool blocks when --include-tools is enabled", () =>
    Effect.gen(function* () {
      const document = yield* runMessages(["--session=sample-parent-session", "--include-tools"]);

      expect(document.rows.map((row) => row.uuid)).toEqual(["uuid-0001", "uuid-0003", "uuid-0005"]);
      expect(document.rows[2]?.text).toContain("[Tool: Delta]");
    }),
  );

  it.effect("toggles non-empty thinking blocks", () =>
    Effect.gen(function* () {
      const thinkingRoot = yield* Effect.promise(() =>
        mkdtemp(join("/tmp", "claude-sessions-thinking-root-")),
      );
      const projectPath = join(thinkingRoot, "-Users-testuser-Code-sample-project");
      const thinkingPath = join(projectPath, "session-thinking.jsonl");
      const thinkingRecord = {
        type: "assistant",
        uuid: "thinking-0001",
        timestamp: "2026-09-01T00:00:00.000Z",
        sessionId: "session-thinking",
        cwd: ".",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "private reasoning" },
            { type: "text", text: "visible answer" },
          ],
        },
      };
      yield* Effect.promise(() => mkdir(projectPath, { recursive: true }));
      yield* Effect.promise(() => writeFile(thinkingPath, `${JSON.stringify(thinkingRecord)}\n`));

      const thinkingDatabase = yield* Effect.promise(() => makeDatabase());
      const thinkingDb = openDb(thinkingDatabase.path);
      try {
        yield* Effect.promise(() => sync({ root: thinkingRoot, db: thinkingDb }, process.env));
      } finally {
        thinkingDb.close();
      }

      try {
        const withoutThinking = yield* runMessages(
          ["--session=session-thinking"],
          thinkingDatabase.path,
        );
        const withThinking = yield* runMessages(
          ["--session=session-thinking", "--include-thinking"],
          thinkingDatabase.path,
        );

        expect(withoutThinking.rows.map((row) => row.text)).toEqual(["visible answer"]);
        expect(withThinking.rows.map((row) => row.text)).toEqual([
          "[Thinking]\nprivate reasoning\n[/Thinking]\n\nvisible answer",
        ]);
      } finally {
        yield* Effect.promise(() => rm(thinkingRoot, { recursive: true, force: true }));
        yield* Effect.promise(() => rm(thinkingDatabase.dir, { recursive: true, force: true }));
      }
    }),
  );

  it.effect("marks injected turns instead of dropping them", () =>
    Effect.gen(function* () {
      const document = yield* runMessages(["--session=session-injected"]);

      expect(document.count).toBe(1);
      expect(document.rows[0]).toMatchObject({
        session_id: "session-injected",
        uuid: "uuid-0002",
        is_injected: true,
      });
    }),
  );

  it.effect("clips --around windows at the start and end of a session", () =>
    Effect.gen(function* () {
      const start = yield* runMessages(["--session=sample-parent-session", "--around=uuid-0001:2"]);
      const end = yield* runMessages(["--session=sample-parent-session", "--around=uuid-0003:2"]);

      expect(start.rows.map((row) => row.uuid)).toEqual(["uuid-0001", "uuid-0003"]);
      expect(end.rows.map((row) => row.uuid)).toEqual(["uuid-0001", "uuid-0003"]);
    }),
  );

  it.effect("scopes --around to the target session across multiple selected sessions", () =>
    Effect.gen(function* () {
      const corpusRoot = yield* Effect.promise(() =>
        mkdtemp(join(process.env.TMPDIR ?? "/tmp", "claude-sessions-around-root-")),
      );
      const projectPath = join(corpusRoot, "project");
      const database = yield* Effect.promise(() => makeDatabase());

      yield* Effect.promise(() => mkdir(projectPath, { recursive: true }));
      yield* Effect.promise(() =>
        writeFile(
          join(projectPath, "session-around-target.jsonl"),
          [
            aroundRecord(
              "session-around-target",
              "target-before",
              "2026-01-01T00:00:00.000Z",
              "target before",
            ),
            aroundRecord(
              "session-around-target",
              "target-middle",
              "2026-01-01T00:00:02.000Z",
              "target middle",
            ),
            aroundRecord(
              "session-around-target",
              "target-after",
              "2026-01-01T00:00:04.000Z",
              "target after",
            ),
          ].join("\n") + "\n",
        ),
      );
      yield* Effect.promise(() =>
        writeFile(
          join(projectPath, "session-around-other.jsonl"),
          [
            aroundRecord(
              "session-around-other",
              "other-before",
              "2026-01-01T00:00:01.000Z",
              "other before",
            ),
            aroundRecord(
              "session-around-other",
              "other-after",
              "2026-01-01T00:00:03.000Z",
              "other after",
            ),
          ].join("\n") + "\n",
        ),
      );

      const db = openDb(database.path);
      try {
        yield* Effect.promise(() => sync({ root: corpusRoot, db }, process.env));
      } finally {
        db.close();
      }

      try {
        const document = yield* runMessages(
          [
            "--session=session-around-target",
            "--session=session-around-other",
            "--around=target-middle:1",
          ],
          database.path,
        );

        expect(document.rows.map((row) => row.uuid)).toEqual([
          "target-before",
          "target-middle",
          "target-after",
        ]);
        expect(document.rows.map((row) => row.session_id)).toEqual([
          "session-around-target",
          "session-around-target",
          "session-around-target",
        ]);
      } finally {
        yield* Effect.promise(() => rm(corpusRoot, { recursive: true, force: true }));
        yield* Effect.promise(() => rm(database.dir, { recursive: true, force: true }));
      }
    }),
  );

  it.effect("selects sessions from a project and applies the row limit", () =>
    Effect.gen(function* () {
      const document = yield* runMessages([`--project=${PROJECT_IDENTITY}`, "--limit=1"]);

      expect(document.count).toBe(1);
      expect(document.rows[0]?.session_id).toBe("sample-parent-session");
    }),
  );
});
