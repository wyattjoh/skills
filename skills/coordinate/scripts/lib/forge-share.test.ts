import { afterAll, describe, expect, it } from "@effect/vitest";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { resolveConfig } from "./config.ts";
import { tempDir } from "./fixture.ts";
import { readSharedPassBatch } from "./forge-share.ts";
import { fakeProc, ok, type RunOutput } from "./proc.ts";

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

const NOW = Date.parse("2025-01-02T03:04:05Z");
const pr = (n: number) => `github.com/o/r#${n}`;

/** Answers every aliased PR in the batched query as an open PR with no activity. */
const answer =
  (calls: string[][]) =>
  (argv: readonly string[]): RunOutput => {
    calls.push([...argv]);
    const data: Record<string, unknown> = {};
    argv
      .filter((arg) => /^p\d+=/.test(arg))
      .forEach((arg, i) => {
        const n = Number(arg.split("=")[1]);
        data[`r${i}`] = {
          pullRequest: {
            state: "OPEN",
            url: `https://github.com/o/r/pull/${n}`,
            updatedAt: "2025-01-02T03:04:05Z",
            reviewDecision: null,
            reviews: { totalCount: 0 },
            comments: { totalCount: 0 },
            reviewThreads: { totalCount: 0 },
            commits: { nodes: [] },
          },
        };
      });
    return ok(JSON.stringify({ data }));
  };

const numbers = (calls: string[][]) =>
  calls.map((argv) =>
    argv
      .filter((arg) => /^p\d+=/.test(arg))
      .map((arg) => Number(arg.split("=")[1]))
      .toSorted((a, b) => a - b),
  );

const setup = (backend: "files" | "herdr-doc" = "files") =>
  Effect.gen(function* () {
    const state = tempDir("coordinate-forge-share-");
    made.push(state);
    const config = yield* resolveConfig(
      {
        state_dir: state,
        forges: { "github.com": "github" },
        ...(backend === "herdr-doc" ? { state_backend: "herdr-doc", state_home: "home" } : {}),
      },
      "/c",
    );
    const calls: string[][] = [];
    return { state, config, calls, fake: fakeProc(answer(calls)) };
  });

const domainFiles = (
  state: string,
  domain: string,
  subscriptions: { id: string; pr: string; baseline?: unknown }[],
  cursors: Record<string, unknown> = {},
) => {
  mkdirSync(join(state, "backlogs"), { recursive: true });
  mkdirSync(join(state, "watch"), { recursive: true });
  writeFileSync(
    join(state, "backlogs", `${domain}.json`),
    JSON.stringify({ prSubscriptions: subscriptions }),
  );
  writeFileSync(join(state, "watch", `${domain}.json`), JSON.stringify({ prCursors: cursors }));
};

const share = (domain: string, extra: { lockWaitMs?: number } = {}) => ({
  domain,
  passMs: 60_000,
  ...extra,
});

