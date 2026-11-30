import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";

/**
 * The comment line that marks `~/.local/bin/coordinate` as this wrapper, so a rerun can tell it
 * from a command someone else installed.
 */
export const WRAPPER_MARK =
  "# coordinate PATH wrapper, written by coordinate start; safe to delete";

/**
 * Each harness's default link to the coordinate skill, which the herdr-doc preflight looks for.
 * @param home Home folder.
 * @returns The links.
 */
export const skillLinks = (home: string): string[] => [
  join(home, ".claude", "skills", "coordinate"),
  join(home, ".pi", "agent", "skills", "coordinate"),
  join(home, ".agents", "skills", "coordinate"),
];

const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

/**
 * The wrapper script: runs the skill folder's CLI with an absolute bun, so it works from a shell
 * whose PATH has no bun.
 * @param bun Absolute bun path.
 * @param skillDir The skill folder the running CLI belongs to.
 * @returns The file's content.
 */
export const wrapperScript = (bun: string, skillDir: string): string =>
  `#!/bin/sh\n${WRAPPER_MARK}\nexec ${quote(bun)} ${quote(join(skillDir, "scripts", "coordinate.ts"))} "$@"\n`;

/**
 * The CLI an existing wrapper runs, read back from its exec line.
 * @param script The wrapper's content.
 * @returns The CLI path, or undefined when the exec line is not this wrapper's.
 */
export const wrapperCli = (script: string): string | undefined => {
  const exec = script.split("\n")[2] ?? "";
  const match = /^exec '(?:[^']|'\\'')*' '((?:[^']|'\\'')*)' "\$@"$/.exec(exec);
  return match?.[1]?.replaceAll("'\\''", "'");
};

const executable = (path: string): boolean => {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

// The existing file's content when it is this wrapper.
const wrapperAt = (path: string): string | undefined => {
  try {
    const script = readFileSync(path, "utf8");
    return script.split("\n")[1] === WRAPPER_MARK ? script : undefined;
  } catch {
    return undefined;
  }
};

const trimSlash = (dir: string): string => (dir.length > 1 ? dir.replace(/\/+$/, "") : dir);

/**
 * Put `coordinate` on PATH as `~/.local/bin/coordinate`, running the CLI in the running skill
 * folder, when no `coordinate` is there yet and `~/.local/bin` is on PATH. Never replaces another
 * file. An existing wrapper is kept while its CLI exists, so harnesses whose skill folders differ do
 * not rewrite it in turn, and replaced once that CLI is gone.
 * @param env Environment (HOME and PATH are read from it).
 * @param skillDir The running skill's folder.
 * @returns At most one line to print: what was written, or why the short name is unavailable.
 */
export const ensurePathWrapper = (
  env: Record<string, string | undefined>,
  skillDir: string,
): string[] => {
  const home = env.HOME;
  if (!home) return ["short name coordinate unavailable: HOME is unset"];
  const bin = join(home, ".local", "bin");
  const target = join(bin, "coordinate");
  const dirs = (env.PATH ?? "").split(":").filter((dir) => dir !== "");
  const existing = wrapperAt(target);
  const ours = existing !== undefined;
  if (existsSync(target) && !ours)
    return [
      `short name coordinate unavailable: ${target} exists and is not this wrapper; left it alone`,
    ];
  if (!dirs.map(trimSlash).includes(bin))
    return [
      `short name coordinate unavailable: ${bin} is not on PATH; add it and run coordinate start again`,
    ];
  const previous = existing === undefined ? undefined : wrapperCli(existing);
  if (ours && previous !== undefined && existsSync(previous)) return [];
  if (!ours) {
    const found = dirs.map((dir) => join(dir, "coordinate")).find(executable);
    if (found !== undefined)
      return [
        `short name coordinate unavailable: ${found} is another coordinate on PATH; left it alone`,
      ];
  }
  const bun = Bun.which("bun", { PATH: env.PATH ?? "" }) ?? process.execPath;
  const cli = join(skillDir, "scripts", "coordinate.ts");
  const script = wrapperScript(bun, skillDir);
  try {
    mkdirSync(bin, { recursive: true });
    const temp = `${target}.${process.pid}.tmp`;
    writeFileSync(temp, script, { mode: 0o755 });
    renameSync(temp, target);
  } catch (error) {
    return [`short name coordinate unavailable: could not write ${target}: ${String(error)}`];
  }
  return [
    ours
      ? `replaced ${target}: its CLI ${previous ?? "(unreadable)"} is gone; coordinate now runs ${cli}`
      : `wrote ${target}: coordinate now runs ${cli}; allowlist prefix: coordinate *`,
  ];
};

/**
 * `ensurePathWrapper` for the running CLI.
 * @param skillDir The running skill's folder.
 * @returns Its lines.
 */
export const pathWrapper = (skillDir: string) =>
  Effect.sync(() => ensurePathWrapper(process.env, skillDir));
