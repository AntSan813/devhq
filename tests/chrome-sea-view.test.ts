/**
 * The Side Panel's Sea tab (extension/src/sea-view.ts, acme-196): the
 * tab badge, the route bar's stops, and the markup it draws from a
 * ChromeSeaSnapshot — tiers in the snapshot's order, Attach and Attached,
 * the one-change project picker, machine icons with their hover names, and
 * everything the hub said escaped; and (acme-209) the pills that bring a
 * chat's or project's open tab forward, the Deck fallback, and Group tabs.
 */
import { describe, expect, test } from "bun:test";
import { seaRouteStops, seaTabBadge, seaViewHtml, type SeaViewContext } from "../extension/src/sea-view";
import { openTabIndex, type OpenTabIndex } from "../extension/src/tab-focus";
import type { ChromeSeaProject, ChromeSeaSession, ChromeSeaSnapshot, ChromeTab } from "../src/core/chrome-protocol";

const machineSessionFixture = (over: Partial<ChromeSeaSession>): ChromeSeaSession => ({
  key: "hc:t0",
  target: "t0",
  name: "chat",
  project: null,
  harness: "claude",
  letter: "C",
  machine: "dev-server",
  machineIconKind: "home",
  machineTitle: "dev-server (home machine)",
  isHome: true,
  status: "anchored",
  attention: false,
  role: null,
  ticketSlug: null,
  ticketTitle: null,
  turns: null,
  ageLabel: null,
  message: null,
  outOfReach: false,
  canMapProject: false,
  ...over,
});

const project = (over: Partial<ChromeSeaProject> = {}): ChromeSeaProject => ({
  key: "project:devhq",
  slug: "devhq",
  name: "devhq",
  chartHref: "/chart?project=devhq",
  counts: { todo: 4, ready: 2, inProgress: 1, inReview: 1, blocked: 0, doneToday: 3 },
  activeTickets: [
    { slug: "acme-196", title: "Side Panel Sea tab", status: "in_progress", waiting: 0 },
    { slug: "acme-197", title: "Chart polish", status: "in_review", waiting: 0 },
    { slug: "acme-198", title: "Peek pager", status: "in_progress", waiting: 2 },
    { slug: "acme-199", title: "Fourth ticket", status: "in_progress", waiting: 0 },
  ],
  activeBoats: [{ key: "hc:t1", name: "Side Panel Sea tab", status: "sailing", stage: "in_progress", harness: "claude", letter: "C" }],
  threadCount: 3,
  readyThreadCount: 1,
  ...over,
});

const snapshot = (over: Partial<ChromeSeaSnapshot> = {}): ChromeSeaSnapshot => ({
  at: 0,
  summary: { waiting: 1, sailing: 1, anchored: 2, shippedToday: 3 },
  liveNow: [machineSessionFixture({ key: "hc:t1", target: "t1", name: "Side Panel Sea tab", status: "sailing", ticketSlug: "acme-196", ticketTitle: "Side Panel Sea tab", turns: 12, ageLabel: "4m" })],
  projects: [project()],
  harbor: [
    machineSessionFixture({ key: "hc:t5", target: "t5", name: "Cafe <Storefront>", status: "anchored", canMapProject: true, project: null, machine: "thinkpad-laptop", machineIconKind: "linux", machineTitle: "thinkpad-laptop (Linux machine over SSH)", isHome: false }),
    machineSessionFixture({ key: "hc:t6", target: "t6", name: "manager", status: "anchored", role: "orchestrator", project: "devhq" }),
  ],
  availableProjects: ["cafe", "devhq"],
  ...over,
});

const ctx = (over: Partial<SeaViewContext> = {}): SeaViewContext => ({
  connected: true,
  attachedKey: null,
  attachable: new Set(["hc:t1", "hc:t5", "hc:t6"]),
  mapping: new Set(),
  harborOpen: true,
  openTabs: noTabs,
  ...over,
});

const noTabs: OpenTabIndex = { matched: [], bySession: new Map(), byProject: new Map(), deck: [] };

const chromeTab = (tabId: number, url: string, title = `Tab ${tabId}`): ChromeTab => ({ tabId, windowId: 1, url, title, active: false, updatedAt: 0 });

