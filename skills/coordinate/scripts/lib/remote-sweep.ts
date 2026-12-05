import { statSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect, Schema } from "effect";
import type { PullRequest } from "./forge.ts";
import { cleanGitEnv, UNSET_GIT } from "./git-env.ts";
import {
  defaultBases,
  real,
  statusLines,
  unsavedCommits,
  worktrees,
  type Worktree,
  type LandingVerdicts,
} from "./git.ts";
import { HerdrError, LOGIN_PATH_SCRIPT } from "./herdr.ts";
import { branchState, type BranchState } from "./prs.ts";
import { scanProcesses, type ProcessTable } from "./processes.ts";
import { Proc } from "./proc.ts";
import { environment } from "./cli-runtime.ts";

/**
 * One checkout's inputs, including locally read PRs and creation bases keyed by worktree path.
 */
export type RemoteSweepRequest = {
  checkout: string;
  extraBases: readonly string[];
  prs: readonly PullRequest[];
  creationBases: Record<string, string>;
};

/**
 * A linked worktree's read-only snapshot; undefined Git reads remain unknown.
 */
export type RemoteSweepFacts = {
  processPath: string;
  exists: boolean;
  dirty: string[] | undefined;
  unsaved: number | undefined;
  state: BranchState | undefined;
};

/**
 * One checkout's listing and facts, or an explicit failure that prevents judging it safe.
 */
export type RemoteSweepCheckout = {
  checkout: string;
  bases: string[];
  worktrees: Worktree[];
  error: string | undefined;
  facts: Array<[string, RemoteSweepFacts]>;
};

/**
 * A machine snapshot on the wire; JSON represents the core PID set as an array.
 */
export type RemoteSweepWire = {
  table: (Omit<ProcessTable, "core"> & { core: string[] }) | undefined;
  tableError: string | undefined;
  checkouts: RemoteSweepCheckout[];
};

/**
 * A decoded machine snapshot, with the core PID set restored for process ownership checks.
 */
export type RemoteSweepResult = Omit<RemoteSweepWire, "table"> & {
  table: ProcessTable | undefined;
};

const ioError = (command: string) => (cause: unknown) =>
  new HerdrError({ command, kind: "io", message: String(cause) });

const pathFacts = (path: string) =>
  Effect.try({
    try: () => {
      try {
        statSync(path);
      } catch (error) {
        if (
          !(error instanceof Error) ||
          !("code" in error) ||
          (error.code !== "ENOENT" && error.code !== "ENOTDIR")
        )
          throw error;
        return { exists: false, processPath: join(real(dirname(path)), basename(path)) };
      }
      return { exists: true, processPath: realpathSync(path) };
    },
    catch: ioError(`stat ${path}`),
  });

const collectCheckout = Effect.fn("collectRemoteSweep.checkout")(function* (
  request: RemoteSweepRequest,
) {
  const snapshot: RemoteSweepCheckout = {
    checkout: request.checkout,
    bases: [],
    worktrees: [],
    error: undefined,
    facts: [],
  };
  return yield* Effect.gen(function* () {
    snapshot.worktrees = yield* worktrees(request.checkout);
    if (snapshot.worktrees.length === 0)
      return yield* new HerdrError({
        command: "git worktree list",
        kind: "unreadable_output",
        message: "git returned no worktrees",
      });
    snapshot.bases = yield* defaultBases(request.checkout, request.extraBases);
    if (snapshot.bases.length === 0)
      return yield* new HerdrError({
        command: "git bases",
        kind: "unreadable_output",
        message: "no base refs could be read",
      });
    // Keep the cache inside this snapshot so a later sweep always re-reads the refs.
    const landingVerdicts: LandingVerdicts = new Map();
    for (const worktree of snapshot.worktrees.slice(1)) {
      if (worktree.prunable) continue;
      const path = worktree.path;
      const found = yield* pathFacts(path);
      const dirty = found.exists ? yield* statusLines(path) : undefined;
      const unsaved = found.exists ? yield* unsavedCommits(path, snapshot.bases) : undefined;
      const state =
        worktree.branch === undefined
          ? undefined
          : yield* branchState(
              request.checkout,
              worktree.branch,
              snapshot.bases,
              request.prs,
              request.creationBases[path],
              landingVerdicts,
            );
      snapshot.facts.push([path, { ...found, dirty, unsaved, state }]);
    }
    return snapshot;
  }).pipe(
    Effect.catch((error) => Effect.succeed({ ...snapshot, error: error.message || String(error) })),
  );
});

