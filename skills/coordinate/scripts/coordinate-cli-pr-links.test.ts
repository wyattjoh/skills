import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FAKE_CORE } from "./lib/proc.ts";
import { cli, stubProcWith } from "./lib/cli-fixture.ts";
import { cliEnv, COORDINATOR, eachBackend, removeAfterAll, tempDir } from "./lib/fixture.ts";

const made = removeAfterAll();
const URL = "https://github.com/a/b/pull/7";

const setup = (prefix: string) => {
  const state = tempDir(prefix);
  made.push(state);
  const env = cliEnv(state, COORDINATOR);
  const configPath = join(state, "config.json");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  writeFileSync(configPath, JSON.stringify({ ...config, state_home: FAKE_CORE }));
  const forge = { fail: false, calls: 0 };
  const proc = stubProcWith(env, (argv) => {
    if (argv[0] !== "gh") return undefined;
    forge.calls++;
    if (forge.fail) return { exitCode: 1, stdout: "", stderr: "unavailable" };
    if (argv[1] === "pr")
      return {
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({
          state: "OPEN",
          reviewDecision: "",
          statusCheckRollup: [],
          url: URL,
        }),
      };
    return { exitCode: 0, stderr: "", stdout: `HTTP/1.1 200 OK\r\n\r\n[]` };
  });
  const run = (args: string[]) => cli(args, env, { proc });
  const subscribed = (domain = "app") =>
    Effect.map(run(["pr", "list", "--json", "--domain", domain]), (out) =>
      (JSON.parse(out.stdout) as { pr: string; linked?: true }[]).map(({ pr, linked }) => ({
        pr,
        linked: linked === true,
      })),
    );
  const prsOf = (id: string) =>
    Effect.map(run(["item", "show", id, "--json", "--domain", "app"]), (out) => {
      return (JSON.parse(out.stdout) as { item: { prs: string[] } }).item.prs;
    });
  return { run, forge, subscribed, prsOf };
};

