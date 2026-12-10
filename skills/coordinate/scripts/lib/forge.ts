import { Effect, Option, Schema } from "effect";
import type { ForgeKind } from "./config.ts";
import { Proc } from "./proc.ts";

/**
 * A repository on a forge, from its remote URL.
 */
export type RepoRef = { host: string; slug: string };

/**
 * The remote's host is neither configured nor recognized. Never guessed as GitHub.
 */
export class UnknownForge extends Schema.TaggedError<UnknownForge>()("UnknownForge", {
  host: Schema.String,
  message: Schema.String,
}) {}

/**
 * The forge CLI failed or printed something unreadable.
 */
export class ForgeError extends Schema.TaggedError<ForgeError>()("ForgeError", {
  repo: Schema.String,
  message: Schema.String,
}) {}

/**
 * A pull request normalized across GitHub and Forgejo.
 */
export type PullRequest = {
  number: number;
  url: string;
  state: "open" | "merged" | "closed";
  /**
   * Head branch name; undefined for Forgejo AGit PRs, whose head is `refs/pull/<n>/head`.
   */
  headRef?: string | undefined;
  headSha: string;
  base: string;
  checks: "pass" | "fail" | "pending" | "none" | "unknown";
  review: "approved" | "changes_requested" | "none";
  /** Commit and tree ids in the PR history, when GitHub history discovery succeeded. */
  history?: readonly { sha: string; treeSha: string }[];
};

/**
 * Parse a Git remote URL into host and `owner/name`.
 * @param url `git@host:o/n.git`, `ssh://user@host:port/o/n.git` or `https://host/o/n`.
 * @returns The repo, or undefined when the URL has no owner/name path.
 */
export const parseRemote = (url: string): RepoRef | undefined => {
  const trimmed = url.trim();
  const scp = /^(?:[^@/]+@)?([^:/]+):(?!\/)(.+?)(?:\.git)?\/?$/.exec(trimmed);
  const full = /^[a-z+]+:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+?)(?:\.git)?\/?$/.exec(trimmed);
  const match = trimmed.includes("://") ? full : scp;
  if (!match) return undefined;
  const [, host, path] = match;
  if (!host || !path || !/^[^/]+\/[^/]+$/.test(path)) return undefined;
  return { host: host.toLowerCase(), slug: path };
};

/**
 * Which CLI owns a host: the config, else a Forgejo host the `forgejo` CLI has credentials for.
 * @param host Remote host.
 * @param forges Configured host map.
 * @returns The forge kind.
 */
export const forgeKind = Effect.fn("forgeKind")(function* (
  host: string,
  forges: Readonly<Record<string, ForgeKind>>,
) {
  const configured = forges[host];
  if (configured) return configured;
  const proc = yield* Proc;
  const status = yield* proc
    .run(["forgejo", "--agent", "auth", "status", "--host", host], {
      timeoutMs: 20_000,
    })
    .pipe(Effect.option);
  if (
    Option.isSome(status) &&
    status.value.exitCode === 0 &&
    /"status":"success"/.test(status.value.stdout)
  )
    return "forgejo" satisfies ForgeKind;
  return yield* new UnknownForge({
    host,
    message: `no forge known for ${host}: add it to "forges" in the coordinator config ({"${host}": "github" | "forgejo"})`,
  });
});

