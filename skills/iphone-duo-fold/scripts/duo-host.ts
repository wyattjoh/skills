import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Config, Context, Effect, Layer, Schema } from "effect";

/** An expected failure, with the message the CLI prints. */
export class DuoError extends Schema.TaggedError<DuoError>()("DuoError", {
  detail: Schema.String,
}) {}

const failure = (cause: unknown) =>
  new DuoError({ detail: cause instanceof Error ? cause.message : String(cause) });

const spawnText = (
  cmd: readonly string[],
  env: Record<string, string | undefined>,
  timeout: number,
): Effect.Effect<string, DuoError> =>
  Effect.tryPromise({
    try: async () => {
      const proc = Bun.spawn([...cmd], { env, stdout: "pipe", stderr: "pipe", timeout });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (code === 0) return stdout;
      const reason = stderr.trim() || stdout.trim() || `no answer within ${timeout / 1000} s`;
      throw new Error(`${cmd.join(" ")}: ${reason}`);
    },
    catch: failure,
  });

/** Everything the duo CLI touches on the host. */
export class DuoHost extends Context.Service<
  DuoHost,
  {
    /** Runs a command and returns its stdout; a non-zero exit or a timeout fails. */
    readonly run: (cmd: readonly string[]) => Effect.Effect<string, DuoError>;
    /** The compiled guest helper's path, building it on first use. */
    readonly helper: Effect.Effect<string, DuoError>;
  }
>()("DuoHost") {
  /** The real host. `env` is the environment children start from (the entry point passes process.env). */
  static readonly live = (env: Record<string, string | undefined>) =>
    Layer.effect(
      DuoHost,
      Effect.gen(function* () {
        const cacheHome = yield* Config.String("XDG_CACHE_HOME").pipe(Config.withDefault(""));

        // Built outside the skill folder, which may be read-only or synced, and keyed by the
        // source, so an updated skill never runs an old binary.
        const helper = Effect.gen(function* () {
          const source = join(import.meta.dirname, "duo-helper.m");
          const directory = join(cacheHome || join(homedir(), ".cache"), "iphone-duo-fold");
          const hash = yield* Effect.try({
            try: () => new Bun.CryptoHasher("sha256").update(readFileSync(source)).digest("hex"),
            catch: failure,
          });
          const binary = join(directory, `duo-helper-${hash.slice(0, 12)}`);
          if (existsSync(binary)) return binary;
          yield* Effect.try({
            try: () => mkdirSync(directory, { recursive: true }),
            catch: failure,
          });
          const partial = `${binary}.${process.pid}`;
          const compile =
            "xcrun --sdk iphonesimulator clang -arch arm64 -mios-simulator-version-min=27.1 " +
            "-fobjc-arc -O1 -framework Foundation -framework CoreMotion -framework IOKit";
          // A cold SDK module cache makes the first compile slow.
          yield* spawnText([...compile.split(" "), "-o", partial, source], env, 120_000);
          // The rename is atomic, so a parallel run never spawns a half-written binary.
          yield* Effect.try({ try: () => renameSync(partial, binary), catch: failure });
          return binary;
        });

        return DuoHost.of({
          // simctl and devicectl answer within a second or two; 30 s means CoreSimulator hangs.
          run: (cmd) => spawnText(cmd, env, 30_000),
          helper,
        });
      }).pipe(Effect.orDie),
    );
}
