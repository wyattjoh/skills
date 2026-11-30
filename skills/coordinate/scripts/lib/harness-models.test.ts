import { expect, test } from "bun:test";
import { Effect } from "effect";
import { Proc } from "./proc.ts";
import {
  parsePiModelIds,
  readHarnessModelCatalog,
  renderHarnessModelCatalog,
} from "./harness-models.ts";

const PI_MODELS = `Provider Model Context Input Output Reasoning
openai gpt-5 272000 $1.25 $10 yes
anthropic claude-sonnet-4 200000 $3 $15 yes
openai gpt-5 272000 $1.25 $10 yes`;

test("parses unique provider/model IDs from Pi's model table", () => {
  expect(parsePiModelIds(PI_MODELS)).toEqual(["openai/gpt-5", "anthropic/claude-sonnet-4"]);
  expect(parsePiModelIds("no model table")).toEqual([]);
});

test("reads Pi models through the login shell and provides Claude aliases", async () => {
  let call: { argv: readonly string[]; timeoutMs: number | undefined } | undefined;
  const proc: Proc["Service"] = {
    run: (argv, options) => {
      call = { argv, timeoutMs: options?.timeoutMs };
      return Effect.succeed({ exitCode: 0, stdout: PI_MODELS, stderr: "" });
    },
  };
  const catalog = await Effect.runPromise(
    readHarnessModelCatalog().pipe(Effect.provideService(Proc, proc)),
  );
  expect(call?.argv.slice(-2)).toEqual(["pi", "--list-models"]);
  expect(call?.timeoutMs).toBe(15_000);
  expect(catalog).toEqual({
    schemaVersion: 1,
    harnesses: {
      pi: {
        models: ["openai/gpt-5", "anthropic/claude-sonnet-4"],
        allowCustom: false,
        error: null,
      },
      claude: {
        models: ["opus", "sonnet", "haiku", "fable"],
        allowCustom: true,
        error: null,
      },
    },
  });
  expect(renderHarnessModelCatalog(catalog, false)).toEqual([
    "pi: openai/gpt-5, anthropic/claude-sonnet-4",
    "claude: opus, sonnet, haiku, fable (custom model IDs allowed)",
  ]);
});

test("keeps the Claude catalog usable when Pi model discovery fails", async () => {
  const proc: Proc["Service"] = {
    run: () => Effect.succeed({ exitCode: 1, stdout: "", stderr: "pi is not installed" }),
  };
  const catalog = await Effect.runPromise(
    readHarnessModelCatalog().pipe(Effect.provideService(Proc, proc)),
  );
  expect(catalog.harnesses.pi).toEqual({
    models: [],
    allowCustom: false,
    error: "pi is not installed",
  });
  expect(catalog.harnesses.claude.models).toEqual(["opus", "sonnet", "haiku", "fable"]);
  expect(renderHarnessModelCatalog(catalog, false)).toEqual([
    "pi: unavailable",
    "  pi is not installed",
    "claude: opus, sonnet, haiku, fable (custom model IDs allowed)",
  ]);
});
