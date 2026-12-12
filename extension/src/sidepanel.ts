/**
 * Side Panel UI controller for the devhq extension.
 *
 * - Ultra-slim 2-bar header (~66px): Row 1 (brand icon + searchable Herdr
 *   session picker + connection + settings), Row 2 (`Terminal` | `Threads`
 *   workspace tabs + zoom + `Annotate`).
 * - Full-bleed live xterm.js terminal with zero Compact view, zero Pins drawer,
 *   and zero bottom composer footer.
 * - First-class full-height Annotation Threads inbox with clickable ticket
 *   links (`http://<host>:<port>/t/<slug>`) and inline thread replies.
 * - Strictly per-tab / per-origin session switching (`resolveTabSessionKey`) so
 *   switching between local projects (e.g. `:8558` vs `:8169`) never leaks one
 *   project's terminal or comments into another, while non-local tabs keep the
 *   last open terminal quietly attached.
 */
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { Terminal } from "@xterm/xterm";
import {
  isLocalOrLanHost,
  normalizePageKey,
  type AnnotationThread,
  type BlockedPromptSnapshot,
  type ChromeProjectSummary,
  type ChromeSessionSummary,
  type ChromeTaskSummary,
  type ChromeTerminalBackendInfo,
  type ChromeTicketSummary,
  type ChromeWorkspaceEntry,
} from "../../src/core/chrome-protocol";
import type { HarnessId } from "../../src/core/harness-id";
import { machineIconKind, machineTitle } from "../../src/core/machine-icon";
import { stripMarkdownInline } from "../../src/core/markdown";
import { renderAgentAccessStrip } from "./agent-access-ui";
import { createFileDrawer, renderThreadMarkdown, type FileOpenRequest } from "./file-drawer";
import { fileLinkProvider, parseFileTarget } from "./file-links";
import { diffListRows, THREAD_EXIT_MS, type ListSnapshot } from "./list-motion";
import type {
  AnnotationSendResponse,
  BgToPanelMessage,
  ExtensionStateSnapshot,
  PanelAnnotationDraft,
  PanelHubRequest,
  PanelHubResult,
  PanelHubResultFor,
  PanelToBgMessage,
  TaskChange,
} from "./messages";
import { createPanelAnnotator } from "./panel-annotator";
import { machineIconHtml, mountSeaView, seaTabBadge } from "./sea-view";
import { deckTabFor, groupSummary, nextTabToFocus, openTabIndex, type OpenTabIndex } from "./tab-focus";
import { createShotLightbox, renderShotStrip, ThreadShotCache, type ShotHub } from "./thread-shots";
import {
  annotateHostGrant,
  decideLiveTermAttachAction,
  enqueuePanelMessage,
  lanHostGrant,
  portReconnectDelayMs,
  SCREENSHOT_PERMISSION_ORIGINS,
  shouldAutoReconnectTerminal,
  shouldSendTermResize,
  termReconnectDelayMs,
  termReconnectStatusTone,
  type HostGrant,
} from "./resilience";
import {
  blockedPromptSig,
  clampTermFontSize,
  DEFAULT_EXT_DIR_POSIX,
  DEFAULT_EXT_DIR_WINDOWS,
  extensionUpdateCommands,
  findMatchingSavedHub,
  findProjectOrchestrator,
  formatInstalledVersion,
  formatTabHost,
  formatUpdateRange,
  groupAndFilterSessions,
  guessProjectForTab,
  isOrchestratorSession,
  isPlainShellSession,
  isRemoteSession,
  normalizeSavedHubs,
  promptOptionClass,
  promptRespondNotice,
  removeSavedHub,
  resolveTabSessionKey,
  sessionAddress,
  sessionBadgeKind,
  sessionMachineLabel,
  sessionSubtitle,
  sessionTitle,
  shortSessionLabel,
  TERM_FONT_DEFAULT,
  TERM_FONT_MAX,
  TERM_FONT_MIN,
  upsertSavedHub,
  type SavedHubProfile,
} from "./session-format";
import {
  encodeTerminalPaste,
  extractClipboardImage,
  extractDroppedImage,
  formatPastedFilePath,
  hasDraggedImageFile,
  resolvePasteImageMeta,
} from "./term-paste";
import { normalizeTermThemeId, resolveTermTheme, TERM_THEME_CHOICES, TERM_THEME_DEFAULT, type TermThemeId } from "./term-theme";
import {
  accumulateWheelSteps,
  computeWheelCell,
  createMouseModeStreamFilter,
  createProgramMouseState,
  encodeMouseWheelSequence,
  filterTerminalOutputChunk,
  isMouseTrackingActive,
  resetMouseModeStreamFilter,
  resetProgramMouseState,
} from "./term-wheel";
import {
  agentPlanLabel,
  filterThreadsByScope,
  filterThreadsForPanel,
  formatRelativeTime,
  formatThreadMessageAuthor,
  formatTicketStatusLabel,
  groupThreadsByTicket,
  humanTaskActions,
  isQueuedThread,
  pageThreadIndexMap,
  QUEUED_HINT,
  QUEUED_SEND_BLOCKED_TITLE,
  queuedReadyText,
  queuedSendBlocked,
  queuedThreadsForSession,
  summarizeThreadBadge,
  TASK_ACTION_LABELS,
  taskStatusLabel,
  tasksScopeTicket,
  threadHeadline,
  threadOrigin,
  threadPagePath,
  threadStatusLabel,
  threadTargetLabel,
  ticketTaskBoard,
  type ThreadScope,
  type ThreadScopeFilter,
  type ThreadViewMode,
  type TicketTaskBoard,
} from "./thread-format";

const STORAGE_PANEL_PREFS = "devhq_panel_prefs";
const STORAGE_SAVED_HUBS = "devhq_saved_hubs";
/** Slim scrollbar width shared between xterm.js 6's SmoothScrollableElement and FitAddon. */
const TERM_SCROLLBAR_WIDTH = 6;

let bgPort: chrome.runtime.Port | null = null;
let portReconnectAttempt = 0;
let portReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let pendingPortMessages: PanelToBgMessage[] = [];
let pageUnloading = false;

// ── DOM references ──────────────────────────────────────────────────────────
const updateToggle = document.querySelector("[data-update-toggle]") as HTMLButtonElement;
const connPill = document.querySelector("[data-conn-pill]") as HTMLButtonElement;
const connLabelEl = document.querySelector("[data-conn-label]") as HTMLSpanElement;
const settingsToggle = document.querySelector("[data-settings-toggle]") as HTMLButtonElement;
const settingsPaneEl = document.querySelector("[data-settings-pane]") as HTMLElement;
const settingsCloseBtn = document.querySelector("[data-settings-close]") as HTMLButtonElement;
const settingsConnBadge = document.querySelector("[data-settings-conn-badge]") as HTMLSpanElement;
const betaTagEl = document.querySelector("[data-beta-tag]") as HTMLSpanElement;
const buildMetaEl = document.querySelector("[data-build-meta]") as HTMLSpanElement;
const extIdRowEl = document.querySelector("[data-ext-id-row]") as HTMLDivElement;
const extIdEl = document.querySelector("[data-ext-id]") as HTMLSpanElement;
const shotPermBadgeEl = document.querySelector("[data-shot-perm-badge]") as HTMLSpanElement | null;
const enableScreenshotsBtn = document.querySelector("[data-enable-screenshots]") as HTMLButtonElement | null;
const shotPermHelpEl = document.querySelector("[data-shot-perm-help]") as HTMLParagraphElement | null;
const installStatusBtn = document.querySelector("[data-install-status]") as HTMLButtonElement;
const hostInput = document.querySelector("[data-host-input]") as HTMLInputElement;
const portInput = document.querySelector("[data-port-input]") as HTMLInputElement;
const tokenInput = document.querySelector("[data-token-input]") as HTMLInputElement;
const settingsReloadBtn = document.querySelector("[data-settings-reload]") as HTMLButtonElement;
const settingsSave = document.querySelector("[data-settings-save]") as HTMLButtonElement;
const hubSaveToggleBtn = document.querySelector("[data-hub-save-toggle]") as HTMLButtonElement;
const hubSaveFormEl = document.querySelector("[data-hub-save-form]") as HTMLDivElement;
const hubNameInput = document.querySelector("[data-hub-name-input]") as HTMLInputElement;
const hubSaveConfirmBtn = document.querySelector("[data-hub-save-confirm]") as HTMLButtonElement;
const hubSaveCancelBtn = document.querySelector("[data-hub-save-cancel]") as HTMLButtonElement;
const hubsCountEl = document.querySelector("[data-hubs-count]") as HTMLSpanElement;
const savedHubsEmptyEl = document.querySelector("[data-saved-hubs-empty]") as HTMLParagraphElement;
const savedHubsListEl = document.querySelector("[data-saved-hubs-list]") as HTMLDivElement;
const updatesSectionEl = document.querySelector('[data-settings-section="updates"]') as HTMLElement;
const updateUpToDateEl = document.querySelector("[data-update-uptodate]") as HTMLParagraphElement;
const updatePanelEl = document.querySelector("[data-update-panel]") as HTMLDivElement;
const updateBuildsEl = document.querySelector("[data-update-builds]") as HTMLSpanElement;
const cmdMacEl = document.querySelector("[data-cmd-mac]") as HTMLElement;
const cmdWinEl = document.querySelector("[data-cmd-win]") as HTMLElement;
const extDirInput = document.querySelector("[data-ext-dir-input]") as HTMLInputElement | null;
const copyMacBtn = document.querySelector("[data-copy-mac]") as HTMLButtonElement;
const copyWinBtn = document.querySelector("[data-copy-win]") as HTMLButtonElement;
const downloadZipLink = document.querySelector("[data-download-zip]") as HTMLAnchorElement;
const reloadExtBtn = document.querySelector("[data-reload-ext]") as HTMLButtonElement;
const backendRefreshBtn = document.querySelector("[data-backend-refresh]") as HTMLButtonElement;
const backendEmptyEl = document.querySelector("[data-backend-empty]") as HTMLParagraphElement;
const backendBodyEl = document.querySelector("[data-backend-body]") as HTMLDivElement;
const backendLabelEl = document.querySelector("[data-backend-label]") as HTMLSpanElement;
const backendVersionEl = document.querySelector("[data-backend-version]") as HTMLSpanElement;
const backendIdEl = document.querySelector("[data-backend-id]") as HTMLSpanElement;
const backendCapsEl = document.querySelector("[data-backend-caps]") as HTMLDivElement;
const backendDaemonEl = document.querySelector("[data-backend-daemon]") as HTMLDivElement;
const daemonPillEl = document.querySelector("[data-daemon-pill]") as HTMLSpanElement;
const daemonStatusTextEl = document.querySelector("[data-daemon-status-text]") as HTMLSpanElement;
const daemonHostRowEl = document.querySelector("[data-daemon-host-row]") as HTMLDivElement;
const daemonHostEl = document.querySelector("[data-daemon-host]") as HTMLSpanElement;
const daemonDetailRowEl = document.querySelector("[data-daemon-detail-row]") as HTMLDivElement;
const daemonDetailEl = document.querySelector("[data-daemon-detail]") as HTMLSpanElement;
const daemonActionBtn = document.querySelector("[data-daemon-action-btn]") as HTMLButtonElement;
const daemonFeedbackEl = document.querySelector("[data-daemon-feedback]") as HTMLParagraphElement;
const backendMachinesEl = document.querySelector("[data-backend-machines]") as HTMLDivElement;
const machinesCountEl = document.querySelector("[data-machines-count]") as HTMLSpanElement;
const machineAddToggleBtn = document.querySelector("[data-machine-add-toggle]") as HTMLButtonElement;
const machineAddFormEl = document.querySelector("[data-machine-add-form]") as HTMLDivElement;
const machineTargetInput = document.querySelector("[data-machine-target-input]") as HTMLInputElement;
const machineNameInput = document.querySelector("[data-machine-name-input]") as HTMLInputElement;
const machineAddSubmitBtn = document.querySelector("[data-machine-add-submit]") as HTMLButtonElement;
const machineAddInteractiveBtn = document.querySelector("[data-machine-add-interactive]") as HTMLButtonElement;
const machineAddCancelBtn = document.querySelector("[data-machine-add-cancel]") as HTMLButtonElement;
const machineAddAuthBox = document.querySelector("[data-machine-add-auth-box]") as HTMLDivElement;
const machineAddAuthMsg = document.querySelector("[data-machine-add-auth-msg]") as HTMLParagraphElement;
const machineAddOpenTermBtn = document.querySelector("[data-machine-add-open-term]") as HTMLButtonElement;
const machinesFeedbackEl = document.querySelector("[data-machines-feedback]") as HTMLParagraphElement;
const machinesEmptyEl = document.querySelector("[data-machines-empty]") as HTMLParagraphElement;
const machinesListEl = document.querySelector("[data-machines-list]") as HTMLDivElement;
const banner = document.querySelector("[data-banner]") as HTMLDivElement;

const sessionPickerEl = document.querySelector("[data-session-picker]") as HTMLDivElement;
const sessionTrigger = document.querySelector("[data-session-trigger]") as HTMLButtonElement;
const sessionDot = document.querySelector("[data-session-dot]") as HTMLSpanElement;
const sessionOrchBadge = document.querySelector("[data-session-orch]") as HTMLSpanElement;
const sessionShellBadge = document.querySelector("[data-session-shell]") as HTMLSpanElement;
const sessionHostBadge = document.querySelector("[data-session-host]") as HTMLSpanElement;
const sessionNameEl = document.querySelector("[data-session-name]") as HTMLSpanElement;
const sessionTicketBadge = document.querySelector("[data-session-ticket]") as HTMLSpanElement;
const sessionIdEl = document.querySelector("[data-session-id]") as HTMLSpanElement;
const sessionMenu = document.querySelector("[data-session-menu]") as HTMLDivElement;
const sessionSearch = document.querySelector("[data-session-search]") as HTMLInputElement;
const sessionListEl = document.querySelector("[data-session-list]") as HTMLDivElement;
const menuFootEl = document.querySelector("[data-menu-foot]") as HTMLDivElement;
const menuFootActionsEl = document.querySelector("[data-menu-foot-actions]") as HTMLDivElement;
const menuTermToggleBtn = document.querySelector("[data-menu-term-toggle]") as HTMLButtonElement;
const menuTermFormEl = document.querySelector("[data-menu-term-form]") as HTMLDivElement;
const menuTermMachineEl = document.querySelector("[data-menu-term-machine]") as HTMLSelectElement;
const menuTermModeEl = document.querySelector("[data-menu-term-mode]") as HTMLSelectElement;
const menuTermGoBtn = document.querySelector("[data-menu-term-go]") as HTMLButtonElement;
const menuTermCancelBtn = document.querySelector("[data-menu-term-cancel]") as HTMLButtonElement;
const menuOrchToggleBtn = document.querySelector("[data-menu-orch-toggle]") as HTMLButtonElement;
const menuOrchFormEl = document.querySelector("[data-menu-orch-form]") as HTMLDivElement;
const menuOrchSelectEl = document.querySelector("[data-menu-orch-select]") as HTMLSelectElement;
const menuOrchGoBtn = document.querySelector("[data-menu-orch-go]") as HTMLButtonElement;
const menuOrchCancelBtn = document.querySelector("[data-menu-orch-cancel]") as HTMLButtonElement;
const unbindBtn = document.querySelector("[data-unbind-btn]") as HTMLButtonElement;
const bindingMeta = document.querySelector("[data-binding-meta]") as HTMLDivElement;
const agentAccessEl = document.querySelector("[data-agent-access]") as HTMLDivElement;
const blockedBannerEl = document.querySelector("[data-blocked-banner]") as HTMLElement;
const blockedTitleEl = document.querySelector("[data-blocked-title]") as HTMLSpanElement;
const blockedRefreshBtn = document.querySelector("[data-blocked-refresh]") as HTMLButtonElement;
const blockedTerminalBtn = document.querySelector("[data-blocked-terminal]") as HTMLButtonElement;
const blockedExcerptEl = document.querySelector("[data-blocked-excerpt]") as HTMLPreElement;
const blockedNoteEl = document.querySelector("[data-blocked-note]") as HTMLParagraphElement;
const blockedOptionsEl = document.querySelector("[data-blocked-options]") as HTMLDivElement;
const blockedTextForm = document.querySelector("[data-blocked-text]") as HTMLFormElement;
const blockedTextInput = document.querySelector("[data-blocked-text-input]") as HTMLInputElement;
const blockedTextSendBtn = document.querySelector("[data-blocked-text-send]") as HTMLButtonElement;
const queuedReadyEl = document.querySelector("[data-queued-ready]") as HTMLDivElement;
const queuedReadyTextEl = document.querySelector("[data-queued-ready-text]") as HTMLSpanElement;
const queuedReadySendBtn = document.querySelector("[data-queued-ready-send]") as HTMLButtonElement;
const queuedReadyDismissBtn = document.querySelector("[data-queued-ready-dismiss]") as HTMLButtonElement;

const workspaceTabBtns = Array.from(document.querySelectorAll("[data-workspace-tab]")) as HTMLButtonElement[];
const threadCountEl = document.querySelector("[data-thread-count]") as HTMLSpanElement;
const threadsAnsweredDot = document.querySelector("[data-threads-answered-dot]") as HTMLSpanElement;
const zoomGroupEl = document.querySelector("[data-zoom-group]") as HTMLDivElement;
const zoomOutBtn = document.querySelector("[data-zoom-out]") as HTMLButtonElement;
const zoomResetBtn = document.querySelector("[data-zoom-reset]") as HTMLButtonElement;
const zoomInBtn = document.querySelector("[data-zoom-in]") as HTMLButtonElement;
const pickerBtn = document.querySelector("[data-picker-btn]") as HTMLButtonElement;
const pickerLabel = document.querySelector("[data-picker-label]") as HTMLSpanElement;

const terminalPane = document.querySelector("[data-terminal-pane]") as HTMLElement;
const herdrEmpty = document.querySelector("[data-herdr-empty]") as HTMLDivElement;
const herdrEmptyMsg = document.querySelector("[data-herdr-empty-msg]") as HTMLParagraphElement;
const orchLaunchEl = document.querySelector("[data-orch-launch]") as HTMLDivElement;
const orchProjectSelect = document.querySelector("[data-orch-project]") as HTMLSelectElement;
const orchStartBtn = document.querySelector("[data-orch-start]") as HTMLButtonElement;
const termWrap = document.querySelector("[data-term-wrap]") as HTMLDivElement;
const termStatusEl = document.querySelector("[data-term-status]") as HTMLDivElement;
const termBox = document.querySelector("[data-term-box]") as HTMLDivElement;
const workspaceEl = document.querySelector("[data-workspace]") as HTMLElement;
const termUploadPillEl = document.querySelector("[data-term-upload-pill]") as HTMLDivElement;
const termDropOverlayEl = document.querySelector("[data-term-drop-overlay]") as HTMLDivElement;

const threadsPaneEl = document.querySelector("[data-threads-pane]") as HTMLElement;
const threadStatusBtns = Array.from(document.querySelectorAll("[data-thread-status]")) as HTMLButtonElement[];
const threadScopeGroup = document.querySelector("[data-thread-scope-group]") as HTMLDivElement;
const threadScopeBtns = Array.from(document.querySelectorAll("[data-thread-scope]")) as HTMLButtonElement[];
const threadViewBtns = Array.from(document.querySelectorAll("[data-thread-view]")) as HTMLButtonElement[];
const threadActiveNEl = document.querySelector("[data-thread-active-n]") as HTMLSpanElement;
const threadResolvedNEl = document.querySelector("[data-thread-resolved-n]") as HTMLSpanElement;
const threadsEmptyEl = document.querySelector("[data-threads-empty]") as HTMLDivElement;
const threadsListEl = document.querySelector("[data-threads-list]") as HTMLDivElement;
const threadViewGroup = document.querySelector("[data-thread-view-group]") as HTMLDivElement;
const wsBannerEl = document.querySelector("[data-ws-banner]") as HTMLDivElement;

const seaPaneEl = document.querySelector("[data-sea-pane]") as HTMLElement;
const seaRootEl = document.querySelector("[data-sea-root]") as HTMLDivElement;
const seaCountEl = document.querySelector("[data-sea-count]") as HTMLSpanElement;
const panelInspectBtn = document.querySelector("[data-panel-inspect]") as HTMLButtonElement;
const waitingAlertsToggle = document.querySelector("[data-waiting-alerts-toggle]") as HTMLInputElement;
const termThemeSelect = document.querySelector("[data-term-theme-select]") as HTMLSelectElement;
const waitingAlertsTestBtn = document.querySelector("[data-waiting-alerts-test]") as HTMLButtonElement;
const panelAnnotateToggle = document.querySelector("[data-panel-annotate-toggle]") as HTMLInputElement;
const sidePanelModeBtns = Array.from(document.querySelectorAll("[data-side-panel-mode]")) as HTMLButtonElement[];
const panelAnnotateActions = document.querySelector("[data-panel-annotate-actions]") as HTMLDivElement;
const panelAnnotateStartBtn = document.querySelector("[data-panel-annotate-start]") as HTMLButtonElement;

const toastEl = document.querySelector("[data-toast]") as HTMLDivElement;

type WorkspaceTab = "terminal" | "threads" | "sea" | "settings";
type BodyTab = Exclude<WorkspaceTab, "settings">;

let state: ExtensionStateSnapshot | null = null;
let chosenSessionKey: string | null = null;
let lastActiveTabId: number | null = null;
let lastActivePageKey = "";
let lastObservedOrigin = "";
let workspaceTab: WorkspaceTab = "terminal";
let previousWorkspaceTab: BodyTab = "terminal";
let autoOpenedSettingsForConn: string | null = null;
let savedHubs: SavedHubProfile[] = [];
let hubSaveFormOpen = false;
let termFontSize = TERM_FONT_DEFAULT;
let termThemeId: TermThemeId = TERM_THEME_DEFAULT;
const isWindowsClient = typeof navigator !== "undefined" && /win/i.test(navigator.platform || navigator.userAgent || "");
let extInstallDir = isWindowsClient ? DEFAULT_EXT_DIR_WINDOWS : DEFAULT_EXT_DIR_POSIX;
let threadStatusFilter: "active" | "resolved" = "active";
let threadScopeFilter: ThreadScope = "page";
let threadViewMode: ThreadViewMode = "list";
let expandedThreadId: string | null = null;
let lastSentSelectedThreadId: string | null = null;
let lastSentHoveredThreadId: string | null = null;
let pendingFocusReplyThreadId: string | null = null;
let pendingReply: { requestId: string; threadId: string } | null = null;
let pendingThreadMutation: { requestId: string; threadId: string; action: "link" | "split" } | null = null;
const threadReplyDrafts = new Map<string, string>();
let lastThreadsRenderKey = "";
/** The Tasks list's last drawing, and the threads still sliding into it (list-motion.ts). */
let lastThreadRows: ListSnapshot | null = null;
let enteringThreads: ReadonlyMap<string, number> = new Map();
// The Tasks tab on a workspace's tab: scoped to its ticket unless every ticket is requested.
let tasksShowAllTickets = false;
/** The workspace the Tasks tab last scoped to: another one puts the scope back on its ticket. */
let tasksScopedWorkspaceUid: string | null = null;
let addTaskDraft = "";
let addTaskPending = false;
/** Tasks with a status change or reply on its way to the hub. */
const tasksChanging = new Set<string>();
let openTaskReplyId: string | null = null;
const taskReplyDrafts = new Map<string, string>();
/** His own fold of a ticket's agent plan, kept across renders; null follows the plan (open while it moves or is stuck). */
let agentPlanFold: { ticketSlug: string; open: boolean } | null = null;

// Searchable session menu state
let menuOpen = false;
let menuQuery = "";
let menuActiveIndex = 0;
let flatMenuSessions: ChromeSessionSummary[] = [];
let menuFooterMode: "none" | "term" | "orch" = "none";

// 1-click orchestrator & new-terminal launcher state
let pendingOrchStart: { requestId: string; project: string } | null = null;
let selectedOrchProject: string | null = null;
let lastOrchTabOrigin = "";
let pendingTermLaunch: { requestId: string; machine: string | null; mode: string } | null = null;
let selectedLaunchMachine = "";
let selectedLaunchMode: "shell" | HarnessId = "shell";

// Phase 2 Settings Host & Daemon control state
let pendingBackendAction: { requestId: string; kind: string; label: string; target?: string; name?: string } | null = null;
let daemonFeedback: { tone: "info" | "warn" | "error"; text: string } | null = null;
let machinesFeedback: { tone: "info" | "warn" | "error"; text: string } | null = null;
let machineAddOpen = false;
let machineAddNeedsAuth: { target: string; name?: string; message: string } | null = null;
let renamingMachine: string | null = null;
let renameDraft = "";
let confirmRemoveMachine: string | null = null;
let lastMachinesRenderKey = "";
let lastBindingMetaSig = "";
let screenshotPermissionGranted: boolean | null = null;
let screenshotPermissionDeclined = false;

let toastTimer: ReturnType<typeof setTimeout> | null = null;

// Sea tab: project changes on their way to the hub (requestId → terminal), and the Harbor's fold.
const pendingProjectMaps = new Map<string, string>();
let harborOpen = true;

// Developer: the panel annotating itself (Settings → Annotate panel), and its sends awaiting the hub.
const STORAGE_PANEL_ANNOTATE = "devhq_panel_annotate";
let panelAnnotateEnabled = false;
const pendingPanelAnnotations = new Map<string, (res: AnnotationSendResponse) => void>();

// Requests the hub answers through the background (askHub), by requestId; null: the background went away first.
const pendingHubRequests = new Map<string, (res: PanelHubResult | null) => void>();

// Blocked Prompt Banner: the prompt the active session waits on (keyed by blockedPromptSig), and his answer in flight.
// `answered` holds its buttons until the session moves on (or he refreshes), so one prompt is never answered twice.
let blockedPrompt: {
  sig: string;
  sessionKey: string;
  prompt: BlockedPromptSnapshot | null;
  error: string | null;
  loading: boolean;
  answered: boolean;
} | null = null;
let promptAnswerInFlight = false;
let lastBlockedBannerSig = "";
// The session whose prompt he just answered from the banner: its queued comments are offered for sending.
let answeredSessionKey: string | null = null;
// Queued threads being sent, on his click only (#48): every Send button waits while one is in flight.
let deliveringQueued = false;

// Live terminal controller state
const TERM_PASTE_CHUNK_BYTES = 16 << 10;
const TERM_COLOUR_QUERIES = [4, 10, 11, 12] as const;

type TermGrid = { cols: number; rows: number };

let termReconnectAttempt = 0;
let termReconnectSessionKey: string | null = null;
let termReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let lastTermStatusSig = "";
let termStatusRefitRaf: number | null = null;
let termUploadInFlight = 0;
let termDragDepth = 0;

