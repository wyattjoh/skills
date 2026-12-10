import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Effect } from "effect";
import type { Config } from "./config.ts";
import { parsePrRef, type PrRef } from "./pr-activity.ts";
import { staleSubscriptionIds } from "./item-staleness.ts";
import {
  batchKey,
  type BatchEntry,
  type PassBatch,
  pollDueAt,
  readGithubBatch,
} from "./pr-batch.ts";

/** The longest a watcher waits for another watcher's batch before it batches for itself. */
export const SHARE_LOCK_WAIT_MS = 5_000;
/** A lock older than this is abandoned: a batch request times out well before. */
const STALE_LOCK_MS = 2 * 60_000;
/** An unreadable lock owner is given this long to finish writing it before the lock is stale. */
const OWNERLESS_MS = 10_000;
/** Cached entries older than this are dropped when the cache is rewritten. */
const KEEP_MS = 10 * 60_000;

type Cached = { at: number; entry: BatchEntry };
type HostCache = { entries: Record<string, Cached>; pauseUntil: number | undefined };

/** Where one host's shared batch lives, under the coordinate state dir. */
const cachePath = (stateDir: string, host: string): string =>
  join(
    stateDir,
    "forge-batches",
    `${createHash("sha256").update(host).digest("hex").slice(0, 32)}.json`,
  );

const hasCode = (error: unknown, code: string): boolean =>
  error instanceof Error && "code" in error && error.code === code;

const readCache = async (path: string): Promise<HostCache | undefined> => {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as Partial<HostCache>;
    if (typeof parsed.entries !== "object" || parsed.entries === null) return undefined;
    const entries: Record<string, Cached> = {};
    for (const [key, cached] of Object.entries(parsed.entries)) {
      const { at, entry } = (cached ?? {}) as Partial<Cached>;
      if (typeof at !== "number" || typeof entry !== "object" || entry === null) continue;
      if (
        entry.kind === "fallback" ||
        (entry.kind === "error" && typeof entry.message === "string")
      )
        entries[key] = { at, entry };
      else if (
        entry.kind === "ok" &&
        typeof entry.fingerprint === "string" &&
        typeof entry.status === "object" &&
        entry.status !== null
      )
        entries[key] = { at, entry };
    }
    return {
      entries,
      pauseUntil: typeof parsed.pauseUntil === "number" ? parsed.pauseUntil : undefined,
    };
  } catch {
    return undefined;
  }
};

const writeCache = async (path: string, cache: HostCache): Promise<void> => {
  await mkdir(join(path, ".."), { recursive: true });
  const partial = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(partial, JSON.stringify(cache));
  await rename(partial, path);
};

/** The cached entries that are younger than the pass interval, when they cover every ref. */
const covering = (
  cache: HostCache | undefined,
  refs: readonly PrRef[],
  now: number,
  passMs: number,
): PassBatch | undefined => {
  if (cache === undefined) return undefined;
  const entries = new Map<string, BatchEntry>();
  for (const ref of refs) {
    const cached = cache.entries[batchKey(ref)];
    if (cached === undefined || now - cached.at < 0 || now - cached.at >= passMs) return undefined;
    entries.set(batchKey(ref), cached.entry);
  }
  return {
    entries,
    pauseUntil:
      cache.pauseUntil !== undefined && cache.pauseUntil > now ? cache.pauseUntil : undefined,
  };
};

type Lock = { path: string; token: string };

const isStale = async (path: string): Promise<boolean> => {
  try {
    const owner = JSON.parse(await readFile(join(path, "owner.json"), "utf8")) as {
      pid?: unknown;
      hostname?: unknown;
    };
    if (owner.hostname === hostname() && typeof owner.pid === "number" && owner.pid > 0) {
      try {
        process.kill(owner.pid, 0);
      } catch (error) {
        if (hasCode(error, "ESRCH")) return true;
      }
    }
  } catch {
    const age = Date.now() - (await stat(path)).mtimeMs;
    return age >= OWNERLESS_MS;
  }
  return Date.now() - (await stat(path)).mtimeMs >= STALE_LOCK_MS;
};

