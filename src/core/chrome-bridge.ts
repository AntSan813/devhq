/**
 * In-memory hub bridging `devhq serve` (and `devhq mcp`) with the local Chrome
 * extension over a bidirectional WebSocket.
 *
 * Responsibilities:
 * - Track open localhost tabs synced from the extension (filtering out any
 *   non-localhost URL server-side as defense in depth).
 * - Hold silent `tabId ↔ sessionKey` bindings (no unsolicited prompts fired on
 *   connect; context flows on user Send or agent MCP call).
 * - Subscribe lazily to `hc` events only while an extension is connected,
 *   pushing live session status updates to the Side Panel.
 * - Dispatch user feedback briefs + annotated PNGs to Herdr sessions via
 *   `hc.send()` strictly on explicit Send press (#48): never auto-drains
 *   delayed messages while `working`, and never forces past `blocked`.
 * - Push the live workspaces a tab's URL resolves to (ticket, agent session),
 *   so a pin on a workspace's app is filed as a task of its ticket, and every
 *   task in devhq.db, which the Side Panel adds to and moves without ever
 *   typing into a terminal.
 * - Relay typed RPC requests (`tabs.list`, `tab.snapshot`, `tab.highlight`,
 *   `tab.act`, `tab.diagnostics`) from `devhq mcp` to the extension, letting
 *   agents read and drive localhost/LAN tabs, and other sites only while the
 *   extension reports the user's per-tab grant for that origin.
 */
import { randomBytes } from "crypto";
import { existsSync, watch, type FSWatcher } from "fs";
import { homedir } from "os";
import { HARNESS } from "./agents/harness";
import { PARENT_SESSION_VARS } from "./agents/harness/shared";
import { hcAddress, sanitizeTerminalName, validateMachineName } from "./agents/terminal-hc";
import {
  HOST_AUTH_ROLE,
  isHostAuthTerminal,
  isOrchestratorTerminal,
  orchestratorProjectOf,
  PROJECT_LABEL,
  RUN_LABEL,
  type Terminal,
  type TerminalBackendId,
  type TerminalEvent,
  type TerminalFacts,
  type TerminalRef,
} from "./agents/terminal";
import type { BlockedPromptSnapshot } from "./blocked-prompt";
import { readBlockedPrompt, respondToBlockedTerminal, type BlockedRespondRequest, type BlockedRespondResult } from "./blocked-respond";
import { agentTabAccess, UNTRUSTED_PAGE_DATA_NOTICE, type BrowserAction, type BrowserActionResult } from "./chrome-actions";
import {
  diagnosticsView,
  sanitizePageDiagnostics,
  type ConsoleView,
  type DiagnosticsQuery,
  type NetworkView,
} from "./chrome-diagnostics";
import { readExtensionBuildInfo } from "./chrome-extension-pkg";
import {
  captureAttachments,
  clampSelection,
  feedbackAttachmentFile,
  formatAgentPrompt,
  formatSelectionPrompt,
  formatSelectionThreadBody,
  formatThreadReplyPrompt,
  writeFeedbackArtifacts,
  writeSelectionArtifacts,
  writeSnapshotPng,
  writeThreadReplyArtifacts,
  type ThreadReplyShots,
} from "./chrome-feedback";
import {
  CHROME_PROTOCOL_VERSION,
  isWorkspaceTabUrl,
  matchWorkspaceForUrl,
  normalizePreviewDomains,
  webPageUrl,
  type AnnotationThread,
  type AnnotationThreadAuthor,
  type AnnotationThreadStatus,
  type BackendActionKind,
  type ChromeBinding,
  type ChromeDaemonStatus,
  type ChromeMachineDetail,
  type ChromeProjectSummary,
  type ChromeSeaSnapshot,
  type ChromeSessionSummary,
  type ChromeTab,
  type ChromeTaskAction,
  type ChromeTaskSummary,
  type ChromeTerminalBackendInfo,
  type ChromeTicketSummary,
  type ChromeWorkspaceEntry,
  type DomSnapshot,
  type ExtensionRpcMethod,
  type FeedbackBatch,
  type SelectionSend,
  type ServerMessage,
} from "./chrome-protocol";
import { ChromeThreadStore, type ListThreadsOptions } from "./chrome-threads";
import { readChromeToken, readPinnedChromeOrigin, readPinnedChromeOriginStamp, tokensEqual } from "./chrome-token";
import { chromeWorkspaceEntries } from "./chrome-workspaces";
import { projectNameAt } from "./config";
import { getDb } from "./db";
import { readFacts, type Facts, type TerminalBackends } from "./facts";
import { serviceStates } from "./fleet-read";
import { DEFAULT_HARNESS, HARNESSES, type HarnessId } from "./harness-id";
import { appendEvent } from "./ledger/events";
import { logInfo, logWarn, toErrorPayload } from "./logger";
import { deck, machineName } from "./needs";
import { orchestratorDisplayName, startOrchestrator } from "./orchestrator";
import { devhqDir } from "./paths";
import { listProjects } from "./registry";
import { buildSeaSnapshot, seaThreadCounts } from "./sea-snapshot";
import { mapSessionProject, type ProjectMapping } from "./session-project";
import { holdOf, reachOf, sessionsOf, type Session } from "./sessions";
import {
  addTaskMessage,
  completeTask,
  createTask,
  listTasks,
  reopenTask,
  resolveTask,
  startTask,
  unblockTask,
  type ListTasksOptions,
  type Task,
  type TaskStoreOptions,
} from "./tasks";
import { UNDONE_NEW } from "./ticket-verbs";
import { createTicket, getTicketBySlug, listTickets, type Ticket } from "./tickets";
import type { TranscriptStore } from "./transcripts/cache";
import { loadUserConfig } from "./user-config";
import { listWorkspaces } from "./workspaces";
import { DevhqError } from "../ui";
import type { EventFeed } from "../web/live";
import pkg from "../../package.json";

const RPC_TIMEOUT_MS = 15_000;
const REFRESH_DEBOUNCE_MS = 150;
const BACKEND_INFO_TIMEOUT_MS = 4_000;
const MAX_TICKET_SUMMARIES = 100;
const THREADS_POLL_MS = 2_000;
const MAX_SPLIT_TITLE_CHARS = 96;

function summarizeTicket(t: Ticket): ChromeTicketSummary {
  return {
    slug: t.slug,
    title: t.title,
    status: t.status,
    project: t.project,
  };
}

/** A task as the Side Panel lists it. */
export function summarizeTask(t: Task): ChromeTaskSummary {
  return {
    id: t.id,
    ticketSlug: t.ticketSlug,
    title: t.title,
    source: t.source,
    kind: t.kind,
    status: t.status,
    blockedReason: t.blockedReason,
    position: t.position,
    sessionId: t.sessionId,
    pageUrl: t.pageUrl,
    pageTitle: t.pageTitle,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    resolvedAt: t.resolvedAt,
    messages: t.messages.map(({ taskId, ...m }) => ({ ...m, threadId: taskId })),
  };
}

/** What each task.status action does, as the user (core/tasks.ts). None types into a terminal (#48). */
const TASK_ACTION: Readonly<Record<ChromeTaskAction, (id: string, opts: TaskStoreOptions) => Task>> = {
  start: (id, opts) => startTask(id, {}, opts),
  done: (id, opts) => completeTask(id, { actor: "user" }, opts),
  resolve: resolveTask,
  reopen: reopenTask,
  unblock: unblockTask,
};

function inferSplitTicketTitle(thread: AnnotationThread): string {
  const firstUser = thread.messages.find((m) => m.author === "user") ?? thread.messages[0];
  const raw = firstUser?.body?.replace(/\s+/g, " ").trim() ?? "";
  if (raw) {
    if (raw.length <= MAX_SPLIT_TITLE_CHARS) return raw;
    const cut = raw.slice(0, MAX_SPLIT_TITLE_CHARS - 1);
    const lastSpace = cut.lastIndexOf(" ");
    const clean = lastSpace >= Math.floor(MAX_SPLIT_TITLE_CHARS * 0.6) ? cut.slice(0, lastSpace) : cut;
    return `${clean.trimEnd()}…`;
  }
  if (thread.selector) return `Fix ${thread.selector}`;
  try {
    const u = new URL(thread.pageKey || thread.pageUrl);
    return `Visual feedback on ${u.pathname || "/"}`;
  } catch {
    return "Visual feedback";
  }
}

function urlOriginOf(raw: string | null | undefined): string {
  if (!raw) return "";
  try {
    const u = new URL(raw);
    return u.origin && u.origin !== "null" ? u.origin.toLowerCase() : "";
  } catch {
    return "";
  }
}

export interface ChromeClientHandle {
  id: string;
  extensionId: string | null;
  push(msg: ServerMessage): void;
  close(code?: number, reason?: string): void;
}

export interface RevocableChromeSocket {
  id: string;
  expectedToken: string;
  requestOrigin: string | null;
  originStamp: string | null;
  revoke(reason: string): void;
}

export interface ResolvedBridgeSession {
  summary: ChromeSessionSummary;
  ref: TerminalRef | null;
  backend: TerminalBackendId;
}

/** A session with a reachable live terminal devhq can type into. */
type ControllableSession = ResolvedBridgeSession & { ref: TerminalRef };

