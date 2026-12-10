// The reference chip: a status-colored pill with a short truncated title, a hover card with the
// record's detail, and a click that opens it as the link does. Ten looks, picked live in the
// toolbar until the user chooses one.
import { div, svg } from "gpui-kit";
import type { Color, Context, Element } from "gpui-kit";
import { HoverCard, h_flex, v_flex } from "gpui-base";
import {
  CHIP,
  HERDR_ICONS,
  TEXT,
  colorDot,
  menuPanel,
  menuPopover,
  menuRow,
  button,
  role,
  tint,
} from "@wyattjoh/herdr-ui";
import type { Theme } from "@wyattjoh/herdr-ui";
import { shorten } from "./refs.ts";
import type { ProseStyle, RefInfo } from "./refs.ts";

/** One chip look: its shape, fill, lead mark, id and title, and how a ref reads in prose. */
export type ChipVariant = {
  name: string;
  shape: "pill" | "soft" | "square";
  fill: "tint" | "solid" | "outline" | "plain" | "underline";
  lead: "dot" | "bar" | "glyph" | "none";
  /** Whether the id shows, and whether it is bold. */
  id: "show" | "bold" | "hide";
  /** The most title characters; 0 shows none. */
  max: number;
  prose: ProseStyle;
};

const prose = (
  glyph: ProseStyle["glyph"],
  id: boolean,
  max: number,
  alpha: string | undefined,
): ProseStyle => ({ glyph, id, max, alpha });

/** The ten looks, numbered 1 to 10 in the picker. */
export const CHIP_VARIANTS: readonly ChipVariant[] = [
  {
    name: "Tinted pill, dot",
    shape: "pill",
    fill: "tint",
    lead: "dot",
    id: "bold",
    max: 24,
    prose: prose("dot", true, 24, "26"),
  },
  {
    name: "Solid pill",
    shape: "pill",
    fill: "solid",
    lead: "none",
    id: "bold",
    max: 18,
    prose: prose("none", true, 18, "80"),
  },
  {
    name: "Outlined square, bar",
    shape: "square",
    fill: "outline",
    lead: "bar",
    id: "show",
    max: 22,
    prose: prose("none", true, 22, "1a"),
  },
  {
    name: "Bar and text",
    shape: "square",
    fill: "plain",
    lead: "bar",
    id: "show",
    max: 30,
    prose: prose("none", true, 30, undefined),
  },
  {
    name: "Kind glyph, tinted",
    shape: "soft",
    fill: "tint",
    lead: "glyph",
    id: "show",
    max: 22,
    prose: prose("kind", true, 22, "26"),
  },
  {
    name: "Title only",
    shape: "pill",
    fill: "tint",
    lead: "dot",
    id: "hide",
    max: 36,
    prose: prose("dot", false, 36, "26"),
  },
  {
    name: "Id only, solid",
    shape: "pill",
    fill: "solid",
    lead: "none",
    id: "bold",
    max: 0,
    prose: prose("none", true, 0, "66"),
  },
  {
    name: "Outlined pill, dot",
    shape: "pill",
    fill: "outline",
    lead: "dot",
    id: "show",
    max: 16,
    prose: prose("dot", true, 16, undefined),
  },
  {
    name: "Underlined",
    shape: "square",
    fill: "underline",
    lead: "none",
    id: "show",
    max: 28,
    prose: prose("none", true, 28, "40"),
  },
  {
    name: "Long tinted, glyph",
    shape: "soft",
    fill: "tint",
    lead: "glyph",
    id: "bold",
    max: 40,
    prose: prose("kind", true, 40, "1a"),
  },
];

/**
 * A variant by its number.
 * @param number 1 to 10; anything else gives the first.
 * @returns The variant.
 */
export const variantOf = (number: number): ChipVariant =>
  CHIP_VARIANTS[number - 1] ?? CHIP_VARIANTS[0]!;

/** What a chip needs from the panel's links. */
export type RefLinks = {
  variant: number;
  resolve: (token: string) => RefInfo | undefined;
  open: (id: string, cx: Context) => void;
};

const RADIUS = { pill: 9, soft: 4, square: 1 } as const;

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
  /** Replaces the chip's lead text (a row badge's `#12`). */
  label?: string;
  /** Opens the ref in place of the default (the link's own open). */
  open?: (cx: Context) => void;
  /** Keeps the press from reaching a clickable row beneath. */
  stop?: boolean;
};

