import { afterAll, describe, expect, it } from "@effect/vitest";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { resolveConfig } from "./config.ts";
import { readSharedPassBatch } from "./forge-share.ts";
import { tempDir } from "./fixture.ts";
import { fakeProc, ok, type RunOutput } from "./proc.ts";
import { repoPullRequests } from "./prs.ts";
import { staleSubscriptionIds } from "./item-staleness.ts";
import { pollDueAt, readPassBatch } from "./pr-batch.ts";
import { pollSubscriptions, type PrCursor, type SeenPr, type WatchEventData } from "./watch.ts";

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

const date = "2025-01-02T03:04:05Z";
const base = Date.parse(date);
const MINUTE = 60_000;
const http = (body: unknown) => `HTTP/2 200 OK\r\n\r\n${JSON.stringify(body)}`;
const seen: SeenPr = {
  state: "open",
  checks: "pass",
  review: "none",
  url: "https://github.com/o/r/pull/1",
};

type Item = { id: number; editedAt?: string };
/** What the stubbed GitHub holds for one PR. Inline comments belong to a review. */
type Remote = {
  updatedAt: string;
  state?: "OPEN" | "MERGED";
  reviews: Item[];
  comments: Item[];
  inline: (Item & { review: number })[];
  rollup: string | null;
};
/** One review, one conversation comment and one inline comment, checks passing. */
const quiet: Remote = {
  updatedAt: date,
  reviews: [{ id: 1 }],
  comments: [{ id: 2 }],
  inline: [{ id: 3, review: 1 }],
  rollup: "SUCCESS",
};
const withComments = (r: Remote, ids: number[], updatedAt: string): Remote => ({
  ...r,
  updatedAt,
  comments: [...r.comments, ...ids.map((id) => ({ id }))],
});

const url = (n: number, fragment: string) => `https://github.com/o/r/pull/${n}#${fragment}`;
const user = { __typename: "User", login: "alice" };
const edited = (r: Remote): string =>
  [...r.reviews, ...r.comments, ...r.inline]
    .map((i) => i.editedAt ?? "")
    .toSorted()
    .at(-1) ?? "";

/** The batched query's answer for one PR: its newest five reviews and comments. */
const graphql = (n: number, r: Remote) => ({
  state: r.state ?? "OPEN",
  url: `https://github.com/o/r/pull/${n}`,
  updatedAt: r.updatedAt,
  reviewDecision: null,
  reviews: {
    totalCount: r.reviews.length,
    nodes: r.reviews.slice(-5).map((review) => ({
      fullDatabaseId: String(review.id),
      state: "COMMENTED",
      submittedAt: date,
      lastEditedAt: review.editedAt ?? null,
      url: url(n, `pullrequestreview-${review.id}`),
      author: user,
      comments: {
        totalCount: r.inline.filter((c) => c.review === review.id).length,
        nodes: r.inline
          .filter((c) => c.review === review.id)
          .map((c) => ({
            fullDatabaseId: String(c.id),
            createdAt: date,
            lastEditedAt: c.editedAt ?? null,
            url: url(n, `discussion_r${c.id}`),
            author: user,
          })),
      },
    })),
  },
  comments: {
    totalCount: r.comments.length,
    nodes: r.comments.slice(-5).map((c) => ({
      fullDatabaseId: String(c.id),
      createdAt: date,
      lastEditedAt: c.editedAt ?? null,
      url: url(n, `issuecomment-${c.id}`),
      author: user,
    })),
  },
  reviewThreads: { totalCount: r.inline.length },
  commits: {
    nodes: [{ commit: { statusCheckRollup: r.rollup === null ? null : { state: r.rollup } } }],
  },
});

/** The same PR as the REST lists report it. */
const rest = (n: number, r: Remote, path: string) => {
  const row = (item: Item, fragment: string) => ({
    id: item.id,
    user: { login: "alice" },
    html_url: url(n, `${fragment}${item.id}`),
    created_at: date,
  });
  if (path.includes("/reviews?"))
    return r.reviews.map((i) => ({
      ...row(i, "pullrequestreview-"),
      state: "COMMENTED",
      submitted_at: date,
    }));
  if (path.includes("/issues/")) return r.comments.map((i) => row(i, "issuecomment-"));
  return r.inline.map((i) => ({ ...row(i, "discussion_r"), pull_request_review_id: i.review }));
};

