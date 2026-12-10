import { Console, Effect, Option } from "effect";
import { Argument, Command } from "effect/cli";
import { absolutePath, type Config } from "../lib/config.ts";
import { isOffline } from "../lib/state-store.ts";
import { Refused, resolveDomain } from "../lib/fleet.ts";
import { environment } from "../lib/cli-runtime.ts";
import { domainRepos } from "../lib/status.ts";
import { defaultStop } from "../lib/processes.ts";
import {
  context,
  pruneBranches,
  pruneEnded,
  type RemoteCheckout,
  remoteCheckouts,
  remoteTarget,
  removeMany,
  renderRows,
  report,
  type Row,
  stopDeletedFolders,
} from "../lib/sweep.ts";
import { mainCheckout } from "../lib/git.ts";
import {
  argument,
  booleanFlag,
  execute,
  optionalStringFlag,
  repeatedStringFlag,
} from "./common.ts";

/**
 * Main checkouts from explicit paths, else the domain's repos.
 * @param paths Paths given on the command line.
 * @param domain `--domain`.
 * @param config Config.
 * @returns Main checkouts.
 */
const reposFor = (paths: readonly string[], domain: string | undefined, config: Config) =>
  Effect.gen(function* () {
    if (paths.length === 0) return yield* domainRepos(config, yield* resolveDomain(domain));
    const repos: string[] = [];
    for (const path of paths) {
      const checkout = yield* mainCheckout(absolutePath(path, yield* environment));
      if (checkout && !repos.includes(checkout)) repos.push(checkout);
      if (!checkout) return yield* new Refused({ message: `${path} is not a Git checkout` });
    }
    return repos;
  });

/**
 * The checkouts on other machines the domain's Boundary records for these repos (all of them when
 * repos is undefined). No resolvable domain means none. An unreachable state home fails like any
 * other offline read; a backlog that cannot be read otherwise gives none and a warning line.
 * @param config Config.
 * @param domain `--domain`, else this coordinator's label.
 * @param repos Main checkouts here.
 * @returns Remote checkouts, and the warning when they were skipped.
 */
type FoundRemotes = { remotes: readonly RemoteCheckout[]; warning: string | undefined };
const noRemotes = (warning?: string): Effect.Effect<FoundRemotes> =>
  Effect.succeed({ remotes: [], warning });

const domainRemotes = (
  config: Config,
  domain: string | undefined,
  repos: readonly string[] | undefined,
) => {
  return resolveDomain(domain).pipe(
    Effect.flatMap((resolved) =>
      remoteCheckouts(config, resolved, repos).pipe(
        Effect.map((remotes): FoundRemotes => ({ remotes, warning: undefined })),
        Effect.catch((error) =>
          isOffline(error)
            ? Effect.fail(error)
            : noRemotes(`warning: remote checkouts skipped: ${error.message}`),
        ),
      ),
    ),
    Effect.catch((error) => (isOffline(error) ? Effect.fail(error) : noRemotes())),
  );
};

const sweepReportCommand = Command.make(
  "report",
  {
    repos: Argument.String("repos")
      .pipe(Argument.withDescription("checkouts (default: the domain's repos)"))
      .pipe(Argument.variadic()),
    domain: optionalStringFlag("domain", "domain (default: this coordinator's label)"),
    base: repeatedStringFlag("base", "extra base ref (repeatable)"),
    keep: repeatedStringFlag("keep", "folder never removed (repeatable)"),
    sizes: booleanFlag("sizes", "show sizes of non-KEEP worktrees"),
  },
  (options) =>
    execute((config) =>
      Effect.gen(function* () {
        const domain = Option.getOrUndefined(options.domain);
        const found = yield* reposFor(options.repos, domain, config);
        const { remotes, warning } = yield* domainRemotes(config, domain, found);
        if (warning !== undefined) yield* Console.error(warning);
        return renderRows(
          yield* report(
            config,
            found,
            { bases: options.base, keep: options.keep, sizes: options.sizes, nowMs: Date.now() },
            remotes,
          ),
        );
      }),
    ),
).pipe(
  Command.withDescription("one verdict per item, changing nothing: SAFE, CLOSE, ASK, KEEP, INFO"),
);

