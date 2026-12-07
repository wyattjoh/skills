import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, stubProcWith } from "./lib/cli-fixture.ts";
import {
  cliEnv,
  COORDINATOR,
  eachBackend,
  readState,
  removeAfterAll,
  tempDir,
} from "./lib/fixture.ts";
import { keys } from "./lib/state-store.ts";

const made = removeAfterAll();

eachBackend("coordinate CLI waiting indicator refresh", () => {
  it.effect("refreshes after item update, answer, and close with the current count", () =>
    Effect.gen(function* () {
      const state = tempDir("coordinate-indicator-cli-");
      made.push(state);
      const terminals = {
        t9: {
          address: "t9",
          state: "live",
          labels: {
            ...COORDINATOR,
            "coordinate.indicator.waiting": '{"text":"waiting","count":3,"color":"purple"}',
          },
        },
      };
      const env = cliEnv(state, COORDINATOR, undefined, terminals, {
        "fleet.domain=app": [{ address: "t9", state: "live" }],
      });
      const { HC_TERMINAL_ID: _unset, ...outside } = env;
      const run = (args: string[], childEnv: Record<string, string> = outside) =>
        cli(args, childEnv);
      expect((yield* cli(["start", "app"], { ...env, HC_TERMINAL_ID: "t9" })).exit).toBe(0);
      for (let index = 1; index <= 3; index++) {
        expect((yield* run(["item", "add", `item ${index}`, "--domain", "app"], env)).exit).toBe(0);
        expect(
          (yield* run(
            [
              "item",
              "update",
              `i${index}`,
              "--status",
              "waiting-user",
              "--ask",
              `Question ${index}?`,
              "--domain",
              "app",
            ],
            env,
          )).exit,
        ).toBe(0);
      }
      writeFileSync(join(state, "bin", "calls.log"), "");

      // Moving the item to Open does not resolve its question, which the panel still lists.
      expect(
        (yield* run(["item", "update", "i1", "--status", "open", "--domain", "app"])).exit,
      ).toBe(0);
      expect((yield* run(["item", "answer", "i2", "Yes", "--domain", "app"])).exit).toBe(0);
      expect(
        (yield* run(["item", "close", "i3", "--outcome-md", "Done", "--domain", "app"])).exit,
      ).toBe(0);
      expect(
        (yield* run(["item", "close", "i1", "--outcome-md", "Done", "--domain", "app"])).exit,
      ).toBe(0);

      const calls = readFileSync(join(state, "bin", "calls.log"), "utf8");
      const labelCalls = calls
        .split("\n")
        .filter((line) => line.startsWith("label t9 coordinate.indicator.waiting="));
      expect(labelCalls).toHaveLength(3);
      expect(labelCalls[0]).toContain('"count":2');
      expect(labelCalls[1]).toContain('"count":1');
      expect(labelCalls[2]).toBe("label t9 coordinate.indicator.waiting= --json");
    }),
  );

  it.effect("keeps an item answer successful when updating the label fails", () =>
    Effect.gen(function* () {
      const state = tempDir("coordinate-indicator-best-effort-");
      made.push(state);
      const terminals = {
        t9: { address: "t9", state: "live", labels: COORDINATOR },
      };
      const env = cliEnv(state, COORDINATOR, undefined, terminals, {
        "fleet.domain=app": [{ address: "t9", state: "live" }],
      });
      const { HC_TERMINAL_ID: _unset, ...outside } = env;
      const run = (args: string[], childEnv: Record<string, string> = outside) =>
        cli(args, childEnv);
      expect((yield* cli(["start", "app"], { ...env, HC_TERMINAL_ID: "t9" })).exit).toBe(0);
      expect((yield* run(["item", "add", "asked", "--domain", "app"], env)).exit).toBe(0);
      expect(
        (yield* run(
          [
            "item",
            "update",
            "i1",
            "--status",
            "waiting-user",
            "--ask",
            "Question?",
            "--domain",
            "app",
          ],
          env,
        )).exit,
      ).toBe(0);
      const failingLabel = stubProcWith(outside, (argv) =>
        argv[0] === "hc" && argv[1] === "label"
          ? {
              exitCode: 1,
              stdout: "",
              stderr: '{"error":{"kind":"failed","message":"label failed"}}',
            }
          : undefined,
      );
      expect(
        (yield* cli(["item", "answer", "i1", "Yes", "--domain", "app"], outside, {
          proc: failingLabel,
        })).exit,
      ).toBe(0);
      expect(readState(state, keys.backlog("app")).items[0].answered[0].answer).toBe("Yes");
    }),
  );
});

