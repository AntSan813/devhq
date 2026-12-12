/**
 * Internal message contract between the Chrome extension's background service
 * worker, content script overlay, and Side Panel UI.
 */
import type {
  AnnotationThread,
  BackendActionKind,
  BlockedPromptSnapshot,
  BlockedRespondStatus,
  ChromeBinding,
  ChromeProjectSummary,
  ChromeSeaSnapshot,
  ChromeSessionSummary,
  ChromeTab,
  ChromeTaskAction,
  ChromeTaskSummary,
  ChromeTerminalBackendInfo,
  ChromeTicketSummary,
  ChromeWorkspaceEntry,
  ElementRect,
  ElementTarget,
  ViewportInfo,
} from "../../src/core/chrome-protocol";
import type { HarnessId } from "../../src/core/harness-id";
import type { PageErrorDigest } from "../../src/core/chrome-diagnostics";
import type { AgentAccessState } from "./agent-access";
import type { SidePanelMode } from "./sidepanel-mode";

export interface ExtensionSettings {
  host: string;
  port: number;
  token: string;
}

export type ConnectionStatus = "disconnected" | "connecting" | "connected" | "auth_error" | "no_token";

export interface PinDraft {
  /** One per popover draft, kept across restores and retries: the hub files a repeat of it at most once. */
  draftId: string;
  kind: "element" | "group" | "region";
  url: string;
  title: string;
  viewport: ViewportInfo;
  note: string;
  elements: ElementTarget[];
  regionRect: ElementRect;
}

/** In-progress annotation popover draft persisted per `(tabId, pageKey)` in `chrome.storage.session`. */
export interface SavedAnnotationDraft {
  draftId: string;
  pageKey: string;
  kind: "element" | "group" | "region";
  elements: ElementTarget[];
  regionRect: ElementRect;
  note: string;
  includeScreenshot: boolean;
  updatedAt: number;
}

export interface AnnotationSendResponse {
  ok: boolean;
  /** "queued": saved on its threads while the session waits on a prompt, sent only by his explicit Send once it's answered. */
  status: "sent" | "queued" | "no_session" | "blocked" | "gone" | "error";
  threadIds?: string[];
  briefPath?: string | null;
  message?: string;
  screenshotWarning?: string;
}

export interface ExtensionStateSnapshot {
  connection: ConnectionStatus;
  connectionError: string | null;
  settings: ExtensionSettings;
  clientVersion: string;
  clientBuildId: string;
  serverExtensionVersion: string | null;
  serverBuildId: string | null;
  updateAvailable: boolean;
  activeTab: ChromeTab | null;
  activeTabAllowed: boolean;
  pickerActive: boolean;
  selectedSessionKey: string | null;
  includeScreenshot: boolean;
  sessions: ChromeSessionSummary[];
  projects: ChromeProjectSummary[];
  tabs: ChromeTab[];
  bindings: ChromeBinding[];
  threads: AnnotationThread[];
  tickets: ChromeTicketSummary[];
  /** Every task in devhq.db (welcome, then `threads.updated` pushes). */
  tasks: ChromeTaskSummary[];
  /** The live workspaces a tab's URL resolves to (welcome, then `sea.updated` pushes). */
  workspaces: ChromeWorkspaceEntry[];
  /** The workspace `activeTab` is on, by its URL; null on any other tab. */
  activeWorkspace: ChromeWorkspaceEntry | null;
  /** config.yaml's preview_domains (welcome, then `sea.updated`): their subdomains' tabs are workspace tabs too. */
  previewDomains: string[];
  preferredSessions: Record<string, string>;
  /** Per-tab session bindings (`tabId -> sessionKey`) for ANY Chrome tab (persisted locally in session storage). */
  tabSessions: Record<number, string>;
  /** Server-advertised terminal backend metadata, capabilities, daemon status, and machines. */
  terminalBackend: ChromeTerminalBackendInfo | null;
  /** The Deck's sea for the Sea tab (welcome, then `sea.updated` pushes); null until the hub first sends it. */
  sea: ChromeSeaSnapshot | null;
  /** Whether a desktop alert fires when an agent starts waiting on him (opt-in, off by default). */
  waitingNotificationsEnabled: boolean;
  /** Whether agents may read and drive the active tab, and why not; null without an active tab. */
  activeTabAgentAccess: AgentAccessState | null;
  /** One panel per tab, or one shared by the whole window (Settings → Side panel). */
  sidePanelMode: SidePanelMode;
}

/** One element of the Side Panel itself, annotated with the panel's own inspector (panel-annotator.ts). */
export interface PanelAnnotationDraft {
  /** Which panel view the element sits in: "terminal", "threads", "sea" or "settings". */
  view: string;
  note: string;
  element: ElementTarget;
  viewport: ViewportInfo;
}

