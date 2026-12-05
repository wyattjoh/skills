import { afterAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cliEnv, eachBackend, tempDir } from "./fixture.ts";
import { WRAPPER_MARK, wrapperCli, wrapperScript } from "./path-wrapper.ts";

const made: string[] = [];
afterAll(() => {
  for (const path of made) rmSync(path, { recursive: true, force: true });
});

const cli = join(import.meta.dirname, "..", "coordinate.ts");
const skillDir = join(import.meta.dirname, "..", "..");
const bun = Bun.which("bun") ?? process.execPath;

/**
 * A sandbox: HOME under state, and a PATH of the fixture stubs, `~/.local/bin` when `onPath`,
 * bun's folder and the system folders. The wrapper runs this checkout's skill folder, which the
 * CLI runs from.
 */
const sandbox = (onPath: boolean) => {
  const state = tempDir("coordinate-path-wrapper-");
  made.push(state);
  const home = join(state, "home");
  mkdirSync(home, { recursive: true });
  const localBin = join(home, ".local", "bin");
  const base = cliEnv(state, { "fleet.role": "coordinator", "fleet.domain": "app" });
  const env = {
    ...base,
    HOME: home,
    PATH: [
      join(state, "bin"),
      ...(onPath ? [localBin] : []),
      dirname(bun),
      "/usr/bin",
      "/bin",
    ].join(":"),
  };
  const run = (args: string[], extraDir?: string) => {
    const result = Bun.spawnSync([bun, cli, ...args], {
      env: extraDir === undefined ? env : { ...env, PATH: `${extraDir}:${env.PATH}` },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    });
    const lines = result.stdout.toString().trimEnd().split("\n");
    return { exit: result.exitCode, last: lines.at(-1) ?? "", stdout: result.stdout.toString() };
  };
  const start = () => run(["start", "app"]);
  return { home, localBin, target: join(localBin, "coordinate"), run, start };
};

eachBackend("coordinate PATH wrapper", () => {
  it("writes ~/.local/bin/coordinate on start when missing, then leaves it on a rerun", () => {
    const { target, start } = sandbox(true);
    const first = start();
    expect(first.exit).toBe(0);
    expect(first.last).toBe(
      `wrote ${target}: coordinate now runs ${skillDir}/scripts/coordinate.ts; allowlist prefix: coordinate *`,
    );
    const script = wrapperScript(bun, skillDir);
    expect(readFileSync(target, "utf8")).toBe(script);
    expect(statSync(target).mode & 0o777).toBe(0o755);
    const second = start();
    expect(second.exit).toBe(0);
    expect(second.last).toBe("no delegate of app has been quiet for 24h");
    expect(readFileSync(target, "utf8")).toBe(script);
  }, 120_000);

  it("runs the CLI through the written wrapper", () => {
    const { target, start } = sandbox(true);
    expect(start().exit).toBe(0);
    const result = Bun.spawnSync([target, "--help"], {
      env: { PATH: "/usr/bin:/bin" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect([result.exitCode, result.stdout.toString().split("\n")[0]]).toEqual([0, "DESCRIPTION"]);
  }, 120_000);

  it("leaves a coordinate that is not this wrapper alone", () => {
    const { localBin, target, start } = sandbox(true);
    mkdirSync(localBin, { recursive: true });
    writeFileSync(target, "#!/bin/sh\necho mine\n", { mode: 0o755 });
    const result = start();
    expect(result.exit).toBe(0);
    expect(result.last).toBe(
      `short name coordinate unavailable: ${target} exists and is not this wrapper; left it alone`,
    );
    expect(readFileSync(target, "utf8")).toBe("#!/bin/sh\necho mine\n");
  }, 120_000);

  it("leaves the short name alone when another coordinate is on PATH", () => {
    const { home, target, run } = sandbox(true);
    const other = join(home, "other-bin");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "coordinate"), "#!/bin/sh\necho other\n", { mode: 0o755 });
    const result = run(["start", "app"], other);
    expect(result.exit).toBe(0);
    expect(result.last).toBe(
      `short name coordinate unavailable: ${join(other, "coordinate")} is another coordinate on PATH; left it alone`,
    );
    expect(existsSync(target)).toBe(false);
  }, 120_000);

  it("keeps an existing wrapper whose CLI exists, even in another skill folder", () => {
    const { home, localBin, target, start } = sandbox(true);
    const other = join(home, "patched", "pi", "coordinate");
    mkdirSync(join(other, "scripts"), { recursive: true });
    writeFileSync(join(other, "scripts", "coordinate.ts"), "");
    mkdirSync(localBin, { recursive: true });
    const kept = wrapperScript("/old/bun", other);
    writeFileSync(target, kept, { mode: 0o755 });
    const result = start();
    expect(result.exit).toBe(0);
    expect(result.last).toBe("no delegate of app has been quiet for 24h");
    expect(readFileSync(target, "utf8")).toBe(kept);
  }, 120_000);

  it("replaces an existing wrapper whose CLI is gone", () => {
    const { localBin, target, start } = sandbox(true);
    mkdirSync(localBin, { recursive: true });
    writeFileSync(target, wrapperScript("/old/bun", "/gone/coordinate"), { mode: 0o755 });
    const result = start();
    expect(result.exit).toBe(0);
    expect(result.last).toBe(
      `replaced ${target}: its CLI /gone/coordinate/scripts/coordinate.ts is gone; coordinate now runs ${skillDir}/scripts/coordinate.ts`,
    );
    expect(readFileSync(target, "utf8")).toBe(wrapperScript(bun, skillDir));
  }, 120_000);

  it("skips writing when ~/.local/bin is not on PATH", () => {
    const { localBin, target, start } = sandbox(false);
    const result = start();
    expect(result.exit).toBe(0);
    expect(result.last).toBe(
      `short name coordinate unavailable: ${localBin} is not on PATH; add it and run coordinate start again`,
    );
    expect(existsSync(target)).toBe(false);
  }, 120_000);

  it("writes the wrapper from status --resume too", () => {
    const { target, run, start } = sandbox(true);
    expect(start().exit).toBe(0);
    rmSync(target);
    const resumed = run(["status", "--resume", "--domain", "app"]);
    expect(resumed.exit).toBe(0);
    expect(resumed.last).toBe(
      `wrote ${target}: coordinate now runs ${skillDir}/scripts/coordinate.ts; allowlist prefix: coordinate *`,
    );
    expect(readFileSync(target, "utf8")).toBe(wrapperScript(bun, skillDir));
  }, 120_000);
});

describe("wrapperScript", () => {
  it("marks the wrapper on its second line and reads its CLI back", () => {
    const script = wrapperScript("/b/bun", "/h/it's");
    expect(script.split("\n").slice(0, 3)).toEqual([
      "#!/bin/sh",
      WRAPPER_MARK,
      "exec '/b/bun' '/h/it'\\''s/scripts/coordinate.ts' \"$@\"",
    ]);
    expect(wrapperCli(script)).toBe("/h/it's/scripts/coordinate.ts");
    expect(wrapperCli("#!/bin/sh\necho mine\n")).toBe(undefined);
  });
});