/**
 * Take the host's lock (a directory, as the backlog locks are), waiting at most `waitMs`. A lock
 * whose holder died on this host, or that is old, is moved aside and taken over.
 * @returns The lock, or undefined when it stayed held or the state dir is not usable.
 */
const takeLock = async (path: string, waitMs: number): Promise<Lock | undefined> => {
  try {
    await mkdir(join(path, ".."), { recursive: true });
    const deadline = Date.now() + waitMs;
    while (true) {
      try {
        await mkdir(path, { mode: 0o700 });
        const token = randomUUID();
        const file = await open(join(path, "owner.json"), "wx", 0o600);
        try {
          await file.writeFile(JSON.stringify({ pid: process.pid, hostname: hostname(), token }));
        } finally {
          await file.close();
        }
        return { path, token };
      } catch (error) {
        if (!hasCode(error, "EEXIST")) return undefined;
      }
      try {
        if (await isStale(path)) {
          const aside = `${path}.abandoned-${randomUUID()}`;
          await rename(path, aside);
          await rm(aside, { recursive: true, force: true });
        }
      } catch {
        // Released or taken over meanwhile: look again.
      }
      if (Date.now() >= deadline) return undefined;
      await sleep(Math.min(25, Math.max(1, deadline - Date.now())));
    }
  } catch {
    return undefined;
  }
};

const dropLock = async (lock: Lock): Promise<void> => {
  try {
    const owner = JSON.parse(await readFile(join(lock.path, "owner.json"), "utf8")) as {
      token?: unknown;
    };
    if (owner.token === lock.token) await rm(lock.path, { recursive: true, force: true });
  } catch {
    // Taken over or already gone: it belongs to its new owner.
  }
};

/**
 * Other domains' GitHub PRs on a host that are about to be due, read cheaply from the files
 * backend: their backlog's subscriptions, minus finished PRs and those their watcher will not poll
 * within the next pass interval. A domain whose files cannot be read adds nothing.
 */
const othersDue = async (
  config: Pick<Config, "forges" | "stateDir" | "stateBackend">,
  domain: string,
  host: string,
  now: number,
  passMs: number,
): Promise<PrRef[]> => {
  if (config.stateBackend !== "files") return [];
  const found: PrRef[] = [];
  const names = await readdir(join(config.stateDir, "backlogs")).catch((): string[] => []);
  for (const name of names) {
    if (!name.endsWith(".json") || name.endsWith(".archive.json")) continue;
    const other = name.slice(0, -".json".length);
    if (other === domain) continue;
    try {
      const document = JSON.parse(
        await readFile(join(config.stateDir, "backlogs", name), "utf8"),
      ) as {
        items?: unknown;
        prSubscriptions?: {
          id?: unknown;
          pr?: unknown;
          baseline?: { status?: { state?: unknown } };
        }[];
      };
      const watch = await readFile(join(config.stateDir, "watch", `${other}.json`), "utf8")
        .then(
          (text) =>
            (JSON.parse(text) as { prCursors?: Record<string, Record<string, unknown>> })
              .prCursors ?? {},
        )
        .catch((): Record<string, Record<string, unknown>> => ({}));
      const stale = staleSubscriptionIds(
        document,
        now,
        (forge) => config.forges[forge] === "github",
      );
      for (const { id, pr, baseline } of document.prSubscriptions ?? []) {
        if (typeof id !== "string" || typeof pr !== "string") continue;
        const ref = parsePrRef(pr);
        if (ref === undefined || ref.host !== host || config.forges[host] !== "github") continue;
        const cursor = watch[id];
        const state =
          (cursor?.status as { state?: unknown } | undefined)?.state ?? baseline?.status?.state;
        if ((state === "merged" || state === "closed") && cursor?.error === undefined) continue;
        const due = pollDueAt(
          {
            nextAt: typeof cursor?.nextAt === "number" ? cursor.nextAt : undefined,
            polledAt: typeof cursor?.polledAt === "number" ? cursor.polledAt : undefined,
          },
          typeof id === "string" && stale.has(id),
        );
        if (due > now + passMs) continue;
        found.push(ref);
      }
    } catch {
      // Not readable cheaply: that domain batches for itself.
    }
  }
  return found;
};

