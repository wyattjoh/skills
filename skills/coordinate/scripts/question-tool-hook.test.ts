import { expect, test } from "bun:test";
import { questionsFromHookInput } from "./question-tool-hook.ts";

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