/** Answers the batched GraphQL query (every alias in it) and the REST reads from `remote`. */
const github =
  (calls: string[], remote: (n: number) => Remote) =>
  (argv: readonly string[]): RunOutput => {
    const line = argv.join(" ");
    calls.push(line);
    const field = (name: string) =>
      argv.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
    if (argv[2] === "graphql") {
      const data: Record<string, unknown> = {
        rateLimit: { cost: 1, remaining: 4000, resetAt: "2099-01-01T00:00:00Z" },
      };
      for (let i = 0; field(`p${i}`) !== undefined; i++) {
        const n = Number(field(`p${i}`));
        data[`r${i}`] = { pullRequest: graphql(n, remote(n)) };
      }
      return ok(JSON.stringify({ data }));
    }
    const n = Number(
      /pull\/(\d+)|pulls\/(\d+)|issues\/(\d+)|view (\d+)/.exec(line)?.slice(1).find(Boolean) ?? 0,
    );
    if (argv[1] === "pr" && argv[2] === "view")
      return ok(
        JSON.stringify({
          state: "OPEN",
          url: `https://github.com/o/r/pull/${n}`,
          reviewDecision: "",
          statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
        }),
      );
    return ok(http(rest(n, remote(n), argv.at(-1)!)));
  };

const fingerprintOf = (r: Remote) =>
  [r.updatedAt, r.reviews.length, r.comments.length, r.inline.length, edited(r)].join("|");
const known = ["review:1", "conversation-comment:2", "review-comment:3"];

const subscription = (domain: string, n: number) => ({
  id: `${domain}${n}`,
  pr: `github.com/o/r#${n}`,
  baseline: { status: { ...seen, url: `https://github.com/o/r/pull/${n}` }, ids: known },
});

const watchPass = (
  count: number,
  remote: (n: number) => Remote,
  was: (n: number) => Remote | undefined,
  options: { now?: number; fullAt?: number } = {},
) =>
  Effect.gen(function* () {
    const state = tempDir("coordinate-forge-calls-");
    made.push(state);
    const config = yield* resolveConfig(
      { state_dir: state, forges: { "github.com": "github" } },
      "/c",
    );
    const now = options.now ?? base;
    const calls: string[] = [];
    const fake = fakeProc(github(calls, remote));
    const subscriptions = Array.from({ length: count }, (_, i) => subscription("s", i + 1));
    const previous = Object.fromEntries(
      subscriptions.flatMap((sub, i) => {
        const before = was(i + 1);
        return before === undefined
          ? []
          : [
              [
                sub.id,
                {
                  pr: sub.pr,
                  status: sub.baseline.status,
                  ids: known,
                  error: undefined,
                  fingerprint: fingerprintOf(before),
                  fullAt: options.fullAt ?? now,
                },
              ],
            ];
      }),
    );
    const result = yield* Effect.gen(function* () {
      const batch = yield* Effect.cached(readPassBatch(config, subscriptions, now));
      return yield* Effect.forEach(
        subscriptions,
        (sub) =>
          pollSubscriptions(
            config,
            [sub],
            previous[sub.id] === undefined ? {} : { [sub.id]: previous[sub.id]! },
            undefined,
            { batch, now, forgeIntervalMs: MINUTE },
          ),
        { concurrency: 4 },
      );
    }).pipe(Effect.provide(fake.layer));
    return { calls, result };
  });

/**
 * Run watchers for `minutes` simulated minutes over one machine: each domain's watcher polls its due
 * subscriptions once a minute from one pass batch (shared across domains, or its own), keeping its
 * own cursors and events, and persisting them where the other domains' watchers can read them.
 */
