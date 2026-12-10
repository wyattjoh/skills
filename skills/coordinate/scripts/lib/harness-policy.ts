import { Effect, Result, Schema } from "effect";
import { documentExists } from "./backlog-doc.ts";
import type { Config } from "./config.ts";
import { Refused } from "./fleet.ts";
import { canonicalMachine, localMachine } from "./delegate-capacity.ts";
import * as hc from "./herdr.ts";
import { stateStore } from "./state.ts";
import { filesPath } from "./state-files.ts";
import {
  type BacklogError,
  type CommandStep,
  keys,
  runCommand,
  type StoreOffline,
  type StoreSession,
  type StoreUnreadable,
} from "./state-store.ts";

/**
 * Delegate harnesses currently supported by Coordinate.
 */
export const DELEGATE_HARNESSES = ["pi", "claude"] as const;

/**
 * A supported delegate harness.
 */
export type DelegateHarness = (typeof DELEGATE_HARNESSES)[number];

/**
 * The Herdr machines delegates may start on for a policy scope: every machine (`any`) or a list
 * of Herdr machine names, and the default a launch without `--machine` uses (null: the
 * coordinator's own machine).
 */
export type MachineSelection = {
  enabled: "any" | string[];
  default: string | null;
};

/**
 * A delegate role, the optional model selected for each supported harness, and an optional
 * description telling a coordinator when to choose it.
 */
export type DelegateRole = {
  name: string;
  description?: string;
  models: Record<DelegateHarness, string | undefined>;
};

/**
 * The complete set of harnesses enabled for a policy scope, its optional default, the machines
 * delegates may start on, and the models assigned to named roles.
 */
export type HarnessSelection = {
  enabled: DelegateHarness[];
  default: DelegateHarness | null;
  machines: MachineSelection;
  roles: DelegateRole[];
};

/**
 * A replacement for one scope: the harness pair, the machines, or both. An omitted part keeps the
 * scope's current effective value.
 */
export type HarnessSelectionInput = {
  enabled?: DelegateHarness[];
  default?: DelegateHarness | null;
  machines?: MachineSelection;
  roles?: DelegateRole[];
};

/**
 * A valid policy document could not be read or written (exit 2, not a user refusal).
 */
export class HarnessPolicyError extends Schema.TaggedError<HarnessPolicyError>()(
  "HarnessPolicyError",
  { path: Schema.String, message: Schema.String },
) {}

/**
 * A versioned policy file. An omitted global value preserves the legacy behavior. Version 1 files
 * carry no machines or roles, version 2 files carry no roles, and every write saves version 3.
 */
export type HarnessPolicyDocument = {
  schemaVersion: 3;
  revision: number;
  global: HarnessSelection | undefined;
  domains: Record<string, HarnessSelection>;
};

/**
 * The effective policy for a domain and the source that supplied it.
 */
export type EffectiveHarnessPolicy = {
  domain: string;
  revision: number;
  source: "legacy" | "global" | "domain";
  selection: HarnessSelection;
  /**
   * Harnesses the domain replacement enables that the global selection disables.
   */
  reenabled: DelegateHarness[];
  /**
   * Machines the domain replacement enables that the global selection disables.
   */
  reenabledMachines: MachineReenable;
};

/**
 * Machines a replacement enables that global disables: the names, or `any` when the replacement
 * allows every machine and global lists some.
 */
export type MachineReenable = "any" | string[];

/**
 * A domain whose replacement keeps harnesses or machines enabled that the global selection disables.
 */
export type HarnessReenable = {
  domain: string;
  harnesses: DelegateHarness[];
  machines: MachineReenable;
};

/**
 * The machines `show` knows: this core's Herdr name and the others `hc machine ls` lists, for an
 * editor's choices. Empty when Herdr could not be asked.
 */
export type KnownMachines = {
  local: string | null;
  others: string[];
  /**
   * Each other machine's connection state as Herdr reports it (connected, disconnected,
   * unreachable).
   */
  states: Record<string, string>;
};

/**
 * The value displayed for a domain, including whether it inherits or replaces the global policy.
 */
export type HarnessPolicyView = {
  schemaVersion: 3;
  revision: number;
  path: string;
  machines: KnownMachines;
  global: {
    source: "legacy" | "configured";
    policy: HarnessSelection;
    /**
     * Every domain whose replacement enables a harness this global selection disables.
     */
    reenabledBy: HarnessReenable[];
  };
  domain: {
    name: string;
    mode: "inherit" | "replace";
    override: HarnessSelection | null;
    effective: HarnessSelection;
    /**
     * Harnesses the replacement enables that global disables; empty when inheriting.
     */
    reenabled: DelegateHarness[];
    /**
     * Machines the replacement enables that global disables; empty when inheriting.
     */
    reenabledMachines: MachineReenable;
  } | null;
};

