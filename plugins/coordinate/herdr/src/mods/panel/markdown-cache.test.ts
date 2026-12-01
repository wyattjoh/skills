import { expect, test } from "bun:test";
import {
  memoizedInlineMarkdown,
  memoizedLinkMarkdown,
  memoizedLinkProse,
  memoizedMarkdownPlain,
} from "./markdown-cache.ts";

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

test("bounded text cache accepts more entries than its capacity and retains recent results", () => {
  for (let index = 0; index < 400; index += 1)
    expect(memoizedMarkdownPlain(`**value ${index}**`)).toBe(`value ${index}`);
  expect(memoizedMarkdownPlain("**value 399**")).toBe("value 399");
});
