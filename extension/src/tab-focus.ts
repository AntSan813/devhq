/**
 * Which open Chrome tabs belong to which chat and project, for
 * the Sea tab's focus pills and the "Group tabs" button. Pure: the Side Panel
 * and the background build the same index from the same state, so the button
 * never offers a grouping the background would not do.
 *
 * A tab belongs to the chat `resolveTabSessionKey` already picks for it (the
 * tab's own binding, then a user binding, then the chat preferred for its
 * origin), and to that chat's project. Tabs on the hub itself are left out:
 * the Deck is not a project's app.
 *
 * Also the Ticket page's "Open workspace in Chrome": which
 * clicks are honored, and which open tab one brings forward.
 */
import {
  isLocalOrLanHost,
  isLocalOrLanUrl,
  matchWorkspaceForUrl,
  type ChromeBinding,
  type ChromeSeaProject,
  type ChromeSeaSnapshot,
  type ChromeSessionSummary,
  type ChromeTab,
  type ChromeWorkspaceEntry,
} from "../../src/core/chrome-protocol";
import { resolveTabSessionKey } from "./session-format";

/** Chrome's `tabGroups.Color` values. */
export const TAB_GROUP_COLORS = ["blue", "cyan", "green", "orange", "pink", "purple", "red", "yellow", "grey"] as const;
export type TabGroupColor = (typeof TAB_GROUP_COLORS)[number];

export interface TabIndexInput {
  /** The open local and LAN tabs, in Chrome's window and strip order. */
  tabs: readonly ChromeTab[];
  tabSessions: Readonly<Record<number, string>>;
  bindings: readonly Pick<ChromeBinding, "tabId" | "sessionKey" | "boundBy">[];
  workspaces?: readonly ChromeWorkspaceEntry[];
  previewDomains?: readonly string[];
  preferredSessions: Readonly<Record<string, string>>;
  sessions: readonly Pick<ChromeSessionSummary, "key" | "project">[];
  sea: ChromeSeaSnapshot | null;
  /** The connected hub's origin ("http://127.0.0.1:8558"), whose tabs are the Deck's. */
  hubOrigin: string | null;
}

export interface OpenTabIndex {
  /** Every tab that belongs to a chat, in strip order. */
  matched: readonly ChromeTab[];
  /** Each chat's open tabs, in strip order. */
  bySession: ReadonlyMap<string, readonly ChromeTab[]>;
  /** Each project's open tabs (through its chats), in strip order. */
  byProject: ReadonlyMap<string, readonly ChromeTab[]>;
  /** Open tabs on the hub (the Deck), in strip order. */
  deck: readonly ChromeTab[];
}

const originOf = (url: string): string | null => {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
};

const push = <K, V>(map: Map<K, V[]>, key: K, value: V): void => {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};

/** Each chat's project: the sea's word for it first (it knows a ticket's project), else the session list's. */
function projectsBySession(input: TabIndexInput): Map<string, string> {
  const out = new Map<string, string>();
  for (const s of input.sessions) if (s.project) out.set(s.key, s.project);
  for (const s of [...(input.sea?.liveNow ?? []), ...(input.sea?.harbor ?? [])]) if (s.project) out.set(s.key, s.project);
  return out;
}

export function openTabIndex(input: TabIndexInput): OpenTabIndex {
  const live = [...input.sessions, ...(input.sea?.liveNow ?? []), ...(input.sea?.harbor ?? [])];
  const projectOf = projectsBySession(input);
  const matched: ChromeTab[] = [];
  const bySession = new Map<string, ChromeTab[]>();
  const byProject = new Map<string, ChromeTab[]>();
  const deck: ChromeTab[] = [];
  for (const tab of input.tabs) {
    if (input.hubOrigin && originOf(tab.url) === input.hubOrigin) {
      deck.push(tab);
      continue;
    }
    const key = resolveTabSessionKey({
      tab,
      tabAllowed: true,
      tabSessions: input.tabSessions,
      bindings: input.bindings,
      workspaces: input.workspaces,
      previewDomains: input.previewDomains,
      preferredSessions: input.preferredSessions,
      sessions: live,
      currentSessionKey: null,
    });
    if (!key) continue;
    matched.push(tab);
    push(bySession, key, tab);
    const project = projectOf.get(key);
    if (project) push(byProject, project, tab);
  }
  return { matched, bySession, byProject, deck };
}

/** A project card's tabs: its project's, plus those of the boats sailing on it. */
export function projectCardTabs(index: OpenTabIndex, p: Pick<ChromeSeaProject, "slug" | "activeBoats">): ChromeTab[] {
  const lists = [p.slug ? index.byProject.get(p.slug) : undefined, ...p.activeBoats.map((b) => index.bySession.get(b.key))];
  const ids = new Set(lists.flatMap((l) => l ?? []).map((t) => t.tabId));
  return index.matched.filter((t) => ids.has(t.tabId));
}

/** The tab a click should bring forward: the first, or the one after the tab he is already on, so repeated clicks walk them. */
export function nextTabToFocus<T extends Pick<ChromeTab, "tabId">>(tabs: readonly T[], activeTabId: number | null): T | null {
  if (tabs.length === 0) return null;
  const at = tabs.findIndex((t) => t.tabId === activeTabId);
  return tabs[(at + 1) % tabs.length]!;
}

