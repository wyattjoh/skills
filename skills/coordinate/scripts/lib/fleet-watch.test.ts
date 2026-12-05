import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { tempDir, withProc, failureIn } from "./fixture.ts";
import {
  fleetEvents,
  fleetSummary,
  foldStatus,
  joinFleet,
  parseFleet,
  readFleet,
  readLeaseFleet,
  unattendedAnswerEvents,
} from "./fleet-watch.ts";
import { HerdrError } from "./herdr.ts";
import { fakeDocCores, memoryDocTransport } from "./herdr-docs-fake.ts";
import { emptyBacklog } from "./backlog-store/ops.ts";
import { takeLease } from "./lease.ts";
import { fakeProc, ok } from "./proc.ts";
import { herdrStore } from "./state-herdr.ts";
import { keys, runCommand } from "./state-store.ts";

const snapshot = (entries: Array<[string, string]>) => new Map(entries);

describe("foldStatus", () => {
  it("folds idle and done into settled and a missing status into unknown", () => {
    expect([
      foldStatus("idle"),
      foldStatus("done"),
      foldStatus("blocked"),
      foldStatus(undefined),
    ]).toEqual(["settled", "settled", "blocked", "unknown"]);
  });
});

describe("parseFleet", () => {
  it.effect("reads machines and terminals and skips excluded addresses", () =>
    Effect.gen(function* () {
      const text = JSON.stringify({
        machines: [{ name: "fake-remote", state: "connected" }],
        terminals: [
          { address: "t1", status: "idle" },
          { address: "t2", status: "working" },
          { address: "t3" },
          { address: "me", status: "working" },
        ],
      });
      const fleet = yield* parseFleet(text, new Set(["me"]));
      expect([...fleet]).toEqual([
        ["m:fake-remote", "connected"],
        ["t:t1", "settled"],
        ["t:t2", "working"],
        ["t:t3", "unknown"],
      ]);
    }),
  );
});

describe("fleetEvents", () => {
  const context = { domains: new Map<string, string>(), machine: "mac" };

  it("reports settling, other changes, arrival and departure as events, and stays silent on working", () => {
    const previous = snapshot([
      ["t:a", "working"],
      ["t:b", "settled"],
      ["t:c", "working"],
      ["t:gone", "settled"],
      ["m:fake-remote", "connected"],
    ]);
    const current = snapshot([
      ["t:a", "settled"],
      ["t:b", "working"],
      ["t:c", "blocked"],
      ["t:fake-remote/t4", "working"],
      ["m:fake-remote", "disconnected"],
    ]);
    const domains = new Map([
      ["a", "app"],
      ["c", "ops"],
      ["gone", "web"],
    ]);
    expect(fleetEvents(previous, current, { domains, machine: "mac" })).toEqual([
      {
        kind: "fleet-settled",
        attrs: { source: "terminal", address: "a", domain: "app", machine: "mac", from: "working" },
        fields: {},
        text: "read its last message and delta; relay a new ask or result, or report stranded work",
      },
      {
        kind: "fleet-state",
        attrs: {
          source: "terminal",
          address: "c",
          domain: "ops",
          machine: "mac",
          from: "working",
          to: "blocked",
        },
        fields: {},
        text: "relay its question, options and recommendation, and leave the answer to the user",
      },
      {
        kind: "fleet-arrived",
        attrs: {
          source: "terminal",
          address: "fake-remote/t4",
          machine: "fake-remote",
          state: "working",
        },
        fields: {},
        text: "verify it with hc get (domain, tab, harness) before trusting it",
      },
      {
        kind: "fleet-state",
        attrs: { source: "machine", machine: "fake-remote", from: "connected", to: "disconnected" },
        fields: {},
        text: "its coordinators may read as departed until it reconnects; rediscover the fleet",
      },
      {
        kind: "fleet-departed",
        attrs: { source: "terminal", address: "gone", domain: "web", machine: "mac" },
        fields: {},
        text: "hc get says why; an arrival with the same domain and tab is a harness handoff, otherwise report it",
      },
    ]);
  });

  it("names a lease's domain, holder and machine, and a new holder as a state change", () => {
    const previous = snapshot([
      ["l:app", "t1"],
      ["l:web", "homebase/t7"],
    ]);
    const current = snapshot([
      ["l:app", "t2"],
      ["l:ops", "nigelsheldon/t4"],
    ]);
    expect(
      fleetEvents(previous, current, context).map((event) => [event.kind, event.attrs]),
    ).toEqual([
      [
        "fleet-state",
        { source: "lease", domain: "app", address: "t2", machine: "mac", from: "t1", to: "t2" },
      ],
      [
        "fleet-arrived",
        { source: "lease", domain: "ops", address: "nigelsheldon/t4", machine: "nigelsheldon" },
      ],
      [
        "fleet-departed",
        { source: "lease", domain: "web", address: "homebase/t7", machine: "homebase" },
      ],
    ]);
  });

  it("produces nothing for an unchanged fleet", () => {
    const fleet = snapshot([["t:a", "settled"]]);
    expect(fleetEvents(fleet, fleet, context)).toEqual([]);
  });
});