const DOMAIN_NAME = /^[a-z0-9][a-z0-9._-]*$/;
const ROLE_NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const MODEL_ID = /^[^\s]+$/;
const hasControlCharacter = (value: string): boolean =>
  Array.from(value).some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f;
  });
// A Herdr machine name as the policy stores it: no whitespace, comma or slash.
const MACHINE_NAME = /^[^\s,/]+$/;
const HARNESS_ORDER = DELEGATE_HARNESSES;

/**
 * The example roles seeded into legacy policy state.
 */
export const DEFAULT_DELEGATE_ROLES: DelegateRole[] = [
  { name: "implementer", models: { pi: undefined, claude: undefined } },
  { name: "reviewer", models: { pi: undefined, claude: undefined } },
  { name: "researcher", models: { pi: undefined, claude: undefined } },
  { name: "retro", models: { pi: undefined, claude: undefined } },
];

const defaultRoles = (): DelegateRole[] =>
  DEFAULT_DELEGATE_ROLES.map((role) => ({ ...role, models: { ...role.models } }));

/**
 * Whether a role name is a lowercase kebab-case identifier.
 * @param name Candidate name.
 * @returns True for a 1 to 32 character role name.
 */
export const validDelegateRoleName = (name: string): boolean =>
  name.length <= 32 && ROLE_NAME.test(name);

/**
 * The longest role description the policy stores.
 */
export const ROLE_DESCRIPTION_MAX = 400;

/**
 * Whether a value can be stored as a role description: one line of trimmed text.
 * @param value Candidate description.
 * @returns True for 1 to ROLE_DESCRIPTION_MAX characters without control characters.
 */
export const validDelegateRoleDescription = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= ROLE_DESCRIPTION_MAX &&
  value.trim() === value &&
  !hasControlCharacter(value);

/**
 * Roles as a coordinator reads them when choosing one: each name with its description.
 * @param roles The scope's roles.
 * @returns One line per role, or "none".
 */
export const rolesText = (roles: readonly DelegateRole[]): string =>
  roles.length === 0
    ? "none"
    : roles.some((role) => role.description !== undefined)
      ? roles
          .map((role) =>
            role.description === undefined ? role.name : `${role.name} (${role.description})`,
          )
          .join("; ")
      : roles.map((role) => role.name).join(", ");

/**
 * Without a machine policy every machine is allowed and a launch starts on the coordinator's own.
 */
export const LEGACY_MACHINE_SELECTION: MachineSelection = { enabled: "any", default: null };

/**
 * The legacy CLI accepts explicit Pi or Claude choices and has no implicit harness default.
 */
export const LEGACY_HARNESS_SELECTION: HarnessSelection = {
  enabled: ["pi", "claude"],
  default: null,
  machines: LEGACY_MACHINE_SELECTION,
  roles: defaultRoles(),
};

/**
 * Whether a string can be stored as a machine name.
 * @param name Candidate name.
 * @returns True when it has no whitespace, comma or slash.
 */
export const validMachineName = (name: string): boolean => MACHINE_NAME.test(name);

/**
 * The versioned policy document in Coordinate's configured state directory.
 * @param stateDir Coordinate state directory.
 * @returns The policy file path.
 */
export const harnessPolicyPath = (stateDir: string): string => filesPath(stateDir, keys.policy());

/**
 * Serialize a policy edit and the domain-rename policy guard against the same reserved lock,
 * alongside any domain locks needed by the operation. The reserved lock name starts with `@`,
 * which cannot be a domain name.
 * @param config Coordinate configuration.
 * @param domains Additional domain locks to acquire in the same sorted lock set.
 * @param effect Operation to run while all locks are held.
 * @returns The operation's result.
 */