const GhCheck = Schema.Struct({
  conclusion: Schema.optionalKey(Schema.NullOr(Schema.String)),
  status: Schema.optionalKey(Schema.NullOr(Schema.String)),
  state: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const GhPr = Schema.Struct({
  number: Schema.Number,
  url: Schema.String,
  state: Schema.String,
  headRefName: Schema.String,
  headRefOid: Schema.String,
  baseRefName: Schema.String,
  reviewDecision: Schema.optionalKey(Schema.NullOr(Schema.String)),
  // Decoded per PR in `rollupChecks`, so one unreadable rollup costs that PR its checks, not the list.
  statusCheckRollup: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
});

const FAILED = new Set([
  "FAILURE",
  "ERROR",
  "TIMED_OUT",
  "CANCELLED",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
]);

const ghChecks = (
  rollup: ReadonlyArray<typeof GhCheck.Type> | null | undefined,
): PullRequest["checks"] => {
  if (!rollup || rollup.length === 0) return "none";
  const results = rollup.map((check) => (check.conclusion || check.state || "").toUpperCase());
  if (results.some((result) => FAILED.has(result))) return "fail";
  if (
    rollup.some(
      (check) =>
        (check.status ?? "COMPLETED").toUpperCase() !== "COMPLETED" ||
        results.some((r) => r === "PENDING" || r === ""),
    )
  )
    return "pending";
  return "pass";
};

const rollupChecks = (rollup: unknown): PullRequest["checks"] => {
  const decoded = Schema.decodeUnknownOption(Schema.NullOr(Schema.Array(GhCheck)))(rollup ?? null);
  return Option.isSome(decoded) ? ghChecks(decoded.value) : "none";
};

/**
 * Normalize `gh pr list --json` output.
 * @param text JSON text.
 * @returns Pull requests.
 */
export const parseGhPrs = (text: string): PullRequest[] =>
  Schema.decodeUnknownSync(Schema.Array(GhPr))(JSON.parse(text)).map((pr) => ({
    number: pr.number,
    url: pr.url,
    state: pr.state === "OPEN" ? "open" : pr.state === "MERGED" ? "merged" : "closed",
    headRef: pr.headRefName,
    headSha: pr.headRefOid,
    base: pr.baseRefName,
    checks: rollupChecks(pr.statusCheckRollup),
    review:
      pr.reviewDecision === "APPROVED"
        ? "approved"
        : pr.reviewDecision === "CHANGES_REQUESTED"
          ? "changes_requested"
          : "none",
  }));

const parseGhOpenPrs = (text: string): PullRequest[] =>
  text
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [number, url, headRef, headSha, base] = line.split(String.fromCharCode(9));
      if (
        !number ||
        !/^[0-9]+$/.test(number) ||
        !url ||
        !headRef ||
        !headSha ||
        !/^[0-9a-f]{40}$/i.test(headSha) ||
        !base
      )
        throw new Error("malformed GitHub open PR row");
      return {
        number: Number(number),
        url,
        state: "open",
        headRef,
        headSha,
        base,
        checks: "none",
        review: "none",
      } satisfies PullRequest;
    });

const FjPr = Schema.Struct({
  index: Schema.Number,
  web_url: Schema.String,
  state: Schema.String,
  merged: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  head: Schema.String,
  head_sha: Schema.String,
  base: Schema.String,
});

const FjEnvelope = Schema.Struct({
  status: Schema.String,
  result: Schema.NullOr(Schema.Struct({ items: Schema.Array(FjPr) })),
  error: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ code: Schema.String, message: Schema.String })),
  ),
});

/**
 * Normalize `forgejo --agent pr list` output. Forgejo lists carry no check or review state.
 * @param text JSON envelope.
 * @returns Pull requests, or an error message from the envelope.
 */
export const parseForgejoPrs = (text: string): PullRequest[] | { error: string } => {
  const envelope = Schema.decodeUnknownSync(FjEnvelope)(JSON.parse(text));
  if (envelope.status !== "success" || envelope.result === null)
    return {
      error: envelope.error ? `${envelope.error.code}: ${envelope.error.message}` : envelope.status,
    };
  return envelope.result.items.map((pr) => ({
    number: pr.index,
    url: pr.web_url,
    state: pr.state === "open" ? "open" : pr.merged ? "merged" : "closed",
    headRef: pr.head.startsWith("refs/pull/") ? undefined : pr.head,
    headSha: pr.head_sha,
    base: pr.base,
    checks: "unknown",
    review: "none",
  }));
};

const FjStatuses = Schema.Struct({
  status: Schema.String,
  result: Schema.NullOr(
    Schema.Struct({ statuses: Schema.Array(Schema.Struct({ state: Schema.String })) }),
  ),
});

/**
 * Summarize `forgejo --agent pr checks` output.
 * @param text JSON envelope.
 * @returns The check summary.
 */
export const parseForgejoChecks = (text: string): PullRequest["checks"] => {
  const envelope = Schema.decodeUnknownSync(FjStatuses)(JSON.parse(text));
  if (envelope.status !== "success" || envelope.result === null) return "unknown";
  const states = envelope.result.statuses.map((status) => status.state);
  if (states.length === 0) return "none";
  if (states.some((state) => state === "failure" || state === "error")) return "fail";
  if (states.some((state) => state !== "success" && state !== "skipped")) return "pending";
  return "pass";
};

