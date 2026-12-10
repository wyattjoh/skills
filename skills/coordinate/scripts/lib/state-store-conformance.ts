import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { LEASE_TTL_MS, renewLease, takeLease } from "./lease.ts";
import { keys, runCommand, type StateKey, type StateStore } from "./state-store.ts";

/**
 * One backend under test: a fresh, empty store, and a way to change a document behind the store's
 * back, the way a writer on another machine would.
 */
export type ConformanceBackend = {
  store: StateStore;
  /**
   * Overwrite a document directly, bypassing every lock and version check.
   */
  interfere: (key: StateKey, value: unknown) => Effect.Effect<void>;
  /**
   * For a backend with a home that can go away: its name, and a way to make it unreachable.
   */
  offline: { home: string; cut: () => void } | undefined;
  /**
   * Two coordinators over the same shared state, arranged where the backend can so that both read
   * a claim before either writes one.
   */
  rivals: () => [StateStore, StateStore];
};

const withBacklog = (make: () => Effect.Effect<ConformanceBackend>) =>
  Effect.gen(function* () {
    const backend = yield* make();
    const key = keys.backlog("app");
    const first = yield* backend.store.read(key);
    yield* backend.store.write(key, { domain: "app", items: [] }, first.version);
    return backend;
  });

/**
 * The behavior every state backend must share: versioned writes, conflict retry and refusal,
 * enumeration, and the capacity queue's claims. Run it once per backend with a factory that returns
 * a fresh store.
 * @param name Backend name, for the describe block.
 * @param make A fresh backend per test.
 * @param capabilities `offline`: run the offline-refusal cases (the backend has a home).
 * @param enabled Run the suite at all (an opt-in backend skips it).
 */
