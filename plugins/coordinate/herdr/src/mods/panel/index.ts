// coordinate-panel: one coordinate domain's backlog, following the focused terminal. Backlog
// answers and delegate-harness policy edits go through the coordinate CLI.
import { View } from "gpui-kit";
import { InputState } from "gpui-base";
import { PANEL } from "@wyattjoh/herdr-ui";
import { createAnswerInput } from "./textarea.ts";
import type { AsyncContext, Context, Element, FocusHandle } from "gpui-kit";
import {
  checking,
  exec,
  focused,
  home,
  panes,
  props,
  readTextFile,
  run,
  spaces,
  terminals,
  theme,
  watchFolder,
} from "herdr";
import { closeOverlay, openOverlay, viewportScale } from "./overlay.ts";
import type { FolderWatch } from "herdr";
import {
  FOLDED_BY_DEFAULT,
  LIST_SCRIPT,
  answerCommand,
  answerFailure,
  backlogListCommand,
  backlogListOutput,
  coordinatorTerminal,
  stateBackendOf,
  referencedSessions,
  backlogIds,
  canDismissItem,
  dismissCommand,
  dismissFindingCommand,
  promoteFindingCommand,
  canTriageFinding,
  deleteCommand,
  editCommand,
  editKey,
  editSource,
  recheckCommand,
  startCommand,
  statusCommand,
  statusTargets,
  boundaryCommand,
  boundaryOutput,
  cachedDocument,
  changedBacklogDocuments,
  chosenAnswer,
  configPath,
  countLiveDelegates,
  draftFor,
  draftKey,
  endedDate,
  endedPath,
  groupItems,
  waitingAsks,
  panelSnapshotCommand,
  panelSnapshotOutput,
  DEFAULT_ITEM_ORDER,
  harnessPolicyFailure,
  harnessPolicyOutput,
  harnessModelCatalogCommand,
  harnessModelCatalogOutput,
  roleWithAdded,
  roleWithModel,
  roleWithRemoved,
  roleWithEdited,
  validDelegateRoleName,
  harnessPolicyDraftDirty,
  harnessPolicySaveCommand,
  harnessPolicyShowCommand,
  changedHarnessPolicy,
  joinDelegates,
  mergeEnded,
  missingSessions,
  openFindings,
  parseListing,
  promotedItemId,
  wikiShowCommand,
  wikiShowOutput,
  prListCommand,
  prListOutput,
  type PrStatus,
  wikiListCommand,
  wikiListOutput,
  outboxOutput,
  policyDialogProps,
  policyDialogSpec,
  readDocument,
  seedHarnessPolicyDraft,
  machineChoices,
  machinesWithAny,
  machinesWithin,
  machinesWithDefault,
  machinesWithToggle,
  overridingDomains,
  domainOverrides,
  rebaseHarnessPolicyDraft,
  stateDirOf,
  summarize,
  stepScreen,
  targetDomain,
  focusLabel,
  spaceDomain,
  trailOf,
  visitScreen,
} from "./model.ts";
import type {
  AnswerDraft,
  AttentionSummary,
  DelegateHarness,
  DelegateJoin,
  DocumentState,
  DomainPage,
  DomainSummary,
  EditTarget,
  EndedRecords,
  HarnessPolicyState,
  HarnessModelCatalog,
  HarnessModelCatalogState,
  HarnessSelection,
  HarnessPolicyDraft,
  MachineSelection,
  HarnessPolicyDraftEntry,
  ItemGroup,
  ListedBacklog,
  StateBackend,
  DomainOrder,
  DomainPresence,
  ItemOrder,
  ListingState,
  OutboxEvent,
  WaitingAsk,
  PolicyDialogProps,
  PanelSnapshot,
  QueuedEntry,
  Screen,
  ScreenHistory,
  WikiPage,
} from "./model.ts";
import {
  advanceAnswerFlow,
  dropClearedQuestions,
  queueAnswer,
  staleQueuedAnswers,
  startAnswerFlow,
  stepAnswerFlow,
} from "./answer-flow.ts";
import type { AnswerFlow, FlowAskState, QueuedAnswer } from "./answer-flow.ts";
import { ANSWER_CAROUSEL, ANSWER_FLOW_SPEED_OPTIONS } from "./look.ts";
import {
  backlogsDir,
  queuePositions,
  blockedItems,
  blockerDomains,
  blockerStates,
  canStartItem,
  documentPath,
} from "../../lib/store.ts";
import type { Ask, Backlog, Finding, Item, ItemStatus } from "../../lib/store.ts";
import { summarizeFleetAttention } from "../../lib/attention.ts";
import { attentionInputsFromFiles, readCoordinateFileDomains } from "../../lib/coordinate-files.ts";
import { harnessPolicyDialog } from "./policy-dialog.ts";
import type { HarnessPolicyEditorModel, HarnessPolicyPage } from "./policy-dialog.ts";
import { panel } from "./view.ts";
import { resolveRef } from "./refs.ts";
import type {
  AnswerFlowModel,
  AnswerFlowMotion,
  AnswerModel,
  BoundaryList,
  BoundaryModel,
  FieldEditModel,
  FindingActionsModel,
  IdLinks,
  RecheckModel,
  StartModel,
  StatusChangeModel,
  Theme,
} from "./view.ts";

// How often the panel checks whether focus moved to another domain, and how often it rereads
// the document in case a folder watch was reclaimed.
const FOLLOW_MS = 1_000;
const REFRESH_MS = 30_000;
const FILE_FALLBACK_MS = 5 * 60_000;
const MODEL_CATALOG_TTL_MS = 60_000;
const modelCatalogCache = new Map<string, { catalog: HarnessModelCatalog; readAt: number }>();
const ROW_PAGE_SIZE = 10;

const sortedNames = (names: Iterable<string>): string[] => {
  const sorted = [...names];
  // oxlint-disable-next-line unicorn/no-array-sort -- sorts a fresh copy; Herdr's lib lacks ES2023.
  return sorted.sort();
};

// Watch and timer callbacks can request an identical CLI read concurrently. Share the running
// process only; later refreshes still execute and preserve the 30-second freshness guarantee.
const inFlightCliReads = new Map<string, Promise<Awaited<ReturnType<typeof exec>>>>();
const readCliProcess = (command: string, args: string[]) => {
  const key = JSON.stringify([command, args]);
  const current = inFlightCliReads.get(key);
  if (current !== undefined) return current;
  const pending = Promise.resolve().then(() => exec(command, args));
  inFlightCliReads.set(key, pending);
  const clear = () => {
    if (inFlightCliReads.get(key) === pending) inFlightCliReads.delete(key);
  };
  void pending.then(clear, clear);
  return pending;
};

const emptyAttentionSummary = (): AttentionSummary => ({
  counts: { asks: 0, delegates: 0, queued: 0, unreachable: 0 },
  domains: [],
});

const flowAskId = (entry: WaitingAsk): string =>
  (entry.record.asks?.length ?? 1) === 1 ? entry.record.id : (entry.ask.id ?? entry.record.id);

const itemFromFinding = (
  finding: Finding,
  ask: Ask | null,
  answered = finding.answered ?? [],
): Item => ({
  id: finding.id,
  title: finding.title,
  status: "waiting-user",
  touches: [],
  decided: [],
  ask,
  asks: ask === null ? [] : [ask],
  answered,
  due: null,
  delegates: [],
  createdAt: finding.createdAt ?? "",
  closedAt: finding.closedAt,
  outcome: finding.outcome,
});

const flowItem = (entry: WaitingAsk): Item =>
  entry.recordKind === "item"
    ? { ...entry.record, ask: entry.ask }
    : itemFromFinding(entry.record, entry.ask, []);

const flowItemFor = (backlog: Backlog, id: string): Item | undefined => {
  const pending = waitingAsks(backlog).find((entry) => flowAskId(entry) === id);
  if (pending !== undefined) return flowItem(pending);
  const item = backlog.items.find((entry) => entry.id === id);
  if (item !== undefined) {
    const answered =
      item.answered.find((entry) => entry.id === id) ??
      (id === item.id ? item.answered.at(-1) : undefined);
    if (answered !== undefined) return { ...item, ask: null, asks: [], answered: [answered] };
    return id === item.id ? item : undefined;
  }
  const finding = backlog.findings.find((entry) => entry.id === id);
  if (finding === undefined) return undefined;
  const answered =
    (finding.answered ?? []).find((entry) => entry.id === id) ??
    (id === finding.id ? finding.answered?.at(-1) : undefined);
  return answered === undefined
    ? id === finding.id
      ? itemFromFinding(finding, null)
      : undefined
    : itemFromFinding(finding, null, [answered]);
};

type DomainRead = {
  document: DocumentState;
  // On the herdr-doc backend, the ended records the CLI read gave with the document.
  ended: (readonly [string, string | null | undefined])[] | undefined;
  text: string | null | undefined;
};

type AnswerFlowTransitionAction = "answered" | "skipped" | "back" | "exit";
type AnswerFlowTransition = AnswerFlowMotion & {
  generation: number;
  action: AnswerFlowTransitionAction;
  targetFlow: AnswerFlow | undefined;
};
type FlowCardMeasurement = { width: number; height: number };
type FlowCardSize = {
  compact: FlowCardMeasurement | undefined;
  expanded: FlowCardMeasurement | undefined;
};

/**
 * The Backlog panel.
 */
export default class Panel extends View {
  // The domain the document belongs to, and what is known about it.
  domain: string | undefined;
  doc: DocumentState = { kind: "loading" };
  // The last state read for each domain this session, drawn while a reread of it runs.
  docs = new Map<string, DocumentState>();
  // Raw snapshots let timer refreshes catch same-size rewrites and skip parsing unchanged text.
  rawDocs = new Map<string, string | null>();
  // Path events mark cached domain states stale; unrelated domains do not trigger a reload.
  dirtyDocs = new Set<string>();
  // The domain focus last named in this space, kept while focus names none.
  followed: string | undefined;
  // What the last focused terminal said: its domain, or null for none. A pane with no terminal
  // leaves it alone, so clicking the panel is not leaving a domain terminal.
  label: string | null | undefined;
  // The space focus was last known to be in. Unknown focus leaves it alone.
  space: string | undefined;
  // The domain opened from the listing or the trail, shown over the one focus names until
  // focus moves to another domain terminal. The Domains crumb clears it.
  picked: string | undefined;
  // The Domains crumb was pressed: the listing shows, whatever domain focus names, until a
  // domain is opened or focus moves to another domain terminal.
  listed = false;
  // The all-domains listing, kept across opening a domain so Back shows it at once.
  listing: ListingState = { kind: "loading" };
  domainOrder: DomainOrder = "alphabetical";
  foldedDomains = new Set<DomainPresence>();
  cliFailure: string | undefined;
  // Bumped by every load, so a slower, older read never overwrites a newer one.
  generation = 0;
  // Fold state per domain and status, for groups the user has folded or opened.
  folds = new Map<string, boolean>();
  // The order within every Items group, across domains while the panel lives.
  itemOrder: ItemOrder = DEFAULT_ITEM_ORDER;
  // Rows revealed per group in the current domain.
  paginationDomain: string | undefined;
  revealedRows = new Map<string, number>();
  // Answered asks shown in full, by domain, item and index; they start compact while the panel
  // lives.
  expandedAsks = new Set<string>();
  // The backlogs folder being watched, and the pending watch on it.
  watched: string | undefined;
  watch: FolderWatch | undefined;
  // The Coordinate state folder is also watched for policy writes from another panel or CLI.
  policyWatched: string | undefined;
  policyWatch: FolderWatch | undefined;
  // Files-backed snapshot inputs are watched independently of the backlog listing.
  snapshotStateWatched: string | undefined;
  snapshotStateWatches = new Map<string, FolderWatch>();
  fileFallbackAt = 0;
  knownDomains: string[] | undefined;
  attentionDomainNames: string[] = [];
  attentionInputs = [] as ReturnType<typeof attentionInputsFromFiles>;
  wikiListGeneration = 0;
  // Set in the copy Herdr opens as the harness policy dialog: that copy shows only the editor,
  // for one scope, and never follows focus or reads a backlog.
  policyDialog: PolicyDialogProps | undefined;
  policyDialogFocus: FocusHandle | undefined;
  policyScope: string | null = null;
  policyStateDir: string | undefined;
  policyGeneration = 0;
  harnessPolicyState: HarnessPolicyState = { kind: "loading" };
  harnessModelCatalogState: HarnessModelCatalogState = { kind: "loading" };
  modelCatalogLoading = false;
  policyModelMenu: { role: string; harness: DelegateHarness } | undefined;
  policyRoleNameInput: InputState | undefined;
  policyRoleDescriptionInput: InputState | undefined;
  policyRenamingRole: string | undefined;
  policyRoleError: string | undefined;
  policyCustomModelInput: InputState | undefined;
  // The open model picker's filter field, emptied each time a picker opens.
  policyModelFilterInput: InputState | undefined;
  // The domains the dialog's picker lists, which of them have their own saved override, and
  // whether that menu is open.
  policyDomains: string[] = [];
  policyOverrides: string[] = [];
  // Those domains' saved overrides, for the global scope's notes on what each keeps enabled.
  policyOverrideSelections: [string, HarnessSelection][] = [];
  policyOverridesGeneration = 0;
  policyDomainMenuOpen = false;
  policyPage: HarnessPolicyPage = "harnesses";
  // The edit in progress, and the way out it is waiting on a Discard confirm for.
  // Keyed by scope ("" for global): switching scope keeps each one.
  harnessPolicyDrafts = new Map<string, HarnessPolicyDraftEntry>();
  // Whether the Discard changes? confirm is up, for a close with unsaved changes in any scope.
  policyConfirm = false;
  harnessPolicyBusy = false;
  policyFailure: { domain: string | undefined; message: string } | undefined;
  // The item or finding whose detail is open, by domain and id, so a reload shows its latest
  // copy and a vanished record falls back to the lists.
  // A wiki page's id is its name.
  selected: { kind: "item" | "finding" | "wiki-page"; domain: string; id: string } | undefined;
  // A domain page remains mounted beneath a finding detail so its scroll position is retained.
  page: DomainPage | undefined;
  // The screens opened before and after the one shown, for the mouse's back and forward buttons,
  // across domains while the panel lives. Focus moving to another domain records no step.
  history: ScreenHistory = { back: [], forward: [] };
  // The state folder the last load found, the ended records read for the delegate refs that had
  // no live terminal then, and which sessions those were, so a delegate that loses its terminal
  // between document changes is looked up again.
  stateDir: string | undefined;
  // Where the CLI keeps shared state, from the same config: on herdr-doc every backlog, listing
  // and ended-record read goes through the CLI, and no folder is watched.
  backend: StateBackend = "files";
  // On herdr-doc, the terminal each domain's lease names from this machine, from the CLI's read.
  coordinators = new Map<string, string | null>();
  coordinatorLeasesLive = new Map<string, boolean>();
  // Each domain's capacity queue and undelivered watcher events, read through the CLI after each
  // backlog load. A failed or invalid read leaves the domain with none.
  queues = new Map<string, QueuedEntry[]>();
  outboxes = new Map<string, OutboxEvent[]>();
  // The herdr-doc summary from one read-only Coordinate CLI command; files use shared attention inputs.
  attention: AttentionSummary = emptyAttentionSummary();
  // Each domain's wiki pages, read with the queue and outbox, and the body of each page opened,
  // keyed by domain and name, read when it opens; a failed read leaves no body.
  wikis = new Map<string, WikiPage[]>();
  // Each domain's PR subscriptions' latest known status by lowercased ref, read through
  // `pr list --json` after each load; a failed or invalid read leaves the domain with none.
  prStatuses = new Map<string, Map<string, PrStatus>>();
  prStatusGeneration = 0;
  wikiBodies = new Map<string, string>();
  watchDataGeneration = 0;
  fileReadGeneration = 0;
  attentionGeneration = 0;
  wikiBodyGeneration = 0;
  ended: EndedRecords = new Map();
  endedFor: string | undefined;
  endedGeneration = 0;
  // The answer field's retained text state, whether it has the keyboard, and the draft being
  // written on the open item's ask.
  input: ReturnType<typeof createAnswerInput> | undefined;
  noteInput: ReturnType<typeof createAnswerInput> | undefined;
  typing = false;
  noteTyping = false;
  draft: AnswerDraft | undefined;
  answerFlow: AnswerFlow | undefined;
  answerFlowSpeed = 0;
  answerFlowSpeedMenuOpen = false;
  answerFlowSpeedActiveIndex = 0;
  answerFlowSpeedTriggerFocus!: FocusHandle;
  answerFlowSpeedMenuFocus!: FocusHandle;
  answerFlowMotion: AnswerFlowTransition | undefined;
  answerFlowMotionGeneration = 0;
  answerFlowCardSizes = new Map<string, FlowCardSize>();
  // Sizes a card reported while a motion ran. Layout holds still during the motion, so these wait
  // here: a size callback fires only when the size changes, so a dropped report is never repeated.
  answerFlowDeferredSizes = new Map<string, FlowCardSize>();
  answerFlowViewport: { domain: string; width: number; height: number } | undefined;
  // Answers queued in the flow, per domain, until Send all and back records them. They outlive the
  // flow, so leaving the questions page and coming back finds them again. While a send runs, the
  // domain it sends for, and the message of the send that last failed.
  answerQueues = new Map<string, QueuedAnswer[]>();
  answerSending: string | undefined;
  answerSendError: { domain: string; message: string } | undefined;
  boundaryInput: InputState | undefined;
  boundaryEditing: { domain: string; list: BoundaryList } | undefined;
  boundaryBusy = false;
  boundaryError: BoundaryModel["error"];
  // Edit and Delete on a text field: the editor's retained text, the field it is open on, the
  // list entry waiting on Delete?, the field whose save or delete is running, and the CLI's last
  // refusal, each by domain and the field's `editKey`.
  fieldInput: ReturnType<typeof createAnswerInput> | undefined;
  fieldEdit: { domain: string; target: EditTarget; key: string } | undefined;
  fieldConfirm: { domain: string; target: EditTarget; key: string } | undefined;
  fieldRunning: { domain: string; key: string } | undefined;
  fieldError: { domain: string; key: string; message: string } | undefined;
  // The finding Approve or Dismiss last ran on: which one is still running, or the CLI's refusal.
  findingAction:
    | {
        domain: string;
        id: string;
        running: "approve" | "dismiss" | undefined;
        error: string | undefined;
      }
    | undefined;

