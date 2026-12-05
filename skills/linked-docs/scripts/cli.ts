import { Data, Effect } from "effect";

/**
 * A CLI's requested exit status. Library code fails with it instead of ending the
 * process; only the entry point turns it into the process exit code.
 */
export class CliExit extends Data.TaggedError("CliExit")<{ readonly code: number }> {}

/**
 * The exit status a CLI run ends with: 0 on success, or the code its {@link CliExit} carries.
 */
export const exitCodeOf = <R>(program: Effect.Effect<void, CliExit, R>) =>
  program.pipe(
    Effect.as(0),
    Effect.catchTag("CliExit", (exit) => Effect.succeed(exit.code)),
  );
