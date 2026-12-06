import { homedir } from "node:os";
import { Config, ConfigProvider, Context, Effect, Option, Schema } from "effect";

/**
 * The CLI ends with this exit code. Library code fails with it instead of ending the process;
 * only the entry point maps it to `process.exit`, so a test can run a command in-process and read
 * the code.
 */
export class CliExit extends Schema.TaggedError<CliExit>()("CliExit", {
  code: Schema.Number,
}) {}

/**
 * A ConfigProvider over an environment record that keeps empty values, as `process.env` does.
 * The entry point provides it over the process environment; tests provide it over a map.
 * @param env Environment variables.
 * @returns The provider.
 */
export const envProvider = (
  env: Record<string, string | undefined>,
): ConfigProvider.ConfigProvider =>
  ConfigProvider.fromEnvRecord(env, { preserveEmptyStrings: true });

const collect = (
  provider: ConfigProvider.ConfigProvider,
  path: readonly string[],
  into: Record<string, string>,
): Effect.Effect<void, ConfigProvider.SourceError> =>
  Effect.gen(function* () {
    const node = yield* provider.load(path);
    if (node === undefined) return;
    if (node.value !== undefined && path.length > 0) into[path.join("_")] = node.value;
    const keys =
      "keys" in node
        ? [...node.keys]
        : "length" in node
          ? Array.from({ length: node.length }, (_, index) => String(index))
          : [];
    for (const key of keys) yield* collect(provider, [...path, key], into);
  });

/**
 * Every variable of the environment the current ConfigProvider reads (the process environment at
 * the entry point, a test's map in-process), for code that passes the whole environment on, such
 * as to a child process.
 */
export const environment: Effect.Effect<Record<string, string>> = Effect.gen(function* () {
  const provider = yield* ConfigProvider.ConfigProvider;
  const into: Record<string, string> = {};
  yield* collect(provider, [], into);
  return into;
}).pipe(Effect.orDie);

/**
 * One environment variable through Config, or undefined when unset.
 * @param name Variable name.
 * @returns Its value.
 */
export const envVar = (name: string): Effect.Effect<string | undefined> =>
  Config.option(Config.String(name)).pipe(Effect.map(Option.getOrUndefined), Effect.orDie);

/**
 * The home folder an environment names: its `HOME`, else the user's (as `os.homedir` falls back).
 * @param env Environment variables.
 * @returns The folder.
 */
export const homeOf = (env: Record<string, string | undefined>): string => env.HOME || homedir();

/**
 * The home folder of the Config environment.
 */
export const homeDir: Effect.Effect<string> = Effect.map(envVar("HOME"), (home) =>
  homeOf({ HOME: home }),
);

/**
 * This terminal's Herdr address (`HC_TERMINAL_ID`), or undefined outside Herdr.
 */
export const terminalId: Effect.Effect<string | undefined> = envVar("HC_TERMINAL_ID");

/**
 * The CLI's stdin, read whole. Tests replace it.
 */
export const Stdin = Context.Reference<Effect.Effect<string>>("coordinate/Stdin", {
  defaultValue: () => Effect.promise(() => Bun.stdin.text()),
});

/**
 * Writes one line of the CLI's streamed output (the watch loop's events) to stdout, resolving once
 * stdout has taken it. Tests replace it to capture the lines.
 */
export const StdoutLine = Context.Reference<(line: string) => Promise<void>>(
  "coordinate/StdoutLine",
  {
    defaultValue: () => (line) =>
      new Promise((complete, reject) => {
        process.stdout.write(`${line}\n`, (error?: Error | null) => {
          if (error) reject(error);
          else complete();
        });
      }),
  },
);

/** A terminal the watch view redraws in place. */
export interface WatchScreen {
  /** Writes raw output, escape sequences included; best effort. */
  readonly write: (output: string) => void;
  /** Whether the terminal takes ANSI escapes. */
  readonly ansi: boolean;
  readonly columns: number;
  readonly rows: number;
}

/**
 * Opens the terminal `watch --deliver` draws its view in. Only the entry point provides the real
 * stdout; elsewhere there is none and the view is not drawn.
 */
export const OpenWatchScreen = Context.Reference<(() => WatchScreen) | undefined>(
  "coordinate/OpenWatchScreen",
  { defaultValue: () => undefined },
);

/**
 * Ends the process from a signal handler, such as a watcher stopping on SIGTERM. Only the entry
 * point provides the real exit; elsewhere it does nothing.
 */
export const ProcessExit = Context.Reference<(code: number) => void>("coordinate/ProcessExit", {
  defaultValue: () => () => undefined,
});
