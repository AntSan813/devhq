/**
 * Pure formatting and filtering helpers for persistent Chrome Canvas annotation
 * threads, shared by the content script overlay, Side Panel UI, and unit tests.
 */
import {
  normalizePageKey,
  type AnnotationThread,
  type AnnotationThreadMessage,
  type ChromeSessionSummary,
  type ChromeTaskAction,
  type ChromeTaskSummary,
  type ChromeTicketSummary,
  type ChromeWorkspaceEntry,
} from "../../src/core/chrome-protocol";
import { stripMarkdownInline } from "../../src/core/markdown";
import { pinTipBounds } from "./dom-extract";

export function threadTargetLabel(t: AnnotationThread): string {
  if (t.kind === "note") return "Note";
  if (t.kind === "region") {
    return `Region (${Math.round(t.anchor.rect.width)}×${Math.round(t.anchor.rect.height)})`;
  }
  const base = t.selector ?? t.anchor.tag ?? "element";
  const comps = t.anchor.reactComponents;
  if (comps && comps.length > 0) {
    return `<${comps[comps.length - 1]}> ${base}`;
  }
  return base;
}

/** Human-readable author attribution for message timelines (`You`, `You · via terminal`, `Agent`, `Agent · ...`). */
export function formatThreadMessageAuthor(
  m: Pick<AnnotationThreadMessage, "author" | "authorLabel">,
): string {
  if (m.author === "user") {
    return m.authorLabel ? `You · ${m.authorLabel}` : "You";
  }
  return m.authorLabel ? `Agent · ${m.authorLabel}` : "Agent";
}

/** Human-readable status pill label for the 4-state Canvas thread lifecycle. */
export function threadStatusLabel(status: AnnotationThread["status"]): string {
  switch (status) {
    case "done":
      return "Ready";
    case "acknowledged":
      return "In progress";
    case "resolved":
      return "Resolved";
    default:
      return "Open";
  }
}

/** Sort priority for active threads: Ready (`done`) first, then In progress (`acknowledged`), then Open. */
export function threadStatusRank(status: AnnotationThread["status"]): number {
  switch (status) {
    case "done":
      return 0;
    case "acknowledged":
      return 1;
    case "open":
      return 2;
    default:
      return 3;
  }
}

/**
 * Primary readable headline for a thread card: the user's original annotation
 * comment (first user message body), falling back to the target selector label.
 */
export function threadHeadline(t: AnnotationThread): string {
  const firstUser = t.messages.find((m) => m.author === "user") ?? t.messages[0];
  return stripMarkdownInline(firstUser?.body ?? "") || threadTargetLabel(t);
}

// ── Queued comments: saved while their session waited on a prompt, sent only by his Send (#48) ──

/** What the page and panel say when a comment is saved but not sent. */
export const QUEUED_HINT = "Saved & queued — approve the prompt in the Side Panel to send.";

/** Why a queued thread's Send waits, while its session still sits on a prompt. */
export const QUEUED_SEND_BLOCKED_TITLE = "Approve the blocked prompt first";

export function isQueuedThread(t: Pick<AnnotationThread, "deliveryState">): boolean {
  return t.deliveryState === "queued";
}

