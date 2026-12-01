import { View, div } from "gpui-kit";
import type { AsyncContext, Context, Element } from "gpui-kit";
import { h_flex } from "gpui-base";
import { checking, exec, home } from "herdr";
import type { AttentionSummary } from "../../lib/attention.ts";
import { attentionCommand } from "../panel/model.ts";
import { attentionOutput, coalesceAttentionRead } from "./model.ts";

const REFRESH_MS = 30_000;

const EMPTY_COUNTS = { asks: 0, delegates: 0, queued: 0, unreachable: 0 } as const;
const emptySnapshot = (): AttentionSummary => ({ counts: { ...EMPTY_COUNTS }, domains: [] });

const loadSnapshot = async (): Promise<AttentionSummary> => {
  try {
    const command = attentionCommand(home());
    const result = await coalesceAttentionRead(JSON.stringify(command), () =>
      exec(command.command, command.args),
    );
    return result.code === 0
      ? (attentionOutput(result.stdout) ?? emptySnapshot())
      : emptySnapshot();
  } catch {
    return emptySnapshot();
  }
};

const label = (key: keyof AttentionSummary["counts"]): string =>
  key === "asks"
    ? "asks"
    : key === "delegates"
      ? "done/idle"
      : key === "queued"
        ? "queued"
        : "unreachable";

const renderStatus = (summary: AttentionSummary): Element | undefined => {
  const keys = ["asks", "delegates", "queued", "unreachable"] as const;
  const visible = keys.filter((key) => summary.counts[key] > 0);
  if (visible.length === 0) return undefined;
  const tooltip = summary.domains
    .filter(({ counts }) => keys.some((key) => counts[key] > 0))
    .map(
      ({ domain, counts }) =>
        `${domain}: ${keys
          .filter((key) => counts[key] > 0)
          .map((key) => `${counts[key]} ${label(key)}`)
          .join(", ")}`,
    );
  return h_flex()
    .id("coordinate-status-attention")
    .flex_none()
    .items_center()
    .gap(6)
    .children(
      visible.map((key) =>
        div()
          .id(`attention-${key}`)
          .flex_none()
          .text_size(11)
          .child(`${summary.counts[key]} ${label(key)}`),
      ),
    )
    .tooltip(tooltip.join(" · "));
};

/** Compact fleet-wide attention counts for a Herdr status-row block. */
export default class StatusBlock extends View {
  snapshot: AttentionSummary = emptySnapshot();

  init(_props: unknown, cx: AsyncContext) {
    if (checking()) return;
    this.refresh(cx);
    cx.timer.every(REFRESH_MS, (tick) => this.refresh(tick));
  }

  refresh(cx: Context) {
    cx.spawn(async (task) => {
      this.snapshot = await loadSnapshot();
      task.notify();
    });
  }

  render(): Element {
    return renderStatus(this.snapshot) ?? div().id("coordinate-status-attention-empty");
  }
}
