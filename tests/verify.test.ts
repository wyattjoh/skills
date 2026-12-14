import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatTable, herdrPlan, hostOf, installPlan, modPlan } from "../scripts/verify.ts";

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
  it("runs just check locally and wherever Herdr is installed", () => {
    expect(herdrPlan("local", false).map((planned) => planned.name)).toEqual(["herdr just check"]);
    expect(herdrPlan("ci", true).map((planned) => planned.name)).toEqual(["herdr just check"]);
    expect(herdrPlan("cloud", true).map((planned) => planned.name)).toEqual(["herdr just check"]);
  });

  it("in a cloud session without Herdr skips only the typecheck and build", () => {
    const plan = herdrPlan("cloud", false);
    expect(plan.map((planned) => planned.name)).toEqual([
      "herdr test",
      "herdr render-sync",
      "herdr typecheck+build",
    ]);
    expect(plan[2]).toEqual({
      name: "herdr typecheck+build",
      skipped: "Claude Code cloud sessions have no Herdr declarations",
    });
  });

  it("on CI without Herdr runs commands that exist in the Herdr folder's install", () => {
    const plan = herdrPlan("ci", false);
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

describe("hostOf", () => {
  it("reads CI first, then a Claude Code cloud session", () => {
    expect(hostOf({ CI: "true", CLAUDE_CODE_REMOTE: "true" })).toBe("ci");
    expect(hostOf({ CLAUDE_CODE_REMOTE: "true" })).toBe("cloud");
    expect(hostOf({})).toBe("local");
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
