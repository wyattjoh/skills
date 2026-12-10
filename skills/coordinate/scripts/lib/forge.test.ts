import { describe, expect, it } from "@effect/vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { withProc, failureIn } from "./fixture.ts";
import {
  forgeKind,
  listPullRequests,
  parseForgejoChecks,
  parseForgejoPrs,
  parseGhPrs,
  parseRemote,
  prsForBranch,
  prSummary,
  type PullRequest,
} from "./forge.ts";
import { fakeProc, ok, Proc, SpawnError } from "./proc.ts";

const testdata = (name: string) =>
  readFileSync(join(import.meta.dirname, "..", "testdata", name), "utf8");

const row = (number: number, headSha: string) =>
  [number, `https://github.com/o/r/pull/${number}`, `feature-${number}`, headSha, "main"].join(
    String.fromCharCode(9),
  );

describe("parseRemote", () => {
  it("reads scp, ssh and https URLs", () => {
    expect(parseRemote("forgejo@git.example.net:owner/app.git")).toEqual({
      host: "git.example.net",
      slug: "owner/app",
    });
    expect(parseRemote("ssh://forgejo@git.example.net:2222/owner/app.git")).toEqual({
      host: "git.example.net",
      slug: "owner/app",
    });
    expect(parseRemote("https://github.com/Owner/repo")).toEqual({
      host: "github.com",
      slug: "Owner/repo",
    });
    expect(parseRemote("git@github.com:owner/repo.git")).toEqual({
      host: "github.com",
      slug: "owner/repo",
    });
  });

  it("rejects paths without owner/name", () => {
    expect(parseRemote("/srv/git/app.git")).toBe(undefined);
    expect(parseRemote("https://host/a/b/c")).toBe(undefined);
  });
});

describe("forgeKind", () => {
  it.effect("uses the config map without spawning", () =>
    Effect.gen(function* () {
      const fake = fakeProc(() => ok());
      expect(yield* withProc(forgeKind("github.com", { "github.com": "github" }), fake.layer)).toBe(
        "github",
      );
      expect(fake.calls.length).toBe(0);
    }),
  );

  it.effect("accepts a host the forgejo CLI holds credentials for", () =>
    Effect.gen(function* () {
      const fake = fakeProc(() => ok('{"status":"success","result":{}}'));
      expect(yield* withProc(forgeKind("git.example.net", {}), fake.layer)).toBe("forgejo");
      expect(fake.calls[0]?.argv).toEqual([
        "forgejo",
        "--agent",
        "auth",
        "status",
        "--host",
        "git.example.net",
      ]);
    }),
  );

  it.effect("fails on an unknown host instead of guessing GitHub", () =>
    Effect.gen(function* () {
      const fake = fakeProc(() => ({ exitCode: 1, stdout: '{"status":"error"}', stderr: "" }));
      const error = yield* failureIn(forgeKind("git.example.net", {}), fake.layer);
      expect(error === "no failure" ? "" : error.constructor.name).toBe("UnknownForge");
    }),
  );
});

const envelope = (states: string[]) =>
  JSON.stringify({ status: "success", result: { statuses: states.map((state) => ({ state })) } });

