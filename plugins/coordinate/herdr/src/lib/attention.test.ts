import { expect, test } from "bun:test";
import { attentionSummary, summarizeFleetAttention } from "./attention.ts";
import { attentionInputsFromFiles, readCoordinateFileDomains } from "./coordinate-files.ts";
import { addItem, emptyBacklog } from "./store.ts";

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

test("files-backed hybrid attention matches the shared CLI calculation", async () => {
  const added = addItem(emptyBacklog("alpha", null), {
    title: "delegated work",
    now: "2026-01-01",
  });
  if (!added.ok) throw new Error(added.reason);
  const itemId = added.value.id;
  const backlog = {
    ...added.backlog,
    items: added.backlog.items.map((item) => ({
      ...item,
      delegates: [
        { name: "idle", session: "s-idle", branch: null, worktree: null, brief: "", report: "" },
        { name: "ended", session: "s-ended", branch: null, worktree: null, brief: "", report: "" },
      ],
    })),
  };
  const stateDir = "/state/coordinate";
  const fileMap = new Map<string, string>([
    [`${stateDir}/backlogs/alpha.json`, JSON.stringify(backlog)],
    [
      `${stateDir}/capacity/alpha.json`,
      JSON.stringify({
        version: 1,
        nextOrder: 2,
        entries: [{ item: itemId, machine: "machine-a", order: 1 }],
      }),
    ],
    [`${stateDir}/ended/s-ended.json`, JSON.stringify({ ended_at: "2026-01-02T00:00:00Z" })],
    [
      `${stateDir}/watch/alpha.json`,
      JSON.stringify({
        unreachable: ["machine-down"],
        outbox: [{ id: "1", kind: "started", attrs: {}, fields: {}, text: "" }],
      }),
    ],
  ]);
  const files = await readCoordinateFileDomains(
    stateDir,
    ["alpha"],
    async (path) => fileMap.get(path) ?? null,
  );
  const terminals = [
    { address: "t-idle", state: "live", status: "idle", labels: { "fleet.session": "s-idle" } },
    {
      address: "t-done",
      state: "live",
      status: "done",
      labels: { "fleet.domain": "alpha", "fleet.role": "delegate" },
    },
    {
      address: "t-beta",
      state: "live",
      status: "done",
      labels: { "fleet.domain": "beta", "fleet.role": "delegate" },
    },
    {
      address: "t-stale",
      state: "ended",
      status: "done",
      labels: { "fleet.domain": "alpha", "fleet.role": "delegate" },
    },
  ];
  const cliInputs = [
    {
      domain: "alpha",
      backlog,
      queued: files[0]?.queue ?? [],
      ended: new Map([["s-ended", "2026-01-02T00:00:00Z"]]),
      unreachable: ["machine-down"],
    },
  ];
  const cliSummary = summarizeFleetAttention(cliInputs, terminals);
  const hybridSummary = summarizeFleetAttention(attentionInputsFromFiles(files), terminals);

  expect(hybridSummary).toEqual(cliSummary);
  expect(hybridSummary.counts).toEqual({ asks: 0, delegates: 2, queued: 1, unreachable: 1 });
  expect(files[0]?.outbox).toEqual([{ id: "1", kind: "started", attrs: {}, fields: {}, text: "" }]);
});
