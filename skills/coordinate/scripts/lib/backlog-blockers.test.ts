import { afterAll, describe, expect, it } from "@effect/vitest";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { createDocument, itemAdd, itemClose, itemUpdate, seedDocument } from "./backlog-doc.ts";
import {
  addItem,
  closeItem,
  emptyBacklog,
  type ItemUpdate,
  updateItem,
} from "./backlog-store/ops.ts";
import { renderBacklog } from "./backlog-store/render.ts";
import {
  type Backlog,
  blockedItems,
  blockerDomains,
  blockerStates,
  parseBlockerRef,
  validateBacklog,
} from "./backlog-store/schema.ts";
import { cli } from "./cli-fixture.ts";
import { resolveConfig } from "./config.ts";
import { cliEnv, cliState, eachBackend, readState, withProc, tempDir, inEnv } from "./fixture.ts";
import { start } from "./lifecycle.ts";
import { fakeProc, ok, type RunOutput } from "./proc.ts";
import { keys } from "./state-store.ts";
import { unblockedEvents, watch } from "./watch.ts";

const NOW = "2026-11-25T09:00:00.000Z";
const LATER = "2026-11-25T10:00:00.000Z";

const unwrap = <A>(
  result: { ok: true; backlog: Backlog; value: A } | { ok: false; reason: string },
) => {
  if (!result.ok) throw new Error(result.reason);
  return result;
};

const update = (id: string, change: Partial<ItemUpdate>): ItemUpdate => ({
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
  ...change,
});

// i1, i2 and i3 open in app.
const three = (domain = "app"): Backlog =>
  ["Ship login", "Migrate db", "Write docs"].reduce(
    (backlog, title) => unwrap(addItem(backlog, { title, now: NOW })).backlog,
    emptyBacklog(domain, null),
  );
const blocked = (backlog: Backlog, id: string, refs: string[]): Backlog =>
  unwrap(updateItem(backlog, update(id, { blockedBy: refs }))).backlog;
const close = (backlog: Backlog, id: string, dismissed = false): Backlog =>
  unwrap(
    closeItem(backlog, { id, outcome: dismissed ? "dropped" : "shipped", dismissed, now: LATER }),
  ).backlog;
const refsOf = (backlog: Backlog, id: string) =>
  backlog.items.find((item) => item.id === id)?.blockedBy;

