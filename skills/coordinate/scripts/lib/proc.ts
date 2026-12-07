import { Context, Effect, Exit, Layer, Schema } from "effect";
import { environment } from "./cli-runtime.ts";

/**
 * One finished subprocess.
 */
export type RunOutput = { exitCode: number; stdout: string; stderr: string };

/**
 * How to run one subprocess. Every spawn has a timeout and an explicit environment.
 */
export type RunOptions = {
  cwd: string | undefined;
  timeoutMs: number | undefined;
  env: Record<string, string> | undefined;
  /**
   * Text fed to the program's stdin; undefined gives it none.
   */
  stdin: string | undefined;
};

/**
 * Default per-command budget.
 */
export const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * The program could not be started, or ran past its timeout (`timedOut` set).
 */
export class SpawnError extends Schema.TaggedError<SpawnError>()("SpawnError", {
  argv: Schema.Array(Schema.String),
  message: Schema.String,
  timedOut: Schema.optionalKey(Schema.Boolean),
}) {}

/**
 * The program ran and exited non-zero where success was required.
 */
export class CommandFailed extends Schema.TaggedError<CommandFailed>()("CommandFailed", {
  argv: Schema.Array(Schema.String),
  exitCode: Schema.Number,
  output: Schema.String,
}) {}

/**
 * Subprocess execution, injectable so tests can answer `hc`, `gh` and `forgejo` calls.
 */
export class Proc extends Context.Service<
  Proc,
  {
    run(
      argv: readonly string[],
      options?: Partial<RunOptions>,
    ): Effect.Effect<RunOutput, SpawnError>;
  }
>()("coordinate/Proc") {
  static readonly layer = Layer.effect(
    Proc,
    Effect.map(environment, (env) => realProc(env)),
  );
}

/**
 * The operating system whose process table `scanProcesses` reads: Linux reads `/proc`, every
 * other platform runs lsof. Defaults to this host's; tests pin it so a fake answers one shape on
 * any host.
 */
export const Platform = Context.Reference<NodeJS.Platform>("coordinate/Platform", {
  defaultValue: () => process.platform,
});

/**
 * The real subprocess runner, used by `Proc.layer` with the environment Config reads.
 * @param defaultEnv The environment a program gets when its call passes none.
 * @returns The runner.
 */
export const realProc = (defaultEnv: Record<string, string | undefined>): Proc["Service"] => ({
  run: (argv, options) => {
    const error = (cause: unknown) =>
      cause instanceof SpawnError
        ? cause
        : new SpawnError({
            argv: [...argv],
            message: cause instanceof Error ? cause.message : String(cause),
          });
    return Effect.acquireUseRelease(
      Effect.try({ try: () => startProcess(argv, options ?? {}, defaultEnv), catch: error }),
      (child) =>
        Effect.tryPromise({
          try: (signal) => bunRun(child, argv, options ?? {}, signal),
          catch: error,
        }),
      (child, exit) =>
        Exit.isSuccess(exit) ? Effect.void : Effect.promise(() => stopProcess(child)),
    );
  },
});

/**
 * The argv to spawn: `hc` becomes the hc `COORDINATE_HC` names when it is set (the Backlog
 * panel passes the hc its build found, since a Herdr mod's exec has the app's PATH); every other
 * argv, and `hc` with the variable unset, is unchanged.
 * @param argv Program and arguments.
 * @param env The environment the program runs with.
 * @returns The argv.
 */
export const resolveHc = (
  argv: readonly string[],
  env: Record<string, string | undefined>,
): string[] => {
  const hc = env.COORDINATE_HC;
  return argv[0] === "hc" && hc !== undefined && hc !== "" ? [hc, ...argv.slice(1)] : [...argv];
};

