/**
 * acme-205: devhq opens per tab by default, with a Settings switch back to
 * one window-wide panel. Pure policy in `extension/src/sidepanel-mode.ts`,
 * then `background.ts` under a fake `chrome` to prove the wiring: toolbar
 * toggles, tab-scoped snapshots, mode switches and "Reply in panel" focus.
 */
import { describe, expect, test } from "bun:test";
import { resolve } from "path";
import type { ChromeTab } from "../src/core/chrome-protocol";
import {
  DEFAULT_SIDE_PANEL_MODE,
  modeBaselineOps,
  normalizeSidePanelMode,
  openPanelOps,
  panelPathForTab,
  panelTab,
  panelTabIdFromUrl,
  switchModeOps,
  togglePanelOps,
} from "../extension/src/sidepanel-mode";

const ROOT = resolve(import.meta.dir, "..");

const tab = (tabId: number, url: string): ChromeTab => ({ tabId, windowId: 1, url, title: url, active: false, updatedAt: 0 });

describe("sidepanel-mode policy", () => {
  test("per-tab is the default and anything unknown falls back to it", () => {
    expect(DEFAULT_SIDE_PANEL_MODE).toBe("per-tab");
    expect(normalizeSidePanelMode("global")).toBe("global");
    expect(normalizeSidePanelMode("per-tab")).toBe("per-tab");
    expect(normalizeSidePanelMode(undefined)).toBe("per-tab");
    expect(normalizeSidePanelMode("window")).toBe("per-tab");
  });

  test("a tab's own panel carries its tab id in the URL, and only valid ids parse back", () => {
    expect(panelPathForTab(42)).toBe("sidepanel.html?tabId=42");
    expect(panelTabIdFromUrl(`chrome-extension://abc/${panelPathForTab(1770766306)}`)).toBe(1770766306);
    expect(panelTabIdFromUrl("chrome-extension://abc/sidepanel.html")).toBeNull();
    expect(panelTabIdFromUrl("chrome-extension://abc/sidepanel.html?tabId=-1")).toBeNull();
    expect(panelTabIdFromUrl("chrome-extension://abc/sidepanel.html?tabId=x")).toBeNull();
    expect(panelTabIdFromUrl("chrome-extension://abc/sidepanel.html?tabId=")).toBeNull();
    expect(panelTabIdFromUrl(undefined)).toBeNull();
    expect(panelTabIdFromUrl("not a url")).toBeNull();
  });

  test("baseline: per-tab disables the window-wide panel and takes over the toolbar click; global hands both back to Chrome", () => {
    expect(modeBaselineOps("per-tab")).toEqual([
      { op: "options", enabled: false },
      { op: "behavior", openPanelOnActionClick: false },
    ]);
    expect(modeBaselineOps("global")).toEqual([
      { op: "options", path: "sidepanel.html", enabled: true },
      { op: "behavior", openPanelOnActionClick: true },
    ]);
  });

  test("toolbar toggle: opens a closed tab (options before open, nothing async between), closes only an open tab", () => {
    const open = new Set([7]);
    expect(togglePanelOps("per-tab", 9, open)).toEqual([
      { op: "options", tabId: 9, path: "sidepanel.html?tabId=9", enabled: true },
      { op: "open", tabId: 9 },
    ]);
    expect(togglePanelOps("per-tab", 7, open)).toEqual([{ op: "options", tabId: 7, enabled: false }]);
    // Global mode never gives a tab its own panel; the shortcut just opens the shared one.
    expect(togglePanelOps("global", 7, open)).toEqual([{ op: "open", tabId: 7 }]);
    expect(openPanelOps("global", 3)).toEqual([{ op: "open", tabId: 3 }]);
  });

  test("switching to per-tab keeps devhq open on the current tab before the shared panel goes away", () => {
    expect(switchModeOps("per-tab", { currentTabId: 5, tabsWithOwnPanel: [] })).toEqual([
      { op: "options", tabId: 5, path: "sidepanel.html?tabId=5", enabled: true },
      { op: "open", tabId: 5 },
      { op: "options", enabled: false },
      { op: "behavior", openPanelOnActionClick: false },
    ]);
    expect(switchModeOps("per-tab", { currentTabId: null, tabsWithOwnPanel: [] })).toEqual(modeBaselineOps("per-tab"));
  });

  test("switching to global re-enables tabs that have their own panel so none is left blank", () => {
    expect(switchModeOps("global", { currentTabId: 5, tabsWithOwnPanel: [5, 8] })).toEqual([
      ...modeBaselineOps("global"),
      { op: "options", tabId: 5, path: "sidepanel.html?tabId=5", enabled: true },
      { op: "options", tabId: 8, path: "sidepanel.html?tabId=8", enabled: true },
    ]);
  });

  test("a tab's own panel shows its tab while another is active; the shared panel follows the active tab", () => {
    const a = tab(10, "http://127.0.0.1:8558/");
    const b = { ...tab(20, "https://mail.example.com/"), active: true };
    const tabs = new Map([
      [10, a],
      [20, b],
    ]);
    expect(panelTab(10, b, tabs)).toBe(a);
    expect(panelTab(null, b, tabs)).toBe(b);
    // A closed tab's panel has nothing to show.
    expect(panelTab(30, b, tabs)).toBeNull();
    // Before the first tab scan the active tab still answers for itself.
    expect(panelTab(20, b, new Map())).toBe(b);
  });
});

