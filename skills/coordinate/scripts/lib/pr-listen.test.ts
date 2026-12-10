import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pollDelayMs, prWatchState } from "./pr-batch.ts";
import {
  clearListenStatus,
  createPrListener,
  listenArgv,
  listenTargets,
  readListeningIds,
  realListenSpawn,
  writeListenStatus,
  type ListenHandlers,
  type ListenSpawn,
  type ListenStatus,
} from "./pr-listen.ts";

type FakeChild = {
  argv: readonly string[];
  env: Record<string, string>;
  killed: boolean;
  handlers: ListenHandlers;
};

/** A spawn that records each child and lets the test drive its output and exit. */
const fakeSpawn = () => {
  const children: FakeChild[] = [];
  const spawn: ListenSpawn = (argv, env, handlers) => {
    const child: FakeChild = { argv, env, killed: false, handlers };
    children.push(child);
    return { kill: () => (child.killed = true) };
  };
  return { spawn, children, urls: () => children.map((child) => child.argv[4]) };
};

const sub = (id: string, pr: string, state = "open") => ({
  id,
  pr,
  baseline: { status: { state } },
});

const setup = (options: { max?: number; enabled?: boolean } = {}) => {
  const fake = fakeSpawn();
  let now = 1_000;
  let wakes = 0;
  const published: ListenStatus[] = [];
  const listener = createPrListener({
    spawn: fake.spawn,
    env: { PATH: "/bin" },
    enabled: options.enabled ?? true,
    max: options.max ?? 10,
    now: () => now,
    onWake: () => (wakes += 1),
    publish: (status) => published.push(status),
  });
  return {
    ...fake,
    listener,
    published,
    wakes: () => wakes,
    advance: (ms: number) => (now += ms),
  };
};

const target = (n: number) => ({ id: "s" + n, url: "https://github.com/o/r/pull/" + n });

describe("listenTargets", () => {
  it("keeps open github.com PRs that are not idle, one per PR, in id order", () => {
    const subs = [
      sub("s2", "github.com/o/r#2"),
      sub("s1", "github.com/o/r#1"),
      sub("s3", "github.com/o/r#3"),
      sub("s4", "github.com/o/r#4", "merged"),
      sub("s5", "codeberg.org/o/r#5"),
      sub("s6", "github.com/O/R#1"),
      sub("s7", "github.example.com/o/r#7"),
    ];
    expect(listenTargets(subs, {}, new Set(["s3"]))).toEqual([
      { id: "s1", url: "https://github.com/o/r/pull/1" },
      { id: "s2", url: "https://github.com/o/r/pull/2" },
    ]);
  });

  it("drops a PR whose cursor says merged, and keeps one whose last poll failed", () => {
    const subs = [sub("s1", "github.com/o/r#1"), sub("s2", "github.com/o/r#2", "merged")];
    expect(
      listenTargets(
        subs,
        {
          s1: { status: { state: "merged" }, error: undefined },
          s2: { status: { state: "merged" }, error: "outage" },
        },
        new Set(),
      ),
    ).toEqual([{ id: "s2", url: "https://github.com/o/r/pull/2" }]);
  });
});

