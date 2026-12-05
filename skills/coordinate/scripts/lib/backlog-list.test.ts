import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { backlogList, type DocumentedDomain } from "./backlog-list.ts";
import { addItem, emptyBacklog, updateItem } from "./backlog-store/ops.ts";
import type { Backlog } from "./backlog-store/schema.ts";
import { tempDir } from "./fixture.ts";
import { fakeDocCores, memoryDocTransport, type FakeDocCores } from "./herdr-docs-fake.ts";
import { herdrStore } from "./state-herdr.ts";
import { keys, type StateKey, type StateStore } from "./state-store.ts";

const noRemote = () => Effect.die(new Error("this test touches no remote archive"));
const NOW = Date.parse("2026-11-23T12:00:00.000Z");
const LIVE = "2026-11-23T12:02:00.000Z";
const LAPSED = "2026-11-23T11:59:00.000Z";

/**
 * One machine's store over the shared fake cores, the home being homebase.
 */
const machine = (cores: FakeDocCores, self: string): StateStore =>
  herdrStore({
    home: "homebase",
    prefix: "ct.",
    appendRemote: noRemote,
    readRemote: noRemote,
    transport: memoryDocTransport({ ...cores, self }),
    self: Effect.succeed(self),
    stateDir: tempDir("coordinate-backlog-list-"),
  });

const put = (store: StateStore, key: StateKey, value: unknown) =>
  Effect.gen(function* () {
    return yield* store.write(key, value, (yield* store.read(key)).version);
  });

const withItem = (domain: string, patch: Partial<Backlog> = {}): Backlog => {
  const added = addItem(emptyBacklog(domain, null), {
    title: "first",
    now: "2026-11-23T10:00:00.000Z",
  });
  if (!added.ok) throw new Error(added.reason);
  return { ...added.backlog, ...patch };
};

// Every domain one machine lists, with documents.
const listed = (store: StateStore, self: string) =>
  Effect.gen(function* () {
    return (yield* backlogList(store, {
      machine: self,
      now: NOW,
      documents: true,
      domain: undefined,
    })).domains;
  });

