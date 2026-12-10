import { readFile } from "node:fs/promises";
import { Effect, Schema } from "effect";
import { Refused } from "./fleet.ts";
import { cleanGitEnv } from "./git-env.ts";
import * as hc from "./herdr.ts";
import type { Proc, SpawnError } from "./proc.ts";
import { remoteProc } from "./remote-launch.ts";
import { environment } from "./cli-runtime.ts";

// A repo declares the commands that prepare a fresh worktree (install dependencies, hooks) in a
// committed file; `delegate --repo` runs them in the new worktree, on whichever machine it is,
// before it starts the harness.

/**
 * The declaration, relative to the worktree: `{"worktreeSetup": ["<command>", ...]}`.
 */
export const SETUP_FILE = ".claude/coordinate.json";

/**
 * Where each command's output goes, relative to the worktree.
 */
export const SETUP_LOG = ".scratch/setup.log";

/**
 * Each command's budget: Herdr's own limit for a remote `hc exec`.
 */
export const SETUP_TIMEOUT_MS = 600_000;

const Declaration = Schema.Struct({
  worktreeSetup: Schema.optionalKey(Schema.Array(Schema.String)),
});

// Runs "$1" in the worktree, appending the command line, its output and its exit status to the log.
const STEP = [
  "mkdir -p .scratch || exit 1",
  `{ printf '$ %s\\n' "$1"; sh -c "$1"; } >>${SETUP_LOG} 2>&1 </dev/null`,
  "status=$?",
  `printf '[exit %s]\\n\\n' "$status" >>${SETUP_LOG}`,
  'exit "$status"',
].join("\n");

/**
 * Where a worktree lives: how to run a program there and read a file there (undefined when the
 * file does not exist).
 */
export type SetupHost = {
  run: Proc["Service"];
  read: (path: string) => Effect.Effect<string | undefined, hc.HerdrError, Proc>;
  readBytes: (
    path: string,
  ) => Effect.Effect<
    { kind: "present"; base64: string } | { kind: "missing" } | { kind: "unreadable" },
    hc.HerdrError | SpawnError,
    Proc
  >;
};

/**
 * This machine as a setup host.
 * @param local This machine's `Proc`.
 * @returns The host.
 */
const readBytes = (run: Proc["Service"], path: string) =>
  run
    .run([
      "sh",
      "-c",
      'if [ -f "$1" ] && [ -r "$1" ]; then printf present:; base64 < "$1"; elif [ -e "$1" ] || [ -L "$1" ]; then printf unreadable; elif [ ! -e "$(dirname "$1")" ]; then printf missing; elif [ ! -r "$(dirname "$1")" ] || [ ! -x "$(dirname "$1")" ]; then printf unreadable; else printf missing; fi',
      "sh",
      path,
    ])
    .pipe(
      Effect.map((result) => {
        if (result.exitCode !== 0) return { kind: "unreadable" as const };
        if (result.stdout === "missing") return { kind: "missing" as const };
        if (result.stdout.startsWith("present:"))
          return {
            kind: "present" as const,
            base64: result.stdout.slice("present:".length).replace(/\s/gu, ""),
          };
        return { kind: "unreadable" as const };
      }),
    );

export const localSetupHost = (local: Proc["Service"]): SetupHost => ({
  run: local,
  read: (path) =>
    Effect.promise(() => readFile(path, "utf8").catch((): string | undefined => undefined)),
  readBytes: (path) => readBytes(local, path),
});

/**
 * Another Herdr machine as a setup host: programs run through `hc exec --on`, files are read
 * with `hc file read --on`.
 * @param machine Herdr machine name.
 * @param local The `Proc` that runs `hc` here.
 * @returns The host.
 */
export const remoteSetupHost = (machine: string, local: Proc["Service"]): SetupHost => {
  const run = remoteProc(machine, local);
  return {
    run,
    read: (path) => hc.readFileOn(machine, path),
    readBytes: (path) => readBytes(run, path),
  };
};

/**
 * The setup commands a declaration lists.
 * @param text The declaration file's text.
 * @returns The commands in order, or why the file is not a declaration.
 */
export const parseSetup = (text: string): { commands: string[] } | { problem: string } => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { problem: "is not JSON" };
  }
  let commands: readonly string[];
  try {
    commands = Schema.decodeUnknownSync(Declaration)(parsed).worktreeSetup ?? [];
  } catch {
    return { problem: 'needs "worktreeSetup" as a list of command strings' };
  }
  if (commands.some((command) => command.trim() === ""))
    return { problem: 'has a blank "worktreeSetup" command' };
  return { commands: [...commands] };
};

/**
 * Run the worktree's declared setup commands in order, each in the worktree with its own timeout
 * and its output appended to `.scratch/setup.log`. No declaration runs nothing. A malformed
 * declaration, or a command that fails or times out, refuses the launch, naming the command and
 * the log; the worktree stays. The commands run only when the worktree's declaration equals the
 * main checkout's (a branch can carry a declaration the user never reviewed); otherwise the launch
 * is refused unless the caller passed the opt-in.
 * @param host Where the worktree is: `localSetupHost` or `remoteSetupHost`.
 * @param worktree The new worktree's absolute path there.
 * @param where Suffix naming the machine in messages (" on <machine>"), or "" for this one.
 * @param trust The main checkout there, and whether the caller accepted a declaration that differs from it.
 * @param timeoutMs Budget per command.
 * @returns Lines to print.
 */
export const runWorktreeSetup = Effect.fn("runWorktreeSetup")(function* (
  host: SetupHost,
  worktree: string,
  where: string,
  trust: { checkout: string; accept: boolean },
  timeoutMs: number = SETUP_TIMEOUT_MS,
) {
  const text = yield* host.read(`${worktree}/${SETUP_FILE}`);
  if (text === undefined) return [];
  const declaration = `${worktree}/${SETUP_FILE}${where}`;
  if (!trust.accept) {
    const reviewed = yield* host.read(`${trust.checkout}/${SETUP_FILE}`);
    if (reviewed !== text)
      return yield* new Refused({
        message: `${declaration} differs from the main checkout's ${trust.checkout}/${SETUP_FILE}, so its setup commands were not run; review the file, then pass --trust-setup to run them. The worktree ${worktree} stays and no harness was started`,
      });
  }
  const parsed = parseSetup(text);
  if ("problem" in parsed)
    return yield* new Refused({
      message: `${declaration} ${parsed.problem}; the worktree ${worktree} stays and no harness was started`,
    });
  const { commands } = parsed;
  if (commands.length === 0) return [];
  const log = `${worktree}/${SETUP_LOG}`;
  const env = cleanGitEnv(yield* environment);
  for (const [index, command] of commands.entries()) {
    const failed = (why: string) =>
      new Refused({
        message: `worktree setup command ${index + 1} of ${commands.length} (${command}) ${why}; output in ${log}${where}; the worktree ${worktree} stays and no harness was started`,
      });
    const out = yield* host.run
      .run(["sh", "-c", STEP, "sh", command], { cwd: worktree, timeoutMs, env })
      .pipe(Effect.catchTag("SpawnError", (error) => Effect.fail(failed(error.message))));
    if (out.exitCode !== 0) return yield* failed(`exited ${out.exitCode}`);
  }
  return [
    `ran ${commands.length} worktree setup ${commands.length === 1 ? "command" : "commands"} from ${SETUP_FILE}${where}, log ${log}`,
  ];
});
