import { afterAll, beforeAll, expect, it } from "@effect/vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Effect, Result } from "effect";
import {
  buildPage,
  BuildIoError,
  Opener,
  resolveGrid,
  run,
  scriptJson,
  TopologyError,
  type Topology,
} from "./build.ts";
import { runCli } from "./lib/cli-testing.ts";

const BUILD = resolve(import.meta.dirname, "build.ts");
const TEMPLATE = readFileSync(resolve(import.meta.dirname, "../assets/template.html"), "utf8");
const EXAMPLE = resolve(import.meta.dirname, "testdata/homelab.topology.json");

const base = {
  title: "T",
  roles: { app: { label: "App", color: "#2563eb" } },
  nodes: [
    { id: "a", role: "app", column: 0, title: "A" },
    { id: "b", role: "app", column: 1, title: "B" },
  ],
  edges: [{ id: "e1", from: "a", to: "b", label: "a → b" }],
};

const render = (raw: unknown) => Effect.result(buildPage(raw, TEMPLATE));

/** Pulls the injected topology back out of a rendered page. */
const injected = (html: string): Topology & { nodes: { id: string; row: number }[] } => {
  const m = /const TOPO = (.*);\n/.exec(html);
  if (!m) throw new Error("no TOPO literal in page");
  return JSON.parse(m[1]);
};

const problemsOf = (raw: unknown) =>
  Effect.gen(function* () {
    const r = yield* render(raw);
    if (Result.isSuccess(r)) throw new Error("expected a TopologyError");
    return r.failure instanceof TopologyError ? r.failure.problems : [];
  });

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "topo-"));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- rendering

it.effect("the worked example builds with no warnings", () =>
  Effect.gen(function* () {
    const r = yield* render(JSON.parse(readFileSync(EXAMPLE, "utf8")));
    if (Result.isFailure(r)) throw new Error(String(r.failure));
    expect(r.success.warnings).toEqual([]);
    expect(injected(r.success.html).nodes.length).toBe(9);
  }),
);

it.effect("page title strips HTML from the title and escapes it", () =>
  Effect.gen(function* () {
    const r = yield* render({ ...base, title: "<b>net</b> & co" });
    if (Result.isFailure(r)) throw new Error(String(r.failure));
    expect(r.success.html).toContain("<title>net &amp; co</title>");
  }),
);

it.effect("pageTitle overrides the derived title", () =>
  Effect.gen(function* () {
    const r = yield* render({ ...base, pageTitle: "Custom" });
    if (Result.isFailure(r)) throw new Error(String(r.failure));
    expect(r.success.html).toContain("<title>Custom</title>");
  }),
);

it.effect("a label containing </script> cannot close the script element", () =>
  Effect.gen(function* () {
    const label = "</script><script>alert(1)</script>";
    const r = yield* render({ ...base, edges: [{ ...base.edges[0], label }] });
    if (Result.isFailure(r)) throw new Error(String(r.failure));
    expect(r.success.html.split("</script>").length).toBe(2);
    expect(injected(r.success.html).edges[0].label).toBe(label);
  }),
);

it("scriptJson escapes line and paragraph separators", () => {
  expect(scriptJson("a\u2028b\u2029c")).toBe('"a\\u2028b\\u2029c"');
});

it.effect("an isolated node and an empty details section are warnings", () =>
  Effect.gen(function* () {
    const r = yield* render({
      ...base,
      nodes: [
        ...base.nodes,
        { id: "c", role: "app", column: 2, title: "C", details: [{ heading: "Risks" }] },
      ],
    });
    if (Result.isFailure(r)) throw new Error(String(r.failure));
    expect(r.success.warnings).toEqual([
      'node "c" has no edges',
      'node "c" details "Risks" has neither html nor items',
    ]);
  }),
);

// ---------------------------------------------------------------- grid

it("nodes without a row fill the lowest free cell in their column, in file order", () => {
  const { nodes, problems } = resolveGrid([
    { id: "x", role: "app", column: 0, title: "X" },
    { id: "y", role: "app", column: 0, row: 0, title: "Y" },
    { id: "z", role: "app", column: 0, title: "Z" },
    { id: "w", role: "app", column: 1, title: "W" },
  ]);
  expect(problems).toEqual([]);
  expect(nodes.map((n) => [n.id, n.row])).toEqual([
    ["x", 1],
    ["y", 0],
    ["z", 2],
    ["w", 0],
  ]);
});

it.effect("two nodes claiming one cell is a failure", () =>
  Effect.gen(function* () {
    expect(
      yield* problemsOf({
        ...base,
        nodes: [
          { id: "a", role: "app", column: 0, row: 2, title: "A" },
          { id: "b", role: "app", column: 0, row: 2, title: "B" },
        ],
      }),
    ).toEqual(['nodes "a" and "b" both claim column 0, row 2']);
  }),
);

// ---------------------------------------------------------------- integrity

