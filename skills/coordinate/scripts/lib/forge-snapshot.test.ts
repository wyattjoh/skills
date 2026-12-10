import { afterAll, describe, expect, it } from "@effect/vitest";
import { readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { tempDir } from "./fixture.ts";
import {
  readSnapshot,
  SNAPSHOT_TTL_MS,
  writeSnapshot,
  type ForgeSnapshot,
} from "./forge-snapshot.ts";

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

const repo = { host: "github.com", slug: "o/r" };
const now = 1_700_000_000_000;
const snapshot = (at: number): ForgeSnapshot => ({ at, checks: true, history: false, prs: [] });

const state = (): string => {
  const dir = tempDir("coordinate-snapshot-");
  made.push(dir);
  return dir;
};

// Replaces the one snapshot file of `stateDir` with raw `text`.
const corrupt = (stateDir: string, text: string): void => {
  const folder = join(stateDir, "forge-snapshots");
  const files = readdirSync(folder);
  expect(files.length).toBe(1);
  writeFileSync(join(folder, files[0] ?? ""), text);
};

describe("readSnapshot", () => {
  it.effect("returns undefined when nothing was written", () =>
    Effect.gen(function* () {
      expect(yield* readSnapshot(state(), repo, now)).toBeUndefined();
    }),
  );

  it.effect.each<readonly [string, number]>([
    ["written just now", 0],
    ["a second old", 1_000],
    ["one millisecond inside the TTL", SNAPSHOT_TTL_MS - 1],
  ])("reuses a snapshot %s", ([, age]) =>
    Effect.gen(function* () {
      const dir = state();
      const written = snapshot(now - age);
      yield* writeSnapshot(dir, repo, written);
      expect(yield* readSnapshot(dir, repo, now)).toEqual(written);
    }),
  );

  it.effect.each<readonly [string, number]>([
    ["exactly the TTL old", SNAPSHOT_TTL_MS],
    ["older than the TTL", SNAPSHOT_TTL_MS + 1],
    ["a day old", 86_400_000],
  ])("drops a snapshot %s", ([, age]) =>
    Effect.gen(function* () {
      const dir = state();
      yield* writeSnapshot(dir, repo, snapshot(now - age));
      expect(yield* readSnapshot(dir, repo, now)).toBeUndefined();
    }),
  );

  it.effect.each<readonly [string, number]>([
    ["one millisecond ahead of the clock", 1],
    ["an hour ahead of the clock", 3_600_000],
  ])("drops a snapshot dated %s", ([, ahead]) =>
    Effect.gen(function* () {
      const dir = state();
      yield* writeSnapshot(dir, repo, snapshot(now + ahead));
      expect(yield* readSnapshot(dir, repo, now)).toBeUndefined();
    }),
  );

  it.effect.each<readonly [string, string]>([
    ["text that is not JSON", "{not json"],
    ["an empty file", ""],
    ["JSON null", "null"],
    ["a snapshot without a timestamp", JSON.stringify({ checks: true, history: false, prs: [] })],
    ["a timestamp that is a string", JSON.stringify({ at: String(now), prs: [] })],
    ["a snapshot without a PR list", JSON.stringify({ at: now, checks: true, history: false })],
    ["a PR list that is not an array", JSON.stringify({ at: now, prs: {} })],
  ])("drops %s", ([, text]) =>
    Effect.gen(function* () {
      const dir = state();
      yield* writeSnapshot(dir, repo, snapshot(now));
      corrupt(dir, text);
      expect(yield* readSnapshot(dir, repo, now)).toBeUndefined();
    }),
  );

  it.effect("keeps each repository's snapshot apart", () =>
    Effect.gen(function* () {
      const dir = state();
      yield* writeSnapshot(dir, repo, snapshot(now));
      expect(
        yield* readSnapshot(dir, { host: "github.com", slug: "o/other" }, now),
      ).toBeUndefined();
    }),
  );
});
