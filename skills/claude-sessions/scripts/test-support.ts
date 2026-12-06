/** In-process CLI test helpers: a captured Console, an env ConfigProvider, and exit codes. */
import { Cause, ConfigProvider, Console, Effect, Exit } from "effect";
import { inspect } from "node:util";
import { CliExit, reportFailures } from "./lib/cli-runtime.ts";
import { GitProbe } from "./lib/project-identity.ts";

/** What a CLI run printed and how it exited. */
export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

const line = (args: ReadonlyArray<unknown>): string =>
  `${args.map((arg) => (typeof arg === "string" ? arg : inspect(arg))).join(" ")}\n`;

/**
 * A Console that records stdout and stderr text the way a process would print it.
 * @returns The console and readers for each stream.
 */
export function captureConsole(): { console: Console.Console; stdout(): string; stderr(): string } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const toStdout = (...args: ReadonlyArray<unknown>) => void stdout.push(line(args));
  const toStderr = (...args: ReadonlyArray<unknown>) => void stderr.push(line(args));
  const console = {
    ...globalThis.console,
    log: toStdout,
    info: toStdout,
    debug: toStdout,
    error: toStderr,
    warn: toStderr,
    trace: toStderr,
  } as Console.Console;
  return { console, stdout: () => stdout.join(""), stderr: () => stderr.join("") };
}

/**
 * Run a CLI program in-process against an explicit environment, as a spawned CLI would run.
 * Unset (undefined) entries are left out, and Config reads nothing from the test's own environment;
 * git, like a spawned CLI's, starts from the test process's environment.
 * @param program - The CLI's run Effect.
 * @param env - The environment the run sees.
 * @returns The captured output and the exit code.
 */
export const runInProcess = <E, R>(
  program: Effect.Effect<void, E, R>,
  env: Record<string, string | undefined>,
): Effect.Effect<CliResult, never, Exclude<R, GitProbe>> =>
  Effect.gen(function* () {
    const captured = captureConsole();
    const defined = Object.fromEntries(
      Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
    );
    const exit = yield* reportFailures(program).pipe(
      Effect.provideService(Console.Console, captured.console),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnv({ env: defined }),
      ),
      Effect.provide(GitProbe.layer(process.env)),
      Effect.exit,
    );
    const failure = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
    const code = failure === undefined ? 0 : failure instanceof CliExit ? failure.code : 1;
    return { code, stdout: captured.stdout(), stderr: captured.stderr() };
  });

/**
 * Spawn the real CLI entry point, for the few smoke tests that cover argv, stdio and exit codes.
 * @param cli - Path to the CLI script.
 * @param args - Arguments after the script path.
 * @param env - The child's complete environment.
 * @returns The child's output and exit code.
 */
export async function spawnCli(
  cli: string,
  args: string[],
  env: Record<string, string | undefined>,
): Promise<CliResult> {
  const proc = Bun.spawn([process.execPath, cli, ...args], { env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}
