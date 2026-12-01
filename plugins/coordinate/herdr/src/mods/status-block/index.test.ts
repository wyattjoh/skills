import { beforeEach, expect, test } from "bun:test";
import { context, resetHost, settle, useRenderer } from "@wyattjoh/herdr-dev/test/renderer";
import StatusBlock from "./index.ts";

const summary = JSON.stringify({
  counts: { asks: 1, delegates: 0, queued: 0, unreachable: 0 },
  domains: [{ domain: "alpha", counts: { asks: 1, delegates: 0, queued: 0, unreachable: 0 } }],
});

beforeEach(() => {
  resetHost();
});

test("status block copies share one in-flight process and keep the 30-second timer", async () => {
  let finish: ((value: { code: number; stdout: string; stderr: string }) => void) | undefined;
  const calls: string[][] = [];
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
  await Promise.resolve();
  await Promise.resolve();

  expect(calls).toHaveLength(1);
  expect(intervals).toEqual([30_000, 30_000]);
  finish?.({ code: 0, stdout: summary, stderr: "" });
  await settle();
  expect(first.render(ctx.cx as never)).toBeDefined();
  expect(second.render(ctx.cx as never)).toBeDefined();

  ticks[0]?.(ctx.cx);
  ticks[1]?.(ctx.cx);
  await Promise.resolve();
  await Promise.resolve();
  expect(calls).toHaveLength(2);
  finish?.({ code: 0, stdout: summary, stderr: "" });
  await settle();
  ticks[0]?.(ctx.cx);
  ticks[1]?.(ctx.cx);
  await Promise.resolve();
  await Promise.resolve();
  expect(calls).toHaveLength(3);
  finish?.({ code: 0, stdout: summary, stderr: "" });
  await settle();
});
