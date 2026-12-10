import { afterAll, afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  boundaryAdd,
  checkoutAdd,
  createDocument,
  itemAdd,
  itemClose,
  readDocument,
  recordDelegate,
} from "./backlog-doc.ts";
import { resolveConfig } from "./config.ts";
import { Effect } from "effect";
import {
  g,
  gitAndFake,
  initRepo,
  processMachine,
  tempDir,
  withProc,
  failureIn,
  inEnv,
} from "./fixture.ts";
import { writeEnded } from "./fleet.ts";
import { setHarnessPolicy } from "./harness-policy.ts";
import { HerdrError } from "./herdr.ts";
import {
  delegate,
  endDelegate,
  launchInOwnSpace,
  listIdle,
  resumeDelegate,
  sendTo,
  startupScreen,
  spawn,
  type SpawnOptions,
  spawnOutput,
  start,
} from "./lifecycle.ts";
import { FAKE_CORE, fakeProc, ok, type RunOutput } from "./proc.ts";
import * as remoteSeed from "./remote-seed.ts";

const dirs: string[] = [];
const dir = () => {
  const made = tempDir();
  dirs.push(made);
  return made;
};
afterAll(() => {
  for (const made of dirs) rmSync(made, { recursive: true, force: true });
});
const config = (state: string) =>
  resolveConfig({ backlog_dir: join(state, "backlogs"), state_dir: state, quiet_hours: 1 }, "/c");

const terminal = (fields: Record<string, unknown>) =>
  JSON.stringify({ address: "t2", name: "fix-a", state: "live", labels: {}, ...fields });

const START_NOW = Date.parse("2026-11-23T12:00:00.000Z");

const messageOf = (error: unknown): string =>
  typeof error === "object" && error !== null && "message" in error
    ? String(error.message)
    : String(error);

describe("sendTo", () => {
  it.effect("refuses a terminal blocked on a dialog", () =>
    Effect.gen(function* () {
      const fake = fakeProc(() =>
        ok(terminal({ status: { state: "blocked" }, labels: { where: "app / fix a" } })),
      );
      const error = yield* failureIn(sendTo("fix-a", "hi"), fake.layer);
      expect(
        messageOf(error).startsWith(
          'fix-a is blocked on a dialog in "app / fix a"; read it with hc read t2. For a question dialog resolved by the brief, policy or item decisions, use coordinate answer-dialog; permission and folder-trust dialogs are the user\'s to answer.',
        ),
      ).toBe(true);
      expect(fake.calls.length).toBe(1);
    }),
  );

  it.effect("sends to an idle terminal by address", () =>
    Effect.gen(function* () {
      const fake = fakeProc((argv) =>
        argv[1] === "get" ? ok(terminal({ status: { state: "idle" } })) : ok("{}"),
      );
      expect(yield* withProc(sendTo("fix-a", "hi"), fake.layer)).toEqual([
        "sent to fix-a (t2, idle)",
      ]);
      expect(fake.calls[1]?.argv).toEqual(["hc", "send", "t2", "hi", "--json"]);
    }),
  );
});

describe("sendTo through the home", () => {
  // A manager on fake-remote whose shared state lives on the home, homebase.
  const remoteConfig = (stateBackend: "files" | "herdr-doc") =>
    resolveConfig(
      {
        state_dir: "/s",
        backlog_dir: "/s/md",
        ...(stateBackend === "herdr-doc"
          ? { state_backend: "herdr-doc", state_home: "homebase" }
          : {}),
      },
      "/c",
    );
  const executed = (stdout: string, code = 0): RunOutput =>
    ok(
      JSON.stringify({
        code,
        stdout: Buffer.from(stdout).toString("base64"),
        stderr: "",
        timed_out: false,
      }),
    );
  const coordinatorOn = (address: string, state: string) =>
    terminal({
      address,
      name: "coordinator",
      status: { state },
      labels: { "fleet.role": "coordinator", "fleet.domain": "ops" },
    });
  // The relayed argv: hc exec's own flags, then the program run on the home.
  const relayed = (argv: readonly string[]) =>
    argv[1] === "exec" ? [...argv.slice(0, 7), ...argv.slice(13)] : [...argv];
  const hostile = "it's $HOME `id` done\nsecond line";
  const fleet = (machines: Array<{ name: string; state: string }>, get: string, sendCode = 0) =>
    fakeProc(
      (argv) => {
        if (argv[1] === "ls") return ok(JSON.stringify({ machines, terminals: [] }));
        if (argv[1] === "exec")
          return argv[14] === "get" ? executed(get) : executed("{}", sendCode);
        if (argv[1] === "get") return ok(get);
        return ok("{}");
      },
      { core: "fake-remote" },
    );

  it.effect("relays to a coordinator on a machine this core cannot reach, through the home", () =>
    Effect.gen(function* () {
      const fake = fleet([{ name: "homebase", state: "connected" }], coordinatorOn("t4", "idle"));
      const lines = yield* withProc(
        sendTo("nigelsheldon/t4", hostile, yield* remoteConfig("herdr-doc")),
        fake.layer,
      );
      expect(lines).toEqual(["sent to coordinator (nigelsheldon/t4 through homebase, idle)"]);
      expect(fake.calls.map((call) => relayed(call.argv))).toEqual([
        ["hc", "server", "status", "--json"],
        ["hc", "ls", "--json"],
        [
          "hc",
          "exec",
          "--on",
          "homebase",
          "--json",
          "--timeout",
          "30",
          "hc",
          "get",
          "nigelsheldon/t4",
          "--json",
        ],
        [
          "hc",
          "exec",
          "--on",
          "homebase",
          "--json",
          "--timeout",
          "120",
          "hc",
          "send",
          "nigelsheldon/t4",
          hostile,
          "--json",
        ],
      ]);
    }),
  );

  it.effect("relays to a coordinator on the home by its bare address there", () =>
    Effect.gen(function* () {
      const fake = fleet([], coordinatorOn("t7", "working"));
      const lines = yield* withProc(
        sendTo("homebase/t7", "refresh focus", yield* remoteConfig("herdr-doc")),
        fake.layer,
      );
      expect(lines).toEqual(["sent to coordinator (homebase/t7 through homebase, working)"]);
      expect(fake.calls.slice(2).map((call) => relayed(call.argv))).toEqual([
        [
          "hc",
          "exec",
          "--on",
          "homebase",
          "--json",
          "--timeout",
          "30",
          "hc",
          "get",
          "t7",
          "--json",
        ],
        [
          "hc",
          "exec",
          "--on",
          "homebase",
          "--json",
          "--timeout",
          "120",
          "hc",
          "send",
          "t7",
          "refresh focus",
          "--json",
        ],
      ]);
    }),
  );

  it.effect("refuses a relayed coordinator blocked on a dialog, and sends nothing", () =>
    Effect.gen(function* () {
      const fake = fleet([], coordinatorOn("t4", "blocked"));
      const error = yield* failureIn(
        sendTo("nigelsheldon/t4", "hi", yield* remoteConfig("herdr-doc")),
        fake.layer,
      );
      expect(messageOf(error)).toBe(
        "nigelsheldon/t4 is blocked on a dialog in \"nigelsheldon/t4\"; read it with hc exec --on homebase -- sh -lc 'hc read nigelsheldon/t4'. For a question dialog resolved by the brief, policy or item decisions, use coordinate answer-dialog; permission and folder-trust dialogs are the user's to answer.",
      );
      expect(fake.calls.length).toBe(3);
    }),
  );

  it.effect("fails rather than reporting sent when the relayed send fails on the home", () =>
    Effect.gen(function* () {
      const fake = fleet([], coordinatorOn("t4", "idle"), 5);
      const error = yield* failureIn(
        sendTo("nigelsheldon/t4", "hi", yield* remoteConfig("herdr-doc")),
        fake.layer,
      );
      expect(error instanceof HerdrError).toBe(true);
    }),
  );

  it.effect("sends directly to a machine this core reaches", () =>
    Effect.gen(function* () {
      const fake = fleet(
        [{ name: "nigelsheldon", state: "connected" }],
        coordinatorOn("nigelsheldon/t4", "idle"),
      );
      yield* withProc(
        sendTo("nigelsheldon/t4", "hi", yield* remoteConfig("herdr-doc")),
        fake.layer,
      );
      expect(fake.calls.map((call) => call.argv)).toEqual([
        ["hc", "server", "status", "--json"],
        ["hc", "ls", "--json"],
        ["hc", "get", "nigelsheldon/t4", "--json"],
        ["hc", "send", "nigelsheldon/t4", "hi", "--json"],
      ]);
    }),
  );

  it.effect("never relays on the home itself or on the files backend", () =>
    Effect.gen(function* () {
      const onHome = fakeProc(
        (argv) => (argv[1] === "get" ? ok(coordinatorOn("fake-remote/t4", "idle")) : ok("{}")),
        { core: "homebase" },
      );
      yield* withProc(
        sendTo("fake-remote/t4", "hi", yield* remoteConfig("herdr-doc")),
        onHome.layer,
      );
      const files = fleet([], coordinatorOn("nigelsheldon/t4", "idle"));
      yield* withProc(sendTo("nigelsheldon/t4", "hi", yield* remoteConfig("files")), files.layer);
      expect([onHome.calls.map((call) => call.argv), files.calls.map((call) => call.argv)]).toEqual(
        [
          [
            ["hc", "server", "status", "--json"],
            ["hc", "get", "fake-remote/t4", "--json"],
            ["hc", "send", "fake-remote/t4", "hi", "--json"],
          ],
          [
            ["hc", "get", "nigelsheldon/t4", "--json"],
            ["hc", "send", "nigelsheldon/t4", "hi", "--json"],
          ],
        ],
      );
    }),
  );
});

