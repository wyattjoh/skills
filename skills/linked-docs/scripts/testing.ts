import { Console, ConfigProvider, Effect } from "effect";
import { TestConsole } from "effect/testing";
import { type CliExit, exitCodeOf } from "./cli.ts";

/**
 * What a CLI run printed and the exit status it ended with.
 */
export interface CliRun {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

const text = (lines: ReadonlyArray<unknown>) => lines.map((line) => `${String(line)}\n`).join("");

/**
 * Runs a CLI's Effect in-process with `env` as its whole environment and a fresh captured
 * Console.
 */
export const runCli = <R>(
  program: Effect.Effect<void, CliExit, R>,
  env: Record<string, string> = {},
) =>
  Effect.gen(function* () {
    const console = yield* TestConsole.make;
    const exitCode = yield* exitCodeOf(program).pipe(
      Effect.provideService(Console.Console, console),
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })),
    );
    const stdout = text(yield* console.logLines);
    const stderr = text(yield* console.errorLines);
    return { stdout, stderr, exitCode } satisfies CliRun;
  });
