import { Effect } from "effect";
import type { SetupHost } from "./worktree-setup.ts";

const PROJECT_FILES = [
  ".claude/settings.json",
  ".claude/settings.local.json",
  ".mcp.json",
] as const;

/**
 * Propagate Claude's accepted folder trust to an eligible worktree.
 * @param host The local or remote worktree host.
 * @param checkout The main checkout path on that host.
 * @param worktree The target worktree path on that host.
 * @returns Whether the target trust entry was written successfully.
 */
export const shouldTrustWorktree = Effect.fn("shouldTrustWorktree")(function* (
  host: SetupHost,
  checkout: string,
  worktree: string,
) {
  const configDir = yield* host.run.run(["sh", "-lc", 'printf %s "${CLAUDE_CONFIG_DIR:-$HOME}"']);
  if (configDir.exitCode !== 0) return false;
  const base = configDir.stdout.trim();
  const configPath = `${base}/.claude.json`;
  const text = yield* host.read(configPath);
  if (text === undefined) return false;

  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return false;
  }
  if (doc === null || typeof doc !== "object") return false;

  const projects = (doc as Record<string, unknown>).projects;
  if (projects === null || typeof projects !== "object") return false;
  const main = (projects as Record<string, unknown>)[checkout];
  if (
    main === null ||
    typeof main !== "object" ||
    (main as Record<string, unknown>).hasTrustDialogAccepted !== true
  )
    return false;

  for (const file of PROJECT_FILES) {
    const [mainFile, worktreeFile] = yield* Effect.all([
      host.readBytes(`${checkout}/${file}`),
      host.readBytes(`${worktree}/${file}`),
    ]);
    if (mainFile.kind === "unreadable" || worktreeFile.kind === "unreadable") return false;
    if (
      mainFile.kind !== worktreeFile.kind ||
      (mainFile.kind === "present" &&
        worktreeFile.kind === "present" &&
        mainFile.base64 !== worktreeFile.base64)
    )
      return false;
  }

  for (const ancestor of [".claude", ".claude/worktrees"]) {
    const extraMcp = yield* host.readBytes(`${checkout}/${ancestor}/.mcp.json`);
    if (extraMcp.kind !== "missing") return false;
  }

  const script = String.raw`
const fs = require("node:fs");
const crypto = require("node:crypto");
const configPath = process.argv[1];
const mainPath = process.argv[2];
const worktreePath = process.argv[3];
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
let config;
try {
  if (!fs.lstatSync(configPath).isFile()) process.exit(2);
  config = JSON.parse(fs.readFileSync(configPath, "utf8"));
} catch {
  process.exit(3);
}
if (!isRecord(config) || !isRecord(config.projects)) process.exit(4);
const main = config.projects[mainPath];
if (!isRecord(main) || main.hasTrustDialogAccepted !== true) process.exit(5);
const prior = config.projects[worktreePath];
config.projects[worktreePath] = {
  ...(isRecord(prior) ? prior : {}),
  hasTrustDialogAccepted: true,
};
const temporaryPath = configPath + "." + process.pid + "." + crypto.randomUUID() + ".tmp";
try {
  fs.writeFileSync(temporaryPath, JSON.stringify(config, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  fs.renameSync(temporaryPath, configPath);
} catch {
  try {
    fs.unlinkSync(temporaryPath);
  } catch {}
  process.exit(6);
}
process.stdout.write("coordinate-trust-written\n");
`;
  const written = yield* host.run.run(["bun", "-e", script, configPath, checkout, worktree]);
  return written.exitCode === 0 && written.stdout.trim() === "coordinate-trust-written";
});
