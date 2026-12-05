import { describe, expect, it } from "@effect/vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Effect, Layer } from "effect";
import { BuildIoError, buildCli, WalkthroughIo } from "./build.ts";
import { runCli } from "./cli-testing.ts";

const BUILD = resolve(import.meta.dirname, "build.ts");
const TEMPLATE = resolve(import.meta.dirname, "../assets/template.html");
const TEMPLATE_HTML = readFileSync(TEMPLATE, "utf8");
const DIR = "/walkthrough";
const DEF = `${DIR}/wt.json`;
const PAGE = `${DIR}/wt.html`;

interface IoOptions {
  /** `git diff` output per file path, or a failure with its stderr. */
  readonly diffs?: Record<string, string | { readonly stderr: string }>;
  readonly writeFails?: string;
}

/** A WalkthroughIo over an in-memory filesystem holding the real template. */
const fakeIo = (files: Record<string, string>, options: IoOptions = {}) => {
  const fs = new Map<string, string>([[TEMPLATE, TEMPLATE_HTML], ...Object.entries(files)]);
  const opened: string[] = [];
  const layer = Layer.succeed(WalkthroughIo, {
    exists: (path) => Effect.sync(() => fs.has(path)),
    readText: (path) =>
      Effect.suspend(() => {
        const text = fs.get(path);
        return text === undefined
          ? Effect.fail(new BuildIoError({ message: `ENOENT: ${path}` }))
          : Effect.succeed(text);
      }),
    writeText: (path, text) =>
      Effect.suspend(() => {
        if (options.writeFails)
          return Effect.fail(new BuildIoError({ message: options.writeFails }));
        fs.set(path, text);
        return Effect.void;
      }),
    gitDiff: (path) =>
      Effect.sync(() => {
        const diff = options.diffs?.[path] ?? "";
        return typeof diff === "string"
          ? { status: 0, stdout: diff, stderr: "" }
          : { status: 128, stdout: "", stderr: diff.stderr };
      }),
    open: (path) => Effect.sync(() => void opened.push(path)),
  });
  return { fs, opened, layer };
};

/** Builds a definition over the given sources in-process, returning output and the page. */
const build = (
  def: unknown,
  src: Record<string, string>,
  args: string[] = [],
  options: IoOptions = {},
) =>
  Effect.gen(function* () {
    const files = Object.fromEntries(
      Object.entries(src).map(([name, body]) => [`${DIR}/${name}`, body]),
    );
    const io = fakeIo({ ...files, [DEF]: JSON.stringify(def) }, options);
    const result = yield* runCli(buildCli([DEF, ...args])).pipe(Effect.provide(io.layer));
    return { ...result, html: io.fs.get(PAGE) ?? "", opened: io.opened };
  });

const SRC = `package main

// Greet says hello.
func Greet(name string) string {
\tif name == "" {
\t\treturn "hello, stranger"
\t}
\treturn "hello, " + name
}`;

const baseDef = {
  title: "T",
  files: [{ path: "greet.go" }],
  beats: [{ id: "a", from: 1, to: 9, title: "All of it", body: "<p>x</p>" }],
};

const red = (msg: string) => `\x1b[31merror\x1b[0m  ${msg}\n`;