export const holdingHarnessPolicyLocks = <A, E, R>(
  config: Config,
  domains: readonly string[],
  use: (session: StoreSession) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | BacklogError, R> =>
  stateStore(config.stateDir).exclusive([keys.policy(), ...domains.map(keys.backlog)], use);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const hasOnlyKeys = (value: Record<string, unknown>, allowed: readonly string[]): boolean =>
  Object.keys(value).every((key) => allowed.includes(key));

const canonicalEnabled = (values: readonly DelegateHarness[]): DelegateHarness[] =>
  HARNESS_ORDER.filter((harness) => values.includes(harness));

const validateMachines = (value: unknown, context: string): MachineSelection => {
  if (!isRecord(value)) throw new Error(`${context} must be an object`);
  if (!hasOnlyKeys(value, ["enabled", "default"])) throw new Error(`${context} has unknown fields`);
  let enabled: MachineSelection["enabled"];
  if (value.enabled === "any") enabled = "any";
  else if (Array.isArray(value.enabled)) {
    const names: string[] = [];
    for (const candidate of value.enabled) {
      if (typeof candidate !== "string" || !validMachineName(candidate))
        throw new Error(`${context}.enabled contains an invalid machine name`);
      names.push(candidate);
    }
    if (new Set(names).size !== names.length)
      throw new Error(`${context}.enabled contains duplicate machines`);
    enabled = names.toSorted();
  } else throw new Error(`${context}.enabled must be "any" or an array of machine names`);
  const defaultMachine = value.default;
  if (
    defaultMachine !== null &&
    (typeof defaultMachine !== "string" || !validMachineName(defaultMachine))
  )
    throw new Error(`${context}.default must be a machine name or null`);
  if (defaultMachine !== null && enabled !== "any" && !enabled.includes(defaultMachine))
    throw new Error(`${context}.default must also be enabled`);
  return { enabled, default: defaultMachine };
};

const validateRoles = (value: unknown, context: string): DelegateRole[] => {
  if (!Array.isArray(value)) throw new Error(`${context} must be an array`);
  const names = new Set<string>();
  return value.map((candidate, index) => {
    const entry = `${context}[${index}]`;
    if (!isRecord(candidate) || !hasOnlyKeys(candidate, ["name", "description", "models"]))
      throw new Error(`${entry} must have only name, description and models`);
    const name = candidate.name;
    if (typeof name !== "string" || !validDelegateRoleName(name))
      throw new Error(`${entry}.name must be a lowercase kebab-case role name`);
    if (names.has(name)) throw new Error(`${context} contains duplicate role ${name}`);
    names.add(name);
    const description = candidate.description;
    if (description !== undefined && !validDelegateRoleDescription(description))
      throw new Error(
        `${entry}.description must be 1 to ${ROLE_DESCRIPTION_MAX} characters of one-line text`,
      );
    if (!isRecord(candidate.models) || !hasOnlyKeys(candidate.models, HARNESS_ORDER))
      throw new Error(`${entry}.models must contain only supported harnesses`);
    const models: DelegateRole["models"] = { pi: undefined, claude: undefined };
    for (const harness of HARNESS_ORDER) {
      const model = candidate.models[harness];
      if (model === undefined) continue;
      if (
        typeof model !== "string" ||
        model.length === 0 ||
        model.length > 256 ||
        model.trim() !== model ||
        !MODEL_ID.test(model) ||
        hasControlCharacter(model)
      )
        throw new Error(
          `${entry}.models.${harness} must be a non-empty model ID without whitespace`,
        );
      models[harness] = model;
    }
    return description === undefined ? { name, models } : { name, description, models };
  });
};

const validateSelection = (
  value: unknown,
  context: string,
  version: 1 | 2 | 3,
): HarnessSelection => {
  if (!isRecord(value)) throw new Error(`${context} must be an object`);
  const allowed =
    version === 1
      ? ["enabled", "default"]
      : version === 2
        ? ["enabled", "default", "machines"]
        : ["enabled", "default", "machines", "roles"];
  if (!hasOnlyKeys(value, allowed)) throw new Error(`${context} has unknown fields`);
  if (!Array.isArray(value.enabled)) throw new Error(`${context}.enabled must be an array`);
  const enabled: DelegateHarness[] = [];
  for (const candidate of value.enabled) {
    if (typeof candidate !== "string" || !DELEGATE_HARNESSES.includes(candidate as DelegateHarness))
      throw new Error(`${context}.enabled contains an unsupported harness`);
    enabled.push(candidate as DelegateHarness);
  }
  if (new Set(enabled).size !== enabled.length)
    throw new Error(`${context}.enabled contains duplicate harnesses`);
  const defaultHarness = value.default;
  if (
    defaultHarness !== null &&
    (typeof defaultHarness !== "string" ||
      !DELEGATE_HARNESSES.includes(defaultHarness as DelegateHarness))
  )
    throw new Error(`${context}.default must be pi, claude or null`);
  if (defaultHarness !== null && !enabled.includes(defaultHarness as DelegateHarness))
    throw new Error(`${context}.default must also be enabled`);
  if (version !== 1 && !Object.hasOwn(value, "machines"))
    throw new Error(`${context}.machines is required`);
  if (version === 3 && !Object.hasOwn(value, "roles"))
    throw new Error(`${context}.roles is required`);
  return {
    enabled: canonicalEnabled(enabled),
    default: defaultHarness as DelegateHarness | null,
    machines:
      version === 1
        ? LEGACY_MACHINE_SELECTION
        : validateMachines(value.machines, `${context}.machines`),
    roles: version === 3 ? validateRoles(value.roles, `${context}.roles`) : defaultRoles(),
  };
};

const validateDocument = (value: unknown): HarnessPolicyDocument => {
  if (!isRecord(value)) throw new Error("must be a JSON object");
  if (!hasOnlyKeys(value, ["schemaVersion", "revision", "global", "domains"]))
    throw new Error("contains unknown fields");
  if (value.schemaVersion !== 1 && value.schemaVersion !== 2 && value.schemaVersion !== 3)
    throw new Error(`unsupported schemaVersion ${String(value.schemaVersion)}`);
  const version = value.schemaVersion;
  if (!Number.isSafeInteger(value.revision) || (value.revision as number) < 1)
    throw new Error("revision must be a positive safe integer");
  if (!isRecord(value.domains)) throw new Error("domains must be an object");

  const domains: Record<string, HarnessSelection> = {};
  for (const [domain, selection] of Object.entries(value.domains)) {
    if (!DOMAIN_NAME.test(domain)) throw new Error(`invalid domain name ${domain}`);
    domains[domain] = validateSelection(selection, `domains.${domain}`, version);
  }

  const global = Object.hasOwn(value, "global")
    ? validateSelection(value.global, "global", version)
    : undefined;
  return { schemaVersion: 3, revision: value.revision as number, global, domains };
};

const missingDocument = (): HarnessPolicyDocument => ({
  schemaVersion: 3,
  revision: 0,
  global: undefined,
  domains: {},
});

const decodeDocument = (path: string, value: unknown) =>
  Effect.gen(function* () {
    if (value === null) return missingDocument();
    try {
      return validateDocument(value);
    } catch (cause) {
      return yield* new HarnessPolicyError({
        path,
        message: `${path}: ${cause instanceof Error ? cause.message : String(cause)}`,
      });
    }
  });

const policyLocation = (config: Config): string =>
  stateStore(config.stateDir).location(keys.policy());

const unreadablePolicy = (error: StoreUnreadable): HarnessPolicyError =>
  new HarnessPolicyError({
    path: error.location,
    message:
      error.stage === "read"
        ? `${error.location}: cannot read: ${error.message}`
        : `${error.location}: ${error.message}`,
  });

const readDocument = Effect.fn("readHarnessPolicyDocument")(function* (config: Config) {
  const stored = yield* stateStore(config.stateDir)
    .read(keys.policy())
    .pipe(Effect.catchTag("StoreUnreadable", (error) => Effect.fail(unreadablePolicy(error))));
  return yield* decodeDocument(policyLocation(config), stored.value);
});

/**
 * Change the policy document through the store: decode it, apply `step`, and write the result
 * when `step` returns one, re-run on a lost write race.
 */
const changePolicy = (
  config: Config,
  step: (
    current: HarnessPolicyDocument,
  ) => Effect.Effect<
    HarnessPolicyDocument | { unchanged: HarnessPolicyDocument },
    Refused | StoreOffline
  >,
) => {
  const path = policyLocation(config);
  return runCommand(stateStore(config.stateDir), keys.policy(), (stored) =>
    Effect.gen(function* () {
      const current = yield* decodeDocument(path, stored.value);
      const next = yield* step(current);
      if ("unchanged" in next)
        return { write: false, value: next.unchanged } satisfies CommandStep<HarnessPolicyDocument>;
      return {
        write: true,
        next: documentValue(next),
        value: next,
      } satisfies CommandStep<HarnessPolicyDocument>;
    }),
  ).pipe(
    Effect.mapError((error) =>
      error._tag === "StoreUnreadable" ? unreadablePolicy(error) : error,
    ),
  );
};

/**
 * The harnesses a domain replacement enables that the global selection disables.
 * @param override The domain's replacement selection.
 * @param global The effective global selection.
 * @returns The re-enabled harnesses in canonical order, empty when none.
 */
export const reenabledHarnesses = (
  override: HarnessSelection,
  global: HarnessSelection,
): DelegateHarness[] => override.enabled.filter((harness) => !global.enabled.includes(harness));

/**
 * The machines a domain replacement enables that the global selection disables.
 * @param override The domain's replacement machines.
 * @param global The effective global machines.
 * @returns The re-enabled machine names, `any` when the replacement allows every machine and
 * global lists some, or an empty list.
 */
export const reenabledMachines = (
  override: MachineSelection,
  global: MachineSelection,
): MachineReenable => {
  const allowed = global.enabled;
  if (allowed === "any") return [];
  if (override.enabled === "any") return "any";
  return override.enabled.filter((machine) => !allowed.includes(machine));
};

const machineReenableText = (machines: MachineReenable): string =>
  machines === "any" ? "any machine" : machines.join(", ");

const reenabledByOf = (state: HarnessPolicyDocument): HarnessReenable[] => {
  const globalPolicy = state.global ?? LEGACY_HARNESS_SELECTION;
  return Object.entries(state.domains)
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([domain, override]) => ({
      domain,
      harnesses: reenabledHarnesses(override, globalPolicy),
      machines: reenabledMachines(override.machines, globalPolicy.machines),
    }))
    .filter((entry) => entry.harnesses.length > 0 || entry.machines.length > 0);
};

