import { afterAll } from "bun:test";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// `bun test --parallel` sets FORCE_COLOR=1 in its workers when the parent has a
// TTY. Tests that spawn a CLI with `...process.env` would pass it along, and the
// child's console.error would wrap stderr in ANSI codes, breaking exact-string
// assertions only when run interactively. Children should see a plain pipe.
delete process.env.FORCE_COLOR;

// Every fixture this run makes goes under a private TMPDIR, so a dir a test forgets (or a spawned
// helper writes after cleanup) is removed with it instead of piling up in the host's TMPDIR, where
// tens of thousands of leaked coordinate fixtures once kept fseventsd above 100% CPU. Children see
// it too when spawned with `env: process.env`. With --parallel each test file gets its own.
const runTmp = realpathSync(mkdtempSync(join(tmpdir(), "skills-test-")));
process.env.TMPDIR = runTmp;
const removeRunTmp = () => rmSync(runTmp, { recursive: true, force: true });
process.once("exit", removeRunTmp);

// Fixture helpers (coordinate's `tempDir`) register the dirs they make here; they are removed
// once the run (or, with --parallel, the file) ends.
const fixtureDirs: string[] = [];
(globalThis as Record<symbol, unknown>)[Symbol.for("skills.test.tempDirs")] = fixtureDirs;

// The regression check: after registered fixtures are removed, no coordinate fixture may remain.
afterAll(() => {
  for (const dir of fixtureDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  const leaked = readdirSync(runTmp)
    .filter((name) => name.startsWith("coordinate-"))
    .toSorted();
  removeRunTmp();
  if (leaked.length > 0)
    throw new Error(`tests left coordinate fixture dirs in TMPDIR: ${leaked.join(", ")}`);
});
