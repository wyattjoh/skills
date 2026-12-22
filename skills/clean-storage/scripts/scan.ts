#!/usr/bin/env bun
/**
 * Reclaim disk space from regenerable build artifacts and tool caches.
 *
 * Safety model: discovery by directory name only produces candidates. Every
 * candidate is independently verified before it is eligible for deletion, and
 * re-verified immediately before the delete itself. A directory that cannot be
 * proven regenerable is reported and skipped, never removed.
 *
 *   cargo         must contain CACHEDIR.TAG and sit beside Cargo.toml
 *   xcode         must be ignored by its own repo, per git check-ignore
 *   node-modules  must sit beside a package.json
 *   swift         must sit beside a Package.swift
 *   cache         must be a known fixed cache path
 *
 * Usage:
 *   bun scan.ts                        scan the home directory, report only
 *   bun scan.ts --root ~/Code          scan specific roots (repeatable)
 *   bun scan.ts --min-size 100         hide candidates under 100 MB
 *   bun scan.ts --caches               add global caches to a root-scoped scan
 *   bun scan.ts --json                 machine-readable output
 *   bun scan.ts --apply                delete verified candidates
 *   bun scan.ts --apply --force        delete even if a build looks active
 */

import { readdir, rm, stat } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { dirname, join } from "node:path";
import { $ } from "bun";
import { Console, Context, Data, Effect, Layer } from "effect";
import { CliExit, exitCode } from "./cli.ts";
import {
  bySizeDesc,
  type BuildCategory,
  type Candidate,
  categoryFor,
  type Discovered,
  dropNested,
  formatSize,
  isInstalledSoftware,
  isToolManagedCache,
  parseDuKb,
  plural,
  shouldPrune,
  summarizeByCategory,
  type ToolCache,
  totalKb,
  type Verdict,
} from "./classify.ts";

class UnsupportedPlatformError extends Data.TaggedError("UnsupportedPlatformError")<{
  readonly platform: string;
}> {}

class BuildsRunningError extends Data.TaggedError("BuildsRunningError")<{
  readonly processes: readonly string[];
}> {}

class CleanupFailedError extends Data.TaggedError("CleanupFailedError")<{
  readonly path: string;
  readonly cause: unknown;
}> {}

/** A command that could not be started, or a removal that failed. */
export class ScanHostError extends Data.TaggedError("ScanHostError")<{
  readonly cause: unknown;
}> {}

const hostFailure = (cause: unknown) => new ScanHostError({ cause });

/** One entry of a directory listing, as much of it as the scan needs. */
export interface DirEntry {
  readonly name: string;
  readonly isDirectory: boolean;
  readonly isSymbolicLink: boolean;
}

/** Where a command runs, and whether its output is also passed through to the terminal. */
interface RunOptions {
  readonly cwd: string | undefined;
  readonly echo: boolean;
}

/** Everything the scan reads, runs, or removes on the machine. */
export class ScanHost extends Context.Service<
  ScanHost,
  {
    readonly home: string;
    readonly platform: string;
    /** A directory's entries; fails when it cannot be read. */
    readonly readDir: (path: string) => Effect.Effect<readonly DirEntry[], ScanHostError>;
    /** "dir" or "other" for an existing path; fails when it is missing. */
    readonly stat: (path: string) => Effect.Effect<"dir" | "other", ScanHostError>;
    /**
     * Runs a command to completion whatever its exit code. Output is captured;
     * with `echo` it is also passed through to the terminal.
     */
    readonly run: (
      argv: readonly string[],
      options: RunOptions,
    ) => Effect.Effect<{ readonly stdout: string; readonly exitCode: number }, ScanHostError>;
    /** Removes a directory tree. */
    readonly remove: (path: string) => Effect.Effect<void, ScanHostError>;
  }