/** hc:t1 (devhq by its ticket, sailing) has two tabs, hc:t6 (devhq, harbor) one, hc:t5 (no project) one; the Deck is open. */
const openTabs = (): OpenTabIndex =>
  openTabIndex({
    tabs: [chromeTab(10, "http://localhost:5054/", "Sea <tab>"), chromeTab(11, "http://localhost:5055/"), chromeTab(12, "http://localhost:6000/"), chromeTab(13, "http://localhost:7000/"), chromeTab(14, "http://127.0.0.1:8558/")],
    tabSessions: { 10: "hc:t1", 11: "hc:t1", 12: "hc:t6", 13: "hc:t5" },
    bindings: [],
    preferredSessions: {},
    sessions: [{ key: "hc:t1", project: "devhq" }],
    sea: snapshot(),
    hubOrigin: "http://127.0.0.1:8558",
  });

describe("Sea tab badge and route stops", () => {
  test("the badge counts sailing sessions, turns magenta while something waits, and its title carries the whole summary", () => {
    expect(seaTabBadge(null)).toMatchObject({ count: 0, tone: null });
    expect(seaTabBadge(snapshot())).toEqual({ count: 1, tone: "attn", title: "1 waiting · 1 sailing · 2 anchored · +3 shipped today" });
    expect(seaTabBadge(snapshot({ summary: { waiting: 0, sailing: 2, anchored: 0, shippedToday: 0 } }))).toEqual({
      count: 2,
      tone: "sailing",
      title: "0 waiting · 2 sailing · 0 anchored",
    });
  });

  test("five stops left to right, Blocked inserted after Ready only while something is blocked", () => {
    const c = project().counts;
    expect(seaRouteStops(c).map((s) => [s.label, s.count])).toEqual([
      ["To do", 4],
      ["Ready", 2],
      ["In progress", 1],
      ["In review", 1],
      ["Done today", 3],
    ]);
    expect(seaRouteStops({ ...c, blocked: 2 }).map((s) => s.stage)).toEqual(["todo", "ready", "blocked", "in_progress", "in_review", "done"]);
  });
});

