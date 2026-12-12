/**
 * The toolbar badge and opt-in desktop alerts (extension/src/notifications.ts, acme-207):
 * badge priority and wording, edge-triggered alert tracking, alert words, and
 * where a clicked alert lands.
 */
import { describe, expect, test } from "bun:test";
import {
  ALERT_COOLDOWN_MS,
  DEFAULT_ALERT_MESSAGE,
  MAX_ALERT_TARGETS,
  READY_BADGE_COLOR,
  UNSEEDED_TRACKER,
  WAITING_BADGE_COLOR,
  alertContent,
  alertDeckUrl,
  alertId,
  badgeState,
  normalizeAlertTargets,
  planJump,
  readyThreadCount,
  rememberAlertTarget,
  sameBadge,
  trackAlerts,
  waitingSessions,
  type AlertTarget,
  type AttentionInput,
  type WaitingSession,
} from "../extension/src/notifications";
import { openTabIndex } from "../extension/src/tab-focus";
import type {
  AnnotationThread,
  ChromeBinding,
  ChromeSeaSession,
  ChromeSeaSnapshot,
  ChromeSessionSummary,
  ChromeTab,
} from "../src/core/chrome-protocol";

const session = (key: string, over: Partial<ChromeSessionSummary> = {}): ChromeSessionSummary =>
  ({
    key,
    target: key.slice(3),
    name: key,
    harness: "claude",
    machine: "dev-server",
    folder: "/ws",
    ticketSlug: null,
    ticketTitle: null,
    status: "working",
    blockedKind: null,
    message: null,
    controllable: true,
    reachable: true,
    project: null,
    ...over,
  }) as ChromeSessionSummary;

const seaRow = (key: string, over: Partial<ChromeSeaSession> = {}): ChromeSeaSession =>
  ({
    key,
    target: key.slice(3),
    name: `Sea ${key}`,
    project: "devhq",
    harness: "claude",
    letter: "C",
    machine: "dev-server",
    isHome: true,
    status: "sailing",
    attention: false,
    role: null,
    ticketSlug: null,
    ticketTitle: null,
    message: null,
    ...over,
  }) as ChromeSeaSession;

const sea = (liveNow: ChromeSeaSession[], harbor: ChromeSeaSession[] = []): ChromeSeaSnapshot =>
  ({ at: 0, summary: { waiting: 0, sailing: 0, anchored: 0, shippedToday: 0 }, liveNow, projects: [], harbor, availableProjects: [] }) as ChromeSeaSnapshot;

const thread = (id: string, status: AnnotationThread["status"]): AnnotationThread => ({ id, status }) as AnnotationThread;

const input = (over: Partial<AttentionInput> = {}): AttentionInput => ({
  connection: "connected",
  sessions: [],
  sea: null,
  threads: [],
  ...over,
});

const waiting = (key: string): WaitingSession => ({ key, name: key, project: null, message: null, ticketSlug: null });

describe("waiting sessions", () => {
  test("joins the sea's attention rows and blocked agent sessions by key, the sea's row winning", () => {
    const got = waitingSessions({
      sea: sea([seaRow("hc:t1", { attention: true, name: "Deck name" }), seaRow("hc:t2")], [seaRow("hc:t3", { attention: true })]),
      sessions: [
        session("hc:t1", { status: "blocked", name: "bridge name" }),
        session("hc:t4", { status: "blocked", project: "payroll-api", message: "Approve?" }),
        session("hc:t5", { status: "working" }),
        session("hc:t6", { status: "blocked", kind: "shell", harness: "shell" }),
      ],
    });
    expect(got.map((s) => s.key)).toEqual(["hc:t1", "hc:t3", "hc:t4"]);
    expect(got[0].name).toBe("Deck name");
    expect(got[2]).toEqual({ key: "hc:t4", name: "hc:t4", project: "payroll-api", message: "Approve?", ticketSlug: null });
  });

  test("an older hub without the sea still counts blocked sessions", () => {
    expect(waitingSessions({ sea: null, sessions: [session("hc:t1", { status: "blocked" })] })).toHaveLength(1);
  });
});

