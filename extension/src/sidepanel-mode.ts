/**
 * Side panel scope: one panel per tab (default) or one panel shared by the
 * whole window. Pure policy only. `background.ts` runs the operations these
 * helpers return, in order and without awaiting between them, so a toolbar
 * click's user gesture still holds when `chrome.sidePanel.open` runs.
 *
 * Chromium 159 behaviour these rules rely on (checked in a real browser):
 * - A tab-specific panel stays loaded and connected while its tab is in the
 *   background. Chrome hides it and shows it again on return; it is never
 *   closed by a tab switch.
 * - `setOptions({ tabId, enabled: false })` closes only that tab's panel.
 *   `sidePanel.close({ tabId })` is not used: on a background tab it reports
 *   success, does nothing, and then stops working for that tab.
 * - Chrome forgets a tab's options when the tab closes, and its panel page
 *   (with its port) goes with it, so closed tabs need no cleanup here.
 * - A tab-specific option, once set, cannot be removed. It always gets its
 *   own panel, even in global mode, so global mode re-enables those tabs
 *   rather than trying to clear them.
 * - The manifest has no `side_panel.default_path`, so no window-wide panel
 *   exists until global mode sets one.
 */
import type { ChromeTab } from "../../src/core/chrome-protocol";

export type SidePanelMode = "per-tab" | "global";

export const DEFAULT_SIDE_PANEL_MODE: SidePanelMode = "per-tab";

const PANEL_PAGE = "sidepanel.html";

export type PanelOp =
  | { op: "behavior"; openPanelOnActionClick: boolean }
  | { op: "options"; tabId?: number; path?: string; enabled: boolean }
  | { op: "open"; tabId: number };

export function normalizeSidePanelMode(raw: unknown): SidePanelMode {
  return raw === "global" || raw === "per-tab" ? raw : DEFAULT_SIDE_PANEL_MODE;
}

/** A tab's own panel carries its tab in the URL, so the page knows which tab it belongs to from the first byte. */
export function panelPathForTab(tabId: number): string {
  return `${PANEL_PAGE}?tabId=${tabId}`;
}

/** The tab a panel page belongs to, from its URL; null for the window-wide panel. */
export function panelTabIdFromUrl(url: string | undefined): number | null {
  if (!url) return null;
  try {
    const raw = new URL(url).searchParams.get("tabId") ?? "";
    return /^\d+$/.test(raw) ? Number(raw) : null;
  } catch {
    return null;
  }
}

/** What Chrome must look like for `mode`, applied whenever the worker starts. */
export function modeBaselineOps(mode: SidePanelMode): PanelOp[] {
  return mode === "global"
    ? [
        { op: "options", path: PANEL_PAGE, enabled: true },
        { op: "behavior", openPanelOnActionClick: true },
      ]
    : [
        { op: "options", enabled: false },
        { op: "behavior", openPanelOnActionClick: false },
      ];
}

/** Opens devhq on `tabId`. In per-tab mode the tab first gets its own panel. */
export function openPanelOps(mode: SidePanelMode, tabId: number): PanelOp[] {
  const open: PanelOp = { op: "open", tabId };
  return mode === "global" ? [open] : [{ op: "options", tabId, path: panelPathForTab(tabId), enabled: true }, open];
}

/**
 * A Ticket page's "Open workspace in Chrome", run in its click's gesture:
 * devhq opens on the workspace's tab when one is already open. Else, in
 * global mode, the window's panel opens now and follows the tab about to
 * open; in per-tab mode nothing can open yet (that tab doesn't exist), and
 * opening one on the Ticket page would leave it behind.
 */
export function workspaceTabPanelOps(mode: SidePanelMode, senderTabId: number, existingTabId: number | null): PanelOp[] {
  if (existingTabId !== null) return openPanelOps(mode, existingTabId);
  return mode === "global" ? openPanelOps(mode, senderTabId) : [];
}

/**
 * The toolbar button and Alt+Shift+D: open devhq on this tab, or close it if
 * this tab's panel is open. Chrome's own action click handles global mode, so
 * only the shortcut lands here then, and it opens (Chrome's ✕ closes).
 */
export function togglePanelOps(mode: SidePanelMode, tabId: number, openPanelTabIds: ReadonlySet<number>): PanelOp[] {
  if (mode === "per-tab" && openPanelTabIds.has(tabId)) return [{ op: "options", tabId, enabled: false }];
  return openPanelOps(mode, tabId);
}

/**
 * Switching modes from Settings. Into per-tab: the tab where the switch was
 * flipped keeps devhq open (its own panel replaces the shared one), every
 * other tab loses it. Into global: the window-wide panel comes back, and tabs
 * that already have their own panel are re-enabled so none stays blank.
 */
export function switchModeOps(
  to: SidePanelMode,
  opts: { currentTabId: number | null; tabsWithOwnPanel: readonly number[] },
): PanelOp[] {
  if (to === "per-tab") {
    const keep = opts.currentTabId === null ? [] : openPanelOps("per-tab", opts.currentTabId);
    return [...keep, ...modeBaselineOps("per-tab")];
  }
  return [
    ...modeBaselineOps("global"),
    ...opts.tabsWithOwnPanel.map((tabId): PanelOp => ({ op: "options", tabId, path: panelPathForTab(tabId), enabled: true })),
  ];
}

/**
 * The tab a panel shows. A tab's own panel stays on its tab even while
 * another tab or window has focus. The shared panel follows the active tab.
 */
export function panelTab(
  panelTabId: number | null,
  activeTab: ChromeTab | null,
  tabsById: ReadonlyMap<number, ChromeTab>,
): ChromeTab | null {
  if (panelTabId === null) return activeTab;
  return tabsById.get(panelTabId) ?? (activeTab?.tabId === panelTabId ? activeTab : null);
}
