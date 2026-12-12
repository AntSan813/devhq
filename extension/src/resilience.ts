/**
 * Pure, DOM-free resilience helpers for devhq Canvas's MV3 service worker and
 * Side Panel: terminal WebSocket reuse/backoff, MV3 port reconnect/queuing,
 * multi-window active-tab fallback, tab-session pruning guard, and server
 * reconnect binding resync.
 */
import {
  isLocalOrLanHost,
  isWorkspaceTabUrl,
  matchPreviewDomain,
  normalizePageKey,
  previewDomainPatterns,
  type ChromeBinding,
  type ChromeSessionSummary,
  type ChromeTab,
  type ElementRect,
  type ElementTarget,
} from "../../src/core/chrome-protocol";
import type { AnnotationSendResponse, ConnectionStatus, SavedAnnotationDraft } from "./messages";

export const WS_READY_CONNECTING = 0;
export const WS_READY_OPEN = 1;
export const WS_READY_CLOSING = 2;
export const WS_READY_CLOSED = 3;

export const TERM_RECONNECT_DELAYS_MS = [400, 1000, 2000, 4000] as const;
export const PORT_RECONNECT_DELAYS_MS = [150, 500, 1500] as const;
export const PORT_QUEUE_MAX = 64;

/** Exponential backoff for unexpected live-terminal WebSocket disconnects (`400ms -> 1s -> 2s -> 4s` cap). */
export function termReconnectDelayMs(attempt: number): number {
  const idx = Math.min(Math.max(0, Math.floor(attempt)), TERM_RECONNECT_DELAYS_MS.length - 1);
  return TERM_RECONNECT_DELAYS_MS[idx];
}

/** Warn on initial terminal reconnect attempts; escalate to error once retries hit the cap. */
export function termReconnectStatusTone(attempt: number): "warn" | "error" {
  return attempt >= TERM_RECONNECT_DELAYS_MS.length - 1 ? "error" : "warn";
}

export interface LiveTermAttachCheck {
  existing: {
    sessionKey: string;
    target: string;
    readyState: number;
    autoReconnectBlocked: boolean;
  } | null;
  nextSessionKey: string;
  nextTarget: string;
  force?: boolean;
}

/**
 * Decide whether `attachLiveTerminal` should reuse the current socket, stay put
 * on a server-refused/ended session, or open a fresh WebSocket.
 *
 * Only `OPEN` or `CONNECTING` sockets for the same session/target are reused;
 * `CLOSING` and `CLOSED` sockets are NEVER short-circuited unless auto-reconnect
 * was explicitly blocked (`refused` / `ended`) and the attach wasn't forced.
 */
export function decideLiveTermAttachAction(opts: LiveTermAttachCheck): "reuse" | "skip_blocked" | "attach" {
  const { existing, nextSessionKey, nextTarget, force } = opts;
  if (!existing) return "attach";
  if (existing.sessionKey !== nextSessionKey || existing.target !== nextTarget) return "attach";
  if (!force && (existing.readyState === WS_READY_OPEN || existing.readyState === WS_READY_CONNECTING)) {
    return "reuse";
  }
  if (!force && existing.autoReconnectBlocked) {
    return "skip_blocked";
  }
  return "attach";
}

/** Whether an unexpected terminal WebSocket close should schedule automatic reconnect. */
export function shouldAutoReconnectTerminal(opts: {
  detached: boolean;
  autoReconnectBlocked: boolean;
  connection: ConnectionStatus | null | undefined;
  selectedSessionKey: string | null;
  selectedSessionControllable: boolean;
  termSessionKey: string;
}): boolean {
  if (opts.detached || opts.autoReconnectBlocked) return false;
  if (opts.connection !== "connected") return false;
  if (!opts.selectedSessionControllable) return false;
  return opts.selectedSessionKey === opts.termSessionKey;
}

/** Short backoff for MV3 Side Panel runtime port reconnects (`150ms -> 500ms -> 1500ms` cap). */
export function portReconnectDelayMs(attempt: number): number {
  const idx = Math.min(Math.max(0, Math.floor(attempt)), PORT_RECONNECT_DELAYS_MS.length - 1);
  return PORT_RECONNECT_DELAYS_MS[idx];
}

