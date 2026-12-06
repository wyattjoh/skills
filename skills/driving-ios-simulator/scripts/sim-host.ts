import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { Config, Context, Effect, Layer, Schema } from "effect";

/** A command or file operation the host could not perform. */
export class HostError extends Schema.TaggedError<HostError>()("HostError", {
  detail: Schema.String,
}) {}

const failure = (cause: unknown) => new HostError({ detail: String(cause) });

/** Where and how to start the idb companion for one simulator. */
export interface CompanionLaunch {
  readonly udid: string;
  readonly developerDir: string;
  readonly socketPath: string;
  readonly logPath: string;
  readonly pidPath: string;
}

/**
 * The simulator host: every process and file the driving-ios-simulator scripts
 * touch. Commands run with ~/.local/bin ahead of PATH, where idb is installed.
 */
export class SimHost extends Context.Service<
  SimHost,
  {
    /** Runs a command to completion, returning its stdout (stderr is discarded). */
    readonly run: (
      cmd: readonly string[],
    ) => Effect.Effect<{ readonly stdout: string; readonly code: number }, HostError>;
    readonly exists: (path: string) => Effect.Effect<boolean>;
    readonly makeDir: (path: string) => Effect.Effect<void, HostError>;
    /** A file's text, or null when it cannot be read. */
    readonly readFile: (path: string) => Effect.Effect<string | null>;
    /** The running process's command line, or null when it is gone. */
    readonly commandLine: (pid: number) => Effect.Effect<string | null>;
    /** Sends SIGTERM, ignoring a process that already exited. */
    readonly kill: (pid: number) => Effect.Effect<void>;
    /** Removes a file, best effort. */
    readonly remove: (path: string) => Effect.Effect<void>;
    /**
     * Starts a detached idb_companion against developerDir, appending its output
     * to logPath and recording its pid at pidPath.
     */
    readonly startCompanion: (launch: CompanionLaunch) => Effect.Effect<void, HostError>;
  }
>()("SimHost") {
  /**
   * The real host. `inherited` is the environment children start from (the
   * entry point passes process.env); PATH comes from Config.
   */
  static readonly live = (inherited: Record<string, string | undefined>) =>
    Layer.effect(
      SimHost,
      Effect.gen(function* () {
        const path = yield* Config.String("PATH").pipe(Config.withDefault(""));
        const env = { ...inherited, PATH: `${homedir()}/.local/bin:${path}` };
        return SimHost.of({
          run: (cmd) =>
            Effect.tryPromise({
              try: async () => {
                const proc = Bun.spawn([...cmd], { env, stdout: "pipe", stderr: "ignore" });
                const stdout = await new Response(proc.stdout).text();
                return { stdout, code: await proc.exited };
              },
              catch: failure,
            }),
          exists: (target) => Effect.sync(() => existsSync(target)),
          makeDir: (target) =>
            Effect.try({ try: () => void mkdirSync(target, { recursive: true }), catch: failure }),
          readFile: (target) =>
            Effect.sync(() => {
              try {
                return readFileSync(target, "utf8");
              } catch {
                return null;
              }
            }),
          commandLine: (pid) =>
            Effect.sync(() => {
              try {
                const result = Bun.spawnSync(["ps", "-p", String(pid), "-o", "command="], {
                  stdout: "pipe",
                  stderr: "ignore",
                });
                if (!result.stdout || result.exitCode !== 0) return null;
                return new TextDecoder().decode(result.stdout).trim() || null;
              } catch {
                return null;
              }
            }),
          kill: (pid) =>
            Effect.sync(() => {
              try {
                process.kill(pid, "SIGTERM");
              } catch {
                // process already gone
              }
            }),
          remove: (target) =>
            Effect.sync(() => {
              try {
                unlinkSync(target);
              } catch {
                // best effort
              }
            }),
          startCompanion: (launch) =>
            Effect.acquireUseRelease(
              Effect.try({ try: () => openSync(launch.logPath, "a"), catch: failure }),
              (logFd) =>
                Effect.try({
                  try: () => {
                    const companion = Bun.spawn(
                      [
                        "idb_companion",
                        "--udid",
                        launch.udid,
                        "--only",
                        "simulator",
                        "--grpc-domain-sock",
                        launch.socketPath,
                      ],
                      {
                        env: { ...env, DEVELOPER_DIR: launch.developerDir },
                        stdin: "ignore",
                        stdout: logFd,
                        stderr: logFd,
                      },
                    );
                    writeFileSync(launch.pidPath, String(companion.pid), "utf8");
                    companion.unref();
                  },
                  catch: failure,
                }),
              (logFd) => Effect.sync(() => closeSync(logFd)),
            ),
        });
      }).pipe(Effect.orDie),
    );
}
