import { beforeAll, describe, expect, it, test } from "@effect/vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { tempDir } from "./fixture.ts";
import {
  hcConnectSubscriber,
  hcConnectTransport,
  subscriptionLine,
  type DocRequest,
  type DocTransport,
} from "./herdr-docs.ts";
import {
  fakeDocCores,
  memoryDocSubscriber,
  memoryDocTransport,
  type FakeDocCores,
} from "./herdr-docs-fake.ts";
import { storeConformance } from "./state-store-conformance.ts";
import { CLAIM_TTL_MS, herdrStore } from "./state-herdr.ts";
import { LEASE_TTL_MS, renewLease, takeLease } from "./lease.ts";
import { keys, type StateKey, type StateStore } from "./state-store.ts";
import { realProc } from "./proc.ts";

const noRemote = () => Effect.die(new Error("this test touches no remote archive"));

/**
 * A herdr-doc store over fake cores, with the home on another machine (fake-remote calling homebase) or on
 * this core.
 */
const fakeStore = (
  options: { remote: boolean } = { remote: true },
): { store: StateStore; cores: FakeDocCores; stateDir: string; sent: DocRequest[] } => {
  const cores = options.remote
    ? fakeDocCores("fake-remote", { homebase: "up" })
    : fakeDocCores("homebase");
  const stateDir = tempDir("coordinate-herdr-store-");
  const sent: DocRequest[] = [];
  const memory = memoryDocTransport(cores);
  const transport: DocTransport = (requests) => {
    sent.push(...requests);
    return memory(requests);
  };
  return {
    cores,
    stateDir,
    sent,
    store: herdrStore({
      home: "homebase",
      prefix: "ct.",
      appendRemote: noRemote,
      readRemote: noRemote,
      transport,
      self: Effect.succeed(cores.self),
      stateDir,
    }),
  };
};

/**
 * A transport that holds the reply to the first claims-document reads until `parties` callers have
 * read, so rival coordinators all read the same claims before any of them writes.
 * @param inner The transport to pass the requests to.
 * @param parties How many first reads to gather.
 * @returns The transport.
 */
const lockstep = (inner: DocTransport, parties = 2): DocTransport => {
  let waiting: Array<() => void> = [];
  let open = false;
  return (requests) => {
    const claimRead = requests.some(
      (request) => request.method === "doc.get" && request.params.name.includes(".k."),
    );
    if (!claimRead || open) return inner(requests);
    // Read first, then hold the reply, so every party's read lands before any party writes.
    return Effect.flatMap(inner(requests), (replies) =>
      Effect.as(
        Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              waiting.push(resolve);
              if (waiting.length < parties) return;
              open = true;
              for (const release of waiting) release();
              waiting = [];
            }),
        ),
        replies,
      ),
    );
  };
};

const put = (store: StateStore, key: StateKey, value: unknown) =>
  Effect.gen(function* () {
    return yield* store.write(key, value, (yield* store.read(key)).version);
  });

storeConformance(
  "herdr-doc (fake core)",
  () =>
    Effect.sync(() => {
      const { store, cores } = fakeStore();
      // A second store over the same cores is another machine writing the same home.
      const other = herdrStore({
        home: "homebase",
        prefix: "ct.",
        appendRemote: noRemote,
        readRemote: noRemote,
        transport: memoryDocTransport(cores),
        self: Effect.succeed("fake-remote"),
        stateDir: tempDir("coordinate-herdr-other-"),
      });
      const coordinatorOn = (self: string, host: string, transport: DocTransport) =>
        herdrStore({
          home: "homebase",
          prefix: "ct.",
          appendRemote: noRemote,
          readRemote: noRemote,
          transport,
          self: Effect.succeed(self),
          host,
          stateDir: tempDir("coordinate-herdr-rival-"),
        });
      return {
        store,
        interfere: (key, value) => put(other, key, value).pipe(Effect.orDie),
        rivals: () => {
          const shared = lockstep(memoryDocTransport(cores));
          return [
            coordinatorOn("fake-remote", "fake-remote", shared),
            coordinatorOn("finbar", "finbar", shared),
          ];
        },
        offline: {
          home: "homebase",
          cut: () => {
            cores.machines.homebase = "down";
          },
        },
      };
    }),
  { offline: true },
);