describe("createPrListener", () => {
  it("starts one gh child per target with the explicit environment, and none twice", () => {
    const s = setup();
    s.listener.sync([target(1), target(2)]);
    s.listener.sync([target(1), target(2)]);
    expect(s.children.map((child) => child.argv)).toEqual([
      listenArgv("https://github.com/o/r/pull/1"),
      listenArgv("https://github.com/o/r/pull/2"),
    ]);
    expect(s.children.map((child) => child.env)).toEqual([{ PATH: "/bin" }, { PATH: "/bin" }]);
    expect(s.children[0]!.argv.slice(0, 3)).toEqual(["gh", "event", "listen"]);
  });

  it("stops the child of a PR that went idle, merged, unsubscribed or closed with its item", () => {
    const s = setup();
    s.listener.sync([target(1), target(2), target(3)]);
    s.listener.sync([target(2)]);
    expect(s.children.map((child) => child.killed)).toEqual([true, false, true]);
    expect(s.listener.takeDue().toSorted()).toEqual(["s1", "s3"]);
    s.listener.sync([]);
    expect(s.children.map((child) => child.killed)).toEqual([true, true, true]);
  });

  it("caps the listeners, keeps running ones first and lets later PRs poll", () => {
    const s = setup({ max: 2 });
    s.listener.sync([target(2), target(3)]);
    s.listener.sync([target(1), target(2), target(3)]);
    expect(s.urls()).toEqual(["https://github.com/o/r/pull/2", "https://github.com/o/r/pull/3"]);
    s.children[0]!.handlers.onLine("stderr", "Listening for events.");
    expect(s.listener.healthy("s2")).toBe(true);
    expect(s.listener.healthy("s1")).toBe(false);
    s.listener.sync([target(1), target(3)]);
    expect(s.urls()).toEqual([
      "https://github.com/o/r/pull/2",
      "https://github.com/o/r/pull/3",
      "https://github.com/o/r/pull/1",
    ]);
  });

  it("marks a PR due on an event line and on every attach, and wakes the watcher", () => {
    const s = setup();
    s.listener.sync([target(1)]);
    expect(s.listener.takeDue()).toEqual([]);
    const { handlers } = s.children[0]!;
    handlers.onLine("stderr", "Listening for events.");
    expect(s.listener.takeDue()).toEqual(["s1"]);
    expect(s.listener.takeDue()).toEqual([]);
    handlers.onLine("stdout", '{"type":"com.github.pull_request.review.submitted.v1"}');
    handlers.onLine("stdout", '{"type":"com.github.pull_request.head.changed.v1"}');
    expect(s.listener.takeDue()).toEqual(["s1"]);
    handlers.onLine("stderr", "Listening for events.");
    expect(s.listener.takeDue()).toEqual(["s1"]);
    handlers.onLine("stdout", "");
    expect(s.listener.takeDue()).toEqual([]);
    expect(s.wakes()).toBe(4);
  });

  it("is healthy only while attached, and a failed child restarts after a backoff", () => {
    const s = setup();
    s.listener.sync([target(1)]);
    expect(s.listener.healthy("s1")).toBe(false);
    s.children[0]!.handlers.onLine("stderr", "Listening for events.");
    expect(s.listener.healthy("s1")).toBe(true);
    s.children[0]!.handlers.onExit(1);
    expect(s.listener.healthy("s1")).toBe(false);
    expect(s.listener.takeDue()).toEqual(["s1"]);
    s.listener.sync([target(1)]);
    expect(s.children.length).toBe(1);
    s.advance(5_000);
    s.listener.sync([target(1)]);
    expect(s.children.length).toBe(2);
    s.children[1]!.handlers.onExit(1);
    s.advance(5_000);
    s.listener.sync([target(1)]);
    expect(s.children.length).toBe(2);
    s.advance(5_000);
    s.listener.sync([target(1)]);
    expect(s.children.length).toBe(3);
  });

  it("ignores lines and exits from a child it already stopped", () => {
    const s = setup();
    s.listener.sync([target(1)]);
    const old = s.children[0]!;
    s.listener.sync([]);
    s.listener.takeDue();
    old.handlers.onLine("stdout", "{}");
    old.handlers.onExit(1);
    expect(s.listener.takeDue()).toEqual([]);
  });

  it("disables listening for the run on exit 4, once, and kills the others", () => {
    const s = setup();
    s.listener.sync([target(1), target(2)]);
    s.children[0]!.handlers.onExit(4);
    expect(s.listener.takeNotice()).toBe(
      "pr listen disabled for this run (gh event listen: authentication failed (exit 4)); PRs are polled",
    );
    expect(s.listener.takeNotice()).toBe(undefined);
    expect(s.children[1]!.killed).toBe(true);
    expect(s.listener.status()).toEqual({
      mode: "disabled",
      reason: "gh event listen: authentication failed (exit 4)",
      listening: [],
      pid: process.pid,
    });
    s.advance(10 * 60_000);
    s.listener.sync([target(1), target(2)]);
    expect(s.children.length).toBe(2);
  });

  it("disables listening on a 403 or preview-not-enabled message", () => {
    const s = setup();
    s.listener.sync([target(1)]);
    s.children[0]!.handlers.onLine(
      "stderr",
      "HTTP 403: not_enabled (https://api.github.com/event-subscriptions)",
    );
    s.children[0]!.handlers.onExit(1);
    expect(s.listener.status().mode).toBe("disabled");
    expect(s.listener.takeNotice()).toBe(
      "pr listen disabled for this run (HTTP 403: not_enabled (https://api.github.com/event-subscriptions)); PRs are polled",
    );
  });

  it("starts nothing when opted out or when no spawn is provided", () => {
    const off = setup({ enabled: false });
    off.listener.sync([target(1)]);
    expect(off.children.length).toBe(0);
    const none = createPrListener({
      spawn: undefined,
      env: {},
      enabled: true,
      max: 10,
      now: () => 0,
    });
    none.sync([target(1)]);
    expect(none.status()).toEqual({ mode: "polling", listening: [], pid: process.pid });
  });

  it("publishes each status change once and kills every child on stop", () => {
    const s = setup();
    s.listener.sync([target(1)]);
    s.children[0]!.handlers.onLine("stderr", "Listening for events.");
    s.listener.sync([target(1)]);
    expect(s.published.map((status) => [status.mode, status.listening])).toEqual([
      ["polling", []],
      ["listening", ["s1"]],
    ]);
    s.listener.stop();
    expect(s.children[0]!.killed).toBe(true);
  });
});

