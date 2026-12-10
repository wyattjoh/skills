import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { inProcessSandbox } from "./lib/cli-fixture.ts";
import { FAKE_HOME, initRepo, removeAfterAll } from "./lib/fixture.ts";

const made = removeAfterAll();
const sandbox = inProcessSandbox(made);

describe("coordinate sweep report remote checkouts", () => {
  it.effect("refuses with exit 2 when the state home is offline", () =>
    Effect.gen(function* () {
      const { run, setCores } = sandbox("herdr-doc", "coordinate-sweep-offline-");
      expect((yield* run(["start", "app"])).exit).toBe(0);
      const repo = initRepo();
      made.push(repo);
      setCores((current) => {
        current.machines[FAKE_HOME] = "down";
      });
      const report = yield* run(["sweep", "report", repo, "--domain", "app"]);
      expect([report.exit, report.stdout, report.stderr]).toEqual([
        2,
        "",
        `could not check: StoreOffline: the state home ${FAKE_HOME} is unreachable (${FAKE_HOME} is unreachable: cannot reach ${FAKE_HOME}); shared state was not read or written\n`,
      ]);
    }),
  );

  it.effect("warns that remote checkouts were skipped when the backlog cannot be read", () =>
    Effect.gen(function* () {
      const { state, run } = sandbox("files", "coordinate-sweep-skipped-");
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