const isGithub = (host: string) => host === "github.com";
const simulate = (options: {
  domains: Record<string, number[]>;
  minutes: number;
  world: (n: number, minute: number) => Remote;
  shared: boolean;
  /**
   * One open item per domain linking all its PRs, last updated at the ISO time this returns for
   * the minute (undefined: no item, every subscription manual).
   */
  itemUpdatedAt?: (minute: number) => string;
  /** Domains whose one item linking all their PRs went stale long ago (hourly pacing). */
  idleDomains?: string[];
  /** The PRs a healthy event listener holds, and the minutes an event marks each of them due. */
  listening?: { prs: number[]; events: number[] };
}) =>
  Effect.gen(function* () {
    const state = tempDir("coordinate-forge-calls-");
    made.push(state);
    const config = yield* resolveConfig(
      { state_dir: state, forges: { "github.com": "github" } },
      "/c",
    );
    let minute = 0;
    const calls: string[] = [];
    const perMinute: number[] = [];
    const fake = fakeProc(github(calls, (n) => options.world(n, minute)));
    const subs = Object.fromEntries(
      Object.entries(options.domains).map(([domain, prs]) => [
        domain,
        prs.map((n) => subscription(domain, n)),
      ]),
    );
    mkdirSync(join(state, "backlogs"), { recursive: true });
    mkdirSync(join(state, "watch"), { recursive: true });
    const document = (domain: string, at: number) => ({
      items:
        options.itemUpdatedAt === undefined && !options.idleDomains?.includes(domain)
          ? []
          : [
              {
                status: "open",
                createdAt: new Date(base - 24 * 60 * MINUTE).toISOString(),
                updatedAt: options.idleDomains?.includes(domain)
                  ? new Date(base - 5 * 60 * MINUTE).toISOString()
                  : options.itemUpdatedAt!(Math.round((at - base) / MINUTE)),
                prs: subs[domain]!.map(({ pr }) => pr),
              },
            ],
      prSubscriptions: subs[domain]!.map(({ id, pr }) => ({ id, pr })),
    });
    const writeBacklogs = (at: number) => {
      for (const domain of Object.keys(subs))
        writeFileSync(
          join(state, "backlogs", `${domain}.json`),
          JSON.stringify(document(domain, at)),
        );
    };
    writeBacklogs(base);
    const cursors: Record<string, Record<string, PrCursor>> = Object.fromEntries(
      Object.keys(subs).map((domain) => [domain, {}]),
    );
    const events: WatchEventData[] = [];
    const afterEvent = new Set<string>();
    for (; minute < options.minutes; minute++) {
      const before = calls.length;
      const now = base + minute * MINUTE;
      writeBacklogs(now);
      for (const [domain, list] of Object.entries(subs)) {
        const stale = staleSubscriptionIds(document(domain, now), now, isGithub);
        const listened = (sub: { pr: string }) =>
          options.listening?.prs.some((n) => sub.pr.endsWith(`#${n}`)) ?? false;
        // An event marks its PR due at once and its read bypasses the shared cache; the poll after
        // it keeps the interval pacing.
        const forced = new Set(
          options.listening?.events.includes(minute)
            ? list.filter(listened).map(({ id }) => id)
            : [],
        );
        const due = list.filter((sub) => {
          const cursor = cursors[domain]![sub.id];
          const status = cursor?.status ?? sub.baseline.status;
          if (
            cursor?.error === undefined &&
            (status.state === "merged" || status.state === "closed")
          )
            return false;
          return (
            forced.has(sub.id) ||
            pollDueAt(
              cursor,
              stale.has(sub.id),
              listened(sub) && !afterEvent.has(sub.id) ? { id: sub.id, baseMs: MINUTE } : undefined,
            ) <= now
          );
        });
        if (due.length === 0) continue;
        const batch = yield* (
          options.shared
            ? readSharedPassBatch(config, due, now, {
                domain,
                passMs: MINUTE,
                force: forced.size > 0,
              })
            : readPassBatch(config, due, now)
        ).pipe(Effect.provide(fake.layer));
        for (const sub of due) {
          if (forced.has(sub.id)) afterEvent.add(sub.id);
          else afterEvent.delete(sub.id);
          const result = yield* pollSubscriptions(
            config,
            [sub],
            cursors[domain]![sub.id] === undefined ? {} : { [sub.id]: cursors[domain]![sub.id]! },
            undefined,
            {
              batch: Effect.succeed(batch),
              now,
              forgeIntervalMs: MINUTE,
            },
          ).pipe(Effect.provide(fake.layer));
          Object.assign(cursors[domain]!, result.cursors);
          events.push(...result.events);
        }
        writeFileSync(
          join(state, "watch", `${domain}.json`),
          JSON.stringify({ prCursors: cursors[domain] }),
        );
      }
      perMinute.push(calls.length - before);
    }
    return {
      calls,
      events,
      /** Requests after the first minute, which reads every PR's lists once in the old design. */
      steady: calls.length - (perMinute[0] ?? 0),
    };
  });