let liveTerm: {
  sessionKey: string;
  target: string;
  label: string;
  term: Terminal;
  fit: FitAddon;
  ws: WebSocket;
  stream: number;
  mine: TermGrid | null;
  grid: TermGrid | null;
  pendingResize: TermGrid | null;
  pendingResizeTimer: ReturnType<typeof setTimeout> | null;
  paused: boolean;
  detached: boolean;
  autoReconnectBlocked: boolean;
  canReconnect: boolean;
  statusMessage: string | null;
  statusTone: "info" | "warn" | "error";
  pendingCredit: number;
  creditTimer: ReturnType<typeof setTimeout> | null;
  fitTimer: ReturnType<typeof setTimeout> | null;
  observer: ResizeObserver;
} | null = null;

const enc = new TextEncoder();

function clearPendingInFlightRequests(): void {
  let cleared = false;
  if (pendingReply !== null) {
    pendingReply = null;
    cleared = true;
  }
  if (pendingThreadMutation !== null) {
    pendingThreadMutation = null;
    cleared = true;
  }
  if (pendingOrchStart !== null) {
    pendingOrchStart = null;
    cleared = true;
  }
  if (pendingTermLaunch !== null) {
    pendingTermLaunch = null;
    cleared = true;
  }
  if (pendingBackendAction !== null) {
    pendingBackendAction = null;
    cleared = true;
  }
  if (pendingProjectMaps.size > 0) {
    pendingProjectMaps.clear();
    cleared = true;
  }
  for (const [id, resolve] of pendingPanelAnnotations) {
    pendingPanelAnnotations.delete(id);
    resolve({ ok: false, status: "error", message: "Lost the extension's background worker — try again." });
  }
  for (const [id, resolve] of pendingHubRequests) {
    pendingHubRequests.delete(id);
    resolve(null);
  }
  if (cleared) {
    lastThreadsRenderKey = "";
    lastMachinesRenderKey = "";
    render();
  }
}

function schedulePortReconnect(): void {
  if (pageUnloading || portReconnectTimer || bgPort) return;
  const delay = portReconnectDelayMs(portReconnectAttempt++);
  portReconnectTimer = setTimeout(() => {
    portReconnectTimer = null;
    connectBgPort(true);
  }, delay);
}

function flushPortQueue(): boolean {
  while (bgPort && pendingPortMessages.length > 0) {
    const next = pendingPortMessages[0];
    try {
      bgPort.postMessage(next);
      pendingPortMessages.shift();
    } catch {
      bgPort = null;
      schedulePortReconnect();
      return false;
    }
  }
  return true;
}

function connectBgPort(isReconnect: boolean): void {
  if (pageUnloading || bgPort) return;
  if (portReconnectTimer) {
    clearTimeout(portReconnectTimer);
    portReconnectTimer = null;
  }
  let nextPort: chrome.runtime.Port;
  try {
    nextPort = chrome.runtime.connect({ name: "devhq-sidepanel" });
  } catch {
    schedulePortReconnect();
    return;
  }
  bgPort = nextPort;
  nextPort.onMessage.addListener((msg: BgToPanelMessage) => {
    if (bgPort !== nextPort) return;
    portReconnectAttempt = 0;
    handleBgMessage(msg);
  });
  nextPort.onDisconnect.addListener(() => {
    if (bgPort !== nextPort) return;
    bgPort = null;
    clearPendingInFlightRequests();
    schedulePortReconnect();
  });

  const hadQueuedStateGet = pendingPortMessages.some((m) => m.type === "STATE_GET");
  const flushed = flushPortQueue();
  if (flushed && isReconnect && !hadQueuedStateGet && bgPort === nextPort) {
    try {
      nextPort.postMessage({ type: "STATE_GET" } satisfies PanelToBgMessage);
    } catch {
      bgPort = null;
      pendingPortMessages = enqueuePanelMessage(pendingPortMessages, { type: "STATE_GET" });
      schedulePortReconnect();
    }
  }
}

function post(msg: PanelToBgMessage): void {
  if (!bgPort) {
    pendingPortMessages = enqueuePanelMessage(pendingPortMessages, msg);
    connectBgPort(true);
    return;
  }
  try {
    bgPort.postMessage(msg);
  } catch {
    bgPort = null;
    pendingPortMessages = enqueuePanelMessage(pendingPortMessages, msg);
    connectBgPort(true);
  }
}

function showToast(tone: "info" | "warn" | "error", message: string): void {
  toastEl.textContent = message;
  toastEl.dataset.tone = tone;
  toastEl.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, 5_000);
}

function selectedSession(): ChromeSessionSummary | null {
  if (!state || !chosenSessionKey) return null;
  return state.sessions.find((s) => s.key === chosenSessionKey) ?? null;
}

// ── Persisted UI preferences (terminal font zoom and color theme) ──────────

function loadPanelPrefs(): void {
  if (!chrome.storage?.local?.get) return;
  void chrome.storage.local
    .get([STORAGE_PANEL_PREFS, STORAGE_SAVED_HUBS, STORAGE_PANEL_ANNOTATE])
    .then((stored) => {
      const prefs = stored[STORAGE_PANEL_PREFS] as
        | { termFontSize?: unknown; termTheme?: unknown; threadViewMode?: unknown; extInstallDir?: unknown }
        | undefined;
      if (prefs?.termFontSize !== undefined) {
        applyTermFontSize(clampTermFontSize(prefs.termFontSize), false);
      }
      applyTermTheme(normalizeTermThemeId(prefs?.termTheme), false);
      if (prefs?.threadViewMode === "ticket" || prefs?.threadViewMode === "list") {
        threadViewMode = prefs.threadViewMode;
        lastThreadsRenderKey = "";
      }
      if (typeof prefs?.extInstallDir === "string" && prefs.extInstallDir.trim()) {
        extInstallDir = prefs.extInstallDir.trim();
      }
      savedHubs = normalizeSavedHubs(stored[STORAGE_SAVED_HUBS]);
      panelAnnotateEnabled = stored[STORAGE_PANEL_ANNOTATE] === true;
      render();
    })
    .catch(() => {});
}

function savePanelPrefs(): void {
  if (!chrome.storage?.local?.set) return;
  void chrome.storage.local
    .set({ [STORAGE_PANEL_PREFS]: { termFontSize, termTheme: termThemeId, threadViewMode, extInstallDir } })
    .catch(() => {});
}

function saveHubsToStorage(): void {
  if (!chrome.storage?.local?.set) return;
  void chrome.storage.local.set({ [STORAGE_SAVED_HUBS]: savedHubs }).catch(() => {});
}

function sameGrid(a: TermGrid | null, b: TermGrid | null): boolean {
  return Boolean(a && b && a.cols === b.cols && a.rows === b.rows);
}

function sendTermJson(ws: WebSocket, msg: Record<string, unknown>): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function sendTerminalInput(ws: WebSocket, stream: number, data: string): void {
  if (!stream || ws.readyState !== WebSocket.OPEN || !data) return;
  const bytes = enc.encode(data);
  // Chunk large pastes so every frame stays well under the terminal socket's payload cap.
  for (let offset = 0; offset < bytes.length; offset += TERM_PASTE_CHUNK_BYTES) {
    const slice = bytes.subarray(offset, offset + TERM_PASTE_CHUNK_BYTES);
    const frame = new Uint8Array(4 + slice.length);
    new DataView(frame.buffer).setUint32(0, stream, true);
    frame.set(slice, 4);
    ws.send(frame);
  }
}

function measureMine(): TermGrid | null {
  if (!liveTerm || workspaceTab !== "terminal") return null;
  if (termBox.clientWidth < 20 || termBox.clientHeight < 20) return null;
  const d = liveTerm.fit.proposeDimensions();
  if (!d || !Number.isInteger(d.cols) || !Number.isInteger(d.rows) || d.cols < 2 || d.rows < 2) return null;
  let cols = d.cols;
  let rows = d.rows;
  // Cross-check against fractional CSS layout metrics so zoomed/HiDPI viewports never clip the last row.
  const xtermEl = liveTerm.term.element;
  const screen = xtermEl?.querySelector(".xterm-screen") as HTMLElement | null;
  if (xtermEl && screen && liveTerm.term.cols > 0 && liveTerm.term.rows > 0) {
    const boxRect = termBox.getBoundingClientRect();
    const xtStyle = getComputedStyle(xtermEl);
    const padY = (parseFloat(xtStyle.paddingTop) || 0) + (parseFloat(xtStyle.paddingBottom) || 0);
    const padX = (parseFloat(xtStyle.paddingLeft) || 0) + (parseFloat(xtStyle.paddingRight) || 0);
    const innerH = boxRect.height - padY;
    const innerW = boxRect.width - padX - TERM_SCROLLBAR_WIDTH;
    const screenRect = screen.getBoundingClientRect();
    const cellH = screenRect.height / liveTerm.term.rows;
    const cellW = screenRect.width / liveTerm.term.cols;
    if (cellH > 0 && rows * cellH > innerH + 0.01) {
      rows = Math.max(2, Math.floor(innerH / cellH));
    }
    if (cellW > 0 && cols * cellW > innerW + 0.01) {
      cols = Math.max(2, Math.floor(innerW / cellW));
    }
  }
  return { cols, rows };
}

function scheduleStatusRefit(): void {
  if (termStatusRefitRaf !== null) return;
  termStatusRefitRaf = requestAnimationFrame(() => {
    termStatusRefitRaf = null;
    refitLiveTerminal(false);
  });
}

function refitAfterFonts(): void {
  if (!liveTerm || workspaceTab !== "terminal") return;
  const t = liveTerm.term;
  t.clearTextureAtlas();
  const curFont = t.options.fontFamily;
  if (curFont) {
    // Re-trigger xterm's CharSizeService.measure() once webfonts finish loading.
    t.options.fontFamily = `${curFont}, monospace`;
    t.options.fontFamily = curFont;
  }
  scheduleStatusRefit();
}

/**
 * Slim inline status strip — hidden (0px) when the terminal is live and
 * attached normally, shown only for connecting/waiting/refused/disconnected
 * or another-viewer grid mismatch.
 */
function updateTermStatus(): void {
  const wasHidden = termStatusEl.hidden;
  const prevHeight = wasHidden ? 0 : termStatusEl.offsetHeight;
  const finish = (allowRefit: boolean): void => {
    const nowHidden = termStatusEl.hidden;
    const nowHeight = nowHidden ? 0 : termStatusEl.offsetHeight;
    if (allowRefit && liveTerm && workspaceTab === "terminal" && (nowHidden !== wasHidden || nowHeight !== prevHeight)) {
      scheduleStatusRefit();
    }
  };

  const session = selectedSession();
  if (!session) {
    if (lastTermStatusSig !== "hidden") {
      lastTermStatusSig = "hidden";
      termStatusEl.hidden = true;
      termStatusEl.innerHTML = "";
    }
    finish(false);
    return;
  }

  if (!session.controllable) {
    const sig = "uncontrollable";
    if (lastTermStatusSig !== sig) {
      lastTermStatusSig = sig;
      termStatusEl.hidden = false;
      termStatusEl.dataset.tone = "warn";
      termStatusEl.textContent = "This session does not support live terminal attach.";
    }
    finish(false);
    return;
  }

  if (liveTerm) {
    const theirs = Boolean(
      liveTerm.mine &&
        liveTerm.grid &&
        !sameGrid(liveTerm.grid, liveTerm.mine) &&
        !sameGrid(liveTerm.pendingResize, liveTerm.mine),
    );
    const theirsAttr = String(theirs);
    if (termBox.dataset.theirs !== theirsAttr) {
      termBox.dataset.theirs = theirsAttr;
    }

    if (liveTerm.statusMessage) {
      const sig = `msg:${liveTerm.statusTone}:${liveTerm.canReconnect ? 1 : 0}:${liveTerm.statusMessage}`;
      if (lastTermStatusSig !== sig) {
        lastTermStatusSig = sig;
        termStatusEl.hidden = false;
        termStatusEl.dataset.tone = liveTerm.statusTone;
        termStatusEl.innerHTML = "";
        const txt = document.createElement("span");
        txt.textContent = liveTerm.statusMessage;
        termStatusEl.appendChild(txt);
        if (liveTerm.canReconnect) {
          const reconnectBtn = document.createElement("button");
          reconnectBtn.type = "button";
          reconnectBtn.className = "term-status-btn";
          reconnectBtn.dataset.termReconnect = "true";
          reconnectBtn.textContent = "Reconnect";
          reconnectBtn.addEventListener("click", () => {
            const targetSess = selectedSession();
            if (targetSess && targetSess.controllable && state?.connection === "connected") {
              attachLiveTerminal(targetSess, { force: true, preserveBackoff: false });
              liveTerm?.term.focus();
            }
          });
          termStatusEl.appendChild(reconnectBtn);
        }
      }
      finish(true);
      return;
    }

    if (theirs && liveTerm.grid) {
      const sig = `theirs:${liveTerm.grid.cols}x${liveTerm.grid.rows}`;
      if (lastTermStatusSig !== sig) {
        lastTermStatusSig = sig;
        termStatusEl.hidden = false;
        termStatusEl.dataset.tone = "warn";
        termStatusEl.innerHTML = "";
        const txt = document.createElement("span");
        txt.textContent = `Another viewer holds ${liveTerm.grid.cols}×${liveTerm.grid.rows}`;
        const fitBtn = document.createElement("button");
        fitBtn.type = "button";
        fitBtn.className = "term-status-btn";
        fitBtn.textContent = "Fit here";
        fitBtn.addEventListener("click", () => {
          takeTermSize();
          liveTerm?.term.focus();
        });
        termStatusEl.append(txt, fitBtn);
      }
      finish(false);
      return;
    }
  } else if (termBox.dataset.theirs !== "false") {
    termBox.dataset.theirs = "false";
  }

  // A blocked session's prompt shows in the Blocked Prompt Banner above every tab, not here.
  if (lastTermStatusSig !== "hidden") {
    lastTermStatusSig = "hidden";
    termStatusEl.hidden = true;
    termStatusEl.innerHTML = "";
  }
  finish(true);
}

function clearPendingTermResize(): void {
  if (!liveTerm) return;
  if (liveTerm.pendingResizeTimer) {
    clearTimeout(liveTerm.pendingResizeTimer);
    liveTerm.pendingResizeTimer = null;
  }
  liveTerm.pendingResize = null;
}

/**
 * Draw at Herdr's real PTY grid so ANSI cursor-up redraws (spinners, TUIs)
 * never mis-wrap and stream duplicate lines when another viewer holds a wider grid.
 */
function followTermGrid(cols: number, rows: number): void {
  if (!liveTerm || !Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 2) return;
  liveTerm.grid = { cols, rows };
  if (liveTerm.term.cols !== cols || liveTerm.term.rows !== rows) {
    liveTerm.term.resize(cols, rows);
  }
  updateTermStatus();
}

/**
 * Claim this Side Panel's fitted grid from Herdr (focus + resize).
 * Does NOT resize the local xterm grid ahead of Herdr's `{ kind: "size" }` event
 * so in-flight PTY bytes formatted for the previous column width never wrap into
 * the wrong grid, and never sends a redundant `resize` (`SIGWINCH`) when the grid
 * already matches or an identical resize is already in flight.
 */
function takeTermSize(): void {
  if (!liveTerm) return;
  // Clear any "Another viewer holds..." strip & overflow before measuring so we claim our true full height.
  if (termBox.dataset.theirs === "true") {
    termBox.dataset.theirs = "false";
    if (lastTermStatusSig.startsWith("theirs:")) {
      lastTermStatusSig = "";
      termStatusEl.hidden = true;
      termStatusEl.innerHTML = "";
    }
  }
  const next = measureMine();
  if (!next) return;
  liveTerm.mine = next;
  const targetTerm = liveTerm;
  if (!shouldSendTermResize(targetTerm.grid, next, targetTerm.pendingResize)) {
    if (targetTerm.grid && sameGrid(targetTerm.grid, next)) {
      clearPendingTermResize();
    }
    if (targetTerm.ws.readyState === WebSocket.OPEN) {
      sendTermJson(targetTerm.ws, { type: "focus", focused: true });
    }
    updateTermStatus();
    return;
  }
  clearPendingTermResize();
  targetTerm.pendingResize = next;
  targetTerm.pendingResizeTimer = setTimeout(() => {
    if (liveTerm !== targetTerm) return;
    targetTerm.pendingResizeTimer = null;
    targetTerm.pendingResize = null;
    updateTermStatus();
  }, 800);
  if (targetTerm.ws.readyState === WebSocket.OPEN) {
    sendTermJson(targetTerm.ws, { type: "focus", focused: true });
    sendTermJson(targetTerm.ws, { type: "resize", cols: next.cols, rows: next.rows });
  }
  updateTermStatus();
}

function refitLiveTerminal(forceTake = false): void {
  if (!liveTerm || workspaceTab !== "terminal") return;
  const prevMine = liveTerm.mine;
  const next = measureMine();
  if (!next) return;
  const owned = !liveTerm.grid || sameGrid(liveTerm.grid, prevMine) || sameGrid(liveTerm.pendingResize, prevMine);
  if (!forceTake && !owned && lastTermStatusSig.startsWith("theirs:") && sameGrid(next, liveTerm.grid)) {
    return;
  }
  liveTerm.mine = next;
  if ((forceTake || owned) && liveTerm.stream && !liveTerm.paused) {
    if (shouldSendTermResize(liveTerm.grid, next, liveTerm.pendingResize)) {
      takeTermSize();
    } else {
      updateTermStatus();
    }
  } else {
    updateTermStatus();
  }
}

function applyTermFontSize(nextSize: number, persist = true): void {
  termFontSize = clampTermFontSize(nextSize);
  zoomResetBtn.textContent = String(termFontSize);
  zoomResetBtn.title = `Font size ${termFontSize}px (click to reset to ${TERM_FONT_DEFAULT}px)`;
  zoomOutBtn.disabled = termFontSize <= TERM_FONT_MIN;
  zoomInBtn.disabled = termFontSize >= TERM_FONT_MAX;
  if (liveTerm) {
    liveTerm.term.options.fontSize = termFontSize;
    refitLiveTerminal(true);
    requestAnimationFrame(() => refitLiveTerminal(true));
  }
  if (persist) savePanelPrefs();
}

/**
 * Recolor the terminal in place: xterm redraws on a new `options.theme`, so
 * the session stays attached. The hub learns the new colors (its answer to a
 * program asking the terminal's colors) on the next attach.
 */
function applyTermTheme(next: TermThemeId, persist = true): void {
  termThemeId = next;
  const resolved = resolveTermTheme(next);
  termWrap.style.setProperty("--term-bg", resolved.background);
  termWrap.dataset.termLight = String(resolved.isLight);
  if (termThemeSelect.value !== next) termThemeSelect.value = next;
  if (liveTerm) {
    liveTerm.term.options.theme = resolved.theme;
    liveTerm.term.options.minimumContrastRatio = resolved.minimumContrastRatio;
  }
  if (persist) savePanelPrefs();
}

function setWorkspaceTab(
  next: WorkspaceTab,
  opts?: { focusSection?: "bridge" | "updates" | "backend" },
): void {
  const changing = workspaceTab !== next;
  if (next === "settings") {
    if (workspaceTab !== "settings") previousWorkspaceTab = workspaceTab;
  } else {
    previousWorkspaceTab = next;
  }
  workspaceTab = next;
  if (next === "threads") {
    lastThreadsRenderKey = "";
  } else {
    clearPageThreadHover();
    syncPageThreadSelection(null);
  }
  if (next === "settings" && changing && state?.connection === "connected") {
    post({ type: "BACKEND_REFRESH" });
  }
  render();
  if (next === "terminal" && liveTerm) {
    requestAnimationFrame(() => refitLiveTerminal(false));
  }
  if (next === "settings" && opts?.focusSection === "updates") {
    requestAnimationFrame(() => {
      updatesSectionEl.scrollIntoView({ block: "nearest", behavior: "smooth" });
      updatesSectionEl.focus();
    });
  }
}

function toggleSettings(focusSection?: "bridge" | "updates" | "backend"): void {
  if (focusSection) {
    setWorkspaceTab("settings", { focusSection });
    return;
  }
  if (workspaceTab === "settings") {
    setWorkspaceTab(previousWorkspaceTab);
  } else {
    setWorkspaceTab("settings");
  }
}

// ── Live Herdr terminal (token-authed /chrome/terminal/<target>) ───────────

function clearTermReconnectTimer(): void {
  if (termReconnectTimer) {
    clearTimeout(termReconnectTimer);
    termReconnectTimer = null;
  }
}

function resetTermReconnectBackoff(sessionKey: string | null = null): void {
  clearTermReconnectTimer();
  termReconnectAttempt = 0;
  termReconnectSessionKey = sessionKey;
}

function scheduleTermReconnect(session: ChromeSessionSummary): void {
  if (pageUnloading || termReconnectTimer) return;
  const current = selectedSession();
  if (
    !shouldAutoReconnectTerminal({
      detached: liveTerm?.detached ?? false,
      autoReconnectBlocked: liveTerm?.autoReconnectBlocked ?? false,
      connection: state?.connection,
      selectedSessionKey: current?.key ?? null,
      selectedSessionControllable: Boolean(current?.controllable),
      termSessionKey: session.key,
    })
  ) {
    return;
  }
  if (termReconnectSessionKey !== session.key) {
    termReconnectSessionKey = session.key;
    termReconnectAttempt = 0;
  }
  const delay = termReconnectDelayMs(termReconnectAttempt);
  termReconnectAttempt += 1;
  termReconnectTimer = setTimeout(() => {
    termReconnectTimer = null;
    const latest = selectedSession();
    if (
      !pageUnloading &&
      state?.connection === "connected" &&
      latest &&
      latest.key === session.key &&
      latest.controllable
    ) {
      attachLiveTerminal(latest, { force: true, preserveBackoff: true });
    }
  }, delay);
}

function detachLiveTerminal(opts?: { preserveBackoff?: boolean }): void {
  clearTermReconnectTimer();
  if (termStatusRefitRaf !== null) {
    cancelAnimationFrame(termStatusRefitRaf);
    termStatusRefitRaf = null;
  }
  termDragDepth = 0;
  termUploadInFlight = 0;
  termUploadPillEl.hidden = true;
  termDropOverlayEl.hidden = true;
  if (!opts?.preserveBackoff) {
    termReconnectAttempt = 0;
    termReconnectSessionKey = null;
  }
  lastTermStatusSig = "";
  if (!liveTerm) return;
  const t = liveTerm;
  t.detached = true;
  liveTerm = null;
  if (t.creditTimer) clearTimeout(t.creditTimer);
  if (t.fitTimer) clearTimeout(t.fitTimer);
  if (t.pendingResizeTimer) clearTimeout(t.pendingResizeTimer);
  t.observer.disconnect();
  try {
    t.ws.close(1000, "panel detached");
  } catch {
    // Ignore.
  }
  t.term.dispose();
  termBox.innerHTML = "";
  termBox.dataset.theirs = "false";
}

function setTermDropOverlayVisible(visible: boolean): void {
  termDropOverlayEl.hidden = !visible;
}

/**
 * Upload a pasted or dropped image to `/chrome/terminal/<target>/paste-image`
 * (which lands the file on the terminal's machine via `hc put`), then write
 * the landed file path straight into the live terminal's binary input stream.
 */
async function uploadAndInsertTerminalImage(file: File): Promise<void> {
  if (!state || state.connection !== "connected" || !state.settings.token) {
    showToast("warn", "Connect to devhq serve before pasting an image into the terminal.");
    return;
  }
  if (!liveTerm || !liveTerm.stream || liveTerm.paused || liveTerm.ws.readyState !== WebSocket.OPEN) {
    showToast("warn", "Attach to a live terminal before pasting an image.");
    return;
  }
  const meta = resolvePasteImageMeta(file);
  if (!meta.ok) {
    showToast("error", meta.message);
    return;
  }

  const targetTerm = liveTerm;
  const targetWs = liveTerm.ws;
  const targetStream = liveTerm.stream;
  const { host, port, token } = state.settings;
  const url = `http://${wsHostForUrl(host)}:${port}/chrome/terminal/${encodeURIComponent(targetTerm.target)}/paste-image`;

  termUploadInFlight += 1;
  termUploadPillEl.textContent = "Uploading image…";
  termUploadPillEl.hidden = false;

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": meta.mimeType,
        "X-Filename": encodeURIComponent(meta.filename),
      },
      body: file,
    });
    const payload = (await res.json().catch(() => null)) as {
      ok?: boolean;
      path?: string;
      message?: string;
      error?: { message?: string };
    } | null;

    if (!res.ok || !payload?.ok || typeof payload.path !== "string" || !payload.path.trim()) {
      const msg =
        payload?.error?.message ||
        payload?.message ||
        (res.status === 413
          ? "Image is too large (max 8 MB)."
          : res.status === 415
            ? "Unsupported image type."
            : `Image upload failed (HTTP ${res.status}).`);
      showToast("error", msg);
      return;
    }

    if (
      liveTerm !== targetTerm ||
      liveTerm.ws !== targetWs ||
      liveTerm.stream !== targetStream ||
      liveTerm.detached ||
      liveTerm.paused ||
      targetWs.readyState !== WebSocket.OPEN
    ) {
      return;
    }

    const formatted = formatPastedFilePath(payload.path, { trailingSpace: true });
    if (!formatted) return;
    const wireText = encodeTerminalPaste(formatted, Boolean(targetTerm.term.modes.bracketedPasteMode));
    sendTerminalInput(targetWs, targetStream, wireText);
    targetTerm.term.focus();
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    showToast("error", `Could not upload image: ${detail}`);
  } finally {
    termUploadInFlight = Math.max(0, termUploadInFlight - 1);
    if (termUploadInFlight === 0) {
      termUploadPillEl.hidden = true;
    }
  }
}

const threadShotCache = new ThreadShotCache();
const shotLightbox = createShotLightbox(document.body);
window.addEventListener("pagehide", () => threadShotCache.reset());
const fileDrawer = createFileDrawer(workspaceEl, { hub: shotHub });

/** Open a mentioned file location in the drawer, its relative path resolved against `session`'s folder. */
function openFileLocation(loc: Omit<FileOpenRequest, "session">, session: string | null): void {
  fileDrawer.open({ ...loc, session });
}

/** The connected hub thread screenshots are fetched from, or null while not connected. */
function shotHub(): ShotHub | null {
  if (!state || state.connection !== "connected" || !state.settings.token) return null;
  return { base: `http://${wsHostForUrl(state.settings.host)}:${state.settings.port}`, token: state.settings.token };
}

function wsHostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

/** A page on the connected hub, e.g. `/chart?project=devhq`. */
function hubUrl(path: string): string {
  const host = state?.settings.host ?? "127.0.0.1";
  const portNum = state?.settings.port ?? 8558;
  return `http://${wsHostForUrl(host)}:${portNum}${path.startsWith("/") ? path : `/${path}`}`;
}

