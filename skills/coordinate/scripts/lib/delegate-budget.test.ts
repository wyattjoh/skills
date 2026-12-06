import { afterAll, afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hostname } from "node:os";
import { Effect } from "effect";
import { itemAdd } from "./backlog-doc.ts";
import { resolveConfig } from "./config.ts";
import { g, initRepo, tempDir, withProc, failureIn, inEnv } from "./fixture.ts";
import { delegate, start, type DelegateOptions } from "./lifecycle.ts";
import { FAKE_CORE, fakeProc, ok, type RunOutput } from "./proc.ts";
import { capacityQueuePath, enqueueCapacityWait, readCapacityQueue } from "./capacity-queue.ts";
import {
  DEFAULT_DELEGATE_ROLES,
  HarnessPolicyError,
  harnessPolicyPath,
  setHarnessPolicy,
} from "./harness-policy.ts";
import { liveDelegateCount } from "./delegate-capacity.ts";
import type { ListedTerminal } from "./herdr.ts";

const dirs: string[] = [];
const dir = () => {
  const made = tempDir();
  dirs.push(made);
  return made;
};
afterAll(() => {
  for (const made of dirs) rmSync(made, { recursive: true, force: true });
});

const NOW = "2026-11-18T10:00:00.000Z";
const config = (
  state: string,
  budget = 2,
  cores = 8,
  machineBudgets: Record<string, number> = {},
) =>
  resolveConfig(
    {
      backlog_dir: join(state, "backlogs"),
      state_dir: state,
      max_fleet_delegates: budget,
      ...(Object.keys(machineBudgets).length === 0
        ? {}
        : { max_fleet_delegates_by_machine: machineBudgets }),
    },
    "/config.json",
    cores,
  );
const configFromMachineCores = (state: string, cores = 8) =>
  resolveConfig({ backlog_dir: join(state, "backlogs"), state_dir: state }, "/config.json", cores);
const COORDINATOR = { "fleet.role": "coordinator", "fleet.domain": "app" };
const DELEGATE = { "fleet.domain": "app", "fleet.session": "s-parent" };

const options = (fields: Partial<DelegateOptions> = {}): DelegateOptions => ({
  name: "new-delegate",
  task: "native gate work",
  repo: undefined,
  cwd: undefined,
  base: undefined,
  harness: "pi",
  model: undefined,
  role: "implementer",
  effort: undefined,
  message: { kind: "skill", skill: "implement", args: "" },
  space: false,
  domain: undefined,
  item: undefined,
  overBudget: false,
  queueIfFull: false,
  retryQueued: false,
  machine: undefined,
  ...fields,
});

const withItem = (
  state: string,
  budget: number | null = 2,
  cores = 8,
  machineBudgets: Record<string, number> = {},
  callerAddress = "t1",
) =>
  Effect.gen(function* () {
    const cfg =
      budget === null
        ? yield* configFromMachineCores(state, cores)
        : yield* config(state, budget, cores, machineBudgets);
    const setup = fleet(COORDINATOR, [], callerAddress);
    yield* withProc(inEnv(start(cfg, "app"), { HC_TERMINAL_ID: callerAddress }), setup.layer);
    yield* withProc(itemAdd(cfg, "app", { title: "native gate work", json: false, now: NOW }));
    return { cfg, path: join(state, "backlogs", "app.json") };
  });

const terminalDoc = (address: string, labels: Record<string, string>) => ({
  address,
  name: address === "t1" ? "caller" : address,
  cwd: "/tmp",
  state: "live",
  labels,
  status: { app: "pi", state: "working" },
});

const fleet = (
  callerLabels: Record<string, string>,
  delegates: ReadonlyArray<{ address: string; domain: string }>,
  callerAddress = "t1",
  coreAnswers: Record<string, RunOutput> = {},
  where: { core?: string; machines?: ReadonlyArray<{ name: string; state: string }> } = {},
) => {
  const terminals = new Map<string, ReturnType<typeof terminalDoc>>([
    [callerAddress, terminalDoc(callerAddress, callerLabels)],
    ...delegates.map(
      ({ address, domain }) =>
        [
          address,
          terminalDoc(address, { "fleet.domain": domain, "fleet.session": `s-${address}` }),
        ] as const,
    ),
  ]);
  const fake = fakeProc(
    (argv): RunOutput => {
      if (argv[0] === "hc" && argv[1] === "ls" && argv.includes("coordinate.watch-domain=app"))
        return ok('{"terminals":[]}');
      if (argv[0] === "hc" && argv[1] === "ls")
        return ok(
          JSON.stringify({
            terminals: [...terminals.values()].map((terminal) => ({
              address: terminal.address,
              name: terminal.name,
              state: "live",
            })),
            machines: where.machines ?? [{ name: "fake-remote", state: "connected" }],
          }),
        );
      if (argv[0] === "hc" && argv[1] === "get") {
        const terminal = terminals.get(argv[2] ?? "");
        return terminal
          ? ok(JSON.stringify(terminal))
          : { exitCode: 1, stdout: "", stderr: "not found" };
      }
      if (argv[0] === "hc" && argv[1] === "exec") {
        const machine = argv[argv.indexOf("--on") + 1] ?? "";
        return coreAnswers[machine] ?? { exitCode: 1, stdout: "", stderr: "machine unavailable" };
      }
      if (argv[0] === "hc" && argv[1] === "run") {
        const address = "t-new";
        const labels: Record<string, string> = {};
        for (let index = 0; index < argv.length; index += 1) {
          if (argv[index] !== "--label") continue;
          const [key, value] = argv[index + 1]?.split("=", 2) ?? [];
          if (key && value) labels[key] = value;
        }
        terminals.set(address, terminalDoc(address, labels));
        return ok(JSON.stringify({ address }));
      }
      if (argv[0] === "hc" && argv[1] === "label") return ok("{}");
      if (argv[0] === "herdr-app") return ok("{}");
      throw new Error(`unexpected command: ${argv.join(" ")}`);
    },
    { core: where.core ?? FAKE_CORE },
  );
  return fake;
};