const claimsOf = (cores: FakeDocCores): Record<string, Record<string, unknown>> =>
  (cores.docs.homebase?.["ct.k.app"]?.value as { claims?: Record<string, Record<string, unknown>> })
    ?.claims ?? {};

describe("herdr-doc capacity claims across machines", () => {
  const coordinator = (cores: FakeDocCores, host: string, clock: { now: number }) =>
    herdrStore({
      home: "homebase",
      prefix: "ct.",
      appendRemote: noRemote,
      readRemote: noRemote,
      transport: memoryDocTransport(cores),
      self: Effect.succeed(host),
      host,
      now: () => clock.now,
      stateDir: tempDir("coordinate-herdr-claim-"),
    });

  it.effect(
    "a claim held from another machine refuses until it expires, then another machine takes it",
    () =>
      Effect.gen(function* () {
        const cores = fakeDocCores("fake-remote", { homebase: "up" });
        const clock = { now: Date.parse("2026-11-23T10:00:00.000Z") };
        const fakeRemote = coordinator(cores, "fake-remote", clock);
        const finbar = coordinator(cores, "finbar", clock);
        yield* fakeRemote.claim("app", "i1");
        clock.now += CLAIM_TTL_MS - 1;
        const busy = yield* Effect.flip(finbar.claim("app", "i1"));
        expect([busy._tag, busy.message]).toEqual([
          "ClaimBusy",
          "queued item is already being retried (pid " +
            process.pid +
            " on fake-remote, until 2026-11-23T10:15:00.000Z)",
        ]);
        clock.now += 1;
        const taken = yield* finbar.claim("app", "i1");
        expect(claimsOf(cores)).toEqual({
          i1: {
            token: taken.token,
            pid: process.pid,
            host: "finbar",
            expires: Date.parse("2026-11-23T10:30:00.000Z"),
          },
        });
      }),
  );

  it.effect("a claim another machine left without an expiry is taken over", () =>
    Effect.gen(function* () {
      const cores = fakeDocCores("fake-remote", { homebase: "up" });
      cores.docs.homebase = {
        "ct.k.app": {
          value: { claims: { i1: { token: "old", pid: 1, host: "fake-remote" } } },
          version: 1,
        },
      };
      const clock = { now: Date.parse("2026-11-23T10:00:00.000Z") };
      const taken = yield* coordinator(cores, "finbar", clock).claim("app", "i1");
      expect(taken.location).toBe("herdr-doc://homebase/ct.k.app#i1");
    }),
  );

  it.effect("the expired claim's first owner does not release the new owner's claim", () =>
    Effect.gen(function* () {
      const cores = fakeDocCores("fake-remote", { homebase: "up" });
      const clock = { now: Date.parse("2026-11-23T10:00:00.000Z") };
      const fakeRemote = coordinator(cores, "fake-remote", clock);
      const finbar = coordinator(cores, "finbar", clock);
      const stale = yield* fakeRemote.claim("app", "i1");
      clock.now += CLAIM_TTL_MS;
      const taken = yield* finbar.claim("app", "i1");
      yield* fakeRemote.release(stale);
      expect(claimsOf(cores).i1?.token).toBe(taken.token);
    }),
  );

  it.effect("lists another machine's claim as held until it expires", () =>
    Effect.gen(function* () {
      const cores = fakeDocCores("fake-remote", { homebase: "up" });
      const clock = { now: Date.parse("2026-11-23T10:00:00.000Z") };
      yield* coordinator(cores, "fake-remote", clock).claim("app", "i1");
      const finbar = coordinator(cores, "finbar", clock);
      clock.now += CLAIM_TTL_MS - 1;
      const before = yield* finbar.heldClaims(["app"]);
      clock.now += 1;
      expect([before, yield* finbar.heldClaims(["app"])]).toEqual([
        ["herdr-doc://homebase/ct.k.app#i1"],
        [],
      ]);
    }),
  );
});

