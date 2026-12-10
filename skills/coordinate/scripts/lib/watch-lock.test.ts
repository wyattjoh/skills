import { describe, expect, it } from "@effect/vitest";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { tempDir } from "./fixture.ts";
import { fakeProc, ok } from "./proc.ts";
import { acquireLock, lockPath, releaseLock, replaceStale } from "./watch-lock.ts";

const watcherProc = fakeProc(() => ok("bun coordinate.ts watch"));
const acquire = (state: string, pid: number) =>
  acquireLock(state, "app", pid).pipe(Effect.provide(watcherProc.layer));

const seed = (state: string, text: string, ageMs = 0): void => {
  mkdirSync(join(state, "watch"), { recursive: true });
  writeFileSync(lockPath(state, "app"), text);
  const when = new Date(Date.now() - ageMs);
  utimesSync(lockPath(state, "app"), when, when);
};

describe("watcher lock atomicity", () => {
  it.live("leaves an empty lock another process is writing alone", () =>
    Effect.gen(function* () {
      const state = tempDir();
      seed(state, "");
      expect(yield* acquire(state, process.pid)).toEqual({ ok: false, holder: undefined });
      expect(readFileSync(lockPath(state, "app"), "utf8")).toBe("");
    }),
  );

  it.live("recovers an empty lock once it is past the grace period", () =>
    Effect.gen(function* () {
      const state = tempDir();
      seed(state, "", 60_000);
      expect(yield* acquire(state, process.pid)).toEqual({ ok: true });
      expect(readFileSync(lockPath(state, "app"), "utf8")).toBe(`${process.pid}\n`);
    }),
  );

  it.live("yields exactly one success for two acquirers of one stale lock", () =>
    Effect.gen(function* () {
      const state = tempDir();
      seed(state, "999999\n");
      // Both pids must be live: a dead second pid makes the first acquirer judge the second's
      // freshly taken lock stale and replace it, which is correct behavior, not a race.
      const pids = [process.pid, process.ppid];
      const results = yield* Effect.all(
        pids.map((pid) => acquire(state, pid)),
        { concurrency: "unbounded" },
      );
      expect(results.filter((result) => result.ok).length).toBe(1);
      const winner = results.findIndex((result) => result.ok);
      expect(readFileSync(lockPath(state, "app"), "utf8")).toBe(`${pids[winner]}\n`);
    }),
  );

  it.live("leaves the lock alone while another recoverer holds the recovery lock", () =>
    Effect.gen(function* () {
      const state = tempDir();
      seed(state, "999999\n");
      mkdirSync(`${lockPath(state, "app")}.recover`);
      yield* Effect.promise(() => replaceStale(lockPath(state, "app"), 999999));
      expect(readFileSync(lockPath(state, "app"), "utf8")).toBe("999999\n");
    }),
  );

  it.live("leaves a lock another holder took after it was judged stale", () =>
    Effect.gen(function* () {
      const state = tempDir();
      seed(state, `${process.pid}\n`);
      yield* Effect.promise(() => replaceStale(lockPath(state, "app"), 999999));
      expect(readFileSync(lockPath(state, "app"), "utf8")).toBe(`${process.pid}\n`);
      expect(existsSync(`${lockPath(state, "app")}.recover`)).toBe(false);
    }),
  );

  it.live("never removes a lock holding another pid on release", () =>
    Effect.gen(function* () {
      const state = tempDir();
      seed(state, "4242\n");
      yield* releaseLock(state, "app", process.pid);
      expect(readFileSync(lockPath(state, "app"), "utf8")).toBe("4242\n");
    }),
  );

  it.live("removes its own lock on release", () =>
    Effect.gen(function* () {
      const state = tempDir();
      seed(state, `${process.pid}\n`);
      yield* releaseLock(state, "app", process.pid);
      expect(existsSync(lockPath(state, "app"))).toBe(false);
    }),
  );
});