  // The item whose Change status was last used: its menu is open, a status is being set, or the
  // CLI refused one.
  // The item whose Start was last pressed: `item start` is running, or the CLI refused it. A
  // pending request itself is read from the document, never kept here.
  itemStart:
    | { domain: string; id: string; running: boolean; error: string | undefined }
    | undefined;
  // The optional note field beside Start, emptied when another screen opens and after a Start
  // the CLI accepted.
  startNoteInput: ReturnType<typeof createAnswerInput> | undefined;
  startNoteTyping = false;
  // The domain whose `pr recheck` is running, or the CLI's last refusal for it.
  recheckRun: { domain: string; running: boolean; error: string | undefined } | undefined;

  detailViewportHeight: number | undefined;
  // The item whose PR stack menu is open on the domain page.
  prMenuItem: string | undefined;
  statusChange:
    | {
        domain: string;
        id: string;
        open: boolean;
        running: ItemStatus | undefined;
        error: string | undefined;
      }
    | undefined;

  init(_props: unknown, cx: AsyncContext) {
    // Herdr delivers an overlay's props through props(), not init's argument: the object the
    // opener passed, plus the overlay's own id.
    this.policyDialog = policyDialogProps(props());
    if (this.policyDialog !== undefined) {
      this.policyDialogFocus = cx.focus_handle();
      this.policyRoleNameInput = InputState.new({ placeholder: "Role name" });
      this.policyRoleNameInput.on("submit", (_event, submitted) =>
        this.commitPolicyRoleName(submitted),
      );
      this.policyRoleDescriptionInput = InputState.new({
        placeholder: "When should a coordinator choose this role?",
      });
      this.policyRoleDescriptionInput.on("submit", (_event, submitted) =>
        this.commitPolicyRoleName(submitted),
      );
      this.policyCustomModelInput = InputState.new({ placeholder: "Full Claude model ID" });
      this.policyCustomModelInput.on("submit", (_event, submitted) =>
        this.applyCustomPolicyModel(submitted),
      );
      this.policyModelFilterInput = InputState.new({ placeholder: "Filter models" });
      this.policyModelFilterInput.on("change", (_event, changed) => changed.notify());
      if (checking()) return;
      this.policyDialogFocus.focus();
      this.loadPolicyDialog(cx);
      cx.timer.every(REFRESH_MS, (tick) => this.refresh(tick));
      return;
    }
    const input = createAnswerInput();
    input.on("change", (_event, changed) => this.type(input.value(), changed));
    input.on("submit", (_event, submitted) => this.answer(submitted));
    input.on("focus", (_event, gained) => this.setTyping(true, gained));
    input.on("blur", (_event, lost) => this.setTyping(false, lost));
    this.input = input;
    const noteInput = createAnswerInput("Optional note");
    noteInput.on("change", (_event, changed) => this.typeNote(noteInput.value(), changed));
    noteInput.on("focus", (_event, gained) => this.setNoteTyping(true, gained));
    noteInput.on("blur", (_event, lost) => this.setNoteTyping(false, lost));
    this.noteInput = noteInput;
    this.fieldInput = createAnswerInput("");
    const startNoteInput = createAnswerInput("Optional note");
    startNoteInput.on("focus", (_event, gained) => this.setStartNoteTyping(true, gained));
    startNoteInput.on("blur", (_event, lost) => this.setStartNoteTyping(false, lost));
    this.startNoteInput = startNoteInput;
    const boundaryInput = InputState.new({ placeholder: "Path" });
    boundaryInput.on("submit", (_event, submitted) => this.addBoundary(submitted));
    this.boundaryInput = boundaryInput;
    this.answerFlowSpeedTriggerFocus = cx.focus_handle();
    this.answerFlowSpeedMenuFocus = cx.focus_handle();
    if (checking()) return;
    this.load(cx);
    cx.timer.every(FOLLOW_MS, (tick) => this.follow(tick));
    cx.timer.every(REFRESH_MS, (tick) => {
      if (this.backend === "herdr-doc") this.refresh(tick);
      else if (this.stateDir !== undefined)
        this.refreshFileSnapshot(this.stateDir, this.target(), tick);
    });
    cx.timer.every(FILE_FALLBACK_MS, (tick) => {
      if (this.backend === "files") this.refresh(tick);
    });
  }

  // The domain focus names now.
  focusDomain(): string | undefined {
    const focus = focused();
    return targetDomain(focus, terminals(), this.movedSpace(focus) ? undefined : this.followed);
  }

  // Focus is known to be in a different space than before. The first space seen is no move.
  movedSpace(focus: { space: string } | null): boolean {
    return focus !== null && this.space !== undefined && focus.space !== this.space;
  }

  // The domain the panel should show now, or undefined for the listing.
  target(): string | undefined {
    if (this.policyDialog !== undefined) return this.policyDialog.domain;
    return this.listed ? undefined : (this.picked ?? this.focusDomain());
  }

  // Record where focus went: another space, another focused domain, or arriving at a domain
  // terminal while something else was opened by hand, replaces what is shown. Returns whether
  // it did.
  track(): boolean {
    const focus = focused();
    const moved = this.movedSpace(focus);
    const allTerminals = terminals();
    const label = focusLabel(focus, allTerminals);
    const previous = moved ? undefined : this.followed;
    const inferred =
      previous === undefined && (moved || (!this.listed && this.picked === undefined))
        ? spaceDomain(focus, spaces(), panes(), allTerminals)
        : undefined;
    const followed = label ?? previous ?? inferred;
    const arrived = typeof label === "string" && label !== this.label;
    const overridden = this.listed || (this.picked ?? followed) !== followed;
    this.space = focus?.space ?? this.space;
    if (moved || label !== undefined) this.label = label;
    if (!moved && followed === this.followed && !(arrived && overridden)) return false;
    this.followed = followed;
    this.invalidateAnswerFlowMotion();
    this.answerFlow = undefined;
    this.page = undefined;
    this.selected = undefined;
    this.picked = undefined;
    this.listed = false;
    return true;
  }

  // Files-backed snapshots refresh in-process every 30 seconds and fall back to the CLI every
  // five minutes; herdr-doc keeps its existing 30-second CLI read. The policy dialog retains its
  // own 30-second CLI refresh.
  refresh(cx: AsyncContext) {
    if (this.policyDialog === undefined) {
      this.load(cx, true);
      return;
    }
    if (this.stateDir === undefined) return;
    this.loadHarnessPolicy(this.stateDir, this.target(), cx, true);
    this.loadPolicyDomains(this.stateDir, cx);
  }

  // The dialog copy reads only the state folder, the domain names for its picker, the policy the
  // CLI reports for its scope, and each listed domain's scoped policy for the override tags.
  loadPolicyDialog(cx: Context) {
    cx.spawn(async (task) => {
      const { stateDir, backend } = await this.readConfig();
      this.stateDir = stateDir;
      this.backend = backend;
      if (backend === "files") this.watchHarnessPolicy(stateDir, task);
      this.loadHarnessPolicy(stateDir, this.target(), task);
      this.loadPolicyDomains(stateDir, task);
    });
  }

  loadHarnessModelCatalog(cx: Context) {
    const domain = this.target();
    const document =
      domain === undefined ? undefined : domain === this.domain ? this.doc : this.docs.get(domain);
    const stateDir = this.stateDir;
    if (
      domain !== undefined &&
      (document === undefined || document.kind === "loading") &&
      stateDir !== undefined
    ) {
      if (this.modelCatalogLoading) return;
      this.modelCatalogLoading = true;
      this.harnessModelCatalogState = { kind: "loading" };
      cx.spawn(async (task) => {
        const read = await this.readDomain(stateDir, domain, false);
        this.modelCatalogLoading = false;
        if (this.policyDialog === undefined) return;
        if (this.target() !== domain) {
          if (this.policyModelMenu !== undefined) this.loadHarnessModelCatalog(task);
          return;
        }
        this.cacheDomain(domain, read);
        if (domain === this.domain) this.doc = read.document;
        if (read.document.kind !== "loaded") {
          const message =
            read.document.kind === "invalid" || read.document.kind === "unreadable"
              ? read.document.reason
              : "The selected domain has no readable backlog.";
          this.harnessModelCatalogState = { kind: "error", message };
          task.notify();
          return;
        }
        this.loadHarnessModelCatalog(task);
      });
      return;
    }
    const now = Date.now();
    const cwd = this.policyCwd(domain);
    const cached = modelCatalogCache.get(cwd);
    if (cached !== undefined && now - cached.readAt < MODEL_CATALOG_TTL_MS) {
      this.harnessModelCatalogState = { kind: "loaded", catalog: cached.catalog };
      cx.notify();
      return;
    }
    if (this.modelCatalogLoading) return;
    this.modelCatalogLoading = true;
    this.harnessModelCatalogState = { kind: "loading" };
    cx.spawn(async (task) => {
      let state: HarnessModelCatalogState;
      try {
        const command = harnessModelCatalogCommand(home(), cwd);
        const result = await exec(command.command, command.args);
        if (result.code !== 0) state = { kind: "error", message: harnessPolicyFailure(result) };
        else {
          const catalog = harnessModelCatalogOutput(result.stdout);
          if (catalog === undefined)
            state = { kind: "error", message: "Coordinate returned an invalid model catalog." };
          else {
            modelCatalogCache.set(cwd, { catalog, readAt: Date.now() });
            state = { kind: "loaded", catalog };
          }
        }
      } catch (error) {
        state = { kind: "error", message: `could not read model catalog: ${String(error)}` };
      }
      this.modelCatalogLoading = false;
      if (this.policyDialog === undefined) return;
      if (this.target() !== domain) {
        if (this.policyModelMenu !== undefined) this.loadHarnessModelCatalog(task);
        return;
      }
      this.harnessModelCatalogState = state;
      task.notify();
    });
  }

  loadPolicyDomains(stateDir: string, cx: Context) {
    cx.spawn(async (task) => {
      if (this.backend === "herdr-doc") {
        const listed = await this.readCli(backlogListCommand(home(), undefined), backlogListOutput);
        this.policyDomains = listed.map((row) => row.domain);
      } else
        try {
          const listed = await exec("sh", [
            "-c",
            LIST_SCRIPT,
            "coordinate-panel",
            backlogsDir(stateDir),
          ]);
          this.policyDomains = listed.code === 0 ? parseListing(listed.stdout) : [];
        } catch {
          this.policyDomains = [];
        }
      task.notify();
      this.loadPolicyOverrides(task);
    });
  }

  // Which listed domains have their own override, for the scope menu's badges. The global view
  // lists none, so this is one scoped CLI read per domain; a failed read shows no badge.
  loadPolicyOverrides(cx: Context) {
    const domains = this.policyDomains;
    const generation = ++this.policyOverridesGeneration;
    cx.spawn(async (task) => {
      const reads = await Promise.all(
        domains.map(async (domain) => [domain, await this.readHarnessPolicy(domain)] as const),
      );
      if (generation !== this.policyOverridesGeneration) return;
      this.policyOverrideSelections = domainOverrides(reads);
      this.policyOverrides = overridingDomains(reads);
      task.notify();
    });
  }

  // Open the editor as Herdr's centered dialog: a fresh copy of this mod, so it starts from the
  // policy on disk.
  openHarnessPolicyDialog(domain: string | undefined) {
    openOverlay(policyDialogSpec(domain));
  }

  // Load again only when focus moved to another domain.
  follow(cx: AsyncContext) {
    // A dropped screen needs a redraw even when the domain, and so the document, stays.
    if (this.track()) cx.notify();
    if (this.target() !== this.domain) {
      this.load(cx);
      return;
    }
    if (this.doc.kind !== "loaded" || this.stateDir === undefined || this.backend !== "files")
      return;
    const missing = missingSessions(this.doc.backlog, terminals());
    if (missing.join("\0") !== this.endedFor) this.lookUpEnded(this.stateDir, missing, cx);
  }

  // Read the ended record of each session that has no live terminal. Only reads: the panel
  // never writes an ended record or anything else.
  lookUpEnded(stateDir: string, sessions: string[], cx: Context) {
    const generation = ++this.endedGeneration;
    this.endedFor = sessions.join("\0");
    cx.spawn(async (task) => {
      const found = await Promise.all(
        sessions.map(async (session) => {
          const text = await this.read(endedPath(stateDir, session));
          return [session, text === null ? undefined : endedDate(text)] as const;
        }),
      );
      if (generation !== this.endedGeneration) return;
      this.ended = mergeEnded(this.ended, found);
      task.notify();
    });
  }

  openDomain(domain: string, cx: Context) {
    this.history = visitScreen(this.history, this.shownScreen(), { kind: "domain", domain });
    this.showDomain(domain, cx);
  }

  showDomain(domain: string, cx: Context) {
    this.invalidateAnswerFlowMotion();
    this.answerFlow = undefined;
    this.picked = domain;
    this.listed = false;
    this.page = undefined;
    this.selected = undefined;
    this.load(cx);
  }

  // Open a screen the trail or a link names, as a step Back returns from.
  go(screen: Screen, cx: Context) {
    this.prMenuItem = undefined;
    this.history = visitScreen(this.history, this.shownScreen(), screen);
    this.show(screen, cx);
  }

  // Step through the screens opened in this panel: another domain's screen opens that domain
  // first, as a link to its item does.
  stepHistory(direction: "back" | "forward", cx: Context) {
    const step = stepScreen(this.history, this.shownScreen(), direction);
    if (step === undefined) return;
    this.history = step.history;
    const { screen } = step;
    if (screen.kind !== "domains" && screen.domain !== this.target()) {
      this.showDomain(screen.domain, cx);
      if (screen.kind === "domain") return;
    }
    this.show(screen, cx);
  }

  // The screen shown now, from what is picked rather than what has loaded.
  shownScreen(): Screen {
    const domain = this.target();
    if (domain === undefined) return { kind: "domains" };
    const selected = this.selected?.domain === domain ? this.selected : undefined;
    if (selected?.kind === "wiki-page") return { kind: "wiki-page", domain, name: selected.id };
    if (selected !== undefined) return { kind: selected.kind, domain, id: selected.id };
    if (this.page?.domain === domain) return this.page;
    return { kind: "domain", domain };
  }

  // Show a screen without recording it. Details open over their list, pages open over the
  // domain's main list, and Domains shows the listing.
  show(screen: Screen, cx: Context) {
    this.invalidateAnswerFlowMotion();
    this.answerFlow = undefined;
    this.startNoteInput?.set_value("");
    this.startNoteTyping = false;
    if (screen.kind === "wiki-page") {
      this.selected = { kind: "wiki-page", domain: screen.domain, id: screen.name };
      this.page = { kind: "wiki", domain: screen.domain };
      this.clearDraft();
      this.loadWikiBody(screen.domain, screen.name, cx);
      cx.notify();
      return;
    }
    if (screen.kind === "item" || screen.kind === "finding") {
      this.selected = { kind: screen.kind, domain: screen.domain, id: screen.id };
      this.page =
        screen.kind === "finding" ? { kind: "findings", domain: screen.domain } : undefined;
      this.clearDraft();
      cx.notify();
      return;
    }
    this.selected = undefined;
    this.clearDraft();
    if (screen.kind === "domains") {
      this.page = undefined;
      this.picked = undefined;
      this.listed = true;
      this.load(cx);
      return;
    }
    if (screen.kind === "domain") {
      this.page = undefined;
      if (this.target() === screen.domain) {
        cx.notify();
        return;
      }
      this.showDomain(screen.domain, cx);
      return;
    }
    this.page = screen;
    this.picked = screen.domain;
    this.listed = false;
    if (this.target() === screen.domain) {
      cx.notify();
      return;
    }
    this.load(cx);
  }

