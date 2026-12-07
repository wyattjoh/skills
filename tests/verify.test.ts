import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  changedFiles,
  formatTable,
  herdrPlan,
  installPlan,
  modPlan,
  type GitContext,
  newWarnings,
  parseOxlintWarnings,
  resolveBase,
  type Warning,
} from "../scripts/verify.ts";

// Fixtures never inherit a hook's repository location (.claude/rules/testing.md).
const GIT_ENV_KEYS = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CEILING_DIRECTORIES",
]);

const cleanEnv = (): Record<string, string> =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined &&
        !GIT_ENV_KEYS.has(entry[0]) &&
        !entry[0].startsWith("GIT_CONFIG_"),
    ),
  );

/**
 * Runs git in `cwd` with the sanitized environment, as fixture commits never reach the
 * caller's repository.
 */
const spawnGit = (cwd: string, args: string[]): string => {
  const ran = Bun.spawnSync(
    [
      "git",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "-C",
      cwd,
      ...args,
    ],
    { env: cleanEnv(), stdout: "pipe", stderr: "pipe" },
  );
  expect(ran.exitCode).toBe(0);
  return ran.stdout.toString().trim();
};

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const fixture = (): GitContext & { git: (...args: string[]) => void } => {
  const cwd = mkdtempSync(join(tmpdir(), "verify-fixture-"));
  roots.push(cwd);
  const env = cleanEnv();
  const git = (...args: string[]) => {
    spawnGit(cwd, args);
  };
  git("init", "-q", "-b", "main");
  writeFileSync(join(cwd, "kept.ts"), "export const a = 1;\n");
  writeFileSync(join(cwd, "gone.ts"), "export const b = 2;\n");
  git("add", ".");
  git("commit", "-q", "-m", "base");
  return { cwd, env, git };
};

const warning = (file: string, rule: string, line: number): Warning => ({
  file,
  rule,
  message: `${rule} message`,
  line,
});

describe("newWarnings", () => {
  it("allows existing warnings that moved and names only the added ones", () => {
    const base = [warning("a.ts", "no-shadow", 3), warning("a.ts", "no-shadow", 9)];
    const head = [
      warning("a.ts", "no-shadow", 5),
      warning("a.ts", "no-shadow", 11),
      warning("a.ts", "no-shadow", 20),
      warning("b.ts", "eqeqeq", 1),
    ];
    expect(newWarnings(base, head)).toEqual([
      warning("a.ts", "no-shadow", 20),
      warning("b.ts", "eqeqeq", 1),
    ]);
  });

  it("returns nothing when warnings only went away", () => {
    expect(newWarnings([warning("a.ts", "no-shadow", 3)], [])).toEqual([]);
  });
});

describe("parseOxlintWarnings", () => {
  it("keeps warnings with their first label's line and drops errors", () => {
    const report = JSON.stringify({
      diagnostics: [
        {
          filename: "a.ts",
          code: "eslint(no-shadow)",
          message: "m",
          severity: "warning",
          labels: [{ span: { line: 4 } }],
        },
        {
          filename: "a.ts",
          code: "eslint(no-debugger)",
          message: "e",
          severity: "error",
          labels: [],
        },
      ],
    });
    expect(parseOxlintWarnings(report)).toEqual([
      { file: "a.ts", rule: "eslint(no-shadow)", message: "m", line: 4 },
    ]);
  });
});

describe("formatTable", () => {
  it("shows pass, FAIL and skip rows", () => {
    expect(
      formatTable([
        { name: "lint", ok: true, seconds: 1.25, output: "" },
        { name: "test", ok: false, seconds: 3, output: "" },
        { name: "install", ok: true, skipped: "present", seconds: 0, output: "" },
      ]),
    ).toBe(
      [
        "step     result",
        "lint     pass  1.3s",
        "test     FAIL  3.0s",
        "install  skip  present",
      ].join("\n"),
    );
  });
});