>()("ScanHost") {
  static readonly live = Layer.sync(ScanHost, () => {
    return {
      home: homedir(),
      platform: platform(),
      readDir: (path) =>
        Effect.tryPromise({
          try: async () =>
            (await readdir(path, { withFileTypes: true })).map((entry) => ({
              name: entry.name,
              isDirectory: entry.isDirectory(),
              isSymbolicLink: entry.isSymbolicLink(),
            })),
          catch: hostFailure,
        }),
      stat: (path) =>
        Effect.tryPromise({
          try: async () =>
            (await stat(path)).isDirectory() ? ("dir" as const) : ("other" as const),
          catch: hostFailure,
        }),
      run: (argv, options) =>
        Effect.tryPromise({
          try: async () => {
            let command = $`${[...argv]}`.nothrow();
            if (options.cwd !== undefined) command = command.cwd(options.cwd);
            if (!options.echo) command = command.quiet();
            const result = await command;
            return { stdout: result.text(), exitCode: result.exitCode };
          },
          catch: hostFailure,
        }),
      remove: (path) =>
        Effect.tryPromise({
          try: () => rm(path, { recursive: true, force: true }),
          catch: hostFailure,
        }),
    };
  });
}

interface Options {
  readonly roots: readonly string[];
  readonly apply: boolean;
  /** Skips only the running-build check; every candidate is still verified. */
  readonly force: boolean;
  readonly json: boolean;
  readonly minSizeKb: number;
  readonly maxDepth: number;
  /**
   * Global caches live outside any scanned root, so including them in a narrowly
   * scoped scan would delete far more than the user asked for. They are reported
   * only for a home-wide scan, or when --caches is passed explicitly.
   */
  readonly includeCaches: boolean;
}

/** Deleting a target directory mid-build corrupts the build and confuses the tool. */
const BUILD_PROCESS_PATTERN = "cargo|rustc|xcodebuild|swift-frontend|webpack|vite";

/** Fixed cache directories that are safe to remove outright, per platform. */
function knownCachePaths(HOME: string, os: string): readonly string[] {
  const darwin = [
    join(HOME, "Library/Developer/Xcode/DerivedData"),
    join(HOME, "Library/Developer/Xcode/iOS DeviceSupport"),
    join(HOME, "Library/Developer/Xcode/watchOS DeviceSupport"),
    join(HOME, "Library/Developer/Xcode/tvOS DeviceSupport"),
    join(HOME, "Library/Developer/Xcode/visionOS DeviceSupport"),
    join(HOME, "Library/Caches/ms-playwright"),
    join(HOME, "Library/Caches/go-build"),
  ];
  const linux = [join(HOME, ".cache/go-build"), join(HOME, ".cache/ms-playwright")];
  return os === "darwin" ? darwin : linux;
}

/**
 * Caches owned by a package manager. Reclaimed with the vendor's own command
 * rather than by deleting the directory, which would desync the tool's index.
 */
function toolCacheSpecs(
  HOME: string,
  os: string,
): readonly { tool: string; path: string; command: string }[] {
  const shared = [
    { tool: "pnpm", path: join(HOME, "Library/pnpm/store"), command: "pnpm store prune" },
    {
      tool: "cargo",
      path: join(HOME, ".cargo/registry/cache"),
      command: "cargo cache --autoclean",
    },
    { tool: "bun", path: join(HOME, ".bun/install/cache"), command: "bun pm cache rm" },
    { tool: "npm", path: join(HOME, ".npm/_cacache"), command: "npm cache clean --force" },
  ];
  if (os !== "darwin") return shared;
  return [
    { tool: "homebrew", path: join(HOME, "Library/Caches/Homebrew"), command: "brew cleanup -s" },
    ...shared,
  ];
}

