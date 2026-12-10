import { readFileSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { Refused } from "./fleet.ts";
import { Proc, type RunOutput } from "./proc.ts";

/**
 * The watcher's pid file for a domain.
 * @param stateDir State dir.
 * @param domain Domain.
 * @returns Path.
 */
export const lockPath = (stateDir: string, domain: string): string =>
  join(stateDir, "watch", `${domain}.pid`);

/**
 * The marker a watcher writes, holding its pid, when its installed CLI changed and it exits stale.
 * @param stateDir State dir.
 * @param domain Domain.
 * @returns Path.
 */
export const stalePath = (stateDir: string, domain: string): string =>
  join(stateDir, "watch", `${domain}.stale`);

/**
 * Record that this watcher is exiting stale, before it reports so, so a watcher that lingers after
 * its notice is not mistaken for a running one. Best effort: a failed write never holds back the
 * stale notice.
 * @param stateDir State dir.
 * @param domain Domain.
 * @param pid This process.
 */
export const markStale = Effect.fn("markStale")(function* (
  stateDir: string,
  domain: string,
  pid: number,
) {
  yield* Effect.tryPromise(async () => {
    await mkdir(join(stateDir, "watch"), { recursive: true });
    await writeFile(stalePath(stateDir, domain), `${pid}\n`);
  }).pipe(Effect.ignore);
});

/**
 * Remove the stale marker, when a watcher launches or takes the lock.
 * @param stateDir State dir.
 * @param domain Domain.
 */
export const clearStale = Effect.fn("clearStale")(function* (stateDir: string, domain: string) {
  yield* Effect.promise(() => rm(stalePath(stateDir, domain), { force: true }));
});

/**
 * The pid a stale marker names, if the domain has one.
 * @param stateDir State dir.
 * @param domain Domain.
 * @returns Pid, or undefined.
 */
export const stalePid = Effect.fn("stalePid")(function* (stateDir: string, domain: string) {
  return yield* Effect.promise(() => readPid(stalePath(stateDir, domain)));
});

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

// A ps that ran past its budget reads as one that could not inspect the pid.
const processCommand = (pid: number) =>
  Effect.gen(function* () {
    const proc = yield* Proc;
    return yield* proc.run(["ps", "-p", String(pid), "-o", "command="], { timeoutMs: 5_000 }).pipe(
      Effect.catchIf(
        (error) => error.timedOut === true,
        (): Effect.Effect<RunOutput> => Effect.succeed({ exitCode: 1, stdout: "", stderr: "" }),
      ),
    );
  });
const isWatcher = (command: string): boolean =>
  command.includes("coordinate") && command.includes("watch");
const isWatcherPid = (pid: number) =>
  processCommand(pid).pipe(
    Effect.map((inspected) => isWatcher(inspected.stdout)),
    Effect.orElseSucceed(() => false),
  );

const readPid = async (path: string): Promise<number | undefined> => {
  const text = await readFile(path, "utf8").catch(() => "");
  const pid = Number(text.trim());
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
};

/**
 * The pid of the live watcher for a domain, if any.
 * @param stateDir State dir.
 * @param domain Domain.
 * @returns Pid, or undefined.
 */
export const watcherAlive = Effect.fn("watcherAlive")(function* (stateDir: string, domain: string) {
  const pid = yield* Effect.promise(() => readPid(lockPath(stateDir, domain)));
  return pid !== undefined && pidAlive(pid) && (yield* isWatcherPid(pid)) ? pid : undefined;
});

/** Read the PID for an ownership change, distinguishing absent from uninspectable. */
export const verifiedWatcherPid = (stateDir: string, domain: string) => {
  const refused = (error: unknown) =>
    new Refused({ message: `cannot verify watcher lock for ${domain}: ${String(error)}` });
  return Effect.gen(function* () {
    const text = yield* Effect.tryPromise({
      try: () =>
        readFile(lockPath(stateDir, domain), "utf8").catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        }),
      catch: refused,
    });
    if (text === undefined) return undefined;
    const pid = Number(text.trim());
    if (!Number.isSafeInteger(pid) || pid <= 0)
      return yield* refused(new Error("invalid watcher lock PID"));
    if (!pidAlive(pid)) return undefined;
    const inspected = yield* processCommand(pid).pipe(
      Effect.mapError((error) => refused(new Error(error.message))),
    );
    if (!pidAlive(pid)) return undefined;
    if (inspected.exitCode !== 0)
      return yield* refused(new Error(`ps could not inspect pid ${pid}`));
    return isWatcher(inspected.stdout) ? pid : undefined;
  });
};