  load(cx: Context, refresh = false) {
    const generation = ++this.generation;
    if (this.track()) cx.notify();
    const domain = this.target();
    if (domain !== this.paginationDomain) {
      this.paginationDomain = domain;
      this.revealedRows.clear();
    }
    cx.spawn(async (task) => {
      const { stateDir, backend } = await this.readConfig();
      if (generation !== this.generation) return;
      if ((this.stateDir !== undefined && this.stateDir !== stateDir) || this.backend !== backend) {
        this.docs.clear();
        this.rawDocs.clear();
        this.dirtyDocs.clear();
        this.queues.clear();
        this.outboxes.clear();
        this.prStatuses.clear();
        this.attention = emptyAttentionSummary();
        this.wikis.clear();
        this.wikiBodies.clear();
        this.coordinators.clear();
        this.fileFallbackAt = 0;
        this.knownDomains = undefined;
        this.attentionDomainNames = [];
        this.attentionInputs = [];
        this.watch?.cancel();
        this.watch = undefined;
        this.watched = undefined;
        for (const watch of this.snapshotStateWatches.values()) watch.cancel();
        this.snapshotStateWatches.clear();
        this.snapshotStateWatched = undefined;
      }
      this.stateDir = stateDir;
      this.backend = backend;
      if (backend === "files") {
        this.watchBacklogs(backlogsDir(stateDir), task);
        this.watchSnapshotState(stateDir, task);
      }
      if (domain !== this.domain) {
        this.domain = domain;
        // A record picked in the new domain (a blocker link to another backlog) stays open.
        if (this.selected?.domain !== domain) this.selected = undefined;
        this.doc = cachedDocument(this.docs, domain);
        task.notify();
      }
      if (domain === undefined) {
        const listing = await this.list(stateDir, refresh, generation);
        if (generation !== this.generation) return;
        this.listing = listing;
        this.loadPanelSnapshot(stateDir, undefined, task, refresh);
        task.notify();
        return;
      }
      const read = await this.readDomain(stateDir, domain, refresh);
      if (generation !== this.generation) return;
      this.cacheDomain(domain, read);
      this.doc = read.document;
      this.pruneAnswerQueue(domain, read.document);
      this.reconcileAnswerFlow(domain, read.document);
      task.notify();
      this.loadPanelSnapshot(stateDir, domain, task, refresh);
      if (read.document.kind !== "loaded") return;
      this.loadPrStatuses(domain, task);
      if (read.ended !== undefined) this.ended = mergeEnded(this.ended, read.ended);
      else this.lookUpEnded(stateDir, missingSessions(read.document.backlog, terminals()), task);
      this.loadBlockerDomains(stateDir, read.document.backlog, refresh, task);
    });
  }

  readFileSnapshot(stateDir: string, domain: string | undefined) {
    const knownAttentionDomains =
      this.attentionDomainNames.length > 0 ? this.attentionDomainNames : (this.knownDomains ?? []);
    const domains = [
      ...new Set([...knownAttentionDomains, ...(domain === undefined ? [] : [domain])]),
    ];
    const backlogCache = new Map<string, Backlog | undefined>();
    for (const [name, document] of this.docs) {
      if (document.kind === "loading") continue;
      backlogCache.set(name, document.kind === "loaded" ? document.backlog : undefined);
    }
    return readCoordinateFileDomains(stateDir, domains, readTextFile, backlogCache);
  }

  applyFileSnapshot(
    domain: string | undefined,
    files: Awaited<ReturnType<typeof readCoordinateFileDomains>>,
  ) {
    this.attentionInputs = attentionInputsFromFiles(files);
    if (domain === undefined) return;
    const file = files.find((entry) => entry.domain === domain);
    if (file === undefined) {
      this.queues.set(domain, []);
      this.outboxes.set(domain, []);
      return;
    }
    const nextOrder = Math.max(0, ...file.queue.map((entry) => entry.order)) + 1;
    this.queues.set(domain, queuePositions({ version: 1, nextOrder, entries: file.queue }));
    this.outboxes.set(
      domain,
      outboxOutput(JSON.stringify({ domain, events: file.outbox }), domain) ?? [],
    );
  }

  refreshFileSnapshot(stateDir: string, domain: string | undefined, cx: Context) {
    const generation = ++this.fileReadGeneration;
    cx.spawn(async (task) => {
      const files = await this.readFileSnapshot(stateDir, domain);
      if (
        generation !== this.fileReadGeneration ||
        this.backend !== "files" ||
        this.stateDir !== stateDir
      )
        return;
      this.applyFileSnapshot(domain, files);
      task.notify();
    });
  }

  // Herdr-doc keeps the 30-second snapshot command. Files-backed state is read from the watched
  // Coordinate files and current Herdr terminals, with the CLI providing startup and fallback data.
  loadPanelSnapshot(
    stateDir: string,
    domain: string | undefined,
    cx: Context,
    forceFallback = false,
  ) {
    const generation = ++this.watchDataGeneration;
    this.fileReadGeneration += 1;
    cx.spawn(async (task) => {
      if (this.backend === "files") {
        const needsCliRead =
          forceFallback ||
          this.fileFallbackAt === 0 ||
          Date.now() - this.fileFallbackAt >= FILE_FALLBACK_MS;
        let snapshot: PanelSnapshot | undefined;
        if (needsCliRead) {
          this.fileFallbackAt = Date.now();
          [snapshot] = await this.readCli(panelSnapshotCommand(home(), domain), (text) => {
            const parsed = panelSnapshotOutput(text, domain);
            return parsed === undefined ? undefined : [parsed];
          });
          if (generation !== this.watchDataGeneration || this.stateDir !== stateDir) return;
          if (snapshot !== undefined) {
            this.attention = snapshot.attention ?? this.attention;
            if (snapshot.attention !== undefined)
              this.attentionDomainNames = snapshot.attention.domains.map(
                ({ domain: name }) => name,
              );
            if (domain !== undefined) {
              this.queues.set(domain, snapshot.queue ?? []);
              this.outboxes.set(domain, snapshot.outbox ?? []);
              this.wikis.set(domain, snapshot.wiki ?? []);
            }
          }
        }
        const files = await this.readFileSnapshot(stateDir, domain);
        if (generation !== this.watchDataGeneration || this.stateDir !== stateDir) return;
        this.applyFileSnapshot(domain, files);
        if (domain !== undefined && !this.wikis.has(domain)) this.loadWikiList(domain, task);
        task.notify();
        return;
      }

      const [snapshot] = await this.readCli(panelSnapshotCommand(home(), domain), (text) => {
        const parsed = panelSnapshotOutput(text, domain);
        return parsed === undefined ? undefined : [parsed];
      });
      if (generation !== this.watchDataGeneration || this.stateDir !== stateDir) return;
      this.attention = snapshot?.attention ?? emptyAttentionSummary();
      if (domain !== undefined) {
        this.queues.set(domain, snapshot?.queue ?? []);
        this.outboxes.set(domain, snapshot?.outbox ?? []);
        this.wikis.set(domain, snapshot?.wiki ?? []);
      }
      if (domain === undefined || this.target() === domain) task.notify();
    });
  }

  // PR states are watcher-owned: only the CLI reads them, never the watch JSON.
  loadPrStatuses(domain: string, cx: Context) {
    const generation = ++this.prStatusGeneration;
    const stateDir = this.stateDir;
    cx.spawn(async (task) => {
      const [statuses] = await this.readCli(prListCommand(home(), domain), (text) => {
        const parsed = prListOutput(text);
        return parsed === undefined ? undefined : [parsed];
      });
      if (generation !== this.prStatusGeneration || this.stateDir !== stateDir) return;
      this.prStatuses.set(domain, statuses ?? new Map());
      task.notify();
    });
  }

  // Wiki pages remain CLI-owned; only a wiki-folder event or first view of a domain reads them.
  loadWikiList(domain: string, cx: Context) {
    const generation = ++this.wikiListGeneration;
    const stateDir = this.stateDir;
    cx.spawn(async (task) => {
      const pages = await this.readCli(wikiListCommand(home(), domain), (text) =>
        wikiListOutput(text, domain),
      );
      if (generation !== this.wikiListGeneration || this.stateDir !== stateDir) return;
      this.wikis.set(domain, pages);
      task.notify();
    });
  }

  currentAttention(): AttentionSummary {
    return this.backend === "files"
      ? summarizeFleetAttention(this.attentionInputs, terminals())
      : this.attention;
  }

  // Read an opened wiki page's body through the CLI. Only the latest open's read lands, and a
  // failed or invalid read leaves the page with no body.
  loadWikiBody(domain: string, name: string, cx: Context) {
    const generation = ++this.wikiBodyGeneration;
    const stateDir = this.stateDir;
    const key = `${domain}\0${name}`;
    cx.spawn(async (task) => {
      const [body] = await this.readCli(wikiShowCommand(home(), domain, name), (text) => {
        const read = wikiShowOutput(text, domain, name);
        return read === undefined ? undefined : [read];
      });
      if (generation !== this.wikiBodyGeneration || this.stateDir !== stateDir) return;
      if (body === undefined) this.wikiBodies.delete(key);
      else this.wikiBodies.set(key, body);
      task.notify();
    });
  }

  // One read-only CLI call whose JSON lists records; any failure reads as an empty list.
  async readCli<T>(
    { command, args }: { command: string; args: string[] },
    parse: (text: string) => T[] | undefined,
  ): Promise<T[]> {
    try {
      const ran = await readCliProcess(command, args);
      if (ran.code !== 0) {
        this.cliFailure = ran.stderr.trim() || `Coordinate CLI exited with code ${ran.code}`;
        return [];
      }
      return parse(ran.stdout) ?? [];
    } catch (error) {
      this.cliFailure = `Could not run Coordinate CLI or hc: ${String(error)}`;
      return [];
    }
  }

  // Repair the flow against the live document: a question answered outside the flow is dropped,
  // wherever it sits, and a current question whose item vanished is skipped. Waits while a motion
  // runs or the flow's own answer is in flight; the motion's end reconciles again.
  reconcileAnswerFlow(domain: string, document: DocumentState, keep?: string) {
    const flow = this.answerFlow;
    if (
      this.answerFlowMotion !== undefined ||
      this.draft?.busy === true ||
      flow === undefined ||
      flow.domain !== domain ||
      document.kind !== "loaded"
    )
      return;
    const waiting = waitingAsks(document.backlog);
    const openIds = new Set(waiting.map(flowAskId));
    const answeredIds = new Set(
      [...document.backlog.items, ...document.backlog.findings].flatMap((record) => [
        ...(record.answered ?? [])
          .map((entry) => entry.id)
          .filter((id): id is string => id !== undefined),
        ...((record.answered ?? []).length > 0 ? [record.id] : []),
      ]),
    );
    const stateOf = (id: string): FlowAskState =>
      openIds.has(id) ? "open" : answeredIds.has(id) ? "cleared" : "missing";
    const { flow: repaired, dropped } = dropClearedQuestions(flow, stateOf, keep);
    let next = repaired;
    const currentId = next.ids[next.current];
    if (
      !next.sendImmediately &&
      currentId !== undefined &&
      !next.answered.includes(currentId) &&
      stateOf(currentId) === "missing"
    )
      next = advanceAnswerFlow(next, "skipped");
    if (next === flow) return;
    this.answerFlow = next;
    for (const id of dropped) this.forgetAnswerFlowCard(domain, id);
    const id = next.ids[next.current];
    const entry = waiting.find((candidate) => flowAskId(candidate) === id);
    if (entry !== undefined)
      this.selected = { kind: entry.recordKind, domain, id: entry.record.id };
  }

  queueFor(domain: string | undefined): QueuedAnswer[] {
    return domain === undefined ? [] : (this.answerQueues.get(domain) ?? []);
  }

  setQueue(domain: string, queue: QueuedAnswer[]) {
    if (queue.length === 0) this.answerQueues.delete(domain);
    else this.answerQueues.set(domain, queue);
  }

  // Unqueue answers and stop counting their questions as answered in the flow, the running motion's
  // target included, so the next reconcile treats them like any other question.
  forgetQueued(domain: string, ids: readonly string[]) {
    this.setQueue(
      domain,
      this.queueFor(domain).filter((entry) => !ids.includes(entry.id)),
    );
    const strip = (flow: AnswerFlow | undefined) =>
      flow === undefined || flow.domain !== domain
        ? flow
        : { ...flow, answered: flow.answered.filter((id) => !ids.includes(id)) };
    this.answerFlow = strip(this.answerFlow);
    const motion = this.answerFlowMotion;
    if (motion !== undefined)
      this.answerFlowMotion = { ...motion, targetFlow: strip(motion.targetFlow) };
  }

  // Drop queued answers whose question is gone (answered elsewhere, closed, or asked again), since
  // the CLI would refuse them. Waits while that domain's queue is being sent.
  pruneAnswerQueue(domain: string, document: DocumentState) {
    const queue = this.queueFor(domain);
    if (this.answerSending === domain || document.kind !== "loaded" || queue.length === 0) return;
    const waiting = new Map(
      waitingAsks(document.backlog).map((entry) => [flowAskId(entry), entry]),
    );
    const stale = staleQueuedAnswers(queue, (id) => {
      const entry = waiting.get(id);
      return entry === undefined ? undefined : draftKey(domain, flowItem(entry), entry.ask);
    });
    if (stale.length > 0) this.forgetQueued(domain, stale);
  }

  // Start the shown question's draft clean, or from its queued answer so it can be changed.
  restoreQueuedDraft() {
    this.clearDraft();
    const open = this.answering();
    const queued = this.queueFor(this.target()).find((entry) => entry.key === open?.draft.key);
    if (open === undefined || queued === undefined) return;
    this.draft = { ...open.draft, ...queued.draft };
    this.input?.set_value(queued.draft.text);
    this.noteInput?.set_value(queued.draft.note);
  }

  // Release what a dropped question held: its measured sizes and any size reported mid-motion.
  forgetAnswerFlowCard(domain: string, id: string) {
    const key = this.flowCardSizeKey(domain, id);
    this.answerFlowCardSizes.delete(key);
    this.answerFlowDeferredSizes.delete(key);
  }

  // One domain's document. A rejected read (permissions, too large) is unreadable.
  async readDomain(stateDir: string, domain: string, refresh: boolean): Promise<DomainRead> {
    const cached = this.docs.get(domain);
    // On herdr-doc no folder watch marks a cached document stale, so every load asks the CLI.
    if (this.backend === "herdr-doc") {
      const listed = await this.listCli(domain);
      if (listed.kind === "unreadable")
        return {
          document: { kind: "unreadable", reason: listed.reason },
          text: undefined,
          ended: undefined,
        };
      const row = listed.rows.find((candidate) => candidate.domain === domain);
      return this.listedRead(
        row ?? {
          domain,
          text: null,
          unreadable: null,
          coordinator: null,
          coordinatorLive: false,
          ended: [],
        },
      );
    }
    if (!refresh && !this.dirtyDocs.has(domain) && cached !== undefined)
      return { document: cached, text: this.rawDocs.get(domain), ended: undefined };
    try {
      const text = await readTextFile(documentPath(stateDir, domain));
      if (cached !== undefined && this.rawDocs.has(domain) && this.rawDocs.get(domain) === text)
        return { document: cached, text, ended: undefined };
      return { document: readDocument(text), text, ended: undefined };
    } catch (error) {
      return {
        document: { kind: "unreadable", reason: String(error) },
        text: undefined,
        ended: undefined,
      };
    }
  }

  // The domain list or one domain through `backlog list`; a failed or invalid read is unreadable,
  // with the CLI's message.
  async listCli(
    domain: string | undefined,
  ): Promise<{ kind: "loaded"; rows: ListedBacklog[] } | { kind: "unreadable"; reason: string }> {
    try {
      const { command, args } = backlogListCommand(home(), domain);
      const ran = await exec(command, args);
      if (ran.code !== 0)
        return { kind: "unreadable", reason: ran.stderr.trim() || `coordinate exited ${ran.code}` };
      const rows = backlogListOutput(ran.stdout);
      return rows === undefined
        ? { kind: "unreadable", reason: "coordinate printed no backlog listing" }
        : { kind: "loaded", rows };
    } catch (error) {
      return { kind: "unreadable", reason: `could not run coordinate: ${String(error)}` };
    }
  }

  // One listed domain as a read: its lease's terminal is kept, and every session its delegate
  // refs name is looked up in the ended records that came with it.
  listedRead(row: ListedBacklog): DomainRead {
    this.coordinators.set(row.domain, row.coordinator);
    this.coordinatorLeasesLive.set(row.domain, row.coordinatorLive);
    if (row.unreadable !== null)
      return {
        document: { kind: "unreadable", reason: row.unreadable },
        text: undefined,
        ended: [],
      };
    const cached = this.docs.get(row.domain);
    const document =
      cached !== undefined && this.rawDocs.get(row.domain) === row.text
        ? cached
        : readDocument(row.text);
    const found = new Map(row.ended);
    const ended =
      document.kind === "loaded"
        ? referencedSessions(document.backlog).map(
            (session) => [session, found.get(session)] as const,
          )
        : [];
    return { document, text: row.text, ended };
  }

