import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatTable, herdrPlan, installPlan, modPlan } from "../scripts/verify.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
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