/** How one watcher takes part in the machine's shared forge reads. */
export type ShareOptions = {
  /** This watcher's domain. */
  domain: string;
  /** The forge pass interval: how old a shared read may be and still serve a PR. */
  passMs: number;
  /** How long to wait for another watcher's batch; defaults to `SHARE_LOCK_WAIT_MS`. */
  lockWaitMs?: number | undefined;
};

/**
 * One shared read for a forge pass, as `readPassBatch`, but watchers of different domains on this
 * machine share it through a lock-guarded cache under the state dir. Per host: use the cached
 * entries when they are younger than the pass interval and cover every due PR; otherwise take
 * the host's lock, batch the union of the due PRs of this domain and (on the files backend) the
 * other domains, and cache the result with a timestamp. The wait for the lock is short; on any
 * cache or lock failure the watcher batches its own PRs, as without sharing.
 * @param config Config.
 * @param subscriptions This watcher's due subscriptions.
 * @param now Epoch milliseconds.
 * @param share This watcher's part in the sharing.
 * @returns The pass's batch, covering every PR asked for.
 */
export const readSharedPassBatch = Effect.fn("readSharedPassBatch")(function* (
  config: Pick<Config, "forges" | "stateDir" | "stateBackend">,
  subscriptions: readonly { pr: string }[],
  now: number,
  share: ShareOptions,
) {
  const byHost = new Map<string, Map<string, PrRef>>();
  for (const { pr } of subscriptions) {
    const ref = parsePrRef(pr);
    if (ref === undefined || config.forges[ref.host] !== "github") continue;
    const refs = byHost.get(ref.host) ?? new Map<string, PrRef>();
    refs.set(batchKey(ref), ref);
    byHost.set(ref.host, refs);
  }
  const merged: PassBatch = { entries: new Map(), pauseUntil: undefined };
  for (const [host, own] of byHost) {
    const refs = [...own.values()];
    const path = cachePath(config.stateDir, host);
    const use = (part: PassBatch) => {
      for (const ref of refs) {
        const entry = part.entries.get(batchKey(ref));
        if (entry !== undefined) merged.entries.set(batchKey(ref), entry);
      }
      if (part.pauseUntil !== undefined)
        merged.pauseUntil = Math.max(merged.pauseUntil ?? 0, part.pauseUntil);
    };
    const cached = () =>
      Effect.promise(async () => covering(await readCache(path), refs, now, share.passMs));
    const fresh = yield* cached();
    if (fresh !== undefined) {
      use(fresh);
      continue;
    }
    const lock = yield* Effect.promise(() =>
      takeLock(`${path.replace(/\.json$/, "")}.lock`, share.lockWaitMs ?? SHARE_LOCK_WAIT_MS),
    );
    if (lock === undefined) {
      // Another watcher is (or was) batching: use its result when it landed, else read alone.
      const landed = yield* cached();
      use(landed ?? (yield* readGithubBatch(host, refs, now)));
      continue;
    }
    const part = yield* Effect.gen(function* () {
      const landed = yield* cached();
      if (landed !== undefined) return landed;
      const others = yield* Effect.promise(() =>
        othersDue(config, share.domain, host, now, share.passMs).catch((): PrRef[] => []),
      );
      const union = new Map<string, PrRef>(own);
      for (const ref of others) union.set(batchKey(ref), ref);
      const read = yield* readGithubBatch(host, [...union.values()], now);
      yield* Effect.promise(async () => {
        try {
          const previous = (await readCache(path)) ?? { entries: {}, pauseUntil: undefined };
          const entries: Record<string, Cached> = {};
          for (const [key, cachedEntry] of Object.entries(previous.entries))
            if (now - cachedEntry.at >= 0 && now - cachedEntry.at < KEEP_MS)
              entries[key] = cachedEntry;
          for (const [key, entry] of read.entries) entries[key] = { at: now, entry };
          await writeCache(path, {
            entries,
            pauseUntil: Math.max(read.pauseUntil ?? 0, previous.pauseUntil ?? 0) || undefined,
          });
        } catch {
          // The cache only saves requests.
        }
      });
      return read;
    }).pipe(Effect.ensuring(Effect.promise(() => dropLock(lock))));
    use(part);
  }
  return merged;
});
