/**
 * The toolbar badge and opt-in desktop alerts that notify the developer
 * about waiting agents while the Side Panel is closed.
 *
 * Everything here is pure: the background worker feeds it the bridge's live
 * state and performs the `chrome.action` / `chrome.notifications` / tab side
 * effects it returns, so every rule is unit-tested without a browser.
 */
import type {
  AnnotationThread,
  ChromeSeaSnapshot,
  ChromeSessionSummary,
  ChromeTab,
} from "../../src/core/chrome-protocol";
import { stripMarkdownInline } from "../../src/core/markdown";
import type { ConnectionStatus } from "./messages";
import { isPlainShellSession, sessionTitle } from "./session-format";
import { deckTabFor, type OpenTabIndex } from "./tab-focus";

export const WAITING_BADGE_COLOR = "#b01b6c";
export const READY_BADGE_COLOR = "#0f766e";
export const BADGE_TEXT_COLOR = "#ffffff";
/** A session that stops and starts waiting again within this window is alerted once, so status flaps never double-notify. */
export const ALERT_COOLDOWN_MS = 60_000;
/** Most click targets kept at once: one per waiting session, so this only bounds a pathological flood. */
export const MAX_ALERT_TARGETS = 32;
export const ALERT_ID_PREFIX = "devhq-wait:";
export const DEFAULT_ALERT_MESSAGE = "An agent needs your input.";
const MAX_ALERT_MESSAGE_CHARS = 180;

/** The slice of the background's state the badge and alerts read. */
export interface AttentionInput {
  connection: ConnectionStatus;
  sessions: readonly ChromeSessionSummary[];
  sea: ChromeSeaSnapshot | null;
  threads: readonly AnnotationThread[];
}

/** An agent session that is waiting on him right now. */
export interface WaitingSession {
  key: string;
  name: string;
  project: string | null;
  message: string | null;
  ticketSlug: string | null;
}

/**
 * Agents waiting on him, keyed by session: the Deck's sea rows asking for
 * attention, plus any agent session the bridge reports blocked. Either source
 * suffices, so an older hub without the sea still lights the badge; where both
 * name a session, the sea's row wins because it carries the Deck's own name.
 */
export function waitingSessions(input: Pick<AttentionInput, "sessions" | "sea">): WaitingSession[] {
  const byKey = new Map<string, WaitingSession>();
  const seaRows = input.sea ? [...input.sea.liveNow, ...input.sea.harbor] : [];
  for (const s of seaRows) {
    if (!s.attention || byKey.has(s.key)) continue;
    byKey.set(s.key, { key: s.key, name: s.name, project: s.project, message: s.message, ticketSlug: s.ticketSlug });
  }
  for (const s of input.sessions) {
    if (s.status !== "blocked" || isPlainShellSession(s) || byKey.has(s.key)) continue;
    byKey.set(s.key, {
      key: s.key,
      name: sessionTitle(s),
      project: s.project ?? null,
      message: s.message,
      ticketSlug: s.ticketSlug,
    });
  }
  return [...byKey.values()];
}

/** Threads an agent marked Ready (`done`) for him to verify. */
export function readyThreadCount(threads: readonly AnnotationThread[]): number {
  return threads.filter((t) => t.status === "done").length;
}

export interface BadgeState {
  /** Empty when there is nothing to say: a calm toolbar shows no badge at all. */
  text: string;
  /** Null with empty text: there is no badge to color. */
  color: string | null;
  title: string;
}

const badgeCount = (n: number): string => (n > 9 ? "9+" : String(n));
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** What the toolbar icon says: agents waiting on him first, then threads ready to verify, else nothing. */
export function badgeState(input: AttentionInput): BadgeState {
  if (input.connection !== "connected") {
    return { text: "", color: null, title: input.connection === "no_token" ? "Open devhq" : "devhq (disconnected)" };
  }
  const waiting = waitingSessions(input).length;
  if (waiting > 0) {
    return {
      text: badgeCount(waiting),
      color: WAITING_BADGE_COLOR,
      title: `devhq · ${plural(waiting, "agent", "agents")} waiting on you`,
    };
  }
  const ready = readyThreadCount(input.threads);
  if (ready > 0) {
    return {
      text: badgeCount(ready),
      color: READY_BADGE_COLOR,
      title: `devhq · ${plural(ready, "thread", "threads")} ready to verify`,
    };
  }
  return { text: "", color: null, title: "Open devhq" };
}

export function sameBadge(a: BadgeState | null, b: BadgeState): boolean {
  return a !== null && a.text === b.text && a.color === b.color && a.title === b.title;
}

// ── Edge-triggered alerts ───────────────────────────────────────────────────

/** What the alert tracker remembers between updates. */
export interface AlertTracker {
  /** False until the first state after a connect: that state seeds `waitingKeys` without alerting. */
  seeded: boolean;
  waitingKeys: ReadonlySet<string>;
  /** When each session was last alerted, pruned once its cooldown has passed. */
  lastAlertAt: Readonly<Record<string, number>>;
}

export const UNSEEDED_TRACKER: AlertTracker = { seeded: false, waitingKeys: new Set(), lastAlertAt: {} };