eachBackend("coordinate CLI asks", () => {
  it.effect("records multiple item and finding asks while printing complete question prompts", () =>
    Effect.gen(function* () {
      const state = tempDir("coordinate-ask-cli-");
      made.push(state);
      const env = cliEnv(state, COORDINATOR);
      const run = (args: string[]) => cli(args, env);
      expect((yield* run(["start", "app"])).exit).toBe(0);
      expect((yield* run(["item", "add", "choose a store", "--domain", "app"])).exit).toBe(0);
      const first = yield* run([
        "ask",
        "--kind",
        "item",
        "i1",
        "--question",
        "Which store?",
        "--context-md",
        "Need a local database",
        "--option-md",
        "SQLite :: embedded",
        "--option-md",
        "Postgres :: hosted",
        "--rec",
        "SQLite",
        "--why-md",
        "it avoids another service",
        "--domain",
        "app",
      ]);
      expect(first.exit).toBe(0);
      expect(first.stdout).toContain("Open ask a1 on i1:");
      expect(first.stdout).toContain("Question: Which store?");
      expect(first.stdout).toContain("Context: Need a local database");
      expect(first.stdout).toContain("- SQLite: embedded");
      expect(first.stdout).toContain("Recommended: SQLite, it avoids another service");

      const second = yield* run([
        "ask",
        "--kind",
        "item",
        "i1",
        "--question",
        "Should backups be automatic?",
        "--domain",
        "app",
      ]);
      expect(second.exit).toBe(0);
      expect(second.stdout).toContain("Open ask a2 on i1:");
      expect(
        (yield* run([
          "ask-check",
          "--question",
          "Which store?",
          "--question",
          "Should backups be automatic?",
        ])).exit,
      ).toBe(0);
      const unmatched = yield* run(["ask-check", "--question", "Can we proceed?"]);
      expect(unmatched.exit).toBe(1);
      expect(unmatched.stderr).toContain("refused: no open ask matches");
      expect(
        (yield* run([
          "finding",
          "add",
          "review backup policy",
          "--kind",
          "issue",
          "--detail-md",
          "**What**: needs a decision\n\n**Where**: release checklist\n\n**Why it matters**: deployment may miss backups\n\n**Suggested fix**: decide the release requirement",
          "--domain",
          "app",
        ])).exit,
      ).toBe(0);
      const findingAsk = yield* run([
        "ask",
        "--kind",
        "finding",
        "f2",
        "--question",
        "Should this finding block release?",
        "--option-md",
        "Yes",
        "--option-md",
        "No",
        "--rec",
        "No",
        "--domain",
        "app",
      ]);
      expect(findingAsk.exit).toBe(0);
      expect(findingAsk.stdout).toContain("Open ask a3 on f2:");
      const rendered = (yield* run(["backlog", "show", "--domain", "app"])).stdout;
      expect(rendered).toContain("  - ask a1: Which store?");
      expect(rendered).toContain("  - ask a2: Should backups be automatic?");
      expect(rendered).toContain("  - ask a3: Should this finding block release?");
      const askedBacklog = JSON.parse(
        (yield* run(["backlog", "show", "--json", "--domain", "app"])).stdout,
      ) as { findings: { asks?: unknown[] }[] };
      const firstFindingAsk = askedBacklog.findings[0]?.asks?.[0];
      if (firstFindingAsk === undefined) throw new Error("finding ask should be recorded");
      const expectedAsk = JSON.stringify(firstFindingAsk);
      const answered = yield* run([
        "finding",
        "answer",
        "f2",
        "--ask-id",
        "a3",
        "--expected-ask",
        expectedAsk,
        "--answer",
        "Drop",
        "--domain",
        "app",
      ]);
      expect(answered.exit).toBe(0);
      expect(answered.stdout).toContain("answered a3 on f2: Drop");
      const backlog = JSON.parse(
        (yield* run(["backlog", "show", "--json", "--domain", "app"])).stdout,
      ) as {
        items: { asks?: { id: string }[]; ask: unknown; status: string }[];
        findings: { asks?: { id: string }[]; answered?: { id: string; answer?: string }[] }[];
      };
      expect(backlog.items[0]).toMatchObject({
        asks: [{ id: "a1" }, { id: "a2" }],
        status: "waiting-user",
      });
      expect(backlog.findings[0]?.asks).toEqual([]);
      expect(backlog.findings[0]?.answered).toMatchObject([{ id: "a3", answer: "Drop" }]);
    }),
  );
});