/**
 * A reference as a chip with a hover card.
 * @param t The theme.
 * @param links The panel's links and the chosen variant.
 * @param options What it shows and does.
 * @returns The chip, wrapped in its hover card.
 */
export const refChip = (t: Theme, links: RefLinks, options: RefChipOptions): Element => {
  const v = variantOf(links.variant);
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
  const solid = v.fill === "solid";
  const onFill = solid ? (t.background as Color) : t.foreground;
  const lead = options.label ?? info.short;
  const title = shorten(info.title, v.max);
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
    .px(v.fill === "plain" ? 2 : 6)
    .gap(4)
    .items_center()
    .rounded(RADIUS[v.shape])
    .text_size(CHIP.textSize)
    .text_color(onFill)
    .accessibility_label(`${info.ref} ${info.title}`.trim())
    .when(v.fill === "tint", (el) => el.bg(tint(color, "26") as Color))
    .when(solid, (el) => el.bg(color))
    .when(v.fill === "outline", (el) => el.border(1).border_color(color))
    .when(v.fill === "underline", (el) => el.border_b(2).border_color(color))
    .when(clickable, (el) =>
      el
        .cursor_pointer()
        .hover((s) => s.bg(tint(color, solid ? "ff" : "40") as Color))
        .on_click((_event, cx) => {
          if (options.stop === true) cx.stop_propagation();
          openIt(cx);
        }),
    )
    .when(options.stop === true, (el) =>
      el.on_mouse_down("left", (_event, cx) => cx.stop_propagation()),
    )
    .when(v.lead === "dot", (el) => el.child(colorDot(color, 6)))
    .when(v.lead === "bar", (el) => el.child(div().w(3).h(12).flex_none().rounded(1).bg(color)))
    .when(v.lead === "glyph", (el) =>
      el.child(
        info.kind === "pr"
          ? svg(HERDR_ICONS.gitBranch)
              .size(CHIP.iconSize)
              .flex_none()
              .text_color(solid ? onFill : color)
          : div()
              .flex_none()
              .text_color(solid ? onFill : color)
              .child(info.glyph),
      ),
    )
    .when(v.id !== "hide" || title === "", (el) =>
      el.child(
        div()
          .flex_none()
          .when(v.id === "bold", (id) => id.font_semibold())
          .child(lead),
      ),
    )
    .when(title !== "", (el) =>
      el.child(
        div()
          .min_w_0()
          .truncate()
          .text_color(solid ? onFill : v.fill === "plain" ? t.muted : onFill)
          .child(title),
      ),
    );
  return HoverCard.new(`${options.id}-hover`)
    .id(`${options.id}-hover`)
    .open_delay(350)
    .close_delay(200)
    .trigger(chip)
    .content(card(t, `${options.id}-card`, info));
};

/** What the toolbar picker reads and does. */
export type ChipPickerModel = {
  variant: number;
  open: boolean;
  setOpen: (open: boolean, cx: Context) => void;
  choose: (variant: number, cx: Context) => void;
};

/**
 * The temporary chip-style picker: a button naming the chosen look that opens a menu of all ten.
 * @param t The theme.
 * @param picker The choice and what changes it.
 * @returns The picker.
 */
export const chipPicker = (t: Theme, picker: ChipPickerModel): Element =>
  menuPopover({
    id: "chip-style-menu",
    anchor: "bottom_right",
    open: picker.open,
    onOpenChange: (next, cx) => picker.setOpen(next, cx),
    trigger: button(t, {
      id: "chip-style-open",
      label: `Chips ${picker.variant}`,
      icon: HERDR_ICONS.chevronDown,
      tooltip: "Reference chip style",
    })
      .role("button")
      .cursor_pointer(),
    menu: () =>
      menuPanel(t, 220)
        .id("chip-style-options")
        .role("menu")
        .accessibility_label("Chip style")
        .children(
          CHIP_VARIANTS.map((variant, index) =>
            menuRow(t, {
              id: `chip-style-${index + 1}`,
              label: `${index + 1}. ${variant.name}`,
              checked: picker.variant === index + 1,
              onClick: (cx) => picker.choose(index + 1, cx),
            })
              .role("menu_item")
              .set_position(index + 1, CHIP_VARIANTS.length),
          ),
        ),
  });