  // A domain's backlog as last read, while it reads as a valid document.
  loadedBacklog(domain: string) {
    const doc = this.docs.get(domain);
    return doc?.kind === "loaded" ? doc.backlog : undefined;
  }

  // The items in every backlog read so far that wait on one item, named as its domain sees them.
  waitingOn(domain: string, id: string): string[] {
    return [...this.docs.values()].flatMap((doc) =>
      doc.kind === "loaded" ? blockedItems(doc.backlog, domain, id) : [],
    );
  }

  // Read the other backlogs the shown one's blockers name, so the Blocked group and Blocked by
  // know where each stands; a domain that cannot be read leaves its blockers Not read.
  loadBlockerDomains(stateDir: string, backlog: Backlog, refresh: boolean, cx: Context) {
    const domains = blockerDomains(backlog);
    if (domains.length === 0) return;
    cx.spawn(async (task) => {
      const reads = await Promise.all(
        domains.map(
          async (name) => [name, await this.readDomain(stateDir, name, refresh)] as const,
        ),
      );
      if (this.stateDir !== stateDir) return;
      for (const [name, read] of reads) this.cacheDomain(name, read);
      task.notify();
    });
  }

  // The coordinator terminal Open coordinator focuses for the shown domain, if any.
  coordinatorOf(domain: string | undefined, doc: DocumentState): string | undefined {
    if (domain === undefined || doc.kind !== "loaded") return undefined;
    const leased =
      this.backend === "herdr-doc"
        ? (this.coordinators.get(domain) ?? null)
        : (doc.backlog.lease?.address ?? null);
    return coordinatorTerminal(leased, terminals());
  }

  // Whether the domain has a live coordinator for answered-item labeling. A herdr-doc listing
  // carries leases across machines, so its non-null terminal is live globally even if not local.
  hasLiveCoordinator(domain: string, doc: DocumentState): boolean {
    if (this.backend === "herdr-doc") return this.coordinatorLeasesLive.get(domain) === true;
    return this.coordinatorOf(domain, doc) !== undefined;
  }

  // Whether the coordinator is visible locally, for the dot and Open coordinator affordance.
  isActive(domain: string): boolean {
    const doc = domain === this.domain ? this.doc : cachedDocument(this.docs, domain);
    return this.coordinatorOf(domain, doc) !== undefined;
  }

  // Focus the domain's coordinator. Herdr refuses while that machine's layout is unavailable.
  openCoordinator(terminal: string) {
    try {
      run("agent.focus", { terminal });
    } catch {
      // Nothing to show: the focus simply does not move.
    }
  }

  cacheDomain(domain: string, read: DomainRead) {
    this.docs.set(domain, read.document);
    if (read.text === undefined) this.rawDocs.delete(domain);
    else this.rawDocs.set(domain, read.text);
    this.dirtyDocs.delete(domain);
  }

  // Every domain document, listed through the shell, each read and summarized on its own so
  // one bad document only marks its own row.
  async list(stateDir: string, refresh: boolean, generation: number): Promise<ListingState> {
    if (this.backend === "herdr-doc") {
      const listed = await this.listCli(undefined);
      if (listed.kind === "unreadable") return listed;
      const live = terminals();
      const rows = listed.rows.map((row) => {
        const read = this.listedRead(row);
        if (generation === this.generation) this.cacheDomain(row.domain, read);
        if (read.ended !== undefined) this.ended = mergeEnded(this.ended, read.ended);
        const agents =
          read.document.kind === "loaded"
            ? countLiveDelegates(joinDelegates(read.document.backlog, live, this.ended, row.domain))
            : 0;
        return summarize(row.domain, read.document, agents);
      });
      return {
        kind: "loaded",
        domains: rows.filter((row): row is DomainSummary => row !== undefined),
      };
    }
    let names = this.knownDomains === undefined || refresh ? undefined : [...this.knownDomains];
    if (names === undefined) {
      try {
        const listed = await exec("sh", [
          "-c",
          LIST_SCRIPT,
          "coordinate-panel",
          backlogsDir(stateDir),
        ]);
        if (listed.code !== 0)
          return { kind: "unreadable", reason: listed.stderr.trim() || `sh exited ${listed.code}` };
        names = parseListing(listed.stdout);
      } catch (error) {
        return { kind: "unreadable", reason: String(error) };
      }
      this.knownDomains = [...names];
    }
    const live = terminals();
    const rows = await Promise.all(
      names.map(async (name) => {
        const read = await this.readDomain(stateDir, name, refresh);
        if (generation === this.generation) this.cacheDomain(name, read);
        const agents =
          read.document.kind === "loaded"
            ? countLiveDelegates(joinDelegates(read.document.backlog, live, this.ended, name))
            : 0;
        return summarize(name, read.document, agents);
      }),
    );
    return {
      kind: "loaded",
      domains: rows.filter((row): row is DomainSummary => row !== undefined),
    };
  }

  // Reload relevant JSON changes. A released/reclaimed watch or failure ends the loop; the timer
  // refreshes the current view and re-arms the watch.
  watchBacklogs(dir: string, cx: AsyncContext) {
    if (this.watched === dir) return;
    this.watch?.cancel();
    this.watched = dir;
    let current: FolderWatch;
    try {
      current = watchFolder(dir);
    } catch {
      this.watched = undefined;
      this.watch = undefined;
      return;
    }
    this.watch = current;
    cx.spawn(async (task) => {
      try {
        for (;;) {
          const changed = await current;
          if (this.watch !== current || changed.length === 0) break;
          current = watchFolder(dir);
          this.watch = current;
          const changes = changedBacklogDocuments(changed, dir);
          if (changes.all) {
            this.knownDomains = undefined;
            for (const domain of this.docs.keys()) this.dirtyDocs.add(domain);
            if (this.domain !== undefined) this.dirtyDocs.add(this.domain);
          } else if (changes.domains.length > 0) {
            const attentionNames = new Set(this.attentionDomainNames);
            const listedNames =
              this.knownDomains === undefined ? undefined : new Set(this.knownDomains);
            const reads = await Promise.all(
              changes.domains.map(
                async (domain) => [domain, await this.read(`${dir}/${domain}.json`)] as const,
              ),
            );
            for (const [domain, text] of reads) {
              if (text === null) {
                attentionNames.delete(domain);
                listedNames?.delete(domain);
              } else {
                attentionNames.add(domain);
                listedNames?.add(domain);
              }
              this.cacheDomain(domain, {
                document: readDocument(text),
                text,
                ended: undefined,
              });
            }
            this.attentionDomainNames = sortedNames(attentionNames);
            if (listedNames !== undefined) this.knownDomains = sortedNames(listedNames);
          }
          const domain = this.target();
          if (
            changes.all ||
            (domain === undefined ? changes.domains.length > 0 : changes.domains.includes(domain))
          )
            this.load(task);
          else if (changes.domains.length > 0 && this.stateDir !== undefined)
            this.loadPanelSnapshot(this.stateDir, domain, task);
        }
      } catch {
        // Fall through: the watch is gone either way.
      }
      if (this.watch !== current) return;
      this.watch = undefined;
      this.watched = undefined;
    });
  }

  // Watch only the state folders the panel shows. Backlogs have their own narrower watch above,
  // and wiki Git metadata is excluded from the current-domain wiki watch.
  watchSnapshotState(stateDir: string, cx: AsyncContext | Context) {
    const domain = this.target();
    const key = `${stateDir}\\0${domain ?? ""}`;
    if (this.snapshotStateWatched !== key) {
      for (const watch of this.snapshotStateWatches.values()) watch.cancel();
      this.snapshotStateWatches.clear();
      this.snapshotStateWatched = key;
    }
    for (const folder of ["ended", "capacity", "watch"] as const)
      this.watchSnapshotFolder(stateDir, `${stateDir}/${folder}`, folder, domain, key, cx);
    if (domain !== undefined)
      this.watchSnapshotFolder(stateDir, `${stateDir}/wiki/${domain}`, "wiki", domain, key, cx);
  }

  watchSnapshotFolder(
    stateDir: string,
    directory: string,
    folder: "ended" | "capacity" | "watch" | "wiki",
    domain: string | undefined,
    key: string,
    cx: AsyncContext | Context,
  ) {
    if (this.snapshotStateWatches.has(directory)) return;
    let current: FolderWatch;
    try {
      current = watchFolder(directory);
    } catch {
      return;
    }
    this.snapshotStateWatches.set(directory, current);
    cx.spawn(async (task) => {
      try {
        for (;;) {
          const changed = await current;
          if (this.snapshotStateWatches.get(directory) !== current || changed.length === 0) break;
          current = watchFolder(directory);
          this.snapshotStateWatches.set(directory, current);
          if (this.snapshotStateWatched !== key) return;
          const root = directory.replace(/\\/g, "/").replace(/\/+$/u, "");
          const files = changed.map((path) => path.replace(/\\/g, "/"));
          const relevant = files.some((path) => {
            if (path === root) return true;
            const relative = path.startsWith(`${root}/`) ? path.slice(root.length + 1) : "";
            if (folder === "wiki") return relative.endsWith(".md") && !relative.startsWith(".git/");
            if (relative.includes("/")) return false;
            return relative.endsWith(".json");
          });
          if (!relevant) continue;
          if (folder === "ended" && domain !== undefined) this.load(task);
          else this.loadPanelSnapshot(stateDir, domain, task);
          if (folder === "wiki" && domain !== undefined) this.loadWikiList(domain, task);
          task.notify();
        }
      } catch {
        // Fall through: the watch is gone either way.
      }
      if (this.snapshotStateWatches.get(directory) === current)
        this.snapshotStateWatches.delete(directory);
    });
  }

  // The policy file is a direct child of the configured state directory. Reload only for that
  // file or a directory event; backlog and ended-record changes do not alter editor state.
  watchHarnessPolicy(stateDir: string, cx: AsyncContext) {
    if (this.policyWatched === stateDir) return;
    this.policyWatch?.cancel();
    this.policyWatched = stateDir;
    let current = watchFolder(stateDir);
    this.policyWatch = current;
    cx.spawn(async (task) => {
      try {
        for (;;) {
          const changed = await current;
          if (this.policyWatch !== current || changed.length === 0) break;
          current = watchFolder(stateDir);
          this.policyWatch = current;
          if (changedHarnessPolicy(changed, stateDir)) {
            this.loadHarnessPolicy(stateDir, this.target(), task, true);
            this.loadPolicyOverrides(task);
          }
        }
      } catch {
        // Fall through: the watch is gone either way.
      }
      if (this.policyWatch !== current) return;
      this.policyWatch = undefined;
      this.policyWatched = undefined;
    });
  }

  loadHarnessPolicy(
    stateDir: string,
    domain: string | undefined,
    cx: Context,
    refresh = false,
    showLoading = false,
  ) {
    const scope = domain ?? "";
    const scopeChanged = this.policyScope !== scope || this.policyStateDir !== stateDir;
    if (!refresh && !scopeChanged) return;
    if (scopeChanged) {
      this.policyFailure = undefined;
      this.harnessPolicyBusy = false;
      this.harnessPolicyState = { kind: "loading" };
    } else if (showLoading) {
      this.harnessPolicyState = { kind: "loading" };
    }
    this.policyScope = scope;
    this.policyStateDir = stateDir;
    const generation = ++this.policyGeneration;
    cx.spawn(async (task) => {
      const state = await this.readHarnessPolicy(domain);
      if (
        generation !== this.policyGeneration ||
        this.policyScope !== (domain ?? "") ||
        this.policyStateDir !== stateDir
      )
        return;
      this.harnessPolicyState = state;
      this.rebasePolicyDraft(domain);
      task.notify();
    });
  }

  policyCwd(domain: string | undefined): string {
    if (domain === undefined) return home();
    const doc = domain === this.domain ? this.doc : cachedDocument(this.docs, domain);
    return doc.kind === "loaded" ? (doc.backlog.boundary.owned[0] ?? home()) : home();
  }

  async readHarnessPolicy(domain: string | undefined): Promise<HarnessPolicyState> {
    const { command, args } = harnessPolicyShowCommand(home(), domain);
    try {
      const ran = await exec(command, args);
      if (ran.code !== 0) return { kind: "error", message: harnessPolicyFailure(ran) };
      const view = harnessPolicyOutput(ran.stdout, domain);
      return view === undefined
        ? {
            kind: "error",
            message:
              "Coordinate returned invalid harness policy data. Update the Coordinate skill, then reopen this panel.",
          }
        : { kind: "loaded", view };
    } catch (failure) {
      return { kind: "error", message: `could not run coordinate: ${String(failure)}` };
    }
  }

  close() {
    this.fileReadGeneration += 1;
    this.watch?.cancel();
    for (const watch of this.snapshotStateWatches.values()) watch.cancel();
    this.snapshotStateWatches.clear();
    this.policyWatch?.cancel();
  }

  // The state folder and backend the coordinate config names.
  async readConfig(): Promise<{ stateDir: string; backend: StateBackend }> {
    const text = await this.read(configPath(home()));
    return { stateDir: stateDirOf(text, home()), backend: stateBackendOf(text) };
  }

  // A config that can't be read counts as absent.
  async read(path: string): Promise<string | null> {
    try {
      return await readTextFile(path);
    } catch {
      return null;
    }
  }

  foldKey(group: ItemGroup): string {
    return `${this.domain}:${group.status}`;
  }

  isOpen(group: ItemGroup): boolean {
    return this.folds.get(this.foldKey(group)) ?? !FOLDED_BY_DEFAULT.has(group.status);
  }

  toggleItemOrder(cx: Context) {
    this.itemOrder = this.itemOrder === "newest" ? "oldest" : "newest";
    cx.notify();
  }

  toggleFold(group: ItemGroup, cx: Context) {
    this.folds.set(this.foldKey(group), !this.isOpen(group));
    cx.notify();
  }

  open(item: Item, cx: Context) {
    if (this.domain === undefined) return;
    this.go({ kind: "item", domain: this.domain, id: item.id }, cx);
  }

  openWaiting(record: Item | Finding, askId: string, cx: Context) {
    const domain = this.target();
    if (domain === undefined) return;
    const doc = domain === this.domain ? this.doc : cachedDocument(this.docs, domain);
    if (doc.kind !== "loaded") return;
    const waiting = waitingAsks(doc.backlog);
    const selected = waiting.find(
      (entry) => entry.record.id === record.id && (entry.ask.id ?? entry.record.id) === askId,
    );
    if (selected === undefined) return;
    const selectedFlowId = flowAskId(selected);
    const ids = waiting.map(flowAskId);
    // The flow is a step from the screen left, as its record's detail: Back leaves the flow, and
    // Forward returns to that detail rather than the flow. Moving between cards records nothing.
    this.history = visitScreen(this.history, this.shownScreen(), {
      kind: selected.recordKind,
      domain,
      id: record.id,
    });
    this.invalidateAnswerFlowMotion();
    this.answerFlowCardSizes.clear();
    this.answerFlowViewport = undefined;
    this.answerFlow = startAnswerFlow(
      domain,
      ids,
      selectedFlowId,
      this.queueFor(domain).map((entry) => entry.id),
    );
    this.selected = { kind: selected.recordKind, domain, id: record.id };
    this.page = undefined;
    this.restoreQueuedDraft();
    cx.notify();
  }

  // Make the sizes reported during a motion the measured ones. Nothing remeasures a card whose
  // size already changed, so a stale size would outlive the content it measured.
  applyDeferredAnswerFlowSizes() {
    for (const [key, sizes] of this.answerFlowDeferredSizes) {
      const previous = this.answerFlowCardSizes.get(key) ?? {
        compact: undefined,
        expanded: undefined,
      };
      this.answerFlowCardSizes.set(key, {
        compact: sizes.compact ?? previous.compact,
        expanded: sizes.expanded ?? previous.expanded,
      });
    }
    this.answerFlowDeferredSizes.clear();
  }

  invalidateAnswerFlowMotion() {
    this.answerFlowMotionGeneration += 1;
    this.answerFlowMotion = undefined;
    this.applyDeferredAnswerFlowSizes();
  }

  flowCardSizeKey(domain: string, id: string) {
    return `${domain}\\0${id}`;
  }

  answerFlowCardMeasurement(domain: string, id: string, kind: "compact" | "expanded") {
    return this.answerFlowCardSizes.get(this.flowCardSizeKey(domain, id))?.[kind];
  }

  answerFlowReady(domain: string, ids: readonly string[]) {
    const viewport = this.answerFlowViewport;
    if (
      viewport === undefined ||
      viewport.domain !== domain ||
      viewport.width <= 0 ||
      viewport.height <= 0
    )
      return false;
    const tolerance = Math.max(1, viewport.width * 0.01);
    const expandedWidth = viewport.width * ANSWER_CAROUSEL.compactWidthRatio;
    const compactWidth = Math.max(1, expandedWidth - 2 * PANEL.padding);
    return [...ids, "done"].every((id) => {
      const compact = this.answerFlowCardMeasurement(domain, id, "compact");
      const expanded = this.answerFlowCardMeasurement(domain, id, "expanded");
      return (
        compact !== undefined &&
        expanded !== undefined &&
        Math.abs(compact.width - compactWidth) < tolerance &&
        Math.abs(expanded.width - expandedWidth) < tolerance
      );
    });
  }

