import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { DEFAULT_BUILD_OUTPUT, expandHome, resolveConfig } from "./config.ts";
import { homedir } from "node:os";

const resolve = (raw: unknown, cores = 8) => resolveConfig(raw, "/cfg.json", cores);
const fail = (raw: unknown) => Effect.flip(resolveConfig(raw, "/cfg.json", 8));

describe("resolveConfig", () => {
  it.effect("fills every default from an empty file", () =>
    Effect.gen(function* () {
      const config = yield* resolve({});
      expect(config.backlogDir).toBe(`${homedir()}/.config/coordinate/backlogs`);
      expect(config.stateDir).toBe(`${homedir()}/.local/state/coordinate`);
      expect(config.forges).toEqual({ "github.com": "github", "codeberg.org": "forgejo" });
      expect(config.buildOutput).toEqual([...DEFAULT_BUILD_OUTPUT]);
      expect(config.quietHours).toBe(24);
      expect([config.prListen, config.prListenMax]).toEqual([true, 10]);
      expect(config.waitingIndicator).toBe("coordinate.indicator.waiting");
      expect(config.branchPrefix).toBe("");
      expect(config.cores).toBe(8);
      expect(config.maxFleetDelegates).toBe(2);
      expect(config.maxFleetDelegatesOverride).toBe(undefined);
      expect(config.maxFleetDelegatesByMachine).toEqual({});
      expect([config.stateBackend, config.stateHome]).toEqual(["files", undefined]);
    }),
  );

  it.effect("takes the PR listener opt-out and cap", () =>
    Effect.gen(function* () {
      const config = yield* resolve({ pr_listen: false, pr_listen_max: 3 });
      expect([config.prListen, config.prListenMax]).toEqual([false, 3]);
    }),
  );

  it.effect("accepts a custom waiting indicator label key", () =>
    Effect.gen(function* () {
      const config = yield* resolve({ waiting_indicator: "finbar.indicator.coordinate-waiting" });
      expect(config.waitingIndicator).toBe("finbar.indicator.coordinate-waiting");
    }),
  );

  it.effect("preserves a configured branch prefix", () =>
    Effect.gen(function* () {
      const config = yield* resolve({ branch_prefix: "team/" });
      expect(config.branchPrefix).toBe("team/");
    }),
  );

  it.effect("selects the herdr-doc backend with its home machine", () =>
    Effect.gen(function* () {
      const config = yield* resolve({ state_backend: "herdr-doc", state_home: "finbar" });
      expect([config.stateBackend, config.stateHome]).toEqual(["herdr-doc", "finbar"]);
    }),
  );

  it.effect("takes the home's state dir as an absolute path, refusing a relative one", () =>
    Effect.gen(function* () {
      const config = yield* resolve({
        state_backend: "herdr-doc",
        state_home: "finbar",
        home_state_dir: "/Users/someone/.local/state/coordinate",
      });
      expect([config.homeStateDir, (yield* resolve({})).homeStateDir]).toEqual([
        "/Users/someone/.local/state/coordinate",
        undefined,
      ]);
      expect((yield* fail({ home_state_dir: "state" })).message).toBe(
        "home_state_dir must be an absolute path on the home machine",
      );
    }),
  );

  it.effect(
    "prefixes herdr-doc document names with cs. unless state_prefix names a test namespace",
    () =>
      Effect.gen(function* () {
        const [defaulted, chosen] = yield* Effect.all([
          resolve({}),
          resolve({ state_prefix: "ct1a2b3c." }),
        ]);
        expect([defaulted.statePrefix, chosen.statePrefix]).toEqual(["cs.", "ct1a2b3c."]);
        expect((yield* fail({ state_prefix: "Test." })).message).toBe(
          "state_prefix must start valid Herdr document names: Test.domains is not a Herdr document name (a-z 0-9 - _ . starting with a letter or digit)",
        );
      }),
  );

  it.effect("refuses the herdr-doc backend without a home, and an unknown backend", () =>
    Effect.gen(function* () {
      const invalid = yield* Effect.all([
        fail({ state_backend: "herdr-doc" }),
        fail({ state_backend: "sqlite" }),
      ]);
      expect(invalid[0]?.message).toBe(
        "state_backend herdr-doc needs state_home, the Herdr machine name of the home that holds shared state",
      );
      expect(invalid[1]?.constructor.name).toBe("ConfigError");
    }),
  );

  it.effect("sets the default fleet delegate budget from the injected core count", () =>
    Effect.gen(function* () {
      const config = yield* resolve({}, 16);
      expect(config.maxFleetDelegates).toBe(4);
    }),
  );

  it.effect("accepts an explicit fleet delegate budget", () =>
    Effect.gen(function* () {
      const config = yield* resolve({ max_fleet_delegates: 6 });
      expect(config.maxFleetDelegates).toBe(6);
      expect(config.maxFleetDelegatesOverride).toBe(6);
    }),
  );

  it.effect("accepts per-machine fleet delegate budget overrides", () =>
    Effect.gen(function* () {
      const config = yield* resolve({
        max_fleet_delegates: 6,
        max_fleet_delegates_by_machine: { local: 4, "fake-remote": 8 },
      });
      expect(config.maxFleetDelegates).toBe(6);
      expect(config.maxFleetDelegatesByMachine).toEqual({ local: 4, "fake-remote": 8 });
    }),
  );

  it.effect("rejects non-positive or fractional per-machine budgets", () =>
    Effect.gen(function* () {
      const invalid = yield* Effect.all([
        fail({ max_fleet_delegates_by_machine: { "fake-remote": 0 } }),
        fail({ max_fleet_delegates_by_machine: { nigelsheldon: 1.5 } }),
      ]);
      expect(invalid.map((error) => error.message)).toEqual([
        "max_fleet_delegates_by_machine.fake-remote must be a positive integer",
        "max_fleet_delegates_by_machine.nigelsheldon must be a positive integer",
      ]);
    }),
  );

  it.effect("rejects a non-positive or fractional fleet delegate budget", () =>
    Effect.gen(function* () {
      const invalid = yield* Effect.all([
        fail({ max_fleet_delegates: 0 }),
        fail({ max_fleet_delegates: 1.5 }),
      ]);
      expect(invalid.map((error) => error.message)).toEqual([
        "max_fleet_delegates must be a positive integer",
        "max_fleet_delegates must be a positive integer",
      ]);
    }),
  );

  it.effect("normalises state_dir, so backlog paths built on it have no doubled slash", () =>
    Effect.gen(function* () {
      const config = yield* resolve({ state_dir: "~/state/coordinate/" });
      expect(config.stateDir).toBe(`${homedir()}/state/coordinate`);
    }),
  );

  it.effect("ignores retired upstream keys and merges forges", () =>
    Effect.gen(function* () {
      const config = yield* resolve({
        pr_limits: { a: 1 },
        inbox_store: null,
        forges: { "git.example.net": "forgejo" },
        build_output: ["out"],
      });
      expect(config.forges["git.example.net"]).toBe("forgejo");
      expect(config.buildOutput.at(-1)).toBe("out");
    }),
  );

  it.effect("rejects unknown keys by name", () =>
    Effect.gen(function* () {
      const error = yield* fail({ nope: 1 });
      expect(error.constructor.name).toBe("ConfigError");
      expect(error.message.startsWith("unknown keys: nope.")).toBe(true);
    }),
  );

  it.effect("rejects a wrong type", () =>
    Effect.gen(function* () {
      const error = yield* fail({ keep_running: "app" });
      expect(error.constructor.name).toBe("ConfigError");
    }),
  );

  it.effect("rejects a non-object", () =>
    Effect.gen(function* () {
      expect((yield* fail([])).message).toBe("holds no JSON object");
    }),
  );
});

describe("expandHome", () => {
  it("expands a leading tilde only", () => {
    expect(expandHome("~/x", "/home/me")).toBe("/home/me/x");
    expect(expandHome("/a/~/b", "/home/me")).toBe("/a/~/b");
  });
});
