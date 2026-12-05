import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FINDING_DETAIL_SHAPE } from "./lib/backlog-store/schema.ts";
import {
  cliEnv,
  COORDINATOR,
  eachBackend,
  FINDING_DETAIL,
  readState,
  removeAfterAll,
  stateSnapshot,
  tempDir,
  writeState,
} from "./lib/fixture.ts";
import { keys } from "./lib/state-store.ts";
import { cli } from "./lib/cli-fixture.ts";

const made = removeAfterAll();

eachBackend("coordinate CLI finding add --source", () => {
  it.effect("stores the source and shows it in backlog show and --json", () =>
    Effect.gen(function* () {
      const state = tempDir("coordinate-finding-source-");
      made.push(state);
      const run = (args: string[]) => cli(args, cliEnv(state, COORDINATOR));
      expect((yield* run(["start", "app"])).exit).toBe(0);
      const added = yield* run([
        "finding",
        "add",
        "brief the push stop point",
        "--kind",
        "opportunity",
        "--source",
        "retro:fix-a",
        "--detail-md",
        FINDING_DETAIL,
        "--domain",
        "app",
        "--json",
      ]);
      expect([added.exit, added.stderr]).toEqual([0, ""]);
      expect(JSON.parse(added.stdout)).toEqual({
        id: "f1",
        kind: "opportunity",
        title: "brief the push stop point",
        detail: null,
        detailMarkdown: FINDING_DETAIL,
        path: null,
        from: null,
        source: "retro:fix-a",
        createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
        status: "open",
        closedAt: null,
        outcome: null,
      });
      expect(
        (yield* run([
          "finding",
          "add",
          "plain",
          "--kind",
          "issue",
          "--detail",
          "text",
          "--domain",
          "app",
        ])).stdout,
      ).toBe("added f2: plain\n");
      const shown = yield* run(["backlog", "show", "--domain", "app"]);
      expect(shown.stdout.split("\n").filter((line) => line.startsWith("- f"))).toEqual([
        "- f1 [opportunity] brief the push stop point (source retro:fix-a)",
        "- f2 [issue] plain",
      ]);
      const json = JSON.parse(
        (yield* run(["backlog", "show", "--domain", "app", "--json"])).stdout,
      );
      expect(
        json.findings.map((finding: { id: string; source?: string }) => [
          finding.id,
          finding.source,
        ]),
      ).toEqual([
        ["f1", "retro:fix-a"],
        ["f2", undefined],
      ]);
      const empty = yield* run([
        "finding",
        "add",
        "blank",
        "--kind",
        "issue",
        "--source",
        " ",
        "--detail-md",
        FINDING_DETAIL,
        "--domain",
        "app",
      ]);
      expect([empty.exit, empty.stdout, empty.stderr]).toEqual([
        1,
        "",
        "refused: source is empty\n",
      ]);
    }),
  );
});