/** Queue an outbound Side Panel message while disconnected, deduplicating redundant `STATE_GET` and capping length. */
export function enqueuePanelMessage<T extends { type: string }>(
  queue: readonly T[],
  msg: T,
  maxLen = PORT_QUEUE_MAX,
): T[] {
  if (msg.type === "STATE_GET" && queue.some((m) => m.type === "STATE_GET")) {
    return [...queue];
  }
  const next = [...queue, msg];
  if (next.length > maxLen) {
    return next.slice(next.length - maxLen);
  }
  return next;
}

export interface TabCandidate {
  id?: number;
  windowId?: number;
  url?: string;
  pendingUrl?: string;
  title?: string;
  active?: boolean;
}

/**
 * Select the active browser tab stably across multi-window focus changes and
 * DevTools / Side Panel focus shifts:
 * 1. Active tab in `preferredWindowId` (from `onActivated` / `onFocusChanged`),
 * 2. Active tab in `lastFocusedWindow`,
 * 3. Previously active tab if it is still open in `allTabs`,
 * 4. Any active tab in `allTabs`.
 */
export function selectActiveTabCandidate<T extends TabCandidate>(opts: {
  allTabs: readonly T[];
  lastFocusedTabs: readonly T[];
  preferredWindowId?: number;
  previousActiveTabId: number | null;
}): T | null {
  if (typeof opts.preferredWindowId === "number") {
    const inPreferred = opts.allTabs.find((t) => t.active === true && t.windowId === opts.preferredWindowId);
    if (inPreferred) return inPreferred;
  }
  if (opts.lastFocusedTabs.length > 0 && opts.lastFocusedTabs[0]) {
    return opts.lastFocusedTabs[0];
  }
  if (typeof opts.previousActiveTabId === "number") {
    const prevStillOpen = opts.allTabs.find((t) => t.id === opts.previousActiveTabId);
    if (prevStillOpen) return prevStillOpen;
  }
  return opts.allTabs.find((t) => t.active === true) ?? null;
}

/**
 * Prune closed tabs from `tabSessions`, strictly gated on `storageLoaded` so a
 * tab event firing during MV3 bootstrap can never wipe session storage before
 * it finishes loading.
 */
export function pruneClosedTabSessions(
  tabSessions: Readonly<Record<number, string>>,
  openTabIds: ReadonlySet<number>,
  storageLoaded: boolean,
): { tabSessions: Record<number, string>; pruned: boolean } {
  if (!storageLoaded || openTabIds.size === 0) {
    return { tabSessions: { ...tabSessions }, pruned: false };
  }
  let pruned = false;
  const next: Record<number, string> = {};
  for (const [k, v] of Object.entries(tabSessions)) {
    const id = Number(k);
    if (openTabIds.has(id)) next[id] = v;
    else pruned = true;
  }
  return { tabSessions: next, pruned };
}

export interface BindingResyncEntry {
  tabId: number;
  sessionKey: string;
  url: string;
  title: string;
}

/**
 * Compute workspace-tab (local/LAN or preview-domain) user bindings to re-send
 * to `devhq serve` after `welcome` (e.g. following a server restart whose
 * in-memory bindings map starts empty). Only resyncs tabs whose resolved
 * session is currently live and that lack a live user binding on the server.
 */
export function computeBindingsToResync(opts: {
  allowedTabs: readonly ChromeTab[];
  serverBindings: readonly Pick<ChromeBinding, "tabId" | "sessionKey" | "boundBy">[];
  tabSessions: Readonly<Record<number, string>>;
  preferredSessions: Readonly<Record<string, string>>;
  sessions: readonly Pick<ChromeSessionSummary, "key">[];
  previewDomains?: readonly string[];
}): BindingResyncEntry[] {
  const liveKeys = new Set(opts.sessions.map((s) => s.key));
  const serverUserBound = new Set(
    opts.serverBindings
      .filter((b) => b.boundBy === "user" && liveKeys.has(b.sessionKey))
      .map((b) => b.tabId),
  );

  const out: BindingResyncEntry[] = [];
  for (const tab of opts.allowedTabs) {
    if (!tab.url || !isWorkspaceTabUrl(tab.url, opts.previewDomains)) continue;
    if (serverUserBound.has(tab.tabId)) continue;

    let sessionKey: string | null = null;
    const fromTab = opts.tabSessions[tab.tabId];
    if (fromTab && liveKeys.has(fromTab)) {
      sessionKey = fromTab;
    } else {
      try {
        const origin = new URL(tab.url).origin;
        const fromOrigin = opts.preferredSessions[origin];
        if (fromOrigin && liveKeys.has(fromOrigin)) {
          sessionKey = fromOrigin;
        }
      } catch {
        // Ignore malformed URL.
      }
    }

    if (sessionKey) {
      out.push({
        tabId: tab.tabId,
        sessionKey,
        url: tab.url,
        title: tab.title,
      });
    }
  }
  return out;
}