describe("herdr-doc store", () => {
  it.effect(
    "keeps each kind under the prefix: one document per backlog and queue, an index of domains, and ended records in shards",
    () =>
      Effect.gen(function* () {
        const { store, cores } = fakeStore();
        yield* put(store, keys.backlog("app"), { domain: "app" });
        yield* put(store, keys.policy(), { revision: 1 });
        yield* put(store, keys.queue("app"), { entries: [] });
        yield* put(store, keys.ended("s-1"), { session: "s-1" });
        const names = Object.keys(cores.docs.homebase ?? {}).toSorted();
        expect(names.filter((name) => !name.startsWith("ct.ended."))).toEqual([
          "ct.b.app",
          "ct.domains",
          "ct.policy",
          "ct.q.app",
        ]);
        const shards = names.filter((name) => name.startsWith("ct.ended."));
        expect(shards.length).toBe(1);
        expect(cores.docs.homebase?.[shards[0] ?? ""]?.value).toEqual({
          records: { "s-1": { session: "s-1" } },
        });
        expect(cores.docs.homebase?.["ct.domains"]?.value).toEqual({ domains: ["app"] });
      }),
  );

  test("names each document's address on the home in messages", () => {
    const { store } = fakeStore();
    expect([store.location(keys.backlog("app")), store.location(keys.policy())]).toEqual([
      "herdr-doc://homebase/ct.b.app",
      "herdr-doc://homebase/ct.policy",
    ]);
  });

  it.effect("sends on: <home> from another machine and leaves it out on the home itself", () =>
    Effect.gen(function* () {
      const away = fakeStore({ remote: true });
      const home = fakeStore({ remote: false });
      yield* away.store.read(keys.policy());
      yield* home.store.read(keys.policy());
      expect([away.sent, home.sent]).toEqual([
        [{ method: "doc.get", params: { name: "ct.policy", on: "homebase" } }],
        [{ method: "doc.get", params: { name: "ct.policy" } }],
      ]);
    }),
  );

  it.effect("keeps session state and the wiki lint clock in local files", () =>
    Effect.gen(function* () {
      const { store, cores, stateDir } = fakeStore();
      yield* put(store, keys.session("s-1"), { resumes: 1 });
      yield* put(store, keys.lint("app"), { at: "x" });
      expect([
        existsSync(join(stateDir, "sessions", "s-1.json")),
        existsSync(join(stateDir, "wiki-lint", "app.json")),
        Object.keys(cores.docs.homebase ?? {}),
      ]).toEqual([true, true, []]);
    }),
  );

  it.effect("refuses a domain whose document name would pass 32 characters", () =>
    Effect.gen(function* () {
      const { store, sent } = fakeStore();
      const domain = "a-very-long-domain-name-for-docs";
      expect(store.refusal(keys.backlog(domain))).toBe(
        `domain ${domain} cannot be stored in the herdr-doc backend: ct.b.${domain} is 37 characters, over Herdr's 32-character document name limit`,
      );
      expect(store.refusal(keys.backlog("app"))).toBe(undefined);
      const error = yield* Effect.flip(
        store.write(keys.backlog(domain), { domain }, (yield* store.read(keys.policy())).version),
      );
      expect(error._tag).toBe("BacklogError");
      expect(sent.filter((request) => request.method === "doc.set")).toEqual([]);
    }),
  );

  it.effect("reports a document over 1 MiB as a write failure and keeps the old one", () =>
    Effect.gen(function* () {
      const { store } = fakeStore();
      yield* put(store, keys.backlog("app"), { domain: "app" });
      const current = yield* store.read(keys.backlog("app"));
      const error = yield* Effect.flip(
        store.write(keys.backlog("app"), { big: "x".repeat(1024 * 1024) }, current.version),
      );
      expect([error._tag, error.message]).toEqual([
        "BacklogError",
        "herdr-doc://homebase/ct.b.app: document exceeds 1 MiB of JSON",
      ]);
      expect((yield* store.read(keys.backlog("app"))).value).toEqual({ domain: "app" });
    }),
  );

  it.effect(
    "keeps archives in local files on the home and reaches them through the home from elsewhere",
    () =>
      Effect.gen(function* () {
        const home = fakeStore({ remote: false });
        yield* home.store.appendArchive("app", ['{"id":"i1"}']);
        const appended: unknown[] = [];
        const away = herdrStore({
          home: "homebase",
          prefix: "ct.",
          appendRemote: (machine, domain, lines) =>
            Effect.sync(() => void appended.push([machine, domain, lines])),
          readRemote: (machine, domain) => Effect.succeed(`read ${domain} on ${machine}\n`),
          transport: memoryDocTransport(fakeDocCores("fake-remote", { homebase: "up" })),
          self: Effect.succeed("fake-remote"),
          stateDir: tempDir("coordinate-herdr-away-"),
        });
        yield* away.appendArchive("app", ['{"id":"i2"}']);
        expect([
          readFileSync(join(home.stateDir, "backlogs", "app.archive.jsonl"), "utf8"),
          appended,
          yield* home.store.readArchive("app"),
          yield* home.store.readArchive("web"),
          yield* away.readArchive("app"),
        ]).toEqual([
          '{"id":"i1"}\n',
          [["homebase", "app", ['{"id":"i2"}']]],
          '{"id":"i1"}\n',
          undefined,
          "read app on homebase\n",
        ]);
      }),
  );

  it.effect("names the home when it is unreachable", () =>
    Effect.gen(function* () {
      const { store, cores } = fakeStore();
      cores.machines.homebase = "down";
      const error = yield* Effect.flip(store.read(keys.policy()));
      expect([error._tag, error.message]).toEqual([
        "StoreOffline",
        "the state home homebase is unreachable (homebase is unreachable: cannot reach homebase); shared state was not read or written",
      ]);
    }),
  );
});

