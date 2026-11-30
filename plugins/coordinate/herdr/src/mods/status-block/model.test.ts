import { describe, expect, it } from "bun:test";
import { attentionSummary } from "../../lib/attention.ts";
import { unreachableOutput } from "./model.ts";

describe("unreachableOutput", () => {
  it("reads unique machine names for the requested domain", () => {
    expect(
      unreachableOutput('{"domain":"app","events":[],"unreachable":["box","box"]}', "app"),
    ).toEqual(["box"]);
  });

  it("fails closed for invalid, mismatched, or legacy output", () => {
    expect(unreachableOutput("not json", "app")).toEqual([]);
    expect(unreachableOutput('{"domain":"other","unreachable":["box"]}', "app")).toEqual([]);
    expect(unreachableOutput('{"domain":"app","unreachable":[null]}', "app")).toEqual([]);
    expect(unreachableOutput('{"domain":"app","events":[]}', "app")).toEqual([]);
  });
});

describe("status attention counts", () => {
  it("uses the shared aggregate contract and deduplicates unreachable machines", () => {
    expect(
      attentionSummary(
        [
          { domain: "app", counts: { asks: 2, delegates: 1, queued: 1, unreachable: 1 } },
          { domain: "tools", counts: { asks: 1, delegates: 0, queued: 2, unreachable: 1 } },
        ],
        1,
      ),
    ).toEqual({
      counts: { asks: 3, delegates: 1, queued: 3, unreachable: 1 },
      domains: [
        { domain: "app", counts: { asks: 2, delegates: 1, queued: 1, unreachable: 1 } },
        { domain: "tools", counts: { asks: 1, delegates: 0, queued: 2, unreachable: 1 } },
      ],
    });
  });
});