// ── Persistent per-(tabId, pageKey) annotation draft helpers ────────────────

export const ANNOTATION_DRAFT_TTL_MS = 30 * 60 * 1000;

export function draftStorageKey(tabId: number, pageKey: string): string {
  return `${tabId}::${normalizePageKey(pageKey)}`;
}

export function parseDraftStorageKey(key: string): { tabId: number; pageKey: string } | null {
  const sep = key.indexOf("::");
  if (sep <= 0) return null;
  const tabId = Number(key.slice(0, sep));
  const pageKey = key.slice(sep + 2);
  if (!Number.isInteger(tabId) || tabId < 0 || !pageKey) return null;
  return { tabId, pageKey };
}

function isValidRect(raw: unknown): raw is ElementRect {
  if (!raw || typeof raw !== "object") return false;
  const r = raw as Record<string, unknown>;
  return (
    typeof r.x === "number" &&
    Number.isFinite(r.x) &&
    typeof r.y === "number" &&
    Number.isFinite(r.y) &&
    typeof r.width === "number" &&
    Number.isFinite(r.width) &&
    typeof r.height === "number" &&
    Number.isFinite(r.height)
  );
}

export function newDraftId(): string {
  return `draft-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** A bounded memory of ids, forgetting the oldest first. */
export interface RecentIds {
  add(id: string): void;
  has(id: string): boolean;
}

export function createRecentIds(limit = 50): RecentIds {
  const ids = new Set<string>();
  return {
    add(id) {
      ids.delete(id);
      ids.add(id);
      while (ids.size > limit) ids.delete(ids.values().next().value as string);
    },
    has: (id) => ids.has(id),
  };
}

/**
 * Whether a saved draft may (re)open the annotate popover. Never while a send
 * is in flight (the popover is only hidden for the screenshot), never for a
 * draft already sent (a sync that raced the send still carries it), and never
 * over a popover the user is typing in.
 */
export function mayRestoreDraft(
  draft: Pick<SavedAnnotationDraft, "draftId">,
  state: { sending: boolean; popoverOpen: boolean; sentDraftIds: Pick<RecentIds, "has"> },
): boolean {
  return !state.sending && !state.popoverOpen && !state.sentDraftIds.has(draft.draftId);
}

/**
 * The background's record of page comments by draft id. A second Send of a
 * draft already in flight joins it rather than sending again; a draft once
 * sent stays `withheld`, so neither a sync racing the send nor a late save
 * brings it back into the page.
 */
export interface AnnotationSendLedger {
  send(draftId: string, start: () => Promise<AnnotationSendResponse>): Promise<AnnotationSendResponse>;
  wasSent(draftId: string): boolean;
  withheld(draftId: string): boolean;
}

export function createAnnotationSendLedger(): AnnotationSendLedger {
  const inFlight = new Map<string, Promise<AnnotationSendResponse>>();
  const sent = createRecentIds();
  return {
    send(draftId, start) {
      const joined = inFlight.get(draftId);
      if (joined) return joined;
      const sending = start()
        .then((res) => {
          if (res.ok) sent.add(draftId);
          return res;
        })
        .finally(() => inFlight.delete(draftId));
      inFlight.set(draftId, sending);
      return sending;
    },
    wasSent: (draftId) => sent.has(draftId),
    withheld: (draftId) => inFlight.has(draftId) || sent.has(draftId),
  };
}

/** A saved draft the background may hand back to its page: none whose comment is in flight or sent. */
export function restorableDraft(
  draft: SavedAnnotationDraft | null,
  withheld: (draftId: string) => boolean,
): SavedAnnotationDraft | null {
  return draft && !withheld(draft.draftId) ? draft : null;
}

/** Validate and normalize a raw stored draft object; returns null if malformed. */
export function normalizeAnnotationDraft(raw: unknown): SavedAnnotationDraft | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const d = raw as Record<string, unknown>;
  const pageKey = typeof d.pageKey === "string" ? normalizePageKey(d.pageKey) : "";
  if (!pageKey) return null;
  const kind = d.kind === "element" || d.kind === "group" || d.kind === "region" ? d.kind : null;
  if (!kind) return null;
  if (!isValidRect(d.regionRect)) return null;
  const elements = Array.isArray(d.elements) ? (d.elements.filter((el) => el && typeof el === "object") as ElementTarget[]) : [];
  if (kind !== "region" && elements.length === 0) return null;
  const note = typeof d.note === "string" ? d.note : "";
  const includeScreenshot = typeof d.includeScreenshot === "boolean" ? d.includeScreenshot : true;
  const updatedAt = typeof d.updatedAt === "number" && Number.isFinite(d.updatedAt) ? d.updatedAt : Date.now();
  const draftId = typeof d.draftId === "string" && d.draftId ? d.draftId : newDraftId();
  return {
    draftId,
    pageKey,
    kind,
    elements,
    regionRect: {
      x: Math.round(d.regionRect.x),
      y: Math.round(d.regionRect.y),
      width: Math.round(d.regionRect.width),
      height: Math.round(d.regionRect.height),
    },
    note,
    includeScreenshot,
    updatedAt,
  };
}

export function upsertAnnotationDraft(
  drafts: Readonly<Record<string, SavedAnnotationDraft>>,
  tabId: number,
  draft: SavedAnnotationDraft,
): Record<string, SavedAnnotationDraft> {
  if (!Number.isInteger(tabId) || tabId < 0) return { ...drafts };
  const clean = normalizeAnnotationDraft(draft);
  if (!clean) return { ...drafts };
  return {
    ...drafts,
    [draftStorageKey(tabId, clean.pageKey)]: clean,
  };
}

export function clearAnnotationDraft(
  drafts: Readonly<Record<string, SavedAnnotationDraft>>,
  tabId: number,
  pageKey?: string,
): { drafts: Record<string, SavedAnnotationDraft>; changed: boolean } {
  const next: Record<string, SavedAnnotationDraft> = {};
  const targetKey = pageKey ? draftStorageKey(tabId, pageKey) : null;
  let changed = false;
  for (const [k, v] of Object.entries(drafts)) {
    if (targetKey) {
      if (k === targetKey) {
        changed = true;
        continue;
      }
    } else {
      const parsed = parseDraftStorageKey(k);
      if (parsed && parsed.tabId === tabId) {
        changed = true;
        continue;
      }
    }
    next[k] = v;
  }
  return { drafts: next, changed };
}

export function getAnnotationDraft(
  drafts: Readonly<Record<string, SavedAnnotationDraft>>,
  tabId: number | undefined,
  pageUrlOrKey: string | null | undefined,
  now = Date.now(),
  ttlMs = ANNOTATION_DRAFT_TTL_MS,
): SavedAnnotationDraft | null {
  if (typeof tabId !== "number" || !Number.isInteger(tabId) || tabId < 0 || !pageUrlOrKey) return null;
  const pageKey = normalizePageKey(pageUrlOrKey);
  if (!pageKey) return null;
  const found = drafts[draftStorageKey(tabId, pageKey)];
  if (!found) return null;
  if (now - found.updatedAt > ttlMs) return null;
  return found;
}

/** Return the matching non-expired draft to restore when a workspace tab (local/LAN or preview-domain) finishes loading (`status === "complete"`). */
export function shouldRestoreDraftOnComplete(
  drafts: Readonly<Record<string, SavedAnnotationDraft>>,
  tabId: number,
  tabUrl: string | null | undefined,
  opts: { previewDomains?: readonly string[]; now?: number; ttlMs?: number } = {},
): SavedAnnotationDraft | null {
  if (!tabUrl || !isWorkspaceTabUrl(tabUrl, opts.previewDomains)) return null;
  return getAnnotationDraft(drafts, tabId, tabUrl, opts.now ?? Date.now(), opts.ttlMs ?? ANNOTATION_DRAFT_TTL_MS);
}

/**
 * Prune expired drafts and (once `storageLoaded` is true) drafts belonging to
 * closed tabs, matching `pruneClosedTabSessions`'s bootstrap safety guard.
 */
export function pruneAnnotationDrafts(
  drafts: Readonly<Record<string, SavedAnnotationDraft>>,
  opts: {
    openTabIds?: ReadonlySet<number>;
    storageLoaded: boolean;
    now?: number;
    ttlMs?: number;
  },
): { drafts: Record<string, SavedAnnotationDraft>; pruned: boolean } {
  const now = opts.now ?? Date.now();
  const ttlMs = opts.ttlMs ?? ANNOTATION_DRAFT_TTL_MS;
  const checkTabs = Boolean(opts.storageLoaded && opts.openTabIds && opts.openTabIds.size > 0);
  const next: Record<string, SavedAnnotationDraft> = {};
  let pruned = false;
  for (const [k, raw] of Object.entries(drafts)) {
    const parsed = parseDraftStorageKey(k);
    const clean = normalizeAnnotationDraft(raw);
    if (!parsed || !clean || now - clean.updatedAt > ttlMs) {
      pruned = true;
      continue;
    }
    if (checkTabs && !opts.openTabIds!.has(parsed.tabId)) {
      pruned = true;
      continue;
    }
    next[draftStorageKey(parsed.tabId, clean.pageKey)] = clean;
  }
  return { drafts: next, pruned };
}

// ── Screenshot permission & error-reporting helpers ─────────────────────────

/**
 * Narrowest Chrome MV3 `optional_host_permissions` origin set that Chromium's
 * `chrome.tabs.captureVisibleTab()` accepts across reloads, navigations, and
 * `browser_snapshot` without a fresh toolbar `activeTab` click.
 * (Verified against Chromium 1255: scheme-wide http/https wildcards are rejected.)
 */
export const SCREENSHOT_PERMISSION_ORIGINS = ["<all_urls>"] as const;

/**
 * A least-privilege Chrome host permission, asked for inside a click: `origins`
 * when it is requested, `preferred` (the one the page's scheme needs) when it
 * is checked, `label` where a toast names it.
 */
export interface HostGrant {
  label: string;
  preferred: string;
  origins: string[];
}

/** The grant for one loopback or private-LAN host, under both schemes. */
export function lanHostGrant(host: string, scheme: "http:" | "https:" = "http:"): HostGrant {
  const inUrl = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return { label: host, preferred: `${scheme}//${inUrl}/*`, origins: [`http://${inUrl}/*`, `https://${inUrl}/*`] };
}

