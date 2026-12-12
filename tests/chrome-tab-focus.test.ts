/**
 * Which open Chrome tabs belong to which chat and project (extension/src/tab-focus.ts,
 * acme-209): the Sea tab's focus pills, the Deck fallback, repeated clicks walking a
 * project's tabs, the tab-group colors, and the grouping plan the background carries out.
 */
import { describe, expect, test } from "bun:test";
import { workspaceTabPanelOps } from "../extension/src/sidepanel-mode";
import {
  deckTabFor,
  existingWorkspaceTab,
  groupableTabCount,
  groupSummary,
  isHubTicketPage,
  nextTabToFocus,
  openTabIndex,
  projectCardTabs,
  TAB_GROUP_COLORS,
  tabGroupColor,
  tabGroupPlan,
  tabPillLabel,
  workspaceTabRequest,
  type TabIndexInput,
} from "../extension/src/tab-focus";
import type { ChromeSeaSession, ChromeSeaSnapshot, ChromeTab, ChromeWorkspaceEntry } from "../src/core/chrome-protocol";

const tab = (tabId: number, url: string, windowId = 1): ChromeTab => ({ tabId, windowId, url, title: `tab ${tabId}`, active: false, updatedAt: 0 });

const seaSession = (key: string, project: string | null): ChromeSeaSession => ({
  key,
  target: key.slice(3),
  name: key,
  project,
  harness: "claude",
  letter: "C",
  machine: "home",
  machineIconKind: "home",
  machineTitle: "home",
  isHome: true,
  status: "sailing",
  attention: false,
  role: null,
  ticketSlug: null,
  ticketTitle: null,
  turns: null,
  ageLabel: null,
  message: null,
  outOfReach: false,
  canMapProject: false,
});

const sea = (over: Partial<ChromeSeaSnapshot> = {}): ChromeSeaSnapshot => ({
  at: 0,
  summary: { waiting: 0, sailing: 2, anchored: 1, shippedToday: 0 },
  liveNow: [seaSession("hc:t1", "devhq"), seaSession("hc:t2", "payroll-api")],
  projects: [],
  harbor: [seaSession("hc:t3", "devhq")],
  availableProjects: ["devhq", "payroll-api"],
  ...over,
});

const input = (over: Partial<TabIndexInput> = {}): TabIndexInput => ({
  tabs: [
    tab(10, "http://localhost:5054/"),
    tab(11, "http://localhost:8169/claims"),
    tab(12, "http://localhost:5055/", 2),
    tab(13, "http://127.0.0.1:8558/chart?project=devhq"),
    tab(14, "http://localhost:9999/"),
  ],
  tabSessions: { 10: "hc:t1" },
  bindings: [
    { tabId: 11, sessionKey: "hc:t2", boundBy: "user" },
    { tabId: 14, sessionKey: "hc:t1", boundBy: "agent" },
  ],
  preferredSessions: { "http://localhost:5055": "hc:t3" },
  sessions: [
    { key: "hc:t1", project: null },
    { key: "hc:t2", project: "payroll-api" },
    { key: "hc:t3", project: null },
  ],
  sea: sea(),
  hubOrigin: "http://127.0.0.1:8558",
  ...over,
});

const ids = (tabs: readonly ChromeTab[] | undefined) => (tabs ?? []).map((t) => t.tabId);

