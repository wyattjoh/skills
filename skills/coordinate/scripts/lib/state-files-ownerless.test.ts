import { describe, expect, it } from "@effect/vitest";
import { existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Fiber } from "effect";
import { tempDir } from "./fixture.ts";
import { filesStore, moveOwnerlessAside } from "./state-files.ts";
import { keys } from "./state-store.ts";

const age = (path: string, ms: number): void => {
  const when = new Date(Date.now() - ms);
  utimesSync(path, when, when);
};

const ownerlessLock = (stateDir: string, ms: number): string => {
  const lock = join(stateDir, "backlogs", "app.lock");
  mkdirSync(lock, { recursive: true });
  age(lock, ms);
  return lock;
};

const ownerlessClaim = (stateDir: string, ms: number): string => {
  const claim = join(stateDir, "capacity", "claims", "app-i1.lock");
  mkdirSync(claim, { recursive: true });
  age(claim, ms);
  return claim;
};

const writeOnce = (stateDir: string) => {
  const store = filesStore(stateDir);
  return Effect.flatMap(store.read(keys.backlog("app")), (current) =>
    store.write(keys.backlog("app"), { ok: true }, current.version),
  );
};

describe("files store over an ownerless lock or claim", () => {
  it.live("a write succeeds past an ownerless backlog lock older than the grace period", () =>
    Effect.gen(function* () {
      const stateDir = tempDir("coordinate-ownerless-");
      const lock = ownerlessLock(stateDir, 60_000);
      yield* writeOnce(stateDir);
      expect([
        existsSync(join(stateDir, "backlogs", "app.json")),
        existsSync(lock),
        readdirSync(join(stateDir, "backlogs")).filter((name) => name.includes(".abandoned-"))
          .length,
      ]).toEqual([true, false, 1]);
    }),
  );

  it.live("a fresh ownerless backlog lock is waited on, not taken over", () =>
    Effect.gen(function* () {
      const stateDir = tempDir("coordinate-ownerless-");
      const lock = ownerlessLock(stateDir, 0);
      const writing = yield* Effect.forkChild(writeOnce(stateDir));
      yield* Effect.sleep("300 millis");
      expect([existsSync(lock), existsSync(join(stateDir, "backlogs", "app.json"))]).toEqual([
        true,
        false,
      ]);
      // Once the grace period passes the waiting write recovers the lock and completes.
      age(lock, 60_000);
      yield* Fiber.join(writing);
      expect(existsSync(join(stateDir, "backlogs", "app.json"))).toBe(true);
    }),
  );

  it.live("acquire recovers an ownerless claim past the grace period", () =>
    Effect.gen(function* () {
      const stateDir = tempDir("coordinate-ownerless-");
      const claim = ownerlessClaim(stateDir, 60_000);
      const taken = yield* filesStore(stateDir).claim("app", "i1");
      expect([taken.location, existsSync(join(claim, "owner.json"))]).toEqual([claim, true]);
    }),
  );

  it.live("a fresh ownerless claim stays held and refuses acquire", () =>
    Effect.gen(function* () {
      const stateDir = tempDir("coordinate-ownerless-");
      const claim = ownerlessClaim(stateDir, 0);
      const store = filesStore(stateDir);
      const refused = yield* Effect.flip(store.claim("app", "i1"));
      expect([refused._tag, yield* store.heldClaims(["app"])]).toEqual(["ClaimBusy", [claim]]);
    }),
  );

  it.live("an ownerless claim past the grace period is not counted as held", () =>
    Effect.gen(function* () {
      const stateDir = tempDir("coordinate-ownerless-");
      ownerlessClaim(stateDir, 60_000);
      expect(yield* filesStore(stateDir).heldClaims(["app"])).toEqual([]);
    }),
  );

  it.live("a folder that gained an owner after it was judged ownerless is put back", () =>
    Effect.promise(async () => {
      const stateDir = tempDir("coordinate-ownerless-");
      const lock = ownerlessLock(stateDir, 60_000);
      writeFileSync(join(lock, "owner.json"), '{"pid":1}');
      await moveOwnerlessAside(lock);
      expect([
        readdirSync(join(stateDir, "backlogs")),
        existsSync(join(lock, "owner.json")),
      ]).toEqual([["app.lock"], true]);
    }),
  );

  it.live("a still ownerless folder is moved aside by moveOwnerlessAside", () =>
    Effect.promise(async () => {
      const stateDir = tempDir("coordinate-ownerless-");
      const lock = ownerlessLock(stateDir, 60_000);
      await moveOwnerlessAside(lock);
      expect(
        readdirSync(join(stateDir, "backlogs")).map((name) =>
          name.replace(/-[a-f0-9-]{36}$/, "-<id>"),
        ),
      ).toEqual(["app.lock.abandoned-<id>"]);
    }),
  );
});
