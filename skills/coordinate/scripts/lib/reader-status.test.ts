import { afterAll, expect, it } from "@effect/vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { readDocument } from "./backlog-doc.ts";
import { resolveConfig } from "./config.ts";
import { cliState, eachBackend, writeState } from "./fixture.ts";
import { ITEM_STATUSES } from "./backlog-store/schema.ts";
import { keys } from "./state-store.ts";

const dirs: string[] = [];
const stateDir = () => {
  const path = mkdtempSync(join(tmpdir(), "coordinate-reader-status-"));
  dirs.push(path);
  return path;
};
afterAll(() => {
  for (const path of dirs) rmSync(path, { recursive: true, force: true });
});

const itemFor = (status: (typeof ITEM_STATUSES)[number]) => ({
  id: "i1",
  title: "status compatibility",
  status,
  touches: [],
  decided: [{ text: "Decision", at: "2026-11-30" }],
  ask: null,
  answered: [],
  due: null,
  delegates:
    status === "delegated"
      ? [{ name: "delegate", session: "s1", branch: null, worktree: null, brief: "", report: "" }]
      : [],
  createdAt: "2026-11-30T00:00:00.000Z",
  closedAt: status === "done" || status === "dismissed" ? "2026-11-30T00:00:00.000Z" : null,
  outcome: status === "done" || status === "dismissed" ? "Complete" : null,
});

const backlogFor = (status: (typeof ITEM_STATUSES)[number]) => ({
  schemaVersion: 1,
  domain: "app",
  focus: null,
  legacy: null,
  boundary: { owned: [], adjacent: [] },
  policies: [],
  items: [itemFor(status)],
  findings: [],
  nextId: 2,
  nextPolicyId: 1,
});

eachBackend("reader accepts CLI-writable item statuses", (backend) => {
  it.effect("reads every current status", () =>
    Effect.gen(function* () {
      const state = stateDir();
      cliState(state, backend);
      const config = yield* resolveConfig(
        { backlog_dir: join(state, "md"), state_dir: state },
        "/c",
      );

      for (const status of ITEM_STATUSES) {
        writeState(state, keys.backlog("app"), backlogFor(status));
        const { backlog } = yield* readDocument(config, "app");
        expect(backlog.items.map((item) => item.status)).toEqual([status]);
      }
    }),
  );
});
