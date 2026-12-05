import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inProcessSandbox } from "./lib/cli-fixture.ts";
import { FAKE_HOME, removeAfterAll } from "./lib/fixture.ts";
import { FAKE_CORE } from "./lib/proc.ts";

const sandbox = inProcessSandbox(removeAfterAll());

describe("coordinate CLI on the herdr-doc backend", () => {
  it.effect("refuses a rename away from the home, whose archive file it would have to move", () =>
    Effect.gen(function* () {
      const { run } = sandbox("herdr-doc", "coordinate-backend-rename-");
      expect((yield* run(["start", "app"])).exit).toBe(0);
      const renamed = yield* run(["backlog", "rename", "web", "--domain", "app"]);
      expect([renamed.exit, renamed.stderr]).toEqual([
        1,
        `refused: app's archive is a file on the state home that holds herdr-doc://${FAKE_HOME}/cs.b.app; run coordinate backlog rename on that machine\n`,
      ]);
    }),
  );

  it.effect("renames a domain on the home itself, moving its documents and its index entry", () =>
    Effect.gen(function* () {
      const { state, run, cores } = sandbox("herdr-doc", "coordinate-backend-home-");
      const configFile = join(state, "config.json");
      const config = JSON.parse(readFileSync(configFile, "utf8")) as Record<string, unknown>;
      writeFileSync(configFile, JSON.stringify({ ...config, state_home: FAKE_CORE }));
      expect((yield* run(["start", "app"])).exit).toBe(0);
      const renamed = yield* run(["backlog", "rename", "web", "--domain", "app"]);
      expect([renamed.exit, renamed.stderr]).toEqual([0, ""]);
      const docs = cores().docs[FAKE_CORE] ?? {};
      expect([docs["cs.b.app"]?.value, docs["cs.domains"]?.value]).toEqual([
        null,
        { domains: ["web"] },
      ]);
      expect((docs["cs.b.web"] as { value: { domain: string } }).value.domain).toBe("web");
    }),
  );

  it.effect("retries a rename that loses a write race, and refuses with exit 1 after three", () =>
    Effect.gen(function* () {
      const { state, run, cores, setCores, startOtherDomain } = sandbox(
        "herdr-doc",
        "coordinate-backend-rename-race-",
      );
      const configFile = join(state, "config.json");
      const config = JSON.parse(readFileSync(configFile, "utf8")) as Record<string, unknown>;
      writeFileSync(configFile, JSON.stringify({ ...config, state_home: FAKE_CORE }));
      expect((yield* run(["start", "app"])).exit).toBe(0);
      expect((yield* run(["item", "add", "fix parser", "--domain", "app"])).exit).toBe(0);
      setCores((current) => {
        // Not cs.b.app: the old backlog's delete is never retried (the next test).
        current.races = { "cs.b.web": 2, "cs.domains": 2 };
      });
      const renamed = yield* run(["backlog", "rename", "web", "--domain", "app"]);
      expect([renamed.exit, renamed.stderr]).toEqual([0, ""]);
      const docs = cores().docs[FAKE_CORE] ?? {};
      expect([docs["cs.b.app"]?.value, docs["cs.domains"]?.value]).toEqual([
        null,
        { domains: ["web"] },
      ]);
      expect(
        (docs["cs.b.web"] as { value: { domain: string; items: Array<{ title: string }> } }).value,
      ).toMatchObject({ domain: "web", items: [{ title: "fix parser" }] });

      expect((yield* startOtherDomain("ops")).exit).toBe(0);
      setCores((current) => {
        current.contended = ["cs.b.api"];
      });
      const refused = yield* run(["backlog", "rename", "api", "--domain", "ops"]);
      expect([refused.exit, refused.stdout, refused.stderr]).toEqual([
        1,
        "",
        `refused: herdr-doc://${FAKE_CORE}/cs.b.api kept changing: 3 attempts lost a write race; run the command again\n`,
      ]);
    }),
  );

  it.effect("refuses a rename whose old backlog changed after the copy, keeping that edit", () =>
    Effect.gen(function* () {
      const { state, run, cores, setCores } = sandbox(
        "herdr-doc",
        "coordinate-backend-rename-edit-",
      );
      const configFile = join(state, "config.json");
      const config = JSON.parse(readFileSync(configFile, "utf8")) as Record<string, unknown>;
      writeFileSync(configFile, JSON.stringify({ ...config, state_home: FAKE_CORE }));
      expect((yield* run(["start", "app"])).exit).toBe(0);
      const stored = cores().docs[FAKE_CORE]?.["cs.b.app"];
      if (stored === undefined) throw new Error("app has no backlog on the home");
      const edited = { ...(stored.value as Record<string, unknown>), focus: "edited mid-rename" };
      setCores((current) => {
        current.interject = { "cs.b.app": edited };
      });
      const renamed = yield* run(["backlog", "rename", "web", "--domain", "app"]);
      expect([renamed.exit, renamed.stdout, renamed.stderr]).toEqual([
        1,
        "",
        `refused: herdr-doc://${FAKE_CORE}/cs.b.app changed while the command ran; run the command again\n`,
      ]);
      const docs = cores().docs[FAKE_CORE] ?? {};
      expect([docs["cs.b.app"]?.value, docs["cs.b.app"]?.version]).toEqual([
        edited,
        stored.version + 1,
      ]);
    }),
  );
});
