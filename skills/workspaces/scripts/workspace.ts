#!/usr/bin/env bun
import { Command, CommanderError } from "commander";
import { Cause, Clock, Console, Data, Effect, Exit, Match } from "effect";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AuditFinding, auditWorkspace } from "./lib/audit.ts";
import {
  type AdrRecord,
  archiveAdrs,
  CompactError,
  inventoryAdrs,
  type JournalSwitch,
  journalSwitches,
} from "./lib/compact.ts";
import {
  currentBranch,
  type GitCommandError,
  GitExec,
  headSha,
  isDirty,
  isGitRepo,
  listStacks,
  type StackInfo,
} from "./lib/git.ts";
import { type LockEntry, renderClaudeMd, renderLock } from "./lib/generate.ts";
import { appendEntry, parseCategory, UnknownCategoryError } from "./lib/journal.ts";
import {
  findWorkspaceRoot,
  loadManifest,
  LOCK_FILENAME,
  type ManifestParseError,
  type ManifestValidationError,
  resolveMemberPath,
  type WorkspaceManifest,
  type WorkspaceRootNotFoundError,
} from "./lib/manifest.ts";

/**
 * Raised by `manifest sync --check` when a generated file would change,
 * and by `context` when a manifest layer path is missing on disk.
 */
class DriftError extends Data.TaggedError("DriftError")<{
  message: string;
}> {}

/**
 * Raised by `member-dir` when the named member is absent from workspace.yaml,
 * or is declared but its resolved path does not exist on disk.
 */
class MemberError extends Data.TaggedError("MemberError")<{
  message: string;
}> {}

/**
 * The exit code the CLI ends with. Only the entry point turns it into the
 * process exit code, so tests run the CLI in-process and read it back.
 */
export class CliExit extends Data.TaggedError("CliExit")<{
  code: number;
}> {}

type CliError =
  | WorkspaceRootNotFoundError
  | ManifestParseError
  | ManifestValidationError
  | GitCommandError
  | UnknownCategoryError
  | CompactError
  | DriftError
  | MemberError;

const formatError = (error: CliError): string =>
  Match.value(error).pipe(
    Match.tag(
      "WorkspaceRootNotFoundError",
      (e) => `no workspace.yaml found walking up from ${e.startDir}`,
    ),
    Match.tag("ManifestParseError", (e) => `failed to parse ${e.path}: ${e.message}`),
    Match.tag(
      "ManifestValidationError",
      (e) => `${e.path} is invalid:\n${e.issues.map((issue) => `  - ${issue}`).join("\n")}`,
    ),
    Match.tag(
      "GitCommandError",
      (e) => `git ${e.args.join(" ")} failed in ${e.repo} (exit ${e.exitCode}): ${e.stderr}`,
    ),
    Match.tag(
      "UnknownCategoryError",
      (e) =>
        `unknown journal category "${e.category}" (expected decision|deviation|scope|cross-repo)`,
    ),
    Match.tag("CompactError", (e) => e.message),
    Match.tag("DriftError", (e) => e.message),
    Match.tag("MemberError", (e) => e.message),
    Match.exhaustive,
  );

type Program = Effect.Effect<void, CliError | CliExit, GitExec>;

const reportErrors = (program: Program): Effect.Effect<void, CliExit, GitExec> =>
  program.pipe(
    Effect.catch((error) =>
      error instanceof CliExit
        ? Effect.fail(error)
        : Effect.andThen(
            Console.error(`workspaces: ${formatError(error)}`),
            Effect.fail(new CliExit({ code: 1 })),
          ),
    ),
  );

const loadWorkspace = (
  workspaceDir: string | undefined,
): Effect.Effect<
  { root: string; manifest: WorkspaceManifest },
  WorkspaceRootNotFoundError | ManifestParseError | ManifestValidationError,
  GitExec
> =>
  Effect.gen(function* () {
    const root = yield* findWorkspaceRoot(workspaceDir ?? process.cwd());
    const manifest = yield* loadManifest(root);
    return { root, manifest };
  });