describe("herdr-doc follow", () => {
  it.effect(
    "on the home, notices a write from another machine to a followed document only, never its own",
    () =>
      Effect.gen(function* () {
        const cores = fakeDocCores("homebase", { "fake-remote": "up" });
        const options = {
          home: "homebase",
          prefix: "ct.",
          appendRemote: noRemote,
          readRemote: noRemote,
          stateDir: tempDir("coordinate-herdr-follow-"),
        };
        const home = herdrStore({
          ...options,
          transport: memoryDocTransport(cores),
          subscribe: memoryDocSubscriber(cores),
          self: Effect.succeed("homebase"),
        });
        const away = herdrStore({
          ...options,
          transport: memoryDocTransport({
            ...cores,
            self: "fake-remote",
            machines: { homebase: "up" },
          }),
          subscribe: memoryDocSubscriber({
            ...cores,
            self: "fake-remote",
            machines: { homebase: "up" },
          }),
          self: Effect.succeed("fake-remote"),
        });
        let notices = 0;
        const followed = yield* (
          home.follow?.([keys.backlog("app"), keys.session("s-1")], () => {
            notices += 1;
          }) ?? Effect.succeed(undefined)
        );
        // The fake delivers events after a zero-delay timer, as herdr-core sends them after the reply.
        const delivered = () =>
          Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 0)));
        yield* put(away, keys.backlog("app"), { domain: "app" });
        yield* put(away, keys.backlog("web"), { domain: "web" });
        yield* put(away, keys.policy(), { revision: 1 });
        yield* delivered();
        yield* put(home, keys.backlog("app"), { domain: "app", by: "home" });
        yield* delivered();
        followed?.close();
        yield* put(away, keys.backlog("app"), { domain: "app", again: true });
        yield* delivered();
        expect([
          notices,
          away.follow === undefined
            ? "no follow"
            : yield* away.follow([keys.backlog("app")], () => {}),
        ]).toEqual([1, undefined]);
      }),
  );

  it.effect(
    "on the home, the watcher's own lease renewals never wake it; another machine's take does",
    () =>
      Effect.gen(function* () {
        const cores = fakeDocCores("homebase", { "fake-remote": "up" });
        const options = {
          home: "homebase",
          prefix: "ct.",
          appendRemote: noRemote,
          readRemote: noRemote,
          stateDir: tempDir("coordinate-herdr-lease-follow-"),
        };
        const home = herdrStore({
          ...options,
          transport: memoryDocTransport(cores),
          subscribe: memoryDocSubscriber(cores),
          self: Effect.succeed("homebase"),
        });
        const fakeRemoteCores = {
          ...cores,
          self: "fake-remote",
          machines: { homebase: "up" as const },
        };
        const away = herdrStore({
          ...options,
          transport: memoryDocTransport(fakeRemoteCores),
          self: Effect.succeed("fake-remote"),
        });
        yield* put(home, keys.backlog("app"), { domain: "app" });
        let notices = 0;
        const followed = yield* (
          home.follow?.([keys.backlog("app")], () => {
            notices += 1;
          }) ?? Effect.succeed(undefined)
        );
        const delivered = () =>
          Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 0)));
        const now = Date.parse("2026-11-23T12:00:00.000Z");
        const here = { machine: "homebase", address: "t3" };
        yield* takeLease(home, "app", here, now);
        yield* renewLease(home, "app", here, now + 60_000);
        yield* renewLease(home, "app", here, now + 120_000);
        yield* delivered();
        const own = notices;
        yield* takeLease(away, "app", { machine: "fake-remote", address: "t1fn" }, now + 600_000);
        yield* delivered();
        followed?.close();
        expect([own, notices]).toEqual([0, 1]);
      }),
  );

  test("reads the subscribe reply, doc events and nothing else from a subscription line", () => {
    expect(
      [
        '{"id":1,"jsonrpc":"2.0","result":{"channel":null,"seq":47417,"terminals":[]}}',
        '{"id":1,"jsonrpc":"2.0","error":{"code":-32601,"data":{"kind":"unknown_method"},"message":"no"}}',
        '{"jsonrpc":"2.0","method":"event","params":{"data":{"name":"cs.b.app","version":2},"seq":47419,"type":"doc"}}',
        '{"jsonrpc":"2.0","method":"heartbeat","params":{"seq":47263}}',
        "not json",
      ].map(subscriptionLine),
    ).toEqual([
      { reply: true },
      { reply: false },
      { changed: "cs.b.app", version: 2 },
      undefined,
      undefined,
    ]);
  });
});

