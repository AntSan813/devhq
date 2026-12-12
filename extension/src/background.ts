/**
 * MV3 background service worker for the devhq extension.
 *
 * - Connects strictly to `ws://<host>:<port>/chrome/ws` on localhost or a
 *   private LAN host (e.g. `192.168.0.10`) with the bearer token stored in
 *   `chrome.storage.local`.
 * - Tracks open localhost & private-LAN tabs, and tabs on the hub's preview
 *   domains (`isWorkspaceTabUrl`), and syncs them to `devhq serve`. The hub
 *   connection itself stays strictly localhost or private LAN.
 * - Dispatches immediate in-page annotations (`ANNOTATION_SEND`) as single-pin
 *   `feedback.send` batches with optional cropped & annotated PNGs via OffscreenCanvas.
 * - Answers bidirectional `rpc.request` calls (`tabs.list`, `tab.snapshot`,
 *   `tab.highlight`, `tab.act`, `tab.diagnostics`) from `devhq serve` / `devhq mcp`.
 * - Starts the page diagnostics recorder (console errors, failed requests) in
 *   the page's own world on every tab agents may read: registered at
 *   `document_start` for localhost, injected for private-LAN tabs and sites the
 *   user allowed, never anywhere else.
 * - Decides which tabs agents may read and drive (`agent-access.ts`):
 *   localhost/LAN by default, other sites only per `(tabId, origin)` while the
 *   user allows them, every grant forgotten on close, cross-origin navigation,
 *   Stop, or Chrome restart.
 * - Drives those tabs for agents through `chrome.debugger` (`agent-control.ts`),
 *   attaching only once access is settled and detaching on Stop, close, a
 *   revoking navigation, or idle.
 * - Opens devhq per tab by default (toolbar button, Alt+Shift+D, a pin's
 *   "Reply in panel"), or as one window-wide panel (`sidepanel-mode.ts`).
 */
import {
  CHROME_PROTOCOL_VERSION,
  isLocalOrLanHost,
  isLocalOrLanUrl,
  isWorkspaceTabUrl,
  matchWorkspaceForUrl,
  normalizePageKey,
  normalizePreviewDomains,
  previewDomainPatterns,
  webPageUrl,
  type AnnotationThread,
  type BackendActionKind,
  type ChromeBinding,
  type ChromeProjectSummary,
  type ChromeSeaSnapshot,
  type ChromeSessionSummary,
  type ChromeTab,
  type ChromeTaskSummary,
  type ChromeTerminalBackendInfo,
  type ChromeTicketSummary,
  type ChromeWorkspaceEntry,
  type ClientMessage,
  type ElementRect,
  type FeedbackBatch,
  type FeedbackPin,
  type ServerMessage,
} from "../../src/core/chrome-protocol";
import { httpOriginOf, type BrowserAction } from "../../src/core/chrome-actions";
import { buildDiagnosticsScriptMatches, diagnosticsHostPatterns, type DiagnosticsBuffer, type PageErrorDigest } from "../../src/core/chrome-diagnostics";
import {
  agentAccessDeniedMessage,
  agentAccessState,
  followAgentNavigation,
  forgetAgentTab,
  isAgentOpen,
  normalizeAgentPolicy,
  originPermissionPattern,
  pruneAgentPolicy,
  setAgentAccess,
  type AgentAccessPolicy,
} from "./agent-access";
import { annotateViewportPng, cropElementPng } from "./annotate-image";
import {
  ANNOTATE_NON_LOCAL_HINT,
  MENU_ANNOTATE_PAGE,
  MENU_SEND_SELECTION,
  NO_SELECTION_TARGET_HINT,
  registerContextMenus,
  selectionTarget,
} from "./context-menus";
import { createAgentControl } from "./agent-control";
import { AGENT_HOST_ID } from "./agent-overlay";
import { AgentActionError } from "./cdp-driver";
import type {
  AnnotationSendResponse,
  BgToContentMessage,
  BgToPanelMessage,
  ConnectionStatus,
  ContentToBgMessage,
  ExtensionSettings,
  ExtensionStateSnapshot,
  PanelHubRequest,
  PanelHubResult,
  PanelToBgMessage,
  PinDraft,
  SavedAnnotationDraft,
} from "./messages";
import {
  clearAnnotationDraft,
  computeBindingsToResync,
  createAnnotationSendLedger,
  formatScreenshotCaptureWarning,
  getAnnotationDraft,
  pruneAnnotationDrafts,
  pruneClosedTabSessions,
  restorableDraft,
  selectActiveTabCandidate,
  shouldRestoreDraftOnComplete,
  upsertAnnotationDraft,
  type CaptureTabResult,
} from "./resilience";
import {
  ALERT_ID_PREFIX,
  BADGE_TEXT_COLOR,
  UNSEEDED_TRACKER,
  alertContent,
  alertId,
  badgeState,
  normalizeAlertTargets,
  planJump,
  rememberAlertTarget,
  sameBadge,
  trackAlerts,
  waitingSessions,
  type AlertTarget,
  type AlertTracker,
  type BadgeState,
} from "./notifications";
import { panelAnnotationMessage, panelPageUrl } from "./panel-annotator";
import {
  DEFAULT_SIDE_PANEL_MODE,
  modeBaselineOps,
  normalizeSidePanelMode,
  openPanelOps,
  panelTab,
  panelTabIdFromUrl,
  switchModeOps,
  togglePanelOps,
  workspaceTabPanelOps,
  type PanelOp,
  type SidePanelMode,
} from "./sidepanel-mode";
import { formatTabHost, resolveTabSessionKey, shortSessionLabel } from "./session-format";
import {
  existingWorkspaceTab,
  isHubTicketPage,
  openTabIndex,
  tabGroupPlan,
  workspaceTabRequest,
  type OpenTabIndex,
  type WorkspaceTabRequest,
} from "./tab-focus";
import { activeThreadsForPage, pageThreadIndexMap, QUEUED_HINT } from "./thread-format";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8558;
const CLIENT_BUILD_ID = typeof __DEVHQ_EXT_BUILD_ID__ === "string" && __DEVHQ_EXT_BUILD_ID__ ? __DEVHQ_EXT_BUILD_ID__ : "dev";
const CLIENT_VERSION =
  typeof __DEVHQ_EXT_VERSION__ === "string" && __DEVHQ_EXT_VERSION__
    ? __DEVHQ_EXT_VERSION__
    : (chrome.runtime?.getManifest?.().version_name ?? chrome.runtime?.getManifest?.().version ?? "dev");
const KEEPALIVE_ALARM = "devhq-chrome-keepalive";
const STORAGE_SETTINGS = "devhq_settings";
const STORAGE_PREFERRED = "devhq_preferred_sessions";
const STORAGE_SELECTED_SESSION = "devhq_selected_session";
const STORAGE_INCLUDE_SHOT = "devhq_include_shot";
const STORAGE_TAB_SESSIONS = "devhq_tab_sessions";
const STORAGE_ANNOTATION_DRAFTS = "devhq_annotation_drafts";
const STORAGE_SIDE_PANEL_MODE = "devhq_side_panel_mode";
/** Session storage only: agent grants never outlive the browser session. */
const STORAGE_AGENT_ACCESS = "devhq_agent_access";
const STORAGE_WAITING_ALERTS = "waitingNotificationsEnabled";
/** Session storage: where each shown alert jumps to, so a click still lands after the worker slept. */
const STORAGE_ALERT_TARGETS = "devhq_alert_targets";
const MAX_WS_BATCH_BYTES = 20 << 20;
const ANNOTATION_TIMEOUT_MS = 15_000;
/** How long a Side Panel hub request (prompt read or answer, queued Send) waits for its result. */
const HUB_REQUEST_TIMEOUT_MS = 15_000;
/** A reply's fresh screenshots are best-effort: past this, the reply goes without them. */
const REPLY_SHOT_TIMEOUT_MS = 2_500;
const SAFE_TICKET_SLUG = /^[a-zA-Z0-9._-]+$/;
const PAGE_DIAGNOSTICS_SCRIPT = "page-diagnostics-main.js";
const PAGE_DIAGNOSTICS_SCRIPT_ID = "devhq-page-diagnostics";

let settings: ExtensionSettings = { host: DEFAULT_HOST, port: DEFAULT_PORT, token: "" };
let preferredSessions: Record<string, string> = {};
let tabSessions: Record<number, string> = {};
let annotationDrafts: Record<string, SavedAnnotationDraft> = {};
let agentPolicy: AgentAccessPolicy = {};
let selectedSessionKey: string | null = null;
let includeShotDefault = true;
/** Desktop alerts are opt-in: off until he turns them on in Settings. */
let waitingAlertsEnabled = false;
let alertTracker: AlertTracker = UNSEEDED_TRACKER;
let alertTargets: Record<string, AlertTarget> = {};
/** The badge last handed to `chrome.action`; null until the first sync, so that one always applies. */
let shownBadge: BadgeState | null = null;
/** Defaults before storage loads, so a toolbar click that wakes the worker still acts at once. */
let sidePanelMode: SidePanelMode = DEFAULT_SIDE_PANEL_MODE;
let connection: ConnectionStatus = "no_token";
let connectionError: string | null = null;
let serverExtensionVersion: string | null = null;
let serverBuildId: string | null = null;
let terminalBackend: ChromeTerminalBackendInfo | null = null;
let socketWelcomed = false;

let ws: WebSocket | null = null;
let reconnectAttempt = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let storageLoaded = false;
const wsConnectWaiters = new Set<(connected: boolean) => void>();

let sessions: ChromeSessionSummary[] = [];
let projects: ChromeProjectSummary[] = [];
let bindings: ChromeBinding[] = [];
let allowedTabs: ChromeTab[] = [];
/** Non-local tabs the user opened to agents, each stamped with the origin its grant covers. */
let grantedTabs: ChromeTab[] = [];
let activeTab: ChromeTab | null = null;
/** Every open tab, so a tab's own panel can show its tab while another one is active. */
let openTabsById = new Map<number, ChromeTab>();
let activeTabAllowed = false;
let pickerTabId: number | null = null;
let threads: AnnotationThread[] = [];
let tickets: ChromeTicketSummary[] = [];
let tasks: ChromeTaskSummary[] = [];
/** The live workspaces, from the hub: a tab on one's app belongs to its agent and its pins to its ticket. */
let workspaces: ChromeWorkspaceEntry[] = [];
/** The hub's preview domains (config.yaml): tabs on their subdomains are workspace tabs, bound and annotated like local ones. */
let previewDomains: string[] = [];
let sea: ChromeSeaSnapshot | null = null;
/** Panel messages for a tab whose panel wasn't open yet (latest of each type), delivered when a panel showing that tab connects. */
let pendingPanelMessages: { tabId: number; msg: BgToPanelMessage }[] = [];
const windowTabSeq = new Map<number, number>();
const tabStatuses = new Map<number, string>();
const tabWorkspaceOrigins = new Map<number, string>();
let refreshTabsSeq = 0;

interface PendingAnnotation {
  /** What the user sent, as its toasts name it. */
  noun: "comment" | "selection";
  /** The page tab the comment came from; null for the Side Panel's own annotations and for selections. */
  tabId: number | null;
  pageKey: string;
  targetLabel: string;
  screenshotAttached: boolean;
  screenshotWarning: string | null;
  timer: ReturnType<typeof setTimeout>;
  resolve: (res: AnnotationSendResponse) => void;
}
const pendingAnnotations = new Map<string, PendingAnnotation>();
const annotationSends = createAnnotationSendLedger();
const pendingOrchestratorStarts = new Map<string, { tabId?: number; localTabId?: number; url?: string; title?: string }>();
const pendingTerminalLaunches = new Map<string, { tabId?: number; localTabId?: number; url?: string; title?: string }>();
const pendingBackendActions = new Map<string, { action: BackendActionKind; localTabId?: number }>();
const pendingProjectMaps = new Set<string>();
/** Side Panel hub requests awaiting their `*.result`, each with how it fails on a timeout or a closed socket. */
const pendingHubRequests = new Map<string, { timer: ReturnType<typeof setTimeout>; fail: (message: string) => void }>();

function bumpWindowSeq(windowId?: number): void {
  if (typeof windowId === "number") {
    windowTabSeq.set(windowId, (windowTabSeq.get(windowId) ?? 0) + 1);
  } else {
    for (const key of windowTabSeq.keys()) windowTabSeq.set(key, (windowTabSeq.get(key) ?? 0) + 1);
  }
}

/** Connected panels, each with the tab it belongs to (null: the window-wide panel). */
const panelPorts = new Map<chrome.runtime.Port, number | null>();

// ── Initialization ──────────────────────────────────────────────────────────

/**
 * Runs Chrome side panel calls in order with no await between them: the
 * user gesture behind a click only lasts until this function returns, and
 * `sidePanel.open` refuses to run without it.
 */
function runPanelOps(ops: readonly PanelOp[]): void {
  const sidePanel = chrome.sidePanel;
  for (const o of ops) {
    const pending =
      o.op === "behavior"
        ? sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: o.openPanelOnActionClick })
        : o.op === "options"
          ? sidePanel?.setOptions?.({
              ...(o.tabId === undefined ? {} : { tabId: o.tabId }),
              ...(o.path === undefined ? {} : { path: o.path }),
              enabled: o.enabled,
            })
          : sidePanel?.open?.({ tabId: o.tabId });
    void pending?.catch(() => {});
  }
}

/** Tabs whose own panel is open: its page stays connected even while the tab is in the background. */
function openPanelTabIds(): Set<number> {
  const ids = new Set<number>();
  for (const tabId of panelPorts.values()) if (tabId !== null) ids.add(tabId);
  return ids;
}

function togglePanel(tabId: number): void {
  runPanelOps(togglePanelOps(sidePanelMode, tabId, openPanelTabIds()));
}

/** Tabs that already have their own panel options; Chrome gives those tabs their own panel even in global mode. */
async function tabsWithOwnPanel(): Promise<number[]> {
  const sidePanel = chrome.sidePanel;
  if (!sidePanel?.getOptions) return [];
  const ids = (await chrome.tabs.query({})).map((t) => t.id).filter((id): id is number => typeof id === "number");
  const options = await Promise.all(ids.map((tabId) => sidePanel.getOptions!({ tabId }).catch(() => null)));
  return ids.filter((tabId, i) => options[i]?.tabId === tabId);
}

/** Settings' "Side panel" switch. Runs synchronously first: keeping devhq open on the current tab needs the click's gesture. */
function setSidePanelMode(mode: SidePanelMode, currentTabId: number | null): void {
  sidePanelMode = mode;
  void chrome.storage.local.set({ [STORAGE_SIDE_PANEL_MODE]: mode }).catch(() => {});
  if (mode === "per-tab") {
    runPanelOps(switchModeOps(mode, { currentTabId, tabsWithOwnPanel: [] }));
  } else {
    void tabsWithOwnPanel().then((ids) => runPanelOps(switchModeOps(mode, { currentTabId, tabsWithOwnPanel: ids })));
  }
  broadcastState();
}

chrome.action?.onClicked?.addListener((tab) => {
  // Only fires in per-tab mode; in global mode Chrome opens the shared panel itself.
  if (typeof tab.id === "number") togglePanel(tab.id);
});
chrome.alarms?.create?.(KEEPALIVE_ALARM, { periodInMinutes: 0.4 });
chrome.alarms?.onAlarm?.addListener((alarm) => {
  if (alarm.name !== KEEPALIVE_ALARM) return;
  void ready.then(() => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      sendWs({ type: "ping" });
    } else if (ws && ws.readyState === WebSocket.CONNECTING) {
      return;
    } else if (settings.token && connection !== "auth_error") {
      connectWs();
    }
  });
});

