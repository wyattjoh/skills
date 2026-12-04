import { afterAll, expect, it } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FINDING_DETAIL_SHAPE } from "./lib/backlog-store/schema.ts";
import { emptyBacklog } from "./lib/backlog-store/ops.ts";
import {
  asFileAddresses,
  cliEnv,
  cliState,
  eachBackend,
  FINDING_DETAIL,
  readState,
  stateSnapshot,
  tempDir,
  writeState,
} from "./lib/fixture.ts";
import { FAKE_CORE } from "./lib/proc.ts";
import { DEFAULT_DELEGATE_ROLES } from "./lib/harness-policy.ts";
import { keys } from "./lib/state-store.ts";

const made: string[] = [];
afterAll(() => {
  for (const path of made) rmSync(path, { recursive: true, force: true });
});

const cli = process.env.COORDINATE_CLI ?? join(import.meta.dir, "coordinate.ts");
const COORDINATOR = { "fleet.role": "coordinator", "fleet.domain": "app" };

type Result = {
  args: string[];
  exit: number;
  stdout: string;
  stderr: string;
};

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
          "coordinate.indicator.waiting": '{"text":"Waiting","count":3,"color":"purple"}',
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
  }, 30_000);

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
  }, 30_000);
});

eachBackend("coordinate CLI stop", () => {
  it("stops coordination, clears queued launches, and reopens orphaned work", () => {
    const state = tempDir("coordinate-stop-cli-");
    made.push(state);
    cliState(state);
    writeState(state, keys.backlog("app"), {
      ...emptyBacklog("app", null),
      lease: {
        machine: FAKE_CORE,
        address: "t1",
        expiry: "2026-11-30T12:03:00.000Z",
      },
    });
    const env = cliEnv(
      state,
      COORDINATOR,
      undefined,
      {
        t2: {
          address: "t2",
          name: "fix-b",
          state: "live",
          status: { state: "working" },
          labels: { "fleet.role": "delegate", "fleet.domain": "app", "fleet.session": "s2" },
        },
      },
      {
        "coordinate.watch-domain=app": [],
        "fleet.domain=app": [{ address: "t2", agent: "pi", state: "live", status: "working" }],
      },
    );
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

    expect(run(["item", "add", "queued work", "--domain", "app"]).exit).toBe(0);
    expect(run(["item", "update", "i1", "--status", "building", "--domain", "app"]).exit).toBe(0);
    expect(run(["item", "add", "active work", "--domain", "app"]).exit).toBe(0);
    const seeded = readState(state, keys.backlog("app"));
    seeded.items[1].status = "delegated";
    seeded.items[1].delegates.push({
      name: "fix-b",
      session: "s2",
      branch: null,
      worktree: null,
      brief: "",
      report: "",
    });
    writeState(state, keys.backlog("app"), seeded);
    writeState(state, keys.queue("app"), {
      version: 1,
      nextOrder: 2,
      entries: [{ item: "i1", machine: FAKE_CORE, order: 1 }],
    });

    const stopped = run(["stop"]);
    expect(stopped.exit).toBe(0);
    expect(stopped.stdout).toContain("removed queued launch for i1 on fake-core");
    expect(stopped.stdout).toContain("reset i1 [building] to [open]");
    expect(stopped.stdout).toContain("left delegates running, now unwatched: fix-b (t2, working)");
    expect(stopped.stdout).toContain("released app coordinator lease");
    expect(readState(state, keys.backlog("app")).items[0].status).toBe("open");
    expect(readState(state, keys.backlog("app")).items[1].status).toBe("delegated");
    expect(Object.hasOwn(readState(state, keys.backlog("app")), "lease")).toBe(false);
    expect(readState(state, keys.queue("app")).entries).toEqual([]);
    const calls = readFileSync(join(state, "bin", "calls.log"), "utf8").split("\n");
    expect(calls.filter((call) => call === "kill t2").length).toBe(0);
  }, 30_000);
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
  }, 30_000);
});

eachBackend("coordinate CLI answer notes", () => {
  it("accepts notes for answer and update, renders them, and preserves Discuss", () => {
    const state = tempDir("coordinate-note-cli-");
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
    expect(run(["item", "add", "choose", "--domain", "app"]).exit).toBe(0);
    expect(
      run([
        "item",
        "update",
        "i1",
        "--status",
        "waiting-user",
        "--ask",
        "Which?",
        "--context",
        "Need to choose a store",
        "--option",
        "sqlite :: embedded",
        "--option",
        "json :: already installed",
        "--rec",
        "json",
        "--why",
        "already in use",
        "--domain",
        "app",
      ]).exit,
    ).toBe(0);
    expect(run(["item", "answer", "i1", "yes", "--note", "one\ntwo", "--domain", "app"]).exit).toBe(
      0,
    );
    const compact = run(["backlog", "show", "--domain", "app"]).stdout;
    expect(compact).toMatch(/  - answered \(\d{4}-\d{2}-\d{2}\): Which\? → yes\. Note: one two/);
    const verbose = run(["backlog", "show", "--verbose", "--domain", "app"]).stdout;
    expect(verbose).toContain("  - answered ask (");
    expect(verbose).toContain("    - context: Need to choose a store");
    expect(verbose).toContain("    - json (recommended: already in use): already installed");
    expect(verbose).toContain("    - sqlite: embedded");
    expect(verbose).toContain("    - answer: yes");
    expect(verbose).toContain("    - answer note: one\ntwo");
    expect(run(["backlog", "show", "--json", "--domain", "app"]).stdout).toBe(
      run(["backlog", "show", "--json", "--verbose", "--domain", "app"]).stdout,
    );

    const compactStatus = run(["status", "--resume", "--domain", "app"]).stdout;
    expect(compactStatus).toMatch(
      /  - answered \(\d{4}-\d{2}-\d{2}\): Which\? → yes\. Note: one two/,
    );
    const verboseStatus = run(["status", "--resume", "--verbose", "--domain", "app"]).stdout;
    expect(verboseStatus).toContain("  - answered ask (");
    expect(verboseStatus).toContain("    - context: Need to choose a store");
    expect(run(["item", "update", "i1", "--ask", "Again?", "--domain", "app"]).exit).toBe(0);
    expect(
      run(["item", "update", "i1", "--answer", "Discuss", "--note", "talk more", "--domain", "app"])
        .exit,
    ).toBe(0);
    const shown = run(["backlog", "show", "--domain", "app"]).stdout;
    expect(shown).toContain("discussion requested");
    expect(shown).toContain("talk more");
  }, 30_000);
});

eachBackend("coordinate CLI Done history", () => {
  it("hides closed items from text views unless --done and keeps JSON unchanged", () => {
    const state = tempDir("coordinate-done-cli-");
    made.push(state);
    const env = cliEnv(state, COORDINATOR);
    const run = (args: string[]): string => {
      const result = Bun.spawnSync(["bun", cli, ...args], {
        env,
        stdout: "pipe",
        stderr: "pipe",
        timeout: 10_000,
      });
      expect(result.exitCode).toBe(0);
      return result.stdout.toString();
    };

    run(["start", "app"]);
    run(["item", "add", "closed task", "--domain", "app"]);
    run(["item", "close", "i1", "--outcome", "finished", "--domain", "app"]);
    const closedDate = new Date().toISOString().slice(0, 10);

    const backlog = run(["backlog", "show", "--domain", "app"]);
    expect(backlog.split("## Done\n\n")[1]).toBe(
      "1 closed items hidden (coordinate backlog show --done)\n",
    );
    const backlogWithDone = run(["backlog", "show", "--done", "--domain", "app"]);
    expect(backlogWithDone.split("## Done\n\n")[1]).toBe(
      `- i1 [done ${closedDate}] closed task: finished\n`,
    );

    const status = run(["status", "--resume", "--domain", "app"]);
    expect(status).toContain("1 closed items hidden (coordinate backlog show --done)");
    const statusWithDone = run(["status", "--resume", "--done", "--domain", "app"]);
    expect(statusWithDone).toContain(`- i1 [done ${closedDate}] closed task: finished`);

    const document = JSON.parse(run(["backlog", "show", "--json", "--done", "--domain", "app"]));
    expect(document.items[0].status).toBe("done");
  }, 30_000);
});