describe("background.ts side panel wiring", () => {
  const harness = (storedMode: string | null) => `
    const listeners = { onConnect: [], onMessage: [], onActivated: [], onRemoved: [], onUpdated: [], onFocusChanged: [], onCommand: [], onClicked: [], onAlarm: [] };
    const localStore = { devhq_settings: { host: "127.0.0.1", port: 8558, token: "" }${storedMode ? `, devhq_side_panel_mode: ${JSON.stringify(storedMode)}` : ""} };
    const openTabs = [
      { id: 10, windowId: 1, url: "http://127.0.0.1:8558/chart", title: "devhq", active: false, status: "complete" },
      { id: 20, windowId: 1, url: "https://mail.example.com/", title: "Mail", active: true, status: "complete" },
    ];
    const ops = [];
    const ownOptions = new Set([10]);
    globalThis.chrome = {
      runtime: {
        id: "testext",
        getManifest: () => ({ version: "0.2.0", version_name: "0.2.0-beta" }),
        onConnect: { addListener: (fn) => listeners.onConnect.push(fn) },
        onMessage: { addListener: (fn) => listeners.onMessage.push(fn) },
      },
      tabs: {
        query: async (q) => (q && q.active ? openTabs.filter((t) => t.active) : openTabs),
        get: async (id) => openTabs.find((t) => t.id === id),
        sendMessage: async () => ({}),
        onActivated: { addListener: (fn) => listeners.onActivated.push(fn) },
        onRemoved: { addListener: (fn) => listeners.onRemoved.push(fn) },
        onUpdated: { addListener: (fn) => listeners.onUpdated.push(fn) },
      },
      windows: { WINDOW_ID_NONE: -1, onFocusChanged: { addListener: (fn) => listeners.onFocusChanged.push(fn) } },
      storage: {
        local: { get: async () => ({ ...localStore }), set: async (items) => { Object.assign(localStore, items); } },
        session: { get: async () => ({}), set: async () => {} },
      },
      sidePanel: {
        setPanelBehavior: async (o) => { ops.push({ op: "behavior", ...o }); },
        setOptions: async (o) => { ops.push({ op: "options", ...o }); },
        getOptions: async ({ tabId }) => (ownOptions.has(tabId) ? { tabId, enabled: false, path: "sidepanel.html?tabId=" + tabId } : { enabled: false }),
        open: async (o) => { ops.push({ op: "open", ...o }); },
      },
      action: { onClicked: { addListener: (fn) => listeners.onClicked.push(fn) } },
      alarms: { create: () => {}, onAlarm: { addListener: (fn) => listeners.onAlarm.push(fn) } },
      commands: { onCommand: { addListener: (fn) => listeners.onCommand.push(fn) } },
      scripting: { executeScript: async () => {} },
    };
    const settle = () => new Promise((r) => setTimeout(r, 25));
    const connect = (url) => {
      const port = { name: "devhq-sidepanel", sender: { url }, got: [], msg: [], disc: [] };
      port.postMessage = (m) => port.got.push(m);
      port.onMessage = { addListener: (fn) => port.msg.push(fn) };
      port.onDisconnect = { addListener: (fn) => port.disc.push(fn) };
      listeners.onConnect[0](port);
      return port;
    };
    const lastState = (port) => port.got.filter((m) => m.type === "STATE_SNAPSHOT").at(-1)?.state;
    const take = () => ops.splice(0);

    await import(${JSON.stringify(resolve(ROOT, "extension", "src", "background.ts"))});
    await settle();
    const out = { baseline: take() };
  `;

  const run = (code: string): Record<string, unknown> => {
    const res = Bun.spawnSync([process.execPath, "-e", code], { cwd: ROOT });
    if (res.exitCode !== 0) throw new Error(`harness failed:\nSTDOUT: ${res.stdout}\nSTDERR: ${res.stderr}`);
    return JSON.parse(res.stdout.toString().trim()) as Record<string, unknown>;
  };

  test("per-tab: toolbar toggles one tab synchronously, panels stay on their own tab, mode switches and Reply-in-panel focus", () => {
    const out = run(`${harness(null)}
      // Toolbar on tab 10 (closed): options + open land inside the click, before any await.
      listeners.onClicked[0]({ id: 10, windowId: 1 });
      out.openA = take();

      // Tab 10's panel connects while Mail (20) is the active tab; a window-wide panel connects too.
      const a = connect("chrome-extension://testext/sidepanel.html?tabId=10");
      const shared = connect("chrome-extension://testext/sidepanel.html");
      await settle();
      out.aTab = lastState(a).activeTab?.tabId;
      out.aAllowed = lastState(a).activeTabAllowed;
      out.aMode = lastState(a).sidePanelMode;
      out.sharedTab = lastState(shared).activeTab?.tabId;
      // Tab switches re-broadcast; tab 10's panel stays on tab 10.
      listeners.onActivated[0]({ tabId: 20, windowId: 1 });
      await settle();
      out.aTabAfterSwitch = lastState(a).activeTab?.tabId;

      // Toolbar on tab 10 again (open): only tab 10 closes. Shortcut does the same on tab 20.
      take();
      listeners.onClicked[0]({ id: 10, windowId: 1 });
      out.closeA = take();
      listeners.onCommand[0]("toggle-panel", { id: 20, windowId: 1 });
      out.shortcutOpenB = take();

      // Chrome's ✕ closes tab 10's page: its port disconnects, so the next click opens again.
      a.disc.forEach((fn) => fn());
      listeners.onClicked[0]({ id: 10, windowId: 1 });
      out.reopenA = take();

      // "Reply in panel" on tab 20 with no tab-20 panel yet: open it, park the focus for that tab only.
      shared.disc.forEach((fn) => fn());
      const sent = [];
      listeners.onMessage[0]({ type: "THREAD_OPEN_PANEL", threadId: "th-1" }, { tab: { id: 20, windowId: 1, url: "http://127.0.0.1:8558/x" } }, (r) => sent.push(r));
      out.replyOps = take();
      const a2 = connect("chrome-extension://testext/sidepanel.html?tabId=10");
      const b = connect("chrome-extension://testext/sidepanel.html?tabId=20");
      await settle();
      out.focusA = a2.got.filter((m) => m.type === "THREAD_FOCUS_PANEL").length;
      out.focusB = b.got.filter((m) => m.type === "THREAD_FOCUS_PANEL").map((m) => m.threadId);

      // Settings → All tabs: shared panel back, tab 10 (own options) re-enabled, mode stored.
      take();
      b.msg[0]({ type: "SIDE_PANEL_MODE_SET", mode: "global", tabId: 20 });
      await settle();
      out.toGlobal = take();
      out.storedMode = localStore.devhq_side_panel_mode;
      out.bModeAfterGlobal = lastState(b).sidePanelMode;

      // Settings → Per-tab from tab 20: everything lands synchronously inside the click.
      b.msg[0]({ type: "SIDE_PANEL_MODE_SET", mode: "per-tab", tabId: 20 });
      out.toPerTab = take();
      out.storedModeAfter = localStore.devhq_side_panel_mode;
      console.log(JSON.stringify(out));
    `);
    expect(out.baseline).toEqual([
      { op: "options", enabled: false },
      { op: "behavior", openPanelOnActionClick: false },
    ]);
    expect(out.openA).toEqual([
      { op: "options", tabId: 10, path: "sidepanel.html?tabId=10", enabled: true },
      { op: "open", tabId: 10 },
    ]);
    expect(out.aTab).toBe(10);
    expect(out.aAllowed).toBe(true);
    expect(out.aMode).toBe("per-tab");
    expect(out.sharedTab).toBe(20);
    expect(out.aTabAfterSwitch).toBe(10);
    expect(out.closeA).toEqual([{ op: "options", tabId: 10, enabled: false }]);
    expect(out.shortcutOpenB).toEqual([
      { op: "options", tabId: 20, path: "sidepanel.html?tabId=20", enabled: true },
      { op: "open", tabId: 20 },
    ]);
    expect(out.reopenA).toEqual(out.openA);
    expect(out.replyOps).toEqual(out.shortcutOpenB);
    expect(out.focusA).toBe(0);
    expect(out.focusB).toEqual(["th-1"]);
    expect(out.toGlobal).toEqual([
      { op: "options", path: "sidepanel.html", enabled: true },
      { op: "behavior", openPanelOnActionClick: true },
      { op: "options", tabId: 10, path: "sidepanel.html?tabId=10", enabled: true },
    ]);
    expect(out.storedMode).toBe("global");
    expect(out.bModeAfterGlobal).toBe("global");
    expect(out.toPerTab).toEqual([
      { op: "options", tabId: 20, path: "sidepanel.html?tabId=20", enabled: true },
      { op: "open", tabId: 20 },
      { op: "options", enabled: false },
      { op: "behavior", openPanelOnActionClick: false },
    ]);
    expect(out.storedModeAfter).toBe("per-tab");
  });

  test("a stored global mode is restored on worker start, and the shortcut then opens the shared panel", () => {
    const out = run(`${harness("global")}
      listeners.onCommand[0]("toggle-panel", { id: 10, windowId: 1 });
      out.shortcut = take();
      const shared = connect("chrome-extension://testext/sidepanel.html");
      await settle();
      out.mode = lastState(shared).sidePanelMode;
      out.sharedTab = lastState(shared).activeTab?.tabId;
      console.log(JSON.stringify(out));
    `);
    expect(out.baseline).toEqual([
      { op: "options", path: "sidepanel.html", enabled: true },
      { op: "behavior", openPanelOnActionClick: true },
    ]);
    expect(out.shortcut).toEqual([{ op: "open", tabId: 10 }]);
    expect(out.mode).toBe("global");
    expect(out.sharedTab).toBe(20);
  });
});