describe("build CLI", () => {
  // -------------------------------------------------------------- rendering

  it.effect("reports the build and writes the page beside the definition", () =>
    Effect.gen(function* () {
      const r = yield* build(baseDef, { "greet.go": SRC });
      expect({ code: r.code, stdout: r.stdout, stderr: r.stderr }).toEqual({
        code: 0,
        stdout: [
          `\x1b[36mwalkthrough\x1b[0m ${DEF}`,
          "  beats            1 across 1 file(s)",
          "  chapters         0",
          "  rows rendered    9/9, all matching source",
          "  in scope         9 line(s) (whole file)",
          "  coverage         every in-scope non-blank line has a beat",
          `\x1b[32mpage\x1b[0m   ${PAGE}`,
          "",
        ].join("\n"),
        stderr: "",
      });
      expect(r.opened).toEqual([]);
    }),
  );

  it.effect("every rendered row round-trips back to its source line", () =>
    Effect.gen(function* () {
      const r = yield* build(baseDef, { "greet.go": SRC });
      const lines = SRC.split("\n");
      const re =
        /<span class="row" data-f="0" data-n="(\d+)"><span class="ln">\d+<\/span><span class="lc">([\s\S]*?)<\/span><\/span>/g;
      const rows = [...r.html.matchAll(re)].map((m) => {
        const got = m[2].replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
        return got === " " ? "" : got;
      });
      expect(rows).toEqual(lines);
    }),
  );

  it.effect("REGRESSION: no newline characters inside <pre>, which render as blank lines", () =>
    Effect.gen(function* () {
      // Rows are display:block; a newline between them inside <pre> is preserved
      // whitespace and produces a phantom blank line under every line of code.
      const r = yield* build(baseDef, { "greet.go": SRC });
      const blocks = [...r.html.matchAll(/<pre><code>([\s\S]*?)<\/code><\/pre>/g)];
      expect(blocks.map((b) => b[1].includes("\n"))).toEqual([false]);
    }),
  );

  it.effect("blank source lines survive as blank rows", () =>
    Effect.gen(function* () {
      const r = yield* build(baseDef, { "greet.go": SRC });
      // line 2 of SRC is empty
      expect(r.html).toContain('data-n="2"><span class="ln">2</span><span class="lc"> </span>');
    }),
  );

  it.effect("HTML metacharacters in source are escaped, not interpreted", () =>
    Effect.gen(function* () {
      const src = "if (a < b && c > d) { /* <script>alert(1)</script> */ }";
      const r = yield* build(
        {
          ...baseDef,
          files: [{ path: "x.ts" }],
          beats: [{ id: "a", from: 1, to: 1, title: "t", body: "<p>x</p>" }],
        },
        { "x.ts": src },
      );
      expect(r.code).toBe(0);
      expect(r.html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
      expect(r.html.includes("<script>alert(1)</script>")).toBe(false);
    }),
  );

  it.effect("no placeholder survives into the output", () =>
    Effect.gen(function* () {
      const r = yield* build(baseDef, { "greet.go": SRC });
      expect(r.html.match(/\{\{[A-Z]+\}\}/g)).toBeNull();
    }),
  );

  it.effect("--out names the page and --open hands it to the opener", () =>
    Effect.gen(function* () {
      const r = yield* build(baseDef, { "greet.go": SRC }, ["--out", "page.html", "--open"]);
      expect(r.code).toBe(0);
      expect(r.stdout.endsWith(`\x1b[32mpage\x1b[0m   ${DIR}/page.html\n`)).toBe(true);
      expect(r.opened).toEqual([`${DIR}/page.html`]);
    }),
  );

  // -------------------------------------------------------------- scope

  it.effect("scope: explicit ranges mean only those lines owe an explanation", () =>
    Effect.gen(function* () {
      const r = yield* build(
        {
          ...baseDef,
          files: [{ path: "greet.go", scope: { ranges: [[5, 7]] }, foldContextAfter: 2 }],
          beats: [{ id: "g", from: 5, to: 7, title: "guard", body: "<p>x</p>" }],
        },
        { "greet.go": SRC },
      );
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("  in scope         3 line(s)\n");
      expect(r.stdout).toContain("every in-scope non-blank line has a beat");
      // the whole file is still rendered as context
      expect(r.stdout).toContain("rows rendered    9/9");
    }),
  );

  it.effect("scope: a git diff scopes to the changed lines", () =>
    Effect.gen(function* () {
      const r = yield* build(
        {
          ...baseDef,
          files: [{ path: "greet.go", scope: { diff: "main...HEAD" } }],
          beats: [{ id: "g", from: 5, to: 7, title: "guard", body: "<p>x</p>" }],
        },
        { "greet.go": SRC },
        [],
        { diffs: { [`${DIR}/greet.go`]: "@@ -4,0 +5,3 @@\n+a\n+b\n+c\n" } },
      );
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("  in scope         3 line(s)\n");
    }),
  );

  it.effect("scope: a diff with no changed lines warns and scopes the whole file", () =>
    Effect.gen(function* () {
      const r = yield* build(
        { ...baseDef, files: [{ path: "greet.go", scope: { diff: "HEAD~1" } }] },
        { "greet.go": SRC },
      );
      expect(r.code).toBe(0);
      expect(r.stderr).toBe(
        '\x1b[33mwarn\x1b[0m   no changed lines for greet.go against "HEAD~1" \u{2014} scoping to the whole file\n',
      );
      expect(r.stdout).toContain("  in scope         9 line(s) (whole file)\n");
    }),
  );

  it.effect("scope: a failed git diff is a hard error carrying git's stderr", () =>
    Effect.gen(function* () {
      const r = yield* build(
        { ...baseDef, files: [{ path: "greet.go", scope: { diff: "nope" } }] },
        { "greet.go": SRC },
        [],
        { diffs: { [`${DIR}/greet.go`]: { stderr: "fatal: bad revision 'nope'\n" } } },
      );
      expect(r).toEqual({
        code: 1,
        stdout: "",
        stderr: red(
          `git diff failed for ${DIR}/greet.go against "nope":\nfatal: bad revision 'nope'`,
        ),
        html: "",
        opened: [],
      });
    }),
  );

  it.effect("scope: long runs of unexplained context collapse into a fold", () =>
    Effect.gen(function* () {
      const long = Array.from({ length: 40 }, (_, i) => `// line ${i + 1}`).join("\n");
      const r = yield* build(
        {
          ...baseDef,
          files: [{ path: "big.go", scope: { ranges: [[20, 21]] }, foldContextAfter: 5 }],
          beats: [{ id: "e", from: 20, to: 21, title: "edit", body: "<p>x</p>" }],
        },
        { "big.go": long },
      );
      expect(r.code).toBe(0);
      expect(
        [...r.html.matchAll(/<span class="fold">(\d+) unchanged lines<\/span>/g)].map((m) => m[1]),
      ).toEqual(["19", "19"]);
      expect(r.stdout).toContain("rows rendered    40/40");
    }),
  );

  it.effect("scope: a line a beat explains is never folded away", () =>
    Effect.gen(function* () {
      const long = Array.from({ length: 40 }, (_, i) => `// line ${i + 1}`).join("\n");
      const r = yield* build(
        {
          ...baseDef,
          files: [{ path: "big.go", scope: { ranges: [[20, 20]] }, foldContextAfter: 3 }],
          beats: [
            { id: "e", from: 20, to: 20, title: "edit", body: "<p>x</p>" },
            { id: "ctx", from: 35, to: 35, title: "out-of-scope but explained", body: "<p>x</p>" },
          ],
        },
        { "big.go": long },
      );
      expect(r.code).toBe(0);
      const foldedBodies = [
        ...r.html.matchAll(/<div class="folded" hidden>([\s\S]*?)<\/div>/g),
      ].map((m) => m[1]);
      expect(foldedBodies.filter((body) => body.includes('data-n="35"'))).toEqual([]);
    }),
  );

  // -------------------------------------------------------------- validation

  it.effect("--require-full-coverage fails on an in-scope gap", () =>
    Effect.gen(function* () {
      const r = yield* build(
        { ...baseDef, beats: [{ id: "a", from: 1, to: 4, title: "part", body: "<p>x</p>" }] },
        { "greet.go": SRC },
        ["--require-full-coverage"],
      );
      expect(r.code).toBe(1);
      expect(r.stderr).toBe(
        red(
          "5 in-scope non-blank line(s) have no beat: greet.go:5, greet.go:6, greet.go:7, greet.go:8, greet.go:9",
        ),
      );
      expect(r.html).toBe("");
    }),
  );

  it.effect("without the flag, an in-scope gap is a warning and the page still builds", () =>
    Effect.gen(function* () {
      const r = yield* build(
        { ...baseDef, beats: [{ id: "a", from: 1, to: 4, title: "part", body: "<p>x</p>" }] },
        { "greet.go": SRC },
      );
      expect(r.code).toBe(0);
      expect(r.stderr).toBe(
        "\x1b[33m  uncovered\x1b[0m      5 in-scope non-blank line(s) have no beat: greet.go:5, greet.go:6, greet.go:7, greet.go:8, greet.go:9\n",
      );
    }),
  );

  it.effect("overlapping beats warn but do not fail", () =>
    Effect.gen(function* () {
      const r = yield* build(
        {
          ...baseDef,
          beats: [
            { id: "a", from: 1, to: 5, title: "t", body: "<p>x</p>" },
            { id: "b", from: 4, to: 9, title: "t", body: "<p>x</p>" },
          ],
        },
        { "greet.go": SRC },
      );
      expect(r.code).toBe(0);
      expect(r.stderr).toBe(
        "\x1b[33m  overlapping\x1b[0m    2 line(s) claimed by more than one beat (first beat wins for click-through): greet.go:4, greet.go:5\n",
      );
    }),
  );

  it.effect.each([
    [
      "a beat range past the end of the file",
      { ...baseDef, beats: [{ id: "a", from: 1, to: 999, title: "t", body: "<p>x</p>" }] },
      'beat "a" range 1-999 is out of bounds for greet.go (9 lines)',
    ],
    [
      "a beat naming a missing file index",
      { ...baseDef, beats: [{ id: "a", file: 3, from: 1, to: 1, title: "t", body: "<p>x</p>" }] },
      'beat "a" (#0) names file index 3, but only 1 file(s) are defined',
    ],
    [
      "a missing source file",
      { ...baseDef, files: [{ path: "nope.go" }] },
      `source file not found: ${DIR}/nope.go\n         (paths are resolved relative to ${DIR})`,
    ],
    ["a definition with no files", { ...baseDef, files: [] }, "walkthrough has no `files`"],
    ["a definition with no beats", { ...baseDef, beats: [] }, "walkthrough has no `beats`"],
  ] as const)("%s is a hard error", ([, def, message]) =>
    Effect.gen(function* () {
      const r = yield* build(def, { "greet.go": SRC });
      expect({ code: r.code, stdout: r.stdout, stderr: r.stderr }).toEqual({
        code: 1,
        stdout: "",
        stderr: red(message),
      });
    }),
  );

  it.effect("names a missing definition file", () =>
    Effect.gen(function* () {
      const io = fakeIo({});
      const r = yield* runCli(buildCli(["/missing.json"])).pipe(Effect.provide(io.layer));
      expect(r).toEqual({
        code: 1,
        stdout: "",
        stderr: red("walkthrough file not found: /missing.json"),
      });
    }),
  );

  it.effect("rejects a definition that is not JSON", () =>
    Effect.gen(function* () {
      const io = fakeIo({ [DEF]: "{ nope" });
      const r = yield* runCli(buildCli([DEF])).pipe(Effect.provide(io.layer));
      expect(r.code).toBe(1);
      expect(r.stderr.startsWith(red("walkthrough file is not valid JSON: ").trimEnd())).toBe(true);
    }),
  );

  it.effect("prints usage without a definition", () =>
    Effect.gen(function* () {
      const io = fakeIo({});
      const r = yield* runCli(buildCli([])).pipe(Effect.provide(io.layer));
      expect(r).toEqual({
        code: 1,
        stdout: "",
        stderr: red(
          "usage: bun build.ts <walkthrough.json> [--out page.html] [--open] [--require-full-coverage]",
        ),
      });
    }),
  );

  it.effect("reports a page that cannot be written", () =>
    Effect.gen(function* () {
      const r = yield* build(baseDef, { "greet.go": SRC }, [], { writeFails: "EACCES: wt.html" });
      expect(r.code).toBe(1);
      expect(r.stderr).toBe(red("failed to write page: EACCES: wt.html"));
    }),
  );
});

describe("build entry point", () => {
  it("builds a page from a definition on disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "cw-"));
    try {
      writeFileSync(join(dir, "greet.go"), SRC);
      writeFileSync(join(dir, "wt.json"), JSON.stringify(baseDef));
      const r = spawnSync("bun", [BUILD, join(dir, "wt.json")], {
        encoding: "utf8",
        env: process.env,
      });
      expect(r.status).toBe(0);
      expect(r.stderr).toBe("");
      expect(r.stdout).toContain("  rows rendered    9/9, all matching source\n");
      expect(readFileSync(join(dir, "wt.html"), "utf8")).toContain('<span class="ln">9</span>');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------- theme

/**
 * Contrast is asserted against the template itself, so editing a token cannot
 * silently drop a pair below AA. Catppuccin aims for a comfortable middle
 * contrast, not automatic compliance - these pairs were chosen by measurement.
 */
function paletteFromTemplate() {
  const tpl = readFileSync(TEMPLATE, "utf8");
  const ctp: Record<string, string> = {};
  for (const m of tpl.matchAll(/--ctp-([a-z0-9]+):\s*(#[0-9a-f]{6})/gi)) ctp[m[1]] = m[2];
  const ui: Record<string, string> = {};
  for (const m of tpl.matchAll(/--(ui|syn)-([a-z-]+):\s*var\(--ctp-([a-z0-9]+)\)/gi)) {
    ui[`${m[1]}-${m[2]}`] = ctp[m[3]];
  }
  return { ctp, ui };
}

const luminance = (hex: string) => {
  const c = [1, 3, 5]
    .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].toSorted((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

it("the template's palette layers are both present and fully wired", () => {
  const { ctp, ui } = paletteFromTemplate();
  expect(Object.keys(ctp).length).toBeGreaterThanOrEqual(26); // all Mocha labels
  for (const key of ["ui-text", "ui-action", "ui-danger", "syn-keyword", "syn-comment"]) {
    expect(ui[key]).toMatch(/^#[0-9a-f]{6}$/i);
  }
});

it("every text pair used by the page clears WCAG AA", () => {
  const { ctp, ui } = paletteFromTemplate();
  const pairs: [string, string, string, number][] = [
    ["body text", ui["ui-text"], ctp.base, 4.5],
    ["secondary prose", ui["ui-text-secondary"], ctp.base, 4.5],
    ["muted prose and notes", ui["ui-text-muted"], ctp.base, 4.5],
    ["faint chips and footer", ui["ui-text-faint"], ctp.base, 4.5],
    ["links and active state", ui["ui-action"], ctp.base, 4.5],
    ["panel body text", ui["ui-text-muted"], ctp.mantle, 4.5],
    ["panel labels", ui["ui-text-faint"], ctp.mantle, 4.5],
    ["code comments", ui["syn-comment"], ctp.crust, 4.5],
    ["code keywords", ui["syn-keyword"], ctp.crust, 4.5],
    ["code types", ui["syn-type"], ctp.crust, 4.5],
    ["code functions", ui["syn-func"], ctp.crust, 4.5],
    ["code strings", ui["syn-string"], ctp.crust, 4.5],
    ["code identifiers", ui["syn-ident"], ctp.crust, 4.5],
    ["code numbers", ui["syn-number"], ctp.crust, 4.5],
    ["code punctuation", ui["syn-punct"], ctp.crust, 4.5],
    ["line numbers", ctp.overlay1, ctp.crust, 4.5],
    ["info badge", ui["ui-info"], ctp.base, 4.5],
    ["caution badge", ui["ui-caution"], ctp.base, 4.5],
    ["danger badge", ui["ui-danger"], ctp.base, 4.5],
    ["accent badge", ui["ui-quiet-accent"], ctp.base, 4.5],
    ["success badge", ui["ui-success"], ctp.base, 4.5],
    ["inline code", ctp.lavender, ctp.surface0, 4.5],
    ["focus ring", ui["ui-focus"], ctp.base, 3.0],
  ];
  const failures: string[] = [];
  for (const [name, fg, bg, target] of pairs) {
    const ratio = contrast(fg, bg);
    if (ratio < target)
      failures.push(`${name}: ${ratio.toFixed(2)}:1 < ${target}:1 (${fg} on ${bg})`);
  }
  expect(failures).toEqual([]);
});

// ---------------------------------------------------------------- hover linking

it("the active spotlight outranks the hover preview", () => {
  // .row.hov and .row.on have identical specificity, so source order decides
  // which wins on a row that is both hovered and active. Active must win.
  const tpl = readFileSync(TEMPLATE, "utf8");
  const hov = tpl.indexOf(".row.hov,");
  const on = tpl.indexOf(".row.on,");
  expect(hov).toBeGreaterThan(-1);
  expect(on).toBeGreaterThan(-1);
  expect(hov).toBeLessThan(on);

  const hovLn = tpl.indexOf(".row.hov .ln");
  const onLn = tpl.indexOf(".row.on .ln");
  expect(hovLn).toBeGreaterThan(-1);
  expect(hovLn).toBeLessThan(onLn);

  const beatHov = tpl.indexOf(".beat.hov::before");
  const beatOn = tpl.indexOf(".beat.on::before");
  expect(beatHov).toBeGreaterThan(-1);
  expect(beatHov).toBeLessThan(beatOn);
});

it("hover preview uses the focus token, not the action token", () => {
  // Mauve means "you are here". If hover were also mauve, pointing at a block
  // would be indistinguishable from having scrolled to it.
  const tpl = readFileSync(TEMPLATE, "utf8");
  const hovRule = /\.row\.hov,[^}]+\}/.exec(tpl)?.[0] ?? "";
  expect(hovRule).toContain("--ui-focus");
  expect(hovRule.includes("--ui-action")).toBe(false);
});

it("hover linking is pointer-gated so it cannot stick on touch", () => {
  const tpl = readFileSync(TEMPLATE, "utf8");
  expect(tpl).toContain('matchMedia("(hover: hover)")');
  // and the handler must clear state when the pointer leaves the pane
  expect(tpl).toContain('scroller.addEventListener("mouseleave"');
});

it("the beat rail is absolutely positioned so lighting it cannot shift text", () => {
  const tpl = readFileSync(TEMPLATE, "utf8");
  const rail = /\.beat::before\{[^}]+\}/.exec(tpl)?.[0] ?? "";
  expect(rail).toContain("position:absolute");
  expect(rail).toContain("background:transparent");
});

it("hover states clear WCAG AA where they carry text", () => {
  const { ctp, ui } = paletteFromTemplate();
  // hovered line numbers switch to the focus colour against the code pane
  expect(contrast(ui["ui-focus"], ctp.crust)).toBeGreaterThanOrEqual(4.5);
  // hovered beat range chip sits on the page canvas
  expect(contrast(ui["ui-focus"], ctp.base)).toBeGreaterThanOrEqual(4.5);
});

it("mauve is reserved for UI state and never used as a syntax colour", () => {
  // The spotlight, links, and active nav are mauve. If a syntax token were also
  // mauve, "you are here" would stop reading unambiguously inside the code pane.
  const { ctp, ui } = paletteFromTemplate();
  expect(ui["ui-action"]).toBe(ctp.mauve);
  const mauveSyntax = Object.entries(ui).filter(
    ([k, v]) => k.startsWith("syn-") && v === ctp.mauve,
  );
  expect(mauveSyntax).toEqual([]);
});
