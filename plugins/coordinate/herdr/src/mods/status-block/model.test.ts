import { describe, expect, it } from "bun:test";
import { attentionOutput, coalesceAttentionRead } from "./model.ts";

describe("coalesceAttentionRead", () => {
  it("shares only in-flight reads with the same key", async () => {
    let resolveAlpha: ((value: string) => void) | undefined;
    let resolveBeta: ((value: string) => void) | undefined;
    const alpha = coalesceAttentionRead(
      "alpha",
      () => new Promise<string>((resolve) => (resolveAlpha = resolve)),
    );
    const sameAlpha = coalesceAttentionRead("alpha", async () => "unused");
    const beta = coalesceAttentionRead(
      "beta",
      () => new Promise<string>((resolve) => (resolveBeta = resolve)),
    );

    expect(alpha).toBe(sameAlpha);
    expect(alpha === beta).toBe(false);
    await Promise.resolve();
    await Promise.resolve();
    resolveAlpha?.("alpha");
    resolveBeta?.("beta");
    expect(await Promise.all([alpha, sameAlpha, beta])).toEqual(["alpha", "alpha", "beta"]);
  });
});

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