/**
 * Read all requested checkouts and one process table on the current machine, without writes.
 * @param requests Checkout inputs supplied by the coordinator.
 * @returns A JSON-ready machine snapshot; failed reads are explicit or remain undefined.
 */
export const collectRemoteSweep = Effect.fn("collectRemoteSweep")(function* (
  requests: readonly RemoteSweepRequest[],
) {
  const proc = yield* Proc;
  const env = yield* environment;
  const readonlyProc: Proc["Service"] = {
    run: (argv, options) =>
      proc.run(argv, {
        ...options,
        env: {
          ...cleanGitEnv(options?.env ?? env),
          GIT_OPTIONAL_LOCKS: "0",
        },
      }),
  };
  return yield* Effect.gen(function* () {
    const scanned = yield* scanProcesses().pipe(
      Effect.map((table) => ({
        table: { ...table, core: [...table.core] },
        tableError: undefined,
      })),
      Effect.catch((error) =>
        Effect.succeed({ table: undefined, tableError: error.message || String(error) }),
      ),
    );
    const checkouts = yield* Effect.forEach(requests, collectCheckout, { concurrency: 4 });
    return { ...scanned, checkouts } satisfies RemoteSweepWire;
  }).pipe(Effect.provideService(Proc, readonlyProc));
});

const Pr = Schema.Struct({
  number: Schema.Number,
  url: Schema.String,
  state: Schema.Literals(["open", "merged", "closed"]),
  headRef: Schema.optional(Schema.String),
  headSha: Schema.String,
  base: Schema.String,
  checks: Schema.Literals(["pass", "fail", "pending", "none", "unknown"]),
  review: Schema.Literals(["approved", "changes_requested", "none"]),
  history: Schema.optional(
    Schema.Array(Schema.Struct({ sha: Schema.String, treeSha: Schema.String })),
  ),
});
const State = Schema.Struct({
  tip: Schema.optional(Schema.String),
  hasCommits: Schema.optional(Schema.Boolean),
  prs: Schema.Array(Pr),
  prState: Schema.optional(Schema.Literals(["open", "merged", "closed"])),
  prLabel: Schema.String,
  landed: Schema.optional(Schema.Literals(["ancestor", "rebase", "squash", "pr-merged"])),
  mirroredPr: Schema.optional(Pr),
});
const Facts = Schema.Struct({
  processPath: Schema.String,
  exists: Schema.Boolean,
  dirty: Schema.optional(Schema.Array(Schema.String)),
  unsaved: Schema.optional(Schema.Natural),
  state: Schema.optional(State),
});
const Snapshot = Schema.Struct({
  table: Schema.optional(
    Schema.Struct({
      held: Schema.Array(
        Schema.Struct({
          pid: Schema.String,
          command: Schema.String,
          fd: Schema.String,
          path: Schema.String,
        }),
      ),
      ps: Schema.Array(
        Schema.Struct({
          pid: Schema.String,
          ppid: Schema.String,
          started: Schema.String,
          args: Schema.String,
        }),
      ),
      core: Schema.Array(Schema.String),
    }),
  ),
  tableError: Schema.optional(Schema.String),
  checkouts: Schema.Array(
    Schema.Struct({
      checkout: Schema.String,
      bases: Schema.Array(Schema.String),
      worktrees: Schema.Array(
        Schema.Struct({
          path: Schema.String,
          branch: Schema.optional(Schema.String),
          head: Schema.optional(Schema.String),
          prunable: Schema.Boolean,
        }),
      ),
      error: Schema.optional(Schema.String),
      facts: Schema.Array(Schema.Tuple([Schema.String, Facts])),
    }),
  ),
});
const Executed = Schema.Struct({
  code: Schema.NullOr(Schema.Int),
  stdout: Schema.String,
  stderr: Schema.String,
  timed_out: Schema.Boolean,
});

const workerBundle = (requests: readonly RemoteSweepRequest[]) =>
  Effect.tryPromise({
    try: async () => {
      const config = {
        entrypoints: [fileURLToPath(new URL("./remote-sweep-worker.ts", import.meta.url))],
        target: "bun" as const,
        write: false,
        minify: true,
        define: { REMOTE_SWEEP_REQUESTS: JSON.stringify(JSON.stringify(requests)) },
      };
      const built = await Bun.build(config);
      if (!built.success || built.outputs.length !== 1)
        throw new Error(`could not bundle remote sweep worker: ${built.logs.join("\n")}`);
      return built.outputs[0]!.text();
    },
    catch: ioError("bundle remote sweep"),
  });