describe("open tabs by chat and project", () => {
  test("a tab belongs to its own binding, a user binding, or its origin's preferred chat; agent bindings and the Deck do not count", () => {
    const index = openTabIndex(input());
    expect(ids(index.bySession.get("hc:t1"))).toEqual([10]);
    expect(ids(index.bySession.get("hc:t2"))).toEqual([11]);
    expect(ids(index.bySession.get("hc:t3"))).toEqual([12]);
    expect(ids(index.byProject.get("devhq"))).toEqual([10, 12]);
    expect(ids(index.byProject.get("payroll-api"))).toEqual([11]);
    expect(ids(index.deck)).toEqual([13]);
    expect(groupableTabCount(index)).toBe(3);
  });

  test("a binding to a chat that has gone counts for nothing", () => {
    const index = openTabIndex(input({ tabSessions: { 10: "hc:gone" }, bindings: [], preferredSessions: {} }));
    expect(index.bySession.size).toBe(0);
    expect(groupableTabCount(index)).toBe(0);
  });

  test("the sea's project for a chat wins over the session list's; a chat on no project still has its tabs", () => {
    const index = openTabIndex(input({ sea: sea({ liveNow: [seaSession("hc:t1", "cafe"), seaSession("hc:t2", null)] }) }));
    expect(ids(index.byProject.get("cafe"))).toEqual([10]);
    // hc:t2 has no sea project but the session list says payroll-api.
    expect(ids(index.byProject.get("payroll-api"))).toEqual([11]);
    const noProject = openTabIndex(input({ sea: null, sessions: [{ key: "hc:t1", project: null }] }));
    expect(ids(noProject.bySession.get("hc:t1"))).toEqual([10]);
    expect(noProject.byProject.size).toBe(0);
  });

  test("with no hub origin known, every tab is matched as an app tab", () => {
    const index = openTabIndex(input({ hubOrigin: null, preferredSessions: { "http://127.0.0.1:8558": "hc:t2" } }));
    expect(index.deck).toEqual([]);
    expect(ids(index.bySession.get("hc:t2"))).toEqual([11, 13]);
  });

  test("a project card gathers its project's tabs and its boats' tabs once each, in strip order", () => {
    const index = openTabIndex(input());
    const boatT2 = { key: "hc:t2", name: "b", status: "sailing" as const, stage: null, harness: "claude" as const, letter: "C" };
    // payroll-api' own tab (11) sits between devhq's 10 and 12 in the strip.
    expect(ids(projectCardTabs(index, { slug: "devhq", activeBoats: [boatT2] }))).toEqual([10, 11, 12]);
    expect(ids(projectCardTabs(index, { slug: "devhq", activeBoats: [] }))).toEqual([10, 12]);
    const boat = { key: "hc:t1", name: "a", status: "sailing" as const, stage: null, harness: "claude" as const, letter: "C" };
    // A project with no tab of its own: only its boats lead to tabs.
    expect(ids(projectCardTabs(index, { slug: "nobody", activeBoats: [boat, { ...boat, key: "hc:t2" }] }))).toEqual([10, 11]);
    expect(ids(projectCardTabs(index, { slug: "devhq", activeBoats: [boat] }))).toEqual([10, 12]);
    expect(projectCardTabs(index, { slug: "nobody", activeBoats: [] })).toEqual([]);
  });
});

describe("focusing and labels", () => {
  test("a click brings the first tab forward, and repeated clicks walk the rest and wrap around", () => {
    const tabs = [tab(1, "http://localhost:1/"), tab(2, "http://localhost:2/"), tab(3, "http://localhost:3/")];
    expect(nextTabToFocus(tabs, null)?.tabId).toBe(1);
    expect(nextTabToFocus(tabs, 99)?.tabId).toBe(1);
    expect(nextTabToFocus(tabs, 1)?.tabId).toBe(2);
    expect(nextTabToFocus(tabs, 3)?.tabId).toBe(1);
    expect(nextTabToFocus([tabs[0]!], 1)?.tabId).toBe(1);
    expect(nextTabToFocus([], 1)).toBeNull();
  });

  test("the Deck tab already showing the page is reused, else any Deck tab, else none", () => {
    const deck = [tab(1, "http://127.0.0.1:8558/"), tab(2, "http://127.0.0.1:8558/chart?project=devhq")];
    expect(deckTabFor(deck, "http://127.0.0.1:8558/chart?project=devhq")?.tabId).toBe(2);
    expect(deckTabFor(deck, "http://127.0.0.1:8558/chart?project=cafe")?.tabId).toBe(1);
    expect(deckTabFor([], "http://127.0.0.1:8558/")).toBeNull();
  });

  test("a lone tab is labelled by its port or host; several by their count", () => {
    expect(tabPillLabel([tab(1, "http://localhost:5054/x")])).toBe(":5054");
    expect(tabPillLabel([tab(1, "https://ui.feat.dev.localhost/")])).toBe("ui.feat.dev.localhost");
    expect(tabPillLabel([tab(1, "not a url")])).toBe("tab");
    expect(tabPillLabel([tab(1, "http://localhost:1/"), tab(2, "http://localhost:2/")])).toBe("2 tabs");
  });

  test("the toast counts tabs and projects in plain words", () => {
    expect(groupSummary(4, 2)).toBe("Grouped 4 tabs across 2 projects");
    expect(groupSummary(1, 1)).toBe("Grouped 1 tab across 1 project");
  });
});