describe("start", () => {
  it.effect("labels the terminal and creates the backlog document", () =>
    Effect.gen(function* () {
      const state = dir();
      const fake = fakeProc((argv) => {
        if (argv[1] === "ls") return ok('{"terminals":[]}');
        if (argv[1] === "get" && argv[2] === "t9")
          return ok(
            terminal({
              address: "t9",
              name: "coordinator",
              labels: { "fleet.role": "coordinator", "fleet.domain": "app" },
            }),
          );
        if (argv[1] === "run") return ok('{"address":"t10"}');
        return ok("{}");
      });
      const lines = yield* withProc(
        inEnv(start(yield* config(state), "app", START_NOW), { HC_TERMINAL_ID: "t9" }),
        fake.layer,
      );
      const path = join(state, "backlogs", "app.json");
      expect(lines).toEqual([
        "labelled t9: fleet.role=coordinator fleet.domain=app",
        `created backlog ${path}`,
        "watcher starting (t10)",
        `harness policy revision 0 (${join(state, "delegate-harness-policy.json")})`,
        "global (legacy): enabled pi, claude; default none",
        "domain app (inherit): enabled pi, claude; default none",
      ]);
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
        schemaVersion: 1,
        minimumReaderVersion: 1,
        domain: "app",
        focus: null,
        legacy: null,
        boundary: { owned: [], adjacent: [] },
        policies: [],
        items: [],
        findings: [],
        nextId: 1,
        nextPolicyId: 1,
        lease: { machine: "fake-core", address: "t9", expiry: "2026-11-23T12:03:00.000Z" },
      });
      expect(existsSync(join(state, "backlogs", "app-backlog.md"))).toBe(false);
      expect(
        fake.calls.filter((call) => call.argv[1] === "label").map((call) => call.argv),
      ).toEqual([["hc", "label", "t9", "fleet.role=coordinator", "fleet.domain=app", "--json"]]);
    }),
  );

  const leasedBy = (state: string, lease: Record<string, string>) =>
    Effect.gen(function* () {
      const cfg = yield* config(state);
      yield* createDocument(cfg, "app");
      const path = join(state, "backlogs", "app.json");
      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), lease }));
      return { cfg, path };
    });
  const startFake = () =>
    fakeProc((argv) => {
      if (argv[1] === "ls") return ok('{"terminals":[]}');
      if (argv[1] === "get" && argv[2] === "t9")
        return ok(
          terminal({
            address: "t9",
            labels: { "fleet.role": "coordinator", "fleet.domain": "app" },
          }),
        );
      if (argv[1] === "run") return ok('{"address":"t10"}');
      return ok("{}");
    });

  it.effect("refuses while another machine holds a live lease, naming it, and labels nothing", () =>
    Effect.gen(function* () {
      const state = dir();
      const { cfg, path } = yield* leasedBy(state, {
        machine: "fake-remote",
        address: "t1fn",
        expiry: "2026-11-23T12:00:00.001Z",
      });
      const fake = startFake();
      const error = yield* failureIn(
        inEnv(start(cfg, "app", START_NOW), { HC_TERMINAL_ID: "t9" }),
        fake.layer,
      );
      expect(messageOf(error)).toBe(
        "app already has a coordinator: fake-remote/t1fn holds its lease until 2026-11-23T12:00:00.001Z; go to it, or wait for that lease to expire (3 minutes after its watcher last renewed it); use coordinate takeover app for an explicit handoff",
      );
      expect(fake.calls.map((call) => call.argv)).toEqual([["hc", "server", "status", "--json"]]);
      expect(JSON.parse(readFileSync(path, "utf8")).lease).toEqual({
        machine: "fake-remote",
        address: "t1fn",
        expiry: "2026-11-23T12:00:00.001Z",
      });
    }),
  );

  const handoffFake = (holder: Record<string, unknown> | undefined) =>
    fakeProc((argv) => {
      if (argv[1] === "ls") return ok('{"terminals":[]}');
      if (argv[1] === "get" && argv[2] === "t9")
        return ok(
          terminal({
            address: "t9",
            labels: { "fleet.role": "coordinator", "fleet.domain": "app" },
          }),
        );
      if (argv[1] === "get" && argv[2] === "t3")
        return holder === undefined
          ? {
              exitCode: 1,
              stdout: "",
              stderr: JSON.stringify({ error: { kind: "not_found", message: "no terminal t3" } }),
            }
          : ok(terminal({ address: "t3", ...holder }));
      if (argv[1] === "run") return ok('{"address":"t10"}');
      return ok("{}");
    });
  const sameCore = { machine: "fake-core", address: "t3", expiry: "2026-11-23T12:02:00.000Z" };

  it.effect.each([
    { holder: "gone from Herdr", terminal: undefined },
    { holder: "exited", terminal: { state: "exited" } },
  ])("takes over a live lease on this machine whose terminal is $holder", ({ terminal: t3 }) =>
    Effect.gen(function* () {
      const state = dir();
      const { cfg, path } = yield* leasedBy(state, sameCore);
      const fake = handoffFake(t3);
      const lines = yield* withProc(
        inEnv(start(cfg, "app", START_NOW), { HC_TERMINAL_ID: "t9" }),
        fake.layer,
      );
      expect(lines[0]).toBe("labelled t9: fleet.role=coordinator fleet.domain=app");
      expect(JSON.parse(readFileSync(path, "utf8")).lease).toEqual({
        machine: "fake-core",
        address: "t9",
        expiry: "2026-11-23T12:03:00.000Z",
      });
    }),
  );

  it.effect("refuses a live lease on this machine whose terminal still runs", () =>
    Effect.gen(function* () {
      const state = dir();
      const { cfg } = yield* leasedBy(state, sameCore);
      const error = yield* failureIn(
        inEnv(start(cfg, "app", START_NOW), { HC_TERMINAL_ID: "t9" }),
        handoffFake({ state: "live" }).layer,
      );
      expect(messageOf(error)).toBe(
        "app already has a coordinator: fake-core/t3 holds its lease until 2026-11-23T12:02:00.000Z; go to it, or wait for that lease to expire (3 minutes after its watcher last renewed it); use coordinate takeover app for an explicit handoff",
      );
    }),
  );

  it.effect(
    "never asks Herdr about a holder on another machine, which stays authoritative until expiry",
    () =>
      Effect.gen(function* () {
        const state = dir();
        const { cfg } = yield* leasedBy(state, { ...sameCore, machine: "fake-remote" });
        const fake = handoffFake(undefined);
        yield* failureIn(inEnv(start(cfg, "app", START_NOW), { HC_TERMINAL_ID: "t9" }), fake.layer);
        expect(fake.calls.map((call) => call.argv)).toEqual([["hc", "server", "status", "--json"]]);
      }),
  );

  it.effect("takes over a lease its holder has not renewed for three minutes", () =>
    Effect.gen(function* () {
      const state = dir();
      const { cfg, path } = yield* leasedBy(state, {
        machine: "fake-remote",
        address: "t1fn",
        expiry: "2026-11-23T12:00:00.000Z",
      });
      const lines = yield* withProc(
        inEnv(start(cfg, "app", START_NOW), { HC_TERMINAL_ID: "t9" }),
        startFake().layer,
      );
      expect(lines[0]).toBe("labelled t9: fleet.role=coordinator fleet.domain=app");
      expect(JSON.parse(readFileSync(path, "utf8")).lease).toEqual({
        machine: "fake-core",
        address: "t9",
        expiry: "2026-11-23T12:03:00.000Z",
      });
    }),
  );

  it.effect("refuses a live labeled coordinator even when it has no lease or backlog", () =>
    Effect.gen(function* () {
      const state = dir();
      const fake = fakeProc((argv) => {
        if (argv[1] === "ls" && argv.includes("fleet.role=coordinator"))
          return ok('{"terminals":[{"address":"t3","state":"live"}]}');
        throw new Error(`unexpected command: ${argv.join(" ")}`);
      });
      const error = yield* failureIn(
        inEnv(start(yield* config(state), "app"), { HC_TERMINAL_ID: "t9" }),
        fake.layer,
      );
      expect(messageOf(error)).toBe(
        "app already has a live coordinator: t3; use coordinate takeover app for an explicit handoff",
      );
      expect(existsSync(join(state, "backlogs", "app.json"))).toBe(false);
    }),
  );
});

describe("startupScreen", () => {
  it.each([
    ["Select a theme", "Claude theme picker"],
    ["Do you trust this folder?", "folder trust prompt"],
    ["Trust this new MCP server?", "MCP server prompt"],
    ["No models available", "Pi is not logged in"],
  ])("recognizes %s", (screen, expected) => {
    expect(startupScreen(screen)).toBe(expected);
  });

  it("does not classify ordinary terminal output", () => {
    expect(startupScreen("Working on your task")).toBeUndefined();
  });
});