describe("toolbar badge", () => {
  test("agents waiting on him outrank threads ready to verify, in magenta", () => {
    const badge = badgeState(
      input({ sessions: [session("hc:t1", { status: "blocked" }), session("hc:t2", { status: "blocked" })], threads: [thread("a", "done")] }),
    );
    expect(badge).toEqual({ text: "2", color: WAITING_BADGE_COLOR, title: "devhq · 2 agents waiting on you" });
    expect(WAITING_BADGE_COLOR).toBe("#b01b6c");
  });

  test("with nobody waiting, threads ready to verify show in teal", () => {
    const badge = badgeState(input({ threads: [thread("a", "done"), thread("b", "open"), thread("c", "resolved")] }));
    expect(badge).toEqual({ text: "1", color: READY_BADGE_COLOR, title: "devhq · 1 thread ready to verify" });
    expect(READY_BADGE_COLOR).toBe("#0f766e");
  });

  test("singular wording for one agent", () => {
    expect(badgeState(input({ sessions: [session("hc:t1", { status: "blocked" })] })).title).toBe("devhq · 1 agent waiting on you");
  });

  test("counts above nine cap at 9+", () => {
    const many = Array.from({ length: 12 }, (_, i) => session(`hc:t${i}`, { status: "blocked" }));
    expect(badgeState(input({ sessions: many })).text).toBe("9+");
    const ready = Array.from({ length: 10 }, (_, i) => thread(`t${i}`, "done"));
    expect(badgeState(input({ threads: ready })).text).toBe("9+");
    expect(badgeState(input({ threads: ready.slice(0, 9) })).text).toBe("9");
  });

  test("all clear shows no badge at all", () => {
    expect(badgeState(input({ threads: [thread("a", "open")] }))).toEqual({ text: "", color: null, title: "Open devhq" });
  });

  test("a dropped bridge clears the badge, whatever it last knew", () => {
    const stale = { sessions: [session("hc:t1", { status: "blocked" })], threads: [thread("a", "done")] };
    for (const connection of ["disconnected", "connecting", "auth_error"] as const) {
      expect(badgeState(input({ ...stale, connection }))).toEqual({ text: "", color: null, title: "devhq (disconnected)" });
    }
    expect(badgeState(input({ ...stale, connection: "no_token" }))).toEqual({ text: "", color: null, title: "Open devhq" });
  });

  test("identical badges are recognised, so chrome.action is called only on change", () => {
    const a = badgeState(input({ threads: [thread("a", "done")] }));
    expect(sameBadge(null, a)).toBe(false);
    expect(sameBadge(a, badgeState(input({ threads: [thread("b", "done")] })))).toBe(true);
    expect(sameBadge(a, badgeState(input({ threads: [thread("a", "done"), thread("b", "done")] })))).toBe(false);
    expect(sameBadge(a, badgeState(input({ connection: "disconnected" })))).toBe(false);
  });

  test("readyThreadCount counts only Ready (done) threads", () => {
    expect(readyThreadCount([thread("a", "done"), thread("b", "acknowledged"), thread("c", "done")])).toBe(2);
  });
});

