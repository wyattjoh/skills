#!/usr/bin/env bun
import { join } from "node:path";
import { Console, Effect } from "effect";
import { environment } from "./lib/cli-runtime.ts";
import { Proc } from "./lib/proc.ts";

type UnknownRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is UnknownRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Read AskUserQuestion question text from Claude Code's PreToolUse event payload.
 * @param value Parsed hook input.
 * @returns The questions, or undefined when the event cannot be checked.
 */
export const questionsFromHookInput = (value: unknown): string[] | undefined => {
  if (!isRecord(value) || !isRecord(value.tool_input)) return undefined;
  const questions = value.tool_input.questions;
  if (!Array.isArray(questions) || questions.length === 0) return undefined;
  const texts = questions.map((question) =>
    isRecord(question) && typeof question.question === "string" ? question.question.trim() : "",
  );
  return texts.every((question) => question.length > 0) ? texts : undefined;
};

// Proc needs a budget and the check had none; this one is far past Claude Code's own hook timeout.
const CHECK_TIMEOUT_MS = 600_000;

/**
 * Check an AskUserQuestion PreToolUse payload against the open backlog asks, for
 * `coordinate hook --type question`. Outside a Herdr terminal it allows the question.
 * The check runs `coordinate ask-check` through `Proc`, with the Config environment.
 * @param raw The hook's stdin.
 * @returns The hook's exit code: 0 allows the question, 2 blocks it with the message on stderr.
 */
export const runQuestionHook = Effect.fn("runQuestionHook")(function* (raw: string) {
  const env = yield* environment;
  if (env.HC_TERMINAL_ID === undefined) return 0;

  let input: unknown;
  try {
    input = JSON.parse(raw) as unknown;
  } catch {
    yield* Console.error("could not check AskUserQuestion: invalid hook input");
    return 2;
  }
  const questions = questionsFromHookInput(input);
  if (questions === undefined) {
    yield* Console.error("could not check AskUserQuestion: the hook input has no valid questions");
    return 2;
  }

  const args = [
    process.execPath,
    join(import.meta.dirname, "coordinate.ts"),
    "ask-check",
    ...questions.flatMap((question) => ["--question", question]),
  ];
  const proc = yield* Proc;
  // A spawn that fails or overruns reads as a failed check, which blocks the question.
  const { exitCode, stderr } = yield* proc
    .run(args, { env: { ...env }, timeoutMs: CHECK_TIMEOUT_MS })
    .pipe(Effect.orElseSucceed(() => ({ exitCode: 1, stdout: "", stderr: "" })));
  if (exitCode === 0) return 0;
  yield* Console.error(
    stderr.trim() || "could not check AskUserQuestion against the open backlog asks",
  );
  return 2;
});
