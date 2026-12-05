import { ConfigProvider, Data, Effect } from "effect";

/**
 * A CLI's exit status as a typed failure. Library code fails with it instead of
 * calling process.exit, so a test can run the CLI in-process and read the code.
 */
export class CliExit extends Data.TaggedError("CliExit")<{ readonly code: number }> {}

/**
 * Runs a CLI's run Effect against the process environment and resolves its
 * exit code: 0 on success, or the code a CliExit carries. Only the entry point
 * calls this and then exits; empty variables stay set, as with process.env.
 */
export const exitCode = <R>(
  program: Effect.Effect<void, CliExit, R>,
): Effect.Effect<number, never, R> =>
  program.pipe(
    Effect.as(0),
    Effect.catchTag("CliExit", (exit) => Effect.succeed(exit.code)),
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromEnv({ preserveEmptyStrings: true }),
    ),
  );