  measureAnswerFlowViewport(domain: string, size: FlowCardMeasurement, cx: Context) {
    if (size.width <= 0 || size.height <= 0) return;
    const previous = this.answerFlowViewport;
    if (
      previous !== undefined &&
      previous.domain === domain &&
      Math.abs(previous.width - size.width) < 1 &&
      Math.abs(previous.height - size.height) < 1
    )
      return;
    this.answerFlowViewport = { domain, ...size };
    cx.notify();
  }

  measureAnswerFlowCard(
    domain: string,
    id: string,
    kind: "compact" | "expanded",
    size: FlowCardMeasurement,
    cx: Context,
  ) {
    if (size.width <= 0 || size.height <= 0) return;
    const key = this.flowCardSizeKey(domain, id);
    if (this.answerFlowMotion !== undefined) {
      this.answerFlowDeferredSizes.set(key, {
        ...(this.answerFlowDeferredSizes.get(key) ?? { compact: undefined, expanded: undefined }),
        [kind]: size,
      });
      return;
    }
    const previous = this.answerFlowCardSizes.get(key) ?? {
      compact: undefined,
      expanded: undefined,
    };
    const priorMeasurement = previous[kind];
    if (
      priorMeasurement !== undefined &&
      Math.abs(priorMeasurement.width - size.width) < 1 &&
      Math.abs(priorMeasurement.height - size.height) < 1
    )
      return;
    this.answerFlowCardSizes.set(key, { ...previous, [kind]: size });
    cx.notify();
  }

  setAnswerFlowSpeedMenuOpen(open: boolean, cx: Context) {
    if (this.answerFlow === undefined || this.answerFlowSpeedMenuOpen === open) return;
    this.answerFlowSpeedMenuOpen = open;
    if (open) {
      this.answerFlowSpeedActiveIndex = this.answerFlowSpeed;
      this.answerFlowSpeedMenuFocus.focus();
    } else this.answerFlowSpeedTriggerFocus.focus();
    cx.notify();
  }

  setAnswerFlowSpeed(index: number, cx: Context) {
    if (
      this.answerFlow === undefined ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= ANSWER_FLOW_SPEED_OPTIONS.length
    )
      return;
    this.answerFlowSpeed = index;
    this.answerFlowSpeedMenuOpen = false;
    this.answerFlowSpeedTriggerFocus.focus();
    cx.notify();
  }

  moveAnswerFlowSpeedMenu(delta: number, cx: Context) {
    if (!this.answerFlowSpeedMenuOpen) return;
    const count = ANSWER_FLOW_SPEED_OPTIONS.length;
    this.answerFlowSpeedActiveIndex = (this.answerFlowSpeedActiveIndex + delta + count) % count;
    cx.notify();
  }

  setAnswerFlowSpeedActiveIndex(index: number, cx: Context) {
    const count = ANSWER_FLOW_SPEED_OPTIONS.length;
    if (
      !this.answerFlowSpeedMenuOpen ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= count ||
      this.answerFlowSpeedActiveIndex === index
    )
      return;
    this.answerFlowSpeedActiveIndex = index;
    cx.notify();
  }

  scheduleAnswerFlowTransition(cx: Context, duration: number, generation: number) {
    cx.timer.after(duration, (tick) => {
      const motion = this.answerFlowMotion;
      if (motion === undefined || motion.generation !== generation) return;
      if (motion.action === "exit") {
        this.finishAnswerFlowExit(motion, tick);
        return;
      }
      const next = motion.targetFlow;
      if (next === undefined) return;
      this.answerFlow = next;
      const id = next.ids[next.current];
      const doc = this.flowDocument(next.domain);
      const entry =
        id === undefined || doc.kind !== "loaded"
          ? undefined
          : waitingAsks(doc.backlog).find((candidate) => flowAskId(candidate) === id);
      this.selected =
        entry === undefined
          ? undefined
          : { kind: entry.recordKind, domain: next.domain, id: entry.record.id };
      this.restoreQueuedDraft();
      this.answerFlowMotion = undefined;
      this.applyDeferredAnswerFlowSizes();
      this.reconcileAnswerFlow(next.domain, this.doc);
      tick.notify();
    });
  }

  // The document the flow's questions are read from.
  flowDocument(domain: string): DocumentState {
    return domain === this.domain ? this.doc : cachedDocument(this.docs, domain);
  }

  transitionAnswerFlow(action: AnswerFlowTransitionAction, cx: Context) {
    let flow = this.answerFlow;
    if (
      flow === undefined ||
      this.answerFlowMotion !== undefined ||
      this.answerSending !== undefined ||
      this.draft?.busy === true
    )
      return;
    // Repair the flow before choosing a target, so a question answered elsewhere is never the
    // card the motion lands on. The question being answered here is not one of those.
    const startedAt = flow.ids[flow.current];
    this.reconcileAnswerFlow(
      flow.domain,
      this.flowDocument(flow.domain),
      action === "answered" ? startedAt : undefined,
    );
    flow = this.answerFlow ?? flow;
    if (action !== "answered" && flow.ids[flow.current] !== startedAt) {
      cx.notify();
      return;
    }
    if (!flow.sendImmediately && !this.answerFlowReady(flow.domain, flow.ids)) return;
    let nextAction = action;
    let targetFlow: AnswerFlow | undefined;
    // Moving on from a question with a queued answer leaves it queued rather than skipping it.
    const queued = this.queueFor(flow.domain).some((entry) => entry.id === flow.ids[flow.current]);
    if (action === "skipped" && flow.sendImmediately) nextAction = "exit";
    else if (action === "skipped" && queued) targetFlow = stepAnswerFlow(flow);
    else if (action === "answered" || action === "skipped")
      targetFlow = advanceAnswerFlow(flow, action);
    else if (action === "back") {
      if (flow.current <= 0) nextAction = "exit";
      else targetFlow = { ...flow, current: flow.current - 1 };
    }
    if (nextAction !== "exit" && (targetFlow === undefined || targetFlow === flow)) return;
    const generation = ++this.answerFlowMotionGeneration;
    const durationMultiplier = ANSWER_FLOW_SPEED_OPTIONS[this.answerFlowSpeed]?.durationFactor ?? 1;
    const duration = ANSWER_CAROUSEL.transitionDuration * durationMultiplier;
    this.answerFlowMotion = {
      action: nextAction,
      generation,
      targetFlow,
      targetIndex: targetFlow?.current,
      duration,
      exiting: nextAction === "exit",
    };
    cx.notify();
    this.scheduleAnswerFlowTransition(cx, duration, generation);
  }

  finishAnswerFlowExit(motion: AnswerFlowTransition, cx: Context) {
    if (this.answerFlowMotion?.generation !== motion.generation) return;
    this.closeAnswerFlow(cx);
  }

  // Leave the flow for its domain's page, with the exit motion when the carousel can run one.
  leaveAnswerFlow(cx: Context) {
    this.transitionAnswerFlow("exit", cx);
    if (this.answerFlowMotion === undefined) this.closeAnswerFlow(cx);
  }

  closeAnswerFlow(cx: Context) {
    const domain = this.answerFlow?.domain;
    this.answerFlowMotion = undefined;
    this.answerFlowDeferredSizes.clear();
    this.answerFlow = undefined;
    this.clearDraft();
    this.selected = undefined;
    this.page = undefined;
    this.picked = domain;
    this.listed = false;
    cx.notify();
  }

  backAnswerFlow(cx: Context) {
    this.transitionAnswerFlow("back", cx);
  }

  skipAnswerFlow(cx: Context) {
    this.transitionAnswerFlow("skipped", cx);
  }

  openFinding(finding: Finding, cx: Context) {
    if (this.domain === undefined) return;
    this.go({ kind: "finding", domain: this.domain, id: finding.id }, cx);
  }

  // Forget the draft and empty the field, so another item or ask starts clean.
  clearDraft() {
    this.draft = undefined;
    this.input?.set_value("");
    this.noteInput?.set_value("");
    this.typing = false;
    this.noteTyping = false;
  }

  setTyping(typing: boolean, cx: Context) {
    this.typing = typing;
    cx.notify();
  }

  setNoteTyping(typing: boolean, cx: Context) {
    this.noteTyping = typing;
    cx.notify();
  }

  setStartNoteTyping(typing: boolean, cx: Context) {
    this.startNoteTyping = typing;
    cx.notify();
  }

  // The open ask and draft, taken from the active flow card or the item's first pending ask.
  answering():
    | {
        item: Item;
        recordId: string;
        recordKind: "item" | "finding";
        flowId: string;
        ask: Ask;
        draft: AnswerDraft;
      }
    | undefined {
    const domain = this.target();
    const doc = domain === this.domain ? this.doc : cachedDocument(this.docs, domain);
    if (domain === undefined || doc.kind !== "loaded") return undefined;
    const flowId =
      this.answerFlow?.domain === domain ? this.answerFlow.ids[this.answerFlow.current] : undefined;
    const waiting = waitingAsks(doc.backlog);
    const selected =
      flowId === undefined ? undefined : waiting.find((entry) => flowAskId(entry) === flowId);
    if (flowId !== undefined && selected === undefined) return undefined;
    const detail = flowId === undefined ? this.detail(domain, doc) : undefined;
    const active =
      selected ??
      (detail === undefined
        ? undefined
        : waiting.find((entry) => entry.recordKind === "item" && entry.record.id === detail.id));
    const item = active === undefined ? detail : flowItem(active);
    const ask = active?.ask ?? item?.asks?.[0] ?? (item?.ask == null ? undefined : item.ask);
    if (item === undefined || ask === undefined) return undefined;
    return {
      item,
      recordId: active?.record.id ?? item.id,
      recordKind: active?.recordKind ?? "item",
      flowId: active === undefined ? (ask.id ?? item.id) : flowAskId(active),
      ask,
      draft: draftFor(draftKey(domain, item, ask), ask, this.draft),
    };
  }

  choose(option: string, cx: Context) {
    const open = this.answering();
    if (this.answerFlowMotion !== undefined || open === undefined || open.draft.busy) return;
    this.draft = {
      ...open.draft,
      choice: open.draft.choice === option ? undefined : option,
      discuss: false,
      text: "",
      note: "",
      error: undefined,
    };
    this.input?.set_value("");
    this.noteInput?.set_value("");
    this.noteTyping = false;
    cx.notify();
  }

  discuss(cx: Context) {
    const open = this.answering();
    if (this.answerFlowMotion !== undefined || open === undefined || open.draft.busy) return;
    this.draft = {
      ...open.draft,
      choice: undefined,
      discuss: !open.draft.discuss,
      text: "",
      note: "",
      error: undefined,
    };
    this.input?.set_value("");
    this.noteInput?.set_value("");
    this.noteTyping = false;
    if (this.draft.discuss) this.input?.focus();
    cx.notify();
  }

  type(value: string, cx: Context) {
    const open = this.answering();
    if (
      this.answerFlowMotion !== undefined ||
      open === undefined ||
      open.draft.busy ||
      open.draft.text === value
    )
      return;
    this.draft = { ...open.draft, text: value, error: undefined };
    cx.notify();
  }

  typeNote(value: string, cx: Context) {
    const open = this.answering();
    if (
      this.answerFlowMotion !== undefined ||
      open === undefined ||
      open.draft.busy ||
      open.draft.choice !== undefined ||
      open.draft.discuss ||
      open.draft.note === value
    )
      return;
    this.draft = { ...open.draft, note: value, error: undefined };
    cx.notify();
  }

  // Record the draft's answer with the coordinate CLI. Success is exit 0 and nothing less: the
  // draft clears and the document is read again; any other end shows the CLI's message.
  answer(cx: Context) {
    const open = this.answering();
    if (
      this.answerFlowMotion !== undefined ||
      open === undefined ||
      open.draft.busy ||
      this.domain === undefined
    )
      return;
    const selected = chosenAnswer(open.draft);
    if (selected === undefined) return;
    const discussionNote = open.draft.text.replace(/\r\n|\r|\n/g, " ").trim();
    const answer =
      open.recordKind === "finding" && open.draft.discuss && discussionNote !== ""
        ? `Discuss: ${discussionNote}`
        : selected;
    const noteText =
      open.recordKind !== "item"
        ? ""
        : open.draft.choice !== undefined || open.draft.discuss
          ? open.draft.text
          : open.draft.note;
    const note = noteText.trim() || undefined;
    const { key } = open.draft;
    const domain = this.domain;
    const flow = this.answerFlow?.domain === domain ? this.answerFlow : undefined;
    if (flow !== undefined && this.answerSending !== undefined) return;
    if (flow?.sendImmediately === false) {
      const { choice, discuss, text, note: draftNote } = open.draft;
      this.setQueue(
        domain,
        queueAnswer(this.queueFor(domain), {
          id: open.flowId,
          recordId: open.recordId,
          recordKind: open.recordKind,
          askId: open.ask.id,
          key,
          answer,
          note,
          expectedAsk: JSON.stringify(open.ask),
          draft: { choice, discuss, text, note: draftNote },
        }),
      );
      this.transitionAnswerFlow("answered", cx);
      cx.notify();
      return;
    }
    const { command, args } = answerCommand(
      home(),
      domain,
      open.recordId,
      answer,
      note,
      JSON.stringify(open.ask),
      open.ask.id,
      open.recordKind,
    );
    this.draft = { ...open.draft, busy: true, error: undefined };
    cx.notify();
    cx.spawn(async (task) => {
      let error: string | undefined;
      try {
        const ran = await exec(command, args);
        if (ran.code !== 0) error = answerFailure(ran);
      } catch (failure) {
        error = `could not run coordinate: ${String(failure)}`;
      }
      if (this.draft?.key !== key) return;
      if (error === undefined) {
        this.clearDraft();
        if (flow !== undefined) {
          this.forgetQueued(domain, [open.flowId]);
          if (this.answerFlow?.domain === domain && this.target() === domain)
            this.leaveAnswerFlow(task);
        }
        this.load(task, true);
      } else this.draft = { ...this.draft, busy: false, error };
      task.notify();
    });
  }

  // The CLI closes a dismissed item. The single-question flow exits; the carousel drops its card.
  // A refusal shows inline and stays.
  dismissAnswerFlowItem(cx: Context) {
    const open = this.answering();
    if (
      this.answerFlow === undefined ||
      this.answerFlowMotion !== undefined ||
      this.answerSending !== undefined ||
      open === undefined ||
      open.recordKind !== "item" ||
      open.draft.busy ||
      this.domain === undefined ||
      !canDismissItem(open.item)
    )
      return;
    const { key } = open.draft;
    const domain = this.domain;
    const doc = this.doc.kind === "loaded" ? this.doc : cachedDocument(this.docs, domain);
    const clearIds = new Set(
      this.queueFor(domain)
        .filter((entry) => entry.recordKind === "item" && entry.recordId === open.recordId)
        .map((entry) => entry.id),
    );
    if (doc.kind === "loaded")
      for (const entry of waitingAsks(doc.backlog))
        if (entry.recordKind === "item" && entry.record.id === open.recordId)
          clearIds.add(flowAskId(entry));
    const { command, args } = dismissCommand(home(), this.domain, open.item.id);
    this.draft = { ...open.draft, busy: true, error: undefined };
    cx.notify();
    cx.spawn(async (task) => {
      let error: string | undefined;
      try {
        const ran = await exec(command, args);
        if (ran.code !== 0) error = answerFailure(ran);
      } catch (failure) {
        error = `could not run coordinate: ${String(failure)}`;
      }
      if (this.draft?.key !== key) return;
      if (error === undefined) {
        this.forgetQueued(domain, [...clearIds]);
        const flow = this.answerFlow;
        if (flow?.domain === domain && !flow.sendImmediately) {
          const ids = flow.ids.filter((id) => !clearIds.has(id));
          const currentId = flow.ids[flow.current];
          const current =
            currentId === undefined || clearIds.has(currentId)
              ? Math.min(flow.current, ids.length)
              : ids.indexOf(currentId);
          this.answerFlow = {
            ...flow,
            ids,
            current: current < 0 ? ids.length : current,
            answered: flow.answered.filter((id) => !clearIds.has(id)),
            skipped: flow.skipped.filter((id) => !clearIds.has(id)),
          };
        }
        this.clearDraft();
        if (flow?.domain === domain && flow.sendImmediately) this.leaveAnswerFlow(task);
        this.load(task, true);
      } else this.draft = { ...this.draft, busy: false, error };
      task.notify();
    });
  }

