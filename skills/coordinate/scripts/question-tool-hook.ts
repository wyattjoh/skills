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

const run = async (): Promise<void> => {
  if (process.env.HC_TERMINAL_ID === undefined) return;

  let input: unknown;
  try {
    input = JSON.parse(await Bun.stdin.text()) as unknown;
  } catch {
    console.error("could not check AskUserQuestion: invalid hook input");
    process.exitCode = 2;
    return;
  }
  const questions = questionsFromHookInput(input);
  if (questions === undefined) {
    console.error("could not check AskUserQuestion: the hook input has no valid questions");
    process.exitCode = 2;
    return;
  }

  const args = [
    process.execPath,
    join(import.meta.dir, "coordinate.ts"),
    "ask-check",
    ...questions.flatMap((question) => ["--question", question]),
  ];
  const child = Bun.spawn(args, {
    env: { ...process.env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (exitCode !== 0) {
    console.error(stderr.trim() || "could not check AskUserQuestion against the open backlog asks");
    process.exitCode = 2;
  }
};

if (import.meta.main) await run();
