import { readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Runs once per vitest run, before any worker starts. A run killed by SIGKILL (or a worker its
// parent killed) gets no chance to clean up, so each run first removes earlier runs' dirs whose
// owner is gone. A dir whose owner is alive is never touched; if a dead run's pid is reused, its
// dir waits for that process to end rather than risk a live run's.
/** Name prefix of each test file's private TMPDIR; test-setup.ts creates them. */
export const RUN_PREFIX = "skills-test-";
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

const isStale = (base: string, name: string): boolean => {
  const owner = /^skills-test-(\d+)-/.exec(name)?.[1];
  if (owner !== undefined) return !isAlive(Number(owner));
  try {
    return Date.now() - statSync(join(base, name)).mtimeMs > STALE_UNOWNED_MS;
  } catch {
    return false;
  }
};

export default function setup(): void {
  const hostTmp = tmpdir();
  for (const name of readdirSync(hostTmp)) {
    if (!name.startsWith(RUN_PREFIX) || !isStale(hostTmp, name)) continue;
    // Best effort: an orphaned child of a killed run can still be writing into the dir, which
    // makes rm fail with ENOTEMPTY. A dir left behind is retried on the next run.
    try {
      rmSync(join(hostTmp, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Leave it for the next run.
    }
  }
}
