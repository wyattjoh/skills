import { expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FAKE_CORE, Proc } from "./lib/proc.ts";
import { cli, stubProc, stubProcWith } from "./lib/cli-fixture.ts";
import {
  cliEnv,
  COORDINATOR,
  eachBackend,
  removeAfterAll,
  tempDir,
  readState,
  writeState,
} from "./lib/fixture.ts";
import { keys } from "./lib/state-store.ts";
import {
  emptyBacklog,
  addPrSubscription,
  removePrSubscription,
  requestPrRecheck,
} from "./lib/backlog-store/ops.ts";
import { unsubscribedLinks } from "./lib/backlog-store/pr-links.ts";
import { validateBacklog } from "./lib/backlog-store/schema.ts";

const made = removeAfterAll();
const status = {
  state: "open",
  checks: "none",
  review: "none",
  url: "https://github.com/a/b/pull/7",
} as const;

eachBackend("PR subscriptions", () => {
  it.effect(
    "captures a baseline, preserves it through mutations and rename, and creates a new generation on readd",
    () =>
      Effect.gen(function* () {
        const state = tempDir("coordinate-pr-subscriptions-");
        made.push(state);
        const env = cliEnv(state, COORDINATOR);
        const configPath = join(state, "config.json");
        const config = JSON.parse(readFileSync(configPath, "utf8"));
        writeFileSync(configPath, JSON.stringify({ ...config, state_home: FAKE_CORE }));
        let calls = 0;
        let fail = false;
        const proc = stubProcWith(env, (argv) => {
          if (argv[0] !== "gh") return undefined;
          calls++;
          if (fail) return { exitCode: 1, stdout: "", stderr: "unavailable" };
          if (argv[1] === "pr")
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                state: "OPEN",
                reviewDecision: "",
                statusCheckRollup: [],
                isDraft: true,
                url: status.url,
              }),
            };
          const rows = argv.at(-1)?.includes("/reviews?")
            ? [
                {
                  id: 5,
                  state: "APPROVED",
                  submitted_at: "2026-01-01T00:00:00Z",
                  user: { login: "alice" },
                  html_url: status.url,
                },
              ]
            : [];
          return {
            exitCode: 0,
            stderr: "",
            stdout: `HTTP/1.1 200 OK\r\n\r\n${JSON.stringify(rows)}`,
          };
        });
        const run = (args: string[]) => cli(args, env, { proc });
        expect((yield* run(["start", "app"])).exit).toBe(0);
        expect(
          (yield* run(["pr", "subscribe", "GITHUB.COM/A/B#7", "--domain", "app"])).stdout,
        ).toBe("subscribed to github.com/a/b#7\n");
        expect(calls).toBe(4);
        const first = JSON.parse((yield* run(["pr", "list", "--json", "--domain", "app"])).stdout);
        expect(first).toEqual([
          {
            id: expect.stringMatching(/^[0-9a-f-]{36}$/),
            pr: "github.com/a/b#7",
            baseline: { status: { ...status, draft: true }, ids: ["review:5"] },
            status: { ...status, draft: true },
            statusSource: "baseline",
            paceReason: "not yet checked",
          },
        ]);
        fail = true;
        expect(
          (yield* run(["pr", "subscribe", "github.com/a/B#7", "--domain", "app"])).stdout,
        ).toBe("already subscribed to github.com/a/b#7\n");
        expect(calls).toBe(4);
        expect((yield* run(["pr", "subscribe", "github.com/a/b#8", "--domain", "app"])).exit).toBe(
          2,
        );
        expect(
          JSON.parse((yield* run(["pr", "list", "--json", "--domain", "app"])).stdout),
        ).toEqual(first);
        expect((yield* run(["item", "add", "other work", "--domain", "app"])).exit).toBe(0);
        expect((yield* run(["backlog", "rename", "web", "--domain", "app"])).exit).toBe(0);
        expect(
          JSON.parse((yield* run(["pr", "list", "--json", "--domain", "web"])).stdout),
        ).toEqual(first);
        expect(
          (yield* run(["pr", "unsubscribe", "github.com/A/B#7", "--domain", "web"])).exit,
        ).toBe(0);
        expect(
          (yield* run(["pr", "unsubscribe", "github.com/a/b#7", "--domain", "web"])).exit,
        ).toBe(1);
        fail = false;
        expect((yield* run(["pr", "subscribe", "github.com/a/b#7", "--domain", "web"])).exit).toBe(
          0,
        );
        const second = JSON.parse((yield* run(["pr", "list", "--json", "--domain", "web"])).stdout);
        expect(second[0].id === first[0].id).toBe(false);
        expect(second[0].baseline).toEqual(first[0].baseline);
        expect(second[0].statusSource).toBe("baseline");
        const merged = { ...status, state: "merged", url: "https://github.com/a/b/pull/7#m" };
        mkdirSync(join(state, "watch"), { recursive: true });
        writeFileSync(
          join(state, "watch", "web.json"),
          JSON.stringify({
            prCursors: {
              [second[0].id]: { pr: second[0].pr, status: merged, ids: [], error: null },
            },
          }),
        );
        const watched = JSON.parse(
          (yield* run(["pr", "list", "--json", "--domain", "web"])).stdout,
        );
        expect([watched[0].status, watched[0].statusSource, watched[0].baseline]).toEqual([
          merged,
          "watch",
          second[0].baseline,
        ]);
        expect([watched[0].paceReason, watched[0].nextCheckAt]).toEqual([
          "not polled: merged",
          undefined,
        ]);
        writeFileSync(
          join(state, "watch", "web.json"),
          JSON.stringify({
            prCursors: {
              [second[0].id]: {
                pr: second[0].pr,
                status: { ...status, checks: "pending" },
                ids: [],
                error: null,
                polledAt: Date.parse("2026-01-01T00:00:00Z"),
                nextAt: Date.parse("2026-01-01T00:01:00Z"),
              },
            },
          }),
        );
        const pending = JSON.parse(
          (yield* run(["pr", "list", "--json", "--domain", "web"])).stdout,
        );
        expect([pending[0].lastCheckedAt, pending[0].nextCheckAt, pending[0].paceReason]).toEqual([
          "2026-01-01T00:00:00.000Z",
          "2026-01-01T00:01:00.000Z",
          "pending checks",
        ]);
        expect(
          (yield* run(["pr", "subscribe", "https://github.com/a/b/pull/7", "--domain", "web"]))
            .exit,
        ).toBe(1);
      }),
  );

  it.effect("repairs legacy GitHub alias conflicts only with the matching generation id", () =>
    Effect.gen(function* () {
      const state = tempDir("coordinate-pr-repair-");
      made.push(state);
      const env = cliEnv(state, COORDINATOR);
      const run = (args: string[]) => cli(args, env);
      expect((yield* run(["start", "app"])).exit).toBe(0);
      const a = {
        id: "00000000-0000-4000-8000-000000000001",
        pr: "github.com/A/B#7",
        baseline: { status, ids: [] },
      };
      const b = { ...a, id: "00000000-0000-4000-8000-000000000002", pr: "github.com/a/b#7" };
      const key = keys.backlog("app");
      writeState(state, key, { ...readState(state, key), prSubscriptions: [a, b] });
      const ambiguous = yield* run(["pr", "unsubscribe", "github.com/a/b#7", "--domain", "app"]);
      expect(ambiguous.exit).toBe(1);
      expect(ambiguous.stderr).toContain("--id <id>");
      expect(
        (yield* run(["pr", "unsubscribe", "github.com/a/b#7", "--id", "bad", "--domain", "app"]))
          .exit,
      ).toBe(1);
      expect(
        (yield* run(["pr", "unsubscribe", "github.com/a/b#8", "--id", a.id, "--domain", "app"]))
          .exit,
      ).toBe(1);
      expect(
        (yield* run(["pr", "unsubscribe", "github.com/a/b#7", "--id", a.id, "--domain", "app"]))
          .exit,
      ).toBe(0);
      expect(JSON.parse((yield* run(["pr", "list", "--json", "--domain", "app"])).stdout)).toEqual([
        { ...b, status, statusSource: "baseline", paceReason: "not yet checked" },
      ]);
    }),
  );

  it.effect("times out the whole snapshot without recording a subscription", () =>
    Effect.gen(function* () {
      const state = tempDir("coordinate-pr-timeout-");
      made.push(state);
      const env = cliEnv(state, COORDINATOR);
      const started = yield* Deferred.make<void>();
      const proc = Layer.effect(
        Proc,
        Effect.gen(function* () {
          const fallback = yield* Proc;
          return Proc.of({
            run: (argv, options) =>
              argv[0] === "gh"
                ? Effect.andThen(Deferred.succeed(started, undefined), Effect.never)
                : fallback.run(argv, options),
          });
        }),
      ).pipe(Layer.provide(stubProc(env)));
      const run = (args: string[]) => cli(args, env, { proc });
      expect((yield* run(["start", "app"])).exit).toBe(0);
      const pending = yield* Effect.forkChild(
        run(["pr", "subscribe", "github.com/a/b#7", "--domain", "app"]),
      );
      yield* Deferred.await(started);
      yield* TestClock.adjust(120_000);
      const result = yield* Fiber.join(pending);
      expect([result.exit, result.stderr]).toEqual([
        1,
        "refused: timed out fetching the complete baseline for github.com/a/b#7 after 120 seconds; this attempt did not add a subscription\n",
      ]);
      expect((yield* run(["pr", "list", "--json", "--domain", "app"])).stdout).toBe("[]\n");
    }),
  );

  it.effect("an unsubscribe before an in-flight new subscription commits is refused", () =>
    Effect.gen(function* () {
      const state = tempDir("coordinate-pr-inflight-");
      made.push(state);
      const env = cliEnv(state, COORDINATOR);
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const stubs = stubProcWith(env, (argv) => {
        if (argv[0] !== "gh") return undefined;
        return argv[1] === "pr"
          ? {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                state: "OPEN",
                reviewDecision: "",
                statusCheckRollup: [],
                url: status.url,
              }),
            }
          : { exitCode: 0, stderr: "", stdout: "HTTP/1.1 200 OK\r\n\r\n[]" };
      });
      const proc = Layer.effect(
        Proc,
        Effect.gen(function* () {
          const fallback = yield* Proc;
          return Proc.of({
            run: (argv, options) =>
              argv[0] === "gh" && argv[1] === "pr"
                ? Effect.andThen(
                    Deferred.succeed(started, undefined),
                    Effect.andThen(Deferred.await(release), fallback.run(argv, options)),
                  )
                : fallback.run(argv, options),
          });
        }),
      ).pipe(Layer.provide(stubs));
      const run = (args: string[]) => cli(args, env, { proc });
      expect((yield* run(["start", "app"])).exit).toBe(0);
      const pending = yield* Effect.forkChild(
        run(["pr", "subscribe", "github.com/a/b#7", "--domain", "app"]),
      );
      yield* Deferred.await(started);
      expect((yield* run(["pr", "unsubscribe", "github.com/a/b#7", "--domain", "app"])).exit).toBe(
        1,
      );
      yield* Deferred.succeed(release, undefined);
      expect((yield* Fiber.join(pending)).exit).toBe(0);
      expect((yield* run(["pr", "list", "--domain", "app"])).stdout).toBe("github.com/a/b#7\n");
    }),
  );

  it.effect("serializes concurrent subscriptions and unrelated writes", () =>
    Effect.gen(function* () {
      const state = tempDir("coordinate-pr-race-");
      made.push(state);
      const env = cliEnv(state, COORDINATOR);
      const proc = stubProcWith(env, (argv) => {
        if (argv[0] !== "gh") return undefined;
        return argv[1] === "pr"
          ? {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                state: "OPEN",
                reviewDecision: "",
                statusCheckRollup: [],
                url: `https://github.com/a/b/pull/${argv[3]}`,
              }),
            }
          : { exitCode: 0, stderr: "", stdout: "HTTP/1.1 200 OK\r\n\r\n[]" };
      });
      const run = (args: string[]) => cli(args, env, { proc });
      expect((yield* run(["start", "app"])).exit).toBe(0);
      const results = yield* Effect.all(
        [
          run(["pr", "subscribe", "github.com/a/b#1", "--domain", "app"]),
          run(["pr", "subscribe", "github.com/A/B#1", "--domain", "app"]),
          run(["pr", "subscribe", "github.com/a/b#2", "--domain", "app"]),
          run(["item", "add", "concurrent", "--domain", "app"]),
        ],
        { concurrency: "unbounded" },
      );
      expect(results.map((result) => result.exit)).toEqual([0, 0, 0, 0]);
      const document = JSON.parse(
        (yield* run(["backlog", "show", "--json", "--domain", "app"])).stdout,
      );
      expect(document.prSubscriptions.map((entry: { pr: string }) => entry.pr).toSorted()).toEqual([
        "github.com/a/b#1",
        "github.com/a/b#2",
      ]);
      expect(document.items.map((entry: { title: string }) => entry.title)).toEqual(["concurrent"]);
    }),
  );
});

