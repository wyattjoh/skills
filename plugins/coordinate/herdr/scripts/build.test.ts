import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeDirDefine, finishBuild, hcDefine } from "./build.ts";

test("verification removes its successful stage without touching a sibling stage", async () => {
  const parent = await mkdtemp(join(tmpdir(), "coordinate-build-test-"));
  const successful = join(parent, "stage-success");
  const existing = join(parent, "stage-existing");
  await mkdir(successful);
  await mkdir(existing);

  expect(await finishBuild(successful, true)).toBe(successful);
  await expect(stat(successful)).rejects.toThrow();
  expect((await stat(existing)).isDirectory()).toBe(true);
  await rm(parent, { recursive: true });
});

test("standalone build keeps its successful stage", async () => {
  const parent = await mkdtemp(join(tmpdir(), "coordinate-build-test-"));
  const stage = join(parent, "stage-standalone");
  await mkdir(stage);

  expect(await finishBuild(stage, false)).toBe(stage);
  expect((await stat(stage)).isDirectory()).toBe(true);
  await rm(parent, { recursive: true });
});

test("bakes the hc the build finds, and nothing when it finds none", () => {
  expect(hcDefine(() => "/Users/test/.local/bin/hc")).toEqual([
    "--define",
    'COORDINATE_HC="/Users/test/.local/bin/hc"',
  ]);
  expect(hcDefine(() => null)).toEqual([]);
});

test("bakes the build's CLAUDE_CONFIG_DIR without a trailing slash, and nothing when unset", () => {
  expect(claudeDirDefine({ CLAUDE_CONFIG_DIR: "/Users/test/.config/claude/" })).toEqual([
    "--define",
    'COORDINATE_CLAUDE_DIR="/Users/test/.config/claude"',
  ]);
  expect(claudeDirDefine({ CLAUDE_CONFIG_DIR: "" })).toEqual([]);
  expect(claudeDirDefine({})).toEqual([]);
});
