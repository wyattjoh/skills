import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { coordinateCliPath, finishBuild, hcDefine } from "./build.ts";

test("verification removes its successful stage without touching a sibling stage", async () => {
  const parent = await mkdtemp(join(tmpdir(), "coordinate-build-test-"));
  try {
    const successful = join(parent, "stage-success");
    const existing = join(parent, "stage-existing");
    await mkdir(successful);
    await mkdir(existing);

    expect(await finishBuild(successful, true)).toBe(successful);
    await expect(stat(successful)).rejects.toThrow();
    expect((await stat(existing)).isDirectory()).toBe(true);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("standalone build keeps its successful stage", async () => {
  const parent = await mkdtemp(join(tmpdir(), "coordinate-build-test-"));
  try {
    const stage = join(parent, "stage-standalone");
    await mkdir(stage);

    expect(await finishBuild(stage, false)).toBe(stage);
    expect((await stat(stage)).isDirectory()).toBe(true);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("bakes an executable absolute hc path and rejects missing or unusable hc", async () => {
  expect(
    await hcDefine(
      () => "/Users/test/.local/bin/hc",
      async () => true,
    ),
  ).toEqual(["--define", `COORDINATE_HC=${JSON.stringify(resolve("/Users/test/.local/bin/hc"))}`]);
  await expect(
    hcDefine(
      () => null,
      async () => true,
    ),
  ).rejects.toThrow("hc is not on PATH");
  await expect(
    hcDefine(
      () => "/not/executable/hc",
      async () => false,
    ),
  ).rejects.toThrow("hc is not executable");
});

test("discovers explicit CLI path before Pi and Claude installs", async () => {
  const checked: string[] = [];
  const path = await coordinateCliPath(
    {
      COORDINATE_CLI: "/custom/coordinate.ts",
      PI_CODING_AGENT_DIR: "/pi",
      CLAUDE_CONFIG_DIR: "/claude",
    },
    "/home/test",
    async (candidate) => {
      checked.push(candidate);
      return candidate === "/custom/coordinate.ts";
    },
  );
  expect(path).toBe(resolve("/custom/coordinate.ts"));
  expect(checked).toEqual(["/custom/coordinate.ts"]);
});

test("discovers Pi-only install, rejects an invalid override, and reports missing CLI", async () => {
  expect(
    await coordinateCliPath(
      { PI_CODING_AGENT_DIR: "/pi" },
      "/home/test",
      async (path) => path === "/pi/skills/coordinate/scripts/coordinate.ts",
    ),
  ).toBe("/pi/skills/coordinate/scripts/coordinate.ts");
  await expect(
    coordinateCliPath(
      { COORDINATE_CLI: "./missing.ts", PI_CODING_AGENT_DIR: "/pi" },
      "/home/test",
      async (path) => path === "/pi/skills/coordinate/scripts/coordinate.ts",
    ),
  ).rejects.toThrow("COORDINATE_CLI does not exist");
  expect(
    await coordinateCliPath(
      {},
      "/home/test",
      async (path) =>
        path ===
        "/home/test/.local/share/agent-toolkit/git/skills/skills/coordinate/scripts/coordinate.ts",
    ),
  ).toBe(
    "/home/test/.local/share/agent-toolkit/git/skills/skills/coordinate/scripts/coordinate.ts",
  );
  expect(
    await coordinateCliPath(
      { XDG_DATA_HOME: "/data" },
      "/home/test",
      async (path) =>
        path === "/data/agent-toolkit/git/skills/skills/coordinate/scripts/coordinate.ts",
    ),
  ).toBe("/data/agent-toolkit/git/skills/skills/coordinate/scripts/coordinate.ts");
  let failure = "";
  try {
    await coordinateCliPath({}, "/home/test", async () => false);
  } catch (error) {
    failure = String(error);
  }
  expect(failure).toContain("Coordinate CLI not found");
});
