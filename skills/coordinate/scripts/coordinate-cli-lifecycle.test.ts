import { expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { emptyBacklog } from "./lib/backlog-store/ops.ts";
import {
  asFileAddresses,
  cliEnv,
  cliState,
  COORDINATOR,
  coordinateCli as cli,
  eachBackend,
  FINDING_DETAIL,
  readState,
  removeAfterAll,
  tempDir,
  writeState,
  type CliResult as Result,
} from "./lib/fixture.ts";
import { FAKE_CORE } from "./lib/proc.ts";
import { keys } from "./lib/state-store.ts";

const made = removeAfterAll();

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
  }, 120_000);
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
  }, 120_000);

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
  }, 120_000);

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
  }, 120_000);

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
  }, 120_000);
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
  }, 120_000);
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
  }, 120_000);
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
  }, 120_000);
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
  }, 120_000);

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
  }, 120_000);
});