eachBackend("coordinate Discuss answers", () => {
  it.effect("keeps finding asks open for Discuss until a real answer", () =>
    Effect.gen(function* () {
      const state = tempDir("coordinate-finding-discuss-");
      made.push(state);
      const run = (args: string[]) => cli(args, cliEnv(state, COORDINATOR));
      expect((yield* run(["start", "app"])).exit).toBe(0);
      expect(
        (yield* run([
          "finding",
          "add",
          "Flaky gate",
          "--kind",
          "issue",
          "--detail-md",
          "**What**: flake\n\n**Where**: tests\n\n**Why it matters**: delays\n\n**Suggested fix**: investigate",
          "--domain",
          "app",
        ])).exit,
      ).toBe(0);
      for (const question of ["Fix first?", "Ship now?"]) {
        expect((yield* run(["ask", "f1", "--question", question, "--domain", "app"])).exit).toBe(0);
      }
      const finding = () => readState(state, keys.backlog("app")).findings[0];
      const original = JSON.stringify(finding().asks[0]);
      const discuss = yield* run([
        "finding",
        "answer",
        "f1",
        "--ask-id",
        "a1",
        "--expected-ask",
        original,
        "--answer",
        "Discuss: compare options",
        "--domain",
        "app",
      ]);
      expect([discuss.exit, discuss.stdout]).toEqual([
        0,
        "discussion requested for a1 on f1: Discuss: compare options\n",
      ]);
      expect(finding().asks).toMatchObject([
        { id: "a1", discuss: { note: "compare options" } },
        { id: "a2", discuss: null },
      ]);
      expect(finding().answered ?? []).toEqual([]);
      expect(finding().discussions).toMatchObject([
        { text: 'Discuss "Fix first?": compare options' },
      ]);
      const stale = yield* run([
        "finding",
        "answer",
        "f1",
        "--ask-id",
        "a1",
        "--expected-ask",
        original,
        "--answer",
        "Yes",
        "--domain",
        "app",
      ]);
      expect(stale.exit).toBe(1);
      expect(stale.stderr).toContain("ask changed; refresh it before answering");
      expect(
        (yield* run([
          "finding",
          "answer",
          "f1",
          "--ask-id",
          "a1",
          "--answer",
          "Discuss",
          "--domain",
          "app",
        ])).exit,
      ).toBe(0);
      expect(finding().asks[0].discuss.note).toBe("");
      expect(
        (yield* run([
          "finding",
          "answer",
          "f1",
          "--ask-id",
          "a1",
          "--answer",
          "Yes",
          "--domain",
          "app",
        ])).exit,
      ).toBe(0);
      expect(finding().asks).toMatchObject([{ id: "a2" }]);
      expect(finding().answered).toMatchObject([{ id: "a1", answer: "Yes", discuss: null }]);
    }),
  );

  it.effect(
    "keeps the ask open through both answer commands and clears discussion on revision or answer",
    () =>
      Effect.gen(function* () {
        const state = tempDir("coordinate-discuss-");
        made.push(state);
        const env = cliEnv(state, COORDINATOR);
        const run = (args: string[]) => cli(args, env);

        expect((yield* run(["start", "app"])).exit).toBe(0);
        expect((yield* run(["item", "add", "pick a store", "--domain", "app"])).exit).toBe(0);
        expect(
          (yield* run([
            "item",
            "update",
            "i1",
            "--status",
            "waiting-user",
            "--ask",
            "Which store?",
            "--option",
            "A",
            "--option",
            "B",
            "--domain",
            "app",
          ])).exit,
        ).toBe(0);

        expect(
          (yield* run(["item", "answer", "--domain", "app", "i1", "Discuss: compare migrations"]))
            .exit,
        ).toBe(0);
        const backlog = () => readState(state, keys.backlog("app"));
        const discussedByAnswer = backlog().items[0];
        expect(discussedByAnswer.status).toBe("waiting-user");
        expect(discussedByAnswer.ask.discuss.note).toBe("compare migrations");
        expect(discussedByAnswer.ask.discuss.at).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(discussedByAnswer.answered).toEqual([]);

        expect(
          (yield* run([
            "item",
            "update",
            "i1",
            "--status",
            "waiting-user",
            "--ask",
            "Revised question?",
            "--option",
            "C",
            "--domain",
            "app",
          ])).exit,
        ).toBe(0);
        expect(backlog().items[0].ask.discuss).toBe(null);

        expect(
          (yield* run(["item", "update", "i1", "--answer", "Discuss", "--domain", "app"])).exit,
        ).toBe(0);
        const discussedByUpdate = backlog().items[0];
        expect(discussedByUpdate.status).toBe("waiting-user");
        expect(discussedByUpdate.ask.discuss.note).toBe("");
        expect(discussedByUpdate.answered).toEqual([]);

        expect((yield* run(["item", "answer", "--domain", "app", "i1", "C"])).exit).toBe(0);
        const answered = backlog().items[0];
        expect(answered.ask).toBe(null);
        expect(answered.answered[0]).toMatchObject({ discuss: null, answer: "C" });
      }),
  );
});