const parseOptions = (argv: readonly string[], HOME: string): Options => {
  const roots: string[] = [];
  let minSizeKb = 10 * 1024;
  let maxDepth = 8;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--root" && argv[i + 1]) roots.push(expandHome(argv[++i] ?? "", HOME));
    else if (arg === "--min-size" && argv[i + 1]) minSizeKb = Number(argv[++i]) * 1024;
    else if (arg === "--max-depth" && argv[i + 1]) maxDepth = Number(argv[++i]);
  }
  const scopedToRoots = roots.length > 0;
  return {
    roots: scopedToRoots ? roots : [HOME],
    apply: argv.includes("--apply"),
    force: argv.includes("--force"),
    json: argv.includes("--json"),
    minSizeKb,
    maxDepth,
    includeCaches: argv.includes("--caches") || !scopedToRoots,
  };
};

const expandHome = (path: string, HOME: string): string =>
  path.startsWith("~") ? join(HOME, path.slice(1)) : path;

const exists = (path: string): Effect.Effect<boolean, never, ScanHost> =>
  ScanHost.use((host) => host.stat(path)).pipe(
    Effect.map(() => true),
    Effect.orElseSucceed(() => false),
  );

const isDirectory = (path: string): Effect.Effect<boolean, never, ScanHost> =>
  ScanHost.use((host) => host.stat(path)).pipe(
    Effect.map((kind) => kind === "dir"),
    Effect.orElseSucceed(() => false),
  );

/** Runs a command, capturing its output; see ScanHost.run. */
const run = (argv: readonly string[], options: RunOptions = { cwd: undefined, echo: false }) =>
  ScanHost.use((host) => host.run(argv, options));

/** Size in kilobytes via du, which is far faster than walking a large tree. */
const sizeKb = (path: string): Effect.Effect<number, never, ScanHost> =>
  run(["du", "-sk", path]).pipe(
    Effect.map((result) => parseDuKb(result.stdout)),
    Effect.orElseSucceed(() => 0),
  );

/**
 * Walk a root, collecting candidate directories. A matched directory is never
 * descended into, so nested artifacts inside an artifact are not reported twice.
 */
const walk = (
  root: string,
  maxDepth: number,
): Effect.Effect<readonly Discovered[], never, ScanHost> =>
  Effect.gen(function* () {
    const found: Discovered[] = [];
    const queue: { path: string; depth: number }[] = [{ path: root, depth: 0 }];

    while (queue.length > 0) {
      const current = queue.shift();
      if (!current || current.depth > maxDepth) continue;

      const entries = yield* ScanHost.use((host) => host.readDir(current.path)).pipe(
        Effect.orElseSucceed((): readonly DirEntry[] => []),
      );

      for (const entry of entries) {
        if (!entry.isDirectory || entry.isSymbolicLink) continue;
        const childPath = join(current.path, entry.name);
        const category = categoryFor(entry.name);
        if (category !== null) {
          found.push({ path: childPath, category });
          continue; // matched, so do not descend
        }
        if (shouldPrune(entry.name)) continue;
        queue.push({ path: childPath, depth: current.depth + 1 });
      }
    }
    return found;
  });

/**
 * A Cargo-managed target contains CACHEDIR.TAG and belongs to a project manifest.
 * Requiring both lets apply mode run `cargo clean` from the owning project instead
 * of deleting a directory that Cargo may not recognize.
 */
const verifyCargo = (path: string): Effect.Effect<boolean, never, ScanHost> =>
  Effect.all([exists(join(path, "CACHEDIR.TAG")), exists(join(dirname(path), "Cargo.toml"))]).pipe(
    Effect.map(([hasCacheTag, hasManifest]) => hasCacheTag && hasManifest),
  );

/** Gitignored means the repo treats it as regenerable, which is the property we need. */
const verifyGitIgnored = (path: string): Effect.Effect<boolean, never, ScanHost> =>
  Effect.gen(function* () {
    const parent = path.slice(0, path.lastIndexOf("/"));
    const root = yield* run(["git", "rev-parse", "--show-toplevel"], {
      cwd: parent,
      echo: false,
    }).pipe(
      Effect.map((result) => result.stdout.trim()),
      Effect.orElseSucceed(() => ""),
    );
    if (root === "") return false;
    const status = yield* run(["git", "check-ignore", "-q", path], { cwd: root, echo: true }).pipe(
      Effect.map((result) => result.exitCode),
      Effect.orElseSucceed(() => 1),
    );
    return status === 0;
  });

