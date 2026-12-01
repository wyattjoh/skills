import { beforeEach, expect, test } from "bun:test";
import { context, host, resetHost, settle, useRenderer } from "@wyattjoh/herdr-dev/test/renderer";
import { emptyBacklog } from "../../lib/store.ts";
import StatusBlock from "./index.ts";

const summary = JSON.stringify({
  counts: { asks: 1, delegates: 0, queued: 0, unreachable: 0 },
  domains: [{ domain: "alpha", counts: { asks: 1, delegates: 0, queued: 0, unreachable: 0 } }],
});

const HOME = "/Users/test";
const STATE = `${HOME}/.local/state/coordinate`;
const CONFIG = `${HOME}/.config/coordinate/config.json`;

beforeEach(() => {
  resetHost();
});

test("status block copies share one in-flight process and keep the 30-second timer", async () => {
  let finish: ((value: { code: number; stdout: string; stderr: string }) => void) | undefined;
  const calls: string[][] = [];
  host.files.set(CONFIG, JSON.stringify({ state_backend: "herdr-doc" }));
  useRenderer({
    herdr: {
      exec: async (_command: string, args: string[]) => {
        calls.push(args);
        return await new Promise((resolve) => {
          finish = resolve;
        });
      },
    },
  });

  const ctx = context();
  const timers = ctx.cx.timer as unknown as {
    every: (ms: number, handler: (cx: unknown) => void) => unknown;
  };
  const intervals: number[] = [];
  const ticks: Array<(cx: unknown) => void> = [];
  timers.every = (ms, handler) => {
    intervals.push(ms);
    ticks.push(handler);
    return {};
  };

  const first = new StatusBlock();
  const second = new StatusBlock();
  first.init(undefined, ctx.cx as never);
  second.init(undefined, ctx.cx as never);
  await settle();

  expect(calls).toHaveLength(1);
  expect(intervals).toEqual([30_000, 5 * 60_000, 30_000, 5 * 60_000]);
  finish?.({ code: 0, stdout: summary, stderr: "" });
  await settle();
  expect(first.render(ctx.cx as never)).toBeDefined();
  expect(second.render(ctx.cx as never)).toBeDefined();

  ticks[0]?.(ctx.cx);
  ticks[2]?.(ctx.cx);
  await settle();
  expect(calls).toHaveLength(2);
  finish?.({ code: 0, stdout: summary, stderr: "" });
  await settle();
  ticks[0]?.(ctx.cx);
  ticks[2]?.(ctx.cx);
  await settle();
  expect(calls).toHaveLength(3);
  finish?.({ code: 0, stdout: summary, stderr: "" });
  await settle();
});

test("files-backed status watches state and terminals without periodic CLI reads", async () => {
  const calls: string[][] = [];
  host.files.set(CONFIG, JSON.stringify({ state_backend: "files" }));
  host.files.set(`${STATE}/backlogs/alpha.json`, JSON.stringify(emptyBacklog("alpha", null)));
  host.files.set(
    `${STATE}/capacity/alpha.json`,
    JSON.stringify({ version: 1, nextOrder: 1, entries: [] }),
  );
  host.files.set(`${STATE}/watch/alpha.json`, JSON.stringify({ unreachable: [], outbox: [] }));
  useRenderer({
    herdr: {
      exec: async (_command: string, args: string[]) => {
        calls.push(args);
        return { code: 0, stdout: summary, stderr: "" };
      },
    },
  });

  const ctx = context();
  const timer = ctx.cx.timer as unknown as {
    every: (ms: number, handler: (cx: unknown) => void) => unknown;
  };
  const ticks: Array<(cx: unknown) => void> = [];
  timer.every = (_ms, handler) => {
    ticks.push(handler);
    return {};
  };
  const block = new StatusBlock();
  block.init(undefined, ctx.cx as never);
  await settle();

  expect(calls).toHaveLength(1);
  expect(block.currentSnapshot().counts.asks).toBe(0);
  expect(host.watches.map((watch) => watch.path)).toContain(`${STATE}/backlogs`);
  ticks[0]?.(ctx.cx);
  ticks[0]?.(ctx.cx);
  await settle();
  expect(calls).toHaveLength(1);

  host.terminals = [
    {
      address: "t-idle",
      state: "live",
      status: "idle",
      labels: { "fleet.domain": "alpha", "fleet.role": "delegate" },
    },
  ];
  ticks[0]?.(ctx.cx);
  await settle();
  expect(block.currentSnapshot().counts.delegates).toBe(1);
  expect(calls).toHaveLength(1);

  host.files.set(
    `${STATE}/capacity/alpha.json`,
    JSON.stringify({
      version: 1,
      nextOrder: 2,
      entries: [{ item: "i1", machine: "machine-a", order: 1 }],
    }),
  );
  const watch = host.watches.filter((entry) => entry.path === `${STATE}/capacity`).at(-1);
  watch?.fire([`${STATE}/capacity/alpha.json`]);
  await settle();
  expect(block.currentSnapshot().counts.queued).toBe(1);
  expect(calls).toHaveLength(1);
});

test("keeps known files-backed domains when the CLI fallback fails", async () => {
  host.files.set(CONFIG, JSON.stringify({ state_backend: "files" }));
  host.files.set(`${STATE}/backlogs/alpha.json`, JSON.stringify(emptyBacklog("alpha", null)));
  let calls = 0;
  useRenderer({
    herdr: {
      exec: async () => {
        calls += 1;
        return calls === 1
          ? { code: 0, stdout: summary, stderr: "" }
          : { code: 1, stdout: "", stderr: "hc unavailable" };
      },
    },
  });

  const ctx = context();
  const timer = ctx.cx.timer as unknown as {
    every: (ms: number, handler: (cx: unknown) => void) => unknown;
  };
  const ticks: Array<(cx: unknown) => void> = [];
  timer.every = (_ms, handler) => {
    ticks.push(handler);
    return {};
  };
  const block = new StatusBlock();
  block.init(undefined, ctx.cx as never);
  await settle();
  host.terminals = [
    {
      address: "t-idle",
      state: "live",
      status: "idle",
      labels: { "fleet.domain": "alpha", "fleet.role": "delegate" },
    },
  ];
  expect(block.currentSnapshot().counts.delegates).toBe(1);

  ticks[1]?.(ctx.cx);
  await settle();
  expect(calls).toBe(2);
  expect(block.domains).toEqual(["alpha"]);
  expect(block.currentSnapshot().counts.delegates).toBe(1);
});
