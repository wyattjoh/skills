import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { existsSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { emptyBacklog } from "./lib/backlog-store/ops.ts";
import { cli } from "./lib/cli-fixture.ts";
import {
  asFileAddresses,
  cliEnv,
  cliState,
  COORDINATOR,
  eachBackend,
  FINDING_DETAIL,
  readState,
  removeAfterAll,
  tempDir,
  writeState,
} from "./lib/fixture.ts";
import { FAKE_CORE } from "./lib/proc.ts";
import { keys } from "./lib/state-store.ts";

const made = removeAfterAll();

eachBackend("coordinate CLI stop", () => {
  it.effect("stops coordination, clears queued launches, and reopens orphaned work", () =>
    Effect.gen(function* () {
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
      const run = (args: string[]) => cli(args, env);

      expect((yield* run(["item", "add", "queued work", "--domain", "app"])).exit).toBe(0);
      expect(
        (yield* run(["item", "update", "i1", "--status", "building", "--domain", "app"])).exit,
      ).toBe(0);
      expect((yield* run(["item", "add", "active work", "--domain", "app"])).exit).toBe(0);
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

      const stopped = yield* run(["stop"]);
      expect(stopped.exit).toBe(0);
      expect(stopped.stdout).toContain("removed queued launch for i1 on fake-core");
      expect(stopped.stdout).toContain("reset i1 [building] to [open]");
      expect(stopped.stdout).toContain(
        "left delegates running, now unwatched: fix-b (t2, working)",
      );
      expect(stopped.stdout).toContain("released app coordinator lease");
      expect(readState(state, keys.backlog("app")).items[0].status).toBe("open");
      expect(readState(state, keys.backlog("app")).items[1].status).toBe("delegated");
      expect(Object.hasOwn(readState(state, keys.backlog("app")), "lease")).toBe(false);
      expect(readState(state, keys.queue("app")).entries).toEqual([]);
      const calls = readFileSync(join(state, "bin", "calls.log"), "utf8").split("\n");
      expect(calls.filter((call) => call === "kill t2").length).toBe(0);
    }),
  );
});

eachBackend("coordinate CLI spawn", () => {
  const watcherLive = {
    "coordinate.watch-domain=tasks": [{ address: "t-w", state: "live", parent: "t-watch" }],
  };
  const MANAGER = { "fleet.role": "coordinator", "fleet.domain": "manager" };

  it.effect("passes the domain and flags through and prints the started and ready lines", () =>
    Effect.gen(function* () {
      const state = tempDir("coordinate-spawn-cli-");
      made.push(state);
      const cwd = join(state, "work");
      mkdirSync(cwd);
      const result = yield* cli(
        [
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
        cliEnv(state, MANAGER, undefined, {}, watcherLive),
      );
      const stdout = asFileAddresses(result.stdout, state);
      const session = /session (\S+)\n/.exec(stdout)?.[1] ?? "";
      const document = join(state, "backlogs", "tasks.json");
      expect({ exit: result.exit, stdout, stderr: result.stderr }).toEqual({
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
    }),
  );

  it.effect("prints the same fields as JSON with --json", () =>
    Effect.gen(function* () {
      const state = tempDir("coordinate-spawn-cli-json-");
      made.push(state);
      const result = yield* cli(
        ["spawn", "tasks", "--cwd", state, "--harness", "claude", "--json"],
        cliEnv(state, MANAGER, undefined, {}, watcherLive),
      );
      const printed = JSON.parse(asFileAddresses(result.stdout, state)) as Record<string, unknown>;
      expect({ exit: result.exit, stderr: result.stderr }).toEqual({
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
    }),
  );

  it.effect("refuses with exit 1 from a plain shell, launching nothing", () =>
    Effect.gen(function* () {
      const state = tempDir("coordinate-spawn-cli-shell-");
      made.push(state);
      const env = cliEnv(state, MANAGER);
      delete env.HC_TERMINAL_ID;
      const result = yield* cli(["spawn", "tasks", "--cwd", state, "--harness", "claude"], env);
      expect({ exit: result.exit, stderr: result.stderr }).toEqual({
        exit: 1,
        stderr:
          "refused: spawn runs from a coordinator terminal, and HC_TERMINAL_ID is unset: this is not a Herdr terminal\n",
      });
      expect(existsSync(join(state, "bin", "calls.log"))).toBe(false);
    }),
  );

  it.effect(
    "exits 1 with the last state when the new terminal ends before its watcher is armed",
    () =>
      Effect.gen(function* () {
        const state = tempDir("coordinate-spawn-cli-gone-");
        made.push(state);
        const result = yield* cli(
          ["spawn", "tasks", "--cwd", state, "--harness", "claude"],
          cliEnv(state, MANAGER, undefined, {
            "t-watch": { address: "t-watch", state: "exited" },
          }),
        );
        const stdout = asFileAddresses(result.stdout, state);
        const session = /session (\S+)\n/.exec(stdout)?.[1] ?? "";
        expect({ exit: result.exit, stdout, stderr: result.stderr }).toEqual({
          exit: 1,
          stdout: `created backlog ${join(state, "backlogs", "tasks.json")}\nowned: added ${state}\nstarted coordinator tasks-coordinator for tasks (t-watch) in its own space sp9, claude session ${session}\nnot ready: tasks-coordinator (t-watch) is gone, it ended before arming its watcher\n`,
          stderr: "",
        });
      }),
  );
});

eachBackend("coordinate CLI item start", () => {
  it.effect(
    "records a start request from outside a terminal, refuses closed and delegate callers, and keeps a pending one",
    () =>
      Effect.gen(function* () {
        const state = tempDir("coordinate-item-start-");
        made.push(state);
        const inside = cliEnv(state, COORDINATOR);
        const outside = { ...inside };
        delete outside.HC_TERMINAL_ID;
        const run = (args: string[], env: Record<string, string> = outside) =>
          Effect.map(cli(args, env), (done) => [done.exit, done.stdout, done.stderr] as const);
        const stored = () =>
          readState(state, keys.backlog("app")).items.map(
            (item: { id: string; startRequested?: { at: string } }) => [
              item.id,
              item.startRequested,
            ],
          );
        expect((yield* run(["start", "app"], inside))[0]).toBe(0);
        expect((yield* run(["item", "add", "fix parser", "--domain", "app"], inside))[0]).toBe(0);
        expect((yield* run(["item", "add", "drop me", "--domain", "app"], inside))[0]).toBe(0);
        expect(
          (yield* run([
            "item",
            "close",
            "i2",
            "--outcome",
            "not needed",
            "--dismissed",
            "--domain",
            "app",
          ]))[0],
        ).toBe(0);

        expect(yield* run(["item", "start", "i1"])).toEqual([
          1,
          "",
          "refused: a backlog change from outside a Herdr terminal names its domain: pass --domain\n",
        ]);
        const first = yield* run(["item", "start", "--domain", "app", "--", "i1"]);
        const [[, request]] = stored();
        expect(request.at).toMatch(/^\d{4}-\d\d-\d\dT/);
        expect(first).toEqual([0, `start requested for i1 at ${request.at}: fix parser\n`, ""]);
        expect(yield* run(["item", "start", "--domain", "app", "--", "i1"])).toEqual([
          0,
          `start already requested for i1 at ${request.at}: fix parser\n`,
          "",
        ]);
        expect(yield* run(["item", "start", "--domain", "app", "--", "i2"])).toEqual([
          1,
          "",
          "refused: i2 is dismissed, so there is nothing to start\n",
        ]);
        const delegate = cliEnv(state, { "fleet.domain": "app" });
        expect((yield* run(["item", "start", "--domain", "app", "--", "i1"], delegate))[0]).toBe(1);
        expect(stored()).toEqual([
          ["i1", request],
          ["i2", undefined],
        ]);
        expect(
          (yield* run(["backlog", "show", "--domain", "app"], inside))[1]
            .split("\n")
            .filter((line: string) => line.includes("start requested")),
        ).toEqual([`  - start requested ${request.at}, not yet acted on`]);

        expect(
          (yield* run(["item", "update", "--domain", "app", "--status", "parked", "--", "i1"]))[0],
        ).toBe(0);
        expect(stored()).toEqual([
          ["i1", undefined],
          ["i2", undefined],
        ]);

        const noted = yield* run([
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
          {
            markdown: "From the user, with Start:\n\n- also cover logout",
            at: item.startRequested.at,
          },
        ]);
        expect(
          yield* run(["item", "start", "--domain", "app", "--note-md=again", "--", "i1"]),
        ).toEqual([
          1,
          "",
          `refused: start already requested for i1 at ${item.startRequested.at}, so the note was not recorded\n`,
        ]);
      }),
  );
});

describe("coordinate watch delivery", () => {
  it.effect(
    "requires explicit domain and owner flags instead of inferring them from the child terminal",
    () =>
      Effect.gen(function* () {
        const state = tempDir("coordinate-watch-cli-");
        made.push(state);
        const env = cliEnv(state, COORDINATOR);
        const run = (args: string[]) => cli(args, env);

        expect((yield* run(["watch", "--deliver"])).exit).toBe(1);
        expect((yield* run(["watch", "--deliver", "--domain", "app"])).stderr).toBe(
          "refused: watch --deliver requires explicit --domain <domain> and --owner <coordinator address>\n",
        );
        expect((yield* run(["watch", "--deliver", "--owner", "t1"])).stderr).toBe(
          "refused: watch --deliver requires explicit --domain <domain> and --owner <coordinator address>\n",
        );
        expect((yield* run(["watch", "--domain", "app", "--role", "boss"])).stderr).toBe(
          "refused: --role must be one of coordinator, manager, not boss\n",
        );
      }),
  );
});

eachBackend("coordinate status --resume", (backend) => {
  it.effect("does not arm a watcher before validating that the domain has a backlog", () =>
    Effect.gen(function* () {
      const state = tempDir("coordinate-status-resume-");
      made.push(state);
      const env = cliEnv(state, COORDINATOR);
      const result = yield* cli(["status", "--resume", "--domain", "app"], env);

      expect(result.exit).toBe(1);
      expect(result.stdout).toBe("");
      expect(asFileAddresses(result.stderr, state)).toBe(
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
    }),
  );
});

// Each call runs from its own folder, removed before the command starts: the test cd's into it,
// removes it, runs the command in this process and cd's back. PWD names the folder, as a shell's would.
const fromRemoved = (state: string, env: Record<string, string>) => {
  let calls = 0;
  return (args: string[]) => {
    const folder = join(state, `removed-${calls++}`);
    return Effect.acquireUseRelease(
      Effect.sync(() => {
        const previous = process.cwd();
        mkdirSync(folder);
        process.chdir(folder);
        rmdirSync(folder);
        return previous;
      }),
      () => cli(args, { ...env, PWD: folder }),
      (previous) => Effect.sync(() => process.chdir(previous)),
    );
  };
};

eachBackend("coordinate CLI from a removed current folder", () => {
  it.effect(
    "writes the backlog with every backlog command, resolving the domain from the label",
    () =>
      Effect.gen(function* () {
        const state = tempDir("coordinate-removed-cwd-");
        made.push(state);
        const run = fromRemoved(state, cliEnv(state, COORDINATOR));
        const start = yield* run(["start", "app"]);
        expect(start.exit).toBe(0);
        expect(start.stderr).toBe("");
        expect(readFileSync(join(state, "bin", "calls.log"), "utf8")).toContain(
          `run --bg --json --name watch-app --cwd ${join(state, "home")} `,
        );
        expect((yield* run(["item", "add", "first"])).stdout).toBe("added i1: first\n");
        expect((yield* run(["item", "update", "i1", "--decided", "kept"])).stdout).toBe(
          "updated i1 [open] first\n",
        );
        expect(
          (yield* run([
            "finding",
            "add",
            "noticed",
            "--kind",
            "issue",
            "--detail-md",
            FINDING_DETAIL,
          ])).stdout,
        ).toBe("added f2: noticed\n");
        expect((yield* run(["finding", "close", "f2", "--outcome", "acted on"])).stdout).toBe(
          "acted f2: acted on\n",
        );
        expect((yield* run(["backlog", "focus", "steady"])).stdout).toBe("focus: steady\n");
        expect((yield* run(["backlog", "boundary", "add", state])).stdout).toBe(
          `owned: added ${state}\n`,
        );
        const close = yield* run(["item", "close", "i1", "--outcome", "done"]);
        expect([close.exit, close.stdout, close.stderr]).toEqual([0, "done i1: done\n", ""]);
        expect((yield* run(["status", "--resume"])).exit).toBe(0);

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
      }),
  );

  it.effect("exits 2 naming the removed folder when a relative path needs it", () =>
    Effect.gen(function* () {
      const state = tempDir("coordinate-removed-cwd-rel-");
      made.push(state);
      const env = cliEnv(state, COORDINATOR);
      const run = fromRemoved(state, env);
      expect((yield* run(["start", "app"])).exit).toBe(0);

      const boundary = yield* run(["backlog", "boundary", "add", "rel/path"]);
      expect([boundary.exit, boundary.stdout, boundary.stderr]).toEqual([
        2,
        "",
        `could not check: MissingFolder: ${join(state, "removed-1")} no longer exists, so the relative path "rel/path" cannot be resolved: cd to an existing folder or pass an absolute path\n`,
      ]);
      expect(readState(state, keys.backlog("app")).boundary.owned).toEqual([]);

      writeFileSync(env.COORDINATE_CONFIG, JSON.stringify({ state_dir: "relative-state" }));
      const relativeState = yield* run(["item", "add", "lost"]);
      expect([relativeState.exit, relativeState.stdout, relativeState.stderr]).toEqual([
        2,
        "",
        `could not check: MissingFolder: ${join(state, "removed-2")} no longer exists, so the relative path "relative-state" cannot be resolved: cd to an existing folder or pass an absolute path\n`,
      ]);
    }),
  );
});
