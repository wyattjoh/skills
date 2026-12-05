import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { cli } from "./lib/cli-fixture.ts";
import { cliEnv, COORDINATOR, eachBackend, removeAfterAll, tempDir } from "./lib/fixture.ts";

const made = removeAfterAll();

eachBackend("coordinate CLI answer notes", () => {
  it.effect("accepts notes for answer and update, renders them, and preserves Discuss", () =>
    Effect.gen(function* () {
      const state = tempDir("coordinate-note-cli-");
      made.push(state);
      const env = cliEnv(state, COORDINATOR);
      const exit = (args: string[]) => Effect.map(cli(args, env), (result) => result.exit);
      const stdout = (args: string[]) => Effect.map(cli(args, env), (result) => result.stdout);
      expect(yield* exit(["start", "app"])).toBe(0);
      expect(yield* exit(["item", "add", "choose", "--domain", "app"])).toBe(0);
      expect(
        yield* exit([
          "item",
          "update",
          "i1",
          "--status",
          "waiting-user",
          "--ask",
          "Which?",
          "--context",
          "Need to choose a store",
          "--option",
          "sqlite :: embedded",
          "--option",
          "json :: already installed",
          "--rec",
          "json",
          "--why",
          "already in use",
          "--domain",
          "app",
        ]),
      ).toBe(0);
      expect(
        yield* exit(["item", "answer", "i1", "yes", "--note", "one\ntwo", "--domain", "app"]),
      ).toBe(0);
      const compact = yield* stdout(["backlog", "show", "--domain", "app"]);
      expect(compact).toMatch(/  - answered \(\d{4}-\d{2}-\d{2}\): Which\? → yes\. Note: one two/);
      const verbose = yield* stdout(["backlog", "show", "--verbose", "--domain", "app"]);
      expect(verbose).toContain("  - answered ask (");
      expect(verbose).toContain("    - context: Need to choose a store");
      expect(verbose).toContain("    - json (recommended: already in use): already installed");
      expect(verbose).toContain("    - sqlite: embedded");
      expect(verbose).toContain("    - answer: yes");
      expect(verbose).toContain("    - answer note: one\ntwo");
      expect(yield* stdout(["backlog", "show", "--json", "--domain", "app"])).toBe(
        yield* stdout(["backlog", "show", "--json", "--verbose", "--domain", "app"]),
      );

      const compactStatus = yield* stdout(["status", "--resume", "--domain", "app"]);
      expect(compactStatus).toMatch(
        /  - answered \(\d{4}-\d{2}-\d{2}\): Which\? → yes\. Note: one two/,
      );
      const verboseStatus = yield* stdout(["status", "--resume", "--verbose", "--domain", "app"]);
      expect(verboseStatus).toContain("  - answered ask (");
      expect(verboseStatus).toContain("    - context: Need to choose a store");
      expect(yield* exit(["item", "update", "i1", "--ask", "Again?", "--domain", "app"])).toBe(0);
      expect(
        yield* exit([
          "item",
          "update",
          "i1",
          "--answer",
          "Discuss",
          "--note",
          "talk more",
          "--domain",
          "app",
        ]),
      ).toBe(0);
      const shown = yield* stdout(["backlog", "show", "--domain", "app"]);
      expect(shown).toContain("discussion requested");
      expect(shown).toContain("talk more");
    }),
  );
});

eachBackend("coordinate CLI Done history", () => {
  it.effect("hides closed items from text views unless --done and keeps JSON unchanged", () =>
    Effect.gen(function* () {
      const state = tempDir("coordinate-done-cli-");
      made.push(state);
      const env = cliEnv(state, COORDINATOR);
      const run = (args: string[]) =>
        Effect.map(cli(args, env), (result) => {
          expect(result.exit).toBe(0);
          return result.stdout;
        });

      yield* run(["start", "app"]);
      yield* run(["item", "add", "closed task", "--domain", "app"]);
      yield* run(["item", "close", "i1", "--outcome", "finished", "--domain", "app"]);
      const closedDate = new Date().toISOString().slice(0, 10);

      const backlog = yield* run(["backlog", "show", "--domain", "app"]);
      expect(backlog.split("## Done\n\n")[1]).toBe(
        "1 closed items hidden (coordinate backlog show --done)\n",
      );
      const backlogWithDone = yield* run(["backlog", "show", "--done", "--domain", "app"]);
      expect(backlogWithDone.split("## Done\n\n")[1]).toBe(
        `- i1 [done ${closedDate}] closed task: finished\n`,
      );

      const status = yield* run(["status", "--resume", "--domain", "app"]);
      expect(status).toContain("1 closed items hidden (coordinate backlog show --done)");
      const statusWithDone = yield* run(["status", "--resume", "--done", "--domain", "app"]);
      expect(statusWithDone).toContain(`- i1 [done ${closedDate}] closed task: finished`);

      const document = JSON.parse(
        yield* run(["backlog", "show", "--json", "--done", "--domain", "app"]),
      );
      expect(document.items[0].status).toBe("done");
    }),
  );
});