type MemberStatus = {
  member: string;
  path: string;
  present: boolean;
  branch: string | undefined;
  dirty: boolean | undefined;
  stacks: StackInfo[];
};

const collectStatus = (
  root: string,
  manifest: WorkspaceManifest,
): Effect.Effect<MemberStatus[], GitCommandError, GitExec> =>
  Effect.forEach(manifest.members, (member) =>
    Effect.gen(function* () {
      const path = yield* resolveMemberPath(root, member);
      if (!existsSync(path) || !(yield* isGitRepo(path))) {
        return {
          member: member.name,
          path,
          present: false,
          branch: undefined,
          dirty: undefined,
          stacks: [],
        };
      }
      const branch = yield* currentBranch(path);
      const dirty = yield* isDirty(path);
      const stacks = yield* listStacks(path);
      const bound = stacks.filter((stack) => stack.name.startsWith(manifest.stackPrefix));
      return { member: member.name, path, present: true, branch, dirty, stacks: bound };
    }),
  );

const printStatus = (statuses: MemberStatus[]): Effect.Effect<void> =>
  Effect.gen(function* () {
    for (const status of statuses) {
      if (!status.present) {
        yield* Console.log(`✗ ${status.member}: missing at ${status.path}`);
        continue;
      }
      const dirtyLabel = status.dirty ? "dirty" : "clean";
      const stackLabel =
        status.stacks.length > 0
          ? status.stacks.map((stack) => stack.name).join(", ")
          : "(no bound stacks)";
      yield* Console.log(
        `✓ ${status.member}: ${status.branch} [${dirtyLabel}] stacks: ${stackLabel}`,
      );
    }
  });

const printFindings = (findings: AuditFinding[]): Effect.Effect<void> =>
  Effect.gen(function* () {
    if (findings.length === 0) {
      yield* Console.log("✓ workspace audit passed with no findings");
      return;
    }
    for (const finding of findings) {
      const symbol = finding.level === "error" ? "✗" : "⚠";
      yield* Console.log(`${symbol} [${finding.id}] ${finding.message}`);
    }
  });

const printInventory = (
  adrs: AdrRecord[],
  switches: JournalSwitch[],
  layers: WorkspaceManifest["layers"],
): Effect.Effect<void> =>
  Effect.gen(function* () {
    yield* Console.log("Context layers (load order):");
    for (const [index, layer] of layers.entries()) {
      yield* Console.log(`  ${index + 1}. ${layer.name}: ${layer.path}`);
    }
    yield* Console.log(`\nLive ADRs (${adrs.length}):`);
    if (adrs.length === 0) yield* Console.log("  (none)");
    for (const adr of adrs) {
      const status = adr.status ? ` [${adr.status}]` : "";
      const refs = adr.references.length > 0 ? ` → refs ${adr.references.join(", ")}` : "";
      yield* Console.log(`  ${adr.file}: ${adr.title}${status}${refs}`);
    }
    yield* Console.log(`\nJournal switches (${switches.length}):`);
    if (switches.length === 0) yield* Console.log("  (none)");
    for (const entry of switches) {
      const links = entry.links.length > 0 ? ` (${entry.links.join(", ")})` : "";
      yield* Console.log(`  ${entry.date} ${entry.category}: ${entry.title}${links}`);
    }
  });

const withWorkspaceOption = (command: Command): Command =>
  command.option("--workspace <dir>", "workspace directory (defaults to walking up from cwd)");

type CliOutput = { writeOut: (text: string) => void; writeErr: (text: string) => void };

/**
 * Builds the commander program for one run. Commander reports usage errors
 * and help through `output` and throws instead of exiting; each action hands
 * its program to `select` rather than running it.
 */