/** A sibling manifest proves the directory is installed output, not source. */
const verifySibling = (path: string, manifest: string): Effect.Effect<boolean, never, ScanHost> =>
  exists(join(path.slice(0, path.lastIndexOf("/")), manifest));

/** The per-category proof, before the installed-software exclusion is applied. */
const proveRegenerable = (item: Discovered): Effect.Effect<boolean, never, ScanHost> => {
  switch (item.category) {
    case "cargo":
      return verifyCargo(item.path);
    case "xcode":
      return verifyGitIgnored(item.path);
    case "node-modules":
      return verifySibling(item.path, "package.json");
    case "swift":
      return verifySibling(item.path, "Package.swift");
    case "cache":
      return Effect.succeed(true);
  }
};

const FAILURE_REASON: Readonly<Record<BuildCategory, string>> = {
  cargo: "missing CACHEDIR.TAG or sibling Cargo.toml, not a Cargo project target",
  xcode: "not gitignored, may be tracked output",
  "node-modules": "no sibling package.json",
  swift: "no sibling Package.swift",
  cache: "path missing",
};

/**
 * Prove a candidate is safe to delete.
 *
 * The installed-software exclusion runs first and overrides the per-category
 * proof. A globally installed CLI has a node_modules beside a package.json, so
 * that proof alone would happily green-light uninstalling every global package.
 */
const verify = (item: Discovered): Effect.Effect<Verdict, never, ScanHost> =>
  Effect.gen(function* () {
    const { home: HOME } = yield* ScanHost;
    if (isInstalledSoftware(item.path, HOME)) {
      return { ok: false, reason: "installed software, needs a reinstall not a rebuild" };
    }
    if (isToolManagedCache(item.path, HOME)) {
      return { ok: false, reason: "inside a tool-managed cache, use the vendor command" };
    }
    const proved = yield* proveRegenerable(item);
    return proved ? { ok: true } : { ok: false, reason: FAILURE_REASON[item.category] };
  });

const inspect = (item: Discovered): Effect.Effect<Candidate, never, ScanHost> =>
  Effect.gen(function* () {
    const verdict = yield* verify(item);
    const size = yield* sizeKb(item.path);
    return verdict.ok
      ? { ...item, sizeKb: size, verified: true }
      : { ...item, sizeKb: size, verified: false, reason: verdict.reason };
  });

const detectRunningBuilds: Effect.Effect<readonly string[], never, ScanHost> = run([
  "pgrep",
  "-l",
  "-f",
  BUILD_PROCESS_PATTERN,
]).pipe(
  Effect.map(({ stdout: out }) => (out.trim() === "" ? [] : out.trim().split("\n"))),
  Effect.orElseSucceed(() => []),
);

const freeSpace: Effect.Effect<string, never, ScanHost> = ScanHost.use((host) =>
  run(["df", "-h", host.home]),
).pipe(
  Effect.map(({ stdout: out }) => out.trim().split("\n")[1]?.split(/\s+/)[3] ?? "unknown"),
  Effect.orElseSucceed(() => "unknown"),
);

const collectCaches = (
  HOME: string,
  os: string,
): Effect.Effect<readonly Candidate[], never, ScanHost> =>
  Effect.forEach(
    knownCachePaths(HOME, os),
    (path): Effect.Effect<Candidate | null, never, ScanHost> =>
      Effect.gen(function* () {
        if (!(yield* isDirectory(path))) return null;
        return { path, category: "cache", sizeKb: yield* sizeKb(path), verified: true };
      }),
    { concurrency: 4 },
  ).pipe(Effect.map((results) => results.filter((item): item is Candidate => item !== null)));

