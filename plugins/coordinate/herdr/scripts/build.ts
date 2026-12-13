// Bundle every mod into a fresh stage under .scratch/ and validate it through herdr-dev, so
// validation never reads or writes the live Herdr home. Installing is a separate, explicit step.
import { checkMods } from "@wyattjoh/herdr-dev";
import { copyIcons, copyNotices } from "@wyattjoh/herdr-ui/assets";
import { access, copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { constants } from "node:fs";
import { join, resolve } from "node:path";
import { root, run } from "./tools.ts";

/**
 * Every deployed mod: its folder name, bundle entry and manifest.
 */
export const MODS = [
  {
    name: "coordinate-backlog-panel",
    entry: "src/mods/panel/index.ts",
    manifest: "panel.mod.json",
  },
  {
    name: "coordinate-backlog-status",
    entry: "src/mods/status-block/index.ts",
    manifest: "status-block.mod.json",
  },
] as const;

const FLAGS = [
  "--format",
  "esm",
  "--target",
  "browser",
  "--external",
  "gpui-kit",
  "--external",
  "gpui-base",
  "--external",
  "herdr",
];

/**
 * The bun the panel runs the coordinate CLI with, baked into the bundle as `COORDINATE_BUN`. A
 * mod's exec runs with the app's environment, whose PATH (often only /usr/bin:/bin:/usr/sbin:
 * /sbin) has no bun, so the build resolves it from its own PATH: whoever runs `just install`
 * installs the panel with the bun they use. Rebuild after moving bun.
 * @returns The define flags.
 */
const bunDefine = (): string[] => {
  const bun = Bun.which("bun");
  if (bun === null) throw new Error("bun is not on PATH, so the panel cannot bake its path");
  return ["--define", `COORDINATE_BUN=${JSON.stringify(bun)}`];
};

/** Bake an executable absolute hc path, failing clearly when discovery or validation fails. */
export const hcDefine = async (
  which: (name: string) => string | null = Bun.which,
  executable: (path: string) => Promise<boolean> = async (path) => {
    try {
      await access(path, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  },
): Promise<string[]> => {
  const found = which("hc");
  if (found === null || found === "")
    throw new Error("hc is not on PATH, so the panel cannot run the Coordinate CLI");
  const hc = resolve(found);
  if (!(await executable(hc)))
    throw new Error(`hc is not executable at ${hc}, so the panel cannot run the Coordinate CLI`);
  return ["--define", `COORDINATE_HC=${JSON.stringify(hc)}`];
};

/**
 * Resolve the coordinate CLI from an explicit file path, then installed Pi and Claude skills, then
 * the Agent Toolkit `skills` Git Source checkout (where `atk` keeps this repository).
 */
export const coordinateCliPath = async (
  env: Record<string, string | undefined> = process.env,
  home = process.env.HOME ?? "",
  exists: (path: string) => Promise<boolean> = async (path) => {
    try {
      await access(path);
      return true;
    } catch {
      return false;
    }
  },
): Promise<string> => {
  if (env.COORDINATE_CLI !== undefined) {
    if (env.COORDINATE_CLI === "") throw new Error("COORDINATE_CLI is set but empty");
    const path = resolve(env.COORDINATE_CLI);
    if (!(await exists(path))) throw new Error(`COORDINATE_CLI does not exist: ${path}`);
    return path;
  }
  const candidates = [
    ...(env.PI_CODING_AGENT_DIR
      ? [`${env.PI_CODING_AGENT_DIR}/skills/coordinate/scripts/coordinate.ts`]
      : []),
    ...(env.CLAUDE_CONFIG_DIR
      ? [`${env.CLAUDE_CONFIG_DIR}/skills/coordinate/scripts/coordinate.ts`]
      : []),
    `${home}/.pi/agent/skills/coordinate/scripts/coordinate.ts`,
    `${home}/.claude/skills/coordinate/scripts/coordinate.ts`,
    `${env.XDG_DATA_HOME || `${home}/.local/share`}/agent-toolkit/git/skills/skills/coordinate/scripts/coordinate.ts`,
  ].filter((path): path is string => typeof path === "string" && path !== "");
  for (const candidate of candidates) {
    const path = resolve(candidate);
    if (await exists(path)) return path;
  }
  throw new Error(
    `Coordinate CLI not found. Set COORDINATE_CLI or install the coordinate skill in Pi or Claude Code (checked: ${candidates.join(", ")}).`,
  );
};

export const coordinateCliDefine = async (): Promise<string[]> => [
  "--define",
  `COORDINATE_CLI=${JSON.stringify(await coordinateCliPath())}`,
];

/**
 * Finish a successful build, optionally removing its uniquely-owned stage.
 * @param stage The stage folder created by this build.
 * @param cleanupOnSuccess Whether to remove the stage after validation.
 * @returns The stage folder path.
 */
export const finishBuild = async (stage: string, cleanupOnSuccess: boolean): Promise<string> => {
  if (cleanupOnSuccess) await rm(stage, { recursive: true });
  return stage;
};

/**
 * Bundle and check every mod in a fresh stage.
 * @returns The stage folder, laid out like a Herdr home (mods/<name>/).
 */
export const build = async (cleanupOnSuccess = false): Promise<string> => {
  const scratch = join(root, ".scratch");
  await mkdir(scratch, { recursive: true });
  const stage = await mkdtemp(join(scratch, "stage-"));
  for (const mod of MODS) {
    const folder = join(stage, "mods", mod.name);
    await mkdir(folder, { recursive: true });
    await copyFile(join(root, mod.manifest), join(folder, "mod.json"));
    const built = await run([
      "bun",
      "build",
      mod.entry,
      "--outfile",
      join(folder, "main.js"),
      ...FLAGS,
      ...bunDefine(),
      ...(await hcDefine()),
      ...(await coordinateCliDefine()),
    ]);
    if (built !== 0) throw new Error(`Bundling ${mod.name} failed (${built})`);
    await copyIcons(folder);
    await copyFile(join(root, "assets", "moon.svg"), join(folder, "moon.svg"));
    await copyFile(join(root, "assets", "refresh.svg"), join(folder, "refresh.svg"));
    await copyNotices(folder);
  }
  try {
    await checkMods(
      stage,
      MODS.map((mod) => mod.name),
    );
  } catch (error) {
    const detail = error instanceof Error ? `: ${error.message}` : `: ${String(error)}`;
    throw new Error(`Staged mod checks failed; stage kept at ${stage}${detail}`, { cause: error });
  }
  return finishBuild(stage, cleanupOnSuccess);
};

if (import.meta.main) {
  build(Bun.argv.includes("--check")).then(
    (stage) => console.log(`Checked stage: ${stage}`),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    },
  );
}