const sweepRemoveCommand = Command.make(
  "remove",
  {
    worktrees: Argument.String("worktrees")
      .pipe(Argument.withDescription("worktrees to remove"))
      .pipe(Argument.variadic()),
    allSafe: booleanFlag(
      "all-safe",
      "remove every SAFE worktree of the domain's repos (or --repo)",
    ),
    repo: repeatedStringFlag("repo", "repo for --all-safe (repeatable)"),
    domain: optionalStringFlag(
      "domain",
      "domain for --all-safe and for machine:/path worktrees (its Boundary's checkouts)",
    ),
    base: repeatedStringFlag("base", "extra base ref (repeatable)"),
  },
  (options) =>
    execute((config) =>
      Effect.gen(function* () {
        const domain = Option.getOrUndefined(options.domain);
        // A machine:/path worktree lives on another machine; only paths here are resolved here.
        const env = yield* environment;
        const targets = options.worktrees.map((path) =>
          remoteTarget(path) === undefined ? absolutePath(path, env) : path,
        );
        const repos: string[] = [];
        for (const path of targets) {
          if (remoteTarget(path) !== undefined) continue;
          const repo = yield* mainCheckout(path);
          if (repo && !repos.includes(repo)) repos.push(repo);
        }
        const allSafeRepos = options.allSafe ? yield* reposFor(options.repo, domain, config) : [];
        for (const repo of allSafeRepos) if (!repos.includes(repo)) repos.push(repo);
        const remoteTargets = targets.flatMap((path) => remoteTarget(path) ?? []);
        const recorded = yield* domainRemotes(config, domain, undefined);
        if (recorded.warning !== undefined) yield* Console.error(recorded.warning);
        const remotes = recorded.remotes.filter(
          (remote) =>
            allSafeRepos.includes(remote.repo) ||
            remoteTargets.some(
              (target) =>
                target.machine === remote.machine && target.path.startsWith(`${remote.checkout}/`),
            ),
        );
        for (const remote of remotes) if (!repos.includes(remote.repo)) repos.push(remote.repo);
        const ctx = yield* context(config, repos, options.base, [], remotes);
        let rows: readonly Row[] = [];
        if (options.allSafe) {
          rows = yield* report(
            config,
            repos,
            { bases: options.base, keep: [], sizes: false, nowMs: Date.now() },
            remotes,
          );
          for (const row of rows)
            if (
              row.verdict === "SAFE" &&
              row.text.startsWith("worktree ") &&
              row.path &&
              !targets.includes(row.path)
            )
              targets.push(row.path);
        }
        const stop = defaultStop();
        const deleted = options.allSafe ? yield* stopDeletedFolders(rows, stop) : [];
        if (targets.length === 0) return deleted.length > 0 ? deleted : ["no worktree to remove"];
        return [...(yield* removeMany(config, targets, ctx, stop)), ...deleted];
      }),
    ),
).pipe(
  Command.withDescription(
    "re-check each worktree and remove it only when SAFE: discard ignored files, git branch -d",
  ),
);

const sweepPruneBranchesCommand = Command.make(
  "prune-branches",
  {
    repoPath: argument("repo", "checkout"),
    branches: Argument.String("branches")
      .pipe(Argument.withDescription("landed branches to delete with git branch -d"))
      .pipe(Argument.variadic()),
    list: booleanFlag("list", "list landed branches"),
    prunable: booleanFlag(
      "prunable",
      "list local branches contained in a remote branch or PR head",
    ),
    base: repeatedStringFlag("base", "extra base ref (repeatable)"),
  },
  (options) =>
    execute((config) =>
      Effect.gen(function* () {
        const [repo] = yield* reposFor([options.repoPath], undefined, config);
        const ctx = yield* context(config, [repo ?? options.repoPath], options.base, []);
        return yield* pruneBranches(
          repo ?? options.repoPath,
          options.branches,
          options.list || options.branches.length === 0 || options.prunable,
          ctx,
          options.prunable,
        );
      }),
    ),
).pipe(
  Command.withDescription(
    "list or delete landed branches, or list mirrored local branches with --prunable (listing only)",
  ),
);

const sweepPruneEndedCommand = Command.make("prune-ended", {}, () =>
  execute((config) => pruneEnded(config)),
).pipe(Command.withDescription("delete ended-delegate records whose worktree folder is gone"));

export const sweepCommand = Command.make("sweep").pipe(
  Command.withDescription(
    "find finished worktrees, branches and records, and remove the safe ones",
  ),
  Command.withSubcommands([
    sweepReportCommand,
    sweepRemoveCommand,
    sweepPruneBranchesCommand,
    sweepPruneEndedCommand,
  ]),
);