function ticketPageUrl(slug: string): string {
  return hubUrl(`/t/${encodeURIComponent(slug)}`);
}

/** Parse a host input (accepts `192.168.0.10`, `192.168.0.10:8558`, `fd00::1`, or `http://192.168.0.10:8558`). */
function parseHostInput(rawHost: string, rawPort: number): { host: string; port: number } | null {
  const trimmed = rawHost.trim();
  if (!trimmed) return { host: "127.0.0.1", port: rawPort };
  try {
    const looksLikeBareIpv6 = !trimmed.includes("://") && !trimmed.startsWith("[") && trimmed.indexOf(":") !== trimmed.lastIndexOf(":");
    const withScheme = /^[a-z]+:\/\//i.test(trimmed) ? trimmed : `http://${looksLikeBareIpv6 ? `[${trimmed}]` : trimmed}`;
    const u = new URL(withScheme);
    const host = u.hostname.replace(/^\[|\]$/g, "");
    if (!isLocalOrLanHost(host)) return null;
    const parsedPort = u.port ? Number(u.port) : rawPort;
    const port = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : rawPort;
    return { host, port };
  } catch {
    return null;
  }
}

/** Check whether a least-privilege host permission (a local/LAN host's, or a preview domain's) is already granted. */
async function hasHostPermission(grant: HostGrant): Promise<boolean> {
  if (!chrome.permissions?.contains) return true;
  try {
    return await chrome.permissions.contains({ origins: [grant.preferred] });
  } catch {
    return true;
  }
}

/** Request a least-privilege host permission (a local/LAN host's, or a preview domain's) inside a user click gesture. */
async function ensureHostPermission(grant: HostGrant): Promise<boolean> {
  if (!chrome.permissions?.contains || !chrome.permissions?.request) return true;
  try {
    if (await chrome.permissions.contains({ origins: [grant.preferred] })) return true;
    return await chrome.permissions.request({ origins: grant.origins });
  } catch {
    return true;
  }
}

/** Check whether Chrome's optional screenshot capture permission (`<all_urls>`) is currently granted. */
async function hasScreenshotPermission(): Promise<boolean> {
  if (!chrome.permissions?.contains) return true;
  try {
    return await chrome.permissions.contains({ origins: [...SCREENSHOT_PERMISSION_ORIGINS] });
  } catch {
    return true;
  }
}

/**
 * Request optional `<all_urls>` permission inside an explicit user gesture so
 * `chrome.tabs.captureVisibleTab()` succeeds permanently across reloads,
 * navigations, and `browser_snapshot`. Every actual capture & DOM access in
 * `background.ts` continues to hard-enforce a workspace tab (`isWorkspaceTabUrl`)
 * or the user's per-tab agent grant.
 */
async function ensureScreenshotPermission(): Promise<boolean> {
  if (!chrome.permissions?.contains || !chrome.permissions?.request) {
    screenshotPermissionGranted = true;
    renderScreenshotPermissionStatus();
    return true;
  }
  try {
    if (await chrome.permissions.contains({ origins: [...SCREENSHOT_PERMISSION_ORIGINS] })) {
      screenshotPermissionGranted = true;
      screenshotPermissionDeclined = false;
      renderScreenshotPermissionStatus();
      return true;
    }
    const granted = await chrome.permissions.request({ origins: [...SCREENSHOT_PERMISSION_ORIGINS] });
    screenshotPermissionGranted = granted;
    if (granted) screenshotPermissionDeclined = false;
    renderScreenshotPermissionStatus();
    return granted;
  } catch {
    return false;
  }
}

function renderScreenshotPermissionStatus(): void {
  if (!shotPermBadgeEl || !enableScreenshotsBtn || !shotPermHelpEl) return;
  if (screenshotPermissionGranted === null) {
    shotPermBadgeEl.textContent = "Checking…";
    shotPermBadgeEl.dataset.state = "connecting";
    enableScreenshotsBtn.hidden = true;
    shotPermHelpEl.hidden = true;
    return;
  }
  if (screenshotPermissionGranted) {
    shotPermBadgeEl.textContent = "Enabled";
    shotPermBadgeEl.dataset.state = "connected";
    enableScreenshotsBtn.hidden = true;
    shotPermHelpEl.hidden = true;
    return;
  }
  shotPermBadgeEl.textContent = "Needs access";
  shotPermBadgeEl.dataset.state = "connecting";
  enableScreenshotsBtn.hidden = false;
  shotPermHelpEl.hidden = false;
}

async function refreshScreenshotPermissionStatus(): Promise<void> {
  screenshotPermissionGranted = await hasScreenshotPermission();
  if (screenshotPermissionGranted) {
    screenshotPermissionDeclined = false;
  }
  renderScreenshotPermissionStatus();
}