async function loadTabSessions(): Promise<void> {
  try {
    const area = chrome.storage?.session;
    if (!area?.get) return;
    const stored = await area.get([STORAGE_TAB_SESSIONS]);
    const raw = stored[STORAGE_TAB_SESSIONS];
    if (!raw || typeof raw !== "object") return;
    const next: Record<number, string> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const id = Number(k);
      if (Number.isInteger(id) && id >= 0 && typeof v === "string" && v.trim()) {
        next[id] = v.trim();
      }
    }
    tabSessions = next;
  } catch {
    // Fallback to in-memory map if chrome.storage.session is unavailable.
  }
}

function persistTabSessions(): void {
  try {
    const area = chrome.storage?.session;
    if (!area?.set) return;
    void area.set({ [STORAGE_TAB_SESSIONS]: tabSessions }).catch(() => {});
  } catch {
    // Ignore when chrome.storage.session is unavailable.
  }
}

function setTabSession(tabId: number, sessionKey: string): void {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  const clean = sessionKey.trim();
  if (!clean) return;
  if (tabSessions[tabId] === clean) return;
  tabSessions = { ...tabSessions, [tabId]: clean };
  persistTabSessions();
}

function removeTabSession(tabId: number): void {
  if (!(tabId in tabSessions)) return;
  const next = { ...tabSessions };
  delete next[tabId];
  tabSessions = next;
  persistTabSessions();
}

async function loadAnnotationDrafts(): Promise<void> {
  try {
    const area = chrome.storage?.session;
    if (!area?.get) return;
    const stored = await area.get([STORAGE_ANNOTATION_DRAFTS]);
    const raw = stored[STORAGE_ANNOTATION_DRAFTS];
    if (!raw || typeof raw !== "object") return;
    const { drafts } = pruneAnnotationDrafts(raw as Record<string, SavedAnnotationDraft>, {
      storageLoaded: false,
    });
    annotationDrafts = drafts;
  } catch {
    // Fallback to in-memory map if chrome.storage.session is unavailable.
  }
}

function persistAnnotationDrafts(): void {
  try {
    const area = chrome.storage?.session;
    if (!area?.set) return;
    void area.set({ [STORAGE_ANNOTATION_DRAFTS]: annotationDrafts }).catch(() => {});
  } catch {
    // Ignore when chrome.storage.session is unavailable.
  }
}

function saveTabDraft(tabId: number, draft: SavedAnnotationDraft): void {
  annotationDrafts = upsertAnnotationDraft(annotationDrafts, tabId, draft);
  persistAnnotationDrafts();
}

function clearTabDraft(tabId: number, pageKey?: string): void {
  const res = clearAnnotationDraft(annotationDrafts, tabId, pageKey);
  if (!res.changed) return;
  annotationDrafts = res.drafts;
  persistAnnotationDrafts();
}

async function loadAgentPolicy(): Promise<void> {
  try {
    const area = chrome.storage?.session;
    if (!area?.get) return;
    const stored = await area.get([STORAGE_AGENT_ACCESS]);
    agentPolicy = normalizeAgentPolicy(stored[STORAGE_AGENT_ACCESS]);
  } catch {
    // Without session storage the policy lives in memory only, which is stricter, never looser.
  }
}

function setAgentPolicy(next: AgentAccessPolicy): void {
  if (next === agentPolicy) return;
  agentPolicy = next;
  try {
    const area = chrome.storage?.session;
    if (area?.set) void area.set({ [STORAGE_AGENT_ACCESS]: agentPolicy }).catch(() => {});
  } catch {
    // Ignore when chrome.storage.session is unavailable.
  }
}

async function loadAlertTargets(): Promise<void> {
  try {
    const area = chrome.storage?.session;
    if (!area?.get) return;
    const stored = await area.get([STORAGE_ALERT_TARGETS]);
    alertTargets = normalizeAlertTargets(stored[STORAGE_ALERT_TARGETS]);
  } catch {
    // Without session storage, targets live in memory: a click after the worker slept opens the Deck.
  }
}

function setAlertTargets(next: Record<string, AlertTarget>): void {
  alertTargets = next;
  try {
    const area = chrome.storage?.session;
    if (area?.set) void area.set({ [STORAGE_ALERT_TARGETS]: alertTargets }).catch(() => {});
  } catch {
    // Ignore when chrome.storage.session is unavailable.
  }
}

/** Tabs a page may be bound and annotated on: localhost, the private LAN, and the hub's preview domains. */
function isWorkspaceTab(url: string): boolean {
  return isWorkspaceTabUrl(url, previewDomains);
}

/**
 * Adopt the hub's preview domains (none from an older hub). True when they
 * changed, so which tabs are workspace tabs did too: the page diagnostics
 * recorder's hosts follow at once; the caller re-reads the tabs.
 */
function adoptPreviewDomains(raw: unknown): boolean {
  const next = normalizePreviewDomains(raw);
  if (next.length === previewDomains.length && next.every((d, i) => d === previewDomains[i])) return false;
  previewDomains = next;
  void registerPageDiagnostics();
  return true;
}

/** Tabs devhq serve hears about: every workspace tab, plus the other tabs agents were allowed on (a granted preview tab once, with its grant). */
function syncedTabs(): ChromeTab[] {
  const granted = new Set(grantedTabs.map((t) => t.tabId));
  return [...allowedTabs.filter((t) => !granted.has(t.tabId)), ...grantedTabs];
}

async function bootstrap(): Promise<void> {
  try {
    const [stored] = await Promise.all([
      chrome.storage.local.get([
        STORAGE_SETTINGS,
        STORAGE_PREFERRED,
        STORAGE_SELECTED_SESSION,
        STORAGE_INCLUDE_SHOT,
        STORAGE_WAITING_ALERTS,
        STORAGE_SIDE_PANEL_MODE,
      ]),
      loadTabSessions(),
      loadAnnotationDrafts(),
      loadAgentPolicy(),
      loadAlertTargets(),
    ]);
    if (stored[STORAGE_SETTINGS]) {
      const s = stored[STORAGE_SETTINGS] as Partial<ExtensionSettings>;
      settings = {
        host: normalizeHost(s.host),
        port: normalizePort(s.port),
        token: typeof s.token === "string" ? s.token.trim() : "",
      };
    }
    if (stored[STORAGE_PREFERRED] && typeof stored[STORAGE_PREFERRED] === "object") {
      preferredSessions = stored[STORAGE_PREFERRED] as Record<string, string>;
    }
    if (typeof stored[STORAGE_SELECTED_SESSION] === "string" && stored[STORAGE_SELECTED_SESSION].trim()) {
      selectedSessionKey = stored[STORAGE_SELECTED_SESSION].trim();
    }
    if (typeof stored[STORAGE_INCLUDE_SHOT] === "boolean") {
      includeShotDefault = stored[STORAGE_INCLUDE_SHOT];
    }
    waitingAlertsEnabled = stored[STORAGE_WAITING_ALERTS] === true;
    sidePanelMode = normalizeSidePanelMode(stored[STORAGE_SIDE_PANEL_MODE]);
  } catch {
    // Keep defaults if chrome.storage is transiently unavailable.
  }
  runPanelOps(modeBaselineOps(sidePanelMode));
  storageLoaded = true;
  void registerPageDiagnostics();
  connection = settings.token ? "connecting" : "no_token";
  await refreshTabs();
  if (settings.token) {
    connectWs();
  } else {
    connection = "no_token";
    broadcastState();
  }
}

const ready = bootstrap();

function normalizeHost(raw: unknown): string {
  if (typeof raw !== "string") return DEFAULT_HOST;
  const trimmed = raw.trim();
  if (!trimmed) return DEFAULT_HOST;
  try {
    const looksLikeBareIpv6 = !trimmed.includes("://") && !trimmed.startsWith("[") && trimmed.indexOf(":") !== trimmed.lastIndexOf(":");
    const withScheme = /^[a-z]+:\/\//i.test(trimmed) ? trimmed : `http://${looksLikeBareIpv6 ? `[${trimmed}]` : trimmed}`;
    const host = new URL(withScheme).hostname.replace(/^\[|\]$/g, "");
    return isLocalOrLanHost(host) ? host : DEFAULT_HOST;
  } catch {
    return DEFAULT_HOST;
  }
}

function wsHostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

/** The connected hub's web root, e.g. `http://127.0.0.1:8558`. */
function hubBaseUrl(): string {
  return `http://${wsHostForUrl(normalizeHost(settings.host))}:${settings.port}`;
}

function normalizePort(raw: unknown): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : DEFAULT_PORT;
}

function setSelectedSessionKey(next: string | null): void {
  const cleaned = next?.trim() || null;
  if (selectedSessionKey === cleaned) return;
  selectedSessionKey = cleaned;
  void chrome.storage.local.set({ [STORAGE_SELECTED_SESSION]: cleaned ?? "" }).catch(() => {});
  void pushPickerContext();
}

function setIncludeShotDefault(next: boolean): void {
  includeShotDefault = Boolean(next);
  void chrome.storage.local.set({ [STORAGE_INCLUDE_SHOT]: includeShotDefault }).catch(() => {});
  void pushPickerContext();
}

function failAllPendingAnnotations(message: string): void {
  for (const [id, pending] of pendingAnnotations) {
    clearTimeout(pending.timer);
    pendingAnnotations.delete(id);
    pending.resolve({ ok: false, status: "error", message });
  }
  for (const id of [...pendingOrchestratorStarts.keys()]) {
    pendingOrchestratorStarts.delete(id);
    broadcastPanel({ type: "ORCHESTRATOR_START_RESULT", requestId: id, ok: false, error: message });
  }
  for (const id of [...pendingTerminalLaunches.keys()]) {
    pendingTerminalLaunches.delete(id);
    broadcastPanel({ type: "TERMINAL_LAUNCH_RESULT", requestId: id, ok: false, error: message });
  }
  for (const [id, ctx] of [...pendingBackendActions.entries()]) {
    pendingBackendActions.delete(id);
    broadcastPanel({ type: "BACKEND_ACTION_RESULT", requestId: id, action: ctx.action, ok: false, error: message });
  }
  for (const id of [...pendingProjectMaps]) {
    pendingProjectMaps.delete(id);
    broadcastPanel({ type: "SESSION_SET_PROJECT_RESULT", requestId: id, ok: false, error: message });
  }
  for (const [id, pending] of [...pendingHubRequests]) {
    clearTimeout(pending.timer);
    pendingHubRequests.delete(id);
    pending.fail(message);
  }
}

// ── Target session resolution (strictly per-tab / per-origin) ───────────────

function resolveTargetSessionForTab(tabId: number | undefined, tabUrl: string): ChromeSessionSummary | null {
  if (typeof tabId !== "number" || !tabUrl || !isWorkspaceTab(tabUrl)) return null;
  const key = resolveTabSessionKey({
    tab: { tabId, url: tabUrl },
    tabAllowed: true,
    tabSessions,
    bindings,
    workspaces,
    previewDomains,
    preferredSessions,
    sessions,
    currentSessionKey: null,
  });
  return key ? sessions.find((s) => s.key === key) ?? null : null;
}

function targetSessionLabelForTab(tabId: number | undefined, tabUrl: string): string | null {
  const sess = resolveTargetSessionForTab(tabId, tabUrl);
  return sess ? shortSessionLabel(sess) : null;
}

/** The live workspace a page is on, by its URL; null on any other page. */
function workspaceForUrl(url: string | undefined): ChromeWorkspaceEntry | null {
  return url ? matchWorkspaceForUrl(url, workspaces, previewDomains) : null;
}

async function pushPickerContext(): Promise<void> {
  if (pickerTabId === null) return;
  const tab = allowedTabs.find((t) => t.tabId === pickerTabId) ?? (activeTab?.tabId === pickerTabId ? activeTab : null);
  if (!tab || !isWorkspaceTab(tab.url) || tabStatuses.get(tab.tabId) === "loading") return;
  const label = targetSessionLabelForTab(tab.tabId, tab.url);
  await chrome.tabs
    .sendMessage(tab.tabId, {
      type: "PICKER_CONTEXT",
      targetSessionLabel: label,
      workspace: workspaceForUrl(tab.url),
      includeScreenshot: includeShotDefault,
    } satisfies BgToContentMessage)
    .catch(() => {});
}

// ── WebSocket client to ws://127.0.0.1:<port>/chrome/ws ────────────────────

function resolveWsConnectWaiters(connected: boolean): void {
  if (wsConnectWaiters.size === 0) return;
  const waiters = [...wsConnectWaiters];
  wsConnectWaiters.clear();
  for (const resolve of waiters) resolve(connected);
}

/**
 * Wait briefly for an in-flight bridge WebSocket handshake to finish `welcome`
 * (e.g. immediately after an MV3 service worker wakes from sleep).
 */
async function waitForWsConnected(timeoutMs = 3_000): Promise<boolean> {
  if (connection === "connected" && ws && ws.readyState === WebSocket.OPEN) return true;
  if (!settings.token || connection === "no_token" || connection === "auth_error") return false;
  if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
    connectWs();
  }
  if (connection === "connected" && ws && ws.readyState === WebSocket.OPEN) return true;
  return await new Promise<boolean>((resolve) => {
    const done = (ok: boolean) => {
      clearTimeout(timer);
      wsConnectWaiters.delete(done);
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    wsConnectWaiters.add(done);
  });
}

function sendWs(msg: ClientMessage): boolean {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(msg));
  return true;
}

function disconnectWs(): void {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (ws) {
    const old = ws;
    ws = null;
    try {
      old.close(1000, "reconnect");
    } catch {
      // Ignore close race.
    }
  }
}

function scheduleReconnect(): void {
  if (reconnectTimer || !settings.token) return;
  const delay = Math.min(15_000, 1_000 * 2 ** reconnectAttempt++);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectWs();
  }, delay);
}

function connectWs(): void {
  disconnectWs();
  if (!settings.token) {
    connection = "no_token";
    connectionError = "Paste the token from `devhq chrome token` in Settings.";
    resolveWsConnectWaiters(false);
    broadcastState();
    return;
  }

  connection = "connecting";
  connectionError = null;
  broadcastState();

  const host = normalizeHost(settings.host);
  const url = `ws://${wsHostForUrl(host)}:${settings.port}/chrome/ws`;
  let socket: WebSocket;
  try {
    socket = new WebSocket(url);
  } catch (err) {
    connection = "disconnected";
    connectionError = err instanceof Error ? err.message : String(err);
    resolveWsConnectWaiters(false);
    broadcastState();
    scheduleReconnect();
    return;
  }
  socketWelcomed = false;
  ws = socket;

  socket.addEventListener("open", () => {
    if (ws !== socket) return;
    sendWs({
      type: "hello",
      token: settings.token,
      version: CHROME_PROTOCOL_VERSION,
      extensionId: chrome.runtime.id,
    });
  });

  socket.addEventListener("message", (ev) => {
    if (ws !== socket || typeof ev.data !== "string") return;
    let msg: ServerMessage;
    try {
      msg = JSON.parse(ev.data) as ServerMessage;
    } catch {
      return;
    }
    handleServerMessage(msg);
  });

  socket.addEventListener("close", (ev) => {
    if (ws !== socket) return;
    const wasWelcomed = socketWelcomed;
    socketWelcomed = false;
    ws = null;
    terminalBackend = null;
    resolveWsConnectWaiters(false);
    failAllPendingAnnotations(`Connection to devhq serve on ${host}:${settings.port} closed.`);
    if (ev.code === 1008) {
      connection = "auth_error";
      connectionError =
        ev.reason === "origin not pinned"
          ? "Extension ID does not match pinned origin. Run `devhq chrome token --reset-origin` and reconnect."
          : "Token rejected by devhq serve. Run `devhq chrome token` and update Settings.";
      broadcastState();
      return;
    }
    if (!wasWelcomed) {
      // Browser WS handshake refusals (403 origin_not_pinned, host_not_allowed, etc.) surface as generic 1006.
      // Probe /chrome/status so we report the real server refusal instead of falsely calling devhq serve offline.
      connection = "disconnected";
      connectionError = `Checking devhq serve on ${host}:${settings.port}…`;
      broadcastState();
      void diagnoseHandshakeFailure(host, settings.port, settings.token);
      return;
    }
    connection = "disconnected";
    connectionError = `Reconnecting to devhq serve on ${host}:${settings.port}…`;
    scheduleReconnect();
    broadcastState();
  });

  socket.addEventListener("error", () => {
    // Close event handles transition + diagnostics/backoff.
  });
}

