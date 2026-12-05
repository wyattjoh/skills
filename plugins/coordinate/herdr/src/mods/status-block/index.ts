import { View, div } from "gpui-kit";
import type { AsyncContext, Context, Element } from "gpui-kit";
import { h_flex } from "gpui-base";
import { checking, exec, home, readTextFile, terminals, watchFolder } from "herdr";
import type { AttentionSummary } from "../../lib/attention.ts";
import { summarizeFleetAttention } from "../../lib/attention.ts";
import { attentionInputsFromFiles, readCoordinateFileDomains } from "../../lib/coordinate-files.ts";
import { attentionCommand, configPath, stateBackendOf, stateDirOf } from "../panel/model.ts";
import { attentionOutput, coalesceAttentionRead } from "./model.ts";

const REFRESH_MS = 30_000;
const FILE_FALLBACK_MS = 5 * 60_000;
const STATE_FOLDERS = ["backlogs", "capacity", "watch"] as const;

const EMPTY_COUNTS = { asks: 0, delegates: 0, queued: 0, unreachable: 0 } as const;
const emptySnapshot = (): AttentionSummary => ({ counts: { ...EMPTY_COUNTS }, domains: [] });

const loadSnapshot = async (): Promise<AttentionSummary | undefined> => {
  try {
    const command = attentionCommand(home());
    const result = await coalesceAttentionRead(JSON.stringify(command), () =>
      exec(command.command, command.args),
    );
    return result.code === 0 ? attentionOutput(result.stdout) : undefined;
  } catch {
    return undefined;
  }
};

const readConfig = async (path: string): Promise<string | null> => {
  try {
    return await readTextFile(path);
  } catch {
    return null;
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

const stateChanged = (paths: readonly string[], directory: string): boolean => {
  const root = directory.replace(/\\/g, "/").replace(/\/+$/u, "");
  return paths.some((path) => {
    const normalized = path.replace(/\\/g, "/");
    if (normalized === root) return true;
    const relative = normalized.startsWith(`${root}/`) ? normalized.slice(root.length + 1) : "";
    return relative.endsWith(".json") && !relative.includes("/");
  });
};

const sortedDomainNames = (names: Iterable<string>): string[] => {
  const sorted = [...names];
  // oxlint-disable-next-line unicorn/no-array-sort -- sorts a fresh copy; Herdr's lib lacks ES2023.
  return sorted.sort();
};

const backlogDomainsIn = (paths: readonly string[], directory: string): string[] => {
  const root = `${directory.replace(/\\/g, "/").replace(/\/+$/u, "")}/`;
  const domains = new Set<string>();
  for (const path of paths) {
    const normalized = path.replace(/\\/g, "/");
    if (!normalized.startsWith(root)) continue;
    const name = normalized.slice(root.length);
    if (!name.includes("/") && name.endsWith(".json")) {
      const domain = name.slice(0, -".json".length);
      if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(domain)) domains.add(domain);
    }
  }
  return [...domains];
};

/** Compact fleet-wide attention counts for a Herdr status-row block. */
export default class StatusBlock extends View {
  snapshot: AttentionSummary = emptySnapshot();
  backend: "files" | "herdr-doc" = "files";
  stateDir = "";
  domains: string[] = [];
  attentionInputs = [] as ReturnType<typeof attentionInputsFromFiles>;
  fileReadGeneration = 0;
  watchedStateDir = "";
  stateWatches = new Map<string, ReturnType<typeof watchFolder>>();

  init(_props: unknown, cx: AsyncContext) {
    if (checking()) return;
    this.refresh(cx);
    cx.timer.every(REFRESH_MS, (tick) => {
      if (this.backend === "herdr-doc") this.refresh(tick);
      else this.refreshFileSnapshot(tick);
    });
    cx.timer.every(FILE_FALLBACK_MS, (tick) => {
      if (this.backend === "files") this.refresh(tick);
    });
  }

  refresh(cx: Context) {
    cx.spawn(async (task) => {
      const userHome = home();
      const configText = await readConfig(configPath(userHome));
      this.backend = stateBackendOf(configText);
      this.stateDir = stateDirOf(configText, userHome);
      const snapshot = await loadSnapshot();
      if (snapshot !== undefined) {
        this.snapshot = snapshot;
        this.domains = snapshot.domains.map(({ domain }) => domain);
      } else if (this.backend === "herdr-doc") {
        this.snapshot = emptySnapshot();
      }
      if (this.backend === "files") {
        await this.refreshFiles();
        this.watchState(this.stateDir, cx);
      } else {
        for (const watch of this.stateWatches.values()) watch.cancel();
        this.stateWatches.clear();
        this.watchedStateDir = "";
      }
      task.notify();
    });
  }

  async refreshFiles() {
    const generation = ++this.fileReadGeneration;
    const stateDir = this.stateDir;
    const files = await readCoordinateFileDomains(stateDir, [...this.domains], readTextFile);
    if (generation !== this.fileReadGeneration || stateDir !== this.stateDir) return;
    this.attentionInputs = attentionInputsFromFiles(files);
  }

  refreshFileSnapshot(cx: Context) {
    if (this.backend !== "files") return;
    cx.spawn(async (task) => {
      await this.refreshFiles();
      if (this.backend === "files") task.notify();
    });
  }

  watchState(stateDir: string, cx: AsyncContext | Context) {
    if (this.watchedStateDir !== stateDir) {
      for (const watch of this.stateWatches.values()) watch.cancel();
      this.stateWatches.clear();
      this.watchedStateDir = stateDir;
    }
    for (const folder of STATE_FOLDERS) {
      const directory = `${stateDir}/${folder}`;
      if (this.stateWatches.has(directory)) continue;
      let current: ReturnType<typeof watchFolder>;
      try {
        current = watchFolder(directory);
        this.stateWatches.set(directory, current);
      } catch {
        continue;
      }
      cx.spawn(async (task) => {
        for (;;) {
          let changed: string[];
          try {
            changed = await current;
          } catch {
            if (this.stateWatches.get(directory) === current) this.close();
            return;
          }
          if (this.watchedStateDir !== stateDir || this.stateWatches.get(directory) !== current)
            return;
          let next: ReturnType<typeof watchFolder>;
          try {
            next = watchFolder(directory);
          } catch {
            this.close();
            return;
          }
          current = next;
          this.stateWatches.set(directory, next);
          if (!stateChanged(changed, directory)) continue;
          if (folder === "backlogs") {
            const domains = backlogDomainsIn(changed, directory);
            if (domains.length > 0) {
              const present = new Set(this.domains);
              for (const domain of domains) {
                const path = `${directory}/${domain}.json`;
                if ((await readConfig(path)) === null) present.delete(domain);
                else present.add(domain);
              }
              this.domains = sortedDomainNames(present);
            }
          }
          await this.refreshFiles();
          task.notify();
        }
      });
    }
  }

  close() {
    this.fileReadGeneration += 1;
    for (const watch of this.stateWatches.values()) watch.cancel();
    this.stateWatches.clear();
    this.watchedStateDir = "";
  }

  currentSnapshot(): AttentionSummary {
    return this.backend === "files"
      ? summarizeFleetAttention(this.attentionInputs, terminals())
      : this.snapshot;
  }

  render(): Element {
    return renderStatus(this.currentSnapshot()) ?? div().id("coordinate-status-attention-empty");
  }
}
