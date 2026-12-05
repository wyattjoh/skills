import { afterAll, describe, it as test, expect } from "vitest";
import { it } from "@effect/vitest";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { Effect } from "effect";
import { join } from "node:path";
import { runCli } from "./lib/cli-testing.ts";
import { generateHtml, Preview, run } from "./render.ts";
import { Stdin } from "./validate.ts";

const RENDER = join(import.meta.dirname, "render.ts");

// Validation registers happy-dom's browser globals process-wide; see validate.test.ts.
afterAll(async () => {
  if (GlobalRegistrator.isRegistered) {
    await GlobalRegistrator.unregister();
  }
});

/** Runs the renderer with `code` on stdin, recording saved pages and opened paths. */
const render = (args: string[], code: string) => {
  const saved: string[] = [];
  const opened: string[] = [];
  const preview = {
    save: (html: string) =>
      Effect.sync(() => (saved.push(html), `/fake/page-${saved.length}.html`)),
    open: (path: string) => Effect.sync(() => void opened.push(path)),
  };
  return runCli(
    run(args).pipe(
      Effect.provideService(Stdin, Effect.succeed(code)),
      Effect.provideService(Preview, preview),
    ),
  ).pipe(Effect.map((result) => ({ ...result, saved, opened })));
};

describe("generateHtml", () => {
  test("produces valid HTML structure", () => {
    const html = generateHtml("flowchart TD\n  A --> B");

    expect(html).toContain("<!DOCTYPE html>");
    expect(html).toContain('id="diagram-container"');
    expect(html).toContain("mermaid.esm.min.mjs");
  });

  test("includes svg-pan-zoom library", () => {
    const html = generateHtml("flowchart TD\n  A --> B");

    expect(html).toContain("svg-pan-zoom@3.6.1");
    expect(html).toContain("svgPanZoom(");
  });

  test("uses mermaid.render instead of startOnLoad", () => {
    const html = generateHtml("flowchart TD\n  A --> B");

    expect(html).toContain("startOnLoad: false");
    expect(html).toContain('mermaid.render("mermaid-svg"');
  });

  test("embeds mermaid code in output", () => {
    const code = "sequenceDiagram\n  Alice->>Bob: Hello";
    const html = generateHtml(code);

    expect(html).toContain("sequenceDiagram");
    expect(html).toContain("Alice");
    expect(html).toContain("Bob");
  });

  test("escapes backticks for template literal embedding", () => {
    const code = "A[`code block`] --> B";
    const html = generateHtml(code);

    expect(html).toContain("\\`code block\\`");
  });

  test("escapes template literal interpolation", () => {
    const code = 'A["${dangerous}"] --> B';
    const html = generateHtml(code);

    expect(html).toContain("\\${dangerous}");
  });

  test("respects theme option", () => {
    const html = generateHtml("graph LR\n  A --> B", { theme: "dark" });

    expect(html).toContain('theme: "dark"');
    expect(html).toContain("background: #1a1a2e");
    expect(html).toContain("color: #e0e0e0");
  });

  test("uses default theme when none specified", () => {
    const html = generateHtml("graph LR\n  A --> B");

    expect(html).toContain('theme: "default"');
    expect(html).toContain("background: #ffffff");
  });
});

describe("render CLI", () => {
  it.effect("saves the page, prints its path and opens it", () =>
    Effect.gen(function* () {
      const result = yield* render(["--theme", "dark"], "flowchart TD\n  A --> B\n");

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("/fake/page-1.html\n");
      expect(result.stderr).toBe("");
      expect(result.saved).toEqual([generateHtml("flowchart TD\n  A --> B", { theme: "dark" })]);
      expect(result.opened).toEqual(["/fake/page-1.html"]);
    }),
  );

  it.effect("does not open the page with --no-open", () =>
    Effect.gen(function* () {
      const result = yield* render(["--no-open"], "flowchart TD\n  A --> B");

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("/fake/page-1.html\n");
      expect(result.opened).toEqual([]);
    }),
  );

  it.effect("prints the validation report and exits 1 for invalid source", () =>
    Effect.gen(function* () {
      const result = yield* render([], "flowchart TD\n  A -->");

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.saved).toEqual([]);
      const report = JSON.parse(result.stderr);
      expect(report.valid).toBe(false);
      expect(
        report.errors.map(({ path, line }: { path: string; line: number }) => ({ path, line })),
      ).toEqual([{ path: "<stdin>", line: 3 }]);
    }),
  );

  it.effect("exits 1 when stdin is empty", () =>
    Effect.gen(function* () {
      const result = yield* render([], "  \n");

      expect(result).toEqual({
        exitCode: 1,
        stdout: "",
        stderr: "Error: no mermaid code provided on stdin\n",
        saved: [],
        opened: [],
      });
    }),
  );

  test("the entry point rejects an unknown theme", () => {
    const child = Bun.spawnSync([process.execPath, RENDER, "--theme", "neon"], {
      env: process.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });

    expect(child.exitCode).toBe(1);
    expect(child.stdout.toString()).toBe("");
    expect(child.stderr.toString()).toBe(
      'Invalid theme "neon". Valid themes: default, dark, forest, neutral\n',
    );
  });
});
