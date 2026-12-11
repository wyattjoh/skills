import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { backlogList } from "./backlog-list.ts";
import { addItem, emptyBacklog } from "./backlog-store/ops.ts";
import type { Backlog } from "./backlog-store/schema.ts";
import { tempDir } from "./fixture.ts";
import { stateStore } from "./state.ts";
import { keys, type StateKey, type StateStore } from "./state-store.ts";

const NOW = Date.parse("2026-11-23T12:00:00.000Z");
const LIVE = "2026-11-23T12:02:00.000Z";
const LAPSED = "2026-11-23T11:59:00.000Z";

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

describe("backlogList", () => {
  it.effect("lists every domain in name order with its lease, composed for this machine", () =>
    Effect.gen(function* () {
      const store = stateStore(tempDir("coordinate-backlog-list-"));
      yield* put(
        store,
        keys.backlog("beta"),
        withItem("beta", { lease: { machine: "finbar", address: "t3", expiry: LIVE } }),
      );
      yield* put(
        store,
        keys.backlog("alpha"),
        withItem("alpha", { lease: { machine: "fake-remote", address: "t1fn", expiry: LIVE } }),
      );
      yield* put(store, keys.backlog("gamma"), withItem("gamma"));
      yield* put(
        store,
        keys.backlog("delta"),
        withItem("delta", { lease: { machine: "finbar", address: "t9", expiry: LAPSED } }),
      );
      expect(
        yield* backlogList(store, {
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
      const store = stateStore(tempDir("coordinate-backlog-list-"));
      yield* put(
        store,
        keys.backlog("alpha"),
        withItem("alpha", { lease: { machine: "fake-remote", address: "t1fn", expiry: LIVE } }),
      );
      expect(
        yield* backlogList(store, {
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
        const store = stateStore(tempDir("coordinate-backlog-list-"));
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
        yield* put(store, keys.backlog("alpha"), alpha);
        yield* put(store, keys.backlog("broken"), { schemaVersion: 1 });
        yield* put(store, keys.ended("s-ended"), {
          session: "s-ended",
          ended_at: "2026-11-20T09:00:00.000Z",
        });
        yield* put(store, keys.ended("s-other"), {
          session: "s-other",
          ended_at: "2026-11-21T09:00:00.000Z",
        });
        expect(
          yield* backlogList(store, {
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
      const store = stateStore(tempDir("coordinate-backlog-list-"));
      yield* put(store, keys.backlog("alpha"), withItem("alpha"));
      yield* put(store, keys.backlog("beta"), withItem("beta"));
      const only = (domain: string) =>
        backlogList(store, { machine: "fake-remote", now: NOW, documents: false, domain });
      expect(yield* only("beta")).toEqual({
        machine: "fake-remote",
        domains: [{ domain: "beta", lease: null }],
      });
      expect(yield* only("nope")).toEqual({ machine: "fake-remote", domains: [] });
    }),
  );
});