describe("edge-triggered alerts", () => {
  const on = (now: number) => ({ enabled: true, now });

  test("the first state after connecting seeds silently, even with agents already waiting", () => {
    const { tracker, alerts } = trackAlerts(UNSEEDED_TRACKER, [waiting("hc:t1"), waiting("hc:t2")], on(0));
    expect(alerts).toEqual([]);
    expect(tracker.seeded).toBe(true);
    expect([...tracker.waitingKeys]).toEqual(["hc:t1", "hc:t2"]);
  });

  test("a session newly waiting fires once; staying waiting fires nothing", () => {
    const seeded = trackAlerts(UNSEEDED_TRACKER, [waiting("hc:t1")], on(0)).tracker;
    const first = trackAlerts(seeded, [waiting("hc:t1"), waiting("hc:t2")], on(1_000));
    expect(first.alerts.map((s) => s.key)).toEqual(["hc:t2"]);
    const steady = trackAlerts(first.tracker, [waiting("hc:t1"), waiting("hc:t2")], on(2_000));
    expect(steady.alerts).toEqual([]);
  });

  test("a session that clears and waits again within the cooldown is not alerted twice", () => {
    let t = trackAlerts(UNSEEDED_TRACKER, [], on(0)).tracker;
    t = trackAlerts(t, [waiting("hc:t1")], on(1_000)).tracker;
    t = trackAlerts(t, [], on(5_000)).tracker;
    expect(trackAlerts(t, [waiting("hc:t1")], on(1_000 + ALERT_COOLDOWN_MS - 1)).alerts).toEqual([]);
  });

  test("after the cooldown it is alerted again", () => {
    let t = trackAlerts(UNSEEDED_TRACKER, [], on(0)).tracker;
    t = trackAlerts(t, [waiting("hc:t1")], on(1_000)).tracker;
    t = trackAlerts(t, [], on(5_000)).tracker;
    expect(trackAlerts(t, [waiting("hc:t1")], on(1_000 + ALERT_COOLDOWN_MS)).alerts.map((s) => s.key)).toEqual(["hc:t1"]);
  });

  test("with alerts off nothing fires, and turning them on never alerts agents already waiting", () => {
    const off = { enabled: false, now: 0 };
    let t = trackAlerts(UNSEEDED_TRACKER, [], off).tracker;
    const r = trackAlerts(t, [waiting("hc:t1")], { ...off, now: 1_000 });
    expect(r.alerts).toEqual([]);
    t = r.tracker;
    expect(trackAlerts(t, [waiting("hc:t1")], on(2_000)).alerts).toEqual([]);
  });

  test("cooldown records are pruned once they lapse", () => {
    let t = trackAlerts(UNSEEDED_TRACKER, [], on(0)).tracker;
    t = trackAlerts(t, [waiting("hc:t1")], on(1_000)).tracker;
    expect(Object.keys(t.lastAlertAt)).toEqual(["hc:t1"]);
    t = trackAlerts(t, [], on(1_000 + ALERT_COOLDOWN_MS)).tracker;
    expect(t.lastAlertAt).toEqual({});
  });
});

describe("alert words", () => {
  test("names the agent and its project, and gives the ask as one plain line", () => {
    expect(alertContent({ name: "Badge work", project: "devhq", message: "**Approve** the `rm -rf` in\n\n- dist/" })).toEqual({
      title: "Waiting on you · Badge work (devhq)",
      message: "Approve the rm -rf in dist/",
    });
  });

  test("skips a project that repeats the name, and falls back when there is no ask", () => {
    expect(alertContent({ name: "devhq", project: "devhq", message: null })).toEqual({
      title: "Waiting on you · devhq",
      message: DEFAULT_ALERT_MESSAGE,
    });
    expect(alertContent({ name: "x", project: null, message: "   " }).message).toBe(DEFAULT_ALERT_MESSAGE);
  });

  test("a long ask is cut short with an ellipsis", () => {
    const { message } = alertContent({ name: "x", project: null, message: "word ".repeat(100) });
    expect(message.length).toBeLessThanOrEqual(180);
    expect(message.endsWith("…")).toBe(true);
  });

  test("one notification ID per session, so a repeat replaces rather than stacks", () => {
    expect(alertId("hc:t1")).toBe(alertId("hc:t1"));
    expect(alertId("hc:t1")).not.toBe(alertId("hc:t2"));
  });
});

