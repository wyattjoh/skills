import { describe, expect, it } from "@effect/vitest";
import { Effect, Result } from "effect";
import { fakeProc, ok } from "./proc.ts";
import { fetchPrActivity, parsePrRef, readPr } from "./pr-activity.ts";

const ref = parsePrRef("GitHub.com/Owner/repo#42")!;
const config = { forges: { "github.com": "github" as const, "codeberg.org": "forgejo" as const } };
const date = "2025-01-02T03:04:05Z";
const row = (id: number) => ({
  id,
  user: { login: "alice" },
  html_url: `https://github.com/Owner/repo/pull/42#discussion_r${id}`,
  created_at: date,
  body: "secret",
});
const review = { ...row(1), state: "APPROVED", submitted_at: date };
const http = (body: unknown, next = false) =>
  `HTTP/2 200 OK\r\n${next ? 'Link: <https://api.github.com/page2>; rel="next"\r\n' : ""}\r\n${JSON.stringify(body)}`;
const envelope = (body: unknown, total?: number) =>
  ok(
    JSON.stringify({
      status: "success",
      result: {
        status: 200,
        headers: total === undefined ? {} : { "x-total-count": String(total) },
        body,
      },
    }).replaceAll("https://github.com/Owner/repo/pull/42", "https://codeberg.org/a/b/pulls/9"),
  );
const status = JSON.stringify({
  state: "MERGED",
  url: "https://github.com/Owner/repo/pull/42",
  reviewDecision: "APPROVED",
  statusCheckRollup: [],
});

const fjRef = parsePrRef("codeberg.org/a/b#9")!;

const fjPull = (comments: number) =>
  ok(
    JSON.stringify({
      status: "success",
      result: {
        status: 200,
        headers: {},
        body: {
          state: "open",
          merged: false,
          html_url: "https://codeberg.org/a/b/pulls/9",
          updated_at: "2025-01-02T03:04:05Z",
          comments,
          review_comments: 1,
        },
      },
    }),
  );