describe("blocker refs", () => {
  it("parse a bare id or a domain-qualified one and nothing else", () => {
    expect(["i3", " ops:i12 ", "f3", "ops:", "Ops:i1", "i0"].map(parseBlockerRef)).toEqual([
      { domain: undefined, id: "i3" },
      { domain: "ops", id: "i12" },
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });
});

describe("item update --blocked-by and --unblock", () => {
  it("records refs in order, stores this domain's prefix bare, and removes them", () => {
    const next = blocked(three(), "i1", ["i2", "app:i3", "ops:i7", "i2"]);
    expect(refsOf(next, "i1")).toEqual(["i2", "i3", "ops:i7"]);
    expect(validateBacklog(next).ok).toBe(true);
    const fewer = unwrap(updateItem(next, update("i1", { unblock: ["app:i2", "ops:i7"] }))).backlog;
    expect(refsOf(fewer, "i1")).toEqual(["i3"]);
    const none = unwrap(updateItem(fewer, update("i1", { unblock: ["i3"] }))).backlog;
    expect(none.items[0]).toEqual(three().items[0]!);
  });

  it("refuses a malformed ref, the item itself, an unknown item, an unlisted ref and a cycle", () => {
    const chained = blocked(blocked(three(), "i1", ["i2"]), "i2", ["i3"]);
    expect(
      [
        update("i1", { blockedBy: ["f2"] }),
        update("i1", { blockedBy: ["app:i1"] }),
        update("i1", { blockedBy: ["i9"] }),
        update("i1", { unblock: ["i3"] }),
        update("i3", { blockedBy: ["i1"] }),
        update("i2", { blockedBy: ["i1"] }),
      ].map((input) => updateItem(chained, input)),
    ).toEqual([
      { ok: false, reason: "--blocked-by f2 must look like i3 or <domain>:i3" },
      { ok: false, reason: "i1 cannot be blocked by itself" },
      { ok: false, reason: "no item i9 in app" },
      { ok: false, reason: "i1 is not blocked by i3" },
      { ok: false, reason: "i3 cannot wait on i1: i3 waits on i1 waits on i2 waits on i3" },
      { ok: false, reason: "i2 cannot wait on i1: i2 waits on i1 waits on i2" },
    ]);
  });

  it("is rejected by the validator when malformed, empty, repeated or self-referencing", () => {
    const base = three();
    const withRefs = (refs: unknown) => ({
      ...base,
      items: [{ ...base.items[0]!, blockedBy: refs }, ...base.items.slice(1)],
    });
    expect(
      [["x"], [], ["i2", "i2"], ["i1"]].map((refs) => {
        const checked = validateBacklog(withRefs(refs));
        return checked.ok ? [] : checked.errors;
      }),
    ).toEqual([
      ["i1.blockedBy[0] must look like i1 or <domain>:i1"],
      ["i1.blockedBy must be a non-empty array"],
      ["i1.blockedBy has a repeated ref"],
      ["i1.blockedBy[0] names the item itself"],
    ]);
  });
});

describe("blocker states", () => {
  it("reads open, done, dismissed, archived and unknown blockers, and what waits on an item", () => {
    const ops = close(three("ops"), "i1", true);
    const app = close(blocked(three(), "i1", ["i2", "ops:i1", "ops:i9", "web:i1"]), "i2");
    expect(
      blockerStates(app.items[0]!, app, (domain) => (domain === "ops" ? ops : undefined)).map(
        (blocker) => [blocker.ref, blocker.state],
      ),
    ).toEqual([
      ["i2", "done"],
      ["ops:i1", "dismissed"],
      ["ops:i9", "archived"],
      ["web:i1", "unknown"],
    ]);
    expect(blockerDomains(app)).toEqual(["ops", "web"]);
    expect([blockedItems(app, "app", "i2"), blockedItems(app, "ops", "i1")]).toEqual([
      ["i1"],
      ["app:i1"],
    ]);
  });
});

describe("backlog show", () => {
  it("marks a blocked item, lists its blockers with their states, and what each item blocks", () => {
    const app = blocked(blocked(three(), "i1", ["i2", "ops:i4"]), "i3", ["i2"]);
    const shown = renderBacklog(app, new Set(), false, false, {
      other: () => undefined,
      blocks: (id) => (id === "i2" ? ["i1", "i3"] : id === "i3" ? ["web:i5"] : []),
    });
    expect(shown.split("## Open\n\n")[1]?.split("\n\n")[0]).toBe(
      [
        "- i1 [open, blocked] Ship login",
        "  - blocked by i2 [open], ops:i4 [unknown]",
        "- i2 [open] Migrate db",
        "  - blocks i1, i3",
        "- i3 [open, blocked] Write docs",
        "  - blocked by i2 [open]",
        "  - blocks web:i5",
      ].join("\n"),
    );
    const resolved = renderBacklog(close(app, "i2"), new Set(), false, false, {
      other: (domain) => (domain === "ops" ? three("ops") : undefined),
    });
    expect(resolved.split("## Open\n\n")[1]?.split("\n\n")[0]).toBe(
      [
        "- i1 [open] Ship login",
        "  - blockers resolved: i2 [done], ops:i4 [archived]",
        "- i3 [open] Write docs",
        "  - blockers resolved: i2 [done]",
      ].join("\n"),
    );
  });
});

const fired = (resolved: string[], dismissed?: string) => ({
  kind: "unblocked",
  attrs: { item: "i1" },
  fields: {
    title: "Ship login",
    resolved,
    ...(dismissed === undefined ? {} : { dismissed }),
  },
  text:
    dismissed === undefined
      ? "every item this one waited on has closed: route it per the skill and policies"
      : "every item this one waited on has closed, but a blocker was dismissed rather than done: check the item still stands, then route it per the skill and policies",
});

describe("unblocked events", () => {
  const ops = three("ops");
  const other = (backlog: Backlog | undefined) => (domain: string) =>
    domain === "ops" ? backlog : undefined;

  it("seeds on the first read and fires once when the last blocker closes", () => {
    const app = blocked(three(), "i1", ["i2", "ops:i1"]);
    const seeded = unblockedEvents(app, other(ops), null, null);
    expect(seeded).toEqual({ events: [], blocked: { i1: ["i2", "ops:i1"] }, unblocked: [] });
    const one = unblockedEvents(close(app, "i2"), other(ops), seeded.blocked, seeded.unblocked);
    expect(one).toEqual({ events: [], blocked: { i1: ["ops:i1"] }, unblocked: [] });
    const last = unblockedEvents(
      close(app, "i2"),
      other(close(ops, "i1")),
      one.blocked,
      one.unblocked,
    );
    expect(last).toEqual({
      events: [fired(["i2 done: shipped", "ops:i1 done: shipped"])],
      blocked: {},
      unblocked: ["i1 i1,i2"],
    });
    expect(
      unblockedEvents(close(app, "i2"), other(close(ops, "i1")), last.blocked, last.unblocked),
    ).toEqual({ events: [], blocked: {}, unblocked: ["i1 i1,i2"] });
  });

  it("flags a dismissed blocker, local or in another domain", () => {
    const local = blocked(three(), "i1", ["i2"]);
    expect(
      unblockedEvents(close(local, "i2", true), other(ops), { i1: ["i2"] }, []).events,
    ).toEqual([fired(["i2 dismissed: dropped"], "i2")]);
    const foreign = blocked(three(), "i1", ["ops:i1"]);
    expect(
      unblockedEvents(foreign, other(close(ops, "i1", true)), { i1: ["ops:i1"] }, []).events,
    ).toEqual([fired(["ops:i1 dismissed: dropped"], "ops:i1")]);
  });

  it("fires for a blocker closed before --blocked-by named it, or set and closed between reads", () => {
    const app = blocked(three(), "i1", ["ops:i1"]);
    const first = unblockedEvents(app, other(close(ops, "i1")), {}, []);
    expect(first).toEqual({
      events: [fired(["ops:i1 done: shipped"])],
      blocked: {},
      unblocked: ["i1 i1"],
    });
    // A second blocker set and closed between two reads is a new blocker set, so it fires again.
    const more = blocked(close(three(), "i3"), "i1", ["ops:i1", "i3"]);
    expect(unblockedEvents(more, other(close(ops, "i1")), first.blocked, first.unblocked)).toEqual({
      events: [fired(["ops:i1 done: shipped", "i3 done: shipped"])],
      blocked: {},
      unblocked: ["i1 i1,i3"],
    });
  });

  it("seeds a fresh or lost state without firing, but fires an item an older state saw blocked", () => {
    const app = blocked(three(), "i1", ["ops:i1"]);
    const closed = other(close(ops, "i1"));
    expect(unblockedEvents(app, closed, null, null)).toEqual({
      events: [],
      blocked: {},
      unblocked: ["i1 i1"],
    });
    expect(unblockedEvents(app, closed, {}, null)).toEqual({
      events: [],
      blocked: {},
      unblocked: ["i1 i1"],
    });
    expect(unblockedEvents(app, closed, { i1: ["ops:i1"] }, null)).toEqual({
      events: [fired(["ops:i1 done: shipped"])],
      blocked: {},
      unblocked: ["i1 i1"],
    });
  });

  it("keeps an item handled when its blocker's domain is renamed", () => {
    const app = blocked(three(), "i1", ["ops:i1"]);
    const handled = unblockedEvents(app, other(close(ops, "i1")), {}, []);
    const renamed: Backlog = {
      ...app,
      items: app.items.map((item) =>
        item.id === "i1" ? { ...item, blockedBy: ["infra:i1"] } : item,
      ),
    };
    const infra = (domain: string) =>
      domain === "infra" ? close(three("infra"), "i1") : undefined;
    expect(unblockedEvents(renamed, infra, handled.blocked, handled.unblocked)).toEqual({
      events: [],
      blocked: {},
      unblocked: ["i1 i1"],
    });
    // Renamed while still blocked: the later close fires under the new name.
    expect(unblockedEvents(renamed, infra, { i1: ["ops:i1"] }, []).events).toEqual([
      fired(["infra:i1 done: shipped"]),
    ]);
  });

  it("neither refires nor seeds blocked while a blocker's backlog cannot be read", () => {
    const app = blocked(three(), "i1", ["ops:i1"]);
    const closed = other(close(ops, "i1"));
    const handled = unblockedEvents(app, closed, {}, []);
    const unread = unblockedEvents(app, other(undefined), handled.blocked, handled.unblocked);
    expect(unread).toEqual({ events: [], blocked: {}, unblocked: ["i1 i1"] });
    expect(unblockedEvents(app, closed, unread.blocked, unread.unblocked)).toEqual({
      events: [],
      blocked: {},
      unblocked: ["i1 i1"],
    });

    // A fresh state that cannot read the blocker seeds the item by its key.
    const fresh = unblockedEvents(app, other(undefined), null, null);
    expect(fresh).toEqual({ events: [], blocked: {}, unblocked: ["i1 i1"] });
    expect(unblockedEvents(app, closed, fresh.blocked, fresh.unblocked)).toEqual({
      events: [],
      blocked: {},
      unblocked: ["i1 i1"],
    });

    // A seeded item whose blocker reads open first drops its key, so the later close fires.
    const reopened = unblockedEvents(app, other(ops), fresh.blocked, fresh.unblocked);
    expect(reopened).toEqual({ events: [], blocked: { i1: ["ops:i1"] }, unblocked: [] });

    // A blocker that never reads does not hold back seeding for the rest of the backlog.
    const stuck = blocked(blocked(three(), "i1", ["web:i1"]), "i2", ["i3"]);
    const armed = unblockedEvents(stuck, other(undefined), null, null);
    expect(armed).toEqual({ events: [], blocked: { i2: ["i3"] }, unblocked: ["i1 i1"] });
    expect(
      unblockedEvents(close(stuck, "i3"), other(undefined), armed.blocked, armed.unblocked).events,
    ).toEqual([
      {
        ...fired(["i3 done: shipped"]),
        attrs: { item: "i2" },
        fields: { title: "Migrate db", resolved: ["i3 done: shipped"] },
      },
    ]);

    // A blocker that held the item stays held while unreadable, then fires once it reads closed.
    const held = unblockedEvents(app, other(ops), {}, []);
    const lost = unblockedEvents(app, other(undefined), held.blocked, held.unblocked);
    expect(lost).toEqual({ events: [], blocked: { i1: ["ops:i1"] }, unblocked: [] });
    expect(unblockedEvents(app, closed, lost.blocked, lost.unblocked).events).toEqual([
      fired(["ops:i1 done: shipped"]),
    ]);
  });

  it("fires when --unblock leaves only closed blockers, and not when it leaves none", () => {
    const app = blocked(three(), "i1", ["i2", "ops:i1"]);
    const removed = unwrap(updateItem(app, update("i1", { unblock: ["i2", "ops:i1"] }))).backlog;
    expect(unblockedEvents(removed, other(ops), { i1: ["i2", "ops:i1"] }, [])).toEqual({
      events: [],
      blocked: {},
      unblocked: [],
    });
    const released = unwrap(
      updateItem(close(app, "i2"), update("i1", { unblock: ["ops:i1"] })),
    ).backlog;
    expect(unblockedEvents(released, other(ops), { i1: ["ops:i1"] }, [])).toEqual({
      events: [fired(["i2 done: shipped"])],
      blocked: {},
      unblocked: ["i1 i2"],
    });
  });

  it("fires nothing while a blocker's backlog is unreadable or once the item closed", () => {
    const app = blocked(three(), "i1", ["i2", "ops:i1"]);
    expect(
      unblockedEvents(close(app, "i2"), other(undefined), { i1: ["i2", "ops:i1"] }, []),
    ).toEqual({ events: [], blocked: { i1: ["ops:i1"] }, unblocked: [] });
    const partly = unwrap(updateItem(app, update("i1", { unblock: ["ops:i1"] }))).backlog;
    expect(unblockedEvents(close(partly, "i1"), other(ops), { i1: ["i2"] }, []).events).toEqual([]);
  });
});

const dirs: string[] = [];
afterAll(() => {
  for (const made of dirs) rmSync(made, { recursive: true, force: true });
});

eachBackend("coordinate item update --blocked-by", () => {
  it.effect("checks refs across backlogs and shows blockers in both", () =>
    Effect.gen(function* () {
      const state = tempDir();
      dirs.push(state);
      cliState(state);
      const cfg = yield* resolveConfig({ backlog_dir: join(state, "md"), state_dir: state }, "/c");
      yield* withProc(
        inEnv(start(cfg, "app"), { HC_TERMINAL_ID: "t9" }),
        fakeProc((argv) => {
          if (argv[1] === "ls") return ok('{"terminals":[]}');
          if (argv[1] === "get")
            return ok(
              JSON.stringify({
                address: "t9",
                state: "live",
                labels: { "fleet.role": "coordinator", "fleet.domain": "app" },
              }),
            );
          if (argv[1] === "run") return ok('{"address":"t-watch","state":"live"}');
          return ok("{}");
        }).layer,
      );
      yield* withProc(seedDocument(cfg, "app", { owned: state, titles: ["Ship login"], now: NOW }));
      yield* withProc(seedDocument(cfg, "ops", { owned: state, titles: ["Migrate db"], now: NOW }));
      const env = cliEnv(state, { "fleet.role": "coordinator", "fleet.domain": "app" });
      const run = (...args: string[]) =>
        Effect.map(cli([...args], env), (done) => [done.exit, done.stdout + done.stderr]);
      expect(yield* run("item", "update", "i1", "--blocked-by", "web:i1")).toEqual([
        1,
        "refused: no backlog for domain web, so web:i1 names no item\n",
      ]);
      expect(yield* run("item", "update", "i1", "--blocked-by", "ops:i9")).toEqual([
        1,
        "refused: no item i9 in ops\n",
      ]);
      expect(yield* run("item", "update", "i1", "--blocked-by", "ops:i1")).toEqual([
        0,
        "updated i1 [open] Ship login\n",
      ]);
      expect(readState(state, keys.backlog("app")).items[0].blockedBy).toEqual(["ops:i1"]);
      const open = (domain: string) =>
        Effect.map(run("backlog", "show", "--domain", domain), ([code, out]) => [
          code,
          String(out).split("## Open\n\n")[1]?.split("\n\n")[0],
        ]);
      expect(yield* open("app")).toEqual([
        0,
        ["- i1 [open, blocked] Ship login", "  - blocked by ops:i1 [open]"].join("\n"),
      ]);
      expect(yield* open("ops")).toEqual([
        0,
        ["- i1 [open] Migrate db", "  - blocks app:i1"].join("\n"),
      ]);
    }),
  );
});

const quietHc = (argv: readonly string[]): RunOutput => {
  if (argv[0] === "hc" && argv[1] === "ls") return ok('{"terminals":[]}');
  throw new Error(`unexpected command: ${argv.join(" ")}`);
};
const alive = ["alive: no events in 0m; re-arm the watcher"];

eachBackend("watch unblocked events across domains", () => {
  it.live("fires once when a blocker in another domain closes, done or dismissed", () =>
    Effect.gen(function* () {
      const state = tempDir();
      dirs.push(state);
      cliState(state);
      const cfg = yield* resolveConfig({ backlog_dir: join(state, "md"), state_dir: state }, "/c");
      const titles = {
        app: ["Ship login", "Write docs", "Tag release"],
        ops: ["Migrate db", "Drop table"],
      };
      for (const [domain, list] of Object.entries(titles)) {
        yield* withProc(createDocument(cfg, domain));
        for (const title of list)
          yield* withProc(itemAdd(cfg, domain, { title, json: false, now: NOW }));
      }
      const blockOn = (id: string, ref: string) =>
        withProc(itemUpdate(cfg, "app", { ...update(id, { blockedBy: [ref] }), json: false }));
      const closeOps = (id: string, dismissed: boolean) =>
        withProc(
          itemClose(cfg, "ops", {
            id,
            outcome: dismissed ? "dropped" : "shipped",
            dismissed,
            json: false,
            now: LATER,
          }),
        );
      const arm = () => {
        const emitted: string[] = [];
        return Effect.map(
          withProc(
            watch(cfg, {
              domain: "app",
              intervalMs: 5,
              forgeIntervalMs: 60_000,
              maxMs: 20,
              owner: undefined,
              replace: false,
              deliver: false,
              today: () => "2026-11-25",
              follow: false,
              emit: (line) => {
                emitted.push(line);
              },
            }),
            fakeProc(quietHc).layer,
          ),
          (lines) => [...lines, ...emitted].map((line) => line.replace(/ id="e[0-9a-z]+"/u, "")),
        );
      };
      yield* blockOn("i1", "ops:i1");
      yield* blockOn("i2", "ops:i2");
      expect(yield* arm()).toEqual(alive);

      yield* closeOps("i1", false);
      expect(yield* arm()).toEqual([
        '<event kind="unblocked" item="i1"><title>Ship login</title><resolved>ops:i1 done: shipped</resolved>every item this one waited on has closed: route it per the skill and policies</event>',
      ]);
      expect(yield* arm()).toEqual(alive);

      yield* closeOps("i2", true);
      expect(yield* arm()).toEqual([
        '<event kind="unblocked" item="i2"><title>Write docs</title><resolved>ops:i2 dismissed: dropped</resolved><dismissed>ops:i2</dismissed>every item this one waited on has closed, but a blocker was dismissed rather than done: check the item still stands, then route it per the skill and policies</event>',
      ]);

      // A blocker already closed when --blocked-by names it still fires, once.
      yield* blockOn("i3", "ops:i1");
      expect(yield* arm()).toEqual([
        '<event kind="unblocked" item="i3"><title>Tag release</title><resolved>ops:i1 done: shipped</resolved>every item this one waited on has closed: route it per the skill and policies</event>',
      ]);
      expect(yield* arm()).toEqual(alive);
      expect(JSON.parse(readFileSync(join(state, "watch", "app.json"), "utf8")).unblocked).toEqual([
        "i1 i1",
        "i2 i2",
        "i3 i1",
      ]);
    }),
  );
});
