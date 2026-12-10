import { afterAll, describe, expect, it } from "@effect/vitest";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { createDocument } from "./backlog-doc.ts";
import { emptyBacklog } from "./backlog-store/ops.ts";
import { resolveConfig } from "./config.ts";
import { withProc, tempDir } from "./fixture.ts";
import { fakeDocCores, memoryDocTransport } from "./herdr-docs-fake.ts";
import { domainLeases, releaseLease, renewWatchedLease, takeLease } from "./lease.ts";
import { FAKE_CORE, fakeProc, ok } from "./proc.ts";
import { herdrStore } from "./state-herdr.ts";
import { stateStore } from "./state.ts";
import { keys, runCommand } from "./state-store.ts";

const made: string[] = [];
afterAll(() => {
  for (const path of made) rmSync(path, { recursive: true, force: true });
});

const T0 = Date.parse("2026-11-23T12:00:00.000Z");

describe("renewWatchedLease", () => {
  it.effect("renews once a minute has passed since the last try, and not before", () =>
    Effect.gen(function* () {
      const state = tempDir();
      made.push(state);
      const config = yield* resolveConfig(
        { state_dir: state, backlog_dir: join(state, "md") },
        "/c",
      );
      const path = join(state, "backlogs", "app.json");
      mkdirSync(join(state, "backlogs"), { recursive: true });
      const lease = { machine: FAKE_CORE, address: "t9", expiry: "2026-11-23T12:03:00.000Z" };
      writeFileSync(path, JSON.stringify({ ...emptyBacklog("app", null), lease }));
      const fake = fakeProc(() => ok("{}"));
      const early = yield* withProc(
        renewWatchedLease(config, "app", "t9", T0 + 59_999, T0),
        fake.layer,
      );
      expect([early, JSON.parse(readFileSync(path, "utf8")).lease, fake.calls.length]).toEqual([
        { at: T0, outcome: "skipped" },
        lease,
        0,
      ]);
      const due = yield* withProc(
        renewWatchedLease(config, "app", "t9", T0 + 60_000, T0),
        fake.layer,
      );
      expect([due, JSON.parse(readFileSync(path, "utf8")).lease]).toEqual([
        { at: T0 + 60_000, outcome: "renewed" },
        { machine: FAKE_CORE, address: "t9", expiry: "2026-11-23T12:04:00.000Z" },
      ]);
    }),
  );

  it.effect("gives up quietly when this core cannot be named, trying again a minute later", () =>
    Effect.gen(function* () {
      const state = tempDir();
      made.push(state);
      const config = yield* resolveConfig(
        { state_dir: state, backlog_dir: join(state, "md") },
        "/c",
      );
      const down = fakeProc(
        () => ({ exitCode: 1, stdout: "", stderr: "herdr-core is not answering" }),
        {
          core: undefined,
        },
      );
      expect(
        yield* withProc(
          renewWatchedLease(config, "app", "t9", T0, Number.NEGATIVE_INFINITY),
          down.layer,
        ),
      ).toEqual({ at: T0, outcome: "failed", message: "herdr-core is not answering" });
    }),
  );

  it.effect("names the holder when another coordinator has the lease", () =>
    Effect.gen(function* () {
      const state = tempDir();
      made.push(state);
      const config = yield* resolveConfig(
        { state_dir: state, backlog_dir: join(state, "md") },
        "/c",
      );
      const path = join(state, "backlogs", "app.json");
      mkdirSync(join(state, "backlogs"), { recursive: true });
      const lease = { machine: FAKE_CORE, address: "t8", expiry: "2026-11-23T12:03:00.000Z" };
      writeFileSync(path, JSON.stringify({ ...emptyBacklog("app", null), lease }));
      expect(
        yield* withProc(
          renewWatchedLease(config, "app", "t9", T0, Number.NEGATIVE_INFINITY),
          fakeProc(() => ok("{}")).layer,
        ),
      ).toEqual({ at: T0, outcome: "lost", holder: { machine: FAKE_CORE, address: "t8" } });
      expect(JSON.parse(readFileSync(path, "utf8")).lease).toEqual(lease);
    }),
  );
});

describe("releaseLease", () => {
  it.effect("removes only the matching coordinator's lease", () =>
    Effect.gen(function* () {
      const state = tempDir();
      made.push(state);
      const config = yield* resolveConfig(
        { state_dir: state, backlog_dir: join(state, "md") },
        "/c",
      );
      const store = stateStore(config.stateDir);
      yield* createDocument(config, "app");
      const holder = { machine: FAKE_CORE, address: "t9" };
      const other = { machine: FAKE_CORE, address: "t8" };
      const ownLease = yield* takeLease(store, "app", holder, T0);

      expect(yield* releaseLease(store, "app", holder)).toEqual(ownLease);
      expect(
        Object.hasOwn(
          JSON.parse(readFileSync(join(state, "backlogs", "app.json"), "utf8")),
          "lease",
        ),
      ).toBe(false);

      const otherLease = yield* takeLease(store, "app", other, T0);
      expect(yield* releaseLease(store, "app", holder)).toEqual(otherLease);
      expect(JSON.parse(readFileSync(join(state, "backlogs", "app.json"), "utf8")).lease).toEqual(
        otherLease,
      );
    }),
  );
});

const noRemote = () => Effect.die(new Error("no archive in this test"));

describe("domainLeases", () => {
  it.effect(
    "lists every domain's lease on the home, naming each coordinator as the reader's machine does",
    () =>
      Effect.gen(function* () {
        // The manager runs on fake-remote; the home is homebase; coordinators run on three machines.
        const cores = fakeDocCores("fake-remote", { homebase: "up" });
        const stateDir = tempDir("coordinate-leases-");
        made.push(stateDir);
        const store = herdrStore({
          home: "homebase",
          prefix: "ct.",
          appendRemote: noRemote,
          readRemote: noRemote,
          transport: memoryDocTransport(cores),
          self: Effect.succeed("fake-remote"),
          stateDir,
        });
        const seed = (domain: string) =>
          runCommand(store, keys.backlog(domain), () =>
            Effect.succeed({
              write: true as const,
              next: emptyBacklog(domain, null),
              value: domain,
            }),
          );
        for (const domain of ["app", "web", "ops", "lab", "docs"]) yield* seed(domain);
        const take = (domain: string, machine: string, address: string, at: number) =>
          takeLease(store, domain, { machine, address }, at);
        yield* take("app", "fake-remote", "t1", T0);
        yield* take("web", "homebase", "t7", T0);
        yield* take("ops", "nigelsheldon", "t4", T0);
        yield* take("lab", "homebase", "t2", T0 - 600_000);
        expect(yield* domainLeases(store, "fake-remote", T0 + 60_000)).toEqual([
          {
            domain: "app",
            lease: { machine: "fake-remote", address: "t1", expiry: "2026-11-23T12:03:00.000Z" },
            live: true,
            coordinator: "t1",
          },
          { domain: "docs", lease: null, live: false, coordinator: null },
          {
            domain: "lab",
            lease: { machine: "homebase", address: "t2", expiry: "2026-11-23T11:53:00.000Z" },
            live: false,
            coordinator: null,
          },
          {
            domain: "ops",
            lease: { machine: "nigelsheldon", address: "t4", expiry: "2026-11-23T12:03:00.000Z" },
            live: true,
            coordinator: "nigelsheldon/t4",
          },
          {
            domain: "web",
            lease: { machine: "homebase", address: "t7", expiry: "2026-11-23T12:03:00.000Z" },
            live: true,
            coordinator: "homebase/t7",
          },
        ]);
      }),
  );
});