async function diagnoseHandshakeFailure(host: string, port: number, token: string): Promise<void> {
  try {
    const res = await fetch(`http://${wsHostForUrl(host)}:${port}/chrome/status`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    // Ignore stale probe if a newer socket already opened or connected.
    if (ws !== null || connection === "connected") return;
    if (res.status === 401 || res.status === 403) {
      let reason = "";
      let message = "";
      try {
        const body = (await res.json()) as { reason?: string; message?: string };
        reason = body.reason ?? "";
        message = body.message ?? "";
      } catch {
        // Non-JSON error body.
      }
      connection = "auth_error";
      if (reason === "origin_not_pinned") {
        connectionError = "Extension ID doesn't match server pin. Run `devhq chrome token --reset-origin` on the server, then click Save & Connect.";
      } else if (reason === "unauthorized") {
        connectionError = "Token rejected by devhq serve. Run `devhq chrome token` and paste it in Settings.";
      } else {
        connectionError = message || `devhq serve refused connection (${reason || `HTTP ${res.status}`}).`;
      }
      broadcastState();
      return;
    }
    connection = "disconnected";
    connectionError = `devhq serve on ${host}:${port} responded HTTP ${res.status}; retrying…`;
    broadcastState();
    scheduleReconnect();
  } catch {
    if (ws !== null || connection === "connected") return;
    connection = "disconnected";
    connectionError = `Can't reach devhq serve on ${host}:${port} — check that devhq serve is running.`;
    broadcastState();
    scheduleReconnect();
  }
}

/**
 * The rest of a welcome, once the workspace tabs are known: tell the hub
 * which are open, and re-send the bindings it lost (a restarted hub starts
 * with none) for tabs whose session is still live.
 */
function finishWelcome(): void {
  sendWs({ type: "tabs.sync", tabs: syncedTabs() });
  const toResync = computeBindingsToResync({
    allowedTabs,
    serverBindings: bindings,
    tabSessions,
    preferredSessions,
    sessions,
    previewDomains,
  });
  if (toResync.length > 0) {
    const now = Date.now();
    const resyncTabIds = new Set(toResync.map((r) => r.tabId));
    const optimistic: ChromeBinding[] = toResync.map((r) => ({
      tabId: r.tabId,
      sessionKey: r.sessionKey,
      boundBy: "user",
      boundAt: now,
      url: r.url,
      title: r.title,
    }));
    bindings = [...bindings.filter((b) => !resyncTabIds.has(b.tabId)), ...optimistic];
    for (const r of toResync) {
      sendWs({
        type: "session.bind",
        tabId: r.tabId,
        sessionKey: r.sessionKey,
        url: r.url,
        title: r.title,
      });
    }
  }
  resolveWsConnectWaiters(true);
  void syncThreadsToAllAllowedTabs();
  void pushPickerContext();
  broadcastState();
}

function handleServerMessage(msg: ServerMessage): void {
  switch (msg.type) {
    case "welcome": {
      socketWelcomed = true;
      reconnectAttempt = 0;
      connection = "connected";
      connectionError = null;
      serverExtensionVersion = typeof msg.extensionVersion === "string" && msg.extensionVersion ? msg.extensionVersion : null;
      serverBuildId = typeof msg.extensionBuildId === "string" && msg.extensionBuildId ? msg.extensionBuildId : null;
      terminalBackend = msg.terminalBackend ?? null;
      sessions = msg.sessions;
      projects = Array.isArray(msg.projects) ? msg.projects : [];
      bindings = msg.bindings;
      threads = Array.isArray(msg.threads) ? msg.threads : [];
      tickets = Array.isArray(msg.tickets) ? msg.tickets : [];
      // An older hub sends neither: no tasks, and no tab resolves by its workspace.
      tasks = Array.isArray(msg.tasks) ? msg.tasks : [];
      workspaces = Array.isArray(msg.workspaces) ? msg.workspaces : [];
      sea = msg.sea ?? null;
      // Which tabs are workspace tabs depends on the hub's preview domains: re-read them first, so a preview tab's binding is resynced too.
      void (adoptPreviewDomains(msg.previewDomains) ? refreshTabs() : Promise.resolve()).then(finishWelcome);
      return;
    }
    case "pong":
      return;
    case "backend.updated":
      terminalBackend = msg.terminalBackend;
      broadcastState();
      return;
    case "backend.action.result": {
      const ctx = pendingBackendActions.get(msg.requestId);
      pendingBackendActions.delete(msg.requestId);
      if (msg.terminalBackend) {
        terminalBackend = msg.terminalBackend;
      }
      if (msg.ok && msg.authSessionKey) {
        if (msg.authSession) {
          const authSess = msg.authSession;
          sessions = sessions.some((s) => s.key === authSess.key)
            ? sessions.map((s) => (s.key === authSess.key ? authSess : s))
            : [...sessions, authSess];
        }
        setSelectedSessionKey(msg.authSessionKey);
        const targetTabId = typeof ctx?.localTabId === "number" ? ctx.localTabId : activeTab?.tabId;
        if (typeof targetTabId === "number") {
          setTabSession(targetTabId, msg.authSessionKey);
        }
      }
      broadcastState();
      broadcastPanel({
        type: "BACKEND_ACTION_RESULT",
        requestId: msg.requestId,
        action: msg.action,
        ok: msg.ok,
        detail: msg.detail,
        hint: msg.hint,
        needsInteractiveAuth: msg.needsInteractiveAuth,
        authSessionKey: msg.authSessionKey,
        authSession: msg.authSession,
        terminalBackend: msg.terminalBackend,
        error: msg.error,
      });
      return;
    }
    case "terminal.launch.result": {
      const ctx = pendingTerminalLaunches.get(msg.requestId);
      pendingTerminalLaunches.delete(msg.requestId);
      if (msg.ok && msg.session) {
        const sess = msg.session;
        sessions = sessions.some((s) => s.key === sess.key)
          ? sessions.map((s) => (s.key === sess.key ? sess : s))
          : [...sessions, sess];
        setSelectedSessionKey(sess.key);
        const targetTabId = typeof ctx?.tabId === "number" ? ctx.tabId : ctx?.localTabId;
        if (typeof targetTabId === "number") {
          setTabSession(targetTabId, sess.key);
        }
        if (ctx?.url && isWorkspaceTab(ctx.url) && typeof ctx.tabId === "number") {
          bindings = [
            ...bindings.filter((b) => b.tabId !== ctx.tabId),
            {
              tabId: ctx.tabId,
              sessionKey: sess.key,
              boundBy: "user",
              boundAt: Date.now(),
              url: ctx.url,
              title: ctx.title ?? "",
            },
          ];
        }
        void pushPickerContext();
        broadcastState();
      }
      broadcastPanel({
        type: "TERMINAL_LAUNCH_RESULT",
        requestId: msg.requestId,
        ok: msg.ok,
        session: msg.session,
        error: msg.error,
      });
      return;
    }
    case "sessions.updated":
      sessions = msg.sessions;
      if (Array.isArray(msg.projects)) projects = msg.projects;
      void pushPickerContext();
      broadcastState();
      return;
    case "bindings.updated":
      bindings = msg.bindings;
      void pushPickerContext();
      broadcastState();
      return;
    case "threads.updated":
      threads = Array.isArray(msg.threads) ? msg.threads : [];
      if (Array.isArray(msg.tickets)) tickets = msg.tickets;
      if (Array.isArray(msg.tasks)) tasks = msg.tasks;
      void syncThreadsToAllAllowedTabs();
      broadcastState();
      return;
    case "session.read.result":
      return;
    case "session.prompt.result":
      if (!settleHubRequest(msg.requestId)) return;
      broadcastPanel({ type: "PROMPT_READ_RESULT", requestId: msg.requestId, ok: msg.ok, prompt: msg.prompt, error: msg.error });
      return;
    case "session.prompt.respond.result":
      if (!settleHubRequest(msg.requestId)) return;
      broadcastPanel({ type: "PROMPT_RESPOND_RESULT", requestId: msg.requestId, ok: msg.ok, status: msg.status, message: msg.message });
      return;
    case "thread.deliver.result":
      if (!settleHubRequest(msg.requestId)) return;
      broadcastPanel({
        type: "THREAD_DELIVER_RESULT",
        requestId: msg.requestId,
        ok: msg.ok,
        status: msg.status,
        thread: msg.thread,
        message: msg.message,
      });
      return;
    case "task.mutation.result":
      if (!settleHubRequest(msg.requestId)) return;
      broadcastPanel({ type: "TASK_CHANGE_RESULT", requestId: msg.requestId, ok: msg.ok, task: msg.task, error: msg.error });
      return;
    case "sea.updated":
      sea = msg.sea;
      if (Array.isArray(msg.workspaces)) workspaces = msg.workspaces;
      if (adoptPreviewDomains(msg.previewDomains)) void refreshTabs();
      // A workspace's agent or ticket may have changed: the open composer's target and pill follow.
      void pushPickerContext();
      broadcastState();
      return;
    case "session.setProject.result":
      if (!pendingProjectMaps.delete(msg.requestId)) return;
      broadcastPanel({
        type: "SESSION_SET_PROJECT_RESULT",
        requestId: msg.requestId,
        ok: msg.ok,
        project: msg.project,
        error: msg.error,
      });
      return;
    case "orchestrator.start.result": {
      const ctx = pendingOrchestratorStarts.get(msg.requestId);
      pendingOrchestratorStarts.delete(msg.requestId);
      if (msg.ok && msg.session) {
        const sess = msg.session;
        if (!sessions.some((s) => s.key === sess.key)) {
          sessions = [...sessions, sess];
        } else {
          sessions = sessions.map((s) => (s.key === sess.key ? sess : s));
        }
        setSelectedSessionKey(sess.key);
        const targetTabId = typeof ctx?.tabId === "number" ? ctx.tabId : ctx?.localTabId;
        if (typeof targetTabId === "number") {
          setTabSession(targetTabId, sess.key);
        }
        if (ctx?.url && isWorkspaceTab(ctx.url)) {
          try {
            const origin = new URL(ctx.url).origin;
            preferredSessions = { ...preferredSessions, [origin]: sess.key };
            void chrome.storage.local.set({ [STORAGE_PREFERRED]: preferredSessions }).catch(() => {});
          } catch {
            // Ignore malformed URL.
          }
          if (typeof ctx.tabId === "number") {
            bindings = [
              ...bindings.filter((b) => b.tabId !== ctx.tabId),
              {
                tabId: ctx.tabId,
                sessionKey: sess.key,
                boundBy: "user",
                boundAt: Date.now(),
                url: ctx.url,
                title: ctx.title ?? "",
              },
            ];
          }
        }
        void pushPickerContext();
        broadcastState();
      }
      broadcastPanel({
        type: "ORCHESTRATOR_START_RESULT",
        requestId: msg.requestId,
        ok: msg.ok,
        created: msg.created,
        session: msg.session,
        error: msg.error,
      });
      return;
    }
    case "feedback.result": {
      const pending = pendingAnnotations.get(msg.requestId);
      if (pending) {
        clearTimeout(pending.timer);
        pendingAnnotations.delete(msg.requestId);
        if (msg.status === "sent" || msg.status === "queued") {
          if (pending.tabId !== null) clearTabDraft(pending.tabId, pending.pageKey);
          if (msg.status === "queued") {
            // Saved, not sent: the session waits on a prompt, and only his Send delivers it once that's answered (#48).
            broadcastPanel({ type: "TOAST", tone: "warn", message: msg.message ?? QUEUED_HINT });
          } else if (pending.screenshotWarning) {
            broadcastPanel({
              type: "TOAST",
              tone: "warn",
              message: pending.screenshotAttached
                ? `Sent ${pending.noun} to ${pending.targetLabel} (screenshot warning: ${pending.screenshotWarning})`
                : `Sent ${pending.noun} to ${pending.targetLabel} without screenshot: ${pending.screenshotWarning}`,
            });
          } else {
            broadcastPanel({ type: "TOAST", tone: "info", message: `Sent ${pending.noun} to ${pending.targetLabel}.` });
          }
          pending.resolve({
            ok: true,
            status: msg.status,
            threadIds: msg.threadIds,
            briefPath: msg.briefPath,
            ...(msg.message ? { message: msg.message } : {}),
            ...(pending.screenshotWarning ? { screenshotWarning: pending.screenshotWarning } : {}),
          });
        } else if (msg.status === "blocked") {
          const text = msg.message ?? "Session is blocked waiting for input — open Terminal tab to respond.";
          broadcastPanel({ type: "TOAST", tone: "warn", message: text });
          pending.resolve({ ok: false, status: "blocked", message: text });
        } else if (msg.status === "gone") {
          const text = msg.message ?? "Selected session is no longer running.";
          broadcastPanel({ type: "TOAST", tone: "error", message: text });
          pending.resolve({ ok: false, status: "gone", message: text });
        } else {
          const text = msg.message ?? `Failed to send ${pending.noun}.`;
          broadcastPanel({ type: "TOAST", tone: "error", message: text });
          pending.resolve({ ok: false, status: "error", message: text });
        }
      }
      return;
    }
    case "threads.list.result":
      if (msg.ok && Array.isArray(msg.threads)) {
        threads = msg.threads;
        void syncThreadsToAllAllowedTabs();
        broadcastState();
      }
      return;
    case "thread.reply.result":
      broadcastPanel({
        type: "THREAD_REPLY_RESULT",
        requestId: msg.requestId,
        status: msg.status,
        thread: msg.thread,
        briefPath: msg.briefPath,
        message: msg.message,
      });
      return;
    case "thread.mutation.result":
      broadcastPanel({
        type: "THREAD_MUTATION_RESULT",
        requestId: msg.requestId,
        ok: msg.ok,
        thread: msg.thread,
        ticket: msg.ticket,
        deletedId: msg.deletedId,
        error: msg.error,
      });
      return;
    case "error":
      broadcastPanel({ type: "TOAST", tone: "error", message: msg.message });
      return;
    case "rpc.request":
      void handleExtensionRpc(msg.id, msg.method, msg.params);
      return;
  }
}

// ── Bidirectional RPCs from `devhq serve` / `devhq mcp` ─────────────────────

/** Refuse unless agents may read and drive `tabId` at `url` right now. */
function assertAgentTab(tabId: number, url: string): void {
  const state = agentAccessState(agentPolicy, tabId, url);
  if (!isAgentOpen(state)) {
    throw new AgentActionError(state === "stopped" ? "USER_STOPPED" : "TAB_NOT_ALLOWED", agentAccessDeniedMessage(state));
  }
}

/** Screenshots and page diagnostics: any workspace tab (annotations included), or another tab the user opened to agents. */
function isCapturableTab(tabId: number, url: string): boolean {
  return isWorkspaceTab(url) || agentAccessState(agentPolicy, tabId, url) === "granted";
}

async function ensureContentScript(tabId: number): Promise<void> {
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ["content.js"],
  });
}

let diagnosticsRegistration: Promise<void> = Promise.resolve();

/**
 * Record console errors and failed requests from a page's very first script:
 * on every localhost page (the manifest's own host permissions), and on the
 * hub's private-LAN host and the hub's preview domains once Chrome has
 * granted them (never prompting for them), so a dev server's boot-time
 * errors are caught too. Runs again when the hub's host, its preview domains
 * or Chrome's grants change; one run at a time, since two would both find
 * nothing registered and the second register would fail.
 */