describe("delegate", () => {
  it.effect.each(["preflight", "capacity race", "no eligible machine"] as const)(
    "uses the normal launch checks after placement: %s",
    (scenario) =>
      Effect.gen(function* () {
        const repo = initRepo();
        dirs.push(repo);
        const cfg = { ...(yield* config(dir())), maxFleetDelegatesByMachine: { peer: 1 } };
        const machines = [{ name: "peer", state: "connected" }];
        let listings = 0;
        const fake = gitAndFake((argv) => {
          if (argv[0] === "/bin/sh") return ok("online=8\nload=load averages: 1.00 1.00 1.00\n");
          if (argv[1] === "machine") return ok(JSON.stringify({ machines }));
          if (argv[1] === "ls") {
            listings += 1;
            const full =
              scenario === "no eligible machine" || (scenario === "capacity race" && listings > 1);
            return ok(
              JSON.stringify({ machines, terminals: full ? [{ address: "peer/t9" }] : [] }),
            );
          }
          if (argv[1] === "get")
            return ok(
              terminal({
                address: argv[2],
                labels: {
                  "fleet.domain": "app",
                  "fleet.role": argv[2] === "t1" ? "coordinator" : "delegate",
                },
              }),
            );
          if (argv[1] === "exec" && argv[3] === "peer") {
            if (argv[5] === "4")
              return ok("os=Linux\nonline=8\nload=load average: 1.00, 1.00, 1.00\n");
            if (argv[5] === "30")
              return ok(scenario === "preflight" ? "missing pi\n" : "repo\nshell /bin/sh\n");
          }
          throw new Error(`unexpected call: ${argv.join(" ")}`);
        });
        yield* ownedBy(cfg, "app", [repo]);
        yield* withProc(itemAdd(cfg, "app", { title: "fix a", json: false, now: "x" }));
        yield* withProc(
          checkoutAdd(cfg, "app", {
            path: repo,
            machine: "peer",
            checkout: "/repo",
            json: false,
            outsideTerminal: false,
          }),
          fake.layer,
        );
        const saved = process.env.HC_TERMINAL_ID;
        process.env.HC_TERMINAL_ID = "t1";
        yield* Effect.gen(function* () {
          const error = yield* failureIn(
            delegate(cfg, {
              name: "fix-a",
              task: "fix a",
              repo,
              cwd: undefined,
              base: undefined,
              harness: "pi",
              model: undefined,
              role: "implementer",
              effort: undefined,
              message: { kind: "skill", skill: "implement", args: "" },
              space: true,
              domain: "app",
              item: "i1",
              overBudget: scenario === "no eligible machine",
              queueIfFull: false,
              retryQueued: false,
              machine: undefined,
              autoPlacement: true,
              requirements: ["os:linux"],
              seedCommits: ["HEAD"],
            }),
            fake.layer,
          );
          const message = messageOf(error);
          if (scenario === "preflight")
            expect(message).toBe(
              "peer lacks pi on its login PATH; setting up peer belongs to peer's own domain, so file it there",
            );
          else if (scenario === "capacity race")
            expect(message).toBe(
              "machine peer has 1 live delegates (budget 1); refusing fix-a for item i1; pass --over-budget to start anyway",
            );
          else {
            expect(message.split("\n")[0]).toBe("no eligible machine for --placement auto");
            expect(message.split("\n").at(-2)).toContain("os:linux=yes | no: at delegate budget");
            expect(message.split("\n").at(-1)).toBe("Chosen: none");
          }
          expect(
            fake.calls.filter((argv) => argv[1] === "exec").map((argv) => argv.slice(2, 6)),
          ).toEqual(
            scenario === "no eligible machine"
              ? [["--on", "peer", "--timeout", "4"]]
              : [
                  ["--on", "peer", "--timeout", "4"],
                  ["--on", "peer", "--timeout", "30"],
                ],
          );
          expect(fake.calls.filter((argv) => argv[1] === "run")).toEqual([]);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (saved === undefined) delete process.env.HC_TERMINAL_ID;
              else process.env.HC_TERMINAL_ID = saved;
            }),
          ),
        );
      }),
  );

  it.effect.each([
    ["a --base this checkout lacks", "missing"],
    ["no default branch here", undefined],
  ] as const)(
    "refuses a remote launch whose base is not a commit here, before creating anything there: %s",
    ([_scenario, base]) =>
      Effect.gen(function* () {
        const repo = initRepo();
        dirs.push(repo);
        if (base === undefined) g(repo, "branch", "-m", "main", "trunk");
        const cfg = yield* config(dir());
        const machines = [{ name: "fake-remote", state: "connected" }];
        const fake = gitAndFake((argv) => {
          if (argv[1] === "machine") return ok(JSON.stringify({ machines }));
          if (argv[1] === "ls") return ok(JSON.stringify({ machines, terminals: [] }));
          if (argv[1] === "get")
            return ok(
              terminal({
                address: argv[2],
                labels: { "fleet.domain": "app", "fleet.role": "coordinator" },
              }),
            );
          if (argv[1] === "exec" && argv[3] === "fake-remote" && argv[5] === "30")
            return ok("repo\nshell /bin/sh\n");
          if (argv[1] === "exec" && argv[3] === "fake-remote" && argv[5] === "5") return ok("8\n");
          throw new Error(`unexpected call: ${argv.join(" ")}`);
        });
        yield* ownedBy(cfg, "app", [repo]);
        yield* withProc(itemAdd(cfg, "app", { title: "fix a", json: false, now: "x" }));
        yield* withProc(
          checkoutAdd(cfg, "app", {
            path: repo,
            machine: "fake-remote",
            checkout: "/repo",
            json: false,
            outsideTerminal: false,
          }),
          fake.layer,
        );
        const saved = process.env.HC_TERMINAL_ID;
        process.env.HC_TERMINAL_ID = "t1";
        yield* Effect.gen(function* () {
          const error = yield* failureIn(
            delegate(cfg, {
              name: "fix-a",
              task: "fix a",
              repo,
              cwd: undefined,
              base,
              harness: "pi",
              model: undefined,
              role: "implementer",
              effort: undefined,
              message: { kind: "skill", skill: "implement", args: "" },
              space: true,
              domain: "app",
              item: "i1",
              overBudget: false,
              queueIfFull: false,
              retryQueued: false,
              machine: "fake-remote",
            }),
            fake.layer,
          );
          expect(messageOf(error)).toBe(
            base === undefined
              ? `cannot determine the default branch in ${repo}, so fake-remote's base cannot be checked against a local commit; create or fetch the default branch in ${repo}, or pass a --base this checkout has`
              : `missing is not a commit in ${repo}, so fake-remote's base cannot be checked against a local commit; fetch or create missing in ${repo}, or pass a --base this checkout has`,
          );
          expect(
            fake.calls.filter((argv) => argv[1] === "exec").map((argv) => argv.slice(2, 6)),
          ).toEqual([["--on", "fake-remote", "--timeout", "30"]]);
          expect(fake.calls.filter((argv) => argv[1] === "run")).toEqual([]);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (saved === undefined) delete process.env.HC_TERMINAL_ID;
              else process.env.HC_TERMINAL_ID = saved;
            }),
          ),
        );
      }),
  );

  it.effect.each(["failure", "success"] as const)(
    "seeds resolved commits after preflight before worktree creation: %s",
    (scenario) =>
      Effect.gen(function* () {
        const repo = initRepo();
        dirs.push(repo);
        const sha = g(repo, "rev-parse", "HEAD");
        const cfg = yield* config(dir());
        const machines = [{ name: "fake-remote", state: "connected" }];
        const fake = gitAndFake((argv) => {
          if (argv[1] === "machine") return ok(JSON.stringify({ machines }));
          if (argv[1] === "ls") return ok(JSON.stringify({ machines, terminals: [] }));
          if (argv[1] === "get")
            return ok(
              terminal({
                address: argv[2],
                labels: { "fleet.domain": "app", "fleet.role": "coordinator" },
              }),
            );
          if (argv[1] === "exec" && argv[5] === "30") return ok("repo\nshell /bin/sh\n");
          if (argv[1] === "exec" && argv[5] === "5") return ok("8\n");
          if (argv[1] === "exec" && argv[5] === "60") {
            expect(seed).toHaveBeenCalledTimes(1);
            return ok("exists\n");
          }
          throw new Error(`unexpected call: ${argv.join(" ")}`);
        });
        yield* ownedBy(cfg, "app", [repo]);
        yield* withProc(itemAdd(cfg, "app", { title: "fix a", json: false, now: "x" }));
        yield* withProc(
          checkoutAdd(cfg, "app", {
            path: repo,
            machine: "fake-remote",
            checkout: "/repo",
            json: false,
            outsideTerminal: false,
          }),
          fake.layer,
        );
        const seed = vi.spyOn(remoteSeed, "seedRemoteCommits").mockImplementation(() => {
          expect(fake.calls.filter((argv) => argv[1] === "exec" && argv[5] === "30").length).toBe(
            1,
          );
          return scenario === "failure"
            ? Effect.fail(new remoteSeed.RemoteSeedError({ message: "seed failed" }))
            : Effect.succeed(undefined);
        });
        try {
          const error = yield* failureIn(
            inEnv(
              delegate(cfg, {
                name: "fix-a",
                task: "fix a",
                repo,
                cwd: undefined,
                base: undefined,
                harness: "pi",
                model: undefined,
                role: "implementer",
                effort: undefined,
                message: { kind: "skill", skill: "implement", args: "" },
                space: true,
                domain: "app",
                item: "i1",
                overBudget: false,
                queueIfFull: false,
                retryQueued: false,
                machine: "fake-remote",
                seedCommits: ["HEAD", sha],
              }),
              { HC_TERMINAL_ID: "t1" },
            ),
            fake.layer,
          );
          expect(messageOf(error)).toBe(
            scenario === "failure"
              ? "seed failed"
              : "/repo/.claude/worktrees/fix-a already exists on fake-remote",
          );
          expect(seed.mock.calls).toEqual([["fake-remote", "/repo", repo, [sha]]]);
          expect(fake.calls.filter((argv) => argv[1] === "exec").map((argv) => argv[5])).toEqual(
            scenario === "failure" ? ["30", "5"] : ["30", "5", "60"],
          );
          expect(fake.calls.filter((argv) => argv[1] === "run")).toEqual([]);
        } finally {
          seed.mockRestore();
        }
      }),
  );

  it.effect("refuses a bad name before touching anything", () =>
    Effect.gen(function* () {
      const fake = fakeProc(() => ok());
      const error = yield* failureIn(
        delegate(yield* config(dir()), {
          name: "Bad Name",
          task: "t",
          repo: "/x",
          cwd: undefined,
          base: undefined,
          harness: "pi",
          model: undefined,
          effort: undefined,
          message: { kind: "brief", path: "/b" },
          space: true,
          domain: "app",
          item: undefined,
          overBudget: false,
          queueIfFull: false,
          retryQueued: false,
          machine: undefined,
        }),
        fake.layer,
      );
      expect(messageOf(error)).toBe(
        "Bad Name is not a terminal name: 1 to 32 of a-z, 0-9, - and _",
      );
      expect(fake.calls.length).toBe(0);
    }),
  );

  it.effect("records the resolved creation base on a new worktree delegate", () =>
    Effect.gen(function* () {
      const repo = initRepo();
      dirs.push(repo);
      const baseSha = g(repo, "rev-parse", "HEAD");
      const fake = gitAndFake((argv) => {
        if (argv[0] !== "hc") return ok("{}");
        if (argv[1] === "ls") return ok('{"terminals":[]}');
        if (argv[1] === "run") return ok('{"address":"t2"}');
        if (argv[1] === "get" && argv[2] === "t1")
          return ok(terminal({ address: "t1", labels: { "fleet.domain": "app" } }));
        if (argv[1] === "get" && argv[2] === "t2")
          return ok(terminal({ status: { state: "working" } }));
        return ok("{}");
      });
      const saved = process.env.HC_TERMINAL_ID;
      process.env.HC_TERMINAL_ID = "t1";
      yield* Effect.gen(function* () {
        yield* withProc(
          delegate(yield* config(dir()), {
            name: "fix-a",
            task: "fix a",
            repo,
            cwd: undefined,
            base: undefined,
            harness: "pi",
            model: undefined,
            effort: undefined,
            message: { kind: "skill", skill: "implement", args: "" },
            space: false,
            domain: "app",
            item: undefined,
            overBudget: false,
            queueIfFull: false,
            retryQueued: false,
            machine: undefined,
          }),
          fake.layer,
        );
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (saved === undefined) delete process.env.HC_TERMINAL_ID;
            else process.env.HC_TERMINAL_ID = saved;
          }),
        ),
      );
      const run = fake.calls.find((call) => call[0] === "hc" && call[1] === "run");
      expect(run?.includes(`fleet.base=${baseSha}`)).toBe(true);
    }),
  );

  it.effect("resolves an explicit base from origin when its local branch is missing", () =>
    Effect.gen(function* () {
      const repo = initRepo();
      dirs.push(repo);
      const baseSha = g(repo, "rev-parse", "HEAD");
      g(repo, "update-ref", "refs/remotes/origin/v3", baseSha);
      const fake = gitAndFake((argv) => {
        if (argv[0] !== "hc") return ok("{}");
        if (argv[1] === "ls") return ok('{"terminals":[]}');
        if (argv[1] === "run") return ok('{"address":"t2"}');
        if (argv[1] === "get" && argv[2] === "t1")
          return ok(terminal({ address: "t1", labels: { "fleet.domain": "app" } }));
        if (argv[1] === "get" && argv[2] === "t2")
          return ok(terminal({ status: { state: "working" } }));
        return ok("{}");
      });
      const saved = process.env.HC_TERMINAL_ID;
      process.env.HC_TERMINAL_ID = "t1";
      yield* Effect.gen(function* () {
        yield* withProc(
          delegate(yield* config(dir()), {
            name: "fix-a",
            task: "fix a",
            repo,
            cwd: undefined,
            base: "v3",
            harness: "pi",
            model: undefined,
            effort: undefined,
            message: { kind: "skill", skill: "implement", args: "" },
            space: false,
            domain: "app",
            item: undefined,
            overBudget: false,
            queueIfFull: false,
            retryQueued: false,
            machine: undefined,
          }),
          fake.layer,
        );
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (saved === undefined) delete process.env.HC_TERMINAL_ID;
            else process.env.HC_TERMINAL_ID = saved;
          }),
        ),
      );
      const run = fake.calls.find((call) => call[0] === "hc" && call[1] === "run");
      expect(run?.includes(`fleet.base=${baseSha}`)).toBe(true);
      expect(g(join(repo, ".claude", "worktrees", "fix-a"), "rev-parse", "HEAD")).toBe(baseSha);
    }),
  );

  it.effect(
    "starts a fresh delegate in an existing linked worktree and files the existing branch and paths",
    () =>
      Effect.gen(function* () {
        const repo = initRepo();
        dirs.push(repo);
        const worktree = join(dir(), "existing-worktree");
        g(repo, "worktree", "add", "-q", worktree, "-b", "existing-branch");
        mkdirSync(join(worktree, ".scratch"), { recursive: true });
        writeFileSync(join(worktree, ".scratch", "BRIEF.md"), "# Previous round\n");
        const source = join(dir(), "brief.md");
        writeFileSync(source, "# Follow-up\n");
        const state = dir();
        const cfg = yield* config(state);
        yield* withProc(createDocument(cfg, "app"));
        yield* withProc(itemAdd(cfg, "app", { title: "continue work", json: false, now: "x" }));
        const fake = gitAndFake((argv) => {
          if (argv[0] !== "hc") return ok("{}");
          if (argv[1] === "ls") return ok('{"terminals":[]}');
          if (argv[1] === "run") return ok('{"address":"t2"}');
          if (argv[1] === "get" && argv[2] === "t1")
            return ok(
              terminal({
                address: "t1",
                labels: { "fleet.role": "coordinator", "fleet.domain": "app" },
              }),
            );
          if (argv[1] === "get" && argv[2] === "t2")
            return ok(terminal({ status: { state: "working" } }));
          return ok("{}");
        });
        const saved = process.env.HC_TERMINAL_ID;
        process.env.HC_TERMINAL_ID = "t1";
        yield* Effect.gen(function* () {
          yield* withProc(
            delegate(cfg, {
              name: "follow-up",
              task: "continue work",
              repo: undefined,
              worktree,
              cwd: undefined,
              base: undefined,
              harness: "pi",
              model: undefined,
              role: "implementer",
              effort: undefined,
              message: { kind: "brief", path: source },
              space: false,
              domain: undefined,
              item: "i1",
              overBudget: false,
              queueIfFull: false,
              retryQueued: false,
              machine: undefined,
            }),
            fake.layer,
          );
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (saved === undefined) delete process.env.HC_TERMINAL_ID;
              else process.env.HC_TERMINAL_ID = saved;
            }),
          ),
        );
        const scratch = join(worktree, ".scratch");
        expect(readFileSync(join(scratch, "BRIEF.md"), "utf8")).toBe("# Follow-up\n");
        expect(
          readdirSync(scratch).some((name) => name.startsWith("BRIEF.") && name.endsWith(".md")),
        ).toBe(true);
        const run = fake.calls.find((call) => call[0] === "hc" && call[1] === "run");
        expect(run?.includes(`fleet.branch=existing-branch`)).toBe(true);
        expect(run?.includes(`fleet.worktree=${worktree}`)).toBe(true);
        const { backlog } = yield* withProc(readDocument(cfg, "app"));
        expect(backlog.items[0]?.delegates).toEqual([
          {
            name: "follow-up",
            session: expect.any(String),
            branch: "existing-branch",
            worktree,
            brief: join(scratch, "BRIEF.md"),
            report: join(scratch, "REPORT.md"),
          },
        ]);
        expect(g(repo, "worktree", "list", "--porcelain").split("\n\n")).toHaveLength(2);
        expect(g(repo, "branch", "--list")).toContain("existing-branch");
      }),
  );

  it.effect("refuses an unlinked worktree path", () =>
    Effect.gen(function* () {
      const repo = initRepo();
      dirs.push(repo);
      const state = dir();
      const outside = dir();
      const cfg = yield* config(state);
      yield* withProc(createDocument(cfg, "app"));
      yield* withProc(itemAdd(cfg, "app", { title: "continue work", json: false, now: "x" }));
      const fake = gitAndFake((argv) => {
        if (argv[0] === "hc" && argv[1] === "ls") return ok('{"terminals":[]}');
        if (argv[0] === "hc" && argv[1] === "get" && argv[2] === "t1")
          return ok(
            terminal({
              address: "t1",
              labels: { "fleet.role": "coordinator", "fleet.domain": "app" },
            }),
          );
        return ok("{}");
      });
      const saved = process.env.HC_TERMINAL_ID;
      process.env.HC_TERMINAL_ID = "t1";
      yield* Effect.gen(function* () {
        const error = yield* failureIn(
          delegate(cfg, {
            name: "follow-up",
            task: "continue work",
            repo: undefined,
            worktree: outside,
            cwd: undefined,
            base: undefined,
            harness: "pi",
            model: undefined,
            role: "implementer",
            effort: undefined,
            message: { kind: "skill", skill: "implement", args: "" },
            space: false,
            domain: undefined,
            item: "i1",
            overBudget: false,
            queueIfFull: false,
            retryQueued: false,
            machine: undefined,
          }),
          fake.layer,
        );
        expect(messageOf(error)).toBe(`${outside} is not a linked Git worktree root`);
        expect(fake.calls.some((call) => call[1] === "run")).toBe(false);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (saved === undefined) delete process.env.HC_TERMINAL_ID;
            else process.env.HC_TERMINAL_ID = saved;
          }),
        ),
      );
    }),
  );

  it.effect("refuses an existing worktree already used by a live delegate", () =>
    Effect.gen(function* () {
      const repo = initRepo();
      dirs.push(repo);
      const worktree = join(dir(), "existing-worktree");
      g(repo, "worktree", "add", "-q", worktree, "-b", "existing-branch");
      const state = dir();
      const cfg = yield* config(state);
      yield* withProc(createDocument(cfg, "app"));
      yield* withProc(itemAdd(cfg, "app", { title: "continue work", json: false, now: "x" }));
      const fake = gitAndFake((argv) => {
        if (argv[0] === "hc" && argv[1] === "ls")
          return ok('{"terminals":[{"address":"t9","state":"live"}]}');
        if (argv[0] === "hc" && argv[1] === "get" && argv[2] === "t1")
          return ok(
            terminal({
              address: "t1",
              labels: { "fleet.role": "coordinator", "fleet.domain": "app" },
            }),
          );
        if (argv[0] === "hc" && argv[1] === "get" && argv[2] === "t9")
          return ok(
            terminal({
              address: "t9",
              labels: { "fleet.domain": "app", "fleet.worktree": worktree },
            }),
          );
        return ok("{}");
      });
      const saved = process.env.HC_TERMINAL_ID;
      process.env.HC_TERMINAL_ID = "t1";
      yield* Effect.gen(function* () {
        const error = yield* failureIn(
          delegate(cfg, {
            name: "follow-up",
            task: "continue work",
            repo: undefined,
            worktree,
            cwd: undefined,
            base: undefined,
            harness: "pi",
            model: undefined,
            role: "implementer",
            effort: undefined,
            message: { kind: "skill", skill: "implement", args: "" },
            space: false,
            domain: undefined,
            item: "i1",
            overBudget: false,
            queueIfFull: false,
            retryQueued: false,
            machine: undefined,
          }),
          fake.layer,
        );
        expect(messageOf(error)).toBe(`a live delegate already uses worktree ${worktree} (t9)`);
        expect(fake.calls.some((call) => call[1] === "run")).toBe(false);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (saved === undefined) delete process.env.HC_TERMINAL_ID;
            else process.env.HC_TERMINAL_ID = saved;
          }),
        ),
      );
    }),
  );

  it.effect(
    "starts a skill delegate with its brief copied and named after the skill arguments",
    () =>
      Effect.gen(function* () {
        const work = dir();
        const source = join(dir(), "brief.md");
        writeFileSync(source, "# Brief: spec\n");
        const fake = fakeProc((argv) => {
          if (argv[1] === "ls") return ok('{"terminals":[]}');
          if (argv[1] === "run") return ok('{"address":"t2"}');
          if (argv[1] === "get" && argv[2] === "t1")
            return ok(terminal({ address: "t1", labels: { "fleet.domain": "app" } }));
          if (argv[1] === "get" && argv[2] === "t2")
            return ok(terminal({ status: { state: "working" } }));
          return ok("{}");
        });
        const saved = process.env.HC_TERMINAL_ID;
        process.env.HC_TERMINAL_ID = "t1";
        yield* Effect.gen(function* () {
          yield* withProc(
            delegate(yield* config(dir()), {
              name: "spec-a",
              task: "spec a",
              repo: undefined,
              cwd: work,
              base: undefined,
              harness: "claude",
              model: undefined,
              effort: undefined,
              message: {
                kind: "skill",
                skill: "implement-spec",
                args: "3f2a via Tasks MCP. Keep one integration branch.",
                brief: source,
              },
              space: false,
              domain: "app",
              item: undefined,
              overBudget: false,
              queueIfFull: false,
              retryQueued: false,
              machine: undefined,
            }),
            fake.layer,
          );
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (saved === undefined) delete process.env.HC_TERMINAL_ID;
              else process.env.HC_TERMINAL_ID = saved;
            }),
          ),
        );
        const copied = join(work, ".scratch", "spec-a", "BRIEF.md");
        expect(readFileSync(copied, "utf8")).toBe("# Brief: spec\n");
        const run = fake.calls.find((call) => call.argv[1] === "run");
        expect(run?.argv.at(-1)).toBe(
          `/implement-spec 3f2a via Tasks MCP. Keep one integration branch. Also read ${copied} and follow its Boundary, Stop points and Report sections.`,
        );
      }),
  );

  it.effect("files a retro delegate under a closed item without reopening it", () =>
    Effect.gen(function* () {
      const wiki = dir();
      const state = dir();
      const cfg = yield* config(state);
      const now = new Date(START_NOW).toISOString();
      yield* withProc(createDocument(cfg, "app"));
      yield* withProc(itemAdd(cfg, "app", { title: "fix-a", json: false, now }));
      yield* withProc(
        itemClose(cfg, "app", { id: "i1", outcome: "shipped", dismissed: false, json: false, now }),
      );
      const fake = fakeProc((argv) => {
        if (argv[1] === "ls") return ok('{"terminals":[]}');
        if (argv[1] === "run") return ok('{"address":"t2"}');
        if (argv[1] === "get" && argv[2] === "t1")
          return ok(
            terminal({
              address: "t1",
              labels: { "fleet.role": "coordinator", "fleet.domain": "app" },
            }),
          );
        if (argv[1] === "get" && argv[2] === "t2")
          return ok(terminal({ status: { state: "working" } }));
        return ok("{}");
      });
      const saved = process.env.HC_TERMINAL_ID;
      process.env.HC_TERMINAL_ID = "t1";
      yield* Effect.gen(function* () {
        yield* withProc(
          delegate(cfg, {
            name: "retro-fix-a",
            task: "retro fix-a",
            repo: undefined,
            cwd: wiki,
            base: undefined,
            harness: "pi",
            model: undefined,
            effort: undefined,
            message: { kind: "skill", skill: "retro", args: "session s-1 cwd /w/fix-a" },
            role: "retro",
            space: false,
            domain: "app",
            item: "i1",
            overBudget: false,
            queueIfFull: false,
            retryQueued: false,
            machine: undefined,
          }),
          fake.layer,
        );
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (saved === undefined) delete process.env.HC_TERMINAL_ID;
            else process.env.HC_TERMINAL_ID = saved;
          }),
        ),
      );
      const run = fake.calls.find((call) => call.argv[1] === "run");
      expect(run?.argv.at(-1)).toBe("/skill:retro session s-1 cwd /w/fix-a");
      expect(run?.argv.includes(wiki)).toBe(true);
      const sessionFiles = readdirSync(join(state, "sessions"));
      expect(sessionFiles).toHaveLength(1);
      expect(
        JSON.parse(readFileSync(join(state, "sessions", sessionFiles[0] ?? "missing"), "utf8")),
      ).toMatchObject({ isRetro: true });
      const { backlog } = yield* withProc(readDocument(cfg, "app"));
      expect(backlog.items[0]).toMatchObject({
        id: "i1",
        status: "done",
        outcome: "shipped",
        closedAt: now,
        delegates: [expect.objectContaining({ name: "retro-fix-a", session: expect.any(String) })],
      });
    }),
  );

  it.effect("files a --retro delegate as a retro record, leaving the reviewed item alone", () =>
    Effect.gen(function* () {
      const wiki = dir();
      const state = dir();
      const cfg = yield* config(state);
      const now = new Date(START_NOW).toISOString();
      yield* withProc(createDocument(cfg, "app"));
      yield* withProc(itemAdd(cfg, "app", { title: "fix-a", json: false, now }));
      yield* withProc(
        itemClose(cfg, "app", { id: "i1", outcome: "shipped", dismissed: false, json: false, now }),
      );
      const before = (yield* withProc(readDocument(cfg, "app"))).backlog.items;
      const fake = fakeProc((argv) => {
        if (argv[1] === "ls") return ok('{"terminals":[]}');
        if (argv[1] === "run") return ok('{"address":"t2"}');
        if (argv[1] === "get" && argv[2] === "t1")
          return ok(
            terminal({
              address: "t1",
              labels: { "fleet.role": "coordinator", "fleet.domain": "app" },
            }),
          );
        if (argv[1] === "get" && argv[2] === "t2")
          return ok(terminal({ status: { state: "working" } }));
        return ok("{}");
      });
      const saved = process.env.HC_TERMINAL_ID;
      process.env.HC_TERMINAL_ID = "t1";
      let lines: readonly string[] = [];
      yield* Effect.gen(function* () {
        lines = yield* withProc(
          delegate(cfg, {
            name: "retro-fix-a",
            task: "retro fix-a",
            repo: undefined,
            cwd: wiki,
            base: undefined,
            harness: "pi",
            model: undefined,
            effort: undefined,
            message: { kind: "skill", skill: "retro", args: "session s-1 cwd /w/fix-a" },
            role: "retro",
            space: false,
            domain: "app",
            item: undefined,
            retro: "i1",
            retroReason: "problem",
            overBudget: false,
            queueIfFull: false,
            retryQueued: false,
            machine: undefined,
          }),
          fake.layer,
        );
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (saved === undefined) delete process.env.HC_TERMINAL_ID;
            else process.env.HC_TERMINAL_ID = saved;
          }),
        ),
      );
      expect(lines.at(-1)).toBe("filed retro-fix-a as retro r1 on i1 [problem]");
      const { backlog } = yield* withProc(readDocument(cfg, "app"));
      expect(backlog.items).toEqual(before);
      expect([backlog.minimumReaderVersion, backlog.nextRetroId]).toEqual([2, 2]);
      expect(backlog.retros).toEqual([
        {
          id: "r1",
          item: "i1",
          reason: "problem",
          status: "running",
          delegate: {
            name: "retro-fix-a",
            session: expect.any(String),
            branch: null,
            worktree: wiki,
            brief: "",
            report: "",
          },
          createdAt: expect.any(String),
          closedAt: null,
          findings: [],
        },
      ]);
    }),
  );

  it.effect.each([
    ["s-impl", undefined],
    ["s-nope", "no item in app files session s-nope; pass the item id the retro reviews instead"],
    ["i9", "no item i9 in app"],
  ])(
    "files --retro %s on the item that session is filed under, or refuses it",
    ([subject, refusal]) =>
      Effect.gen(function* () {
        const state = dir();
        const cfg = yield* config(state);
        const now = new Date(START_NOW).toISOString();
        yield* withProc(createDocument(cfg, "app"));
        yield* withProc(itemAdd(cfg, "app", { title: "fix-a", json: false, now }));
        yield* withProc(
          recordDelegate(cfg, "app", {
            id: "i1",
            ref: {
              name: "fix-a",
              session: "s-impl",
              branch: null,
              worktree: null,
              brief: "",
              report: "",
            },
          }),
        );
        const fake = fakeProc((argv) => {
          if (argv[1] === "ls") return ok('{"terminals":[]}');
          if (argv[1] === "run") return ok('{"address":"t2"}');
          if (argv[1] === "get" && argv[2] === "t1")
            return ok(
              terminal({
                address: "t1",
                labels: { "fleet.role": "coordinator", "fleet.domain": "app" },
              }),
            );
          if (argv[1] === "get" && argv[2] === "t2")
            return ok(terminal({ status: { state: "working" } }));
          return ok("{}");
        });
        const saved = process.env.HC_TERMINAL_ID;
        process.env.HC_TERMINAL_ID = "t1";
        const launch = delegate(cfg, {
          name: "retro-fix-a",
          task: "retro fix-a",
          repo: undefined,
          cwd: dir(),
          base: undefined,
          harness: "pi",
          model: undefined,
          effort: undefined,
          message: { kind: "skill", skill: "retro", args: "session s-impl" },
          role: "retro",
          space: false,
          domain: "app",
          item: undefined,
          retro: subject,
          overBudget: false,
          queueIfFull: false,
          retryQueued: false,
          machine: undefined,
        });
        yield* Effect.gen(function* () {
          if (refusal === undefined) yield* withProc(launch, fake.layer);
          else expect(messageOf(yield* failureIn(launch, fake.layer))).toBe(refusal);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (saved === undefined) delete process.env.HC_TERMINAL_ID;
              else process.env.HC_TERMINAL_ID = saved;
            }),
          ),
        );
        const { backlog } = yield* withProc(readDocument(cfg, "app"));
        expect([
          backlog.items[0]?.status,
          backlog.retros?.map((retro) => [retro.id, retro.item, retro.session, retro.reason]),
        ]).toEqual(
          refusal === undefined
            ? ["delegated", [["r1", "i1", "s-impl", "manual"]]]
            : ["delegated", undefined],
        );
      }),
  );

  it.effect.each([
    [
      { item: "i1", retro: "i1", role: "retro" },
      "pass --retro <subject> or --item <id>, not both: a retro is filed as its own record",
    ],
    [
      { item: undefined, retro: "i1", role: "implementer" },
      "--retro is for a retro launch: pass --role retro or --skill retro",
    ],
    [
      { item: undefined, retro: "i1", role: "retro", queueIfFull: true },
      "the capacity queue holds items, not retros: drop --queue-if-full and --retry-queued",
    ],
    [
      { item: "i1", retro: undefined, role: "retro", retroReason: "manual" as const },
      "--retro-reason needs --retro <subject>",
    ],
  ] as const)("refuses %o before anything starts", ([flags, message]) =>
    Effect.gen(function* () {
      const fake = fakeProc(() => ok());
      const error = yield* failureIn(
        delegate(yield* config(dir()), {
          name: "retro-a",
          task: "t",
          repo: undefined,
          cwd: "/w",
          base: undefined,
          harness: "pi",
          model: undefined,
          effort: undefined,
          message: { kind: "brief", path: "/b" },
          space: false,
          domain: "app",
          overBudget: false,
          queueIfFull: false,
          retryQueued: false,
          machine: undefined,
          ...flags,
        }),
        fake.layer,
      );
      expect([messageOf(error), fake.calls.length]).toEqual([message, 0]);
    }),
  );

  it.effect("refuses an unknown effort for the harness", () =>
    Effect.gen(function* () {
      const fake = fakeProc(() => ok());
      const error = yield* failureIn(
        delegate(yield* config(dir()), {
          name: "fix-a",
          task: "t",
          repo: "/x",
          cwd: undefined,
          base: undefined,
          harness: "claude",
          model: undefined,
          effort: "minimal",
          message: { kind: "brief", path: "/b" },
          space: true,
          domain: "app",
          item: undefined,
          overBudget: false,
          queueIfFull: false,
          retryQueued: false,
          machine: undefined,
        }),
        fake.layer,
      );
      expect(messageOf(error)).toBe(
        "minimal is not a claude effort: low, medium, high, xhigh, max",
      );
    }),
  );
});

