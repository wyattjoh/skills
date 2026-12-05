import { describe, expect, it } from "@effect/vitest";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { runCli } from "./cli-testing.ts";
import { ReviewIo, ReviewIoError } from "./review-io.ts";
import {
  formatCriticalAbort,
  formatDroppedNotice,
  formatHeadMismatchAbort,
  formatMethodologyAbort,
  detectMethodologyLeaks,
  submitPrReviewCli,
  type Finding,
} from "./submit-pr-review.ts";

const HERE = import.meta.dirname;
const REVIEW = join(HERE, "testdata/review.json");
const DIFF = readFileSync(join(HERE, "testdata/pr-diff.patch"), "utf8");
const EXPECTED = JSON.parse(readFileSync(join(HERE, "testdata/expected-payload.json"), "utf8"));
const HEAD = "1111111111111111111111111111111111111111";
const PR_ARGS = ["--pr", "123", "--owner", "acme", "--repo", "widgets"];
const ATTRIBUTION_ARGS = ["--agent-name", "Codex", "--human-name", "wyattjoh"];

const unrelated: Finding = {
  id: "ARCH-001",
  file: "src/unrelated.ts",
  line: 99,
  severity: "medium",
  category: "architecture",
  title: "t",
  description: "d",
  evidence: "e",
};

interface GhScript {
  /** stdout for `gh api` calls, keyed by the HTTP method in `-X` (GET when absent). */
  readonly api?: Partial<Record<"GET" | "POST" | "PATCH", string>>;
  readonly apiExit?: number;
}

/**
 * A ReviewIo whose gh answers like testdata/fake-gh: the fixture diff, HEAD as the
 * PR head, and scripted api responses. Records each call as its first two args,
 * and every api request body.
 */
const fakeIo = (files: Record<string, string>, script: GhScript = {}) => {
  const invocations: string[] = [];
  const bodies: unknown[] = [];
  const layer = Layer.succeed(ReviewIo, {
    gh: (args, stdin) =>
      Effect.sync(() => {
        invocations.push(args.slice(0, 2).join(" "));
        if (args[0] === "pr" && args[1] === "diff") return { stdout: DIFF, stderr: "", code: 0 };
        if (args[0] === "pr" && args[1] === "view")
          return { stdout: `${HEAD}\n`, stderr: "", code: 0 };
        if (stdin !== undefined) bodies.push(JSON.parse(stdin));
        const method = args.includes("-X") ? args[args.indexOf("-X") + 1] : "GET";
        const stdout = script.api?.[method as "GET" | "POST" | "PATCH"] ?? "";
        return { stdout, stderr: "", code: script.apiExit ?? 0 };
      }),
    readText: (path) =>
      path in files
        ? Effect.succeed(files[path])
        : Effect.fail(new ReviewIoError({ message: `ENOENT: ${path}` })),
  });
  return { invocations, bodies, layer };
};

const reviewFile = (review: unknown) => ({ "/review.json": JSON.stringify(review) });
const fixtureFiles = { [REVIEW]: readFileSync(REVIEW, "utf8") };
const fixtureDropped: Finding[] = JSON.parse(fixtureFiles[REVIEW]).findings.filter(
  (finding: Finding) => finding.id === "ARCH-001",
);

const submit = (args: readonly string[], io: ReturnType<typeof fakeIo>) =>
  runCli(submitPrReviewCli([...PR_ARGS, ...args, ...ATTRIBUTION_ARGS])).pipe(
    Effect.provide(io.layer),
  );

const critical: Finding = {
  id: "SEC-001",
  file: "src/unrelated.ts",
  line: 99,
  severity: "critical",
  category: "security",
  title: "Unsanitized input reaches shell",
  description: "This line is not in the diff.",
  evidence: "exec(req.body.cmd);",
};