const sha40 = /^[0-9a-f]{40}$/i;

/** An open PR read by the history query: its row, its commits, and whether they were cut short. */
type OpenPrHistory = {
  pr: PullRequest;
  history: readonly { sha: string; treeSha: string }[] | undefined;
  truncated: boolean;
};

const OPEN_HISTORY_QUERY = `query($o: String!, $n: String!, $after: String) {
  repository(owner: $o, name: $n) {
    pullRequests(states: OPEN, first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number url headRefName headRefOid baseRefName
        commits(first: 100) { totalCount nodes { commit { oid tree { oid } } } }
      }
    }
  }
}`;

/**
 * Every open PR of a repository with its commit and tree ids, in one GraphQL request per 100 PRs
 * (instead of a list request plus one commits request per open PR).
 * @param repo Repository.
 * @param proc Subprocess runner.
 * @returns The open PRs, or undefined when the query was refused or unreadable, so the caller reads them the long way.
 */
const openPrHistories = (repo: RepoRef, proc: Proc["Service"]) =>
  Effect.gen(function* () {
    const [owner, name] = repo.slug.split("/");
    const found: OpenPrHistory[] = [];
    let after: string | undefined;
    for (let page = 0; page < 10; page++) {
      const out = yield* proc.run(
        [
          "gh",
          "api",
          "graphql",
          "--hostname",
          repo.host,
          "-f",
          `query=${OPEN_HISTORY_QUERY}`,
          "-f",
          `o=${owner}`,
          "-f",
          `n=${name}`,
          ...(after === undefined ? [] : ["-f", `after=${after}`]),
        ],
        { timeoutMs: 60_000 },
      );
      if (out.exitCode !== 0) return undefined;
      const connection = yield* Effect.try({
        try: () => {
          const body = JSON.parse(out.stdout) as {
            data?: { repository?: { pullRequests?: Record<string, any> } | null } | null;
          };
          const prs = body.data?.repository?.pullRequests;
          if (prs == null || !Array.isArray(prs.nodes)) throw new Error("no pullRequests");
          for (const node of prs.nodes) {
            const commits = node.commits.nodes.map((entry: any) => ({
              sha: String(entry.commit.oid),
              treeSha: String(entry.commit.tree.oid),
            }));
            if (
              !Number.isSafeInteger(node.number) ||
              typeof node.url !== "string" ||
              typeof node.headRefName !== "string" ||
              !sha40.test(node.headRefOid) ||
              typeof node.baseRefName !== "string" ||
              commits.some(
                (c: { sha: string; treeSha: string }) =>
                  !sha40.test(c.sha) || !sha40.test(c.treeSha),
              )
            )
              throw new Error("malformed pull request");
            found.push({
              pr: {
                number: node.number,
                url: node.url,
                state: "open",
                headRef: node.headRefName,
                headSha: node.headRefOid,
                base: node.baseRefName,
                checks: "none",
                review: "none",
              },
              history: commits.length > 0 ? commits : undefined,
              truncated: node.commits.totalCount > commits.length,
            });
          }
          return prs.pageInfo as { hasNextPage: boolean; endCursor: string | null };
        },
        catch: () => undefined,
      }).pipe(Effect.option);
      if (Option.isNone(connection)) return undefined;
      if (!connection.value.hasNextPage || connection.value.endCursor === null) return found;
      after = connection.value.endCursor;
    }
    return undefined;
  }).pipe(Effect.catch(() => Effect.succeed(undefined)));

/**
 * The author's PRs plus every other open PR, the author's row winning where both name one.
 * @param listed PRs from the author-scoped list.
 * @param open Open PRs from the open-PR read.
 * @returns The union.
 */
const mergeOpenPrs = (listed: PullRequest[], open: readonly PullRequest[]): PullRequest[] => {
  const merged = new Map(listed.map((pr) => [pr.number, pr]));
  for (const pr of open) {
    const existing = merged.get(pr.number);
    merged.set(pr.number, existing ? { ...pr, ...existing } : pr);
  }
  return [...merged.values()];
};