/** `sessionKey`'s threads still waiting for his Send, oldest first: the order they were written. */
export function queuedThreadsForSession(threads: readonly AnnotationThread[], sessionKey: string): AnnotationThread[] {
  return threads
    .filter((t) => isQueuedThread(t) && t.sessionId === sessionKey)
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

/** Whether a queued thread's Send must wait: its session is still blocked on a prompt (the hub would refuse it). */
export function queuedSendBlocked(t: Pick<AnnotationThread, "sessionId">, sessions: readonly Pick<ChromeSessionSummary, "key" | "status">[]): boolean {
  return sessions.some((s) => s.key === t.sessionId && s.status === "blocked");
}

/** The bar offered right after he answers a prompt that has comments queued behind it. */
export function queuedReadyText(count: number): string {
  return `Prompt answered — ${count} queued comment${count === 1 ? "" : "s"} ready`;
}

/**
 * Deterministic 1-based `#1`, `#2`, `#3`, … pin numbering for all non-resolved
 * threads on the same normalized `pageKey`, sorted strictly by `createdAt ASC, id ASC`
 * so pin numbers never reshuffle when replies or status updates arrive.
 */
export function pageThreadIndexMap(
  threads: readonly AnnotationThread[],
  pageUrl: string | null | undefined,
): Map<string, number> {
  const map = new Map<string, number>();
  if (!pageUrl) return map;
  const key = normalizePageKey(pageUrl);
  if (!key) return map;
  const matching = threads
    .filter((t) => t.kind !== "note" && t.status !== "resolved" && t.pageKey === key)
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  for (let i = 0; i < matching.length; i++) {
    map.set(matching[i].id, i + 1);
  }
  return map;
}

/** The scopes he picks in Threads: this page, or this app (each app stays isolated; there is no all-apps view). */
export type ThreadScope = "page" | "app";
/** What a list is filtered by: his scope on a local page, every thread when the tab is no app ("all"). */
export type ThreadScopeFilter = ThreadScope | "all";
export type ThreadViewMode = "list" | "ticket";

export interface TicketThreadGroup {
  ticketSlug: string | null;
  ticket: ChromeTicketSummary | null;
  threads: AnnotationThread[];
  readyCount: number;
  totalCount: number;
}

/** Human-readable ticket status label for Canvas pills and ticket group headers. */
export function formatTicketStatusLabel(status: string): string {
  switch (status.trim().toLowerCase()) {
    case "inbox":
      return "Inbox";
    case "refined":
      return "Refined";
    case "in_progress":
      return "In progress";
    case "in_review":
      return "In review";
    case "blocked":
      return "Blocked";
    case "done":
      return "Done";
    case "archived":
      return "Archived";
    default: {
      const cleaned = status.trim().replace(/_/g, " ");
      return cleaned ? cleaned.charAt(0).toUpperCase() + cleaned.slice(1) : "Open";
    }
  }
}

/**
 * Group annotation threads by linked ticket slug with live ticket metadata and
 * `readyCount / totalCount` progress (counting both `done` and `resolved`
 * threads as ready). Linked ticket groups sort by highest thread urgency
 * (`done` -> `acknowledged` -> `open` -> `resolved`), then newest activity,
 * then slug; unlinked threads (`ticketSlug === null`) always trail last.
 */
export function groupThreadsByTicket(
  threads: readonly AnnotationThread[],
  tickets: readonly ChromeTicketSummary[] = [],
): TicketThreadGroup[] {
  const ticketMap = new Map<string, ChromeTicketSummary>();
  for (const tk of tickets) {
    if (tk.slug) ticketMap.set(tk.slug, tk);
  }

  const linkedBuckets = new Map<string, AnnotationThread[]>();
  const unlinked: AnnotationThread[] = [];
  for (const t of threads) {
    const slug = t.ticketSlug?.trim() || null;
    if (!slug) {
      unlinked.push(t);
    } else {
      const list = linkedBuckets.get(slug);
      if (list) list.push(t);
      else linkedBuckets.set(slug, [t]);
    }
  }

  const toGroup = (slug: string | null, items: AnnotationThread[]): TicketThreadGroup => {
    let readyCount = 0;
    for (const t of items) {
      if (t.status === "done" || t.status === "resolved") readyCount++;
    }
    return {
      ticketSlug: slug,
      ticket: slug ? (ticketMap.get(slug) ?? null) : null,
      threads: items,
      readyCount,
      totalCount: items.length,
    };
  };

  const groupMeta = [...linkedBuckets.entries()].map(([slug, items]) => {
    let minRank = 99;
    let maxUpdatedAt = 0;
    for (const t of items) {
      const r = threadStatusRank(t.status);
      if (r < minRank) minRank = r;
      if (t.updatedAt > maxUpdatedAt) maxUpdatedAt = t.updatedAt;
    }
    return { slug, minRank, maxUpdatedAt, group: toGroup(slug, items) };
  });

  groupMeta.sort(
    (a, b) =>
      a.minRank - b.minRank ||
      b.maxUpdatedAt - a.maxUpdatedAt ||
      a.slug.localeCompare(b.slug),
  );

  const out = groupMeta.map((g) => g.group);
  if (unlinked.length > 0) {
    out.push(toGroup(null, unlinked));
  }
  return out;
}

/** Normalized lowercase URL origin (`http://192.168.0.10:8558`), or `""` for invalid/opaque URLs. */
export function threadOrigin(urlOrKey: string | null | undefined): string {
  const trimmed = urlOrKey?.trim() ?? "";
  if (!trimmed) return "";
  try {
    const u = new URL(trimmed);
    return u.origin && u.origin !== "null" ? u.origin.toLowerCase() : "";
  } catch {
    return "";
  }
}

export function threadPagePath(t: AnnotationThread, includeHost = false): string {
  try {
    const u = new URL(t.pageKey || t.pageUrl);
    const path = u.pathname || "/";
    return includeHost && u.host ? `${u.host}${path}` : path;
  } catch {
    return t.pageKey || t.pageUrl;
  }
}

export function formatRelativeTime(ts: number, now = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 60) return "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function isGlobalNoteThread(t: AnnotationThread): boolean {
  return t.kind === "note" && !t.pageKey.trim() && !t.pageUrl.trim();
}