/** Messages sent from background → content script (via chrome.tabs.sendMessage). */
export type BgToContentMessage =
  | {
      type: "PICKER_SET";
      active: boolean;
      pageKey?: string;
      targetSessionLabel?: string | null;
      /** The workspace the tab is on (where its pins are filed); null on any other tab. */
      workspace?: ChromeWorkspaceEntry | null;
      includeScreenshot?: boolean;
      restoreDraft?: SavedAnnotationDraft | null;
    }
  | { type: "PICKER_CONTEXT"; targetSessionLabel: string | null; workspace: ChromeWorkspaceEntry | null; includeScreenshot: boolean }
  | { type: "THREADS_SYNC"; threads: AnnotationThread[]; pageKey?: string }
  /** The annotation's screenshot is taken (or failed): the page may show its pins again. */
  | { type: "ANNOTATION_CAPTURE_DONE" }
  | { type: "THREAD_FOCUS"; threadId: string }
  | { type: "THREAD_SELECTED"; threadId: string | null }
  | { type: "THREAD_HOVER"; threadId: string | null }
  /** Where the thread's target is on screen now (live element, else its saved document position). */
  | { type: "THREAD_RECT"; thread: AnnotationThread }
  | { type: "TAB_HIGHLIGHT"; label: string };

/** Messages sent from content script → background (via chrome.runtime.sendMessage). */
export type ContentToBgMessage =
  | { type: "PICKER_EXITED" }
  /** `pageErrors`: the page's recent console errors and failed requests, when it had any. */
  | { type: "ANNOTATION_SEND"; draft: PinDraft; includeScreenshot: boolean; pageErrors?: PageErrorDigest | null }
  | { type: "DRAFT_SAVE"; draft: SavedAnnotationDraft }
  | { type: "DRAFT_CLEAR"; pageKey?: string }
  | { type: "SHOT_PREF_SET"; includeScreenshot: boolean }
  | { type: "THREADS_REQUEST" }
  | { type: "THREAD_RESOLVE"; threadId: string }
  | { type: "THREAD_OPEN_PANEL"; threadId: string }
  | { type: "OPEN_TICKET"; ticketSlug: string }
  /** His click on a Ticket page's "Open workspace in Chrome" (`a[data-open-workspace-tab]`): its data attributes, as the page wrote them. */
  | { type: "OPEN_WORKSPACE_TAB"; url: string; workspaceSlug: string; ticketSlug: string; sessionId: string };

/**
 * Side Panel requests the hub answers: the background forwards each over the
 * bridge and posts back its `*_RESULT` with the same `requestId` (or a failure
 * on timeout or a closed socket).
 */
export type PanelHubRequest =
  /** A blocked session's prompt, read from its screen. */
  | { type: "PROMPT_READ"; requestId: string; sessionKey: string }
  /** His answer to it: keys pressed, or text typed; refused as `stale` once the prompt is no longer `expectedMessage`. */
  | {
      type: "PROMPT_RESPOND";
      requestId: string;
      sessionKey: string;
      action: "keys" | "text";
      keys?: string[];
      text?: string;
      expectedMessage?: string | null;
    }
  /** Send one queued thread's saved prompt now: only ever on his explicit click (#48). */
  | { type: "THREAD_DELIVER"; requestId: string; threadId: string }
  /** Add, move or answer a task: written to devhq.db, typed into no terminal (task.create, task.status, task.reply). */
  | { type: "TASK_CHANGE"; requestId: string; change: TaskChange };

export type TaskChange =
  | { op: "create"; ticketSlug: string; title: string; body?: string }
  | { op: "status"; taskId: string; action: ChromeTaskAction }
  | { op: "reply"; taskId: string; body: string };

export type PanelHubResult =
  | { type: "PROMPT_READ_RESULT"; requestId: string; ok: boolean; prompt?: BlockedPromptSnapshot; error?: string }
  | { type: "PROMPT_RESPOND_RESULT"; requestId: string; ok: boolean; status: BlockedRespondStatus; message?: string }
  | {
      type: "THREAD_DELIVER_RESULT";
      requestId: string;
      ok: boolean;
      status: "sent" | "blocked" | "gone" | "error";
      thread?: AnnotationThread;
      message?: string;
    }
  | { type: "TASK_CHANGE_RESULT"; requestId: string; ok: boolean; task?: ChromeTaskSummary; error?: string };

/** The result that answers request `R`. */
export type PanelHubResultFor<R extends PanelHubRequest> = Extract<PanelHubResult, { type: `${R["type"]}_RESULT` }>;