const collectToolCaches = (
  HOME: string,
  os: string,
): Effect.Effect<readonly ToolCache[], never, ScanHost> =>
  Effect.forEach(
    toolCacheSpecs(HOME, os),
    (spec) =>
      Effect.gen(function* () {
        if (!(yield* isDirectory(spec.path))) return null;
        return { ...spec, sizeKb: yield* sizeKb(spec.path) };
      }),
    { concurrency: 4 },
  ).pipe(Effect.map((results) => results.filter((item): item is ToolCache => item !== null)));

const cleanCandidate = (item: Candidate): Effect.Effect<Candidate, CleanupFailedError, ScanHost> =>
  Effect.gen(function* () {
    // Re-verify at the last moment, so a stale scan can never widen the blast radius.
    const verdict = yield* verify(item);
    if (!verdict.ok) {
      return yield* new CleanupFailedError({
        path: item.path,
        cause: `failed re-verification at cleanup time: ${verdict.reason}`,
      });
    }

    if (item.category === "cargo") {
      const projectRoot = dirname(item.path);
      const result = yield* run(["cargo", "clean"], { cwd: projectRoot, echo: true }).pipe(
        Effect.mapError((error) => new CleanupFailedError({ path: item.path, cause: error.cause })),
      );
      if (result.exitCode !== 0) {
        return yield* new CleanupFailedError({
          path: item.path,
          cause: `cargo clean exited with status ${result.exitCode}`,
        });
      }
      return item;
    }

    yield* ScanHost.use((host) => host.remove(item.path)).pipe(
      Effect.mapError((error) => new CleanupFailedError({ path: item.path, cause: error.cause })),
    );
    return item;
  });

/**
 * Print every path that would be deleted, one per line.
 *
 * The full list is the point: the user is authorizing specific directories, not a
 * total. Anything the size filter removed is disclosed by count and size, so the
 * printed list is never a silent subset of what runs.
 */
const reportText = (
  deletable: readonly Candidate[],
  skipped: readonly Candidate[],
  toolCaches: readonly ToolCache[],
  hidden: { readonly count: number; readonly sizeKb: number; readonly minSizeKb: number },
): Effect.Effect<void> =>
  Effect.gen(function* () {
    yield* Console.log(
      `Will clean ${plural(deletable.length, "artifact")}, ${formatSize(totalKb(deletable))} total:`,
    );
    for (const item of deletable) {
      yield* Console.log(
        `  ${formatSize(item.sizeKb).padStart(7)}  ${item.category.padEnd(13)} ${item.path}` +
          (item.category === "cargo" ? `  (cargo clean in ${dirname(item.path)})` : "  (delete)"),
      );
    }

    if (hidden.count > 0) {
      yield* Console.log(
        `\nNot listed and not deleted: ${plural(hidden.count, "dir")} below the ` +
          `${formatSize(hidden.minSizeKb)} threshold, ${formatSize(hidden.sizeKb)} total. ` +
          `Lower --min-size to include them.`,
      );
    }

    if (skipped.length > 0) {
      yield* Console.log("\nSkipped, could not prove regenerable:");
      for (const item of skipped) {
        yield* Console.log(
          `  ${formatSize(item.sizeKb).padStart(7)}  ${item.path}  (${item.reason})`,
        );
      }
    }

    // Summary comes after the full list, so it reads as a recap rather than a
    // substitute for the paths above.
    yield* Console.log("\nBy category:");
    for (const row of summarizeByCategory(deletable)) {
      yield* Console.log(
        `  ${formatSize(row.sizeKb).padStart(7)}  ${row.category.padEnd(13)} ${plural(row.count, "dir")}`,
      );
    }
    yield* Console.log(
      `\n${plural(deletable.length, "dir")}, ${formatSize(totalKb(deletable))} reclaimable`,
    );

    if (toolCaches.length > 0) {
      yield* Console.log("\nTool-managed caches, reclaim with the vendor command:");
      for (const cache of toolCaches) {
        yield* Console.log(`  ${formatSize(cache.sizeKb).padStart(7)}  ${cache.command}`);
      }
    }
  });

