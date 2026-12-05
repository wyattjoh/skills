import { expect, it } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  cliEnv,
  COORDINATOR,
  coordinateCli as cli,
  eachBackend,
  readState,
  removeAfterAll,
  tempDir,
  type CliResult as Result,
} from "./lib/fixture.ts";
import { keys } from "./lib/state-store.ts";

const made = removeAfterAll();

eachBackend("coordinate CLI waiting indicator refresh", () => {
  it("refreshes after item update, answer, and close with the current count", () => {
    const state = tempDir("coordinate-indicator-cli-");
    made.push(state);
    const terminals = {
      t9: {
        address: "t9",
        state: "live",
        labels: {
          ...COORDINATOR,
          "coordinate.indicator.waiting": '{"text":"waiting","count":3,"color":"purple"}',
        },
      },
    };
    const env = cliEnv(state, COORDINATOR, undefined, terminals, {
      "fleet.domain=app": [{ address: "t9", state: "live" }],
    });
    const { HC_TERMINAL_ID: _unset, ...outside } = env;
    const run = (args: string[], childEnv: Record<string, string> = outside): Result => {
      const result = Bun.spawnSync(["bun", cli, ...args], {
        env: childEnv,
        stdout: "pipe",
        stderr: "pipe",
        timeout: 10_000,
      });
      return {
        args,
        exit: result.exitCode ?? 1,
        stdout: result.stdout.toString(),
        stderr: result.stderr.toString(),
      };
    };
    const started = Bun.spawnSync(["bun", cli, "start", "app"], {
      env: { ...env, HC_TERMINAL_ID: "t9" },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    });
    expect(started.exitCode).toBe(0);
    for (let index = 1; index <= 3; index++) {
      expect(run(["item", "add", `item ${index}`, "--domain", "app"], env).exit).toBe(0);
      expect(
        run(
          [
            "item",
            "update",
            `i${index}`,
            "--status",
            "waiting-user",
            "--ask",
            `Question ${index}?`,
            "--domain",
            "app",
          ],
          env,
        ).exit,
      ).toBe(0);
    }
    writeFileSync(join(state, "bin", "calls.log"), "");

    // Moving the item to Open does not resolve its question, which the panel still lists.
    expect(run(["item", "update", "i1", "--status", "open", "--domain", "app"]).exit).toBe(0);
    expect(run(["item", "answer", "i2", "Yes", "--domain", "app"]).exit).toBe(0);
    expect(run(["item", "close", "i3", "--outcome-md", "Done", "--domain", "app"]).exit).toBe(0);
    expect(run(["item", "close", "i1", "--outcome-md", "Done", "--domain", "app"]).exit).toBe(0);

    const calls = readFileSync(join(state, "bin", "calls.log"), "utf8");
    const labelCalls = calls
      .split("\n")
      .filter((line) => line.startsWith("label t9 coordinate.indicator.waiting="));
    expect(labelCalls).toHaveLength(3);
    expect(labelCalls[0]).toContain('"count":2');
    expect(labelCalls[1]).toContain('"count":1');
    expect(labelCalls[2]).toBe("label t9 coordinate.indicator.waiting= --json");
  }, 120_000);

  it("keeps an item answer successful when updating the label fails", () => {
    const state = tempDir("coordinate-indicator-best-effort-");
    made.push(state);
    const terminals = {
      t9: { address: "t9", state: "live", labels: COORDINATOR },
    };
    const env = cliEnv(state, COORDINATOR, undefined, terminals, {
      "fleet.domain=app": [{ address: "t9", state: "live" }],
    });
    const { HC_TERMINAL_ID: _unset, ...outside } = env;
    const run = (args: string[], childEnv: Record<string, string> = outside): Result => {
      const result = Bun.spawnSync(["bun", cli, ...args], {
        env: childEnv,
        stdout: "pipe",
        stderr: "pipe",
        timeout: 10_000,
      });
      return {
        args,
        exit: result.exitCode ?? 1,
        stdout: result.stdout.toString(),
        stderr: result.stderr.toString(),
      };
    };
    const started = Bun.spawnSync(["bun", cli, "start", "app"], {
      env: { ...env, HC_TERMINAL_ID: "t9" },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    });
    expect(started.exitCode).toBe(0);
    expect(run(["item", "add", "asked", "--domain", "app"], env).exit).toBe(0);
    expect(
      run(
        [
          "item",
          "update",
          "i1",
          "--status",
          "waiting-user",
          "--ask",
          "Question?",
          "--domain",
          "app",
        ],
        env,
      ).exit,
    ).toBe(0);
    const hcPath = join(state, "bin", "hc");
    const hcScript = readFileSync(hcPath, "utf8").replace(
      "  run) printf",
      [
        '  label) printf \'{"error":{"kind":"failed","message":"label failed"}}\' >&2; exit 1 ;;',
        "  run) printf",
      ].join("\n"),
    );
    writeFileSync(hcPath, hcScript);
    expect(run(["item", "answer", "i1", "Yes", "--domain", "app"]).exit).toBe(0);
    expect(readState(state, keys.backlog("app")).items[0].answered[0].answer).toBe("Yes");
  }, 120_000);
});

