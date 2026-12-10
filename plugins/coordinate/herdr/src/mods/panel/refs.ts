// What a reference to a record or pull request is: its short id, title, status, tone and the facts
// its hover card shows, and the rewrite that gives a ref in Markdown prose its short title and tint.
// Pure: the chips that draw it live in ref-chips.ts.
import { prose } from "../../lib/store.ts";
import type { Backlog, Finding, Item } from "../../lib/store.ts";
import {
  FINDING_STATUS_TONES,
  PR_STATE_TONES,
  PROMOTED_TONE,
  STARTING_TONE,
  STATUS_TONES,
} from "./look.ts";
import {
  FINDING_KIND_LABELS,
  GROUP_LABELS,
  findingStatusLabel,
  idLinkTarget,
  isWebUrl,
  markdownPlain,
  prRefUrl,
  promotedItemId,
} from "./model.ts";
import type { PrStatus } from "./model.ts";

/** What kind of record or page a reference names. */
export type RefKind = "item" | "finding" | "policy" | "pr" | "link";

/** One reference, as a chip and its hover card show it. */
export type RefInfo = {
  kind: RefKind;
  /** The id or ref as written: `i592`, `other:i3`, `github.com/owner/repo#12`. */
  ref: string;
  /** The short form a chip leads with: the id, or `owner/repo#12` for a PR. */
  short: string;
  /** The full title; empty when none is known. */
  title: string;
  /** The status label, such as Open or Merged. */
  status: string;
  /** A theme role name: the status color. */
  tone: string;
  /** A one-character mark of the kind. */
  glyph: string;
  /** What an in-panel click opens (an id, or `<domain>:<id>`), when the ref is a record. */
  target: string | undefined;
  /** The web page a click opens, when the ref is a PR or link. */
  url: string | undefined;
  /** Whether the document knows the ref; an unknown one is gray with only what is written. */
  known: boolean;
  /** The hover card's label and value rows. */
  facts: [string, string][];
};

/** What a ref is resolved against. */
export type RefSources = {
  domain: string | undefined;
  backlog: Backlog | undefined;
  /** The shown domain's latest PR statuses by lowercased ref. */
  statuses: ReadonlyMap<string, PrStatus>;
  /** Another domain's backlog, when it has been read. */
  other: (domain: string) => Backlog | undefined;
};

/**
 * Shorten a title to at most `max` characters with an ellipsis.
 * @param text The title.
 * @param max The most characters; 0 or less gives an empty string.
 * @returns The one-line short title.
 */
