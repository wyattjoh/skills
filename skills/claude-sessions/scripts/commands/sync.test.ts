import { it } from "@effect/vitest";
import { Effect } from "effect";
import { describe, expect } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInProcess } from "../test-support.ts";
import { command } from "./sync.ts";

describe("sync command", () => {
  it("exposes a stable command-module shape", () => {
    expect(command.name).toBe("sync");
    expect(typeof command.description).toBe("string");
    expect(Array.isArray(command.options)).toBe(true);
    expect(typeof command.runEffect).toBe("function");
  });

  it("declares the documented options", () => {
    const names = command.options.map((o) => o.name).toSorted();
    expect(names).toEqual(["projects", "quiet", "redact", "root", "table", "vacuum"]);
  });

  it.effect("prints a JSON summary to stdout for a small fixture corpus", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "sync-cmd-test-")));
      const dbDir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "sync-cmd-db-")));
      const dbPath = join(dbDir, "index.db");

      const projectPath = join(root, "-Users-test-myapp");
      yield* Effect.promise(() => mkdir(projectPath, { recursive: true }));
      yield* Effect.promise(() =>
        writeFile(
          join(projectPath, "s1.jsonl"),
          JSON.stringify({
            type: "user",
            uuid: "u1",
            timestamp: "2026-01-01T00:00:00.000Z",
            sessionId: "s1",
            cwd: "/Users/test/myapp",
            version: "2.1.0",
            message: { role: "user", content: "hello" },
          }) + "\n",
        ),
      );

      const result = yield* runInProcess(command.runEffect(["--root", root, "--quiet"]), {
        CLAUDE_SESSIONS_DB: dbPath,
      }).pipe(
        Effect.ensuring(
          Effect.promise(() =>
            Promise.all([
              rm(root, { recursive: true, force: true }),
              rm(dbDir, { recursive: true, force: true }),
            ]),
          ),
        ),
      );

      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      const document = JSON.parse(result.stdout);
      expect(document.command).toBe("sync");
      expect(document.count).toBe(1);
      expect(document.rows[0]).toMatchObject({
        scanned: 1,
        added: 1,
        updated: 0,
        removed: 0,
        unchanged: 0,
        malformed_lines: 0,
      });
      expect(typeof document.rows[0].elapsed_ms).toBe("number");
    }),
  );
});