describe("click-to-jump", () => {
  const hubUrl = "http://192.168.0.10:8558";
  const binding = (tabId: number, sessionKey: string): ChromeBinding => ({ tabId, sessionKey, boundBy: "user", boundAt: 0, url: "", title: "" });
  const tab = (tabId: number, windowId: number, url: string): ChromeTab => ({ tabId, windowId, url, title: "", active: false, updatedAt: 0 });
  const gmail = tab(11, 1, "https://mail.google.com/");
  const app = tab(12, 2, "http://localhost:3000/");
  const deck = tab(13, 2, `${hubUrl}/`);
  const deckTicket = tab(14, 3, `${hubUrl}/t/acme-207`);
  const live = [session("hc:t1"), session("hc:t2")];
  // The real index the Sea tab's focus pills use, so a clicked alert and a pill agree on a chat's tab.
  const index = (tabs: ChromeTab[], over: { tabSessions?: Record<number, string>; bindings?: ChromeBinding[]; sessions?: ChromeSessionSummary[] } = {}) =>
    openTabIndex({
      tabs,
      tabSessions: over.tabSessions ?? {},
      bindings: over.bindings ?? [],
      preferredSessions: {},
      sessions: over.sessions ?? live,
      sea: null,
      hubOrigin: new URL(hubUrl).origin,
    });

  test("focuses the session's own tab, on any site, and opens its Side Panel", () => {
    const tabs = [gmail, app, deck];
    expect(planJump({ sessionKey: "hc:t1", hubUrl }, index(tabs, { tabSessions: { 11: "hc:t1" } }), tabs)).toEqual({
      kind: "focus",
      tabId: 11,
      windowId: 1,
      openPanel: true,
    });
    expect(planJump({ sessionKey: "hc:t2", hubUrl }, index(tabs, { bindings: [binding(12, "hc:t2")] }), tabs)).toEqual({
      kind: "focus",
      tabId: 12,
      windowId: 2,
      openPanel: true,
    });
  });

  test("before the bridge re-sends its sessions, falls back to the tab bound when the alert fired", () => {
    const tabs = [gmail, app, deck];
    const cold = index(tabs, { tabSessions: { 11: "hc:t1" }, sessions: [] });
    expect(planJump({ sessionKey: "hc:t1", boundTabId: 11, hubUrl }, cold, tabs)).toEqual({ kind: "focus", tabId: 11, windowId: 1, openPanel: true });
  });

  test("skips a bound tab that has since closed", () => {
    const tabs = [app, deck];
    expect(planJump({ sessionKey: "hc:t1", boundTabId: 99, hubUrl }, index(tabs), tabs)).toEqual({ kind: "focus", tabId: 13, windowId: 2, openPanel: false });
  });

  test("with no session tab, focuses a Deck tab, preferring one already on the ticket's page", () => {
    const tabs = [app, deck, deckTicket];
    expect(planJump({ sessionKey: "hc:t1", ticketSlug: "acme-207", hubUrl }, index(tabs), tabs)).toEqual({
      kind: "focus",
      tabId: 14,
      windowId: 3,
      openPanel: false,
    });
    expect(planJump({ sessionKey: "hc:t1", hubUrl }, index(tabs), tabs)).toEqual({ kind: "focus", tabId: 13, windowId: 2, openPanel: false });
  });

  test("with no Deck tab either, opens the ticket's page, else the Deck", () => {
    const tabs = [gmail, app];
    expect(planJump({ sessionKey: "hc:t1", ticketSlug: "acme-207", hubUrl }, index(tabs), tabs)).toEqual({
      kind: "open",
      url: `${hubUrl}/t/acme-207`,
    });
    expect(planJump({ sessionKey: "hc:t1", hubUrl }, index(tabs), tabs)).toEqual({ kind: "open", url: `${hubUrl}/` });
    expect(alertDeckUrl({ hubUrl, ticketSlug: "a b" })).toBe(`${hubUrl}/t/a%20b`);
  });
});

describe("alert targets", () => {
  const target = (sessionKey: string): AlertTarget => ({ sessionKey, hubUrl: "http://127.0.0.1:8558" });

  test("stay bounded, dropping the oldest, and a re-alerted session moves to the newest end", () => {
    let targets: Record<string, AlertTarget> = {};
    for (let i = 0; i < MAX_ALERT_TARGETS + 5; i++) targets = rememberAlertTarget(targets, alertId(`hc:t${i}`), target(`hc:t${i}`));
    expect(Object.keys(targets)).toHaveLength(MAX_ALERT_TARGETS);
    expect(targets[alertId("hc:t0")]).toBeUndefined();
    targets = rememberAlertTarget(targets, alertId("hc:t5"), target("hc:t5"));
    expect(Object.keys(targets).at(-1)).toBe(alertId("hc:t5"));
    expect(Object.keys(targets)).toHaveLength(MAX_ALERT_TARGETS);
  });

  test("normalizing what session storage gave back drops malformed entries", () => {
    expect(normalizeAlertTargets(null)).toEqual({});
    expect(normalizeAlertTargets({ a: target("hc:t1"), b: { sessionKey: 3 }, c: null })).toEqual({ a: target("hc:t1") });
  });
});