describe("shared forge reads", () => {
  it.effect("serves a second domain's due PRs from the first domain's batch", () =>
    Effect.gen(function* () {
      const { state, config, calls, fake } = yield* setup();
      domainFiles(state, "a", [{ id: "a1", pr: pr(1) }]);
      domainFiles(state, "b", [{ id: "b2", pr: pr(2) }]);
      const first = yield* readSharedPassBatch(config, [{ pr: pr(1) }], NOW, share("a")).pipe(
        Effect.provide(fake.layer),
      );
      const second = yield* readSharedPassBatch(
        config,
        [{ pr: pr(2) }],
        NOW + 30_000,
        share("b"),
      ).pipe(Effect.provide(fake.layer));
      // The first batch covered both domains' PRs; the second domain made no request.
      expect(numbers(calls)).toEqual([[1, 2]]);
      expect([...first.entries.keys()]).toEqual(["github.com/o/r#1"]);
      expect([...second.entries.keys()]).toEqual(["github.com/o/r#2"]);
      expect(second.entries.get("github.com/o/r#2")?.kind).toBe("ok");
    }),
  );

  it.effect("batches again once the shared read is as old as the pass interval", () =>
    Effect.gen(function* () {
      const { state, config, calls, fake } = yield* setup();
      domainFiles(state, "a", [{ id: "a1", pr: pr(1) }]);
      for (const now of [NOW, NOW + 59_999, NOW + 60_000])
        yield* readSharedPassBatch(config, [{ pr: pr(1) }], now, share("a")).pipe(
          Effect.provide(fake.layer),
        );
      expect(numbers(calls)).toEqual([[1], [1]]);
    }),
  );

  it.effect("leaves out other domains' finished PRs and PRs not due within the interval", () =>
    Effect.gen(function* () {
      const { state, config, calls, fake } = yield* setup();
      domainFiles(state, "a", [{ id: "a1", pr: pr(1) }]);
      domainFiles(
        state,
        "b",
        [
          { id: "b2", pr: pr(2) },
          { id: "b3", pr: pr(3) },
          { id: "b4", pr: pr(4) },
          { id: "b5", pr: pr(5) },
          { id: "b6", pr: pr(6), baseline: { status: { state: "closed" } } },
        ],
        {
          b2: { status: { state: "merged" } },
          b3: { status: { state: "open" }, nextAt: NOW + 10 * 60_000 },
          b4: { status: { state: "open" }, nextAt: NOW + 30_000 },
        },
      );
      yield* readSharedPassBatch(config, [{ pr: pr(1) }], NOW, share("a")).pipe(
        Effect.provide(fake.layer),
      );
      expect(numbers(calls)).toEqual([[1, 4, 5]]);
    }),
  );

  it.effect("reads only its own PRs on the herdr-doc backend", () =>
    Effect.gen(function* () {
      const { state, config, calls, fake } = yield* setup("herdr-doc");
      domainFiles(state, "a", [{ id: "a1", pr: pr(1) }]);
      domainFiles(state, "b", [{ id: "b2", pr: pr(2) }]);
      yield* readSharedPassBatch(config, [{ pr: pr(1) }], NOW, share("a")).pipe(
        Effect.provide(fake.layer),
      );
      expect(numbers(calls)).toEqual([[1]]);
    }),
  );

  it.effect("reads for itself, without waiting long, while another watcher holds the lock", () =>
    Effect.gen(function* () {
      const { state, config, calls, fake } = yield* setup();
      const lock = join(state, "forge-batches");
      // Find the lock name by taking and releasing it once.
      yield* readSharedPassBatch(config, [{ pr: pr(1) }], NOW, share("a")).pipe(
        Effect.provide(fake.layer),
      );
      const [lockName] = readdirSync(lock).filter((name) => name.endsWith(".json"));
      const held = join(lock, lockName!.replace(/\.json$/, ".lock"));
      mkdirSync(held);
      writeFileSync(
        join(held, "owner.json"),
        JSON.stringify({ pid: process.pid, hostname: hostname(), token: "t" }),
      );
      const started = Date.now();
      const batch = yield* readSharedPassBatch(
        config,
        [{ pr: pr(1) }],
        NOW + 120_000,
        share("a", { lockWaitMs: 100 }),
      ).pipe(Effect.provide(fake.layer));
      expect(Date.now() - started < 3_000).toBe(true);
      expect(batch.entries.get("github.com/o/r#1")?.kind).toBe("ok");
      expect(numbers(calls)).toEqual([[1], [1]]);
    }),
  );

  it.effect("takes over a lock whose holder died", () =>
    Effect.gen(function* () {
      const { state, config, calls, fake } = yield* setup();
      yield* readSharedPassBatch(config, [{ pr: pr(1) }], NOW, share("a")).pipe(
        Effect.provide(fake.layer),
      );
      const dir = join(state, "forge-batches");
      const [name] = readdirSync(dir).filter((entry) => entry.endsWith(".json"));
      const held = join(dir, name!.replace(/\.json$/, ".lock"));
      mkdirSync(held);
      writeFileSync(
        join(held, "owner.json"),
        JSON.stringify({ pid: 2_000_000_000, hostname: hostname(), token: "dead" }),
      );
      yield* readSharedPassBatch(
        config,
        [{ pr: pr(1) }],
        NOW + 120_000,
        share("a", { lockWaitMs: 2_000 }),
      ).pipe(Effect.provide(fake.layer));
      expect(numbers(calls)).toEqual([[1], [1]]);
      expect(readdirSync(dir).filter((entry) => entry.endsWith(".lock"))).toEqual([]);
    }),
  );

  it.effect("falls back to its own batch when the cache cannot be read", () =>
    Effect.gen(function* () {
      const { state, config, calls, fake } = yield* setup();
      yield* readSharedPassBatch(config, [{ pr: pr(1) }], NOW, share("a")).pipe(
        Effect.provide(fake.layer),
      );
      const dir = join(state, "forge-batches");
      const [name] = readdirSync(dir).filter((entry) => entry.endsWith(".json"));
      writeFileSync(join(dir, name!), "{not json");
      const batch = yield* readSharedPassBatch(
        config,
        [{ pr: pr(1) }],
        NOW + 1_000,
        share("a"),
      ).pipe(Effect.provide(fake.layer));
      expect(batch.entries.get("github.com/o/r#1")?.kind).toBe("ok");
      expect(numbers(calls)).toEqual([[1], [1]]);
    }),
  );

  it.effect("falls back to its own batch when the state dir cannot hold a cache", () =>
    Effect.gen(function* () {
      const { state, config, calls, fake } = yield* setup();
      // A file where the cache folder belongs.
      writeFileSync(join(state, "forge-batches"), "x");
      const batch = yield* readSharedPassBatch(config, [{ pr: pr(1) }], NOW, share("a")).pipe(
        Effect.provide(fake.layer),
      );
      expect(batch.entries.get("github.com/o/r#1")?.kind).toBe("ok");
      expect(numbers(calls)).toEqual([[1]]);
    }),
  );
});
