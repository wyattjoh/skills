import { expect, it, test } from "@effect/vitest";
import { ConfigProvider, Console, Effect, Layer } from "effect";
import { capturedConsole } from "./lib/cli-fixture.ts";
import { envProvider } from "./lib/cli-runtime.ts";
import { Proc, type RunOutput, SpawnError } from "./lib/proc.ts";
import { questionsFromHookInput, runQuestionHook } from "./question-tool-hook.ts";

const hookIn = (raw: string, env: Record<string, string>) =>
  runQuestionHook(raw).pipe(
    Effect.provide(Proc.layer),
    Effect.provideService(ConfigProvider.ConfigProvider, envProvider(env)),
  );

// The hook inside Herdr terminal t1, its ask-check answered by `check` instead of a spawned CLI.
const hookChecked = (raw: string, check: (argv: readonly string[]) => RunOutput | "spawn fails") =>
  Effect.gen(function* () {
    const captured = capturedConsole();
    const calls: string[][] = [];
    const proc = Layer.succeed(
      Proc,
      Proc.of({
        run: (argv) => {
          calls.push(argv.slice(2));
          const answer = check(argv);
          return answer === "spawn fails"
            ? Effect.fail(new SpawnError({ argv: [...argv], message: "no bun" }))
            : Effect.succeed(answer);
        },
      }),
    );
    const exit = yield* runQuestionHook(raw).pipe(
      Effect.provide(proc),
      Effect.provideService(Console.Console, captured.console),
      Effect.provideService(ConfigProvider.ConfigProvider, envProvider({ HC_TERMINAL_ID: "t1" })),
    );
    return { exit, calls, stderr: captured.output().stderr };
  });

const asked = JSON.stringify({
  tool_input: { questions: [{ question: "Which store?" }, { question: " Ship it? " }] },
});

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

it.effect("allows the question when ask-check matches every question", () =>
  Effect.gen(function* () {
    expect(yield* hookChecked(asked, () => ({ exitCode: 0, stdout: "", stderr: "" }))).toEqual({
      exit: 0,
      calls: [["ask-check", "--question", "Which store?", "--question", "Ship it?"]],
      stderr: "",
    });
  }),
);

it.effect("blocks with exit 2 and ask-check's refusal when a question has no open ask", () =>
  Effect.gen(function* () {
    const refused = yield* hookChecked(asked, () => ({
      exitCode: 1,
      stdout: "",
      stderr: "refused: no open ask matches Ship it?\n",
    }));
    expect([refused.exit, refused.stderr]).toEqual([2, "refused: no open ask matches Ship it?\n"]);
  }),
);

it.effect("blocks with exit 2 when ask-check cannot run", () =>
  Effect.gen(function* () {
    const failed = yield* hookChecked(asked, () => "spawn fails");
    expect([failed.exit, failed.stderr]).toEqual([
      2,
      "could not check AskUserQuestion against the open backlog asks\n",
    ]);
  }),
);