function registerPageDiagnostics(): Promise<void> {
  diagnosticsRegistration = diagnosticsRegistration.then(registerPageDiagnosticsNow);
  return diagnosticsRegistration;
}

// A grant or revoke from anywhere (Enable screenshots, Chrome's own extension settings) moves the hub host in or out.
chrome.permissions?.onAdded?.addListener(() => void ready.then(registerPageDiagnostics));
chrome.permissions?.onRemoved?.addListener(() => void ready.then(registerPageDiagnostics));

async function registerPageDiagnosticsNow(): Promise<void> {
  try {
    const manifestMatches = chrome.runtime.getManifest().host_permissions ?? [];
    const candidates = [...diagnosticsHostPatterns(normalizeHost(settings.host), manifestMatches), ...previewDomains.flatMap(previewDomainPatterns)];
    const granted = await Promise.all(candidates.map((p) => chrome.permissions.contains({ origins: [p] }).catch(() => false)));
    const script: chrome.scripting.RegisteredContentScript = {
      id: PAGE_DIAGNOSTICS_SCRIPT_ID,
      js: [PAGE_DIAGNOSTICS_SCRIPT],
      matches: buildDiagnosticsScriptMatches(manifestMatches, candidates.filter((_, i) => granted[i]), previewDomains),
      runAt: "document_start",
      world: "MAIN",
      allFrames: false,
      persistAcrossSessions: true,
    };
    const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [PAGE_DIAGNOSTICS_SCRIPT_ID] });
    await (existing.length ? chrome.scripting.updateContentScripts([script]) : chrome.scripting.registerContentScripts([script]));
  } catch (err) {
    // Caught here, never left to reject: the next run chains on this one.
    console.warn("[devhq] page diagnostics registration failed:", err instanceof Error ? err.message : String(err));
  }
}

/**
 * Start the recorder in a tab agents may read now: private-LAN tabs and sites
 * the user allowed (localhost and a granted hub host already have it from
 * `document_start`, so this is a no-op there). Capture starts from here, so
 * it may miss the page's load. It reads the URL of the document actually in
 * the tab, then injects into exactly that document: if the tab navigates in
 * between, the injection fails rather than landing on a page agents may not
 * read.
 */
async function injectPageDiagnostics(tabId: number): Promise<void> {
  try {
    const [here] = await chrome.scripting.executeScript({ target: { tabId }, func: () => location.href, injectImmediately: true });
    if (!here?.documentId || typeof here.result !== "string" || !isCapturableTab(tabId, here.result)) return;
    await chrome.scripting.executeScript({
      target: { tabId, documentIds: [here.documentId] },
      files: [PAGE_DIAGNOSTICS_SCRIPT],
      world: "MAIN",
      injectImmediately: true,
    });
  } catch {
    // No host permission (an ungranted LAN host), or the document went away: nothing to record there.
  }
}

async function sendToContent<T = unknown>(tabId: number, msg: BgToContentMessage): Promise<T> {
  await ensureContentScript(tabId);
  return (await chrome.tabs.sendMessage(tabId, msg)) as T;
}

/**
 * Capture the visible tab ONLY while `expectedTabId` stays actively focused in
 * `windowId`, on an allowed localhost/private-LAN URL (matching `expectedUrl`
 * when supplied), AND with zero tab-activation or URL-change events occurring
 * during the capture window (closing both direct tab switches and A → B → A bounces).
 */
async function captureAllowedTabPng(windowId: number, expectedTabId: number, expectedUrl?: string): Promise<CaptureTabResult> {
  const verifyAllowedTarget = async (): Promise<string | null> => {
    const [focused] = await chrome.tabs.query({ active: true, windowId });
    if (!focused || focused.id !== expectedTabId) {
      return "Target tab is not the active tab in its window.";
    }
    if (!focused.url || !isCapturableTab(expectedTabId, focused.url)) {
      return "Screenshots are restricted to localhost and private-LAN tabs, and sites the user allowed agents on for this tab.";
    }
    if (expectedUrl && focused.url !== expectedUrl) {
      return "Target tab URL changed before screenshot capture completed.";
    }
    return null;
  };
  const seqBefore = windowTabSeq.get(windowId) ?? 0;
  const preErr = await verifyAllowedTarget();
  if (preErr) return { ok: false, reason: preErr };
  let png: string;
  try {
    png = await chrome.tabs.captureVisibleTab(windowId, { format: "png" });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.warn("[devhq] captureVisibleTab failed:", reason);
    return { ok: false, reason: reason || "chrome.tabs.captureVisibleTab failed." };
  }
  if (!png) {
    return { ok: false, reason: "chrome.tabs.captureVisibleTab returned empty image data." };
  }
  if ((windowTabSeq.get(windowId) ?? 0) !== seqBefore) {
    return { ok: false, reason: "Active tab changed during screenshot capture." };
  }
  const postErr = await verifyAllowedTarget();
  if (postErr) return { ok: false, reason: postErr };
  return { ok: true, dataUrl: png };
}

/**
 * The agent's tab as a PNG, through CDP: exactly that tab's pixels, whatever
 * the person has focused meanwhile. Only while it is the active tab of its
 * window showing `expectedUrl` (Chrome may never paint a hidden one), checked
 * before and again once taken.
 */
async function captureAgentTabPng(tabId: number, expectedUrl: string): Promise<CaptureTabResult> {
  const unfit = async (): Promise<string | null> => {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab?.active) return "Target tab is not the active tab in its window.";
    return tab.url === expectedUrl ? null : "Target tab URL changed before screenshot capture completed.";
  };
  const before = await unfit();
  if (before) return { ok: false, reason: before };
  let dataUrl: string;
  try {
    dataUrl = await agentControl.screenshot(tabId);
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
  const after = await unfit();
  return after ? { ok: false, reason: after } : { ok: true, dataUrl };
}

let agentWorldSource: Promise<string> | null = null;

const agentControl = createAgentControl({
  async assertAllowed(tabId) {
    assertAgentTab(tabId, (await chrome.tabs.get(tabId)).url ?? "");
  },
  async attach(tabId) {
    await chrome.debugger.attach({ tabId }, "1.3");
    return { send: (method, params) => chrome.debugger.sendCommand({ tabId }, method, params) };
  },
  detach: (tabId) => chrome.debugger.detach({ tabId }),
  worldSource() {
    agentWorldSource ??= fetch(chrome.runtime.getURL("agent-world.js"))
      .then((res) => {
        if (!res.ok) throw new Error(`agent-world.js: HTTP ${res.status}`);
        return res.text();
      })
      .catch((err: unknown) => {
        agentWorldSource = null;
        throw err;
      });
    return agentWorldSource;
  },
  userStopped: agentStoppedOnPage,
  async clearOverlay(tabId) {
    // From the extension's own world: the host is shared DOM, and off the page the overlay leaves Escape alone.
    await chrome.scripting.executeScript({ target: { tabId }, func: (id: string) => document.getElementById(id)?.remove(), args: [AGENT_HOST_ID] });
  },
});

chrome.debugger?.onEvent?.addListener((source, method, params) => {
  if (typeof source.tabId === "number") agentControl.cdpEvent(source.tabId, method, params);
});
chrome.debugger?.onDetach?.addListener((source, reason) => {
  if (typeof source.tabId === "number") agentControl.detached(source.tabId, reason);
});

/**
 * The person pressed Stop (or Esc, or Chrome's "Cancel" on its debugging bar)
 * on a tab an agent was driving: the tab is closed to agents until they allow
 * it again. Closed at once with the URL devhq last saw, so no call can slip in
 * and attach again, then again with the tab's live URL.
 */
function agentStoppedOnPage(tabId: number): void {
  const close = (url: string) => setAgentPolicy(setAgentAccess(agentPolicy, tabId, url, false));
  const known = openTabsById.get(tabId)?.url;
  if (known) close(known);
  broadcastPanel({ type: "TOAST", tone: "info", message: "Agent stopped on this tab. Allow it again from the panel when you're ready." });
  void chrome.tabs
    .get(tabId)
    .then((tab) => {
      if (tab.url) close(tab.url);
      return refreshTabs();
    })
    .catch(() => {});
}

async function handleExtensionRpc(id: string, method: string, params: Record<string, unknown>): Promise<void> {
  try {
    if (method === "tabs.list") {
      await refreshTabs();
      sendWs({ type: "rpc.response", id, ok: true, result: { tabs: syncedTabs() } });
      return;
    }

    if (method === "tab.highlight") {
      const tabId = Number(params.tabId);
      const label = String(params.label ?? "agent");
      const tab = await chrome.tabs.get(tabId);
      if (!tab.url || !isWorkspaceTab(tab.url)) {
        throw new Error("Target tab is not a localhost, private-LAN or preview-domain URL.");
      }
      await sendToContent(tabId, { type: "TAB_HIGHLIGHT", label });
      sendWs({ type: "rpc.response", id, ok: true, result: { shown: true } });
      return;
    }

    if (method === "tab.snapshot") {
      const tabId = Number(params.tabId);
      const includeDom = params.includeDom !== false;
      const tab = await chrome.tabs.get(tabId);
      assertAgentTab(tabId, tab.url ?? "");
      const snapshot = await agentControl.snapshot(tabId, includeDom);
      assertAgentTab(tabId, snapshot.url);
      const cap = await captureAgentTabPng(tabId, snapshot.url);
      // A Stop or revoke that landed during the capture withholds the whole snapshot.
      assertAgentTab(tabId, (await chrome.tabs.get(tabId)).url ?? "");
      sendWs({
        type: "rpc.response",
        id,
        ok: true,
        result: {
          ...snapshot,
          screenshotPngBase64: cap.ok ? cap.dataUrl : null,
          ...(cap.ok ? {} : { screenshotError: cap.reason }),
        },
      });
      return;
    }

    if (method === "tab.diagnostics") {
      const tabId = Number(params.tabId);
      const clear: DiagnosticsBuffer | null = params.clear === "console" || params.clear === "network" ? params.clear : null;
      const tab = await chrome.tabs.get(tabId);
      assertAgentTab(tabId, tab.url ?? "");
      const diagnostics = await agentControl.diagnostics(tabId, clear);
      assertAgentTab(tabId, diagnostics.url);
      sendWs({ type: "rpc.response", id, ok: true, result: diagnostics });
      return;
    }

    if (method === "tab.act") {
      const tabId = Number(params.tabId);
      const label = typeof params.label === "string" && params.label.trim() ? params.label.trim() : "devhq agent";
      const tab = await chrome.tabs.get(tabId);
      assertAgentTab(tabId, tab.url ?? "");
      const outcome = await agentControl.act(tabId, params.action as BrowserAction, label);
      const after = await chrome.tabs.get(tabId);
      const url = after.url ?? "";
      assertAgentTab(tabId, url);
      sendWs({ type: "rpc.response", id, ok: true, result: { ...outcome, url, title: after.title ?? "", tabId } });
      return;
    }

    sendWs({
      type: "rpc.response",
      id,
      ok: false,
      error: { code: "UNKNOWN_METHOD", message: `Unsupported extension RPC method: ${method}` },
    });
  } catch (err) {
    sendWs({
      type: "rpc.response",
      id,
      ok: false,
      error: {
        code: err instanceof AgentActionError ? err.code : "RPC_FAILED",
        message: err instanceof Error ? err.message : String(err),
      },
    });
  }
}

// ── Tab tracking & picker control ───────────────────────────────────────────

function toChromeTab(t: chrome.tabs.Tab): ChromeTab | null {
  if (typeof t.id !== "number" || typeof t.windowId !== "number") return null;
  const url = t.url ?? t.pendingUrl ?? "";
  if (!url && t.active !== true) return null;
  return {
    tabId: t.id,
    windowId: t.windowId,
    url,
    title: t.title ?? "",
    active: Boolean(t.active),
    updatedAt: Date.now(),
  };
}

async function refreshTabs(opts?: { syncTabIds?: number[]; preferredWindowId?: number }): Promise<void> {
  const seq = ++refreshTabsSeq;
  const all = await chrome.tabs.query({});
  if (seq !== refreshTabsSeq) return;
  const nextAllowed: ChromeTab[] = [];
  const nextGranted: ChromeTab[] = [];
  const nextStatuses = new Map<number, string>();
  const nextTabsById = new Map<number, ChromeTab>();
  const openTabIds = new Set<number>();
  let nextPolicy = agentPolicy;
  let currentActive: ChromeTab | null = null;
  for (const t of all) {
    if (typeof t.id === "number") {
      openTabIds.add(t.id);
      if (typeof t.status === "string") nextStatuses.set(t.id, t.status);
      // Catches navigations the worker slept through: a grant never follows a tab to another origin.
      if (typeof t.url === "string") nextPolicy = followAgentNavigation(nextPolicy, t.id, t.url);
    }
    const mapped = toChromeTab(t);
    if (!mapped) continue;
    nextTabsById.set(mapped.tabId, mapped);
    if (agentAccessState(nextPolicy, mapped.tabId, mapped.url) === "granted") {
      nextGranted.push({ ...mapped, agentGrantOrigin: httpOriginOf(mapped.url)! });
    }
    if (isWorkspaceTab(mapped.url)) {
      nextAllowed.push(mapped);
      try {
        const origin = new URL(mapped.url).origin;
        const prevOrigin = tabWorkspaceOrigins.get(mapped.tabId);
        if (prevOrigin && prevOrigin !== origin) {
          // Navigating a workspace tab to a different origin (another project's app) clears the old project's tab binding.
          removeTabSession(mapped.tabId);
        }
        tabWorkspaceOrigins.set(mapped.tabId, origin);
      } catch {
        // Ignore malformed URL.
      }
    } else {
      tabWorkspaceOrigins.delete(mapped.tabId);
    }
  }

  // Prune stale tabSessions & annotationDrafts entries for closed tabs ONLY after storage finishes loading.
  const prunedResult = pruneClosedTabSessions(tabSessions, openTabIds, storageLoaded);
  if (prunedResult.pruned) {
    tabSessions = prunedResult.tabSessions;
    persistTabSessions();
  }
  const prunedDrafts = pruneAnnotationDrafts(annotationDrafts, { openTabIds, storageLoaded });
  if (prunedDrafts.pruned) {
    annotationDrafts = prunedDrafts.drafts;
    persistAnnotationDrafts();
  }
  if (storageLoaded) nextPolicy = pruneAgentPolicy(nextPolicy, openTabIds);
  setAgentPolicy(nextPolicy);

  const hasPreferred =
    typeof opts?.preferredWindowId === "number" &&
    all.some((t) => t.active === true && t.windowId === opts.preferredWindowId);
  const focusedList = hasPreferred
    ? []
    : await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (seq !== refreshTabsSeq) return;
  const focused = selectActiveTabCandidate({
    allTabs: all,
    lastFocusedTabs: focusedList,
    preferredWindowId: opts?.preferredWindowId,
    previousActiveTabId: activeTab?.tabId ?? null,
  });
  tabStatuses.clear();
  for (const [id, status] of nextStatuses) tabStatuses.set(id, status);

  if (focused) {
    currentActive = toChromeTab(focused) ?? (activeTab && focused.id === activeTab.tabId ? activeTab : null);
  }
  allowedTabs = nextAllowed;
  grantedTabs = nextGranted;
  openTabsById = nextTabsById;
  activeTab = currentActive;
  activeTabAllowed = Boolean(currentActive && isWorkspaceTab(currentActive.url));
  if (pickerTabId !== null && (!activeTab || activeTab.tabId !== pickerTabId || !activeTabAllowed)) {
    pickerTabId = null;
  }
  sendWs({ type: "tabs.sync", tabs: syncedTabs() });

  const synced = new Set<number>();
  if (activeTab && activeTabAllowed && tabStatuses.get(activeTab.tabId) !== "loading") {
    synced.add(activeTab.tabId);
    void syncThreadsToTab(activeTab, tabStatuses.get(activeTab.tabId));
  }
  if (opts?.syncTabIds) {
    for (const id of opts.syncTabIds) {
      if (synced.has(id) || tabStatuses.get(id) === "loading") continue;
      const target = allowedTabs.find((t) => t.tabId === id);
      if (target) {
        synced.add(id);
        void syncThreadsToTab(target, tabStatuses.get(id));
      }
    }
  }
  broadcastState();
}

