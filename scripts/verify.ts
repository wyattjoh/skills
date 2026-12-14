// The repository's one gate: local runs, the lefthook pre-push hook and CI all run
// `bun run verify`. Every step runs, even after a failure, and the script prints a
// pass/fail table and exits non-zero when any step failed. Each step's output goes to
// .scratch/verify/<step>.log.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

type Env = Record<string, string | undefined>;

type Run = { exitCode: number; output: string };

/**
 * Variables that tell git which repository to use. Child test suites never see them,
 * so a fixture that shells out to git cannot reach this repository (see
 * .claude/rules/testing.md).
 */
const GIT_LOCATION_KEYS = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CEILING_DIRECTORIES",
]);

const withoutGitLocation = (env: Env): Env =>
  Object.fromEntries(Object.entries(env).filter(([key]) => !GIT_LOCATION_KEYS.has(key)));

const runAsync = async (argv: string[], cwd: string, env: Env): Promise<Run> => {
  const child = Bun.spawn(argv, { cwd, env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, output: stdout + stderr };
};

export type StepResult = {
  name: string;
  ok: boolean;
  skipped?: string;
  seconds: number;
  output: string;
};

/**
 * The summary table, one row per step.
 */
export const formatTable = (results: StepResult[]): string => {
  const width = Math.max(4, ...results.map((result) => result.name.length));
  const rows = results.map((result) => {
    if (result.skipped !== undefined)
      return `${result.name.padEnd(width)}  skip  ${result.skipped}`;
    const status = result.ok ? "pass" : "FAIL";
    return `${result.name.padEnd(width)}  ${status}  ${result.seconds.toFixed(1)}s`;
  });
  return [`${"step".padEnd(width)}  result`, ...rows].join("\n");
};

const root = resolve(import.meta.dirname, "..");
const herdrRoot = join(root, "plugins/coordinate/herdr");
const toCodeRoot = join(root, "plugins/to-code");

type Outcome = Omit<StepResult, "name" | "seconds">;
type Step = { name: string; run: () => Promise<Outcome> };

const command =
  (argv: string[], cwd = root, env: Env = process.env): Step["run"] =>
  async () => {
    const ran = await runAsync(argv, cwd, env);
    return { ok: ran.exitCode === 0, output: ran.output };
  };

const hasHerdrDeclarations = (): boolean => {
  const home =
    process.env.HERDR_TYPES_DIR ??
    process.env.HERDR_APP_HOME ??
    join(homedir(), ".config/herdr-app");
  return ["herdr.d.ts", "gpui-kit.d.ts"].every((name) => existsSync(join(resolve(home), name)));
};

export type PlannedCommand =
  | { name: string; argv: string[]; cwd: string }
  | { name: string; skipped: string };

/** Where verify runs: a developer's machine, CI, or a Claude Code cloud session. */
export type Host = "local" | "ci" | "cloud";

/**
 * The Herdr mod suite, `just check` in its folder. CI runners and Claude Code cloud
 * sessions have no Herdr, whose declarations its typecheck and staged build need, so
 * there it runs the parts that need only npm packages: the tests and render-sync, from
 * the Herdr folder's own install. On a developer's machine a missing Herdr fails the step.
 * @param host Where this run is.
 * @param declarations Whether Herdr's host declarations are installed.
 */
export const herdrPlan = (host: Host, declarations: boolean): PlannedCommand[] => {
  if (host === "local" || declarations) {
    return [{ name: "herdr just check", argv: ["just", "check"], cwd: herdrRoot }];
  }
  const where = host === "ci" ? "CI has" : "Claude Code cloud sessions have";
  return [
    { name: "herdr test", argv: ["bun", "run", "test"], cwd: herdrRoot },
    {
      name: "herdr render-sync",
      argv: [join(herdrRoot, "node_modules/.bin/herdr-render-sync"), "src/mods"],
      cwd: herdrRoot,
    },
    { name: "herdr typecheck+build", skipped: `${where} no Herdr declarations` },
  ];
};

/**
 * Where this run is. Claude Code sets `CLAUDE_CODE_REMOTE=true` in its cloud sessions.
 * @param env The process environment.
 */
export const hostOf = (env: Env): Host => {
  if (env.CI !== undefined) return "ci";
  if (env.CLAUDE_CODE_REMOTE === "true") return "cloud";
  return "local";
};

/**
 * A frozen install in `cwd`. It runs even when node_modules exists, so a checkout whose
 * install predates a dependency bump catches up instead of failing later steps; with
 * nothing to change it takes well under a second.
 * @param name The step's name in the table.
 * @param cwd The folder whose bun.lock to install.
 */
export const installPlan = (name: string, cwd: string): PlannedCommand => ({
  name,
  argv: ["bun", "install", "--frozen-lockfile"],
  cwd,
});

const plannedStep = (planned: PlannedCommand, env: Env): Step => {
  if ("skipped" in planned) {
    const outcome: Outcome = { ok: true, skipped: planned.skipped, output: "" };
    return { name: planned.name, run: async () => outcome };
  }
  return { name: planned.name, run: command(planned.argv, planned.cwd, env) };
};

const herdrSteps = (): Step[] => {
  const env = withoutGitLocation(process.env);
  return herdrPlan(hostOf(process.env), hasHerdrDeclarations()).map((planned) =>
    plannedStep(planned, env),
  );
};

/**
 * The to-code Claude mod suite, `claude plugin test .` in its folder (its `test:mod`
 * script). It needs the Claude Code CLI, which CI runners do not have, so there and
 * wherever `claude` is not on PATH the step is skipped.
 * @param ci Whether this is a CI run.
 * @param claude Whether the `claude` CLI is on PATH.
 */
export const modPlan = (ci: boolean, claude: boolean): PlannedCommand => {
  const name = "to-code mod test";
  if (ci) return { name, skipped: "CI has no Claude Code" };
  if (!claude) return { name, skipped: "claude is not on PATH" };
  return { name, argv: ["claude", "plugin", "test", "."], cwd: toCodeRoot };
};

const modStep = (): Step =>
  plannedStep(
    modPlan(process.env.CI !== undefined, Bun.which("claude") !== null),
    withoutGitLocation(process.env),
  );

const timed = async (step: Step): Promise<StepResult> => {
  const started = performance.now();
  const seconds = () => (performance.now() - started) / 1000;
  try {
    return { name: step.name, ...(await step.run()), seconds: seconds() };
  } catch (error) {
    const output = error instanceof Error ? (error.stack ?? error.message) : String(error);
    return { name: step.name, ok: false, output, seconds: seconds() };
  }
};

const main = async (): Promise<number> => {
  // Installs run first and in order: every later step needs them.
  const results = [
    await timed(plannedStep(installPlan("install root", root), process.env)),
    await timed(plannedStep(installPlan("install herdr", herdrRoot), process.env)),
  ];
  // The quick checks run together; the heavy suites then run one at a time so they do
  // not compete for cores under the test timeout.
  const quick: Step[] = [
    { name: "format:check", run: command(["bun", "run", "format:check"]) },
    { name: "lint", run: command(["bun", "run", "lint"]) },
    { name: "knip", run: command(["bun", "run", "knip"]) },
    { name: "check", run: command(["bun", "run", "check"]) },
  ];
  results.push(...(await Promise.all(quick.map(timed))));
  const heavy: Step[] = [
    { name: "test", run: command(["bun", "run", "test"], root, withoutGitLocation(process.env)) },
    ...herdrSteps(),
    modStep(),
  ];
  for (const step of heavy) results.push(await timed(step));

  const logs = join(root, ".scratch/verify");
  mkdirSync(logs, { recursive: true });
  for (const result of results) {
    writeFileSync(join(logs, `${result.name.replaceAll(/[^a-z0-9]+/gi, "-")}.log`), result.output);
  }
  // CI keeps no .scratch logs, so there a failing step prints its whole output.
  const shown = process.env.CI === undefined ? 40 : Infinity;
  for (const result of results.filter((entry) => !entry.ok)) {
    const lines = result.output.trimEnd().split("\n");
    const label = lines.length > shown ? `last ${shown} lines` : "output";
    console.error(`\n--- ${result.name} (${label}) ---\n${lines.slice(-shown).join("\n")}`);
  }
  console.log(`\n${formatTable(results)}\n\nLogs: ${logs}`);
  return results.every((result) => result.ok) ? 0 : 1;
};

if (import.meta.main) process.exit(await main());