const policyOf = (state: HarnessPolicyDocument, domain: string): EffectiveHarnessPolicy => {
  const domainPolicy = Object.hasOwn(state.domains, domain) ? state.domains[domain] : undefined;
  const globalPolicy = state.global ?? LEGACY_HARNESS_SELECTION;
  return {
    domain,
    revision: state.revision,
    source:
      domainPolicy === undefined ? (state.global === undefined ? "legacy" : "global") : "domain",
    selection: domainPolicy ?? globalPolicy,
    reenabled: domainPolicy === undefined ? [] : reenabledHarnesses(domainPolicy, globalPolicy),
    reenabledMachines:
      domainPolicy === undefined
        ? []
        : reenabledMachines(domainPolicy.machines, globalPolicy.machines),
  };
};

const NO_KNOWN_MACHINES: KnownMachines = { local: null, others: [], states: {} };

const viewOf = (
  config: Config,
  state: HarnessPolicyDocument,
  domain: string | undefined,
  machines: KnownMachines = NO_KNOWN_MACHINES,
): HarnessPolicyView => {
  const globalPolicy = state.global ?? LEGACY_HARNESS_SELECTION;
  const effective = domain === undefined ? undefined : policyOf(state, domain);
  const domainPolicy = effective?.source === "domain" ? effective.selection : undefined;
  return {
    schemaVersion: 3,
    revision: state.revision,
    path: policyLocation(config),
    machines,
    global: {
      source: state.global === undefined ? "legacy" : "configured",
      policy: globalPolicy,
      reenabledBy: reenabledByOf(state),
    },
    domain:
      domain === undefined
        ? null
        : {
            name: domain,
            mode: domainPolicy === undefined ? "inherit" : "replace",
            override: domainPolicy ?? null,
            effective: effective?.selection ?? globalPolicy,
            reenabled: effective?.reenabled ?? [],
            reenabledMachines: effective?.reenabledMachines ?? [],
          },
  };
};