const buildCli = (select: (program: Program) => void, output: CliOutput): Command => {
  const cli = new Command()
    .exitOverride()
    .configureOutput(output)
    .name("workspace")
    .description("Operate a multi-repo workspace hub (see the workspaces skill)");

  const manifestCommand = cli.command("manifest").description("manifest-derived file management");

  withWorkspaceOption(
    manifestCommand
      .command("sync")
      .description("regenerate CLAUDE.md from workspace.yaml")
      .option("--check", "exit 1 if generated files are stale instead of writing"),
  ).action((options: { workspace: string | undefined; check: boolean | undefined }) =>
    select(
      Effect.gen(function* () {
        const { root, manifest } = yield* loadWorkspace(options.workspace);
        const target = join(root, "CLAUDE.md");
        const rendered = renderClaudeMd(manifest);
        const existing = existsSync(target) ? readFileSync(target, "utf8") : null;
        if (options.check) {
          if (existing !== rendered) {
            return yield* Effect.fail(
              new DriftError({ message: "CLAUDE.md is stale; run `just sync` to regenerate it" }),
            );
          }
          yield* Console.log("✓ generated files match workspace.yaml");
          return;
        }
        if (existing === rendered) {
          yield* Console.log("✓ CLAUDE.md already up to date");
          return;
        }
        writeFileSync(target, rendered);
        yield* Console.log(`✓ wrote ${target}`);
      }),
    ),
  );

  withWorkspaceOption(
    manifestCommand.command("freeze").description("capture member HEAD SHAs into workspace.lock"),
  ).action((options: { workspace: string | undefined }) =>
    select(
      Effect.gen(function* () {
        const { root, manifest } = yield* loadWorkspace(options.workspace);
        const entries: LockEntry[] = [];
        for (const member of manifest.members) {
          const path = yield* resolveMemberPath(root, member);
          if (!existsSync(path) || !(yield* isGitRepo(path))) {
            return yield* Effect.fail(
              new DriftError({
                message: `cannot freeze: member "${member.name}" missing at ${path}`,
              }),
            );
          }
          entries.push({ name: member.name, ref: member.ref, sha: yield* headSha(path) });
        }
        const target = join(root, LOCK_FILENAME);
        writeFileSync(target, renderLock(entries));
        yield* Console.log(`✓ froze ${entries.length} member(s) into ${target}`);
      }),
    ),
  );

  withWorkspaceOption(
    cli
      .command("status")
      .description("cross-repo status: branch, dirtiness, bound stacks per member")
      .option("--json", "emit JSON"),
  ).action((options: { workspace: string | undefined; json: boolean | undefined }) =>
    select(
      Effect.gen(function* () {
        const { root, manifest } = yield* loadWorkspace(options.workspace);
        const statuses = yield* collectStatus(root, manifest);
        if (options.json) {
          yield* Console.log(JSON.stringify(statuses, null, 2));
          return;
        }
        yield* printStatus(statuses);
      }),
    ),
  );

  withWorkspaceOption(
    cli
      .command("stacks")
      .description("list stacks across members bound to this workspace's stack prefix")
      .option("--json", "emit JSON"),
  ).action((options: { workspace: string | undefined; json: boolean | undefined }) =>
    select(
      Effect.gen(function* () {
        const { root, manifest } = yield* loadWorkspace(options.workspace);
        const rows: Array<{ member: string; stack: StackInfo }> = [];
        for (const member of manifest.members) {
          const path = yield* resolveMemberPath(root, member);
          if (!existsSync(path) || !(yield* isGitRepo(path))) continue;
          const stacks = yield* listStacks(path);
          for (const stack of stacks) {
            if (stack.name.startsWith(manifest.stackPrefix)) {
              rows.push({ member: member.name, stack });
            }
          }
        }
        if (options.json) {
          yield* Console.log(JSON.stringify(rows, null, 2));
          return;
        }
        if (rows.length === 0) {
          yield* Console.log(`no stacks bound to prefix "${manifest.stackPrefix}"`);
          return;
        }
        for (const row of rows) {
          const branches =
            row.stack.branches.length > 0 ? row.stack.branches.join(" → ") : "(no branches)";
          yield* Console.log(
            `${row.member} :: ${row.stack.name} [${row.stack.mergeStrategy ?? "squash"}] ${branches}`,
          );
        }
      }),
    ),
  );

  withWorkspaceOption(
    cli
      .command("member-dir")
      .description("print the absolute path of one member repository")
      .requiredOption("--member <name>", "member name as declared in workspace.yaml"),
  ).action((options: { workspace: string | undefined; member: string }) =>
    select(
      Effect.gen(function* () {
        const { root, manifest } = yield* loadWorkspace(options.workspace);
        const member = manifest.members.find((candidate) => candidate.name === options.member);
        if (!member) {
          const known = manifest.members.map((candidate) => candidate.name).join(", ");
          return yield* Effect.fail(
            new MemberError({
              message: `unknown member "${options.member}" (declared: ${known || "none"})`,
            }),
          );
        }
        // Resolved through resolveMemberPath so a hub worktree anchors on the
        // main working tree, which is the whole reason the justfile shells out
        // here instead of spelling the relative path itself: `just` resolves a
        // `mod` path against the justfile at parse time, with no way to redirect
        // it, so from a worktree every member module silently resolved nothing.
        const path = yield* resolveMemberPath(root, member);
        if (!existsSync(path)) {
          return yield* Effect.fail(
            new MemberError({ message: `member "${member.name}" is not checked out at ${path}` }),
          );
        }
        yield* Console.log(path);
      }),
    ),
  );

  withWorkspaceOption(
    cli
      .command("context")
      .description("print the ordered context layer files for the enter flow")
      .option("--json", "emit JSON"),
  ).action((options: { workspace: string | undefined; json: boolean | undefined }) =>
    select(
      Effect.gen(function* () {
        const { root, manifest } = yield* loadWorkspace(options.workspace);
        const layers = manifest.layers.map((layer) => ({
          ...layer,
          absolutePath: join(root, layer.path),
          exists: existsSync(join(root, layer.path)),
        }));
        if (options.json) {
          yield* Console.log(JSON.stringify(layers, null, 2));
        } else {
          for (const [index, layer] of layers.entries()) {
            const symbol = layer.exists ? "✓" : "✗";
            yield* Console.log(
              `${symbol} ${index + 1}. ${layer.name}: ${layer.absolutePath} - ${layer.description}`,
            );
          }
        }
        const missing = layers.filter((layer) => !layer.exists);
        if (missing.length > 0) {
          return yield* Effect.fail(
            new DriftError({
              message: `${missing.length} context layer path(s) missing: ${missing.map((layer) => layer.path).join(", ")}`,
            }),
          );
        }
      }),
    ),
  );

  withWorkspaceOption(
    cli
      .command("audit")
      .description("run all workspace integrity checks; exits 1 on errors")
      .option("--json", "emit JSON"),
  ).action((options: { workspace: string | undefined; json: boolean | undefined }) =>
    select(
      Effect.gen(function* () {
        const { root } = yield* loadWorkspace(options.workspace);
        const findings = yield* auditWorkspace(root);
        if (options.json) {
          yield* Console.log(JSON.stringify(findings, null, 2));
        } else {
          yield* printFindings(findings);
        }
        if (findings.some((finding) => finding.level === "error")) {
          return yield* new CliExit({ code: 1 });
        }
      }),
    ),
  );

  const journalCommand = cli.command("journal").description("deviation journal management");

  withWorkspaceOption(
    journalCommand
      .command("add")
      .description("append a structured entry to JOURNAL.md")
      .requiredOption("--category <category>", "decision | deviation | scope | cross-repo")
      .requiredOption("--title <title>", "one-line entry title")
      .option("--links <links>", "comma-separated cross-links (adr/NNNN, phase N, org/repo#PR)")
      .option("--body <body>", "entry body text"),
  ).action(
    (options: {
      workspace: string | undefined;
      category: string;
      title: string;
      links: string | undefined;
      body: string | undefined;
    }) =>
      select(
        Effect.gen(function* () {
          const { root } = yield* loadWorkspace(options.workspace);
          const category = parseCategory(options.category);
          if (category === undefined) {
            return yield* new UnknownCategoryError({ category: options.category });
          }
          const journalPath = join(root, "JOURNAL.md");
          if (!existsSync(journalPath)) {
            return yield* Effect.fail(
              new DriftError({
                message: "JOURNAL.md is missing; seed it from the skill template first",
              }),
            );
          }
          const links = (options.links ?? "")
            .split(",")
            .map((link) => link.trim())
            .filter((link) => link !== "");
          const date = new Date(yield* Clock.currentTimeMillis).toISOString().slice(0, 10);
          const updated = appendEntry(
            readFileSync(journalPath, "utf8"),
            { category, title: options.title, links, body: options.body },
            date,
          );
          writeFileSync(journalPath, updated);
          yield* Console.log(`✓ journaled ${category}: ${options.title}`);
        }),
      ),
  );

  const compactCommand = cli
    .command("compact")
    .description("compact the ADR trail into a minimal set (see the compact flow)");

  withWorkspaceOption(
    compactCommand
      .command("inventory")
      .description("emit live ADRs, journal switches, and context layers as a structured picture")
      .option("--json", "emit JSON"),
  ).action((options: { workspace: string | undefined; json: boolean | undefined }) =>
    select(
      Effect.gen(function* () {
        const { root, manifest } = yield* loadWorkspace(options.workspace);
        const adrs = inventoryAdrs(root);
        const switches = journalSwitches(root);
        if (options.json) {
          yield* Console.log(
            JSON.stringify({ adrs, journalSwitches: switches, layers: manifest.layers }, null, 2),
          );
          return;
        }
        yield* printInventory(adrs, switches, manifest.layers);
      }),
    ),
  );

  withWorkspaceOption(
    compactCommand
      .command("archive")
      .description(
        "move current ADRs into docs/adr/archive/ (clean tree required); prints the mapping",
      )
      .option("--json", "emit JSON"),
  ).action((options: { workspace: string | undefined; json: boolean | undefined }) =>
    select(
      Effect.gen(function* () {
        const { root } = yield* loadWorkspace(options.workspace);
        const archived = yield* archiveAdrs(root);
        if (options.json) {
          yield* Console.log(JSON.stringify(archived, null, 2));
          return;
        }
        yield* Console.log(`✓ archived ${archived.length} ADR(s) into docs/adr/archive/`);
        for (const entry of archived) {
          yield* Console.log(`  ${entry.file}`);
        }
        yield* Console.log(
          "Next: write the minimal renumbered ADRs into docs/adr/, add docs/adr/archive/README.md, reconcile docs, then audit and commit.",
        );
      }),
    ),
  );

  return cli;
};