describe("parse PR lists", () => {
  it("normalizes gh output", () => {
    const prs = parseGhPrs(testdata("gh-pr-list.json"));
    expect(prs.map((pr) => [pr.number, pr.state, pr.checks, pr.headRef])).toEqual([
      [99, "open", "pass", "wyattjoh/weekly-skill-freshness"],
      [98, "merged", "pass", "wyattjoh/fix-ci-spawnsync-hang"],
    ]);
  });

  it("normalizes forgejo output, with AGit heads as undefined", () => {
    const prs = parseForgejoPrs(testdata("forgejo-pr-list.json"));
    expect(Array.isArray(prs)).toBe(true);
    const list = Array.isArray(prs) ? prs : [];
    expect(list.map((pr) => [pr.number, pr.state, pr.headRef])).toEqual([
      [45, "merged", undefined],
      [44, "merged", undefined],
      [43, "merged", undefined],
      [46, "open", "owner/feature-x"],
    ]);
  });

  it("returns the envelope error", () => {
    expect(
      parseForgejoPrs(
        '{"status":"error","result":null,"error":{"code":"host.required","message":"host.required"}}',
      ),
    ).toEqual({
      error: "host.required: host.required",
    });
  });

  it("summarizes forgejo checks", () => {
    expect([
      parseForgejoChecks(envelope(["success"])),
      parseForgejoChecks(envelope(["success", "failure"])),
      parseForgejoChecks(envelope(["pending"])),
      parseForgejoChecks(envelope([])),
    ]).toEqual(["pass", "fail", "pending", "none"]);
  });
});