// A lock file with no readable pid is either being written by another process or left by one that
// died mid-write; it is only recoverable once it is older than this.
const OWNERLESS_MS = 5_000;

const ageMs = (path: string): Promise<number | undefined> =>
  stat(path).then(
    (info) => Date.now() - info.mtimeMs,
    () => undefined,
  );

// Create the lock with its pid already inside: write a temp file, then link() it to the lock path,
// which fails with EEXIST when the lock exists, so no reader ever sees an empty lock.
const createLock = async (path: string, pid: number): Promise<boolean> => {
  const temp = `${path}.${pid}.${randomUUID()}.tmp`;
  await writeFile(temp, `${pid}\n`, { flag: "wx" });
  try {
    await link(temp, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return false;
  } finally {
    await rm(temp, { force: true });
  }
};

// A recovery lock older than this belongs to a recoverer that died; it is cleared.
const RECOVERY_STALE_MS = 10_000;

// Remove the lock a caller judged (stale, or its own to release). Judging and removing happen under
// a short mkdir recovery lock, and the pid is re-read inside it, so the lock path is never moved
// aside or left empty while judging, and a lock another holder took since is left alone. A busy
// recovery lock means another recoverer is at work: this call yields and the caller re-checks.
export const replaceStale = async (path: string, judged: number | undefined): Promise<void> => {
  const recovery = `${path}.recover`;
  try {
    await mkdir(recovery);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const age = await ageMs(recovery);
    if (age !== undefined && age >= RECOVERY_STALE_MS)
      await rm(recovery, { recursive: true, force: true });
    return;
  }
  try {
    if ((await readPid(path)) !== judged) return;
    if (judged === undefined) {
      const age = await ageMs(path);
      if (age !== undefined && age < OWNERLESS_MS) return;
    }
    await rm(path, { force: true });
  } finally {
    await rm(recovery, { recursive: true, force: true });
  }
};

/**
 * Take the domain's watcher lock. The lock is created with its pid already written, and a stale
 * one (dead pid, a pid that is not a watcher, or an ownerless file past a short grace) is removed
 * under a short recovery lock that re-reads the pid first, so the lock path is never empty while
 * judging and two watchers can never both acquire it.
 * @param stateDir State dir.
 * @param domain Domain.
 * @param pid This process.
 * @returns `{ ok: true }`, or the pid already holding it (undefined when its owner is not yet readable).
 */
export const acquireLock = Effect.fn("acquireLock")(function* (
  stateDir: string,
  domain: string,
  pid: number,
) {
  const path = lockPath(stateDir, domain);
  yield* Effect.promise(() => mkdir(join(stateDir, "watch"), { recursive: true }));
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (yield* Effect.promise(() => createLock(path, pid))) return { ok: true as const };
    const holder = yield* Effect.promise(() => readPid(path));
    if (holder === undefined) {
      const age = yield* Effect.promise(() => ageMs(path));
      if (age !== undefined && age < OWNERLESS_MS) return { ok: false as const, holder };
    } else if (holder !== pid && pidAlive(holder) && (yield* isWatcherPid(holder)))
      return { ok: false as const, holder };
    yield* Effect.promise(() => replaceStale(path, holder));
  }
  return { ok: false as const, holder: undefined };
});

/**
 * Release the lock if this process holds it. The pid is re-read under the recovery lock, so a lock
 * another watcher took in between is never removed.
 * @param stateDir State dir.
 * @param domain Domain.
 * @param pid This process.
 */
export const releaseLock = Effect.fn("releaseLock")(function* (
  stateDir: string,
  domain: string,
  pid: number,
) {
  const path = lockPath(stateDir, domain);
  yield* Effect.promise(async () => {
    if ((await readPid(path)) !== pid) return;
    await replaceStale(path, pid);
  });
});

/**
 * Release the lock now, synchronously, for a signal handler that exits right after.
 * @param stateDir State dir.
 * @param domain Domain.
 * @param pid This process.
 */
export const releaseLockSync = (stateDir: string, domain: string, pid: number): void => {
  const path = lockPath(stateDir, domain);
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return;
  }
  if (Number(text.trim()) === pid) rmSync(path, { force: true });
};