eachBackend("coordinate CLI finding add detail", () => {
  it.effect(
    "refuses a finding without a detail, accepts either form, and names the shape in --help",
    () =>
      Effect.gen(function* () {
        const state = tempDir("coordinate-finding-detail-");
        made.push(state);
        const run = (args: string[]) => cli(args, cliEnv(state, COORDINATOR));
        expect((yield* run(["start", "app"])).exit).toBe(0);
        const bare = yield* run(["finding", "add", "bare", "--kind", "issue", "--domain", "app"]);
        expect([bare.exit, bare.stdout, bare.stderr]).toEqual([
          1,
          "",
          `refused: a finding needs a detail: pass --detail-md with ${FINDING_DETAIL_SHAPE}\n`,
        ]);
        const sectionless = yield* run([
          "finding",
          "add",
          "bare",
          "--kind",
          "issue",
          "--detail-md",
          "no sections",
        ]);
        expect([sectionless.exit, sectionless.stdout, sectionless.stderr]).toEqual([
          1,
          "",
          "refused: a finding's detail needs the sections **What**, **Where**, **Why it matters**, **Suggested fix**; missing **What**, **Where**, **Why it matters**, **Suggested fix**\n",
        ]);
        const partial = yield* run([
          "finding",
          "add",
          "bare",
          "--kind",
          "issue",
          "--detail-md",
          "**What** a\n**Where:** b\n**why it matters** c",
        ]);
        expect([partial.exit, partial.stderr]).toEqual([
          1,
          "refused: a finding's detail needs the sections **What**, **Where**, **Why it matters**, **Suggested fix**; missing **Suggested fix**\n",
        ]);
        const blank = yield* run([
          "finding",
          "add",
          "blank",
          "--kind",
          "issue",
          "--detail-md",
          " ",
        ]);
        expect([blank.exit, blank.stderr]).toEqual([1, "refused: --detail-md is empty\n"]);
        const detail = [
          "**What** the gate hangs",
          "**Where** `bun test`",
          "**Why it matters** blocks landing",
          "**Suggested fix** add a timeout",
        ].join("\n");
        expect(
          (yield* run(["finding", "add", "md", "--kind", "issue", "--detail-md", detail])).stdout,
        ).toBe("added f1: md\n");
        expect(
          (yield* run(["finding", "add", "text", "--kind", "issue", "--detail", "it hangs"]))
            .stdout,
        ).toBe("added f2: text\n");
        const json = JSON.parse((yield* run(["backlog", "show", "--json"])).stdout);
        expect(
          json.findings.map((finding: { detail: string | null; detailMarkdown?: string }) => [
            finding.detail,
            finding.detailMarkdown,
          ]),
        ).toEqual([
          [null, detail],
          ["it hangs", undefined],
        ]);
        const help = yield* run(["finding", "add", "--help"]);
        expect(help.exit).toBe(0);
        expect(`${help.stdout}\n${help.stderr}`.replace(/\s+/g, " ")).toContain(
          FINDING_DETAIL_SHAPE,
        );
      }),
  );
});

