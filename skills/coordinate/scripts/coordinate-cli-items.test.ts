import { expect, it } from "bun:test";
import {
  cliEnv,
  COORDINATOR,
  coordinateCli as cli,
  eachBackend,
  removeAfterAll,
  tempDir,
  type CliResult as Result,
} from "./lib/fixture.ts";

const made = removeAfterAll();

eachBackend("coordinate CLI answer notes", () => {
  it("accepts notes for answer and update, renders them, and preserves Discuss", () => {
    const state = tempDir("coordinate-note-cli-");
    made.push(state);
    const env = cliEnv(state, COORDINATOR);
    const run = (args: string[]): Result => {
      const result = Bun.spawnSync(["bun", cli, ...args], {
        env,
        stdout: "pipe",
        stderr: "pipe",
        timeout: 10_000,
      });
      return {
        args,
        exit: result.exitCode ?? 1,
        stdout: result.stdout.toString(),
        stderr: result.stderr.toString(),
      };
    };
    expect(run(["start", "app"]).exit).toBe(0);
    expect(run(["item", "add", "choose", "--domain", "app"]).exit).toBe(0);
    expect(
      run([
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
      ]).exit,
    ).toBe(0);
    expect(run(["item", "answer", "i1", "yes", "--note", "one\ntwo", "--domain", "app"]).exit).toBe(
      0,
    );
    const compact = run(["backlog", "show", "--domain", "app"]).stdout;
    expect(compact).toMatch(/  - answered \(\d{4}-\d{2}-\d{2}\): Which\? → yes\. Note: one two/);
    const verbose = run(["backlog", "show", "--verbose", "--domain", "app"]).stdout;
    expect(verbose).toContain("  - answered ask (");
    expect(verbose).toContain("    - context: Need to choose a store");
    expect(verbose).toContain("    - json (recommended: already in use): already installed");
    expect(verbose).toContain("    - sqlite: embedded");
    expect(verbose).toContain("    - answer: yes");
    expect(verbose).toContain("    - answer note: one\ntwo");
    expect(run(["backlog", "show", "--json", "--domain", "app"]).stdout).toBe(
      run(["backlog", "show", "--json", "--verbose", "--domain", "app"]).stdout,
    );

    const compactStatus = run(["status", "--resume", "--domain", "app"]).stdout;
    expect(compactStatus).toMatch(
      /  - answered \(\d{4}-\d{2}-\d{2}\): Which\? → yes\. Note: one two/,
    );
    const verboseStatus = run(["status", "--resume", "--verbose", "--domain", "app"]).stdout;
    expect(verboseStatus).toContain("  - answered ask (");
    expect(verboseStatus).toContain("    - context: Need to choose a store");
    expect(run(["item", "update", "i1", "--ask", "Again?", "--domain", "app"]).exit).toBe(0);
    expect(
      run(["item", "update", "i1", "--answer", "Discuss", "--note", "talk more", "--domain", "app"])
        .exit,
    ).toBe(0);
    const shown = run(["backlog", "show", "--domain", "app"]).stdout;
    expect(shown).toContain("discussion requested");
    expect(shown).toContain("talk more");
  }, 30_000);
});

eachBackend("coordinate CLI Done history", () => {
  it("hides closed items from text views unless --done and keeps JSON unchanged", () => {
    const state = tempDir("coordinate-done-cli-");
    made.push(state);
    const env = cliEnv(state, COORDINATOR);
    const run = (args: string[]): string => {
      const result = Bun.spawnSync(["bun", cli, ...args], {
        env,
        stdout: "pipe",
        stderr: "pipe",
        timeout: 10_000,
      });
      expect(result.exitCode).toBe(0);
      return result.stdout.toString();
    };

    run(["start", "app"]);
    run(["item", "add", "closed task", "--domain", "app"]);
    run(["item", "close", "i1", "--outcome", "finished", "--domain", "app"]);
    const closedDate = new Date().toISOString().slice(0, 10);

    const backlog = run(["backlog", "show", "--domain", "app"]);
    expect(backlog.split("## Done\n\n")[1]).toBe(
      "1 closed items hidden (coordinate backlog show --done)\n",
    );
    const backlogWithDone = run(["backlog", "show", "--done", "--domain", "app"]);
    expect(backlogWithDone.split("## Done\n\n")[1]).toBe(
      `- i1 [done ${closedDate}] closed task: finished\n`,
    );

    const status = run(["status", "--resume", "--domain", "app"]);
    expect(status).toContain("1 closed items hidden (coordinate backlog show --done)");
    const statusWithDone = run(["status", "--resume", "--done", "--domain", "app"]);
    expect(statusWithDone).toContain(`- i1 [done ${closedDate}] closed task: finished`);

    const document = JSON.parse(run(["backlog", "show", "--json", "--done", "--domain", "app"]));
    expect(document.items[0].status).toBe("done");
  }, 30_000);
});