interface PendingRpc {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface ChromeBridgeOptions {
  backends: TerminalBackends;
  transcripts: () => TranscriptStore | null;
  feed: EventFeed;
  now?: () => number;
  rpcTimeoutMs?: number;
  /** Default: one on getDb()'s ledger. */
  threadStore?: ChromeThreadStore;
  onThreadsChanged?: () => void;
  /** Default: config.yaml's preview_domains. Normalized either way. */
  previewDomains?: readonly string[];
}

const GENERIC_TERMINAL_TITLES = new Set([
  "agy",
  "antigravity",
  "claude",
  "claude-code",
  "codex",
  "pi",
  "zsh",
  "bash",
  "sh",
  "fish",
  "node",
  "bun",
  "vim",
  "nvim",
]);

function cleanSessionTitle(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw
    .trim()
    .replace(/^(?:[\u2700-\u27bf\u2800-\u28ff●○•·✦✧✳✴✶✷✸✹✺✻✼✽✾✿]+)\s+/, "")
    .trim();
  if (!cleaned) return null;
  if (/^(?:\/|~\/|~\\)/.test(cleaned)) return null;
  if (GENERIC_TERMINAL_TITLES.has(cleaned.toLowerCase())) return null;
  return cleaned;
}

function normalizeNameKey(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function isGenericTabName(tab: string): boolean {
  return /^(?:tab\s*\d+|\d+|main|shell|terminal)$/i.test(tab.trim());
}

function isGenericSpaceName(space: string): boolean {
  return /^(?:~|main|shells?|sessions?|host auth|default)$/i.test(space.trim());
}

/** Resolve a clear human-readable session name and Herdr space/tab location (`labels.where`). */
export function resolveSessionName(s: Session): { name: string | null; where: string | null } {
  const where = s.terminal?.labels.where?.trim() || null;
  if (isOrchestratorTerminal(s.terminal)) {
    const proj = orchestratorProjectOf(s.terminal);
    return { name: proj ? orchestratorDisplayName(proj) : "Orchestrator", where };
  }

  let rawTab: string | null = null;
  if (where) {
    const slash = where.indexOf(" / ");
    rawTab = slash !== -1 ? where.slice(slash + 3).trim() : where;
  }
  const tab = rawTab && !isGenericTabName(rawTab) ? rawTab : null;
  const explicit = s.terminal?.name?.trim() || null;
  const title = cleanSessionTitle(s.terminal?.title) ?? cleanSessionTitle(s.chat?.title);

  if (explicit) {
    if (title) {
      const nTitle = normalizeNameKey(title);
      const nExp = normalizeNameKey(explicit);
      if (nExp && nTitle.includes(nExp)) return { name: title, where };
    }
    return { name: explicit, where };
  }

  if (tab && title) {
    const nTab = normalizeNameKey(tab);
    const nTitle = normalizeNameKey(title);
    if (nTitle === nTab) return { name: tab, where };
    if (nTab && nTitle.includes(nTab)) return { name: title, where };
    return { name: `${tab} — ${title}`, where };
  }

  // Keep ticket slugs out of the session's own name — the Side Panel shows `ticketSlug` as a dedicated badge.
  const ticketFallback = s.ticket?.title?.trim() || null;
  return { name: tab ?? title ?? ticketFallback ?? rawTab ?? null, where };
}

const GENERIC_SHELL_NAMES = new Set(["zsh", "bash", "sh", "fish", "dash", "ksh", "csh", "tcsh"]);

function cleanShellTitle(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw
    .trim()
    .replace(/^(?:[\u2700-\u27bf\u2800-\u28ff●○•·✦✧✳✴✶✷✸✹✺✻✼✽✾✿]+)\s+/, "")
    .trim();
  if (!cleaned) return null;
  if (/^(?:\/|~\/|~\\)/.test(cleaned)) return null;
  if (/^[\w.-]+@[\w.-]+:/.test(cleaned)) return null;
  if (GENERIC_SHELL_NAMES.has(cleaned.toLowerCase())) return null;
  return cleaned;
}

/** Resolve a readable title and space/tab location for a plain shell terminal. */
export function resolvePlainShellName(t: TerminalFacts): { name: string; where: string | null } {
  const where = t.labels.where?.trim() || null;
  let rawSpace: string | null = null;
  let rawTab: string | null = null;
  if (where) {
    const slash = where.indexOf(" / ");
    if (slash !== -1) {
      rawSpace = where.slice(0, slash).trim() || null;
      rawTab = where.slice(slash + 3).trim() || null;
    } else {
      rawTab = where;
    }
  }
  const space = rawSpace && !isGenericSpaceName(rawSpace) ? rawSpace : null;
  const tab = rawTab && !isGenericTabName(rawTab) ? rawTab : null;
  const explicit = t.name?.trim() || null;
  const title = cleanShellTitle(t.title);
  const fg = t.foreground?.name?.trim() || null;

  if (isHostAuthTerminal(t)) {
    return { name: tab ?? explicit ?? title ?? "Host login", where };
  }
  if (explicit) {
    return { name: explicit, where };
  }
  if (tab && title) {
    const nTab = normalizeNameKey(tab);
    const nTitle = normalizeNameKey(title);
    if (nTitle === nTab) return { name: tab, where };
    if (nTab && nTitle.includes(nTab)) return { name: title, where };
    return { name: `${tab} — ${title}`, where };
  }
  if (tab) return { name: tab, where };
  if (title) return { name: title, where };
  if (space) return { name: space, where };
  return { name: fg ?? "shell", where };
}

/** Map an unclaimed live attachable terminal to a Canvas plain-shell summary (never included in Deck's `sessionsOf()`). */
export function summarizePlainShell(
  t: TerminalFacts,
  backendId: TerminalBackendId,
  machineLabel: string,
  backend?: Terminal,
): ChromeSessionSummary {
  const addr = hcAddress(t.ref);
  const canAttach = backend ? Boolean(backend.can.attach && backend.attach) : false;
  const controllable = t.state === "live" && canAttach;
  const terminalAddress = canAttach ? addr : null;
  const { name, where } = resolvePlainShellName(t);
  return {
    key: `${backendId}:${addr}`,
    target: addr,
    backend: backendId,
    kind: "shell",
    isHome: t.ref.machine === null,
    terminalAddress,
    hcAddress: backendId === "hc" ? terminalAddress : null,
    name,
    where,
    role: isHostAuthTerminal(t) ? HOST_AUTH_ROLE : null,
    project: t.labels[PROJECT_LABEL]?.trim() || null,
    harness: "shell",
    machine: machineLabel,
    folder: t.cwd,
    ticketSlug: null,
    ticketTitle: null,
    status: t.status,
    blockedKind: t.blockedKind,
    message: t.message,
    controllable,
    reachable: true,
  };
}

/** Map a devhq Session to the compact summary shown in the Chrome Side Panel. */
export function summarizeSession(
  s: Session,
  machineLabel: string,
  backends?: Partial<Record<TerminalBackendId, Terminal>>,
): ChromeSessionSummary {
  const backendId: TerminalBackendId = s.run?.terminal_backend ?? "hc";
  const backend = backends?.[backendId];
  const hasLiveTerminal = Boolean(s.terminal && s.terminal.state === "live" && s.reach !== "out-of-reach");
  const canAttach = backend ? Boolean(backend.can.attach && backend.attach) : holdOf(s) === "herdr";
  const controllable = hasLiveTerminal && canAttach;
  const terminalAddress = s.terminal && canAttach ? hcAddress(s.terminal.ref) : null;
  const addr = backendId === "hc" ? terminalAddress : null;
  // Prefer the unique terminal address when controllable so two sessions on one ticket never collide on `/chrome/terminal/<target>`.
  const target = terminalAddress ?? (s.run ? String(s.run.id) : s.ticket?.slug ?? s.key);
  const { name, where } = resolveSessionName(s);
  const role = isOrchestratorTerminal(s.terminal) ? "orchestrator" : null;
  const project = orchestratorProjectOf(s.terminal) ?? s.project ?? s.ticket?.project ?? null;
  return {
    key: s.key,
    target,
    backend: backendId,
    kind: "agent",
    isHome: s.machine === null,
    terminalAddress,
    hcAddress: addr,
    name,
    where,
    role,
    project,
    harness: s.harness,
    machine: machineLabel,
    folder: s.folder,
    ticketSlug: s.ticket?.slug ?? null,
    ticketTitle: s.ticket?.title ?? null,
    status: s.terminal?.status ?? "unknown",
    blockedKind: s.terminal?.blockedKind ?? null,
    message: s.terminal?.message ?? null,
    controllable,
    reachable: s.reach === "reachable",
  };
}

/** Match an MCP caller (`runId`, `hcAddress`, or `folder`) to a live session key. */
export function matchCallerSession(
  sessions: readonly ChromeSessionSummary[],
  caller: { sessionKey?: string | null; runId?: number | null; hcTerminalId?: string | null; folder?: string | null },
): ChromeSessionSummary | null {
  if (caller.sessionKey) {
    const exact = sessions.find(
      (s) =>
        s.key === caller.sessionKey ||
        s.target === caller.sessionKey ||
        (s.hcAddress !== null && (s.hcAddress === caller.sessionKey || `hc:${s.hcAddress}` === caller.sessionKey)),
    );
    if (exact) return exact;
  }
  if (caller.runId !== undefined && caller.runId !== null) {
    const byRun = sessions.find((s) => s.key === `run:${caller.runId}`);
    if (byRun) return byRun;
  }
  if (caller.hcTerminalId) {
    const byHc = sessions.find((s) => s.hcAddress === caller.hcTerminalId || s.key === `hc:${caller.hcTerminalId}`);
    if (byHc) return byHc;
  }
  if (caller.folder) {
    const inFolder = sessions.filter((s) => s.folder === caller.folder && s.controllable);
    if (inFolder.length === 1) return inFolder[0];
  }
  return null;
}

/** What his queued comments wait for, said wherever one is queued. */
export const QUEUED_MESSAGE = "Saved & queued — session is waiting on a prompt. Approve it, then click Send.";

export interface FeedbackDispatchResult {
  /** "queued": saved with its threads while the session waits on a prompt, sent later by his explicit Send. */
  status: "sent" | "queued" | "blocked" | "gone" | "error";
  briefPath: string | null;
  threadIds?: string[];
  message?: string;
}

export interface ThreadDeliverResult {
  status: "sent" | "blocked" | "gone" | "error";
  thread?: AnnotationThread;
  message?: string;
}

/** How long a sent `batch.id` answers repeats with its first result instead of filing again. */
export const FEEDBACK_DEDUP_TTL_MS = 60_000;
const FEEDBACK_DEDUP_MAX = 100;

interface FeedbackDispatchRecord {
  result: Promise<FeedbackDispatchResult>;
  /** Null while in flight; set once the batch was sent. Failures are forgotten so a retry can go. */
  sentAt: number | null;
}

export interface ThreadReplyDispatchResult {
  status: "sent" | "queued" | "blocked" | "gone" | "error";
  thread: AnnotationThread | null;
  briefPath: string | null;
  message?: string;
}

export interface BackendActionDispatchResult {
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

export class ChromeBridge {
  private readonly backends: TerminalBackends;
  private readonly transcripts: () => TranscriptStore | null;
  private readonly feed: EventFeed;
  private readonly now: () => number;
  private readonly rpcTimeoutMs: number;
  private readonly threads: ChromeThreadStore;
  private readonly onThreadsChanged: (() => void) | null;
  /** config.yaml's preview_domains, read once like the rest of its file-only settings: tabs on their subdomains are workspace tabs. */
  private readonly previewDomains: string[];

  private readonly clients = new Map<string, ChromeClientHandle>();
  private readonly revocableSockets = new Map<string, RevocableChromeSocket>();
  private readonly tabs = new Map<number, ChromeTab>();
  private readonly bindings = new Map<number, ChromeBinding>();
  private readonly pendingRpcs = new Map<string, PendingRpc>();
  private readonly feedbackDispatches = new Map<string, FeedbackDispatchRecord>();
  /** Queued prompts being sent now, by prompt: a second Send waits for the first instead of sending again. */
  private readonly deliveries = new Map<string, Promise<ThreadDeliverResult>>();

  private stopFeed: (() => void) | null = null;
  private credWatcher: FSWatcher | null = null;
  private threadsPollTimer: ReturnType<typeof setInterval> | null = null;
  private lastThreadsMark: string | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private refreshing = false;
  private refreshAgain = false;
  private stopped = false;

  constructor(opts: ChromeBridgeOptions) {
    this.backends = opts.backends;
    this.transcripts = opts.transcripts;
    this.feed = opts.feed;
    this.now = opts.now ?? Date.now;
    this.rpcTimeoutMs = opts.rpcTimeoutMs ?? RPC_TIMEOUT_MS;
    this.onThreadsChanged = opts.onThreadsChanged ?? null;
    this.threads = opts.threadStore ?? new ChromeThreadStore({ now: this.now });
    this.previewDomains = normalizePreviewDomains(opts.previewDomains ?? loadUserConfig().preview_domains);
  }

  /** Whether at least one authenticated Chrome extension is connected. */
  isConnected(): boolean {
    return this.clients.size > 0;
  }

  /** The facts every live read here starts from: terminals, ledger and transcripts. */
  private readLiveFacts(): Promise<Facts> {
    return readFacts({ terminals: this.backends, transcripts: this.transcripts, now: this.now() });
  }

  /** Read live devhq agent sessions plus unclaimed attachable plain-shell terminals for Canvas (without polluting Deck's `sessionsOf()`). */
  async listResolvedSessions(): Promise<ResolvedBridgeSession[]> {
    return this.resolvedFrom(await this.readLiveFacts());
  }

  private resolvedFrom(facts: Facts): ResolvedBridgeSession[] {
    const agentSessions = sessionsOf(facts);
    const claimed = new Set<string>();
    const resolved: ResolvedBridgeSession[] = agentSessions.map((s) => {
      const backendId: TerminalBackendId = s.run?.terminal_backend ?? "hc";
      const backend = this.backendFor(backendId);
      const canAttach = Boolean(backend?.can.attach && backend.attach);
      if (s.terminal) {
        claimed.add(`${backendId}:${hcAddress(s.terminal.ref)}`);
      }
      return {
        summary: summarizeSession(s, machineName(facts, s.machine), this.backends),
        ref: s.terminal && canAttach ? s.terminal.ref : null,
        backend: backendId,
      };
    });

    for (const listed of facts.terminals) {
      if (listed.facts.state !== "live") continue;
      const backend = this.backendFor(listed.backend);
      if (!backend?.can.attach || !backend.attach) continue;
      if (reachOf(facts, listed.backend, listed.facts.ref.machine) === "out-of-reach") continue;
      // A terminal carrying a live run's label belongs to that run, not a standalone shell.
      const owner = listed.facts.labels[RUN_LABEL];
      if (owner !== undefined && facts.runs.some((r) => r.launch_id === owner && r.ended_at === null)) continue;
      const claimKey = `${listed.backend}:${hcAddress(listed.facts.ref)}`;
      if (claimed.has(claimKey)) continue;
      claimed.add(claimKey);
      resolved.push({
        summary: summarizePlainShell(listed.facts, listed.backend, machineName(facts, listed.facts.ref.machine), backend),
        ref: listed.facts.ref,
        backend: listed.backend,
      });
    }

    return resolved;
  }

  private backendFor(id: TerminalBackendId): Terminal | undefined {
    if (id === "hc") return this.backends.hc;
    if (id === "tmux") return this.backends.tmux;
    return undefined;
  }

  /** Read backend-neutral terminal capabilities, daemon status, and connected machines for Canvas Settings. */
  async readTerminalBackendInfo(): Promise<ChromeTerminalBackendInfo> {
    const primary = this.backends.hc;
    const signal = AbortSignal.timeout(BACKEND_INFO_TIMEOUT_MS);

    const readDaemon = async (): Promise<ChromeDaemonStatus | null> => {
      if (!primary.can.daemonControl || !primary.hostControl?.daemonStatus) return null;
      try {
        return await primary.hostControl.daemonStatus(signal);
      } catch (err) {
        return {
          running: false,
          version: null,
          homeHost: null,
          detail: err instanceof Error ? err.message : String(err),
        };
      }
    };

    const readMachines = async (): Promise<ChromeMachineDetail[]> => {
      if (!primary.can.machines) return [];
      try {
        if (primary.hostControl?.machineDetails) {
          return await primary.hostControl.machineDetails(signal);
        }
        if (primary.machines) {
          return await primary.machines(signal);
        }
      } catch {
        // Leave empty when machine listing is temporarily unreachable.
      }
      return [];
    };

    const [daemon, machines] = await Promise.all([readDaemon(), readMachines()]);
    return {
      id: primary.id,
      label: primary.label,
      version: daemon?.version ?? null,
      capabilities: { ...primary.can },
      daemon,
      machines,
    };
  }

  async listSessions(): Promise<ChromeSessionSummary[]> {
    return (await this.listResolvedSessions()).map((r) => r.summary);
  }

  /** The Deck's sea as the Side Panel's Sea tab reads it (sea-snapshot.ts), from one read of the facts. */
  async seaSnapshot(): Promise<ChromeSeaSnapshot> {
    return this.seaFrom(await this.readLiveFacts());
  }

  private seaFrom(facts: Facts): ChromeSeaSnapshot {
    const d = deck(facts);
    let active: AnnotationThread[] = [];
    try {
      active = this.threads.listThreads({ status: "active" });
    } catch (err) {
      logWarn("chrome", "sea_threads_read_failed", toErrorPayload(err));
    }
    return buildSeaSnapshot({ deck: d, routeThreads: seaThreadCounts(active, facts.tickets, d.sea), projects: this.mappableProjects(), now: facts.now });
  }

  /**
   * The live workspaces a tab's URL is matched to (chrome-workspaces.ts), from
   * one read of the facts: home's, whose services' pid files and devhq.yaml
   * devhq can read. Empty when they can't be read, which matches no tab.
   */
  private workspacesFrom(facts: Facts): ChromeWorkspaceEntry[] {
    try {
      const home = facts.workspaces.filter((w) => w.machine === null && w.present !== false);
      return chromeWorkspaceEntries({
        workspaces: facts.workspaces,
        tickets: facts.tickets,
        sessions: sessionsOf(facts),
        services: serviceStates(home),
        slugs: new Map(listWorkspaces().map((w) => [w.uid, w.slug])),
        previewDomains: this.previewDomains,
      });
    } catch (err) {
      logWarn("chrome", "workspaces_read_failed", toErrorPayload(err));
      return [];
    }
  }

  /** What a chat may be mapped to: the registered projects. */
  private mappableProjects(): string[] {
    try {
      return Object.keys(listProjects()).sort();
    } catch {
      return [];
    }
  }

  /**
   * Map the chat in terminal `target` to `project`, or take it off one with
   * null (session-project.ts, as `devhq map` and the Deck's picker do), then
   * tell the Deck and every Side Panel.
   */
  async setSessionProject(target: string, project: string | null): Promise<ProjectMapping> {
    const mapped = await mapSessionProject(await this.readLiveFacts(), this.backends, target, project, this.mappableProjects());
    logInfo("chrome", "session_project_mapped", { ...mapped });
    this.onThreadsChanged?.();
    this.scheduleSessionBroadcast();
    return mapped;
  }

  /** Registered devhq projects sorted alphabetically for the Canvas Side Panel. */
  listRegisteredProjects(): ChromeProjectSummary[] {
    try {
      const projects = listProjects();
      return Object.entries(projects)
        .map(([name, p]) => ({ name, path: p.repo }))
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return [];
    }
  }

  /** Look up one live ticket summary by slug from the ledger, or null if absent. */
  getTicketSummary(slug: string): ChromeTicketSummary | null {
    const clean = slug.trim();
    if (!clean) return null;
    try {
      const found = getTicketBySlug(clean);
      return found ? summarizeTicket(found) : null;
    } catch {
      return null;
    }
  }

  /**
   * Read live ticket summaries from `devhq.db` for Chrome Canvas: up to ~100
   * most recent non-archived tickets PLUS every ticket a task (a thread is
   * one) is on, so every linked task always has its live title & status.
   */
  listTicketSummaries(referenced?: readonly { ticketSlug: string | null }[]): ChromeTicketSummary[] {
    try {
      const all = listTickets();
      const bySlug = new Map<string, ChromeTicketSummary>();
      const out: ChromeTicketSummary[] = [];
      for (const t of all) {
        if (t.status === "archived") continue;
        if (out.length >= MAX_TICKET_SUMMARIES) break;
        const summary = summarizeTicket(t);
        bySlug.set(summary.slug, summary);
        out.push(summary);
      }
      for (const { ticketSlug } of referenced ?? this.listTaskSummaries()) {
        if (!ticketSlug || bySlug.has(ticketSlug)) continue;
        const ticket = getTicketBySlug(ticketSlug);
        if (ticket) {
          const summary = summarizeTicket(ticket);
          bySlug.set(summary.slug, summary);
          out.push(summary);
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  /** Push fresh live ticket statuses & titles to connected Chrome extensions after a ledger mutation. */
  notifyTicketsChanged(): void {
    if (this.stopped || this.clients.size === 0) return;
    this.broadcastThreads(false);
  }

  /** The session a key, target or terminal address names, in `live` when given (one read of the facts already made), else read now. */
  async resolveSession(keyOrTarget: string, live?: readonly ResolvedBridgeSession[]): Promise<ResolvedBridgeSession | null> {
    const all = live ?? (await this.listResolvedSessions());
    return (
      all.find(
        (r) =>
          r.summary.key === keyOrTarget ||
          r.summary.target === keyOrTarget ||
          (r.summary.terminalAddress !== null && r.summary.terminalAddress === keyOrTarget) ||
          (r.summary.hcAddress !== null && r.summary.hcAddress === keyOrTarget),
      ) ?? null
    );
  }

  async attachClient(client: ChromeClientHandle): Promise<void> {
    if (this.stopped) {
      client.close(1001, "server stopping");
      return;
    }
    this.clients.set(client.id, client);
    this.ensureFeed();
    this.ensureThreadsWatcher();
    const [live, terminalBackend] = await Promise.all([
      this.readLiveFacts()
        .then((facts) => ({ sessions: this.resolvedFrom(facts).map((r) => r.summary), sea: this.seaFrom(facts), workspaces: this.workspacesFrom(facts) }))
        .catch((err) => {
          logWarn("chrome", "sessions_read_failed", toErrorPayload(err));
          return { sessions: [] as ChromeSessionSummary[], sea: undefined, workspaces: [] as ChromeWorkspaceEntry[] };
        }),
      this.readTerminalBackendInfo().catch((err) => {
        logWarn("chrome", "backend_info_read_failed", toErrorPayload(err));
        return undefined;
      }),
    ]);
    const extInfo = readExtensionBuildInfo();
    const threads = this.threads.listThreads({ includeResolved: true });
    const tasks = this.listTaskSummaries();
    const tickets = this.listTicketSummaries(tasks);
    this.lastThreadsMark = this.readThreadsMark();
    client.push({
      type: "welcome",
      protocolVersion: CHROME_PROTOCOL_VERSION,
      serverVersion: pkg.version,
      extensionBuildId: extInfo?.buildId ?? null,
      extensionVersion: extInfo?.versionName ?? null,
      ...(terminalBackend ? { terminalBackend } : {}),
      sessions: live.sessions,
      ...(live.sea ? { sea: live.sea } : {}),
      projects: this.listRegisteredProjects(),
      bindings: this.listBindings(),
      threads,
      tickets,
      tasks,
      workspaces: live.workspaces,
      previewDomains: this.previewDomains,
    });
    logInfo("chrome", "extension_connected", { clientId: client.id, extensionId: client.extensionId });
  }

  detachClient(clientId: string): void {
    if (!this.clients.delete(clientId)) return;
    logInfo("chrome", "extension_disconnected", { clientId, remaining: this.clients.size });
    if (this.clients.size === 0) {
      this.stopFeed?.();
      this.stopFeed = null;
      this.stopThreadsWatcher();
      this.tabs.clear();
      this.rejectAllPendingRpcs("Chrome extension disconnected.");
    }
  }

  /**
   * Register any authenticated `/chrome/*` WebSocket (`/chrome/ws` or
   * `/chrome/terminal/*`) so rotating `~/.devhq/chrome-token` or changing
   * `~/.devhq/chrome-origin` closes it immediately.
   */
  registerChromeSocket(handle: RevocableChromeSocket): () => void {
    if (this.stopped) {
      handle.revoke("server stopping");
      return () => {};
    }
    this.revocableSockets.set(handle.id, handle);
    this.ensureCredentialWatcher();
    return () => {
      this.revocableSockets.delete(handle.id);
      if (this.revocableSockets.size === 0) this.stopCredentialWatcher();
    };
  }

  /** Re-check every live Chrome socket against disk credentials and close any whose token or origin pin changed. */
  checkSocketCredentials(): void {
    if (this.revocableSockets.size === 0) return;
    try {
      const currentToken = readChromeToken();
      const currentPinned = readPinnedChromeOrigin();
      const currentStamp = readPinnedChromeOriginStamp();
      for (const sock of [...this.revocableSockets.values()]) {
        const tokenOk = currentToken !== null && tokensEqual(sock.expectedToken, currentToken);
        const originOk =
          !sock.requestOrigin ||
          (currentPinned !== null &&
            currentPinned.toLowerCase() === sock.requestOrigin.toLowerCase() &&
            (sock.originStamp === null || currentStamp === sock.originStamp));
        if (!tokenOk || !originOk) {
          this.revocableSockets.delete(sock.id);
          try {
            sock.revoke(!tokenOk ? "token rotated" : "origin not pinned");
          } catch (err) {
            logWarn("chrome", "socket_revoke_error", toErrorPayload(err));
          }
        }
      }
      if (this.revocableSockets.size === 0) this.stopCredentialWatcher();
    } catch (err) {
      logWarn("chrome", "credential_check_error", toErrorPayload(err));
    }
  }

  private ensureCredentialWatcher(): void {
    if (this.credWatcher || this.stopped) return;
    const dir = devhqDir();
    if (!existsSync(dir)) return;
    try {
      this.credWatcher = watch(dir, (_event, filename) => {
        try {
          if (!filename || filename === "chrome-token" || filename === "chrome-origin") {
            this.checkSocketCredentials();
          }
        } catch (err) {
          logWarn("chrome", "credential_watch_error", toErrorPayload(err));
        }
      });
      this.credWatcher.on?.("error", (err) => {
        logWarn("chrome", "credential_watcher_error", toErrorPayload(err));
        this.stopCredentialWatcher();
      });
      this.credWatcher.unref?.();
    } catch {
      // Fall back to synchronous per-frame checks when fs.watch is unavailable.
      this.credWatcher = null;
    }
  }

  private stopCredentialWatcher(): void {
    if (!this.credWatcher) return;
    try {
      this.credWatcher.close();
    } catch {
      // Ignore close race.
    }
    this.credWatcher = null;
  }

  /**
   * Sync open tabs reported by the extension: local/LAN and preview-domain
   * tabs, plus public sites only while their `agentGrantOrigin` matches the
   * URL. Drops closed and ungranted tabs and prunes stale bindings. A
   * preview-domain tab is kept for its binding and annotations; agents read
   * and drive it only once granted, as any other site (agentTabAccess).
   */
  syncTabs(incoming: readonly ChromeTab[]): void {
    const nextIds = new Set<number>();
    let bindingsChanged = false;
    for (const tab of incoming) {
      if (!tab || typeof tab !== "object") continue;
      if (!Number.isInteger(tab.tabId) || typeof tab.url !== "string") continue;
      const grantOrigin = typeof tab.agentGrantOrigin === "string" ? tab.agentGrantOrigin : null;
      const access = agentTabAccess(tab.url, grantOrigin);
      if (!access && !isWorkspaceTabUrl(tab.url, this.previewDomains)) continue;
      nextIds.add(tab.tabId);
      this.tabs.set(tab.tabId, {
        tabId: tab.tabId,
        windowId: typeof tab.windowId === "number" && Number.isInteger(tab.windowId) ? tab.windowId : 0,
        url: tab.url,
        title: typeof tab.title === "string" ? tab.title : "",
        active: Boolean(tab.active),
        updatedAt: typeof tab.updatedAt === "number" && Number.isFinite(tab.updatedAt) ? tab.updatedAt : this.now(),
        ...(access === "granted" && grantOrigin ? { agentGrantOrigin: grantOrigin } : {}),
      });
      const existing = this.bindings.get(tab.tabId);
      if (existing && (existing.url !== tab.url || existing.title !== tab.title)) {
        let sameOrigin = false;
        try {
          sameOrigin = new URL(existing.url).origin === new URL(tab.url).origin;
        } catch {
          sameOrigin = false;
        }
        if (sameOrigin) {
          this.bindings.set(tab.tabId, { ...existing, url: tab.url, title: tab.title });
        } else {
          // Navigating a tab to a different project/origin clears the previous project's binding.
          this.bindings.delete(tab.tabId);
        }
        bindingsChanged = true;
      }
    }
    for (const id of [...this.tabs.keys()]) {
      if (!nextIds.has(id)) this.tabs.delete(id);
    }
    for (const id of [...this.bindings.keys()]) {
      if (!nextIds.has(id)) {
        this.bindings.delete(id);
        bindingsChanged = true;
      }
    }
    if (bindingsChanged) this.broadcastBindings();
  }

  /**
   * Silently bind `tabId` to `sessionKey`. Never fires an unsolicited prompt
   * into the agent; context flows when the user sends feedback or when the
   * agent calls a `devhq mcp` browser tool.
   */
  async bindTab(
    tabId: number,
    sessionKey: string,
    boundBy: "user" | "agent",
    meta?: { url?: string; title?: string },
  ): Promise<ChromeBinding> {
    if (!Number.isInteger(tabId) || tabId < 0) {
      throw new DevhqError("tab_id must be a non-negative integer.", "USAGE");
    }
    const tab = this.tabs.get(tabId);
    const url = meta?.url ?? tab?.url ?? "";
    const title = meta?.title ?? tab?.title ?? "";
    if (!isWorkspaceTabUrl(url, this.previewDomains)) {
      throw new DevhqError(
        url
          ? `Refusing to bind non-local URL (${url}): devhq Chrome bridge works on localhost, the private LAN, and config.yaml's preview_domains only.`
          : `Chrome tab #${tabId} isn't an open localhost, private-LAN or preview-domain tab.`,
        "NON_LOCALHOST",
      );
    }
    const resolved = await this.resolveSession(sessionKey);
    if (!resolved) {
      throw new DevhqError(`No live session matches "${sessionKey}".`, "SESSION_NOT_FOUND");
    }
    const existing = this.bindings.get(tabId);
    if (boundBy === "agent" && existing && existing.boundBy === "user") {
      if (existing.sessionKey !== resolved.summary.key) {
        throw new DevhqError(
          `Tab #${tabId} is already bound by the user to ${existing.sessionKey}; unbind it in the Side Panel first.`,
          "TAB_BOUND_BY_USER",
        );
      }
      // Same session already user-bound: preserve `boundBy: "user"` so a second agent call can't downgrade and take over.
      return existing;
    }
    const binding: ChromeBinding = {
      tabId,
      sessionKey: resolved.summary.key,
      boundBy,
      boundAt: this.now(),
      url,
      title,
    };
    this.bindings.set(tabId, binding);
    this.broadcastBindings();
    if (boundBy === "agent" && this.isConnected()) {
      const label = resolved.summary.ticketSlug
        ? `${resolved.summary.harness} · ${resolved.summary.ticketSlug}`
        : `${resolved.summary.harness} · ${resolved.summary.target}`;
      // Best-effort badge flash on the tab so the user sees which agent attached.
      void this.requestExtension("tab.highlight", { tabId, label, sessionKey: resolved.summary.key }).catch(() => {});
    }
    return binding;
  }

  unbindTab(tabId: number): boolean {
    const removed = this.bindings.delete(tabId);
    if (removed) this.broadcastBindings();
    return removed;
  }

  listTabs(): ChromeTab[] {
    return [...this.tabs.values()].sort((a, b) => Number(b.active) - Number(a.active) || a.tabId - b.tabId);
  }

  listBindings(): ChromeBinding[] {
    return [...this.bindings.values()].sort((a, b) => b.boundAt - a.boundAt);
  }

  async readSessionScreen(sessionKey: string, lines = 120): Promise<{ text: string; complete: boolean }> {
    const resolved = await this.resolveSession(sessionKey);
    if (!resolved) throw new DevhqError(`No live session matches "${sessionKey}".`, "SESSION_NOT_FOUND");
    const backend = this.backendFor(resolved.backend);
    if (!resolved.ref || !resolved.summary.controllable || !backend) {
      throw new DevhqError("This session has no reachable live terminal to read.", "NOT_CONTROLLABLE");
    }
    const clamped = Math.max(10, Math.min(2_000, Math.floor(lines)));
    return backend.read(resolved.ref, { lines: clamped });
  }

  /**
   * Start (or reuse) a project's live orchestrator, refresh
   * live sessions across connected extensions, and bind `tabId` (when given on
   * an allowed local/LAN URL) as `boundBy: "user"` so the Side Panel can
   * attach immediately.
   */
  async startProjectOrchestrator(input: {
    project: string;
    tabId?: number;
    url?: string;
    title?: string;
  }): Promise<{ created: boolean; session: ChromeSessionSummary }> {
    const started = await startOrchestrator({
      project: input.project,
      backends: this.backends,
    });
    const resolvedList = await this.listResolvedSessions();
    const sessions = resolvedList.map((r) => r.summary);
    this.broadcast({ type: "sessions.updated", sessions, projects: this.listRegisteredProjects() });
    this.onThreadsChanged?.();

    const matched =
      resolvedList.find(
        (r) =>
          r.summary.hcAddress === started.terminal ||
          r.summary.key === `hc:${started.terminal}` ||
          (r.summary.role === "orchestrator" && r.summary.project === started.project),
      )?.summary ?? null;
    if (!matched) {
      throw new DevhqError(
        `Started ${started.name} (${started.terminal}), but it is not yet visible in Herdr's live sessions.`,
        "SESSION_NOT_FOUND",
      );
    }

    if (typeof input.tabId === "number" && Number.isInteger(input.tabId) && input.tabId >= 0) {
      const tab = this.tabs.get(input.tabId);
      const url = input.url ?? tab?.url ?? "";
      if (isWorkspaceTabUrl(url, this.previewDomains)) {
        await this.bindTab(input.tabId, matched.key, "user", {
          url,
          title: input.title ?? tab?.title ?? "",
        });
      }
    }

    logInfo("chrome", "orchestrator_started", {
      project: started.project,
      terminal: started.terminal,
      created: started.created,
      tabId: input.tabId ?? null,
    });
    return { created: started.created, session: matched };
  }

  /**
   * Launch a fresh plain shell or coding agent on Home (`machine: null`) or a
   * connected remote machine via the active attachable backend, refresh live
   * sessions, and optionally bind the active local/LAN tab.
   */
  async launchTerminal(input: {
    machine: string | null;
    mode: "shell" | "agent";
    cwd?: string;
    harness?: HarnessId;
    name?: string;
    tabId?: number;
    url?: string;
    title?: string;
  }): Promise<{ session: ChromeSessionSummary }> {
    const primary = this.backends.hc;
    if (!primary.can.attach || !primary.attach) {
      throw new DevhqError(`${primary.label} does not support interactive live terminal launch.`, "UNSUPPORTED");
    }
    const cleanMachine = input.machine?.trim() ? validateMachineName(input.machine) : null;
    if (cleanMachine !== null && !primary.can.machines) {
      throw new DevhqError(`${primary.label} does not support launching terminals on remote machines.`, "TERMINAL_NO_MACHINES");
    }
    const cleanCwd = input.cwd?.trim() || undefined;
    const cleanName = input.name?.trim() ? sanitizeTerminalName(input.name) : undefined;

    let ref: TerminalRef;
    if (input.mode === "shell") {
      const whereLabel = cleanMachine
        ? `${cleanMachine} / ${cleanName ?? "Shell"}`
        : `Shells / ${cleanName ?? "Shell"}`;
      if (primary.runShell) {
        ref = await primary.runShell({
          machine: cleanMachine,
          cwd: cleanCwd ?? (cleanMachine === null ? homedir() : undefined),
          name: cleanName,
          labels: { where: whereLabel },
        });
      } else if (cleanMachine === null) {
        const shellBin = process.env.SHELL?.trim() || "/bin/sh";
        ref = await primary.run({
          machine: null,
          argv: [shellBin, "-l"],
          cwd: cleanCwd ?? homedir(),
          labels: { where: whereLabel },
          name: cleanName,
        });
      } else {
        throw new DevhqError(`${primary.label} cannot launch a plain shell on ${cleanMachine}.`, "UNSUPPORTED");
      }
    } else {
      const harnessId: HarnessId = input.harness && HARNESSES.includes(input.harness) ? input.harness : DEFAULT_HARNESS;
      const harness = HARNESS[harnessId];
      const whereLabel = cleanMachine
        ? `${cleanMachine} / ${cleanName ?? harnessId}`
        : `Sessions / ${cleanName ?? harnessId}`;
      ref = await primary.run({
        machine: cleanMachine,
        argv: [harness.binary],
        unset: [...PARENT_SESSION_VARS],
        cwd: cleanCwd ?? (cleanMachine === null ? homedir() : ""),
        labels: { where: whereLabel },
        name: cleanName,
      });
    }

    const matched = await this.refreshAndLocateTerminal(primary, ref);
    if (typeof input.tabId === "number" && Number.isInteger(input.tabId) && input.tabId >= 0) {
      const tab = this.tabs.get(input.tabId);
      const url = input.url ?? tab?.url ?? "";
      if (isWorkspaceTabUrl(url, this.previewDomains)) {
        await this.bindTab(input.tabId, matched.key, "user", {
          url,
          title: input.title ?? tab?.title ?? "",
        });
      }
    }

    logInfo("chrome", "terminal_launched", {
      machine: cleanMachine ?? "home",
      mode: input.mode,
      harness: input.mode === "agent" ? (input.harness ?? DEFAULT_HARNESS) : "shell",
      terminal: hcAddress(ref),
    });
    return { session: matched };
  }

  private async refreshAndLocateTerminal(backend: Terminal, ref: TerminalRef): Promise<ChromeSessionSummary> {
    const addr = hcAddress(ref);
    const resolvedList = await this.listResolvedSessions();
    let matched =
      resolvedList.find(
        (r) =>
          r.summary.terminalAddress === addr ||
          r.summary.hcAddress === addr ||
          r.summary.key === `${backend.id}:${addr}`,
      )?.summary ?? null;

    if (!matched) {
      const liveFacts = await backend.get(ref).catch(() => null);
      if (liveFacts) {
        matched = summarizePlainShell(liveFacts, backend.id, ref.machine ?? "home", backend);
      }
    }
    if (!matched) {
      throw new DevhqError(
        `Launched terminal ${addr}, but it is not yet visible in ${backend.label}'s live sessions.`,
        "SESSION_NOT_FOUND",
      );
    }

    const sessions = resolvedList.some((r) => r.summary.key === matched!.key)
      ? resolvedList.map((r) => r.summary)
      : [...resolvedList.map((r) => r.summary), matched];
    this.broadcast({ type: "sessions.updated", sessions, projects: this.listRegisteredProjects() });
    return matched;
  }

  private async refreshAndBroadcastBackend(): Promise<ChromeTerminalBackendInfo | undefined> {
    try {
      const terminalBackend = await this.readTerminalBackendInfo();
      this.broadcast({ type: "backend.updated", terminalBackend });
      return terminalBackend;
    } catch (err) {
      logWarn("chrome", "backend_broadcast_failed", toErrorPayload(err));
      return undefined;
    }
  }

  // ── Capability-driven Host & Daemon controls (Phase 2) ──────────────────

  async runDaemonAction(action: "start" | "restart"): Promise<BackendActionDispatchResult> {
    const primary = this.backends.hc;
    if (!primary.can.daemonControl || !primary.hostControl?.daemonAction) {
      return { action: "daemon", ok: false, error: `${primary.label} does not support daemon control.` };
    }
    const res = await primary.hostControl.daemonAction(action);
    const terminalBackend = await this.refreshAndBroadcastBackend();
    this.scheduleSessionBroadcast();
    logInfo("chrome", "daemon_action", { action, ok: res.ok, detail: res.detail ?? null, error: res.error ?? null });
    return {
      action: "daemon",
      ok: res.ok,
      ...(res.detail ? { detail: res.detail } : {}),
      ...(res.error ? { error: res.error } : {}),
      ...(terminalBackend ? { terminalBackend } : {}),
    };
  }

  async runAddMachine(input: { target: string; name?: string; interactive?: boolean }): Promise<BackendActionDispatchResult> {
    const primary = this.backends.hc;
    if (!primary.can.manageHosts || !primary.hostControl) {
      return { action: "machine.add", ok: false, error: `${primary.label} does not support managing remote hosts.` };
    }
    if (input.interactive) {
      if (!primary.hostControl.launchInteractiveHostCommand) {
        return { action: "machine.add", ok: false, error: `${primary.label} does not support interactive host authentication.` };
      }
      try {
        const ref = await primary.hostControl.launchInteractiveHostCommand({
          kind: "add",
          targetOrName: input.target,
          name: input.name,
        });
        const authSession = await this.refreshAndLocateTerminal(primary, ref);
        const terminalBackend = await this.refreshAndBroadcastBackend();
        return {
          action: "machine.add",
          ok: true,
          detail: `Opened interactive terminal to add ${input.name?.trim() || input.target.trim()}.`,
          authSessionKey: authSession.key,
          authSession,
          ...(terminalBackend ? { terminalBackend } : {}),
        };
      } catch (err) {
        return {
          action: "machine.add",
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
    if (!primary.hostControl.addMachine) {
      return { action: "machine.add", ok: false, error: `${primary.label} does not support adding hosts.` };
    }
    const res = await primary.hostControl.addMachine({ target: input.target, name: input.name });
    const terminalBackend = await this.refreshAndBroadcastBackend();
    if (res.ok) this.scheduleSessionBroadcast();
    return {
      action: "machine.add",
      ok: res.ok,
      ...(res.ok ? { detail: `Added host ${res.machine?.name ?? input.name ?? input.target}.` } : {}),
      ...(res.needsInteractiveAuth ? { needsInteractiveAuth: true } : {}),
      ...(res.hint ? { hint: res.hint } : {}),
      ...(res.error ? { error: res.error } : {}),
      ...(terminalBackend ? { terminalBackend } : {}),
    };
  }

  async runLoginMachine(name: string): Promise<BackendActionDispatchResult> {
    const primary = this.backends.hc;
    if (!primary.can.manageHosts || !primary.hostControl?.launchInteractiveHostCommand) {
      return { action: "machine.login", ok: false, error: `${primary.label} does not support interactive host login.` };
    }
    try {
      const ref = await primary.hostControl.launchInteractiveHostCommand({ kind: "login", targetOrName: name });
      const authSession = await this.refreshAndLocateTerminal(primary, ref);
      const terminalBackend = await this.refreshAndBroadcastBackend();
      return {
        action: "machine.login",
        ok: true,
        detail: `Opened interactive SSH login terminal for ${name.trim()}.`,
        authSessionKey: authSession.key,
        authSession,
        ...(terminalBackend ? { terminalBackend } : {}),
      };
    } catch (err) {
      return { action: "machine.login", ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async runUpdateMachine(name: string): Promise<BackendActionDispatchResult> {
    const primary = this.backends.hc;
    if (!primary.can.manageHosts || !primary.hostControl?.updateMachine) {
      return { action: "machine.update", ok: false, error: `${primary.label} does not support updating remote hosts.` };
    }
    const res = await primary.hostControl.updateMachine(name);
    const terminalBackend = await this.refreshAndBroadcastBackend();
    return {
      action: "machine.update",
      ok: res.ok,
      ...(res.detail ? { detail: res.detail } : {}),
      ...(res.error ? { error: res.error } : {}),
      ...(terminalBackend ? { terminalBackend } : {}),
    };
  }

  async runRenameMachine(name: string, nextName: string): Promise<BackendActionDispatchResult> {
    const primary = this.backends.hc;
    if (!primary.can.manageHosts || !primary.hostControl?.renameMachine) {
      return { action: "machine.rename", ok: false, error: `${primary.label} does not support renaming remote hosts.` };
    }
    const res = await primary.hostControl.renameMachine(name, nextName);
    const terminalBackend = await this.refreshAndBroadcastBackend();
    if (res.ok) this.scheduleSessionBroadcast();
    return {
      action: "machine.rename",
      ok: res.ok,
      ...(res.ok ? { detail: `Renamed ${name.trim()} → ${nextName.trim()}.` } : {}),
      ...(res.error ? { error: res.error } : {}),
      ...(terminalBackend ? { terminalBackend } : {}),
    };
  }

  async runRemoveMachine(name: string): Promise<BackendActionDispatchResult> {
    const primary = this.backends.hc;
    if (!primary.can.manageHosts || !primary.hostControl?.removeMachine) {
      return { action: "machine.remove", ok: false, error: `${primary.label} does not support removing remote hosts.` };
    }
    const res = await primary.hostControl.removeMachine(name);
    const terminalBackend = await this.refreshAndBroadcastBackend();
    if (res.ok) this.scheduleSessionBroadcast();
    return {
      action: "machine.remove",
      ok: res.ok,
      ...(res.ok ? { detail: `Removed host ${name.trim()}.` } : {}),
      ...(res.error ? { error: res.error } : {}),
      ...(terminalBackend ? { terminalBackend } : {}),
    };
  }

  /**
   * #48 (amending #23): the sole synchronous user-triggered hc.send() call site
   * for Chrome Canvas, shared strictly by explicit user Sends: Side Panel
   * `feedback.send` and `thread.reply`, and the right-click `selection.send`.
   */
  private async sendPromptToSession(resolved: ControllableSession, prompt: string): Promise<"sent" | "blocked" | "gone"> {
    const outcome = await this.backends.hc.send(resolved.ref, prompt);
    return outcome;
  }

  /**
   * The agent session a user's explicit Send is for, or why there is none: it
   * must still run, sit on a reachable terminal, and be an AI agent
   * (`shellRefusal` says what a plain shell refuses). It may be waiting on a
   * prompt: what he sends then is saved and queued, not sent.
   */
  private async resolvableAgentSession(
    sessionKey: string,
    shellRefusal: string,
    live?: readonly ResolvedBridgeSession[],
  ): Promise<{ ok: true; resolved: ControllableSession } | { ok: false; status: "gone" | "error"; message: string }> {
    const resolved = await this.resolveSession(sessionKey, live);
    if (!resolved) return { ok: false, status: "gone", message: `Session "${sessionKey}" is no longer running.` };
    if (!resolved.ref || !resolved.summary.controllable) {
      return { ok: false, status: "error", message: "This session cannot receive prompts (requires a reachable Herdr Core terminal)." };
    }
    if (resolved.summary.kind === "shell") return { ok: false, status: "error", message: shellRefusal };
    return { ok: true, resolved: { ...resolved, ref: resolved.ref } };
  }

  /** As resolvableAgentSession, and not waiting on a prompt: what may be sent now (#48 never forces past one). */
  private async promptableSession(
    sessionKey: string,
    shellRefusal: string,
    live?: readonly ResolvedBridgeSession[],
  ): Promise<{ ok: true; resolved: ControllableSession } | { ok: false; status: "gone" | "error" | "blocked"; message: string }> {
    const target = await this.resolvableAgentSession(sessionKey, shellRefusal, live);
    if (target.ok && target.resolved.summary.status === "blocked") {
      return { ok: false, status: "blocked", message: target.resolved.summary.message ?? "Session is waiting for approval or input in Herdr." };
    }
    return target;
  }

  /**
   * Send `prompt` for his explicit Send, unless the session waits on a prompt:
   * then each of `threadIds` keeps it, queued, for his Send once the prompt
   * is answered. "queued" with no thread to keep it never happens: a send
   * with none asks promptableSession first.
   */
  private async sendOrQueue(resolved: ControllableSession, prompt: string, threadIds: readonly string[], briefPath: string | null, now: number): Promise<"sent" | "queued" | "gone"> {
    const outcome = resolved.summary.status === "blocked" ? "blocked" : await this.sendPromptToSession(resolved, prompt);
    if (outcome !== "blocked") return outcome;
    for (const id of threadIds) this.threads.markThreadQueued(id, { prompt, briefPath, now });
    return "queued";
  }

  /**
   * The ticket what he sends from `pageUrl` is filed under (docs/VISION.md,
   * Annotation Routing Rule): the one he named, else the ticket of the live
   * workspace the page is on, so a pin on a workspace's app is a task of its
   * ticket, else the receiving session's.
   */
  private ticketForPage(named: string | null | undefined, pageUrl: string, facts: Facts, resolved: ResolvedBridgeSession): string | null {
    return named?.trim() || matchWorkspaceForUrl(pageUrl, this.workspacesFrom(facts), this.previewDomains)?.ticketSlug || resolved.summary.ticketSlug || null;
  }

  /**
   * Persist visual triage artifacts (when pins or screenshots are present)
   * and dispatch a concise prompt immediately via `hc.send()` on explicit user
   * Send click (#48 — never forces past `blocked`; working harnesses natively
   * queue incoming prompts).
   */
  async dispatchFeedback(batch: FeedbackBatch): Promise<FeedbackDispatchResult> {
    // A retry after a lost `feedback.result` (timeout, reconnect, double click)
    // carries the same `batch.id`: answer it from the first dispatch so it never
    // files a second thread, feedback folder, or prompt.
    const now = this.now();
    for (const [id, rec] of this.feedbackDispatches) {
      if (rec.sentAt !== null && now - rec.sentAt >= FEEDBACK_DEDUP_TTL_MS) this.feedbackDispatches.delete(id);
    }
    const known = this.feedbackDispatches.get(batch.id);
    if (known) return known.result;

    const record: FeedbackDispatchRecord = { result: this.fileFeedback(batch), sentAt: null };
    this.feedbackDispatches.set(batch.id, record);
    while (this.feedbackDispatches.size > FEEDBACK_DEDUP_MAX) {
      const oldest = this.feedbackDispatches.keys().next().value as string;
      this.feedbackDispatches.delete(oldest);
    }
    const forget = () => {
      if (this.feedbackDispatches.get(batch.id) === record) this.feedbackDispatches.delete(batch.id);
    };
    try {
      const result = await record.result;
      // A queued batch is filed as surely as a sent one: a retry must not file it twice.
      if (result.status === "sent" || result.status === "queued") record.sentAt = this.now();
      else forget();
      return result;
    } catch (err) {
      forget();
      throw err;
    }
  }

  private async fileFeedback(batch: FeedbackBatch): Promise<FeedbackDispatchResult> {
    if (!batch.url || !isWorkspaceTabUrl(batch.url, this.previewDomains)) {
      return { status: "error", briefPath: null, message: "Feedback is restricted to localhost, private-LAN and preview-domain URLs." };
    }
    for (const pin of batch.pins) {
      if (!isWorkspaceTabUrl(pin.url, this.previewDomains)) {
        return { status: "error", briefPath: null, message: `Pin #${pin.index} references a non-local URL.` };
      }
    }
    const hasContent = batch.message.trim().length > 0 || batch.pins.length > 0 || Boolean(batch.viewportPngBase64);
    if (!hasContent) {
      return { status: "error", briefPath: null, message: "Add a note or pin at least one element before sending." };
    }

    // Pins become threads, which can wait for a blocked session; a note with no pin (a screenshot alone too) has nowhere to wait.
    const filesThreads = batch.pins.length > 0;
    const shellRefusal = "Plain shell terminals don't accept Canvas comments — select an AI agent session, or type directly in the Terminal tab.";
    const facts = await this.readLiveFacts();
    const live = this.resolvedFrom(facts);
    const target = filesThreads
      ? await this.resolvableAgentSession(batch.sessionKey, shellRefusal, live)
      : await this.promptableSession(batch.sessionKey, shellRefusal, live);
    if (!target.ok) return { status: target.status, briefPath: null, message: target.message };
    const { resolved } = target;
    // The brief and prompt name the ticket its pins are tasks of, so the agent knows where they belong.
    const filed: FeedbackBatch = { ...batch, ticketSlug: this.ticketForPage(batch.ticketSlug, batch.url, facts, resolved) };

    const ts = this.now();
    const pinThreadIds = new Map<string, string>();
    const createdThreadIds: string[] = [];
    const rollbackCreatedThreads = () => {
      for (const id of createdThreadIds) this.threads.deleteThread(id);
    };

    let briefPath: string | null = null;
    if (filesThreads || batch.viewportPngBase64) {
      try {
        for (const pin of batch.pins) {
          const thread = this.threads.createThreadFromPin(pin, {
            sessionId: resolved.summary.key,
            ticketSlug: filed.ticketSlug ?? null,
            batchMessage: batch.message,
            now: ts,
          });
          pinThreadIds.set(pin.id, thread.id);
          createdThreadIds.push(thread.id);
        }
        const written = writeFeedbackArtifacts(filed, ts, pinThreadIds, this.threads.activeAttachmentDirs());
        briefPath = written.briefPath;
        for (const pin of batch.pins) {
          const attachments = captureAttachments(written.pinCropPaths.get(pin.id) ?? null, written.viewportPath);
          const threadId = pinThreadIds.get(pin.id);
          if (threadId && attachments.length > 0) this.threads.attachToFirstMessage(threadId, attachments);
        }
      } catch (err) {
        rollbackCreatedThreads();
        return {
          status: "error",
          briefPath: null,
          message: err instanceof Error ? err.message : String(err),
        };
      }
    }

    const prompt = formatAgentPrompt(filed, briefPath, createdThreadIds);

    const outcome = await this.sendOrQueue(resolved, prompt, createdThreadIds, briefPath, ts);
    if (outcome === "gone") {
      rollbackCreatedThreads();
      return { status: "gone", briefPath, message: "Session terminal is gone." };
    }
    if (createdThreadIds.length > 0) this.broadcastThreads();
    logInfo("chrome", outcome === "sent" ? "feedback_sent" : "feedback_queued", {
      session: resolved.summary.key,
      pins: batch.pins.length,
      threads: createdThreadIds.length,
      briefPath,
    });
    return { status: outcome, briefPath, threadIds: createdThreadIds, ...(outcome === "queued" ? { message: QUEUED_MESSAGE } : {}) };
  }

  /**
   * Text the user selected on any http(s) page and sent with Chrome's
   * right-click "Send selection to devhq": a global `note` thread (no page URL,
   * so it pins nowhere and replies stay allowed), a brief that frames the text
   * as untrusted, and one prompt through the single `hc.send()` helper (#48).
   * Chrome hands over only the selected text and page URL on that explicit
   * click: nothing reads or drives the page, which keeps every page tool local.
   */
  async dispatchSelection(selection: SelectionSend): Promise<FeedbackDispatchResult> {
    const pageUrl = webPageUrl(selection.pageUrl);
    if (!pageUrl) {
      return { status: "error", briefPath: null, message: "Selections can only be sent from http:// or https:// pages." };
    }
    const sel = clampSelection(selection.text);
    if (!sel) return { status: "error", briefPath: null, message: "Select some text before sending it to devhq." };

    const facts = await this.readLiveFacts();
    const target = await this.resolvableAgentSession(
      selection.sessionKey,
      "Plain shell terminals don't accept selections — select an AI agent session in the Side Panel.",
      this.resolvedFrom(facts),
    );
    if (!target.ok) return { status: target.status, briefPath: null, message: target.message };
    const { resolved } = target;

    const source = { pageUrl, pageTitle: selection.pageTitle };
    const ts = this.now();
    const thread = this.threads.createThread({
      body: formatSelectionThreadBody(source, sel),
      pageUrl: "",
      pageTitle: selection.pageTitle,
      ticketSlug: this.ticketForPage(null, pageUrl, facts, resolved),
      sessionId: resolved.summary.key,
      author: "user",
      authorLabel: "via Chrome selection",
      now: ts,
    });
    let briefPath: string;
    try {
      briefPath = writeSelectionArtifacts(source, sel, thread.id, ts, this.threads.activeAttachmentDirs()).briefPath;
    } catch (err) {
      this.threads.deleteThread(thread.id);
      return { status: "error", briefPath: null, message: err instanceof Error ? err.message : String(err) };
    }

    const outcome = await this.sendOrQueue(resolved, formatSelectionPrompt(pageUrl, briefPath, thread.id), [thread.id], briefPath, ts);
    if (outcome === "gone") {
      this.threads.deleteThread(thread.id);
      return { status: "gone", briefPath, message: "Session terminal is gone." };
    }
    this.broadcastThreads();
    logInfo("chrome", outcome === "sent" ? "selection_sent" : "selection_queued", { session: resolved.summary.key, threadId: thread.id, chars: sel.text.length, briefPath });
    return { status: outcome, briefPath, threadIds: [thread.id], ...(outcome === "queued" ? { message: QUEUED_MESSAGE } : {}) };
  }

  /**
   * Append a user follow-up reply to an annotation thread from the Side Panel
   * and dispatch a concise context prompt via the single `hc.send()` helper (#48).
   */
  async replyToThreadFromPanel(input: {
    threadId: string;
    body: string;
    sessionId?: string | null;
    shots?: ThreadReplyShots;
  }): Promise<ThreadReplyDispatchResult> {
    const body = input.body.trim();
    if (!body) {
      return { status: "error", thread: null, briefPath: null, message: "Write a reply before sending." };
    }
    const existing = this.threads.getThread(input.threadId);
    if (!existing) {
      return {
        status: "error",
        thread: null,
        briefPath: null,
        message: `Annotation thread "${input.threadId}" not found.`,
      };
    }
    if (existing.pageUrl ? !isWorkspaceTabUrl(existing.pageUrl, this.previewDomains) : existing.kind !== "note") {
      return {
        status: "error",
        thread: existing,
        briefPath: null,
        message: "Thread replies are restricted to localhost, private-LAN and preview-domain URLs.",
      };
    }

    const targetSessionKey = input.sessionId?.trim() || existing.sessionId;
    if (!targetSessionKey) {
      return {
        status: "error",
        thread: existing,
        briefPath: null,
        message: "Select a Herdr session in the Side Panel before replying.",
      };
    }

    const target = await this.resolvableAgentSession(
      targetSessionKey,
      "Plain shell terminals don't accept thread replies — select an AI agent session, or type directly in the Terminal tab.",
    );
    if (!target.ok) return { status: target.status, thread: existing, briefPath: null, message: target.message };
    const { resolved } = target;

    const ts = this.now();
    let written: ReturnType<typeof writeThreadReplyArtifacts>;
    try {
      // Note threads have no page to picture, so any shots sent with them are ignored.
      const shots = existing.kind === "note" ? {} : (input.shots ?? {});
      written = writeThreadReplyArtifacts(existing, body, ts, shots, this.threads.activeAttachmentDirs());
    } catch (err) {
      return {
        status: "error",
        thread: existing,
        briefPath: null,
        message: err instanceof Error ? err.message : String(err),
      };
    }

    const { briefPath } = written;
    const attachments = captureAttachments(written.cropPath, written.viewportPath);
    const prompt = formatThreadReplyPrompt(existing, body, briefPath, attachments.length > 0);
    const outcome = await this.sendOrQueue(resolved, prompt, [existing.id], briefPath, ts);
    if (outcome === "gone") return { status: "gone", thread: existing, briefPath, message: "Session terminal is gone." };
    // The reply is saved either way: sent, or kept on its queued thread for his Send once the prompt is answered.
    const updated = this.threads.addReply(existing.id, {
      author: "user",
      body,
      sessionId: resolved.summary.key,
      attachments,
      now: ts,
    });
    this.broadcastThreads();
    logInfo("chrome", outcome === "sent" ? "thread_reply_sent" : "thread_reply_queued", { threadId: updated.id, session: resolved.summary.key, briefPath });
    return { status: outcome, thread: updated, briefPath, ...(outcome === "queued" ? { message: QUEUED_MESSAGE } : {}) };
  }

  // ── A blocked session's prompt, and what waited for it ──────────────────

  /** A blocked session's live terminal, or why it has none to answer from. */
  private async blockedTerminal(sessionKey: string): Promise<{ ok: true; resolved: ControllableSession; backend: Terminal } | { ok: false; status: "gone" | "not_blocked" | "error"; message: string }> {
    const resolved = await this.resolveSession(sessionKey);
    if (!resolved) return { ok: false, status: "gone", message: `Session "${sessionKey}" is no longer running.` };
    const backend = this.backendFor(resolved.backend);
    if (!resolved.ref || !resolved.summary.controllable || !backend) {
      return { ok: false, status: "error", message: "This session has no reachable live terminal to answer from." };
    }
    if (resolved.summary.status !== "blocked") return { ok: false, status: "not_blocked", message: "Session is no longer waiting on a prompt." };
    return { ok: true, resolved: { ...resolved, ref: resolved.ref }, backend };
  }

  /** What a blocked session's prompt asks and the answers it takes, read from its screen. */
  async readSessionBlockedPrompt(sessionKey: string): Promise<BlockedPromptSnapshot> {
    const t = await this.blockedTerminal(sessionKey);
    if (!t.ok) throw new DevhqError(t.message, t.status === "gone" ? "SESSION_NOT_FOUND" : t.status === "not_blocked" ? "NOT_BLOCKED" : "NOT_CONTROLLABLE");
    const { summary } = t.resolved;
    return readBlockedPrompt(t.backend, t.resolved.ref, summary, summary.harness);
  }

  /**
   * His answer to a blocked session's prompt, on his explicit click: keys
   * pressed or text typed, only while it is blocked on the prompt he saw.
   * Sessions are re-read at once, so the Side Panel sees it unblock. Nothing
   * queued is sent by it: that waits for his Send (#48).
   */
  async respondSessionBlockedPrompt(sessionKey: string, req: BlockedRespondRequest): Promise<BlockedRespondResult> {
    const t = await this.blockedTerminal(sessionKey);
    if (!t.ok) return t;
    try {
      const result = await respondToBlockedTerminal(t.backend, t.resolved.ref, req);
      if (result.ok) {
        logInfo("chrome", "prompt_answered", { session: t.resolved.summary.key, action: req.action });
        this.scheduleSessionBroadcast();
      }
      return result;
    } catch (err) {
      return { ok: false, status: "error", message: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Send a queued thread's saved prompt, on his explicit Send: refused while
   * its session still waits on a prompt (#48 never forces past one). Every
   * thread queued with the same prompt (one batch's pins) is sent with it,
   * once. A second press while the first is sending gets the first's answer.
   */
  deliverQueuedThread(threadId: string): Promise<ThreadDeliverResult> {
    const queued = this.threads.getQueuedDelivery(threadId);
    if (!queued) {
      const thread = this.threads.getThread(threadId);
      return Promise.resolve(
        thread
          ? { status: "sent", thread, message: "Already sent." }
          : { status: "error", message: `Annotation thread "${threadId}" not found.` },
      );
    }
    const inFlight = this.deliveries.get(queued.prompt);
    if (inFlight) return inFlight;
    const delivery = this.deliver(threadId, queued.prompt).finally(() => this.deliveries.delete(queued.prompt));
    this.deliveries.set(queued.prompt, delivery);
    return delivery;
  }

  private async deliver(threadId: string, prompt: string): Promise<ThreadDeliverResult> {
    const thread = this.threads.getThread(threadId)!;
    if (!thread.sessionId) return { status: "error", thread, message: "This thread has no session to send to: select one and reply instead." };
    const target = await this.promptableSession(thread.sessionId, "Plain shell terminals don't accept Canvas comments.");
    if (!target.ok) return { status: target.status, thread, message: target.status === "blocked" ? "Approve the blocked prompt first." : target.message };
    const outcome = await this.sendPromptToSession(target.resolved, prompt);
    if (outcome !== "sent") return { status: outcome, thread, message: outcome === "blocked" ? "Approve the blocked prompt first." : "Session terminal is gone." };
    const ids = this.threads.markPromptDelivered(prompt, this.now());
    this.broadcastThreads();
    logInfo("chrome", "queued_delivered", { session: target.resolved.summary.key, threadIds: ids });
    return { status: "sent", thread: this.threads.getThread(threadId) ?? thread };
  }

  // ── Annotation thread CRUD & live sync ──────────────────────────────────

  listThreads(opts?: ListThreadsOptions): AnnotationThread[] {
    return this.threads.listThreads(opts);
  }

  getThread(threadId: string): AnnotationThread | null {
    return this.threads.getThread(threadId);
  }

  /**
   * The file behind a message's `index`th attachment, found by its stored
   * record (never a client-supplied path), or null when unknown or gone from disk.
   * `ticketSlug` additionally requires the thread to be linked to that ticket.
   */
  threadAttachmentFile(
    threadId: string,
    messageId: string,
    index: number,
    ticketSlug?: string,
  ): { path: string; ino: number; at: number } | null {
    if (ticketSlug !== undefined && this.threads.getThread(threadId)?.ticketSlug !== ticketSlug) return null;
    const attachment = this.threads.getMessageAttachment(threadId, messageId, index);
    return attachment ? feedbackAttachmentFile(attachment.relPath) : null;
  }

  resolveThread(threadId: string): AnnotationThread {
    const updated = this.threads.resolveThread(threadId, this.now());
    this.broadcastThreads();
    return updated;
  }

  markThreadDone(threadId: string): AnnotationThread {
    const updated = this.threads.markThreadDone(threadId, this.now());
    this.broadcastThreads();
    return updated;
  }

  /**
   * Auto-promote all `open` / `acknowledged` threads linked to `ticketSlug`
   * when that ticket transitions to `done`, broadcasting live to Chrome.
   */
  promoteThreadsForTicketDone(ticketSlug: string): { threads: AnnotationThread[]; count: number; syncedToBrowser: boolean } {
    const promoted = this.threads.markTicketThreadsDone(ticketSlug, this.now());
    if (promoted.length > 0) {
      this.broadcastThreads();
      logInfo("chrome", "threads_promoted_done", {
        ticketSlug,
        count: promoted.length,
        threadIds: promoted.map((t) => t.id),
        connected: this.isConnected(),
      });
    } else {
      // Ticket status itself still changed to `done`; push fresh ticket summaries to Canvas.
      this.notifyTicketsChanged();
    }
    return { threads: promoted, count: promoted.length, syncedToBrowser: this.isConnected() };
  }

  reopenThread(threadId: string): AnnotationThread {
    const updated = this.threads.reopenThread(threadId, this.now());
    this.broadcastThreads();
    return updated;
  }

  linkThreadToTicket(threadId: string, ticketSlug: string | null): AnnotationThread {
    const updated = this.threads.linkThreadToTicket(threadId, ticketSlug, this.now());
    this.broadcastThreads();
    return updated;
  }

  /**
   * Create a dedicated new ticket for an existing annotation thread (inferring
   * title from the thread's opening user comment and project from the thread's
   * current ticket -> bound session -> registered project fallback), link the
   * thread to the new ticket slug, and broadcast fresh `threads` + `tickets`.
   * Never calls `hc.send()` (#48).
   */
  async splitThreadToNewTicket(input: {
    threadId: string;
    title?: string;
    project?: string;
  }): Promise<{ thread: AnnotationThread; ticket: ChromeTicketSummary }> {
    const existing = this.threads.getThread(input.threadId);
    if (!existing) {
      throw new DevhqError(`Annotation thread "${input.threadId}" not found.`, "THREAD_NOT_FOUND");
    }

    const explicitTitle = input.title?.replace(/\s*[\r\n]+\s*/g, " ").trim();
    const title = explicitTitle || inferSplitTicketTitle(existing);
    const project = await this.inferProjectForThread(existing, input.project);
    const ts = this.now();

    const created = getDb()
      .transaction(() => {
        const ticket = createTicket({ project, title, status: "inbox" });
        appendEvent({
          kind: "ticket.created",
          actor: "you",
          actor_ref: null,
          project: ticket.project,
          ticket_id: ticket.id,
          data: { status: ticket.status },
          undo: {
            verb: "ticket.archive",
            args: { ticket: ticket.slug, reason: UNDONE_NEW, was: ticket.status },
          },
          at: ts,
        });
        return ticket;
      })
      .immediate();

    const thread = this.threads.linkThreadToTicket(existing.id, created.slug, ts);
    const ticketSummary = summarizeTicket(created);
    this.broadcastThreads();
    logInfo("chrome", "thread_split_to_ticket", {
      threadId: thread.id,
      previousTicketSlug: existing.ticketSlug,
      ticketSlug: ticketSummary.slug,
      project: ticketSummary.project,
    });
    return { thread, ticket: ticketSummary };
  }

  private async inferProjectForThread(thread: AnnotationThread, explicitProject?: string): Promise<string> {
    const explicit = explicitProject?.trim();
    if (explicit) return explicit;

    // 1. Thread's currently linked ticket project.
    if (thread.ticketSlug) {
      const currentTicket = this.getTicketSummary(thread.ticketSlug);
      if (currentTicket?.project) return currentTicket.project;
    }

    const registered = this.listRegisteredProjects();
    const matchFolderToProject = (folder: string | null | undefined): string | null => {
      if (!folder) return null;
      const fromYaml = projectNameAt(folder);
      if (fromYaml) return fromYaml;
      const normalized = folder.replace(/\/+$/, "");
      for (const p of registered) {
        const repo = p.path.replace(/\/+$/, "");
        if (normalized === repo || normalized.startsWith(`${repo}/`)) return p.name;
      }
      return null;
    };

    // 2. Thread's originating session or same-origin bound tab session.
    const liveSessions = await this.listSessions().catch(() => [] as ChromeSessionSummary[]);
    const candidateKeys: string[] = [];
    if (thread.sessionId) candidateKeys.push(thread.sessionId);
    const threadOrigin = urlOriginOf(thread.pageKey || thread.pageUrl);
    if (threadOrigin) {
      for (const b of this.listBindings()) {
        if (urlOriginOf(b.url) === threadOrigin && !candidateKeys.includes(b.sessionKey)) {
          candidateKeys.push(b.sessionKey);
        }
      }
    }
    for (const key of candidateKeys) {
      const sess = liveSessions.find((s) => s.key === key || s.target === key);
      if (!sess) continue;
      if (sess.project?.trim()) return sess.project.trim();
      if (sess.ticketSlug) {
        const t = this.getTicketSummary(sess.ticketSlug);
        if (t?.project) return t.project;
      }
      const byFolder = matchFolderToProject(sess.folder);
      if (byFolder) return byFolder;
    }

    // 3. Registered project matching page URL/title, else first registered project.
    if (registered.length > 0) {
      const hay = `${thread.pageUrl} ${thread.pageTitle}`.toLowerCase();
      const matched = registered.find((p) => hay.includes(p.name.toLowerCase()));
      return matched ? matched.name : registered[0].name;
    }

    // 4. Most recent ticket's project as final fallback before refusing.
    try {
      const recent = listTickets()[0];
      if (recent?.project) return recent.project;
    } catch {
      // Ignore ledger read failure.
    }

    throw new DevhqError(
      "Could not determine a project for the new ticket — register a project or specify one explicitly.",
      "USAGE",
    );
  }

  deleteThread(threadId: string): boolean {
    const removed = this.threads.deleteThread(threadId);
    if (removed) this.broadcastThreads();
    return removed;
  }

  // ── Tasks from the Side Panel: devhq.db only, never a terminal (#48) ────
  //
  // His explicit Send is the only thing that types into a session. These write
  // the ledger and push threads.updated; the agent reads what changed through
  // `devhq task` and its task_* tools.

  /** Tasks as the Side Panel lists them: every ticket's, done ones included, unless `filter` narrows it. */
  listTaskSummaries(filter: ListTasksOptions = { includeDone: true }): ChromeTaskSummary[] {
    return listTasks(filter, this.threads.taskOptions()).map(summarizeTask);
  }

  /** A task he adds under `ticketSlug` (which must be a ticket's). */
  createTaskFromPanel(input: { ticketSlug: string; title: string; body?: string | null }): ChromeTaskSummary {
    const ticketSlug = input.ticketSlug.trim();
    if (!ticketSlug) throw new DevhqError("A task added from the Side Panel needs its ticket.", "INVALID_TASK", { field: "ticketSlug" });
    return this.changedTask(createTask({ ticketSlug, title: input.title, body: input.body, source: "human" }, this.threads.taskOptions()));
  }

  changeTaskFromPanel(taskId: string, action: ChromeTaskAction): ChromeTaskSummary {
    return this.changedTask(TASK_ACTION[action](taskId, this.threads.taskOptions()));
  }

  /** His message on a task's conversation, saved for its agent to read (`devhq task view`). */
  replyToTaskFromPanel(taskId: string, body: string): ChromeTaskSummary {
    return this.changedTask(addTaskMessage(taskId, { author: "user", body }, this.threads.taskOptions()));
  }

  private changedTask(task: Task): ChromeTaskSummary {
    this.broadcastThreads();
    return summarizeTask(task);
  }

  /** Handle an RPC reply coming back from the connected extension. */
  handleRpcResponse(msg: { id: string; ok: boolean; result?: unknown; error?: { code: string; message: string } }): void {
    const pending = this.pendingRpcs.get(msg.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingRpcs.delete(msg.id);
    if (msg.ok) {
      pending.resolve(msg.result);
    } else {
      pending.reject(new DevhqError(msg.error?.message ?? "Chrome extension RPC failed.", msg.error?.code ?? "CHROME_RPC_FAILED"));
    }
  }

  /** Invoke a typed RPC method on the connected Chrome extension. */
  requestExtension<T = unknown>(method: ExtensionRpcMethod, params: Record<string, unknown> = {}): Promise<T> {
    const client = this.clients.values().next().value as ChromeClientHandle | undefined;
    if (!client) {
      return Promise.reject(
        new DevhqError("No Chrome extension is connected to devhq serve.", "CHROME_NOT_CONNECTED", {
          hint: "Load the devhq extension in Chrome and configure its localhost token (`devhq chrome token`).",
        }),
      );
    }
    const id = `rpc-${randomBytes(6).toString("hex")}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        reject(new DevhqError(`Chrome extension timed out answering ${method}.`, "CHROME_RPC_TIMEOUT"));
      }, this.rpcTimeoutMs);
      this.pendingRpcs.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
        timer,
      });
      client.push({ type: "rpc.request", id, method, params });
    });
  }

  // ── MCP-facing RPC methods (called by `devhq mcp` over localhost HTTP) ──

  async mcpListTabs(caller: {
    sessionKey?: string | null;
    runId?: number | null;
    hcTerminalId?: string | null;
    folder?: string | null;
  }): Promise<{
    connected: boolean;
    tabs: ChromeTab[];
    bindings: ChromeBinding[];
    callerSessionKey: string | null;
    boundTabId: number | null;
  }> {
    if (this.isConnected()) {
      try {
        const fresh = await this.requestExtension<{ tabs: ChromeTab[] }>("tabs.list");
        if (fresh && Array.isArray(fresh.tabs)) this.syncTabs(fresh.tabs);
      } catch {
        // Fall back to the last synced tab list if the live query failed.
      }
    }
    const sessions = await this.listSessions();
    const matched = matchCallerSession(sessions, caller);
    const callerSessionKey = matched?.key ?? caller.sessionKey ?? null;
    const bound = callerSessionKey ? this.listBindings().find((b) => b.sessionKey === callerSessionKey) ?? null : null;
    return {
      connected: this.isConnected(),
      tabs: this.listTabs(),
      bindings: this.listBindings(),
      callerSessionKey,
      boundTabId: bound?.tabId ?? null,
    };
  }

  async mcpConnectTab(
    tabId: number,
    caller: { sessionKey?: string | null; runId?: number | null; hcTerminalId?: string | null; folder?: string | null },
  ): Promise<{ binding: ChromeBinding; tab: ChromeTab }> {
    if (!this.isConnected()) {
      throw new DevhqError("No Chrome extension is connected to devhq serve.", "CHROME_NOT_CONNECTED", {
        hint: "Open the devhq Chrome extension Side Panel and connect it using `devhq chrome token`.",
      });
    }
    if (!this.tabs.has(tabId)) {
      const fresh = await this.requestExtension<{ tabs: ChromeTab[] }>("tabs.list");
      if (fresh && Array.isArray(fresh.tabs)) this.syncTabs(fresh.tabs);
    }
    const tab = this.tabs.get(tabId);
    if (!tab) {
      throw new DevhqError(`No open localhost Chrome tab with id ${tabId}.`, "TAB_NOT_FOUND", {
        hint: "Call browser_tabs first to list open localhost tabs.",
      });
    }
    const sessions = await this.listSessions();
    const matched = matchCallerSession(sessions, caller);
    if (!matched) {
      throw new DevhqError(
        "Could not identify this agent's live Herdr session to bind the Chrome tab.",
        "SESSION_NOT_FOUND",
      );
    }
    const binding = await this.bindTab(tabId, matched.key, "agent", { url: tab.url, title: tab.title });
    return { binding, tab };
  }

  /**
   * The tab an agent's browser call targets (its `tab_id`, else the tab bound
   * to its session) and the caller's session, refusing tabs agents may not use.
   */
  private async resolveAgentTab(
    requestedTabId: number | null,
    caller: { sessionKey?: string | null; runId?: number | null; hcTerminalId?: string | null; folder?: string | null },
    needSession: boolean,
  ): Promise<{ tabId: number; session: ChromeSessionSummary | null }> {
    if (!this.isConnected()) {
      throw new DevhqError("No Chrome extension is connected to devhq serve.", "CHROME_NOT_CONNECTED", {
        hint: "Open the devhq Chrome extension Side Panel and connect it using `devhq chrome token`.",
      });
    }
    const session = requestedTabId === null || needSession ? matchCallerSession(await this.listSessions(), caller) : null;
    let tabId = requestedTabId;
    if (tabId === null) {
      const bound = session ? this.listBindings().find((b) => b.sessionKey === session.key) : undefined;
      if (!bound) {
        throw new DevhqError(
          "No Chrome tab is bound to this session yet.",
          "NO_BOUND_TAB",
          { hint: "Call browser_tabs and browser_connect(tab_id), or pick this session in the Chrome extension." },
        );
      }
      tabId = bound.tabId;
    }
    if (!this.tabs.has(tabId)) {
      const fresh = await this.requestExtension<{ tabs: ChromeTab[] }>("tabs.list");
      if (fresh && Array.isArray(fresh.tabs)) this.syncTabs(fresh.tabs);
    }
    // Known before anything is relayed: checking an action's URL afterwards would be too late to stop it.
    const tab = this.tabs.get(tabId);
    if (!tab) {
      throw new DevhqError(`No open Chrome tab #${tabId} that agents may use.`, "TAB_NOT_FOUND", {
        hint: 'Call browser_tabs. Agents use localhost and private-LAN tabs, and other sites only after the user turns on "Allow agent on this site" for that tab.',
      });
    }
    this.assertAgentUrl(tabId, tab.url);
    return { tabId, session };
  }

  /** Refuse a URL agents may not read or drive: not local/LAN, and not covered by the user's grant for this tab. */
  private assertAgentUrl(tabId: number, url: string): void {
    if (agentTabAccess(url, this.tabs.get(tabId)?.agentGrantOrigin) === null) {
      throw new DevhqError(
        `Agents can't use tab #${tabId} (${url}): devhq's browser tools work on localhost and private-LAN pages, and on other sites only while the user allows them for that tab.`,
        "NON_LOCALHOST",
        { hint: 'Ask the user to turn on "Allow agent on this site" for that tab in the devhq Side Panel.' },
      );
    }
  }

  async mcpSnapshot(
    requestedTabId: number | null,
    caller: { sessionKey?: string | null; runId?: number | null; hcTerminalId?: string | null; folder?: string | null },
    includeDom = true,
  ): Promise<Omit<DomSnapshot, "screenshotPngBase64"> & { screenshotPath: string | null; dataNotice: string }> {
    const { tabId } = await this.resolveAgentTab(requestedTabId, caller, false);
    const snap = await this.requestExtension<DomSnapshot>("tab.snapshot", { tabId, includeDom });
    this.assertAgentUrl(tabId, snap.url);
    const screenshotPath = snap.screenshotPngBase64 ? writeSnapshotPng(snap.screenshotPngBase64, tabId, this.now()) : null;
    const { screenshotPngBase64: _drop, screenshotError, ...rest } = snap;
    return {
      ...rest,
      screenshotPath,
      ...(!screenshotPath && typeof screenshotError === "string" && screenshotError.trim()
        ? { screenshotError: screenshotError.trim() }
        : {}),
      dataNotice: UNTRUSTED_PAGE_DATA_NOTICE,
    };
  }

  /**
   * Click, type, scroll, hover, or press on an agent's tab through the
   * extension's CDP driver (trusted input over `chrome.debugger`), which
   * shows the person the agent's pointer, a glow around the page, and a Stop
   * button while it works.
   */
  async mcpAct(
    requestedTabId: number | null,
    caller: { sessionKey?: string | null; runId?: number | null; hcTerminalId?: string | null; folder?: string | null },
    action: BrowserAction,
  ): Promise<BrowserActionResult & { dataNotice: string }> {
    const { tabId, session } = await this.resolveAgentTab(requestedTabId, caller, true);
    const label = session ? this.formatCallerAgentLabel(session) : "devhq agent";
    const result = await this.requestExtension<BrowserActionResult>("tab.act", { tabId, action, label });
    this.assertAgentUrl(tabId, result.url);
    return { ...result, tabId, dataNotice: UNTRUSTED_PAGE_DATA_NOTICE };
  }

  /**
   * The page's recent console errors and warnings (`browser_console`) or its
   * failed requests (`browser_network`), recorded passively in the page by the
   * extension. Re-sanitized here: the page wrote every word of it.
   */
  async mcpDiagnostics(
    query: DiagnosticsQuery,
    caller: { sessionKey?: string | null; runId?: number | null; hcTerminalId?: string | null; folder?: string | null },
  ): Promise<(ConsoleView | NetworkView) & { tabId: number; dataNotice: string }> {
    const { tabId } = await this.resolveAgentTab(query.tabId, caller, false);
    const raw = await this.requestExtension<unknown>("tab.diagnostics", { tabId, clear: query.clear ? query.buffer : null });
    const diagnostics = sanitizePageDiagnostics(raw);
    if (!diagnostics) {
      throw new DevhqError("The Chrome extension answered with malformed page diagnostics.", "CHROME_RPC_INVALID", {
        hint: "Reload the devhq extension (chrome://extensions) so it matches this devhq.",
      });
    }
    this.assertAgentUrl(tabId, diagnostics.url);
    return { tabId, ...diagnosticsView(diagnostics, query), dataNotice: UNTRUSTED_PAGE_DATA_NOTICE };
  }

  mcpListThreads(opts: {
    url?: string;
    ticketSlug?: string;
    status?: AnnotationThreadStatus | "answered" | "active" | "all";
    limit?: number;
  } = {}): {
    threads: AnnotationThread[];
    counts: { open: number; acknowledged: number; done: number; resolved: number; total: number };
  } {
    const status = opts.status ?? "active";
    const threads = this.threads.listThreads({ pageUrl: opts.url, ticketSlug: opts.ticketSlug, status, limit: opts.limit });
    const allForScope = this.threads.listThreads({ pageUrl: opts.url, ticketSlug: opts.ticketSlug, status: "all", limit: 1_000 });
    let open = 0;
    let acknowledged = 0;
    let done = 0;
    let resolved = 0;
    for (const t of allForScope) {
      if (t.status === "open") open++;
      else if (t.status === "acknowledged") acknowledged++;
      else if (t.status === "done") done++;
      else if (t.status === "resolved") resolved++;
    }
    return { threads, counts: { open, acknowledged, done, resolved, total: allForScope.length } };
  }

  mcpGetThread(threadId: string): { thread: AnnotationThread } {
    const thread = this.threads.getThread(threadId);
    if (!thread) {
      throw new DevhqError(`Annotation thread "${threadId}" not found.`, "THREAD_NOT_FOUND");
    }
    return { thread };
  }

  private formatCallerAgentLabel(matched: ChromeSessionSummary): string {
    return matched.role === "orchestrator" && matched.project
      ? orchestratorDisplayName(matched.project)
      : matched.ticketSlug
        ? `${matched.harness} · ${matched.ticketSlug}`
        : matched.hcAddress
          ? `${matched.harness} · ${matched.hcAddress}`
          : matched.harness;
  }

  /**
   * Create a non-pinned `note` thread (CLI/MCP path) and broadcast
   * `threads.updated` live to connected Chrome extensions and Deck.
   * When `pageUrl` is omitted, infers the app origin (`origin + "/"`) from the
   * caller session's bound Chrome tab if available, otherwise stores `""`
   * (global note). Never calls `hc.send()` (#48).
   */
  async createNoteThread(
    input: {
      body: string;
      pageUrl?: string | null;
      pageTitle?: string | null;
      ticketSlug?: string | null;
      sessionId?: string | null;
      author?: AnnotationThreadAuthor;
      authorLabel?: string | null;
      reply?: string | null;
      status?: Exclude<AnnotationThreadStatus, "resolved">;
    },
    caller: { sessionKey?: string | null; runId?: number | null; hcTerminalId?: string | null; folder?: string | null } = {},
  ): Promise<{ thread: AnnotationThread; syncedToBrowser: boolean }> {
    const body = input.body.trim();
    if (!body) {
      throw new DevhqError("Thread message cannot be empty.", "USAGE");
    }

    const effectiveCaller =
      input.sessionId?.trim() && !caller.sessionKey
        ? { ...caller, sessionKey: input.sessionId.trim() }
        : caller;

    let matched: ChromeSessionSummary | null = null;
    try {
      const sessions = await this.listSessions();
      matched = matchCallerSession(sessions, effectiveCaller);
    } catch {
      // Note thread creation still succeeds when hc session lookup is unavailable.
    }

    const resolvedSessionId = matched?.key ?? input.sessionId?.trim() ?? effectiveCaller.sessionKey?.trim() ?? null;
    const agentLabel = matched ? this.formatCallerAgentLabel(matched) : null;

    let resolvedPageUrl: string;
    if (input.pageUrl !== undefined && input.pageUrl !== null) {
      resolvedPageUrl = input.pageUrl.trim();
    } else {
      resolvedPageUrl = "";
      if (resolvedSessionId) {
        const bound = this.listBindings().find((b) => b.sessionKey === resolvedSessionId);
        const tabUrl = bound ? (this.tabs.get(bound.tabId)?.url ?? bound.url) : "";
        const origin = urlOriginOf(tabUrl);
        if (origin && isWorkspaceTabUrl(`${origin}/`, this.previewDomains)) {
          resolvedPageUrl = `${origin}/`;
        }
      }
    }

    if (resolvedPageUrl && !isWorkspaceTabUrl(resolvedPageUrl, this.previewDomains)) {
      throw new DevhqError(
        `Refusing non-local URL (${resolvedPageUrl}): note threads require a localhost, private-LAN or preview-domain URL (or empty for a global note).`,
        "NON_LOCALHOST",
      );
    }

    const author: AnnotationThreadAuthor = input.author === "agent" ? "agent" : "user";
    const authorLabel =
      input.authorLabel !== undefined
        ? input.authorLabel
        : author === "user"
          ? "via terminal"
          : agentLabel;
    const reply = input.reply?.trim() || null;

    const thread = this.threads.createThread({
      body,
      pageUrl: resolvedPageUrl,
      pageTitle: input.pageTitle ?? "",
      ticketSlug: input.ticketSlug,
      sessionId: resolvedSessionId,
      author,
      authorLabel,
      reply,
      replyAuthorLabel: reply ? agentLabel : null,
      status: input.status,
      now: this.now(),
    });
    this.broadcastThreads();
    logInfo("chrome", "thread_note_created", {
      threadId: thread.id,
      status: thread.status,
      pageKey: thread.pageKey,
      ticketSlug: thread.ticketSlug,
      hasReply: Boolean(reply),
      connected: this.isConnected(),
    });
    return { thread, syncedToBrowser: this.isConnected() };
  }

  /**
   * Attach an agent or terminal-user reply to an annotation thread (CLI/MCP path).
   * Supports atomic `userReply` + agent reply in one call, transitions status
   * cleanly, and pushes `threads.updated` live to connected Chrome extensions
   * without ever calling `hc.send()`.
   */
  async mcpReplyThread(
    threadId: string,
    message: string,
    caller: { sessionKey?: string | null; runId?: number | null; hcTerminalId?: string | null; folder?: string | null },
    opts: {
      ticketSlug?: string | null;
      status?: Exclude<AnnotationThreadStatus, "resolved">;
      author?: AnnotationThreadAuthor;
      authorLabel?: string | null;
      userReply?: string | null;
      userAuthorLabel?: string | null;
    } = {},
  ): Promise<{ thread: AnnotationThread; syncedToBrowser: boolean }> {
    const author: AnnotationThreadAuthor = opts.author === "user" ? "user" : "agent";
    const userReply = opts.userReply?.trim() || null;
    if (author === "user" && userReply) {
      throw new DevhqError('Cannot combine author "user" with userReply.', "USAGE");
    }

    let authorLabel: string | null = null;
    if (author === "user") {
      authorLabel = opts.authorLabel?.trim() || "via terminal";
    } else {
      try {
        const sessions = await this.listSessions();
        const matched = matchCallerSession(sessions, caller);
        if (matched) {
          authorLabel = this.formatCallerAgentLabel(matched);
        }
      } catch {
        // Agent replies still succeed when hc session lookup is unavailable.
      }
    }
    const thread = this.threads.addReply(threadId, {
      author,
      body: message,
      authorLabel,
      ...(userReply ? { userReply, userAuthorLabel: opts.userAuthorLabel } : {}),
      ...(opts.ticketSlug !== undefined ? { ticketSlug: opts.ticketSlug } : {}),
      ...(opts.status !== undefined ? { status: opts.status } : {}),
      now: this.now(),
    });
    this.broadcastThreads();
    logInfo("chrome", author === "user" ? "thread_user_terminal_replied" : "thread_agent_replied", {
      threadId: thread.id,
      status: thread.status,
      author,
      authorLabel,
      hasUserReply: Boolean(userReply),
      ticketSlug: thread.ticketSlug,
      connected: this.isConnected(),
    });
    return { thread, syncedToBrowser: this.isConnected() };
  }

  mcpMarkDone(threadId: string): { thread: AnnotationThread; syncedToBrowser: boolean } {
    const thread = this.markThreadDone(threadId);
    logInfo("chrome", "thread_marked_done", { threadId: thread.id, connected: this.isConnected() });
    return { thread, syncedToBrowser: this.isConnected() };
  }

  mcpLinkThread(threadId: string, ticketSlug: string | null): { thread: AnnotationThread; syncedToBrowser: boolean } {
    const thread = this.linkThreadToTicket(threadId, ticketSlug);
    logInfo("chrome", "thread_ticket_linked", { threadId: thread.id, ticketSlug: thread.ticketSlug, connected: this.isConnected() });
    return { thread, syncedToBrowser: this.isConnected() };
  }

  mcpResolveThread(threadId: string, reopen = false): { thread: AnnotationThread; syncedToBrowser: boolean } {
    const thread = reopen ? this.reopenThread(threadId) : this.resolveThread(threadId);
    return { thread, syncedToBrowser: this.isConnected() };
  }

  async statusSnapshot() {
    const [live, terminalBackend] = await Promise.all([
      this.readLiveFacts()
        .then((facts) => ({ sessions: this.resolvedFrom(facts).map((r) => r.summary), sea: this.seaFrom(facts), workspaces: this.workspacesFrom(facts) }))
        .catch(() => ({ sessions: [] as ChromeSessionSummary[], sea: null, workspaces: [] as ChromeWorkspaceEntry[] })),
      this.readTerminalBackendInfo().catch(() => null),
    ]);
    const { sessions, sea, workspaces } = live;
    const allThreads = this.threads.listThreads({ includeResolved: true });
    return {
      connected: this.isConnected(),
      clientCount: this.clients.size,
      terminalBackend,
      tabs: this.listTabs(),
      bindings: this.listBindings(),
      sessions,
      sea,
      workspaces,
      previewDomains: this.previewDomains,
      projects: this.listRegisteredProjects(),
      tickets: this.listTicketSummaries(),
      activeThreadCount: allThreads.filter((t) => t.status !== "resolved").length,
    };
  }

  stop(): void {
    this.stopped = true;
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
    this.stopCredentialWatcher();
    this.stopThreadsWatcher();
    this.stopFeed?.();
    this.stopFeed = null;
    this.rejectAllPendingRpcs("devhq serve stopped.");
    for (const s of [...this.revocableSockets.values()]) s.revoke("server stopping");
    this.revocableSockets.clear();
    for (const c of this.clients.values()) c.close(1001, "server stopping");
    this.clients.clear();
  }

  // ── Internal event subscription ─────────────────────────────────────────

  /**
   * A string that moves when what threads.updated carries does: a ticket,
   * or a task (every write to one sets its updated_at, or adds or removes
   * it). `devhq task` and the agents' task_* tools write tasks from other
   * processes, past this bridge: this poll is how the Side Panel hears.
   */
  private readThreadsMark(): string | null {
    try {
      const row = getDb()
        .query(
          `SELECT (SELECT COUNT(*) || '.' || COALESCE(MAX(updated_at), 0) || '.' || COALESCE(MAX(id), 0) FROM tickets)
             || '|' || (SELECT COUNT(*) || '.' || COALESCE(MAX(updated_at), 0) FROM tasks) AS mark`,
        )
        .get() as { mark?: string } | null;
      return typeof row?.mark === "string" ? row.mark : null;
    } catch {
      return null;
    }
  }

  private ensureThreadsWatcher(): void {
    if (this.threadsPollTimer || this.stopped) return;
    this.lastThreadsMark = this.readThreadsMark();
    this.threadsPollTimer = setInterval(() => {
      if (this.stopped || this.clients.size === 0) return;
      const next = this.readThreadsMark();
      if (next !== null && this.lastThreadsMark !== null && next !== this.lastThreadsMark) {
        this.lastThreadsMark = next;
        this.broadcastThreads(false);
      } else if (next !== null && this.lastThreadsMark === null) {
        this.lastThreadsMark = next;
      }
    }, THREADS_POLL_MS);
    this.threadsPollTimer.unref?.();
  }

  private stopThreadsWatcher(): void {
    if (!this.threadsPollTimer) return;
    clearInterval(this.threadsPollTimer);
    this.threadsPollTimer = null;
    this.lastThreadsMark = null;
  }

  private ensureFeed(): void {
    if (this.stopFeed || this.stopped) return;
    this.stopFeed = this.feed((event) => this.onTerminalEvent(event));
  }

  private onTerminalEvent(event: TerminalEvent): void {
    if (event.kind === "heartbeat") return;
    this.scheduleSessionBroadcast();
  }

  private scheduleSessionBroadcast(): void {
    if (this.refreshTimer || this.stopped || this.clients.size === 0) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.broadcastSessions();
    }, REFRESH_DEBOUNCE_MS);
  }

  private async broadcastSessions(): Promise<void> {
    if (this.stopped || this.clients.size === 0) return;
    if (this.refreshing) {
      this.refreshAgain = true;
      return;
    }
    this.refreshing = true;
    try {
      const facts = await this.readLiveFacts();
      this.broadcast({ type: "sessions.updated", sessions: this.resolvedFrom(facts).map((r) => r.summary), projects: this.listRegisteredProjects() });
      this.broadcast({ type: "sea.updated", sea: this.seaFrom(facts), workspaces: this.workspacesFrom(facts), previewDomains: this.previewDomains });
    } catch (err) {
      logWarn("chrome", "sessions_broadcast_failed", toErrorPayload(err));
    } finally {
      this.refreshing = false;
      if (this.refreshAgain && !this.stopped && this.clients.size > 0) {
        this.refreshAgain = false;
        this.scheduleSessionBroadcast();
      }
    }
  }

  private broadcastBindings(): void {
    this.broadcast({ type: "bindings.updated", bindings: this.listBindings() });
  }

  private broadcastThreads(notifyHub = true): void {
    const threads = this.threads.listThreads({ includeResolved: true });
    const tasks = this.listTaskSummaries();
    const tickets = this.listTicketSummaries(tasks);
    this.lastThreadsMark = this.readThreadsMark();
    this.broadcast({
      type: "threads.updated",
      threads,
      tickets,
      tasks,
    });
    // The sea counts tickets and threads: it follows, debounced with the sessions' own refresh.
    this.scheduleSessionBroadcast();
    if (notifyHub) this.onThreadsChanged?.();
  }

  private broadcast(msg: ServerMessage): void {
    for (const c of this.clients.values()) c.push(msg);
  }

  private rejectAllPendingRpcs(reason: string): void {
    for (const [id, pending] of this.pendingRpcs) {
      clearTimeout(pending.timer);
      pending.reject(new DevhqError(reason, "CHROME_DISCONNECTED"));
      this.pendingRpcs.delete(id);
    }
  }
}