/**
 * Runs the CLI with an explicit argv (the arguments after the program name).
 * Output goes through Console, git through GitExec, and a non-zero exit is a
 * `CliExit` failure, so the whole CLI runs in-process under test layers.
 */
export const runWorkspaceCli = (argv: readonly string[]): Effect.Effect<void, CliExit, GitExec> =>
  Effect.gen(function* () {
    const written: Array<{ stream: "out" | "err"; text: string }> = [];
    const chosen: { program: Program | undefined } = { program: undefined };
    const cli = buildCli(
      (program) => {
        chosen.program = program;
      },
      {
        writeOut: (text) => written.push({ stream: "out", text }),
        writeErr: (text) => written.push({ stream: "err", text }),
      },
    );
    const exitCode = yield* Effect.sync(() => {
      try {
        cli.parse([...argv], { from: "user" });
        return 0;
      } catch (error) {
        if (error instanceof CommanderError) return error.exitCode;
        throw error;
      }
    });
    for (const { stream, text } of written) {
      const line = text.endsWith("\n") ? text.slice(0, -1) : text;
      yield* stream === "out" ? Console.log(line) : Console.error(line);
    }
    if (exitCode !== 0) return yield* new CliExit({ code: exitCode });
    if (chosen.program !== undefined) yield* reportErrors(chosen.program);
  });

if (import.meta.main) {
  const exit = await Effect.runPromiseExit(
    runWorkspaceCli(process.argv.slice(2)).pipe(Effect.provide(GitExec.layer(process.env))),
  );
  if (Exit.isFailure(exit)) {
    const failure = Cause.squash(exit.cause);
    if (!(failure instanceof CliExit)) throw failure;
    process.exit(failure.code);
  }
}