eachBackend("coordinate CLI asks", () => {
  it("records multiple item and finding asks while printing complete question prompts", () => {
    const state = tempDir("coordinate-ask-cli-");
    made.push(state);
    const env = cliEnv(state, COORDINATOR);
    const run = (args: string[]): Result => {
      const result = Bun.spawnSync(["bun", cli, ...args], {
        env,
        stdout: "pipe",
        stderr: "pipe",
        timeout: 10_000,
      });
      return {
        args,
        exit: result.exitCode ?? 1,
        stdout: result.stdout.toString(),
        stderr: result.stderr.toString(),
      };
    };
    expect(run(["start", "app"]).exit).toBe(0);
    expect(run(["item", "add", "choose a store", "--domain", "app"]).exit).toBe(0);
    const first = run([
      "ask",
      "--kind",
      "item",
      "i1",
      "--question",
      "Which store?",
      "--context-md",
      "Need a local database",
      "--option-md",
      "SQLite :: embedded",
      "--option-md",
      "Postgres :: hosted",
      "--rec",
      "SQLite",
      "--why-md",
      "it avoids another service",
      "--domain",
      "app",
    ]);
    expect(first.exit).toBe(0);
    expect(first.stdout).toContain("Open ask a1 on i1:");
    expect(first.stdout).toContain("Question: Which store?");
    expect(first.stdout).toContain("Context: Need a local database");
    expect(first.stdout).toContain("- SQLite: embedded");
    expect(first.stdout).toContain("Recommended: SQLite, it avoids another service");

    const second = run([
      "ask",
      "--kind",
      "item",
      "i1",
      "--question",
      "Should backups be automatic?",
      "--domain",
      "app",
    ]);
    expect(second.exit).toBe(0);
    expect(second.stdout).toContain("Open ask a2 on i1:");
    expect(
      run(["ask-check", "--question", "Which store?", "--question", "Should backups be automatic?"])
        .exit,
    ).toBe(0);
    const unmatched = run(["ask-check", "--question", "Can we proceed?"]);
    expect(unmatched.exit).toBe(1);
    expect(unmatched.stderr).toContain("refused: no open ask matches");
    expect(
      run([
        "finding",
        "add",
        "review backup policy",
        "--kind",
        "issue",
        "--detail-md",
        "**What**: needs a decision\n\n**Where**: release checklist\n\n**Why it matters**: deployment may miss backups\n\n**Suggested fix**: decide the release requirement",
        "--domain",
        "app",
      ]).exit,
    ).toBe(0);
    const findingAsk = run([
      "ask",
      "--kind",
      "finding",
      "f2",
      "--question",
      "Should this finding block release?",
      "--option-md",
      "Yes",
      "--option-md",
      "No",
      "--rec",
      "No",
      "--domain",
      "app",
    ]);
    expect(findingAsk.exit).toBe(0);
    expect(findingAsk.stdout).toContain("Open ask a3 on f2:");
    const rendered = run(["backlog", "show", "--domain", "app"]).stdout;
    expect(rendered).toContain("  - ask a1: Which store?");
    expect(rendered).toContain("  - ask a2: Should backups be automatic?");
    expect(rendered).toContain("  - ask a3: Should this finding block release?");
    const askedBacklog = JSON.parse(
      run(["backlog", "show", "--json", "--domain", "app"]).stdout,
    ) as { findings: { asks?: unknown[] }[] };
    const firstFindingAsk = askedBacklog.findings[0]?.asks?.[0];
    if (firstFindingAsk === undefined) throw new Error("finding ask should be recorded");
    const expectedAsk = JSON.stringify(firstFindingAsk);
    const answered = run([
      "finding",
      "answer",
      "f2",
      "--ask-id",
      "a3",
      "--expected-ask",
      expectedAsk,
      "--answer",
      "Drop",
      "--domain",
      "app",
    ]);
    expect(answered.exit).toBe(0);
    expect(answered.stdout).toContain("answered a3 on f2: Drop");
    const backlog = JSON.parse(run(["backlog", "show", "--json", "--domain", "app"]).stdout) as {
      items: { asks?: { id: string }[]; ask: unknown; status: string }[];
      findings: { asks?: { id: string }[]; answered?: { id: string; answer?: string }[] }[];
    };
    expect(backlog.items[0]).toMatchObject({
      asks: [{ id: "a1" }, { id: "a2" }],
      status: "waiting-user",
    });
    expect(backlog.findings[0]?.asks).toEqual([]);
    expect(backlog.findings[0]?.answered).toMatchObject([{ id: "a3", answer: "Drop" }]);
  }, 120_000);
});

