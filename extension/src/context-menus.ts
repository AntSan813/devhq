/**
 * devhq's two right-click menu items, and the pure decisions behind them:
 *
 * - "Send selection to devhq" on any http(s) page: Chrome hands the click
 *   handler the selected text and page URL, so nothing is injected into or
 *   read from the page, and every page tool stays local-only.
 * - "Annotate with devhq" on a page, image, or link: opens the element picker
 *   on localhost, private-LAN and preview-domain tabs, the only pages
 *   annotations go from.
 */
import type { ChromeBinding, ChromeSessionSummary, ChromeTab, ChromeWorkspaceEntry } from "../../src/core/chrome-protocol";
import { resolveTabSessionKey } from "./session-format";

export const MENU_SEND_SELECTION = "devhq-send-selection";
export const MENU_ANNOTATE_PAGE = "devhq-annotate-page";

const WEB_PAGES = ["http://*/*", "https://*/*"];

export const NO_SELECTION_TARGET_HINT = "Connect a devhq agent session first to send selections.";
export const ANNOTATE_NON_LOCAL_HINT =
  "Annotations work on localhost, private-LAN and preview-domain pages. To send text from this page, select it, right-click, and choose “Send selection to devhq”.";

/**
 * Replace devhq's menu items with the current set. Chrome keeps menu items
 * across worker restarts, so this runs on install and update only; clearing
 * first means a reload never trips a duplicate-id error.
 */
export async function registerContextMenus(): Promise<void> {
  await chrome.contextMenus.removeAll();
  const created = () => void chrome.runtime.lastError;
  chrome.contextMenus.create(
    { id: MENU_SEND_SELECTION, title: "Send selection to devhq", contexts: ["selection"], documentUrlPatterns: WEB_PAGES },
    created,
  );
  chrome.contextMenus.create(
    { id: MENU_ANNOTATE_PAGE, title: "Annotate with devhq", contexts: ["page", "image", "link"], documentUrlPatterns: WEB_PAGES },
    created,
  );
}

/** A session a selection can be sent to: an AI agent on a terminal devhq reaches. */
function isPromptableAgent(s: ChromeSessionSummary): boolean {
  return s.controllable && s.kind !== "shell";
}

/**
 * Where a selection from `tab` goes: the agent this tab is bound to, else the
 * one picked in the Side Panel, else the only agent running. Null when none of
 * those is an agent devhq can prompt, so the user picks one rather than devhq
 * guessing among several.
 */
export function selectionTarget(opts: {
  tab: Pick<ChromeTab, "tabId" | "url"> | null;
  tabSessions: Readonly<Record<number, string>>;
  bindings: readonly Pick<ChromeBinding, "tabId" | "sessionKey" | "boundBy">[];
  workspaces?: readonly ChromeWorkspaceEntry[];
  previewDomains?: readonly string[];
  preferredSessions: Readonly<Record<string, string>>;
  selectedSessionKey: string | null;
  sessions: readonly ChromeSessionSummary[];
}): ChromeSessionSummary | null {
  const agents = opts.sessions.filter(isPromptableAgent);
  const agent = (key: string | null) => (key ? agents.find((s) => s.key === key) ?? null : null);
  const tabKey = opts.tab
    ? resolveTabSessionKey({
        tab: opts.tab,
        tabAllowed: true,
        tabSessions: opts.tabSessions,
        bindings: opts.bindings,
        workspaces: opts.workspaces,
        previewDomains: opts.previewDomains,
        preferredSessions: opts.preferredSessions,
        sessions: agents,
        currentSessionKey: null,
      })
    : null;
  return agent(tabKey) ?? agent(opts.selectedSessionKey) ?? (agents.length === 1 ? agents[0] : null);
}
