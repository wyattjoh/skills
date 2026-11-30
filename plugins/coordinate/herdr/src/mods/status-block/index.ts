import { View, div } from "gpui-kit";
import type { AsyncContext, Context, Element } from "gpui-kit";
import { h_flex } from "gpui-base";
import { checking, exec, home, terminals } from "herdr";
import { attentionSummary } from "../../lib/attention.ts";
import type { DomainAttention } from "../../lib/attention.ts";
import {
  attentionForDomain,
  backlogListCommand,
  backlogListOutput,
  joinDelegates,
  outboxShowCommand,
  queueOutput,
  queueShowCommand,
  readDocument,
} from "../panel/model.ts";
import type { QueuedEntry } from "../panel/model.ts";
import { unreachableOutput } from "./model.ts";

const REFRESH_MS = 30_000;

type Snapshot = { domains: DomainAttention[]; unreachable: number };

const emptySnapshot = (): Snapshot => ({ domains: [], unreachable: 0 });

const unreachableFor = async (domain: string): Promise<string[]> => {
  try {
    const command = outboxShowCommand(home(), domain);
    const result = await exec(command.command, command.args);
    return result.code === 0 ? unreachableOutput(result.stdout, domain) : [];
  } catch {
    return [];
  }
};

const queueFor = async (domain: string): Promise<QueuedEntry[]> => {
  try {
    const command = queueShowCommand(home(), domain);
    const result = await exec(command.command, command.args);
    return result.code === 0 ? (queueOutput(result.stdout, domain) ?? []) : [];
  } catch {
    return [];
  }
};

const loadSnapshot = async (): Promise<Snapshot> => {
  const command = backlogListCommand(home(), undefined);
  const listed = await exec(command.command, command.args);
  if (listed.code !== 0) return emptySnapshot();
  const rows = backlogListOutput(listed.stdout);
  if (rows === undefined) return emptySnapshot();
  const live = terminals();
  const domains: DomainAttention[] = [];
  const machines = new Set<string>();
  for (const row of rows) {
    const unreachable = await unreachableFor(row.domain);
    for (const machine of unreachable) machines.add(machine);
    if (row.text === null || row.unreadable !== null) continue;
    const document = readDocument(row.text);
    if (document.kind !== "loaded") continue;
    const queued = await queueFor(row.domain);
    const delegates = joinDelegates(document.backlog, live, new Map(row.ended), row.domain);
    domains.push(attentionForDomain(row.domain, document.backlog, queued, delegates, unreachable));
  }
  return { domains, unreachable: machines.size };
};

const label = (key: keyof DomainAttention["counts"]): string =>
  key === "asks"
    ? "asks"
    : key === "delegates"
      ? "done/idle"
      : key === "queued"
        ? "queued"
        : "unreachable";

const renderStatus = (snapshot: Snapshot): Element | undefined => {
  const summary = attentionSummary(snapshot.domains, snapshot.unreachable);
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
  snapshot: Snapshot = emptySnapshot();

  init(_props: unknown, cx: AsyncContext) {
    if (checking()) return;
    this.refresh(cx);
    cx.timer.every(REFRESH_MS, (tick) => this.refresh(tick));
  }

  refresh(cx: Context) {
    cx.spawn(async (task) => {
      try {
        this.snapshot = await loadSnapshot();
      } catch {
        this.snapshot = emptySnapshot();
      }
      task.notify();
    });
  }

  render(): Element {
    return renderStatus(this.snapshot) ?? div().id("coordinate-status-attention-empty");
  }
}