eachBackend("coordinate Discuss answers", () => {
  it("keeps the ask open through both answer commands and clears discussion on revision or answer", () => {
    const state = tempDir("coordinate-discuss-");
    made.push(state);
    const env = cliEnv(state, COORDINATOR);
    const run = (args: string[]): Result => {
      const done = Bun.spawnSync(["bun", cli, ...args], {
        env,
        stdout: "pipe",
        stderr: "pipe",
        timeout: 10_000,
      });
      return {
        args,
        exit: done.exitCode,
        stdout: done.stdout.toString(),
        stderr: done.stderr.toString(),
      };
    };

    expect(run(["start", "app"]).exit).toBe(0);
    expect(run(["item", "add", "pick a store", "--domain", "app"]).exit).toBe(0);
    expect(
      run([
        "item",
        "update",
        "i1",
        "--status",
        "waiting-user",
        "--ask",
        "Which store?",
        "--option",
        "A",
        "--option",
        "B",
        "--domain",
        "app",
      ]).exit,
    ).toBe(0);

    expect(
      run(["item", "answer", "--domain", "app", "i1", "Discuss: compare migrations"]).exit,
    ).toBe(0);
    const backlog = () => readState(state, keys.backlog("app"));
    const discussedByAnswer = backlog().items[0];
    expect(discussedByAnswer.status).toBe("waiting-user");
    expect(discussedByAnswer.ask.discuss.note).toBe("compare migrations");
    expect(discussedByAnswer.ask.discuss.at).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(discussedByAnswer.answered).toEqual([]);

    expect(
      run([
        "item",
        "update",
        "i1",
        "--status",
        "waiting-user",
        "--ask",
        "Revised question?",
        "--option",
        "C",
        "--domain",
        "app",
      ]).exit,
    ).toBe(0);
    expect(backlog().items[0].ask.discuss).toBe(null);

    expect(run(["item", "update", "i1", "--answer", "Discuss", "--domain", "app"]).exit).toBe(0);
    const discussedByUpdate = backlog().items[0];
    expect(discussedByUpdate.status).toBe("waiting-user");
    expect(discussedByUpdate.ask.discuss.note).toBe("");
    expect(discussedByUpdate.answered).toEqual([]);

    expect(run(["item", "answer", "--domain", "app", "i1", "C"]).exit).toBe(0);
    const answered = backlog().items[0];
    expect(answered.ask).toBe(null);
    expect(answered.answered[0]).toMatchObject({ discuss: null, answer: "C" });
  }, 240_000);
});
