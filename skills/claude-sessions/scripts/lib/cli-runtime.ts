/** The CLI boundary: typed exit codes, failure reporting, and the entry point runner. */
import { Cause, Console, Data, Effect, Exit } from "effect";
import { SessionIOError } from "./io.ts";
import { GitProbe } from "./project-identity.ts";

/** Ends a CLI run with an exit code instead of calling process.exit. */
export class CliExit extends Data.TaggedError("CliExit")<{ readonly code: number }> {}

/**
 * The text a user sees for a failure: a foreign error's own message.
 * @param error - The failure, possibly wrapped in a SessionIOError.
 * @returns Its message.
 */
export function failureMessage(error: unknown): string {
  const cause = error instanceof SessionIOError ? error.cause : error;
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * Report any failure or defect as `Error: <message>` on stderr and exit 1.
 * @param program - A command program.
 * @returns The program, failing only with CliExit.
 */
export const reportFailures = <A, E, R>(
  program: Effect.Effect<A, E, R>,
): Effect.Effect<A, CliExit, R> =>
  program.pipe(
    Effect.catchCause((cause) => {
      const error = Cause.squash(cause);
      if (error instanceof CliExit) return Effect.fail(error);
      return Console.error(`Error: ${failureMessage(error)}`).pipe(
        Effect.andThen(Effect.fail(new CliExit({ code: 1 }))),
      );
    }),
  );

/**
 * Run a CLI program from an `import.meta.main` block, the only place that ends the process. It
 * provides the real Git probe, spawning git from the process environment.
 * @param program - A program whose failures are already reported.
 * @param mode - `exit` ends the process at once; `exitCode` lets pending output drain first.
 */
export function runMain(
  program: Effect.Effect<void, CliExit, GitProbe>,
  mode: "exit" | "exitCode",
): void {
  const live = program.pipe(Effect.provide(GitProbe.layer(process.env)));
  void Effect.runPromiseExit(live).then((exit) => {
    if (Exit.isSuccess(exit)) return;
    const error = Cause.squash(exit.cause);
    const code = error instanceof CliExit ? error.code : 1;
    if (mode === "exit") process.exit(code);
    process.exitCode = code;
  });
}
