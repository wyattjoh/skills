import { expect, test } from "bun:test";
import { claudeDirDefine, hcDefine } from "./build.ts";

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
