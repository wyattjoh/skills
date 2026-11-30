import { describe, expect, it } from "bun:test";
import { attentionOutput } from "./model.ts";

describe("attentionOutput", () => {
  const summary = {
    counts: { asks: 2, delegates: 1, queued: 3, unreachable: 1 },
    domains: [
      { domain: "app", counts: { asks: 2, delegates: 1, queued: 1, unreachable: 1 } },
      { domain: "tools", counts: { asks: 0, delegates: 0, queued: 2, unreachable: 0 } },
    ],
  };

  it("accepts fleet counts and the per-domain breakdown", () => {
    expect(attentionOutput(JSON.stringify(summary))).toEqual(summary);
  });

  it("fails closed for malformed output or invalid counts", () => {
    expect(
      [
        "not json",
        JSON.stringify({ counts: {}, domains: [] }),
        JSON.stringify({ ...summary, domains: "app" }),
        JSON.stringify({ ...summary, domains: [{ domain: "", counts: summary.counts }] }),
        JSON.stringify({ ...summary, counts: { ...summary.counts, queued: -1 } }),
      ].map(attentionOutput),
    ).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });
});
