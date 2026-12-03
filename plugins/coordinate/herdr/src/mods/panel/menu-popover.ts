// A dropdown menu as a controlled Popover, shared by the panel's and the policy dialog's menus.
import { Popover } from "gpui-base";
import type { Anchor, Context, Element } from "gpui-kit";

export type MenuPopoverOptions = {
  /** The Popover's name, also set as its element id. */
  id: string;
  /** The menu's corner pinned to the trigger. */
  anchor: Anchor;
  open: boolean;
  /** Called when the Popover asks to open (a press on the trigger) or close (a click outside). */
  onOpenChange: (open: boolean, cx: Context) => void;
  /**
   * What shows while the menu is closed. It has no click handler of its own: the Popover owns the
   * press, and a toggle on the click as well opened the menu and then closed it on release.
   */
  trigger: Element;
  /** Builds the menu, only while it is open. */
  menu: () => Element;
  /** The menu's height cap; past it the menu scrolls inside the Popover, never the page under it. */
  maxHeight?: number;
};

/**
 * A menu floating above the page in its own layer, so it shifts nothing and scrolls on its own.
 * The caller owns the open state and writes it back from `onOpenChange`.
 * @param options The menu's id, anchor, open state, trigger and content.
 * @returns The Popover element.
 */
export const menuPopover = ({
  id,
  anchor,
  open,
  onOpenChange,
  trigger,
  menu,
  maxHeight,
}: MenuPopoverOptions): Element =>
  Popover.new(id)
    .id(id)
    .anchor(anchor)
    .open(open)
    .on_open_change(onOpenChange)
    .trigger(trigger)
    .when(open, (el) =>
      el.content(maxHeight === undefined ? menu() : menu().max_h(maxHeight).overflow_y_scrollbar()),
    );