async function syncThreadsToTab(tab: ChromeTab, status?: string): Promise<void> {
  if (!isWorkspaceTab(tab.url)) return;
  const effectiveStatus = status ?? tabStatuses.get(tab.tabId);
  // Never inject into an unstyled loading document or wipe a departing page before unload/BFCache.
  if (effectiveStatus === "loading") return;

  const pageKey = normalizePageKey(tab.url);
  const matched = activeThreadsForPage(threads, tab.url);
  const savedDraft = restorableDraft(shouldRestoreDraftOnComplete(annotationDrafts, tab.tabId, tab.url, { previewDomains }), annotationSends.withheld);
  // A Ticket page's "Open workspace in Chrome" is handled by the content script, in the click's gesture.
  if (matched.length > 0 || savedDraft || isHubTicketPage(tab.url, hubBaseUrl())) {
    try {
      await ensureContentScript(tab.tabId);
      await chrome.tabs.sendMessage(tab.tabId, { type: "THREADS_SYNC", threads: matched, pageKey } satisfies BgToContentMessage);
      if (savedDraft) {
        if (activeTab?.tabId === tab.tabId && pickerTabId !== tab.tabId) {
          pickerTabId = tab.tabId;
          broadcastState();
        }
        await chrome.tabs.sendMessage(tab.tabId, {
          type: "PICKER_SET",
          active: true,
          pageKey,
          targetSessionLabel: targetSessionLabelForTab(tab.tabId, tab.url),
          workspace: workspaceForUrl(tab.url),
          includeScreenshot: savedDraft.includeScreenshot,
          restoreDraft: savedDraft,
        } satisfies BgToContentMessage);
      }
    } catch {
      // Tab navigated away or lacks optional host permission for this LAN origin.
    }
  } else {
    // Only message an already-loaded content script to clear badges; never inject unnecessarily.
    await chrome.tabs.sendMessage(tab.tabId, { type: "THREADS_SYNC", threads: [], pageKey } satisfies BgToContentMessage).catch(() => {});
  }
}

async function syncThreadsToAllAllowedTabs(): Promise<void> {
  for (const tab of allowedTabs) {
    await syncThreadsToTab(tab, tabStatuses.get(tab.tabId));
  }
}

chrome.tabs.onActivated.addListener((info) => {
  bumpWindowSeq(info.windowId);
  void ready.then(() => refreshTabs({ preferredWindowId: info.windowId }));
});
chrome.windows?.onFocusChanged?.addListener((windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) return;
  void ready.then(() => refreshTabs({ preferredWindowId: windowId }));
});
chrome.tabs.onRemoved.addListener((tabId) => {
  bumpWindowSeq();
  agentControl.tabClosed(tabId);
  void ready.then(() => {
    setAgentPolicy(forgetAgentTab(agentPolicy, tabId));
    tabStatuses.delete(tabId);
    tabWorkspaceOrigins.delete(tabId);
    removeTabSession(tabId);
    clearTabDraft(tabId);
    if (pickerTabId === tabId) pickerTabId = null;
    return refreshTabs();
  });
});
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url) bumpWindowSeq(tab?.windowId);
  void ready.then(() => {
    if (changeInfo.url) {
      setAgentPolicy(followAgentNavigation(agentPolicy, tabId, changeInfo.url));
      // A tab that left for a page agents may not use is let go at once.
      if (agentControl.isAttached(tabId) && !isAgentOpen(agentAccessState(agentPolicy, tabId, changeInfo.url))) {
        void agentControl.release(tabId, new AgentActionError("PAGE_NAVIGATED", "The tab moved to a page agents may not use."));
      }
    }
    if (typeof changeInfo.status === "string") {
      tabStatuses.set(tabId, changeInfo.status);
    }
    // A new document on a tab agents may read: start recording as early as Chrome lets us (again on complete, in
    // case "loading" fired before the new document existed). Injecting twice is a no-op.
    const navigatedUrl = changeInfo.url ?? tab?.url;
    if ((changeInfo.status === "loading" || changeInfo.status === "complete") && navigatedUrl && isCapturableTab(tabId, navigatedUrl)) {
      void injectPageDiagnostics(tabId);
    }
    if (pickerTabId === tabId && changeInfo.status === "loading") {
      pickerTabId = null;
    }
    const effectiveStatus = changeInfo.status ?? tab?.status ?? tabStatuses.get(tabId);
    const readyToSync =
      changeInfo.status === "complete" ||
      (Boolean(changeInfo.url) && effectiveStatus !== "loading");
    if (changeInfo.url || changeInfo.status === "complete" || changeInfo.title || changeInfo.status === "loading") {
      return refreshTabs(readyToSync ? { syncTabIds: [tabId] } : undefined);
    }
  });
});

async function setPickerMode(forceState?: boolean): Promise<void> {
  await refreshTabs();
  if (!activeTab || !activeTabAllowed) {
    broadcastPanel({ type: "TOAST", tone: "warn", message: "Switch to a localhost, private-LAN or preview-domain tab to annotate." });
    return;
  }
  const next = forceState === undefined ? pickerTabId !== activeTab.tabId : forceState;
  const pageKey = normalizePageKey(activeTab.url);
  if (!next) {
    clearTabDraft(activeTab.tabId, pageKey);
  }
  const savedDraft = next ? restorableDraft(getAnnotationDraft(annotationDrafts, activeTab.tabId, pageKey), annotationSends.withheld) : null;
  try {
    await sendToContent(activeTab.tabId, {
      type: "PICKER_SET",
      active: next,
      pageKey,
      targetSessionLabel: targetSessionLabelForTab(activeTab.tabId, activeTab.url),
      workspace: workspaceForUrl(activeTab.url),
      includeScreenshot: savedDraft ? savedDraft.includeScreenshot : includeShotDefault,
      ...(savedDraft ? { restoreDraft: savedDraft } : {}),
    });
    pickerTabId = next ? activeTab.tabId : null;
  } catch (err) {
    pickerTabId = null;
    const rawMsg = err instanceof Error ? err.message : String(err);
    const hint = /cannot access|permission/i.test(rawMsg)
      ? "Click Annotate in the Side Panel to grant Chrome permission for this host."
      : `Couldn't attach annotator to this tab: ${rawMsg}`;
    broadcastPanel({
      type: "TOAST",
      tone: "error",
      message: hint,
    });
  }
  broadcastState();
}

chrome.commands?.onCommand?.addListener((cmd, tab) => {
  if (cmd === "toggle-picker") {
    void ready.then(() => setPickerMode());
  } else if (cmd === "toggle-panel" && typeof tab?.id === "number") {
    togglePanel(tab.id);
  }
});

// ── Right-click menu (context-menus.ts) ─────────────────────────────────────

chrome.runtime.onInstalled?.addListener(() => {
  void registerContextMenus().catch((err) => console.warn("[devhq] context menu registration failed:", err));
});

chrome.contextMenus?.onClicked.addListener((info, tab) => {
  if (info.menuItemId === MENU_SEND_SELECTION) sendSelectionFromMenu(info, tab);
  else if (info.menuItemId === MENU_ANNOTATE_PAGE) annotateFromMenu(tab);
});

/**
 * Show `message` in `tabId`'s Side Panel, opening it. Chrome opens the panel
 * only while it still counts the user's click, so call this before any await.
 */
function openPanelWithToast(tabId: number, tone: "info" | "warn" | "error", message: string): void {
  runPanelOps(openPanelOps(sidePanelMode, tabId));
  postToTabPanels(tabId, { type: "TOAST", tone, message });
}

/**
 * A two-second ✓ or ! on the toolbar icon for this tab: the answer to a
 * selection sent while the panel is closed. Text only, reset to null, so the
 * tab falls back to whatever the window-wide badge shows; a per-tab colour
 * would outlive the flash, and Chrome has no way to clear one.
 */
function flashBadge(tabId: number, ok: boolean): void {
  void chrome.action.setBadgeText({ tabId, text: ok ? "✓" : "!" }).catch(() => {});
  setTimeout(() => void chrome.action.setBadgeText({ tabId, text: null }).catch(() => {}), 2_000);
}

function currentSelectionTarget(tab: chrome.tabs.Tab, pageUrl: string): ChromeSessionSummary | null {
  return selectionTarget({
    tab: typeof tab.id === "number" ? { tabId: tab.id, url: pageUrl } : null,
    tabSessions,
    bindings,
    workspaces,
    previewDomains,
    preferredSessions,
    selectedSessionKey,
    sessions,
  });
}

/**
 * "Send selection to devhq": the selected text goes to the tab's agent as a
 * tracked note thread. It doesn't open the panel over the page the user is
 * reading: a panel showing this tab toasts the result, otherwise the tab's
 * toolbar badge flashes. Only when there is no agent to send to does the
 * panel open, to pick one.
 */
function sendSelectionFromMenu(info: chrome.contextMenus.OnClickData, tab: chrome.tabs.Tab | undefined): void {
  const tabId = tab?.id;
  const pageUrl = webPageUrl(info.pageUrl ?? tab?.url ?? "");
  const text = info.selectionText ?? "";
  if (!tab || typeof tabId !== "number" || !pageUrl || !text.trim()) return;

  // Decide now while the state is warm, so a missing agent can still open the panel on this click.
  const warm = storageLoaded && connection === "connected";
  const known = warm ? currentSelectionTarget(tab, pageUrl) : null;
  if ((warm && !known) || (storageLoaded && !settings.token)) {
    openPanelWithToast(tabId, "warn", NO_SELECTION_TARGET_HINT);
    return;
  }

  void ready.then(async () => {
    // The worker just woke or the socket is reconnecting: wait for the hub's sessions.
    const target = known ?? ((await waitForWsConnected()) ? currentSelectionTarget(tab, pageUrl) : null);
    if (!target) {
      // Past the click now, so Chrome may refuse to open the panel: the badge still answers.
      openPanelWithToast(tabId, "warn", NO_SELECTION_TARGET_HINT);
      flashBadge(tabId, false);
      return;
    }
    const res = await dispatchUserSend(
      (requestId) => ({
        type: "selection.send",
        requestId,
        selection: { sessionKey: target.key, text, pageUrl, pageTitle: tab.title ?? "" },
      }),
      {
        noun: "selection",
        tabId: null,
        pageKey: "",
        targetLabel: shortSessionLabel(target),
        screenshotAttached: false,
        screenshotWarning: null,
      },
    );
    if (panelsShowingTab(tabId).length > 0) return;
    flashBadge(tabId, res.ok);
    if (!res.ok && res.message) postToTabPanels(tabId, { type: "TOAST", tone: "error", message: res.message });
  });
}

/** "Annotate with devhq": the element picker on a workspace tab, the same as Annotate and Alt+Shift+P; elsewhere, why not. */
function annotateFromMenu(tab: chrome.tabs.Tab | undefined): void {
  if (typeof tab?.id !== "number") return;
  if (!isWorkspaceTab(tab.url ?? "")) {
    openPanelWithToast(tab.id, "info", ANNOTATE_NON_LOCAL_HINT);
    return;
  }
  void ready.then(() => setPickerMode(true));
}

// ── Immediate in-page annotation dispatch ───────────────────────────────────

