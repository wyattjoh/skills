import { Effect, Result } from "effect";
import type { DelegateHarness } from "./harness-policy.ts";
import { Proc } from "./proc.ts";

/**
 * Models offered for one harness, including whether the user may enter a custom model ID.
 */
export type HarnessModelOptions = {
  models: string[];
  allowCustom: boolean;
  error: string | null;
};

/**
 * The read-only model catalog returned to the Backlog panel.
 */
export type HarnessModelCatalog = {
  schemaVersion: 1;
  harnesses: Record<DelegateHarness, HarnessModelOptions>;
};

const CLAUDE_MODELS = ["opus", "sonnet", "haiku", "fable"];
const MODEL_LIST_TIMEOUT_MS = 15_000;

const shellArgv = (argv: readonly string[]): string[] => {
  const configured = process.env.SHELL ?? "/bin/sh";
  const shell = /\/(zsh|bash|sh|ksh|dash)$/.test(configured) ? configured : "/bin/sh";
  return [shell, "-lic", 'exec "$@"', shell, ...argv];
};

/**
 * Parse Pi's `--list-models` columns into IDs accepted by `pi --model`.
 * @param text The command's standard output.
 * @returns Unique provider/model IDs in the order Pi listed them.
 */
export const parsePiModelIds = (text: string): string[] => {
  const lines = text.split(/\r?\n/);
  const header = lines.findIndex((line) => /^\s*provider\s+model(?:\s|$)/i.test(line));
  if (header < 0) return [];
  const models: string[] = [];
  const seen = new Set<string>();
  for (const line of lines.slice(header + 1)) {
    const [provider, model] = line.trim().split(/\s+/);
    if (!provider || !model) continue;
    const id = `${provider}/${model}`;
    if (seen.has(id)) continue;
    seen.add(id);
    models.push(id);
  }
  return models;
};

/**
 * Read the models each supported harness can launch with. Pi is queried through its CLI, while
 * Claude Code offers its documented aliases and custom full model IDs.
 * @returns The model catalog, with Pi discovery errors localized to Pi.
 */
export const readHarnessModelCatalog = Effect.fn("readHarnessModelCatalog")(function* () {
  const proc = yield* Proc;
  const result = yield* proc
    .run(shellArgv(["pi", "--list-models"]), { timeoutMs: MODEL_LIST_TIMEOUT_MS })
    .pipe(Effect.result);
  let piModels: string[] = [];
  let piError: string | null = null;
  if (Result.isFailure(result)) piError = result.failure.message;
  else if (result.success.exitCode !== 0)
    piError =
      result.success.stderr.trim() ||
      result.success.stdout.trim() ||
      `pi --list-models exited ${result.success.exitCode}`;
  else {
    piModels = parsePiModelIds(result.success.stdout);
    if (piModels.length === 0) piError = "pi --list-models returned no model IDs";
  }
  return {
    schemaVersion: 1,
    harnesses: {
      pi: { models: piModels, allowCustom: false, error: piError },
      claude: { models: [...CLAUDE_MODELS], allowCustom: true, error: null },
    },
  } satisfies HarnessModelCatalog;
});

/**
 * Render the catalog for `coordinate harness-policy models`.
 * @param catalog The catalog to render.
 * @param json Whether to print JSON for a caller such as the Backlog panel.
 * @returns Output lines.
 */
export const renderHarnessModelCatalog = (catalog: HarnessModelCatalog, json: boolean): string[] =>
  json
    ? [JSON.stringify(catalog, null, 2)]
    : [
        `pi: ${catalog.harnesses.pi.models.join(", ") || "unavailable"}`,
        ...(catalog.harnesses.pi.error === null ? [] : [`  ${catalog.harnesses.pi.error}`]),
        `claude: ${catalog.harnesses.claude.models.join(", ")} (custom model IDs allowed)`,
      ];
