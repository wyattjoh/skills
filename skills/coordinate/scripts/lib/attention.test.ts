import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { addItem, emptyBacklog } from "./backlog-store/ops.ts";
import type { Config } from "./config.ts";
import { readFleetAttention } from "./attention.ts";
import { Proc } from "./proc.ts";

test("reads fleet attention from an injected terminal source", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "coordinate-attention-"));
  try {
    const added = addItem(emptyBacklog("alpha", null), {
      title: "Delegated work",
      now: "2026-01-01T00:00:00.000Z",
    });
    if (!added.ok) throw new Error(added.reason);
    const backlog = {
      ...added.backlog,
      items: added.backlog.items.map((item) => ({
        ...item,
        delegates: [
          {
            name: "worker",
            session: "s-worker",
            branch: null,
            worktree: null,
            brief: "",
            report: "",
          },
        ],
      })),
    };
    await mkdir(`${stateDir}/backlogs`, { recursive: true });
    await mkdir(`${stateDir}/capacity`, { recursive: true });
    await mkdir(`${stateDir}/watch`, { recursive: true });
    await writeFile(`${stateDir}/backlogs/alpha.json`, JSON.stringify(backlog));
    await writeFile(
      `${stateDir}/capacity/alpha.json`,
      JSON.stringify({
        version: 1,
        nextOrder: 2,
        entries: [{ item: added.value.id, machine: "box", order: 1 }],
      }),
    );
    await writeFile(
      `${stateDir}/watch/alpha.json`,
      JSON.stringify({ unreachable: ["machine-down"] }),
    );

    let terminalReads = 0;
    const config = { stateDir, stateBackend: "files" } as Config;
    const summary = await Effect.runPromise(
      readFleetAttention(config, () =>
        Effect.sync(() => {
          terminalReads += 1;
          return [
            {
              address: "t-worker",
              state: "live",
              status: "idle",
              labels: { "fleet.session": "s-worker" },
            },
          ];
        }),
      ).pipe(Effect.provide(Proc.layer)),
    );

    expect(terminalReads).toBe(1);
    expect(summary.counts).toEqual({ asks: 0, delegates: 1, queued: 1, unreachable: 1 });
    expect(summary.domains.map(({ domain }) => domain)).toEqual(["alpha"]);
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});