const program = Effect.fn("cleanStorage")(function* (argv: readonly string[]) {
  const host = yield* ScanHost;
  const options = parseOptions(argv, host.home);

  if (host.platform === "win32") {
    return yield* new UnsupportedPlatformError({ platform: host.platform });
  }

  // Scanning is read-only and always safe. Only deletion has to wait for builds
  // to finish, since removing a target directory mid-build corrupts it. The check
  // matches whole command lines, so --force exists for its false positives.
  if (options.apply && !options.force) {
    const running = yield* detectRunningBuilds;
    if (running.length > 0) {
      return yield* new BuildsRunningError({ processes: running });
    }
  }

  const discovered = yield* Effect.forEach(options.roots, (root) => walk(root, options.maxDepth), {
    concurrency: 2,
  }).pipe(Effect.map((batches) => dropNested(batches.flat())));

  const inspected = yield* Effect.forEach(discovered, inspect, { concurrency: 8 });
  const caches = options.includeCaches ? yield* collectCaches(host.home, host.platform) : [];
  const toolCaches = options.includeCaches
    ? yield* collectToolCaches(host.home, host.platform)
    : [];

  const all = [...inspected, ...caches];
  const verified = all.filter((c) => c.verified);
  const deletable = bySizeDesc(verified.filter((c) => c.sizeKb >= options.minSizeKb));
  const skipped = bySizeDesc(all.filter((c) => !c.verified && c.sizeKb >= options.minSizeKb));

  // Disclosed in the report so the printed list is never a silent subset.
  const hidden = {
    count: verified.length - deletable.length,
    sizeKb: totalKb(verified) - totalKb(deletable),
    minSizeKb: options.minSizeKb,
  };

  if (options.json) {
    yield* Console.log(JSON.stringify({ deletable, skipped, toolCaches, hidden }, null, 2));
    if (!options.apply) return;
  } else {
    yield* Console.log(`Free before: ${yield* freeSpace}`);
    yield* Console.log(options.apply ? "Mode: APPLY\n" : "Mode: report only\n");
    yield* reportText(deletable, skipped, toolCaches, hidden);
  }

  if (!options.apply) {
    yield* Console.log("\nNothing cleaned. Re-run with --apply to clean the listed artifacts.");
    return;
  }

  yield* Console.log("");
  const [removed, failures] = yield* Effect.partition(deletable, cleanCandidate, {
    concurrency: 4,
  });
  for (const item of removed) {
    const action = item.category === "cargo" ? "cargo clean" : "removed";
    yield* Console.log(`${action.padEnd(11)} ${formatSize(item.sizeKb).padStart(7)}  ${item.path}`);
  }
  for (const failure of failures) {
    yield* Console.error(`FAILED   ${failure.path}: ${String(failure.cause)}`);
  }
  yield* Console.log(
    `\nCleaned ${removed.length} of ${plural(deletable.length, "artifact")}. Free after: ${yield* freeSpace}`,
  );
});

/** The scan CLI: reports (or with --apply, cleans) and exits 1 when it refuses to run. */
export const scanCli = (argv: readonly string[]) =>
  program(argv).pipe(
    Effect.catchTags({
      UnsupportedPlatformError: (error) =>
        Console.error(`clean-storage supports macOS and Linux, not ${error.platform}.`).pipe(
          Effect.andThen(new CliExit({ code: 1 })),
        ),
      BuildsRunningError: (error) =>
        Effect.gen(function* () {
          yield* Console.error("Refusing to run, these look like active builds:");
          for (const proc of error.processes) yield* Console.error(`  ${proc}`);
          yield* Console.error("Stop them and re-run, or pass --force if none is a real build.");
          return yield* new CliExit({ code: 1 });
        }),
    }),
  );

if (import.meta.main) {
  const code = await Effect.runPromise(
    exitCode(scanCli(Bun.argv.slice(2)).pipe(Effect.provide(ScanHost.live))),
  );
  if (code !== 0) process.exit(code);
}
