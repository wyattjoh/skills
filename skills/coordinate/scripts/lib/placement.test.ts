import { afterEach, describe, expect, it } from "@effect/vitest";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { resolveConfig } from "./config.ts";
import { tempDir, withProc, failureIn } from "./fixture.ts";
import { setHarnessPolicy } from "./harness-policy.ts";
import { inspectPlacement, placementLines } from "./placement.ts";
import { FAKE_CORE, fakeProc, ok, type RunOutput } from "./proc.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const config = (enabled: string[] | "any") =>
  Effect.gen(function* () {
    const state = tempDir();
    dirs.push(state);
    const cfg = yield* resolveConfig(
      {
        backlog_dir: join(state, "backlogs"),
        state_dir: state,
        max_fleet_delegates_by_machine: { local: 4, full: 1 },
      },
      state,
    );
    yield* withProc(
      setHarnessPolicy(cfg, {
        scope: "global",
        domain: undefined,
        selection: { machines: { enabled, default: null } },
        expectedRevision: 0,
        json: true,
      }),
    );
    return cfg;
  });

const connected = (name: string) => ({ name, state: "connected" });
const terminal = (address: string) => ({ address, state: "live" });
const delegate = (address: string) => ({
  ...terminal(address),
  labels: { "fleet.domain": "other" },
});
const failed = { exitCode: 1, stdout: "", stderr: "probe failed" };

const fleet = ({
  machines,
  delegates = [],
  local,
  remote,
  platform = "darwin",
}: {
  machines: readonly { name: string; state: string; temporary?: boolean }[];
  delegates?: readonly string[];
  local: string;
  remote: Readonly<Record<string, RunOutput>>;
  platform?: NodeJS.Platform;
}) =>
  fakeProc(
    (argv) => {
      if (argv[0] === "/bin/sh") return ok(local);
      if (argv[1] === "exec" && argv[3] !== undefined) return remote[argv[3]] ?? failed;
      if (argv[1] === "ls")
        return ok(JSON.stringify({ machines, terminals: delegates.map(terminal) }));
      if (argv[1] === "machine") return ok(JSON.stringify({ machines }));
      if (argv[1] === "get" && argv[2] !== undefined) return ok(JSON.stringify(delegate(argv[2])));
      throw new Error(`unexpected call: ${argv.join(" ")}`);
    },
    { core: FAKE_CORE, platform },
  );