const grown = (ids: number[]) => (n: number) =>
  n === 3 ? withComments(quiet, ids, "2025-01-03T00:00:00Z") : quiet;

/** Checks pending until minute 20, then passing. */
const pendingUntil20 = (_n: number, minute: number): Remote =>
  minute < 20
    ? { ...quiet, rollup: "PENDING" }
    : { ...quiet, rollup: "SUCCESS", updatedAt: "2025-01-03T00:00:00Z" };

const edited3 = (n: number): Remote =>
  n === 3
    ? {
        ...quiet,
        updatedAt: "2025-01-03T00:00:00Z",
        comments: [{ id: 2, editedAt: "2025-01-03T00:00:00Z" }],
      }
    : quiet;

const batchChecks = (batch: { entries: Map<string, { kind: string; status?: SeenPr }> }) =>
  [...batch.entries.values()].map((entry) => entry.status?.checks);

const count = (label: string, n: number) =>
  appendFileSync(process.env.COUNT_FILE ?? "/dev/null", `COUNT ${label} ${n}\n`);

const EXPECT = { oneDomainHour: 21, threeAlone: 46, threeShared: 21, comment: 11, edit: 9 };

const repoCalls =
  (calls: string[]) =>
  (argv: readonly string[]): RunOutput => {
    const line = argv.join(" ");
    if (argv[0] === "git")
      return ok(line.includes("get-url") ? "git@github.com:o/r.git" : "origin");
    calls.push(line);
    if (argv[1] === "pr" && argv[2] === "list")
      return ok(
        JSON.stringify(
          Array.from({ length: 7 }, (_, i) => ({
            number: i + 1,
            url: `https://github.com/o/r/pull/${i + 1}`,
            state: i < 5 ? "OPEN" : "MERGED",
            headRefName: `b${i + 1}`,
            headRefOid: String(i + 1).padStart(40, "a"),
            baseRefName: "main",
            reviewDecision: "",
            ...(line.includes("statusCheckRollup")
              ? { statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }] }
              : {}),
          })),
        ),
      );
    return ok(
      JSON.stringify({
        data: {
          repository: {
            pullRequests: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: Array.from({ length: 5 }, (_, i) => ({
                number: i + 1,
                url: `https://github.com/o/r/pull/${i + 1}`,
                headRefName: `b${i + 1}`,
                headRefOid: String(i + 1).padStart(40, "a"),
                baseRefName: "main",
                commits: {
                  totalCount: 1,
                  nodes: [{ commit: { oid: "b".repeat(40), tree: { oid: "c".repeat(40) } } }],
                },
              })),
            },
          },
        },
      }),
    );
  };

const hourStale = (domains: Record<string, number[]>, itemUpdatedAt: (minute: number) => string) =>
  simulate({ domains, minutes: 60, world: () => quiet, shared: true, itemUpdatedAt });
const twenty = Array.from({ length: 20 }, (_, i) => i + 1);
const hoursOld = () => new Date(base - 2 * 60 * MINUTE).toISOString();

