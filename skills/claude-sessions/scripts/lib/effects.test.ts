import { it } from "@effect/vitest";
import { afterEach, describe, expect, vi } from "vitest";
import { Database } from "bun:sqlite";
import type { Fetch } from "@typesafe-ai/sdk";
import { ConfigProvider, Effect, Result } from "effect";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./db.ts";
import { syncEffect } from "./ingest.ts";
import { GitProbe } from "./project-identity.ts";
import { SessionIOError } from "./io.ts";
import { readJsonlEffect } from "./jsonl.ts";
import { judgeRowsEffect } from "./judge/client.ts";
import { readJudgeFile } from "./judge/state.ts";
import { buildDocumentWithJudge, renderDocumentWithJudge } from "./output.ts";

const roots: string[] = [];
function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "sessions-effect-"));
  roots.push(root);
  return root;
}

function envProvider(dbPath: string) {
  return ConfigProvider.fromEnv({ env: { CLAUDE_SESSIONS_DB: dbPath } });
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("composed session I/O", () => {
  it("preserves the public Promise-based definition and output helpers", async () => {
    const definition = {
      questions: { relevant: { type: "noul" as const } },
      state_fields: ["value"],
    };
    expect(await readJudgeFile(JSON.stringify(definition))).toEqual(definition);
    const db = openDb(":memory:");
    try {
      const rows = [{ value: "fixture" }];
      const expected = { command: "fixture", count: 1, rows };
      expect(JSON.stringify(await buildDocumentWithJudge("fixture", rows, {}, db, []))).toBe(
        JSON.stringify(expected),
      );
      expect(JSON.parse(await renderDocumentWithJudge("fixture", rows, {}, db, []))).toEqual(
        expected,
      );
    } finally {
      db.close();
    }
  });

  it.effect("defers JSONL reads and acquires a fresh reader on each run", () =>
    Effect.gen(function* () {
      const path = join(fixture(), "session.jsonl");
      const program = readJsonlEffect(path);
      writeFileSync(path, '{"value":"first"}\n');
      const first = yield* program;
      expect(first.lines.map((line) => line.value)).toEqual([{ value: "first" }]);
      writeFileSync(path, '{"value":"second"}\n');
      const second = yield* program;
      expect(second.lines.map((line) => line.value)).toEqual([{ value: "second" }]);
    }),
  );

  it.effect("cancels and releases the reader after a typed read failure", () =>
    Effect.gen(function* () {
      const failure = new Error("fixture read failed");
      const reader = {
        read: vi.fn(async () => {
          throw failure;
        }),
        cancel: vi.fn(async () => undefined),
        releaseLock: vi.fn(() => undefined),
      };
      vi.spyOn(Bun, "file").mockImplementation(
        () =>
          ({
            stream: () => ({ getReader: () => reader }),
          }) as unknown as ReturnType<typeof Bun.file>,
      );
      const result = yield* Effect.result(readJsonlEffect("fixture.jsonl"));
      expect(Result.isFailure(result)).toBe(true);
      if (!Result.isFailure(result)) throw new Error("Expected read failure");
      expect(result.failure instanceof SessionIOError).toBe(true);
      expect(result.failure.cause).toBe(failure);
      expect(reader.cancel).toHaveBeenCalledTimes(1);
      expect(reader.releaseLock).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect("closes an owned index when corpus discovery fails", () =>
    Effect.gen(function* () {
      const root = fixture();
      const close = vi.spyOn(Database.prototype, "close");
      const result = yield* Effect.result(syncEffect({ root: join(root, "missing") })).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, envProvider(join(root, "index.db"))),
        Effect.provide(GitProbe.layer(process.env)),
      );
      expect(Result.isFailure(result)).toBe(true);
      expect(close).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect("leaves a borrowed index open after the same failure", () =>
    Effect.gen(function* () {
      const db = openDb(":memory:");
      const close = vi.spyOn(db, "close");
      const result = yield* Effect.result(
        syncEffect({ root: join(fixture(), "missing"), db }),
      ).pipe(Effect.provide(GitProbe.layer(process.env)));
      expect(Result.isFailure(result)).toBe(true);
      expect(close).toHaveBeenCalledTimes(0);
      expect(db.query("SELECT 1 AS usable").get()).toEqual({ usable: 1 });
      close.mockRestore();
      db.close();
    }),
  );

  it.live("bounds requests, propagates cancellation and closes the owned cache", () =>
    Effect.gen(function* () {
      const dbPath = join(fixture(), "judgments.db");
      const close = vi.spyOn(Database.prototype, "close");
      const signals: AbortSignal[] = [];
      const fetch: Fetch = async (_input, init) => {
        const signal = init?.signal;
        if (signal === undefined || signal === null)
          throw new Error("Expected request abort signal");
        signals.push(signal);
        return new Promise<Response>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => reject(new DOMException("Canceled", "AbortError")),
            {
              once: true,
            },
          );
        });
      };
      const rows = Array.from({ length: 12 }, (_, index) => ({
        kind: "interrupt",
        user_text_after: `fixture ${index}`,
      }));
      const result = yield* Effect.result(
        judgeRowsEffect(rows, "steering", {
          apiKey: "fixture-key",
          fetch,
          diagnostic: () => undefined,
        }).pipe(
          Effect.timeout(100),
          Effect.provideService(ConfigProvider.ConfigProvider, envProvider(dbPath)),
        ),
      );
      expect(Result.isFailure(result)).toBe(true);
      expect(signals.length).toBe(8);
      expect(signals.map((signal) => signal.aborted)).toEqual(
        Array.from({ length: 8 }, () => true),
      );
      expect(close).toHaveBeenCalledTimes(1);
    }),
  );
});