  // Record every queued answer for the flow's domain with the coordinate CLI, one at a time in queue
  // order. Each recorded answer leaves the queue; the first failure stops the send, keeps it and the
  // rest queued, and shows the CLI's message. When all are recorded the flow returns to the domain.
  sendAnswerQueue(cx: Context) {
    const flow = this.answerFlow;
    if (
      flow === undefined ||
      this.answerSending !== undefined ||
      this.answerFlowMotion !== undefined ||
      this.draft?.busy === true
    )
      return;
    const { domain } = flow;
    const entries = this.queueFor(domain);
    if (entries.length === 0) return;
    this.answerSending = domain;
    this.answerSendError = undefined;
    cx.notify();
    cx.spawn(async (task) => {
      let error: string | undefined;
      for (const entry of entries) {
        const { command, args } = answerCommand(
          home(),
          domain,
          entry.recordId,
          entry.answer,
          entry.note,
          entry.expectedAsk,
          entry.askId,
          entry.recordKind,
        );
        try {
          const ran = await exec(command, args);
          if (ran.code !== 0) error = answerFailure(ran);
        } catch (failure) {
          error = `could not run coordinate: ${String(failure)}`;
        }
        if (error !== undefined) break;
        this.setQueue(
          domain,
          this.queueFor(domain).filter((queued) => queued !== entry),
        );
      }
      this.answerSending = undefined;
      if (error !== undefined) this.answerSendError = { domain, message: error };
      else if (this.answerFlow?.domain === domain && this.target() === domain)
        this.leaveAnswerFlow(task);
      this.load(task, true);
      task.notify();
    });
  }

  // The answer row's model for the view, when the open item has an ask.
  answerModel(): AnswerModel | undefined {
    const open = this.answering();
    if (open === undefined) return undefined;
    const inFlow = this.answerFlow !== undefined && this.answerFlow.domain === this.domain;
    return {
      draft: open.draft,
      input: this.input,
      typing: this.typing,
      noteInput: open.recordKind === "item" ? this.noteInput : undefined,
      noteTyping: open.recordKind === "item" && this.noteTyping,
      choose: (option, cx) => this.choose(option, cx),
      discuss: (cx) => this.discuss(cx),
      submit: (cx) => this.answer(cx),
      skip: inFlow ? (cx) => this.skipAnswerFlow(cx) : undefined,
      dismiss:
        inFlow && open.recordKind === "item" && canDismissItem(open.item)
          ? (cx) => this.dismissAnswerFlowItem(cx)
          : undefined,
    };
  }

  answerFlowModel(): AnswerFlowModel | undefined {
    const flow = this.answerFlow;
    if (flow === undefined || flow.domain !== this.target()) return undefined;
    const doc = this.flowDocument(flow.domain);
    const backlog = doc.kind === "loaded" ? doc.backlog : undefined;
    const itemFor = (id: string) => (backlog === undefined ? undefined : flowItemFor(backlog, id));
    const cards: AnswerFlowModel["cards"] = flow.ids.map((id) => {
      const sizes = this.answerFlowCardSizes.get(this.flowCardSizeKey(flow.domain, id));
      return {
        id,
        item: itemFor(id),
        kind: "question" as const,
        compactHeight: sizes?.compact?.height,
        expandedHeight: sizes?.expanded?.height,
      };
    });
    if (!flow.sendImmediately) {
      const summarySizes = this.answerFlowCardSizes.get(this.flowCardSizeKey(flow.domain, "done"));
      cards.push({
        id: "done",
        item: undefined,
        kind: "summary",
        compactHeight: summarySizes?.compact?.height,
        expandedHeight: summarySizes?.expanded?.height,
      });
    }
    const motion = this.answerFlowMotion;
    const counts = motion?.targetFlow ?? flow;
    const queue = this.queueFor(flow.domain);
    return {
      domain: flow.domain,
      home: home(),
      links: this.idLinks(flow.domain, doc),
      sendImmediately: flow.sendImmediately,
      cards,
      currentIndex: flow.current,
      viewport:
        this.answerFlowViewport?.domain === flow.domain
          ? { width: this.answerFlowViewport.width, height: this.answerFlowViewport.height }
          : undefined,
      ready: flow.sendImmediately || this.answerFlowReady(flow.domain, flow.ids),
      motion:
        motion === undefined
          ? undefined
          : {
              targetIndex: motion.targetIndex,
              duration: motion.duration,
              exiting: motion.exiting,
            },
      speedIndex: this.answerFlowSpeed,
      speedMenuOpen: this.answerFlowSpeedMenuOpen,
      speedActiveIndex: this.answerFlowSpeedActiveIndex,
      speedTriggerFocus: this.answerFlowSpeedTriggerFocus,
      speedMenuFocus: this.answerFlowSpeedMenuFocus,
      setSpeedMenuOpen: (open, cx) => this.setAnswerFlowSpeedMenuOpen(open, cx),
      moveSpeedMenu: (delta, cx) => this.moveAnswerFlowSpeedMenu(delta, cx),
      setSpeedActiveIndex: (index, cx) => this.setAnswerFlowSpeedActiveIndex(index, cx),
      setSpeed: (index, cx) => this.setAnswerFlowSpeed(index, cx),
      measureViewport: (size, cx) => this.measureAnswerFlowViewport(flow.domain, size, cx),
      measure: (id, kind, size, cx) => this.measureAnswerFlowCard(flow.domain, id, kind, size, cx),
      position: Math.min(flow.current + 1, flow.ids.length),
      total: flow.ids.length,
      done: flow.current >= flow.ids.length,
      answeredCount: counts.answered.filter((id) => !queue.some((entry) => entry.id === id)).length,
      skippedCount: counts.skipped.length,
      queuedCount: queue.length,
      sending: this.answerSending === flow.domain,
      sendError:
        this.answerSendError?.domain === flow.domain ? this.answerSendError.message : undefined,
      send: (cx) => this.sendAnswerQueue(cx),
      answer: this.answerModel(),
      answerFor: (id) => (flow.ids[flow.current] === id ? this.answerModel() : undefined),
      back: (cx) => this.backAnswerFlow(cx),
      skip: (cx) => this.skipAnswerFlow(cx),
    };
  }

  beginBoundary(list: BoundaryList, cx: Context) {
    const domain = this.target();
    if (domain === undefined || this.boundaryBusy) return;
    this.boundaryEditing = { domain, list };
    this.boundaryError = undefined;
    this.boundaryInput?.set_value("");
    this.boundaryInput?.focus();
    cx.notify();
  }

  cancelBoundary(cx: Context) {
    this.boundaryEditing = undefined;
    this.boundaryError = undefined;
    this.boundaryInput?.set_value("");
    cx.notify();
  }

  applyBoundary(domain: string, boundary: NonNullable<ReturnType<typeof boundaryOutput>>) {
    const current = this.docs.get(domain) ?? (this.domain === domain ? this.doc : undefined);
    if (current?.kind !== "loaded") return;
    const updated: DocumentState = {
      ...current,
      backlog: { ...current.backlog, boundary },
    };
    this.docs.set(domain, updated);
    if (this.domain === domain) this.doc = updated;
  }

  addBoundary(cx: Context) {
    const editing = this.boundaryEditing;
    if (editing === undefined || this.boundaryBusy) return;
    const { domain, list } = editing;
    const path = this.boundaryInput?.value().trim() ?? "";
    if (path === "") {
      this.boundaryError = {
        domain,
        list,
        path: undefined,
        message: "refused: path must not be blank",
      };
      cx.notify();
      return;
    }
    this.runBoundary("add", list, path, domain, cx);
  }

  runBoundary(action: "add" | "rm", list: BoundaryList, path: string, domain: string, cx: Context) {
    const { command, args } = boundaryCommand(home(), domain, action, path, list === "adjacent");
    this.boundaryBusy = true;
    this.boundaryError = undefined;
    cx.notify();
    cx.spawn(async (task) => {
      let error: string | undefined;
      let boundary: ReturnType<typeof boundaryOutput>;
      try {
        const ran = await exec(command, args);
        if (ran.code !== 0)
          error = ran.stderr.trim() || ran.stdout.trim() || `coordinate exited ${ran.code}`;
        else boundary = boundaryOutput(ran.stdout);
      } catch (failure) {
        error = `could not run coordinate: ${String(failure)}`;
      }
      this.boundaryBusy = false;
      if (error === undefined) {
        if (boundary !== undefined) this.applyBoundary(domain, boundary);
        if (
          action === "add" &&
          this.boundaryEditing?.domain === domain &&
          this.boundaryEditing.list === list
        ) {
          this.boundaryEditing = undefined;
          this.boundaryInput?.set_value("");
        }
        this.load(task, true);
      } else {
        this.boundaryError = { domain, list, path, message: error };
      }
      task.notify();
    });
  }

  // Approve or Dismiss a finding with the coordinate CLI: promote makes it an item, dismiss closes
  // it as dismissed. A reload then shows it closed; a refusal shows inline and leaves it open.
  runFindingAction(action: "approve" | "dismiss", domain: string, finding: Finding, cx: Context) {
    if (this.findingAction?.running !== undefined || !canTriageFinding(finding)) return;
    const build = action === "approve" ? promoteFindingCommand : dismissFindingCommand;
    const { command, args } = build(home(), domain, finding.id);
    const running = { domain, id: finding.id, running: action, error: undefined };
    this.findingAction = running;
    cx.notify();
    cx.spawn(async (task) => {
      let error: string | undefined;
      try {
        const ran = await exec(command, args);
        if (ran.code !== 0) error = answerFailure(ran);
      } catch (failure) {
        error = `could not run coordinate: ${String(failure)}`;
      }
      if (this.findingAction !== running) return;
      this.findingAction =
        error === undefined ? undefined : { domain, id: finding.id, running: undefined, error };
      if (error === undefined) this.load(task, true);
      task.notify();
    });
  }

  findingActionsModel(
    domain: string | undefined,
    finding: Finding | undefined,
  ): FindingActionsModel | undefined {
    if (domain === undefined || finding === undefined || !canTriageFinding(finding))
      return undefined;
    const state =
      this.findingAction?.domain === domain && this.findingAction.id === finding.id
        ? this.findingAction
        : undefined;
    return {
      running: state?.running,
      busy: this.findingAction?.running !== undefined,
      error: state?.error,
      approve: (cx) => this.runFindingAction("approve", domain, finding, cx),
      dismiss: (cx) => this.runFindingAction("dismiss", domain, finding, cx),
    };
  }

  setPrMenuOpen(itemId: string, open: boolean, cx: Context) {
    const next = open ? itemId : undefined;
    if (this.prMenuItem === next || (!open && this.prMenuItem !== itemId)) return;
    this.prMenuItem = next;
    cx.notify();
  }

  // The Popover owns the press and dismissal; the View owns the controlled open state.
  setStatusMenuOpen(domain: string, item: Item, open: boolean, cx: Context) {
    if (this.actionRunning() || statusTargets(item).length === 0) return;
    const state =
      this.statusChange?.domain === domain && this.statusChange.id === item.id
        ? this.statusChange
        : undefined;
    if (open === (state?.open ?? false)) return;
    this.statusChange = { domain, id: item.id, open, running: undefined, error: state?.error };
    cx.notify();
  }

  // Set an item's status with the coordinate CLI, as a finding's actions do: a reload after exit 0
  // shows the new status, and a refusal shows inline and leaves the item as it was.
  changeStatus(domain: string, item: Item, status: ItemStatus, cx: Context) {
    if (this.actionRunning() || !statusTargets(item).includes(status)) return;
    const { command, args } =
      status === "dismissed"
        ? dismissCommand(home(), domain, item.id, "Dismissed from item detail")
        : statusCommand(home(), domain, item.id, status);
    const running = { domain, id: item.id, open: false, running: status, error: undefined };
    this.statusChange = running;
    cx.notify();
    cx.spawn(async (task) => {
      let error: string | undefined;
      try {
        const ran = await exec(command, args);
        if (ran.code !== 0) error = answerFailure(ran);
      } catch (failure) {
        error = `could not run coordinate: ${String(failure)}`;
      }
      if (this.statusChange !== running) return;
      this.statusChange =
        error === undefined
          ? undefined
          : { domain, id: item.id, open: false, running: undefined, error };
      if (error === undefined) this.load(task, true);
      task.notify();
    });
  }

  // Ask the domain's watcher to poll every PR subscription now, through the coordinate CLI. Exit 0
  // reloads; a refusal shows under the toolbar until the next press.
  recheckPrs(domain: string, cx: Context) {
    if (this.recheckRun?.running === true) return;
    const { command, args } = recheckCommand(home(), domain);
    const running = { domain, running: true, error: undefined };
    this.recheckRun = running;
    cx.notify();
    cx.spawn(async (task) => {
      let error: string | undefined;
      try {
        const ran = await exec(command, args);
        if (ran.code !== 0) error = answerFailure(ran);
      } catch (failure) {
        error = `could not run coordinate: ${String(failure)}`;
      }
      if (this.recheckRun !== running) return;
      this.recheckRun = error === undefined ? undefined : { domain, running: false, error };
      if (error === undefined) this.load(task, true);
      task.notify();
    });
  }

  // The toolbar's Recheck PR subscriptions: only for the focused domain, once its backlog is
  // loaded and holds a subscription or an open item linking a PR without one.
  recheckModel(current: string | undefined): RecheckModel | undefined {
    if (current === undefined) return undefined;
    const doc = current === this.domain ? this.doc : cachedDocument(this.docs, current);
    if (doc.kind !== "loaded") return undefined;
    const subscribed = (doc.backlog.prSubscriptions ?? []).map((entry) => entry.pr.toLowerCase());
    const unsubscribedLink = doc.backlog.items.some(
      (item) =>
        item.status !== "done" &&
        item.status !== "dismissed" &&
        (item.prs ?? []).some((ref) => !subscribed.includes(ref.toLowerCase())),
    );
    if (subscribed.length === 0 && !unsubscribedLink) return undefined;
    const state = this.recheckRun?.domain === current ? this.recheckRun : undefined;
    return {
      running: state?.running ?? false,
      error: state?.error,
      run: (cx) => this.recheckPrs(current, cx),
    };
  }

  // Whether Start or Change status is running: each leaves the other inert until it ends.
  actionRunning(): boolean {
    return this.statusChange?.running !== undefined || this.itemStart?.running === true;
  }

  // Ask the coordinator to start an item through the coordinate CLI. Exit 0 returns to the item's
  // domain page, as a step Back returns from, while its detail is still shown, and reloads to show
  // the pending request; a refusal shows inline and leaves the item as it was.
  startItem(domain: string, item: Item, cx: Context) {
    if (this.actionRunning() || !canStartItem(item) || item.startRequested !== undefined) return;
    const { command, args } = startCommand(
      home(),
      domain,
      item.id,
      this.startNoteInput?.value() ?? "",
    );
    const running = { domain, id: item.id, running: true, error: undefined };
    this.itemStart = running;
    this.statusChange = undefined;
    cx.notify();
    cx.spawn(async (task) => {
      let error: string | undefined;
      try {
        const ran = await exec(command, args);
        if (ran.code !== 0) error = answerFailure(ran);
      } catch (failure) {
        error = `could not run coordinate: ${String(failure)}`;
      }
      if (this.itemStart !== running) return;
      this.itemStart =
        error === undefined ? undefined : { domain, id: item.id, running: false, error };
      if (error === undefined) this.startNoteInput?.set_value("");
      const shown = this.shownScreen();
      if (
        error === undefined &&
        shown.kind === "item" &&
        shown.domain === domain &&
        shown.id === item.id
      )
        this.openDomain(domain, task);
      if (error === undefined) this.load(task, true);
      task.notify();
    });
  }

  startModel(domain: string | undefined, item: Item | undefined): StartModel | undefined {
    if (domain === undefined || item === undefined || !canStartItem(item)) return undefined;
    const state =
      this.itemStart?.domain === domain && this.itemStart.id === item.id
        ? this.itemStart
        : undefined;
    return {
      pending: item.startRequested?.at,
      running: state?.running ?? false,
      busy: this.actionRunning(),
      error: state?.error,
      noteInput: this.startNoteInput,
      noteTyping: this.startNoteTyping,
      start: (cx) => this.startItem(domain, item, cx),
    };
  }

  statusChangeModel(
    domain: string | undefined,
    item: Item | undefined,
  ): StatusChangeModel | undefined {
    if (domain === undefined || item === undefined) return undefined;
    const targets = statusTargets(item);
    if (targets.length === 0) return undefined;
    const state =
      this.statusChange?.domain === domain && this.statusChange.id === item.id
        ? this.statusChange
        : undefined;
    return {
      targets,
      open: state?.open ?? false,
      running: state?.running,
      busy: this.actionRunning(),
      error: state?.error,
      menuMaxHeight:
        this.detailViewportHeight === undefined
          ? undefined
          : this.detailViewportHeight / viewportScale(),
      measureViewport: (height, cx) => {
        if (height === this.detailViewportHeight) return;
        this.detailViewportHeight = height;
        cx.notify();
      },
      setOpen: (open, cx) => this.setStatusMenuOpen(domain, item, open, cx),
      change: (status, cx) => this.changeStatus(domain, item, status, cx),
    };
  }

