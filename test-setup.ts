import { afterAll } from "bun:test";
import { mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// `bun test --parallel` sets FORCE_COLOR=1 in its workers when the parent has a
// TTY. Tests that spawn a CLI with `...process.env` would pass it along, and the
// child's console.error would wrap stderr in ANSI codes, breaking exact-string
// assertions only when run interactively. Children should see a plain pipe.
delete process.env.FORCE_COLOR;

// Every fixture this run makes goes under a private TMPDIR, so a dir a test forgets (or a spawned
// helper writes after cleanup) is removed with it instead of piling up in the host's TMPDIR, where
// tens of thousands of leaked coordinate fixtures once kept fseventsd above 100% CPU. Children see
// it too when spawned with `env: process.env`. With --parallel each test file gets its own.
// The name carries the owning process id, so a later run can tell a dead run's dir from a live one's.
const RUN_PREFIX = "skills-test-";
// A dir from before names carried a pid is presumed dead once it is this old.
const STALE_UNOWNED_MS = 24 * 60 * 60 * 1000;

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

// A run killed by SIGKILL (or a worker its parent killed) gets no chance to clean up, so each run
// first removes earlier runs' dirs whose owner is gone. A dir whose owner is alive is never touched;
// if a dead run's pid is reused, its dir waits for that process to end rather than risk a live run's.
const isStale = (base: string, name: string): boolean => {
  const owner = /^skills-test-(\d+)-/.exec(name)?.[1];
  if (owner !== undefined) return !isAlive(Number(owner));
  try {
    return Date.now() - statSync(join(base, name)).mtimeMs > STALE_UNOWNED_MS;
  } catch {
    return false;
  }
};

const hostTmp = tmpdir();
for (const name of readdirSync(hostTmp)) {
  if (name.startsWith(RUN_PREFIX) && isStale(hostTmp, name))
    rmSync(join(hostTmp, name), { recursive: true, force: true });
}

const runTmp = realpathSync(mkdtempSync(join(hostTmp, `${RUN_PREFIX}${process.pid}-`)));
process.env.TMPDIR = runTmp;
// Bun's runtime transpiler cache would put compiled sources under XDG_CACHE_HOME, outside this dir.
// Children spawned with `env: process.env` skip it; `bun run test` sets the same for the workers,
// which start before this preload. Measured: no difference in suite time.
process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH = "0";
// Retries ride out a spawned helper still writing into the dir while it is removed.
const removeRunTmp = () =>
  rmSync(runTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
process.once("exit", removeRunTmp);
// A timeout or Ctrl-C ends the run by signal, which skips "exit". Exit explicitly with the usual
// 128 + signal status ("exit" then removes the dir): a handler that only cleaned up would leave the
// process running, and a throw from it would be caught by the runner as a test failure.
const SIGNAL_EXIT = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;
for (const [signal, status] of Object.entries(SIGNAL_EXIT)) {
  process.once(signal, () => process.exit(status));
}

// Fixture helpers (coordinate's `tempDir`) register the dirs they make here; they are removed
// once the run (or, with --parallel, the file) ends.
const fixtureDirs: string[] = [];
(globalThis as Record<symbol, unknown>)[Symbol.for("skills.test.tempDirs")] = fixtureDirs;

// The regression check: after registered fixtures are removed, no coordinate fixture may remain.
afterAll(() => {
  for (const dir of fixtureDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  const leaked = readdirSync(runTmp)
    .filter((name) => name.startsWith("coordinate-"))
    .toSorted();
  removeRunTmp();
  if (leaked.length > 0)
    throw new Error(`tests left coordinate fixture dirs in TMPDIR: ${leaked.join(", ")}`);
});