it("validates old records and subscription identities and baselines", () => {
  const backlog = emptyBacklog("app", null);
  expect(validateBacklog(backlog).ok).toBe(true);
  const valid = {
    id: "00000000-0000-4000-8000-000000000001",
    pr: "github.com/a/b#7",
    baseline: { status, ids: ["review:5"] },
  };
  expect(addPrSubscription(backlog, valid).ok).toBe(true);
  for (const subscription of [
    { ...valid, id: "bad" },
    { ...valid, pr: "github.com/a/b#0" },
    { ...valid, baseline: { ...valid.baseline, ids: ["review:5", "review:5"] } },
  ])
    expect(addPrSubscription(backlog, subscription).ok).toBe(false);
  expect(validateBacklog({ ...backlog, prSubscriptions: [valid, valid] }).ok).toBe(false);
  const legacy = { ...valid, pr: "github.com/A/B#7" };
  const old = { ...backlog, prSubscriptions: [legacy] };
  expect(addPrSubscription(old, valid, true)).toEqual({
    ok: true,
    backlog: old,
    value: { subscription: legacy, added: false },
  });
  expect(removePrSubscription(old, valid.pr, true)).toEqual({
    ok: true,
    backlog: { ...backlog, prSubscriptions: [] },
    value: legacy,
  });
  const forgejoOld = { ...backlog, prSubscriptions: [{ ...legacy, pr: "git.example/A/B#7" }] };
  const forgejoNew = {
    ...valid,
    id: "00000000-0000-4000-8000-000000000002",
    pr: "git.example/a/b#7",
  };
  expect(addPrSubscription(forgejoOld, forgejoNew, false).ok).toBe(true);
  expect(removePrSubscription(forgejoOld, forgejoNew.pr, false).ok).toBe(false);
  const conflicting = {
    ...old,
    prSubscriptions: [legacy, { ...valid, id: "00000000-0000-4000-8000-000000000002" }],
  };
  expect(addPrSubscription(conflicting, valid, true).ok).toBe(false);
  expect(removePrSubscription(conflicting, valid.pr, true).ok).toBe(false);
});