/**
 * What `gh` prints when it has no login (exit 4) or its token is rejected.
 */
const GH_AUTH_FAILURE = /gh auth login|not logged in|HTTP 401|bad credentials/iu;

/**
 * The user's pull requests in a repository, newest first.
 * @param repo Repository.
 * @param kind Forge kind.
 * @param withChecks Also fetch check state for open PRs.
 * @returns Pull requests.
 */
export const listPullRequests = Effect.fn("listPullRequests")(function* (
  repo: RepoRef,
  kind: ForgeKind,
  withChecks = false,
  withHistory = false,
) {
  const proc = yield* Proc;
  const label = `${repo.host}/${repo.slug}`;
  const fail = (message: string) => new ForgeError({ repo: label, message });
  const argv =
    kind === "github"
      ? [
          "gh",
          "pr",
          "list",
          "-R",
          label,
          "--author",
          "@me",
          "--state",
          "all",
          "--limit",
          "200",
          "--json",
          `number,url,state,headRefName,headRefOid,baseRefName,reviewDecision${
            withChecks ? ",statusCheckRollup" : ""
          }`,
        ]
      : [
          "forgejo",
          "--agent",
          "pr",
          "list",
          "--host",
          repo.host,
          "--repo",
          repo.slug,
          "--state",
          "all",
          "--limit",
          "50",
        ];
  const out = yield* proc.run(argv, { timeoutMs: 60_000 }).pipe(
    Effect.mapError((error) => {
      if (kind !== "github") return fail(error.message);
      if (error.timedOut === true)
        return fail(
          `GitHub PR discovery timed out: ${error.message}. This is usually transient (a slow network or GitHub); the watcher retries on its next forge check.`,
        );
      return fail(
        `GitHub PR discovery unavailable: ${error.message}. Install gh or put it on PATH, then retry.`,
      );
    }),
  );
  if (kind === "github" && out.exitCode !== 0) {
    const detail = (out.stderr || out.stdout).trim().slice(0, 300) || `gh exited ${out.exitCode}`;
    if (out.exitCode !== 4 && !GH_AUTH_FAILURE.test(detail))
      return yield* fail(
        `GitHub PR discovery failed: ${detail}. The watcher retries on its next forge check; if it persists, run the gh command by hand.`,
      );
    return yield* fail(
      `GitHub PR discovery unavailable: ${detail}. Check 'gh auth status' and authenticate with 'gh auth login', then retry.`,
    );
  }
  const parsed = yield* Effect.try({
    try: () => (kind === "github" ? parseGhPrs(out.stdout) : parseForgejoPrs(out.stdout)),
    catch: (cause) => fail(`unreadable output: ${String(cause).slice(0, 200)}`),
  });
  if (!Array.isArray(parsed)) return yield* fail(parsed.error);
  const graph = kind === "github" && withHistory ? yield* openPrHistories(repo, proc) : undefined;
  const allOpenPrs =
    graph !== undefined
      ? mergeOpenPrs(
          parsed,
          graph.map(({ pr }) => pr),
        )
      : kind === "github" && withHistory
        ? yield* proc
            .run(
              [
                "gh",
                "api",
                "--hostname",
                repo.host,
                "--paginate",
                `repos/${repo.slug}/pulls?state=open&per_page=100`,
                "--jq",
                ".[] | [.number, .html_url, .head.ref, .head.sha, .base.ref] | @tsv",
              ],
              { timeoutMs: 60_000 },
            )
            .pipe(
              Effect.flatMap((result) =>
                Effect.try({
                  try: () => {
                    if (result.exitCode !== 0) return parsed;
                    const supplemental = parseGhOpenPrs(result.stdout);
                    const merged = new Map(parsed.map((pr) => [pr.number, pr]));
                    for (const pr of supplemental) {
                      const existing = merged.get(pr.number);
                      merged.set(pr.number, existing ? { ...pr, ...existing } : pr);
                    }
                    return [...merged.values()];
                  },
                  catch: () => parsed,
                }),
              ),
              Effect.catch(() => Effect.succeed(parsed)),
            )
        : parsed;
  const graphEntries = new Map((graph ?? []).map((entry) => [entry.pr.number, entry]));
  const prsWithHistory = withHistory
    ? yield* Effect.forEach(
        allOpenPrs,
        (pr) => {
          if (kind !== "github" || pr.state !== "open") return Effect.succeed(pr);
          const entry = graphEntries.get(pr.number);
          // A PR the query read in full needs no request; one past the query's commit page, or one
          // it did not list, is read from its commits list.
          if (entry !== undefined && !entry.truncated)
            return Effect.succeed(
              entry.history === undefined ? pr : { ...pr, history: entry.history },
            );
          return proc
            .run(
              [
                "gh",
                "api",
                "--hostname",
                repo.host,
                "--paginate",
                `repos/${repo.slug}/pulls/${pr.number}/commits`,
                "--jq",
                ".[] | [.sha, .commit.tree.sha] | @tsv",
              ],
              { timeoutMs: 60_000 },
            )
            .pipe(
              Effect.flatMap((result) => {
                if (result.exitCode !== 0) return Effect.succeed(pr);
                const history = result.stdout.split(/\r?\n/).flatMap((line) => {
                  const [sha, treeSha] = line.split(String.fromCharCode(9));
                  return sha &&
                    treeSha &&
                    /^[0-9a-f]{40}$/i.test(sha) &&
                    /^[0-9a-f]{40}$/i.test(treeSha)
                    ? [{ sha, treeSha }]
                    : [];
                });
                return Effect.succeed(history.length > 0 ? { ...pr, history } : pr);
              }),
              Effect.catch(() => Effect.succeed(pr)),
            );
        },
        { concurrency: 4 },
      )
    : parsed;
  // GitHub's list already carries each PR's check rollup, read for open PRs only; Forgejo reads
  // checks per PR.
  if (kind === "github")
    return withChecks
      ? prsWithHistory.map((pr) => (pr.state === "open" ? pr : { ...pr, checks: "none" as const }))
      : prsWithHistory;
  if (!withChecks) return prsWithHistory;
  return yield* Effect.forEach(
    prsWithHistory,
    (pr) => {
      if (pr.state !== "open") return Effect.succeed(pr);
      return proc
        .run(
          [
            "forgejo",
            "--agent",
            "pr",
            "checks",
            String(pr.number),
            "--host",
            repo.host,
            "--repo",
            repo.slug,
          ],
          { timeoutMs: 30_000 },
        )
        .pipe(
          Effect.map((checks) => ({ ...pr, checks: parseForgejoChecks(checks.stdout) })),
          Effect.catch(() => Effect.succeed(pr)),
        );
    },
    { concurrency: 4 },
  );
});

