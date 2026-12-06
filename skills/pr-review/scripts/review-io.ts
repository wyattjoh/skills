import { Config, Context, Effect, Layer, Schema } from "effect";

/** A gh call or file read that could not run, or a CLI failure to report verbatim. */
export class ReviewIoError extends Schema.TaggedError<ReviewIoError>()("ReviewIoError", {
  message: Schema.String,
}) {}

/** What a gh call printed and how it exited. */
export interface GhResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number;
}

/** Every process and file the review submitter touches: the gh CLI and the findings file. */
export class ReviewIo extends Context.Service<
  ReviewIo,
  {
    /** Runs gh with args, writing stdin when given, and returns its output and exit code. */
    readonly gh: (
      args: readonly string[],
      stdin: string | undefined,
    ) => Effect.Effect<GhResult, ReviewIoError>;
    readonly readText: (path: string) => Effect.Effect<string, ReviewIoError>;
  }
>()("ReviewIo") {
  /** The real gh (`GH_PATH` overrides which binary runs) and filesystem. */
  static readonly live = Layer.effect(
    ReviewIo,
    Effect.gen(function* () {
      const gh = yield* Config.String("GH_PATH").pipe(Config.withDefault("gh"));
      return ReviewIo.of({
        gh: (args, stdin) =>
          Effect.gen(function* () {
            const proc = yield* Effect.try({
              try: () =>
                Bun.spawn([gh, ...args], {
                  stdin: stdin === undefined ? "ignore" : "pipe",
                  stdout: "pipe",
                  stderr: "pipe",
                }),
              catch: () => new ReviewIoError({ message: `gh ${args.join(" ")} failed to start` }),
            });
            const processInput = proc.stdin;
            if (stdin !== undefined && processInput) {
              yield* Effect.try({
                try: () => {
                  processInput.write(stdin);
                  processInput.end();
                },
                catch: () =>
                  new ReviewIoError({ message: `gh ${args.join(" ")} failed to accept input` }),
              });
            }
            const [stdout, stderr, code] = yield* Effect.tryPromise({
              try: () =>
                Promise.all([
                  new Response(proc.stdout).text(),
                  new Response(proc.stderr).text(),
                  proc.exited,
                ]),
              catch: () =>
                new ReviewIoError({ message: `gh ${args.join(" ")} failed while running` }),
            });
            return { stdout, stderr, code };
          }),
        readText: (path) =>
          Effect.tryPromise({
            try: () => Bun.file(path).text(),
            catch: (cause) =>
              new ReviewIoError({
                message: cause instanceof Error ? cause.message : String(cause),
              }),
          }),
      });
    }).pipe(Effect.orDie),
  );
}