describe("forge request counts", () => {
  for (const n of [1, 5, 20])
    it.effect(`one steady-state watch pass over ${n} subscriptions is one request`, () =>
      Effect.gen(function* () {
        const { calls, result } = yield* watchPass(
          n,
          () => quiet,
          () => quiet,
        );
        count(`watch N=${n}`, calls.length);
        expect(calls.length).toBe(1);
        expect(result.flatMap((r) => r.events)).toEqual([]);
      }),
    );

  it.effect("reports a new comment from the batch alone", () =>
    Effect.gen(function* () {
      const { calls, result } = yield* watchPass(5, grown([4]), () => quiet);
      count("watch N=5 one new comment", calls.length);
      expect(calls.length).toBe(1);
      const events = result.flatMap((r) => r.events);
      expect(events.length).toBe(1);
      expect(events[0]!.attrs).toEqual({
        pr: "github.com/o/r#3",
        activity: "conversation-comment",
        "source-id": "4",
        author: "alice",
        url: "https://github.com/o/r/pull/3#issuecomment-4",
        "created-at": date,
      });
    }),
  );

  it.effect("emits the same events from the batch as from the full lists", () =>
    Effect.gen(function* () {
      const viaBatch = yield* watchPass(5, grown([4]), () => quiet);
      const viaLists = yield* watchPass(5, grown([4]), () => quiet, {
        fullAt: base - 7 * 60 * MINUTE,
      });
      expect(viaLists.calls.length).toBe(16);
      expect(viaBatch.result.flatMap((r) => r.events)).toEqual(
        viaLists.result.flatMap((r) => r.events),
      );
    }),
  );

  it.effect("sees an edited comment from the batch, with no event and no list read", () =>
    Effect.gen(function* () {
      const { calls, result } = yield* watchPass(5, edited3, () => quiet);
      count("watch N=5 one edited comment", calls.length);
      expect(calls.length).toBe(1);
      expect(result.flatMap((r) => r.events)).toEqual([]);
      expect(result[2]!.cursors["s3"]!.fingerprint).toBe(
        "2025-01-03T00:00:00Z|1|1|1|2025-01-03T00:00:00Z",
      );
    }),
  );

  it.effect("reads the lists of a PR that received more new comments than the batch holds", () =>
    Effect.gen(function* () {
      const { calls, result } = yield* watchPass(5, grown([4, 5, 6, 7, 8, 9]), () => quiet);
      count("watch N=5 six new comments", calls.length);
      expect(calls.filter((call) => call.includes("pulls/3/reviews")).length).toBe(1);
      expect(calls.length).toBe(4);
      expect(result.flatMap((r) => r.events).length).toBe(6);
    }),
  );

  it.effect("reads every list once the six-hour safety net is due", () =>
    Effect.gen(function* () {
      const { calls } = yield* watchPass(
        5,
        () => quiet,
        () => quiet,
        { fullAt: base - 7 * 60 * MINUTE },
      );
      count("watch N=5 safety net", calls.length);
      expect(calls.length).toBe(16);
    }),
  );

  it.effect("feeds a subscription with no fingerprint yet from the batch", () =>
    Effect.gen(function* () {
      const { calls } = yield* watchPass(
        5,
        () => quiet,
        () => undefined,
      );
      count("watch N=5 first read", calls.length);
      expect(calls.length).toBe(1);
    }),
  );

  it.effect("20 quiet PRs in one domain over one hour", () =>
    Effect.gen(function* () {
      const run = yield* simulate({
        domains: { a: Array.from({ length: 20 }, (_, i) => i + 1) },
        minutes: 60,
        world: () => quiet,
        shared: true,
      });
      count("hour 20 quiet PRs, one domain", run.calls.length);
      expect(run.events).toEqual([]);
      expect(run.calls.length).toBe(EXPECT.oneDomainHour);
    }),
  );

  it.effect("20 PRs linked only from items idle for an hour are polled once in the hour", () =>
    Effect.gen(function* () {
      const run = yield* hourStale({ a: twenty }, hoursOld);
      count("hour 20 PRs on stale items", run.calls.length);
      expect(run.events).toEqual([]);
      expect(run.steady).toBe(0);
      expect(run.calls.length).toBe(1);
    }),
  );

  it.effect("20 PRs linked from freshly updated items keep the normal pacing", () =>
    Effect.gen(function* () {
      const run = yield* hourStale({ a: twenty }, (minute) =>
        new Date(base + minute * MINUTE).toISOString(),
      );
      expect(run.calls.length).toBe(EXPECT.oneDomainHour);
    }),
  );

  it.effect("an item update puts normal pacing back on the next pass", () =>
    Effect.gen(function* () {
      const run = yield* hourStale({ a: twenty }, (minute) =>
        minute < 10 ? hoursOld() : new Date(base + 10 * MINUTE).toISOString(),
      );
      count("hour 20 PRs, item updated at minute 10", run.calls.length);
      expect(run.steady > 0).toBe(true);
      expect(run.calls.length > 1).toBe(true);
    }),
  );

  it.effect("3 domains of stale items share one first read and then stay quiet", () =>
    Effect.gen(function* () {
      const run = yield* hourStale({ a: twenty, b: twenty, c: twenty }, hoursOld);
      count("hour 3 domains x 20 PRs on stale items", run.calls.length);
      expect(run.steady).toBe(0);
      expect(run.calls.length).toBe(1);
    }),
  );

  it.effect("20 PRs over 3 domains on one machine over one hour", () =>
    Effect.gen(function* () {
      const domains = {
        a: [1, 2, 3, 4, 5, 6, 7],
        b: [8, 9, 10, 11, 12, 13, 14],
        c: [15, 16, 17, 18, 19, 20],
      };
      const alone = yield* simulate({ domains, minutes: 60, world: () => quiet, shared: false });
      const shared = yield* simulate({ domains, minutes: 60, world: () => quiet, shared: true });
      count("hour 20 PRs over 3 domains, unshared", alone.calls.length);
      count("hour 20 PRs over 3 domains, shared", shared.calls.length);
      expect(alone.calls.length).toBe(EXPECT.threeAlone);
      expect(shared.calls.length).toBe(EXPECT.threeShared);
      expect(shared.events).toEqual([]);
    }),
  );

  it.effect("one PR receiving one new comment over half an hour", () =>
    Effect.gen(function* () {
      const run = yield* simulate({
        domains: { a: [1] },
        minutes: 30,
        world: (_, minute) =>
          minute < 10 ? quiet : withComments(quiet, [4], "2025-01-02T04:00:00Z"),
        shared: true,
      });
      count("30 minutes, one PR, one new comment", run.calls.length);
      expect(run.events.length).toBe(1);
      expect(run.calls.length).toBe(EXPECT.comment);
    }),
  );

  it.effect("one PR with one edited comment over half an hour", () =>
    Effect.gen(function* () {
      const run = yield* simulate({
        domains: { a: [1] },
        minutes: 30,
        world: (_, minute) =>
          minute < 10
            ? quiet
            : {
                ...quiet,
                updatedAt: "2025-01-02T04:00:00Z",
                comments: [{ id: 2, editedAt: "2025-01-02T04:00:00Z" }],
              },
        shared: true,
      });
      count("30 minutes, one PR, one edited comment", run.calls.length);
      expect(run.events).toEqual([]);
      expect(run.calls.length).toBe(EXPECT.edit);
    }),
  );

  it.effect(
    "20 PRs, 3 active with listeners: pending checks poll on events, not every minute",
    () =>
      Effect.gen(function* () {
        // 17 PRs sit on the hourly idle cap; 3 are active with checks pending until minute 20.
        const domains = { active: [1, 2, 3], idle: Array.from({ length: 17 }, (_, i) => i + 4) };
        const polling = yield* simulate({
          domains,
          minutes: 60,
          world: pendingUntil20,
          shared: true,
          idleDomains: ["idle"],
        });
        const listening = yield* simulate({
          domains,
          minutes: 60,
          world: pendingUntil20,
          shared: true,
          idleDomains: ["idle"],
          listening: { prs: [1, 2, 3], events: [20] },
        });
        count("hour, 20 PRs polled", polling.calls.length);
        count(
          "hour, 20 PRs, 3 listened, one check-suite event at minute 20",
          listening.calls.length,
        );
        expect({ polling: polling.calls.length, listening: listening.calls.length }).toEqual({
          polling: 14,
          listening: 10,
        });
      }),
  );

  it.effect("an event read bypasses a cached batch that is still fresh", () =>
    Effect.gen(function* () {
      const state = tempDir("coordinate-forge-calls-");
      made.push(state);
      const config = yield* resolveConfig(
        { state_dir: state, forges: { "github.com": "github" } },
        "/c",
      );
      let rollup: string | null = "PENDING";
      const calls: string[] = [];
      const fake = fakeProc(github(calls, () => ({ ...quiet, rollup })));
      const subs = [subscription("s", 1)];
      const share = { domain: "s", passMs: MINUTE };
      const read = (at: number, force: boolean) =>
        readSharedPassBatch(config, subs, base + at, { ...share, force }).pipe(
          Effect.provide(fake.layer),
        );
      expect(batchChecks(yield* read(0, false))).toEqual(["pending"]);
      rollup = "SUCCESS";
      // 30 seconds later the cache still serves the pending answer ...
      expect(batchChecks(yield* read(30_000, false))).toEqual(["pending"]);
      expect(calls.length).toBe(1);
      // ... but an event's read goes to the forge and sees the finished checks.
      expect(batchChecks(yield* read(30_000, true))).toEqual(["pass"]);
      expect(calls.length).toBe(2);
      expect(batchChecks(yield* read(31_000, false))).toEqual(["pass"]);
      expect(calls.length).toBe(2);
    }),
  );

  it.effect("does not poll merged PRs after the poll that saw them merge", () =>
    Effect.gen(function* () {
      const merged = yield* simulate({
        domains: { a: [2] },
        minutes: 60,
        world: () => ({ ...quiet, state: "MERGED" }),
        shared: true,
      });
      count("hour, one merged PR alone", merged.calls.length);
      expect(merged.calls.length).toBe(1);
    }),
  );

  for (const [name, checks, history, expected] of [
    ["status", true, false, 1],
    ["sweep", false, true, 2],
  ] as const)
    it.effect(`one ${name} read of a repo with 5 open and 2 merged PRs`, () =>
      Effect.gen(function* () {
        const state = tempDir("coordinate-forge-calls-");
        made.push(state);
        const config = yield* resolveConfig(
          { state_dir: state, forges: { "github.com": "github" } },
          "/c",
        );
        const calls: string[] = [];
        const fake = fakeProc(repoCalls(calls));
        const result = yield* repoPullRequests(config, "/repo", checks, history).pipe(
          Effect.provide(fake.layer),
        );
        appendFileSync(process.env.COUNT_FILE ?? "/dev/null", `COUNT ${name} ${calls.length}\n`);
        expect(result.ok).toBe(true);
        expect(calls.length).toBe(expected);
      }),
    );

  it.effect("a status read and a sweep read within a minute share one snapshot per need", () =>
    Effect.gen(function* () {
      const state = tempDir("coordinate-forge-calls-");
      made.push(state);
      const config = yield* resolveConfig(
        { state_dir: state, forges: { "github.com": "github" } },
        "/c",
      );
      const calls: string[] = [];
      const fake = fakeProc(repoCalls(calls));
      const read = (checks: boolean, history: boolean) =>
        repoPullRequests(config, "/repo", checks, history).pipe(Effect.provide(fake.layer));
      yield* read(true, false);
      expect(calls.length).toBe(1);
      yield* read(true, false);
      expect(calls.length).toBe(1);
      // Sweep needs history the first read lacks: one read for both, then everything is served.
      yield* read(false, true);
      expect(calls.length).toBe(3);
      yield* read(true, false);
      yield* read(false, true);
      yield* read(true, true);
      appendFileSync(
        process.env.COUNT_FILE ?? "/dev/null",
        `COUNT status then sweep then both ${calls.length}\n`,
      );
      expect(calls.length).toBe(3);
    }),
  );
});