function matchesPageScope(t: AnnotationThread, activeKey: string, activeOrigin: string): boolean {
  if (t.kind === "note") {
    if (isGlobalNoteThread(t)) return true;
    return Boolean(activeOrigin && threadOrigin(t.pageKey || t.pageUrl) === activeOrigin);
  }
  return t.pageKey === activeKey;
}

function matchesAppScope(t: AnnotationThread, activeOrigin: string): boolean {
  if (isGlobalNoteThread(t)) return true;
  return threadOrigin(t.pageKey || t.pageUrl) === activeOrigin;
}

export function activeThreadsForPage(threads: readonly AnnotationThread[], pageUrl: string): AnnotationThread[] {
  const key = normalizePageKey(pageUrl);
  if (!key) return [];
  return threads.filter((t) => t.kind !== "note" && t.status !== "resolved" && t.pageKey === key);
}

/** Filter threads to the active page, active app origin, or all apps. */
export function filterThreadsByScope(
  threads: readonly AnnotationThread[],
  scopeFilter: ThreadScopeFilter,
  activePageUrl: string | null,
): AnnotationThread[] {
  if (scopeFilter === "page") {
    const activeKey = activePageUrl ? normalizePageKey(activePageUrl) : "";
    const activeOrigin = threadOrigin(activePageUrl);
    return activeKey ? threads.filter((t) => matchesPageScope(t, activeKey, activeOrigin)) : [...threads];
  }
  if (scopeFilter === "app") {
    const activeOrigin = threadOrigin(activePageUrl);
    return activeOrigin ? threads.filter((t) => matchesAppScope(t, activeOrigin)) : [...threads];
  }
  return [...threads];
}

export function filterThreadsForPanel(
  threads: readonly AnnotationThread[],
  opts: {
    statusFilter: "active" | "resolved";
    scopeFilter: ThreadScopeFilter;
    activePageUrl: string | null;
  },
): AnnotationThread[] {
  const scoped = filterThreadsByScope(threads, opts.scopeFilter, opts.activePageUrl);
  const filtered = scoped.filter((t) =>
    opts.statusFilter === "resolved" ? t.status === "resolved" : t.status !== "resolved",
  );

  return filtered.sort((a, b) => {
    // Bubble Ready (`done`) first, then In progress (`acknowledged`), then Open, then newest activity.
    if (opts.statusFilter === "active") {
      const rankDiff = threadStatusRank(a.status) - threadStatusRank(b.status);
      if (rankDiff !== 0) return rankDiff;
    }
    return b.updatedAt - a.updatedAt || b.createdAt - a.createdAt;
  });
}

export interface ThreadBadgeSummary {
  /** Active thread count shown in the Row 2 `Threads [N]` badge (this app on local tabs, global otherwise). */
  badgeCount: number;
  /** Ready (`done`) count governing the pulsing teal badge highlight & dot (same scope as `badgeCount`). */
  badgeDoneCount: number;
  /** Acknowledged (`in progress`) count in the badge scope. */
  badgeAcknowledgedCount: number;
  pageActiveCount: number;
  appActiveCount: number;
  allActiveCount: number;
  allDoneCount: number;
  allAcknowledgedCount: number;
  scopedToApp: boolean;
}

