import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inProcessSandbox } from "./lib/cli-fixture.ts";
import { FAKE_HOME, removeAfterAll } from "./lib/fixture.ts";

const sandbox = inProcessSandbox(removeAfterAll());

describe("coordinate CLI on the herdr-doc backend", () => {
  it.effect("keeps the shared documents on the home and lists the domains in an index", () =>
    Effect.gen(function* () {
      const { run, cores, startOtherDomain } = sandbox("herdr-doc", "coordinate-backend-docs-");
      expect((yield* run(["start", "app"])).exit).toBe(0);
      expect((yield* startOtherDomain("web")).exit).toBe(0);
      expect((yield* run(["item", "add", "fix parser", "--domain", "app"])).exit).toBe(0);
      const docs = cores().docs[FAKE_HOME] ?? {};
      expect(Object.keys(docs).toSorted()).toEqual([
        "cs.b.app",
        "cs.b.web",
        "cs.domains",
        "cs.k.app",
        "cs.k.web",
      ]);
      expect(docs["cs.domains"]?.value).toEqual({ domains: ["app", "web"] });
      expect(
        (docs["cs.b.app"] as { value: { items: Array<{ title: string }> } }).value.items.map(
          (item) => item.title,
        ),
      ).toEqual(["fix parser"]);
    }),
  );

  it.effect(
    "names every document under state_prefix, so a test namespace never touches cs. names",
    () =>
      Effect.gen(function* () {
        const { state, run, cores } = sandbox("herdr-doc", "coordinate-backend-prefix-");
        const configFile = join(state, "config.json");
        const config = JSON.parse(readFileSync(configFile, "utf8")) as Record<string, unknown>;
        writeFileSync(configFile, JSON.stringify({ ...config, state_prefix: "ct9f8e7d." }));
        expect((yield* run(["start", "app"])).exit).toBe(0);
        expect((yield* run(["item", "add", "fix parser", "--domain", "app"])).exit).toBe(0);
        const listed = yield* run(["backlog", "list", "--json"]);
        expect([
          listed.exit,
          (JSON.parse(listed.stdout) as { domains: { domain: string }[] }).domains.map(
            (entry) => entry.domain,
          ),
        ]).toEqual([0, ["app"]]);
        expect(Object.keys(cores().docs[FAKE_HOME] ?? {}).toSorted()).toEqual([
          "ct9f8e7d.b.app",
          "ct9f8e7d.domains",
          "ct9f8e7d.k.app",
        ]);
      }),
  );

  it.effect("refuses with exit 1 after three lost write races", () =>
    Effect.gen(function* () {
      const { run, cores, setCores } = sandbox("herdr-doc", "coordinate-backend-race-");
      expect((yield* run(["start", "app"])).exit).toBe(0);
      const before = cores().docs[FAKE_HOME]?.["cs.b.app"]?.version ?? 0;
      setCores((current) => {
        current.contended = ["cs.b.app"];
      });
      const added = yield* run(["item", "add", "fix parser", "--domain", "app"]);
      expect([added.exit, added.stdout, added.stderr]).toEqual([
        1,
        "",
        `refused: herdr-doc://${FAKE_HOME}/cs.b.app kept changing: 3 attempts lost a write race; run the command again\n`,
      ]);
      // Each attempt lost to the other writer once.
      expect(cores().docs[FAKE_HOME]?.["cs.b.app"]?.version).toBe(before + 3);
    }),
  );

  it.effect("exits 2 naming the home when it is unreachable, for reads and writes", () =>
    Effect.gen(function* () {
      const { run, setCores } = sandbox("herdr-doc", "coordinate-backend-offline-");
      expect((yield* run(["start", "app"])).exit).toBe(0);
      setCores((current) => {
        current.machines[FAKE_HOME] = "down";
      });
      const refusal = `could not check: StoreOffline: the state home ${FAKE_HOME} is unreachable (${FAKE_HOME} is unreachable: cannot reach ${FAKE_HOME}); shared state was not read or written\n`;
      const results = yield* Effect.all([
        run(["backlog", "show", "--domain", "app"]),
        run(["item", "add", "fix parser", "--domain", "app"]),
        run(["status", "--domain", "app"]),
      ]);
      expect(results.map((result) => [result.exit, result.stdout, result.stderr])).toEqual([
        [2, "", refusal],
        [2, "", refusal],
        [2, "", refusal],
      ]);
    }),
  );

  it.effect("refuses a domain whose document name would pass Herdr's 32-character limit", () =>
    Effect.gen(function* () {
      const { run } = sandbox("herdr-doc", "coordinate-backend-long-");
      const domain = "a-domain-name-that-is-too-long";
      const started = yield* run(["start", domain]);
      expect([started.exit, started.stderr]).toEqual([
        1,
        `refused: domain ${domain} cannot be stored in the herdr-doc backend: cs.b.${domain} is 35 characters, over Herdr's 32-character document name limit\n`,
      ]);
    }),
  );
});
