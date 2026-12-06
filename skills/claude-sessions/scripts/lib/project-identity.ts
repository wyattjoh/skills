import { Context, Effect, Layer } from "effect";
import { realpathSync } from "node:fs";
import { dirname } from "node:path";

const GIT_LOCATION_ENV = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
] as const;

/** The one external command this skill runs: Git's common directory for a checkout. */
interface GitProbeShape {
  /** @returns The absolute common directory, or null when `checkout` is not in a repository. */
  readonly commonDir: (checkout: string) => string | null;
}

/**
 * Runs `git rev-parse` with the repository-location variables removed from its environment.
 * @param inherited The environment the child starts from (the entry point passes process.env).
 * @returns The probe.
 */
const liveGitProbe = (inherited: Record<string, string | undefined>): GitProbeShape => ({
  commonDir: (checkout) => {
    // The child's environment, not configuration: Git must not follow a hook's GIT_DIR.
    const env = { ...inherited };
    for (const key of GIT_LOCATION_ENV) delete env[key];
    const result = Bun.spawnSync(
      ["git", "rev-parse", "--path-format=absolute", "--git-common-dir"],
      { cwd: checkout, env, stderr: "ignore", stdout: "pipe", timeout: 10_000 },
    );
    if (result.exitCode !== 0) return null;
    const commonDir = result.stdout.toString().trim();
    return commonDir.length === 0 ? null : commonDir;
  },
});

/** The Git probe in use; tests provide a fake. */
export class GitProbe extends Context.Service<GitProbe, GitProbeShape>()(
  "claude-sessions/GitProbe",
) {
  /**
   * The real probe.
   * @param inherited The environment git starts from, read once at the entry point.
   * @returns A layer providing the probe.
   */
  static readonly layer = (inherited: Record<string, string | undefined>) =>
    Layer.succeed(GitProbe, liveGitProbe(inherited));
}

/**
 * Resolve a recorded checkout path to the real primary repository root.
 *
 * Linked worktrees resolve through Git's common directory, so every checkout
 * of one repository shares one identity. Missing paths and non-repositories
 * return null rather than guessing from path text.
 *
 * @param probe Git probe to ask.
 * @param cwd Recorded checkout path.
 * @returns Canonical primary repository root, or null when it cannot be proven.
 */
export function projectIdentityWith(probe: GitProbeShape, cwd: string | null): string | null {
  if (cwd === null) return null;
  try {
    const commonDir = probe.commonDir(realpathSync(cwd));
    return commonDir === null ? null : realpathSync(dirname(commonDir));
  } catch {
    return null;
  }
}

/**
 * Resolve a checkout's project identity with the real Git.
 * @param cwd Recorded checkout path.
 * @param inherited The environment git starts from.
 * @returns Canonical primary repository root, or null when it cannot be proven.
 */
export function resolveProjectIdentity(
  cwd: string | null,
  inherited: Record<string, string | undefined>,
): string | null {
  return projectIdentityWith(liveGitProbe(inherited), cwd);
}

/** A resolver bound to the GitProbe in context, for synchronous indexing code. */
export const projectIdentityResolver = Effect.gen(function* () {
  const probe = yield* GitProbe;
  return (cwd: string | null) => projectIdentityWith(probe, cwd);
});

function globPattern(raw: string): RegExp {
  let pattern = "^";
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index]!;
    if (char === "*") {
      pattern += ".*";
      continue;
    }
    if (char === "?") {
      pattern += ".";
      continue;
    }
    if (char === "[") {
      const close = raw.indexOf("]", index + 1);
      if (close !== -1) {
        const contents = raw.slice(index + 1, close);
        pattern += `[${contents.replace(/\\/g, "\\\\")}]`;
        index = close;
        continue;
      }
    }
    pattern += "\\^$+?.()|{}[]".includes(char) ? `\\${char}` : char;
  }
  return new RegExp(`${pattern}$`);
}

/**
 * Match a canonical project identity against an exact value or shell-style glob.
 *
 * Matching is case-sensitive. Repeated project filters are combined by callers
 * with OR semantics.
 *
 * @param identity Canonical primary repository root.
 * @param pattern Exact path or pattern containing `*`, `?`, or `[...]`.
 * @returns Whether the identity matches the requested pattern.
 */
export function matchesProjectIdentity(identity: string, pattern: string): boolean {
  if (!/[?*[\]]/.test(pattern)) return identity === pattern;
  try {
    return globPattern(pattern).test(identity);
  } catch {
    return false;
  }
}