eachBackend("coordinate CLI harness policy", () => {
  it("accepts an omitted harness flag and refuses when legacy state has no default", () => {
    const state = tempDir("coordinate-harness-cli-");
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
    expect(run(["item", "add", "work", "--domain", "app"]).exit).toBe(0);
    const refused = run([
      "delegate",
      "fix-a",
      "--task",
      "test policy default",
      "--cwd",
      state,
      "--skill",
      "implement",
      "--domain",
      "app",
      "--item",
      "i1",
    ]);
    expect(refused.exit).toBe(1);
    expect(refused.stderr).toContain(
      "refused: no harness was selected for app: pass --harness pi|claude or configure an enabled default with coordinate harness-policy",
    );
    const calls = readFileSync(join(state, "bin", "calls.log"), "utf8").split("\n");
    expect(calls.filter((call) => call.includes("fix-a"))).toEqual([]);
  }, 30_000);
});

eachBackend("coordinate CLI delegate --skill", () => {
  it("refuses coordinate, which only spawn starts with", () => {
    const state = tempDir("coordinate-skill-cli-");
    made.push(state);
    const result = Bun.spawnSync(
      [
        "bun",
        cli,
        "delegate",
        "fix-a",
        "--task",
        "t",
        "--cwd",
        state,
        "--harness",
        "claude",
        "--skill",
        "coordinate",
        "--args",
        "tasks",
        "--domain",
        "app",
        "--item",
        "i1",
      ],
      { env: cliEnv(state, COORDINATOR), stdout: "pipe", stderr: "pipe", timeout: 10_000 },
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toBe(
      "refused: --skill coordinate starts a coordinator, which only coordinate spawn does\n",
    );
    expect(existsSync(join(state, "bin", "calls.log"))).toBe(false);
  }, 30_000);

  it("refuses a name with a leading slash or a space before any launch", () => {
    const state = tempDir("coordinate-skill-name-cli-");
    made.push(state);
    const refused = ["/pr-review", "pr review"].map((skill) => {
      const result = Bun.spawnSync(
        [
          "bun",
          cli,
          "delegate",
          "fix-a",
          "--task",
          "t",
          "--cwd",
          state,
          "--harness",
          "claude",
          "--skill",
          skill,
          "--domain",
          "app",
          "--item",
          "i1",
        ],
        { env: cliEnv(state, COORDINATOR), stdout: "pipe", stderr: "pipe", timeout: 10_000 },
      );
      return [result.exitCode, result.stderr.toString()];
    });
    expect(refused).toEqual([
      [
        1,
        'refused: --skill takes a bare skill name such as implement or pr-review, not "/pr-review" (no spaces, no leading /; the script adds the prefix)\n',
      ],
      [
        1,
        'refused: --skill takes a bare skill name such as implement or pr-review, not "pr review" (no spaces, no leading /; the script adds the prefix)\n',
      ],
    ]);
    expect(existsSync(join(state, "bin", "calls.log"))).toBe(false);
  }, 30_000);
});

eachBackend("coordinate CLI spawn", () => {
  const watcherLive = {
    "coordinate.watch-domain=tasks": [{ address: "t-w", state: "live", parent: "t-watch" }],
  };
  const MANAGER = { "fleet.role": "coordinator", "fleet.domain": "manager" };

  it("passes the domain and flags through and prints the started and ready lines", () => {
    const state = tempDir("coordinate-spawn-cli-");
    made.push(state);
    const cwd = join(state, "work");
    mkdirSync(cwd);
    const result = Bun.spawnSync(
      [
        "bun",
        cli,
        "spawn",
        "tasks",
        "--cwd",
        cwd,
        "--harness",
        "claude",
        "--model",
        "opus",
        "--effort",
        "high",
        "--item",
        "first",
        "--item",
        "second",
      ],
      {
        env: cliEnv(state, MANAGER, undefined, {}, watcherLive),
        stdout: "pipe",
        stderr: "pipe",
        timeout: 10_000,
      },
    );
    const stdout = asFileAddresses(result.stdout.toString(), state);
    const session = /session (\S+)\n/.exec(stdout)?.[1] ?? "";
    const document = join(state, "backlogs", "tasks.json");
    expect({ exit: result.exitCode, stdout, stderr: result.stderr.toString() }).toEqual({
      exit: 0,
      stdout: `created backlog ${document}\nowned: added ${cwd}\nadded i1: first\nadded i2: second\nstarted coordinator tasks-coordinator for tasks (t-watch) in its own space sp9, claude session ${session}\nready: tasks-coordinator (t-watch) armed watcher t-w\n`,
      stderr: "",
    });
    const seeded = readState(state, keys.backlog("tasks"));
    expect({
      owned: seeded.boundary.owned,
      items: seeded.items.map((item: { id: string; title: string; status: string }) => [
        item.id,
        item.title,
        item.status,
      ]),
    }).toEqual({
      owned: [cwd],
      items: [
        ["i1", "first", "open"],
        ["i2", "second", "open"],
      ],
    });
    const calls = readFileSync(join(state, "bin", "calls.log"), "utf8")
      .trim()
      .split("\n");
    const run = calls.find((line) => line.startsWith("run ")) ?? "";
    expect(run.slice(0, run.indexOf(" -- "))).toBe(
      `run --bg --json --name tasks-coordinator --cwd ${cwd} --no-parent --label herdr.space=sp9 --label herdr.tab=tab9 --label fleet.role=coordinator --label fleet.domain=tasks --label fleet.session=${session} --label fleet.harness=claude`,
    );
    expect(
      run.endsWith(
        `claude --session-id ${session} --name tasks-coordinator --model opus --effort high /coordinate tasks`,
      ),
    ).toBe(true);
    expect(readFileSync(join(state, "bin", "app-calls.log"), "utf8")).toBe(
      `do space.new {"name":"tasks","folder":"${cwd}","focus":false}\nls\ndo tab.rename {"id":"tab9","name":"Tasks · No active focus"}\n`,
    );
  }, 30_000);

  it("prints the same fields as JSON with --json", () => {
    const state = tempDir("coordinate-spawn-cli-json-");
    made.push(state);
    const result = Bun.spawnSync(
      ["bun", cli, "spawn", "tasks", "--cwd", state, "--harness", "claude", "--json"],
      {
        env: cliEnv(state, MANAGER, undefined, {}, watcherLive),
        stdout: "pipe",
        stderr: "pipe",
        timeout: 10_000,
      },
    );
    const printed = JSON.parse(asFileAddresses(result.stdout.toString(), state)) as Record<
      string,
      unknown
    >;
    expect({ exit: result.exitCode, stderr: result.stderr.toString() }).toEqual({
      exit: 0,
      stderr: "",
    });
    expect(printed).toEqual({
      name: "tasks-coordinator",
      domain: "tasks",
      terminal: "t-watch",
      space: "sp9",
      harness: "claude",
      session: printed.session,
      backlog: {
        path: join(state, "backlogs", "tasks.json"),
        created: true,
        owned: state,
        items: [],
        present: [],
      },
      watcher: "t-w",
      status: "ready",
      timeoutMs: 120_000,
    });
  }, 30_000);

  it("refuses with exit 1 from a plain shell, launching nothing", () => {
    const state = tempDir("coordinate-spawn-cli-shell-");
    made.push(state);
    const env = cliEnv(state, MANAGER);
    delete env.HC_TERMINAL_ID;
    const result = Bun.spawnSync(
      ["bun", cli, "spawn", "tasks", "--cwd", state, "--harness", "claude"],
      { env, stdout: "pipe", stderr: "pipe", timeout: 10_000 },
    );
    expect({ exit: result.exitCode, stderr: result.stderr.toString() }).toEqual({
      exit: 1,
      stderr:
        "refused: spawn runs from a coordinator terminal, and HC_TERMINAL_ID is unset: this is not a Herdr terminal\n",
    });
    expect(existsSync(join(state, "bin", "calls.log"))).toBe(false);
  }, 30_000);

  it("exits 1 with the last state when the new terminal ends before its watcher is armed", () => {
    const state = tempDir("coordinate-spawn-cli-gone-");
    made.push(state);
    const result = Bun.spawnSync(
      ["bun", cli, "spawn", "tasks", "--cwd", state, "--harness", "claude"],
      {
        env: cliEnv(state, MANAGER, undefined, {
          "t-watch": { address: "t-watch", state: "exited" },
        }),
        stdout: "pipe",
        stderr: "pipe",
        timeout: 10_000,
      },
    );
    const stdout = asFileAddresses(result.stdout.toString(), state);
    const session = /session (\S+)\n/.exec(stdout)?.[1] ?? "";
    expect({ exit: result.exitCode, stdout, stderr: result.stderr.toString() }).toEqual({
      exit: 1,
      stdout: `created backlog ${join(state, "backlogs", "tasks.json")}\nowned: added ${state}\nstarted coordinator tasks-coordinator for tasks (t-watch) in its own space sp9, claude session ${session}\nnot ready: tasks-coordinator (t-watch) is gone, it ended before arming its watcher\n`,
      stderr: "",
    });
  }, 30_000);
});

eachBackend("coordinate CLI parity", () => {
  it("records representative invocations across every command", () => {
    const state = tempDir("coordinate-cli-parity-");
    made.push(state);
    const other = join(state, "other");
    mkdirSync(other);
    const run = (
      args: string[],
      labels: Record<string, string> = COORDINATOR,
      terminals: Record<string, unknown> = {},
      terminalId = true,
    ): Result => {
      const env = cliEnv(state, labels, undefined, terminals);
      if (!terminalId) delete env.HC_TERMINAL_ID;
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

    const results = [
      run(["start", "app"]),
      run([
        "delegate",
        "fix-a",
        "--task",
        "check parser",
        "--role",
        "implementer",
        "--harness",
        "pi",
        "--model",
        "test/model",
        "--effort",
        "low",
        "--skill",
        "implement",
        "--args",
        "--verbose",
        "--domain",
        "app",
        "--item",
        "i1",
        "--over-budget",
        "--no-space",
      ]),
      run(["send", "gone", "--", "--text"], COORDINATOR, {
        gone: { address: "gone", name: "gone", state: "ended", labels: {} },
      }),
      run(["notify", "done, report at /tmp/report"], { "fleet.domain": "app" }),
      run(["end", "t1", "--now", "--item-status", "parked"]),
      run(["resume", "missing", "--no-space"]),
      run(["status", "--domain", "app", "--resume"]),
      run(["backlog", "show", "--domain", "app", "--json"]),
      run(["backlog", "rename", "app", "--domain", "app", "--json"]),
      run(["backlog", "boundary", "add", state, "--adjacent", "--domain", "app", "--json"]),
      run(["backlog", "boundary", "rm", state, "--adjacent", "--domain", "app", "--json"]),
      run([
        "backlog",
        "standing",
        "add",
        "ship it",
        "--at",
        "2026-11-19",
        "--domain",
        "app",
        "--json",
      ]),
      run(["backlog", "focus", "parser parity", "--domain", "app"]),
      run(["backlog", "focus", "--clear", "--domain", "app", "--json"]),
      run(["item", "add", "fix parser", "--domain", "app"]),
      run([
        "delegate",
        "fix-b",
        "--task",
        "check cwd",
        "--role",
        "implementer",
        "--harness",
        "claude",
        "--model",
        "claude-sonnet",
        "--effort",
        "low",
        "--brief",
        join(state, "brief.md"),
        "--cwd",
        join(state, "missing"),
        "--domain",
        "app",
        "--item",
        "i1",
        "--over-budget",
      ]),
      run([
        "delegate",
        "fix-c",
        "--task",
        "check repo",
        "--role",
        "implementer",
        "--harness",
        "pi",
        "--repo",
        state,
        "--base",
        "main",
        "--brief",
        join(state, "brief.md"),
        "--domain",
        "app",
        "--item",
        "i1",
      ]),
      run([
        "item",
        "update",
        "i1",
        "--status",
        "waiting-user",
        "--decided",
        "first decision",
        "--decided",
        "second decision",
        "--touch",
        state,
        "--touch",
        other,
        "--due",
        "2026-12-01",
        "--no-due",
        "--ask",
        "which provider?",
        "--context",
        "migration",
        "--option",
        "-none-",
        "--option",
        "okta",
        "--option",
        "a :: b",
        "--rec",
        "a",
        "--why",
        "approved provider",
        "--domain",
        "app",
      ]),
      run(["item", "update", "i1", "--untouch", other, "--domain", "app"]),
      run(["item", "answer", "--domain", "app", "--", "i1", "-none-"], {}, {}, false),
      run(["item", "add", "close me", "--domain", "app"]),
      run(["item", "close", "i2", "--outcome", "not needed", "--dismissed", "--domain", "app"]),
      run(["item", "attach", "i1", "t1", "--session", "session-1", "--domain", "app", "--json"]),
      run(["item", "detach", "i1", "missing", "--domain", "app", "--json"]),
      run([
        "finding",
        "add",
        "ignored option",
        "--kind",
        "issue",
        "--detail",
        "preserve this flag",
        "--path",
        state,
        "--from",
        "i1",
        "--domain",
        "app",
      ]),
      run(["finding", "close", "f3", "--outcome", "documented", "--dismissed", "--domain", "app"]),
      run([
        "watch",
        "--domain",
        "app",
        "--interval",
        "1",
        "--forge-interval",
        "2",
        "--max-minutes",
        "0",
        "--replace",
      ]),
      run([
        "sweep",
        "report",
        "--domain",
        "app",
        "--base",
        "main",
        "--base",
        "trunk",
        "--keep",
        state,
        "--keep",
        other,
        "--sizes",
      ]),
      run([
        "sweep",
        "remove",
        "--all-safe",
        "--repo",
        state,
        "--repo",
        other,
        "--base",
        "main",
        "--base",
        "trunk",
        "--domain",
        "app",
      ]),
      run([
        "sweep",
        "prune-branches",
        state,
        "unlanded",
        "another",
        "--list",
        "--base",
        "main",
        "--base",
        "trunk",
      ]),
      run(["sweep", "prune-ended"]),
    ];

    const observed = results.map(({ exit, stdout, stderr }) => ({
      exit,
      stdout: asFileAddresses(stdout, state)
        .replaceAll(state, "<state>")
        .replaceAll(/"expiry": "[^"]+"/g, '"expiry": "<time>"')
        .replaceAll("\n", "\\n"),
      stderr: asFileAddresses(stderr, state).replaceAll(state, "<state>").replaceAll("\n", "\\n"),
    }));
    expect(observed).toEqual([
      {
        exit: 0,
        stdout:
          "labelled t1: fleet.role=coordinator fleet.domain=app\\ncreated backlog <state>/backlogs/app.json\\nwatcher starting (t-watch)\\nharness policy revision 0 (<state>/delegate-harness-policy.json)\\nglobal (legacy): enabled pi, claude; default none\\ndomain app (inherit): enabled pi, claude; default none\\n\\napp: 0 live delegates, 0 ended\\n\\nsweep:\\nrun coordinate sweep report for the full worktree and branch review\\n\\nno delegate of app has been quiet for 24h\\nshort name coordinate unavailable: <state>/home/.local/bin is not on PATH; add it and run coordinate start again\\n",
        stderr: "",
      },
      {
        exit: 1,
        stdout: "",
        stderr:
          "refused: pass exactly one of --repo (new worktree), --worktree (existing linked worktree), or --cwd (a folder with no repo work)\\n",
      },
      { exit: 1, stdout: "", stderr: "refused: no live terminal gone\\n" },
      {
        exit: 0,
        stdout: "no live coordinator for app; nothing sent: done, report at /tmp/report\\n",
        stderr: "",
      },
      { exit: 1, stdout: "", stderr: "refused: t1 is a coordinator\\n" },
      {
        exit: 1,
        stdout: "",
        stderr: "refused: no ended record for missing in <state>/ended\\n",
      },
      {
        exit: 0,
        stdout:
          "app: 0 live delegates, 0 ended\\n\\n# app backlog\\n\\n## Boundary\\n\\n- Owned: (none)\\n- Adjacent: (none)\\n\\n## Policies\\n\\n(none)\\n\\n## Open\\n\\n(none)\\n\\n## Findings\\n\\n(none)\\n\\n## Done\\n\\nharness policy revision 0 (<state>/delegate-harness-policy.json)\\nglobal (legacy): enabled pi, claude; default none\\ndomain app (inherit): enabled pi, claude; default none\\n\\nwatcher starting (t-watch)\\nshort name coordinate unavailable: <state>/home/.local/bin is not on PATH; add it and run coordinate start again\\n",
        stderr: "",
      },
      {
        exit: 0,
        stdout:
          '{\\n  "schemaVersion": 1,\\n  "minimumReaderVersion": 1,\\n  "domain": "app",\\n  "focus": null,\\n  "legacy": null,\\n  "boundary": {\\n    "owned": [],\\n    "adjacent": []\\n  },\\n  "policies": [],\\n  "items": [],\\n  "findings": [],\\n  "nextId": 1,\\n  "nextPolicyId": 1,\\n  "lease": {\\n    "machine": "fake-core",\\n    "address": "t1",\\n    "expiry": "<time>"\\n  }\\n}\\n',
        stderr: "",
      },
      { exit: 1, stdout: "", stderr: "refused: app is already named app\\n" },
      {
        exit: 0,
        stdout: '{\\n  "owned": [],\\n  "adjacent": [\\n    "<state>"\\n  ]\\n}\\n',
        stderr: "",
      },
      {
        exit: 0,
        stdout: '{\\n  "owned": [],\\n  "adjacent": []\\n}\\n',
        stderr: "",
      },
      {
        exit: 0,
        stdout: '{\\n  "id": "p1",\\n  "text": "ship it",\\n  "at": "2026-11-19"\\n}\\n',
        stderr: "",
      },
      { exit: 0, stdout: "focus: parser parity\\n", stderr: "" },
      { exit: 0, stdout: '{\\n  "focus": null\\n}\\n', stderr: "" },
      { exit: 0, stdout: "added i1: fix parser\\n", stderr: "" },
      { exit: 1, stdout: "", stderr: "refused: <state>/missing does not exist\\n" },
      { exit: 1, stdout: "", stderr: "refused: <state> is not a Git checkout\\n" },
      { exit: 0, stdout: "updated i1 [waiting-user] fix parser\\n", stderr: "" },
      { exit: 0, stdout: "updated i1 [waiting-user] fix parser\\n", stderr: "" },
      { exit: 0, stdout: "updated i1 [answered] fix parser\\n", stderr: "" },
      { exit: 0, stdout: "added i2: close me\\n", stderr: "" },
      { exit: 0, stdout: "dismissed i2: not needed\\n", stderr: "" },
      { exit: 1, stdout: "", stderr: "refused: t1 is a coordinator, not a delegate\\n" },
      { exit: 1, stdout: "", stderr: "refused: i1 has no delegate missing\\n" },
      { exit: 0, stdout: "added f3: ignored option\\n", stderr: "" },
      { exit: 0, stdout: "dismissed f3: documented\\n", stderr: "" },
      {
        exit: 0,
        stdout:
          '<event id="e1" kind="answered" item="i1"><title>fix parser</title><answer>Re "which provider?": -none-</answer></event>\\n',
        stderr: "",
      },
      {
        exit: 0,
        stdout:
          "nothing to sweep: no worktrees, landed branches, stale scratch or stray processes\\n",
        stderr: "",
      },
      {
        exit: 1,
        stdout: "",
        stderr: "refused: <state> is not a Git checkout\\n",
      },
      {
        exit: 1,
        stdout: "",
        stderr: "refused: <state> is not a Git checkout\\n",
      },
      { exit: 0, stdout: "pruned 0 of 0 ended records whose folder is gone\\n", stderr: "" },
    ]);

    const helpCases: Array<[string[], string[]]> = [
      [["start"], ["domain", "refuse another live coordinator or lease holder"]],
      [["takeover"], ["domain", "acknowledged coordinator handoff"]],
      [["handoff-ack"], ["domain", "token", "--report"]],
      [["delegate"], ["name", "--task", "--harness", "--no-space"]],
      [
        ["spawn"],
        [
          "domain",
          "--cwd",
          "--harness",
          "--model",
          "--effort",
          "--item",
          "--json",
          "from a coordinator",
        ],
      ],
      [["send"], ["target", "text"]],
      [["notify"], ["text", "one line"]],
      [["end"], ["target", "--now", "--item-status", "--list-idle"]],
      [["resume"], ["name", "--space", "--no-space"]],
      [["status"], ["--domain", "--resume", "--verbose", "--json"]],
      [["verify"], ["delegate", "--ok", "--problem", "--json"]],
      [
        ["backlog", "show"],
        ["--domain", "--json", "--verbose"],
      ],
      [
        ["backlog", "rename"],
        ["new", "--domain", "--json"],
      ],
      [
        ["backlog", "boundary", "add"],
        ["path", "--adjacent", "--json"],
      ],
      [
        ["backlog", "boundary", "rm"],
        ["path", "--adjacent", "--json"],
      ],
      [["backlog"], ["policy", "boundary", "focus"]],
      [
        ["backlog", "policy", "add"],
        ["text", "--at", "--domain"],
      ],
      [
        ["backlog", "policy", "ls"],
        ["--domain", "--json"],
      ],
      [
        ["backlog", "policy", "rm"],
        ["id", "--domain", "--json"],
      ],
      [
        ["backlog", "policy", "replace"],
        ["id", "text", "--at", "--domain", "--json"],
      ],
      [
        ["backlog", "focus"],
        ["text", "--clear", "--json"],
      ],
      [
        ["item", "add"],
        ["title", "--domain", "--json"],
      ],
      [
        ["item", "update"],
        [
          "id",
          "--status",
          "--decided",
          "--untouch",
          "--no-due",
          "--answer",
          "optionally '<label> :: <detail>'",
          "recommended option label",
          "Discuss",
        ],
      ],
      [
        ["item", "answer"],
        ["id", "answer", "--domain", "--json", "Discuss"],
      ],
      [
        ["item", "close"],
        ["id", "--outcome", "--dismissed", "--json"],
      ],
      [
        ["item", "start"],
        ["id", "--domain", "--json", "start event"],
      ],
      [
        ["item", "attach"],
        ["id", "delegate", "--session", "--json"],
      ],
      [
        ["item", "detach"],
        ["id", "delegate", "--domain", "--json"],
      ],
      [
        ["finding", "add"],
        ["title", "--kind", "--detail", "--from"],
      ],
      [
        ["finding", "close"],
        ["id", "--outcome", "--dismissed", "--json"],
      ],
      [
        ["finding", "promote"],
        ["id", "--title", "--domain", "--json", "promoted to"],
      ],
      [
        ["panel", "snapshot"],
        ["--domain", "--json", "batched read-only panel snapshot"],
      ],
      [
        ["watch"],
        ["--interval", "--forge-interval", "--max-minutes", "--follow", "--replace", "--role"],
      ],
      [
        ["sweep", "report"],
        ["repos", "--base", "--keep", "--sizes"],
      ],
      [
        ["sweep", "remove"],
        ["worktrees", "--all-safe", "--repo", "--base"],
      ],
      [
        ["sweep", "prune-branches"],
        ["repo", "branches", "--list", "--base"],
      ],
      [["sweep", "prune-ended"], ["delete ended-delegate records"]],
      [
        ["state", "migrate"],
        ["--to", "herdr-doc", "files-backup", "config is not edited"],
      ],
    ];
    for (const [path, markers] of helpCases) {
      const args = [...path, "--help"];
      const result = run(args);
      expect({ args, exit: result.exit }).toEqual({ args, exit: 0 });
      const help = `${result.stdout}\n${result.stderr}`.replace(/\s+/g, " ");
      for (const marker of markers) expect(help).toContain(marker);
    }
    const backlogHelp = run(["backlog", "--help"]);
    const visibleBacklogHelp = `${backlogHelp.stdout}\n${backlogHelp.stderr}`;
    expect(backlogHelp.exit).toBe(0);
    expect(visibleBacklogHelp.match(/\bstanding\b/gi) ?? []).toEqual([]);

    const shortHelp = run(["start", "-h"]);
    expect(shortHelp.exit).toBe(0);
    expect(shortHelp.stdout).toContain("label this terminal");
  }, 60_000);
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
  }, 60_000);
});

