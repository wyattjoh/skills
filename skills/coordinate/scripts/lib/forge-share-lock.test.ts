import { describe, expect, it } from "@effect/vitest";
import { existsSync, mkdirSync, readdirSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { resolveConfig } from "./config.ts";
import { tempDir } from "./fixture.ts";
import { discardJudgedLock, readSharedPassBatch } from "./forge-share.ts";
import { fakeProc, ok } from "./proc.ts";

const NOW = Date.parse("2025-01-02T03:04:05Z");
const pr = "github.com/o/r#1";

const heldLock = (dir: string, pid: number, token: string, ageMs: number): string => {
  const held = join(dir, "held.lock");
  mkdirSync(held, { recursive: true });
  writeFileSync(join(held, "owner.json"), JSON.stringify({ pid, hostname: hostname(), token }));
  const when = new Date(Date.now() - ageMs);
  utimesSync(held, when, when);
  return held;
};

// Seed the cache once so the lock path is known, then plant a lock at it.
const withPlantedLock = (pid: number, token: string, ageMs: number) =>
  Effect.gen(function* () {
    const state = tempDir("coordinate-forge-lock-");
    const config = yield* resolveConfig(
      { state_dir: state, forges: { "github.com": "github" } },
      "/c",
    );
    const calls: string[][] = [];
    const fake = fakeProc((argv) => {
      calls.push([...argv]);
      return ok(JSON.stringify({ data: {} }));
    });
    const share = { domain: "a", passMs: 60_000, lockWaitMs: 300 };
    yield* readSharedPassBatch(config, [{ pr }], NOW, share).pipe(Effect.provide(fake.layer));
    const dir = join(state, "forge-batches");
    const [name] = readdirSync(dir).filter((entry) => entry.endsWith(".json"));
    const lock = join(dir, name!.replace(/\.json$/, ".lock"));
    const held = heldLock(dir, pid, token, ageMs);
    // Move the planted lock to the real lock name.
    renameSync(held, lock);
    const before = calls.length;
    yield* readSharedPassBatch(config, [{ pr }], NOW + 120_000, share).pipe(
      Effect.provide(fake.layer),
    );
    return { lock, readsAfter: calls.length - before };
  });

describe("forge-share batch lock", () => {
  it.live("a live same-host holder older than the stale age keeps the lock", () =>
    Effect.gen(function* () {
      const { lock, readsAfter } = yield* withPlantedLock(process.pid, "live", 10 * 60_000);
      // The waiter read for itself (one request) and left the lock where it was.
      expect([existsSync(lock), readsAfter]).toEqual([true, 1]);
    }),
  );

  it.live("a dead holder's lock is still recovered", () =>
    Effect.gen(function* () {
      const { lock } = yield* withPlantedLock(2_000_000_000, "dead", 0);
      expect(existsSync(lock)).toBe(false);
    }),
  );

  it.live("a moved-aside lock with another token is restored, not discarded", () =>
    Effect.gen(function* () {
      const dir = tempDir("coordinate-forge-lock-");
      const held = heldLock(dir, process.pid, "new-holder", 0);
      const discarded = yield* Effect.promise(() => discardJudgedLock(held, "judged-stale"));
      expect([discarded, existsSync(join(held, "owner.json"))]).toEqual([false, true]);
      expect(readdirSync(dir)).toEqual(["held.lock"]);
    }),
  );

  it.live("a live lock that cannot be put back is left aside, not deleted", () =>
    Effect.gen(function* () {
      const dir = tempDir("coordinate-forge-lock-");
      const held = heldLock(dir, process.pid, "live-holder", 0);
      // A third watcher takes the path while the live lock is aside, so the put-back finds it taken.
      const rival = async () => {
        mkdirSync(join(held, "taken"), { recursive: true });
      };
      const discarded = yield* Effect.promise(() => discardJudgedLock(held, "judged-stale", rival));
      const aside = readdirSync(dir).filter((name) => name.startsWith("held.lock.abandoned-"));
      expect([
        discarded,
        aside.length,
        existsSync(join(dir, aside[0] ?? "", "owner.json")),
      ]).toEqual([false, 1, true]);
    }),
  );

  it.live("a moved-aside lock with the judged token is discarded", () =>
    Effect.gen(function* () {
      const dir = tempDir("coordinate-forge-lock-");
      const held = heldLock(dir, 2_000_000_000, "judged-stale", 0);
      const discarded = yield* Effect.promise(() => discardJudgedLock(held, "judged-stale"));
      expect([discarded, readdirSync(dir)]).toEqual([true, []]);
    }),
  );
});
