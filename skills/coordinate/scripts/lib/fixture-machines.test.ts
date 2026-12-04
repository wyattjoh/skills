import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// strix is a real fleet machine: on strix, `canonicalMachine` maps the name to this core, so a test
// using it as a fake remote fails there. Only the strix suite, gated by COORDINATE_REMOTE, may name it.
const SCRIPTS = join(import.meta.dir, "..");
const STRIX_SUITE = new Set([
  "strix.test.ts",
  "lib/strix-fixture.test.ts",
  "lib/fixture-machines.test.ts",
]);
const HELPERS = ["lib/fixture.ts", "lib/state-store-conformance.ts"];

describe("test fixture machine names", () => {
  it("name no real fleet machine as a fake remote", () => {
    const files = [...new Bun.Glob("**/*.test.ts").scanSync(SCRIPTS), ...HELPERS]
      .filter((path) => !STRIX_SUITE.has(path))
      .filter((path) => /\bstrix\b/.test(readFileSync(join(SCRIPTS, path), "utf8")))
      .toSorted();
    expect(files).toEqual([]);
  });
});