  // Open the editor on a field with its current Markdown or text; another field's editor, pending
  // Delete? or refusal is dropped.
  beginFieldEdit(target: EditTarget, cx: Context) {
    const domain = this.target();
    const doc =
      domain === undefined
        ? undefined
        : (this.docs.get(domain) ?? (this.domain === domain ? this.doc : undefined));
    if (domain === undefined || doc?.kind !== "loaded" || this.fieldRunning !== undefined) return;
    const source = editSource(doc.backlog, target);
    if (source === undefined) return;
    this.fieldEdit = { domain, target, key: editKey(target) };
    this.fieldConfirm = undefined;
    this.fieldError = undefined;
    this.fieldInput?.set_value(source);
    this.fieldInput?.focus();
    cx.notify();
  }

  cancelFieldEdit(cx: Context) {
    if (this.fieldRunning !== undefined) return;
    this.fieldEdit = undefined;
    this.fieldConfirm = undefined;
    this.fieldError = undefined;
    cx.notify();
  }

  // Save the open editor's text through the CLI; the editor closes and the backlog reloads after
  // exit 0, and stays open with the CLI's message otherwise.
  saveFieldEdit(cx: Context) {
    const editing = this.fieldEdit;
    if (editing === undefined || this.fieldRunning !== undefined) return;
    const value = this.fieldInput?.value() ?? "";
    this.runFieldCommand(
      editing.domain,
      editing.key,
      editCommand(home(), editing.domain, editing.target, value),
      cx,
    );
  }

  // Delete asks first: the first press shows Delete? on the entry, its Delete runs the CLI.
  removeField(target: EditTarget, cx: Context) {
    const domain = this.target();
    if (domain === undefined || this.fieldRunning !== undefined) return;
    const key = editKey(target);
    const command = deleteCommand(home(), domain, target);
    if (command === undefined) return;
    if (this.fieldConfirm?.domain !== domain || this.fieldConfirm.key !== key) {
      this.fieldConfirm = { domain, target, key };
      this.fieldEdit = undefined;
      this.fieldError = undefined;
      cx.notify();
      return;
    }
    this.runFieldCommand(domain, key, command, cx);
  }

  runFieldCommand(
    domain: string,
    key: string,
    { command, args }: { command: string; args: string[] },
    cx: Context,
  ) {
    const running = { domain, key };
    this.fieldRunning = running;
    this.fieldError = undefined;
    cx.notify();
    cx.spawn(async (task) => {
      let error: string | undefined;
      try {
        const ran = await exec(command, args);
        if (ran.code !== 0) error = answerFailure(ran);
      } catch (failure) {
        error = `could not run coordinate: ${String(failure)}`;
      }
      if (this.fieldRunning !== running) return;
      this.fieldRunning = undefined;
      if (error === undefined) {
        this.fieldEdit = undefined;
        this.fieldConfirm = undefined;
        this.load(task, true);
      } else {
        this.fieldError = { domain, key, message: error };
      }
      task.notify();
    });
  }

  fieldEditModel(domain: string | undefined): FieldEditModel {
    const mine = <A extends { domain: string; key: string }>(state: A | undefined) =>
      domain !== undefined && state?.domain === domain ? state : undefined;
    const error = mine(this.fieldError);
    return {
      editing: mine(this.fieldEdit)?.key,
      input: this.fieldInput,
      confirming: mine(this.fieldConfirm)?.key,
      running: mine(this.fieldRunning)?.key,
      error: error === undefined ? undefined : { key: error.key, message: error.message },
      begin: (target, cx) => this.beginFieldEdit(target, cx),
      cancel: (cx) => this.cancelFieldEdit(cx),
      save: (cx) => this.saveFieldEdit(cx),
      remove: (target, cx) => this.removeField(target, cx),
    };
  }

  boundaryModel(domain: string | undefined): BoundaryModel {
    const editing = this.boundaryEditing;
    const error = this.boundaryError;
    return {
      domain: domain ?? "domains",
      editing: domain !== undefined && editing?.domain === domain ? editing.list : undefined,
      input: this.boundaryInput,
      busy: this.boundaryBusy,
      error: domain !== undefined && error?.domain === domain ? error : undefined,
      begin: (list, cx) => this.beginBoundary(list, cx),
      cancel: (cx) => this.cancelBoundary(cx),
    };
  }

  policyViewFor(domain: string | undefined) {
    if (
      this.policyScope !== (domain ?? "") ||
      this.policyStateDir !== this.stateDir ||
      this.harnessPolicyState.kind !== "loaded"
    )
      return undefined;
    const view = this.harnessPolicyState.view;
    if (domain === undefined) return view.domain === null ? view : undefined;
    return view.domain?.name === domain ? view : undefined;
  }

  // The shown scope's draft, for the tests and callers that only care about what is on screen.
  get harnessPolicyDraft(): HarnessPolicyDraft | undefined {
    return this.harnessPolicyDrafts.get(this.target() ?? "")?.draft;
  }

  // After a read of a scope, carry its draft onto the new revision when another scope's write
  // moved it; a change to this scope's own policy leaves the draft stale.
  rebasePolicyDraft(domain: string | undefined) {
    const entry = this.harnessPolicyDrafts.get(domain ?? "");
    const view = this.policyViewFor(domain);
    if (entry === undefined || view === undefined) return;
    this.harnessPolicyDrafts.set(domain ?? "", rebaseHarnessPolicyDraft(entry, view));
  }

  // The edit in progress for a scope: the stored draft, or one seeded from the policy as read.
  // Nothing is stored until a control changes it.
  currentPolicyDraft(domain: string | undefined): HarnessPolicyDraft | undefined {
    const stored = this.harnessPolicyDrafts.get(domain ?? "");
    if (stored !== undefined) return stored.draft;
    const view = this.policyViewFor(domain);
    return view === undefined ? undefined : seedHarnessPolicyDraft(view, domain);
  }

  // Whether the draft for a scope differs from the policy it was made against.
  policyDirty(domain: string | undefined): boolean {
    const entry = this.harnessPolicyDrafts.get(domain ?? "");
    return entry !== undefined && harnessPolicyDraftDirty(entry.base, entry.draft);
  }

  // Whether any scope, shown or not, has unsaved changes.
  anyPolicyDirty(): boolean {
    return [...this.harnessPolicyDrafts.values()].some((entry) =>
      harnessPolicyDraftDirty(entry.base, entry.draft),
    );
  }

  // The policy changed on disk since the draft was seeded.
  policyConflict(domain: string | undefined): boolean {
    const view = this.policyViewFor(domain);
    const entry = this.harnessPolicyDrafts.get(domain ?? "");
    return view !== undefined && entry !== undefined && entry.draft.revision !== view.revision;
  }

  // A control may change the draft when the scope is loaded, nothing is being saved, the draft
  // is not stale, and a domain is not inheriting.
  editablePolicyDraft(domain: string | undefined): HarnessPolicyDraft | undefined {
    if (domain !== this.target() || this.harnessPolicyBusy || this.policyConflict(domain))
      return undefined;
    return this.currentPolicyDraft(domain);
  }

  // A draft that is back to what is on disk is no draft at all, so a later change on disk is not
  // reported as a conflict with edits that are no longer there.
  storePolicyDraft(draft: HarnessPolicyDraft, cx: Context) {
    const view = this.policyViewFor(draft.domain);
    const key = draft.domain ?? "";
    if (view === undefined || !harnessPolicyDraftDirty(view, draft))
      this.harnessPolicyDrafts.delete(key);
    else this.harnessPolicyDrafts.set(key, { base: view, draft });
    this.policyFailure = undefined;
    this.policyRoleError = undefined;
    cx.notify();
  }

  toggleHarnessPolicy(domain: string | undefined, harness: DelegateHarness, cx: Context) {
    const draft = this.editablePolicyDraft(domain);
    if (draft === undefined || draft.inherit) return;
    const enabled = new Set(draft.selection.enabled);
    if (enabled.has(harness)) enabled.delete(harness);
    else enabled.add(harness);
    this.storePolicyDraft(
      {
        ...draft,
        selection: {
          ...draft.selection,
          enabled: (["pi", "claude"] as const).filter((entry) => enabled.has(entry)),
          default:
            draft.selection.default === harness && !enabled.has(harness)
              ? null
              : draft.selection.default,
        },
      },
      cx,
    );
  }

  setHarnessPolicyDefault(
    domain: string | undefined,
    defaultHarness: DelegateHarness | null,
    cx: Context,
  ) {
    const draft = this.editablePolicyDraft(domain);
    if (
      draft === undefined ||
      draft.inherit ||
      defaultHarness === draft.selection.default ||
      (defaultHarness !== null && !draft.selection.enabled.includes(defaultHarness))
    )
      return;
    this.storePolicyDraft(
      { ...draft, selection: { ...draft.selection, default: defaultHarness } },
      cx,
    );
  }

  // The machine rows edit the same draft: Any machine, one machine's switch, the default machine.
  editPolicyMachines(
    domain: string | undefined,
    change: (machines: MachineSelection, choices: string[]) => MachineSelection,
    cx: Context,
  ) {
    const draft = this.editablePolicyDraft(domain);
    const view = this.policyViewFor(domain);
    if (draft === undefined || draft.inherit || view === undefined) return;
    const choices = machineChoices(view.machines);
    const machines = change(machinesWithin(draft.selection.machines, choices), choices);
    if (machines === draft.selection.machines) return;
    this.storePolicyDraft({ ...draft, selection: { ...draft.selection, machines } }, cx);
  }

  // A role's model picker opens or closes as its Popover asks; opening one closes any other and
  // starts it with an empty filter.
  setPolicyModelMenu(role: string, harness: DelegateHarness, open: boolean, cx: Context) {
    const current = this.policyModelMenu;
    const shown = current?.role === role && current.harness === harness;
    if (!open) {
      if (shown) this.closePolicyModelMenu(cx);
      return;
    }
    if (shown || this.harnessPolicyBusy || this.policyConflict(this.target())) return;
    this.policyModelMenu = { role, harness };
    this.loadHarnessModelCatalog(cx);
    this.policyRoleError = undefined;
    this.policyCustomModelInput?.set_value("");
    this.policyModelFilterInput?.set_value("");
    this.policyModelFilterInput?.focus();
    cx.notify();
  }

  closePolicyModelMenu(cx: Context) {
    if (this.policyModelMenu === undefined) return;
    this.policyModelMenu = undefined;
    cx.notify();
  }

  setPolicyRoleModel(
    role: string,
    harness: DelegateHarness,
    model: string | undefined,
    cx: Context,
  ) {
    const draft = this.editablePolicyDraft(this.target());
    if (draft === undefined || draft.inherit) return;
    this.storePolicyDraft(
      { ...draft, selection: roleWithModel(draft.selection, role, harness, model) },
      cx,
    );
  }

  beginPolicyRoleRename(role: string, cx: Context) {
    const draft = this.editablePolicyDraft(this.target());
    if (
      draft === undefined ||
      draft.inherit ||
      !draft.selection.roles.some((entry) => entry.name === role)
    )
      return;
    this.policyRenamingRole = role;
    this.policyRoleError = undefined;
    this.policyRoleNameInput?.set_value(role);
    this.policyRoleDescriptionInput?.set_value(
      draft.selection.roles.find((entry) => entry.name === role)?.description ?? "",
    );
    this.policyRoleNameInput?.focus();
    cx.notify();
  }

  removePolicyRole(role: string, cx: Context) {
    const draft = this.editablePolicyDraft(this.target());
    if (
      draft === undefined ||
      draft.inherit ||
      !draft.selection.roles.some((entry) => entry.name === role)
    )
      return;
    this.storePolicyDraft({ ...draft, selection: roleWithRemoved(draft.selection, role) }, cx);
    if (this.policyModelMenu?.role === role) this.policyModelMenu = undefined;
    if (this.policyRenamingRole === role) this.cancelPolicyRoleRename(cx);
  }

  commitPolicyRoleName(cx: Context) {
    const draft = this.editablePolicyDraft(this.target());
    if (draft === undefined || draft.inherit) return;
    const name = this.policyRoleNameInput?.value().trim() ?? "";
    const description = this.policyRoleDescriptionInput?.value().trim() ?? "";
    const adding = this.policyRenamingRole === undefined;
    const selection = adding
      ? roleWithAdded(draft.selection, name, description)
      : roleWithEdited(
          draft.selection,
          this.policyRenamingRole!,
          name,
          description.length === 0 ? undefined : description,
        );
    if (selection === undefined) {
      this.policyRoleError =
        name.length === 0
          ? "Enter a role name."
          : !validDelegateRoleName(name) ||
              draft.selection.roles.some(
                (role) => role.name === name && role.name !== this.policyRenamingRole,
              )
            ? `Cannot use ${name}: use a unique lowercase kebab-case name up to 32 characters.`
            : adding && description.length === 0
              ? "Describe when a coordinator should choose this role."
              : "Keep the description to one line of up to 400 characters.";
      cx.notify();
      return;
    }
    this.policyRenamingRole = undefined;
    this.policyModelMenu = undefined;
    this.policyRoleError = undefined;
    this.policyRoleNameInput?.set_value("");
    this.policyRoleDescriptionInput?.set_value("");
    this.storePolicyDraft({ ...draft, selection }, cx);
  }

  cancelPolicyRoleRename(cx: Context) {
    this.policyRenamingRole = undefined;
    this.policyRoleError = undefined;
    this.policyRoleNameInput?.set_value("");
    this.policyRoleDescriptionInput?.set_value("");
    cx.notify();
  }

  applyCustomPolicyModel(cx: Context) {
    const target = this.policyModelMenu;
    const model = this.policyCustomModelInput?.value().trim() ?? "";
    if (target === undefined || model.length === 0 || model.length > 256 || /\s/.test(model)) {
      this.policyRoleError =
        "Enter a non-empty model ID without whitespace (up to 256 characters).";
      cx.notify();
      return;
    }
    this.setPolicyRoleModel(target.role, target.harness, model, cx);
    this.policyModelMenu = undefined;
    this.policyCustomModelInput?.set_value("");
    this.policyRoleError = undefined;
    cx.notify();
  }

  // The Inherit global switch is part of the draft: off keeps the effective policy as the
  // starting point for an override, on discards the override at save.
  setHarnessPolicyInherit(domain: string | undefined, inherit: boolean, cx: Context) {
    const draft = this.editablePolicyDraft(domain);
    if (domain === undefined || draft === undefined || draft.inherit === inherit) return;
    this.storePolicyDraft({ ...draft, inherit }, cx);
  }

  // Write the draft through the CLI with the revision it was read at.
  saveHarnessPolicy(domain: string | undefined, cx: Context) {
    if (domain !== this.target() || this.harnessPolicyBusy || this.policyConflict(domain)) return;
    const view = this.policyViewFor(domain);
    const draft = this.harnessPolicyDrafts.get(domain ?? "")?.draft;
    if (view === undefined || draft === undefined) return;
    const command = harnessPolicySaveCommand(home(), view, draft);
    if (command !== undefined) this.runHarnessPolicyMutation(domain, command, cx);
  }

  // Throw away the draft and read the policy again, as the Reload button does.
  reloadHarnessPolicy(domain: string | undefined, cx: Context) {
    if (domain !== this.target() || this.harnessPolicyBusy || this.stateDir === undefined) return;
    this.harnessPolicyDrafts.delete(domain ?? "");
    this.policyFailure = undefined;
    this.policyRoleError = undefined;
    this.policyModelMenu = undefined;
    this.policyRenamingRole = undefined;
    this.policyRoleNameInput?.set_value("");
    this.loadHarnessPolicy(this.stateDir, domain, cx, true, true);
    cx.notify();
  }

  closePolicyDialog() {
    if (this.policyDialog !== undefined) closeOverlay(this.policyDialog.overlay);
  }

  // Every way out of the dialog (Cancel, Escape, a click beside the window) goes through here:
  // with unsaved changes in any scope it asks first, and otherwise it closes at once. While a
  // save is running it does nothing.
  requestPolicyClose(cx: Context) {
    if (this.policyDialog === undefined || this.harnessPolicyBusy) return;
    if (this.anyPolicyDirty()) {
      this.policyDomainMenuOpen = false;
      this.policyConfirm = true;
      cx.notify();
      return;
    }
    this.performPolicyClose();
  }

  performPolicyClose() {
    this.policyConfirm = false;
    this.harnessPolicyDrafts.clear();
    this.policyModelMenu = undefined;
    this.policyRenamingRole = undefined;
    this.policyRoleError = undefined;
    this.closePolicyDialog();
  }

  keepEditingPolicy(cx: Context) {
    if (!this.policyConfirm) return;
    this.policyConfirm = false;
    this.policyDialogFocus?.focus();
    cx.notify();
  }

  discardPolicyChanges() {
    if (!this.policyConfirm) return;
    this.performPolicyClose();
  }

  // Show another scope in the dialog: the global defaults, or one domain.
  selectPolicyDomain(domain: string | undefined, cx: Context) {
    if (this.policyDialog === undefined || this.harnessPolicyBusy) return;
    this.policyDomainMenuOpen = false;
    if (domain === this.policyDialog.domain) {
      cx.notify();
      return;
    }
    this.switchPolicyScope(domain, cx);
  }