eachBackend("item PR links", () => {
  it.effect("subscribes on link, unsubscribes on close, and subscribes again on reopen", () =>
    Effect.gen(function* () {
      const { run, subscribed, prsOf } = setup("coordinate-pr-links-");
      expect((yield* run(["start", "app"])).exit).toBe(0);
      expect((yield* run(["item", "add", "work", "--domain", "app"])).exit).toBe(0);
      expect(
        (yield* run(["item", "update", "i1", "--pr", "GitHub.com/A/B#7", "--domain", "app"])).exit,
      ).toBe(0);
      expect(yield* subscribed()).toEqual([{ pr: "github.com/a/b#7", linked: true }]);
      expect(yield* prsOf("i1")).toEqual(["github.com/a/b#7"]);
      expect(
        (yield* run(["item", "close", "i1", "--outcome-md", "shipped", "--domain", "app"])).exit,
      ).toBe(0);
      expect(yield* subscribed()).toEqual([]);
      expect(yield* prsOf("i1")).toEqual(["github.com/a/b#7"]);
      expect(
        (yield* run(["item", "update", "i1", "--status", "open", "--domain", "app"])).exit,
      ).toBe(0);
      expect(yield* subscribed()).toEqual([{ pr: "github.com/a/b#7", linked: true }]);
      expect(
        (yield* run(["item", "update", "i1", "--remove-pr", "github.com/a/b#7", "--domain", "app"]))
          .exit,
      ).toBe(0);
      expect(yield* subscribed()).toEqual([]);
    }),
  );

  it.effect("links at item add and dismissing unsubscribes", () =>
    Effect.gen(function* () {
      const { run, subscribed } = setup("coordinate-pr-links-add-");
      expect((yield* run(["start", "app"])).exit).toBe(0);
      expect(
        (yield* run(["item", "add", "work", "--pr", "github.com/a/b#7", "--domain", "app"])).exit,
      ).toBe(0);
      expect(yield* subscribed()).toEqual([{ pr: "github.com/a/b#7", linked: true }]);
      expect(
        (yield* run([
          "item",
          "update",
          "i1",
          "--status",
          "dismissed",
          "--outcome-md",
          "no",
          "--domain",
          "app",
        ])).exit,
      ).toBe(0);
      expect(yield* subscribed()).toEqual([]);
    }),
  );

  it.effect("keeps the subscription while another open item links it", () =>
    Effect.gen(function* () {
      const { run, subscribed } = setup("coordinate-pr-links-shared-");
      expect((yield* run(["start", "app"])).exit).toBe(0);
      for (const title of ["one", "two"])
        expect(
          (yield* run(["item", "add", title, "--pr", "github.com/a/b#7", "--domain", "app"])).exit,
        ).toBe(0);
      expect(
        (yield* run(["item", "close", "i1", "--outcome-md", "x", "--domain", "app"])).exit,
      ).toBe(0);
      expect(yield* subscribed()).toEqual([{ pr: "github.com/a/b#7", linked: true }]);
      expect(
        (yield* run(["item", "close", "i2", "--outcome-md", "x", "--domain", "app"])).exit,
      ).toBe(0);
      expect(yield* subscribed()).toEqual([]);
    }),
  );

  it.effect("keeps a manual subscription, whether made before or after the link", () =>
    Effect.gen(function* () {
      const { run, subscribed } = setup("coordinate-pr-links-manual-");
      expect((yield* run(["start", "app"])).exit).toBe(0);
      expect((yield* run(["pr", "subscribe", "github.com/a/b#7", "--domain", "app"])).exit).toBe(0);
      expect(
        (yield* run(["item", "add", "before", "--pr", "github.com/a/b#7", "--domain", "app"])).exit,
      ).toBe(0);
      expect(yield* subscribed()).toEqual([{ pr: "github.com/a/b#7", linked: false }]);
      expect(
        (yield* run(["item", "close", "i1", "--outcome-md", "x", "--domain", "app"])).exit,
      ).toBe(0);
      expect(yield* subscribed()).toEqual([{ pr: "github.com/a/b#7", linked: false }]);
      expect((yield* run(["pr", "unsubscribe", "github.com/a/b#7", "--domain", "app"])).exit).toBe(
        0,
      );
      expect(
        (yield* run(["item", "add", "after", "--pr", "github.com/a/b#7", "--domain", "app"])).exit,
      ).toBe(0);
      expect(yield* subscribed()).toEqual([{ pr: "github.com/a/b#7", linked: true }]);
      expect((yield* run(["pr", "subscribe", "github.com/a/b#7", "--domain", "app"])).exit).toBe(0);
      expect(yield* subscribed()).toEqual([{ pr: "github.com/a/b#7", linked: false }]);
      expect(
        (yield* run(["item", "close", "i2", "--outcome-md", "x", "--domain", "app"])).exit,
      ).toBe(0);
      expect(yield* subscribed()).toEqual([{ pr: "github.com/a/b#7", linked: false }]);
    }),
  );

  it.effect("keeps the link and reports the subscription unconfirmed when the baseline fails", () =>
    Effect.gen(function* () {
      const { run, forge, subscribed, prsOf } = setup("coordinate-pr-links-fail-");
      expect((yield* run(["start", "app"])).exit).toBe(0);
      expect((yield* run(["item", "add", "work", "--domain", "app"])).exit).toBe(0);
      forge.fail = true;
      const failed = yield* run([
        "item",
        "update",
        "i1",
        "--pr",
        "github.com/a/b#7",
        "--domain",
        "app",
      ]);
      expect(failed.exit).toBe(1);
      expect(failed.stderr.includes("subscription unconfirmed")).toBe(true);
      expect(yield* prsOf("i1")).toEqual(["github.com/a/b#7"]);
      expect(yield* subscribed()).toEqual([]);
      forge.fail = false;
      expect(
        (yield* run(["item", "update", "i1", "--status", "building", "--domain", "app"])).exit,
      ).toBe(0);
      expect(yield* subscribed()).toEqual([]);
      const retried = yield* run([
        "item",
        "update",
        "i1",
        "--pr",
        "github.com/a/b#7",
        "--domain",
        "app",
      ]);
      expect({ exit: retried.exit, stderr: retried.stderr }).toEqual({ exit: 0, stderr: "" });
      expect(yield* subscribed()).toEqual([{ pr: "github.com/a/b#7", linked: true }]);
    }),
  );
});
