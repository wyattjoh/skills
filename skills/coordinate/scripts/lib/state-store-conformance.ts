import { describe, expect, test } from "vitest";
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
  interfere: (key: StateKey, value: unknown) => Promise<void>;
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

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);
const fail = <A, E>(effect: Effect.Effect<A, E>): Promise<E> =>
  Effect.runPromise(Effect.flip(effect));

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
  make: () => Promise<ConformanceBackend>,
  capabilities: { offline: boolean } = { offline: false },
  enabled = true,
) =>
  describe.runIf(enabled)(`${name} store conformance`, () => {
    describe("versioned writes", () => {
      test("a document never written reads as null", async () => {
        const { store } = await make();
        expect((await run(store.read(keys.backlog("app")))).value).toBe(null);
      });

      test("a write returns the version a read then reports, with the value written", async () => {
        const { store } = await make();
        const key = keys.policy();
        const first = await run(store.read(key));
        const version = await run(store.write(key, { revision: 1 }, first.version));
        expect(await run(store.read(key))).toEqual({ value: { revision: 1 }, version });
      });

      test("a write with a stale version conflicts and leaves the document as it was", async () => {
        const { store, interfere } = await make();
        const outcomes: unknown[] = [];
        for (const key of [
          keys.queue("app"),
          keys.backlog("app"),
          keys.policy(),
          keys.ended("s-1"),
        ]) {
          const first = await run(store.read(key));
          await run(store.write(key, { n: 1 }, first.version));
          const read = await run(store.read(key));
          await interfere(key, { n: 2 });
          const error = await fail(store.write(key, { n: 3 }, read.version));
          outcomes.push([key.kind, error._tag, (await run(store.read(key))).value]);
        }
        expect(outcomes).toEqual([
          ["queue", "StoreConflict", { n: 2 }],
          ["backlog", "StoreConflict", { n: 2 }],
          ["policy", "StoreConflict", { n: 2 }],
          ["ended", "StoreConflict", { n: 2 }],
        ]);
      });

      test("writing null deletes, and the version from that write recreates it", async () => {
        const { store } = await make();
        const key = keys.ended("s-1");
        const first = await run(store.read(key));
        const written = await run(store.write(key, { name: "a" }, first.version));
        const deleted = await run(store.write(key, null, written));
        expect((await run(store.read(key))).value).toBe(null);
        await run(store.write(key, { name: "b" }, deleted));
        expect((await run(store.read(key))).value).toEqual({ name: "b" });
      });
    });

    describe("batched reads", () => {
      test("reads several documents at once, each as a single read reports it", async () => {
        const { store } = await make();
        const put = async (key: StateKey, value: unknown) =>
          run(store.write(key, value, (await run(store.read(key))).version));
        await put(keys.backlog("app"), { domain: "app" });
        await put(keys.ended("s-1"), { session: "s-1" });
        const wanted = [keys.backlog("app"), keys.ended("s-2"), keys.ended("s-1")];
        const single = await Promise.all(wanted.map((key) => run(store.read(key))));
        expect(await run(store.readMany(wanted))).toEqual(single);
        expect(single.map((stored) => stored.value)).toEqual([
          { domain: "app" },
          null,
          { session: "s-1" },
        ]);
      });
    });

    describe("conflict retry and refusal", () => {
      test("a command that loses one race runs again on the fresh document and wins", async () => {
        const { store, interfere } = await make();
        const key = keys.backlog("app");
        let runs = 0;
        const value = await run(
          runCommand(store, key, (current) =>
            Effect.promise(async () => {
              runs += 1;
              if (runs === 1) await interfere(key, { count: 10 });
              const count = (current.value as { count: number } | null)?.count ?? 0;
              return { write: true as const, next: { count: count + 1 }, value: count + 1 };
            }),
          ),
        );
        expect([runs, value]).toEqual([2, 11]);
        expect((await run(store.read(key))).value).toEqual({ count: 11 });
      });

      test("a command that loses three races refuses and writes nothing of its own", async () => {
        const { store, interfere } = await make();
        const key = keys.backlog("app");
        let runs = 0;
        const error = await fail(
          runCommand(store, key, () =>
            Effect.promise(async () => {
              runs += 1;
              await interfere(key, { other: runs });
              return { write: true as const, next: { mine: runs }, value: runs };
            }),
          ),
        );
        expect(runs).toBe(3);
        expect(error._tag).toBe("Refused");
        expect(error.message).toBe(
          `${store.location(key)} kept changing: 3 attempts lost a write race; run the command again`,
        );
        expect((await run(store.read(key))).value).toEqual({ other: 3 });
      });

      test("a command that writes nothing leaves the version as it was", async () => {
        const { store } = await make();
        const key = keys.session("s-1");
        const first = await run(store.read(key));
        const version = await run(store.write(key, { resumes: 1 }, first.version));
        const value = await run(
          runCommand(store, key, () => Effect.succeed({ write: false as const, value: "kept" })),
        );
        expect(value).toBe("kept");
        expect((await run(store.read(key))).version).toBe(version);
      });
    });

    describe("enumeration", () => {
      test("lists the domains and ended sessions present, never a deleted one", async () => {
        const { store } = await make();
        const put = async (key: StateKey, value: unknown) =>
          run(store.write(key, value, (await run(store.read(key))).version));
        await put(keys.backlog("zeta"), { domain: "zeta" });
        await put(keys.backlog("alpha"), { domain: "alpha" });
        await put(keys.backlog("gone"), { domain: "gone" });
        await put(keys.backlog("gone"), null);
        await put(keys.ended("s-2"), { session: "s-2" });
        await put(keys.ended("s-1"), { session: "s-1" });
        expect([
          [...(await run(store.list("backlog")))].toSorted(),
          [...(await run(store.list("ended")))].toSorted(),
        ]).toEqual([
          ["alpha", "zeta"],
          ["s-1", "s-2"],
        ]);
      });
    });

    describe("capacity queue claims", () => {
      test("a held slot refuses a second claim until it is released", async () => {
        const { store } = await make();
        const claim = await run(store.claim("app", "i1"));
        const busy = await fail(store.claim("app", "i1"));
        expect(busy._tag).toBe("ClaimBusy");
        const other = await run(store.claim("app", "i2"));
        await run(store.release(claim));
        await run(store.release(other));
        await run(store.release(await run(store.claim("app", "i1"))));
      });

      test("lists the claims still held, and none once they are released", async () => {
        const { store } = await make();
        const claim = await run(store.claim("app", "i1"));
        const held = await run(store.heldClaims(["app"]));
        await run(store.release(claim));
        expect([held, await run(store.heldClaims(["app"]))]).toEqual([[claim.location], []]);
      });

      test("a version-checked queue entry survives a concurrent enqueue", async () => {
        const { store, interfere } = await make();
        const key = keys.queue("app");
        let runs = 0;
        await run(
          runCommand(store, key, (current) =>
            Effect.promise(async () => {
              runs += 1;
              if (runs === 1) await interfere(key, { entries: ["i1"] });
              const entries = (current.value as { entries: string[] } | null)?.entries ?? [];
              return {
                write: true as const,
                next: { entries: [...entries, "i2"] },
                value: undefined,
              };
            }),
          ),
        );
        expect((await run(store.read(key))).value).toEqual({ entries: ["i1", "i2"] });
      });
    });

    describe("capacity claim race", () => {
      test("two coordinators claiming the same queue slot at once never both succeed", async () => {
        const { rivals, store } = await make();
        const [first, second] = rivals();
        const outcomes = await Promise.all(
          [first, second].map((coordinator) =>
            run(
              coordinator.claim("app", "i1").pipe(
                Effect.map((claim) => ({ won: true as const, claim })),
                Effect.catchTag("ClaimBusy", () => Effect.succeed({ won: false as const })),
              ),
            ),
          ),
        );
        expect(outcomes.map((outcome) => outcome.won).toSorted()).toEqual([false, true]);
        const winner = outcomes.findIndex((outcome) => outcome.won);
        const held = outcomes[winner];
        if (held?.won) await run([first, second][winner]!.release(held.claim));
        await run(store.release(await run(store.claim("app", "i1"))));
      });
    });

    describe("coordinator leases", () => {
      const NOW = Date.parse("2026-11-23T12:00:00.000Z");
      const here = { machine: "finbar", address: "t1" };
      const fakeRemote = { machine: "fake-remote", address: "t7" };
      const withBacklog = async () => {
        const backend = await make();
        const key = keys.backlog("app");
        const first = await run(backend.store.read(key));
        await run(backend.store.write(key, { domain: "app", items: [] }, first.version));
        return backend;
      };

      test("take writes the holder and an expiry three minutes out, keeping the document", async () => {
        const { store } = await withBacklog();
        const lease = await run(takeLease(store, "app", here, NOW));
        expect(lease).toEqual({
          machine: "finbar",
          address: "t1",
          expiry: "2026-11-23T12:03:00.000Z",
        });
        expect((await run(store.read(keys.backlog("app")))).value).toEqual({
          domain: "app",
          items: [],
          lease: { machine: "finbar", address: "t1", expiry: "2026-11-23T12:03:00.000Z" },
        });
      });

      test("a live lease of another holder refuses a take, naming its machine and terminal", async () => {
        const { store } = await withBacklog();
        await run(takeLease(store, "app", fakeRemote, NOW));
        const refused = await Promise.all(
          [here, { machine: "finbar", address: "t7" }, { machine: "other", address: "t7" }].map(
            (holder) => fail(takeLease(store, "app", holder, NOW + LEASE_TTL_MS - 1)),
          ),
        );
        expect(refused.map((error) => [error._tag, error.message])).toEqual(
          Array.from({ length: 3 }, () => [
            "Refused",
            "app already has a coordinator: fake-remote/t7 holds its lease until 2026-11-23T12:03:00.000Z; go to it, or wait for that lease to expire (3 minutes after its watcher last renewed it)",
          ]),
        );
        expect(
          ((await run(store.read(keys.backlog("app")))).value as { lease: unknown }).lease,
        ).toEqual({
          machine: "fake-remote",
          address: "t7",
          expiry: "2026-11-23T12:03:00.000Z",
        });
      });

      test("the holder takes its own lease again, moving the expiry", async () => {
        const { store } = await withBacklog();
        await run(takeLease(store, "app", here, NOW));
        expect(await run(takeLease(store, "app", here, NOW + 30_000))).toEqual({
          machine: "finbar",
          address: "t1",
          expiry: "2026-11-23T12:03:30.000Z",
        });
      });

      test("a lease not renewed for three minutes lets another holder take it", async () => {
        const { store } = await withBacklog();
        await run(takeLease(store, "app", fakeRemote, NOW));
        expect(await run(takeLease(store, "app", here, NOW + LEASE_TTL_MS))).toEqual({
          machine: "finbar",
          address: "t1",
          expiry: "2026-11-23T12:06:00.000Z",
        });
      });

      test("renew moves the holder's expiry and leaves another holder's lease alone", async () => {
        const { store } = await withBacklog();
        await run(takeLease(store, "app", here, NOW));
        const renewed = await run(renewLease(store, "app", here, NOW + 60_000));
        const refused = await run(renewLease(store, "app", fakeRemote, NOW + 60_000));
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
      });

      test("a take may replace the exact lease its caller found abandoned, and no other", async () => {
        const { store } = await withBacklog();
        await run(takeLease(store, "app", { machine: "finbar", address: "t3" }, NOW));
        const found = {
          machine: "finbar",
          address: "t3",
          expiry: "2026-11-23T12:03:00.000Z",
        };
        const stale = { ...found, expiry: "2026-11-23T12:02:00.000Z" };
        const refused = await fail(takeLease(store, "app", here, NOW + 1, stale));
        expect(refused.message).toBe(
          "app already has a coordinator: finbar/t3 holds its lease until 2026-11-23T12:03:00.000Z; go to it, or wait for that lease to expire (3 minutes after its watcher last renewed it)",
        );
        expect(await run(takeLease(store, "app", here, NOW + 1, found))).toEqual({
          machine: "finbar",
          address: "t1",
          expiry: "2026-11-23T12:03:00.001Z",
        });
      });

      test("renew takes no lease the document lacks, so only a start can create one", async () => {
        const { store } = await withBacklog();
        const before = await run(store.read(keys.backlog("app")));
        expect(await run(renewLease(store, "app", here, NOW))).toEqual({
          renewed: false,
          lease: undefined,
        });
        expect(await run(store.read(keys.backlog("app")))).toEqual(before);
      });

      test("renew never takes back a lease another holder took after it expired", async () => {
        const { store } = await withBacklog();
        await run(takeLease(store, "app", here, NOW));
        await run(takeLease(store, "app", fakeRemote, NOW + LEASE_TTL_MS));
        expect(await run(renewLease(store, "app", here, NOW + LEASE_TTL_MS + 1))).toEqual({
          renewed: false,
          lease: { machine: "fake-remote", address: "t7", expiry: "2026-11-23T12:06:00.000Z" },
        });
      });

      test("a lease another machine wrote behind this store's back refuses a take", async () => {
        const { store, interfere } = await withBacklog();
        const key = keys.backlog("app");
        await interfere(key, {
          domain: "app",
          items: [],
          lease: { machine: "fake-remote", address: "t7", expiry: "2026-11-23T12:03:00.000Z" },
        });
        const error = await fail(takeLease(store, "app", here, NOW));
        expect([error._tag, error.message]).toEqual([
          "Refused",
          "app already has a coordinator: fake-remote/t7 holds its lease until 2026-11-23T12:03:00.000Z; go to it, or wait for that lease to expire (3 minutes after its watcher last renewed it)",
        ]);
      });
    });

    describe.runIf(capabilities.offline)("offline refusal", () => {
      test("reads, writes, listing and commands fail naming the unreachable home", async () => {
        const { store, offline } = await make();
        if (offline === undefined) throw new Error("the backend has no home to cut off");
        const key = keys.backlog("app");
        const before = await run(store.read(key));
        offline.cut();
        const errors = [
          await fail(store.read(key)),
          await fail(store.write(key, { domain: "app" }, before.version)),
          await fail(store.list("backlog")),
          await fail(store.readMany([key])),
          await fail(
            runCommand(store, key, () =>
              Effect.succeed({ write: true as const, next: { n: 1 }, value: undefined }),
            ),
          ),
        ];
        expect(
          errors.map((error) => [error._tag, "home" in error ? error.home : undefined]),
        ).toEqual(Array.from({ length: 5 }, () => ["StoreOffline", offline.home]));
      });
    });
  });
