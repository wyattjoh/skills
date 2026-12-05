import { afterAll, describe, expect, it } from "@effect/vitest";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { createDocument, itemAdd, itemUpdate } from "./backlog-doc.ts";
import type { ItemUpdate } from "./backlog-store/ops.ts";
import { type Config, resolveConfig } from "./config.ts";
import { tempDir, withProc } from "./fixture.ts";
import type { DocSubscriber } from "./herdr-docs.ts";
import {
  fakeDocCores,
  memoryDocSubscriber,
  memoryDocTransport,
  type FakeDocCores,
} from "./herdr-docs-fake.ts";
import { fakeProc, ok, type RunOutput } from "./proc.ts";
import { registerStateStore } from "./state.ts";
import { herdrStore } from "./state-herdr.ts";
import { watch } from "./watch.ts";

const made: string[] = [];
const unregister: Array<() => void> = [];
afterAll(() => {
  for (const undo of unregister) undo();
  for (const path of made) rmSync(path, { recursive: true, force: true });
});

const NOW = "2026-11-10T09:00:00.000Z";
const noRemote = () => Effect.die(new Error("this test touches no remote archive"));
const eventText = (line: string): string => line.replace(/ id="e[0-9a-z]+"/u, "");
const ownerGone = "owner gone: t1 no longer runs; nothing will read these events";
const answeredB =
  '<event kind="answered" item="i1"><title>Fix login</title><answer>Re "Which login provider?": B</answer></event>';

const update = (id: string, change: Partial<ItemUpdate>): ItemUpdate & { json: boolean } => ({
  id,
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
  answer: undefined,
  now: NOW,
  json: false,
  ...change,
});

/**
 * A machine on the herdr-doc backend: its own state dir, registered with a store over the shared
 * fake cores that answers as `self`.
 */
const machine = (self: string, cores: FakeDocCores, subscribe?: DocSubscriber) =>
  Effect.gen(function* () {
    const state = tempDir(`coordinate-watch-${self}-`);
    made.push(state);
    const config: Config = yield* resolveConfig(
      { state_dir: state, backlog_dir: join(state, "md") },
      "/c",
    );
    // Each machine's core answers as itself over the same documents.
    const view: FakeDocCores = {
      self,
      docs: cores.docs,
      machines: Object.fromEntries(
        [cores.self, ...Object.keys(cores.machines)]
          .filter((name) => name !== self)
          .map((name) => [name, "up" as const]),
      ),
      contended: cores.contended,
      races: cores.races,
      interject: cores.interject,
    };
    const store = herdrStore({
      home: "homebase",
      prefix: "ct.",
      appendRemote: noRemote,
      readRemote: noRemote,
      transport: memoryDocTransport(view),
      self: Effect.succeed(self),
      stateDir: state,
      subscribe: subscribe ?? memoryDocSubscriber(view),
    });
    unregister.push(registerStateStore(state, store));
    return { config, view };
  });

/**
 * Two machines sharing the home homebase's documents: the watcher on `watcherOn`, and fake-remote or
 * homebase writing out of band. The domain has one item waiting on an answer.
 */
const twoMachines = (watcherOn: "homebase" | "fake-remote", subscribe?: DocSubscriber) =>
  Effect.gen(function* () {
    const cores = fakeDocCores("homebase", { "fake-remote": "up" });
    const writerOn = watcherOn === "homebase" ? "fake-remote" : "homebase";
    const watcher = yield* machine(watcherOn, cores, subscribe);
    const writer = yield* machine(writerOn, cores);
    yield* withProc(createDocument(writer.config, "app"));
    yield* withProc(itemAdd(writer.config, "app", { title: "Fix login", json: false, now: NOW }));
    yield* withProc(
      itemUpdate(
        writer.config,
        "app",
        update("i1", { ask: "Which login provider?", options: ["A", "B"] }),
      ),
    );
    return { cores, watcher, writer };
  });

/**
 * `hc` for a watcher with owner t1: no delegates, and the owner live for `liveTicks` ticks.
 */
const ownerFor = (liveTicks: number) => {
  let asked = 0;
  return fakeProc((argv): RunOutput => {
    if (argv[0] === "hc" && argv[1] === "ls") return ok('{"terminals":[]}');
    if (argv[0] === "hc" && argv[1] === "get" && argv[2] === "t1") {
      asked += 1;
      return asked <= liveTicks
        ? ok(JSON.stringify({ address: "t1", state: "live" }))
        : { exitCode: 1, stdout: "", stderr: '{"error":{"kind":"not_found","message":"gone"}}' };
    }
    throw new Error(`unexpected command: ${argv.join(" ")}`);
  });
};

