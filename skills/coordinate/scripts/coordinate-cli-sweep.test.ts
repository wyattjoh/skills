import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { inProcessSandbox } from "./lib/cli-fixture.ts";
import { initRepo, removeAfterAll } from "./lib/fixture.ts";

const made = removeAfterAll();
const sandbox = inProcessSandbox(made);

describe("coordinate sweep report remote checkouts", () => {
  it.effect("warns that remote checkouts were skipped when the backlog cannot be read", () =>
    Effect.gen(function* () {
      const { state, run } = sandbox("coordinate-sweep-skipped-");
      const repo = initRepo();
      made.push(repo);
      const report = yield* run(["sweep", "report", repo, "--domain", "ghost"]);
      expect([report.exit, report.stdout, report.stderr]).toEqual([
        0,
        `INFO  PRs for ${repo} unknown: no remote\n`,
        `warning: remote checkouts skipped: no backlog for ghost at ${state}/backlogs/ghost.json; run coordinate start ghost\n`,
      ]);
    }),
  );
});