async function handleAnnotationSend(
  draft: PinDraft,
  includeScreenshot: boolean,
  senderTab: chrome.tabs.Tab | undefined,
  pageErrors: PageErrorDigest | null,
): Promise<AnnotationSendResponse> {
  const tabId = senderTab?.id;
  const winId = senderTab?.windowId;
  const tabUrl = senderTab?.url ?? "";
  if (
    typeof tabId !== "number" ||
    typeof winId !== "number" ||
    !tabUrl ||
    !isWorkspaceTab(tabUrl) ||
    !isWorkspaceTab(draft.url)
  ) {
    return { ok: false, status: "error", message: "Annotations are restricted to localhost, private-LAN and preview-domain tabs." };
  }

  setIncludeShotDefault(includeScreenshot);

  const note = draft.note.trim();
  if (!note) {
    return { ok: false, status: "error", message: "Write a comment before sending." };
  }

  if (connection !== "connected" || !ws || ws.readyState !== WebSocket.OPEN) {
    await waitForWsConnected();
  }
  if (connection !== "connected" || !ws || ws.readyState !== WebSocket.OPEN) {
    const msg = `Not connected to devhq serve on ${settings.host}:${settings.port}.`;
    broadcastPanel({ type: "TOAST", tone: "error", message: msg });
    return { ok: false, status: "error", message: msg };
  }

  const target = resolveTargetSessionForTab(tabId, tabUrl);
  if (!target) {
    const hostLabel = formatTabHost(tabUrl);
    const msg = `No session bound to ${hostLabel} yet — select one in the devhq Side Panel.`;
    broadcastPanel({ type: "TOAST", tone: "warn", message: msg });
    return { ok: false, status: "no_session", message: msg };
  }
  if (!target.controllable) {
    const msg = "Selected session has no reachable Herdr Core terminal.";
    broadcastPanel({ type: "TOAST", tone: "error", message: msg });
    return { ok: false, status: "error", message: msg };
  }
  if (target.kind === "shell") {
    const msg = "Plain shell terminals don't accept devhq comments — select an AI agent session in the Side Panel.";
    broadcastPanel({ type: "TOAST", tone: "warn", message: msg });
    return { ok: false, status: "error", message: msg };
  }
  // A session waiting on a prompt still gets the comment: the hub saves and queues it for his Send (#48).

  // Silently bind tab to the resolved session if not already user-bound to it.
  if (!bindings.some((b) => b.tabId === tabId && b.boundBy === "user" && b.sessionKey === target.key)) {
    setTabSession(tabId, target.key);
    try {
      const origin = new URL(tabUrl).origin;
      preferredSessions = { ...preferredSessions, [origin]: target.key };
      void chrome.storage.local.set({ [STORAGE_PREFERRED]: preferredSessions }).catch(() => {});
    } catch {
      // Ignore malformed URL.
    }
    sendWs({
      type: "session.bind",
      tabId,
      sessionKey: target.key,
      url: tabUrl,
      title: senderTab?.title ?? draft.title,
    });
  }

  let cropPngBase64: string | null = null;
  let viewportPngBase64: string | null = null;
  let screenshotWarning: string | null = null;

  const pin: FeedbackPin = {
    id: `pin-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    index: 1,
    kind: draft.kind,
    url: draft.url,
    title: draft.title,
    viewport: draft.viewport,
    note,
    elements: draft.elements,
    regionRect: draft.regionRect,
    cropPngBase64: null,
    createdAt: Date.now(),
  };

  if (includeScreenshot) {
    const capture = await captureAllowedTabPng(winId, tabId, draft.url);
    // The page hid its pins for this capture; let it show them while the crop, annotation and hub send run.
    void chrome.tabs.sendMessage(tabId, { type: "ANNOTATION_CAPTURE_DONE" } satisfies BgToContentMessage).catch(() => {});
    if (!capture.ok) {
      screenshotWarning = formatScreenshotCaptureWarning(capture.reason);
    } else {
      try {
        cropPngBase64 = await cropElementPng(capture.dataUrl, draft.regionRect, draft.viewport.dpr);
        pin.cropPngBase64 = cropPngBase64;
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        console.warn("[devhq] cropElementPng failed:", detail);
        screenshotWarning = `Element crop failed (${detail}).`;
      }
      try {
        viewportPngBase64 = await annotateViewportPng(capture.dataUrl, [pin], draft.url, draft.viewport.dpr);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        console.warn("[devhq] annotateViewportPng failed:", detail);
        viewportPngBase64 = capture.dataUrl;
        screenshotWarning = screenshotWarning
          ? `${screenshotWarning} Viewport annotation failed (${detail}).`
          : `Viewport annotation failed (${detail}).`;
      }
    }
  }

  // A pin on a workspace's app is a task of its ticket (the hub routes the same way when it isn't named).
  const ticketSlug = workspaceForUrl(tabUrl)?.ticketSlug ?? null;
  const batch: FeedbackBatch = {
    // The draft's id, so the hub answers a retry of this comment instead of filing it twice.
    id: draft.draftId,
    sessionKey: target.key,
    tabId,
    url: draft.url,
    title: draft.title,
    viewport: draft.viewport,
    message: note,
    pins: [pin],
    viewportPngBase64,
    ...(ticketSlug ? { ticketSlug } : {}),
    ...(pageErrors ? { pageErrors } : {}),
  };
  return await dispatchUserSend((requestId) => ({ type: "feedback.send", requestId, batch }), {
    noun: "comment",
    tabId,
    pageKey: normalizePageKey(draft.url),
    targetLabel: shortSessionLabel(target),
    screenshotAttached: Boolean(viewportPngBase64 || cropPngBase64),
    screenshotWarning,
  });
}

/**
 * Send one user Send (`feedback.send` or `selection.send`) over the bridge and
 * wait for the hub's verdict: `feedback.result` toasts every panel and
 * resolves the promise, a timeout or a closed socket resolves it as an error.
 */
async function dispatchUserSend(
  wire: (requestId: string) => Extract<ClientMessage, { type: "feedback.send" | "selection.send" }>,
  meta: Omit<PendingAnnotation, "timer" | "resolve">,
): Promise<AnnotationSendResponse> {
  const requestId = `ann-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const wireMsg = wire(requestId);
  if (new TextEncoder().encode(JSON.stringify(wireMsg)).byteLength > MAX_WS_BATCH_BYTES) {
    const msg =
      wireMsg.type === "feedback.send"
        ? "Screenshot exceeds the 20 MB socket limit — uncheck Shot and try again."
        : "Selection exceeds the 20 MB socket limit — select less text and try again.";
    broadcastPanel({ type: "TOAST", tone: "error", message: msg });
    return { ok: false, status: "error", message: msg };
  }

  return await new Promise<AnnotationSendResponse>((resolve) => {
    const timer = setTimeout(() => {
      pendingAnnotations.delete(requestId);
      const msg = `Timed out waiting for devhq serve to dispatch ${meta.noun}.`;
      broadcastPanel({ type: "TOAST", tone: "error", message: msg });
      resolve({ ok: false, status: "error", message: msg });
    }, ANNOTATION_TIMEOUT_MS);

    pendingAnnotations.set(requestId, { ...meta, timer, resolve });

    if (!sendWs(wireMsg)) {
      clearTimeout(timer);
      pendingAnnotations.delete(requestId);
      const msg = `Not connected to devhq serve on ${settings.host}:${settings.port}.`;
      broadcastPanel({ type: "TOAST", tone: "error", message: msg });
      resolve({ ok: false, status: "error", message: msg });
    }
  });
}

/**
 * An annotation of the Side Panel itself (panel-annotator.ts) as a tracked
 * thread: its page is the hub's `/devhq-sidepanel/<view>`, a local URL the
 * bridge accepts that no real page shares, so its pin never lands on the Deck.
 * It goes without a screenshot: Chrome can't capture an extension's side panel.
 */
async function handlePanelAnnotationSend(
  msg: Extract<PanelToBgMessage, { type: "PANEL_ANNOTATION_SEND" }>,
): Promise<AnnotationSendResponse> {
  const fail = (message: string): AnnotationSendResponse => {
    broadcastPanel({ type: "TOAST", tone: "error", message });
    return { ok: false, status: "error", message };
  };
  const { draft } = msg;
  const note = draft.note.trim();
  if (!note) return { ok: false, status: "error", message: "Write a comment before sending." };
  const target = sessions.find((s) => s.key === msg.sessionKey);
  if (!target) return fail("That session is no longer running — pick another in the panel annotator.");
  if (target.kind === "shell" || !target.controllable) return fail("Panel annotations go to an AI agent session with a reachable terminal.");
  const url = panelPageUrl(hubBaseUrl(), draft.view);
  if (!isLocalOrLanUrl(url)) return fail(`The hub's host ${settings.host} isn't localhost or private-LAN, so devhq can't file panel annotations against it.`);
  if (connection !== "connected" || !ws || ws.readyState !== WebSocket.OPEN) await waitForWsConnected();
  if (connection !== "connected" || !ws || ws.readyState !== WebSocket.OPEN) {
    return fail(`Not connected to devhq serve on ${settings.host}:${settings.port}.`);
  }
  const title = `devhq Side Panel · ${draft.view}`;
  const pin: FeedbackPin = {
    id: `pin-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    index: 1,
    kind: "element",
    url,
    title,
    viewport: draft.viewport,
    note,
    elements: [draft.element],
    regionRect: draft.element.rect,
    cropPngBase64: null,
    createdAt: Date.now(),
  };
  return await dispatchUserSend(
    (requestId) => ({
      type: "feedback.send",
      requestId,
      batch: {
        id: `batch-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        sessionKey: target.key,
        tabId: null,
        url,
        title,
        viewport: draft.viewport,
        message: panelAnnotationMessage(note, draft.view),
        pins: [pin],
        viewportPngBase64: null,
      },
    }),
    {
      noun: "comment",
      tabId: null,
      pageKey: normalizePageKey(url),
      targetLabel: shortSessionLabel(target),
      screenshotAttached: false,
      screenshotWarning: null,
    },
  );
}

interface ReplyShots {
  viewportPngBase64: string;
  cropPngBase64: string | null;
}

/**
 * Fresh screenshots of a pinned thread's page as the user replies: only when
 * that page is the focused window's active tab, on an allowed URL, with Shot
 * enabled and capture permitted. The viewport is annotated with the thread's
 * `#N` callout at its target's current bounds; the crop frames that target.
 */
async function captureThreadReplyShots(threadId: string): Promise<ReplyShots | null> {
  const thread = threads.find((t) => t.id === threadId);
  if (!thread || thread.kind === "note" || !includeShotDefault) return null;
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (
    typeof tab?.id !== "number" ||
    typeof tab.windowId !== "number" ||
    !tab.url ||
    !isWorkspaceTab(tab.url) ||
    normalizePageKey(tab.url) !== thread.pageKey
  ) {
    return null;
  }
  const live = await sendToContent<{ rect?: ElementRect | null; dpr?: number }>(tab.id, { type: "THREAD_RECT", thread }).catch(
    () => null,
  );
  const rect = live ? (live.rect ?? null) : thread.anchor.rect.width > 0 ? thread.anchor.rect : null;
  const dpr = live?.dpr ?? thread.anchor.viewport.dpr;
  const capture = await captureAllowedTabPng(tab.windowId, tab.id, tab.url);
  if (!capture.ok) return null;
  if (!rect) return { viewportPngBase64: capture.dataUrl, cropPngBase64: null };
  // The number it will carry once this reply reopens it (a resolved thread has none yet).
  const index =
    pageThreadIndexMap(
      threads.map((t) => (t.id === thread.id ? { ...t, status: "open" as const } : t)),
      tab.url,
    ).get(thread.id) ?? 1;
  const pin: FeedbackPin = {
    id: `reply-${thread.id}`,
    index,
    kind: thread.anchor.pinKind ?? (thread.kind === "region" ? "region" : "element"),
    url: tab.url,
    title: tab.title ?? thread.pageTitle,
    viewport: { ...thread.anchor.viewport, dpr },
    note: "",
    elements: [],
    regionRect: rect,
    createdAt: Date.now(),
  };
  return {
    viewportPngBase64: await annotateViewportPng(capture.dataUrl, [pin], tab.url, dpr),
    cropPngBase64: await cropElementPng(capture.dataUrl, rect, dpr),
  };
}

