import { expect, test } from "bun:test";
import {
  memoizedInlineMarkdown,
  memoizedLinkMarkdown,
  memoizedLinkProse,
  memoizedMarkdownPlain,
  memoizeText,
} from "./markdown-cache.ts";

const proseForIndex = (index: number) => ({ markdown: true, value: `i987654 entry ${index}` });
const knownIdScope = (index: number) => new Set(["i987654", `i${900000 + index}`]);

test("memoized prose linking respects source text and Markdown mode", () => {
  const known = new Set(["i42"]);
  expect(memoizedLinkProse({ markdown: false, value: "i42" }, known)).toEqual({
    markdown: true,
    value: "[i42](coordinate-panel:i42)",
  });
  expect(memoizedLinkProse({ markdown: true, value: "i42" }, known)).toEqual({
    markdown: true,
    value: "[i42](coordinate-panel:i42)",
  });
  expect(memoizedLinkProse({ markdown: true, value: "i43" }, known)).toEqual({
    markdown: true,
    value: "i43",
  });
});

test("memoized linking reuses equivalent freshly-created id sets and invalidates on content changes", () => {
  const firstDocument = new Set(["i42"]);
  const equivalentDocument = new Set(["i42"]);
  const secondDocument = new Set(["i43"]);
  const first = memoizedLinkProse({ markdown: true, value: "i42 i43" }, firstDocument);
  expect(memoizedLinkProse({ markdown: true, value: "i42 i43" }, equivalentDocument)).toBe(first);
  expect(memoizedLinkMarkdown("i42 i43", firstDocument)).toBe("[i42](coordinate-panel:i42) i43");
  expect(memoizedLinkMarkdown("i42 i43", secondDocument)).toBe("i42 [i43](coordinate-panel:i43)");
  const updatedDocument = new Set(["i42", "i43"]);
  expect(memoizedLinkMarkdown("i42 i43", updatedDocument)).toBe(
    "[i42](coordinate-panel:i42) [i43](coordinate-panel:i43)",
  );
});

test("memoized inline and caption transformations preserve model output", () => {
  expect(memoizedInlineMarkdown("# Heading\nnext")).toBe("\\# Heading next");
  expect(memoizedInlineMarkdown("# Heading\nnext")).toBe("\\# Heading next");
  expect(memoizedMarkdownPlain("Use `json` **now**, [docs](https://x.test)")).toBe(
    "Use json now, docs",
  );
  expect(memoizedMarkdownPlain("Use `json` **now**, [docs](https://x.test)")).toBe(
    "Use json now, docs",
  );
});

test("prose cache evicts the least recently used entry at its capacity", () => {
  const known = new Set(["i987654"]);
  const oldest = memoizedLinkProse(proseForIndex(0), known);
  const retained = memoizedLinkProse(proseForIndex(1), known);
  for (let index = 2; index < 256; index += 1) memoizedLinkProse(proseForIndex(index), known);
  expect(memoizedLinkProse(proseForIndex(1), known)).toBe(retained);
  memoizedLinkProse(proseForIndex(256), known);
  expect(memoizedLinkProse(proseForIndex(1), known)).toBe(retained);
  expect(Object.is(memoizedLinkProse(proseForIndex(0), known), oldest)).toBe(false);
});

test("known-id scope cache evicts the least recently used scope", () => {
  const value = { markdown: true, value: "i987654 scope" };
  const oldest = memoizedLinkProse(value, knownIdScope(0));
  const retained = memoizedLinkProse(value, knownIdScope(1));
  for (let index = 2; index < 32; index += 1) memoizedLinkProse(value, knownIdScope(index));
  expect(memoizedLinkProse(value, knownIdScope(1))).toBe(retained);
  memoizedLinkProse(value, knownIdScope(32));
  expect(memoizedLinkProse(value, knownIdScope(1))).toBe(retained);
  expect(Object.is(memoizedLinkProse(value, knownIdScope(0)), oldest)).toBe(false);
});

test("text memoizer evicts the least recently used entry at its capacity", () => {
  const calls: string[] = [];
  const memoized = memoizeText((value) => {
    calls.push(value);
    return value.toUpperCase();
  });
  for (let index = 0; index < 256; index += 1) memoized(`value-${index}`);
  expect(calls).toHaveLength(256);
  expect(memoized("value-0")).toBe("VALUE-0");
  expect(calls).toHaveLength(256);
  memoized("value-256");
  expect(calls).toHaveLength(257);
  expect(memoized("value-0")).toBe("VALUE-0");
  expect(calls).toHaveLength(257);
  expect(memoized("value-1")).toBe("VALUE-1");
  expect(calls).toHaveLength(258);
  expect(calls.at(-1)).toBe("value-1");
});

test("bounded text cache accepts more entries than its capacity and retains recent results", () => {
  for (let index = 0; index < 400; index += 1)
    expect(memoizedMarkdownPlain(`**value ${index}**`)).toBe(`value ${index}`);
  expect(memoizedMarkdownPlain("**value 399**")).toBe("value 399");
});