eachBackend("PR recheck", () => {
  it.effect("records the request on the backlog and confirms the count", () =>
    Effect.gen(function* () {
      const state = tempDir("coordinate-pr-recheck-");
      made.push(state);
      const env = cliEnv(state, COORDINATOR);
      const run = (args: string[]) => cli(args, env, { proc: stubProc(env) });
      expect((yield* run(["start", "app"])).exit).toBe(0);
      const first = yield* run(["pr", "recheck", "--domain", "app"]);
      expect([first.exit, first.stdout]).toEqual([0, "0 subscriptions marked for recheck\n"]);
      const shown = JSON.parse(
        (yield* run(["backlog", "show", "--json", "--domain", "app"])).stdout,
      );
      expect(shown.prRecheckRequestedAt).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/);
    }),
  );
});

eachBackend("PR recheck subscribes unsubscribed item links", () => {
  it.effect("subscribes a linked PR without one, and records the rest when a fetch fails", () =>
    Effect.gen(function* () {
      const state = tempDir("coordinate-pr-recheck-links-");
      made.push(state);
      const env = cliEnv(state, COORDINATOR);
      const failing = new Set<string>(["1", "2"]);
      const proc = stubProcWith(env, (argv) => {
        if (argv[0] !== "gh") return undefined;
        const number = argv[3] ?? "";
        if (argv[1] === "pr" && failing.has(number))
          return { exitCode: 1, stdout: "", stderr: "unavailable" };
        return argv[1] === "pr"
          ? {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                state: "OPEN",
                reviewDecision: "",
                statusCheckRollup: [],
                url: `https://github.com/a/b/pull/${number}`,
              }),
            }
          : { exitCode: 0, stderr: "", stdout: "HTTP/1.1 200 OK\r\n\r\n[]" };
      });
      const run = (args: string[]) => cli(args, env, { proc });
      const subscriptions = () =>
        Effect.map(run(["backlog", "show", "--json", "--domain", "app"]), (shown) => {
          const document = JSON.parse(shown.stdout);
          return {
            prs: (document.prSubscriptions ?? []).map((entry: { pr: string; linked?: boolean }) => [
              entry.pr,
              entry.linked,
            ]),
            stamp: document.prRecheckRequestedAt,
          };
        });
      expect((yield* run(["start", "app"])).exit).toBe(0);
      expect(
        (yield* run(["item", "add", "linked", "--pr", "github.com/a/b#1", "--domain", "app"])).exit,
      ).toBe(1);
      expect(yield* subscriptions()).toEqual({ prs: [], stamp: undefined });
      failing.delete("1");
      const ok = yield* run(["pr", "recheck", "--domain", "app"]);
      expect([ok.exit, ok.stdout]).toEqual([
        0,
        "1 subscription marked for recheck\nsubscribed github.com/a/b#1\n",
      ]);
      const after = yield* subscriptions();
      expect([after.prs, typeof after.stamp]).toEqual([[["github.com/a/b#1", true]], "string"]);
      expect(
        (yield* run(["item", "add", "second", "--pr", "github.com/a/b#2", "--domain", "app"])).exit,
      ).toBe(1);
      expect(
        (yield* run(["item", "add", "third", "--pr", "github.com/a/b#3", "--domain", "app"])).exit,
      ).toBe(0);
      failing.add("2");
      const mixed = yield* run(["pr", "recheck", "--domain", "app"]);
      expect(mixed.exit).toBe(1);
      expect(mixed.stderr).toContain("2 subscriptions marked for recheck");
      expect(mixed.stderr).toContain("could not subscribe github.com/a/b#2: ");
      const final = yield* subscriptions();
      expect(final.prs.map(([pr]: [string]) => pr).toSorted()).toEqual([
        "github.com/a/b#1",
        "github.com/a/b#3",
      ]);
    }),
  );
});