/** The Deck tab to reuse for `url`: one already showing it, else any Deck tab. */
export function deckTabFor<T extends Pick<ChromeTab, "url">>(deck: readonly T[], url: string): T | null {
  return deck.find((t) => t.url === url) ?? deck[0] ?? null;
}

/**
 * Whether a page is one of the hub's Ticket pages (`/t/<slug>`), where
 * "Open workspace in Chrome" is: at the hub's own origin, or at its port on
 * any loopback or LAN host (the hub opened by its LAN address).
 */
export function isHubTicketPage(url: string, hubBase: string): boolean {
  try {
    const u = new URL(url);
    const hub = new URL(hubBase);
    if (!/^\/t\/[^/]+\/?$/.test(u.pathname)) return false;
    return u.origin === hub.origin || (u.port === hub.port && isLocalOrLanHost(u.hostname) && (u.protocol === "http:" || u.protocol === "https:"));
  } catch {
    return false;
  }
}

/** An "Open workspace in Chrome" click, checked: what to open, and the session the tab is for. */
export interface WorkspaceTabRequest {
  url: string;
  workspaceSlug: string | null;
  ticketSlug: string | null;
  sessionId: string | null;
}

const field = (raw: unknown): string | null => (typeof raw === "string" && raw.trim() ? raw.trim() : null);

/**
 * The workspace tab a Ticket page's click asks for, or null: only from a
 * loopback or private-LAN page, and only to a loopback or private-LAN
 * http(s) URL, so no page can send Chrome anywhere public through it.
 */
export function workspaceTabRequest(senderUrl: string | undefined, msg: { url?: unknown; workspaceSlug?: unknown; ticketSlug?: unknown; sessionId?: unknown }): WorkspaceTabRequest | null {
  const url = field(msg.url);
  if (!senderUrl || !isLocalOrLanUrl(senderUrl) || !url || !isLocalOrLanUrl(url)) return null;
  return { url, workspaceSlug: field(msg.workspaceSlug), ticketSlug: field(msg.ticketSlug), sessionId: field(msg.sessionId) };
}

/**
 * The open tab to bring forward for a workspace's `url`, instead of opening
 * another: one at the same origin, else one on the same workspace (its other
 * port or Caddy host); in strip order, the sender's window first.
 */
export function existingWorkspaceTab<T extends Pick<ChromeTab, "tabId" | "windowId" | "url">>(
  tabs: readonly T[],
  url: string,
  workspaces: readonly ChromeWorkspaceEntry[],
  windowId: number | null,
): T | null {
  const ordered = [...tabs.filter((t) => t.windowId === windowId), ...tabs.filter((t) => t.windowId !== windowId)];
  const origin = originOf(url);
  const sameOrigin = origin ? ordered.find((t) => originOf(t.url) === origin) : undefined;
  if (sameOrigin) return sameOrigin;
  const ws = matchWorkspaceForUrl(url, workspaces);
  return ws ? (ordered.find((t) => matchWorkspaceForUrl(t.url, workspaces)?.uid === ws.uid) ?? null) : null;
}

/** A pill's short label: a lone tab by its port (or host), several by their count. */
export function tabPillLabel(tabs: readonly Pick<ChromeTab, "url">[]): string {
  if (tabs.length !== 1) return `${tabs.length} tabs`;
  try {
    const u = new URL(tabs[0]!.url);
    return u.port ? `:${u.port}` : u.hostname;
  } catch {
    return "tab";
  }
}

/** A project's group color: the same project is the same color in every window, every day. */
export function tabGroupColor(project: string): TabGroupColor {
  // FNV-1a: a stable, well-spread hash with no dependencies.
  let h = 0x811c9dc5;
  for (let i = 0; i < project.length; i++) h = Math.imul(h ^ project.charCodeAt(i), 0x01000193);
  return TAB_GROUP_COLORS[(h >>> 0) % TAB_GROUP_COLORS.length]!;
}

export interface ExistingTabGroup {
  id: number;
  windowId: number;
  title?: string;
}

export interface TabGroupStep {
  windowId: number;
  project: string;
  tabIds: number[];
  color: TabGroupColor;
  /** A group of that name already in that window, to add the tabs to instead of making another. */
  groupId: number | null;
}

/** One group per (window, project), joining a same-titled group already in that window. */
export function tabGroupPlan(byProject: OpenTabIndex["byProject"], existing: readonly ExistingTabGroup[]): TabGroupStep[] {
  const steps: TabGroupStep[] = [];
  for (const [project, tabs] of [...byProject].sort(([a], [b]) => a.localeCompare(b))) {
    const byWindow = new Map<number, number[]>();
    for (const t of tabs) push(byWindow, t.windowId, t.tabId);
    for (const [windowId, tabIds] of byWindow) {
      const groupId = existing.find((g) => g.windowId === windowId && g.title === project)?.id ?? null;
      steps.push({ windowId, project, tabIds, color: tabGroupColor(project), groupId });
    }
  }
  return steps;
}

/** How many open tabs "Group tabs" would gather: the button shows only once there are at least two. */
export const groupableTabCount = (index: OpenTabIndex): number => [...index.byProject.values()].reduce((n, tabs) => n + tabs.length, 0);

export const groupSummary = (groupedTabs: number, projects: number): string =>
  `Grouped ${groupedTabs} tab${groupedTabs === 1 ? "" : "s"} across ${projects} project${projects === 1 ? "" : "s"}`;
