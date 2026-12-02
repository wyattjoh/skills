import { readFileSync, rmSync } from "node:fs";
import { mkdir, open, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { Refused } from "./fleet.ts";

/**
 * The watcher's pid file for a domain.
 * @param stateDir State dir.
 * @param domain Domain.
 * @returns Path.
 */
export const lockPath = (stateDir: string, domain: string): string =>
  join(stateDir, "watch", `${domain}.pid`);

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

const processCommand = (pid: number) =>
  Bun.spawnSync(["ps", "-p", String(pid), "-o", "command="], {
    env: { ...process.env },
    stdout: "pipe",
    stderr: "ignore",
    timeout: 5_000,
  });
const isWatcher = (command: string): boolean =>
  command.includes("coordinate") && command.includes("watch");
const isWatcherPid = (pid: number): boolean => isWatcher(processCommand(pid).stdout.toString());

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
  return pid !== undefined && pidAlive(pid) && isWatcherPid(pid) ? pid : undefined;
});

/** Read the PID for an ownership change, distinguishing absent from uninspectable. */
export const verifiedWatcherPid = (stateDir: string, domain: string) =>
  Effect.tryPromise({
    try: async () => {
      const text = await readFile(lockPath(stateDir, domain), "utf8").catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        },
      );
      if (text === undefined) return undefined;
      const pid = Number(text.trim());
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("invalid watcher lock PID");
      if (!pidAlive(pid)) return undefined;
      const inspected = processCommand(pid);
      if (!pidAlive(pid)) return undefined;
      if (inspected.exitCode !== 0) throw new Error(`ps could not inspect pid ${pid}`);
      return isWatcher(inspected.stdout.toString()) ? pid : undefined;
    },
    catch: (error) =>
      new Refused({ message: `cannot verify watcher lock for ${domain}: ${String(error)}` }),
  });

/**
 * Take the domain's watcher lock with O_EXCL. A stale file (dead pid, or a pid that is not a watcher) is
 * replaced once.
 * @param stateDir State dir.
 * @param domain Domain.
 * @param pid This process.
 * @returns `{ ok: true }`, or the pid already holding it.
 */
export const acquireLock = Effect.fn("acquireLock")(function* (
  stateDir: string,
  domain: string,
  pid: number,
) {
  const path = lockPath(stateDir, domain);
  return yield* Effect.promise(async () => {
    await mkdir(join(stateDir, "watch"), { recursive: true });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const handle = await open(path, "wx");
        await handle.writeFile(`${pid}\n`);
        await handle.close();
        return { ok: true as const };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const holder = await readPid(path);
        if (holder !== undefined && holder !== pid && pidAlive(holder) && isWatcherPid(holder))
          return { ok: false as const, holder };
        await rm(path, { force: true });
      }
    }
    return { ok: false as const, holder: undefined };
  });
});

/**
 * Release the lock if this process holds it.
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
    if ((await readPid(path)) === pid) await rm(path, { force: true });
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