eachBackend("coordinate CLI read-only queue and outbox views", () => {
  it.effect(
    "shows capacity entries with per-machine positions and undelivered events, writing nothing",
    () =>
      Effect.gen(function* () {
        const state = tempDir("coordinate-queue-outbox-cli-");
        made.push(state);
        const env = cliEnv(state, { "fleet.role": "coordinator" });
        const run = (args: string[]) => cli(args, env);
        const empty = [
          yield* run(["queue", "show", "--domain", "app", "--json"]),
          yield* run(["watch", "outbox", "--domain", "app", "--json"]),
          yield* run(["queue", "show", "--domain", "app"]),
          yield* run(["watch", "outbox", "--domain", "app"]),
        ].map((result) => [result.exit, result.stdout]);
        expect(empty).toEqual([
          [0, '{"domain":"app","entries":[]}\n'],
          [0, '{"domain":"app","events":[],"unreachable":[]}\n'],
          [0, "no items queued for capacity in app\n"],
          [0, "no undelivered watcher events in app\n"],
        ]);
        const fleetOnly = yield* run(["panel", "snapshot", "--json"]);
        expect(fleetOnly.exit).toBe(0);
        const fleetOnlyPayload = JSON.parse(fleetOnly.stdout);
        expect(fleetOnlyPayload).toMatchObject({
          domains: [],
          attention: {
            ok: true,
            data: { counts: { asks: 0, delegates: 0, queued: 0, unreachable: 0 }, domains: [] },
          },
        });
        const snapshot = yield* run(["panel", "snapshot", "--json", "--domain", "app"]);
        expect(snapshot.exit).toBe(0);
        const snapshotPayload = JSON.parse(snapshot.stdout);
        expect(snapshotPayload.domains).toHaveLength(1);
        expect(snapshotPayload.domains[0]).toMatchObject({
          domain: "app",
          queue: { ok: true, data: { domain: "app", entries: [] } },
          outbox: { ok: true, data: { domain: "app", events: [], unreachable: [] } },
          wiki: { ok: true, data: { domain: "app", pages: [], invalid: [] } },
        });
        expect(snapshotPayload.attention).toMatchObject({
          ok: true,
          data: { counts: expect.any(Object), domains: expect.any(Array) },
        });
        mkdirSync(join(state, "wiki"), { recursive: true });
        writeFileSync(join(state, "wiki", "app"), "not a directory");
        const partial = yield* run(["panel", "snapshot", "--json", "--domain", "app"]);
        expect(partial.exit).toBe(0);
        const partialPayload = JSON.parse(partial.stdout);
        expect(partialPayload.domains[0]).toMatchObject({
          queue: { ok: true, data: { entries: [] } },
          outbox: { ok: true, data: { events: [] } },
          wiki: { ok: false, error: expect.stringContaining("app") },
        });
        expect(partialPayload.attention.ok).toBe(true);
        expect([existsSync(join(state, "capacity")), existsSync(join(state, "watch"))]).toEqual([
          false,
          false,
        ]);

        expect(readState(state, keys.queue("app"))).toBe(null);
        writeState(state, keys.queue("app"), {
          version: 1,
          nextOrder: 4,
          entries: [
            { item: "i3", machine: "local", order: 1 },
            { item: "i5", machine: "box", order: 2 },
            { item: "i7", machine: "local", order: 3 },
          ],
        });
        const queue = stateSnapshot(state, keys.queue("app"));
        mkdirSync(join(state, "watch"));
        const watchState = JSON.stringify({
          outbox: [
            {
              id: "4",
              kind: "settled",
              attrs: { delegate: "fix", address: "t9" },
              fields: { title: "Fix it", wiki: ["a", "b"] },
              text: "verify the report",
            },
            { id: "5", line: "an old line" },
          ],
          nextEventId: 6,
          unreachable: ["box"],
        });
        writeFileSync(join(state, "watch", "app.json"), watchState);

        expect(
          JSON.parse((yield* run(["queue", "show", "--domain", "app", "--json"])).stdout),
        ).toEqual({
          domain: "app",
          entries: [
            { item: "i3", machine: "local", order: 1, position: 1 },
            { item: "i5", machine: "box", order: 2, position: 1 },
            { item: "i7", machine: "local", order: 3, position: 2 },
          ],
        });
        expect((yield* run(["queue", "show", "--domain", "app"])).stdout).toBe(
          [
            "i3 on local, #1 in that machine's queue",
            "i5 on box, #1 in that machine's queue",
            "i7 on local, #2 in that machine's queue",
            "",
          ].join("\n"),
        );
        expect(
          JSON.parse((yield* run(["watch", "outbox", "--domain", "app", "--json"])).stdout),
        ).toEqual({
          domain: "app",
          events: [
            {
              id: "4",
              kind: "settled",
              attrs: { delegate: "fix", address: "t9" },
              fields: { title: "Fix it", wiki: ["a", "b"] },
              text: "verify the report",
            },
            { id: "5", kind: "legacy", attrs: {}, fields: {}, text: "an old line" },
          ],
          unreachable: ["box"],
        });
        expect((yield* run(["watch", "outbox", "--domain", "app"])).stdout).toBe(
          "e4 settled fix t9 Fix it a b: verify the report\ne5 legacy: an old line\n",
        );
        expect([
          stateSnapshot(state, keys.queue("app")),
          readFileSync(join(state, "watch", "app.json"), "utf8"),
        ]).toEqual([queue, watchState]);

        const bad = yield* run(["queue", "show", "--domain", "../x", "--json"]);
        expect(bad.exit).toBe(1);

        // The outbox subcommand leaves the watch loop's own flags reaching its handler.
        const deliver = yield* run(["watch", "--deliver", "--domain", "app"]);
        expect([deliver.exit, deliver.stderr]).toEqual([
          1,
          "refused: watch --deliver requires explicit --domain <domain> and --owner <coordinator address>\n",
        ]);
        delete env.HC_TERMINAL_ID;
        const arm = yield* run(["watch", "--arm", "--domain", "app"]);
        expect([arm.exit, arm.stderr]).toEqual([
          1,
          "refused: HC_TERMINAL_ID is unset: run this in the coordinator terminal\n",
        ]);
      }),
  );
});