describe("launch parent", () => {
  let originalTerminal: string | undefined;
  beforeEach(() => {
    originalTerminal = process.env.HC_TERMINAL_ID;
  });
  afterEach(() => {
    if (originalTerminal === undefined) delete process.env.HC_TERMINAL_ID;
    else process.env.HC_TERMINAL_ID = originalTerminal;
  });

  const callers = [
    { role: "coordinator", address: "t1", labels: { "fleet.role": "coordinator" } },
    { role: "delegate", address: "t2", labels: { "fleet.role": "delegate" } },
    { role: "no terminal", address: undefined, labels: {} },
  ];

  for (const command of ["delegate", "resume"] as const) {
    for (const ownSpace of [false, true]) {
      // A delegate needs the caller's role, so only resume runs with no terminal.
      it.effect.each(command === "delegate" ? callers.slice(0, 2) : callers)(
        `${command} from $role uses the caller as parent (own space: ${ownSpace})`,
        (caller) =>
          Effect.gen(function* () {
            if (caller.address === undefined) delete process.env.HC_TERMINAL_ID;
            else process.env.HC_TERMINAL_ID = caller.address;
            const state = dir();
            const fake = fakeProc((argv) => {
              if (argv[0] === "hc") {
                if (argv[1] === "ls") return ok('{"terminals":[]}');
                if (argv[1] === "run") return ok('{"address":"t7"}');
                if (argv[1] === "kill" || argv[1] === "rm") return ok("{}");
                if (argv[1] === "get" && argv[2] === caller.address)
                  return ok(
                    terminal({
                      address: caller.address,
                      labels: {
                        ...caller.labels,
                        "fleet.domain": "app",
                        "herdr.space": "caller-space",
                      },
                    }),
                  );
                if (argv[1] === "get" && argv[2] === "t7")
                  return ok(terminal({ address: "t7", status: { state: "working" } }));
              }
              if (argv[0] === "herdr-app") {
                if (argv[1] === "ls") return ok('{"spaces":[]}');
                if (argv[2] === "space.new")
                  return ok('{"space":"child-space","tab":"child-tab","terminal":"t6"}');
                if (argv[2] === "tab.rename") return ok("{}");
              }
              throw new Error(`unexpected command: ${argv.join(" ")}`);
            });
            const cfg = yield* config(state);
            let endedPath: string | undefined;
            if (command === "resume") {
              endedPath = yield* writeEnded(state, {
                name: "fix-a",
                domain: "app",
                session: "s-1",
                program: "pi",
                cwd: state,
                ended_at: "2026-11-17T00:00:00.000Z",
              });
              yield* withProc(resumeDelegate(cfg, "fix-a", ownSpace), fake.layer);
            } else {
              if (caller.role === "coordinator") {
                yield* createDocument(cfg, "app");
                yield* withProc(itemAdd(cfg, "app", { title: "fix a", json: false, now: "x" }));
              }
              yield* withProc(
                delegate(cfg, {
                  name: "fix-a",
                  task: "fix a",
                  repo: undefined,
                  cwd: state,
                  base: undefined,
                  harness: "pi",
                  model: undefined,
                  role: caller.role === "coordinator" ? "implementer" : undefined,
                  effort: undefined,
                  message: { kind: "skill", skill: "implement", args: ".scratch/spec.md" },
                  space: ownSpace,
                  domain: caller.role === "coordinator" ? undefined : "app",
                  item: caller.role === "coordinator" ? "i1" : undefined,
                  overBudget: false,
                  queueIfFull: false,
                  retryQueued: false,
                  machine: undefined,
                }),
                fake.layer,
              );
            }
            const runs = fake.calls.filter((call) => call.argv[1] === "run");
            expect(runs.length).toBe(1);
            const argv = runs[0]?.argv ?? [];
            expect(argv.slice(8, argv.indexOf("--label"))).toEqual(
              caller.address === undefined
                ? ["--no-parent"]
                : ["--parent", caller.address, "--outlive-parent", "--no-notify"],
            );
            expect(argv.filter((arg) => arg.startsWith("fleet.space="))).toEqual(
              ownSpace ? ["fleet.space=child-space"] : [],
            );
            expect(argv.filter((arg) => arg.startsWith("fleet.machine="))).toEqual([
              `fleet.machine=${FAKE_CORE}`,
            ]);
            const spaceLabels = argv.filter((arg) => arg.startsWith("herdr.space="));
            expect(spaceLabels).toEqual(
              ownSpace
                ? ["herdr.space=child-space"]
                : caller.role === "coordinator"
                  ? ["herdr.space=caller-space"]
                  : [],
            );
            if (endedPath !== undefined) expect(existsSync(endedPath)).toBe(false);
          }),
      );
    }
  }
});

