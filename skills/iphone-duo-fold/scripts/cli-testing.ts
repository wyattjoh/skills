import { ConfigProvider, Console, Effect } from "effect";
import type { CliExit } from "./cli.ts";

/** What a CLI printed and the code it exited with. */
export interface CliResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

const line = (args: ReadonlyArray<unknown>) =>
  `${args.map((arg) => (typeof arg === "string" ? arg : Bun.inspect(arg))).join(" ")}\n`;

/**
 * A Console that records output the way Bun's console prints it: log, info and
 * debug go to stdout; warn, error and trace go to stderr.
 */
export const captureConsole = () => {
  const output = { stdout: "", stderr: "" };
  const toStdout = (...args: ReadonlyArray<unknown>) => {
    output.stdout += line(args);
  };
  const toStderr = (...args: ReadonlyArray<unknown>) => {
    output.stderr += line(args);
  };
  const console: Console.Console = Object.assign(Object.create(globalThis.console), {
    log: toStdout,
    info: toStdout,
    debug: toStdout,
    warn: toStderr,
    error: toStderr,
    trace: toStderr,
  });
  return { output, console };
};

/** A ConfigProvider over an explicit env map, so a test never reads or changes process.env. */
export const envProvider = (env: Record<string, string>) =>
  ConfigProvider.fromEnvRecord(env, { preserveEmptyStrings: true });

/**
 * Runs a CLI's run Effect in-process with the given env and a captured Console,
 * resolving the exit code and output instead of exiting.
 */
export const runCli = <R>(
  program: Effect.Effect<void, CliExit, R>,
  env: Record<string, string> = {},
): Effect.Effect<CliResult, never, R> =>
  Effect.suspend(() => {
    const { output, console } = captureConsole();
    return program.pipe(
      Effect.as(0),
      Effect.catchTag("CliExit", (exit) => Effect.succeed(exit.code)),
      Effect.map((code) => ({ code, ...output })),
      Effect.provideService(Console.Console, console),
      Effect.provideService(ConfigProvider.ConfigProvider, envProvider(env)),
    );
  });
