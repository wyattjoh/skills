import type { Prose } from "../../lib/store.ts";
import { inlineMarkdown, linkProse, markdownPlain } from "./model.ts";

const TEXT_CACHE_LIMIT = 256;
const PROSE_CACHE_LIMIT = 256;
const ID_SCOPE_CACHE_LIMIT = 32;

/**
 * Memoizes a text transformation with a bounded least-recently-used cache.
 * @param transform The text transformation.
 * @returns The memoized transformation.
 */
export const memoizeText = (transform: (text: string) => string) => {
  const cache = new Map<string, string>();
  return (text: string): string => {
    const hit = cache.get(text);
    if (hit !== undefined) {
      cache.delete(text);
      cache.set(text, hit);
      return hit;
    }
    const result = transform(text);
    cache.set(text, result);
    if (cache.size > TEXT_CACHE_LIMIT) cache.delete(cache.keys().next().value!);
    return result;
  };
};

const inlineMarkdownMemo = memoizeText(inlineMarkdown);
const markdownPlainMemo = memoizeText(markdownPlain);

const proseByKnownIds = new Map<string, Map<string, Prose>>();

const idScopeKey = (known: ReadonlySet<string>): string => JSON.stringify([...known]);

/**
 * Links prose using a bounded cache scoped to the known ids' content.
 * @param value The source prose and whether it is Markdown.
 * @param known The ids available to link in the current document.
 * @returns Prose with matching ids linked.
 */
export const memoizedLinkProse = (value: Prose, known: ReadonlySet<string>): Prose => {
  const scope = idScopeKey(known);
  let cache = proseByKnownIds.get(scope);
  if (cache === undefined) {
    cache = new Map();
    proseByKnownIds.set(scope, cache);
  } else {
    proseByKnownIds.delete(scope);
    proseByKnownIds.set(scope, cache);
  }
  if (proseByKnownIds.size > ID_SCOPE_CACHE_LIMIT)
    proseByKnownIds.delete(proseByKnownIds.keys().next().value!);
  const key = `${value.markdown ? "m" : "t"}\0${value.value}`;
  const hit = cache.get(key);
  if (hit !== undefined) {
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const result = linkProse(value, known);
  cache.set(key, result);
  if (cache.size > PROSE_CACHE_LIMIT) cache.delete(cache.keys().next().value!);
  return result;
};

/**
 * Links Markdown source using the same bounded, known-id-scoped cache.
 * @param markdown Markdown source.
 * @param known The ids available to link in the current document.
 * @returns Linked Markdown, or undefined when no id matched.
 */
export const memoizedLinkMarkdown = (
  markdown: string,
  known: ReadonlySet<string>,
): string | undefined => {
  const linked = memoizedLinkProse({ markdown: true, value: markdown }, known);
  return linked.value === markdown ? undefined : linked.value;
};

/**
 * Returns cached inline Markdown normalization.
 * @param markdown The Markdown source.
 * @returns Single-line Markdown source.
 */
export const memoizedInlineMarkdown = (markdown: string): string => inlineMarkdownMemo(markdown);

/**
 * Returns cached plain-text Markdown normalization.
 * @param markdown The Markdown source.
 * @returns Plain text suitable for a compact caption.
 */
export const memoizedMarkdownPlain = (markdown: string): string => markdownPlainMemo(markdown);