describe("launchInOwnSpace", () => {
  it.effect(
    "starts a terminal in its own unfocused space with only the caller's labels and no parent",
    () =>
      Effect.gen(function* () {
        const fake = fakeProc((argv) => {
          if (argv[0] === "hc" && argv[1] === "run") return ok('{"address":"t7"}');
          if (argv[0] === "hc") return ok("{}");
          if (argv[1] === "ls")
            return ok(
              JSON.stringify({
                spaces: [
                  {
                    id: "sp9",
                    tabs: [{ id: "tab9", terminals: [{ terminal: "t6", pane: "p6" }] }],
                  },
                ],
              }),
            );
          if (argv[2] === "space.new") return ok('{"space":"sp9","tab":"tab9","terminal":"t6"}');
          return ok("{}");
        });
        const launched = yield* withProc(
          launchInOwnSpace({
            name: "tasks-coordinator",
            cwd: "/w/tasks",
            tabLabel: "Tasks · No active focus",
            spaceName: "tasks",
            labels: { "fleet.role": "coordinator", "fleet.domain": "tasks" },
            parent: undefined,
            argv: ["claude", "/coordinate tasks"],
            recordSpace: false,
            machine: undefined,
            shell: undefined,
          }),
          fake.layer,
        );
        expect(launched).toEqual({ address: "t7", space: "sp9" });
        const calls = fake.calls.map((call) => call.argv);
        const run = calls[1] ?? [];
        expect(calls[0]).toEqual([
          "herdr-app",
          "do",
          "space.new",
          '{"name":"tasks","folder":"/w/tasks","focus":false}',
        ]);
        expect(run.slice(0, run.indexOf("--"))).toEqual([
          "hc",
          "run",
          "--bg",
          "--json",
          "--name",
          "tasks-coordinator",
          "--cwd",
          "/w/tasks",
          "--no-parent",
          "--label",
          "herdr.space=sp9",
          "--label",
          "herdr.tab=tab9",
          "--label",
          "fleet.role=coordinator",
          "--label",
          "fleet.domain=tasks",
        ]);
        expect(run.slice(-2)).toEqual(["claude", "/coordinate tasks"]);
        expect(calls.slice(2)).toEqual([
          ["herdr-app", "ls"],
          ["herdr-app", "do", "pane.close", '{"pane":"p6"}'],
          ["hc", "kill", "t6"],
          ["hc", "rm", "t6"],
          ["herdr-app", "do", "tab.rename", '{"id":"tab9","name":"Tasks · No active focus"}'],
        ]);
      }),
  );
});

const spawnCaller = (labels: Record<string, string>) =>
  terminal({ address: "t1", name: "manager", labels });
const MANAGER = { "fleet.role": "coordinator", "fleet.domain": "manager" };

/**
 * A fake Herdr: `hc get t1` answers the caller, `hc ls` filtered on the coordinator role answers
 * `coordinatorsLive`, the domain's watcher query answers `watchers` (by default one started by
 * t7), any other `hc ls` answers `live`, a launch goes into space sp9 as t7 (or answers
 * `launch`), and `hc get t7` answers `launched`.
 */
const spawnFake = (
  callerLabels: Record<string, string>,
  coordinatorsLive: readonly Record<string, unknown>[] = [],
  live: readonly Record<string, unknown>[] = [],
  watchers: readonly Record<string, unknown>[] = [{ address: "t-w", state: "live", parent: "t7" }],
  launched: Record<string, unknown> = { address: "t7", state: "live" },
  domain = "tasks",
  launch: RunOutput | (() => RunOutput) = ok('{"address":"t7"}'),
) =>
  fakeProc((argv) => {
    if (argv[0] === "hc") {
      if (argv[1] === "get" && argv[2] === "t1") return ok(spawnCaller(callerLabels));
      if (argv[1] === "get" && argv[2] === "t7") return ok(JSON.stringify(launched));
      // t4: a coordinator that has left Herdr, whose lease may still be live.
      if (argv[1] === "get" && argv[2] === "t4")
        return {
          exitCode: 1,
          stdout: "",
          stderr: JSON.stringify({ error: { kind: "not_found", message: "no terminal t4" } }),
        };
      if (argv[1] === "ls" && argv.includes(`coordinate.watch-domain=${domain}`))
        return ok(JSON.stringify({ terminals: watchers }));
      if (argv[1] === "ls" && argv.includes("fleet.role=coordinator"))
        return ok(JSON.stringify({ terminals: coordinatorsLive }));
      if (argv[1] === "ls") return ok(JSON.stringify({ terminals: live }));
      if (argv[1] === "run") return typeof launch === "function" ? launch() : launch;
      if (argv[1] === "label" && argv[2] === "t7") return ok("{}");
      if (argv[1] === "kill" || argv[1] === "rm") return ok("{}");
    }
    if (argv[0] === "herdr-app") {
      if (argv[1] === "ls")
        return ok(
          JSON.stringify({
            spaces: [
              { id: "sp9", tabs: [{ id: "tab9", terminals: [{ terminal: "t6", pane: "p6" }] }] },
            ],
          }),
        );
      if (argv[2] === "space.new") return ok('{"space":"sp9","tab":"tab9","terminal":"t6"}');
      if (argv[2] === "pane.close" || argv[2] === "tab.rename" || argv[2] === "space.close")
        return ok("{}");
    }
    throw new Error(`unexpected command: ${argv.join(" ")}`);
  });

const spawnOptions = (fields: Partial<SpawnOptions> = {}): SpawnOptions => ({
  domain: "tasks",
  cwd: undefined,
  harness: undefined,
  model: undefined,
  effort: undefined,
  items: [],
  now: SPAWN_NOW,
  ...fields,
});

const SPAWN_NOW = "2026-11-23T00:00:00.000Z";
const tasksDocument = (state: string) => join(state, "backlogs", "tasks.json");
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const openItem = (id: string, title: string) => ({
  id,
  title,
  status: "open",
  touches: [],
  decided: [],
  ask: null,
  answered: [],
  due: null,
  delegates: [],
  createdAt: SPAWN_NOW,
  closedAt: null,
  outcome: null,
});
const ownedBy = (cfg: Effect.Success<ReturnType<typeof config>>, domain: string, paths: string[]) =>
  Effect.gen(function* () {
    yield* createDocument(cfg, domain);
    for (const path of paths)
      yield* boundaryAdd(cfg, domain, {
        path,
        adjacent: false,
        json: false,
        outsideTerminal: false,
      });
  });

const withDefaultHarness = (state: string, harness: "pi" | "claude") =>
  Effect.gen(function* () {
    const cfg = yield* config(state);
    yield* setHarnessPolicy(cfg, {
      scope: "global",
      domain: undefined,
      selection: { enabled: ["pi", "claude"], default: harness },
      expectedRevision: 0,
      json: true,
    });
    return cfg;
  });

const ENV = { HC_TERMINAL_ID: "t1" };
/** The calls after the launch's tab rename and the lease's core-name read: the readiness wait. */
const tailAfterRename = (calls: readonly (readonly string[])[]) => {
  const renamed = calls.findIndex((argv) => argv[2] === "tab.rename");
  expect(calls[renamed + 1]).toEqual(coreRead);
  return calls.slice(renamed + 2);
};
const coreRead = ["hc", "server", "status", "--json"];
/** A readiness wait of three polls that records each sleep instead of sleeping. */
const fastWait = (sleeps: number[]) => ({
  timeoutMs: 3,
  intervalMs: 1,
  sleep: (ms: number) => Effect.sync(() => void sleeps.push(ms)),
});
const t7Get = ["hc", "get", "t7", "--json"];
const watcherList = ["hc", "ls", "--json", "--label", "coordinate.watch-domain=tasks"];
const coordinatorList = [
  "hc",
  "ls",
  "--json",
  "--label",
  "fleet.role=coordinator",
  "--label",
  "fleet.domain=tasks",
];