describe("machine placement", () => {
  it.effect(
    "reports full, disconnected, missing-tool and failed-probe machines without probing disabled peers",
    () =>
      Effect.gen(function* () {
        const cfg = yield* config([
          "local",
          FAKE_CORE,
          "full",
          "offline",
          "unseen",
          "broken",
          "mac",
        ]);
        const fake = fleet({
          machines: [
            connected("disabled"),
            connected("full"),
            connected("broken"),
            connected("mac"),
            { name: "offline", state: "disconnected" },
          ],
          delegates: ["full/t1"],
          local: "online=8\nload=up 3 days, load averages: 2.00 1.00 0.50\ntool:xcodebuild=yes\n",
          remote: {
            full: ok(
              "os=Linux\nonline=32\nload=up 2 days, load average: 0.25, 1.00, 0.50\ntool:xcodebuild=no\n",
            ),
            mac: ok(
              "os=Darwin\nonline=16\nload=up 2 days, load averages: 0.50 1.00 0.50\ntool:xcodebuild=no\n",
            ),
            broken: failed,
          },
        });
        const result = yield* withProc(
          inspectPlacement(cfg, "skills", FAKE_CORE, ["os:darwin", "tool:xcodebuild"]),
          fake.layer,
        );
        expect(placementLines("skills", result)).toEqual([
          "Placement for skills (score: delegates/budget, load/CPU, machine; lower is better)",
          "Machine | Connected | OS | Online CPUs | 1m load | Load/CPU | Live | Budget | Requirements | Eligible | Score | Notes",
          "broken | yes | unknown | unknown | unknown | unknown | 0 | " +
            cfg.maxFleetDelegates +
            " | os:darwin=unknown, tool:xcodebuild=unknown | no: os:darwin unknown; tool:xcodebuild unknown | 0.0000, unknown, broken | probe failed or timed out; warning: could not read core count for machine broken; using configured max_fleet_delegates default " +
            cfg.maxFleetDelegates,
          "fake-core | yes | darwin | 8 | 2 | 0.2500 | 0 | 4 | os:darwin=yes, tool:xcodebuild=yes | yes | 0.0000, 0.2500, fake-core | none",
          "full | yes | linux | 32 | 0.25 | 0.0078 | 1 | 1 | os:darwin=no, tool:xcodebuild=no | no: at delegate budget; os:darwin not met; tool:xcodebuild not met | 1.0000, 0.0078, full | none",
          "mac | yes | darwin | 16 | 0.5 | 0.0313 | 0 | 4 | os:darwin=yes, tool:xcodebuild=no | no: tool:xcodebuild not met | 0.0000, 0.0313, mac | none",
          ...["offline", "unseen"].map(
            (machine) =>
              `${machine} | no | unknown | unknown | unknown | unknown | unknown | ${cfg.maxFleetDelegates} | os:darwin=unknown, tool:xcodebuild=unknown | no: not connected; os:darwin unknown; tool:xcodebuild unknown | unknown, unknown, ${machine} | warning: could not read core count for machine ${machine}; using configured max_fleet_delegates default ${cfg.maxFleetDelegates}`,
          ),
          "Chosen: fake-core (0/4 live delegates/budget; 0.2500 load/CPU; lowest eligible score; all requirements met)",
        ]);
        expect(
          fake.calls
            .filter(({ argv }) => argv[1] === "exec")
            .map(({ argv }) => argv[3])
            .toSorted(),
        ).toEqual(["broken", "full", "mac"]);
      }),
  );

  it.effect("ranks occupancy before normalized load, then uses machine name for ties", () =>
    Effect.gen(function* () {
      const cfg = yield* config("any");
      const fake = fleet({
        machines: [
          connected("z"),
          connected("b"),
          connected("a"),
          connected("unknown"),
          { ...connected("temp"), temporary: true },
        ],
        delegates: ["b/t1", `${FAKE_CORE}/t1`],
        local: "online=8\nload=load average: 0.01, 0, 0\n",
        remote: {
          a: ok("os=Linux\nonline=32\nload=load average: 2.00, 1, 1\n"),
          z: ok("os=Linux\nonline=16\nload=load average: 1.00, 1, 1\n"),
          b: ok("os=Linux\nonline=32\nload=load average: 0.00, 0, 0\n"),
        },
        platform: "linux",
      });
      const result = yield* withProc(inspectPlacement(cfg, "skills", FAKE_CORE, []), fake.layer);
      expect(
        result.candidates.map(({ machine, loadPerCpu, live, budget }) => [
          machine,
          loadPerCpu,
          live,
          budget,
        ]),
      ).toEqual([
        ["a", 0.0625, 0, 8],
        ["b", 0, 1, 8],
        [FAKE_CORE, 0.00125, 1, 4],
        ["unknown", undefined, 0, cfg.maxFleetDelegates],
        ["z", 0.0625, 0, 4],
      ]);
      expect(result.chosen?.machine).toBe("a");
    }),
  );

  it.effect("refuses shell syntax in a tool requirement before running a probe", () =>
    Effect.gen(function* () {
      const cfg = yield* config("any");
      const fake = fakeProc((argv) => {
        throw new Error(`unexpected call: ${argv.join(" ")}`);
      });
      const error = yield* failureIn(
        inspectPlacement(cfg, "skills", FAKE_CORE, ["tool:git;echo boom"]),
        fake.layer,
      );
      expect(error).toMatchObject({
        message:
          'invalid --require "tool:git;echo boom": use os:darwin, os:linux, or tool:<executable name>',
      });
      expect(fake.calls).toEqual([]);
    }),
  );
});
