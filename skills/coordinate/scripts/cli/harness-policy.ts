import { Effect, Option } from "effect";
import { Command } from "effect/cli";
import {
  resetHarnessPolicy,
  setHarnessPolicy,
  showHarnessPolicy,
  knownMachines,
} from "../lib/harness-policy.ts";
import { readHarnessModelCatalog, renderHarnessModelCatalog } from "../lib/harness-models.ts";
import {
  argument,
  booleanFlag,
  execute,
  optionalStringFlag,
  parsePolicyRevision,
  parsePolicySet,
  policySetFlags,
  stringFlag,
} from "./common.ts";

const harnessPolicyShowCommand = Command.make(
  "show",
  {
    domain: optionalStringFlag("domain", "domain whose effective policy to show"),
    json: booleanFlag("json", "print policy state as JSON"),
  },
  (options) =>
    execute((config) =>
      Effect.flatMap(options.json ? knownMachines() : Effect.succeed(undefined), (machines) =>
        showHarnessPolicy(config, Option.getOrUndefined(options.domain), options.json, machines),
      ),
    ),
).pipe(
  Command.withDescription(
    "show the global harness and machine policy and, optionally, one domain's inherited or replacement policy; --json also lists the machines Herdr knows",
  ),
);

const harnessPolicyModelsCommand = Command.make(
  "models",
  {
    cwd: optionalStringFlag("cwd", "directory whose environment is used for model discovery"),
    json: booleanFlag("json", "print the harness model catalog as JSON"),
  },
  (options) =>
    execute(() =>
      Effect.map(readHarnessModelCatalog(Option.getOrUndefined(options.cwd)), (catalog) =>
        renderHarnessModelCatalog(catalog, options.json),
      ),
    ),
).pipe(
  Command.withDescription(
    "read the available Pi models from pi --list-models and Claude Code's documented model aliases",
  ),
);

const harnessPolicyGlobalSetCommand = Command.make(
  "global-set",
  {
    ...policySetFlags,
    expectedRevision: stringFlag(
      "expected-revision",
      "revision from the latest harness-policy show",
    ),
    json: booleanFlag("json", "print the committed policy state as JSON"),
  },
  (options) =>
    execute((config) =>
      Effect.gen(function* () {
        const expectedRevision = yield* parsePolicyRevision(options.expectedRevision);
        const selection = yield* parsePolicySet(options);
        return yield* setHarnessPolicy(config, {
          scope: "global",
          domain: undefined,
          selection,
          expectedRevision,
          json: options.json,
        });
      }),
    ),
).pipe(
  Command.withDescription(
    "replace global harness, machine or role-model settings; a part left out is kept",
  ),
);

const harnessPolicyDomainSetCommand = Command.make(
  "domain-set",
  {
    domain: argument("domain", "existing domain to give a complete replacement policy"),
    ...policySetFlags,
    expectedRevision: stringFlag(
      "expected-revision",
      "revision from the latest harness-policy show",
    ),
    json: booleanFlag("json", "print the committed policy state as JSON"),
  },
  (options) =>
    execute((config) =>
      Effect.gen(function* () {
        const expectedRevision = yield* parsePolicyRevision(options.expectedRevision);
        const selection = yield* parsePolicySet(options);
        return yield* setHarnessPolicy(config, {
          scope: "domain",
          domain: options.domain,
          selection,
          expectedRevision,
          json: options.json,
        });
      }),
    ),
).pipe(
  Command.withDescription(
    "give one domain a replacement policy; a part left out starts from its current effective value",
  ),
);

const harnessPolicyDomainResetCommand = Command.make(
  "domain-reset",
  {
    domain: argument("domain", "domain whose replacement policy is removed"),
    expectedRevision: stringFlag(
      "expected-revision",
      "revision from the latest harness-policy show",
    ),
    json: booleanFlag("json", "print the committed policy state as JSON"),
  },
  (options) =>
    execute((config) =>
      Effect.gen(function* () {
        const expectedRevision = yield* parsePolicyRevision(options.expectedRevision);
        return yield* resetHarnessPolicy(config, options.domain, expectedRevision, options.json);
      }),
    ),
).pipe(Command.withDescription("remove a domain replacement and restore global inheritance"));

export const harnessPolicyCommand = Command.make("harness-policy").pipe(
  Command.withDescription(
    "read and edit the local versioned delegate harness, machine and role-model policy enforced for new launches, resumes and queued retries",
  ),
  Command.withSubcommands([
    harnessPolicyShowCommand,
    harnessPolicyModelsCommand,
    harnessPolicyGlobalSetCommand,
    harnessPolicyDomainSetCommand,
    harnessPolicyDomainResetCommand,
  ]),
);
