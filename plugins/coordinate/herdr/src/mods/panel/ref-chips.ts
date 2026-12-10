// The reference chip: a soft tinted chip with the kind's glyph, the id and a short truncated title,
// a hover card with the record's detail, and a click that opens it as the link does.
import { div, svg } from "gpui-kit";
import type { Color, Context, Element } from "gpui-kit";
import { HoverCard, h_flex, v_flex } from "gpui-base";
import { CHIP, HERDR_ICONS, TEXT, role, tint } from "@wyattjoh/herdr-ui";
import type { Theme } from "@wyattjoh/herdr-ui";
import { shorten } from "./refs.ts";
import type { ProseStyle, RefInfo } from "./refs.ts";

// The most title characters a chip shows; the rest is the hover card's.
const TITLE_MAX = 22;

/** How a ref reads in Markdown prose: the chip's glyph, id and short title as link text. */
export const PROSE_STYLE: ProseStyle = { glyph: "kind", id: true, max: TITLE_MAX };

/** What a chip needs from the panel's links. */
export type RefLinks = {
  resolve: (token: string) => RefInfo | undefined;
  open: (id: string, cx: Context) => void;
};

const card = (t: Theme, id: string, info: RefInfo): Element => {
  const color = role(t, info.tone);
  const hint =
    info.url === undefined
      ? info.target === undefined
        ? ""
        : "Click to open"
      : "Click to open in the browser";
  return v_flex()
    .id(id)
    .w(320)
    .p(10)
    .gap(6)
    .rounded(7)
    .bg(t.popover)
    .border_1()
    .border_color(t.border)
    .text_color(t.foreground)
    .text_size(TEXT.label)
    .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
    .child(
      h_flex()
        .id(`${id}-head`)
        .gap(6)
        .items_center()
        .child(div().flex_none().text_color(color).child(info.glyph))
        .child(div().flex_none().font_semibold().child(info.short))
        .child(div().flex_1())
        .child(div().flex_none().text_color(color).child(info.status)),
    )
    .when(info.title !== "", (el) =>
      el.child(div().id(`${id}-title`).text_size(TEXT.body).child(info.title)),
    )
    .children(
      info.facts.map(([label, value], index) =>
        h_flex()
          .id(`${id}-fact-${index}`)
          .gap(8)
          .items_start()
          .child(div().w(84).flex_none().text_color(t.muted).child(label))
          .child(div().flex_1().min_w_0().child(value)),
      ),
    )
    .when(hint !== "", (el) => el.child(div().text_color(t.dim).child(hint)));
};

/** What one chip shows and does. */
export type RefChipOptions = {
  id: string;
  /** The ref's text: an id, a `host/owner/repo#n` ref or a URL. */
  token: string;
  /** Replaces the chip's id text (a row badge's `#12`). */
  label?: string;
  /** Opens the ref in place of the default (the link's own open). */
  open?: (cx: Context) => void;
  /** Keeps the press from reaching a clickable row beneath. */
  stop?: boolean;
};

/**
 * A reference as a chip with a hover card.
 * @param t The theme.
 * @param links The panel's links.
 * @param options What it shows and does.
 * @returns The chip, wrapped in its hover card.
 */
export const refChip = (t: Theme, links: RefLinks, options: RefChipOptions): Element => {
  const info = links.resolve(options.token) ?? {
    kind: "link" as const,
    ref: options.token,
    short: options.token,
    title: "",
    status: "Unknown",
    tone: "muted",
    glyph: "↗",
    target: undefined,
    url: undefined,
    known: false,
    facts: [["Ref", options.token]] as [string, string][],
  };
  const color = role(t, info.tone);
  const title = shorten(info.title, TITLE_MAX);
  const openIt =
    options.open ??
    ((cx: Context) => {
      if (info.url !== undefined) cx.open_url(info.url);
      else if (info.target !== undefined) links.open(info.target, cx);
    });
  const clickable =
    options.open !== undefined || info.url !== undefined || info.target !== undefined;
  const chip = h_flex()
    .id(options.id)
    .h(CHIP.height)
    .max_w(280)
    .min_w_0()
    .flex_shrink(1)
    .px(6)
    .gap(4)
    .items_center()
    .rounded(4)
    .text_size(CHIP.textSize)
    .text_color(t.foreground)
    .accessibility_label(`${info.ref} ${info.title}`.trim())
    .bg(tint(color, "26") as Color)
    .when(clickable, (el) =>
      el
        .cursor_pointer()
        .hover((s) => s.bg(tint(color, "40") as Color))
        .on_click((_event, cx) => {
          if (options.stop === true) cx.stop_propagation();
          openIt(cx);
        }),
    )
    .when(options.stop === true, (el) =>
      el.on_mouse_down("left", (_event, cx) => cx.stop_propagation()),
    )
    .child(
      info.kind === "pr"
        ? svg(HERDR_ICONS.gitBranch).size(CHIP.iconSize).flex_none().text_color(color)
        : div().flex_none().text_color(color).child(info.glyph),
    )
    .child(
      div()
        .flex_none()
        .child(options.label ?? info.short),
    )
    .when(title !== "", (el) => el.child(div().min_w_0().truncate().child(title)));
  return HoverCard.new(`${options.id}-hover`)
    .id(`${options.id}-hover`)
    .open_delay(350)
    .close_delay(200)
    .trigger(chip)
    .content(card(t, `${options.id}-card`, info));
};