describe("submit-pr-review CLI", () => {
  it.effect("--dry-run prints the payload and counters without calling gh api", () =>
    Effect.gen(function* () {
      const io = fakeIo(fixtureFiles);
      const result = yield* submit(["--findings", REVIEW, "--dry-run"], io);
      expect(result.code).toBe(0);
      const parsed = JSON.parse(result.stdout);
      expect(parsed.payload).toEqual(EXPECTED);
      expect(parsed.counters).toEqual({ inline: 2, dropped: 1, critical_dropped: 0 });
      expect(parsed.critical_dropped).toEqual([]);
      expect(parsed.head_sha).toBe(HEAD);
      expect(parsed.dropped.map((f: { id: string }) => f.id)).toEqual(["ARCH-001"]);
      expect(result.stderr).toBe(`${formatDroppedNotice(parsed.dropped)}\n`);
      expect(io.invocations).toEqual(["pr view", "pr diff"]);
    }),
  );

  it.effect("submit mode POSTs the payload and prints the review URL", () =>
    Effect.gen(function* () {
      const io = fakeIo(fixtureFiles, {
        api: {
          POST: JSON.stringify({
            html_url: "https://github.com/acme/widgets/pull/123#pullrequestreview-1",
          }),
        },
      });
      const result = yield* submit(["--findings", REVIEW], io);
      expect(result.code).toBe(0);
      expect(result.stdout).toBe("https://github.com/acme/widgets/pull/123#pullrequestreview-1\n");
      expect(io.bodies).toEqual([EXPECTED]);
    }),
  );

  it.effect("submit mode names dropped findings on stderr", () =>
    Effect.gen(function* () {
      const io = fakeIo(fixtureFiles, {
        api: { POST: JSON.stringify({ html_url: "https://example.test/r/1" }) },
      });
      const result = yield* submit(["--findings", REVIEW], io);
      expect(result.code).toBe(0);
      expect(result.stderr).toBe(`${formatDroppedNotice(fixtureDropped)}\n`);
    }),
  );

  it.effect("--pending leaves the review pending and says so", () =>
    Effect.gen(function* () {
      const io = fakeIo(fixtureFiles, {
        api: { POST: JSON.stringify({ html_url: "https://example.test/r/3" }) },
      });
      const result = yield* submit(["--findings", REVIEW, "--pending"], io);
      expect(result.code).toBe(0);
      expect(result.stdout).toBe("https://example.test/r/3\n");
      expect((io.bodies[0] as { event?: string }).event).toBe(undefined);
      expect(result.stderr).toBe(
        `${formatDroppedNotice(fixtureDropped)}\n` +
          "Left as a PENDING review \u{2014} visible only to you until you submit it from the " +
          "PR's Files changed tab. GitHub allows one pending review per user per PR.\n",
      );
    }),
  );

  it.effect("--expect-head mismatch aborts before fetching the diff or posting", () =>
    Effect.gen(function* () {
      const io = fakeIo(fixtureFiles);
      const stale = "0000000000000000000000000000000000000000";
      const result = yield* submit(["--findings", REVIEW, "--expect-head", stale], io);
      expect(result).toEqual({
        code: 1,
        stdout: "",
        stderr: `${formatHeadMismatchAbort(stale, HEAD)}\n`,
      });
      expect(io.invocations).toEqual(["pr view"]);
    }),
  );

  it.effect("--expect-head matching the current head submits normally", () =>
    Effect.gen(function* () {
      const io = fakeIo(fixtureFiles, {
        api: { POST: JSON.stringify({ html_url: "https://example.test/r/2" }) },
      });
      const result = yield* submit(["--findings", REVIEW, "--expect-head", HEAD], io);
      expect(result.code).toBe(0);
      expect(io.bodies).toEqual([EXPECTED]);
    }),
  );

  it.effect("submit fails closed when gh api exits non-zero", () =>
    Effect.gen(function* () {
      const io = fakeIo(fixtureFiles, { apiExit: 1 });
      const result = yield* submit(["--findings", REVIEW], io);
      expect(result).toEqual({
        code: 1,
        stdout: "",
        stderr:
          `${formatDroppedNotice(fixtureDropped)}\n` +
          "gh api POST review failed (exit 1). Response: \n" +
          "Attempted inline anchors: src/auth.ts:14, src/new-file.ts:1\n",
      });
    }),
  );

  it.effect("submits nothing when no finding anchors", () =>
    Effect.gen(function* () {
      const io = fakeIo(reviewFile({ summary: "summary", findings: [unrelated] }));
      const result = yield* submit(["--findings", "/review.json"], io);
      expect(result).toEqual({
        code: 0,
        stdout: "",
        stderr:
          `${formatDroppedNotice([unrelated])}\n` +
          "No findings anchor to the PR diff; nothing to submit.\n",
      });
      expect(io.invocations).toEqual(["pr view", "pr diff"]);
    }),
  );

  it.effect("--dry-run with nothing anchorable reports zero inline comments", () =>
    Effect.gen(function* () {
      const io = fakeIo(reviewFile({ summary: "summary", findings: [unrelated] }));
      const result = yield* submit(["--findings", "/review.json", "--dry-run"], io);
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout).counters).toEqual({
        inline: 0,
        dropped: 1,
        critical_dropped: 0,
      });
    }),
  );

  it.effect("a critical finding outside the diff fails a dry run with exit 2", () =>
    Effect.gen(function* () {
      const io = fakeIo(reviewFile({ summary: "Overview.", findings: [critical] }));
      const result = yield* submit(["--findings", "/review.json", "--dry-run"], io);
      expect(result.code).toBe(2);
      const parsed = JSON.parse(result.stdout);
      expect(parsed.counters.critical_dropped).toBe(1);
      expect(parsed.critical_dropped).toEqual([critical]);
      expect(result.stderr).toBe(
        `${formatDroppedNotice([critical])}\n${formatCriticalAbort([critical])}\n`,
      );
      expect(io.invocations).toEqual(["pr view", "pr diff"]);
    }),
  );

  it.effect("a critical finding outside the diff aborts a real submit without posting", () =>
    Effect.gen(function* () {
      const io = fakeIo(reviewFile({ summary: "Overview.", findings: [critical] }));
      const result = yield* submit(["--findings", "/review.json"], io);
      expect(result).toEqual({
        code: 1,
        stdout: "",
        stderr: `${formatCriticalAbort([critical])}\n`,
      });
      expect(io.invocations).toEqual(["pr view", "pr diff"]);
    }),
  );

  it.effect.each([
    [
      "summary",
      {
        summary: "Reviewed with Opus + Codex second-opinion validation.",
        description: "Raw token exposure in logs.",
      },
    ],
    [
      "finding description",
      {
        summary: "Clean summary for the PR author.",
        description: "(codex confirmed) Raw token exposure in logs.",
      },
    ],
  ] as const)("methodology chrome in the %s aborts before any gh call", ([, text]) =>
    Effect.gen(function* () {
      const finding: Finding = {
        id: "SEC-001",
        file: "src/auth.ts",
        line: 14,
        severity: "high",
        category: "security",
        title: "Token logged before validation",
        description: text.description,
        evidence: "console.log(token);",
      };
      const io = fakeIo(reviewFile({ summary: text.summary, findings: [finding] }));
      const result = yield* submit(["--findings", "/review.json", "--dry-run"], io);
      expect(result).toEqual({
        code: 1,
        stdout: "",
        stderr: `${formatMethodologyAbort(detectMethodologyLeaks(text.summary, [finding]))}\n`,
      });
      expect(io.invocations).toEqual([]);
    }),
  );

  it.effect("--update-existing rewrites the agent's own comments in place", () =>
    Effect.gen(function* () {
      const existing = EXPECTED.comments.map(
        (comment: { path: string; line: number; body: string }, i: number) => ({
          id: 10 + i,
          path: comment.path,
          line: comment.line,
          body: comment.body,
        }),
      );
      const io = fakeIo(fixtureFiles, { api: { GET: JSON.stringify(existing) } });
      const result = yield* submit(["--findings", REVIEW, "--update-existing"], io);
      expect(result.code).toBe(0);
      expect(result.stdout).toBe("updated 2 comment(s) on PR #123\n");
      expect(io.bodies).toEqual(
        EXPECTED.comments.map((comment: { body: string }) => ({ body: comment.body })),
      );
      expect(io.invocations).toEqual(["pr view", "pr diff", "api --paginate", "api -X", "api -X"]);
    }),
  );

  it.effect("names a missing required flag and exits 1", () =>
    Effect.gen(function* () {
      const io = fakeIo({});
      const result = yield* runCli(submitPrReviewCli(["--pr", "123"])).pipe(
        Effect.provide(io.layer),
      );
      expect(result).toEqual({ code: 1, stdout: "", stderr: "Missing required flag --owner\n" });
    }),
  );
});

describe("submit-pr-review entry point", () => {
  it("dry-runs against gh named by GH_PATH", () => {
    const result = spawnSync(
      "bun",
      [
        join(HERE, "submit-pr-review.ts"),
        ...PR_ARGS,
        "--findings",
        REVIEW,
        "--dry-run",
        ...ATTRIBUTION_ARGS,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          GH_PATH: join(HERE, "testdata/fake-gh"),
          FAKE_GH_DIFF_FILE: join(HERE, "testdata/pr-diff.patch"),
        },
      },
    );
    expect(result.status).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.payload).toEqual(EXPECTED);
    expect(parsed.head_sha).toBe(HEAD);
    expect(result.stderr).toBe(`${formatDroppedNotice(parsed.dropped)}\n`);
  });
});
