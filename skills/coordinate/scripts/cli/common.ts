import { Cause, Console, Effect, Exit, Option } from "effect";
import { Argument, Flag } from "effect/cli";
import { join } from "node:path";
import { loadConfig, MissingFolder, type Config } from "../lib/config.ts";
import { useStateBackend } from "../lib/state.ts";
import { StoreConflict } from "../lib/state-store.ts";
import {
  DELEGATE_HARNESSES,
  canonicalMachineSelection,
  validMachineName,
  type DelegateHarness,
  type DelegateRole,
  type HarnessSelectionInput,
  type MachineSelection,
} from "../lib/harness-policy.ts";
import { Refused } from "../lib/fleet.ts";
import { watcherBanner } from "../lib/banner.ts";
import { Proc } from "../lib/proc.ts";
import { HerdrDocs } from "../lib/herdr-docs.ts";
import { CliExit, envVar, OpenWatchScreen, type WatchScreen } from "../lib/cli-runtime.ts";
import { createWatchViewWriter } from "../lib/watch-terminal.ts";
import type { WatchView } from "../lib/watch-terminal.ts";

/**
 * The failure to report from a cause: its typed error, else a `MissingFolder` thrown while
 * resolving a relative path (a defect, since path resolution is synchronous).
 * @param cause Cause of a failed exit.
 * @returns The error, or `undefined` to print the whole cause.
 */
export const reportedFailure = (cause: Cause.Cause<unknown>): unknown => {
  const failed = cause.reasons.find(Cause.isFailReason);
  if (failed) return failed.error;
  return cause.reasons.find(
    (reason): reason is Cause.Die =>
      Cause.isDieReason(reason) && reason.defect instanceof MissingFolder,
  )?.defect;
};

/**
 * A command's lines with the exit code to end on, for a command that prints its result and still
 * exits non-zero (wiki lint problems, a spawn that is not ready).
 */
export class LinesWithExit {
  constructor(
    readonly lines: readonly string[],
    readonly code: number,
  ) {}
}

/**
 * Print a refusal made before the command runs, and exit 1.
 * @param message The whole stderr line.
 * @returns The failure.
 */
export const refuse = (message: string) =>
  Effect.andThen(Console.error(message), Effect.fail(new CliExit({ code: 1 })));

/**
 * Run one command at the CLI boundary: print its lines, exit 0; a `Refused` exits 1; anything else exits 2.
 * The exit is a `CliExit` failure, which only the entry point turns into the process's exit code.
 * From a coordinator's terminal it first prints the watcher-down banner to stderr, whatever the
 * outcome, unless `banner` is false (`watch`, `item answer`, and `status`, which prints it itself).
 * @param build The command, given the config.
 * @param banner Check for the watcher-down banner.
 */
export const execute = <E extends { message: string }>(
  build: (config: Config) => Effect.Effect<readonly string[] | LinesWithExit, E, Proc | HerdrDocs>,
  banner = true,
) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(
      loadConfig().pipe(
        Effect.tap(useStateBackend),
        Effect.flatMap((config) =>
          build(config).pipe(
            Effect.ensuring(
              banner
                ? Effect.flatMap(watcherBanner(config), (line) =>
                    line ? Console.error(line) : Effect.void,
                  )
                : Effect.void,
            ),
          ),
        ),
      ),
    );
    if (Exit.isSuccess(exit)) {
      const { lines, code } =
        exit.value instanceof LinesWithExit ? exit.value : { lines: exit.value, code: 0 };
      if (lines.length > 0) yield* Console.log(lines.join("\n"));
      if (code !== 0) return yield* new CliExit({ code });
      return;
    }
    const failure = reportedFailure(exit.cause) as { message: string } | undefined;
    if (failure instanceof Refused) return yield* refuse(`refused: ${failure.message}`);
    // A write that lost a race outside the three-attempt retry (rename, policy-with-domains) is a
    // refusal to run again, like one inside it.
    if (failure instanceof StoreConflict)
      return yield* refuse(
        `refused: ${failure.location} changed while the command ran; run the command again`,
      );
    yield* Console.error(
      `could not check: ${failure ? `${failure.constructor.name}: ${failure.message}` : Cause.pretty(exit.cause)}`,
    );
    return yield* new CliExit({ code: 2 });
  });

/** The watch view's in-place renderer, or undefined when no screen is provided. */
export const watchTerminalRenderer = Effect.gen(function* () {
  const open = yield* OpenWatchScreen;
  if (open === undefined) return undefined;
  const noColor = (yield* envVar("NO_COLOR")) !== undefined;
  const screen = open();
  const renderer = createWatchViewWriter(screen.write, {
    ansi: screen.ansi && !noColor,
    columns: screen.columns,
    rows: screen.rows,
  });
  return (view: WatchView) => {
    try {
      renderer(view);
    } catch {
      // Rendering is best-effort and never participates in event delivery.
    }
  };
});