/** Messages sent from Side Panel → background over the runtime port. */
export type PanelToBgMessage =
  | PanelHubRequest
  | { type: "STATE_GET" }
  | { type: "BACKEND_REFRESH" }
  | { type: "BACKEND_DAEMON"; requestId: string; action: "start" | "restart" }
  | { type: "BACKEND_MACHINE_ADD"; requestId: string; target: string; name?: string; interactive?: boolean }
  | { type: "BACKEND_MACHINE_LOGIN"; requestId: string; name: string }
  | { type: "BACKEND_MACHINE_UPDATE"; requestId: string; name: string }
  | { type: "BACKEND_MACHINE_RENAME"; requestId: string; name: string; nextName: string }
  | { type: "BACKEND_MACHINE_REMOVE"; requestId: string; name: string }
  | {
      type: "TERMINAL_LAUNCH";
      requestId: string;
      machine: string | null;
      mode: "shell" | "agent";
      cwd?: string;
      harness?: HarnessId;
      name?: string;
      tabId?: number;
      url?: string;
      title?: string;
    }
  | { type: "SETTINGS_SAVE"; settings: ExtensionSettings }
  | { type: "WAITING_ALERTS_SET"; enabled: boolean }
  /** Show a sample desktop alert now, so he can check the OS lets Chrome notify. */
  | { type: "WAITING_ALERTS_TEST" }
  /** `tabId`: the tab the panel is on, which keeps devhq open when switching to per-tab. */
  | { type: "SIDE_PANEL_MODE_SET"; mode: SidePanelMode; tabId: number | null }
  | { type: "PICKER_TOGGLE"; active?: boolean }
  | { type: "SESSION_SELECT"; sessionKey: string | null }
  | { type: "SESSION_BIND"; tabId: number; sessionKey: string; url: string; title: string }
  | { type: "SESSION_UNBIND"; tabId: number }
  | { type: "ORCHESTRATOR_START"; requestId: string; project: string; tabId?: number; url?: string; title?: string }
  | { type: "THREAD_REPLY"; requestId: string; threadId: string; body: string; sessionId?: string | null }
  | { type: "THREAD_LINK"; requestId: string; threadId: string; ticketSlug: string | null }
  | { type: "THREAD_SPLIT"; requestId: string; threadId: string; title?: string; project?: string }
  | { type: "THREAD_RESOLVE"; requestId: string; threadId: string }
  | { type: "THREAD_REOPEN"; requestId: string; threadId: string }
  | { type: "THREAD_DELETE"; requestId: string; threadId: string }
  | { type: "THREAD_HIGHLIGHT_PAGE"; threadId: string }
  | { type: "THREAD_SELECT_PAGE"; threadId: string | null }
  | { type: "THREAD_HOVER_PAGE"; threadId: string | null }
  | { type: "THREAD_OPEN_PAGE"; url: string }
  /** Map a chat to a project (its terminal's address), or take it off one with `project: null`. */
  | { type: "SESSION_SET_PROJECT"; requestId: string; target: string; project: string | null }
  /** Send an annotation of the Side Panel itself to `sessionKey` as a tracked thread. */
  | { type: "PANEL_ANNOTATION_SEND"; requestId: string; sessionKey: string; draft: PanelAnnotationDraft }
  /** Open or close a tab to agents for the origin at `url` (the background re-checks it against the live tab). */
  | { type: "AGENT_ACCESS_SET"; tabId: number; url: string; allowed: boolean }
  /** Gather the open tabs into one Chrome tab group per (window, project), joining same-named groups. */
  | { type: "GROUP_PROJECT_TABS"; requestId: string };

/** Messages sent from background → Side Panel over the runtime port. */
export type BgToPanelMessage =
  | PanelHubResult
  | { type: "STATE_SNAPSHOT"; state: ExtensionStateSnapshot }
  | {
      type: "BACKEND_ACTION_RESULT";
      requestId: string;
      action: BackendActionKind;
      ok: boolean;
      detail?: string;
      hint?: string;
      needsInteractiveAuth?: boolean;
      authSessionKey?: string | null;
      authSession?: ChromeSessionSummary | null;
      terminalBackend?: ChromeTerminalBackendInfo;
      error?: string;
    }
  | {
      type: "TERMINAL_LAUNCH_RESULT";
      requestId: string;
      ok: boolean;
      session?: ChromeSessionSummary | null;
      error?: string;
    }
  | {
      type: "ORCHESTRATOR_START_RESULT";
      requestId: string;
      ok: boolean;
      created?: boolean;
      session?: ChromeSessionSummary | null;
      error?: string;
    }
  | {
      type: "THREAD_REPLY_RESULT";
      requestId: string;
      status: "sent" | "queued" | "blocked" | "gone" | "error";
      thread?: AnnotationThread | null;
      briefPath?: string | null;
      message?: string;
    }
  | {
      type: "THREAD_MUTATION_RESULT";
      requestId: string;
      ok: boolean;
      thread?: AnnotationThread | null;
      ticket?: ChromeTicketSummary | null;
      deletedId?: string;
      error?: string;
    }
  | { type: "SESSION_SET_PROJECT_RESULT"; requestId: string; ok: boolean; project?: string | null; error?: string }
  | { type: "PANEL_ANNOTATION_RESULT"; requestId: string; response: AnnotationSendResponse }
  | {
      type: "GROUP_PROJECT_TABS_RESULT";
      requestId: string;
      ok: boolean;
      groupedTabs: number;
      /** Chrome groups made or joined: one per (window, project). */
      groups: number;
      projects: number;
      error?: string;
    }
  | { type: "THREAD_FOCUS_PANEL"; threadId: string }
  /** A workspace tab was opened or brought forward from its Ticket page: show its tasks. */
  | { type: "SHOW_TASKS"; ticketSlug: string | null }
  | { type: "TOAST"; tone: "info" | "warn" | "error"; message: string };