describe("backlogList", () => {
  it.effect("lists every domain in name order with its lease, composed for this machine", () =>
    Effect.gen(function* () {
      const cores = fakeDocCores("fake-remote", { homebase: "up" });
      const fakeRemote = machine(cores, "fake-remote");
      yield* put(
        fakeRemote,
        keys.backlog("beta"),
        withItem("beta", { lease: { machine: "finbar", address: "t3", expiry: LIVE } }),
      );
      yield* put(
        fakeRemote,
        keys.backlog("alpha"),
        withItem("alpha", { lease: { machine: "fake-remote", address: "t1fn", expiry: LIVE } }),
      );
      yield* put(fakeRemote, keys.backlog("gamma"), withItem("gamma"));
      yield* put(
        fakeRemote,
        keys.backlog("delta"),
        withItem("delta", { lease: { machine: "finbar", address: "t9", expiry: LAPSED } }),
      );
      expect(
        yield* backlogList(fakeRemote, {
          machine: "fake-remote",
          now: NOW,
          documents: false,
          domain: undefined,
        }),
      ).toEqual({
        machine: "fake-remote",
        domains: [
          {
            domain: "alpha",
            lease: {
              machine: "fake-remote",
              address: "t1fn",
              expiry: LIVE,
              live: true,
              terminal: "t1fn",
            },
          },
          {
            domain: "beta",
            lease: {
              machine: "finbar",
              address: "t3",
              expiry: LIVE,
              live: true,
              terminal: "finbar/t3",
            },
          },
          {
            domain: "delta",
            lease: {
              machine: "finbar",
              address: "t9",
              expiry: LAPSED,
              live: false,
              terminal: "finbar/t9",
            },
          },
          { domain: "gamma", lease: null },
        ],
      });
    }),
  );

  it.effect("names no terminal when this core's name is unknown", () =>
    Effect.gen(function* () {
      const cores = fakeDocCores("fake-remote", { homebase: "up" });
      const fakeRemote = machine(cores, "fake-remote");
      yield* put(
        fakeRemote,
        keys.backlog("alpha"),
        withItem("alpha", { lease: { machine: "fake-remote", address: "t1fn", expiry: LIVE } }),
      );
      expect(
        yield* backlogList(fakeRemote, {
          machine: undefined,
          now: NOW,
          documents: false,
          domain: undefined,
        }),
      ).toEqual({
        machine: null,
        domains: [
          {
            domain: "alpha",
            lease: {
              machine: "fake-remote",
              address: "t1fn",
              expiry: LIVE,
              live: true,
              terminal: null,
            },
          },
        ],
      });
    }),
  );

  it.effect(
    "with documents, gives each stored backlog and the ended records its delegate refs name",
    () =>
      Effect.gen(function* () {
        const cores = fakeDocCores("fake-remote", { homebase: "up" });
        const fakeRemote = machine(cores, "fake-remote");
        const delegated = withItem("alpha");
        const alpha: Backlog = {
          ...delegated,
          items: delegated.items.map((item) => ({
            ...item,
            status: "delegated",
            delegates: [
              {
                name: "a",
                session: "s-ended",
                branch: null,
                worktree: null,
                brief: "/b",
                report: "/r",
              },
              {
                name: "b",
                session: "s-live",
                branch: null,
                worktree: null,
                brief: "/b",
                report: "/r",
              },
            ],
          })),
        };
        yield* put(fakeRemote, keys.backlog("alpha"), alpha);
        yield* put(fakeRemote, keys.backlog("broken"), { schemaVersion: 1 });
        yield* put(fakeRemote, keys.ended("s-ended"), {
          session: "s-ended",
          ended_at: "2026-11-20T09:00:00.000Z",
        });
        yield* put(fakeRemote, keys.ended("s-other"), {
          session: "s-other",
          ended_at: "2026-11-21T09:00:00.000Z",
        });
        expect(
          yield* backlogList(fakeRemote, {
            machine: "fake-remote",
            now: NOW,
            documents: true,
            domain: undefined,
          }),
        ).toEqual({
          machine: "fake-remote",
          domains: [
            {
              domain: "alpha",
              lease: null,
              document: alpha,
              unreadable: null,
              ended: { "s-ended": "2026-11-20T09:00:00.000Z" },
            },
            {
              domain: "broken",
              lease: null,
              document: { schemaVersion: 1 },
              unreadable: null,
              ended: {},
            },
          ],
        });
      }),
  );

  it.effect("lists only the domain asked for, and none for a domain with no backlog", () =>
    Effect.gen(function* () {
      const cores = fakeDocCores("fake-remote", { homebase: "up" });
      const fakeRemote = machine(cores, "fake-remote");
      yield* put(fakeRemote, keys.backlog("alpha"), withItem("alpha"));
      yield* put(fakeRemote, keys.backlog("beta"), withItem("beta"));
      const only = (domain: string) =>
        backlogList(fakeRemote, { machine: "fake-remote", now: NOW, documents: false, domain });
      expect(yield* only("beta")).toEqual({
        machine: "fake-remote",
        domains: [{ domain: "beta", lease: null }],
      });
      expect(yield* only("nope")).toEqual({ machine: "fake-remote", domains: [] });
    }),
  );

  it.effect(
    "off the home and on it, two machines list the same domains, and an answer given on one shows on the other",
    () =>
      Effect.gen(function* () {
        const cores = fakeDocCores("fake-remote", { homebase: "up" });
        const fakeRemote = machine(cores, "fake-remote");
        const home = machine(cores, "homebase");
        const asked = withItem("alpha");
        const alpha: Backlog = {
          ...asked,
          items: asked.items.map((item) => ({
            ...item,
            status: "waiting-user",
            ask: {
              question: "Which?",
              context: null,
              options: ["a", "b"],
              rec: "a",
              recReason: "short",
              discuss: null,
            },
          })),
        };
        yield* put(home, keys.backlog("alpha"), alpha);
        yield* put(home, keys.backlog("beta"), withItem("beta"));
        const names = (store: StateStore, self: string) =>
          Effect.gen(function* () {
            return (yield* listed(store, self)).map((row) => row.domain);
          });
        expect(yield* names(fakeRemote, "fake-remote")).toEqual(["alpha", "beta"]);
        expect(yield* names(home, "homebase")).toEqual(["alpha", "beta"]);
        const answered = updateItem(alpha, {
          id: "i1",
          status: undefined,
          outcome: undefined,
          decided: [],
          touch: [],
          untouch: [],
          due: undefined,
          ask: undefined,
          context: undefined,
          options: [],
          rec: undefined,
          why: undefined,
          answer: "a",
          now: "2026-11-23T11:00:00.000Z",
        });
        if (!answered.ok) throw new Error(answered.reason);
        yield* put(fakeRemote, keys.backlog("alpha"), answered.backlog);
        const seen = ((yield* listed(home, "homebase"))[0] as DocumentedDomain).document as Backlog;
        expect(seen.items[0]?.answered.map((entry) => [entry.question, entry.answer])).toEqual([
          ["Which?", "a"],
        ]);
      }),
  );
});