/**
 * The process's stdout as the watch screen. A closed stdout must not crash the watcher, so its
 * errors are ignored once the screen is open.
 * @returns The screen.
 */
export const stdoutWatchScreen = (): WatchScreen => {
  process.stdout.on("error", () => undefined);
  return {
    write: (output) => void process.stdout.write(output, () => undefined),
    ansi: process.stdout.isTTY === true,
    columns: process.stdout.columns ?? 100,
    rows: process.stdout.rows ?? 24,
  };
};

export const argument = (name: string, description: string) =>
  Argument.String(name).pipe(Argument.withDescription(description));

export const optionalArgument = (name: string, description: string) =>
  argument(name, description).pipe(Argument.optional);

export const stringFlag = (name: string, description: string) =>
  Flag.String(name).pipe(Flag.withDescription(description));

export const optionalStringFlag = (name: string, description: string) =>
  stringFlag(name, description).pipe(Flag.optional);

export const booleanFlag = (name: string, description: string) =>
  Flag.Boolean(name).pipe(Flag.withDescription(description), Flag.withDefault(false));

export const optionalBooleanFlag = (name: string, description: string) =>
  Flag.Boolean(name).pipe(Flag.withDescription(description), Flag.optional);

export const choiceFlag = <const Values extends ReadonlyArray<string>>(
  name: string,
  values: Values,
  description: string,
) => Flag.Literals(name, values).pipe(Flag.withDescription(description));

export const optionalChoiceFlag = <const Values extends ReadonlyArray<string>>(
  name: string,
  values: Values,
  description: string,
) => choiceFlag(name, values, description).pipe(Flag.optional);

export const parsePolicyRevision = (value: string): Effect.Effect<number, Refused> => {
  if (!/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value)))
    return Effect.fail(
      new Refused({ message: "--expected-revision must be a non-negative safe integer" }),
    );
  return Effect.succeed(Number(value));
};

const parseHarnessPair = (
  enabledInput: string,
  defaultInput: string | undefined,
  noDefault: boolean,
): Effect.Effect<{ enabled: DelegateHarness[]; default: DelegateHarness | null }, Refused> => {
  if ((defaultInput !== undefined) === noDefault)
    return Effect.fail(new Refused({ message: "pass exactly one of --default or --no-default" }));
  const values =
    enabledInput === "none" ? [] : enabledInput.split(",").map((value) => value.trim());
  if (values.some((value) => value === ""))
    return Effect.fail(
      new Refused({ message: "--enabled must be none, pi, claude, or a comma-separated list" }),
    );
  if (new Set(values).size !== values.length)
    return Effect.fail(new Refused({ message: "--enabled must not repeat a harness" }));
  const unsupported = values.find(
    (value) => !DELEGATE_HARNESSES.includes(value as DelegateHarness),
  );
  if (unsupported !== undefined)
    return Effect.fail(
      new Refused({
        message: `unsupported harness ${unsupported}; supported harnesses: ${DELEGATE_HARNESSES.join(", ")}`,
      }),
    );
  const enabled = DELEGATE_HARNESSES.filter((harness) => values.includes(harness));
  const defaultHarness = noDefault ? null : (defaultInput as DelegateHarness);
  if (defaultHarness !== null && !enabled.includes(defaultHarness))
    return Effect.fail(new Refused({ message: "--default must also be listed in --enabled" }));
  return Effect.succeed({ enabled, default: defaultHarness });
};

const parseMachineSelection = (
  machinesInput: string,
  defaultInput: string | undefined,
  noDefault: boolean,
): Effect.Effect<MachineSelection, Refused> => {
  if ((defaultInput !== undefined) === noDefault)
    return Effect.fail(
      new Refused({ message: "pass exactly one of --default-machine or --no-default-machine" }),
    );
  if (defaultInput !== undefined && !validMachineName(defaultInput))
    return Effect.fail(new Refused({ message: `${defaultInput} is not a machine name` }));
  if (machinesInput === "any")
    return Effect.succeed({ enabled: "any", default: defaultInput ?? null });
  const values =
    machinesInput === "none" ? [] : machinesInput.split(",").map((value) => value.trim());
  if (values.some((value) => !validMachineName(value)))
    return Effect.fail(
      new Refused({
        message: "--machines must be any, none, or a comma-separated list of Herdr machine names",
      }),
    );
  if (new Set(values).size !== values.length)
    return Effect.fail(new Refused({ message: "--machines must not repeat a machine" }));
  return Effect.succeed({ enabled: values, default: defaultInput ?? null });
};