describe("listPullRequests", () => {
  it.effect("queries gh with the host in -R", () =>
    Effect.gen(function* () {
      const fake = fakeProc(() => ok(testdata("gh-pr-list.json")));
      const prs = yield* withProc(
        listPullRequests({ host: "github.com", slug: "o/r" }, "github"),
        fake.layer,
      );
      expect(prs.length).toBe(2);
      expect(fake.calls[0]?.argv.slice(0, 5)).toEqual(["gh", "pr", "list", "-R", "github.com/o/r"]);
      expect(fake.calls[0]?.argv.at(-1)).toBe(
        "number,url,state,headRefName,headRefOid,baseRefName,reviewDecision",
      );
    }),
  );

  it.effect("diagnoses a missing gh executable as unavailable PR discovery", () =>
    Effect.gen(function* () {
      const missing = Layer.succeed(
        Proc,
        Proc.of({
          run: (argv) =>
            Effect.fail(new SpawnError({ argv: [...argv], message: "gh: executable not found" })),
        }),
      );
      const error = yield* failureIn(
        listPullRequests({ host: "github.com", slug: "o/r" }, "github"),
        missing,
      );
      expect(error instanceof Error ? error.message : String(error)).toContain(
        "GitHub PR discovery unavailable: gh: executable not found. Install gh or put it on PATH, then retry.",
      );
    }),
  );

  it.effect("diagnoses failed gh authentication instead of treating it as an empty PR list", () =>
    Effect.gen(function* () {
      const fake = fakeProc(() => ({ exitCode: 4, stdout: "", stderr: "not logged in" }));
      const error = yield* failureIn(
        listPullRequests({ host: "github.com", slug: "o/r" }, "github"),
        fake.layer,
      );
      expect(error instanceof Error ? error.message : String(error)).toContain(
        "GitHub PR discovery unavailable: not logged in. Check 'gh auth status' and authenticate with 'gh auth login'",
      );
    }),
  );

  it.effect("reports a gh timeout as transient, not as a missing or unauthenticated gh", () =>
    Effect.gen(function* () {
      const slow = Layer.succeed(
        Proc,
        Proc.of({
          run: (argv) =>
            Effect.fail(
              new SpawnError({
                argv: [...argv],
                message: "gh timed out after 60s",
                timedOut: true,
              }),
            ),
        }),
      );
      const error = yield* failureIn(
        listPullRequests({ host: "github.com", slug: "o/r" }, "github"),
        slow,
      );
      expect(error instanceof Error ? error.message : String(error)).toBe(
        "GitHub PR discovery timed out: gh timed out after 60s. This is usually transient (a slow network or GitHub); the watcher retries on its next forge check.",
      );
    }),
  );

  it.effect("diagnoses gh's not-logged-in exit as an authentication failure", () =>
    Effect.gen(function* () {
      const fake = fakeProc(() => ({
        exitCode: 4,
        stdout: "",
        stderr: "To get started with GitHub CLI, please run:  gh auth login\n",
      }));
      const error = yield* failureIn(
        listPullRequests({ host: "github.com", slug: "o/r" }, "github"),
        fake.layer,
      );
      expect(error instanceof Error ? error.message : String(error)).toBe(
        "GitHub PR discovery unavailable: To get started with GitHub CLI, please run:  gh auth login. Check 'gh auth status' and authenticate with 'gh auth login', then retry.",
      );
    }),
  );

  it.effect("diagnoses rejected gh credentials as an authentication failure", () =>
    Effect.gen(function* () {
      const fake = fakeProc(() => ({
        exitCode: 1,
        stdout: "",
        stderr: "HTTP 401: Bad credentials",
      }));
      const error = yield* failureIn(
        listPullRequests({ host: "github.com", slug: "o/r" }, "github"),
        fake.layer,
      );
      expect(error instanceof Error ? error.message : String(error)).toBe(
        "GitHub PR discovery unavailable: HTTP 401: Bad credentials. Check 'gh auth status' and authenticate with 'gh auth login', then retry.",
      );
    }),
  );

  it.effect("reports any other gh failure as transient, not as an authentication problem", () =>
    Effect.gen(function* () {
      const fake = fakeProc(() => ({
        exitCode: 1,
        stdout: "",
        stderr: "HTTP 502: Bad Gateway (https://api.github.com/graphql)",
      }));
      const error = yield* failureIn(
        listPullRequests({ host: "github.com", slug: "o/r" }, "github"),
        fake.layer,
      );
      expect(error instanceof Error ? error.message : String(error)).toBe(
        "GitHub PR discovery failed: HTTP 502: Bad Gateway (https://api.github.com/graphql). The watcher retries on its next forge check; if it persists, run the gh command by hand.",
      );
    }),
  );

  it.effect(
    "merges paginated all-open PRs with existing all-state PRs and preserves prior fields",
    () =>
      Effect.gen(function* () {
        const sha = "a".repeat(40);
        const treeSha = "b".repeat(40);
        const fake = fakeProc((argv) => {
          if (argv[1] === "api" && argv.includes("repos/o/r/pulls?state=open&per_page=100"))
            return ok(
              `${row(99, "c".repeat(40))}${String.fromCharCode(10)}${row(42, "d".repeat(40))}${String.fromCharCode(10)}`,
            );
          if (argv[1] === "api" && argv.some((arg) => arg.includes("pulls/99/commits")))
            return ok(`${sha}${String.fromCharCode(9)}${treeSha}${String.fromCharCode(10)}`);
          if (argv[1] === "api" && argv.some((arg) => arg.includes("pulls/42/commits")))
            return ok(
              `${"e".repeat(40)}${String.fromCharCode(9)}${"f".repeat(40)}${String.fromCharCode(10)}`,
            );
          return ok(testdata("gh-pr-list.json"));
        });
        const prs = yield* withProc(
          listPullRequests({ host: "github.com", slug: "o/r" }, "github", false, true),
          fake.layer,
        );
        expect(prs.map((pr) => [pr.number, pr.state])).toEqual([
          [99, "open"],
          [98, "merged"],
          [42, "open"],
        ]);
        expect(prs[0]?.headSha).toBe("31900b4b5c1a7f3b50667aba20a50e9b11b0e626");
        expect(prs[0]?.history).toEqual([{ sha, treeSha }]);
        expect(fake.calls.some((call) => call.argv.includes("--paginate"))).toBe(true);
        expect(
          fake.calls
            .filter((call) => call.argv.includes("--hostname"))
            .map((call) => call.argv[call.argv.indexOf("--hostname") + 1]),
        ).toEqual(["github.com", "github.com", "github.com", "github.com"]);
        expect(
          fake.calls.every((call) => !call.argv.includes("--author") || call.argv[1] === "pr"),
        ).toBe(true);
      }),
  );

  it.effect("keeps the original all-state PR list when supplemental open discovery fails", () =>
    Effect.gen(function* () {
      const fake = fakeProc((argv) =>
        argv[1] === "api"
          ? { exitCode: 4, stdout: "", stderr: "not logged in" }
          : ok(testdata("gh-pr-list.json")),
      );
      const prs = yield* withProc(
        listPullRequests({ host: "github.com", slug: "o/r" }, "github", false, true),
        fake.layer,
      );
      expect(prs.map((pr) => [pr.number, pr.state])).toEqual([
        [99, "open"],
        [98, "merged"],
      ]);
      expect(prs[0]?.history).toBe(undefined);
    }),
  );

  it.effect("reads GitHub checks for open PRs from the one list request", () =>
    Effect.gen(function* () {
      const fake = fakeProc(() => ok(testdata("gh-pr-list.json")));
      const prs = yield* withProc(
        listPullRequests({ host: "github.com", slug: "o/r" }, "github", true),
        fake.layer,
      );
      expect(prs.map((item) => [item.state, item.checks])).toEqual([
        ["open", "pass"],
        ["merged", "none"],
      ]);
      expect(fake.calls.map((call) => call.argv.slice(0, 3))).toEqual([["gh", "pr", "list"]]);
      expect(fake.calls[0]?.argv).toEqual([
        "gh",
        "pr",
        "list",
        "-R",
        "github.com/o/r",
        "--author",
        "@me",
        "--state",
        "all",
        "--limit",
        "200",
        "--json",
        "number,url,state,headRefName,headRefOid,baseRefName,reviewDecision,statusCheckRollup",
      ]);
    }),
  );

  it.effect("keeps the list and the PR when one PR's GitHub check output is invalid", () =>
    Effect.gen(function* () {
      const list = (JSON.parse(testdata("gh-pr-list.json")) as Record<string, unknown>[]).map(
        (pr, index) => (index === 0 ? { ...pr, statusCheckRollup: [{ conclusion: 42 }] } : pr),
      );
      const fake = fakeProc(() => ok(JSON.stringify(list)));
      const prs = yield* withProc(
        listPullRequests({ host: "github.com", slug: "o/r" }, "github", true),
        fake.layer,
      );
      expect(prs.map((item) => [item.number, item.checks])).toEqual([
        [99, "none"],
        [98, "none"],
      ]);
    }),
  );

  it.effect("reads every open PR and its commits in one GraphQL request", () =>
    Effect.gen(function* () {
      const sha = "a".repeat(40);
      const treeSha = "b".repeat(40);
      const node = (number: number, head: string) => ({
        number,
        url: `https://github.com/o/r/pull/${number}`,
        headRefName: `feature-${number}`,
        headRefOid: head,
        baseRefName: "main",
        commits: { totalCount: 1, nodes: [{ commit: { oid: sha, tree: { oid: treeSha } } }] },
      });
      const fake = fakeProc((argv) =>
        argv[2] === "graphql"
          ? ok(
              JSON.stringify({
                data: {
                  repository: {
                    pullRequests: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [node(99, "c".repeat(40)), node(42, "d".repeat(40))],
                    },
                  },
                },
              }),
            )
          : ok(testdata("gh-pr-list.json")),
      );
      const prs = yield* withProc(
        listPullRequests({ host: "github.com", slug: "o/r" }, "github", false, true),
        fake.layer,
      );
      expect(prs.map((pr) => [pr.number, pr.state, pr.history?.length])).toEqual([
        [99, "open", 1],
        [98, "merged", undefined],
        [42, "open", 1],
      ]);
      expect(fake.calls.map((call) => call.argv.slice(0, 3))).toEqual([
        ["gh", "pr", "list"],
        ["gh", "api", "graphql"],
      ]);
    }),
  );

  it.effect("reads the commits list of an open PR whose commits the query cut short", () =>
    Effect.gen(function* () {
      const sha = "a".repeat(40);
      const treeSha = "b".repeat(40);
      const fake = fakeProc((argv) => {
        if (argv[2] === "graphql")
          return ok(
            JSON.stringify({
              data: {
                repository: {
                  pullRequests: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        number: 99,
                        url: "https://github.com/o/r/pull/99",
                        headRefName: "feature-99",
                        headRefOid: "c".repeat(40),
                        baseRefName: "main",
                        commits: {
                          totalCount: 150,
                          nodes: [{ commit: { oid: sha, tree: { oid: treeSha } } }],
                        },
                      },
                    ],
                  },
                },
              },
            }),
          );
        if (argv.some((arg) => arg.includes("pulls/99/commits")))
          return ok(`${sha}${String.fromCharCode(9)}${treeSha}${String.fromCharCode(10)}`);
        return ok(testdata("gh-pr-list.json"));
      });
      const prs = yield* withProc(
        listPullRequests({ host: "github.com", slug: "o/r" }, "github", false, true),
        fake.layer,
      );
      expect(prs[0]?.history).toEqual([{ sha, treeSha }]);
      expect(fake.calls.map((call) => call.argv.slice(0, 3))).toEqual([
        ["gh", "pr", "list"],
        ["gh", "api", "graphql"],
        ["gh", "api", "--hostname"],
      ]);
    }),
  );

  it.effect("fetches forgejo checks for open PRs only", () =>
    Effect.gen(function* () {
      const fake = fakeProc((argv) =>
        argv[3] === "checks"
          ? ok(JSON.stringify({ status: "success", result: { statuses: [{ state: "failure" }] } }))
          : ok(testdata("forgejo-pr-list.json")),
      );
      const prs = yield* withProc(
        listPullRequests({ host: "git.example.net", slug: "owner/app" }, "forgejo", true),
        fake.layer,
      );
      expect(prs.find((pr) => pr.number === 46)?.checks).toBe("fail");
      expect(fake.calls.length).toBe(2);
    }),
  );
});