describe("tab groups", () => {
  test("a project's color is one of Chrome's nine and the same every time", () => {
    for (const p of ["devhq", "docs-site", "payroll-api", "cafe", "", "a-very-long-project-name"]) {
      expect(TAB_GROUP_COLORS).toContain(tabGroupColor(p));
      expect(tabGroupColor(p)).toBe(tabGroupColor(p));
    }
    const spread = new Set(Array.from({ length: 60 }, (_, i) => tabGroupColor(`project-${i}`)));
    expect(spread.size).toBeGreaterThanOrEqual(7);
  });

  test("one step per (window, project), joining a same-titled group in that window only", () => {
    const index = openTabIndex(
      input({
        tabs: [tab(10, "http://localhost:5054/"), tab(11, "http://localhost:8169/"), tab(12, "http://localhost:5055/", 2), tab(15, "http://localhost:5056/")],
        tabSessions: { 10: "hc:t1", 15: "hc:t3" },
      }),
    );
    const existing = [
      { id: 700, windowId: 1, title: "devhq" },
      { id: 701, windowId: 2, title: "other" },
      { id: 702, windowId: 3, title: "payroll-api" },
    ];
    expect(tabGroupPlan(index.byProject, existing)).toEqual([
      { windowId: 1, project: "devhq", tabIds: [10, 15], color: tabGroupColor("devhq"), groupId: 700 },
      { windowId: 2, project: "devhq", tabIds: [12], color: tabGroupColor("devhq"), groupId: null },
      { windowId: 1, project: "payroll-api", tabIds: [11], color: tabGroupColor("payroll-api"), groupId: null },
    ]);
  });

  test("no tabs on a project: nothing to group", () => {
    expect(tabGroupPlan(new Map(), [{ id: 1, windowId: 1, title: "devhq" }])).toEqual([]);
  });
});