eachBackend("coordinate watch delivery", () => {
  it("requires explicit domain and owner flags instead of inferring them from the child terminal", () => {
    const state = tempDir("coordinate-watch-cli-");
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

    expect(run(["watch", "--deliver"]).exit).toBe(1);
    expect(run(["watch", "--deliver", "--domain", "app"]).stderr).toBe(
      "refused: watch --deliver requires explicit --domain <domain> and --owner <coordinator address>\n",
    );
    expect(run(["watch", "--deliver", "--owner", "t1"]).stderr).toBe(
      "refused: watch --deliver requires explicit --domain <domain> and --owner <coordinator address>\n",
    );
    expect(run(["watch", "--domain", "app", "--role", "boss"]).stderr).toBe(
      "refused: --role must be one of coordinator, manager, not boss\n",
    );
  }, 30_000);
});

eachBackend("coordinate status --resume", (backend) => {
  it("does not arm a watcher before validating that the domain has a backlog", () => {
    const state = tempDir("coordinate-status-resume-");
    made.push(state);
    const env = cliEnv(state, COORDINATOR);
    const result = Bun.spawnSync(["bun", cli, "status", "--resume", "--domain", "app"], {
      env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    });

    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("");
    expect(asFileAddresses(result.stderr.toString(), state)).toBe(
      `refused: no backlog for app at ${join(state, "backlogs", "app.json")}; run coordinate start app\n`,
    );
    // No watcher armed: on files no hc call at all; on herdr-doc the read itself goes through hc
    // (connect, server status), but nothing runs.
    const calls = join(state, "bin", "calls.log");
    if (backend === "files") expect(existsSync(calls)).toBe(false);
    else
      expect(
        readFileSync(calls, "utf8")
          .split("\n")
          .filter((line) => line.startsWith("run ")),
      ).toEqual([]);
  }, 30_000);
});