export function summarizeThreadBadge(
  threads: readonly AnnotationThread[],
  activePageUrl: string | null,
): ThreadBadgeSummary {
  const activeAll = threads.filter((t) => t.status !== "resolved");
  const allActiveCount = activeAll.length;
  const allDoneCount = activeAll.filter((t) => t.status === "done").length;
  const allAcknowledgedCount = activeAll.filter((t) => t.status === "acknowledged").length;

  const activeKey = activePageUrl ? normalizePageKey(activePageUrl) : "";
  const activeOrigin = threadOrigin(activePageUrl);
  const pageActiveCount = activeKey
    ? activeAll.filter((t) => matchesPageScope(t, activeKey, activeOrigin)).length
    : 0;
  const appActive = activeOrigin ? activeAll.filter((t) => matchesAppScope(t, activeOrigin)) : [];
  const appActiveCount = appActive.length;
  const appDoneCount = appActive.filter((t) => t.status === "done").length;
  const appAcknowledgedCount = appActive.filter((t) => t.status === "acknowledged").length;
  const scopedToApp = Boolean(activeOrigin);

  return {
    badgeCount: scopedToApp ? appActiveCount : allActiveCount,
    badgeDoneCount: scopedToApp ? appDoneCount : allDoneCount,
    badgeAcknowledgedCount: scopedToApp ? appAcknowledgedCount : allAcknowledgedCount,
    pageActiveCount,
    appActiveCount,
    allActiveCount,
    allDoneCount,
    allAcknowledgedCount,
    scopedToApp,
  };
}

/**
 * Place the floating thread card beside its `#N` pin (`pin` is the pill's
 * viewport rect): to the right of the pill, flipped to its left when that
 * would clip, top-aligned with the pill, and clamped inside the viewport so
 * the card never covers the pin it belongs to.
 */
export function clampFloatingCard(
  pin: { x: number; y: number; width: number; height: number },
  card: { width: number; height: number },
  viewport: { width: number; height: number },
  margin = 12,
): { left: number; top: number } {
  const gap = 10;
  let left = pin.x + pin.width + gap;
  if (left + card.width > viewport.width - margin) {
    left = pin.x - card.width - gap;
  }
  if (left < margin) {
    left = Math.max(margin, viewport.width - card.width - margin);
  }
  let top = pin.y;
  if (top + card.height > viewport.height - margin) {
    top = viewport.height - card.height - margin;
  }
  if (top < margin) top = margin;
  return { left: Math.round(left), top: Math.round(top) };
}

export type ActivityTagPlacement = "top-left" | "bottom-left" | "left-side" | "right-side";

/**
 * Pick where to anchor the compact `Working` pill on an In Progress highlight box
 * so it stays clear of the top-right `#N` pin badge and inside the viewport — even
 * on tiny icon targets or elements flush against the top edge.
 */
export function resolveActivityTagPlacement(
  rect: { x: number; y: number; width: number; height: number },
  viewport: { width: number; height: number },
): ActivityTagPlacement {
  const tagHeight = 24;
  const tagWidth = 88;
  const sideGap = 6;
  // The pin blooms rightward from the top-right corner, so a top-left tag only clears it when it fits above the target.
  const minWidthClearOfPin = tagWidth + sideGap + 2;
  const hasRoomAbove = rect.y >= tagHeight + 2;
  const hasRoomBelow = rect.y + rect.height + tagHeight + 2 <= viewport.height;
  if (rect.width >= minWidthClearOfPin) {
    return hasRoomAbove ? "top-left" : "bottom-left";
  }
  if (hasRoomBelow) return "bottom-left";
  if (rect.x >= tagWidth + sideGap) return "left-side";
  if (rect.x + rect.width + sideGap + tagWidth <= viewport.width) return "right-side";
  return "top-left";
}

/**
 * Side, in px, of the square conic spinner that orbits an In Progress target's
 * perimeter. It must exceed the box diagonal (plus the glow ring's outset) so
 * the rotating square covers every corner at any aspect ratio.
 */
export function orbitSpinnerSize(rect: { width: number; height: number }): number {
  return Math.ceil(Math.hypot(rect.width, rect.height) + 24);
}

/**
 * Fan overlapping `#N` pins (positioned by their tip, the pill's bottom-left
 * corner) leftward along the target's top edge, one pill-width apart, so each
 * stays individually visible and clickable. When the viewport's left edge is
 * reached, the next pin drops a row back at the original corner, beside the
 * target's right edge. Tips stay inside `pinTipBounds`.
 */