let originalTerminal: string | undefined;
beforeEach(() => {
  originalTerminal = process.env.HC_TERMINAL_ID;
  process.env.HC_TERMINAL_ID = "t1";
});
afterEach(() => {
  if (originalTerminal === undefined) delete process.env.HC_TERMINAL_ID;
  else process.env.HC_TERMINAL_ID = originalTerminal;
});

describe("fleet delegate budget", () => {
  it.effect("starts under budget", () =>
    Effect.gen(function* () {
      const state = dir();
      const { cfg } = yield* withItem(state);
      const fake = fleet(COORDINATOR, [
        { address: "t2", domain: "app" },
        { address: "fake-remote/t3", domain: "app" },
      ]);
      const lines = yield* withProc(
        delegate(cfg, options({ cwd: state, item: "i1" }), () => 3),
        fake.layer,
      );
      expect(lines.slice(0, 2)).toEqual([
        "role implementer on pi has no model configured; using the pi default model",
        "started new-delegate (t-new)",
      ]);
      expect(fake.calls.filter(({ argv }) => argv[1] === "run").length).toBe(1);
    }),
  );

  it.effect("refuses at budget without changing the item or creating a worktree", () =>
    Effect.gen(function* () {
      const state = dir();
      const { cfg, path } = yield* withItem(state);
      const before = readFileSync(path, "utf8");
      const repo = initRepo();
      dirs.push(repo);
      const fake = fleet(COORDINATOR, [
        { address: "t2", domain: "app" },
        { address: "t3", domain: "infra" },
        { address: "fake-remote/t4", domain: "app" },
      ]);
      const error = yield* failureIn(
        delegate(cfg, options({ repo, item: "i1" }), () => 3),
        fake.layer,
      );
      expect(error instanceof Error ? error.message : String(error)).toBe(
        `machine ${FAKE_CORE} has 2 live delegates (budget 2); refusing new-delegate for item i1; pass --over-budget to start anyway`,
      );
      expect(readFileSync(path, "utf8")).toBe(before);
      expect(existsSync(join(repo, ".claude", "worktrees", "new-delegate"))).toBe(false);
      expect(g(repo, "branch", "--format=%(refname:short)")).toBe("main");
      expect(fake.calls.filter(({ argv }) => argv[1] === "run").length).toBe(0);
    }),
  );

  it.effect("uses the target remote machine's cores and counts only its delegates", () =>
    Effect.gen(function* () {
      const state = dir();
      const callerAddress = "fake-remote/t1";
      const { cfg } = yield* withItem(state, null, 8, {}, callerAddress);
      process.env.HC_TERMINAL_ID = callerAddress;
      const elsewhere = Array.from({ length: 7 }, (_, index) => ({
        address: `t${index + 3}`,
        domain: "infra",
      }));
      const fake = fleet(
        COORDINATOR,
        [
          { address: "fake-remote/t2", domain: "app" },
          { address: "fake-remote/t3", domain: "infra" },
          ...elsewhere,
        ],
        callerAddress,
        { "fake-remote": ok("32") },
      );
      const lines = yield* withProc(
        delegate(cfg, options({ cwd: state, item: "i1" }), () => 3),
        fake.layer,
      );
      expect(lines[1]).toBe("started new-delegate (t-new)");
      expect(fake.calls.filter(({ argv }) => argv[1] === "exec").length).toBe(1);
      expect(fake.calls.filter(({ argv }) => argv[1] === "run").length).toBe(1);
    }),
  );

  describe("a coordinator on fake-remote", () => {
    const onFakeRemote = [
      { address: "t2", domain: "app" },
      { address: "t3", domain: "infra" },
      { address: "finbar/t4", domain: "app" },
      { address: "finbar/t5", domain: "app" },
      { address: "finbar/t6", domain: "infra" },
    ];
    const fakeRemoteFleet = () =>
      fleet(
        COORDINATOR,
        onFakeRemote,
        "t1",
        {},
        {
          core: "fake-remote",
          machines: [{ name: "finbar", state: "connected" }],
        },
      );

    it.effect(
      "launches local delegates on fake-remote by default, under fake-remote's own budget",
      () =>
        Effect.gen(function* () {
          const state = dir();
          const { cfg } = yield* withItem(state, 2, 8, { "fake-remote": 3, finbar: 1 });
          const fake = fakeRemoteFleet();
          const lines = yield* withProc(
            delegate(cfg, options({ cwd: state, item: "i1" }), () => 3),
            fake.layer,
          );
          expect(lines[1]).toBe("started new-delegate (t-new)");
          const runs = fake.calls.filter(({ argv }) => argv[1] === "run");
          expect(runs.map(({ argv }) => argv.includes("--on"))).toEqual([false]);
        }),
    );

    it.effect("refuses at budget counting only fake-remote's live delegates", () =>
      Effect.gen(function* () {
        const state = dir();
        const { cfg } = yield* withItem(state, 2, 8, { "fake-remote": 2, finbar: 9 });
        const error = yield* failureIn(
          delegate(cfg, options({ cwd: state, item: "i1" }), () => 3),
          fakeRemoteFleet().layer,
        );
        expect(error instanceof Error ? error.message : String(error)).toBe(
          "machine fake-remote has 2 live delegates (budget 2); refusing new-delegate for item i1; pass --over-budget to start anyway",
        );
      }),
    );
  });

  it.effect(
    "refuses to count a remote target Herdr lists as not connected rather than count none",
    () =>
      Effect.gen(function* () {
        const state = dir();
        const callerAddress = "fake-remote/t1";
        const { cfg } = yield* withItem(state, 2, 8, {}, callerAddress);
        process.env.HC_TERMINAL_ID = callerAddress;
        const fake = fleet(
          COORDINATOR,
          [],
          callerAddress,
          {},
          {
            machines: [{ name: "fake-remote", state: "disconnected" }],
          },
        );
        const error = yield* failureIn(
          delegate(cfg, options({ cwd: state, item: "i1" }), () => 3),
          fake.layer,
        );
        expect(error instanceof Error ? error.message : String(error)).toBe(
          "cannot count live delegates on machine fake-remote: Herdr lists it as disconnected; refusing new-delegate for item i1",
        );
        expect(fake.calls.filter(({ argv }) => argv[1] === "run").length).toBe(0);
      }),
  );

  it.effect.each(["local", hostname(), FAKE_CORE])(
    "applies a per-machine budget keyed by %s to this core's Herdr machine name",
    (key) =>
      Effect.gen(function* () {
        const state = dir();
        const { cfg } = yield* withItem(state, 2, 8, { [key]: 1 });
        const fake = fleet(COORDINATOR, [{ address: "t2", domain: "app" }]);
        const error = yield* failureIn(
          delegate(cfg, options({ cwd: state, item: "i1" }), () => 3),
          fake.layer,
        );
        expect(error instanceof Error ? error.message : String(error)).toBe(
          `machine ${FAKE_CORE} has 1 live delegates (budget 1); refusing new-delegate for item i1; pass --over-budget to start anyway`,
        );
      }),
  );

  it.effect.each<[Record<string, number>, number]>([
    [{ local: 5, [hostname()]: 4, [FAKE_CORE]: 1 }, 1],
    [{ local: 5, [hostname()]: 1 }, 1],
  ])("prefers the Herdr name, then the hostname, then local (%o)", ([budgets, expected]) =>
    Effect.gen(function* () {
      const state = dir();
      const { cfg } = yield* withItem(state, 2, 8, budgets);
      const fake = fleet(COORDINATOR, [{ address: "t2", domain: "app" }]);
      const error = yield* failureIn(
        delegate(cfg, options({ cwd: state, item: "i1" }), () => 3),
        fake.layer,
      );
      expect(error instanceof Error ? error.message : String(error)).toBe(
        `machine ${FAKE_CORE} has 1 live delegates (budget ${expected}); refusing new-delegate for item i1; pass --over-budget to start anyway`,
      );
    }),
  );

  it.effect("labels a new delegate with this core's Herdr machine name", () =>
    Effect.gen(function* () {
      const state = dir();
      const { cfg } = yield* withItem(state);
      const fake = fleet(COORDINATOR, []);
      yield* withProc(
        delegate(cfg, options({ cwd: state, item: "i1" }), () => 3),
        fake.layer,
      );
      const run = fake.calls.find(({ argv }) => argv[1] === "run");
      expect(run?.argv).toContain(`fleet.machine=${FAKE_CORE}`);
    }),
  );

  it.effect("retries a queue entry keyed by the OS hostname as this core's entry", () =>
    Effect.gen(function* () {
      const state = dir();
      const { cfg } = yield* withItem(state);
      yield* withProc(enqueueCapacityWait(cfg, "app", { item: "i1", machine: hostname() }));
      const available = fleet(COORDINATOR, []);
      const lines = yield* withProc(
        delegate(cfg, options({ cwd: state, item: "i1", retryQueued: true }), () => 3),
        available.layer,
      );
      expect(lines).toEqual([
        "role implementer on pi has no model configured; using the pi default model",
        "started new-delegate (t-new)",
        "filed new-delegate under i1 [delegated]",
      ]);
      expect((yield* withProc(readCapacityQueue(cfg, "app"))).entries).toEqual([]);
    }),
  );

  it.effect("refuses a delegate launch when this core's Herdr machine name cannot be read", () =>
    Effect.gen(function* () {
      const state = dir();
      const { cfg } = yield* withItem(state);
      const fake = fakeProc(
        (argv) => {
          if (argv[1] === "get") return ok(JSON.stringify(terminalDoc("t1", COORDINATOR)));
          if (argv[1] === "server")
            return { exitCode: 1, stdout: "", stderr: "herdr-core is not answering" };
          throw new Error(`unexpected command: ${argv.join(" ")}`);
        },
        { core: undefined },
      );
      const error = yield* failureIn(
        delegate(cfg, options({ cwd: state, item: "i1" }), () => 3),
        fake.layer,
      );
      expect(error instanceof Error ? error.message : String(error)).toBe(
        "herdr-core is not answering",
      );
      expect(fake.calls.filter(({ argv }) => argv[1] === "run").length).toBe(0);
    }),
  );

  it.effect("uses a configured target-machine override instead of reading remote cores", () =>
    Effect.gen(function* () {
      const state = dir();
      const callerAddress = "fake-remote/t1";
      const { cfg } = yield* withItem(state, 2, 8, { "fake-remote": 1 }, callerAddress);
      process.env.HC_TERMINAL_ID = callerAddress;
      const fake = fleet(
        COORDINATOR,
        [{ address: "fake-remote/t2", domain: "app" }],
        callerAddress,
      );
      const error = yield* failureIn(
        delegate(cfg, options({ cwd: state, item: "i1" }), () => 3),
        fake.layer,
      );
      expect(error instanceof Error ? error.message : String(error)).toBe(
        "machine fake-remote has 1 live delegates (budget 1); refusing new-delegate for item i1; pass --over-budget to start anyway",
      );
      expect(fake.calls.filter(({ argv }) => argv[1] === "exec").length).toBe(0);
    }),
  );

  it.effect(
    "falls back to the configured default and warns once when remote cores are unavailable",
    () =>
      Effect.gen(function* () {
        const state = dir();
        const callerAddress = "fake-remote/t1";
        const { cfg } = yield* withItem(state, null, 8, {}, callerAddress);
        process.env.HC_TERMINAL_ID = callerAddress;
        const fake = fleet(
          COORDINATOR,
          [{ address: "fake-remote/t2", domain: "app" }],
          callerAddress,
        );
        const lines = yield* withProc(
          delegate(cfg, options({ cwd: state, item: "i1" }), () => 3),
          fake.layer,
        );
        const warning =
          "warning: could not read core count for machine fake-remote; using configured max_fleet_delegates default 2";
        expect(lines.slice(0, 3)).toEqual([
          warning,
          "role implementer on pi has no model configured; using the pi default model",
          "started new-delegate (t-new)",
        ]);
        expect(lines.filter((line) => line === warning).length).toBe(1);
      }),
  );

  it.effect("includes the core-read fallback when refusing at the configured default", () =>
    Effect.gen(function* () {
      const state = dir();
      const callerAddress = "fake-remote/t1";
      const { cfg } = yield* withItem(state, null, 8, {}, callerAddress);
      process.env.HC_TERMINAL_ID = callerAddress;
      const fake = fleet(
        COORDINATOR,
        [
          { address: "fake-remote/t2", domain: "app" },
          { address: "fake-remote/t3", domain: "infra" },
        ],
        callerAddress,
      );
      const error = yield* failureIn(
        delegate(cfg, options({ cwd: state, item: "i1" }), () => 3),
        fake.layer,
      );
      expect(error instanceof Error ? error.message : String(error)).toBe(
        "machine fake-remote has 2 live delegates (budget 2); refusing new-delegate for item i1; pass --over-budget to start anyway; warning: could not read core count for machine fake-remote; using configured max_fleet_delegates default 2",
      );
      expect(fake.calls.filter(({ argv }) => argv[1] === "run").length).toBe(0);
    }),
  );

  it.effect("uses an enabled configured default when a new launch omits --harness", () =>
    Effect.gen(function* () {
      const state = dir();
      const { cfg } = yield* withItem(state);
      yield* setHarnessPolicy(cfg, {
        scope: "global",
        domain: undefined,
        selection: { enabled: ["claude"], default: "claude" },
        expectedRevision: 0,
        json: true,
      });
      const fake = fleet(COORDINATOR, []);
      yield* withProc(
        delegate(cfg, options({ cwd: state, item: "i1", harness: undefined }), () => 3),
        fake.layer,
      );
      const run = fake.calls.find(({ argv }) => argv[1] === "run");
      expect(run?.argv).toContain("fleet.harness=claude");
      expect(run?.argv).toContain("claude");
    }),
  );

  it.effect("requires coordinators to name a configured role", () =>
    Effect.gen(function* () {
      const state = dir();
      const { cfg } = yield* withItem(state);
      const fake = fleet(COORDINATOR, []);
      const error = yield* failureIn(
        delegate(cfg, options({ cwd: state, item: "i1", role: undefined }), () => 3),
        fake.layer,
      );
      expect(error instanceof Error ? error.message : String(error)).toBe(
        "coordinator delegates require --role: available roles: implementer, reviewer, researcher, retro",
      );
      expect(fake.calls.filter(({ argv }) => argv[1] === "run")).toEqual([]);
    }),
  );

  it.effect("refuses a role that is not configured before launching", () =>
    Effect.gen(function* () {
      const state = dir();
      const { cfg } = yield* withItem(state);
      const fake = fleet(COORDINATOR, []);
      const error = yield* failureIn(
        delegate(cfg, options({ cwd: state, item: "i1", role: "unknown" }), () => 3),
        fake.layer,
      );
      expect(error instanceof Error ? error.message : String(error)).toBe(
        "unknown delegate role unknown for app; available roles: implementer, reviewer, researcher, retro",
      );
      expect(fake.calls.filter(({ argv }) => argv[1] === "run")).toEqual([]);
    }),
  );

  it.effect("uses the harness default and reports it when a role has no mapping", () =>
    Effect.gen(function* () {
      const state = dir();
      const { cfg } = yield* withItem(state);
      const fake = fleet(COORDINATOR, []);
      const lines = yield* withProc(
        delegate(cfg, options({ cwd: state, item: "i1", role: "reviewer" }), () => 3),
        fake.layer,
      );
      const run = fake.calls.find(({ argv }) => argv[1] === "run");
      expect(run?.argv.includes("--model")).toBe(false);
      expect(lines).toContain(
        "role reviewer on pi has no model configured; using the pi default model",
      );
    }),
  );

  it.effect("uses a role's harness model unless --model overrides it", () =>
    Effect.gen(function* () {
      const state = dir();
      const { cfg } = yield* withItem(state);
      const roles = DEFAULT_DELEGATE_ROLES.map((role) =>
        role.name === "implementer"
          ? { ...role, models: { pi: "openai/gpt-5", claude: undefined } }
          : role,
      );
      yield* setHarnessPolicy(cfg, {
        scope: "global",
        domain: undefined,
        selection: { roles },
        expectedRevision: 0,
        json: true,
      });
      const fake = fleet(COORDINATOR, []);
      const lines = yield* withProc(
        delegate(cfg, options({ cwd: state, item: "i1", role: "implementer" }), () => 3),
        fake.layer,
      );
      const run = fake.calls.find(({ argv }) => argv[1] === "run");
      expect(run?.argv).toContain("openai/gpt-5");
      expect(lines).toContain("role implementer on pi: using model openai/gpt-5");

      const overrideState = dir();
      const { cfg: overrideConfig } = yield* withItem(overrideState);
      yield* setHarnessPolicy(overrideConfig, {
        scope: "global",
        domain: undefined,
        selection: { roles },
        expectedRevision: 0,
        json: true,
      });
      const overrideFake = fleet(COORDINATOR, []);
      const overrideLines = yield* withProc(
        delegate(
          overrideConfig,
          options({
            cwd: overrideState,
            item: "i1",
            role: "implementer",
            model: "openai/gpt-4.1",
          }),
          () => 3,
        ),
        overrideFake.layer,
      );
      expect(overrideFake.calls.find(({ argv }) => argv[1] === "run")?.argv).toContain(
        "openai/gpt-4.1",
      );
      expect(overrideLines).toContain(
        "role implementer on pi: --model openai/gpt-4.1 overrides its role model",
      );
    }),
  );

  it.effect("defaults child review and retro skills to their named roles", () =>
    Effect.gen(function* () {
      const state = dir();
      const { cfg } = yield* withItem(state);
      const roles = DEFAULT_DELEGATE_ROLES.map((role) =>
        role.name === "reviewer"
          ? { ...role, models: { pi: "openai/gpt-4.1", claude: undefined } }
          : role.name === "retro"
            ? { ...role, models: { pi: "anthropic/claude-sonnet-4", claude: undefined } }
            : role,
      );
      yield* setHarnessPolicy(cfg, {
        scope: "global",
        domain: undefined,
        selection: { roles },
        expectedRevision: 0,
        json: true,
      });
      const reviewFleet = fleet(DELEGATE, []);
      const review = yield* withProc(
        delegate(
          cfg,
          options({
            cwd: state,
            domain: "app",
            role: undefined,
            message: { kind: "skill", skill: "pr-review", args: "" },
          }),
          () => 3,
        ),
        reviewFleet.layer,
      );
      expect(reviewFleet.calls.find(({ argv }) => argv[1] === "run")?.argv).toContain(
        "openai/gpt-4.1",
      );
      expect(review).toContain("role reviewer on pi: using model openai/gpt-4.1");

      const retroState = dir();
      const { cfg: retroConfig } = yield* withItem(retroState);
      yield* setHarnessPolicy(retroConfig, {
        scope: "global",
        domain: undefined,
        selection: { roles },
        expectedRevision: 0,
        json: true,
      });
      const retroFleet = fleet(DELEGATE, []);
      const retro = yield* withProc(
        delegate(
          retroConfig,
          options({
            cwd: retroState,
            domain: "app",
            role: undefined,
            message: { kind: "skill", skill: "retro", args: "" },
          }),
          () => 3,
        ),
        retroFleet.layer,
      );
      expect(retroFleet.calls.find(({ argv }) => argv[1] === "run")?.argv).toContain(
        "anthropic/claude-sonnet-4",
      );
      expect(retro).toContain("role retro on pi: using model anthropic/claude-sonnet-4");
    }),
  );

  it.effect("refuses an omitted harness in legacy state before launch side effects", () =>
    Effect.gen(function* () {
      const state = dir();
      const { cfg, path } = yield* withItem(state);
      const before = readFileSync(path, "utf8");
      const fake = fleet(COORDINATOR, []);
      const error = yield* failureIn(
        delegate(cfg, options({ cwd: state, item: "i1", harness: undefined }), () => 3),
        fake.layer,
      );
      expect(error instanceof Error ? error.message : String(error)).toBe(
        "no harness was selected for app: pass --harness pi|claude or configure an enabled default with coordinate harness-policy",
      );
      expect(fake.calls.filter(({ argv }) => argv[1] === "run")).toEqual([]);
      expect(readFileSync(path, "utf8")).toBe(before);
    }),
  );

  it.effect("fails closed on malformed policy before creating a worktree or launching", () =>
    Effect.gen(function* () {
      const state = dir();
      const { cfg, path: backlogPath } = yield* withItem(state);
      const before = readFileSync(backlogPath, "utf8");
      const policyPath = harnessPolicyPath(state);
      writeFileSync(policyPath, "{");
      const repo = initRepo();
      dirs.push(repo);
      const fake = fleet(COORDINATOR, []);
      const error = yield* failureIn(
        delegate(cfg, options({ repo, item: "i1", harness: "pi" }), () => 3),
        fake.layer,
      );
      expect(error instanceof HarnessPolicyError).toBe(true);
      expect(existsSync(join(repo, ".claude", "worktrees", "new-delegate"))).toBe(false);
      expect(g(repo, "branch", "--format=%(refname:short)")).toBe("main");
      expect(fake.calls.filter(({ argv }) => argv[1] === "run")).toEqual([]);
      expect(readFileSync(backlogPath, "utf8")).toBe(before);
    }),
  );

  it.effect(
    "does not let --over-budget bypass a disabled harness or block child policy checks",
    () =>
      Effect.gen(function* () {
        const state = dir();
        const { cfg, path } = yield* withItem(state);
        yield* setHarnessPolicy(cfg, {
          scope: "global",
          domain: undefined,
          selection: { enabled: ["claude"], default: "claude" },
          expectedRevision: 0,
          json: true,
        });
        const before = readFileSync(path, "utf8");
        const coordinator = fleet(COORDINATOR, []);
        const error = yield* failureIn(
          delegate(cfg, options({ cwd: state, item: "i1", overBudget: true }), () => 3),
          coordinator.layer,
        );
        expect(error instanceof Error ? error.message : String(error)).toBe(
          "harness pi is disabled by global policy for app; enabled harnesses: claude",
        );
        expect(coordinator.calls.filter(({ argv }) => argv[1] === "run")).toEqual([]);
        expect(readFileSync(path, "utf8")).toBe(before);

        const child = fleet(DELEGATE, []);
        const childError = yield* failureIn(
          delegate(cfg, options({ cwd: state, domain: "app", harness: "pi" }), () => 3),
          child.layer,
        );
        expect(childError instanceof Error ? childError.message : String(childError)).toBe(
          "harness pi is disabled by global policy for app; enabled harnesses: claude",
        );
        expect(child.calls.filter(({ argv }) => argv[1] === "run")).toEqual([]);
      }),
  );

  it.effect("refuses a launch on a machine the policy disables before running anything", () =>
    Effect.gen(function* () {
      const state = dir();
      const { cfg, path } = yield* withItem(state);
      yield* setHarnessPolicy(cfg, {
        scope: "global",
        domain: undefined,
        selection: { machines: { enabled: ["fake-remote"], default: "fake-remote" } },
        expectedRevision: 0,
        json: true,
      });
      const before = readFileSync(path, "utf8");
      const coordinator = fleet(COORDINATOR, []);
      const error = yield* failureIn(
        delegate(cfg, options({ cwd: state, item: "i1", harness: "pi" }), () => 3),
        coordinator.layer,
      );
      expect(error instanceof Error ? error.message : String(error)).toBe(
        `machine ${FAKE_CORE} is disabled by global policy for app; enabled machines: fake-remote; pass --machine with an enabled machine`,
      );
      expect(coordinator.calls.filter(({ argv }) => argv[1] === "run")).toEqual([]);
      expect(readFileSync(path, "utf8")).toBe(before);
    }),
  );

  it.effect("queues a full-pool launch with only item, machine and order metadata", () =>
    Effect.gen(function* () {
      const state = dir();
      const { cfg } = yield* withItem(state);
      const fake = fleet(COORDINATOR, [
        { address: "t2", domain: "app" },
        { address: "t3", domain: "infra" },
      ]);
      const sensitive = "inline launch context: never persist this";
      const lines = yield* withProc(
        delegate(
          cfg,
          options({
            cwd: state,
            item: "i1",
            queueIfFull: true,
            message: { kind: "skill", skill: "implement", args: sensitive },
          }),
          () => 3,
        ),
        fake.layer,
      );
      expect(lines).toEqual([
        `queued delegate for item i1 on machine ${FAKE_CORE} (order 1); no launch was started; the domain watcher will wake this coordinator when capacity is available`,
      ]);
      expect(fake.calls.filter(({ argv }) => argv[1] === "run").length).toBe(0);
      const path = capacityQueuePath(state, "app");
      const stored = readFileSync(path, "utf8");
      expect(stored.includes(sensitive)).toBe(false);
      expect(JSON.parse(stored)).toEqual({
        version: 1,
        nextOrder: 2,
        entries: [{ item: "i1", machine: FAKE_CORE, order: 1 }],
      });
      expect(yield* withProc(readCapacityQueue(cfg, "app"))).toEqual({
        version: 1,
        nextOrder: 2,
        entries: [{ item: "i1", machine: FAKE_CORE, order: 1 }],
      });
      const retry = yield* withProc(
        delegate(
          cfg,
          options({
            cwd: state,
            item: "i1",
            retryQueued: true,
            message: { kind: "skill", skill: "implement", args: sensitive },
          }),
          () => 3,
        ),
        fake.layer,
      );
      expect(retry).toEqual(lines);
      expect(fake.calls.filter(({ argv }) => argv[1] === "run").length).toBe(0);
      expect((yield* withProc(readCapacityQueue(cfg, "app"))).entries).toEqual([
        { item: "i1", machine: FAKE_CORE, order: 1 },
      ]);
    }),
  );

  it.effect(
    "refuses to retry past the oldest eligible item, reading hostname-keyed entries as this core",
    () =>
      Effect.gen(function* () {
        const state = dir();
        const { cfg } = yield* withItem(state);
        yield* withProc(
          itemAdd(cfg, "app", { title: "Second queued task", json: false, now: NOW }),
        );
        yield* withProc(enqueueCapacityWait(cfg, "app", { item: "i1", machine: hostname() }));
        yield* withProc(enqueueCapacityWait(cfg, "app", { item: "i2", machine: hostname() }));
        const fake = fleet(COORDINATOR, []);
        const error = yield* failureIn(
          delegate(cfg, options({ cwd: state, item: "i2", retryQueued: true }), () => 3),
          fake.layer,
        );
        expect(error instanceof Error ? error.message : String(error)).toBe(
          `item i2 is queued but is not the oldest eligible launch for machine ${FAKE_CORE}; retry i1 first`,
        );
        expect(fake.calls.filter(({ argv }) => argv[1] === "run").length).toBe(0);
        expect((yield* withProc(readCapacityQueue(cfg, "app"))).entries).toEqual([
          { item: "i1", machine: hostname(), order: 1 },
          { item: "i2", machine: hostname(), order: 2 },
        ]);
      }),
  );

  it.effect("launches a queued retry only after the regular budget gate passes", () =>
    Effect.gen(function* () {
      const state = dir();
      const { cfg } = yield* withItem(state);
      const full = fleet(COORDINATOR, [
        { address: "t2", domain: "app" },
        { address: "t3", domain: "infra" },
      ]);
      yield* withProc(
        delegate(cfg, options({ cwd: state, item: "i1", queueIfFull: true }), () => 3),
        full.layer,
      );
      const available = fleet(COORDINATOR, []);
      const lines = yield* withProc(
        delegate(cfg, options({ cwd: state, item: "i1", retryQueued: true }), () => 3),
        available.layer,
      );
      expect(lines).toEqual([
        "role implementer on pi has no model configured; using the pi default model",
        "started new-delegate (t-new)",
        "filed new-delegate under i1 [delegated]",
      ]);
      const run = available.calls.find(({ argv }) => argv[1] === "run");
      expect(run?.argv).toContain("fleet.queue=app:i1:1");
      expect((yield* withProc(readCapacityQueue(cfg, "app"))).entries).toEqual([]);
    }),
  );

  it.effect("requires the original harness explicitly on retry and preserves the queue entry", () =>
    Effect.gen(function* () {
      const state = dir();
      const { cfg } = yield* withItem(state);
      const full = fleet(COORDINATOR, [
        { address: "t2", domain: "app" },
        { address: "t3", domain: "infra" },
      ]);
      yield* withProc(
        delegate(cfg, options({ cwd: state, item: "i1", queueIfFull: true }), () => 3),
        full.layer,
      );
      const retry = fleet(COORDINATOR, []);
      const error = yield* failureIn(
        delegate(
          cfg,
          options({ cwd: state, item: "i1", retryQueued: true, harness: undefined }),
          () => 3,
        ),
        retry.layer,
      );
      expect(error instanceof Error ? error.message : String(error)).toBe(
        "--retry-queued requires the original authorized harness explicitly: pass --harness pi|claude when retrying app's queued item",
      );
      expect(retry.calls.filter(({ argv }) => argv[1] === "run")).toEqual([]);
      expect((yield* withProc(readCapacityQueue(cfg, "app"))).entries).toEqual([
        { item: "i1", machine: FAKE_CORE, order: 1 },
      ]);
    }),
  );

  it.effect("rechecks current policy on a queued retry without dropping a blocked entry", () =>
    Effect.gen(function* () {
      const state = dir();
      const { cfg } = yield* withItem(state);
      const full = fleet(COORDINATOR, [
        { address: "t2", domain: "app" },
        { address: "t3", domain: "infra" },
      ]);
      yield* withProc(
        delegate(cfg, options({ cwd: state, item: "i1", queueIfFull: true }), () => 3),
        full.layer,
      );
      yield* setHarnessPolicy(cfg, {
        scope: "global",
        domain: undefined,
        selection: { enabled: ["claude"], default: "claude" },
        expectedRevision: 0,
        json: true,
      });
      const retry = fleet(COORDINATOR, []);
      const error = yield* failureIn(
        delegate(
          cfg,
          options({ cwd: state, item: "i1", retryQueued: true, harness: "pi" }),
          () => 3,
        ),
        retry.layer,
      );
      expect(error instanceof Error ? error.message : String(error)).toBe(
        "harness pi is disabled by global policy for app; enabled harnesses: claude",
      );
      expect(retry.calls.filter(({ argv }) => argv[1] === "run")).toEqual([]);
      expect((yield* withProc(readCapacityQueue(cfg, "app"))).entries).toEqual([
        { item: "i1", machine: FAKE_CORE, order: 1 },
      ]);
    }),
  );

  it.effect("does not relaunch a queued delegate whose terminal ended before acknowledgement", () =>
    Effect.gen(function* () {
      const state = dir();
      const { cfg } = yield* withItem(state);
      yield* withProc(enqueueCapacityWait(cfg, "app", { item: "i1", machine: hostname() }));
      const terminal = {
        ...terminalDoc("t2", {
          "fleet.domain": "app",
          "fleet.queue": "app:i1:1",
        }),
        state: "ended",
      };
      let listedAll = false;
      const fake = fakeProc((argv) => {
        if (argv[1] === "ls") {
          listedAll = argv.includes("--all");
          return ok(
            JSON.stringify({
              terminals: [
                { address: "t1", name: "caller", state: "live" },
                { address: "t2", name: "t2", state: "ended" },
              ],
            }),
          );
        }
        if (argv[1] === "get")
          return argv[2] === "t2"
            ? ok(JSON.stringify(terminal))
            : ok(JSON.stringify(terminalDoc("t1", COORDINATOR)));
        throw new Error(`unexpected command: ${argv.join(" ")}`);
      });
      const lines = yield* withProc(
        delegate(cfg, options({ cwd: state, item: "i1", retryQueued: true }), () => 3),
        fake.layer,
      );
      expect(listedAll).toBe(true);
      expect(lines).toEqual([
        "already started queued delegate t2 (t2) for i1 order 1; no duplicate launch; verify it is filed under the item",
      ]);
      expect(fake.calls.filter(({ argv }) => argv[1] === "run").length).toBe(0);
      expect((yield* withProc(readCapacityQueue(cfg, "app"))).entries).toEqual([]);
    }),
  );

  it.effect("counts live settled delegates across domains on the same machine", () =>
    Effect.gen(function* () {
      const terminals: ListedTerminal[] = ["t2", "t3", "elsewhere/t4"].map((address) => ({
        address,
        agent: "pi",
        cwd: "/tmp",
        live: true,
        status: "idle",
        turn: 1,
        name: address,
        parent: undefined,
        where: "",
      }));
      const fake = fakeProc((argv) => {
        if (argv[1] === "get")
          return ok(
            JSON.stringify({
              address: argv[2],
              state: "live",
              status: { state: "idle" },
              labels: { "fleet.domain": argv[2] === "t2" ? "infra" : "app" },
            }),
          );
        throw new Error(`unexpected command: ${argv.join(" ")}`);
      });
      expect(
        yield* withProc(
          liveDelegateCount(FAKE_CORE, { terminals, machines: [] }, FAKE_CORE),
          fake.layer,
        ),
      ).toBe(2);
      expect(fake.calls.filter(({ argv }) => argv[1] === "get").map(({ argv }) => argv[2])).toEqual(
        ["t2", "t3"],
      );
    }),
  );

  it.effect("starts at budget with --over-budget", () =>
    Effect.gen(function* () {
      const state = dir();
      const { cfg } = yield* withItem(state);
      const fake = fleet(COORDINATOR, [
        { address: "t2", domain: "app" },
        { address: "t3", domain: "infra" },
      ]);
      const lines = yield* withProc(
        delegate(cfg, options({ cwd: state, item: "i1", overBudget: true }), () => 3),
        fake.layer,
      );
      expect(lines).toEqual([
        "role implementer on pi has no model configured; using the pi default model",
        "started new-delegate (t-new)",
        "filed new-delegate under i1 [delegated]",
      ]);
      expect(fake.calls.filter(({ argv }) => argv[1] === "run").length).toBe(1);
    }),
  );

  it.effect("warns when the injected one-minute load average exceeds the injected core count", () =>
    Effect.gen(function* () {
      const state = dir();
      const { cfg } = yield* withItem(state, 2, 8);
      const fake = fleet(COORDINATOR, []);
      const lines = yield* withProc(
        delegate(cfg, options({ cwd: state, item: "i1" }), () => 9),
        fake.layer,
      );
      expect(lines[0]).toBe(
        "warning: 1-minute load average 9 exceeds 8 cores; native gates may be slow",
      );
      expect(lines[1]).toBe(
        "role implementer on pi has no model configured; using the pi default model",
      );
      expect(lines[2]).toBe("started new-delegate (t-new)");
    }),
  );

  it.effect("counts delegates across domains but does not refuse a child review", () =>
    Effect.gen(function* () {
      const state = dir();
      const cfg = yield* config(state);
      const fake = fleet(DELEGATE, [
        { address: "t2", domain: "infra" },
        { address: "t3", domain: "app" },
      ]);
      const lines = yield* withProc(
        delegate(cfg, options({ cwd: state, domain: "app", role: undefined }), () => 3),
        fake.layer,
      );
      expect(lines[0]).toBe("started new-delegate (t-new)");
      expect(lines.length).toBe(2);
      expect(lines[1]).toMatch(/^session [0-9a-f-]{36}$/);
      expect(fake.calls.filter(({ argv }) => argv[1] === "run").length).toBe(1);
    }),
  );
});
