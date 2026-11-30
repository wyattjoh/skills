import { expect, test } from "bun:test";
import { attentionSummary } from "./attention.ts";

test("aggregates per-domain attention and deduplicates unavailable machines", () => {
  const domains = [
    { domain: "alpha", counts: { asks: 2, delegates: 1, queued: 3, unreachable: 1 } },
    { domain: "beta", counts: { asks: 1, delegates: 0, queued: 2, unreachable: 1 } },
  ];
  expect(attentionSummary(domains, 2)).toEqual({
    counts: { asks: 3, delegates: 1, queued: 5, unreachable: 2 },
    domains,
  });
});

test("returns zeros when there are no readable domains or unavailable machines", () => {
  expect(attentionSummary([], 0)).toEqual({
    counts: { asks: 0, delegates: 0, queued: 0, unreachable: 0 },
    domains: [],
  });
});
