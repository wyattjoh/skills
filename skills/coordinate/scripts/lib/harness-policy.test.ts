import { afterAll, describe, expect, it } from "@effect/vitest";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { createDocument } from "./backlog-doc.ts";
import { resolveConfig } from "./config.ts";
import {
  HarnessPolicyError,
  DEFAULT_DELEGATE_ROLES,
  LEGACY_HARNESS_SELECTION,
  LEGACY_MACHINE_SELECTION,
  harnessPolicyPath,
  requireRecordedHarnessEnabled,
  modelForRole,
  validDelegateRoleName,
  validDelegateRoleDescription,
  rolesText,
  resetHarnessPolicy,
  resolveEffectiveHarnessPolicy,
  resolveHarnessForLaunch,
  setHarnessPolicy,
  showHarnessPolicy,
  reenabledMachines,
  requireRecordedMachineEnabled,
  resolveMachineForLaunch,
  type HarnessSelection,
} from "./harness-policy.ts";
import { Refused } from "./fleet.ts";
import { tempDir } from "./fixture.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const path of dirs) rmSync(path, { recursive: true, force: true });
});

const setup = () =>
  Effect.gen(function* () {
    const stateDir = tempDir("coordinate-harness-policy-");
    dirs.push(stateDir);
    const config = yield* resolveConfig({ state_dir: stateDir }, join(stateDir, "config.json"));
    return { config, stateDir, path: harnessPolicyPath(stateDir) };
  });

const selection = (
  enabled: HarnessSelection["enabled"],
  defaultHarness: HarnessSelection["default"],
): HarnessSelection => ({
  enabled,
  default: defaultHarness,
  machines: LEGACY_MACHINE_SELECTION,
  roles: DEFAULT_DELEGATE_ROLES.map((role) => ({ ...role, models: { ...role.models } })),
});

const readView = (config: Effect.Success<ReturnType<typeof setup>>["config"], domain?: string) =>
  Effect.map(showHarnessPolicy(config, domain, true), (lines) => JSON.parse(lines[0] ?? "null"));

const failureOf = <A, E>(effect: Effect.Effect<A, E>) => Effect.flip(effect);

