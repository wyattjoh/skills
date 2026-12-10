import { expect, test } from "bun:test";
import { decorateRefs, forgeUrlRef, proseLabel, resolveRef, shorten } from "./refs.ts";
import type { ProseStyle, RefInfo } from "./refs.ts";

const style: ProseStyle = { glyph: "dot", id: true, max: 12, alpha: "26" };
const info = (short: string, title: string, tone = "ansi2"): RefInfo => ({
  kind: "item",
  ref: short,
  short,
  title,
  status: "Open",
  tone,
  glyph: "◆",
  target: short,
  url: undefined,
  known: true,
  facts: [],
});

test("shorten keeps a short title and ends a long one with an ellipsis", () => {
  expect([
    shorten("Link PRs to it", 20),
    shorten("Link PRs to items", 10),
    shorten("x", 0),
  ]).toEqual(["Link PRs to it", "Link PRs…", ""]);
});

test("proseLabel leads with the mark and id, and escapes Markdown in the title", () => {
  expect(proseLabel(info("i1", "Fix [x]"), style)).toBe("● i1 Fix \\[x\\]");
  expect(proseLabel(info("i1", "Fix it"), { ...style, id: false })).toBe("● Fix it");
  expect(proseLabel(info("i1", ""), { ...style, id: false })).toBe("● i1");
});

test("forgeUrlRef names the PR a pull or issue URL points at", () => {
  expect([
    forgeUrlRef("https://GitHub.com/a/b/pull/7?x=1"),
    forgeUrlRef("https://git.example/a/b/pulls/8"),
    forgeUrlRef("https://example.com/docs"),
  ]).toEqual(["github.com/a/b#7", "git.example/a/b#8", undefined]);
});

const resolveFirst = (token: string) => (token === "i1" ? info("i1", "First item") : undefined);
const resolveForge = (token: string) =>
  forgeUrlRef(token) === undefined ? undefined : { ...info("a/b#7", ""), tone: "ansi5" };

test("decorateRefs rewrites an id link and ranges it, leaving fenced code alone", () => {
  const source = "See [i1](coordinate-panel:i1) now\n```\n[i1](coordinate-panel:i1)\n```";
  const result = decorateRefs(source, resolveFirst, style);
  const link = "[● i1 First item](coordinate-panel:i1)";
  expect(result.markdown).toBe(`See ${link} now\n\`\`\`\n[i1](coordinate-panel:i1)\n\`\`\``);
  expect(result.ranges.map((r) => [result.markdown.slice(r.start, r.end), r.tone])).toEqual([
    [link, "ansi2"],
  ]);
});

test("decorateRefs turns a bare forge URL into a tinted link and leaves other URLs", () => {
  const result = decorateRefs(
    "Fixed in https://github.com/a/b/pull/7. See https://example.com/x",
    resolveForge,
    style,
  );
  expect(result.markdown).toBe(
    "Fixed in [● a\\/b\\#7](https://github.com/a/b/pull/7). See https://example.com/x",
  );
  expect(result.ranges.map((r) => r.tone)).toEqual(["ansi5"]);
});

test("resolveRef reads an item, a finding and a pull request from the sources", () => {
  const sources = {
    domain: "alpha",
    backlog: undefined,
    statuses: new Map([
      ["github.com/a/b#7", { state: "merged" as const, url: "https://x.test/7" }],
    ]),
    other: () => undefined,
  };
  const pr = resolveRef(sources, "github.com/a/b#7")!;
  expect([pr.short, pr.status, pr.tone, pr.url]).toEqual([
    "a/b#7",
    "Merged",
    "ansi5",
    "https://x.test/7",
  ]);
  expect(resolveRef(sources, "i9")!.known).toBe(false);
  expect(resolveRef(sources, "hello")).toBe(undefined);
});
