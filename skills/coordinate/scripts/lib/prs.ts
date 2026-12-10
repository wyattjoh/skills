import { Effect } from "effect";
import type { Config } from "./config.ts";
import {
  forgeKind,
  listPullRequests,
  parseRemote,
  prsForBranch,
  prSummary,
  type PullRequest,
  type RepoRef,
} from "./forge.ts";
import { readSnapshot, writeSnapshot } from "./forge-snapshot.ts";
import {
  gitTry,
  hasCommitsSince,
  isAncestor,
  type Landing,
  type LandingVerdicts,
  landedOn,
  remoteUrl,
} from "./git.ts";

/**
 * A checkout's pull requests, or why they could not be read. Never a silent empty list.
 */
export type RepoPrs =
  | { ok: true; repo: string; ref: RepoRef; kind: string; prs: PullRequest[] }
  | { ok: false; repo: string; error: string };

/** Run repository-scoped forge work with a small concurrency bound. */
export const forEachRepo = <A, E, R>(
  repos: readonly string[],
  f: (repo: string) => Effect.Effect<A, E, R>,
): Effect.Effect<readonly A[], E, R> => Effect.forEach(f, { concurrency: 4 })(repos);

/**
 * Read a checkout's pull requests from the forge its remote names.
 * @param config Config (forge map).
 * @param repo Main checkout.
 * @param withChecks Read check state for open PRs too.
 * @param withHistory Read each open PR's commit and tree ids too.
 * @returns PRs or the error. A read made within the last minute, here or by another command, is reused
 * when it covers what is asked for; a new read covers what that one did too.
 */
export const repoPullRequests = Effect.fn("repoPullRequests")(function* (
  config: Config,
  repo: string,
  withChecks = false,
  withHistory = false,
) {
  const url = yield* remoteUrl(repo);
  if (!url) return { ok: false, repo, error: "no remote" } satisfies RepoPrs;
  const ref = parseRemote(url);
  if (!ref)
    return { ok: false, repo, error: `remote ${url} has no owner/name path` } satisfies RepoPrs;
  const result = yield* Effect.gen(function* () {
    const kind = yield* forgeKind(ref.host, config.forges);
    const cached = yield* readSnapshot(config.stateDir, ref, Date.now());
    if (cached !== undefined && (cached.checks || !withChecks) && (cached.history || !withHistory))
      return { ok: true, repo, ref, kind, prs: cached.prs } satisfies RepoPrs;
    const checks = withChecks || cached?.checks === true;
    const history = withHistory || cached?.history === true;
    const at = Date.now();
    const prs = yield* listPullRequests(ref, kind, checks, history);
    yield* writeSnapshot(config.stateDir, ref, { at, checks, history, prs });
    return { ok: true, repo, ref, kind, prs } satisfies RepoPrs;
  }).pipe(
    Effect.catch((error) =>
      Effect.succeed({ ok: false, repo, error: error.message } satisfies RepoPrs),
    ),
  );
  return result as RepoPrs;
});

/**
 * What a task branch's PRs and the bases say about it.
 */
export type BranchState = {
  tip: string | undefined;
  hasCommits: boolean | undefined;
  prs: PullRequest[];
  prState: PullRequest["state"] | undefined;
  prLabel: string;
  landed: Landing | "pr-merged" | undefined;
  mirroredPr?: PullRequest;
};

/**
 * Join a branch to its PRs and check whether its work is on a base.
 * @param repo Repository.
 * @param branch Branch.
 * @param bases Base refs.
 * @param prs The repo's PRs (empty when unknown).
 * @param creationBase Recorded base SHA, or undefined to use the branch creation reflog.
 * @returns Branch state.
 */
export const branchState = Effect.fn("branchState")(function* (
  repo: string,
  branch: string,
  bases: readonly string[],
  prs: readonly PullRequest[],
  creationBase: string | undefined = undefined,
  landingVerdicts: LandingVerdicts | undefined = undefined,
) {
  const tip = yield* gitTry(repo, ["rev-parse", "--verify", "-q", `refs/heads/${branch}`]);
  if (!tip)
    return {
      tip: undefined,
      hasCommits: undefined,
      prs: [],
      prState: undefined,
      prLabel: "",
      landed: undefined,
      mirroredPr: undefined,
    } satisfies BranchState;
  const hasCommits = yield* hasCommitsSince(repo, branch, creationBase);
  const matched = yield* prsForBranch(prs, branch, tip, (sha) => isAncestor(repo, tip, sha));
  const tipTree = prs.some((pr) => pr.state === "open" && pr.history !== undefined)
    ? yield* gitTry(repo, ["rev-parse", "--verify", "-q", `${tip}^{tree}`])
    : undefined;
  const mirroredPr =
    prs.find(
      (pr) =>
        pr.state === "open" &&
        (pr.headSha === tip ||
          (pr.history?.some(({ sha, treeSha }) => sha === tip || treeSha === tipTree) ?? false) ||
          (tipTree !== undefined &&
            pr.history?.some(({ treeSha }) => treeSha === tipTree) === true)),
    ) ?? undefined;
  const joined =
    mirroredPr !== undefined && !matched.some((pr) => pr.number === mirroredPr.number)
      ? [...matched, mirroredPr]
      : matched;
  const summary = prSummary(joined);
  const landed: BranchState["landed"] =
    hasCommits !== true
      ? undefined
      : summary.state === "merged"
        ? "pr-merged"
        : yield* landedOn(repo, branch, bases, creationBase, hasCommits, landingVerdicts);
  return {
    tip,
    hasCommits,
    prs: joined,
    prState: summary.state,
    prLabel: mirroredPr ? `mirrored by #${mirroredPr.number}` : summary.label,
    landed,
    mirroredPr,
  } satisfies BranchState;
});
