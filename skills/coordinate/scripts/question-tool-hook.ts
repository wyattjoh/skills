#!/usr/bin/env bun
import { join } from "node:path";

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

/**
 * Check an AskUserQuestion PreToolUse payload against the open backlog asks, for
 * `coordinate hook --type question`. Outside a Herdr terminal it allows the question.
 * @param raw The hook's stdin.
 * @param env The environment; HC_TERMINAL_ID marks a Herdr terminal.
 * @returns The hook's exit code: 0 allows the question, 2 blocks it with the message on stderr.
 */
export const runQuestionHook = async (
  raw: string,
  env: Record<string, string | undefined> = process.env,
): Promise<number> => {
  if (env.HC_TERMINAL_ID === undefined) return 0;

  let input: unknown;
  try {
    input = JSON.parse(raw) as unknown;
  } catch {
    console.error("could not check AskUserQuestion: invalid hook input");
    return 2;
  }
  const questions = questionsFromHookInput(input);
  if (questions === undefined) {
    console.error("could not check AskUserQuestion: the hook input has no valid questions");
    return 2;
  }

  const args = [
    process.execPath,
    join(import.meta.dirname, "coordinate.ts"),
    "ask-check",
    ...questions.flatMap((question) => ["--question", question]),
  ];
  const child = Bun.spawn(args, {
    env: { ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (exitCode === 0) return 0;
  console.error(stderr.trim() || "could not check AskUserQuestion against the open backlog asks");
  return 2;
};