export const shorten = (text: string, max: number): string => {
  if (max <= 0) return "";
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= max ? line : `${line.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
};

const GLYPHS = {
  item: "◆",
  issue: "▲",
  opportunity: "✦",
  policy: "§",
  pr: "⎇",
  link: "↗",
} as const;
const MUTED = "muted";
const ITEM_TOKEN = /^(?:([a-z0-9][a-z0-9._-]*):)?(i[1-9][0-9]*)$/;
const RECORD_TOKEN = /^([fp][1-9][0-9]*)$/;
const PR_REF = /^([^/\s]+)\/([^/\s]+)\/([^/\s#]+)#(\d+)$/;
const FORGE_URL =
  /^https?:\/\/([^/\s]+)\/([^/\s]+)\/([^/\s]+)\/(?:pulls?|issues)\/(\d+)(?:[/?#].*)?$/i;

/**
 * The canonical PR ref of a forge pull or issue URL.
 * @param url A URL.
 * @returns `host/owner/repo#number`, or undefined for any other URL.
 */
export const forgeUrlRef = (url: string): string | undefined => {
  const match = FORGE_URL.exec(url);
  return match === null
    ? undefined
    : `${match[1]!.toLowerCase()}/${match[2]}/${match[3]}#${match[4]}`;
};

const unknownRef = (token: string, kind: RefKind, short: string): RefInfo => ({
  kind,
  ref: token,
  short,
  title: "",
  status: "Not loaded",
  tone: MUTED,
  glyph: GLYPHS[kind === "finding" ? "issue" : kind === "item" ? "item" : kind],
  target: kind === "pr" || kind === "link" ? undefined : token,
  url: undefined,
  known: false,
  facts: [["Ref", token]],
});

const askQuestion = (item: Item): string | undefined => {
  if (item.status === "done" || item.status === "dismissed") return undefined;
  const ask = (item.asks ?? (item.ask === null ? [] : [item.ask]))[0];
  if (ask === undefined) return undefined;
  const text =
    ask.questionMarkdown === undefined ? (ask.question ?? "") : markdownPlain(ask.questionMarkdown);
  return text === "" ? undefined : shorten(text, 200);
};

const itemInfo = (token: string, item: Item): RefInfo => {
  const starting = item.startRequested !== undefined;
  const status = starting ? "Starting" : GROUP_LABELS[item.status];
  const question = askQuestion(item);
  const prs = item.prs ?? [];
  return {
    kind: "item",
    ref: token,
    short: token,
    title: item.title,
    status,
    tone: starting ? STARTING_TONE : STATUS_TONES[item.status],
    glyph: GLYPHS.item,
    target: token,
    url: undefined,
    known: true,
    facts: [
      ["Status", status],
      ...(question === undefined ? [] : [["Asking", question] as [string, string]]),
      ...(prs.length === 0 ? [] : [["Pull requests", prs.join(", ")] as [string, string]]),
      ["Created", item.createdAt.slice(0, 10)],
    ],
  };
};

const findingInfo = (token: string, finding: Finding): RefInfo => {
  const status = findingStatusLabel(finding);
  return {
    kind: "finding",
    ref: token,
    short: token,
    title: finding.title,
    status,
    tone:
      promotedItemId(finding) === undefined ? FINDING_STATUS_TONES[finding.status] : PROMOTED_TONE,
    glyph: GLYPHS[finding.kind],
    target: token,
    url: undefined,
    known: true,
    facts: [
      ["Kind", FINDING_KIND_LABELS[finding.kind]],
      ["Status", status],
      ...(finding.createdAt === undefined
        ? []
        : [["Created", finding.createdAt.slice(0, 10)] as [string, string]]),
    ],
  };
};

const STATE_LABELS = { open: "Open", merged: "Merged", closed: "Closed" } as const;
const CHECK_LABELS = {
  pass: "Passing",
  fail: "Failing",
  pending: "Pending",
  none: "None",
  unknown: "Unknown",
} as const;
const REVIEW_LABELS = {
  approved: "Approved",
  changes_requested: "Changes requested",
  none: "None",
} as const;

const prInfo = (src: RefSources, ref: string, url: string | undefined): RefInfo => {
  const match = PR_REF.exec(ref);
  const short = match === null ? ref : `${match[2]}/${match[3]}#${match[4]}`;
  const status = src.statuses.get(ref.toLowerCase());
  const sub = (src.backlog?.prSubscriptions ?? []).find(
    (entry) => entry.pr.toLowerCase() === ref.toLowerCase(),
  );
  const seen = sub?.baseline.status;
  const draft = status?.state === "open" && status.draft === true;
  const stateLabel =
    status === undefined ? "Unknown" : draft ? "Open (draft)" : STATE_LABELS[status.state];
  const fresh = status !== undefined && isWebUrl(status.url) ? status.url : undefined;
  const page =
    url ??
    fresh ??
    (src.backlog === undefined ? undefined : prRefUrl(src.backlog, ref, src.statuses));
  return {
    kind: "pr",
    ref,
    short,
    title: "",
    status: stateLabel,
    tone: status === undefined || draft ? MUTED : PR_STATE_TONES[status.state],
    glyph: GLYPHS.pr,
    target: undefined,
    url: page,
    known: sub !== undefined || status !== undefined,
    facts: [
      ["Ref", ref],
      ["State", stateLabel],
      ...(draft ? [["Draft", "draft"] as [string, string]] : []),
      ...(seen === undefined
        ? [["Subscription", "Not subscribed"] as [string, string]]
        : [
            ["Checks", CHECK_LABELS[seen.checks] + " (last seen)"] as [string, string],
            ["Review", REVIEW_LABELS[seen.review] + " (last seen)"] as [string, string],
          ]),
      ...(page === undefined ? [] : [["URL", page] as [string, string]]),
    ],
  };
};

/**
 * Resolve the text of a reference to what a chip and its hover card show.
 * @param src The shown domain's backlog, PR statuses and the other domains' backlogs.
 * @param token An item, finding or policy id (an item in another backlog as `<domain>:<id>`), a
 *   `host/owner/repo#n` PR ref, or a web URL.
 * @returns The reference; undefined for text that names none of them.
 */
export const resolveRef = (src: RefSources, token: string): RefInfo | undefined => {
  const item = ITEM_TOKEN.exec(token);
  if (item !== null) {
    const backlog =
      item[1] === undefined || item[1] === src.domain ? src.backlog : src.other(item[1]);
    const found = backlog?.items.find((entry) => entry.id === item[2]);
    return found === undefined ? unknownRef(token, "item", token) : itemInfo(token, found);
  }
  if (RECORD_TOKEN.test(token)) {
    const finding = src.backlog?.findings.find((entry) => entry.id === token);
    if (finding !== undefined) return findingInfo(token, finding);
    const policy = src.backlog?.policies.find((entry) => entry.id === token);
    if (policy === undefined)
      return unknownRef(token, token.startsWith("f") ? "finding" : "policy", token);
    const text = prose(policy.text, policy.markdown);
    const plain = text === null ? "" : text.markdown ? markdownPlain(text.value) : text.value;
    return {
      kind: "policy",
      ref: token,
      short: token,
      title: shorten(plain, 200),
      status: "Policy",
      tone: "accent",
      glyph: GLYPHS.policy,
      target: token,
      url: undefined,
      known: true,
      facts: [["Added", policy.at.slice(0, 10)]],
    };
  }
  if (PR_REF.test(token)) return prInfo(src, token, undefined);
  if (!isWebUrl(token)) return undefined;
  const ref = forgeUrlRef(token);
  if (ref !== undefined) return prInfo(src, ref, token);
  const path = token.replace(/^https?:\/\//i, "").replace(/\/$/, "");
  return {
    ...unknownRef(token, "link", shorten(path, 40)),
    status: "Link",
    url: token,
    facts: [["URL", token]],
  };
};

/** How a ref in Markdown prose reads and is tinted. */
export type ProseStyle = {
  /** A mark before the text: none, a status dot, or the kind's glyph. */
  glyph: "none" | "dot" | "kind";
  /** Whether the id shows before the title. */
  id: boolean;
  /** The most title characters; 0 shows none. */
  max: number;
  /** The status tint behind the text (two hex digits of alpha); undefined paints none. */
  alpha: string | undefined;
};

/** A prose ref's range in the rewritten Markdown, UTF-16 offsets, and its status color. */
export type RefRange = { start: number; end: number; tone: string };

const escapeMarkdown = (text: string): string => text.replace(/[!-/:-@[-`{-~]/g, "\\$&");

/**
 * The link text a ref gets in prose.
 * @param info The ref.
 * @param style The variant's prose style.
 * @returns Markdown link text.
 */
export const proseLabel = (info: RefInfo, style: ProseStyle): string => {
  const mark = style.glyph === "dot" ? "●" : style.glyph === "kind" ? info.glyph : "";
  const title = shorten(info.title, style.max);
  const lead = style.id || title === "" ? info.short : "";
  return escapeMarkdown([mark, lead, title].filter((part) => part !== "").join(" "));
};

const LINK = /\[((?:\\.|[^\]\\])*)\]\(([^)\s]+)\)|(?<![(<[`\w/])(https?:\/\/[^\s<>)\]]+)/g;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/**
 * Give each ref in Markdown prose its short title and a range to tint. An id link takes the
 * variant's link text; a bare or linked forge pull or issue URL takes it too when bare, and is
 * tinted either way. Fenced code, inline code and other text are left as they were.
 * @param markdown The prose, after ids were linked.
 * @param resolve Resolves a ref's text.
 * @param style The variant's prose style.
 * @returns The Markdown to render and the ranges to tint.
 */
export const decorateRefs = (
  markdown: string,
  resolve: (token: string) => RefInfo | undefined,
  style: ProseStyle,
): { markdown: string; ranges: RefRange[] } => {
  if (!markdown.includes("coordinate-panel:") && !/https?:\/\//.test(markdown))
    return { markdown, ranges: [] };
  const ranges: RefRange[] = [];
  let out = "";
  let fence: string | undefined;
  const lines = markdown.split("\n");
  lines.forEach((line, index) => {
    if (index > 0) out += "\n";
    const marker = FENCE.exec(line)?.[1];
    if (fence !== undefined || marker !== undefined) {
      if (fence === undefined) fence = marker;
      else if (marker !== undefined && marker[0] === fence[0] && line.trim() === marker)
        fence = undefined;
      out += line;
      return;
    }
    let last = 0;
    for (const match of line.matchAll(LINK)) {
      const at = match.index!;
      out += line.slice(last, at);
      last = at + match[0].length;
      const bare = match[3];
      const url = bare ?? match[2]!;
      const trail = bare === undefined ? "" : (/[.,;:!?]+$/.exec(bare)?.[0] ?? "");
      const target = idLinkTarget(url);
      const token =
        target ?? (bare === undefined ? url : bare.slice(0, bare.length - trail.length));
      const info =
        target !== undefined || forgeUrlRef(token) !== undefined ? resolve(token) : undefined;
      const inCode = bare !== undefined && line.slice(0, at).split("`").length % 2 === 0;
      if (info === undefined || inCode) {
        out += match[0];
        continue;
      }
      const label = bare === undefined ? match[1]! : undefined;
      const plain = label?.replace(/`/g, "");
      const rewrite = bare !== undefined || plain === target;
      const text = rewrite
        ? `[${proseLabel(info, style)}](${bare === undefined ? url : token})`
        : match[0].slice(0, match[0].length);
      const start = out.length;
      out += text + trail;
      ranges.push({ start, end: start + text.length, tone: info.tone });
    }
    out += line.slice(last);
  });
  return { markdown: out, ranges };
};