it.effect("every referential problem is reported at once", () =>
  Effect.gen(function* () {
    expect(
      yield* problemsOf({
        ...base,
        nodes: [...base.nodes, { id: "a", role: "db", column: 2, title: "A again" }],
        edges: [
          { id: "e1", from: "a", to: "ghost", label: "x" },
          { id: "e1", from: "b", to: "b", label: "loop" },
        ],
        groups: [{ id: "g", label: "G", members: ["a", "nope", "a"], color: "#000" }],
      }),
    ).toEqual([
      'duplicate node id "a"',
      'duplicate edge id "e1"',
      'node "a" has unknown role "db" (roles: app)',
      'edge "e1" to unknown node "ghost" (nodes: a, b)',
      'edge "e1" is a self-loop on "b"',
      'group "g" member unknown node "nope" (nodes: a, b)',
      'group "g" lists "a" twice',
    ]);
  }),
);

it.effect("schema errors name the offending path", () =>
  Effect.gen(function* () {
    const problems = yield* problemsOf({ ...base, edges: [{ ...base.edges[0], state: "maybe" }] });
    expect(problems).toEqual([
      'Expected "allow" | "risk" | "partial" | "block"',
      '  at ["edges"][0]["state"]',
    ]);
  }),
);

// ---------------------------------------------------------------- cli

const cli = (args: string[]) =>
  Bun.spawnSync(["bun", BUILD, ...args], { env: process.env, stdout: "pipe", stderr: "pipe" });

it("the CLI entry point writes next to the input by default", () => {
  const input = join(dir, "net.topology.json");
  writeFileSync(input, JSON.stringify(base));
  const r = cli([input]);
  expect(r.exitCode).toBe(0);
  expect(r.stdout.toString()).toBe(`\x1b[32mpage\x1b[0m   ${join(dir, "net.topology.html")}\n`);
  expect(injected(readFileSync(join(dir, "net.topology.html"), "utf8")).title).toBe("T");
});

/** Records the pages the CLI asks to open instead of launching a viewer. */
const fakeOpener = () => {
  const opened: string[] = [];
  const open = (path: string) => Effect.sync(() => void opened.push(path));
  return { opened, open };
};

it.effect("the CLI honours --out, warns, and opens the page with --open", () =>
  Effect.gen(function* () {
    const input = join(dir, "warn.json");
    const out = join(dir, "warn-page.html");
    writeFileSync(
      input,
      JSON.stringify({
        ...base,
        nodes: [...base.nodes, { id: "c", role: "app", column: 2, title: "C" }],
      }),
    );
    const opener = fakeOpener();
    const r = yield* runCli(
      run([input, "--out", out, "--open"]).pipe(Effect.provideService(Opener, opener.open)),
    );
    expect(r).toEqual({
      exitCode: 0,
      stdout: `\x1b[32mpage\x1b[0m   ${out}\n`,
      stderr: '\x1b[33mwarn\x1b[0m   node "c" has no edges\n',
    });
    expect(opener.opened).toEqual([out]);
    expect(injected(readFileSync(out, "utf8")).nodes.length).toBe(3);
  }),
);

const failingOpener = () => Effect.fail(new BuildIoError({ message: "xdg-open exited 3" }));

it.effect("the CLI exits 1 when the page cannot be opened", () =>
  Effect.gen(function* () {
    const input = join(dir, "open.json");
    writeFileSync(input, JSON.stringify(base));
    const r = yield* runCli(
      run([input, "--open"]).pipe(Effect.provideService(Opener, failingOpener)),
    );
    expect(r).toEqual({
      exitCode: 1,
      stdout: `\x1b[32mpage\x1b[0m   ${join(dir, "open.html")}\n`,
      stderr: "\x1b[31merror\x1b[0m  xdg-open exited 3\n",
    });
  }),
);

it.effect("the CLI exits 1 listing problems", () =>
  Effect.gen(function* () {
    const input = join(dir, "bad.json");
    writeFileSync(
      input,
      JSON.stringify({ ...base, edges: [{ id: "e", from: "a", to: "zz", label: "x" }] }),
    );
    const r = yield* runCli(run([input, "--out", join(dir, "bad.html")]));
    expect(r).toEqual({
      exitCode: 1,
      stdout: "",
      stderr:
        '\x1b[31merror\x1b[0m  topology file has 1 problem(s):\n  - edge "e" to unknown node "zz" (nodes: a, b)\n',
    });
  }),
);

it.effect("the CLI exits 1 when the input cannot be read", () =>
  Effect.gen(function* () {
    const input = join(dir, "missing.json");
    const r = yield* runCli(run([input]));
    expect(r).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: `\x1b[31merror\x1b[0m  cannot read ${input}: ENOENT: no such file or directory, open '${input}'\n`,
    });
  }),
);

it.effect.each([[[]], [["page.json", "--out"]]])("the CLI prints usage for %j", ([args]) =>
  Effect.gen(function* () {
    expect(yield* runCli(run(args))).toEqual({
      exitCode: 1,
      stdout: "",
      stderr:
        "\x1b[31merror\x1b[0m  usage: bun build.ts <topology.json> [--out page.html] [--open]\n",
    });
  }),
);