  switchPolicyScope(domain: string | undefined, cx: Context) {
    if (this.policyDialog === undefined) return;
    this.policyFailure = undefined;
    this.policyModelMenu = undefined;
    this.policyRenamingRole = undefined;
    this.policyRoleError = undefined;
    this.policyRoleNameInput?.set_value("");
    this.policyDialog = { ...this.policyDialog, domain };
    if (this.stateDir !== undefined) this.loadHarnessPolicy(this.stateDir, domain, cx);
    this.policyDialogFocus?.focus();
    cx.notify();
  }

  setPolicyPage(page: HarnessPolicyPage, cx: Context) {
    if (this.policyDialog === undefined || this.policyPage === page) return;
    this.policyPage = page;
    this.policyDomainMenuOpen = false;
    this.policyModelMenu = undefined;
    this.policyDialogFocus?.focus();
    cx.notify();
  }

  setPolicyDomainMenuOpen(open: boolean, cx: Context) {
    if (this.policyDialog === undefined || this.policyDomainMenuOpen === open) return;
    this.policyDomainMenuOpen = open;
    if (!open) this.policyDialogFocus?.focus();
    cx.notify();
  }

  runHarnessPolicyMutation(
    domain: string | undefined,
    command: { command: string; args: string[] },
    cx: Context,
  ) {
    const stateDir = this.stateDir;
    if (stateDir === undefined) return;
    const scope = domain ?? "";
    const current = () =>
      this.target() === domain && this.policyScope === scope && this.policyStateDir === stateDir;
    this.harnessPolicyBusy = true;
    this.policyFailure = undefined;
    cx.notify();
    cx.spawn(async (task) => {
      let failure: string | undefined;
      let stale = false;
      try {
        const ran = await exec(command.command, command.args);
        if (ran.code !== 0) {
          failure = harnessPolicyFailure(ran);
          stale = /stale harness policy revision/i.test(`${ran.stderr}\n${ran.stdout}`);
        }
      } catch (error) {
        failure = `could not run coordinate: ${String(error)}`;
      }
      if (failure === undefined) this.loadPolicyOverrides(task);
      if (!current()) return;
      if (failure === undefined) {
        this.harnessPolicyDrafts.delete(scope);
        this.policyFailure = undefined;
        this.harnessPolicyState = await this.readHarnessPolicy(domain);
      } else {
        this.policyFailure = { domain, message: failure };
        if (stale) {
          this.harnessPolicyState = await this.readHarnessPolicy(domain);
          this.rebasePolicyDraft(domain);
        }
      }
      if (!current()) return;
      this.harnessPolicyBusy = false;
      task.notify();
    });
  }

  harnessPolicyModel(domain: string | undefined): HarnessPolicyEditorModel {
    const inScope = this.policyScope === (domain ?? "") && this.policyStateDir === this.stateDir;
    const draft = inScope ? this.currentPolicyDraft(domain) : undefined;
    return {
      page: this.policyPage,
      setPage: (page, cx) => this.setPolicyPage(page, cx),
      scope: domain === undefined ? "global" : "domain",
      domain,
      domains: this.policyDomains,
      overrides: this.policyOverrides,
      overrideSelections: this.policyOverrideSelections,
      domainMenuOpen: this.policyDomainMenuOpen,
      state: inScope ? this.harnessPolicyState : { kind: "loading" as const },
      busy: inScope && this.harnessPolicyBusy,
      failure:
        this.policyFailure !== undefined && this.policyFailure.domain === domain
          ? this.policyFailure.message
          : undefined,
      draft,
      dirty: inScope && this.policyDirty(domain),
      conflict: inScope && this.policyConflict(domain),
      confirming: this.policyConfirm,
      focus: this.policyDialogFocus!,
      modelCatalog: this.harnessModelCatalogState,
      modelMenu: this.policyModelMenu,
      roleNameInput: this.policyRoleNameInput,
      roleDescriptionInput: this.policyRoleDescriptionInput,
      renamingRole: this.policyRenamingRole,
      roleError: this.policyRoleError,
      customModelInput: this.policyCustomModelInput,
      modelFilterInput: this.policyModelFilterInput,
      selectGlobal: (cx) => this.selectPolicyDomain(undefined, cx),
      selectDomain: (name, cx) => this.selectPolicyDomain(name, cx),
      setDomainMenuOpen: (open, cx) => this.setPolicyDomainMenuOpen(open, cx),
      toggle: (harness, cx) => this.toggleHarnessPolicy(domain, harness, cx),
      setDefault: (harness, cx) => this.setHarnessPolicyDefault(domain, harness, cx),
      setInherit: (inherit, cx) => this.setHarnessPolicyInherit(domain, inherit, cx),
      setAnyMachine: (any, cx) =>
        this.editPolicyMachines(
          domain,
          (machines, choices) => machinesWithAny(machines, any, choices),
          cx,
        ),
      toggleMachine: (name, cx) =>
        this.editPolicyMachines(domain, (machines) => machinesWithToggle(machines, name), cx),
      setDefaultMachine: (name, cx) =>
        this.editPolicyMachines(domain, (machines) => machinesWithDefault(machines, name), cx),
      setModelMenu: (role, harness, open, cx) => this.setPolicyModelMenu(role, harness, open, cx),
      closeModelMenu: (cx) => this.closePolicyModelMenu(cx),
      setRoleModel: (role, harness, model, cx) => this.setPolicyRoleModel(role, harness, model, cx),
      beginRenameRole: (role, cx) => this.beginPolicyRoleRename(role, cx),
      removeRole: (role, cx) => this.removePolicyRole(role, cx),
      commitRoleName: (cx) => this.commitPolicyRoleName(cx),
      cancelRoleName: (cx) => this.cancelPolicyRoleRename(cx),
      applyCustomModel: (cx) => this.applyCustomPolicyModel(cx),
      reload: (cx) => this.reloadHarnessPolicy(domain, cx),
      save: (cx) => this.saveHarnessPolicy(domain, cx),
      cancel: (cx) => this.requestPolicyClose(cx),
      keepEditing: (cx) => this.keepEditingPolicy(cx),
      discard: () => this.discardPolicyChanges(),
    };
  }

  // The open item as the document now has it, if it is still there.
  detail(domain: string | undefined, doc: DocumentState): Item | undefined {
    const selected = this.selected;
    if (selected?.kind !== "item" || selected.domain !== domain || doc.kind !== "loaded")
      return undefined;
    return doc.backlog.items.find((item) => item.id === selected.id);
  }

  // The open finding as the document now has it, if it is still there.
  findingDetail(domain: string | undefined, doc: DocumentState): Finding | undefined {
    const selected = this.selected;
    if (selected?.kind !== "finding" || selected.domain !== domain || doc.kind !== "loaded")
      return undefined;
    return doc.backlog.findings.find((finding) => finding.id === selected.id);
  }

  // The open wiki page while the domain's wiki still lists it, with its body once read.
  wikiPageDetail(
    domain: string | undefined,
  ): { page: WikiPage; body: string | undefined } | undefined {
    const selected = this.selected;
    if (selected?.kind !== "wiki-page" || selected.domain !== domain) return undefined;
    const page = this.wikis.get(selected.domain)?.find((entry) => entry.name === selected.id);
    if (page === undefined) return undefined;
    return { page, body: this.wikiBodies.get(`${selected.domain}\0${page.name}`) };
  }

  // The screen drawn: a detail only while its record is still in the document (or, for a wiki
  // page, in the domain's wiki list).
  screen(
    domain: string | undefined,
    item: Item | undefined,
    finding: Finding | undefined,
    page: DomainPage | undefined,
    wikiPage: WikiPage | undefined = undefined,
  ): Screen {
    if (domain === undefined) return { kind: "domains" };
    if (item !== undefined) return { kind: "item", domain, id: item.id };
    if (finding !== undefined) return { kind: "finding", domain, id: finding.id };
    if (wikiPage !== undefined) return { kind: "wiki-page", domain, name: wikiPage.name };
    if (page?.domain === domain) return page;
    return { kind: "domain", domain };
  }

  visibleRows(domain: string | undefined, group: string, total: number): number {
    const revealed =
      domain === this.paginationDomain
        ? (this.revealedRows.get(group) ?? ROW_PAGE_SIZE)
        : ROW_PAGE_SIZE;
    return Math.min(total, revealed);
  }

  askKey(domain: string | undefined, item: Item, index: number): string {
    return JSON.stringify([domain ?? null, item.id, index]);
  }

  toggleAsk(domain: string | undefined, item: Item, index: number, cx: Context) {
    const key = this.askKey(domain, item, index);
    if (this.expandedAsks.has(key)) this.expandedAsks.delete(key);
    else this.expandedAsks.add(key);
    cx.notify();
  }

  revealMore(domain: string | undefined, group: string, cx: Context) {
    if (domain !== this.paginationDomain) {
      this.paginationDomain = domain;
      this.revealedRows.clear();
    }
    this.revealedRows.set(group, (this.revealedRows.get(group) ?? ROW_PAGE_SIZE) + ROW_PAGE_SIZE);
    cx.notify();
  }

  // The shown domain's ids that prose links, and what opens the record a clicked one names.
  idLinks(domain: string | undefined, doc: DocumentState): IdLinks {
    const backlog = doc.kind === "loaded" ? doc.backlog : undefined;
    const statuses = (domain === undefined ? undefined : this.prStatuses.get(domain)) ?? new Map();
    return {
      known: doc.kind === "loaded" ? backlogIds(doc.backlog) : new Set(),
      open: (id, cx) => {
        if (domain !== undefined) this.openId(domain, doc, id, cx);
      },
      resolve: (token) =>
        resolveRef({ domain, backlog, statuses, other: (name) => this.loadedBacklog(name) }, token),
    };
  }

  // Open the record a prose link names: an item or finding's detail, or the Policies page with
  // enough rows revealed to show that policy.
  openId(domain: string, doc: DocumentState, id: string, cx: Context) {
    const qualified = /^([^:]+):(i\d+)$/.exec(id);
    if (qualified !== null) {
      const other = qualified[1]!;
      const item = { kind: "item" as const, domain: other, id: qualified[2]! };
      if (other === this.target()) {
        this.go(item, cx);
        return;
      }
      // Another backlog's item: open its domain, keeping the item selected across the load.
      this.openDomain(other, cx);
      this.selected = item;
      return;
    }
    if (!id.startsWith("p")) {
      this.go({ kind: id.startsWith("f") ? "finding" : "item", domain, id }, cx);
      return;
    }
    const index = doc.kind === "loaded" ? doc.backlog.policies.findIndex((p) => p.id === id) : -1;
    if (domain !== this.paginationDomain) {
      this.paginationDomain = domain;
      this.revealedRows.clear();
    }
    const needed = Math.ceil((index + 1) / ROW_PAGE_SIZE) * ROW_PAGE_SIZE;
    if (needed > (this.revealedRows.get("policies") ?? ROW_PAGE_SIZE))
      this.revealedRows.set("policies", needed);
    this.go({ kind: "policies", domain }, cx);
  }

  queuedFor(domain: string | undefined): QueuedEntry[] {
    return domain === undefined ? [] : (this.queues.get(domain) ?? []);
  }

  // The document's delegates joined to the terminals live now.
  delegates(domain: string | undefined, doc: DocumentState): DelegateJoin {
    if (domain === undefined || doc.kind !== "loaded")
      return { byItem: new Map(), byRetro: new Map(), unfiled: [] };
    return joinDelegates(doc.backlog, terminals(), this.ended, domain);
  }

  render(): Element {
    if (this.policyDialog !== undefined)
      return harnessPolicyDialog(
        theme() as Theme,
        this.harnessPolicyModel(this.policyDialog.domain),
      );
    const domain = this.target();
    const current = this.focusDomain();
    const doc = domain === this.domain ? this.doc : cachedDocument(this.docs, domain);
    const detail = this.detail(domain, doc);
    const coordinator = this.coordinatorOf(domain, doc);
    const finding = this.findingDetail(domain, doc);
    const wikiPage = this.wikiPageDetail(domain);
    const origin =
      finding?.from === null || finding === undefined || doc.kind !== "loaded"
        ? undefined
        : doc.backlog.items.find((item) => item.id === finding.from);
    const promotedId = finding === undefined ? undefined : promotedItemId(finding);
    const promoted =
      promotedId === undefined || doc.kind !== "loaded"
        ? undefined
        : doc.backlog.items.find((item) => item.id === promotedId);
    const flow = this.answerFlowModel();
    const trail =
      flow === undefined
        ? trailOf(this.screen(domain, detail, finding, this.page, wikiPage?.page))
        : (() => {
            const flowTrail = trailOf({
              kind: "item",
              domain: flow.domain,
              id:
                flow.cards[flow.currentIndex]?.item?.id ??
                flow.cards[flow.currentIndex]?.id ??
                "answer-flow",
            });
            const questionCrumb = flowTrail[flowTrail.length - 1]!;
            return [
              ...flowTrail.slice(0, -1),
              { ...questionCrumb, id: "crumb-answer-flow", label: "Questions", to: undefined },
            ];
          })();
    return panel(theme() as Theme, {
      domain,
      home: home(),
      links: this.idLinks(domain, doc),
      doc,
      listing: this.listing,
      domainOrder: this.domainOrder,
      toggleDomainOrder: (cx) => {
        this.domainOrder = this.domainOrder === "alphabetical" ? "recent" : "alphabetical";
        cx.notify();
      },
      isDomainGroupOpen: (presence) => !this.foldedDomains.has(presence),
      toggleDomainGroup: (presence, cx) => {
        if (!this.foldedDomains.delete(presence)) this.foldedDomains.add(presence);
        cx.notify();
      },
      isDomainOnline: (name) => this.hasLiveCoordinator(name, cachedDocument(this.docs, name)),
      cliFailure: this.cliFailure,
      trail,
      go: (screen, cx) => this.go(screen, cx),
      stepHistory: (direction, cx) => this.stepHistory(direction, cx),
      groups:
        doc.kind === "loaded"
          ? groupItems(doc.backlog, this.queuedFor(domain), this.itemOrder, (name) =>
              this.loadedBacklog(name),
            )
          : [],
      coordinatorLive: domain !== undefined && this.hasLiveCoordinator(domain, doc),
      itemOrder: this.itemOrder,
      toggleItemOrder: (cx) => this.toggleItemOrder(cx),
      queued: this.queuedFor(domain),
      outbox: domain === undefined ? [] : (this.outboxes.get(domain) ?? []),
      wiki: domain === undefined ? [] : (this.wikis.get(domain) ?? []),
      prStatuses: (domain === undefined ? undefined : this.prStatuses.get(domain)) ?? new Map(),
      prMenu: {
        openItem: this.prMenuItem,
        setOpen: (itemId, open, cx) => this.setPrMenuOpen(itemId, open, cx),
      },
      wikiPage,
      openWikiPage: (name, cx) => {
        if (domain !== undefined) this.go({ kind: "wiki-page", domain, name }, cx);
      },
      waiting: doc.kind === "loaded" ? waitingAsks(doc.backlog) : [],
      findings: doc.kind === "loaded" ? openFindings(doc.backlog) : [],
      page: this.page === undefined || this.page.domain !== domain ? undefined : this.page.kind,
      finding,
      origin,
      promoted,
      openFinding: (record, cx) => this.openFinding(record, cx),
      findingActions: this.findingActionsModel(domain, finding),
      delegates: this.delegates(domain, doc),
      openDomain: (name, cx) => this.openDomain(name, cx),
      isOpen: (group) => this.isOpen(group),
      toggle: (group, cx) => this.toggleFold(group, cx),
      visibleRows: (group, total) => this.visibleRows(domain, group, total),
      loadMore: (group, cx) => this.revealMore(domain, group, cx),
      blockers: (item) =>
        doc.kind === "loaded"
          ? blockerStates(item, doc.backlog, (name) => this.loadedBacklog(name))
          : [],
      blocks: (item) => (domain === undefined ? [] : this.waitingOn(domain, item.id)),
      detail,
      statusChange: this.statusChangeModel(domain, detail),
      start: this.startModel(domain, detail),
      open: (item, cx) => this.open(item, cx),
      openWaiting: (item, askId, cx) => this.openWaiting(item, askId, cx),
      answer: this.answerModel(),
      askExpanded: (item, index) => this.expandedAsks.has(this.askKey(domain, item, index)),
      toggleAsk: (item, index, cx) => this.toggleAsk(domain, item, index, cx),
      flow,
      boundary: this.boundaryModel(domain),
      edit: this.fieldEditModel(domain),
      openHarnessPolicy: () => this.openHarnessPolicyDialog(domain),
      openCoordinator:
        coordinator === undefined ? undefined : () => this.openCoordinator(coordinator),
      recheck: this.recheckModel(current),
      current,
      openCurrent: (cx) => {
        if (current !== undefined) this.openDomain(current, cx);
      },
      isActive: (name) => this.isActive(name),
    });
  }
}