describe("git range", () => {
  it("falls back from an unresolvable or all-zero override to main", () => {
    const repo = fixture();
    expect(resolveBase(repo, "0000000000000000000000000000000000000000")).toBe("main");
    expect(resolveBase(repo, "no-such-ref")).toBe("main");
    expect(resolveBase(repo, "HEAD")).toBe("HEAD");
  });

  it("lists committed, uncommitted and untracked changed files that still exist", () => {
    const repo = fixture();
    repo.git("checkout", "-q", "-b", "work");
    writeFileSync(join(repo.cwd, "kept.ts"), "export const a = 1;\n// committed\n");
    repo.git("rm", "-q", "gone.ts");
    repo.git("commit", "-q", "-am", "work");
    writeFileSync(join(repo.cwd, "kept.ts"), "export const a = 1;\n// committed\n// edited\n");
    writeFileSync(join(repo.cwd, "new.md"), "fresh\n");

    expect(changedFiles(repo, "main")).toEqual(["kept.ts", "new.md"]);
  });
});

describe("git context", () => {
  it("follows a hook's GIT_DIR to the repository it names, whatever the cwd", () => {
    const repo = fixture();
    repo.git("checkout", "-q", "-b", "work");
    writeFileSync(join(repo.cwd, "kept.ts"), "export const a = 1;\n// hooked\n");
    repo.git("commit", "-q", "-am", "work");
    const elsewhere = mkdtempSync(join(tmpdir(), "verify-elsewhere-"));
    roots.push(elsewhere);
    const hooked: GitContext = {
      cwd: elsewhere,
      env: { ...repo.env, GIT_DIR: join(repo.cwd, ".git"), GIT_WORK_TREE: repo.cwd },
    };

    expect(resolveBase(hooked, undefined)).toBe("main");
    expect(changedFiles(hooked, "main")).toEqual(["kept.ts"]);
  });
});

describe("installPlan", () => {
  it("runs the frozen install even when node_modules exists, so a stale install catches up", () => {
    const cwd = mkdtempSync(join(tmpdir(), "verify-install-"));
    roots.push(cwd);
    mkdirSync(join(cwd, "node_modules"));
    expect(installPlan("install herdr", cwd)).toEqual({
      name: "install herdr",
      argv: ["bun", "install", "--frozen-lockfile"],
      cwd,
    });
  });
});

describe("herdrPlan", () => {
  it("runs just check off CI and wherever Herdr is installed", () => {
    expect(herdrPlan(false, false).map((planned) => planned.name)).toEqual(["herdr just check"]);
    expect(herdrPlan(true, true).map((planned) => planned.name)).toEqual(["herdr just check"]);
  });

  it("on CI without Herdr runs commands that exist in the Herdr folder's install", () => {
    const plan = herdrPlan(true, false);
    expect(plan.map((planned) => planned.name)).toEqual([
      "herdr test",
      "herdr render-sync",
      "herdr typecheck+build",
    ]);
    const executables = plan.flatMap((planned) => ("argv" in planned ? [planned.argv[0]] : []));
    expect(executables.map((path) => path === "bun" || existsSync(path ?? ""))).toEqual([
      true,
      true,
    ]);
  });
});

describe("modPlan", () => {
  it("runs claude plugin test in plugins/to-code off CI when claude is on PATH", () => {
    const planned = modPlan(false, true);
    expect(planned).toEqual({
      name: "to-code mod test",
      argv: ["claude", "plugin", "test", "."],
      cwd: join(import.meta.dirname, "../plugins/to-code"),
    });
  });

  it("skips on CI, which has no Claude Code", () => {
    expect(modPlan(true, true)).toEqual({
      name: "to-code mod test",
      skipped: "CI has no Claude Code",
    });
    expect(modPlan(true, false)).toEqual({
      name: "to-code mod test",
      skipped: "CI has no Claude Code",
    });
  });

  it("skips when claude is not on PATH", () => {
    expect(modPlan(false, false)).toEqual({
      name: "to-code mod test",
      skipped: "claude is not on PATH",
    });
  });
});