describe("Sea tab markup", () => {
  test("draws the summary, Live now, Projects and Harbor in the snapshot's order, with the Deck's boats and the shared symbols", () => {
    const out = seaViewHtml(snapshot(), ctx());
    expect(out).toContain('<symbol id="b-sail"');
    const order = ["sv-summary", "sv-tier-live", "sv-tier-projects", "sv-tier-harbor"].map((c) => out.indexOf(c));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(out).toContain('<b class="sv-stat-n tnum">+3</b>');
    expect(out).toMatch(/class="sea-boat is-live sail"/);
    expect(out).toMatch(/class="sea-boat is-harbor"/);
    expect(out).toContain("turn 12 · 4m");
  });

  test("project cards: badges, a route bar with a boat at its stage, three Option 1 tickets then +N more, all opening the hub", () => {
    const out = seaViewHtml(snapshot(), ctx());
    expect(out).toContain('data-sv-hub="/chart?project=devhq&amp;status=done">+3 shipped today');
    expect(out).toContain("3 threads · 1 ready");
    expect(out.match(/class="rstop /g)?.length).toBe(5);
    expect(out).toMatch(/<li class="rstop st-in_progress is-passed"><span class="rboat sail"/);
    expect(out.match(/class="ptix" /g)?.length).toBe(3);
    expect(out).toContain('data-sv-ticket="acme-196"');
    expect(out).toContain("2 waiting</span>");
    expect(out).toContain(">+1 more</button>");
  });

  test("Attach on every attachable chat, Attached and an outline on the one bound to this tab, disabled where no terminal attaches", () => {
    const out = seaViewHtml(snapshot(), ctx({ attachedKey: "hc:t1", attachable: new Set(["hc:t1", "hc:t5"]) }));
    expect(out).toMatch(/class="sv-live is-attached"[^>]*data-sv-key="hc:t1"/);
    expect(out).toContain(">Attached</span>");
    expect(out).toContain('data-sv-attach="hc:t5"');
    expect(out).toMatch(/data-sv-attach="hc:t6" disabled/);
  });

  test("a mappable chat gets the one-change project picker (disabled while its change is on the way); others show a quiet chip", () => {
    const out = seaViewHtml(snapshot(), ctx());
    expect(out).toMatch(/<span class="pmap is-none"><select class="pmap-sel" data-sv-map="t5"/);
    expect(out).toContain('<option value="cafe">cafe</option>');
    expect(out).toContain('<span class="pchip">devhq</span>');
    expect(seaViewHtml(snapshot(), ctx({ mapping: new Set(["t5"]) }))).toMatch(/class="pmap is-none busy"><select [^>]*disabled/);
    // Offline: nothing can be mapped.
    expect(seaViewHtml(snapshot(), ctx({ connected: false }))).not.toContain("data-sv-map");
  });

  test("machines are line icons with their full name on hover and as their accessible name", () => {
    const out = seaViewHtml(snapshot(), ctx());
    expect(out).toContain('class="mico mico-linux" role="img" aria-label="thinkpad-laptop (Linux machine over SSH)" data-tip="thinkpad-laptop (Linux machine over SSH)"');
    expect(out).toContain('class="mico mico-home is-home"');
  });

  test("everything the hub said is escaped", () => {
    const out = seaViewHtml(snapshot(), ctx());
    expect(out).toContain("Cafe &lt;Storefront&gt;");
    expect(out).not.toContain("Cafe <Storefront>");
  });

  test("empty, waiting and offline states", () => {
    expect(seaViewHtml(null, ctx())).toContain("Waiting for the hub&#39;s sea");
    expect(seaViewHtml(null, ctx({ connected: false }))).toContain("Connect to devhq serve");
    expect(seaViewHtml(snapshot({ liveNow: [], projects: [], harbor: [] }), ctx())).toContain("Nothing at sea.");
    expect(seaViewHtml(snapshot(), ctx({ connected: false }))).toContain("Offline: showing the sea as it was last seen.");
    expect(seaViewHtml(snapshot(), ctx({ harborOpen: false }))).toMatch(/<details class="sv-tier sv-tier-harbor" data-sv-harbor>/);
  });
});

describe("Sea tab: open tabs (acme-209)", () => {
  test("a chat with open tabs gets a pill beside Attach: a lone tab by its port, several by their count, each titled and escaped", () => {
    const out = seaViewHtml(snapshot(), ctx({ openTabs: openTabs() }));
    expect(out).toMatch(/data-sv-attach="hc:t1"[^>]*>Side Panel Sea tab<\/button><button type="button" class="sv-tabpill" data-sv-tabs="10,11"[^>]*><span aria-hidden="true">↗<\/span> 2 tabs<\/button><button type="button" class="sv-attach"/);
    expect(out).toMatch(/class="sv-tabpill" data-sv-tabs="12"[^>]*>.*:6000<\/button><button type="button" class="sv-attach" data-sv-attach="hc:t6"/);
    expect(out).toContain("Sea &lt;tab&gt; — http://localhost:5054/");
    expect(out).not.toContain("Sea <tab>");
  });

  test("no open tab, no pill", () => {
    expect(seaViewHtml(snapshot(), ctx())).not.toContain("data-sv-tabs");
  });

  test("a project card with open tabs gets a pill for all of them (its project's and its boats'), never the Deck's", () => {
    const out = seaViewHtml(snapshot(), ctx({ openTabs: openTabs() }));
    expect(out).toMatch(/<span class="proj-badges"><button type="button" class="sv-tabpill" data-sv-tabs="10,11,12"[^>]*>.*3 tabs<\/button>/);
    expect(out).not.toContain("data-sv-deck");
    expect(out).not.toMatch(/data-sv-tabs="[^"]*14/);
  });

  test("a project card with no open tab offers its Deck page instead, only while connected", () => {
    const out = seaViewHtml(snapshot(), ctx());
    expect(out).toContain('<span class="proj-badges"><button type="button" class="sv-tabpill is-deck" data-sv-deck="/chart?project=devhq"');
    expect(out).toContain("↗</span> Deck</button>");
    expect(seaViewHtml(snapshot(), ctx({ connected: false }))).not.toContain("data-sv-deck");
  });

  test("Group tabs shows once two open tabs belong to projects", () => {
    expect(seaViewHtml(snapshot(), ctx({ openTabs: openTabs() }))).toContain(
      '<button type="button" class="sv-group" data-sv-group title="Group open Chrome tabs by devhq project">Group tabs</button>',
    );
    expect(seaViewHtml(snapshot(), ctx())).not.toContain("data-sv-group");
    const one = openTabIndex({ tabs: [chromeTab(10, "http://localhost:5054/")], tabSessions: { 10: "hc:t1" }, bindings: [], preferredSessions: {}, sessions: [], sea: snapshot(), hubOrigin: null });
    expect(seaViewHtml(snapshot(), ctx({ openTabs: one }))).not.toContain("data-sv-group");
  });
});