const machinesText = (machines: MachineSelection): string =>
  `machines ${machines.enabled === "any" ? "any" : machines.enabled.length > 0 ? machines.enabled.join(", ") : "none"}; default machine ${machines.default ?? "this machine"}`;

const legacyMachines = (machines: MachineSelection): boolean =>
  machines.enabled === "any" && machines.default === null;

// Legacy machines (any machine, launch here) are left out, as before machine policy existed.
const selectionText = (selection: HarnessSelection): string =>
  `enabled ${selection.enabled.length > 0 ? selection.enabled.join(", ") : "none"}; default ${selection.default ?? "none"}${legacyMachines(selection.machines) ? "" : `; ${machinesText(selection.machines)}`}`;

const reenableText = (harnesses: DelegateHarness[], machines: MachineReenable): string =>
  [
    ...(harnesses.length > 0 ? [harnesses.join(", ")] : []),
    ...(machines.length > 0 ? [machineReenableText(machines)] : []),
  ].join(" and ");

const resetCommand = (domain: string, revision: number): string =>
  `coordinate harness-policy domain-reset ${domain} --expected-revision ${revision}`;

// A role line per role once any role is described, so a coordinator choosing --role reads why
// each exists.
const roleLines = (roles: readonly DelegateRole[]): string[] =>
  roles.every((role) => role.description === undefined)
    ? []
    : roles.map(
        (role) =>
          `  role ${role.name}: ${role.description ?? "no description"} (${DELEGATE_HARNESSES.map((harness) => `${harness} ${role.models[harness] ?? "default"}`).join(", ")})`,
      );

const renderView = (view: HarnessPolicyView, json: boolean): string[] => {
  if (json) return [JSON.stringify(view, null, 2)];
  const lines = [
    `harness policy revision ${view.revision} (${view.path})`,
    `global (${view.global.source}): ${selectionText(view.global.policy)}`,
  ];
  if (view.domain) {
    lines.push(
      `domain ${view.domain.name} (${view.domain.mode}): ${selectionText(view.domain.effective)}`,
      ...roleLines(view.domain.effective.roles),
    );
    if (view.domain.override) lines.push(`  replacement: ${selectionText(view.domain.override)}`);
    if (view.domain.reenabled.length > 0 || view.domain.reenabledMachines.length > 0)
      lines.push(
        `  warning: domain override enables ${reenableText(view.domain.reenabled, view.domain.reenabledMachines)}, which global policy disables; reset with ${resetCommand(view.domain.name, view.revision)}`,
      );
    return lines;
  }
  lines.push(...roleLines(view.global.policy.roles));
  for (const entry of view.global.reenabledBy)
    lines.push(
      `note: ${entry.domain} keeps ${reenableText(entry.harnesses, entry.machines)} via its replacement; reset with ${resetCommand(entry.domain, view.revision)}`,
    );
  return lines;
};