/** Filter out xterm focus & mouse reports so they never reach the agent as typed keys. */
function isSyntheticTermReport(d: string): boolean {
  return d === "\x1b[I" || d === "\x1b[O" || /^\x1b\[<\d+;\d+;\d+[Mm]$/.test(d) || /^\x1b\[M[\s\S]{3}$/.test(d);
}

function settableColour(spec: string): boolean {
  return spec !== "" && !spec.includes("?") && !/[\u0000-\u001f\u007f-\u009f]/.test(spec);
}

function colourSetSequences(ident: number, parts: string[]): string {
  let out = "";
  if (ident === 4) {
    for (let i = 0; i + 1 < parts.length; i += 2) {
      if (/^\d{1,3}$/.test(parts[i]) && Number(parts[i]) <= 255 && settableColour(parts[i + 1])) {
        out += `\x1b]4;${parts[i]};${parts[i + 1]}\x1b\\`;
      }
    }
  } else {
    for (let k = 0; k < parts.length && ident + k <= 12; k++) {
      if (settableColour(parts[k])) out += `\x1b]${ident + k};${parts[k]}\x1b\\`;
    }
  }
  return out;
}

function attachLiveTerminal(
  session: ChromeSessionSummary,
  opts?: { force?: boolean; preserveBackoff?: boolean },
): void {
  if (!state || !state.settings.token) return;
  const action = decideLiveTermAttachAction({
    existing: liveTerm
      ? {
          sessionKey: liveTerm.sessionKey,
          target: liveTerm.target,
          readyState: liveTerm.ws.readyState,
          autoReconnectBlocked: liveTerm.autoReconnectBlocked,
        }
      : null,
    nextSessionKey: session.key,
    nextTarget: session.target,
    force: opts?.force,
  });
  if (action === "reuse" || action === "skip_blocked") return;

  const sameSession = Boolean(liveTerm && liveTerm.sessionKey === session.key && liveTerm.target === session.target);
  const preserveBackoff = sameSession && opts?.preserveBackoff !== false;
  detachLiveTerminal({ preserveBackoff });
  if (!preserveBackoff) {
    termReconnectSessionKey = session.key;
    termReconnectAttempt = 0;
  }

  const label = sessionAddress(session) ?? session.target;
  const colors = resolveTermTheme(termThemeId);
  const term = new Terminal({
    // OSC 8 hyperlinks: a `file://` one opens the file drawer, a web one a new browser tab.
    linkHandler: {
      allowNonHttpProtocols: true,
      activate: (event, uri) => {
        if (!event.isTrusted) return;
        const file = uri.startsWith("file://") ? parseFileTarget(uri) : null;
        if (file) openFileLocation(file, session.key);
        else if (/^https?:\/\//i.test(uri)) window.open(uri, "_blank", "noopener");
      },
    },
    fontFamily: '"Courier Prime", ui-monospace, Menlo, Consolas, monospace',
    fontSize: termFontSize,
    lineHeight: 1.15,
    theme: colors.theme,
    minimumContrastRatio: colors.minimumContrastRatio,
    cursorBlink: true,
    scrollback: 2_000,
    allowProposedApi: true,
    altClickMovesCursor: false,
    overviewRuler: { width: TERM_SCROLLBAR_WIDTH },
  });
  const fit = new FitAddon();
  const unicode11 = new Unicode11Addon();
  term.loadAddon(fit);
  term.loadAddon(unicode11);
  term.unicode.activeVersion = "11";
  term.open(termBox);
  term.registerLinkProvider(fileLinkProvider(term, (link) => openFileLocation(link, session.key)));

  // Track the program's requested DEC mouse modes (e.g. Claude Code's ?1000h/?1002h/?1003h + ?1006h)
  // via an in-order pre-write byte filter so drag-to-select works, wheel ticks never turn into
  // Up/Down arrow keys on alternate-screen TUIs, and mixed sequences (such as ?1000;2026h
  // Synchronized Output) execute at their exact byte position without out-of-order re-injection.
  const programMouseState = createProgramMouseState();
  const mouseStreamFilter = createMouseModeStreamFilter();
  const wheelAcc = { remainder: 0 };

  // Swallow terminal attribute/color queries (Herdr Core answers them itself).
  for (const q of [
    { final: "c" },
    { prefix: ">", final: "c" },
    { prefix: "=", final: "c" },
    { final: "n" },
    { prefix: "?", final: "n" },
    { intermediates: "$", final: "p" },
    { prefix: "?", intermediates: "$", final: "p" },
    { prefix: ">", final: "q" },
  ]) {
    term.parser.registerCsiHandler(q, () => true);
  }
  // Observe soft terminal reset (DECSTR `CSI ! p`) to clear tracked mouse state cleanly without swallowing it.
  term.parser.registerCsiHandler({ intermediates: "!", final: "p" }, () => {
    resetProgramMouseState(programMouseState);
    wheelAcc.remainder = 0;
    return false;
  });
  term.parser.registerDcsHandler({ intermediates: "$", final: "q" }, () => true);
  for (const ident of TERM_COLOUR_QUERIES) {
    term.parser.registerOscHandler(ident, (data) => {
      const parts = data.split(";");
      if (!parts.includes("?")) return false;
      const sets = colourSetSequences(ident, parts);
      if (sets) term.write(sets);
      return true;
    });
  }

  term.attachCustomWheelEventHandler((ev: WheelEvent) => {
    // Normal buffer (bash, Antigravity, plain shells): let xterm scroll its native scrollback.
    if (term.buffer.active.type === "normal") return true;

    // Alternate buffer (Claude Code, vim, less, etc.): never let xterm convert wheel into Up/Down arrow keys.
    if (!liveTerm || liveTerm.ws !== ws || !liveTerm.stream || liveTerm.paused || ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    // When another viewer holds a larger grid and `.term-box` itself scrolls, let `.term-box` scroll instead.
    if (termBox.dataset.theirs === "true" && termBox.scrollHeight > termBox.clientHeight + 1) {
      return false;
    }

    ev.preventDefault();
    if (!ev.isTrusted || !isMouseTrackingActive(programMouseState)) {
      return false;
    }

    const screen = term.element?.querySelector(".xterm-screen") as HTMLElement | null;
    const screenRect = screen?.getBoundingClientRect() ?? termBox.getBoundingClientRect();
    const cellHeight = term.rows > 0 && screenRect.height > 0 ? screenRect.height / term.rows : 16;
    const wheel = accumulateWheelSteps(wheelAcc, ev, { cellHeight, rows: term.rows });
    if (!wheel) return false;

    const { col, row } = computeWheelCell(ev.clientX, ev.clientY, screenRect, term.cols, term.rows);
    const seq = encodeMouseWheelSequence({
      direction: wheel.direction,
      col,
      row,
      sgr: programMouseState.sgr,
      shift: ev.shiftKey,
      alt: ev.altKey,
      ctrl: ev.ctrlKey,
    });
    sendTerminalInput(ws, liveTerm.stream, seq.repeat(wheel.steps));
    return false;
  });

  const proposed =
    workspaceTab === "terminal" && termBox.clientWidth >= 20 && termBox.clientHeight >= 20
      ? fit.proposeDimensions()
      : null;
  const initialMine: TermGrid =
    proposed &&
    Number.isInteger(proposed.cols) &&
    Number.isInteger(proposed.rows) &&
    proposed.cols >= 2 &&
    proposed.rows >= 2
      ? { cols: proposed.cols, rows: proposed.rows }
      : { cols: 60, rows: 24 };
  term.resize(initialMine.cols, initialMine.rows);

  const wsUrl = `ws://${wsHostForUrl(state.settings.host)}:${state.settings.port}/chrome/terminal/${encodeURIComponent(session.target)}`;
  const ws = new WebSocket(wsUrl);
  ws.binaryType = "arraybuffer";

  const observer = new ResizeObserver(() => {
    if (!liveTerm || liveTerm.ws !== ws) return;
    if (liveTerm.fitTimer) clearTimeout(liveTerm.fitTimer);
    liveTerm.fitTimer = setTimeout(() => {
      if (!liveTerm || liveTerm.ws !== ws) return;
      liveTerm.fitTimer = null;
      refitLiveTerminal(false);
    }, 60);
  });
  observer.observe(termBox);

  liveTerm = {
    sessionKey: session.key,
    target: session.target,
    label,
    term,
    fit,
    ws,
    stream: 0,
    mine: { cols: initialMine.cols, rows: initialMine.rows },
    grid: null,
    pendingResize: null,
    pendingResizeTimer: null,
    paused: true,
    detached: false,
    autoReconnectBlocked: false,
    canReconnect: false,
    statusMessage: `Connecting to ${label}…`,
    statusTone: "info",
    pendingCredit: 0,
    creditTimer: null,
    fitTimer: null,
    observer,
  };
  term.options.disableStdin = true;
  updateTermStatus();

  const ta = term.textarea;
  if (ta) {
    // Disable browser autocorrect/autocapitalize/autocomplete/spellcheck so Chrome never rewrites typed terminal input.
    ta.setAttribute("autocorrect", "off");
    ta.setAttribute("autocapitalize", "off");
    ta.setAttribute("autocomplete", "off");
    ta.setAttribute("spellcheck", "false");
    ta.addEventListener("focus", () => {
      if (!liveTerm || liveTerm.ws !== ws || !liveTerm.stream || liveTerm.paused) return;
      sendTermJson(ws, { type: "focus", focused: true });
      const desired = measureMine();
      if (desired) liveTerm.mine = desired;
      if (shouldSendTermResize(liveTerm.grid, liveTerm.mine, liveTerm.pendingResize)) {
        takeTermSize();
      }
    });
    ta.addEventListener("blur", () => {
      if (!liveTerm || liveTerm.ws !== ws) return;
      sendTermJson(ws, { type: "focus", focused: false });
    });
  }

  const ack = (stream: number, bytes: number) => {
    if (!liveTerm || liveTerm.ws !== ws || liveTerm.stream !== stream) return;
    liveTerm.pendingCredit += bytes;
    if (liveTerm.creditTimer) return;
    liveTerm.creditTimer = setTimeout(() => {
      if (!liveTerm || liveTerm.ws !== ws) return;
      liveTerm.creditTimer = null;
      if (liveTerm.pendingCredit > 0) {
        sendTermJson(ws, { type: "credit", stream: liveTerm.stream, bytes: liveTerm.pendingCredit });
      }
      liveTerm.pendingCredit = 0;
    }, 10);
  };

  ws.addEventListener("open", () => {
    if (!liveTerm || liveTerm.ws !== ws || !state) return;
    const measured = measureMine() ?? initialMine;
    liveTerm.mine = measured;
    const screen = term.element?.querySelector(".xterm-screen") as HTMLElement | null;
    const cell =
      screen && term.cols && term.rows
        ? [Math.round(screen.clientWidth / term.cols), Math.round(screen.clientHeight / term.rows)]
        : null;
    const shown = resolveTermTheme(termThemeId);
    sendTermJson(ws, {
      type: "hold",
      token: state.settings.token,
      cols: measured.cols,
      rows: measured.rows,
      display: {
        fg: shown.foreground,
        bg: shown.background,
        cursor: shown.cursor,
        cell: cell && cell[0] > 0 && cell[1] > 0 ? cell : null,
      },
    });
  });

  ws.addEventListener("message", (ev) => {
    if (!liveTerm || liveTerm.ws !== ws) return;
    if (typeof ev.data !== "string") {
      const u8 = new Uint8Array(ev.data as ArrayBuffer);
      const st = liveTerm.stream;
      const filtered = filterTerminalOutputChunk(mouseStreamFilter, programMouseState, u8);
      if (filtered.length > 0) {
        term.write(filtered, () => ack(st, u8.length));
      } else {
        ack(st, u8.length);
      }
      return;
    }
    try {
      const m = JSON.parse(ev.data) as { kind: string; stream?: number; cols?: number; rows?: number; why?: string };
      if (m.kind === "attached" && typeof m.stream === "number") {
        // Fresh paint follows on the new stream; reset stale buffer & tracked mouse modes if reattaching.
        if (liveTerm.stream) {
          resetProgramMouseState(programMouseState);
          resetMouseModeStreamFilter(mouseStreamFilter);
          wheelAcc.remainder = 0;
          term.reset();
        }
        resetTermReconnectBackoff(session.key);
        clearPendingTermResize();
        liveTerm.stream = m.stream;
        liveTerm.pendingCredit = 0;
        liveTerm.paused = false;
        liveTerm.autoReconnectBlocked = false;
        liveTerm.canReconnect = false;
        liveTerm.statusMessage = null;
        liveTerm.grid = null;
        term.options.disableStdin = false;
        // Hide the "Connecting…" status strip BEFORE measuring so we get our exact full height.
        updateTermStatus();
        const measured = measureMine();
        if (measured) liveTerm.mine = measured;
        // Match Herdr's reported PTY grid FIRST so the immediate initial paint renders at its exact columns/rows.
        if (typeof m.cols === "number" && typeof m.rows === "number" && m.cols >= 2 && m.rows >= 2) {
          liveTerm.grid = { cols: m.cols, rows: m.rows };
          if (term.cols !== m.cols || term.rows !== m.rows) {
            term.resize(m.cols, m.rows);
          }
        }
        // Claim our fitted grid if it differs (waiting for Herdr's `{ kind: "size" }` to resize local xterm in lockstep).
        if (shouldSendTermResize(liveTerm.grid, liveTerm.mine, null)) {
          takeTermSize();
        } else {
          if (ws.readyState === WebSocket.OPEN) {
            sendTermJson(ws, { type: "focus", focused: true });
          }
          updateTermStatus();
        }
      } else if (m.kind === "size" && typeof m.cols === "number" && typeof m.rows === "number") {
        clearPendingTermResize();
        followTermGrid(m.cols, m.rows);
      } else if (m.kind === "waiting") {
        liveTerm.paused = true;
        term.options.disableStdin = true;
        liveTerm.canReconnect = false;
        liveTerm.statusMessage =
          m.why === "lost"
            ? "Program lost — Herdr is starting a new shell…"
            : "Herdr went away — reconnecting…";
        liveTerm.statusTone = "warn";
        updateTermStatus();
      } else if (m.kind === "dropped") {
        liveTerm.canReconnect = false;
        liveTerm.statusMessage = "Keys dropped while terminal changed — type again.";
        liveTerm.statusTone = "warn";
        updateTermStatus();
      } else if (m.kind === "refused") {
        clearTermReconnectTimer();
        liveTerm.paused = true;
        term.options.disableStdin = true;
        liveTerm.autoReconnectBlocked = true;
        liveTerm.canReconnect = true;
        liveTerm.statusMessage = `Refused: ${m.why ?? "couldn't attach"}`;
        liveTerm.statusTone = "error";
        updateTermStatus();
      } else if (m.kind === "ended") {
        clearTermReconnectTimer();
        liveTerm.paused = true;
        term.options.disableStdin = true;
        liveTerm.autoReconnectBlocked = true;
        liveTerm.canReconnect = true;
        liveTerm.statusMessage = "Session ended.";
        liveTerm.statusTone = "warn";
        updateTermStatus();
      }
    } catch {
      // Ignore malformed JSON.
    }
  });

  ws.addEventListener("close", () => {
    if (!liveTerm || liveTerm.ws !== ws || liveTerm.detached) return;
    liveTerm.paused = true;
    term.options.disableStdin = true;
    liveTerm.canReconnect = true;
    if (liveTerm.autoReconnectBlocked) {
      updateTermStatus();
      return;
    }
    if (termReconnectSessionKey !== session.key) {
      termReconnectSessionKey = session.key;
      termReconnectAttempt = 0;
    }
    liveTerm.statusMessage = "Terminal disconnected — reconnecting…";
    liveTerm.statusTone = termReconnectStatusTone(termReconnectAttempt);
    scheduleTermReconnect(session);
    updateTermStatus();
  });

  term.onData((data) => {
    if (!liveTerm || liveTerm.ws !== ws || !liveTerm.stream || liveTerm.paused || ws.readyState !== WebSocket.OPEN) return;
    if (isSyntheticTermReport(data)) return;
    sendTerminalInput(ws, liveTerm.stream, data);
  });
}

// ── Searchable Herdr session picker ─────────────────────────────────────────

function openSessionMenu(): void {
  if (menuOpen) return;
  menuOpen = true;
  menuQuery = "";
  menuActiveIndex = 0;
  menuFooterMode = "none";
  sessionSearch.value = "";
  sessionMenu.hidden = false;
  sessionTrigger.setAttribute("aria-expanded", "true");
  renderSessionMenu();
  requestAnimationFrame(() => sessionSearch.focus());
}

function closeSessionMenu(restoreFocus = false): void {
  if (!menuOpen) return;
  menuOpen = false;
  menuFooterMode = "none";
  sessionMenu.hidden = true;
  sessionTrigger.setAttribute("aria-expanded", "false");
  if (restoreFocus) sessionTrigger.focus();
}

function syncProjectSelectOptions(
  selectEl: HTMLSelectElement,
  projects: readonly ChromeProjectSummary[],
  desired: string | null,
): string {
  const names = projects.map((p) => p.name);
  const existing = Array.from(selectEl.options).map((o) => o.value);
  const changed = names.length !== existing.length || names.some((n, i) => n !== existing[i]);
  if (changed) {
    selectEl.innerHTML = "";
    for (const p of projects) {
      const opt = document.createElement("option");
      opt.value = p.name;
      opt.textContent = p.name;
      selectEl.appendChild(opt);
    }
  }
  const resolved = desired && names.includes(desired) ? desired : (names[0] ?? "");
  if (resolved && selectEl.value !== resolved && document.activeElement !== selectEl) {
    selectEl.value = resolved;
  }
  return selectEl.value || resolved;
}

function requestStartOrchestrator(project: string): void {
  const clean = project.trim();
  if (!state || state.connection !== "connected" || !clean || pendingOrchStart !== null) return;
  const requestId = `orch-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  pendingOrchStart = { requestId, project: clean };
  selectedOrchProject = clean;
  closeSessionMenu(false);
  render();
  const bindTab = state.activeTab && state.activeTabAllowed ? state.activeTab : null;
  post({
    type: "ORCHESTRATOR_START",
    requestId,
    project: clean,
    ...(bindTab ? { tabId: bindTab.tabId, url: bindTab.url, title: bindTab.title } : {}),
  });
}

function requestLaunchTerminal(machine: string | null, choice: "shell" | HarnessId): void {
  if (!state || state.connection !== "connected" || pendingTermLaunch !== null) return;
  const requestId = `term-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const mode: "shell" | "agent" = choice === "shell" ? "shell" : "agent";
  pendingTermLaunch = { requestId, machine, mode: choice };
  closeSessionMenu(false);
  render();
  const bindTab = state.activeTab && state.activeTabAllowed ? state.activeTab : null;
  post({
    type: "TERMINAL_LAUNCH",
    requestId,
    machine,
    mode,
    ...(mode === "agent" ? { harness: choice as HarnessId } : {}),
    ...(bindTab ? { tabId: bindTab.tabId, url: bindTab.url, title: bindTab.title } : {}),
  });
}

function syncLaunchMachineOptions(): void {
  const tb = state?.terminalBackend ?? null;
  const homeHost = tb?.daemon?.homeHost?.trim() || "Home";
  const remoteMachines = tb?.capabilities.machines
    ? (tb.machines ?? []).filter((m) => !m.home)
    : [];

  const desired: { value: string; label: string; disabled: boolean }[] = [
    { value: "", label: `Home (${homeHost})`, disabled: false },
    ...remoteMachines.map((m) => ({
      value: m.name,
      label: m.state === "connected" ? m.name : `${m.name} (${formatMachineStateLabel(m.state)})`,
      disabled: m.state !== "connected",
    })),
  ];

  const existing = Array.from(menuTermMachineEl.options).map((o) => `${o.value}|${o.textContent}|${o.disabled}`);
  const nextSig = desired.map((d) => `${d.value}|${d.label}|${d.disabled}`);
  if (existing.length !== nextSig.length || existing.some((v, i) => v !== nextSig[i])) {
    menuTermMachineEl.innerHTML = "";
    for (const d of desired) {
      const opt = document.createElement("option");
      opt.value = d.value;
      opt.textContent = d.label;
      opt.disabled = d.disabled;
      menuTermMachineEl.appendChild(opt);
    }
  }

  const stillValid = desired.some((d) => d.value === selectedLaunchMachine && !d.disabled);
  if (!stillValid) selectedLaunchMachine = "";
  if (document.activeElement !== menuTermMachineEl) {
    menuTermMachineEl.value = selectedLaunchMachine;
  }
}

function renderMenuFooter(): void {
  if (!state) return;
  const connected = state.connection === "connected";
  const projects = state.projects ?? [];
  const canLaunchTerm = connected && (state.terminalBackend ? Boolean(state.terminalBackend.capabilities.attach) : true);
  const canLaunchOrch = connected && projects.length > 0;

  menuFootEl.hidden = !canLaunchTerm && !canLaunchOrch;
  if (!canLaunchTerm && !canLaunchOrch) return;

  if (menuFooterMode === "term" && !canLaunchTerm) menuFooterMode = "none";
  if (menuFooterMode === "orch" && !canLaunchOrch) menuFooterMode = "none";

  menuFootActionsEl.hidden = menuFooterMode !== "none";
  menuTermToggleBtn.hidden = !canLaunchTerm;
  menuOrchToggleBtn.hidden = !canLaunchOrch;
  menuTermFormEl.hidden = menuFooterMode !== "term";
  menuOrchFormEl.hidden = menuFooterMode !== "orch";

  if (menuFooterMode === "term") {
    syncLaunchMachineOptions();
    if (document.activeElement !== menuTermModeEl) {
      menuTermModeEl.value = selectedLaunchMode;
    }
    const busy = pendingTermLaunch !== null;
    menuTermMachineEl.disabled = busy;
    menuTermModeEl.disabled = busy;
    menuTermGoBtn.disabled = busy;
    menuTermGoBtn.textContent = busy ? "Launching…" : "Launch";
    return;
  }

  if (menuFooterMode === "orch") {
    const chosen = syncProjectSelectOptions(menuOrchSelectEl, projects, selectedOrchProject);
    const liveOrch = findProjectOrchestrator(state.sessions, chosen);
    const busy = pendingOrchStart !== null;
    menuOrchSelectEl.disabled = busy;
    menuOrchGoBtn.disabled = busy || !chosen;
    menuOrchGoBtn.textContent = busy ? "Starting…" : liveOrch ? "Attach" : "Start";
  }
}

function chooseSession(key: string): void {
  const nextKey = key || null;
  chosenSessionKey = nextKey;
  closeSessionMenu(false);
  if (state?.activeTab) {
    if (!nextKey) {
      unbindActiveTab();
      return;
    }
    state.tabSessions = { ...(state.tabSessions ?? {}), [state.activeTab.tabId]: nextKey };
    if (state.activeTabAllowed) {
      try {
        const origin = new URL(state.activeTab.url).origin;
        state.preferredSessions = { ...state.preferredSessions, [origin]: nextKey };
      } catch {
        // Ignore malformed URL.
      }
      state.bindings = [
        ...state.bindings.filter((b) => b.tabId !== state!.activeTab!.tabId),
        {
          tabId: state.activeTab.tabId,
          sessionKey: nextKey,
          boundBy: "user",
          boundAt: Date.now(),
          url: state.activeTab.url,
          title: state.activeTab.title,
        },
      ];
    }
    post({
      type: "SESSION_BIND",
      tabId: state.activeTab.tabId,
      sessionKey: nextKey,
      url: state.activeTab.url,
      title: state.activeTab.title,
    });
  } else {
    post({ type: "SESSION_SELECT", sessionKey: nextKey });
  }
  render();
}

function unbindActiveTab(): void {
  if (!state) return;
  chosenSessionKey = null;
  if (state.activeTab) {
    const nextTabSessions = { ...(state.tabSessions ?? {}) };
    delete nextTabSessions[state.activeTab.tabId];
    state.tabSessions = nextTabSessions;
    if (state.activeTabAllowed) {
      try {
        const origin = new URL(state.activeTab.url).origin;
        const nextPrefs = { ...state.preferredSessions };
        delete nextPrefs[origin];
        state.preferredSessions = nextPrefs;
      } catch {
        // Ignore malformed URL.
      }
      state.bindings = state.bindings.filter((b) => b.tabId !== state!.activeTab!.tabId);
    }
    post({ type: "SESSION_UNBIND", tabId: state.activeTab.tabId });
  } else {
    post({ type: "SESSION_SELECT", sessionKey: null });
  }
  detachLiveTerminal();
  render();
}

function renderSessionMenu(): void {
  if (!state) return;
  const groups = groupAndFilterSessions(state.sessions, menuQuery);
  flatMenuSessions = groups.flatMap((g) => g.items);
  if (menuActiveIndex >= flatMenuSessions.length) menuActiveIndex = Math.max(0, flatMenuSessions.length - 1);

  sessionListEl.innerHTML = "";
  if (flatMenuSessions.length === 0) {
    const empty = document.createElement("div");
    empty.className = "session-empty";
    empty.textContent = state.sessions.length === 0 ? "No live sessions found." : `No sessions match “${menuQuery}”.`;
    sessionListEl.appendChild(empty);
    renderMenuFooter();
    return;
  }

  let idx = 0;
  for (const group of groups) {
    const heading = document.createElement("div");
    heading.className = "session-group-label";
    heading.dataset.group = group.kind;
    heading.textContent = group.space;
    sessionListEl.appendChild(heading);

    for (const s of group.items) {
      const optionIdx = idx++;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "session-opt";
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", String(s.key === chosenSessionKey));
      btn.dataset.active = String(optionIdx === menuActiveIndex);
      btn.dataset.sessionKey = s.key;
      btn.title = `${sessionTitle(s)}\n${s.where ? `${s.where}\n` : ""}${s.folder} (${s.machine})`;

      const top = document.createElement("div");
      top.className = "session-opt-top";

      const isShell = isPlainShellSession(s);
      const displayState = isShell && s.status === "unknown" ? "live" : s.status;

      const dot = document.createElement("span");
      dot.className = "status-dot";
      dot.dataset.state = displayState === "live" ? "idle" : displayState;

      const title = document.createElement("span");
      title.className = "session-opt-title";
      title.textContent = sessionTitle(s);

      const st = document.createElement("span");
      st.className = "session-opt-state";
      st.dataset.state = displayState;
      st.textContent = displayState;

      top.appendChild(dot);

      const badgeKind = sessionBadgeKind(s);
      if (badgeKind === "orch") {
        const badge = document.createElement("span");
        badge.className = "orch-badge";
        badge.textContent = "ORCH";
        top.appendChild(badge);
      } else if (badgeKind === "auth") {
        const badge = document.createElement("span");
        badge.className = "shell-badge";
        badge.dataset.kind = "auth";
        badge.textContent = "AUTH";
        top.appendChild(badge);
      } else if (badgeKind === "shell") {
        const badge = document.createElement("span");
        badge.className = "shell-badge";
        badge.textContent = "SHELL";
        top.appendChild(badge);
      }

      top.append(title);
      if (s.ticketSlug) {
        const ticketBadge = document.createElement("span");
        ticketBadge.className = "ticket-badge";
        ticketBadge.textContent = s.ticketSlug;
        ticketBadge.title = s.ticketTitle ? `${s.ticketSlug} · ${s.ticketTitle}` : s.ticketSlug;
        top.appendChild(ticketBadge);
      }
      top.append(st);

      const sub = document.createElement("div");
      sub.className = "session-opt-sub";

      const subText = document.createElement("span");
      subText.className = "session-opt-sub-text";
      subText.textContent = sessionSubtitle(s);

      sub.insertAdjacentHTML("afterbegin", sessionMachineIcon(s, false));
      sub.append(subText);

      btn.append(top, sub);
      btn.addEventListener("mouseenter", () => {
        menuActiveIndex = optionIdx;
        updateMenuHighlight();
      });
      btn.addEventListener("click", () => chooseSession(s.key));
      sessionListEl.appendChild(btn);
    }
  }
  renderMenuFooter();
}

function updateMenuHighlight(): void {
  const buttons = sessionListEl.querySelectorAll<HTMLButtonElement>(".session-opt");
  buttons.forEach((b, i) => {
    const active = i === menuActiveIndex;
    b.dataset.active = String(active);
    if (active) b.scrollIntoView({ block: "nearest" });
  });
}

// ── Settings rendering (Saved Hubs + Capability-driven Terminal Backend) ────

const CAPABILITY_LABELS: readonly [keyof ChromeTerminalBackendInfo["capabilities"], string][] = [
  ["attach", "Live attach"],
  ["status", "Status"],
  ["events", "Events"],
  ["machines", "Machines"],
  ["manageHosts", "Manage hosts"],
  ["daemonControl", "Daemon control"],
];

function formatMachineStateLabel(st: string): string {
  return st.replace(/_/g, " ");
}

function renderSavedHubs(): void {
  if (!state) return;
  hubSaveFormEl.hidden = !hubSaveFormOpen;
  hubSaveToggleBtn.hidden = hubSaveFormOpen;
  hubsCountEl.textContent = String(savedHubs.length);
  savedHubsEmptyEl.hidden = savedHubs.length > 0;
  savedHubsListEl.innerHTML = "";

  const activeHub = findMatchingSavedHub(savedHubs, state.settings);
  for (const hub of savedHubs) {
    const isActive =
      activeHub?.id === hub.id &&
      hub.host.toLowerCase() === state.settings.host.toLowerCase() &&
      hub.port === state.settings.port &&
      hub.token === state.settings.token;

    const row = document.createElement("div");
    row.className = "hub-row";
    row.dataset.hubId = hub.id;
    row.dataset.active = String(isActive);

    const info = document.createElement("div");
    info.className = "hub-info";

    const titleLine = document.createElement("div");
    titleLine.className = "hub-title-line";

    const nameEl = document.createElement("span");
    nameEl.className = "hub-name";
    nameEl.textContent = hub.name;
    nameEl.title = hub.name;
    titleLine.appendChild(nameEl);

    if (isActive) {
      const tag = document.createElement("span");
      tag.className = "hub-active-tag";
      tag.textContent = state.connection === "connected" ? "Active" : "Selected";
      titleLine.appendChild(tag);
    }

    const addrEl = document.createElement("span");
    addrEl.className = "hub-addr";
    addrEl.textContent = `${hub.host}:${hub.port}`;
    addrEl.title = `${hub.host}:${hub.port}`;

    info.append(titleLine, addrEl);

    const actions = document.createElement("div");
    actions.className = "hub-actions";

    const switchBtn = document.createElement("button");
    switchBtn.type = "button";
    switchBtn.className = isActive ? "dk-btn ghost sm" : "dk-btn primary sm";
    switchBtn.textContent = isActive && state.connection === "connected" ? "Live" : "Connect";
    switchBtn.disabled = isActive && state.connection === "connected";
    switchBtn.dataset.hubConnect = hub.id;
    switchBtn.addEventListener("click", async () => {
      hostInput.value = hub.host;
      portInput.value = String(hub.port);
      tokenInput.value = hub.token;
      await ensureHostPermission(lanHostGrant(hub.host));
      post({ type: "SETTINGS_SAVE", settings: { host: hub.host, port: hub.port, token: hub.token } });
      showToast("info", `Connecting to ${hub.name} (${hub.host}:${hub.port})…`);
    });

    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "dk-btn danger-ghost sm";
    removeBtn.textContent = "×";
    removeBtn.title = `Remove ${hub.name}`;
    removeBtn.setAttribute("aria-label", `Remove hub ${hub.name}`);
    removeBtn.dataset.hubRemove = hub.id;
    removeBtn.addEventListener("click", () => {
      savedHubs = removeSavedHub(savedHubs, hub.id);
      saveHubsToStorage();
      renderSavedHubs();
      showToast("info", `Removed saved hub ${hub.name}.`);
    });

    actions.append(switchBtn, removeBtn);
    row.append(info, actions);
    savedHubsListEl.appendChild(row);
  }
}

function requestDaemonAction(action: "start" | "restart"): void {
  if (!state || state.connection !== "connected" || pendingBackendAction !== null) return;
  const requestId = `daemon-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  pendingBackendAction = {
    requestId,
    kind: "daemon",
    label: action === "restart" ? "Restarting daemon…" : "Starting daemon…",
  };
  daemonFeedback = { tone: "info", text: pendingBackendAction.label };
  lastMachinesRenderKey = "";
  renderTerminalBackend();
  post({ type: "BACKEND_DAEMON", requestId, action });
}

function requestAddMachine(interactive: boolean, override?: { target: string; name?: string }): void {
  if (!state || state.connection !== "connected" || pendingBackendAction !== null) return;
  const target = (override?.target ?? machineTargetInput.value).trim();
  const name = (override?.name ?? machineNameInput.value).trim() || undefined;
  if (!target) {
    machinesFeedback = { tone: "error", text: 'Enter an SSH target first (e.g. "user@192.168.0.10" or "vps").' };
    renderTerminalBackend();
    machineTargetInput.focus();
    return;
  }
  const requestId = `madd-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  pendingBackendAction = {
    requestId,
    kind: "machine.add",
    label: interactive ? `Opening interactive terminal for ${name ?? target}…` : `Adding ${name ?? target}…`,
    target,
    name,
  };
  machineAddNeedsAuth = null;
  machinesFeedback = { tone: "info", text: pendingBackendAction.label };
  lastMachinesRenderKey = "";
  renderTerminalBackend();
  post({ type: "BACKEND_MACHINE_ADD", requestId, target, ...(name ? { name } : {}), ...(interactive ? { interactive: true } : {}) });
}

function requestMachineLogin(name: string): void {
  if (!state || state.connection !== "connected" || pendingBackendAction !== null) return;
  const requestId = `mlogin-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  pendingBackendAction = { requestId, kind: "machine.login", label: `Opening SSH login for ${name}…`, name };
  machinesFeedback = { tone: "info", text: pendingBackendAction.label };
  lastMachinesRenderKey = "";
  renderTerminalBackend();
  post({ type: "BACKEND_MACHINE_LOGIN", requestId, name });
}

function requestMachineUpdate(name: string): void {
  if (!state || state.connection !== "connected" || pendingBackendAction !== null) return;
  const requestId = `mupd-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  pendingBackendAction = { requestId, kind: "machine.update", label: `Updating Herdr Core on ${name}…`, name };
  machinesFeedback = { tone: "info", text: pendingBackendAction.label };
  lastMachinesRenderKey = "";
  renderTerminalBackend();
  post({ type: "BACKEND_MACHINE_UPDATE", requestId, name });
}

function requestMachineRename(name: string, nextName: string): void {
  if (!state || state.connection !== "connected" || pendingBackendAction !== null) return;
  const cleanNext = nextName.trim();
  if (!cleanNext || cleanNext === name) {
    renamingMachine = null;
    renameDraft = "";
    lastMachinesRenderKey = "";
    renderTerminalBackend();
    return;
  }
  const requestId = `mren-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  pendingBackendAction = { requestId, kind: "machine.rename", label: `Renaming ${name} → ${cleanNext}…`, name };
  machinesFeedback = { tone: "info", text: pendingBackendAction.label };
  lastMachinesRenderKey = "";
  renderTerminalBackend();
  post({ type: "BACKEND_MACHINE_RENAME", requestId, name, nextName: cleanNext });
}

function requestMachineRemove(name: string): void {
  if (!state || state.connection !== "connected" || pendingBackendAction !== null) return;
  const requestId = `mrm-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  pendingBackendAction = { requestId, kind: "machine.remove", label: `Removing ${name}…`, name };
  confirmRemoveMachine = null;
  machinesFeedback = { tone: "info", text: pendingBackendAction.label };
  lastMachinesRenderKey = "";
  renderTerminalBackend();
  post({ type: "BACKEND_MACHINE_REMOVE", requestId, name });
}

function renderTerminalBackend(): void {
  if (!state) return;
  const connected = state.connection === "connected";
  const tb = connected ? state.terminalBackend ?? null : null;
  backendRefreshBtn.hidden = !connected;

  if (!tb) {
    backendEmptyEl.hidden = false;
    backendEmptyEl.textContent = connected
      ? "This hub did not advertise terminal backend details."
      : "Connect to a devhq hub to inspect its terminal backend and advertised capabilities.";
    backendBodyEl.hidden = true;
    lastMachinesRenderKey = "";
    return;
  }

  backendEmptyEl.hidden = true;
  backendBodyEl.hidden = false;

  backendLabelEl.textContent = tb.label;
  if (tb.version) {
    backendVersionEl.textContent = tb.version.startsWith("v") ? tb.version : `v${tb.version}`;
    backendVersionEl.hidden = false;
  } else {
    backendVersionEl.hidden = true;
  }
  backendIdEl.textContent = tb.id;

  backendCapsEl.innerHTML = "";
  for (const [key, label] of CAPABILITY_LABELS) {
    const chip = document.createElement("span");
    chip.className = "cap-chip";
    chip.dataset.cap = key;
    chip.dataset.supported = String(Boolean(tb.capabilities[key]));
    chip.textContent = label;
    backendCapsEl.appendChild(chip);
  }

  const busy = pendingBackendAction !== null;

  // Gracefully hide Daemon section when the active backend reports daemonControl: false.
  const showDaemon = Boolean(tb.capabilities.daemonControl);
  backendDaemonEl.hidden = !showDaemon;
  if (showDaemon) {
    const running = Boolean(tb.daemon?.running);
    daemonPillEl.dataset.running = String(running);
    daemonStatusTextEl.textContent = tb.daemon ? (running ? "Running" : "Stopped") : "Unknown";
    const hostVal = tb.daemon?.homeHost?.trim() || "";
    daemonHostRowEl.hidden = !hostVal;
    daemonHostEl.textContent = hostVal;
    const detailVal = tb.daemon?.detail?.trim() || "";
    daemonDetailRowEl.hidden = !detailVal;
    daemonDetailEl.textContent = detailVal;

    const nextAction: "start" | "restart" = running ? "restart" : "start";
    daemonActionBtn.dataset.daemonAction = nextAction;
    daemonActionBtn.disabled = busy;
    daemonActionBtn.textContent =
      busy && pendingBackendAction?.kind === "daemon"
        ? pendingBackendAction.label
        : running
          ? "Restart Daemon"
          : "Start Daemon";

    if (daemonFeedback) {
      daemonFeedbackEl.hidden = false;
      daemonFeedbackEl.dataset.tone = daemonFeedback.tone;
      daemonFeedbackEl.textContent = daemonFeedback.text;
    } else {
      daemonFeedbackEl.hidden = true;
    }
  }

  // Gracefully hide Machines section when the active backend reports machines: false.
  const showMachines = Boolean(tb.capabilities.machines);
  const canManageHosts = Boolean(tb.capabilities.manageHosts);
  backendMachinesEl.hidden = !showMachines;
  if (!showMachines) {
    machineAddToggleBtn.hidden = true;
    machineAddFormEl.hidden = true;
    machineAddOpen = false;
    machineAddNeedsAuth = null;
    renamingMachine = null;
    confirmRemoveMachine = null;
    lastMachinesRenderKey = "";
  }
  if (showMachines) {
    const list = tb.machines ?? [];
    machinesCountEl.textContent = String(list.length);
    machinesEmptyEl.hidden = list.length > 0;

    if (!canManageHosts) {
      machineAddOpen = false;
      machineAddNeedsAuth = null;
      renamingMachine = null;
      confirmRemoveMachine = null;
    }
    machineAddToggleBtn.hidden = !canManageHosts || machineAddOpen;
    machineAddToggleBtn.disabled = busy;
    machineAddFormEl.hidden = !canManageHosts || !machineAddOpen;

    if (canManageHosts && machineAddOpen) {
      machineTargetInput.disabled = busy;
      machineNameInput.disabled = busy;
      machineAddSubmitBtn.disabled = busy;
      machineAddInteractiveBtn.disabled = busy;
      machineAddCancelBtn.disabled = busy;
      machineAddSubmitBtn.textContent = busy && pendingBackendAction?.kind === "machine.add" ? "Adding…" : "Add";
      if (machineAddNeedsAuth) {
        machineAddAuthBox.hidden = false;
        machineAddAuthMsg.textContent = machineAddNeedsAuth.message;
        machineAddOpenTermBtn.disabled = busy;
      } else {
        machineAddAuthBox.hidden = true;
      }
    }

    if (machinesFeedback) {
      machinesFeedbackEl.hidden = false;
      machinesFeedbackEl.dataset.tone = machinesFeedback.tone;
      machinesFeedbackEl.textContent = machinesFeedback.text;
    } else {
      machinesFeedbackEl.hidden = true;
    }

    const machinesKey = JSON.stringify({
      canManageHosts,
      busyKind: pendingBackendAction?.kind ?? null,
      busyName: pendingBackendAction?.name ?? null,
      renamingMachine,
      confirmRemoveMachine,
      list: list.map((m) => [m.name, m.state, m.host ?? "", m.target ?? "", m.version ?? "", Boolean(m.home)]),
    });
    if (machinesKey === lastMachinesRenderKey) return;
    lastMachinesRenderKey = machinesKey;

    machinesListEl.innerHTML = "";
    let focusRenameInput: HTMLInputElement | null = null;

    for (const m of list) {
      const row = document.createElement("div");
      row.className = "machine-row";
      row.dataset.machineName = m.name;

      const topLine = document.createElement("div");
      topLine.className = "machine-row-top";

      const info = document.createElement("div");
      info.className = "machine-info";

      const titleLine = document.createElement("div");
      titleLine.className = "machine-title-line";
      const nameEl = document.createElement("span");
      nameEl.className = "machine-name";
      nameEl.textContent = m.name;
      titleLine.appendChild(nameEl);
      if (m.home) {
        const homeTag = document.createElement("span");
        homeTag.className = "machine-home-tag";
        homeTag.textContent = "Home";
        titleLine.appendChild(homeTag);
      }

      const metaParts: string[] = [];
      if (m.target) metaParts.push(m.target);
      if (m.host && m.host !== m.name) metaParts.push(m.host);
      if (m.version) metaParts.push(m.version.startsWith("v") ? m.version : `v${m.version}`);
      if (metaParts.length > 0) {
        const metaEl = document.createElement("span");
        metaEl.className = "machine-meta";
        metaEl.textContent = metaParts.join(" · ");
        metaEl.title = metaEl.textContent;
        info.append(titleLine, metaEl);
      } else {
        info.append(titleLine);
      }

      const badge = document.createElement("span");
      badge.className = "machine-state";
      badge.dataset.state = m.state;
      badge.textContent = formatMachineStateLabel(m.state);

      topLine.append(info, badge);
      row.appendChild(topLine);

      if (canManageHosts && !m.home) {
        if (renamingMachine === m.name) {
          const renameForm = document.createElement("div");
          renameForm.className = "machine-rename-form";

          const input = document.createElement("input");
          input.type = "text";
          input.className = "dk-input machine-rename-input";
          input.value = renameDraft || m.name;
          input.placeholder = "New host name";
          input.autocomplete = "off";
          input.spellcheck = false;
          input.disabled = busy;
          input.dataset.machineRenameInput = m.name;
          input.addEventListener("input", () => {
            renameDraft = input.value;
          });
          input.addEventListener("keydown", (e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              requestMachineRename(m.name, input.value);
            } else if (e.key === "Escape") {
              e.preventDefault();
              renamingMachine = null;
              renameDraft = "";
              lastMachinesRenderKey = "";
              renderTerminalBackend();
            }
          });

          const saveBtn = document.createElement("button");
          saveBtn.type = "button";
          saveBtn.className = "dk-btn primary xs";
          saveBtn.textContent = "Save";
          saveBtn.disabled = busy;
          saveBtn.dataset.machineRenameSave = m.name;
          saveBtn.addEventListener("click", () => requestMachineRename(m.name, input.value));

          const cancelBtn = document.createElement("button");
          cancelBtn.type = "button";
          cancelBtn.className = "dk-btn ghost xs";
          cancelBtn.textContent = "Cancel";
          cancelBtn.disabled = busy;
          cancelBtn.addEventListener("click", () => {
            renamingMachine = null;
            renameDraft = "";
            lastMachinesRenderKey = "";
            renderTerminalBackend();
          });

          renameForm.append(input, saveBtn, cancelBtn);
          row.appendChild(renameForm);
          focusRenameInput = input;
        } else {
          const actions = document.createElement("div");
          actions.className = "machine-actions";

          const needsAttention = m.state === "needs_login" || m.state === "unreachable";
          const loginBtn = document.createElement("button");
          loginBtn.type = "button";
          loginBtn.className = needsAttention ? "dk-btn accent xs" : "dk-btn ghost xs";
          loginBtn.textContent = m.state === "unreachable" ? "Reconnect" : "Login";
          loginBtn.title = "Open interactive SSH login terminal for this host";
          loginBtn.disabled = busy;
          loginBtn.dataset.machineLogin = m.name;
          loginBtn.addEventListener("click", () => requestMachineLogin(m.name));

          const updateBtn = document.createElement("button");
          updateBtn.type = "button";
          updateBtn.className = "dk-btn ghost xs";
          updateBtn.textContent =
            busy && pendingBackendAction?.kind === "machine.update" && pendingBackendAction.name === m.name
              ? "Updating…"
              : "Update";
          updateBtn.title = "Copy local hc binary to this host and restart its core";
          updateBtn.disabled = busy;
          updateBtn.dataset.machineUpdate = m.name;
          updateBtn.addEventListener("click", () => requestMachineUpdate(m.name));

          const renameBtn = document.createElement("button");
          renameBtn.type = "button";
          renameBtn.className = "dk-btn ghost xs";
          renameBtn.textContent = "Rename";
          renameBtn.disabled = busy;
          renameBtn.dataset.machineRename = m.name;
          renameBtn.addEventListener("click", () => {
            confirmRemoveMachine = null;
            renamingMachine = m.name;
            renameDraft = m.name;
            lastMachinesRenderKey = "";
            renderTerminalBackend();
          });

          actions.append(loginBtn, updateBtn, renameBtn);

          if (confirmRemoveMachine === m.name) {
            const confirmBtn = document.createElement("button");
            confirmBtn.type = "button";
            confirmBtn.className = "dk-btn danger-solid xs";
            confirmBtn.textContent = "Confirm?";
            confirmBtn.title = `Click again to forget ${m.name} (its running terminals stay alive)`;
            confirmBtn.disabled = busy;
            confirmBtn.dataset.machineRemoveConfirm = m.name;
            confirmBtn.addEventListener("click", () => requestMachineRemove(m.name));

            const cancelRmBtn = document.createElement("button");
            cancelRmBtn.type = "button";
            cancelRmBtn.className = "dk-btn ghost xs";
            cancelRmBtn.textContent = "Keep";
            cancelRmBtn.disabled = busy;
            cancelRmBtn.addEventListener("click", () => {
              confirmRemoveMachine = null;
              lastMachinesRenderKey = "";
              renderTerminalBackend();
            });

            actions.append(confirmBtn, cancelRmBtn);
          } else {
            const removeBtn = document.createElement("button");
            removeBtn.type = "button";
            removeBtn.className = "dk-btn danger-ghost xs";
            removeBtn.textContent = "Remove";
            removeBtn.title = `Forget ${m.name} (requires confirmation click)`;
            removeBtn.disabled = busy;
            removeBtn.dataset.machineRemove = m.name;
            removeBtn.addEventListener("click", () => {
              renamingMachine = null;
              confirmRemoveMachine = m.name;
              lastMachinesRenderKey = "";
              renderTerminalBackend();
            });
            actions.appendChild(removeBtn);
          }

          row.appendChild(actions);
        }
      }

      machinesListEl.appendChild(row);
    }

    if (focusRenameInput) {
      const targetEl = focusRenameInput;
      requestAnimationFrame(() => {
        targetEl.focus();
        targetEl.select();
      });
    }
  }
}

// ── Rendering ───────────────────────────────────────────────────────────────

function render(): void {
  if (!state) return;

  // Connection pill, build info & update card
  connPill.dataset.state = state.connection;
  const connText =
    state.connection === "connected"
      ? "Live"
      : state.connection === "connecting"
        ? "…"
        : state.connection === "no_token"
          ? "Token"
          : state.connection === "auth_error"
            ? "Auth"
            : "Offline";
  connLabelEl.textContent = connText;
  connPill.title =
    state.connection === "connected"
      ? `Connected to ${state.settings.host}:${state.settings.port}`
      : state.connectionError ?? `Disconnected (${state.settings.host}:${state.settings.port})`;

  settingsConnBadge.dataset.state = state.connection;
  settingsConnBadge.textContent =
    state.connection === "connected"
      ? "Connected"
      : state.connection === "connecting"
        ? "Connecting…"
        : state.connection === "no_token"
          ? "No token"
          : state.connection === "auth_error"
            ? "Auth error"
            : "Offline";

  const installedLabel = formatInstalledVersion(state.clientVersion, state.clientBuildId);
  const extId = chrome.runtime?.id ?? "";
  betaTagEl.hidden = !/beta/i.test(state.clientVersion);
  buildMetaEl.textContent = installedLabel;
  buildMetaEl.title = extId ? `Installed ${installedLabel} · Extension ID: ${extId}` : `Installed ${installedLabel}`;
  extIdRowEl.hidden = !extId;
  extIdEl.textContent = extId;
  if (state.updateAvailable) {
    const targetShort = state.serverBuildId ? state.serverBuildId.slice(0, 7) : "";
    installStatusBtn.textContent = targetShort ? `Update → ${targetShort}` : "Update ready";
    installStatusBtn.dataset.state = "update";
    installStatusBtn.disabled = false;
    installStatusBtn.title = "Jump to update instructions";
  } else if (state.connection === "connected" && state.serverBuildId) {
    installStatusBtn.textContent = "Up to date";
    installStatusBtn.dataset.state = "ok";
    installStatusBtn.disabled = true;
    installStatusBtn.title = "Matches devhq serve's latest extension build";
  } else if (state.connection === "connected") {
    installStatusBtn.textContent = "Connected";
    installStatusBtn.dataset.state = "ok";
    installStatusBtn.disabled = true;
    installStatusBtn.title = "Connected to devhq serve";
  } else {
    installStatusBtn.textContent = "Offline";
    installStatusBtn.dataset.state = "offline";
    installStatusBtn.disabled = true;
    installStatusBtn.title = "Connect to devhq serve to check for updates";
  }
  updateToggle.hidden = !state.updateAvailable;
  updatePanelEl.hidden = !state.updateAvailable;
  updateUpToDateEl.hidden = !(state.connection === "connected" && Boolean(state.serverBuildId) && !state.updateAvailable);
  const cmds = extensionUpdateCommands(
    state.settings.host,
    state.settings.port,
    isWindowsClient ? { windowsDir: extInstallDir } : { macLinuxDir: extInstallDir },
  );
  if (extDirInput && document.activeElement !== extDirInput) {
    extDirInput.value = extInstallDir;
    extDirInput.placeholder = isWindowsClient ? DEFAULT_EXT_DIR_WINDOWS : DEFAULT_EXT_DIR_POSIX;
  }
  cmdMacEl.textContent = cmds.macLinux;
  cmdMacEl.title = cmds.macLinux;
  cmdWinEl.textContent = cmds.windows;
  cmdWinEl.title = cmds.windows;
  downloadZipLink.href = cmds.zipUrl;
  updateBuildsEl.textContent = formatUpdateRange(
    state.clientVersion,
    state.clientBuildId,
    state.serverExtensionVersion,
    state.serverBuildId,
  );

  if (document.activeElement !== hostInput) hostInput.value = state.settings.host;
  if (document.activeElement !== portInput) portInput.value = String(state.settings.port);
  if (document.activeElement !== tokenInput && !tokenInput.value && state.settings.token) {
    tokenInput.value = state.settings.token;
  }
  if (state.connection === "no_token" || state.connection === "auth_error") {
    if (autoOpenedSettingsForConn !== state.connection) {
      autoOpenedSettingsForConn = state.connection;
      if (workspaceTab !== "settings") {
        previousWorkspaceTab = workspaceTab;
        workspaceTab = "settings";
      }
    }
  } else if (state.connection === "connected") {
    autoOpenedSettingsForConn = null;
  }

  if (state.connectionError && state.connection !== "connected") {
    banner.textContent = state.connectionError;
    banner.hidden = false;
  } else {
    banner.hidden = true;
  }

  if (state.connection !== "connected") {
    if (pendingReply !== null) pendingReply = null;
    if (pendingThreadMutation !== null) pendingThreadMutation = null;
    if (pendingOrchStart !== null) pendingOrchStart = null;
    if (pendingTermLaunch !== null) pendingTermLaunch = null;
    if (pendingBackendAction !== null) pendingBackendAction = null;
  }

  // Strictly per-tab session resolution on BOTH local and non-local tabs (zero cross-tab leaking).
  const prevChosen = chosenSessionKey;
  const resolvedKey = resolveTabSessionKey({
    tab: state.activeTab,
    tabAllowed: state.activeTabAllowed,
    tabSessions: state.tabSessions,
    bindings: state.bindings,
    workspaces: state.workspaces,
    previewDomains: state.previewDomains,
    preferredSessions: state.preferredSessions,
    sessions: state.sessions,
    currentSessionKey: chosenSessionKey,
  });
  if (
    state.connection === "connected" &&
    prevChosen &&
    !resolvedKey &&
    !state.sessions.some((s) => s.key === prevChosen) &&
    liveTerm?.sessionKey === prevChosen
  ) {
    showToast("warn", "Session ended — select another session to continue.");
  }
  chosenSessionKey = resolvedKey;

  const activeTabId = state.activeTab?.tabId ?? null;
  const activePageUrl = state.activeTabAllowed && state.activeTab ? state.activeTab.url : null;
  const activePageKey = activePageUrl ? normalizePageKey(activePageUrl) : "";
  const activeTabOrigin = threadOrigin(activePageUrl);

  const originChanged = activeTabOrigin !== lastObservedOrigin;
  if (activeTabId !== lastActiveTabId || activePageKey !== lastActivePageKey || originChanged) {
    lastActiveTabId = activeTabId;
    lastActivePageKey = activePageKey;
    lastObservedOrigin = activeTabOrigin;
    lastThreadsRenderKey = "";
    if (expandedThreadId) {
      const effectiveScope: ThreadScopeFilter = !activePageKey ? "all" : threadScopeFilter;
      const visibleAfterSwitch = filterThreadsForPanel(state.threads ?? [], {
        statusFilter: threadStatusFilter,
        scopeFilter: effectiveScope,
        activePageUrl,
      });
      if (originChanged || !visibleAfterSwitch.some((t) => t.id === expandedThreadId)) {
        expandedThreadId = null;
      }
    }
    clearPageThreadHover();
    syncPageThreadSelection(workspaceTab === "threads" ? expandedThreadId : null);
  }

  const currentSession = selectedSession();
  const currentVal = currentSession?.key ?? "";
  const activeBinding = state.activeTab ? state.bindings.find((b) => b.tabId === state!.activeTab!.tabId) : undefined;

  // Session picker trigger in Row 1
  if (currentSession) {
    const isShell = isPlainShellSession(currentSession);
    const badgeKind = sessionBadgeKind(currentSession);
    sessionDot.hidden = false;
    sessionDot.dataset.state = isShell && currentSession.status === "unknown" ? "idle" : currentSession.status;
    sessionOrchBadge.hidden = badgeKind !== "orch";
    if (badgeKind === "auth") {
      sessionShellBadge.hidden = false;
      sessionShellBadge.dataset.kind = "auth";
      sessionShellBadge.textContent = "AUTH";
    } else if (badgeKind === "shell") {
      sessionShellBadge.hidden = false;
      delete sessionShellBadge.dataset.kind;
      sessionShellBadge.textContent = "SHELL";
    } else {
      sessionShellBadge.hidden = true;
    }
    if (isRemoteSession(currentSession) && currentSession.machine) {
      sessionHostBadge.hidden = false;
      sessionHostBadge.dataset.remote = "true";
      sessionHostBadge.innerHTML = sessionMachineIcon(currentSession, false);
    } else {
      sessionHostBadge.hidden = true;
      delete sessionHostBadge.dataset.remote;
    }
    sessionNameEl.textContent = sessionTitle(currentSession);
    sessionNameEl.dataset.empty = "false";
    if (currentSession.ticketSlug) {
      sessionTicketBadge.textContent = currentSession.ticketSlug;
      sessionTicketBadge.title = currentSession.ticketTitle
        ? `${currentSession.ticketSlug} · ${currentSession.ticketTitle}`
        : currentSession.ticketSlug;
      sessionTicketBadge.hidden = false;
    } else {
      sessionTicketBadge.hidden = true;
      sessionTicketBadge.textContent = "";
      sessionTicketBadge.removeAttribute("title");
    }
    const ticketHover = currentSession.ticketSlug
      ? ` · ${currentSession.ticketSlug}${currentSession.ticketTitle ? `: ${currentSession.ticketTitle}` : ""}`
      : "";
    sessionTrigger.title = `${sessionTitle(currentSession)}${ticketHover}${currentSession.where ? ` (${currentSession.where})` : ""} · ${sessionSubtitle(currentSession)}`;
    const addr = sessionAddress(currentSession);
    if (addr) {
      sessionIdEl.textContent = addr;
      sessionIdEl.hidden = false;
    } else {
      sessionIdEl.hidden = true;
    }
  } else {
    sessionDot.hidden = true;
    sessionOrchBadge.hidden = true;
    sessionShellBadge.hidden = true;
    sessionHostBadge.hidden = true;
    sessionTicketBadge.hidden = true;
    sessionTicketBadge.textContent = "";
    sessionNameEl.textContent = state.activeTab
      ? `Bind ${formatTabHost(state.activeTab.url)}…`
      : state.sessions.length > 0
        ? `Select session (${state.sessions.length})…`
        : "Select session…";
    sessionNameEl.dataset.empty = "true";
    sessionTrigger.title = "Choose a session to bind to this tab";
    sessionIdEl.hidden = true;
  }

  if (menuOpen) renderSessionMenu();

  // Compact unbind button (whenever a session is bound/active on ANY tab, local or non-local)
  const hasTabSession = Boolean(state.activeTab && state.tabSessions?.[state.activeTab.tabId]);
  const canUnbind = Boolean(
    (state.activeTabAllowed && (activeBinding || hasTabSession || currentSession)) ||
      (!state.activeTabAllowed && (hasTabSession || currentSession)),
  );
  unbindBtn.hidden = !canUnbind;

  // Binding metadata strip: agent-attached mismatch on local tabs, or non-local tab binding notice.
  // Gated by `lastBindingMetaSig` so frequent `STATE_SNAPSHOT` pushes while an agent is thinking
  // never rebuild DOM or nudge layout above the live terminal.
  if (activeBinding && activeBinding.boundBy === "agent" && activeBinding.sessionKey !== currentVal) {
    const agentSess = state.sessions.find((s) => s.key === activeBinding.sessionKey);
    const agentLabel = agentSess ? shortSessionLabel(agentSess) : activeBinding.sessionKey;
    const sig = `agent:${activeBinding.sessionKey}:${agentLabel}:${agentSess ? 1 : 0}`;
    if (lastBindingMetaSig !== sig) {
      lastBindingMetaSig = sig;
      bindingMeta.hidden = false;
      delete bindingMeta.dataset.kind;
      bindingMeta.innerHTML = "";
      const metaText = document.createElement("span");
      metaText.textContent = `Agent attached: ${agentLabel}`;
      bindingMeta.appendChild(metaText);
      if (agentSess) {
        const switchBtn = document.createElement("button");
        switchBtn.type = "button";
        switchBtn.className = "link-btn";
        switchBtn.textContent = "Switch";
        switchBtn.addEventListener("click", () => chooseSession(agentSess.key));
        bindingMeta.appendChild(switchBtn);
      }
    }
  } else if (!state.activeTabAllowed && state.activeTab && currentSession) {
    const sig = "tab-bound";
    if (lastBindingMetaSig !== sig) {
      lastBindingMetaSig = sig;
      bindingMeta.hidden = false;
      bindingMeta.dataset.kind = "tab-bound";
      bindingMeta.innerHTML = "";
      const label = document.createElement("span");
      label.textContent = "Bound to this tab";
      const note = document.createElement("span");
      note.className = "binding-meta-note";
      note.textContent = "Annotate available on local/LAN tabs";
      bindingMeta.append(label, note);
    }
  } else if (lastBindingMetaSig !== "hidden") {
    lastBindingMetaSig = "hidden";
    bindingMeta.hidden = true;
    delete bindingMeta.dataset.kind;
  }

  renderAgentAccessStrip(agentAccessEl, state.activeTabAgentAccess ?? null, state.activeTab, (tabId, url, allowed) =>
    post({ type: "AGENT_ACCESS_SET", tabId, url, allowed }),
  );

  renderBlockedBanner(state.connection === "connected" ? currentSession : null);
  renderQueuedReady();

  // Row 1 Settings gear active state
  settingsToggle.setAttribute("aria-pressed", String(workspaceTab === "settings"));

  // Row 2: workspace tabs, app-scoped thread count badge & ready dot, zoom, Annotate
  const allThreads = state.threads ?? [];
  const badge = summarizeThreadBadge(allThreads, activePageUrl);

  threadCountEl.textContent = String(badge.badgeCount);
  const hasReadyBadge = badge.badgeDoneCount > 0;
  const hasWorkingBadge = !hasReadyBadge && badge.badgeAcknowledgedCount > 0;
  threadCountEl.dataset.answered = String(hasReadyBadge);
  threadCountEl.dataset.working = String(hasWorkingBadge);
  threadsAnsweredDot.hidden = !hasReadyBadge && !hasWorkingBadge;
  if (hasWorkingBadge) {
    threadsAnsweredDot.dataset.tone = "working";
    threadsAnsweredDot.title = "In progress";
  } else {
    delete threadsAnsweredDot.dataset.tone;
    threadsAnsweredDot.title = "Ready to verify";
  }

  for (const btn of workspaceTabBtns) {
    const isTab = btn.dataset.workspaceTab === workspaceTab;
    btn.setAttribute("aria-selected", String(isTab));
    if (btn.dataset.workspaceTab === "threads") {
      const scopeBits = [
        badge.badgeDoneCount > 0 ? `${badge.badgeDoneCount} ready` : "",
        badge.badgeAcknowledgedCount > 0 ? `${badge.badgeAcknowledgedCount} in progress` : "",
      ].filter(Boolean);
      const scopeDetail = scopeBits.length > 0 ? ` (${scopeBits.join(", ")})` : "";
      const allBits = [
        badge.allDoneCount > 0 ? `${badge.allDoneCount} ready` : "",
        badge.allAcknowledgedCount > 0 ? `${badge.allAcknowledgedCount} in progress` : "",
      ].filter(Boolean);
      const allDetail = allBits.length > 0 ? ` · ${allBits.join(", ")}` : "";
      btn.title = badge.scopedToApp
        ? `${badge.pageActiveCount} on this page · ${badge.appActiveCount} in this app${scopeDetail} · ${badge.allActiveCount} total`
        : `${badge.allActiveCount} total active${allDetail}`;
    }
  }

  const seaBadge = seaTabBadge(state.sea);
  seaCountEl.hidden = seaBadge.count === 0;
  seaCountEl.textContent = String(seaBadge.count);
  if (seaBadge.tone) seaCountEl.dataset.tone = seaBadge.tone;
  else delete seaCountEl.dataset.tone;
  const seaTabBtn = workspaceTabBtns.find((b) => b.dataset.workspaceTab === "sea");
  if (seaTabBtn) seaTabBtn.title = seaBadge.title;

  zoomGroupEl.hidden = workspaceTab !== "terminal";
  panelInspectBtn.hidden = !panelAnnotateEnabled;
  panelInspectBtn.setAttribute("aria-pressed", String(panelAnnotator.isActive()));

  pickerBtn.disabled = !state.activeTabAllowed;
  pickerBtn.dataset.active = String(state.pickerActive);
  pickerLabel.textContent = state.pickerActive ? "Done" : "Annotate";
  pickerBtn.title = state.activeTabAllowed
    ? state.pickerActive
      ? "Exit annotate mode (Esc)"
      : "Annotate page (Alt+Shift+P)"
    : "Switch to a localhost, private-LAN or preview-domain tab to annotate";

  // Workspace body panes (zero header push: Settings replaces workspace body in place)
  terminalPane.hidden = workspaceTab !== "terminal";
  threadsPaneEl.hidden = workspaceTab !== "threads";
  seaPaneEl.hidden = workspaceTab !== "sea";
  settingsPaneEl.hidden = workspaceTab !== "settings";

  // Live terminal lifecycle (stays connected in background across Threads & Settings)
  const projects = state.projects ?? [];
  if (activeTabOrigin !== lastOrchTabOrigin) {
    lastOrchTabOrigin = activeTabOrigin;
    selectedOrchProject = guessProjectForTab(state.activeTabAllowed ? state.activeTab : null, projects);
  } else if (!selectedOrchProject || !projects.some((p) => p.name === selectedOrchProject)) {
    selectedOrchProject = guessProjectForTab(state.activeTabAllowed ? state.activeTab : null, projects);
  }

  if (currentSession && state.connection === "connected") {
    herdrEmpty.hidden = true;
    termWrap.hidden = false;
    if (currentSession.controllable) {
      attachLiveTerminal(currentSession);
    } else {
      detachLiveTerminal();
    }
    updateTermStatus();
  } else {
    herdrEmpty.hidden = false;
    termWrap.hidden = true;
    const canLaunchOrch = state.connection === "connected" && projects.length > 0;
    const tabHostLabel = state.activeTab ? formatTabHost(state.activeTab.url) : null;
    herdrEmptyMsg.textContent =
      state.connection !== "connected"
        ? "Connect to devhq serve in Settings (⚙) to attach live sessions."
        : tabHostLabel
          ? canLaunchOrch
            ? `No session bound to ${tabHostLabel} yet — select one above, or start a project orchestrator:`
            : `No session bound to ${tabHostLabel} yet — select one above.`
          : canLaunchOrch
            ? "Select a session above, or start a project orchestrator:"
            : "Select a session above to attach its live terminal.";

    orchLaunchEl.hidden = !canLaunchOrch;
    if (canLaunchOrch) {
      const chosenProj = syncProjectSelectOptions(orchProjectSelect, projects, selectedOrchProject);
      selectedOrchProject = chosenProj || null;
      const liveOrch = findProjectOrchestrator(state.sessions, chosenProj);
      const busy = pendingOrchStart !== null;
      orchProjectSelect.disabled = busy;
      orchStartBtn.disabled = busy || !chosenProj;
      orchStartBtn.textContent = busy
        ? "Starting…"
        : liveOrch
          ? "Attach Orchestrator"
          : "Start Orchestrator";
    }
    detachLiveTerminal();
    updateTermStatus();
  }

  if (workspaceTab === "threads") {
    renderThreads();
  } else if (workspaceTab === "sea") {
    renderSea();
  } else if (workspaceTab === "settings") {
    waitingAlertsToggle.checked = state.waitingNotificationsEnabled;
    waitingAlertsTestBtn.hidden = !state.waitingNotificationsEnabled;
    panelAnnotateToggle.checked = panelAnnotateEnabled;
    panelAnnotateActions.hidden = !panelAnnotateEnabled;
    for (const btn of sidePanelModeBtns) btn.setAttribute("aria-checked", String(btn.dataset.sidePanelMode === state.sidePanelMode));
    renderScreenshotPermissionStatus();
    renderSavedHubs();
    renderTerminalBackend();
  }
}

// ── Blocked Prompt Banner & queued comments ─────────────────────────────────
// #48: nothing goes past a prompt, and nothing queued is sent, without his click.

function hubRequestId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

/** Ask the hub through the background and wait for its answer; null when the background went away first. */
function askHub<R extends PanelHubRequest>(req: R): Promise<PanelHubResultFor<R> | null> {
  return new Promise((resolve) => {
    pendingHubRequests.set(req.requestId, (res) => resolve(res as PanelHubResultFor<R> | null));
    post(req);
  });
}

/** Read the banner's prompt from its session's screen (again). */
async function readBlockedPrompt(): Promise<void> {
  const reading = blockedPrompt;
  if (!reading || reading.loading) return;
  blockedPrompt = { ...reading, loading: true, error: null };
  const res = await askHub({ type: "PROMPT_READ", requestId: hubRequestId("prompt"), sessionKey: reading.sessionKey });
  // A different prompt (or none) took its place while this one was read.
  if (blockedPrompt?.sig !== reading.sig) return;
  blockedPrompt =
    res?.ok && res.prompt
      ? { ...blockedPrompt, loading: false, prompt: res.prompt }
      : { ...blockedPrompt, loading: false, error: res?.error ?? "Lost the extension's background worker — try again." };
  render();
}

type PromptAnswer = { action: "keys"; keys: string[] } | { action: "text"; keys: string[]; text: string };

/** His answer to the prompt he sees, refused by the hub as stale if it changed since (`expectedMessage`). */
async function answerBlockedPrompt(sessionKey: string, prompt: BlockedPromptSnapshot, answer: PromptAnswer): Promise<void> {
  if (promptAnswerInFlight) return;
  promptAnswerInFlight = true;
  render();
  const res = await askHub({
    type: "PROMPT_RESPOND",
    requestId: hubRequestId("answer"),
    sessionKey,
    ...answer,
    expectedMessage: prompt.message,
  });
  promptAnswerInFlight = false;
  const notice = promptRespondNotice(res);
  showToast(notice.tone, notice.text);
  if (res?.ok) {
    if (answer.action === "text") blockedTextInput.value = "";
    if (blockedPrompt?.sessionKey === sessionKey) blockedPrompt = { ...blockedPrompt, answered: true };
    answeredSessionKey = sessionKey;
  } else if (res?.status === "stale" && blockedPrompt?.sessionKey === sessionKey) {
    void readBlockedPrompt();
  }
  render();
}

/** The banner over every tab while the active session waits on a prompt: what it asks, and its answers as buttons. */
function renderBlockedBanner(session: ChromeSessionSummary | null): void {
  const sig = blockedPromptSig(session);
  if (!session || !sig) {
    blockedPrompt = null;
    lastBlockedBannerSig = "";
    blockedBannerEl.hidden = true;
    return;
  }
  if (blockedPrompt?.sig !== sig) {
    blockedPrompt = { sig, sessionKey: session.key, prompt: null, error: null, loading: false, answered: false };
    void readBlockedPrompt();
  }
  blockedBannerEl.hidden = false;
  const { prompt, error, loading, answered } = blockedPrompt;
  const viewSig = JSON.stringify([sig, prompt, error, loading, answered, promptAnswerInFlight]);
  if (viewSig === lastBlockedBannerSig) return;
  lastBlockedBannerSig = viewSig;

  const title = prompt?.title || stripMarkdownInline(session.message ?? "") || "Waiting on a prompt";
  blockedTitleEl.textContent = title;
  blockedTitleEl.title = title;
  blockedRefreshBtn.disabled = loading;
  blockedRefreshBtn.textContent = loading ? "Reading…" : "Refresh";
  blockedExcerptEl.hidden = !prompt?.excerpt;
  blockedExcerptEl.textContent = prompt?.excerpt ?? "";
  const note = error ?? (answered ? "Answered — waiting for the session to move on. Refresh if it asks again." : null);
  blockedNoteEl.hidden = note === null;
  blockedNoteEl.textContent = note ?? "";

  const locked = promptAnswerInFlight || answered;
  blockedOptionsEl.replaceChildren(
    ...(prompt?.options ?? []).map((opt) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = promptOptionClass(opt.tone);
      btn.dataset.tone = opt.tone;
      btn.dataset.selected = String(opt.selected);
      btn.textContent = opt.label;
      btn.title = `Press ${opt.keys.join(", ")}`;
      btn.disabled = locked;
      btn.addEventListener("click", () => void answerBlockedPrompt(session.key, prompt!, { action: "keys", keys: opt.keys }));
      return btn;
    }),
  );
  blockedTextForm.hidden = !prompt?.allowsFreeText;
  blockedTextInput.disabled = locked;
  blockedTextSendBtn.disabled = locked;
}

/** Send queued threads one at a time, strictly on his click (#48), stopping at the first refusal. */
async function deliverQueued(threadIds: readonly string[]): Promise<void> {
  if (deliveringQueued || threadIds.length === 0) return;
  deliveringQueued = true;
  lastThreadsRenderKey = "";
  render();
  let outcome: { tone: "info" | "warn" | "error"; text: string } = {
    tone: "info",
    text: threadIds.length === 1 ? "Queued comment sent." : "Queued comments sent.",
  };
  for (const threadId of threadIds) {
    // One batch's threads go out together: skip any an earlier Send here already took.
    if (!state?.threads.some((t) => t.id === threadId && isQueuedThread(t))) continue;
    const res = await askHub({ type: "THREAD_DELIVER", requestId: hubRequestId("deliver"), threadId });
    if (!res?.ok) {
      outcome = {
        tone: res?.status === "blocked" ? "warn" : "error",
        text: res?.message ?? "Lost the extension's background worker — try again.",
      };
      break;
    }
  }
  deliveringQueued = false;
  showToast(outcome.tone, outcome.text);
  lastThreadsRenderKey = "";
  render();
}

/** "Prompt answered — N queued comments ready", offered right after he answers a prompt with comments queued behind it. */
function renderQueuedReady(): void {
  const queued = state && answeredSessionKey ? queuedThreadsForSession(state.threads, answeredSessionKey) : [];
  if (!state || queued.length === 0) {
    answeredSessionKey = null;
    queuedReadyEl.hidden = true;
    return;
  }
  const waiting = queuedSendBlocked(queued[0], state.sessions);
  queuedReadyEl.hidden = false;
  queuedReadyTextEl.textContent = queuedReadyText(queued.length);
  queuedReadySendBtn.textContent = deliveringQueued ? "Sending…" : "Send queued";
  queuedReadySendBtn.disabled = deliveringQueued || waiting || state.connection !== "connected";
  queuedReadySendBtn.title = waiting ? QUEUED_SEND_BLOCKED_TITLE : "Send each queued comment to its session now";
}

// ── First-class Threads workspace ───────────────────────────────────────────

function syncPageThreadSelection(threadId: string | null): void {
  const activePageUrl = state?.activeTabAllowed && state.activeTab ? state.activeTab.url : null;
  const activeKey = activePageUrl ? normalizePageKey(activePageUrl) : "";
  let effectiveId: string | null = null;
  if (threadId && activeKey && workspaceTab === "threads" && state) {
    const match = state.threads.find(
      (t) => t.id === threadId && t.kind !== "note" && t.status !== "resolved" && t.pageKey === activeKey,
    );
    if (match) effectiveId = match.id;
  }
  if (effectiveId === lastSentSelectedThreadId) return;
  lastSentSelectedThreadId = effectiveId;
  post({ type: "THREAD_SELECT_PAGE", threadId: effectiveId });
}

function setPageThreadHover(threadId: string | null): void {
  if (threadId === lastSentHoveredThreadId) return;
  lastSentHoveredThreadId = threadId;
  post({ type: "THREAD_HOVER_PAGE", threadId });
}

function clearPageThreadHover(): void {
  setPageThreadHover(null);
}

function resolveReplySession(thread: AnnotationThread): ChromeSessionSummary | null {
  const chosen = selectedSession();
  if (chosen && chosen.controllable && !isPlainShellSession(chosen)) return chosen;
  if (!state || !thread.sessionId) return chosen && !isPlainShellSession(chosen) ? chosen : null;
  const fromThread = state.sessions.find((s) => s.key === thread.sessionId && s.controllable && !isPlainShellSession(s));
  return fromThread ?? (chosen && !isPlainShellSession(chosen) ? chosen : null);
}

function sendThreadReply(thread: AnnotationThread, textarea: HTMLTextAreaElement): void {
  if (!state || state.connection !== "connected" || pendingReply !== null) return;
  const body = textarea.value.trim();
  if (!body) {
    textarea.focus();
    return;
  }
  const targetSess = resolveReplySession(thread);
  if (!targetSess) {
    showToast("warn", "Select a live Herdr session above before sending a reply.");
    return;
  }
  const requestId = `treply-${Date.now()}`;
  pendingReply = { requestId, threadId: thread.id };
  threadReplyDrafts.set(thread.id, textarea.value);
  lastThreadsRenderKey = "";
  render();
  post({
    type: "THREAD_REPLY",
    requestId,
    threadId: thread.id,
    body,
    sessionId: targetSess.key,
  });
}

function openThreadInPanel(threadId: string): void {
  const thread = state?.threads.find((t) => t.id === threadId) ?? null;
  if (thread) {
    threadStatusFilter = thread.status === "resolved" ? "resolved" : "active";
    const activePageUrl = state?.activeTabAllowed && state.activeTab ? state.activeTab.url : null;
    const activeKey = activePageUrl ? normalizePageKey(activePageUrl) : "";
    if (activeKey && filterThreadsByScope([thread], threadScopeFilter, activePageUrl).length === 0) {
      threadScopeFilter = "app";
      if (filterThreadsByScope([thread], "app", activePageUrl).length === 0) {
        showToast("info", `That thread is on ${formatTabHost(thread.pageUrl ?? "")} — open that app to see it here.`);
      }
    }
  }
  previousWorkspaceTab = "threads";
  workspaceTab = "threads";
  expandedThreadId = threadId;
  pendingFocusReplyThreadId = threadId;
  lastThreadsRenderKey = "";
  render();
  syncPageThreadSelection(threadId);
}

function truncateOptionText(raw: string, max = 38): string {
  const cleaned = raw.replace(/\s+/g, " ").trim();
  return cleaned.length <= max ? cleaned : `${cleaned.slice(0, max - 1)}…`;
}

function buildTicketSelectElement(
  t: AnnotationThread,
  tickets: readonly ChromeTicketSummary[],
  disabled: boolean,
): HTMLSelectElement {
  const select = document.createElement("select");
  select.className = "thread-ticket-select";
  select.setAttribute("aria-label", "Linked ticket");
  select.dataset.threadTicketSelect = t.id;
  select.disabled = disabled;

  const unlinkedOpt = document.createElement("option");
  unlinkedOpt.value = "";
  unlinkedOpt.textContent = "Unlinked";
  select.appendChild(unlinkedOpt);

  const openTickets = tickets.filter((tk) => tk.status !== "done" && tk.status !== "archived");
  const doneTickets = tickets.filter((tk) => tk.status === "done");
  const archivedCurrent =
    t.ticketSlug ? tickets.find((tk) => tk.slug === t.ticketSlug && tk.status === "archived") ?? null : null;

  const addOption = (parent: HTMLSelectElement | HTMLOptGroupElement, tk: ChromeTicketSummary) => {
    const opt = document.createElement("option");
    opt.value = tk.slug;
    opt.textContent = `${tk.slug} · ${truncateOptionText(tk.title)}`;
    parent.appendChild(opt);
  };

  const hasCurrentInList = Boolean(t.ticketSlug && tickets.some((tk) => tk.slug === t.ticketSlug));
  if (t.ticketSlug && !hasCurrentInList) {
    const curOpt = document.createElement("option");
    curOpt.value = t.ticketSlug;
    curOpt.textContent = t.ticketSlug;
    select.appendChild(curOpt);
  }

  if (openTickets.length > 0 && doneTickets.length > 0) {
    const openGroup = document.createElement("optgroup");
    openGroup.label = "Open";
    for (const tk of openTickets) addOption(openGroup, tk);
    select.appendChild(openGroup);

    const doneGroup = document.createElement("optgroup");
    doneGroup.label = "Done";
    for (const tk of doneTickets) addOption(doneGroup, tk);
    select.appendChild(doneGroup);
  } else {
    for (const tk of openTickets) addOption(select, tk);
    for (const tk of doneTickets) addOption(select, tk);
  }

  if (archivedCurrent) {
    const archGroup = document.createElement("optgroup");
    archGroup.label = "Archived";
    addOption(archGroup, archivedCurrent);
    select.appendChild(archGroup);
  }

  select.value = t.ticketSlug ?? "";
  select.addEventListener("change", () => {
    if (!state || state.connection !== "connected" || pendingThreadMutation !== null) return;
    const nextSlug = select.value.trim() || null;
    if (nextSlug === (t.ticketSlug ?? null)) return;
    const requestId = `link-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    pendingThreadMutation = { requestId, threadId: t.id, action: "link" };
    lastThreadsRenderKey = "";
    render();
    post({ type: "THREAD_LINK", requestId, threadId: t.id, ticketSlug: nextSlug });
  });
  return select;
}

function renderThreads(): void {
  if (!state) return;
  const allThreads = state.threads ?? [];
  const allTickets = state.tickets ?? [];
  const ticketBySlug = new Map<string, ChromeTicketSummary>();
  for (const tk of allTickets) {
    if (tk.slug) ticketBySlug.set(tk.slug, tk);
  }

  const activePageUrl = state.activeTabAllowed && state.activeTab ? state.activeTab.url : null;
  const activeKey = activePageUrl ? normalizePageKey(activePageUrl) : "";
  const activeOrigin = threadOrigin(activePageUrl);
  const appLabel = formatTabHost(activePageUrl);
  const effectiveScope: ThreadScopeFilter = !activeKey ? "all" : threadScopeFilter;

  // On a workspace's tab the list is its ticket's (pins, tasks, agent plan); another workspace starts scoped again.
  const activeWorkspace = state.activeWorkspace ?? null;
  if ((activeWorkspace?.uid ?? null) !== tasksScopedWorkspaceUid) {
    tasksScopedWorkspaceUid = activeWorkspace?.uid ?? null;
    tasksShowAllTickets = false;
  }
  const scopeTicket = tasksScopeTicket(activeWorkspace, tasksShowAllTickets);
  const allTasks = state.tasks ?? [];
  const board = scopeTicket ? ticketTaskBoard(scopeTicket, allThreads, allTasks, threadStatusFilter) : null;

  threadScopeGroup.hidden = !activeKey || board !== null;
  threadViewGroup.hidden = board !== null;
  for (const btn of threadStatusBtns) {
    btn.setAttribute("aria-selected", String(btn.dataset.threadStatus === threadStatusFilter));
  }
  for (const btn of threadScopeBtns) {
    const scope = btn.dataset.threadScope;
    btn.setAttribute("aria-selected", String(scope === effectiveScope));
    if (scope === "page") {
      btn.title = activeKey ? `Threads on ${activeKey}` : "Threads on this page";
    } else if (scope === "app") {
      btn.title = activeOrigin ? `Threads across ${appLabel}` : "Threads across this app";
    }
  }
  for (const btn of threadViewBtns) {
    btn.setAttribute("aria-selected", String(btn.dataset.threadView === threadViewMode));
  }

  if (scopeTicket) {
    // His pins and tasks on the ticket, open and done; the agent's plan keeps its own tally.
    const mine = (b: TicketTaskBoard) => String(b.pins.length + b.humanTasks.length);
    threadActiveNEl.textContent = mine(ticketTaskBoard(scopeTicket, allThreads, allTasks, "active"));
    threadResolvedNEl.textContent = mine(ticketTaskBoard(scopeTicket, allThreads, allTasks, "resolved"));
  } else {
    const scopedForCounts = filterThreadsByScope(allThreads, effectiveScope, activePageUrl);
    threadActiveNEl.textContent = String(scopedForCounts.filter((t) => t.status !== "resolved").length);
    threadResolvedNEl.textContent = String(scopedForCounts.filter((t) => t.status === "resolved").length);
  }

  const pagePinMap = activePageUrl ? pageThreadIndexMap(allThreads, activePageUrl) : new Map<string, number>();

  const visible = board
    ? board.pins
    : filterThreadsForPanel(allThreads, {
        statusFilter: threadStatusFilter,
        scopeFilter: effectiveScope,
        activePageUrl,
      });

  // If the previously selected thread was resolved, deleted, or filtered out, clear the page highlight.
  if (expandedThreadId && !visible.some((t) => t.id === expandedThreadId)) {
    syncPageThreadSelection(null);
  } else {
    syncPageThreadSelection(expandedThreadId);
  }

  const statusMatches = (t: AnnotationThread) =>
    threadStatusFilter === "resolved" ? t.status === "resolved" : t.status !== "resolved";
  const statusFilteredAll = allThreads.filter(statusMatches);
  const inPageIds = new Set(filterThreadsByScope(statusFilteredAll, "page", activePageUrl).map((t) => t.id));
  const inAppList = activeOrigin ? filterThreadsByScope(statusFilteredAll, "app", activePageUrl) : [];
  const otherInAppCount =
    activeKey && activeOrigin ? inAppList.filter((t) => !inPageIds.has(t.id)).length : 0;

  const chosenSess = selectedSession();
  const renderKey = JSON.stringify({
    conn: state.connection,
    host: state.settings.host,
    port: state.settings.port,
    statusFilter: threadStatusFilter,
    effectiveScope,
    threadViewMode,
    activeKey,
    activeOrigin,
    otherInAppCount,
    expandedThreadId,
    pendingReply,
    pendingThreadMutation,
    deliveringQueued,
    blockedKeys: state.sessions.filter((s) => s.status === "blocked").map((s) => s.key),
    chosenKey: chosenSess?.key ?? null,
    chosenCtrl: chosenSess?.controllable ?? false,
    sessionsReplySig: state.sessions.map((s) => `${s.key}:${s.controllable ? 1 : 0}:${s.kind ?? "agent"}`).join(","),
    ticketsSig: allTickets.map((tk) => `${tk.slug}:${tk.status}:${tk.title}`).join("|"),
    workspace: activeWorkspace ? [activeWorkspace.uid, activeWorkspace.ticketSlug, activeWorkspace.ticketTitle] : null,
    tasksShowAllTickets,
    board: board && {
      tasks: [...board.humanTasks, ...board.agentPlan].map((t) => [t.id, t.status, t.blockedReason ?? "", t.title, t.updatedAt, t.messages.length]),
      planOpen: board.agentPlanOpen,
    },
    addTaskPending,
    tasksChanging: [...tasksChanging],
    openTaskReplyId,
    agentPlanFold,
    focusPending: pendingFocusReplyThreadId,
    items: visible.map((t) => [
      t.id,
      t.kind,
      pagePinMap.get(t.id) ?? 0,
      t.status,
      t.ticketSlug ?? "",
      t.deliveryState ?? "",
      t.updatedAt,
      t.messages.length,
      t.messages[0]?.body ?? "",
      t.messages[t.messages.length - 1]?.id ?? "",
      t.messages[t.messages.length - 1]?.authorLabel ?? "",
    ]),
  });
  if (renderKey === lastThreadsRenderKey) return;
  lastThreadsRenderKey = renderKey;

  renderWorkspaceBanner(activeWorkspace, scopeTicket, scopeTicket ? (ticketBySlug.get(scopeTicket) ?? null) : null);

  // Preserve active typing focus & caret when a live thread update arrives mid-composition.
  const activeEl = document.activeElement as HTMLTextAreaElement | null;
  const focusedReplyId = activeEl?.dataset?.threadReplyId ?? null;
  const focusedTaskInput = activeEl?.dataset?.taskInput ?? null;
  const focusedSelStart = focusedReplyId || focusedTaskInput ? activeEl?.selectionStart ?? null : null;
  const focusedSelEnd = focusedReplyId || focusedTaskInput ? activeEl?.selectionEnd ?? null : null;

  const now = Date.now();
  const rows: ListSnapshot = {
    view: JSON.stringify([state.connection, state.settings.host, state.settings.port, threadStatusFilter, effectiveScope, threadViewMode, activeKey, scopeTicket]),
    ids: visible.map((t) => t.id),
  };
  const motion = diffListRows(lastThreadRows, rows, enteringThreads, now);
  lastThreadRows = rows;
  enteringThreads = motion.entering;
  const leavingRows = captureLeavingThreadRows(motion.leaving);

  threadsListEl.innerHTML = "";
  if (!board && visible.length === 0) {
    threadsEmptyEl.innerHTML = "";
    const msg = document.createElement("span");
    const addScopeSwitchBtn = (label: string, targetScope: ThreadScope) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "link-btn";
      btn.textContent = label;
      btn.addEventListener("click", () => {
        threadScopeFilter = targetScope;
        lastThreadsRenderKey = "";
        render();
      });
      threadsEmptyEl.appendChild(btn);
    };

    if (effectiveScope === "page" && activeKey) {
      if (otherInAppCount > 0) {
        msg.textContent = `No ${threadStatusFilter} threads on this page (${otherInAppCount} on other pages in this app).`;
        threadsEmptyEl.appendChild(msg);
        addScopeSwitchBtn("Show this app", "app");
      } else {
        msg.textContent =
          threadStatusFilter === "resolved"
            ? "No resolved threads on this page."
            : "No active threads on this page — click Annotate to leave a comment.";
        threadsEmptyEl.appendChild(msg);
      }
    } else if (effectiveScope === "app" && activeOrigin) {
      msg.textContent =
        threadStatusFilter === "resolved"
          ? `No resolved threads in ${appLabel} yet.`
          : `No active threads in ${appLabel} yet — click Annotate to leave a comment.`;
      threadsEmptyEl.appendChild(msg);
    } else {
      msg.textContent =
        threadStatusFilter === "resolved"
          ? "No resolved annotation threads yet."
          : "No active annotation threads — click Annotate on any local page to start one.";
      threadsEmptyEl.appendChild(msg);
    }
    threadsEmptyEl.hidden = false;
    return;
  }

  threadsEmptyEl.hidden = true;
  const focusState: { input: HTMLTextAreaElement | null; card: HTMLElement | null } = { input: null, card: null };
  const isConnected = state.connection === "connected";
  const sessions = state.sessions;

  const buildThreadCard = (t: AnnotationThread, opts: { showTicketPill: boolean }): HTMLDivElement => {
    const isExpanded = expandedThreadId === t.id;
    const isNote = t.kind === "note";
    const pinNum = !isNote && t.status !== "resolved" ? pagePinMap.get(t.id) : undefined;
    const isOnActivePage = Boolean(!isNote && activeKey && t.pageKey === activeKey);
    const isCrossPage = Boolean(t.pageUrl && (!activeKey || t.pageKey !== activeKey));

    const item = document.createElement("div");
    item.className = "thread-item";
    item.dataset.threadId = t.id;
    item.dataset.kind = t.kind;
    item.dataset.status = t.status;
    item.dataset.selected = String(isExpanded);
    if (pinNum !== undefined) {
      item.dataset.pinIndex = String(pinNum);
    }
    const enteredAt = motion.entering.get(t.id);
    if (enteredAt !== undefined) {
      item.dataset.entering = "true";
      // Negative once a redraw lands mid-slide: the animation resumes where it was instead of replaying.
      item.style.setProperty("--enter-offset", `${enteredAt - now}ms`);
    }

    if (isOnActivePage && t.status !== "resolved") {
      item.addEventListener("mouseenter", () => setPageThreadHover(t.id));
      item.addEventListener("mouseleave", () => {
        if (lastSentHoveredThreadId === t.id) setPageThreadHover(null);
      });
    }

    const summary = document.createElement("div");
    summary.className = "thread-summary";
    summary.setAttribute("role", "button");
    summary.tabIndex = 0;
    summary.setAttribute("aria-expanded", String(isExpanded));

    const topRow = document.createElement("div");
    topRow.className = "thread-summary-top";

    if (isNote) {
      const noteBadge = document.createElement("span");
      noteBadge.className = "thread-note-badge";
      noteBadge.dataset.status = t.status;
      noteBadge.textContent = "NOTE";
      noteBadge.title = "Tool-created note thread";
      topRow.appendChild(noteBadge);
    } else if (pinNum !== undefined) {
      const pinBadge = document.createElement("span");
      pinBadge.className = "thread-pin-badge";
      pinBadge.dataset.status = t.status;
      pinBadge.dataset.pinIndex = String(pinNum);
      pinBadge.title = `On-page pin #${pinNum}`;
      const pinDot = document.createElement("span");
      pinDot.className = "thread-pin-dot";
      const pinText = document.createElement("span");
      pinText.textContent = `#${pinNum}`;
      pinBadge.append(pinDot, pinText);
      topRow.appendChild(pinBadge);
    }

    const pill = document.createElement("span");
    pill.className = "thread-pill";
    pill.dataset.status = t.status;
    pill.textContent = threadStatusLabel(t.status);
    topRow.appendChild(pill);

    if (isQueuedThread(t)) {
      const queuedPill = document.createElement("span");
      queuedPill.className = "thread-queued-pill";
      queuedPill.textContent = "Queued";
      queuedPill.title = "Saved, not sent: its session was waiting on a prompt";
      const waiting = queuedSendBlocked(t, sessions);
      const sendNowBtn = document.createElement("button");
      sendNowBtn.type = "button";
      sendNowBtn.className = "btn xs thread-send-now";
      sendNowBtn.dataset.threadSendNow = t.id;
      sendNowBtn.textContent = deliveringQueued ? "Sending…" : "Send now";
      sendNowBtn.title = waiting ? QUEUED_SEND_BLOCKED_TITLE : "Send this queued comment to its session now";
      sendNowBtn.disabled = !isConnected || waiting || deliveringQueued;
      sendNowBtn.addEventListener("click", () => void deliverQueued([t.id]));
      topRow.append(queuedPill, sendNowBtn);
    }

    if (opts.showTicketPill && t.ticketSlug) {
      const liveTicket = ticketBySlug.get(t.ticketSlug) ?? null;
      const ticketLink = document.createElement("a");
      ticketLink.className = "ticket-pill";
      ticketLink.href = ticketPageUrl(t.ticketSlug);
      ticketLink.target = "_blank";
      ticketLink.rel = "noopener noreferrer";
      if (liveTicket) {
        ticketLink.dataset.ticketStatus = liveTicket.status;
        const statusLabel = formatTicketStatusLabel(liveTicket.status);
        const slugSpan = document.createElement("span");
        slugSpan.textContent = t.ticketSlug;
        const sepSpan = document.createElement("span");
        sepSpan.className = "ticket-pill-sep";
        sepSpan.textContent = "·";
        const statusSpan = document.createElement("span");
        statusSpan.className = "ticket-pill-status";
        statusSpan.textContent = statusLabel.toLowerCase();
        ticketLink.append(slugSpan, sepSpan, statusSpan);
        ticketLink.title = `${t.ticketSlug} · ${liveTicket.title} (${statusLabel})`;
      } else {
        ticketLink.textContent = t.ticketSlug;
        ticketLink.title = `Open ticket ${t.ticketSlug} in devhq`;
      }
      ticketLink.addEventListener("click", (e) => {
        e.stopPropagation();
      });
      topRow.appendChild(ticketLink);
    }

    const when = document.createElement("span");
    when.className = "thread-time";
    when.textContent = formatRelativeTime(t.updatedAt);
    topRow.appendChild(when);

    summary.appendChild(topRow);

    // Lead every card with the user's original annotation comment!
    const headline = document.createElement("div");
    headline.className = "thread-headline";
    const headlineText = threadHeadline(t);
    headline.textContent = headlineText;
    headline.title = headlineText;
    summary.appendChild(headline);

    // Secondary metadata row: raw CSS selector (pins only), path (when off-page/multi-scope or note), Open page link (non-empty URL), message count.
    const subRow = document.createElement("div");
    subRow.className = "thread-subrow";

    if (!isNote) {
      const selectorMeta = document.createElement("span");
      selectorMeta.className = "thread-selector-meta";
      const targetLabel = threadTargetLabel(t);
      selectorMeta.textContent = targetLabel;
      selectorMeta.title = `${targetLabel} (${t.id})`;
      subRow.appendChild(selectorMeta);
    }

    if (isNote) {
      const hasUrl = Boolean(t.pageKey || t.pageUrl);
      const pathSpan = document.createElement("span");
      pathSpan.className = "thread-path";
      pathSpan.textContent = hasUrl ? threadPagePath(t, effectiveScope === "all") : "Global";
      pathSpan.title = hasUrl ? (t.pageKey || t.pageUrl) : "Visible across all apps";
      subRow.appendChild(pathSpan);
    } else if (effectiveScope !== "page" || isCrossPage) {
      const pathSpan = document.createElement("span");
      pathSpan.className = "thread-path";
      pathSpan.textContent = threadPagePath(t, effectiveScope === "all");
      pathSpan.title = t.pageKey || t.pageUrl;
      subRow.appendChild(pathSpan);
    }

    const rightMeta = document.createElement("span");
    rightMeta.className = "thread-subrow-right";

    if (isCrossPage) {
      const openPageBtn = document.createElement("button");
      openPageBtn.type = "button";
      openPageBtn.className = "thread-open-page-btn";
      openPageBtn.textContent = "Open page →";
      openPageBtn.title = `Navigate active tab to ${t.pageUrl}`;
      openPageBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        post({ type: "THREAD_OPEN_PAGE", url: t.pageUrl });
      });
      rightMeta.appendChild(openPageBtn);
    }

    const countSpan = document.createElement("span");
    countSpan.textContent = `${t.messages.length} msg${t.messages.length === 1 ? "" : "s"}`;
    rightMeta.appendChild(countSpan);

    subRow.appendChild(rightMeta);
    summary.appendChild(subRow);

    if (!isExpanded && t.messages.length > 1) {
      const latest = t.messages[t.messages.length - 1];
      if (latest) {
        const preview = document.createElement("div");
        preview.className = "thread-preview";
        const who = latest.author === "agent" ? "Agent" : formatThreadMessageAuthor(latest);
        preview.textContent = `${who}: ${stripMarkdownInline(latest.body)}`;
        summary.appendChild(preview);
      }
    }

    const toggleExpand = () => {
      const next = expandedThreadId === t.id ? null : t.id;
      expandedThreadId = next;
      lastThreadsRenderKey = "";
      render();
      syncPageThreadSelection(next);
    };
    summary.addEventListener("click", (e) => {
      if ((e.target as HTMLElement | null)?.closest("a, button")) return;
      toggleExpand();
    });
    summary.addEventListener("keydown", (e) => {
      if ((e.target as HTMLElement | null)?.closest("a, button")) return;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        toggleExpand();
      }
    });

    item.appendChild(summary);

    if (isExpanded) {
      const detail = document.createElement("div");
      detail.className = "thread-detail";

      // 1-click ticket reassign / split / open bar
      const ticketBar = document.createElement("div");
      ticketBar.className = "thread-ticket-bar";
      const isMutatingThis = pendingThreadMutation !== null;
      const isSplittingThis = pendingThreadMutation?.threadId === t.id && pendingThreadMutation.action === "split";

      const ticketSelect = buildTicketSelectElement(t, allTickets, !isConnected || isMutatingThis);
      ticketBar.appendChild(ticketSelect);

      const splitBtn = document.createElement("button");
      splitBtn.type = "button";
      splitBtn.className = "btn ghost xs thread-split-btn";
      splitBtn.dataset.threadSplit = t.id;
      splitBtn.textContent = isSplittingThis ? "Splitting…" : "Split to new";
      splitBtn.title = t.ticketSlug
        ? `Split this thread out of ${t.ticketSlug} into its own new ticket`
        : "Create a new ticket for this thread";
      splitBtn.disabled = !isConnected || isMutatingThis;
      splitBtn.addEventListener("click", () => {
        if (!state || state.connection !== "connected" || pendingThreadMutation !== null) return;
        const requestId = `split-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        pendingThreadMutation = { requestId, threadId: t.id, action: "split" };
        lastThreadsRenderKey = "";
        render();
        post({ type: "THREAD_SPLIT", requestId, threadId: t.id });
      });
      ticketBar.appendChild(splitBtn);

      if (t.ticketSlug) {
        const openTicketLink = document.createElement("a");
        openTicketLink.className = "thread-ticket-open";
        openTicketLink.href = ticketPageUrl(t.ticketSlug);
        openTicketLink.target = "_blank";
        openTicketLink.rel = "noopener noreferrer";
        openTicketLink.textContent = "Open ↗";
        openTicketLink.title = `Open /t/${t.ticketSlug} in devhq`;
        ticketBar.appendChild(openTicketLink);
      }

      detail.appendChild(ticketBar);

      const timeline = document.createElement("div");
      timeline.className = "thread-timeline";
      for (const m of t.messages) {
        const msgEl = document.createElement("div");
        msgEl.className = "thread-msg";
        msgEl.dataset.author = m.author;

        const mHead = document.createElement("div");
        mHead.className = "thread-msg-head";

        const authorEl = document.createElement("span");
        authorEl.className = "thread-msg-author";
        authorEl.textContent = formatThreadMessageAuthor(m);

        const timeEl = document.createElement("span");
        timeEl.className = "thread-msg-time";
        timeEl.textContent = formatRelativeTime(m.createdAt);

        mHead.append(authorEl, timeEl);

        const bodyEl = document.createElement("div");
        bodyEl.className = "thread-msg-body md-body";
        bodyEl.append(...renderThreadMarkdown(document, m.body, (link) => openFileLocation(link, t.sessionId)));

        msgEl.append(mHead, bodyEl);
        const hub = shotHub();
        const shots = hub ? renderShotStrip(m, threadShotCache, hub, shotLightbox.open) : null;
        if (shots) msgEl.appendChild(shots);
        timeline.appendChild(msgEl);
      }
      detail.appendChild(timeline);

      // Explicit reply composer (routed through background -> WS `thread.reply` -> single hc.send helper).
      const replyBox = document.createElement("div");
      replyBox.className = "thread-reply-box";

      const replyInput = document.createElement("textarea");
      replyInput.className = "thread-reply-input";
      replyInput.dataset.threadReplyId = t.id;
      replyInput.placeholder =
        t.status === "resolved" ? "Write a follow-up to reopen and notify the agent…" : "Reply to this thread…";
      replyInput.value = threadReplyDrafts.get(t.id) ?? "";

      const replyBar = document.createElement("div");
      replyBar.className = "thread-reply-bar";

      const replyTarget = document.createElement("span");
      replyTarget.className = "thread-reply-target";
      const targetSess = resolveReplySession(t);
      const isSendingThis = pendingReply?.threadId === t.id;

      if (!isConnected) {
        replyTarget.textContent = "Offline — reconnect to reply";
      } else if (targetSess) {
        replyTarget.textContent = `→ ${shortSessionLabel(targetSess)}`;
        replyTarget.title = `Send reply strictly to ${shortSessionLabel(targetSess)}`;
      } else {
        replyTarget.textContent = "Select a Herdr session above";
      }

      const sendReplyBtn = document.createElement("button");
      sendReplyBtn.type = "button";
      sendReplyBtn.className = "btn sm";
      sendReplyBtn.textContent = isSendingThis ? "Sending…" : "Send reply ⌘↵";

      const updateReplyBtnState = () => {
        sendReplyBtn.disabled =
          !isConnected || !targetSess || pendingReply !== null || replyInput.value.trim().length === 0;
      };
      updateReplyBtnState();

      replyInput.addEventListener("input", () => {
        threadReplyDrafts.set(t.id, replyInput.value);
        updateReplyBtnState();
      });
      replyInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          sendThreadReply(t, replyInput);
        }
      });
      sendReplyBtn.addEventListener("click", () => sendThreadReply(t, replyInput));

      replyBar.append(replyTarget, sendReplyBtn);
      replyBox.append(replyInput, replyBar);
      detail.appendChild(replyBox);

      const actions = document.createElement("div");
      actions.className = "thread-actions";

      const leftActions = document.createElement("div");
      leftActions.className = "thread-actions-left";

      if (t.status === "resolved") {
        const reopenBtn = document.createElement("button");
        reopenBtn.type = "button";
        reopenBtn.className = "btn ghost sm";
        reopenBtn.textContent = "Reopen";
        reopenBtn.disabled = !isConnected;
        reopenBtn.addEventListener("click", () => {
          post({ type: "THREAD_REOPEN", requestId: `reopen-${Date.now()}`, threadId: t.id });
        });
        leftActions.appendChild(reopenBtn);
      } else {
        const resolveBtn = document.createElement("button");
        resolveBtn.type = "button";
        resolveBtn.className = "btn sm resolve-btn";
        resolveBtn.textContent = "✓ Resolve";
        resolveBtn.disabled = !isConnected;
        resolveBtn.addEventListener("click", () => {
          post({ type: "THREAD_RESOLVE", requestId: `resolve-${Date.now()}`, threadId: t.id });
        });
        leftActions.appendChild(resolveBtn);
      }

      const idTag = document.createElement("span");
      idTag.className = "thread-time";
      idTag.textContent = t.id;
      leftActions.appendChild(idTag);

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "btn sm danger-ghost";
      delBtn.textContent = "Delete";
      delBtn.disabled = !isConnected;
      delBtn.addEventListener("click", () => {
        post({ type: "THREAD_DELETE", requestId: `del-${Date.now()}`, threadId: t.id });
      });

      actions.append(leftActions, delBtn);
      detail.appendChild(actions);
      item.appendChild(detail);

      requestAnimationFrame(() => {
        timeline.scrollTop = timeline.scrollHeight;
      });

      if (pendingFocusReplyThreadId === t.id || focusedReplyId === t.id) {
        focusState.input = replyInput;
        focusState.card = item;
      }
    }

    return item;
  };

  if (board && scopeTicket) {
    renderTicketTaskBoard(board, scopeTicket, (t) => buildThreadCard(t, { showTicketPill: false }));
  } else if (threadViewMode === "ticket") {
    const groups = groupThreadsByTicket(visible, allTickets);
    for (const group of groups) {
      const groupEl = document.createElement("div");
      groupEl.className = "ticket-group";
      groupEl.dataset.ticketSlug = group.ticketSlug ?? "";
      groupEl.dataset.unlinked = String(!group.ticketSlug);

      const headEl = document.createElement("div");
      headEl.className = "ticket-group-head";

      const headTop = document.createElement("div");
      headTop.className = "ticket-group-head-top";

      if (group.ticketSlug) {
        const slugLink = document.createElement("a");
        slugLink.className = "ticket-group-slug";
        slugLink.href = ticketPageUrl(group.ticketSlug);
        slugLink.target = "_blank";
        slugLink.rel = "noopener noreferrer";
        slugLink.textContent = group.ticketSlug;
        slugLink.title = group.ticket
          ? `Open ${group.ticketSlug} · ${group.ticket.title}`
          : `Open /t/${group.ticketSlug} in devhq`;
        headTop.appendChild(slugLink);

        if (group.ticket) {
          const stBadge = document.createElement("span");
          stBadge.className = "ticket-status-badge";
          stBadge.dataset.ticketStatus = group.ticket.status;
          stBadge.textContent = formatTicketStatusLabel(group.ticket.status);
          headTop.appendChild(stBadge);
        }
      } else {
        const unlinkedLabel = document.createElement("span");
        unlinkedLabel.className = "ticket-group-unlinked";
        unlinkedLabel.textContent = "Unlinked";
        headTop.appendChild(unlinkedLabel);
      }

      const isComplete = group.totalCount > 0 && group.readyCount === group.totalCount;
      const progressChip = document.createElement("span");
      progressChip.className = "ticket-progress-chip";
      progressChip.dataset.complete = String(isComplete);
      progressChip.textContent = `${group.readyCount}/${group.totalCount} ready`;
      headTop.appendChild(progressChip);

      headEl.appendChild(headTop);

      if (group.ticket?.title) {
        const titleEl = document.createElement("div");
        titleEl.className = "ticket-group-title";
        titleEl.textContent = group.ticket.title;
        titleEl.title = group.ticket.title;
        headEl.appendChild(titleEl);
      }

      const pct = group.totalCount > 0 ? Math.round((group.readyCount / group.totalCount) * 100) : 0;
      const barEl = document.createElement("div");
      barEl.className = "ticket-progress-bar";
      barEl.setAttribute("role", "progressbar");
      barEl.setAttribute("aria-valuenow", String(group.readyCount));
      barEl.setAttribute("aria-valuemax", String(group.totalCount));
      const fillEl = document.createElement("div");
      fillEl.className = "ticket-progress-fill";
      fillEl.dataset.complete = String(isComplete);
      fillEl.style.width = `${pct}%`;
      barEl.appendChild(fillEl);
      headEl.appendChild(barEl);

      groupEl.appendChild(headEl);

      const bodyEl = document.createElement("div");
      bodyEl.className = "ticket-group-body";
      for (const t of group.threads) {
        bodyEl.appendChild(buildThreadCard(t, { showTicketPill: false }));
      }
      groupEl.appendChild(bodyEl);
      threadsListEl.appendChild(groupEl);
    }
  } else {
    for (const t of visible) {
      threadsListEl.appendChild(buildThreadCard(t, { showTicketPill: true }));
    }
  }
  foldAwayLeavingThreadRows(leavingRows);

  if (focusState.input) {
    const shouldScroll = pendingFocusReplyThreadId !== null;
    pendingFocusReplyThreadId = null;
    const targetInput = focusState.input;
    const cardToScroll = focusState.card;
    requestAnimationFrame(() => {
      if (shouldScroll && cardToScroll) cardToScroll.scrollIntoView({ block: "nearest" });
      targetInput.focus();
      if (focusedSelStart !== null && focusedSelEnd !== null) {
        try {
          targetInput.setSelectionRange(focusedSelStart, focusedSelEnd);
        } catch {
          // Ignore selection restore race.
        }
      }
    });
  } else if (focusedTaskInput) {
    const taskInput = threadsListEl.querySelector<HTMLInputElement>(`[data-task-input="${CSS.escape(focusedTaskInput)}"]`);
    if (taskInput) {
      requestAnimationFrame(() => {
        taskInput.focus();
        if (focusedSelStart !== null && focusedSelEnd !== null) {
          try {
            taskInput.setSelectionRange(focusedSelStart, focusedSelEnd);
          } catch {
            // Ignore selection restore race.
          }
        }
      });
    }
  }
}

/** A drawn thread row that just left the list, with where it sat; read before the list is cleared. */
interface LeavingThreadRow {
  el: HTMLElement;
  height: number;
  nextId: string | null;
  prevId: string | null;
}

const drawnThreadRow = (id: string | null): HTMLElement | null =>
  id ? threadsListEl.querySelector<HTMLElement>(`.thread-item[data-thread-id="${CSS.escape(id)}"]:not([data-leaving])`) : null;

function siblingThreadId(el: Element, step: "nextElementSibling" | "previousElementSibling"): string | null {
  for (let at = el[step]; at; at = at[step]) {
    if (at instanceof HTMLElement && at.matches(".thread-item:not([data-leaving])")) return at.dataset.threadId ?? null;
  }
  return null;
}

function captureLeavingThreadRows(ids: readonly string[]): LeavingThreadRow[] {
  if (ids.length === 0 || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return [];
  return ids.flatMap((id) => {
    const el = drawnThreadRow(id);
    if (!el) return [];
    return [{ el, height: el.offsetHeight, nextId: siblingThreadId(el, "nextElementSibling"), prevId: siblingThreadId(el, "previousElementSibling") }];
  });
}

/**
 * Put each row that left back where it sat, inert, and fold it to nothing so
 * the rows around it close up instead of jumping. A row whose neighbors left
 * too (its group emptied, the list changed shape) just goes.
 */
function foldAwayLeavingThreadRows(rows: readonly LeavingThreadRow[]): void {
  for (const { el, height, nextId, prevId } of rows) {
    const next = drawnThreadRow(nextId);
    const prev = next ? null : drawnThreadRow(prevId);
    if (!next && !prev) continue;
    el.inert = true;
    el.setAttribute("aria-hidden", "true");
    delete el.dataset.entering;
    el.dataset.leaving = "true";
    el.style.maxHeight = `${height}px`;
    if (next) next.before(el);
    else prev?.after(el);
    // The list's row gap stays behind a zero-height row, so the fold pulls it in too.
    const gap = parseFloat(getComputedStyle(el.parentElement ?? threadsListEl).rowGap) || 0;
    void el.offsetHeight; // Commit the start height, or the fold would not transition.
    el.dataset.leaving = "folding";
    el.style.maxHeight = "0px";
    el.style.marginBottom = `${-gap}px`;
    setTimeout(() => el.remove(), THREAD_EXIT_MS);
  }
}

/**
 * The banner over the Tasks tab on a workspace's tab: its ticket, a link to
 * the ticket's page, and the switch between that ticket and every ticket.
 * Hidden on any other tab. Built with DOM nodes and textContent only.
 */
function renderWorkspaceBanner(ws: ChromeWorkspaceEntry | null, scopeTicket: string | null, ticket: ChromeTicketSummary | null): void {
  const slug = ws?.ticketSlug ?? null;
  wsBannerEl.hidden = !slug;
  wsBannerEl.replaceChildren();
  if (!slug) return;
  const scopeBtn = document.createElement("button");
  scopeBtn.type = "button";
  scopeBtn.className = "link-btn ws-banner-scope";
  scopeBtn.dataset.tasksScope = scopeTicket ? "all" : "ticket";
  scopeBtn.textContent = scopeTicket ? "All tickets" : `Back to ${slug}`;
  scopeBtn.title = scopeTicket ? "Browse every ticket's threads" : `Show only ${slug}'s pins, tasks and agent plan`;
  scopeBtn.addEventListener("click", () => {
    tasksShowAllTickets = scopeTicket !== null;
    lastThreadsRenderKey = "";
    render();
  });
  if (!scopeTicket) {
    const note = document.createElement("span");
    note.className = "ws-banner-all";
    note.textContent = "All tickets";
    wsBannerEl.append(note, scopeBtn);
    return;
  }
  const main = document.createElement("div");
  main.className = "ws-banner-main";
  const slugEl = document.createElement("span");
  slugEl.className = "ws-banner-slug";
  slugEl.textContent = slug;
  const titleText = ws?.ticketTitle ?? ticket?.title ?? "";
  main.appendChild(slugEl);
  if (titleText) {
    const titleEl = document.createElement("span");
    titleEl.className = "ws-banner-title";
    titleEl.textContent = ` · ${titleText}`;
    titleEl.title = titleText;
    main.appendChild(titleEl);
  }
  const link = document.createElement("a");
  link.className = "ws-banner-link";
  link.href = ticketPageUrl(slug);
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.textContent = "Open ticket ↗";
  wsBannerEl.append(main, link, scopeBtn);
}

/** Add, move or answer a task through the hub (devhq.db only: no terminal hears it, #48), saying what went wrong. */
async function changeTask(change: TaskChange, failure: string): Promise<boolean> {
  const res = await askHub({ type: "TASK_CHANGE", requestId: hubRequestId("task"), change });
  if (!res?.ok) showToast("error", res?.error ?? `${failure} Lost the extension's background worker — try again.`);
  return Boolean(res?.ok);
}

async function addTask(ticketSlug: string): Promise<void> {
  const title = addTaskDraft.trim();
  if (!title || addTaskPending) return;
  addTaskPending = true;
  render();
  const ok = await changeTask({ op: "create", ticketSlug, title }, "Couldn't add the task.");
  addTaskPending = false;
  if (ok) addTaskDraft = "";
  render();
}

async function moveTask(task: ChromeTaskSummary, change: TaskChange, failure: string): Promise<void> {
  if (tasksChanging.has(task.id)) return;
  tasksChanging.add(task.id);
  render();
  const ok = await changeTask(change, failure);
  tasksChanging.delete(task.id);
  if (ok && change.op === "reply") {
    taskReplyDrafts.delete(task.id);
    openTaskReplyId = null;
  }
  render();
}

function taskInput(key: string, value: string, placeholder: string, onInput: (v: string) => void): HTMLInputElement {
  const input = document.createElement("input");
  input.type = "text";
  input.className = "tb-input";
  input.dataset.taskInput = key;
  input.value = value;
  input.placeholder = placeholder;
  input.autocomplete = "off";
  input.addEventListener("input", () => onInput(input.value));
  return input;
}

/** One of his plain tasks: its status, title, why it is blocked, its latest message, and its moves. */
function buildHumanTaskRow(task: ChromeTaskSummary): HTMLDivElement {
  const busy = tasksChanging.has(task.id);
  const row = document.createElement("div");
  row.className = "tb-task";
  row.dataset.taskId = task.id;
  row.dataset.status = task.status;
  row.dataset.blocked = String(task.blockedReason !== null);

  const top = document.createElement("div");
  top.className = "tb-task-top";
  const pill = document.createElement("span");
  pill.className = "tb-pill";
  pill.dataset.status = task.blockedReason !== null && task.status !== "done" ? "blocked" : task.status;
  pill.textContent = taskStatusLabel(task);
  const title = document.createElement("span");
  title.className = "tb-task-title";
  title.textContent = task.title;
  title.title = task.title;
  top.append(pill, title);
  row.appendChild(top);

  if (task.blockedReason !== null && task.status !== "done") {
    const why = document.createElement("div");
    why.className = "tb-blocked";
    why.textContent = task.blockedReason;
    row.appendChild(why);
  }
  const last = task.messages[task.messages.length - 1];
  if (last) {
    const msg = document.createElement("div");
    msg.className = "tb-last";
    msg.textContent = `${formatThreadMessageAuthor(last)}: ${stripMarkdownInline(last.body)}`;
    msg.title = `${task.messages.length} message${task.messages.length === 1 ? "" : "s"} · ${formatRelativeTime(last.createdAt)}`;
    row.appendChild(msg);
  }

  const actions = document.createElement("div");
  actions.className = "tb-task-actions";
  for (const action of humanTaskActions(task)) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn sm ghost";
    btn.dataset.taskAction = action;
    btn.textContent = TASK_ACTION_LABELS[action];
    btn.disabled = busy;
    btn.addEventListener("click", () => void moveTask(task, { op: "status", taskId: task.id, action }, `Couldn't ${TASK_ACTION_LABELS[action].toLowerCase()} the task.`));
    actions.appendChild(btn);
  }
  if (task.status !== "done") {
    const replyBtn = document.createElement("button");
    replyBtn.type = "button";
    replyBtn.className = "btn sm ghost";
    replyBtn.dataset.taskAction = "reply";
    replyBtn.textContent = "Reply";
    replyBtn.setAttribute("aria-expanded", String(openTaskReplyId === task.id));
    replyBtn.addEventListener("click", () => {
      openTaskReplyId = openTaskReplyId === task.id ? null : task.id;
      render();
    });
    actions.appendChild(replyBtn);
  }
  row.appendChild(actions);

  if (openTaskReplyId === task.id && task.status !== "done") {
    const form = document.createElement("form");
    form.className = "tb-form";
    const input = taskInput(`reply:${task.id}`, taskReplyDrafts.get(task.id) ?? "", "Reply… (saved for the agent to read)", (v) => taskReplyDrafts.set(task.id, v));
    const send = document.createElement("button");
    send.type = "submit";
    send.className = "btn sm";
    send.textContent = busy ? "Saving…" : "Save";
    send.disabled = busy;
    form.append(input, send);
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const body = (taskReplyDrafts.get(task.id) ?? "").trim();
      if (body) void moveTask(task, { op: "reply", taskId: task.id, body }, "Couldn't save the reply.");
    });
    row.appendChild(form);
  }
  return row;
}