const pr = (fields: Partial<PullRequest>): PullRequest => ({
  number: 1,
  url: "u",
  state: "open",
  headRef: "b",
  headSha: "aaa",
  base: "main",
  checks: "none",
  review: "none",
  ...fields,
});

const within = (shas: string[]) => (sha: string) => Effect.succeed(shas.includes(sha));

describe("prsForBranch", () => {
  it.effect("matches an open PR by name or tip", () =>
    Effect.gen(function* () {
      const prs = [
        pr({ number: 1 }),
        pr({ number: 2, headRef: undefined, headSha: "tip" }),
        pr({ number: 3, headRef: "other" }),
      ];
      const matched = yield* prsForBranch(prs, "b", "tip", within([]));
      expect(matched.map((found) => found.number)).toEqual([1, 2]);
    }),
  );

  it.effect(
    "matches a merged PR by name when the branch holds nothing past its head, an AGit PR only at its exact head",
    () =>
      Effect.gen(function* () {
        const prs = [
          pr({ number: 1, state: "merged", headSha: "head1" }),
          pr({ number: 2, state: "merged", headRef: undefined, headSha: "head2" }),
          pr({ number: 3, state: "merged", headSha: "reused" }),
        ];
        const matched = yield* prsForBranch(prs, "b", "tip", within(["head1", "head2"]));
        expect(matched.map((found) => found.number)).toEqual([1]);
        const exact = yield* prsForBranch(prs, "b", "head2", within([]));
        expect(exact.map((found) => found.number)).toEqual([2]);
      }),
  );
});

describe("prSummary", () => {
  it("prefers open, then merged", () => {
    expect(
      prSummary([pr({ number: 1, state: "closed" }), pr({ number: 2, state: "merged" })]),
    ).toEqual({
      state: "merged",
      label: "#1 closed,#2 merged",
    });
    expect(prSummary([])).toEqual({ state: undefined, label: "" });
  });
});
