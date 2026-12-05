import { defineConfig } from "vitest/config";

// Run as `bun --bun vitest run` (see package.json), so every forked worker is a bun process and
// Bun APIs (bun:sqlite, Bun.spawn, Bun.file) work in tests. plugins/coordinate/herdr keeps its own
// bun:test suite (renderer preload), and plugins/*/tests/** run under `claude plugin test`.
export default defineConfig({
  // One tsconfig for every file: plugins/to-code's own extends a file Claude Code writes on load,
  // which a fresh checkout lacks.
  tsconfig: "./tsconfig.json",
  test: {
    include: [
      "{skills,scripts,tests}/**/*.{test,spec}.ts",
      "plugins/*/{hooks,fleet,pi,demo}/**/*.spec.ts",
    ],
    exclude: [
      "**/node_modules/**",
      "skills/*/references/**",
      "plugins/*/tests/**",
      "plugins/coordinate/**",
    ],
    // forks over threads: a test that leaks a child holding the worker's stdio makes the run hang
    // (caught by an outer timeout) instead of silently orphaning the child.
    pool: "forks",
    maxWorkers: 8,
    // TEMPORARY (Spec #9): raised from 15s with the spawn timeout scale in test-setup.ts until the
    // coordinate CLI tests run in-process; AGENT-456 restores 15s after measuring.
    testTimeout: 120_000,
    hookTimeout: 120_000,
    globalSetup: ["./test-global-setup.ts"],
    setupFiles: ["./test-setup.ts"],
  },
});