const validDomain = (domain: string): boolean => DOMAIN_NAME.test(domain);

const checkExpectedRevision = (
  current: HarnessPolicyDocument,
  expectedRevision: number,
): Effect.Effect<void, Refused> => {
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)
    return Effect.fail(
      new Refused({ message: "--expected-revision must be a non-negative safe integer" }),
    );
  if (current.revision !== expectedRevision)
    return Effect.fail(
      new Refused({
        message: `stale harness policy revision: expected ${expectedRevision}, current ${current.revision}; run coordinate harness-policy show and retry with the current revision`,
      }),
    );
  if (current.revision >= Number.MAX_SAFE_INTEGER)
    return Effect.fail(
      new Refused({ message: "harness policy revision cannot be incremented safely" }),
    );
  return Effect.void;
};

const documentValue = (state: HarnessPolicyDocument) => ({
  schemaVersion: 3,
  revision: state.revision,
  ...(state.global === undefined ? {} : { global: state.global }),
  domains: state.domains,
});

const validateDomainArgument = (domain: string): Effect.Effect<void, Refused> =>
  validDomain(domain)
    ? Effect.void
    : Effect.fail(
        new Refused({
          message: `${domain} is not a domain name: lowercase letters, digits, . _ -`,
        }),
      );

/**
 * Show the stored global policy and, optionally, one domain's effective inherited or replacement value.
 * @param config Coordinate configuration.
 * @param domain Domain to resolve, if requested.
 * @param json Render JSON instead of text.
 * @returns Lines to print.
 */
export const showHarnessPolicy = Effect.fn("showHarnessPolicy")(function* (
  config: Config,
  domain: string | undefined,
  json: boolean,
  machines: KnownMachines = NO_KNOWN_MACHINES,
) {
  if (domain !== undefined) yield* validateDomainArgument(domain);
  const state = yield* readDocument(config);
  return renderView(viewOf(config, state, domain, machines), json);
});

/**
 * Resolve the current effective harness policy for one domain.
 * @param config Coordinate configuration.
 * @param domain Domain whose policy applies.
 * @returns The effective selection, its source, and the file revision.
 */
export const resolveEffectiveHarnessPolicy = Effect.fn("resolveEffectiveHarnessPolicy")(function* (
  config: Config,
  domain: string,
) {
  yield* validateDomainArgument(domain);
  return policyOf(yield* readDocument(config), domain);
});

/**
 * Resolve a new launch's explicit harness or configured default, refusing disabled or unselected choices.
 * @param config Coordinate configuration.
 * @param domain Domain whose policy applies.
 * @param requested Explicitly requested harness, if any.
 * @param requireExplicit Require a named choice, used when retrying a queued launch.
 * @returns The authorized harness.
 */
export const resolveHarnessForLaunch = Effect.fn("resolveHarnessForLaunch")(function* (
  config: Config,
  domain: string,
  requested: DelegateHarness | undefined,
  requireExplicit: boolean,
) {
  if (requireExplicit && requested === undefined)
    return yield* new Refused({
      message: `--retry-queued requires the original authorized harness explicitly: pass --harness pi|claude when retrying ${domain}'s queued item`,
    });
  const effective = yield* resolveEffectiveHarnessPolicy(config, domain);
  if (requested !== undefined) {
    if (!effective.selection.enabled.includes(requested))
      return yield* new Refused({
        message: `harness ${requested} is disabled by ${effective.source} policy for ${domain}; enabled harnesses: ${effective.selection.enabled.join(", ") || "none"}`,
      });
    return requested;
  }
  if (effective.selection.default !== null) return effective.selection.default;
  return yield* new Refused({
    message: `no harness was selected for ${domain}: pass --harness pi|claude or configure an enabled default with coordinate harness-policy`,
  });
});

/**
 * Require a recorded resume harness to remain enabled without substituting the current default.
 * @param config Coordinate configuration.
 * @param domain Domain whose policy applies.
 * @param harness Harness recorded for the ended session.
 * @param name Delegate name, for the refusal message.
 * @returns Nothing when the recorded harness is enabled.
 */
export const requireRecordedHarnessEnabled = Effect.fn("requireRecordedHarnessEnabled")(function* (
  config: Config,
  domain: string,
  harness: DelegateHarness,
  name: string,
) {
  const effective = yield* resolveEffectiveHarnessPolicy(config, domain);
  if (!effective.selection.enabled.includes(harness))
    return yield* new Refused({
      message: `cannot resume ${name}: its recorded harness ${harness} is disabled by ${effective.source} policy for ${domain}; enable it explicitly before resuming`,
    });
});

/**
 * Read the model assigned to one role for the selected harness.
 * @param selection Effective harness selection.
 * @param role Role name, or undefined when this launch has no role.
 * @param harness The selected delegate harness.
 * @returns The configured model, or undefined for the harness default.
 */