/** One step of the agent's plan: a status dot, its title and pill, and why it is blocked. Read only. */
function buildAgentStepRow(task: ChromeTaskSummary): HTMLLIElement {
  const li = document.createElement("li");
  li.className = "tb-step";
  li.dataset.taskId = task.id;
  li.dataset.status = task.blockedReason !== null && task.status !== "done" ? "blocked" : task.status;
  const dot = document.createElement("span");
  dot.className = "tb-dot";
  dot.setAttribute("aria-hidden", "true");
  const title = document.createElement("span");
  title.className = "tb-step-title";
  title.textContent = task.title;
  title.title = task.title;
  const pill = document.createElement("span");
  pill.className = "tb-pill";
  pill.dataset.status = li.dataset.status;
  pill.textContent = taskStatusLabel(task);
  li.append(dot, title, pill);
  if (task.blockedReason !== null && task.status !== "done") {
    const why = document.createElement("div");
    why.className = "tb-blocked";
    why.textContent = task.blockedReason;
    li.appendChild(why);
  }
  return li;
}

/**
 * A ticket's Tasks tab (docs/VISION.md §2): his pins (the thread cards, with
 * their shots, status, Resolve/Reopen and Reply) and his plain tasks first,
 * with "+ Add task"; then the agent's plan in a fold, open while a step is
 * being done or is stuck unless he folded it himself.
 */