// The opt-in run against this Mac's real core, under a short random prefix per run. Herdr cannot
// remove a document, so teardown nulls every name the run wrote and leaves their tombstones.
const realCore = process.env.COORDINATE_HERDR_DOCS === "1";
if (!realCore)
  console.log("herdr-doc real-core suite skipped: set COORDINATE_HERDR_DOCS=1 to run it");
const prefix = `ct${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}.`;
const written = new Set<string>();
const recording: DocTransport = (requests) => {
  for (const request of requests)
    if (request.method === "doc.set") written.add(request.params.name);
  return hcConnectTransport(realProc(process.env))(requests);
};
if (realCore) {
  // Effect cleanup runs as the finalizer of a beforeAll scope, which closes after the suite.
  beforeAll(() =>
    Effect.addFinalizer(() =>
      Effect.gen(function* () {
        const names = [...written];
        const current = yield* recording(
          names.map((name) => ({ method: "doc.get", params: { name } })),
        );
        yield* hcConnectTransport(realProc(process.env))(
          names.flatMap((name, index) => {
            const reply = current[index];
            if (reply?.ok !== true) return [];
            const { value, version } = reply.result as { value: unknown; version: number };
            return value === null
              ? []
              : [{ method: "doc.set" as const, params: { name, value: null, version } }];
          }),
        );
        console.log(`herdr-doc real-core suite: nulled ${names.length} documents under ${prefix}`);
      }).pipe(Effect.orDie),
    ),
  );
}

describe.runIf(realCore)("herdr-doc real core", () => {
  test("uses a throwaway prefix, never the production one", () => {
    expect([prefix.startsWith("ct"), prefix.length, prefix === "cs."]).toEqual([true, 9, false]);
  });

  it.effect("hears a document set on this core through its own subscription connection", () =>
    Effect.gen(function* () {
      const heard: string[] = [];
      const subscription = hcConnectSubscriber(process.env)([`${prefix}f*`], (name) =>
        heard.push(name),
      );
      try {
        expect(yield* Effect.promise(() => subscription.ready)).toBe(true);
        const name = `${prefix}fa`;
        yield* recording([{ method: "doc.set", params: { name, value: { n: 1 }, version: 0 } }]);
        // Herdr delivers doc events within tens of milliseconds; give it up to five seconds.
        for (let waited = 0; heard.length === 0 && waited < 5_000; waited += 20)
          yield* Effect.promise(() => Bun.sleep(20));
        expect(heard).toEqual([name]);
      } finally {
        subscription.close();
      }
    }),
  );
});

