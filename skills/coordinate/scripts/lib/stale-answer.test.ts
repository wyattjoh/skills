import { afterAll, expect, it } from "@effect/vitest";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { seedDocument } from "./backlog-doc.ts";
import { cli } from "./cli-fixture.ts";
import { resolveConfig } from "./config.ts";
import { cliEnv, cliState, eachBackend, readState, tempDir, withProc, inEnv } from "./fixture.ts";
import { keys } from "./state-store.ts";
import { start } from "./lifecycle.ts";
import { fakeProc, ok } from "./proc.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const NOW = "2026-11-30T10:00:00.000Z";
const COORDINATOR = { "fleet.role": "coordinator", "fleet.domain": "app" };

const started = () =>
  Effect.gen(function* () {
    const state = tempDir();
    dirs.push(state);
    cliState(state);
    const config = yield* resolveConfig({ backlog_dir: join(state, "md"), state_dir: state }, "/c");
    yield* withProc(
      inEnv(start(config, "app", Date.parse(NOW)), { HC_TERMINAL_ID: "t9" }),
      fakeProc((argv) => {
        if (argv[1] === "ls") return ok('{"terminals":[]}');
        if (argv[1] === "get")
          return ok(JSON.stringify({ address: "t9", state: "live", labels: COORDINATOR }));
        if (argv[1] === "run") return ok('{"address":"t-watch"}');
        return ok("{}");
      }).layer,
    );
    yield* withProc(seedDocument(config, "app", { owned: state, titles: ["Decision"], now: NOW }));
    const env = cliEnv(state, COORDINATOR);
    const run = (...args: string[]) =>
      Effect.map(
        cli([...args, "--domain", "app"], env),
        (result) => [result.exit, result.stdout, result.stderr] as const,
      );
    return { state, run };
  });

eachBackend("coordinate stale answer protection", () => {
  it.effect("refuses an answer bound to an older question without clearing the current ask", () =>
    Effect.gen(function* () {
      const { state, run } = yield* started();
      expect(
        (yield* run(
          "item",
          "update",
          "i1",
          "--ask-md",
          "Original question?",
          "--context-md",
          "Original context",
          "--status",
          "waiting-user",
        ))[0],
      ).toBe(0);
      const displayedAsk = readState(state, keys.backlog("app")).items[0].ask;
      expect(
        (yield* run(
          "item",
          "update",
          "i1",
          "--ask-md",
          "Original question?",
          "--context-md",
          "Updated context",
          "--option",
          "yes",
          "--status",
          "waiting-user",
        ))[0],
      ).toBe(0);
      expect(
        yield* run(
          "item",
          "update",
          "i1",
          "--answer",
          "yes",
          "--expected-ask",
          JSON.stringify(displayedAsk),
        ),
      ).toEqual([1, "", "refused: i1's ask changed; refresh it before answering\n"]);
      const item = readState(state, keys.backlog("app")).items[0];
      expect(item.ask.questionMarkdown).toBe("Original question?");
      expect(item.ask.contextMarkdown).toBe("Updated context");
      expect(item.answered).toEqual([]);
    }),
  );

  it.effect("accepts a matching full ask snapshot and preserves unguarded CLI behavior", () =>
    Effect.gen(function* () {
      const { state, run } = yield* started();
      expect(
        (yield* run(
          "item",
          "update",
          "i1",
          "--ask-md",
          "Question?",
          "--status",
          "waiting-user",
        ))[0],
      ).toBe(0);
      const displayedAsk = readState(state, keys.backlog("app")).items[0].ask;
      expect(
        (yield* run(
          "item",
          "update",
          "i1",
          "--answer",
          "yes",
          "--expected-ask",
          JSON.stringify(displayedAsk),
        ))[0],
      ).toBe(0);
      let item = readState(state, keys.backlog("app")).items[0];
      expect(item.ask).toBeNull();
      expect(item.answered).toHaveLength(1);

      expect(
        (yield* run(
          "item",
          "update",
          "i1",
          "--ask-md",
          "Another question?",
          "--status",
          "waiting-user",
        ))[0],
      ).toBe(0);
      expect((yield* run("item", "update", "i1", "--answer", "yes"))[0]).toBe(0);
      item = readState(state, keys.backlog("app")).items[0];
      expect(item.ask).toBeNull();
      expect(item.answered).toHaveLength(2);
    }),
  );
});