function renderTicketTaskBoard(board: TicketTaskBoard, ticketSlug: string, buildPin: (t: AnnotationThread) => HTMLElement): void {
  const mine = document.createElement("section");
  mine.className = "tb-section";
  mine.dataset.taskSection = "human";
  const head = document.createElement("h3");
  head.className = "tb-head";
  head.textContent = "Your pins & tasks";
  mine.appendChild(head);
  for (const pin of board.pins) mine.appendChild(buildPin(pin));
  for (const task of board.humanTasks) mine.appendChild(buildHumanTaskRow(task));
  if (board.pins.length === 0 && board.humanTasks.length === 0) {
    const empty = document.createElement("p");
    empty.className = "tb-empty";
    empty.textContent =
      threadStatusFilter === "resolved" ? `Nothing of yours on ${ticketSlug} is done yet.` : `Nothing open on ${ticketSlug} — Annotate the page or add a task.`;
    mine.appendChild(empty);
  }
  const add = document.createElement("form");
  add.className = "tb-form tb-add";
  const input = taskInput("add", addTaskDraft, "+ Add task", (v) => {
    addTaskDraft = v;
    addBtn.disabled = addTaskPending || !v.trim();
  });
  input.setAttribute("aria-label", `Add a task to ${ticketSlug}`);
  const addBtn = document.createElement("button");
  addBtn.type = "submit";
  addBtn.className = "btn sm";
  addBtn.textContent = addTaskPending ? "Adding…" : "Add";
  addBtn.disabled = addTaskPending || !addTaskDraft.trim();
  add.append(input, addBtn);
  add.addEventListener("submit", (e) => {
    e.preventDefault();
    void addTask(ticketSlug);
  });
  mine.appendChild(add);
  threadsListEl.appendChild(mine);

  if (board.agentPlan.length === 0) return;
  const plan = document.createElement("details");
  plan.className = "tb-plan";
  plan.dataset.taskSection = "agent";
  const open = agentPlanFold?.ticketSlug === ticketSlug ? agentPlanFold.open : board.agentPlanOpen;
  plan.open = open;
  // Setting `open` queues a toggle event of its own: only a change from what was drawn is his.
  plan.addEventListener("toggle", () => {
    if (plan.open !== open) agentPlanFold = { ticketSlug, open: plan.open };
  });
  const summary = document.createElement("summary");
  summary.className = "tb-plan-head";
  summary.textContent = agentPlanLabel(board.agentDone, board.agentPlan.length);
  const steps = document.createElement("ol");
  steps.className = "tb-steps";
  for (const task of board.agentPlan) steps.appendChild(buildAgentStepRow(task));
  plan.append(summary, steps);
  threadsListEl.appendChild(plan);
}