export const modelForRole = (
  selection: HarnessSelection,
  role: string | undefined,
  harness: DelegateHarness,
): string | undefined => selection.roles.find((entry) => entry.name === role)?.models[harness];

/**
 * The machines an editor can choose: this core and the others Herdr knows. Best effort: when Herdr
 * cannot be asked, nothing is known and the editor offers no machines.
 * @returns This core's name and the other machines' names.
 */
export const knownMachines = Effect.fn("knownMachines")(function* () {
  const local = yield* localMachine().pipe(Effect.catch(() => Effect.succeed(null)));
  const listed = yield* hc.machineList().pipe(Effect.catch(() => Effect.succeed([])));
  const others = listed.filter((machine) => machine.name !== local);
  return {
    local,
    others: others.map((machine) => machine.name).toSorted(),
    states: Object.fromEntries(others.map((machine) => [machine.name, machine.state])),
  } satisfies KnownMachines;
});

/**
 * Store a machine selection under canonical Herdr names, refusing a name Herdr does not know:
 * `local` and this host's hostname become this core's name.
 * @param machines The selection as typed.
 * @returns The canonical selection.
 */
export const canonicalMachineSelection = Effect.fn("canonicalMachineSelection")(function* (
  machines: MachineSelection,
) {
  const core = yield* localMachine();
  const known = new Set([core, ...(yield* hc.machineNames())]);
  const canonical = (name: string) =>
    Effect.gen(function* () {
      const machine = canonicalMachine(name, core);
      if (!known.has(machine))
        return yield* new Refused({
          message: `unknown Herdr machine ${name}; known machines: ${[...known].toSorted().join(", ")}`,
        });
      return machine;
    });
  const enabled =
    machines.enabled === "any"
      ? ("any" as const)
      : yield* Effect.forEach(machines.enabled, canonical);
  const defaultMachine = machines.default === null ? null : yield* canonical(machines.default);
  return { enabled, default: defaultMachine } satisfies MachineSelection;
});

const machineAllowed = (machines: MachineSelection, machine: string, core: string): boolean =>
  machines.enabled === "any" ||
  machines.enabled.some((name) => canonicalMachine(name, core) === machine);

const enabledMachinesText = (machines: MachineSelection): string =>
  machines.enabled === "any" ? "any" : machines.enabled.join(", ") || "none";

/**
 * Resolve the machine a new launch starts on: the explicit `--machine`, else the policy's default
 * machine when it applies to this launch, else the caller's own machine, refusing a machine the
 * effective policy disables.
 * @param config Coordinate configuration.
 * @param domain Domain whose policy applies.
 * @param input The canonical requested machine, the caller's machine, this core's name, and
 * whether the default machine may place this launch.
 * @returns The authorized machine's canonical Herdr name.
 */
export const resolveMachineForLaunch = Effect.fn("resolveMachineForLaunch")(function* (
  config: Config,
  domain: string,
  input: {
    requested: string | undefined;
    caller: string;
    core: string;
    defaultApplies: boolean;
  },
) {
  const effective = yield* resolveEffectiveHarnessPolicy(config, domain);
  const machines = effective.selection.machines;
  const fallback =
    input.defaultApplies && machines.default !== null
      ? canonicalMachine(machines.default, input.core)
      : input.caller;
  const machine = input.requested ?? fallback;
  if (!machineAllowed(machines, machine, input.core))
    return yield* new Refused({
      message: `machine ${machine} is disabled by ${effective.source} policy for ${domain}; enabled machines: ${enabledMachinesText(machines)}${input.requested === undefined ? "; pass --machine with an enabled machine" : ""}`,
    });
  return machine;
});

/**
 * Require a recorded resume machine to remain enabled.
 * @param config Coordinate configuration.
 * @param domain Domain whose policy applies.
 * @param machine Canonical machine recorded for the ended session.
 * @param core This core's Herdr name.
 * @param name Delegate name, for the refusal message.
 * @returns Nothing when the recorded machine is enabled.
 */
export const requireRecordedMachineEnabled = Effect.fn("requireRecordedMachineEnabled")(function* (
  config: Config,
  domain: string,
  machine: string,
  core: string,
  name: string,
) {
  const effective = yield* resolveEffectiveHarnessPolicy(config, domain);
  if (!machineAllowed(effective.selection.machines, machine, core))
    return yield* new Refused({
      message: `cannot resume ${name}: its machine ${machine} is disabled by ${effective.source} policy for ${domain}; enable it explicitly before resuming`,
    });
});

/**
 * Render startup or resume status for the effective policy, reporting malformed state without hiding status.
 * @param config Coordinate configuration.
 * @param domain Domain whose policy to show.
 * @returns Policy status lines, or a visible error line when policy state is invalid.
 */