it("unsubscribedLinks lists open items' PRs with no matching subscription", () => {
  const base = emptyBacklog("app", null);
  const item = (id: string, prs: string[], itemStatus: "open" | "done") =>
    ({
      id,
      title: id,
      status: itemStatus,
      prs,
    }) as unknown as (typeof base.items)[number];
  const backlog = {
    ...base,
    items: [
      item("i1", ["github.com/A/B#7", "git.example/a/b#2", "github.com/a/b#9"], "open"),
      item("i2", ["github.com/a/b#4"], "done"),
    ],
    prSubscriptions: [
      {
        id: "00000000-0000-4000-8000-000000000001",
        pr: "github.com/a/b#7",
        baseline: { status, ids: [] },
      },
    ],
  };
  expect(unsubscribedLinks(backlog, (host) => host === "github.com")).toEqual([
    "git.example/a/b#2",
    "github.com/a/b#9",
  ]);
});

it("requestPrRecheck stamps the document and counts its subscriptions", () => {
  const backlog = emptyBacklog("app", null);
  const sub = {
    id: "00000000-0000-4000-8000-000000000001",
    pr: "github.com/a/b#7",
    baseline: { status, ids: [] },
  };
  const result = requestPrRecheck(
    { ...backlog, prSubscriptions: [sub] },
    "2026-01-01T00:00:00.000Z",
  );
  expect(result).toEqual({
    ok: true,
    backlog: {
      ...backlog,
      prSubscriptions: [sub],
      prRecheckRequestedAt: "2026-01-01T00:00:00.000Z",
    },
    value: { count: 1 },
  });
  expect(validateBacklog({ ...backlog, prRecheckRequestedAt: "yesterday" }).ok).toBe(false);
});