export function declusterMarkerPositions<T extends { x: number; y: number }>(
  items: readonly T[],
  viewportWidth: number,
  step = 38,
  rowStep = 28,
): T[] {
  const { minX, maxX, minY } = pinTipBounds({ width: viewportWidth, height: Infinity });
  const pillHeight = 24;
  const placed: { x: number; y: number }[] = [];
  return items.map((item) => {
    const baseX = Math.min(maxX, Math.max(minX, Math.round(item.x)));
    const baseY = Math.max(minY, Math.round(item.y));
    let x = baseX;
    let y = baseY;
    let attempts = 0;
    const collisions = (cx: number, cy: number) =>
      placed.filter((p) => Math.abs(p.x - cx) < step && Math.abs(p.y - cy) < pillHeight);
    for (let hits = collisions(x, y); hits.length > 0 && attempts < 16; hits = collisions(x, y)) {
      attempts++;
      // Step from the leftmost pin we hit so near-identical anchors pack one pill-width apart.
      const nextX = Math.min(...hits.map((p) => p.x)) - step;
      if (nextX >= minX) {
        x = nextX;
      } else {
        x = baseX;
        y += rowStep;
      }
    }
    placed.push({ x, y });
    return { ...item, x, y };
  });
}

// ── The Tasks tab on a workspace's tab ────────────────────────────────────

/** The ticket the Tasks tab is scoped to: the shown tab's workspace's, unless he asked for every ticket. */
export function tasksScopeTicket(activeWorkspace: Pick<ChromeWorkspaceEntry, "ticketSlug"> | null, showAllTickets: boolean): string | null {
  return showAllTickets ? null : (activeWorkspace?.ticketSlug ?? null);
}

/** One ticket's Tasks tab: his pins and tasks first, then the agent's plan, folded unless it is moving or stuck. */
export interface TicketTaskBoard {
  /** His pins on it (threads), in the status he filters by. */
  pins: AnnotationThread[];
  /** His plain tasks on it, in the status he filters by. */
  humanTasks: ChromeTaskSummary[];
  /** The agent's plan, every step, in its order. */
  agentPlan: ChromeTaskSummary[];
  agentDone: number;
  /** Open while a step is being done or is blocked. */
  agentPlanOpen: boolean;
}

export function ticketTaskBoard(
  ticketSlug: string,
  threads: readonly AnnotationThread[],
  tasks: readonly ChromeTaskSummary[],
  statusFilter: "active" | "resolved",
): TicketTaskBoard {
  const onTicket = tasks.filter((t) => t.ticketSlug === ticketSlug);
  const wantsDone = statusFilter === "resolved";
  const agentPlan = onTicket.filter((t) => t.source === "agent");
  return {
    pins: threads.filter((t) => t.ticketSlug === ticketSlug && (t.status === "resolved") === wantsDone),
    humanTasks: onTicket.filter((t) => t.source === "human" && t.kind === "task" && (t.status === "done") === wantsDone),
    agentPlan,
    agentDone: agentPlan.filter((t) => t.status === "done").length,
    agentPlanOpen: agentPlan.some((t) => t.status === "doing" || t.blockedReason !== null),
  };
}

export const agentPlanLabel = (done: number, total: number): string => `Agent plan · ${done}/${total} done`;

const TASK_STATUS_LABELS: Readonly<Record<ChromeTaskSummary["status"], string>> = { todo: "To do", doing: "Doing", review: "Review", done: "Done" };

/** A task's pill: Blocked while it is, else its status. */
export function taskStatusLabel(t: Pick<ChromeTaskSummary, "status" | "blockedReason">): string {
  return t.blockedReason !== null && t.status !== "done" ? "Blocked" : TASK_STATUS_LABELS[t.status];
}

/** The moves a task of his offers (task.status), in button order: Unblock first while it is blocked. */
export function humanTaskActions(t: Pick<ChromeTaskSummary, "status" | "blockedReason">): ChromeTaskAction[] {
  const unblock: ChromeTaskAction[] = t.blockedReason !== null && t.status !== "done" ? ["unblock"] : [];
  const moves: Record<ChromeTaskSummary["status"], ChromeTaskAction[]> = { todo: ["start", "done"], doing: ["done"], review: ["done", "reopen"], done: ["reopen"] };
  return [...unblock, ...moves[t.status]];
}

export const TASK_ACTION_LABELS: Readonly<Record<ChromeTaskAction, string>> = { start: "Start", done: "Done", resolve: "Resolve", reopen: "Reopen", unblock: "Unblock" };
