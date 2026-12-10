import { describe, expect, it, test } from "@effect/vitest";
import { mkdir, writeFile } from "node:fs/promises";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Effect } from "effect";
import { resolveConfig } from "./config.ts";
import { tempDir } from "./fixture.ts";
import { readEnded, removeEnded, writeEnded } from "./fleet.ts";
import { countResume, markSettled, readSession } from "./sessions.ts";
import { lastLint, markLint } from "./wiki.ts";
import { filesPath, filesStore } from "./state-files.ts";
import { storeConformance } from "./state-store-conformance.ts";
import { keys, type StateKey } from "./state-store.ts";

storeConformance("files", () =>
  Effect.sync(() => {
    const stateDir = tempDir("coordinate-store-");
    return {
      store: filesStore(stateDir),
      interfere: (key, value) =>
        Effect.gen(function* () {
          const path = filesPath(stateDir, key);
          yield* Effect.promise(() => mkdir(dirname(path), { recursive: true }));
          yield* Effect.promise(() => writeFile(path, JSON.stringify(value)));
        }),
      offline: undefined,
      // Two coordinators on this host share the state directory; mkdir decides the race.
      rivals: () => [filesStore(stateDir), filesStore(stateDir)],
    };
  }),
);

const written = (key: StateKey, value: unknown) =>
  Effect.gen(function* () {
    const stateDir = tempDir("coordinate-store-");
    const store = filesStore(stateDir);
    yield* Effect.flatMap(store.read(key), (current) => store.write(key, value, current.version));
    return readFileSync(filesPath(stateDir, key), "utf8");
  });

describe("files store", () => {
  it.effect("keeps each document's bytes on disk as they have always been", () =>
    Effect.gen(function* () {
      const value = { a: [1] };
      expect(
        yield* Effect.all(
          [
            written(keys.backlog("app"), value),
            written(keys.policy(), value),
            written(keys.queue("app"), value),
            written(keys.ended("s-1"), value),
            written(keys.session("s-1"), value),
            written(keys.lint("app"), value),
          ],
          { concurrency: "unbounded" },
        ),
      ).toEqual([
        '{\n  "a": [\n    1\n  ]\n}\n',
        '{\n  "a": [\n    1\n  ]\n}\n',
        '{\n  "a": [\n    1\n  ]\n}\n',
        '{\n "a": [\n  1\n ]\n}\n',
        '{\n "a": [\n  1\n ]\n}\n',
        '{"a":[1]}\n',
      ]);
    }),
  );

  test("keeps every document at its path under the state directory", () => {
    expect(
      [
        keys.backlog("app"),
        keys.policy(),
        keys.queue("app"),
        keys.ended("s-1"),
        keys.session("s-1"),
        keys.lint("app"),
      ].map((key) => filesPath("/state", key)),
    ).toEqual([
      "/state/backlogs/app.json",
      "/state/delegate-harness-policy.json",
      "/state/capacity/app.json",
      "/state/ended/s-1.json",
      "/state/sessions/s-1.json",
      "/state/wiki-lint/app.json",
    ]);
  });
});

describe("files store session locking", () => {
  it.effect("keeps every concurrent session update", () =>
    Effect.gen(function* () {
      const stateDir = tempDir("coordinate-store-");
      yield* Effect.all(
        [
          ...Array.from({ length: 12 }, () => countResume(stateDir, "s-1")),
          markSettled(stateDir, "s-1", undefined),
        ],
        { concurrency: "unbounded" },
      );
      const stored = JSON.parse(readFileSync(filesPath(stateDir, keys.session("s-1")), "utf8"));
      expect({ resumes: stored.resumes, counted: stored.counted }).toEqual({
        resumes: 12,
        counted: true,
      });
    }),
  );
});

const corrupt = (key: StateKey) => {
  const stateDir = tempDir("coordinate-store-");
  const path = filesPath(stateDir, key);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "{");
  return { stateDir, path };
};

describe("files store over a corrupt file", () => {
  const record = {
    name: "fix-a",
    task: "fix a",
    domain: "app",
    tab_label: "fix-a",
    session: "s-1",
    program: "claude",
    model: null,
    effort: null,
    cwd: "/tmp",
    repo: null,
    branch: null,
    base_sha: null,
    ended_at: "2026-11-23T00:00:00.000Z",
    quiet_since: null,
    space: false,
    verdict: null,
  };

  it.effect("an ended record is rewritten over a truncated one", () =>
    Effect.gen(function* () {
      const { stateDir, path } = corrupt(keys.ended("s-1"));
      yield* writeEnded(stateDir, record);
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(record);
    }),
  );

  it.effect("a truncated ended record can be removed", () =>
    Effect.gen(function* () {
      const { stateDir, path } = corrupt(keys.ended("s-1"));
      expect((yield* readEnded(stateDir)).skipped).toEqual(["s-1.json"]);
      yield* removeEnded(stateDir, "s-1");
      expect(existsSync(path)).toBe(false);
    }),
  );

  it.effect("a truncated session state is reported and left in place", () =>
    Effect.gen(function* () {
      const { stateDir, path } = corrupt(keys.session("s-1"));
      const messages = [
        (yield* Effect.flip(readSession(stateDir, "s-1"))).message,
        (yield* Effect.flip(countResume(stateDir, "s-1"))).message,
        (yield* Effect.flip(markSettled(stateDir, "s-1", undefined))).message,
      ];
      expect(
        messages.map((text) => text.startsWith(`session state is unreadable: ${path} (`)),
      ).toEqual([true, true, true]);
      expect(readFileSync(path, "utf8")).toBe("{");
    }),
  );

  it.effect("a schema-invalid session state is reported and left in place", () =>
    Effect.gen(function* () {
      const { stateDir, path } = corrupt(keys.session("s-1"));
      writeFileSync(path, '{"session":"s-1","resumes":"many","verdict":null}');
      expect((yield* Effect.flip(countResume(stateDir, "s-1"))).message).toBe(
        `session state does not match its schema: ${path}; fix or remove the file`,
      );
      expect(readFileSync(path, "utf8")).toBe('{"session":"s-1","resumes":"many","verdict":null}');
    }),
  );

  it.effect("an absent session state reads as defaults", () =>
    Effect.gen(function* () {
      const stateDir = tempDir("coordinate-store-");
      expect(yield* readSession(stateDir, "s-1")).toEqual({
        session: "s-1",
        resumes: 0,
        verdict: null,
      });
    }),
  );

  it.effect("the lint clock is recorded over a truncated one", () =>
    Effect.gen(function* () {
      const { stateDir } = corrupt(keys.lint("app"));
      const config = yield* resolveConfig({ state_dir: stateDir }, "config.json");
      yield* markLint(config, "app", "2026-11-23");
      expect(yield* lastLint(config, "app")).toBe("2026-11-23");
    }),
  );
});
