import { expect, test } from "bun:test";
import { questionsFromHookInput, runQuestionHook } from "./question-tool-hook.ts";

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

test("allows the question outside a Herdr terminal without reading the payload", async () => {
  expect(await runQuestionHook("not json", {})).toBe(0);
});

test("blocks with exit 2 on an unreadable payload inside a Herdr terminal", async () => {
  expect(await runQuestionHook("not json", { HC_TERMINAL_ID: "t1" })).toBe(2);
  expect(await runQuestionHook(JSON.stringify({ tool_input: {} }), { HC_TERMINAL_ID: "t1" })).toBe(
    2,
  );
});