// ── Event wiring ────────────────────────────────────────────────────────────

function fallbackCopyText(text: string): boolean {
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  ta.style.pointerEvents = "none";
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  document.body.removeChild(ta);
  return ok;
}

const copyBtnTimers = new WeakMap<HTMLButtonElement, number>();

async function copyCommand(text: string, label: string, btn?: HTMLButtonElement): Promise<void> {
  let copied = false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      copied = true;
    }
  } catch {
    copied = false;
  }
  if (!copied) copied = fallbackCopyText(text);
  if (copied) {
    if (btn) {
      const prev = btn.dataset.copyLabel || btn.textContent || "Copy";
      btn.dataset.copyLabel = prev;
      btn.textContent = "Copied";
      const old = copyBtnTimers.get(btn);
      if (old !== undefined) window.clearTimeout(old);
      copyBtnTimers.set(
        btn,
        window.setTimeout(() => {
          btn.textContent = prev;
          copyBtnTimers.delete(btn);
        }, 1500),
      );
    }
    showToast("info", `Copied ${label} update command — run it in your terminal, then click Reload.`);
  } else {
    showToast("warn", "Couldn't access clipboard; click the command to select and copy it manually.");
  }
}

function reloadExtensionInPlace(): void {
  if (typeof chrome.runtime?.reload === "function") {
    chrome.runtime.reload();
  } else {
    showToast("warn", "Reload devhq on chrome://extensions.");
  }
}

updateToggle.addEventListener("click", () => {
  toggleSettings("updates");
});

installStatusBtn.addEventListener("click", () => {
  if (!state?.updateAvailable) return;
  updatesSectionEl.scrollIntoView({ block: "nearest", behavior: "smooth" });
  updatesSectionEl.focus();
});

extDirInput?.addEventListener("input", () => {
  extInstallDir = extDirInput.value.trim() || (isWindowsClient ? DEFAULT_EXT_DIR_WINDOWS : DEFAULT_EXT_DIR_POSIX);
  savePanelPrefs();
  if (state) {
    const cmds = extensionUpdateCommands(
      state.settings.host,
      state.settings.port,
      isWindowsClient ? { windowsDir: extInstallDir } : { macLinuxDir: extInstallDir },
    );
    cmdMacEl.textContent = cmds.macLinux;
    cmdMacEl.title = cmds.macLinux;
    cmdWinEl.textContent = cmds.windows;
    cmdWinEl.title = cmds.windows;
  }
});

copyMacBtn.addEventListener("click", () => {
  if (cmdMacEl.textContent) void copyCommand(cmdMacEl.textContent, "macOS/Linux", copyMacBtn);
});
copyWinBtn.addEventListener("click", () => {
  if (cmdWinEl.textContent) void copyCommand(cmdWinEl.textContent, "Windows PowerShell", copyWinBtn);
});
reloadExtBtn.addEventListener("click", reloadExtensionInPlace);
settingsReloadBtn.addEventListener("click", reloadExtensionInPlace);

enableScreenshotsBtn?.addEventListener("click", async () => {
  const granted = await ensureScreenshotPermission();
  if (granted) {
    showToast("info", "Screenshots enabled for localhost & private-LAN tabs.");
  } else {
    showToast("warn", "Screenshot permission was not granted — annotations will send DOM context without PNGs.");
  }
});

chrome.permissions?.onAdded?.addListener(() => {
  void refreshScreenshotPermissionStatus();
});
chrome.permissions?.onRemoved?.addListener(() => {
  void refreshScreenshotPermissionStatus();
});

settingsToggle.addEventListener("click", () => {
  toggleSettings();
});

settingsCloseBtn.addEventListener("click", () => {
  setWorkspaceTab(previousWorkspaceTab);
});

connPill.addEventListener("click", () => {
  toggleSettings();
});

backendRefreshBtn.addEventListener("click", () => {
  if (state?.connection === "connected") {
    post({ type: "BACKEND_REFRESH" });
  }
});

daemonActionBtn.addEventListener("click", () => {
  const act = daemonActionBtn.dataset.daemonAction === "start" ? "start" : "restart";
  requestDaemonAction(act);
});

machineAddToggleBtn.addEventListener("click", () => {
  machineAddOpen = true;
  machineAddNeedsAuth = null;
  machinesFeedback = null;
  confirmRemoveMachine = null;
  renamingMachine = null;
  lastMachinesRenderKey = "";
  renderTerminalBackend();
  requestAnimationFrame(() => machineTargetInput.focus());
});

machineAddCancelBtn.addEventListener("click", () => {
  machineAddOpen = false;
  machineAddNeedsAuth = null;
  lastMachinesRenderKey = "";
  renderTerminalBackend();
});

machineAddSubmitBtn.addEventListener("click", () => requestAddMachine(false));
machineAddInteractiveBtn.addEventListener("click", () => requestAddMachine(true));
machineAddOpenTermBtn.addEventListener("click", () => {
  if (machineAddNeedsAuth) {
    requestAddMachine(true, { target: machineAddNeedsAuth.target, name: machineAddNeedsAuth.name });
  } else {
    requestAddMachine(true);
  }
});

for (const inp of [machineTargetInput, machineNameInput]) {
  inp.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      requestAddMachine(false);
    } else if (e.key === "Escape") {
      e.preventDefault();
      machineAddOpen = false;
      machineAddNeedsAuth = null;
      lastMachinesRenderKey = "";
      renderTerminalBackend();
    }
  });
}

hubSaveToggleBtn.addEventListener("click", () => {
  hubSaveFormOpen = true;
  const suggested =
    state?.terminalBackend?.daemon?.homeHost?.trim() ||
    hostInput.value.trim() ||
    state?.settings.host ||
    "devhq";
  hubNameInput.value = suggested;
  renderSavedHubs();
  requestAnimationFrame(() => {
    hubNameInput.focus();
    hubNameInput.select();
  });
});

hubSaveCancelBtn.addEventListener("click", () => {
  hubSaveFormOpen = false;
  renderSavedHubs();
});

function commitSaveCurrentHub(): void {
  const portNum = Number(portInput.value) || 8558;
  const parsed = parseHostInput(hostInput.value, portNum);
  if (!parsed) {
    showToast("error", "Host must be localhost or a private LAN IP (for example 192.168.0.10).");
    return;
  }
  const token = tokenInput.value.trim();
  const name = hubNameInput.value.trim() || `${parsed.host}:${parsed.port}`;
  savedHubs = upsertSavedHub(savedHubs, { name, host: parsed.host, port: parsed.port, token });
  saveHubsToStorage();
  hubSaveFormOpen = false;
  renderSavedHubs();
  showToast("info", `Saved hub “${name}”.`);
}