/**
 * Stream one in-memory worker through one hc exec for every checkout on a machine.
 * @param machine Herdr machine name.
 * @param requests All checkouts to read on that machine.
 * @returns Validated snapshots with core PIDs restored to a Set; transport failures fail closed.
 */
export const readRemoteSweep = Effect.fn("readRemoteSweep")(function* (
  machine: string,
  requests: readonly RemoteSweepRequest[],
) {
  const command = `hc exec on ${machine}`;
  const failed = (kind: string, message: string) => new HerdrError({ command, kind, message });
  const bundle = yield* workerBundle(requests);
  const proc = yield* Proc;
  const out = yield* proc
    .run(
      [
        "hc",
        "exec",
        "--on",
        machine,
        "--json",
        "-i",
        "--timeout",
        "60",
        "--",
        "sh",
        "-lc",
        [
          LOGIN_PATH_SCRIPT,
          UNSET_GIT,
          "export GIT_OPTIONAL_LOCKS=0 BUN_RUNTIME_TRANSPILER_CACHE_PATH=0",
          "exec bun run -",
        ].join("\n"),
      ],
      { env: cleanGitEnv(yield* environment), timeoutMs: 70_000, stdin: bundle },
    )
    .pipe(Effect.mapError((error) => failed("spawn", error.message)));
  if (out.exitCode !== 0)
    return yield* failed(
      "command_failed",
      (out.stderr || out.stdout).trim().slice(0, 300) || `exit ${out.exitCode}`,
    );
  const executed = yield* Effect.try({
    try: () => Schema.decodeUnknownSync(Executed)(JSON.parse(out.stdout)),
    catch: ioError(command),
  });
  if (executed.timed_out || executed.code === null)
    return yield* failed("timeout", `remote sweep on ${machine} exceeded 60s`);
  if (executed.code !== 0)
    return yield* failed(
      "command_failed",
      Buffer.from(executed.stderr, "base64").toString("utf8").trim().slice(0, 300) ||
        `worker exit ${executed.code}`,
    );
  return yield* Effect.try({
    try: (): RemoteSweepResult => {
      const wire = Schema.decodeUnknownSync(Snapshot)(
        JSON.parse(Buffer.from(executed.stdout, "base64").toString("utf8")),
      );
      if (
        wire.checkouts.length !== requests.length ||
        wire.checkouts.some((checkout, index) => checkout.checkout !== requests[index]?.checkout)
      )
        throw new Error("remote sweep checkout results do not match the request");
      for (const checkout of wire.checkouts) {
        if (checkout.error !== undefined) continue;
        const linked = checkout.worktrees.slice(1).filter((worktree) => !worktree.prunable);
        const paths = new Set(checkout.facts.map(([path]) => path));
        if (
          checkout.worktrees.length === 0 ||
          paths.size !== checkout.facts.length ||
          paths.size !== linked.length ||
          linked.some((worktree) => !paths.has(worktree.path))
        )
          throw new Error(`incomplete worktree facts for ${checkout.checkout}`);
      }
      return {
        table:
          wire.table === undefined
            ? undefined
            : {
                held: [...wire.table.held],
                ps: [...wire.table.ps],
                core: new Set(wire.table.core),
              },
        tableError:
          wire.table === undefined ? wire.tableError || "process table missing" : wire.tableError,
        checkouts: wire.checkouts.map((checkout) => ({
          ...checkout,
          bases: [...checkout.bases],
          error: checkout.error,
          worktrees: checkout.worktrees.map((worktree) => ({
            ...worktree,
            branch: worktree.branch,
            head: worktree.head,
          })),
          facts: checkout.facts.map(([path, facts]) => [
            path,
            {
              ...facts,
              dirty: facts.dirty === undefined ? undefined : [...facts.dirty],
              unsaved: facts.unsaved,
              state:
                facts.state === undefined
                  ? undefined
                  : {
                      ...facts.state,
                      tip: facts.state.tip,
                      hasCommits: facts.state.hasCommits,
                      prState: facts.state.prState,
                      landed: facts.state.landed,
                      prs: facts.state.prs.map((pr) => ({ ...pr, headRef: pr.headRef })),
                    },
            },
          ]),
        })),
      };
    },
    catch: (cause) => failed("unreadable_output", String(cause).slice(0, 300)),
  });
});