const startProcess = (
  argv: readonly string[],
  options: Partial<RunOptions>,
  defaultEnv: Record<string, string | undefined>,
) => {
  const env = options.env ?? { ...defaultEnv };
  return Bun.spawn(resolveHc(argv, env), {
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    env,
    detached: process.platform !== "win32",
    stdin: options.stdin === undefined ? "ignore" : Buffer.from(options.stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
};

type Child = ReturnType<typeof startProcess>;

const stopProcess = async (child: Child): Promise<void> => {
  const signal = (name: "SIGTERM" | "SIGKILL") => {
    try {
      if (process.platform === "win32") child.kill(name);
      else process.kill(-child.pid, name);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ESRCH") throw cause;
    }
  };
  signal("SIGTERM");
  // A leader can exit before a TERM-resistant descendant. Always give the whole group
  // the grace period, then signal it again, rather than waiting only for the leader.
  await new Promise<void>((resolve) => setTimeout(resolve, 250));
  signal("SIGKILL");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      child.exited.then(() => undefined),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`could not reap subprocess ${child.pid}`)),
          1_000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

const bunRun = async (
  child: Child,
  argv: readonly string[],
  options: Partial<RunOptions>,
  signal: AbortSignal,
): Promise<RunOutput> => {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([
      Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]).then(([stdout, stderr, exitCode]) => ({ exitCode, stdout, stderr })),
      new Promise<never>((_, reject) => {
        abort = () => reject(new Error("subprocess interrupted"));
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
        timer = setTimeout(
          () =>
            reject(
              new SpawnError({
                argv: [...argv],
                message: `${argv[0]} timed out after ${timeoutMs / 1000}s`,
                timedOut: true,
              }),
            ),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (abort !== undefined) signal.removeEventListener("abort", abort);
  }
};

/**
 * The Herdr machine name fakes give this core: never this host's OS hostname, so a test that
 * passes only because the two agree cannot pass.
 */
export const FAKE_CORE = "fake-core";

/**
 * Whether argv reads this core's identity (`hc server status --json`).
 * @param argv Program and arguments.
 * @returns True for the core-name read.
 */
export const isCoreNameRead = (argv: readonly string[]): boolean =>
  argv[0] === "hc" && argv[1] === "server" && argv[2] === "status";

/**
 * The `hc server status --json` answer naming a core.
 * @param name Herdr machine name.
 * @returns The output.
 */
export const coreStatus = (name: string): RunOutput => ({
  exitCode: 0,
  stdout: JSON.stringify({ core: { id: "0", name }, version: "0" }),
  stderr: "",
});

/**
 * A scripted `Proc` for tests: each call is answered by `answer`, and recorded. The core-name
 * read is answered with `core` (default `FAKE_CORE`) before `answer` sees it; pass
 * `core: undefined` to let `answer` handle it. The layer also pins `Platform` (default
 * `"darwin"`, so the process scan runs lsof), never the host's.
 * @param answer Maps argv (and cwd) to an output.
 * @param options `core`: this core's Herdr machine name, or undefined to pass the read through;
 * `platform`: the operating system the process scan reads.
 * @returns The layer and the recorded calls.
 */
export const fakeProc = (
  answer: (argv: readonly string[], cwd: string | undefined) => RunOutput,
  options: { core: string | undefined; platform?: NodeJS.Platform } = { core: FAKE_CORE },
): { layer: Layer.Layer<Proc>; calls: Array<{ argv: string[]; cwd: string | undefined }> } => {
  const calls: Array<{ argv: string[]; cwd: string | undefined }> = [];
  const proc = Layer.succeed(
    Proc,
    Proc.of({
      run: (argv, runOptions) =>
        Effect.sync(() => {
          calls.push({ argv: [...argv], cwd: runOptions?.cwd });
          if (options.core !== undefined && isCoreNameRead(argv)) return coreStatus(options.core);
          return answer(argv, runOptions?.cwd);
        }),
    }),
  );
  const layer = Layer.merge(proc, Layer.succeed(Platform, options.platform ?? "darwin"));
  return { layer, calls };
};

/**
 * A successful output with `stdout`.
 * @param stdout Text printed.
 * @returns The output.
 */
export const ok = (stdout = ""): RunOutput => ({ exitCode: 0, stdout, stderr: "" });