hubSaveConfirmBtn.addEventListener("click", commitSaveCurrentHub);
hubNameInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    commitSaveCurrentHub();
  } else if (e.key === "Escape") {
    e.preventDefault();
    hubSaveFormOpen = false;
    renderSavedHubs();
  }
});

settingsSave.addEventListener("click", async () => {
  const portNum = Number(portInput.value) || 8558;
  const parsed = parseHostInput(hostInput.value, portNum);
  if (!parsed) {
    showToast("error", "Host must be localhost or a private LAN IP (for example 192.168.0.10).");
    return;
  }
  const token = tokenInput.value.trim();
  hostInput.value = parsed.host;
  portInput.value = String(parsed.port);
  await ensureHostPermission(lanHostGrant(parsed.host));
  post({ type: "SETTINGS_SAVE", settings: { host: parsed.host, port: parsed.port, token } });
  setWorkspaceTab(previousWorkspaceTab);
});

sessionTrigger.addEventListener("click", () => {
  if (menuOpen) closeSessionMenu(false);
  else openSessionMenu();
});

sessionSearch.addEventListener("input", () => {
  menuQuery = sessionSearch.value;
  menuActiveIndex = 0;
  renderSessionMenu();
});

sessionSearch.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    e.preventDefault();
    closeSessionMenu(true);
  } else if (e.key === "ArrowDown") {
    e.preventDefault();
    if (flatMenuSessions.length > 0) {
      menuActiveIndex = (menuActiveIndex + 1) % flatMenuSessions.length;
      updateMenuHighlight();
    }
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    if (flatMenuSessions.length > 0) {
      menuActiveIndex = (menuActiveIndex - 1 + flatMenuSessions.length) % flatMenuSessions.length;
      updateMenuHighlight();
    }
  } else if (e.key === "Enter") {
    e.preventDefault();
    const target = flatMenuSessions[menuActiveIndex];
    if (target) chooseSession(target.key);
  }
});

document.addEventListener("mousedown", (e) => {
  if (menuOpen && !sessionPickerEl.contains(e.target as Node)) {
    closeSessionMenu(false);
  }
});

unbindBtn.addEventListener("click", () => unbindActiveTab());

orchProjectSelect.addEventListener("change", () => {
  selectedOrchProject = orchProjectSelect.value || null;
  render();
});

orchStartBtn.addEventListener("click", () => {
  const project = orchProjectSelect.value || selectedOrchProject;
  if (project) requestStartOrchestrator(project);
});

menuTermToggleBtn.addEventListener("click", () => {
  menuFooterMode = "term";
  renderMenuFooter();
  menuTermMachineEl.focus();
});

menuTermCancelBtn.addEventListener("click", () => {
  menuFooterMode = "none";
  renderMenuFooter();
});

menuTermMachineEl.addEventListener("change", () => {
  selectedLaunchMachine = menuTermMachineEl.value;
});

menuTermModeEl.addEventListener("change", () => {
  const val = menuTermModeEl.value;
  selectedLaunchMode = val === "claude" || val === "codex" || val === "agy" || val === "pi" ? val : "shell";
});

menuTermGoBtn.addEventListener("click", () => {
  const machine = menuTermMachineEl.value.trim() || null;
  const val = menuTermModeEl.value;
  const choice: "shell" | HarnessId = val === "claude" || val === "codex" || val === "agy" || val === "pi" ? val : "shell";
  requestLaunchTerminal(machine, choice);
});

menuOrchToggleBtn.addEventListener("click", () => {
  menuFooterMode = "orch";
  renderMenuFooter();
  menuOrchSelectEl.focus();
});

menuOrchCancelBtn.addEventListener("click", () => {
  menuFooterMode = "none";
  renderMenuFooter();
});

menuOrchSelectEl.addEventListener("change", () => {
  selectedOrchProject = menuOrchSelectEl.value || null;
  renderMenuFooter();
});

menuOrchGoBtn.addEventListener("click", () => {
  const project = menuOrchSelectEl.value || selectedOrchProject;
  if (project) requestStartOrchestrator(project);
});

for (const btn of workspaceTabBtns) {
  btn.addEventListener("click", () => {
    const tab = btn.dataset.workspaceTab;
    setWorkspaceTab(tab === "threads" || tab === "sea" ? tab : "terminal");
  });
}

pickerBtn.addEventListener("click", async () => {
  // Turning Annotate OFF never needs to prompt for permissions.
  if (state?.pickerActive) {
    post({ type: "PICKER_TOGGLE" });
    return;
  }
  // A local/LAN host's own permission, or every subdomain of the preview domain the tab is on.
  const grant = state?.activeTab && state.activeTabAllowed ? annotateHostGrant(state.activeTab.url, state.previewDomains) : null;
  if (grant) {
    const hasShot = await hasScreenshotPermission();
    screenshotPermissionGranted = hasShot;
    renderScreenshotPermissionStatus();
    if (!hasShot) {
      if (!screenshotPermissionDeclined) {
        const shotGranted = await ensureScreenshotPermission();
        if (!shotGranted) {
          screenshotPermissionDeclined = true;
          const hostAllowed = await hasHostPermission(grant);
          if (!hostAllowed) {
            showToast(
              "warn",
              `Grant Chrome permission for ${grant.label} to annotate (click Annotate again for host-only access, or Enable screenshots in Settings).`,
            );
            return;
          }
          showToast("warn", "Annotating without permanent screenshots — click Enable screenshots in Settings anytime.");
        }
      } else {
        const granted = await ensureHostPermission(grant);
        if (!granted) {
          showToast("warn", `Grant Chrome permission for ${grant.label} to annotate this tab.`);
          return;
        }
      }
    }
  }
  post({ type: "PICKER_TOGGLE" });
});

zoomOutBtn.addEventListener("click", () => applyTermFontSize(termFontSize - 1));
zoomInBtn.addEventListener("click", () => applyTermFontSize(termFontSize + 1));
zoomResetBtn.addEventListener("click", () => applyTermFontSize(TERM_FONT_DEFAULT));

termBox.addEventListener("mousedown", () => {
  if (!liveTerm || !liveTerm.stream || liveTerm.paused) return;
  if (termBox.dataset.theirs === "true") {
    takeTermSize();
  }
  liveTerm.term.focus();
});

// Capture-phase clipboard image paste directly into the live terminal (lands file via `hc put`, types path into PTY stream).
termBox.addEventListener(
  "paste",
  (e: ClipboardEvent) => {
    if (!liveTerm || !liveTerm.stream || liveTerm.paused || liveTerm.ws.readyState !== WebSocket.OPEN) return;
    const image = extractClipboardImage(e.clipboardData);
    if (!image) return;
    e.preventDefault();
    e.stopPropagation();
    void uploadAndInsertTerminalImage(image);
  },
  { capture: true },
);

// Drag-and-drop image files onto the terminal area (prevents Chromium file navigation and reuses upload-and-insert).
termWrap.addEventListener("dragenter", (e: DragEvent) => {
  if (!hasDraggedImageFile(e.dataTransfer)) return;
  e.preventDefault();
  termDragDepth += 1;
  if (liveTerm && liveTerm.stream && !liveTerm.paused) {
    setTermDropOverlayVisible(true);
  }
});

termWrap.addEventListener("dragover", (e: DragEvent) => {
  if (!hasDraggedImageFile(e.dataTransfer)) return;
  e.preventDefault();
  if (e.dataTransfer) {
    e.dataTransfer.dropEffect = liveTerm && liveTerm.stream && !liveTerm.paused ? "copy" : "none";
  }
  if (liveTerm && liveTerm.stream && !liveTerm.paused) {
    setTermDropOverlayVisible(true);
  }
});

termWrap.addEventListener("dragleave", () => {
  if (termDragDepth > 0) termDragDepth -= 1;
  if (termDragDepth === 0) setTermDropOverlayVisible(false);
});

termWrap.addEventListener("drop", (e: DragEvent) => {
  const hasFile = hasDraggedImageFile(e.dataTransfer);
  termDragDepth = 0;
  setTermDropOverlayVisible(false);
  if (!hasFile) return;
  e.preventDefault();
  e.stopPropagation();
  const image = extractDroppedImage(e.dataTransfer);
  if (!image) {
    showToast("warn", "Drop a PNG, JPEG, WebP, or GIF image to paste its path.");
    return;
  }
  void uploadAndInsertTerminalImage(image);
});

if (document.fonts?.ready) {
  void document.fonts.ready.then(() => refitAfterFonts()).catch(() => {});
  document.fonts.addEventListener?.("loadingdone", () => refitAfterFonts());
}

threadsListEl.addEventListener("mouseleave", () => {
  clearPageThreadHover();
});

for (const btn of threadStatusBtns) {
  btn.addEventListener("click", () => {
    const next = btn.dataset.threadStatus === "resolved" ? "resolved" : "active";
    if (threadStatusFilter === next) return;
    threadStatusFilter = next;
    if (next === "resolved") {
      clearPageThreadHover();
      syncPageThreadSelection(null);
    }
    lastThreadsRenderKey = "";
    render();
  });
}

for (const btn of threadScopeBtns) {
  btn.addEventListener("click", () => {
    const raw = btn.dataset.threadScope;
    const next: ThreadScope = raw === "app" ? "app" : "page";
    if (threadScopeFilter === next) return;
    threadScopeFilter = next;
    lastThreadsRenderKey = "";
    render();
  });
}

for (const btn of threadViewBtns) {
  btn.addEventListener("click", () => {
    const next: ThreadViewMode = btn.dataset.threadView === "ticket" ? "ticket" : "list";
    if (threadViewMode === next) return;
    threadViewMode = next;
    savePanelPrefs();
    lastThreadsRenderKey = "";
    render();
  });
}

blockedRefreshBtn.addEventListener("click", () => {
  if (!blockedPrompt) return;
  blockedPrompt = { ...blockedPrompt, answered: false };
  void readBlockedPrompt();
  render();
});

blockedTerminalBtn.addEventListener("click", () => setWorkspaceTab("terminal"));

blockedTextForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const current = blockedPrompt;
  const text = blockedTextInput.value.trim();
  if (!current?.prompt?.allowsFreeText || !text) return;
  void answerBlockedPrompt(current.sessionKey, current.prompt, { action: "text", keys: current.prompt.freeTextKeys, text });
});

queuedReadySendBtn.addEventListener("click", () => {
  if (!state || !answeredSessionKey) return;
  void deliverQueued(queuedThreadsForSession(state.threads, answeredSessionKey).map((t) => t.id));
});

queuedReadyDismissBtn.addEventListener("click", () => {
  answeredSessionKey = null;
  render();
});

window.addEventListener("unload", () => {
  pageUnloading = true;
  clearPageThreadHover();
  syncPageThreadSelection(null);
  if (portReconnectTimer) {
    clearTimeout(portReconnectTimer);
    portReconnectTimer = null;
  }
  detachLiveTerminal();
});

// ── Sea tab (sea-view.ts) ───────────────────────────────────────────────────

/** A session's machine as the Deck's line icon with its name on hover (core/machine-icon.ts). */
function sessionMachineIcon(s: ChromeSessionSummary, focusable: boolean): string {
  const home = !isRemoteSession(s);
  const machine = sessionMachineLabel(s);
  return machineIconHtml(machineIconKind(machine, home), machineTitle(machine, home), machine, focusable).text;
}

function openHubTab(url: string): void {
  void chrome.tabs.create({ url, active: true }).catch(() => showToast("error", `Couldn't open ${url}.`));
}

/** Which open tabs each chat and project has, as the background will see them when it groups. */
function currentOpenTabs(s: ExtensionStateSnapshot): OpenTabIndex {
  return openTabIndex({
    tabs: s.tabs,
    tabSessions: s.tabSessions,
    bindings: s.bindings,
    workspaces: s.workspaces,
    previewDomains: s.previewDomains,
    preferredSessions: s.preferredSessions,
    sessions: s.sessions,
    sea: s.sea,
    hubOrigin: new URL(hubUrl("/")).origin,
  });
}

/** Bring a tab and its window to the front. */
async function focusChromeTab(tab: { tabId: number; windowId: number }): Promise<void> {
  await chrome.windows.update(tab.windowId, { focused: true });
  await chrome.tabs.update(tab.tabId, { active: true });
}

let pendingTabGroupRequest: string | null = null;

const seaView = mountSeaView(seaRootEl, {
  attach(sessionKey) {
    chooseSession(sessionKey);
    setWorkspaceTab("terminal");
  },
  mapProject(target, project) {
    const requestId = `map-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    pendingProjectMaps.set(requestId, target);
    post({ type: "SESSION_SET_PROJECT", requestId, target, project });
    render();
  },
  openHub: (path) => openHubTab(hubUrl(path)),
  openTicket: (slug) => openHubTab(ticketPageUrl(slug)),
  harborToggled(open) {
    harborOpen = open;
  },
  focusTabs(tabIds) {
    if (!state) return;
    const tabs = tabIds.flatMap((id) => state!.tabs.filter((t) => t.tabId === id));
    const next = nextTabToFocus(tabs, state.activeTab?.tabId ?? null);
    if (!next) {
      showToast("warn", "That tab is closed.");
      return;
    }
    void focusChromeTab(next).catch(() => showToast("warn", "That tab is closed."));
  },
  openDeck(path) {
    if (!state) return;
    const url = hubUrl(path);
    const reuse = deckTabFor(currentOpenTabs(state).deck, url);
    if (!reuse) {
      openHubTab(url);
      return;
    }
    void (reuse.url === url ? Promise.resolve() : chrome.tabs.update(reuse.tabId, { url }))
      .then(() => focusChromeTab(reuse))
      .catch(() => openHubTab(url));
  },
  groupTabs() {
    pendingTabGroupRequest = `group-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    post({ type: "GROUP_PROJECT_TABS", requestId: pendingTabGroupRequest });
  },
});

function renderSea(): void {
  if (!state) return;
  seaView.render(state.sea, {
    connected: state.connection === "connected",
    attachedKey: selectedSession()?.key ?? null,
    attachable: new Set(state.sessions.filter((s) => s.controllable).map((s) => s.key)),
    mapping: new Set(pendingProjectMaps.values()),
    harborOpen,
    openTabs: currentOpenTabs(state),
  });
}

// ── Developer: annotate the panel itself (panel-annotator.ts) ───────────────

function sendPanelAnnotation(sessionKey: string, draft: PanelAnnotationDraft): Promise<AnnotationSendResponse> {
  const requestId = `panel-ann-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  return new Promise((resolve) => {
    pendingPanelAnnotations.set(requestId, resolve);
    post({ type: "PANEL_ANNOTATION_SEND", requestId, sessionKey, draft });
  });
}

const panelAnnotator = createPanelAnnotator({
  doc: document,
  currentView: () => workspaceTab,
  sessions: () => state?.sessions ?? [],
  chosenSessionKey: () => selectedSession()?.key ?? null,
  send: sendPanelAnnotation,
  toast: showToast,
  onActiveChange: () => render(),
});

function setPanelAnnotateEnabled(enabled: boolean): void {
  panelAnnotateEnabled = enabled;
  if (!enabled) panelAnnotator.stop();
  void chrome.storage.local.set({ [STORAGE_PANEL_ANNOTATE]: enabled }).catch(() => {});
  render();
}

waitingAlertsToggle.addEventListener("change", () => post({ type: "WAITING_ALERTS_SET", enabled: waitingAlertsToggle.checked }));
waitingAlertsTestBtn.addEventListener("click", () => post({ type: "WAITING_ALERTS_TEST" }));
panelAnnotateToggle.addEventListener("change", () => setPanelAnnotateEnabled(panelAnnotateToggle.checked));
for (const btn of sidePanelModeBtns) {
  btn.addEventListener("click", () => {
    const mode = btn.dataset.sidePanelMode === "global" ? "global" : "per-tab";
    if (!state || mode === state.sidePanelMode) return;
    // Posted inside the click: the background keeps devhq open on this tab with the click's gesture.
    post({ type: "SIDE_PANEL_MODE_SET", mode, tabId: state.activeTab?.tabId ?? null });
  });
}
panelAnnotateStartBtn.addEventListener("click", () => panelAnnotator.start());
panelInspectBtn.addEventListener("click", () => (panelAnnotator.isActive() ? panelAnnotator.stop() : panelAnnotator.start()));

// ── Incoming background messages ────────────────────────────────────────────

function handleBgMessage(msg: BgToPanelMessage): void {
  if (msg.type === "STATE_SNAPSHOT") {
    state = msg.state;
    if (state.connection !== "connected") threadShotCache.reset();
    render();
    return;
  }
  if (msg.type === "BACKEND_ACTION_RESULT") {
    const prev = pendingBackendAction?.requestId === msg.requestId ? pendingBackendAction : null;
    if (prev) pendingBackendAction = null;
    if (state && msg.terminalBackend) {
      state = { ...state, terminalBackend: msg.terminalBackend };
    }
    lastMachinesRenderKey = "";

    if (msg.action === "daemon") {
      if (msg.ok) {
        const text = msg.detail ?? "Daemon action completed.";
        daemonFeedback = { tone: "info", text };
        showToast("info", text);
      } else {
        const text = msg.error ?? "Daemon action failed.";
        daemonFeedback = { tone: "error", text };
        showToast("error", text);
      }
      render();
      return;
    }

    if (msg.ok && msg.authSessionKey) {
      if (state) {
        let nextSessions = state.sessions;
        if (msg.authSession) {
          const authSess = msg.authSession;
          nextSessions = nextSessions.some((s) => s.key === authSess.key)
            ? nextSessions.map((s) => (s.key === authSess.key ? authSess : s))
            : [...nextSessions, authSess];
        }
        const nextTabSessions = state.activeTab
          ? { ...(state.tabSessions ?? {}), [state.activeTab.tabId]: msg.authSessionKey }
          : state.tabSessions;
        state = { ...state, sessions: nextSessions, tabSessions: nextTabSessions };
      }
      chosenSessionKey = msg.authSessionKey;
      machineAddOpen = false;
      machineAddNeedsAuth = null;
      machinesFeedback = null;
      previousWorkspaceTab = "terminal";
      workspaceTab = "terminal";
      showToast("info", msg.detail ?? "Interactive SSH terminal opened — complete authentication below.");
      render();
      return;
    }

    if (msg.action === "machine.add") {
      if (msg.ok) {
        machineTargetInput.value = "";
        machineNameInput.value = "";
        machineAddOpen = false;
        machineAddNeedsAuth = null;
        const text = msg.detail ?? "Remote host added.";
        machinesFeedback = { tone: "info", text };
        showToast("info", text);
      } else if (msg.needsInteractiveAuth) {
        machineAddOpen = true;
        const errText = msg.error ?? "SSH requires interactive authentication.";
        machineAddNeedsAuth = {
          target: prev?.target ?? machineTargetInput.value.trim(),
          name: prev?.name ?? (machineNameInput.value.trim() || undefined),
          message: msg.hint ? `${errText} — ${msg.hint}` : errText,
        };
        machinesFeedback = null;
        showToast("warn", "SSH needs interactive login — click Open Terminal to Authenticate.");
      } else {
        const text = msg.error ?? "Failed to add host.";
        machinesFeedback = { tone: "error", text };
        showToast("error", text);
      }
      render();
      return;
    }

    if (msg.ok) {
      if (msg.action === "machine.rename") {
        renamingMachine = null;
        renameDraft = "";
      }
      if (msg.action === "machine.remove") {
        confirmRemoveMachine = null;
      }
      const text = msg.detail ?? "Host updated.";
      machinesFeedback = { tone: "info", text };
      showToast("info", text);
    } else {
      const text = msg.error ?? `Host action (${msg.action}) failed.`;
      machinesFeedback = { tone: "error", text };
      showToast("error", text);
    }
    render();
    return;
  }
  if (msg.type === "TERMINAL_LAUNCH_RESULT") {
    if (pendingTermLaunch?.requestId === msg.requestId) {
      pendingTermLaunch = null;
    }
    if (msg.ok && msg.session) {
      const sess = msg.session;
      if (state) {
        const nextSessions = state.sessions.some((s) => s.key === sess.key)
          ? state.sessions.map((s) => (s.key === sess.key ? sess : s))
          : [...state.sessions, sess];
        const nextTabSessions = state.activeTab
          ? { ...(state.tabSessions ?? {}), [state.activeTab.tabId]: sess.key }
          : state.tabSessions;
        state = { ...state, sessions: nextSessions, tabSessions: nextTabSessions };
      }
      chosenSessionKey = sess.key;
      previousWorkspaceTab = "terminal";
      workspaceTab = "terminal";
      const where = isRemoteSession(sess) ? ` on ${sess.machine}` : "";
      showToast("info", `Launched ${sessionTitle(sess)}${where}.`);
    } else {
      showToast("error", msg.error ?? "Failed to launch terminal.");
    }
    render();
    return;
  }
  if (msg.type === "ORCHESTRATOR_START_RESULT") {
    if (pendingOrchStart?.requestId === msg.requestId) {
      pendingOrchStart = null;
    }
    if (msg.ok && msg.session) {
      const sess = msg.session;
      if (state) {
        if (!state.sessions.some((s) => s.key === sess.key)) {
          state = { ...state, sessions: [...state.sessions, sess] };
        }
      }
      chosenSessionKey = sess.key;
      previousWorkspaceTab = "terminal";
      workspaceTab = "terminal";
      showToast(
        "info",
        msg.created
          ? `Started ${sessionTitle(sess)}.`
          : `Attached ${sessionTitle(sess)}.`,
      );
    } else {
      showToast("error", msg.error ?? "Failed to start project orchestrator.");
    }
    render();
    return;
  }
  if (msg.type === "THREAD_REPLY_RESULT") {
    const threadId = pendingReply?.requestId === msg.requestId ? pendingReply.threadId : msg.thread?.id ?? null;
    if (pendingReply?.requestId === msg.requestId) pendingReply = null;
    if (msg.status === "sent") {
      if (threadId) threadReplyDrafts.delete(threadId);
      showToast("info", "Reply sent to Herdr session.");
    } else if (msg.status === "queued") {
      if (threadId) threadReplyDrafts.delete(threadId);
      showToast("warn", msg.message ?? QUEUED_HINT);
    } else if (msg.status === "blocked") {
      showToast("warn", msg.message ?? "Agent is blocked waiting for input — switch to Terminal tab to respond.");
    } else {
      showToast("error", msg.message ?? `Reply failed (${msg.status}).`);
    }
    lastThreadsRenderKey = "";
    render();
    return;
  }
  if (msg.type === "THREAD_MUTATION_RESULT") {
    const prevAction = pendingThreadMutation?.requestId === msg.requestId ? pendingThreadMutation.action : null;
    if (pendingThreadMutation?.requestId === msg.requestId) {
      pendingThreadMutation = null;
    }
    if (!msg.ok) {
      showToast("error", msg.error ?? "Thread update failed.");
    } else if (msg.deletedId) {
      threadReplyDrafts.delete(msg.deletedId);
      if (expandedThreadId === msg.deletedId) {
        expandedThreadId = null;
        syncPageThreadSelection(null);
      }
      showToast("info", "Annotation thread deleted.");
    } else {
      if (state && msg.ticket) {
        const nextTicket = msg.ticket;
        const existingTickets = state.tickets ?? [];
        const updatedTickets = existingTickets.some((tk) => tk.slug === nextTicket.slug)
          ? existingTickets.map((tk) => (tk.slug === nextTicket.slug ? nextTicket : tk))
          : [nextTicket, ...existingTickets];
        state = { ...state, tickets: updatedTickets };
      }
      if (state && msg.thread) {
        const nextThread = msg.thread;
        state = {
          ...state,
          threads: state.threads.map((th) => (th.id === nextThread.id ? nextThread : th)),
        };
      }
      if (prevAction === "split" && msg.ticket) {
        showToast("info", `Split thread into new ticket ${msg.ticket.slug}.`);
      } else if (prevAction === "link") {
        showToast(
          "info",
          msg.thread?.ticketSlug ? `Linked thread to ${msg.thread.ticketSlug}.` : "Unlinked thread from ticket.",
        );
      } else if (msg.thread?.status === "resolved" && expandedThreadId === msg.thread.id) {
        syncPageThreadSelection(null);
      }
    }
    lastThreadsRenderKey = "";
    render();
    return;
  }
  if (msg.type === "THREAD_FOCUS_PANEL") {
    openThreadInPanel(msg.threadId);
    return;
  }
  if (msg.type === "SHOW_TASKS") {
    // Opened from its Ticket page: the workspace's ticket, not every ticket.
    tasksShowAllTickets = false;
    setWorkspaceTab("threads");
    return;
  }
  if (msg.type === "SESSION_SET_PROJECT_RESULT") {
    const target = pendingProjectMaps.get(msg.requestId);
    if (target === undefined) return;
    pendingProjectMaps.delete(msg.requestId);
    if (msg.ok) showToast("info", msg.project ? `Mapped ${target} to ${msg.project}.` : `Took ${target} off its project.`);
    else showToast("error", msg.error ?? `Couldn't change ${target}'s project.`);
    render();
    return;
  }
  if (msg.type === "GROUP_PROJECT_TABS_RESULT") {
    // Every open panel hears the result; only the one that asked says so.
    if (msg.requestId !== pendingTabGroupRequest) return;
    pendingTabGroupRequest = null;
    if (!msg.ok) showToast("error", msg.error ?? "Couldn't group tabs.");
    else if (msg.groupedTabs === 0) showToast("info", "No open tabs belong to a project yet.");
    else showToast("info", groupSummary(msg.groupedTabs, msg.projects));
    return;
  }
  if (msg.type === "PANEL_ANNOTATION_RESULT") {
    const resolve = pendingPanelAnnotations.get(msg.requestId);
    pendingPanelAnnotations.delete(msg.requestId);
    resolve?.(msg.response);
    return;
  }
  if (
    msg.type === "PROMPT_READ_RESULT" ||
    msg.type === "PROMPT_RESPOND_RESULT" ||
    msg.type === "THREAD_DELIVER_RESULT" ||
    msg.type === "TASK_CHANGE_RESULT"
  ) {
    // Every open panel hears the result; only the one that asked is waiting for it.
    const resolve = pendingHubRequests.get(msg.requestId);
    pendingHubRequests.delete(msg.requestId);
    resolve?.(msg);
    return;
  }
  if (msg.type === "TOAST") {
    showToast(msg.tone, msg.message);
  }
}

termThemeSelect.replaceChildren(...TERM_THEME_CHOICES.map(([id, label]) => new Option(label, id)));
termThemeSelect.addEventListener("change", () => applyTermTheme(normalizeTermThemeId(termThemeSelect.value)));
applyTermFontSize(TERM_FONT_DEFAULT, false);
applyTermTheme(TERM_THEME_DEFAULT, false);
loadPanelPrefs();
void refreshScreenshotPermissionStatus();
connectBgPort(false);
post({ type: "STATE_GET" });