describe("delegate harness policy store", () => {
  it.effect("shows the actual legacy parser behavior without writing state", () =>
    Effect.gen(function* () {
      const { config, path } = yield* setup();
      const global = yield* readView(config);
      expect(global).toEqual({
        schemaVersion: 3,
        revision: 0,
        path,
        machines: { local: null, others: [], states: {} },
        global: { source: "legacy", policy: LEGACY_HARNESS_SELECTION, reenabledBy: [] },
        domain: null,
      });
      expect(yield* readView(config, "app")).toEqual({
        ...global,
        domain: {
          name: "app",
          mode: "inherit",
          override: null,
          effective: LEGACY_HARNESS_SELECTION,
          reenabled: [],
          reenabledMachines: [],
        },
      });
    }),
  );

  it.effect("seeds example roles and permits a role-only revision-checked update", () =>
    Effect.gen(function* () {
      const { config } = yield* setup();
      const initial = yield* resolveEffectiveHarnessPolicy(config, "app");
      expect(initial.selection.roles.map((role) => role.name)).toEqual([
        "implementer",
        "reviewer",
        "researcher",
        "retro",
      ]);
      const roles = initial.selection.roles.map((role) =>
        role.name === "implementer"
          ? { ...role, models: { pi: "openai/gpt-5", claude: "opus" } }
          : role,
      );
      yield* setHarnessPolicy(config, {
        scope: "global",
        domain: undefined,
        selection: { roles },
        expectedRevision: 0,
        json: true,
      });
      const saved = (yield* resolveEffectiveHarnessPolicy(config, "app")).selection;
      expect(modelForRole(saved, "implementer", "pi")).toBe("openai/gpt-5");
      expect(modelForRole(saved, "implementer", "claude")).toBe("opus");
      expect(modelForRole(saved, "reviewer", "pi")).toBeUndefined();
      expect(modelForRole(saved, "unknown", "pi")).toBeUndefined();
      expect([validDelegateRoleName("code-review"), validDelegateRoleName("Bad Role")]).toEqual([
        true,
        false,
      ]);
    }),
  );

  it.effect("stores role descriptions and lists them for a coordinator choosing a role", () =>
    Effect.gen(function* () {
      const { config } = yield* setup();
      const roles = [
        {
          name: "implementer",
          description: "Builds a scoped change.",
          models: { pi: "openai/gpt-5" },
        },
        { name: "reviewer", models: {} },
      ] as HarnessSelection["roles"];
      const lines = yield* setHarnessPolicy(config, {
        scope: "global",
        domain: undefined,
        selection: { roles },
        expectedRevision: 0,
        json: false,
      });
      expect(lines.slice(-2)).toEqual([
        "  role implementer: Builds a scoped change. (pi openai/gpt-5, claude default)",
        "  role reviewer: no description (pi default, claude default)",
      ]);
      const saved = (yield* resolveEffectiveHarnessPolicy(config, "app")).selection;
      expect(saved.roles.map((role) => role.description)).toEqual([
        "Builds a scoped change.",
        undefined,
      ]);
      expect(rolesText(saved.roles)).toBe("implementer (Builds a scoped change.); reviewer");
      expect(rolesText(DEFAULT_DELEGATE_ROLES)).toBe("implementer, reviewer, researcher, retro");
      expect([
        validDelegateRoleDescription("Use for reviews."),
        validDelegateRoleDescription(" padded"),
        validDelegateRoleDescription(`two${String.fromCharCode(10)}lines`),
        validDelegateRoleDescription("x".repeat(401)),
      ]).toEqual([true, false, false, false]);
    }),
  );

  it.effect(
    "resolves explicit legacy choices and only defaults an omitted launch when configured",
    () =>
      Effect.gen(function* () {
        const { config } = yield* setup();
        expect((yield* resolveEffectiveHarnessPolicy(config, "app")).source).toBe("legacy");
        expect(yield* resolveHarnessForLaunch(config, "app", "pi", false)).toBe("pi");
        const missing = yield* failureOf(resolveHarnessForLaunch(config, "app", undefined, false));
        expect(missing instanceof Refused).toBe(true);

        yield* setHarnessPolicy(config, {
          scope: "global",
          domain: undefined,
          selection: selection(["claude"], "claude"),
          expectedRevision: 0,
          json: true,
        });
        expect(yield* resolveHarnessForLaunch(config, "app", undefined, false)).toBe("claude");
        const disabled = yield* failureOf(resolveHarnessForLaunch(config, "app", "pi", false));
        expect(disabled instanceof Refused).toBe(true);
        yield* requireRecordedHarnessEnabled(config, "app", "claude", "review");
        const disabledResume = yield* failureOf(
          requireRecordedHarnessEnabled(config, "app", "pi", "review"),
        );
        expect(disabledResume instanceof Refused).toBe(true);
      }),
  );

  it.effect("replaces global and domain selections, then resets the domain to inheritance", () =>
    Effect.gen(function* () {
      const { config, path } = yield* setup();
      yield* createDocument(config, "app");

      const globalSelection = selection(["claude"], "claude");
      yield* setHarnessPolicy(config, {
        scope: "global",
        domain: undefined,
        selection: globalSelection,
        expectedRevision: 0,
        json: true,
      });
      expect(yield* readView(config, "app")).toEqual({
        schemaVersion: 3,
        revision: 1,
        path,
        machines: { local: null, others: [], states: {} },
        global: { source: "configured", policy: globalSelection, reenabledBy: [] },
        domain: {
          name: "app",
          mode: "inherit",
          override: null,
          effective: globalSelection,
          reenabled: [],
          reenabledMachines: [],
        },
      });

      const override = selection(["pi", "claude"], null);
      yield* setHarnessPolicy(config, {
        scope: "domain",
        domain: "app",
        selection: override,
        expectedRevision: 1,
        json: true,
      });
      const replaced = yield* readView(config, "app");
      expect(replaced.revision).toBe(2);
      expect(replaced.domain).toEqual({
        name: "app",
        mode: "replace",
        override,
        effective: override,
        reenabled: ["pi"],
        reenabledMachines: [],
      });
      expect(replaced.global.reenabledBy).toEqual([
        { domain: "app", harnesses: ["pi"], machines: [] },
      ]);

      yield* resetHarnessPolicy(config, "app", 2, true);
      expect((yield* readView(config, "app")).domain).toEqual({
        name: "app",
        mode: "inherit",
        override: null,
        effective: globalSelection,
        reenabled: [],
        reenabledMachines: [],
      });
      expect((yield* readView(config)).revision).toBe(3);
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }),
  );

  it.effect(
    "warns when a domain replacement enables a harness global disables, and names it on a global save",
    () =>
      Effect.gen(function* () {
        const { config, path } = yield* setup();
        yield* createDocument(config, "app");
        yield* createDocument(config, "web");
        yield* setHarnessPolicy(config, {
          scope: "domain",
          domain: "app",
          selection: selection(["pi", "claude"], "pi"),
          expectedRevision: 0,
          json: true,
        });
        yield* setHarnessPolicy(config, {
          scope: "domain",
          domain: "web",
          selection: selection(["claude"], "claude"),
          expectedRevision: 1,
          json: true,
        });

        const globalSave = yield* setHarnessPolicy(config, {
          scope: "global",
          domain: undefined,
          selection: selection(["claude"], "claude"),
          expectedRevision: 2,
          json: false,
        });
        expect(globalSave).toEqual([
          `harness policy revision 3 (${path})`,
          "global (configured): enabled claude; default claude",
          "note: app keeps pi via its replacement; reset with coordinate harness-policy domain-reset app --expected-revision 3",
        ]);

        expect(yield* showHarnessPolicy(config, "app", false)).toEqual([
          `harness policy revision 3 (${path})`,
          "global (configured): enabled claude; default claude",
          "domain app (replace): enabled pi, claude; default pi",
          "  replacement: enabled pi, claude; default pi",
          "  warning: domain override enables pi, which global policy disables; reset with coordinate harness-policy domain-reset app --expected-revision 3",
        ]);
        expect(yield* showHarnessPolicy(config, "web", false)).toEqual([
          `harness policy revision 3 (${path})`,
          "global (configured): enabled claude; default claude",
          "domain web (replace): enabled claude; default claude",
          "  replacement: enabled claude; default claude",
        ]);
        expect((yield* readView(config, "app")).domain.reenabled).toEqual(["pi"]);
        expect((yield* resolveEffectiveHarnessPolicy(config, "app")).reenabled).toEqual(["pi"]);
      }),
  );

  it.effect("rejects stale revisions without overwriting newer state", () =>
    Effect.gen(function* () {
      const { config } = yield* setup();
      yield* setHarnessPolicy(config, {
        scope: "global",
        domain: undefined,
        selection: selection(["pi"], "pi"),
        expectedRevision: 0,
        json: true,
      });
      const error = yield* failureOf(
        setHarnessPolicy(config, {
          scope: "global",
          domain: undefined,
          selection: selection(["claude"], "claude"),
          expectedRevision: 0,
          json: true,
        }),
      );
      expect(error instanceof Refused).toBe(true);
      expect((yield* readView(config)).global.policy).toEqual(selection(["pi"], "pi"));
    }),
  );

  it.effect("serializes concurrent edits and permits only one writer for a revision", () =>
    Effect.gen(function* () {
      const { config } = yield* setup();
      const attempts = yield* Effect.all(
        [
          setHarnessPolicy(config, {
            scope: "global",
            domain: undefined,
            selection: selection(["pi"], "pi"),
            expectedRevision: 0,
            json: true,
          }),
          setHarnessPolicy(config, {
            scope: "global",
            domain: undefined,
            selection: selection(["claude"], "claude"),
            expectedRevision: 0,
            json: true,
          }),
        ].map((attempt) =>
          Effect.match(attempt, {
            onSuccess: () => "succeeded" as const,
            onFailure: (error) => error,
          }),
        ),
        { concurrency: "unbounded" },
      );
      expect(attempts.filter((attempt) => attempt === "succeeded")).toHaveLength(1);
      expect(attempts.filter((attempt) => attempt instanceof Refused)).toHaveLength(1);
      expect((yield* readView(config)).revision).toBe(1);
    }),
  );

  it.effect("refuses a domain replacement unless the domain already exists", () =>
    Effect.gen(function* () {
      const { config } = yield* setup();
      const error = yield* failureOf(
        setHarnessPolicy(config, {
          scope: "domain",
          domain: "missing",
          selection: selection(["pi"], null),
          expectedRevision: 0,
          json: true,
        }),
      );
      expect(error instanceof Refused).toBe(true);
      expect((yield* readView(config)).revision).toBe(0);
    }),
  );

  it.effect("refuses malformed, unsupported, or semantically invalid policy documents", () =>
    Effect.gen(function* () {
      const invalid = [
        { schemaVersion: 4, revision: 1, domains: {} },
        { schemaVersion: 1, revision: 1, domains: {}, surprise: true },
        {
          schemaVersion: 1,
          revision: 1,
          global: { enabled: ["pi"], default: null, machines: { enabled: "any", default: null } },
          domains: {},
        },
        { schemaVersion: 2, revision: 1, global: { enabled: ["pi"], default: null }, domains: {} },
        {
          schemaVersion: 3,
          revision: 1,
          global: {
            enabled: ["pi"],
            default: null,
            machines: { enabled: "any", default: null },
            roles: [{ name: "Bad Role", models: {} }],
          },
          domains: {},
        },
        {
          schemaVersion: 3,
          revision: 1,
          global: {
            enabled: ["pi"],
            default: null,
            machines: { enabled: "any", default: null },
            roles: [{ name: "builder", models: { pi: "bad\u0000id" } }],
          },
          domains: {},
        },
        {
          schemaVersion: 3,
          revision: 1,
          global: {
            enabled: ["pi"],
            default: null,
            machines: { enabled: "any", default: null },
            roles: [{ name: "builder", description: " padded ", models: {} }],
          },
          domains: {},
        },
        {
          schemaVersion: 2,
          revision: 1,
          global: {
            enabled: ["pi"],
            default: null,
            machines: { enabled: ["nuc"], default: "studio" },
          },
          domains: {},
        },
        {
          schemaVersion: 2,
          revision: 1,
          global: { enabled: ["pi"], default: null, machines: { enabled: ["a b"], default: null } },
          domains: {},
        },
        {
          schemaVersion: 1,
          revision: 1,
          global: { enabled: ["codex"], default: null },
          domains: {},
        },
        {
          schemaVersion: 1,
          revision: 1,
          global: { enabled: ["pi"], default: "claude" },
          domains: {},
        },
        {
          schemaVersion: 1,
          revision: 1,
          global: { enabled: ["pi", "pi"], default: null },
          domains: {},
        },
      ];
      for (const value of invalid) {
        const { config, path } = yield* setup();
        const text = JSON.stringify(value);
        writeFileSync(path, text);
        const error = yield* failureOf(showHarnessPolicy(config, undefined, true));
        expect(error instanceof HarnessPolicyError).toBe(true);
        if (error instanceof HarnessPolicyError) {
          expect(error.path).toBe(path);
          expect(error.message).toContain(path);
        }
        expect(readFileSync(path, "utf8")).toBe(text);
      }
    }),
  );

  it.effect("does not replace an invalid policy when an edit is requested", () =>
    Effect.gen(function* () {
      const { config, path } = yield* setup();
      const text = JSON.stringify({ schemaVersion: 9, revision: 1, domains: {} });
      writeFileSync(path, text);
      const error = yield* failureOf(
        setHarnessPolicy(config, {
          scope: "global",
          domain: undefined,
          selection: selection(["pi"], "pi"),
          expectedRevision: 0,
          json: true,
        }),
      );
      expect(error instanceof HarnessPolicyError).toBe(true);
      expect(readFileSync(path, "utf8")).toBe(text);
    }),
  );

  it.effect("reads a version 1 file with seeded roles and saves version 3 on the next write", () =>
    Effect.gen(function* () {
      const { config, path } = yield* setup();
      writeFileSync(
        path,
        JSON.stringify({
          schemaVersion: 1,
          revision: 4,
          global: { enabled: ["pi"], default: "pi" },
          domains: {},
        }),
      );
      expect((yield* readView(config)).global.policy).toEqual(selection(["pi"], "pi"));
      yield* setHarnessPolicy(config, {
        scope: "global",
        domain: undefined,
        selection: { machines: { enabled: ["nuc", "core"], default: "nuc" } },
        expectedRevision: 4,
        json: true,
      });
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
        schemaVersion: 3,
        revision: 5,
        global: {
          enabled: ["pi"],
          default: "pi",
          machines: { enabled: ["core", "nuc"], default: "nuc" },
          roles: DEFAULT_DELEGATE_ROLES.map(({ name }) => ({ name, models: {} })),
        },
        domains: {},
      });
    }),
  );

  it.effect("upgrades version 2 machine policies to version 3 on a role edit", () =>
    Effect.gen(function* () {
      const { config, path } = yield* setup();
      writeFileSync(
        path,
        JSON.stringify({
          schemaVersion: 2,
          revision: 6,
          global: {
            enabled: ["pi"],
            default: "pi",
            machines: { enabled: "any", default: null },
          },
          domains: {},
        }),
      );
      expect(
        (yield* readView(config)).global.policy.roles.map((role: { name: string }) => role.name),
      ).toEqual(["implementer", "reviewer", "researcher", "retro"]);
      yield* setHarnessPolicy(config, {
        scope: "global",
        domain: undefined,
        selection: { roles: [] },
        expectedRevision: 6,
        json: true,
      });
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
        schemaVersion: 3,
        revision: 7,
        global: {
          enabled: ["pi"],
          default: "pi",
          machines: { enabled: "any", default: null },
          roles: [],
        },
        domains: {},
      });
    }),
  );

  it.effect("keeps the part a set leaves out, starting a new domain replacement from global", () =>
    Effect.gen(function* () {
      const { config } = yield* setup();
      yield* createDocument(config, "app");
      const machines = { enabled: ["nuc"], default: "nuc" };
      yield* setHarnessPolicy(config, {
        scope: "global",
        domain: undefined,
        selection: { enabled: ["claude"], default: "claude", machines },
        expectedRevision: 0,
        json: true,
      });
      yield* setHarnessPolicy(config, {
        scope: "domain",
        domain: "app",
        selection: { enabled: ["pi"], default: "pi" },
        expectedRevision: 1,
        json: true,
      });
      expect((yield* readView(config, "app")).domain.override).toEqual({
        enabled: ["pi"],
        default: "pi",
        machines,
        roles: DEFAULT_DELEGATE_ROLES.map(({ name }) => ({ name, models: {} })),
      });
      const partial = yield* failureOf(
        setHarnessPolicy(config, {
          scope: "global",
          domain: undefined,
          selection: { enabled: ["pi"] },
          expectedRevision: 2,
          json: true,
        }),
      );
      expect(partial instanceof Refused).toBe(true);
      const empty = yield* failureOf(
        setHarnessPolicy(config, {
          scope: "global",
          domain: undefined,
          selection: {},
          expectedRevision: 2,
          json: true,
        }),
      );
      expect(empty instanceof Refused).toBe(true);
    }),
  );

  it.effect(
    "places a launch by explicit machine, then the default when it applies, then the caller",
    () =>
      Effect.gen(function* () {
        const { config } = yield* setup();
        const launch = (requested: string | undefined, defaultApplies: boolean) =>
          resolveMachineForLaunch(config, "app", {
            requested,
            caller: "core",
            core: "core",
            defaultApplies,
          });
        expect(yield* launch(undefined, true)).toBe("core");
        expect(yield* launch("nuc", true)).toBe("nuc");

        yield* setHarnessPolicy(config, {
          scope: "global",
          domain: undefined,
          selection: { machines: { enabled: ["nuc", "studio"], default: "nuc" } },
          expectedRevision: 0,
          json: true,
        });
        expect(yield* launch(undefined, true)).toBe("nuc");
        expect(yield* launch("studio", true)).toBe("studio");
        const here = yield* failureOf(launch(undefined, false));
        expect(here instanceof Refused && here.message).toBe(
          "machine core is disabled by global policy for app; enabled machines: nuc, studio; pass --machine with an enabled machine",
        );
        const named = yield* failureOf(launch("core", true));
        expect(named instanceof Refused && named.message).toBe(
          "machine core is disabled by global policy for app; enabled machines: nuc, studio",
        );
        yield* requireRecordedMachineEnabled(config, "app", "nuc", "core", "fix");
        const resume = yield* failureOf(
          requireRecordedMachineEnabled(config, "app", "core", "core", "fix"),
        );
        expect(resume instanceof Refused && resume.message).toBe(
          "cannot resume fix: its machine core is disabled by global policy for app; enable it explicitly before resuming",
        );
      }),
  );

  it("names the machines a replacement enables that global disables", () => {
    expect(
      reenabledMachines({ enabled: "any", default: null }, { enabled: ["nuc"], default: null }),
    ).toBe("any");
    expect(
      reenabledMachines(
        { enabled: ["nuc", "pi5"], default: null },
        { enabled: ["nuc"], default: null },
      ),
    ).toEqual(["pi5"]);
    expect(
      reenabledMachines({ enabled: ["pi5"], default: null }, { enabled: "any", default: null }),
    ).toEqual([]);
  });
});