describe("unattendedAnswerEvents", () => {
  it("reports answered items once per domain when no coordinator is live", () => {
    const events = unattendedAnswerEvents(
      new Map([
        [
          "app",
          [
            { id: "i2", status: "answered" },
            { id: "i1", status: "answered" },
          ],
        ],
        ["ops", [{ id: "i3", status: "answered" }]],
        ["web", [{ id: "i4", status: "open" }]],
      ]),
      new Set(["ops"]),
    );
    expect(events).toEqual([
      {
        kind: "fleet-unattended",
        attrs: { source: "domain", domain: "app", items: "i1,i2" },
        fields: {},
        text: "answered items have no live coordinator; report them",
      },
    ]);
  });
});

describe("joinFleet", () => {
  it("adds only leases for coordinators this core does not list, never the excluded one", () => {
    const labelled = snapshot([["t:t3", "settled"]]);
    const leases = snapshot([
      ["l:manager", "t9"],
      ["l:app", "t3"],
      ["l:ops", "nigelsheldon/t4"],
    ]);
    expect([...joinFleet(labelled, leases, new Set(["t9"]))]).toEqual([
      ["t:t3", "settled"],
      ["l:ops", "nigelsheldon/t4"],
    ]);
  });
});

describe("fleetSummary", () => {
  it("lists terminals with their domain, leases and machines", () => {
    const fleet = snapshot([
      ["m:fake-remote", "connected"],
      ["t:t3", "settled"],
      ["t:t5", "working"],
      ["l:ops", "nigelsheldon/t4"],
    ]);
    expect(fleetSummary(fleet, new Map([["t3", "app"]]))).toEqual([
      "machine fake-remote [connected]",
      "app t3 [settled]",
      "? t5 [working]",
      "ops nigelsheldon/t4 [lease]",
    ]);
    expect(fleetSummary(undefined, new Map())).toEqual([]);
  });
});

describe("readFleet", () => {
  it.effect("asks hc for coordinators only", () =>
    Effect.gen(function* () {
      const fake = fakeProc(() =>
        ok(JSON.stringify({ terminals: [{ address: "t1", status: "done" }] })),
      );
      const fleet = yield* withProc(readFleet(new Set()), fake.layer);
      expect([...fleet]).toEqual([["t:t1", "settled"]]);
      expect(fake.calls.map((call) => call.argv)).toEqual([
        ["hc", "ls", "--json", "--label", "fleet.role=coordinator"],
      ]);
    }),
  );

  it.effect("fails with HerdrError on unreadable output", () =>
    Effect.gen(function* () {
      const fake = fakeProc(() => ok("not json"));
      const failure = yield* failureIn(readFleet(new Set()), fake.layer);
      expect(failure instanceof HerdrError).toBe(true);
    }),
  );
});

const T0 = Date.parse("2026-11-23T12:00:00.000Z");

const noRemote = () => Effect.die(new Error("no archive in this test"));

describe("readLeaseFleet", () => {
  it.effect(
    "names every live coordinator by domain, on any machine, as the manager's machine does",
    () =>
      Effect.gen(function* () {
        const cores = fakeDocCores("fake-remote", { homebase: "up" });
        const store = herdrStore({
          home: "homebase",
          prefix: "ct.",
          appendRemote: noRemote,
          readRemote: noRemote,
          transport: memoryDocTransport(cores),
          self: Effect.succeed("fake-remote"),
          stateDir: tempDir("coordinate-fleet-leases-"),
        });
        const leased = (domain: string, machine: string | undefined, address: string, at = T0) =>
          Effect.gen(function* () {
            yield* runCommand(store, keys.backlog(domain), () =>
              Effect.succeed({
                write: true as const,
                next: emptyBacklog(domain, null),
                value: domain,
              }),
            );
            if (machine !== undefined) yield* takeLease(store, domain, { machine, address }, at);
          });
        yield* leased("app", "fake-remote", "t1");
        yield* leased("ops", "nigelsheldon", "t4");
        yield* leased("web", "homebase", "t7");
        yield* leased("lab", "homebase", "t2", T0 - 600_000);
        yield* leased("docs", undefined, "");
        const fleet = yield* readLeaseFleet(store, "fake-remote", T0);
        expect([...fleet]).toEqual([
          ["l:app", "t1"],
          ["l:ops", "nigelsheldon/t4"],
          ["l:web", "homebase/t7"],
        ]);
      }),
  );
});