describe("acme-227: Open workspace in Chrome, and workspace tabs", () => {
  const planner: ChromeWorkspaceEntry = {
    uid: "w1",
    slug: "feat-planner",
    project: "app",
    branch: "feat-planner",
    dir: "/ws/app/feat-planner",
    ticketSlug: "app-7",
    ticketTitle: "Weekly planner",
    sessionId: "hc:t4",
    ports: [30401, 30402],
    hosts: ["web.feat-planner.dev.localhost"],
  };
  const hub = "http://127.0.0.1:8558";
  const msg = (url: unknown, extra: Record<string, unknown> = {}) => ({ url, workspaceSlug: "feat-planner", ticketSlug: "app-7", sessionId: "hc:t4", ...extra });

  test("a click is honored only from a loopback or LAN page, to a loopback or LAN http(s) URL", () => {
    expect(workspaceTabRequest("http://192.168.0.10:8558/t/app-7", msg("http://192.168.0.10:30401/"))).toEqual({
      url: "http://192.168.0.10:30401/",
      workspaceSlug: "feat-planner",
      ticketSlug: "app-7",
      sessionId: "hc:t4",
    });
    expect(workspaceTabRequest(`${hub}/t/app-7`, msg(" http://localhost:30401/plan ", { workspaceSlug: "", sessionId: "  " }))).toEqual({
      url: "http://localhost:30401/plan",
      workspaceSlug: null,
      ticketSlug: "app-7",
      sessionId: null,
    });
    // Public targets, public senders, non-web schemes, and malformed clicks are refused.
    for (const url of ["https://example.com/", "http://8.8.8.8:30401/", "javascript:alert(1)", "file:///etc/passwd", "chrome://settings", "", 42, null]) {
      expect(workspaceTabRequest(`${hub}/t/app-7`, msg(url))).toBeNull();
    }
    expect(workspaceTabRequest("https://evil.example/t/app-7", msg("http://localhost:30401/"))).toBeNull();
    expect(workspaceTabRequest(undefined, msg("http://localhost:30401/"))).toBeNull();
  });

  test("the workspace's open tab is brought forward (same origin, the sender's window first; else its other port or host); none means a new tab", () => {
    const tabs = [tab(1, `${hub}/t/app-7`, 1), tab(2, "http://localhost:30401/old", 2), tab(3, "http://localhost:30401/plan", 1), tab(4, "https://web.feat-planner.dev.localhost/", 1)];
    expect(existingWorkspaceTab(tabs, "http://localhost:30401/", [planner], 1)?.tabId).toBe(3);
    expect(existingWorkspaceTab(tabs, "http://localhost:30401/", [planner], 2)?.tabId).toBe(2);
    // Another port of the same workspace: its tab on the Caddy host is the same workspace.
    expect(existingWorkspaceTab([tabs[0]!, tabs[3]!], "http://127.0.0.1:30402/", [planner], 1)?.tabId).toBe(4);
    // Unknown to the map, and no tab at its origin: open a new one.
    expect(existingWorkspaceTab(tabs, "http://localhost:30999/", [planner], 1)).toBeNull();
    expect(existingWorkspaceTab([tabs[0]!], "http://localhost:30401/", [planner], 1)).toBeNull();
  });

  test("the panel opens in the click's gesture where it can: on the open workspace tab, or the window's panel in global mode; never on the Ticket page in per-tab mode", () => {
    expect(workspaceTabPanelOps("per-tab", 1, 3)).toEqual([
      { op: "options", tabId: 3, path: "sidepanel.html?tabId=3", enabled: true },
      { op: "open", tabId: 3 },
    ]);
    expect(workspaceTabPanelOps("global", 1, 3)).toEqual([{ op: "open", tabId: 3 }]);
    expect(workspaceTabPanelOps("global", 1, null)).toEqual([{ op: "open", tabId: 1 }]);
    expect(workspaceTabPanelOps("per-tab", 1, null)).toEqual([]);
  });

  test("the content script is put on the hub's Ticket pages, at its origin or its port on a LAN host", () => {
    expect(isHubTicketPage(`${hub}/t/app-7`, hub)).toBe(true);
    expect(isHubTicketPage(`${hub}/t/app-7/?x=1#now`, hub)).toBe(true);
    expect(isHubTicketPage("http://192.168.0.10:8558/t/app-7", hub)).toBe(true);
    expect(isHubTicketPage(`${hub}/chart`, hub)).toBe(false);
    expect(isHubTicketPage(`${hub}/t/app-7/services/start`, hub)).toBe(false);
    expect(isHubTicketPage("http://localhost:30401/t/app-7", hub)).toBe(false);
    expect(isHubTicketPage("https://example.com:8558/t/app-7", hub)).toBe(false);
  });

  test("a tab on a workspace's app belongs to its agent, with nothing bound by hand", () => {
    const index = openTabIndex({
      tabs: [tab(3, "http://localhost:30401/plan"), tab(5, "http://localhost:5173/")],
      tabSessions: {},
      bindings: [],
      workspaces: [planner],
      preferredSessions: {},
      sessions: [{ key: "hc:t4", project: "app" }],
      sea: null,
      hubOrigin: hub,
    });
    expect(index.bySession.get("hc:t4")?.map((t) => t.tabId)).toEqual([3]);
    expect(index.byProject.get("app")?.map((t) => t.tabId)).toEqual([3]);
  });
});
