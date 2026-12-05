import { afterAll, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { seedDocument } from "./backlog-doc.ts";
import { resolveConfig } from "./config.ts";
import { cliEnv, cliState, eachBackend, readState, runWith, tempDir } from "./fixture.ts";
import { keys } from "./state-store.ts";
import { start } from "./lifecycle.ts";
import { fakeProc, ok } from "./proc.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const NOW = "2026-11-30T10:00:00.000Z";
const COORDINATOR = { "fleet.role": "coordinator", "fleet.domain": "app" };

const started = async () => {
  const state = tempDir();
  dirs.push(state);
  cliState(state);
  const config = await Effect.runPromise(
    resolveConfig({ backlog_dir: join(state, "md"), state_dir: state }, "/c"),
  );
  await runWith(
    start(config, "app", { HC_TERMINAL_ID: "t9" }, Date.parse(NOW)),
    fakeProc((argv) => {
      if (argv[1] === "ls") return ok('{"terminals":[]}');
      if (argv[1] === "get")
        return ok(JSON.stringify({ address: "t9", state: "live", labels: COORDINATOR }));
      if (argv[1] === "run") return ok('{"address":"t-watch"}');
      return ok("{}");
    }).layer,
  );
  await runWith(seedDocument(config, "app", { owned: state, titles: ["Decision"], now: NOW }));
  const env = cliEnv(state, COORDINATOR);
  const script = join(import.meta.dirname, "..", "coordinate.ts");
  const run = (...args: string[]) => {
    const result = Bun.spawnSync(["bun", script, ...args, "--domain", "app"], {
      env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    });
    return [result.exitCode, result.stdout.toString(), result.stderr.toString()] as const;
  };
  return { state, run };
};

eachBackend("coordinate stale answer protection", () => {
  it("refuses an answer bound to an older question without clearing the current ask", async () => {
    const { state, run } = await started();
    expect(
      run(
        "item",
        "update",
        "i1",
        "--ask-md",
        "Original question?",
        "--context-md",
        "Original context",
        "--status",
        "waiting-user",
      )[0],
    ).toBe(0);
    const displayedAsk = readState(state, keys.backlog("app")).items[0].ask;
    expect(
      run(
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
      )[0],
    ).toBe(0);
    expect(
      run(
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
  }, 120_000);

  it("accepts a matching full ask snapshot and preserves unguarded CLI behavior", async () => {
    const { state, run } = await started();
    expect(
      run("item", "update", "i1", "--ask-md", "Question?", "--status", "waiting-user")[0],
    ).toBe(0);
    const displayedAsk = readState(state, keys.backlog("app")).items[0].ask;
    expect(
      run(
        "item",
        "update",
        "i1",
        "--answer",
        "yes",
        "--expected-ask",
        JSON.stringify(displayedAsk),
      )[0],
    ).toBe(0);
    let item = readState(state, keys.backlog("app")).items[0];
    expect(item.ask).toBeNull();
    expect(item.answered).toHaveLength(1);

    expect(
      run("item", "update", "i1", "--ask-md", "Another question?", "--status", "waiting-user")[0],
    ).toBe(0);
    expect(run("item", "update", "i1", "--answer", "yes")[0]).toBe(0);
    item = readState(state, keys.backlog("app")).items[0];
    expect(item.ask).toBeNull();
    expect(item.answered).toHaveLength(2);
  }, 120_000);
});
