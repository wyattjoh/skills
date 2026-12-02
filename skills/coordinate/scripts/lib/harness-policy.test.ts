import { afterAll, describe, expect, it } from "bun:test";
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

const setup = async () => {
  const stateDir = tempDir("coordinate-harness-policy-");
  dirs.push(stateDir);
  const config = await Effect.runPromise(
    resolveConfig({ state_dir: stateDir }, join(stateDir, "config.json")),
  );
  return { config, stateDir, path: harnessPolicyPath(stateDir) };
};

const selection = (
  enabled: HarnessSelection["enabled"],
  defaultHarness: HarnessSelection["default"],
): HarnessSelection => ({
  enabled,
  default: defaultHarness,
  machines: LEGACY_MACHINE_SELECTION,
  roles: DEFAULT_DELEGATE_ROLES.map((role) => ({ ...role, models: { ...role.models } })),
});

const readView = async (config: Awaited<ReturnType<typeof setup>>["config"], domain?: string) =>
  JSON.parse((await Effect.runPromise(showHarnessPolicy(config, domain, true)))[0] ?? "null");

const failureOf = async <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.runPromise(effect.pipe(Effect.flip));

describe("delegate harness policy store", () => {
  it("shows the actual legacy parser behavior without writing state", async () => {
    const { config, path } = await setup();
    const global = await readView(config);
    expect(global).toEqual({
      schemaVersion: 3,
      revision: 0,
      path,
      machines: { local: null, others: [], states: {} },
      global: { source: "legacy", policy: LEGACY_HARNESS_SELECTION, reenabledBy: [] },
      domain: null,
    });
    expect(await readView(config, "app")).toEqual({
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
  });

  it("seeds example roles and permits a role-only revision-checked update", async () => {
    const { config } = await setup();
    const initial = await Effect.runPromise(resolveEffectiveHarnessPolicy(config, "app"));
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
    await Effect.runPromise(
      setHarnessPolicy(config, {
        scope: "global",
        domain: undefined,
        selection: { roles },
        expectedRevision: 0,
        json: true,
      }),
    );
    const saved = (await Effect.runPromise(resolveEffectiveHarnessPolicy(config, "app"))).selection;
    expect(modelForRole(saved, "implementer", "pi")).toBe("openai/gpt-5");
    expect(modelForRole(saved, "implementer", "claude")).toBe("opus");
    expect(modelForRole(saved, "reviewer", "pi")).toBeUndefined();
    expect(modelForRole(saved, "unknown", "pi")).toBeUndefined();
    expect([validDelegateRoleName("code-review"), validDelegateRoleName("Bad Role")]).toEqual([
      true,
      false,
    ]);
  });

  it("stores role descriptions and lists them for a coordinator choosing a role", async () => {
    const { config } = await setup();
    const roles = [
      {
        name: "implementer",
        description: "Builds a scoped change.",
        models: { pi: "openai/gpt-5" },
      },
      { name: "reviewer", models: {} },
    ] as HarnessSelection["roles"];
    const lines = await Effect.runPromise(
      setHarnessPolicy(config, {
        scope: "global",
        domain: undefined,
        selection: { roles },
        expectedRevision: 0,
        json: false,
      }),
    );
    expect(lines.slice(-2)).toEqual([
      "  role implementer: Builds a scoped change. (pi openai/gpt-5, claude default)",
      "  role reviewer: no description (pi default, claude default)",
    ]);
    const saved = (await Effect.runPromise(resolveEffectiveHarnessPolicy(config, "app"))).selection;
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
  });

  it("resolves explicit legacy choices and only defaults an omitted launch when configured", async () => {
    const { config } = await setup();
    expect((await Effect.runPromise(resolveEffectiveHarnessPolicy(config, "app"))).source).toBe(
      "legacy",
    );
    expect(await Effect.runPromise(resolveHarnessForLaunch(config, "app", "pi", false))).toBe("pi");
    const missing = await failureOf(resolveHarnessForLaunch(config, "app", undefined, false));
    expect(missing instanceof Refused).toBe(true);

    await Effect.runPromise(
      setHarnessPolicy(config, {
        scope: "global",
        domain: undefined,
        selection: selection(["claude"], "claude"),
        expectedRevision: 0,
        json: true,
      }),
    );
    expect(await Effect.runPromise(resolveHarnessForLaunch(config, "app", undefined, false))).toBe(
      "claude",
    );
    const disabled = await failureOf(resolveHarnessForLaunch(config, "app", "pi", false));
    expect(disabled instanceof Refused).toBe(true);
    await Effect.runPromise(requireRecordedHarnessEnabled(config, "app", "claude", "review"));
    const disabledResume = await failureOf(
      requireRecordedHarnessEnabled(config, "app", "pi", "review"),
    );
    expect(disabledResume instanceof Refused).toBe(true);
  });

  it("replaces global and domain selections, then resets the domain to inheritance", async () => {
    const { config, path } = await setup();
    await Effect.runPromise(createDocument(config, "app"));

    const globalSelection = selection(["claude"], "claude");
    await Effect.runPromise(
      setHarnessPolicy(config, {
        scope: "global",
        domain: undefined,
        selection: globalSelection,
        expectedRevision: 0,
        json: true,
      }),
    );
    expect(await readView(config, "app")).toEqual({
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
    await Effect.runPromise(
      setHarnessPolicy(config, {
        scope: "domain",
        domain: "app",
        selection: override,
        expectedRevision: 1,
        json: true,
      }),
    );
    const replaced = await readView(config, "app");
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

    await Effect.runPromise(resetHarnessPolicy(config, "app", 2, true));
    expect((await readView(config, "app")).domain).toEqual({
      name: "app",
      mode: "inherit",
      override: null,
      effective: globalSelection,
      reenabled: [],
      reenabledMachines: [],
    });
    expect((await readView(config)).revision).toBe(3);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("warns when a domain replacement enables a harness global disables, and names it on a global save", async () => {
    const { config, path } = await setup();
    await Effect.runPromise(createDocument(config, "app"));
    await Effect.runPromise(createDocument(config, "web"));
    await Effect.runPromise(
      setHarnessPolicy(config, {
        scope: "domain",
        domain: "app",
        selection: selection(["pi", "claude"], "pi"),
        expectedRevision: 0,
        json: true,
      }),
    );
    await Effect.runPromise(
      setHarnessPolicy(config, {
        scope: "domain",
        domain: "web",
        selection: selection(["claude"], "claude"),
        expectedRevision: 1,
        json: true,
      }),
    );

    const globalSave = await Effect.runPromise(
      setHarnessPolicy(config, {
        scope: "global",
        domain: undefined,
        selection: selection(["claude"], "claude"),
        expectedRevision: 2,
        json: false,
      }),
    );
    expect(globalSave).toEqual([
      `harness policy revision 3 (${path})`,
      "global (configured): enabled claude; default claude",
      "note: app keeps pi via its replacement; reset with coordinate harness-policy domain-reset app --expected-revision 3",
    ]);

    expect(await Effect.runPromise(showHarnessPolicy(config, "app", false))).toEqual([
      `harness policy revision 3 (${path})`,
      "global (configured): enabled claude; default claude",
      "domain app (replace): enabled pi, claude; default pi",
      "  replacement: enabled pi, claude; default pi",
      "  warning: domain override enables pi, which global policy disables; reset with coordinate harness-policy domain-reset app --expected-revision 3",
    ]);
    expect(await Effect.runPromise(showHarnessPolicy(config, "web", false))).toEqual([
      `harness policy revision 3 (${path})`,
      "global (configured): enabled claude; default claude",
      "domain web (replace): enabled claude; default claude",
      "  replacement: enabled claude; default claude",
    ]);
    expect((await readView(config, "app")).domain.reenabled).toEqual(["pi"]);
    expect(
      (await Effect.runPromise(resolveEffectiveHarnessPolicy(config, "app"))).reenabled,
    ).toEqual(["pi"]);
  });

  it("rejects stale revisions without overwriting newer state", async () => {
    const { config } = await setup();
    await Effect.runPromise(
      setHarnessPolicy(config, {
        scope: "global",
        domain: undefined,
        selection: selection(["pi"], "pi"),
        expectedRevision: 0,
        json: true,
      }),
    );
    const error = await failureOf(
      setHarnessPolicy(config, {
        scope: "global",
        domain: undefined,
        selection: selection(["claude"], "claude"),
        expectedRevision: 0,
        json: true,
      }),
    );
    expect(error instanceof Refused).toBe(true);
    expect((await readView(config)).global.policy).toEqual(selection(["pi"], "pi"));
  });

  it("serializes concurrent edits and permits only one writer for a revision", async () => {
    const { config } = await setup();
    const attempts = await Promise.allSettled([
      Effect.runPromise(
        setHarnessPolicy(config, {
          scope: "global",
          domain: undefined,
          selection: selection(["pi"], "pi"),
          expectedRevision: 0,
          json: true,
        }),
      ),
      Effect.runPromise(
        setHarnessPolicy(config, {
          scope: "global",
          domain: undefined,
          selection: selection(["claude"], "claude"),
          expectedRevision: 0,
          json: true,
        }),
      ),
    ]);
    expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1);
    const rejected = attempts.find((attempt) => attempt.status === "rejected");
    expect(rejected?.status).toBe("rejected");
    if (rejected?.status === "rejected") expect(rejected.reason instanceof Refused).toBe(true);
    expect((await readView(config)).revision).toBe(1);
  });

  it("refuses a domain replacement unless the domain already exists", async () => {
    const { config } = await setup();
    const error = await failureOf(
      setHarnessPolicy(config, {
        scope: "domain",
        domain: "missing",
        selection: selection(["pi"], null),
        expectedRevision: 0,
        json: true,
      }),
    );
    expect(error instanceof Refused).toBe(true);
    expect((await readView(config)).revision).toBe(0);
  });

  it("refuses malformed, unsupported, or semantically invalid policy documents", async () => {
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
      { schemaVersion: 1, revision: 1, global: { enabled: ["codex"], default: null }, domains: {} },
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
      const { config, path } = await setup();
      const text = JSON.stringify(value);
      writeFileSync(path, text);
      const error = await failureOf(showHarnessPolicy(config, undefined, true));
      expect(error instanceof HarnessPolicyError).toBe(true);
      if (error instanceof HarnessPolicyError) {
        expect(error.path).toBe(path);
        expect(error.message).toContain(path);
      }
      expect(readFileSync(path, "utf8")).toBe(text);
    }
  });

  it("does not replace an invalid policy when an edit is requested", async () => {
    const { config, path } = await setup();
    const text = JSON.stringify({ schemaVersion: 9, revision: 1, domains: {} });
    writeFileSync(path, text);
    const error = await failureOf(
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
  });

  it("reads a version 1 file with seeded roles and saves version 3 on the next write", async () => {
    const { config, path } = await setup();
    writeFileSync(
      path,
      JSON.stringify({
        schemaVersion: 1,
        revision: 4,
        global: { enabled: ["pi"], default: "pi" },
        domains: {},
      }),
    );
    expect((await readView(config)).global.policy).toEqual(selection(["pi"], "pi"));
    await Effect.runPromise(
      setHarnessPolicy(config, {
        scope: "global",
        domain: undefined,
        selection: { machines: { enabled: ["nuc", "core"], default: "nuc" } },
        expectedRevision: 4,
        json: true,
      }),
    );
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
  });

  it("upgrades version 2 machine policies to version 3 on a role edit", async () => {
    const { config, path } = await setup();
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
      (await readView(config)).global.policy.roles.map((role: { name: string }) => role.name),
    ).toEqual(["implementer", "reviewer", "researcher", "retro"]);
    await Effect.runPromise(
      setHarnessPolicy(config, {
        scope: "global",
        domain: undefined,
        selection: { roles: [] },
        expectedRevision: 6,
        json: true,
      }),
    );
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
  });

  it("keeps the part a set leaves out, starting a new domain replacement from global", async () => {
    const { config } = await setup();
    await Effect.runPromise(createDocument(config, "app"));
    const machines = { enabled: ["nuc"], default: "nuc" };
    await Effect.runPromise(
      setHarnessPolicy(config, {
        scope: "global",
        domain: undefined,
        selection: { enabled: ["claude"], default: "claude", machines },
        expectedRevision: 0,
        json: true,
      }),
    );
    await Effect.runPromise(
      setHarnessPolicy(config, {
        scope: "domain",
        domain: "app",
        selection: { enabled: ["pi"], default: "pi" },
        expectedRevision: 1,
        json: true,
      }),
    );
    expect((await readView(config, "app")).domain.override).toEqual({
      enabled: ["pi"],
      default: "pi",
      machines,
      roles: DEFAULT_DELEGATE_ROLES.map(({ name }) => ({ name, models: {} })),
    });
    const partial = await failureOf(
      setHarnessPolicy(config, {
        scope: "global",
        domain: undefined,
        selection: { enabled: ["pi"] },
        expectedRevision: 2,
        json: true,
      }),
    );
    expect(partial instanceof Refused).toBe(true);
    const empty = await failureOf(
      setHarnessPolicy(config, {
        scope: "global",
        domain: undefined,
        selection: {},
        expectedRevision: 2,
        json: true,
      }),
    );
    expect(empty instanceof Refused).toBe(true);
  });

  it("places a launch by explicit machine, then the default when it applies, then the caller", async () => {
    const { config } = await setup();
    const launch = (requested: string | undefined, defaultApplies: boolean) =>
      resolveMachineForLaunch(config, "app", {
        requested,
        caller: "core",
        core: "core",
        defaultApplies,
      });
    expect(await Effect.runPromise(launch(undefined, true))).toBe("core");
    expect(await Effect.runPromise(launch("nuc", true))).toBe("nuc");

    await Effect.runPromise(
      setHarnessPolicy(config, {
        scope: "global",
        domain: undefined,
        selection: { machines: { enabled: ["nuc", "studio"], default: "nuc" } },
        expectedRevision: 0,
        json: true,
      }),
    );
    expect(await Effect.runPromise(launch(undefined, true))).toBe("nuc");
    expect(await Effect.runPromise(launch("studio", true))).toBe("studio");
    const here = await failureOf(launch(undefined, false));
    expect(here instanceof Refused && here.message).toBe(
      "machine core is disabled by global policy for app; enabled machines: nuc, studio; pass --machine with an enabled machine",
    );
    const named = await failureOf(launch("core", true));
    expect(named instanceof Refused && named.message).toBe(
      "machine core is disabled by global policy for app; enabled machines: nuc, studio",
    );
    await Effect.runPromise(requireRecordedMachineEnabled(config, "app", "nuc", "core", "fix"));
    const resume = await failureOf(
      requireRecordedMachineEnabled(config, "app", "core", "core", "fix"),
    );
    expect(resume instanceof Refused && resume.message).toBe(
      "cannot resume fix: its machine core is disabled by global policy for app; enable it explicitly before resuming",
    );
  });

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