describe("pending checks while listening", () => {
  const pending = { status: { state: "open", checks: "pending" }, error: undefined, quiet: 0 };

  it("polls at the interval without a listener and at the quiet cap with one", () => {
    const plain = pollDelayMs(pending, 60_000, "s1");
    const live = pollDelayMs(pending, 60_000, "s1", true);
    expect([
      plain >= 54_000 && plain <= 66_000,
      live >= 13.5 * 60_000 && live <= 16.5 * 60_000,
    ]).toEqual([true, true]);
  });

  it("still polls a failing PR at the interval, and never a merged one", () => {
    const failing = pollDelayMs({ ...pending, error: "outage" }, 60_000, "s1", true);
    expect(failing >= 54_000 && failing <= 66_000).toBe(true);
    expect(
      pollDelayMs(
        { ...pending, status: { state: "merged", checks: "pending" } },
        60_000,
        "s1",
        true,
      ),
    ).toBe(Number.POSITIVE_INFINITY);
  });

  it("reports listening as the pace reason, after outage and idle", () => {
    const cursor = { status: { state: "open", checks: "pending" }, nextAt: 5, polledAt: 1 };
    expect(prWatchState(cursor, undefined, false, true).paceReason).toBe("listening");
    expect(prWatchState(cursor, undefined, false, false).paceReason).toBe("pending checks");
    expect(prWatchState({ ...cursor, error: "x" }, undefined, false, true).paceReason).toBe(
      "outage",
    );
    expect(prWatchState(cursor, undefined, true, true).paceReason).toBe("idle item (hourly)");
  });
});

describe("realListenSpawn", () => {
  it("reads both pipes line by line and reports the exit code", async () => {
    const lines: string[] = [];
    const code = await new Promise<number>((resolve) => {
      realListenSpawn(
        [
          "bun",
          "-e",
          'console.log("event"); console.error("Listening for events."); process.exit(3)',
        ],
        { PATH: process.env.PATH ?? "" },
        {
          onLine: (stream, line) => lines.push(stream + ":" + line),
          onExit: resolve,
        },
      );
    });
    expect([code, lines.toSorted()]).toEqual([3, ["stderr:Listening for events.", "stdout:event"]]);
  });

  it("reports exit 127 when the program cannot start", async () => {
    const lines: string[] = [];
    const code = await new Promise<number>((resolve) => {
      realListenSpawn(
        ["/nonexistent/gh-listen-test"],
        {},
        {
          onLine: (stream, line) => lines.push(stream + ":" + line.length),
          onExit: resolve,
        },
      );
    });
    expect(code).toBe(127);
  });
});

describe("listener status file", () => {
  it("lists a live watcher's listening ids and nothing for a dead or missing one", () => {
    const dir = mkdtempSync(join(tmpdir(), "coordinate-listen-"));
    try {
      const path = join(dir, "d.listen.json");
      expect(readListeningIds(path)).toEqual([]);
      writeListenStatus(path, { mode: "listening", listening: ["s1", "s2"], pid: process.pid });
      expect(readListeningIds(path)).toEqual(["s1", "s2"]);
      writeFileSync(
        path,
        JSON.stringify({ mode: "listening", listening: ["s1"], pid: 2 ** 22 + 12345 }),
      );
      expect(readListeningIds(path)).toEqual([]);
      writeListenStatus(path, { mode: "listening", listening: ["s1"], pid: process.pid });
      clearListenStatus(path);
      expect(readListeningIds(path)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