/** `captureThreadReplyShots`, but never throwing and never slower than `REPLY_SHOT_TIMEOUT_MS`. */
async function replyShotsWithin(threadId: string): Promise<ReplyShots | null> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), REPLY_SHOT_TIMEOUT_MS);
  });
  const shots = captureThreadReplyShots(threadId).catch((err) => {
    console.warn("[devhq] reply screenshot skipped:", err instanceof Error ? err.message : String(err));
    return null;
  });
  try {
    return await Promise.race([shots, late]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function replyToThreadFromPanel(req: {
  requestId: string;
  threadId: string;
  body: string;
  sessionId?: string | null;
}): Promise<void> {
  // Captured first, so the pictures show the page as the user saw it when pressing Send.
  const shots = await replyShotsWithin(req.threadId);
  if (connection !== "connected" || !ws || ws.readyState !== WebSocket.OPEN) {
    await waitForWsConnected();
  }
  const textOnly: ClientMessage = {
    type: "thread.reply",
    requestId: req.requestId,
    threadId: req.threadId,
    body: req.body,
    sessionId: req.sessionId,
  };
  const withShots: ClientMessage | null = shots ? { ...textOnly, ...shots } : null;
  const fits = withShots !== null && new TextEncoder().encode(JSON.stringify(withShots)).byteLength <= MAX_WS_BATCH_BYTES;
  if (!sendWs(fits ? withShots : textOnly)) {
    broadcastPanel({
      type: "THREAD_REPLY_RESULT",
      requestId: req.requestId,
      status: "error",
      thread: null,
      briefPath: null,
      message: `Not connected to devhq serve on ${settings.host}:${settings.port}.`,
    });
  }
}

/** The bridge message asking the hub for `req`. */
function hubRequestWire(req: PanelHubRequest): ClientMessage {
  switch (req.type) {
    case "PROMPT_READ":
      return { type: "session.prompt.read", requestId: req.requestId, sessionKey: req.sessionKey };
    case "PROMPT_RESPOND": {
      const { type: _type, ...answer } = req;
      return { type: "session.prompt.respond", ...answer };
    }
    case "THREAD_DELIVER":
      return { type: "thread.deliver", requestId: req.requestId, threadId: req.threadId };
    case "TASK_CHANGE": {
      const { requestId, change } = req;
      if (change.op === "create") return { type: "task.create", requestId, ticketSlug: change.ticketSlug, title: change.title, ...(change.body ? { body: change.body } : {}) };
      if (change.op === "status") return { type: "task.status", requestId, taskId: change.taskId, action: change.action };
      return { type: "task.reply", requestId, taskId: change.taskId, body: change.body };
    }
  }
}

/** `req`'s result when the hub never answered it. */
function hubRequestFailure(req: PanelHubRequest, message: string): PanelHubResult {
  switch (req.type) {
    case "PROMPT_READ":
      return { type: "PROMPT_READ_RESULT", requestId: req.requestId, ok: false, error: message };
    case "PROMPT_RESPOND":
      return { type: "PROMPT_RESPOND_RESULT", requestId: req.requestId, ok: false, status: "error", message };
    case "THREAD_DELIVER":
      return { type: "THREAD_DELIVER_RESULT", requestId: req.requestId, ok: false, status: "error", message };
    case "TASK_CHANGE":
      return { type: "TASK_CHANGE_RESULT", requestId: req.requestId, ok: false, error: message };
  }
}

/** Whether `requestId` was a Side Panel hub request still waiting; it is settled either way. */
function settleHubRequest(requestId: string): boolean {
  const pending = pendingHubRequests.get(requestId);
  if (!pending) return false;
  clearTimeout(pending.timer);
  pendingHubRequests.delete(requestId);
  return true;
}

/** Ask the hub for a Side Panel request; its `*.result`, or a failure, goes back to the panels by `requestId`. */
async function forwardHubRequest(req: PanelHubRequest): Promise<void> {
  const fail = (message: string) => broadcastPanel(hubRequestFailure(req, message));
  if (connection !== "connected" || !ws || ws.readyState !== WebSocket.OPEN) await waitForWsConnected();
  const timer = setTimeout(() => {
    if (pendingHubRequests.delete(req.requestId)) fail("Timed out waiting for devhq serve.");
  }, HUB_REQUEST_TIMEOUT_MS);
  pendingHubRequests.set(req.requestId, { timer, fail });
  if (!sendWs(hubRequestWire(req))) {
    settleHubRequest(req.requestId);
    fail(`Not connected to devhq serve on ${settings.host}:${settings.port}.`);
  }
}

// ── "Open workspace in Chrome" from a Ticket page ──────────────────────────

/** The synchronous half, in the click's gesture: devhq's panel opens where the workspace's tab is, or will be. */
function openPanelForWorkspaceTab(senderTabId: number, existingTabId: number | null): void {
  runPanelOps(workspaceTabPanelOps(sidePanelMode, senderTabId, existingTabId));
}

/**
 * The asynchronous half: bring the workspace's open tab forward, or open it,
 * and bind that tab to the workspace's agent (the hub's word for it, else the
 * page's), so its panel, terminal and pins go there with nothing picked.
 */
async function focusOrOpenWorkspaceTab(req: WorkspaceTabRequest, senderWindowId: number | null): Promise<void> {
  try {
    const open = (await chrome.tabs.query({})).map(toChromeTab).filter((t): t is ChromeTab => t !== null);
    const existing = existingWorkspaceTab(open, req.url, workspaces, senderWindowId);
    let tabId: number;
    if (existing) {
      await chrome.windows.update(existing.windowId, { focused: true }).catch(() => {});
      await chrome.tabs.update(existing.tabId, { active: true });
      tabId = existing.tabId;
    } else {
      const created = await chrome.tabs.create({ url: req.url, active: true });
      if (typeof created.id !== "number") return;
      tabId = created.id;
      // A per-tab panel can't be opened in the click's gesture for a tab not made yet: asked now, Chrome may refuse it.
      if (sidePanelMode === "per-tab") runPanelOps(openPanelOps(sidePanelMode, tabId));
    }
    const ws = workspaceForUrl(req.url);
    const sessionId = ws?.sessionId ?? req.sessionId;
    if (sessionId) setTabSession(tabId, sessionId);
    postToTabPanels(tabId, { type: "SHOW_TASKS", ticketSlug: ws?.ticketSlug ?? req.ticketSlug });
    await refreshTabs();
    broadcastState();
  } catch (err) {
    broadcastPanel({ type: "TOAST", tone: "error", message: `Couldn't open the workspace's tab: ${err instanceof Error ? err.message : String(err)}` });
  }
}

chrome.runtime.onMessage.addListener((msg: ContentToBgMessage, sender, sendResponse) => {
  if (msg.type === "PICKER_EXITED") {
    void ready.then(() => {
      if (typeof sender.tab?.id === "number") {
        const pageKey = sender.tab.url ? normalizePageKey(sender.tab.url) : undefined;
        clearTabDraft(sender.tab.id, pageKey);
      }
      if (sender.tab?.id === pickerTabId) pickerTabId = null;
      broadcastState();
      sendResponse({ ok: true });
    });
    return true;
  }
  if (msg.type === "DRAFT_SAVE") {
    void ready.then(() => {
      const tabId = sender.tab?.id;
      const tabUrl = sender.tab?.url ?? "";
      if (typeof tabId === "number" && tabUrl && isWorkspaceTab(tabUrl) && msg.draft && !annotationSends.wasSent(msg.draft.draftId)) {
        const pageKey = normalizePageKey(msg.draft.pageKey || tabUrl);
        if (pageKey && isWorkspaceTab(pageKey)) {
          saveTabDraft(tabId, { ...msg.draft, pageKey, updatedAt: Date.now() });
        }
      }
      sendResponse({ ok: true });
    });
    return true;
  }
  if (msg.type === "DRAFT_CLEAR") {
    void ready.then(() => {
      const tabId = sender.tab?.id;
      if (typeof tabId === "number") {
        const pageKey = msg.pageKey ? normalizePageKey(msg.pageKey) : sender.tab?.url ? normalizePageKey(sender.tab.url) : undefined;
        clearTabDraft(tabId, pageKey);
      }
      sendResponse({ ok: true });
    });
    return true;
  }
  if (msg.type === "ANNOTATION_SEND") {
    void ready
      .then(() => annotationSends.send(msg.draft.draftId, () => handleAnnotationSend(msg.draft, Boolean(msg.includeScreenshot), sender.tab, msg.pageErrors ?? null)))
      .then((res) => sendResponse(res))
      .catch((err) =>
        sendResponse({
          ok: false,
          status: "error",
          message: err instanceof Error ? err.message : String(err),
        } satisfies AnnotationSendResponse),
      );
    return true;
  }
  if (msg.type === "SHOT_PREF_SET") {
    void ready.then(() => {
      const tabUrl = sender.tab?.url ?? "";
      if (tabUrl && isWorkspaceTab(tabUrl)) {
        setIncludeShotDefault(Boolean(msg.includeScreenshot));
        broadcastState();
      }
      sendResponse({ ok: true });
    });
    return true;
  }
  if (msg.type === "THREADS_REQUEST") {
    void ready.then(() => {
      const tabId = sender.tab?.id;
      const tabUrl = sender.tab?.url ?? "";
      const allowed = Boolean(tabUrl && isWorkspaceTab(tabUrl));
      const pageKey = allowed ? normalizePageKey(tabUrl) : "";
      const matched = allowed ? activeThreadsForPage(threads, tabUrl) : [];
      const targetSessionLabel = allowed ? targetSessionLabelForTab(tabId, tabUrl) : null;
      const draft = allowed ? restorableDraft(getAnnotationDraft(annotationDrafts, tabId, pageKey), annotationSends.withheld) : null;
      if (draft && typeof tabId === "number" && activeTab?.tabId === tabId && pickerTabId !== tabId) {
        pickerTabId = tabId;
        broadcastState();
      }
      sendResponse({
        ok: true,
        threads: matched,
        pageKey,
        targetSessionLabel,
        workspace: allowed ? workspaceForUrl(tabUrl) : null,
        includeScreenshot: draft ? draft.includeScreenshot : includeShotDefault,
        pickerActive: Boolean(allowed && typeof tabId === "number" && (pickerTabId === tabId || draft)),
        draft,
      });
    });
    return true;
  }
  if (msg.type === "THREAD_RESOLVE") {
    void ready.then(async () => {
      const tabUrl = sender.tab?.url ?? "";
      if (tabUrl && isWorkspaceTab(tabUrl) && typeof msg.threadId === "string" && msg.threadId.trim()) {
        if (connection !== "connected" || !ws || ws.readyState !== WebSocket.OPEN) {
          await waitForWsConnected();
        }
        sendWs({ type: "thread.resolve", requestId: `res-${Date.now()}`, threadId: msg.threadId.trim() });
      }
      sendResponse({ ok: true });
    });
    return true;
  }
  if (msg.type === "THREAD_OPEN_PANEL") {
    // Keep synchronous so chrome.sidePanel.open preserves the user click gesture.
    const tabUrl = sender.tab?.url ?? "";
    if (tabUrl && isWorkspaceTab(tabUrl) && typeof msg.threadId === "string" && msg.threadId.trim()) {
      const threadId = msg.threadId.trim();
      const tabId = sender.tab?.id;
      if (typeof tabId === "number") {
        runPanelOps(openPanelOps(sidePanelMode, tabId));
        postToTabPanels(tabId, { type: "THREAD_FOCUS_PANEL", threadId });
      }
    }
    sendResponse({ ok: true });
    return false;
  }
  if (msg.type === "OPEN_WORKSPACE_TAB") {
    const req = workspaceTabRequest(sender.tab?.url, msg);
    const senderTab = sender.tab;
    if (!req || typeof senderTab?.id !== "number") {
      sendResponse({ ok: false });
      return false;
    }
    // Synchronous, before any await: sidePanel.open needs this click's gesture, which ends with this turn.
    const known = existingWorkspaceTab([...openTabsById.values()], req.url, workspaces, senderTab.windowId ?? null);
    openPanelForWorkspaceTab(senderTab.id, known?.tabId ?? null);
    void ready.then(() => focusOrOpenWorkspaceTab(req, senderTab.windowId ?? null));
    sendResponse({ ok: true });
    return false;
  }
  if (msg.type === "OPEN_TICKET") {
    void ready.then(() => {
      const tabUrl = sender.tab?.url ?? "";
      const slug = typeof msg.ticketSlug === "string" ? msg.ticketSlug.trim() : "";
      if (tabUrl && isWorkspaceTab(tabUrl) && slug && SAFE_TICKET_SLUG.test(slug)) {
        const url = `${hubBaseUrl()}/t/${encodeURIComponent(slug)}`;
        void chrome.tabs.create({ url, active: true }).catch(() => {});
      }
      sendResponse({ ok: true });
    });
    return true;
  }
  return false;
});

// ── Side Panel port communication ───────────────────────────────────────────

/** The state one panel renders: `tab` is the tab that panel shows (see `panelTab`). */
function snapshotState(tab: ChromeTab | null): ExtensionStateSnapshot {
  const updateAvailable = Boolean(serverBuildId && CLIENT_BUILD_ID !== "dev" && serverBuildId !== CLIENT_BUILD_ID);
  return {
    connection,
    connectionError,
    settings,
    clientVersion: CLIENT_VERSION,
    clientBuildId: CLIENT_BUILD_ID,
    serverExtensionVersion,
    serverBuildId,
    updateAvailable,
    activeTab: tab,
    activeTabAllowed: Boolean(tab && isWorkspaceTab(tab.url)),
    pickerActive: Boolean(tab && pickerTabId === tab.tabId),
    selectedSessionKey,
    includeScreenshot: includeShotDefault,
    sessions,
    projects,
    tabs: allowedTabs,
    bindings,
    threads,
    tickets,
    tasks,
    workspaces,
    activeWorkspace: tab ? workspaceForUrl(tab.url) : null,
    previewDomains,
    preferredSessions,
    tabSessions,
    terminalBackend,
    sea,
    waitingNotificationsEnabled: waitingAlertsEnabled,
    activeTabAgentAccess: tab ? agentAccessState(agentPolicy, tab.tabId, tab.url) : null,
    sidePanelMode,
  };
}

/** A tab's own panel only shows its tab; the window-wide panel shows whichever tab is active. */
function panelShowsTab(panelTabId: number | null, tabId: number): boolean {
  return panelTabId === null || panelTabId === tabId;
}

function postToPanel(port: chrome.runtime.Port, msg: BgToPanelMessage): void {
  try {
    port.postMessage(msg);
  } catch {
    panelPorts.delete(port);
  }
}

function broadcastPanel(msg: BgToPanelMessage): void {
  for (const port of [...panelPorts.keys()]) postToPanel(port, msg);
}

/** The connected panels showing `tabId`: its own, or the window-wide one. */
function panelsShowingTab(tabId: number): chrome.runtime.Port[] {
  return [...panelPorts].filter(([, panelTabId]) => panelShowsTab(panelTabId, tabId)).map(([port]) => port);
}

/** Tell the panels showing `tabId`, or the next one to open there when none is. */
function postToTabPanels(tabId: number, msg: BgToPanelMessage): void {
  const showing = panelsShowingTab(tabId);
  if (showing.length > 0) {
    for (const port of showing) postToPanel(port, msg);
    return;
  }
  pendingPanelMessages = [...pendingPanelMessages.filter((p) => p.tabId !== tabId || p.msg.type !== msg.type), { tabId, msg }];
}

function panelState(panelTabId: number | null): ExtensionStateSnapshot {
  return snapshotState(panelTab(panelTabId, activeTab, openTabsById));
}

/** Publishes the state everywhere it shows: each Side Panel, and the toolbar badge and alerts for when none is open. */
function broadcastState(): void {
  if (!storageLoaded) return;
  for (const [port, panelTabId] of [...panelPorts]) postToPanel(port, { type: "STATE_SNAPSHOT", state: panelState(panelTabId) });
  syncAttention();
}

// ── Toolbar badge & desktop alerts (notifications.ts) ───────────────────────

function syncAttention(): void {
  const input = { connection, sessions, sea, threads };
  const badge = badgeState(input);
  if (!sameBadge(shownBadge, badge)) {
    shownBadge = badge;
    applyBadge(badge);
  }
  // A dropped bridge forgets who was waiting, so the first state after reconnecting seeds silently.
  if (connection !== "connected") {
    alertTracker = UNSEEDED_TRACKER;
    return;
  }
  const { tracker, alerts } = trackAlerts(alertTracker, waitingSessions(input), {
    enabled: waitingAlertsEnabled,
    now: Date.now(),
  });
  alertTracker = tracker;
  const index = alerts.length > 0 ? sessionTabIndex(syncedTabs()) : null;
  for (const s of alerts) {
    const boundTabId = index?.bySession.get(s.key)?.[0]?.tabId;
    void showAlert(alertId(s.key), alertContent(s), {
      sessionKey: s.key,
      hubUrl: hubBaseUrl(),
      ...(boundTabId !== undefined ? { boundTabId } : {}),
      ...(s.ticketSlug ? { ticketSlug: s.ticketSlug } : {}),
    }).catch(() => {});
  }
}

function applyBadge(badge: BadgeState): void {
  const action = chrome.action;
  void action?.setBadgeText?.({ text: badge.text }).catch(() => {});
  void action?.setTitle?.({ title: badge.title }).catch(() => {});
  if (!badge.color) return;
  void action?.setBadgeBackgroundColor?.({ color: badge.color }).catch(() => {});
  void action?.setBadgeTextColor?.({ color: BADGE_TEXT_COLOR }).catch(() => {});
}

async function showAlert(id: string, content: { title: string; message: string }, target: AlertTarget): Promise<void> {
  if (!chrome.notifications) throw new Error("Chrome notifications are unavailable in this browser.");
  setAlertTargets(rememberAlertTarget(alertTargets, id, target));
  await chrome.notifications.create(id, { type: "basic", iconUrl: "icons/icon.png", ...content });
}

async function sendTestAlert(): Promise<void> {
  try {
    await showAlert(
      alertId("test"),
      { title: "devhq desktop alerts are on", message: "An agent waiting on you will show up like this. Click to open the Deck." },
      { sessionKey: "", hubUrl: hubBaseUrl() },
    );
    broadcastPanel({ type: "TOAST", tone: "info", message: "Test alert sent. Nothing showed? Check your OS notification settings for Chrome." });
  } catch (err) {
    broadcastPanel({ type: "TOAST", tone: "error", message: `Couldn't show a desktop alert: ${err instanceof Error ? err.message : String(err)}` });
  }
}

async function jumpToAlert(id: string): Promise<void> {
  void chrome.notifications?.clear(id).catch(() => {});
  const target = alertTargets[id];
  if (!target) return;
  const { [id]: _, ...rest } = alertTargets;
  setAlertTargets(rest);
  // Every open tab, not just local ones: he may have bound this chat to any site's tab.
  const openTabs = (await chrome.tabs.query({})).map(toChromeTab).filter((t): t is ChromeTab => t !== null);
  const plan = planJump(target, sessionTabIndex(openTabs), openTabs);
  if (plan.kind === "open") {
    const tab = await chrome.tabs.create({ url: plan.url, active: true });
    if (typeof tab.windowId === "number") await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    return;
  }
  await chrome.windows.update(plan.windowId, { focused: true }).catch(() => {});
  await chrome.tabs.update(plan.tabId, { active: true }).catch(() => {});
  // Chrome may not count an alert click as the user gesture `sidePanel.open` needs; the tab is focused either way.
  if (plan.openPanel) runPanelOps(openPanelOps(sidePanelMode, plan.tabId));
}

chrome.notifications?.onClicked.addListener((id) => {
  if (!id.startsWith(ALERT_ID_PREFIX)) return;
  void ready.then(() => jumpToAlert(id)).catch(() => {});
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "devhq-sidepanel") return;
  // A tab's own panel is opened at `sidepanel.html?tabId=<id>` (see `openPanelOps`).
  const panelTabId = panelTabIdFromUrl(port.sender?.url);
  panelPorts.set(port, panelTabId);
  let disconnected = false;

  // Attach port listeners synchronously so early messages (e.g. STATE_GET) are never dropped before `ready` resolves.
  port.onMessage.addListener((msg: PanelToBgMessage) => {
    if (msg.type === "SIDE_PANEL_MODE_SET") {
      // Synchronous, not behind `ready`: opening the current tab's own panel needs this click's gesture.
      setSidePanelMode(normalizeSidePanelMode(msg.mode), typeof msg.tabId === "number" ? msg.tabId : null);
      return;
    }
    void ready.then(() => {
      if (disconnected) return;
      handlePanelMessage(msg);
    });
  });

  port.onDisconnect.addListener(() => {
    disconnected = true;
    panelPorts.delete(port);
  });

  void ready.then(() => {
    if (disconnected || !panelPorts.has(port)) return;
    if (settings.token && connection === "disconnected" && !ws && !reconnectTimer) {
      connectWs();
    }
    postToPanel(port, { type: "STATE_SNAPSHOT", state: panelState(panelTabId) });
    const forThisPanel = pendingPanelMessages.filter((p) => panelShowsTab(panelTabId, p.tabId));
    pendingPanelMessages = pendingPanelMessages.filter((p) => !forThisPanel.includes(p));
    for (const p of forThisPanel) postToPanel(port, p.msg);
  });
});

function handlePanelMessage(msg: PanelToBgMessage): void {
  switch (msg.type) {
    case "STATE_GET":
      if (settings.token && connection === "disconnected" && !ws && !reconnectTimer) {
        connectWs();
      }
      void refreshTabs();
      return;
    case "BACKEND_REFRESH":
      sendWs({ type: "backend.refresh" });
      return;
    case "BACKEND_DAEMON": {
      pendingBackendActions.set(msg.requestId, { action: "daemon", localTabId: activeTab?.tabId });
      if (!sendWs({ type: "backend.daemon", requestId: msg.requestId, action: msg.action })) {
        pendingBackendActions.delete(msg.requestId);
        broadcastPanel({
          type: "BACKEND_ACTION_RESULT",
          requestId: msg.requestId,
          action: "daemon",
          ok: false,
          error: `Not connected to devhq serve on ${settings.host}:${settings.port}.`,
        });
      }
      return;
    }
    case "BACKEND_MACHINE_ADD": {
      pendingBackendActions.set(msg.requestId, { action: "machine.add", localTabId: activeTab?.tabId });
      if (
        !sendWs({
          type: "backend.machine.add",
          requestId: msg.requestId,
          target: msg.target,
          ...(msg.name ? { name: msg.name } : {}),
          ...(msg.interactive ? { interactive: true } : {}),
        })
      ) {
        pendingBackendActions.delete(msg.requestId);
        broadcastPanel({
          type: "BACKEND_ACTION_RESULT",
          requestId: msg.requestId,
          action: "machine.add",
          ok: false,
          error: `Not connected to devhq serve on ${settings.host}:${settings.port}.`,
        });
      }
      return;
    }
    case "BACKEND_MACHINE_LOGIN": {
      pendingBackendActions.set(msg.requestId, { action: "machine.login", localTabId: activeTab?.tabId });
      if (!sendWs({ type: "backend.machine.login", requestId: msg.requestId, name: msg.name })) {
        pendingBackendActions.delete(msg.requestId);
        broadcastPanel({
          type: "BACKEND_ACTION_RESULT",
          requestId: msg.requestId,
          action: "machine.login",
          ok: false,
          error: `Not connected to devhq serve on ${settings.host}:${settings.port}.`,
        });
      }
      return;
    }
    case "BACKEND_MACHINE_UPDATE": {
      pendingBackendActions.set(msg.requestId, { action: "machine.update", localTabId: activeTab?.tabId });
      if (!sendWs({ type: "backend.machine.update", requestId: msg.requestId, name: msg.name })) {
        pendingBackendActions.delete(msg.requestId);
        broadcastPanel({
          type: "BACKEND_ACTION_RESULT",
          requestId: msg.requestId,
          action: "machine.update",
          ok: false,
          error: `Not connected to devhq serve on ${settings.host}:${settings.port}.`,
        });
      }
      return;
    }
    case "BACKEND_MACHINE_RENAME": {
      pendingBackendActions.set(msg.requestId, { action: "machine.rename", localTabId: activeTab?.tabId });
      if (
        !sendWs({
          type: "backend.machine.rename",
          requestId: msg.requestId,
          name: msg.name,
          nextName: msg.nextName,
        })
      ) {
        pendingBackendActions.delete(msg.requestId);
        broadcastPanel({
          type: "BACKEND_ACTION_RESULT",
          requestId: msg.requestId,
          action: "machine.rename",
          ok: false,
          error: `Not connected to devhq serve on ${settings.host}:${settings.port}.`,
        });
      }
      return;
    }
    case "BACKEND_MACHINE_REMOVE": {
      pendingBackendActions.set(msg.requestId, { action: "machine.remove", localTabId: activeTab?.tabId });
      if (!sendWs({ type: "backend.machine.remove", requestId: msg.requestId, name: msg.name })) {
        pendingBackendActions.delete(msg.requestId);
        broadcastPanel({
          type: "BACKEND_ACTION_RESULT",
          requestId: msg.requestId,
          action: "machine.remove",
          ok: false,
          error: `Not connected to devhq serve on ${settings.host}:${settings.port}.`,
        });
      }
      return;
    }
    case "TERMINAL_LAUNCH": {
      const allowServerBind = Boolean(msg.url && isWorkspaceTab(msg.url) && typeof msg.tabId === "number");
      pendingTerminalLaunches.set(msg.requestId, {
        tabId: allowServerBind ? msg.tabId : undefined,
        localTabId: activeTab?.tabId,
        url: allowServerBind ? msg.url : undefined,
        title: allowServerBind ? msg.title : undefined,
      });
      if (
        !sendWs({
          type: "terminal.launch",
          requestId: msg.requestId,
          machine: msg.machine,
          mode: msg.mode,
          ...(msg.cwd ? { cwd: msg.cwd } : {}),
          ...(msg.harness ? { harness: msg.harness } : {}),
          ...(msg.name ? { name: msg.name } : {}),
          ...(allowServerBind ? { tabId: msg.tabId, url: msg.url, title: msg.title } : {}),
        })
      ) {
        pendingTerminalLaunches.delete(msg.requestId);
        broadcastPanel({
          type: "TERMINAL_LAUNCH_RESULT",
          requestId: msg.requestId,
          ok: false,
          error: `Not connected to devhq serve on ${settings.host}:${settings.port}.`,
        });
      }
      return;
    }
    case "SETTINGS_SAVE":
      settings = {
        host: normalizeHost(msg.settings.host),
        port: normalizePort(msg.settings.port),
        token: msg.settings.token.trim(),
      };
      void chrome.storage.local.set({ [STORAGE_SETTINGS]: settings });
      void registerPageDiagnostics();
      reconnectAttempt = 0;
      connectWs();
      return;
    case "WAITING_ALERTS_SET":
      waitingAlertsEnabled = msg.enabled;
      void chrome.storage.local.set({ [STORAGE_WAITING_ALERTS]: waitingAlertsEnabled }).catch(() => {});
      broadcastState();
      return;
    case "WAITING_ALERTS_TEST":
      void sendTestAlert();
      return;
    case "PICKER_TOGGLE":
      void setPickerMode(msg.active);
      return;
    case "SESSION_SELECT":
      setSelectedSessionKey(msg.sessionKey);
      broadcastState();
      return;
    case "SESSION_BIND":
      setSelectedSessionKey(msg.sessionKey);
      setTabSession(msg.tabId, msg.sessionKey);
      if (isWorkspaceTab(msg.url)) {
        try {
          const origin = new URL(msg.url).origin;
          preferredSessions = { ...preferredSessions, [origin]: msg.sessionKey };
          void chrome.storage.local.set({ [STORAGE_PREFERRED]: preferredSessions });
        } catch {
          // Ignore malformed URL.
        }
        // Optimistically update local user binding so immediate tab queries stay in sync before server echo.
        bindings = [
          ...bindings.filter((b) => b.tabId !== msg.tabId),
          {
            tabId: msg.tabId,
            sessionKey: msg.sessionKey,
            boundBy: "user",
            boundAt: Date.now(),
            url: msg.url,
            title: msg.title,
          },
        ];
        sendWs({ type: "session.bind", tabId: msg.tabId, sessionKey: msg.sessionKey, url: msg.url, title: msg.title });
        void pushPickerContext();
      }
      broadcastState();
      return;
    case "SESSION_UNBIND": {
      const unboundTab =
        allowedTabs.find((t) => t.tabId === msg.tabId) ??
        (activeTab?.tabId === msg.tabId ? activeTab : null);
      const unboundBinding = bindings.find((b) => b.tabId === msg.tabId);
      const tabUrl = unboundTab?.url ?? unboundBinding?.url ?? "";
      const isWorkspace = Boolean(tabUrl && isWorkspaceTab(tabUrl));
      removeTabSession(msg.tabId);
      if (isWorkspace) {
        try {
          const origin = new URL(tabUrl).origin;
          if (origin in preferredSessions) {
            const nextPrefs = { ...preferredSessions };
            delete nextPrefs[origin];
            preferredSessions = nextPrefs;
            void chrome.storage.local.set({ [STORAGE_PREFERRED]: preferredSessions });
          }
        } catch {
          // Ignore malformed URL.
        }
        bindings = bindings.filter((b) => b.tabId !== msg.tabId);
        sendWs({ type: "session.unbind", tabId: msg.tabId });
        void pushPickerContext();
      } else if (unboundBinding) {
        bindings = bindings.filter((b) => b.tabId !== msg.tabId);
        sendWs({ type: "session.unbind", tabId: msg.tabId });
      }
      setSelectedSessionKey(null);
      broadcastState();
      return;
    }
    case "ORCHESTRATOR_START": {
      const allowServerBind = Boolean(msg.url && isWorkspaceTab(msg.url) && typeof msg.tabId === "number");
      pendingOrchestratorStarts.set(msg.requestId, {
        tabId: allowServerBind ? msg.tabId : undefined,
        localTabId: activeTab?.tabId,
        url: allowServerBind ? msg.url : undefined,
        title: allowServerBind ? msg.title : undefined,
      });
      if (
        !sendWs({
          type: "orchestrator.start",
          requestId: msg.requestId,
          project: msg.project,
          ...(allowServerBind ? { tabId: msg.tabId, url: msg.url, title: msg.title } : {}),
        })
      ) {
        pendingOrchestratorStarts.delete(msg.requestId);
        broadcastPanel({
          type: "ORCHESTRATOR_START_RESULT",
          requestId: msg.requestId,
          ok: false,
          error: `Not connected to devhq serve on ${settings.host}:${settings.port}.`,
        });
      }
      return;
    }
    case "TASK_CHANGE":
    case "PROMPT_READ":
    case "PROMPT_RESPOND":
    case "THREAD_DELIVER":
      void forwardHubRequest(msg);
      return;
    case "THREAD_REPLY":
      void replyToThreadFromPanel(msg);
      return;
    case "SESSION_SET_PROJECT":
      pendingProjectMaps.add(msg.requestId);
      if (!sendWs({ type: "session.setProject", requestId: msg.requestId, target: msg.target, project: msg.project })) {
        pendingProjectMaps.delete(msg.requestId);
        broadcastPanel({
          type: "SESSION_SET_PROJECT_RESULT",
          requestId: msg.requestId,
          ok: false,
          error: `Not connected to devhq serve on ${settings.host}:${settings.port}.`,
        });
      }
      return;
    case "PANEL_ANNOTATION_SEND":
      void handlePanelAnnotationSend(msg).then((response) =>
        broadcastPanel({ type: "PANEL_ANNOTATION_RESULT", requestId: msg.requestId, response }),
      );
      return;
    case "THREAD_LINK":
      if (
        !sendWs({
          type: "thread.link",
          requestId: msg.requestId,
          threadId: msg.threadId,
          ticketSlug: msg.ticketSlug,
        })
      ) {
        broadcastPanel({
          type: "THREAD_MUTATION_RESULT",
          requestId: msg.requestId,
          ok: false,
          error: `Not connected to devhq serve on ${settings.host}:${settings.port}.`,
        });
      }
      return;
    case "THREAD_SPLIT":
      if (
        !sendWs({
          type: "thread.split",
          requestId: msg.requestId,
          threadId: msg.threadId,
          ...(msg.title ? { title: msg.title } : {}),
          ...(msg.project ? { project: msg.project } : {}),
        })
      ) {
        broadcastPanel({
          type: "THREAD_MUTATION_RESULT",
          requestId: msg.requestId,
          ok: false,
          error: `Not connected to devhq serve on ${settings.host}:${settings.port}.`,
        });
      }
      return;
    case "THREAD_RESOLVE":
      if (!sendWs({ type: "thread.resolve", requestId: msg.requestId, threadId: msg.threadId })) {
        broadcastPanel({
          type: "THREAD_MUTATION_RESULT",
          requestId: msg.requestId,
          ok: false,
          error: `Not connected to devhq serve on ${settings.host}:${settings.port}.`,
        });
      }
      return;
    case "THREAD_REOPEN":
      if (!sendWs({ type: "thread.reopen", requestId: msg.requestId, threadId: msg.threadId })) {
        broadcastPanel({
          type: "THREAD_MUTATION_RESULT",
          requestId: msg.requestId,
          ok: false,
          error: `Not connected to devhq serve on ${settings.host}:${settings.port}.`,
        });
      }
      return;
    case "THREAD_DELETE":
      if (!sendWs({ type: "thread.delete", requestId: msg.requestId, threadId: msg.threadId })) {
        broadcastPanel({
          type: "THREAD_MUTATION_RESULT",
          requestId: msg.requestId,
          ok: false,
          error: `Not connected to devhq serve on ${settings.host}:${settings.port}.`,
        });
      }
      return;
    case "THREAD_HIGHLIGHT_PAGE":
      if (activeTab && activeTabAllowed) {
        void sendToContent(activeTab.tabId, { type: "THREAD_FOCUS", threadId: msg.threadId }).catch(() => {});
      }
      return;
    case "THREAD_SELECT_PAGE":
      if (activeTab && activeTabAllowed && tabStatuses.get(activeTab.tabId) !== "loading") {
        if (msg.threadId) {
          void sendToContent(activeTab.tabId, { type: "THREAD_SELECTED", threadId: msg.threadId }).catch(() => {});
        } else {
          void chrome.tabs
            .sendMessage(activeTab.tabId, { type: "THREAD_SELECTED", threadId: null } satisfies BgToContentMessage)
            .catch(() => {});
        }
      }
      return;
    case "THREAD_HOVER_PAGE":
      if (activeTab && activeTabAllowed && tabStatuses.get(activeTab.tabId) !== "loading") {
        void chrome.tabs
          .sendMessage(activeTab.tabId, { type: "THREAD_HOVER", threadId: msg.threadId } satisfies BgToContentMessage)
          .catch(() => {});
      }
      return;
    case "THREAD_OPEN_PAGE":
      if (typeof msg.url === "string" && isWorkspaceTab(msg.url)) {
        if (activeTab) {
          void chrome.tabs.update(activeTab.tabId, { url: msg.url, active: true }).catch(() => {});
        } else {
          void chrome.tabs.create({ url: msg.url, active: true }).catch(() => {});
        }
      }
      return;
    case "AGENT_ACCESS_SET":
      void setAgentAccessFromPanel(msg.tabId, msg.url, msg.allowed);
      return;
    case "GROUP_PROJECT_TABS":
      void groupProjectTabs(msg.requestId);
      return;
  }
}

/**
 * The Sea tab's "Group tabs": one Chrome tab group per (window, project),
 * titled with the project and colored by it, joining a group of that title
 * already in the window instead of making a second one.
 */
/** Which of `tabs` belong to which chat and project, and which are the Deck's, from the bridge's current state. */
function sessionTabIndex(tabs: readonly ChromeTab[]): OpenTabIndex {
  return openTabIndex({ tabs, tabSessions, bindings, workspaces, previewDomains, preferredSessions, sessions, sea, hubOrigin: new URL(hubBaseUrl()).origin });
}

async function groupProjectTabs(requestId: string): Promise<void> {
  const reply = (r: { ok: boolean; groupedTabs?: number; groups?: number; projects?: number; error?: string }) =>
    broadcastPanel({ type: "GROUP_PROJECT_TABS_RESULT", requestId, groupedTabs: 0, groups: 0, projects: 0, ...r });
  try {
    await refreshTabs();
    const index = sessionTabIndex(allowedTabs);
    const plan = tabGroupPlan(index.byProject, await chrome.tabGroups.query({}));
    for (const step of plan) {
      const groupId = await chrome.tabs.group(
        step.groupId !== null ? { tabIds: step.tabIds, groupId: step.groupId } : { tabIds: step.tabIds, createProperties: { windowId: step.windowId } },
      );
      await chrome.tabGroups.update(groupId, { title: step.project, color: step.color });
    }
    reply({
      ok: true,
      groupedTabs: plan.reduce((n, step) => n + step.tabIds.length, 0),
      groups: plan.length,
      projects: new Set(plan.map((step) => step.project)).size,
    });
  } catch (err) {
    reply({ ok: false, error: `Couldn't group tabs: ${err instanceof Error ? err.message : String(err)}` });
  }
}

/**
 * The Side Panel's "Allow agent on this site" switch (or, on a stopped
 * localhost tab, "Allow again"). The panel has already asked Chrome for the
 * one origin's host permission inside the click; this re-checks the live tab
 * still shows that origin and that Chrome granted it before opening the tab.
 */
async function setAgentAccessFromPanel(tabId: number, requestedUrl: string, allowed: boolean): Promise<void> {
  const warn = (message: string) => broadcastPanel({ type: "TOAST", tone: "warn", message });
  let url: string;
  try {
    url = (await chrome.tabs.get(tabId)).url ?? "";
  } catch {
    warn("That tab is closed.");
    return;
  }
  const origin = httpOriginOf(url);
  if (!origin || origin !== httpOriginOf(requestedUrl)) {
    warn("The tab moved to another site. Try again on the page you want the agent on.");
    await refreshTabs();
    return;
  }
  if (agentAccessState(agentPolicy, tabId, url) === "unavailable") {
    warn("Agents can't use this page.");
    return;
  }
  if (allowed && !isLocalOrLanUrl(url)) {
    const granted = await chrome.permissions.contains({ origins: [originPermissionPattern(origin)] }).catch(() => false);
    if (!granted) {
      warn(`Chrome didn't grant access to ${origin}, so the agent stays off.`);
      return;
    }
  }
  setAgentPolicy(setAgentAccess(agentPolicy, tabId, url, allowed));
  if (allowed) {
    agentControl.reopened(tabId);
    // Record from now, so the page's requests are there when the agent first reads them.
    void injectPageDiagnostics(tabId);
  } else {
    await agentControl.release(tabId);
  }
  await refreshTabs();
}
