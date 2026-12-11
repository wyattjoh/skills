import { expect, it } from "@effect/vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { addItem, emptyBacklog } from "./backlog-store/ops.ts";
import { resolveConfig } from "./config.ts";
import { readFleetAttention } from "./attention.ts";
import { Proc } from "./proc.ts";

it.effect("reads fleet attention from an injected terminal source", () =>
  Effect.gen(function* () {
    const stateDir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "coordinate-attention-")));
    yield* Effect.gen(function* () {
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
      yield* Effect.promise(() => mkdir(`${stateDir}/backlogs`, { recursive: true }));
      yield* Effect.promise(() => mkdir(`${stateDir}/capacity`, { recursive: true }));
      yield* Effect.promise(() => mkdir(`${stateDir}/watch`, { recursive: true }));
      yield* Effect.promise(() =>
        writeFile(`${stateDir}/backlogs/alpha.json`, JSON.stringify(backlog)),
      );
      yield* Effect.promise(() =>
        writeFile(
          `${stateDir}/capacity/alpha.json`,
          JSON.stringify({
            version: 1,
            nextOrder: 2,
            entries: [{ item: added.value.id, machine: "box", order: 1 }],
          }),
        ),
      );
      yield* Effect.promise(() =>
        writeFile(
          `${stateDir}/watch/alpha.json`,
          JSON.stringify({ unreachable: ["machine-down"] }),
        ),
      );

      let terminalReads = 0;
      const config = yield* resolveConfig({ state_dir: stateDir }, "/c");
      const summary = yield* readFleetAttention(config, () =>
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
      ).pipe(Effect.provide(Proc.layer));

      expect(terminalReads).toBe(1);
      expect(summary.counts).toEqual({ asks: 0, delegates: 1, queued: 1, unreachable: 1 });
      expect(summary.domains.map(({ domain }) => domain)).toEqual(["alpha"]);
    }).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          yield* Effect.promise(() => rm(stateDir, { recursive: true, force: true }));
        }),
      ),
    );
  }),
);