/**
 * The host permission annotating `rawUrl` needs short of `<all_urls>`: its
 * own host's when it is loopback or the private LAN, else every subdomain of
 * the hub's preview domain it is on (so one grant covers each workspace's
 * preview host). Null for any other page.
 */
export function annotateHostGrant(rawUrl: string, previewDomains: readonly string[]): HostGrant | null {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (isLocalOrLanHost(host)) return lanHostGrant(host, u.protocol);
  const domain = matchPreviewDomain(host, previewDomains);
  return domain ? { label: `*.${domain}`, preferred: `${u.protocol}//*.${domain}/*`, origins: previewDomainPatterns(domain) } : null;
}

export type CaptureTabResult =
  | { ok: true; dataUrl: string }
  | { ok: false; reason: string };

/** Turn a raw `captureVisibleTab` / capture-guard failure into an actionable user warning. */
export function formatScreenshotCaptureWarning(reason: string): string {
  const clean = reason.trim() || "Screenshot capture failed.";
  if (/<all_urls>|activeTab|permission/i.test(clean)) {
    return `${clean} — click Annotate or Enable screenshots in Settings.`;
  }
  return clean;
}

// ── Live terminal resize-gating helper ──────────────────────────────────────

export interface TermGridSize {
  cols: number;
  rows: number;
}

/**
 * Decide whether the Side Panel should send `{ type: "resize" }` (`SIGWINCH`)
 * to Herdr Core for `mine`: returns `false` when `mine` is unavailable, when
 * Herdr's current `grid` already matches `mine`, or when an identical resize
 * is already in flight (`pendingResize`). Prevents spurious `SIGWINCH` redraws
 * when focusing the terminal to type or right after pasting an image.
 */
export function shouldSendTermResize(
  grid: TermGridSize | null,
  mine: TermGridSize | null,
  pendingResize: TermGridSize | null = null,
): boolean {
  if (!mine || !Number.isInteger(mine.cols) || !Number.isInteger(mine.rows) || mine.cols < 2 || mine.rows < 2) {
    return false;
  }
  if (grid && grid.cols === mine.cols && grid.rows === mine.rows) {
    return false;
  }
  if (pendingResize && pendingResize.cols === mine.cols && pendingResize.rows === mine.rows) {
    return false;
  }
  return true;
}