const follow = (
  config: Config,
  sleep: (ms: number) => Effect.Effect<void>,
  liveTicks: number,
  owner: string | undefined,
) => {
  const emitted: string[] = [];
  return withProc(
    watch(config, {
      domain: "app",
      intervalMs: 600_000,
      forgeIntervalMs: 600_000,
      maxMs: 3_600_000,
      owner,
      replace: false,
      deliver: false,
      today: () => "2026-11-10",
      now: () => 1_000_000,
      sleep,
      follow: true,
      emit: (line) => {
        emitted.push(line);
      },
    }),
    ownerFor(liveTicks).layer,
  ).pipe(Effect.map((returned) => ({ returned, emitted: emitted.map(eventText) })));
};

describe("watch on the herdr-doc backend", () => {
  it.effect(
    "polls the home on another machine: an answer written there fires the usual event",
    () =>
      Effect.gen(function* () {
        const { watcher, writer } = yield* twoMachines("fake-remote");
        const slept: number[] = [];
        // Between the first and second tick, the home's machine records the answer.
        const sleep = (ms: number) =>
          Effect.gen(function* () {
            slept.push(ms);
            if (slept.length === 1)
              yield* withProc(
                itemUpdate(
                  writer.config,
                  "app",
                  update("i1", { answer: "B", answerSource: "user" }),
                ),
              );
          }).pipe(Effect.orDie);
        expect(yield* follow(watcher.config, sleep, 1, "t1")).toEqual({
          returned: [],
          emitted: [answeredB, ownerGone],
        });
        expect(slept).toEqual([600_000]);
      }),
  );

  it.effect("does not echo a relayed answer written on another machine", () =>
    Effect.gen(function* () {
      const { watcher, writer } = yield* twoMachines("fake-remote");
      const sleep = () =>
        withProc(
          itemUpdate(
            writer.config,
            "app",
            update("i1", { answer: "B", answerSource: "user", relayed: true }),
          ),
        ).pipe(Effect.asVoid, Effect.orDie);
      expect(yield* follow(watcher.config, sleep, 1, "t1")).toEqual({
        returned: [],
        emitted: [ownerGone],
      });
    }),
  );

  it.effect(
    "reports blind after three ticks with the home unreachable, and emits nothing else",
    () =>
      Effect.gen(function* () {
        const { watcher } = yield* twoMachines("fake-remote");
        watcher.view.machines.homebase = "down";
        // Started with the home down, it reads no repos; their PRs keep their last state.
        const prs = { "h/o/r#1": { state: "open", checks: "pass", review: "none", url: "u" } };
        const stateFile = join(watcher.config.stateDir, "watch", "app.json");
        mkdirSync(dirname(stateFile), { recursive: true });
        writeFileSync(stateFile, JSON.stringify({ delegates: {}, prs, due: [] }));
        expect(yield* follow(watcher.config, () => Effect.void, 0, undefined)).toEqual({
          returned: [],
          emitted: [
            "blind: state home homebase unreachable 3 times: the state home homebase is unreachable (homebase is unreachable: cannot reach homebase); shared state was not read or written; re-arm the watcher",
          ],
        });
        expect(JSON.parse(readFileSync(stateFile, "utf8")).prs).toEqual(prs);
      }),
  );

  it.effect("counts only consecutive unreachable ticks toward blind", () =>
    Effect.gen(function* () {
      const { watcher, writer } = yield* twoMachines("fake-remote");
      // Ticks 1 and 2 down, 3 up, 4 and 5 down, then up with the answer and the owner gone.
      const down = [true, true, false, true, true, false];
      let tick = 0;
      watcher.view.machines.homebase = "down";
      const sleep = () =>
        Effect.gen(function* () {
          tick += 1;
          watcher.view.machines.homebase = down[tick] === true ? "down" : "up";
          if (tick === 5)
            yield* withProc(
              itemUpdate(writer.config, "app", update("i1", { answer: "B", answerSource: "user" })),
            );
        }).pipe(Effect.orDie);
      expect(yield* follow(watcher.config, sleep, 5, "t1")).toEqual({
        returned: [],
        emitted: [answeredB, ownerGone],
      });
    }),
  );

  it.effect(
    "on the home, a subscribed change wakes the watcher without waiting for the interval",
    () =>
      Effect.gen(function* () {
        const { watcher, writer } = yield* twoMachines("homebase");
        let slept = 0;
        // The first wait never ends on its own: only the document event can end it.
        const sleep = () =>
          slept++ === 0
            ? withProc(
                itemUpdate(
                  writer.config,
                  "app",
                  update("i1", { answer: "B", answerSource: "user" }),
                ),
              ).pipe(Effect.orDie, Effect.andThen(Effect.never))
            : Effect.void;
        expect(yield* follow(watcher.config, sleep, 1, "t1")).toEqual({
          returned: [],
          emitted: [answeredB, ownerGone],
        });
      }),
  );

  it.effect("on the home with subscriptions unavailable, polling alone fires the event", () =>
    Effect.gen(function* () {
      const unavailable: DocSubscriber = () => ({ ready: Promise.resolve(false), close: () => {} });
      const { watcher, writer } = yield* twoMachines("homebase", unavailable);
      const slept: number[] = [];
      const sleep = (ms: number) =>
        Effect.gen(function* () {
          slept.push(ms);
          if (slept.length === 1)
            yield* withProc(
              itemUpdate(writer.config, "app", update("i1", { answer: "B", answerSource: "user" })),
            );
        }).pipe(Effect.orDie);
      expect(yield* follow(watcher.config, sleep, 1, "t1")).toEqual({
        returned: [],
        emitted: [answeredB, ownerGone],
      });
      expect(slept).toEqual([600_000]);
    }),
  );

  it.effect("off the home, never subscribes: Herdr subscriptions reach only this core", () =>
    Effect.gen(function* () {
      const patterns: string[][] = [];
      const spy: DocSubscriber = (subscribed) => {
        patterns.push([...subscribed]);
        return { ready: Promise.resolve(true), close: () => {} };
      };
      const off = yield* twoMachines("fake-remote", spy);
      expect(yield* follow(off.watcher.config, () => Effect.void, 0, "t1")).toEqual({
        returned: [],
        emitted: [ownerGone],
      });
      const on = yield* twoMachines("homebase", spy);
      expect(yield* follow(on.watcher.config, () => Effect.void, 0, "t1")).toEqual({
        returned: [],
        emitted: [ownerGone],
      });
      expect(patterns).toEqual([["ct.*"]]);
    }),
  );

  it.effect("keeps firing local delegate events while the home is down, then reports blind", () =>
    Effect.gen(function* () {
      const { watcher } = yield* twoMachines("fake-remote");
      watcher.view.machines.homebase = "down";
      const ticks = ["working", "idle", "idle"];
      let tick = 0;
      const hc = fakeProc((argv): RunOutput => {
        if (argv[1] === "ls" && argv.includes("fleet.role=coordinator"))
          return ok('{"terminals":[]}');
        if (argv[1] === "ls") {
          const status = ticks[Math.min(tick, ticks.length - 1)];
          tick += 1;
          return ok(
            JSON.stringify({
              terminals: [
                {
                  address: "t2",
                  name: "fix-a",
                  state: "live",
                  cwd: "/nonexistent",
                  status,
                  turn: 1,
                },
              ],
            }),
          );
        }
        if (argv[1] === "get")
          return {
            exitCode: 1,
            stdout: "",
            stderr: '{"error":{"kind":"not_found","message":"gone"}}',
          };
        throw new Error(`unexpected command: ${argv.join(" ")}`);
      });
      const emitted: string[] = [];
      const returned = yield* withProc(
        watch(watcher.config, {
          domain: "app",
          intervalMs: 600_000,
          forgeIntervalMs: 600_000,
          maxMs: 3_600_000,
          owner: undefined,
          replace: false,
          deliver: false,
          today: () => "2026-11-10",
          now: () => 1_000_000,
          sleep: () => Effect.void,
          follow: true,
          emit: (line) => {
            emitted.push(line);
          },
        }),
        hc.layer,
      );
      expect([returned, emitted.map(eventText)]).toEqual([
        [],
        [
          '<event kind="settled" delegate="fix-a" address="t2">read its REPORT.md, verify, then report</event>',
          '<event kind="status" fleet="1 idle">give the user a short status in your next reply</event>',
          "blind: state home homebase unreachable 3 times: the state home homebase is unreachable (homebase is unreachable: cannot reach homebase); shared state was not read or written; re-arm the watcher",
        ],
      ]);
    }),
  );
});