type PolicySetFlags = {
  enabled: Option.Option<string>;
  defaultHarness: Option.Option<DelegateHarness>;
  noDefault: boolean;
  machines: Option.Option<string>;
  defaultMachine: Option.Option<string>;
  noDefaultMachine: boolean;
  rolesJson: Option.Option<string>;
};

// A set replaces the harness pair, the machines, or both; a group left out keeps the scope's
// current effective value. Machine names are canonicalized and checked against Herdr.
export const parsePolicySet = (flags: PolicySetFlags) =>
  Effect.gen(function* () {
    const enabled = Option.getOrUndefined(flags.enabled);
    const defaultHarness = Option.getOrUndefined(flags.defaultHarness);
    const machines = Option.getOrUndefined(flags.machines);
    const defaultMachine = Option.getOrUndefined(flags.defaultMachine);
    const rolesJson = Option.getOrUndefined(flags.rolesJson);
    const harnessGiven = enabled !== undefined || defaultHarness !== undefined || flags.noDefault;
    const machinesGiven =
      machines !== undefined || defaultMachine !== undefined || flags.noDefaultMachine;
    if (!harnessGiven && !machinesGiven && rolesJson === undefined)
      return yield* new Refused({
        message: "pass a harness group, a machine group, --roles-json, or any combination",
      });
    if (harnessGiven && enabled === undefined)
      return yield* new Refused({ message: "--default and --no-default need --enabled" });
    if (machinesGiven && machines === undefined)
      return yield* new Refused({
        message: "--default-machine and --no-default-machine need --machines",
      });
    const pair =
      enabled === undefined
        ? undefined
        : yield* parseHarnessPair(enabled, defaultHarness, flags.noDefault);
    const machineSelection =
      machines === undefined
        ? undefined
        : yield* canonicalMachineSelection(
            yield* parseMachineSelection(machines, defaultMachine, flags.noDefaultMachine),
          );
    const roles =
      rolesJson === undefined
        ? undefined
        : yield* Effect.try({
            try: () => JSON.parse(rolesJson) as DelegateRole[],
            catch: () => new Refused({ message: "--roles-json must be valid JSON" }),
          });
    return {
      ...pair,
      ...(machineSelection === undefined ? {} : { machines: machineSelection }),
      ...(roles === undefined ? {} : { roles }),
    } satisfies HarnessSelectionInput;
  });

export const policySetFlags = {
  enabled: optionalStringFlag(
    "enabled",
    "complete enabled harness set: pi, claude, pi,claude, or none (with --default or --no-default)",
  ),
  defaultHarness: optionalChoiceFlag(
    "default",
    DELEGATE_HARNESSES,
    "default harness, which must also be enabled",
  ),
  noDefault: booleanFlag("no-default", "leave the default harness unset"),
  machines: optionalStringFlag(
    "machines",
    "complete enabled machine set: any, none, or comma-separated Herdr machine names (with --default-machine or --no-default-machine)",
  ),
  defaultMachine: optionalStringFlag(
    "default-machine",
    "machine a --repo launch without --machine starts on, which must also be enabled",
  ),
  noDefaultMachine: booleanFlag(
    "no-default-machine",
    "launch on the coordinator's own machine when --machine is omitted",
  ),
  rolesJson: optionalStringFlag(
    "roles-json",
    "complete role list as JSON; each role maps supported harnesses to model IDs",
  ),
};

export const repeatedStringFlag = (name: string, description: string) =>
  Flag.atMost(stringFlag(name, description), Number.MAX_SAFE_INTEGER).pipe(
    Flag.withDefault([] as readonly string[]),
  );

const valueOptions = new Set([
  "--task",
  "--repo",
  "--seed-commit",
  "--cwd",
  "--base",
  "--harness",
  "--model",
  "--effort",
  "--brief",
  "--skill",
  "--args",
  "--domain",
  "--item",
  "--id",
  "--item-status",
  "--at",
  "--status",
  "--outcome",
  "--decided",
  "--touch",
  "--untouch",
  "--blocked-by",
  "--unblock",
  "--due",
  "--ask",
  "--context",
  "--option",
  "--enabled",
  "--default",
  "--roles-json",
  "--expected-revision",
  "--rec",
  "--why",
  "--answer",
  "--outcome-md",
  "--decided-md",
  "--ask-md",
  "--context-md",
  "--option-md",
  "--why-md",
  "--answer-md",
  "--expected-ask",
  "--note-md",
  "--detail-md",
  "--detail-file",
  "--md",
  "--session",
  "--kind",
  "--detail",
  "--path",
  "--from",
  "--interval",
  "--owner",
  "--role",
  "--forge-interval",
  "--max-minutes",
  "--keep",
  "--message",
  "-m",
]);