export const harnessPolicyStatus = Effect.fn("harnessPolicyStatus")(function* (
  config: Config,
  domain: string,
) {
  const result = yield* showHarnessPolicy(config, domain, false).pipe(Effect.result);
  return Result.isSuccess(result)
    ? result.success
    : [`harness policy unavailable: ${result.failure.message}`];
});

/**
 * Replace either the global selection or one domain's complete replacement policy using a revision check.
 * @param config Coordinate configuration.
 * @param input Scope, domain, complete selection, expected revision and output format.
 * @returns Lines describing the committed policy.
 */
export const setHarnessPolicy = Effect.fn("setHarnessPolicy")(function* (
  config: Config,
  input: {
    scope: "global" | "domain";
    domain: string | undefined;
    selection: HarnessSelectionInput;
    expectedRevision: number;
    json: boolean;
  },
) {
  if (input.scope === "domain") {
    if (input.domain === undefined)
      return yield* new Refused({ message: "domain scope requires a domain name" });
    yield* validateDomainArgument(input.domain);
  } else if (input.domain !== undefined) {
    return yield* new Refused({ message: "global scope does not accept a domain name" });
  }
  const { enabled, default: defaultHarness, machines, roles } = input.selection;
  if ((enabled === undefined) !== (defaultHarness === undefined))
    return yield* new Refused({
      message: "invalid harness policy: give the enabled harnesses and the default together",
    });
  if (enabled === undefined && machines === undefined && roles === undefined)
    return yield* new Refused({
      message: "invalid harness policy: give the harnesses, the machines, roles, or a combination",
    });
  const complete = (base: HarnessSelection) =>
    Effect.try({
      try: () =>
        validateSelection(
          {
            enabled: enabled ?? base.enabled,
            default: defaultHarness === undefined ? base.default : defaultHarness,
            machines: machines ?? base.machines,
            roles: roles ?? base.roles,
          },
          "policy",
          3,
        ),
      catch: (cause) =>
        new Refused({
          message: `invalid harness policy: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    });
  const state = yield* changePolicy(config, (current) =>
    Effect.gen(function* () {
      yield* checkExpectedRevision(current, input.expectedRevision);
      const selection = yield* complete(
        input.scope === "domain"
          ? policyOf(current, input.domain ?? "").selection
          : (current.global ?? LEGACY_HARNESS_SELECTION),
      );
      if (input.scope === "domain") {
        const domain = input.domain ?? "";
        if (!(yield* documentExists(config, domain)))
          return yield* new Refused({
            message: `no backlog for ${domain} at ${stateStore(config.stateDir).location(keys.backlog(domain))}; create the domain before setting an override`,
          });
        return {
          ...current,
          revision: current.revision + 1,
          domains: { ...current.domains, [domain]: selection },
        } satisfies HarnessPolicyDocument;
      }
      return {
        ...current,
        revision: current.revision + 1,
        global: selection,
      } satisfies HarnessPolicyDocument;
    }),
  );
  return renderView(viewOf(config, state, input.domain), input.json);
});

/**
 * Remove a domain replacement so it inherits the current global policy, with a stale-write check.
 * @param config Coordinate configuration.
 * @param domain Domain whose override is removed.
 * @param expectedRevision Revision returned by the most recent show.
 * @param json Render JSON instead of text.
 * @returns Lines describing the resulting policy.
 */
export const resetHarnessPolicy = Effect.fn("resetHarnessPolicy")(function* (
  config: Config,
  domain: string,
  expectedRevision: number,
  json: boolean,
) {
  yield* validateDomainArgument(domain);
  const state = yield* changePolicy(config, (current) =>
    Effect.gen(function* () {
      yield* checkExpectedRevision(current, expectedRevision);
      if (!Object.hasOwn(current.domains, domain)) return { unchanged: current };
      const domains = { ...current.domains };
      delete domains[domain];
      return { ...current, revision: current.revision + 1, domains };
    }),
  );
  return renderView(viewOf(config, state, domain), json);
});

/**
 * Refuse a rename that would silently move or activate a domain-specific harness replacement.
 * Call while holding `holdingHarnessPolicyLocks` so policy edits cannot race the check.
 * @param config Coordinate configuration.
 * @param from Existing domain name.
 * @param to Target domain name.
 * @returns Nothing when neither name has a replacement.
 */
export const checkHarnessPolicyDomainRename = Effect.fn("checkHarnessPolicyDomainRename")(
  function* (config: Config, from: string, to: string) {
    const state = yield* readDocument(config);
    for (const domain of [from, to]) {
      if (Object.hasOwn(state.domains, domain))
        return yield* new Refused({
          message: `cannot rename ${from} to ${to} while ${domain} has a harness policy replacement; inspect it with coordinate harness-policy show --domain ${domain}, then reset it explicitly with coordinate harness-policy domain-reset ${domain} --expected-revision ${state.revision}`,
        });
    }
  },
);