/**
 * The PRs that speak for a branch. Any PR whose head is the branch tip matches. Otherwise an open PR
 * matches by head name, and a closed or merged one by head name only when the branch holds nothing past
 * the PR's head, so a reused branch name does not inherit it.
 * @param prs The repo's pull requests.
 * @param branch Branch name.
 * @param tip The branch's tip commit.
 * @param tipWithin Whether the tip is an ancestor of (or equal to) a given commit.
 * @returns Matching pull requests.
 */
export const prsForBranch = <E, R>(
  prs: readonly PullRequest[],
  branch: string,
  tip: string,
  tipWithin: (sha: string) => Effect.Effect<boolean, E, R>,
): Effect.Effect<PullRequest[], E, R> =>
  Effect.filter(prs, (pr) => {
    const named = pr.headRef === branch;
    if (pr.headSha === tip) return Effect.succeed(true);
    if (pr.state === "open") return Effect.succeed(named);
    // An AGit PR (no head name) speaks for a branch only at its exact head: older branches are
    // ancestors of every later PR head, so ancestry would match them all.
    if (!named) return Effect.succeed(false);
    return tipWithin(pr.headSha);
  });

/**
 * One state for a set of PRs: open wins, then merged, then closed.
 * @param prs Matching PRs.
 * @returns The summary state and a label such as "#12 merged".
 */
export const prSummary = (
  prs: readonly PullRequest[],
): { state: PullRequest["state"] | undefined; label: string } => {
  if (prs.length === 0) return { state: undefined, label: "" };
  const states = new Set(prs.map((pr) => pr.state));
  const state = states.has("open") ? "open" : states.has("merged") ? "merged" : "closed";
  return { state, label: prs.map((pr) => `#${pr.number} ${pr.state}`).join(",") };
};