/**
 * Which sessions to alert for: only those that newly started waiting since the
 * last update, never the ones already waiting when the bridge (re)connected,
 * never within a session's cooldown, and none while alerts are off. The
 * tracker advances either way, so turning alerts on never fires for agents
 * that were already waiting.
 */
export function trackAlerts(
  prev: AlertTracker,
  waiting: readonly WaitingSession[],
  opts: { enabled: boolean; now: number },
): { tracker: AlertTracker; alerts: WaitingSession[] } {
  const waitingKeys = new Set(waiting.map((s) => s.key));
  const fresh = prev.seeded ? waiting.filter((s) => !prev.waitingKeys.has(s.key)) : [];
  const alerts = opts.enabled
    ? fresh.filter((s) => {
        const last = prev.lastAlertAt[s.key];
        return last === undefined || opts.now - last >= ALERT_COOLDOWN_MS;
      })
    : [];
  const lastAlertAt = Object.fromEntries([
    ...Object.entries(prev.lastAlertAt).filter(([, at]) => opts.now - at < ALERT_COOLDOWN_MS),
    ...alerts.map((s) => [s.key, opts.now] as const),
  ]);
  return { tracker: { seeded: true, waitingKeys, lastAlertAt }, alerts };
}

export interface AlertContent {
  title: string;
  message: string;
}

/** The desktop alert's words: who is waiting, and the one line of what they asked. */
export function alertContent(s: Pick<WaitingSession, "name" | "project" | "message">): AlertContent {
  const who = s.project && s.project !== s.name ? `${s.name} (${s.project})` : s.name;
  const line = s.message ? stripMarkdownInline(s.message) : "";
  const message = line.length > MAX_ALERT_MESSAGE_CHARS ? `${line.slice(0, MAX_ALERT_MESSAGE_CHARS - 1).trimEnd()}…` : line;
  return { title: `Waiting on you · ${who}`, message: message || DEFAULT_ALERT_MESSAGE };
}

/** One notification per session: a repeat alert replaces the earlier one instead of stacking. */
export function alertId(sessionKey: string): string {
  return `${ALERT_ID_PREFIX}${sessionKey}`;
}

// ── Click-to-jump ───────────────────────────────────────────────────────────

/** Where a clicked alert should take him, saved with the alert so it outlives the worker sleeping. */
export interface AlertTarget {
  sessionKey: string;
  /** The tab bound to the session when the alert fired, tried after any tab bound now. */
  boundTabId?: number;
  ticketSlug?: string;
  /** The hub's Deck origin, `http://host:port`. */
  hubUrl: string;
}

/** Adds a target, dropping the oldest beyond `MAX_ALERT_TARGETS`; a re-alerted session moves to the newest end. */
export function rememberAlertTarget(
  targets: Readonly<Record<string, AlertTarget>>,
  id: string,
  target: AlertTarget,
): Record<string, AlertTarget> {
  const kept = Object.entries(targets).filter(([k]) => k !== id);
  return Object.fromEntries([...kept, [id, target] as const].slice(-MAX_ALERT_TARGETS));
}

export function normalizeAlertTargets(raw: unknown): Record<string, AlertTarget> {
  if (!raw || typeof raw !== "object") return {};
  const valid = Object.entries(raw as Record<string, unknown>).filter(
    (entry): entry is [string, AlertTarget] => {
      const t = entry[1] as Partial<AlertTarget> | null;
      return Boolean(t && typeof t.sessionKey === "string" && typeof t.hubUrl === "string");
    },
  );
  return Object.fromEntries(valid.slice(-MAX_ALERT_TARGETS));
}

export type JumpPlan =
  /** Focus an open tab; `openPanel` when it is the session's own tab, so its terminal shows. */
  | { kind: "focus"; tabId: number; windowId: number; openPanel: boolean }
  | { kind: "open"; url: string };

/** The Deck page an alert is about: its ticket's, else the Deck itself. */
export function alertDeckUrl(target: Pick<AlertTarget, "hubUrl" | "ticketSlug">): string {
  return `${target.hubUrl}${target.ticketSlug ? `/t/${encodeURIComponent(target.ticketSlug)}` : "/"}`;
}

/**
 * Where a clicked alert lands: the session's open tab by the same rule the Sea
 * tab's focus pills use (tab-focus.ts), else the tab it was bound to when the
 * alert fired (the bridge may not have re-sent its sessions yet), else a Deck
 * tab (one already on the ticket's page first), else a new tab on that page.
 */
export function planJump(
  target: AlertTarget,
  index: Pick<OpenTabIndex, "bySession" | "deck">,
  openTabs: readonly Pick<ChromeTab, "tabId" | "windowId">[],
): JumpPlan {
  const sessionTab =
    index.bySession.get(target.sessionKey)?.[0] ?? openTabs.find((t) => target.boundTabId !== undefined && t.tabId === target.boundTabId);
  if (sessionTab) return { kind: "focus", tabId: sessionTab.tabId, windowId: sessionTab.windowId, openPanel: true };
  const url = alertDeckUrl(target);
  const deckTab = deckTabFor(index.deck, url);
  if (deckTab) return { kind: "focus", tabId: deckTab.tabId, windowId: deckTab.windowId, openPanel: false };
  return { kind: "open", url };
}