describe("PR activity", () => {
  it("validates explicit canonical identities", () => {
    expect(ref).toEqual({
      host: "github.com",
      slug: "Owner/repo",
      number: 42,
      key: "github.com/Owner/repo#42",
    });
    for (const input of [
      "https://github.com/o/r#1",
      "github.com:443/o/r#1",
      "github.com/o/r#0",
      "github.com/../r#1",
      "github.com/o/r#01",
      "github.com/o/r#9007199254740992",
    ])
      expect(parsePrRef(input)).toBe(undefined);
  });
  it.effect("reads direct status and all GitHub streams across pages without bodies", () =>
    Effect.gen(function* () {
      const fake = fakeProc((args) => {
        if (args[1] === "pr") return ok(status);
        const path = args.at(-1)!;
        if (path.includes("/reviews?")) return ok(http([review]));
        if (path.includes("/issues/"))
          return ok(path.endsWith("page=1") ? http([row(2)], true) : http([row(3)]));
        return ok(http([{ ...row(4), pull_request_review_id: 1 }]));
      });
      const result = yield* fetchPrActivity(config, ref).pipe(Effect.provide(fake.layer));
      expect(result).toEqual({
        status: {
          state: "merged",
          url: "https://github.com/Owner/repo/pull/42",
          review: "approved",
          checks: "none",
        },
        activities: [
          {
            kind: "review",
            id: "1",
            author: "alice",
            url: "https://github.com/Owner/repo/pull/42#discussion_r1",
            at: date,
            reviewState: "APPROVED",
          },
          ...[2, 3].map((n) => ({
            kind: "conversation-comment",
            id: String(n),
            author: "alice",
            url: `https://github.com/Owner/repo/pull/42#discussion_r${n}`,
            at: date,
          })),
          {
            kind: "review-comment",
            id: "4",
            author: "alice",
            url: "https://github.com/Owner/repo/pull/42#discussion_r4",
            at: date,
          },
        ],
      });
      expect(fake.calls.length).toBe(7);
      expect(fake.calls.slice(1).every((call) => call.argv.includes("GET"))).toBe(true);
    }),
  );
  it.effect(
    "retains GitHub inline comments with null, missing, or unknown reviews but excludes pending reviews",
    () =>
      Effect.gen(function* () {
        const fake = fakeProc((args) => {
          if (args[1] === "pr") return ok(status);
          const path = args.at(-1)!;
          if (path.includes("/reviews?"))
            return ok(http([review, { ...row(8), state: "PENDING", submitted_at: null }]));
          if (path.includes("/issues/")) return ok(http([]));
          return ok(
            http([
              { ...row(2), pull_request_review_id: null },
              row(3),
              { ...row(4), pull_request_review_id: 999 },
              { ...row(5), pull_request_review_id: 8 },
              { ...row(6), pull_request_review_id: 1 },
            ]),
          );
        });
        const result = yield* fetchPrActivity(config, ref).pipe(Effect.provide(fake.layer));
        expect(result.activities.map((a) => `${a.kind}:${a.id}`)).toEqual([
          "review:1",
          "review-comment:2",
          "review-comment:3",
          "review-comment:4",
          "review-comment:6",
        ]);
      }),
  );
  it.effect("rejects malicious URLs and authors and unknown status values", () =>
    Effect.gen(function* () {
      for (const bad of [
        { ...row(2), html_url: "javascript:alert(1)" },
        { ...row(2), html_url: "https://attacker.test/Owner/repo/pull/42" },
        { ...row(2), html_url: "https://github.com/Owner/repo/pull/43" },
        { ...row(2), html_url: "https://github.com/Owner/repo/pull/42#x\nmalicious" },
        { ...row(2), user: { login: "alice\u202ebob" } },
      ]) {
        const fake = fakeProc((args) =>
          args[1] === "pr"
            ? ok(status)
            : args.at(-1)!.includes("/issues/")
              ? ok(http([bad]))
              : ok(http([])),
        );
        const error = yield* Effect.flip(fetchPrActivity(config, ref)).pipe(
          Effect.provide(fake.layer),
        );
        expect(error.message).toBe("malformed or incomplete forge response");
      }
      for (const fields of [
        { reviewDecision: "SURPRISE", statusCheckRollup: [] },
        { reviewDecision: null, statusCheckRollup: [{}] },
        {
          reviewDecision: null,
          statusCheckRollup: [{ status: "COMPLETED", conclusion: "MYSTERY" }],
        },
        { reviewDecision: null, statusCheckRollup: [{ status: "COMPLETED", conclusion: null }] },
      ]) {
        const fake = fakeProc(() =>
          ok(
            JSON.stringify({
              state: "OPEN",
              url: "https://github.com/Owner/repo/pull/42",
              ...fields,
            }),
          ),
        );
        const error = yield* Effect.flip(fetchPrActivity(config, ref)).pipe(
          Effect.provide(fake.layer),
        );
        expect(error.message).toBe("malformed or incomplete forge response");
      }
      const fake = fakeProc((args) =>
        args[1] === "pr"
          ? ok(
              JSON.stringify({
                state: "OPEN",
                url: "https://github.com/Owner/repo/pull/42",
                reviewDecision: null,
                statusCheckRollup: [{ status: "IN_PROGRESS", conclusion: null }],
              }),
            )
          : ok(http([])),
      );
      const result = yield* fetchPrActivity(config, ref).pipe(Effect.provide(fake.layer));
      expect(result.status.checks).toBe("pending");
    }),
  );
  it.effect("reconciles changing GitHub pages and fails if they never stabilize", () =>
    Effect.gen(function* () {
      for (const stable of [true, false]) {
        let scans = 0;
        const fake = fakeProc((args) => {
          if (args[1] === "pr") return ok(status);
          const path = args.at(-1)!;
          if (!path.includes("/issues/")) return ok(http([]));
          if (path.endsWith("page=1")) {
            scans++;
            return ok(http([row(1)], true));
          }
          return ok(http([row(stable ? (scans === 1 ? 3 : 2) : scans + 1)]));
        });
        const result = yield* Effect.result(fetchPrActivity(config, ref)).pipe(
          Effect.provide(fake.layer),
        );
        if (Result.isSuccess(result))
          expect(result.success.activities.map((a) => a.id)).toEqual(["1", "2"]);
        else
          expect(result.failure.message).toBe(
            "forge collection changed during pagination; retry required",
          );
        expect(Result.isSuccess(result)).toBe(stable);
      }
    }),
  );
  it.effect("fails on a later page error", () =>
    Effect.gen(function* () {
      const fake = fakeProc((args) =>
        args[1] === "pr"
          ? ok(status)
          : args.at(-1)!.endsWith("page=1")
            ? ok(http([review], true))
            : { exitCode: 1, stdout: "", stderr: "private" },
      );
      const result = yield* Effect.flip(fetchPrActivity(config, ref)).pipe(
        Effect.provide(fake.layer),
      );
      expect(result.constructor.name).toBe("PrActivityError");
      expect(result.message).toBe("forge command failed (exit 1): unclassified failure");
    }),
  );
  it.effect("accepts nullable or missing GitHub status values and rejects malformed values", () =>
    Effect.gen(function* () {
      for (const fields of [
        { reviewDecision: null, statusCheckRollup: null },
        {},
        { reviewDecision: null },
        { statusCheckRollup: null },
      ]) {
        const fake = fakeProc((args) =>
          args[1] === "pr"
            ? ok(
                JSON.stringify({
                  state: "OPEN",
                  url: "https://github.com/Owner/repo/pull/42",
                  ...fields,
                }),
              )
            : ok(http([])),
        );
        const result = yield* fetchPrActivity(config, ref).pipe(Effect.provide(fake.layer));
        expect(result.status).toEqual({
          state: "open",
          url: "https://github.com/Owner/repo/pull/42",
          checks: "none",
          review: "none",
        });
      }
      const fake = fakeProc(() =>
        ok(
          JSON.stringify({
            state: "OPEN",
            url: "https://github.com/Owner/repo/pull/42",
            statusCheckRollup: 42,
          }),
        ),
      );
      const error = yield* Effect.flip(fetchPrActivity(config, ref)).pipe(
        Effect.provide(fake.layer),
      );
      expect(error.message).toBe("malformed or incomplete forge response");
    }),
  );
  it.effect("distinguishes command failures without leaking diagnostics", () =>
    Effect.gen(function* () {
      for (const [output, expected] of [
        ["HTTP 401 bad credentials token=supersecret", "authentication required or rejected"],
        [
          "HTTP 404 private-repository token=supersecret",
          "not found, inaccessible, or API operation not advertised",
        ],
        ["HTTP 429 token=supersecret", "rate limited"],
        [
          '{"status":"error","error":{"code":"api.operation_not_advertised","message":"supersecret"}}',
          "not found, inaccessible, or API operation not advertised",
        ],
      ]) {
        const fake = fakeProc(() => ({ exitCode: 1, stdout: output!, stderr: "" }));
        const error = yield* Effect.flip(fetchPrActivity(config, ref)).pipe(
          Effect.provide(fake.layer),
        );
        expect(error.message).toBe(`forge command failed (exit 1): ${expected}`);
      }
    }),
  );
  it.effect("reads Forgejo reviews and per-review inline comments with totals", () =>
    Effect.gen(function* () {
      const fjref = parsePrRef("codeberg.org/a/b#9")!;
      const fake = fakeProc((args) => {
        const path = args[3]!;
        if (path.endsWith("/reviews/1/comments")) return envelope([row(3)]);
        if (path.endsWith("/reviews")) return envelope([{ ...review, comments_count: 1 }], 1);
        if (path.endsWith("/issues/9/comments")) return envelope([row(2)], 1);
        return envelope({
          state: "closed",
          merged: false,
          html_url: "https://codeberg.org/a/b/pulls/9",
        });
      });
      const result = yield* fetchPrActivity(config, fjref).pipe(Effect.provide(fake.layer));
      expect(result.status).toEqual({
        state: "closed",
        checks: "unknown",
        review: "none",
        url: "https://codeberg.org/a/b/pulls/9",
      });
      expect(result.activities.map((a) => `${a.kind}:${a.id}`)).toEqual([
        "review:1",
        "conversation-comment:2",
        "review-comment:3",
      ]);
    }),
  );
  it.effect("normalizes Forgejo COMMENT and REQUEST_CHANGES reviews", () =>
    Effect.gen(function* () {
      const fjref = parsePrRef("codeberg.org/a/b#9")!;
      const fake = fakeProc((args) => {
        const path = args[3]!;
        if (path.endsWith("/reviews"))
          return envelope(
            [
              { ...row(1), submitted_at: date, state: "COMMENT", comments_count: 0 },
              { ...row(2), submitted_at: date, state: "REQUEST_CHANGES", comments_count: 0 },
            ],
            2,
          );
        if (path.endsWith("/comments"))
          return envelope([], path.includes("/issues/") ? 0 : undefined);
        return envelope({
          state: "open",
          merged: false,
          html_url: "https://codeberg.org/a/b/pulls/9",
        });
      });
      const result = yield* fetchPrActivity(config, fjref).pipe(Effect.provide(fake.layer));
      expect(result.activities).toEqual([
        {
          kind: "review",
          id: "1",
          author: "alice",
          url: "https://codeberg.org/a/b/pulls/9#discussion_r1",
          at: date,
          reviewState: "COMMENTED",
        },
        {
          kind: "review",
          id: "2",
          author: "alice",
          url: "https://codeberg.org/a/b/pulls/9#discussion_r2",
          at: date,
          reviewState: "CHANGES_REQUESTED",
        },
      ]);
    }),
  );
  it.effect("paginates both Forgejo comment collections and rejects a later-page failure", () =>
    Effect.gen(function* () {
      const fjref = parsePrRef("codeberg.org/a/b#9")!;
      let failPage = false;
      const fake = fakeProc((args) => {
        const path = args[3]!;
        const page = Number(args[args.indexOf("--page") + 1]);
        if (path.endsWith("/reviews/1/comments")) {
          if (page === 2 && failPage) return { exitCode: 1, stdout: "", stderr: "HTTP 401 secret" };
          return envelope([row(page + 3)]);
        }
        if (path.endsWith("/reviews")) return envelope([{ ...review, comments_count: 2 }], 1);
        if (path.endsWith("/issues/9/comments")) return envelope([row(page + 1)], 2);
        return envelope({
          state: "open",
          merged: false,
          html_url: "https://codeberg.org/a/b/pulls/9",
        });
      });
      const result = yield* fetchPrActivity(config, fjref).pipe(Effect.provide(fake.layer));
      expect(result.activities.map((a) => `${a.kind}:${a.id}`)).toEqual([
        "review:1",
        "conversation-comment:2",
        "conversation-comment:3",
        "review-comment:4",
        "review-comment:5",
      ]);
      expect(
        fake.calls.filter((c) => c.argv.includes("--page")).map((c) => c.argv.slice(-4)),
      ).toEqual([
        ["--page", "1", "--limit", "100"],
        ["--page", "1", "--limit", "100"],
        ["--page", "2", "--limit", "100"],
        ["--page", "1", "--limit", "100"],
        ["--page", "2", "--limit", "100"],
        ["--page", "1", "--limit", "100"],
        ["--page", "2", "--limit", "100"],
        ["--page", "1", "--limit", "100"],
        ["--page", "2", "--limit", "100"],
      ]);
      failPage = true;
      const error = yield* Effect.flip(fetchPrActivity(config, fjref)).pipe(
        Effect.provide(fake.layer),
      );
      expect(error.message).toBe(
        "forge command failed (exit 1): authentication required or rejected",
      );
    }),
  );
  it.effect("reconciles Forgejo page shifts and fails if they keep changing", () =>
    Effect.gen(function* () {
      const fjref = parsePrRef("codeberg.org/a/b#9")!;
      for (const stable of [true, false]) {
        let scans = 0;
        const fake = fakeProc((args) => {
          const path = args[3]!;
          if (path.endsWith("/reviews")) return envelope([], 0);
          if (path.endsWith("/issues/9/comments")) {
            const page = Number(args[args.indexOf("--page") + 1]);
            if (page === 1) {
              scans++;
              return envelope([row(1)], 2);
            }
            return envelope([row(stable ? (scans === 1 ? 3 : 2) : scans + 1)], 2);
          }
          return envelope({
            state: "open",
            merged: false,
            html_url: "https://codeberg.org/a/b/pulls/9",
          });
        });
        const result = yield* Effect.result(fetchPrActivity(config, fjref)).pipe(
          Effect.provide(fake.layer),
        );
        if (Result.isSuccess(result))
          expect(result.success.activities.map((a) => a.id)).toEqual(["1", "2"]);
        else
          expect(result.failure.message).toBe(
            "forge collection changed during pagination; retry required",
          );
        expect(Result.isSuccess(result)).toBe(stable);
      }
    }),
  );
  it.effect("fails visibly when Forgejo ignores page arguments", () =>
    Effect.gen(function* () {
      const fjref = parsePrRef("codeberg.org/a/b#9")!;
      const fake = fakeProc((args) => {
        const path = args[3]!;
        if (path.endsWith("/reviews")) return envelope([], 0);
        if (path.endsWith("/issues/9/comments")) return envelope([row(2)], 2);
        return envelope({
          state: "open",
          merged: false,
          html_url: "https://codeberg.org/a/b/pulls/9",
        });
      });
      const error = yield* Effect.flip(fetchPrActivity(config, fjref)).pipe(
        Effect.provide(fake.layer),
      );
      expect(error.message).toBe(
        "Forgejo collection incomplete: missing totals, repeated items, or inconsistent pagination",
      );
    }),
  );
  it.effect("fails closed when Forgejo provides no completeness evidence", () =>
    Effect.gen(function* () {
      const fjref = parsePrRef("codeberg.org/a/b#9")!;
      const fake = fakeProc((args) =>
        ok(
          JSON.stringify({
            status: "success",
            result: {
              status: 200,
              headers: {},
              body: args[3]!.endsWith("/reviews")
                ? []
                : { state: "open", merged: false, html_url: "https://codeberg.org/a/b/pulls/9" },
            },
          }),
        ),
      );
      const result = yield* Effect.flip(fetchPrActivity(config, fjref)).pipe(
        Effect.provide(fake.layer),
      );
      expect(result.message).toBe(
        "Forgejo collection incomplete: missing totals, repeated items, or inconsistent pagination",
      );
    }),
  );

  it.effect("records draft state from gh isDraft and the Forgejo draft field", () =>
    Effect.gen(function* () {
      const gh = fakeProc((args) => {
        if (args[1] === "pr") {
          expect(args.at(-1)).toBe("state,url,reviewDecision,statusCheckRollup,isDraft,title");
          return ok(
            JSON.stringify({
              ...JSON.parse(status),
              state: "OPEN",
              isDraft: true,
              title: "Add the thing",
            }),
          );
        }
        return ok(http([]));
      });
      const github = yield* fetchPrActivity(config, ref).pipe(Effect.provide(gh.layer));
      expect(github.status).toEqual({
        state: "open",
        url: "https://github.com/Owner/repo/pull/42",
        review: "approved",
        checks: "none",
        draft: true,
        title: "Add the thing",
      });
      const fj = fakeProc((args) =>
        args[3]!.endsWith("/pulls/9")
          ? ok(
              JSON.stringify({
                status: "success",
                result: {
                  status: 200,
                  headers: {},
                  body: {
                    state: "open",
                    merged: false,
                    draft: true,
                    title: "Forgejo thing",
                    html_url: "https://codeberg.org/a/b/pulls/9",
                    updated_at: "2025-01-02T03:04:05Z",
                    comments: 2,
                    review_comments: 1,
                  },
                },
              }),
            )
          : ok(http([])),
      );
      const forgejo = yield* readPr(config, fjRef, { since: "2025-01-02T03:04:05Z|2|1" }).pipe(
        Effect.provide(fj.layer),
      );
      expect(forgejo.status).toEqual({
        state: "open",
        url: "https://codeberg.org/a/b/pulls/9",
        checks: "unknown",
        review: "none",
        draft: true,
        title: "Forgejo thing",
      });
    }),
  );

  describe("change fingerprints", () => {
    it.effect("skips the activity lists of a Forgejo PR whose fingerprint is unchanged", () =>
      Effect.gen(function* () {
        const fake = fakeProc(() => fjPull(2));
        const result = yield* readPr(config, fjRef, { since: "2025-01-02T03:04:05Z|2|1" }).pipe(
          Effect.provide(fake.layer),
        );
        expect(result).toEqual({
          status: {
            state: "open",
            url: "https://codeberg.org/a/b/pulls/9",
            checks: "unknown",
            review: "none",
          },
          fingerprint: "2025-01-02T03:04:05Z|2|1",
          activities: undefined,
        });
        expect(fake.calls.length).toBe(1);
      }),
    );

    it.effect("reads the lists of a Forgejo PR whose fingerprint moved", () =>
      Effect.gen(function* () {
        const fake = fakeProc((args) =>
          args.includes("/repos/a/b/pulls/9") ? fjPull(3) : envelope([], 0),
        );
        const result = yield* readPr(config, fjRef, { since: "2025-01-02T03:04:05Z|2|1" }).pipe(
          Effect.provide(fake.layer),
        );
        expect(result.fingerprint).toBe("2025-01-02T03:04:05Z|3|1");
        expect(result.activities).toEqual([]);
        expect(fake.calls.length).toBe(3);
      }),
    );

    it.effect("takes a known GitHub status without asking for it, and skips unchanged lists", () =>
      Effect.gen(function* () {
        const known = {
          status: {
            state: "open" as const,
            url: "https://github.com/Owner/repo/pull/42",
            review: "none" as const,
            checks: "pass" as const,
          },
          fingerprint: "f1",
        };
        const skipped = fakeProc(() => ok());
        expect(
          yield* readPr(config, ref, { known, since: "f1" }).pipe(Effect.provide(skipped.layer)),
        ).toEqual({ status: known.status, fingerprint: "f1", activities: undefined });
        expect(skipped.calls.length).toBe(0);
        const read = fakeProc(() => ok(http([])));
        const result = yield* readPr(config, ref, { known, since: "f0" }).pipe(
          Effect.provide(read.layer),
        );
        expect(result.activities).toEqual([]);
        expect(read.calls.length).toBe(3);
      }),
    );
  });
});
