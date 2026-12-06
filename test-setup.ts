import { afterAll } from "vitest";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RUN_PREFIX } from "./test-global-setup.ts";

// vitest runs this file in each worker before every test file; test-global-setup.ts runs once per
// run and removes dead runs' dirs.

// When the parent has a TTY, workers can inherit FORCE_COLOR. Tests that spawn a CLI with
// `...process.env` would pass it along, and the child's console.error would wrap stderr in ANSI
// codes, breaking exact-string assertions only when run interactively. Children should see a pipe.
delete process.env.FORCE_COLOR;

// Every fixture a test file makes goes under a private TMPDIR, so a dir a test forgets (or a
// spawned helper writes after cleanup) is removed with it instead of piling up in the host's
// TMPDIR, where tens of thousands of leaked coordinate fixtures once kept fseventsd above 100% CPU.
// Children see it too when spawned with `env: process.env`. The name carries the owning process
// id, so a later run can tell a dead run's dir from a live one's.

/** Per-worker state, kept on globalThis because this file is re-evaluated for every test file. */
interface WorkerSetupState {
  /** The host TMPDIR the worker started with (a worker may run several files). */
  readonly hostTmp: string;
  /** Private TMPDIRs not yet removed, removed on worker exit. */
  readonly live: Set<string>;
  /** Whether the exit and signal handlers are installed. */
  hooked: boolean;
}

const stateKey = Symbol.for("skills.test.setup");
const globals = globalThis as Record<symbol, WorkerSetupState | undefined>;
const state: WorkerSetupState = (globals[stateKey] ??= {
  hostTmp: tmpdir(),
  live: new Set<string>(),
  hooked: false,
});

const runTmp = realpathSync(mkdtempSync(join(state.hostTmp, `${RUN_PREFIX}${process.pid}-`)));
state.live.add(runTmp);
process.env.TMPDIR = runTmp;
// Bun's runtime transpiler cache would put compiled sources under XDG_CACHE_HOME, outside this
// dir. Children spawned with `env: process.env` skip it; `bun run test` sets the same for the
// workers. Measured: no difference in suite time.
process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH = "0";
// Retries ride out a spawned helper still writing into the dir while it is removed.
const removeDir = (dir: string) => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  state.live.delete(dir);
};

if (!state.hooked) {
  state.hooked = true;
  process.once("exit", () => {
    for (const dir of state.live) removeDir(dir);
  });
  // A timeout or Ctrl-C ends the worker by signal, which skips "exit". Exit explicitly with the
  // usual 128 + signal status ("exit" then removes the dirs).
  const SIGNAL_EXIT = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;
  for (const [signal, status] of Object.entries(SIGNAL_EXIT)) {
    process.once(signal, () => process.exit(status));
  }
}

// Fixture helpers (coordinate's `tempDir`) register the dirs they make here; they are removed
// once the test file ends.
const fixtureDirs: string[] = [];
(globalThis as Record<symbol, unknown>)[Symbol.for("skills.test.tempDirs")] = fixtureDirs;

// The regression check: after registered fixtures are removed, no coordinate fixture may remain.
afterAll(() => {
  for (const dir of fixtureDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  const leaked = readdirSync(runTmp)
    .filter((name) => name.startsWith("coordinate-"))
    .toSorted();
  removeDir(runTmp);
  if (leaked.length > 0)
    throw new Error(`tests left coordinate fixture dirs in TMPDIR: ${leaked.join(", ")}`);
});