let runIndex = 0;
storeConformance(
  "herdr-doc (real core)",
  () =>
    Effect.sync(() => {
      // Each test gets its own sub-prefix so they cannot see each other's documents.
      runIndex += 1;
      const store = herdrStore({
        home: "local-core",
        prefix: `${prefix}${runIndex.toString(36)}.`,
        appendRemote: noRemote,
        readRemote: noRemote,
        transport: recording,
        self: Effect.succeed("local-core"),
        stateDir: tempDir("coordinate-herdr-real-"),
      });
      const other = herdrStore({
        home: "local-core",
        prefix: `${prefix}${runIndex.toString(36)}.`,
        appendRemote: noRemote,
        readRemote: noRemote,
        transport: recording,
        self: Effect.succeed("local-core"),
        stateDir: tempDir("coordinate-herdr-real-other-"),
      });
      const shared = lockstep(recording);
      const rival = (host: string) =>
        herdrStore({
          home: "local-core",
          prefix: `${prefix}${runIndex.toString(36)}.`,
          appendRemote: noRemote,
          readRemote: noRemote,
          transport: shared,
          self: Effect.succeed("local-core"),
          host,
          stateDir: tempDir("coordinate-herdr-real-rival-"),
        });
      return {
        store,
        interfere: (key, value) => put(other, key, value).pipe(Effect.orDie),
        rivals: () => [rival("sim-a"), rival("sim-b")],
        offline: undefined,
      };
    }),
  { offline: false },
  realCore,
);

describe("coordinator leases across machines", () => {
  it.effect(
    "a coordinator on fake-remote holds the home's lease until it lapses, then loses it to the home",
    () =>
      Effect.gen(function* () {
        const homeCores = fakeDocCores("homebase");
        // fake-remote reaches the same home documents through `on`.
        const fakeRemoteCores: FakeDocCores = {
          ...homeCores,
          self: "fake-remote",
          machines: { homebase: "up" },
        };
        const storeOn = (cores: FakeDocCores) =>
          herdrStore({
            home: "homebase",
            prefix: "ct.",
            appendRemote: noRemote,
            readRemote: noRemote,
            transport: memoryDocTransport(cores),
            self: Effect.succeed(cores.self),
            stateDir: tempDir("coordinate-herdr-lease-"),
          });
        const home = storeOn(homeCores);
        const fakeRemote = storeOn(fakeRemoteCores);
        yield* put(fakeRemote, keys.backlog("app"), { domain: "app" });
        const now = Date.parse("2026-11-23T12:00:00.000Z");
        yield* takeLease(fakeRemote, "app", { machine: "fake-remote", address: "t1fn" }, now);
        const refused = yield* Effect.flip(
          takeLease(home, "app", { machine: "homebase", address: "t3" }, now + LEASE_TTL_MS - 1),
        );
        expect(refused.message).toBe(
          "app already has a coordinator: fake-remote/t1fn holds its lease until 2026-11-23T12:03:00.000Z; go to it, or wait for that lease to expire (3 minutes after its watcher last renewed it)",
        );
        yield* takeLease(home, "app", { machine: "homebase", address: "t3" }, now + LEASE_TTL_MS);
        expect(
          yield* renewLease(
            fakeRemote,
            "app",
            { machine: "fake-remote", address: "t1fn" },
            now + LEASE_TTL_MS,
          ),
        ).toEqual({
          renewed: false,
          lease: { machine: "homebase", address: "t3", expiry: "2026-11-23T12:06:00.000Z" },
        });
        expect(homeCores.docs.homebase?.["ct.b.app"]?.value).toEqual({
          domain: "app",
          lease: { machine: "homebase", address: "t3", expiry: "2026-11-23T12:06:00.000Z" },
        });
      }),
  );
});
