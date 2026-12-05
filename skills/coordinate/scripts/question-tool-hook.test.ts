import { expect, it, test } from "@effect/vitest";
import { ConfigProvider, Effect } from "effect";
import { envProvider } from "./lib/cli-runtime.ts";
import { Proc } from "./lib/proc.ts";
import { questionsFromHookInput, runQuestionHook } from "./question-tool-hook.ts";

const hookIn = (raw: string, env: Record<string, string>) =>
  runQuestionHook(raw).pipe(
    Effect.provide(Proc.layer),
    Effect.provideService(ConfigProvider.ConfigProvider, envProvider(env)),
  );

test("reads each AskUserQuestion question from a Claude PreToolUse payload", () => {
  expect(
    questionsFromHookInput({
      tool_input: {
        questions: [
          { question: "Which option?", header: "Option" },
          { question: "Should I proceed?", header: "Proceed" },
        ],
      },
    }),
  ).toEqual(["Which option?", "Should I proceed?"]);
});

test("fails closed when the hook input does not contain complete questions", () => {
  expect(questionsFromHookInput({ tool_input: { questions: [] } })).toBe(undefined);
  expect(questionsFromHookInput({ tool_input: { questions: [{ question: " " }] } })).toBe(
    undefined,
  );
  expect(questionsFromHookInput({ tool_input: { questions: [{ header: "Option" }] } })).toBe(
    undefined,
  );
});

it.effect("allows the question outside a Herdr terminal without reading the payload", () =>
  Effect.gen(function* () {
    expect(yield* hookIn("not json", {})).toBe(0);
  }),
);

it.effect("blocks with exit 2 on an unreadable payload inside a Herdr terminal", () =>
  Effect.gen(function* () {
    expect(yield* hookIn("not json", { HC_TERMINAL_ID: "t1" })).toBe(2);
    expect(yield* hookIn(JSON.stringify({ tool_input: {} }), { HC_TERMINAL_ID: "t1" })).toBe(2);
  }),
);