describe("spawn", () => {
  it.effect.each<{ role: string; labels: Record<string, string> }>([
    { role: "a delegate", labels: { "fleet.domain": "manager", "fleet.task": "fix a" } },
    { role: "an unlabelled terminal", labels: {} },
  ])("refuses from $role before touching anything else", ({ labels }) =>
    Effect.gen(function* () {
      const state = dir();
      const fake = spawnFake(labels);
      const error = yield* failureIn(
        inEnv(spawn(yield* config(state), spawnOptions({ cwd: state })), ENV),
        fake.layer,
      );
      expect(messageOf(error)).toBe(
        "spawn runs from a coordinator terminal, and t1 is not labelled as one (fleet.role=coordinator)",
      );
      expect(fake.calls.map((call) => call.argv)).toEqual([["hc", "get", "t1", "--json"]]);
    }),
  );

  it.effect.each([
    {
      state: "a running coordinator",
      listed: { address: "t4", name: "tasks-coordinator", state: "live", status: "working" },
      named: "tasks-coordinator (t4)",
    },
    {
      state: "a coordinator launched seconds ago, labelled but with no status yet",
      listed: { address: "t5", state: "live" },
      named: "t5 (t5)",
    },
  ])("refuses a domain that already has $state, naming it", ({ listed, named }) =>
    Effect.gen(function* () {
      const state = dir();
      const cfg = yield* withDefaultHarness(state, "claude");
      const fake = spawnFake(MANAGER, [listed]);
      const error = yield* failureIn(
        inEnv(spawn(cfg, spawnOptions({ cwd: state })), ENV),
        fake.layer,
      );
      expect(messageOf(error)).toBe(
        `tasks already has a live coordinator: ${named}; go to it instead of spawning another`,
      );
      expect(fake.calls.map((call) => call.argv)).toEqual([
        ["hc", "get", "t1", "--json"],
        coordinatorList,
      ]);
    }),
  );

  it.effect("refuses an explicitly requested harness the domain's policy disables", () =>
    Effect.gen(function* () {
      const state = dir();
      const cfg = yield* config(state);
      yield* setHarnessPolicy(cfg, {
        scope: "global",
        domain: undefined,
        selection: { enabled: ["claude"], default: "claude" },
        expectedRevision: 0,
        json: true,
      });
      const fake = spawnFake(MANAGER);
      const error = yield* failureIn(
        inEnv(spawn(cfg, spawnOptions({ cwd: state, harness: "pi" })), ENV),
        fake.layer,
      );
      expect(messageOf(error)).toBe(
        "harness pi is disabled by global policy for tasks; enabled harnesses: claude",
      );
      expect(fake.calls.map((call) => call.argv)).toEqual([["hc", "get", "t1", "--json"]]);
    }),
  );

  it.effect("refuses an effort the resolved harness does not have", () =>
    Effect.gen(function* () {
      const state = dir();
      const fake = spawnFake(MANAGER);
      const error = yield* failureIn(
        inEnv(
          spawn(
            yield* withDefaultHarness(state, "claude"),
            spawnOptions({ cwd: state, effort: "minimal" }),
          ),
          ENV,
        ),
        fake.layer,
      );
      expect(messageOf(error)).toBe(
        "minimal is not a claude effort: low, medium, high, xhigh, max",
      );
      expect(fake.calls.map((call) => call.argv)).toEqual([["hc", "get", "t1", "--json"]]);
    }),
  );

  it.effect("refuses from a plain shell with no Herdr terminal, touching nothing", () =>
    Effect.gen(function* () {
      const state = dir();
      const fake = spawnFake(MANAGER);
      const error = yield* failureIn(
        inEnv(spawn(yield* withDefaultHarness(state, "claude"), spawnOptions({ cwd: state })), {}),
        fake.layer,
      );
      expect(messageOf(error)).toBe(
        "spawn runs from a coordinator terminal, and HC_TERMINAL_ID is unset: this is not a Herdr terminal",
      );
      expect(fake.calls).toEqual([]);
    }),
  );

  it.effect.each([
    { domain: "web.app", name: "web-app-coordinator" },
    { domain: "a-very-long-domain-name", name: "a-very-long-c7b86402-coordinator" },
  ])("names a $domain coordinator $name, keeping the domain elsewhere", ({ domain, name }) =>
    Effect.gen(function* () {
      const state = dir();
      const fake = spawnFake(
        MANAGER,
        [],
        [],
        [{ address: "t-w", state: "live", parent: "t7" }],
        { address: "t7", state: "live" },
        domain,
      );
      const result = yield* withProc(
        inEnv(
          spawn(yield* withDefaultHarness(state, "claude"), spawnOptions({ domain, cwd: state })),
          ENV,
        ),
        fake.layer,
      );
      const run = fake.calls.map((call) => call.argv).find((argv) => argv[1] === "run") ?? [];
      expect([result.name, result.status]).toEqual([name, "ready"]);
      expect(run.slice(4, 6)).toEqual(["--name", name]);
      expect(run.filter((arg) => arg.startsWith("fleet.domain="))).toEqual([
        `fleet.domain=${domain}`,
      ]);
      expect(run.at(-1)).toBe(`/coordinate ${domain}`);
    }),
  );

  it.effect("refuses without --cwd, and with a folder that does not exist", () =>
    Effect.gen(function* () {
      const state = dir();
      const cfg = yield* withDefaultHarness(state, "claude");
      const missing = yield* failureIn(
        inEnv(spawn(cfg, spawnOptions()), ENV),
        spawnFake(MANAGER).layer,
      );
      expect(messageOf(missing)).toBe(
        "tasks has no backlog yet; pass --cwd <dir>: the folder the tasks coordinator starts in",
      );
      expect(existsSync(tasksDocument(state))).toBe(false);
      const gone = join(state, "gone");
      const absent = yield* failureIn(
        inEnv(spawn(cfg, spawnOptions({ cwd: gone })), ENV),
        spawnFake(MANAGER).layer,
      );
      expect(messageOf(absent)).toBe(`${gone} does not exist`);
    }),
  );

  it.effect("refuses when a live terminal already has the coordinator's name", () =>
    Effect.gen(function* () {
      const state = dir();
      const fake = spawnFake(
        MANAGER,
        [],
        [{ address: "t8", name: "tasks-coordinator", state: "live" }],
      );
      const error = yield* failureIn(
        inEnv(spawn(yield* withDefaultHarness(state, "claude"), spawnOptions({ cwd: state })), ENV),
        fake.layer,
      );
      expect(messageOf(error)).toBe("a live terminal is already named tasks-coordinator (t8)");
      expect(fake.calls.map((call) => call.argv)).toEqual([
        ["hc", "get", "t1", "--json"],
        coordinatorList,
        ["hc", "ls", "--json"],
      ]);
    }),
  );

  it.effect(
    "starts the policy's default harness in its own space with coordinator labels, no parent and /coordinate",
    () =>
      Effect.gen(function* () {
        const state = dir();
        const fake = spawnFake(MANAGER);
        const result = yield* withProc(
          inEnv(
            spawn(yield* withDefaultHarness(state, "claude"), spawnOptions({ cwd: state })),
            ENV,
          ),
          fake.layer,
        );
        const calls = fake.calls.map((call) => call.argv);
        const run = calls.find((argv) => argv[1] === "run") ?? [];
        const agent = run.slice(run.indexOf("--") + 5);
        const session = agent[agent.indexOf("--session-id") + 1] ?? "";
        expect(session).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
        expect(calls.slice(0, 4)).toEqual([
          ["hc", "get", "t1", "--json"],
          coordinatorList,
          ["hc", "ls", "--json"],
          [
            "herdr-app",
            "do",
            "space.new",
            JSON.stringify({ name: "tasks", folder: state, focus: false }),
          ],
        ]);
        expect(run.slice(0, run.indexOf("--"))).toEqual([
          "hc",
          "run",
          "--bg",
          "--json",
          "--name",
          "tasks-coordinator",
          "--cwd",
          state,
          "--no-parent",
          "--label",
          "herdr.space=sp9",
          "--label",
          "herdr.tab=tab9",
          "--label",
          "fleet.role=coordinator",
          "--label",
          "fleet.domain=tasks",
          "--label",
          `fleet.session=${session}`,
          "--label",
          "fleet.harness=claude",
        ]);
        expect(agent).toEqual([
          "claude",
          "--session-id",
          session,
          "--name",
          "tasks-coordinator",
          "/coordinate tasks",
        ]);
        expect(calls.slice(5)).toEqual([
          ["herdr-app", "ls"],
          ["herdr-app", "do", "pane.close", '{"pane":"p6"}'],
          ["hc", "kill", "t6"],
          ["hc", "rm", "t6"],
          ["herdr-app", "do", "tab.rename", '{"id":"tab9","name":"Tasks · No active focus"}'],
          coreRead,
          watcherList,
        ]);
        expect(spawnOutput(result)).toEqual([
          `created backlog ${tasksDocument(state)}`,
          `owned: added ${state}`,
          `started coordinator tasks-coordinator for tasks (t7) in its own space sp9, claude session ${session}`,
          "ready: tasks-coordinator (t7) armed watcher t-w",
        ]);
        expect(result).toEqual({
          name: "tasks-coordinator",
          domain: "tasks",
          terminal: "t7",
          space: "sp9",
          harness: "claude",
          session,
          backlog: {
            path: tasksDocument(state),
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

  it.effect(
    "refuses an existing domain with no owned Boundary path and no --cwd, writing nothing",
    () =>
      Effect.gen(function* () {
        const state = dir();
        const cfg = yield* withDefaultHarness(state, "claude");
        yield* ownedBy(cfg, "tasks", []);
        const before = readFileSync(tasksDocument(state), "utf8");
        const fake = spawnFake(MANAGER);
        const error = yield* failureIn(
          inEnv(spawn(cfg, spawnOptions({ items: ["first"] })), ENV),
          fake.layer,
        );
        expect(messageOf(error)).toBe(
          "the tasks backlog has no owned Boundary path; pass --cwd <dir>: the folder the tasks coordinator starts in",
        );
        expect(readFileSync(tasksDocument(state), "utf8")).toBe(before);
        expect(fake.calls.map((call) => call.argv)).toEqual([["hc", "get", "t1", "--json"]]);
      }),
  );

  it.effect("leaves no backlog document when refused after every other check", () =>
    Effect.gen(function* () {
      const state = dir();
      const cfg = yield* withDefaultHarness(state, "claude");
      const taken = yield* failureIn(
        inEnv(spawn(cfg, spawnOptions({ cwd: state, items: ["first"] })), ENV),
        spawnFake(MANAGER, [], [{ address: "t8", name: "tasks-coordinator", state: "live" }]).layer,
      );
      expect(messageOf(taken)).toBe("a live terminal is already named tasks-coordinator (t8)");
      const blank = yield* failureIn(
        inEnv(spawn(cfg, spawnOptions({ cwd: state, items: ["first", " "] })), ENV),
        spawnFake(MANAGER).layer,
      );
      expect(messageOf(blank)).toBe("--item: title is empty");
      expect(existsSync(tasksDocument(state))).toBe(false);
    }),
  );

  it.effect(
    "seeds a new domain's backlog with the folder owned and each --item open, leaving the caller's alone",
    () =>
      Effect.gen(function* () {
        const state = dir();
        const cfg = yield* withDefaultHarness(state, "claude");
        yield* createDocument(cfg, "manager");
        yield* withProc(
          itemAdd(cfg, "manager", { title: "spawn tasks", json: false, now: SPAWN_NOW }),
        );
        const caller = readFileSync(join(state, "backlogs", "manager.json"), "utf8");
        const lines = spawnOutput(
          yield* withProc(
            inEnv(spawn(cfg, spawnOptions({ cwd: state, items: ["first", "second"] })), ENV),
            spawnFake(MANAGER).layer,
          ),
        );
        const document = readJson(tasksDocument(state));
        expect(document.boundary).toEqual({ owned: [state], adjacent: [] });
        expect(document.items).toEqual([openItem("i1", "first"), openItem("i2", "second")]);
        expect(document.nextId).toBe(3);
        expect(lines.slice(0, 4)).toEqual([
          `created backlog ${tasksDocument(state)}`,
          `owned: added ${state}`,
          "added i1: first",
          "added i2: second",
        ]);
        expect(readFileSync(join(state, "backlogs", "manager.json"), "utf8")).toBe(caller);
      }),
  );

  it.effect(
    "refuses while another machine holds a live lease for the domain, before seeding or launching",
    () =>
      Effect.gen(function* () {
        const state = dir();
        const cfg = yield* withDefaultHarness(state, "claude");
        yield* ownedBy(cfg, "tasks", [state]);
        const lease = {
          machine: "fake-remote",
          address: "t1fn",
          expiry: "2026-11-23T00:02:00.000Z",
        };
        writeFileSync(
          tasksDocument(state),
          JSON.stringify({ ...readJson(tasksDocument(state)), lease }),
        );
        const before = readFileSync(tasksDocument(state), "utf8");
        const fake = spawnFake(MANAGER);
        const error = yield* failureIn(
          inEnv(spawn(cfg, spawnOptions({ items: ["first"] })), ENV),
          fake.layer,
        );
        expect(messageOf(error)).toBe(
          "tasks already has a coordinator: fake-remote/t1fn holds its lease until 2026-11-23T00:02:00.000Z; go to it, or wait for that lease to expire (3 minutes after its watcher last renewed it)",
        );
        expect(
          fake.calls.filter((call) => call.argv[1] === "run" || call.argv[0] === "herdr-app"),
        ).toEqual([]);
        expect(readFileSync(tasksDocument(state), "utf8")).toBe(before);
      }),
  );

  it.effect("leaves the lease with the new coordinator, whose own start then takes it again", () =>
    Effect.gen(function* () {
      const state = dir();
      const cfg = yield* withDefaultHarness(state, "claude");
      yield* withProc(
        inEnv(spawn(cfg, spawnOptions({ cwd: state })), ENV),
        spawnFake(MANAGER).layer,
      );
      expect(readJson(tasksDocument(state)).lease).toEqual({
        machine: "fake-core",
        address: "t7",
        expiry: "2026-11-23T00:03:00.000Z",
      });
      const own = fakeProc((argv) => {
        if (argv[1] === "ls") return ok('{"terminals":[]}');
        if (argv[1] === "get" && argv[2] === "t7")
          return ok(
            terminal({
              address: "t7",
              labels: { "fleet.role": "coordinator", "fleet.domain": "tasks" },
            }),
          );
        if (argv[1] === "run") return ok('{"address":"t10"}');
        return ok("{}");
      });
      const later = Date.parse("2026-11-23T00:01:00.000Z");
      const lines = yield* withProc(
        inEnv(start(cfg, "tasks", later), { HC_TERMINAL_ID: "t7" }),
        own.layer,
      );
      expect(lines[0]).toBe("labelled t7: fleet.role=coordinator fleet.domain=tasks");
      expect(readJson(tasksDocument(state)).lease).toEqual({
        machine: "fake-core",
        address: "t7",
        expiry: "2026-11-23T00:04:00.000Z",
      });
    }),
  );

  it.effect(
    "spawns over a lease on this machine whose terminal is gone, leaving it with the new coordinator",
    () =>
      Effect.gen(function* () {
        const state = dir();
        const cfg = yield* withDefaultHarness(state, "claude");
        yield* ownedBy(cfg, "tasks", [state]);
        const gone = { machine: "fake-core", address: "t4", expiry: "2026-11-23T00:02:00.000Z" };
        writeFileSync(
          tasksDocument(state),
          JSON.stringify({ ...readJson(tasksDocument(state)), lease: gone }),
        );
        const result = yield* withProc(
          inEnv(spawn(cfg, spawnOptions()), ENV),
          spawnFake(MANAGER).layer,
        );
        expect([result.terminal, result.status]).toEqual(["t7", "ready"]);
        expect(readJson(tasksDocument(state)).lease).toEqual({
          machine: "fake-core",
          address: "t7",
          expiry: "2026-11-23T00:03:00.000Z",
        });
      }),
  );

  it.effect(
    "refuses authority and clears provisional labels when a rival takes the lease during spawn",
    () =>
      Effect.gen(function* () {
        const state = dir();
        const cfg = yield* withDefaultHarness(state, "claude");
        const rival = {
          machine: "fake-remote",
          address: "t1fn",
          expiry: "2026-11-23T00:03:00.000Z",
        };
        const fake = spawnFake(MANAGER, [], [], undefined, undefined, "tasks", () => {
          writeFileSync(
            tasksDocument(state),
            JSON.stringify({ ...readJson(tasksDocument(state)), lease: rival }),
          );
          return ok('{"address":"t7"}');
        });
        const error = yield* failureIn(
          inEnv(spawn(cfg, spawnOptions({ cwd: state })), ENV),
          fake.layer,
        );
        expect(messageOf(error)).toBe(
          "launched t7 but could not verify its lease: tasks already has a coordinator: fake-remote/t1fn holds its lease until 2026-11-23T00:03:00.000Z; go to it, or wait for that lease to expire (3 minutes after its watcher last renewed it); left the agent running without coordinator labels",
        );
        expect(
          fake.calls
            .filter(
              ({ argv }) => argv[2] === "t7" && ["label", "kill", "rm"].includes(argv[1] ?? ""),
            )
            .map(({ argv }) => argv),
        ).toEqual([["hc", "label", "t7", "fleet.role=", "fleet.domain=", "--json"]]);
        expect(readJson(tasksDocument(state)).lease).toEqual(rival);
      }),
  );

  it.effect(
    "starts an existing domain without --cwd in its first owned Boundary path, rewriting only the lease",
    () =>
      Effect.gen(function* () {
        const state = dir();
        const cfg = yield* withDefaultHarness(state, "claude");
        const first = join(state, "first");
        const second = join(state, "second");
        mkdirSync(first);
        mkdirSync(second);
        yield* ownedBy(cfg, "tasks", [first, second]);
        const before = readFileSync(tasksDocument(state), "utf8");
        const fake = spawnFake(MANAGER);
        const lines = spawnOutput(
          yield* withProc(inEnv(spawn(cfg, spawnOptions()), ENV), fake.layer),
        );
        const calls = fake.calls.map((call) => call.argv);
        const run = calls.find((argv) => argv[1] === "run") ?? [];
        expect(calls[3]).toEqual([
          "herdr-app",
          "do",
          "space.new",
          JSON.stringify({ name: "tasks", folder: first, focus: false }),
        ]);
        expect(run.slice(6, 8)).toEqual(["--cwd", first]);
        expect(lines[0]).toBe(`backlog ${tasksDocument(state)}`);
        // Only the new coordinator's lease is written.
        const { lease: _lease, ...after } = readJson(tasksDocument(state));
        expect(after).toEqual(JSON.parse(before));
      }),
  );

  it.effect("keeps an already owned --cwd once and appends --item after the existing items", () =>
    Effect.gen(function* () {
      const state = dir();
      const cfg = yield* withDefaultHarness(state, "claude");
      yield* ownedBy(cfg, "tasks", [state]);
      yield* withProc(itemAdd(cfg, "tasks", { title: "old", json: false, now: SPAWN_NOW }));
      const lines = spawnOutput(
        yield* withProc(
          inEnv(spawn(cfg, spawnOptions({ cwd: state, items: ["new"] })), ENV),
          spawnFake(MANAGER).layer,
        ),
      );
      const document = readJson(tasksDocument(state));
      expect(document.boundary).toEqual({ owned: [state], adjacent: [] });
      expect(document.items).toEqual([openItem("i1", "old"), openItem("i2", "new")]);
      expect(lines.slice(0, 2)).toEqual([`backlog ${tasksDocument(state)}`, "added i2: new"]);
    }),
  );

  it.effect(
    "does not add an --item again on a retry after a failed launch, reporting it as already present",
    () =>
      Effect.gen(function* () {
        const state = dir();
        const cfg = yield* withDefaultHarness(state, "claude");
        // A done item with the same title does not count: "first" is added again.
        yield* createDocument(cfg, "tasks");
        yield* withProc(itemAdd(cfg, "tasks", { title: "first", json: false, now: SPAWN_NOW }));
        yield* withProc(
          itemClose(cfg, "tasks", {
            id: "i1",
            outcome: "shipped",
            dismissed: false,
            json: false,
            now: SPAWN_NOW,
          }),
        );
        const failed = yield* failureIn(
          inEnv(spawn(cfg, spawnOptions({ cwd: state, items: ["first", "second"] })), ENV),
          spawnFake(MANAGER, [], [], undefined, undefined, "tasks", {
            exitCode: 1,
            stdout: "",
            stderr: "boom",
          }).layer,
        );
        expect(messageOf(failed)).toBe("boom");
        const lines = spawnOutput(
          yield* withProc(
            inEnv(spawn(cfg, spawnOptions({ cwd: state, items: ["first", "third"] })), ENV),
            spawnFake(MANAGER).layer,
          ),
        );
        expect(
          readJson(tasksDocument(state)).items.map(
            (item: { id: string; title: string; status: string }) => [
              item.id,
              item.title,
              item.status,
            ],
          ),
        ).toEqual([
          ["i1", "first", "done"],
          ["i2", "first", "open"],
          ["i3", "second", "open"],
          ["i4", "third", "open"],
        ]);
        expect(lines.slice(0, 3)).toEqual([
          `backlog ${tasksDocument(state)}`,
          "added i4: third",
          "already present i2: first",
        ]);
      }),
  );

  it.effect("stores a symlinked --cwd as backlog boundary add does and starts there", () =>
    Effect.gen(function* () {
      const state = dir();
      const cfg = yield* withDefaultHarness(state, "claude");
      const target = join(state, "target");
      const link = join(state, "link");
      mkdirSync(target);
      symlinkSync(target, link);
      yield* ownedBy(cfg, "tasks", [link]);
      const fake = spawnFake(MANAGER);
      const lines = spawnOutput(
        yield* withProc(inEnv(spawn(cfg, spawnOptions({ cwd: `${link}/` })), ENV), fake.layer),
      );
      const run = fake.calls.map((call) => call.argv).find((argv) => argv[1] === "run") ?? [];
      expect(readJson(tasksDocument(state)).boundary).toEqual({ owned: [link], adjacent: [] });
      expect(run.slice(6, 8)).toEqual(["--cwd", link]);
      expect(lines[1]?.startsWith("started coordinator")).toBe(true);
    }),
  );

  it.effect("starts pi with /skill:coordinate and passes only the model and effort given", () =>
    Effect.gen(function* () {
      const state = dir();
      const fake = spawnFake(MANAGER);
      yield* withProc(
        inEnv(
          spawn(
            yield* withDefaultHarness(state, "claude"),
            spawnOptions({ cwd: state, harness: "pi", model: "anthropic/opus", effort: "high" }),
          ),
          ENV,
        ),
        fake.layer,
      );
      const run = fake.calls.map((call) => call.argv).find((argv) => argv[1] === "run") ?? [];
      const agent = run.slice(run.indexOf("--") + 5);
      const session = agent[agent.indexOf("--session-id") + 1] ?? "";
      expect(agent).toEqual([
        "pi",
        "--session-id",
        session,
        "--name",
        "tasks-coordinator",
        "--model",
        "anthropic/opus",
        "--thinking",
        "high",
        "/skill:coordinate tasks",
      ]);
      expect(run.filter((arg) => arg.startsWith("fleet."))).toEqual([
        "fleet.role=coordinator",
        "fleet.domain=tasks",
        `fleet.session=${session}`,
        "fleet.harness=pi",
      ]);
    }),
  );

  describe("readiness", () => {
    it.effect.each([
      {
        state: "blocked on a dialog",
        launched: {
          address: "t7",
          state: "live",
          status: { state: "blocked" },
        },
        listed: [{ address: "t7", state: "live", where: "tasks / Tasks · No active focus" }],
        polls: [watcherList, t7Get, ["hc", "ls", "--json"]],
        fields: { status: "blocked", tab: "tasks / Tasks · No active focus" },
        line: 'not ready after 0s: tasks-coordinator (t7) is blocked on a dialog, which is the user\'s to answer in "tasks / Tasks · No active focus" (hc read t7); left running',
      },
      {
        state: "still working",
        launched: { address: "t7", state: "live", status: { state: "working" } },
        listed: [],
        polls: [watcherList, t7Get],
        fields: { status: "working", agentStatus: "working" },
        line: "not ready after 0s: tasks-coordinator (t7) is still working with no watcher armed; left running",
      },
    ])(
      "times out $state, reports the last state and leaves the terminal running",
      ({ launched, listed, polls, fields, line }) =>
        Effect.gen(function* () {
          const state = dir();
          const fake = spawnFake(MANAGER, [], listed, [], launched);
          const sleeps: number[] = [];
          const result = yield* withProc(
            inEnv(
              spawn(
                yield* withDefaultHarness(state, "claude"),
                spawnOptions({ cwd: state }),
                fastWait(sleeps),
              ),
              ENV,
            ),
            fake.layer,
          );
          expect({ ...result, session: "" }).toEqual({
            name: "tasks-coordinator",
            domain: "tasks",
            terminal: "t7",
            space: "sp9",
            harness: "claude",
            session: "",
            backlog: {
              path: tasksDocument(state),
              created: true,
              owned: state,
              items: [],
              present: [],
            },
            watcher: null,
            ...fields,
            timeoutMs: 3,
          });
          expect(spawnOutput(result).at(-1)).toBe(line);
          expect(sleeps).toEqual([1, 1]);
          expect(tailAfterRename(fake.calls.map((call) => call.argv))).toEqual([
            ...polls,
            ...polls,
            ...polls,
          ]);
        }),
    );

    it.effect(
      "counts only a watcher the new terminal started, not a stale one of another owner",
      () =>
        Effect.gen(function* () {
          const state = dir();
          const stale = { address: "t-old", state: "live", parent: "t3" };
          const onlyStale = yield* withProc(
            inEnv(
              spawn(
                yield* withDefaultHarness(state, "claude"),
                spawnOptions({ cwd: state }),
                fastWait([]),
              ),
              ENV,
            ),
            spawnFake(MANAGER, [], [], [stale], {
              address: "t7",
              state: "live",
              status: { state: "working" },
            }).layer,
          );
          expect([onlyStale.status, onlyStale.watcher]).toEqual(["working", null]);
          const both = yield* withProc(
            inEnv(
              spawn(
                yield* withDefaultHarness(dir(), "claude"),
                spawnOptions({ cwd: state }),
                fastWait([]),
              ),
              ENV,
            ),
            spawnFake(MANAGER, [], [], [stale, { address: "t-new", state: "live", parent: "t7" }])
              .layer,
          );
          expect([both.status, both.watcher]).toEqual(["ready", "t-new"]);
        }),
    );

    it.effect("stops waiting once the new terminal is gone", () =>
      Effect.gen(function* () {
        const state = dir();
        const fake = spawnFake(MANAGER, [], [], [], { address: "t7", state: "exited" });
        const sleeps: number[] = [];
        const result = yield* withProc(
          inEnv(
            spawn(
              yield* withDefaultHarness(state, "claude"),
              spawnOptions({ cwd: state }),
              fastWait(sleeps),
            ),
            ENV,
          ),
          fake.layer,
        );
        expect([result.status, result.watcher]).toEqual(["gone", null]);
        expect(spawnOutput(result).at(-1)).toBe(
          "not ready: tasks-coordinator (t7) is gone, it ended before arming its watcher",
        );
        expect(sleeps).toEqual([]);
        expect(tailAfterRename(fake.calls.map((call) => call.argv))).toEqual([watcherList, t7Get]);
      }),
    );
  });
});

const endLabels = {
  "fleet.domain": "app",
  "fleet.session": "s-1",
  "fleet.task": "fix a",
  "fleet.harness": "pi",
  "fleet.worktree": "/nonexistent/wt",
  "fleet.branch": "wyattjoh/fix-a",
  "fleet.base": "0123456789abcdef0123456789abcdef01234567",
  "fleet.space": "sp1",
};

const endAnswers = (argv: readonly string[]): RunOutput =>
  argv[1] === "get"
    ? ok(
        terminal({
          status: { state: "idle" },
          status_ms: 0,
          labels: endLabels,
          cwd: "/nonexistent/wt",
        }),
      )
    : ok("{}");

describe("resume policy", () => {
  it.effect(
    "refuses a disabled recorded harness before touching the ended record or live fleet",
    () =>
      Effect.gen(function* () {
        const state = dir();
        const cfg = yield* config(state);
        const recordPath = yield* writeEnded(state, {
          name: "fix-a",
          domain: "app",
          session: "s-1",
          program: "pi",
          cwd: state,
          ended_at: "2026-11-17T00:00:00.000Z",
        });
        yield* setHarnessPolicy(cfg, {
          scope: "global",
          domain: undefined,
          selection: { enabled: ["claude"], default: "claude" },
          expectedRevision: 0,
          json: true,
        });
        const fake = fakeProc(() => {
          throw new Error("resume must refuse before any Herdr call");
        });
        const error = yield* failureIn(resumeDelegate(cfg, "fix-a", undefined), fake.layer);
        expect(messageOf(error)).toBe(
          "cannot resume fix-a: its recorded harness pi is disabled by global policy for app; enable it explicitly before resuming",
        );
        expect(fake.calls).toEqual([]);
        expect(existsSync(recordPath)).toBe(true);
      }),
  );

  it.effect("refuses a recorded machine the policy now disables", () =>
    Effect.gen(function* () {
      const state = dir();
      const cfg = yield* config(state);
      yield* writeEnded(state, {
        name: "fix-b",
        domain: "app",
        session: "s-2",
        program: "pi",
        cwd: state,
        machine: "fake-remote",
        ended_at: "2026-11-17T00:00:00.000Z",
      });
      yield* setHarnessPolicy(cfg, {
        scope: "global",
        domain: undefined,
        selection: { machines: { enabled: [FAKE_CORE], default: null } },
        expectedRevision: 0,
        json: true,
      });
      const fake = fakeProc(() => ok(""));
      const error = yield* failureIn(resumeDelegate(cfg, "fix-b", undefined), fake.layer);
      expect(messageOf(error)).toBe(
        "cannot resume fix-b: its machine fake-remote is disabled by global policy for app; enable it explicitly before resuming",
      );
    }),
  );
});

describe("endDelegate", () => {
  it.effect("refuses a working delegate without --now", () =>
    Effect.gen(function* () {
      const fake = fakeProc(() =>
        ok(terminal({ status: { state: "working" }, labels: endLabels })),
      );
      const error = yield* failureIn(endDelegate(yield* config(dir()), "fix-a", false), fake.layer);
      expect(messageOf(error)).toBe("fix-a is working; wait for it to settle, or pass --now");
    }),
  );

  it.effect("writes the ended record, ends the terminal and closes its space", () =>
    Effect.gen(function* () {
      const state = dir();
      const fake = fakeProc(endAnswers);
      const lines = yield* withProc(endDelegate(yield* config(state), "fix-a", false), fake.layer);
      expect(lines[1]).toBe(
        "worktree, branch and session stay; resume with: coordinate resume fix-a",
      );
      const files = readdirSync(join(state, "ended"));
      expect(files).toEqual(["s-1.json"]);
      const record = JSON.parse(readFileSync(join(state, "ended", "s-1.json"), "utf8"));
      expect([
        record.program,
        record.cwd,
        record.branch,
        record.base_sha,
        record.space,
        record.machine,
      ]).toEqual([
        "pi",
        "/nonexistent/wt",
        "wyattjoh/fix-a",
        endLabels["fleet.base"],
        true,
        FAKE_CORE,
      ]);
      expect(fake.calls.map((call) => call.argv.slice(0, 3).join(" "))).toEqual([
        "hc get fix-a",
        "hc server status",
        "git -c commit.gpgsign=false",
        "lsof -d cwd,txt",
        "ps -axww -o",
        "hc kill t2",
        "hc rm t2",
        "herdr-app do space.close",
        "lsof -d cwd,txt",
        "ps -axww -o",
      ]);
    }),
  );

  it.effect(
    "stops what the delegate left running: its terminal's tree and its worktree's orphans",
    () =>
      Effect.gen(function* () {
        const state = dir();
        const HOLD = "/Apps/Herdr Core.app/Contents/MacOS/herdr-core hold --socket /s.sock";
        const machine = processMachine(
          [
            { pid: 5, ppid: 1, args: HOLD, cwd: "/" },
            { pid: 10, ppid: 5, args: "pi --session s-1", cwd: "/nonexistent/wt" },
            { pid: 11, ppid: 10, args: "chrome --headless --remote-debugging-port=9333", cwd: "/" },
            { pid: 20, ppid: 1, args: "pnpm dev", cwd: "/nonexistent/wt" },
            { pid: 60, ppid: 5, args: "sh preview", cwd: "/nonexistent/wt" },
          ],
          { TERM: [11] },
          endAnswers,
        );
        const fake = fakeProc((argv) => {
          if (argv[0] === "hc" && argv[1] === "get")
            return ok(
              terminal({
                status: { state: "idle" },
                status_ms: 0,
                labels: endLabels,
                cwd: "/nonexistent/wt",
                pid: 10,
              }),
            );
          const out = machine.answer(argv);
          return argv[0] === "lsof"
            ? { ...out, stdout: out.stdout.replace("c/Apps/Herdr", "cherdr-core") }
            : out;
        });
        const lines = yield* withProc(
          endDelegate(yield* config(state), "fix-a", false, undefined, {
            graceMs: 0,
            pollMs: 0,
            selfPid: "999999",
          }),
          fake.layer,
        );
        expect(lines.slice(2)).toEqual([
          "processes of fix-a:",
          "  stopped 10 pi --session s-1",
          "  stopped 11 chrome --headless --remote-debugging-port=9333 (SIGKILL)",
          "  stopped 20 pnpm dev",
        ]);
        expect([...machine.alive].toSorted()).toEqual([5, 60]);
      }),
  );

  it.effect("still ends the delegate when the process scan fails", () =>
    Effect.gen(function* () {
      const fake = fakeProc((argv) =>
        argv[0] === "lsof" ? { exitCode: 2, stdout: "", stderr: "lsof: boom" } : endAnswers(argv),
      );
      const lines = yield* withProc(endDelegate(yield* config(dir()), "fix-a", false), fake.layer);
      expect(lines.slice(1)).toEqual([
        "worktree, branch and session stay; resume with: coordinate resume fix-a",
        "stopped no processes: the process scan failed (lsof: boom)",
      ]);
    }),
  );

  it.effect("still ends the delegate when the Linux /proc scan fails", () =>
    Effect.gen(function* () {
      const fake = fakeProc(
        (argv) =>
          argv[0] === "sh" ? { exitCode: 1, stdout: "", stderr: "sh: boom" } : endAnswers(argv),
        { core: FAKE_CORE, platform: "linux" },
      );
      const lines = yield* withProc(endDelegate(yield* config(dir()), "fix-a", false), fake.layer);
      expect(lines.slice(1)).toEqual([
        "worktree, branch and session stay; resume with: coordinate resume fix-a",
        "stopped no processes: the process scan failed (sh: boom)",
      ]);
      expect(fake.calls.filter((call) => call.argv[0] === "lsof")).toEqual([]);
    }),
  );

  it.effect(
    "leaves the folder's orphans alone for a delegate coordinate made no worktree for",
    () =>
      Effect.gen(function* () {
        const attached = Object.fromEntries(
          Object.entries(endLabels).filter(([key]) => key !== "fleet.base"),
        );
        const machine = processMachine(
          [{ pid: 20, ppid: 1, args: "pnpm dev", cwd: "/nonexistent/wt" }],
          {},
          endAnswers,
        );
        const fake = fakeProc((argv) =>
          argv[0] === "hc" && argv[1] === "get"
            ? ok(terminal({ status: { state: "idle" }, labels: attached, cwd: "/nonexistent/wt" }))
            : machine.answer(argv),
        );
        const lines = yield* withProc(
          endDelegate(yield* config(dir()), "fix-a", false),
          fake.layer,
        );
        expect(lines.slice(2)).toEqual(["no processes of fix-a were left running"]);
        expect(machine.kills).toEqual([]);
      }),
  );

  it.effect(
    "still ends a remote delegate when its machine's process scan fails, touching no local process",
    () =>
      Effect.gen(function* () {
        const fake = fakeProc((argv) =>
          argv[0] === "hc" && argv[1] === "get"
            ? ok(
                terminal({
                  address: "fake-remote/t2",
                  status: { state: "idle" },
                  status_ms: 0,
                  labels: endLabels,
                  cwd: "/nonexistent/wt",
                  pid: 10,
                }),
              )
            : ok("{}"),
        );
        const state = dir();
        const lines = yield* withProc(
          endDelegate(yield* config(state), "fix-a", false),
          fake.layer,
        );
        expect(lines.slice(2)).toEqual([
          "stopped no processes on fake-remote: the process scan failed (no processes read on fake-remote)",
        ]);
        const record = JSON.parse(readFileSync(join(state, "ended", "s-1.json"), "utf8"));
        expect(record.machine).toBe("fake-remote");
        expect(
          fake.calls.filter((call) => ["lsof", "ps", "kill"].includes(call.argv[0] ?? "")),
        ).toEqual([]);
      }),
  );
});

describe("listIdle", () => {
  it.effect("lists settled delegates quiet past quiet_hours", () =>
    Effect.gen(function* () {
      const fake = fakeProc((argv) =>
        argv[1] === "ls"
          ? ok('{"terminals":[{"address":"t2","state":"live"},{"address":"t3","state":"live"}]}')
          : argv[2] === "t2"
            ? ok(
                terminal({
                  status: { state: "idle" },
                  status_ms: 0,
                  labels: { "fleet.domain": "app" },
                }),
              )
            : ok(
                terminal({
                  address: "t3",
                  name: "busy",
                  status: { state: "working" },
                  status_ms: 0,
                  labels: { "fleet.domain": "app" },
                }),
              ),
      );
      expect(
        yield* withProc(listIdle(yield* config(dir()), "app", 2 * 3_600_000), fake.layer),
      ).toEqual(["fix-a (t2) idle for 2h: coordinate end fix-a"]);
    }),
  );
});