export const storeConformance = (
  name: string,
  make: () => Effect.Effect<ConformanceBackend>,
  capabilities: { offline: boolean } = { offline: false },
  enabled = true,
) =>
  describe.runIf(enabled)(`${name} store conformance`, () => {
    describe("versioned writes", () => {
      it.effect("a document never written reads as null", () =>
        Effect.gen(function* () {
          const { store } = yield* make();
          expect((yield* store.read(keys.backlog("app"))).value).toBe(null);
        }),
      );

      it.effect("a write returns the version a read then reports, with the value written", () =>
        Effect.gen(function* () {
          const { store } = yield* make();
          const key = keys.policy();
          const first = yield* store.read(key);
          const version = yield* store.write(key, { revision: 1 }, first.version);
          expect(yield* store.read(key)).toEqual({ value: { revision: 1 }, version });
        }),
      );

      it.effect("a write with a stale version conflicts and leaves the document as it was", () =>
        Effect.gen(function* () {
          const { store, interfere } = yield* make();
          const outcomes: unknown[] = [];
          for (const key of [
            keys.queue("app"),
            keys.backlog("app"),
            keys.policy(),
            keys.ended("s-1"),
          ]) {
            const first = yield* store.read(key);
            yield* store.write(key, { n: 1 }, first.version);
            const read = yield* store.read(key);
            yield* interfere(key, { n: 2 });
            const error = yield* Effect.flip(store.write(key, { n: 3 }, read.version));
            outcomes.push([key.kind, error._tag, (yield* store.read(key)).value]);
          }
          expect(outcomes).toEqual([
            ["queue", "StoreConflict", { n: 2 }],
            ["backlog", "StoreConflict", { n: 2 }],
            ["policy", "StoreConflict", { n: 2 }],
            ["ended", "StoreConflict", { n: 2 }],
          ]);
        }),
      );

      it.effect("writing null deletes, and the version from that write recreates it", () =>
        Effect.gen(function* () {
          const { store } = yield* make();
          const key = keys.ended("s-1");
          const first = yield* store.read(key);
          const written = yield* store.write(key, { name: "a" }, first.version);
          const deleted = yield* store.write(key, null, written);
          expect((yield* store.read(key)).value).toBe(null);
          yield* store.write(key, { name: "b" }, deleted);
          expect((yield* store.read(key)).value).toEqual({ name: "b" });
        }),
      );
    });

    describe("batched reads", () => {
      it.effect("reads several documents at once, each as a single read reports it", () =>
        Effect.gen(function* () {
          const { store } = yield* make();
          const put = (key: StateKey, value: unknown) =>
            Effect.gen(function* () {
              return yield* store.write(key, value, (yield* store.read(key)).version);
            });
          yield* put(keys.backlog("app"), { domain: "app" });
          yield* put(keys.ended("s-1"), { session: "s-1" });
          const wanted = [keys.backlog("app"), keys.ended("s-2"), keys.ended("s-1")];
          const single = yield* Effect.all(
            wanted.map((key) => store.read(key)),
            { concurrency: "unbounded" },
          );
          expect(yield* store.readMany(wanted)).toEqual(single);
          expect(single.map((stored) => stored.value)).toEqual([
            { domain: "app" },
            null,
            { session: "s-1" },
          ]);
        }),
      );
    });

    describe("conflict retry and refusal", () => {
      it.effect("a command that loses one race runs again on the fresh document and wins", () =>
        Effect.gen(function* () {
          const { store, interfere } = yield* make();
          const key = keys.backlog("app");
          let runs = 0;
          const value = yield* runCommand(store, key, (current) =>
            Effect.gen(function* () {
              runs += 1;
              if (runs === 1) yield* interfere(key, { count: 10 });
              const count = (current.value as { count: number } | null)?.count ?? 0;
              return { write: true as const, next: { count: count + 1 }, value: count + 1 };
            }),
          );
          expect([runs, value]).toEqual([2, 11]);
          expect((yield* store.read(key)).value).toEqual({ count: 11 });
        }),
      );

      it.effect("a command that loses three races refuses and writes nothing of its own", () =>
        Effect.gen(function* () {
          const { store, interfere } = yield* make();
          const key = keys.backlog("app");
          let runs = 0;
          const error = yield* Effect.flip(
            runCommand(store, key, () =>
              Effect.gen(function* () {
                runs += 1;
                yield* interfere(key, { other: runs });
                return { write: true as const, next: { mine: runs }, value: runs };
              }),
            ),
          );
          expect(runs).toBe(3);
          expect(error._tag).toBe("Refused");
          expect(error.message).toBe(
            `${store.location(key)} kept changing: 3 attempts lost a write race; run the command again`,
          );
          expect((yield* store.read(key)).value).toEqual({ other: 3 });
        }),
      );

      it.effect("a command that writes nothing leaves the version as it was", () =>
        Effect.gen(function* () {
          const { store } = yield* make();
          const key = keys.session("s-1");
          const first = yield* store.read(key);
          const version = yield* store.write(key, { resumes: 1 }, first.version);
          const value = yield* runCommand(store, key, () =>
            Effect.succeed({ write: false as const, value: "kept" }),
          );
          expect(value).toBe("kept");
          expect((yield* store.read(key)).version).toBe(version);
        }),
      );
    });

    describe("enumeration", () => {
      it.effect("lists the domains and ended sessions present, never a deleted one", () =>
        Effect.gen(function* () {
          const { store } = yield* make();
          const put = (key: StateKey, value: unknown) =>
            Effect.gen(function* () {
              return yield* store.write(key, value, (yield* store.read(key)).version);
            });
          yield* put(keys.backlog("zeta"), { domain: "zeta" });
          yield* put(keys.backlog("alpha"), { domain: "alpha" });
          yield* put(keys.backlog("gone"), { domain: "gone" });
          yield* put(keys.backlog("gone"), null);
          yield* put(keys.ended("s-2"), { session: "s-2" });
          yield* put(keys.ended("s-1"), { session: "s-1" });
          expect([
            [...(yield* store.list("backlog"))].toSorted(),
            [...(yield* store.list("ended"))].toSorted(),
          ]).toEqual([
            ["alpha", "zeta"],
            ["s-1", "s-2"],
          ]);
        }),
      );
    });

    describe("capacity queue claims", () => {
      it.effect("a held slot refuses a second claim until it is released", () =>
        Effect.gen(function* () {
          const { store } = yield* make();
          const claim = yield* store.claim("app", "i1");
          const busy = yield* Effect.flip(store.claim("app", "i1"));
          expect(busy._tag).toBe("ClaimBusy");
          const other = yield* store.claim("app", "i2");
          yield* store.release(claim);
          yield* store.release(other);
          yield* store.release(yield* store.claim("app", "i1"));
        }),
      );

      it.effect("lists the claims still held, and none once they are released", () =>
        Effect.gen(function* () {
          const { store } = yield* make();
          const claim = yield* store.claim("app", "i1");
          const held = yield* store.heldClaims(["app"]);
          yield* store.release(claim);
          expect([held, yield* store.heldClaims(["app"])]).toEqual([[claim.location], []]);
        }),
      );

      it.effect("a version-checked queue entry survives a concurrent enqueue", () =>
        Effect.gen(function* () {
          const { store, interfere } = yield* make();
          const key = keys.queue("app");
          let runs = 0;
          yield* runCommand(store, key, (current) =>
            Effect.gen(function* () {
              runs += 1;
              if (runs === 1) yield* interfere(key, { entries: ["i1"] });
              const entries = (current.value as { entries: string[] } | null)?.entries ?? [];
              return {
                write: true as const,
                next: { entries: [...entries, "i2"] },
                value: undefined,
              };
            }),
          );
          expect((yield* store.read(key)).value).toEqual({ entries: ["i1", "i2"] });
        }),
      );
    });

    describe("capacity claim race", () => {
      it.effect("two coordinators claiming the same queue slot at once never both succeed", () =>
        Effect.gen(function* () {
          const { rivals, store } = yield* make();
          const [first, second] = rivals();
          const outcomes = yield* Effect.all(
            [first, second].map((coordinator) =>
              coordinator.claim("app", "i1").pipe(
                Effect.map((claim) => ({ won: true as const, claim })),
                Effect.catchTag("ClaimBusy", () => Effect.succeed({ won: false as const })),
              ),
            ),
            { concurrency: "unbounded" },
          );
          expect(outcomes.map((outcome) => outcome.won).toSorted()).toEqual([false, true]);
          const winner = outcomes.findIndex((outcome) => outcome.won);
          const held = outcomes[winner];
          if (held?.won) yield* [first, second][winner]!.release(held.claim);
          yield* store.release(yield* store.claim("app", "i1"));
        }),
      );
    });

    describe("coordinator leases", () => {
      const NOW = Date.parse("2026-11-23T12:00:00.000Z");
      const here = { machine: "finbar", address: "t1" };
      const fakeRemote = { machine: "fake-remote", address: "t7" };

      it.effect(
        "take writes the holder and an expiry three minutes out, keeping the document",
        () =>
          Effect.gen(function* () {
            const { store } = yield* withBacklog(make);
            const lease = yield* takeLease(store, "app", here, NOW);
            expect(lease).toEqual({
              machine: "finbar",
              address: "t1",
              expiry: "2026-11-23T12:03:00.000Z",
            });
            expect((yield* store.read(keys.backlog("app"))).value).toEqual({
              domain: "app",
              items: [],
              lease: { machine: "finbar", address: "t1", expiry: "2026-11-23T12:03:00.000Z" },
            });
          }),
      );

      it.effect(
        "a live lease of another holder refuses a take, naming its machine and terminal",
        () =>
          Effect.gen(function* () {
            const { store } = yield* withBacklog(make);
            yield* takeLease(store, "app", fakeRemote, NOW);
            const refused = yield* Effect.all(
              [here, { machine: "finbar", address: "t7" }, { machine: "other", address: "t7" }].map(
                (holder) => Effect.flip(takeLease(store, "app", holder, NOW + LEASE_TTL_MS - 1)),
              ),
              { concurrency: "unbounded" },
            );
            expect(refused.map((error) => [error._tag, error.message])).toEqual(
              Array.from({ length: 3 }, () => [
                "Refused",
                "app already has a coordinator: fake-remote/t7 holds its lease until 2026-11-23T12:03:00.000Z; go to it, or wait for that lease to expire (3 minutes after its watcher last renewed it)",
              ]),
            );
            expect(
              ((yield* store.read(keys.backlog("app"))).value as { lease: unknown }).lease,
            ).toEqual({
              machine: "fake-remote",
              address: "t7",
              expiry: "2026-11-23T12:03:00.000Z",
            });
          }),
      );

      it.effect("the holder takes its own lease again, moving the expiry", () =>
        Effect.gen(function* () {
          const { store } = yield* withBacklog(make);
          yield* takeLease(store, "app", here, NOW);
          expect(yield* takeLease(store, "app", here, NOW + 30_000)).toEqual({
            machine: "finbar",
            address: "t1",
            expiry: "2026-11-23T12:03:30.000Z",
          });
        }),
      );

      it.effect("a lease not renewed for three minutes lets another holder take it", () =>
        Effect.gen(function* () {
          const { store } = yield* withBacklog(make);
          yield* takeLease(store, "app", fakeRemote, NOW);
          expect(yield* takeLease(store, "app", here, NOW + LEASE_TTL_MS)).toEqual({
            machine: "finbar",
            address: "t1",
            expiry: "2026-11-23T12:06:00.000Z",
          });
        }),
      );

      it.effect("renew moves the holder's expiry and leaves another holder's lease alone", () =>
        Effect.gen(function* () {
          const { store } = yield* withBacklog(make);
          yield* takeLease(store, "app", here, NOW);
          const renewed = yield* renewLease(store, "app", here, NOW + 60_000);
          const refused = yield* renewLease(store, "app", fakeRemote, NOW + 60_000);
          expect([renewed, refused]).toEqual([
            {
              renewed: true,
              lease: { machine: "finbar", address: "t1", expiry: "2026-11-23T12:04:00.000Z" },
            },
            {
              renewed: false,
              lease: { machine: "finbar", address: "t1", expiry: "2026-11-23T12:04:00.000Z" },
            },
          ]);
        }),
      );

      it.effect("a take may replace the exact lease its caller found abandoned, and no other", () =>
        Effect.gen(function* () {
          const { store } = yield* withBacklog(make);
          yield* takeLease(store, "app", { machine: "finbar", address: "t3" }, NOW);
          const found = {
            machine: "finbar",
            address: "t3",
            expiry: "2026-11-23T12:03:00.000Z",
          };
          const stale = { ...found, expiry: "2026-11-23T12:02:00.000Z" };
          const refused = yield* Effect.flip(takeLease(store, "app", here, NOW + 1, stale));
          expect(refused.message).toBe(
            "app already has a coordinator: finbar/t3 holds its lease until 2026-11-23T12:03:00.000Z; go to it, or wait for that lease to expire (3 minutes after its watcher last renewed it)",
          );
          expect(yield* takeLease(store, "app", here, NOW + 1, found)).toEqual({
            machine: "finbar",
            address: "t1",
            expiry: "2026-11-23T12:03:00.001Z",
          });
        }),
      );

      it.effect("renew takes no lease the document lacks, so only a start can create one", () =>
        Effect.gen(function* () {
          const { store } = yield* withBacklog(make);
          const before = yield* store.read(keys.backlog("app"));
          expect(yield* renewLease(store, "app", here, NOW)).toEqual({
            renewed: false,
            lease: undefined,
          });
          expect(yield* store.read(keys.backlog("app"))).toEqual(before);
        }),
      );

      it.effect("renew never takes back a lease another holder took after it expired", () =>
        Effect.gen(function* () {
          const { store } = yield* withBacklog(make);
          yield* takeLease(store, "app", here, NOW);
          yield* takeLease(store, "app", fakeRemote, NOW + LEASE_TTL_MS);
          expect(yield* renewLease(store, "app", here, NOW + LEASE_TTL_MS + 1)).toEqual({
            renewed: false,
            lease: { machine: "fake-remote", address: "t7", expiry: "2026-11-23T12:06:00.000Z" },
          });
        }),
      );

      it.effect("a lease another machine wrote behind this store's back refuses a take", () =>
        Effect.gen(function* () {
          const { store, interfere } = yield* withBacklog(make);
          const key = keys.backlog("app");
          yield* interfere(key, {
            domain: "app",
            items: [],
            lease: { machine: "fake-remote", address: "t7", expiry: "2026-11-23T12:03:00.000Z" },
          });
          const error = yield* Effect.flip(takeLease(store, "app", here, NOW));
          expect([error._tag, error.message]).toEqual([
            "Refused",
            "app already has a coordinator: fake-remote/t7 holds its lease until 2026-11-23T12:03:00.000Z; go to it, or wait for that lease to expire (3 minutes after its watcher last renewed it)",
          ]);
        }),
      );
    });

    describe.runIf(capabilities.offline)("offline refusal", () => {
      it.effect("reads, writes, listing and commands fail naming the unreachable home", () =>
        Effect.gen(function* () {
          const { store, offline } = yield* make();
          if (offline === undefined) throw new Error("the backend has no home to cut off");
          const key = keys.backlog("app");
          const before = yield* store.read(key);
          offline.cut();
          const errors = [
            yield* Effect.flip(store.read(key)),
            yield* Effect.flip(store.write(key, { domain: "app" }, before.version)),
            yield* Effect.flip(store.list("backlog")),
            yield* Effect.flip(store.readMany([key])),
            yield* Effect.flip(
              runCommand(store, key, () =>
                Effect.succeed({ write: true as const, next: { n: 1 }, value: undefined }),
              ),
            ),
          ];
          expect(
            errors.map((error) => [error._tag, "home" in error ? error.home : undefined]),
          ).toEqual(Array.from({ length: 5 }, () => ["StoreOffline", offline.home]));
        }),
      );
    });
  });