eachBackend("coordinate CLI harness policy", () => {
  it("shows legacy state, uses revision checks, replaces domain policy, and resets to inheritance", () => {
    const state = tempDir("coordinate-harness-policy-cli-");
    made.push(state);
    const env = cliEnv(state, COORDINATOR);
    const run = (args: string[], commandEnv = env): Result => {
      const result = Bun.spawnSync(["bun", cli, ...args], {
        env: commandEnv,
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
    const localEnv = { ...env };
    delete localEnv.HC_TERMINAL_ID;
    const legacy = JSON.parse(run(["harness-policy", "show", "--json"], localEnv).stdout);
    expect(legacy.revision).toBe(0);
    const anyMachine = { enabled: "any", default: null };
    expect(legacy.global).toEqual({
      source: "legacy",
      policy: {
        enabled: ["pi", "claude"],
        default: null,
        machines: anyMachine,
        roles: DEFAULT_DELEGATE_ROLES,
      },
      reenabledBy: [],
    });
    expect(legacy.machines).toEqual({
      local: FAKE_CORE,
      others: ["fake-remote"],
      states: { "fake-remote": "connected" },
    });

    const global = run(
      [
        "harness-policy",
        "global-set",
        "--enabled",
        "pi,claude",
        "--no-default",
        "--expected-revision",
        "0",
        "--json",
      ],
      localEnv,
    );
    expect(global.exit).toBe(0);
    expect(JSON.parse(global.stdout).revision).toBe(1);

    const domain = run(
      [
        "harness-policy",
        "domain-set",
        "app",
        "--enabled",
        "claude",
        "--default",
        "claude",
        "--expected-revision",
        "1",
        "--json",
      ],
      localEnv,
    );
    expect(domain.exit).toBe(0);
    expect(JSON.parse(domain.stdout).domain).toEqual({
      name: "app",
      mode: "replace",
      override: {
        enabled: ["claude"],
        default: "claude",
        machines: anyMachine,
        roles: DEFAULT_DELEGATE_ROLES,
      },
      effective: {
        enabled: ["claude"],
        default: "claude",
        machines: anyMachine,
        roles: DEFAULT_DELEGATE_ROLES,
      },
      reenabled: [],
      reenabledMachines: [],
    });

    const stale = run(
      [
        "harness-policy",
        "global-set",
        "--enabled",
        "pi",
        "--default",
        "pi",
        "--expected-revision",
        "1",
      ],
      localEnv,
    );
    expect(stale.exit).toBe(1);
    expect(stale.stderr).toContain("refused: stale harness policy revision: expected 1, current 2");

    const reset = run(
      ["harness-policy", "domain-reset", "app", "--expected-revision", "2", "--json"],
      localEnv,
    );
    expect(reset.exit).toBe(0);
    expect(JSON.parse(reset.stdout).domain.mode).toBe("inherit");
    expect(JSON.parse(reset.stdout).revision).toBe(3);

    const machines = run(
      [
        "harness-policy",
        "global-set",
        "--machines",
        "fake-remote,local",
        "--default-machine",
        "fake-remote",
        "--expected-revision",
        "3",
        "--json",
      ],
      localEnv,
    );
    expect(machines.exit).toBe(0);
    expect(JSON.parse(machines.stdout).global.policy).toEqual({
      enabled: ["pi", "claude"],
      default: null,
      machines: { enabled: [FAKE_CORE, "fake-remote"].toSorted(), default: "fake-remote" },
      roles: DEFAULT_DELEGATE_ROLES,
    });

    const roles = [{ name: "implementer", models: { pi: "openai/gpt-5", claude: "opus" } }];
    const roleSet = run(
      [
        "harness-policy",
        "global-set",
        "--roles-json",
        JSON.stringify(roles),
        "--expected-revision",
        "4",
        "--json",
      ],
      localEnv,
    );
    expect(roleSet.exit).toBe(0);
    expect(JSON.parse(roleSet.stdout).global.policy.roles).toEqual(roles);

    const unknown = run(
      [
        "harness-policy",
        "global-set",
        "--machines",
        "nowhere",
        "--no-default-machine",
        "--expected-revision",
        "5",
      ],
      localEnv,
    );
    expect(unknown.exit).toBe(1);
    expect(unknown.stderr).toBe(
      `refused: unknown Herdr machine nowhere; known machines: ${[FAKE_CORE, "fake-remote"].toSorted().join(", ")}\n`,
    );

    const lonely = run(
      [
        "harness-policy",
        "global-set",
        "--default-machine",
        "fake-remote",
        "--expected-revision",
        "5",
      ],
      localEnv,
    );
    expect(lonely.exit).toBe(1);
    expect(lonely.stderr).toBe(
      "refused: --default-machine and --no-default-machine need --machines\n",
    );
  }, 30_000);
});

// Each call runs from its own folder, removed before the CLI starts: the shell cd's into it,
// removes it, then execs the CLI there. Spawning with a removed `cwd` would fail before the CLI ran.
const fromRemoved = (state: string, env: Record<string, string>) => {
  let calls = 0;
  return (args: string[]): Result => {
    const folder = join(state, `removed-${calls++}`);
    mkdirSync(folder);
    const result = Bun.spawnSync(
      [
        "sh",
        "-c",
        'cd "$1" && rmdir "$1" && shift && exec "$@"',
        "sh",
        folder,
        "bun",
        cli,
        ...args,
      ],
      { cwd: state, env, stdout: "pipe", stderr: "pipe", timeout: 10_000 },
    );
    return {
      args,
      exit: result.exitCode ?? 1,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    };
  };
};

eachBackend("coordinate CLI from a removed current folder", () => {
  it("writes the backlog with every backlog command, resolving the domain from the label", () => {
    const state = tempDir("coordinate-removed-cwd-");
    made.push(state);
    const run = fromRemoved(state, cliEnv(state, COORDINATOR));
    const start = run(["start", "app"]);
    expect(start.exit).toBe(0);
    expect(start.stderr).toBe("");
    expect(readFileSync(join(state, "bin", "calls.log"), "utf8")).toContain(
      `run --bg --json --name watch-app --cwd ${join(state, "home")} `,
    );
    expect(run(["item", "add", "first"]).stdout).toBe("added i1: first\n");
    expect(run(["item", "update", "i1", "--decided", "kept"]).stdout).toBe(
      "updated i1 [open] first\n",
    );
    expect(
      run(["finding", "add", "noticed", "--kind", "issue", "--detail-md", FINDING_DETAIL]).stdout,
    ).toBe("added f2: noticed\n");
    expect(run(["finding", "close", "f2", "--outcome", "acted on"]).stdout).toBe(
      "acted f2: acted on\n",
    );
    expect(run(["backlog", "focus", "steady"]).stdout).toBe("focus: steady\n");
    expect(run(["backlog", "boundary", "add", state]).stdout).toBe(`owned: added ${state}\n`);
    const close = run(["item", "close", "i1", "--outcome", "done"]);
    expect([close.exit, close.stdout, close.stderr]).toEqual([0, "done i1: done\n", ""]);
    expect(run(["status", "--resume"]).exit).toBe(0);

    const backlog = readState(state, keys.backlog("app"));
    expect(
      backlog.items.map((item: { id: string; status: string }) => [item.id, item.status]),
    ).toEqual([["i1", "done"]]);
    expect(
      backlog.findings.map((finding: { id: string; status: string }) => [
        finding.id,
        finding.status,
      ]),
    ).toEqual([["f2", "acted"]]);
    expect(backlog.focus).toBe("steady");
    expect(backlog.boundary.owned).toEqual([state]);
  }, 30_000);

  it("exits 2 naming the removed folder when a relative path needs it", () => {
    const state = tempDir("coordinate-removed-cwd-rel-");
    made.push(state);
    const env = cliEnv(state, COORDINATOR);
    const run = fromRemoved(state, env);
    expect(run(["start", "app"]).exit).toBe(0);

    const boundary = run(["backlog", "boundary", "add", "rel/path"]);
    expect([boundary.exit, boundary.stdout, boundary.stderr]).toEqual([
      2,
      "",
      `could not check: MissingFolder: ${join(state, "removed-1")} no longer exists, so the relative path "rel/path" cannot be resolved: cd to an existing folder or pass an absolute path\n`,
    ]);
    expect(readState(state, keys.backlog("app")).boundary.owned).toEqual([]);

    writeFileSync(env.COORDINATE_CONFIG, JSON.stringify({ state_dir: "relative-state" }));
    const relativeState = run(["item", "add", "lost"]);
    expect([relativeState.exit, relativeState.stdout, relativeState.stderr]).toEqual([
      2,
      "",
      `could not check: MissingFolder: ${join(state, "removed-2")} no longer exists, so the relative path "relative-state" cannot be resolved: cd to an existing folder or pass an absolute path\n`,
    ]);
  }, 30_000);
});

eachBackend("coordinate CLI verify verdicts and resume counts", () => {
  const ENDED = (cwd: string) => ({
    name: "fix-a",
    domain: "app",
    session: "s-1",
    program: "pi",
    cwd,
    ended_at: "2026-11-20T00:00:00.000Z",
  });
  const setup = (prefix: string) => {
    const state = tempDir(prefix);
    made.push(state);
    const worktree = join(state, "wt");
    mkdirSync(worktree);
    const run = (
      args: string[],
      terminals: Record<string, unknown> = {},
      lists: Record<string, unknown[]> = {},
    ): Result => {
      const done = Bun.spawnSync(["bun", cli, ...args], {
        env: cliEnv(state, COORDINATOR, undefined, terminals, lists),
        stdout: "pipe",
        stderr: "pipe",
        timeout: 20_000,
      });
      return {
        args,
        exit: done.exitCode,
        stdout: done.stdout.toString(),
        stderr: done.stderr.toString(),
      };
    };
    expect(run(["start", "app"]).exit).toBe(0);
    return { state, worktree, run };
  };
  const seedEnded = (state: string, record: Record<string, unknown>) =>
    writeState(state, keys.ended(String(record.session)), record);
  const readEndedFile = (state: string, session: string) => readState(state, keys.ended(session));
  const stamped = (verdict: { at: string } | null): unknown =>
    verdict === null
      ? null
      : { ...verdict, at: /^\d{4}-\d\d-\d\dT/.test(verdict.at) ? "<iso>" : verdict.at };

  it("records a problem verdict for an ended delegate in its ended record and status --json", () => {
    const { state, worktree, run } = setup("coordinate-verify-ended-");
    seedEnded(state, ENDED(worktree));

    const verified = run(["verify", "fix-a", "--problem", "crossed the push stop point"]);
    expect([verified.exit, verified.stdout, verified.stderr]).toEqual([
      0,
      "recorded problem for fix-a (session s-1): crossed the push stop point\n",
      "",
    ]);
    const record = readEndedFile(state, "s-1");
    expect([stamped(record.verdict), record.resumes]).toEqual([
      { result: "problem", reason: "crossed the push stop point", at: "<iso>" },
      0,
    ]);

    const status = run(["status", "--domain", "app", "--json"]);
    expect([status.exit, status.stderr]).toEqual([0, ""]);
    const parsed = JSON.parse(status.stdout);
    expect(parsed.domain).toBe("app");
    expect(parsed.delegates).toEqual([]);
    expect(
      parsed.ended.map(
        (entry: {
          name: string;
          session: string;
          verdict: { at: string } | null;
          resumes: number;
        }) => [entry.name, entry.session, stamped(entry.verdict), entry.resumes],
      ),
    ).toEqual([
      [
        "fix-a",
        "s-1",
        { result: "problem", reason: "crossed the push stop point", at: "<iso>" },
        0,
      ],
    ]);

    const ok = run(["verify", "fix-a", "--ok", "--json"]);
    expect(ok.exit).toBe(0);
    const okJson = JSON.parse(ok.stdout);
    expect([okJson.session, stamped(okJson.verdict), okJson.resumes]).toEqual([
      "s-1",
      { result: "ok", reason: null, at: "<iso>" },
      0,
    ]);
    expect(stamped(readEndedFile(state, "s-1").verdict)).toEqual({
      result: "ok",
      reason: null,
      at: "<iso>",
    });
  }, 60_000);

  it("refuses an unknown delegate and a verdict that is not exactly one of --ok or --problem", () => {
    const { state, worktree, run } = setup("coordinate-verify-refuse-");
    seedEnded(state, ENDED(worktree));
    const outcomes = [
      run(["verify", "nobody", "--ok"]),
      run(["verify", "fix-a"]),
      run(["verify", "fix-a", "--ok", "--problem", "both"]),
      run(["verify", "fix-a", "--problem", " "]),
    ].map(({ exit, stdout, stderr }) => [exit, stdout, stderr]);
    expect(outcomes).toEqual([
      [
        1,
        "",
        "refused: no delegate nobody: no live delegate terminal or ended record has that name\n",
      ],
      [1, "", 'refused: pass exactly one of --ok or --problem "<why>"\n'],
      [1, "", 'refused: pass exactly one of --ok or --problem "<why>"\n'],
      [1, "", 'refused: --problem needs a reason: --problem "<why>"\n'],
    ]);
    expect(existsSync(join(state, "sessions"))).toBe(false);
  }, 60_000);

  it("records a verdict for a live delegate by name and shows it in status --json", () => {
    const { run } = setup("coordinate-verify-live-");
    const live = {
      address: "t5",
      name: "fix-b",
      state: "live",
      status: { state: "idle" },
      cwd: "/nonexistent/wt",
      labels: {
        "fleet.domain": "app",
        "fleet.session": "s-2",
        "fleet.task": "fix b",
        "fleet.branch": "wyattjoh/fix-b",
      },
    };
    const terminals = { "fix-b": live, t5: live };
    const verified = run(["verify", "fix-b", "--ok"], terminals);
    expect([verified.exit, verified.stdout, verified.stderr]).toEqual([
      0,
      "recorded ok for fix-b (session s-2)\n",
      "",
    ]);
    const status = run(["status", "--domain", "app", "--json"], terminals, {
      "fleet.domain=app": [{ address: "t5", name: "fix-b", state: "live", status: "idle" }],
    });
    expect([status.exit, status.stderr]).toEqual([0, ""]);
    const parsed = JSON.parse(status.stdout);
    expect(
      parsed.delegates.map((entry: { verdict: { at: string } | null }) => ({
        ...entry,
        verdict: stamped(entry.verdict),
      })),
    ).toEqual([
      {
        name: "fix-b",
        address: "t5",
        status: "idle",
        session: "s-2",
        task: "fix b",
        cwd: "/nonexistent/wt",
        machine: null,
        branch: "wyattjoh/fix-b",
        verdict: { result: "ok", reason: null, at: "<iso>" },
        resumes: 0,
      },
    ]);
    expect(parsed.ended).toEqual([]);
  }, 60_000);

  it("counts each resume of a session across end and resume, in ended records and status", () => {
    const { state, worktree, run } = setup("coordinate-resume-count-");
    seedEnded(state, ENDED(worktree));
    const launched = {
      address: "t-watch",
      name: "fix-a",
      state: "live",
      status: { state: "idle" },
      labels: {},
    };
    const running = {
      ...launched,
      cwd: worktree,
      labels: {
        "fleet.domain": "app",
        "fleet.session": "s-1",
        "fleet.harness": "pi",
        "fleet.worktree": worktree,
      },
    };
    const resume = () => run(["resume", "fix-a", "--no-space"], { "t-watch": launched });
    const end = () => run(["end", "fix-a"], { "fix-a": running });

    const first = resume();
    expect([first.exit, first.stdout, first.stderr]).toEqual([
      0,
      'resumed fix-a in t-watch (resume 1 of session s-1)\nsend it what arrived: coordinate send fix-a "<message>"\n',
      "",
    ]);
    expect(end().exit).toBe(0);
    expect(readEndedFile(state, "s-1").resumes).toBe(1);
    expect(run(["verify", "fix-a", "--problem", "needed a second resume"]).exit).toBe(0);
    expect(resume().stdout).toBe(
      'resumed fix-a in t-watch (resume 2 of session s-1)\nsend it what arrived: coordinate send fix-a "<message>"\n',
    );
    expect(end().exit).toBe(0);
    const record = readEndedFile(state, "s-1");
    expect([record.resumes, stamped(record.verdict)]).toEqual([
      2,
      { result: "problem", reason: "needed a second resume", at: "<iso>" },
    ]);
    const parsed = JSON.parse(run(["status", "--domain", "app", "--json"]).stdout);
    expect(
      parsed.ended.map(
        (entry: { name: string; verdict: { at: string } | null; resumes: number }) => [
          entry.name,
          stamped(entry.verdict),
          entry.resumes,
        ],
      ),
    ).toEqual([["fix-a", { result: "problem", reason: "needed a second resume", at: "<iso>" }, 2]]);
    const text = run(["status", "--domain", "app"]).stdout;
    expect(text.split("\n")[1]).toBe(
      `  fix-a ended ${record.ended_at.slice(0, 10)} · no branch · problem: needed a second resume · resumed 2x · resume: coordinate resume fix-a`,
    );
  }, 60_000);

  it("names another machine beside an ended remote delegate, never this one", () => {
    const { state, worktree, run } = setup("coordinate-status-machine-");
    seedEnded(state, { ...ENDED(worktree), machine: "fake-core" });
    seedEnded(state, {
      ...ENDED("/home/someone/app/.claude/worktrees/fix-r"),
      name: "fix-r",
      session: "s-2",
      machine: "fake-remote",
    });
    const text = run(["status", "--domain", "app"]).stdout;
    expect(text.split("\n").slice(1, 3)).toEqual([
      "  fix-a ended 2026-11-20 · no branch · resume: coordinate resume fix-a",
      "  fix-r [fake-remote] ended 2026-11-20 · no branch · resume: coordinate resume fix-r",
    ]);
    const parsed = JSON.parse(run(["status", "--domain", "app", "--json"]).stdout);
    expect(
      parsed.ended.map((entry: { name: string; machine: string | null }) => [
        entry.name,
        entry.machine,
      ]),
    ).toEqual([
      ["fix-a", null],
      ["fix-r", "fake-remote"],
    ]);
  }, 60_000);
});

eachBackend("coordinate CLI finding add --source", () => {
  it("stores the source and shows it in backlog show and --json", () => {
    const state = tempDir("coordinate-finding-source-");
    made.push(state);
    const run = (args: string[]): Result => {
      const done = Bun.spawnSync(["bun", cli, ...args], {
        env: cliEnv(state, COORDINATOR),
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
    const added = run([
      "finding",
      "add",
      "brief the push stop point",
      "--kind",
      "opportunity",
      "--source",
      "retro:fix-a",
      "--detail-md",
      FINDING_DETAIL,
      "--domain",
      "app",
      "--json",
    ]);
    expect([added.exit, added.stderr]).toEqual([0, ""]);
    expect(JSON.parse(added.stdout)).toEqual({
      id: "f1",
      kind: "opportunity",
      title: "brief the push stop point",
      detail: null,
      detailMarkdown: FINDING_DETAIL,
      path: null,
      from: null,
      source: "retro:fix-a",
      createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
      status: "open",
      closedAt: null,
      outcome: null,
    });
    expect(
      run(["finding", "add", "plain", "--kind", "issue", "--detail", "text", "--domain", "app"])
        .stdout,
    ).toBe("added f2: plain\n");
    const shown = run(["backlog", "show", "--domain", "app"]);
    expect(shown.stdout.split("\n").filter((line) => line.startsWith("- f"))).toEqual([
      "- f1 [opportunity] brief the push stop point (source retro:fix-a)",
      "- f2 [issue] plain",
    ]);
    const json = JSON.parse(run(["backlog", "show", "--domain", "app", "--json"]).stdout);
    expect(
      json.findings.map((finding: { id: string; source?: string }) => [finding.id, finding.source]),
    ).toEqual([
      ["f1", "retro:fix-a"],
      ["f2", undefined],
    ]);
    const empty = run([
      "finding",
      "add",
      "blank",
      "--kind",
      "issue",
      "--source",
      " ",
      "--detail-md",
      FINDING_DETAIL,
      "--domain",
      "app",
    ]);
    expect([empty.exit, empty.stdout, empty.stderr]).toEqual([1, "", "refused: source is empty\n"]);
  }, 30_000);
});

eachBackend("coordinate CLI finding add detail", () => {
  it("refuses a finding without a detail, accepts either form, and names the shape in --help", () => {
    const state = tempDir("coordinate-finding-detail-");
    made.push(state);
    const run = (args: string[]): Result => {
      const done = Bun.spawnSync(["bun", cli, ...args], {
        env: cliEnv(state, COORDINATOR),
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
    const bare = run(["finding", "add", "bare", "--kind", "issue", "--domain", "app"]);
    expect([bare.exit, bare.stdout, bare.stderr]).toEqual([
      1,
      "",
      `refused: a finding needs a detail: pass --detail-md with ${FINDING_DETAIL_SHAPE}\n`,
    ]);
    const sectionless = run([
      "finding",
      "add",
      "bare",
      "--kind",
      "issue",
      "--detail-md",
      "no sections",
    ]);
    expect([sectionless.exit, sectionless.stdout, sectionless.stderr]).toEqual([
      1,
      "",
      "refused: a finding's detail needs the sections **What**, **Where**, **Why it matters**, **Suggested fix**; missing **What**, **Where**, **Why it matters**, **Suggested fix**\n",
    ]);
    const partial = run([
      "finding",
      "add",
      "bare",
      "--kind",
      "issue",
      "--detail-md",
      "**What** a\n**Where:** b\n**why it matters** c",
    ]);
    expect([partial.exit, partial.stderr]).toEqual([
      1,
      "refused: a finding's detail needs the sections **What**, **Where**, **Why it matters**, **Suggested fix**; missing **Suggested fix**\n",
    ]);
    const blank = run(["finding", "add", "blank", "--kind", "issue", "--detail-md", " "]);
    expect([blank.exit, blank.stderr]).toEqual([1, "refused: --detail-md is empty\n"]);
    const detail = [
      "**What** the gate hangs",
      "**Where** `bun test`",
      "**Why it matters** blocks landing",
      "**Suggested fix** add a timeout",
    ].join("\n");
    expect(run(["finding", "add", "md", "--kind", "issue", "--detail-md", detail]).stdout).toBe(
      "added f1: md\n",
    );
    expect(run(["finding", "add", "text", "--kind", "issue", "--detail", "it hangs"]).stdout).toBe(
      "added f2: text\n",
    );
    const json = JSON.parse(run(["backlog", "show", "--json"]).stdout);
    expect(
      json.findings.map((finding: { detail: string | null; detailMarkdown?: string }) => [
        finding.detail,
        finding.detailMarkdown,
      ]),
    ).toEqual([
      [null, detail],
      ["it hangs", undefined],
    ]);
    const help = run(["finding", "add", "--help"]);
    expect(help.exit).toBe(0);
    expect(`${help.stdout}\n${help.stderr}`.replace(/\s+/g, " ")).toContain(FINDING_DETAIL_SHAPE);
  }, 30_000);
});

eachBackend("coordinate CLI delegate help", () => {
  it("explains how to launch in an existing worktree", () => {
    const state = tempDir("coordinate-delegate-help-");
    made.push(state);
    const done = Bun.spawnSync(["bun", cli, "delegate", "--help"], {
      env: cliEnv(state, COORDINATOR),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    });
    expect(done.exitCode).toBe(0);
    expect(`${done.stdout.toString()}\n${done.stderr.toString()}`).toContain(
      "existing linked Git worktree to use without creating a branch",
    );
  });
});

eachBackend("coordinate CLI item start", () => {
  it("records a start request from outside a terminal, refuses closed and delegate callers, and keeps a pending one", () => {
    const state = tempDir("coordinate-item-start-");
    made.push(state);
    const inside = cliEnv(state, COORDINATOR);
    const outside = { ...inside };
    delete outside.HC_TERMINAL_ID;
    const run = (
      args: string[],
      env: Record<string, string> = outside,
    ): [number | null, string, string] => {
      const done = Bun.spawnSync(["bun", cli, ...args], {
        env,
        stdout: "pipe",
        stderr: "pipe",
        timeout: 10_000,
      });
      return [done.exitCode, done.stdout.toString(), done.stderr.toString()];
    };
    const stored = () =>
      readState(state, keys.backlog("app")).items.map(
        (item: { id: string; startRequested?: { at: string } }) => [item.id, item.startRequested],
      );
    expect(run(["start", "app"], inside)[0]).toBe(0);
    expect(run(["item", "add", "fix parser", "--domain", "app"], inside)[0]).toBe(0);
    expect(run(["item", "add", "drop me", "--domain", "app"], inside)[0]).toBe(0);
    expect(
      run(["item", "close", "i2", "--outcome", "not needed", "--dismissed", "--domain", "app"])[0],
    ).toBe(0);

    expect(run(["item", "start", "i1"])).toEqual([
      1,
      "",
      "refused: a backlog change from outside a Herdr terminal names its domain: pass --domain\n",
    ]);
    const first = run(["item", "start", "--domain", "app", "--", "i1"]);
    const [[, request]] = stored();
    expect(request.at).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(first).toEqual([0, `start requested for i1 at ${request.at}: fix parser\n`, ""]);
    expect(run(["item", "start", "--domain", "app", "--", "i1"])).toEqual([
      0,
      `start already requested for i1 at ${request.at}: fix parser\n`,
      "",
    ]);
    expect(run(["item", "start", "--domain", "app", "--", "i2"])).toEqual([
      1,
      "",
      "refused: i2 is dismissed, so there is nothing to start\n",
    ]);
    const delegate = cliEnv(state, { "fleet.domain": "app" });
    expect(run(["item", "start", "--domain", "app", "--", "i1"], delegate)[0]).toBe(1);
    expect(stored()).toEqual([
      ["i1", request],
      ["i2", undefined],
    ]);
    expect(
      run(["backlog", "show", "--domain", "app"], inside)[1]
        .split("\n")
        .filter((line: string) => line.includes("start requested")),
    ).toEqual([`  - start requested ${request.at}, not yet acted on`]);

    expect(run(["item", "update", "--domain", "app", "--status", "parked", "--", "i1"])[0]).toBe(0);
    expect(stored()).toEqual([
      ["i1", undefined],
      ["i2", undefined],
    ]);

    const noted = run([
      "item",
      "start",
      "--domain",
      "app",
      "--note-md=- also cover logout",
      "--",
      "i1",
    ]);
    const item = readState(state, keys.backlog("app")).items[0];
    expect(noted).toEqual([
      0,
      `start requested for i1 at ${item.startRequested.at} with a note: fix parser\n`,
      "",
    ]);
    expect([item.startRequested.noteMarkdown, item.decided.at(-1)]).toEqual([
      "- also cover logout",
      { markdown: "From the user, with Start:\n\n- also cover logout", at: item.startRequested.at },
    ]);
    expect(run(["item", "start", "--domain", "app", "--note-md=again", "--", "i1"])).toEqual([
      1,
      "",
      `refused: start already requested for i1 at ${item.startRequested.at}, so the note was not recorded\n`,
    ]);
  }, 30_000);
});

eachBackend("coordinate CLI read-only queue and outbox views", () => {
  it("shows capacity entries with per-machine positions and undelivered events, writing nothing", () => {
    const state = tempDir("coordinate-queue-outbox-cli-");
    made.push(state);
    const env = cliEnv(state, { "fleet.role": "coordinator" });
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
    const empty = [
      run(["queue", "show", "--domain", "app", "--json"]),
      run(["watch", "outbox", "--domain", "app", "--json"]),
      run(["queue", "show", "--domain", "app"]),
      run(["watch", "outbox", "--domain", "app"]),
    ].map((result) => [result.exit, result.stdout]);
    expect(empty).toEqual([
      [0, '{"domain":"app","entries":[]}\n'],
      [0, '{"domain":"app","events":[],"unreachable":[]}\n'],
      [0, "no items queued for capacity in app\n"],
      [0, "no undelivered watcher events in app\n"],
    ]);
    const fleetOnly = run(["panel", "snapshot", "--json"]);
    expect(fleetOnly.exit).toBe(0);
    const fleetOnlyPayload = JSON.parse(fleetOnly.stdout);
    expect(fleetOnlyPayload).toMatchObject({
      domains: [],
      attention: {
        ok: true,
        data: { counts: { asks: 0, delegates: 0, queued: 0, unreachable: 0 }, domains: [] },
      },
    });
    const snapshot = run(["panel", "snapshot", "--json", "--domain", "app"]);
    expect(snapshot.exit).toBe(0);
    const snapshotPayload = JSON.parse(snapshot.stdout);
    expect(snapshotPayload.domains).toHaveLength(1);
    expect(snapshotPayload.domains[0]).toMatchObject({
      domain: "app",
      queue: { ok: true, data: { domain: "app", entries: [] } },
      outbox: { ok: true, data: { domain: "app", events: [], unreachable: [] } },
      wiki: { ok: true, data: { domain: "app", pages: [], invalid: [] } },
    });
    expect(snapshotPayload.attention).toMatchObject({
      ok: true,
      data: { counts: expect.any(Object), domains: expect.any(Array) },
    });
    mkdirSync(join(state, "wiki"), { recursive: true });
    writeFileSync(join(state, "wiki", "app"), "not a directory");
    const partial = run(["panel", "snapshot", "--json", "--domain", "app"]);
    expect(partial.exit).toBe(0);
    const partialPayload = JSON.parse(partial.stdout);
    expect(partialPayload.domains[0]).toMatchObject({
      queue: { ok: true, data: { entries: [] } },
      outbox: { ok: true, data: { events: [] } },
      wiki: { ok: false, error: expect.stringContaining("app") },
    });
    expect(partialPayload.attention.ok).toBe(true);
    expect([existsSync(join(state, "capacity")), existsSync(join(state, "watch"))]).toEqual([
      false,
      false,
    ]);

    expect(readState(state, keys.queue("app"))).toBe(null);
    writeState(state, keys.queue("app"), {
      version: 1,
      nextOrder: 4,
      entries: [
        { item: "i3", machine: "local", order: 1 },
        { item: "i5", machine: "box", order: 2 },
        { item: "i7", machine: "local", order: 3 },
      ],
    });
    const queue = stateSnapshot(state, keys.queue("app"));
    mkdirSync(join(state, "watch"));
    const watchState = JSON.stringify({
      outbox: [
        {
          id: "4",
          kind: "settled",
          attrs: { delegate: "fix", address: "t9" },
          fields: { title: "Fix it", wiki: ["a", "b"] },
          text: "verify the report",
        },
        { id: "5", line: "an old line" },
      ],
      nextEventId: 6,
      unreachable: ["box"],
    });
    writeFileSync(join(state, "watch", "app.json"), watchState);

    expect(JSON.parse(run(["queue", "show", "--domain", "app", "--json"]).stdout)).toEqual({
      domain: "app",
      entries: [
        { item: "i3", machine: "local", order: 1, position: 1 },
        { item: "i5", machine: "box", order: 2, position: 1 },
        { item: "i7", machine: "local", order: 3, position: 2 },
      ],
    });
    expect(run(["queue", "show", "--domain", "app"]).stdout).toBe(
      [
        "i3 on local, #1 in that machine's queue",
        "i5 on box, #1 in that machine's queue",
        "i7 on local, #2 in that machine's queue",
        "",
      ].join("\n"),
    );
    expect(JSON.parse(run(["watch", "outbox", "--domain", "app", "--json"]).stdout)).toEqual({
      domain: "app",
      events: [
        {
          id: "4",
          kind: "settled",
          attrs: { delegate: "fix", address: "t9" },
          fields: { title: "Fix it", wiki: ["a", "b"] },
          text: "verify the report",
        },
        { id: "5", kind: "legacy", attrs: {}, fields: {}, text: "an old line" },
      ],
      unreachable: ["box"],
    });
    expect(run(["watch", "outbox", "--domain", "app"]).stdout).toBe(
      "e4 settled fix t9 Fix it a b: verify the report\ne5 legacy: an old line\n",
    );
    expect([
      stateSnapshot(state, keys.queue("app")),
      readFileSync(join(state, "watch", "app.json"), "utf8"),
    ]).toEqual([queue, watchState]);

    const bad = run(["queue", "show", "--domain", "../x", "--json"]);
    expect(bad.exit).toBe(1);

    // The outbox subcommand leaves the watch loop's own flags reaching its handler.
    const deliver = run(["watch", "--deliver", "--domain", "app"]);
    expect([deliver.exit, deliver.stderr]).toEqual([
      1,
      "refused: watch --deliver requires explicit --domain <domain> and --owner <coordinator address>\n",
    ]);
    delete env.HC_TERMINAL_ID;
    const arm = run(["watch", "--arm", "--domain", "app"]);
    expect([arm.exit, arm.stderr]).toEqual([
      1,
      "refused: HC_TERMINAL_ID is unset: run this in the coordinator terminal\n",
    ]);
  }, 30_000);
});