const switchOptions = new Set([
  "--adjacent",
  "--all-safe",
  "--clear",
  "--dismissed",
  "--done",
  "--arm",
  "--deliver",
  "--follow",
  "--json",
  "--list",
  "--list-idle",
  "--no-due",
  "--no-default",
  "--no-space",
  "--now",
  "--over-budget",
  "--trust-setup",
  "--queue-if-full",
  "--retry-queued",
  "--replace",
  "--resume",
  "--shared",
  "--sizes",
  "--space",
  "--stop",
]);
const knownOptions = new Set([...valueOptions, ...switchOptions, "--help", "-h"]);
const isKnownOption = (token: string) =>
  knownOptions.has(token.includes("=") ? token.slice(0, token.indexOf("=")) : token);

/**
 * Keep option values beginning with a dash as values, as Commander accepts them.
 * Effect CLI accepts those values in `--flag=value` form.
 */
const normalizeLeadingDashValues = (args: readonly string[]): string[] => {
  const normalized: string[] = [];
  let passthrough = false;
  for (let index = 0; index < args.length; index += 1) {
    const current = args[index] ?? "";
    if (passthrough) {
      normalized.push(current);
      continue;
    }
    if (current === "--") {
      passthrough = true;
      normalized.push(current);
      continue;
    }
    const next = args[index + 1];
    if (
      valueOptions.has(current) &&
      next !== undefined &&
      next.startsWith("-") &&
      next !== "--" &&
      !isKnownOption(next)
    ) {
      normalized.push(`${current}=${next}`);
      index += 1;
      continue;
    }
    normalized.push(current);
  }
  return normalized;
};

/**
 * Commander treats `--due` and `--no-due` as last-wins alternatives and accepts a repeated
 * `--due`. Collapse those occurrences to the final one before Effect CLI validates its flags.
 */
const normalizeDueOverrides = (args: readonly string[]): string[] => {
  const updating = args[1] === "update";
  if (args[0] !== "item" || (!updating && args[1] !== "add")) return [...args];
  const delimiter = args.indexOf("--");
  const end = delimiter === -1 ? args.length : delimiter;
  const events: Array<{ start: number; end: number; value: string[] }> = [];
  for (let index = 0; index < end; index += 1) {
    const current = args[index] ?? "";
    if (updating && current === "--no-due") {
      events.push({ start: index, end: index + 1, value: [current] });
      continue;
    }
    if (current.startsWith("--due=")) {
      events.push({ start: index, end: index + 1, value: [current] });
      continue;
    }
    if (current === "--due") {
      const next = args[index + 1];
      if (next !== undefined && next !== "--" && next !== "--no-due") {
        events.push({ start: index, end: index + 2, value: [current, next] });
        index += 1;
      }
    }
  }
  if (events.length < 2) return [...args];
  const first = events[0];
  const last = events[events.length - 1];
  if (!first || !last) return [...args];
  const normalized: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const event = events.find((candidate) => candidate.start === index);
    if (event) {
      if (index === first.start) normalized.push(...last.value);
      index = event.end - 1;
      continue;
    }
    normalized.push(args[index] ?? "");
  }
  return normalized;
};

/**
 * Commander lets the last of `--space` and `--no-space` win on `resume`; Effect CLI rejects
 * duplicate occurrences, so retain only the final switch for that command.
 */
const normalizeResumeSpace = (args: readonly string[]): string[] => {
  if (args[0] !== "resume") return [...args];
  const delimiter = args.indexOf("--");
  const end = delimiter === -1 ? args.length : delimiter;
  let lastIndex = -1;
  for (let index = 0; index < end; index += 1) {
    if (args[index] === "--space" || args[index] === "--no-space") lastIndex = index;
  }
  if (lastIndex === -1) return [...args];
  return args.filter(
    (arg, index) =>
      index >= end || (arg !== "--space" && arg !== "--no-space") || index === lastIndex,
  );
};

/**
 * Preserve the former add invocation as an alias without advertising it in generated help.
 * @param args Original command-line arguments.
 * @returns Arguments using the current policy command.
 */
const normalizeStandingAlias = (args: readonly string[]): string[] =>
  args[0] === "backlog" && args[1] === "standing" && args[2] === "add"
    ? ["backlog", "policy", "add", ...args.slice(3)]
    : [...args];

export const normalizeArgs = (args: readonly string[]) =>
  normalizeLeadingDashValues(
    normalizeDueOverrides(normalizeResumeSpace(normalizeStandingAlias(args))),
  );

/** The skill folder this CLI runs from (Bun reports its real path, not the link). */
export const SKILL_DIR = join(import.meta.dirname, "..", "..");
