/**
 * The Deck's pages as pure functions of data (ui-spec 2.1, 3, 4, 11): facts
 * from the deck fixtures in, HTML out. Rule ids are the spec's.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { ORCHESTRATOR_ROLE, PROJECT_LABEL, ROLE_LABEL, RUN_LABEL } from "../src/core/agents/terminal";
import { parseBlockedPrompt } from "../src/core/blocked-prompt";
import type { Facts } from "../src/core/facts";
import { logbook, type LogRange } from "../src/core/logbook";
import { deck } from "../src/core/needs";
import { DECK_REGIONS, deckPage } from "../src/web/deck";
import { KEY_ROWS, mapKey } from "../src/web/marks";
import { titleOf } from "../src/web/shell";
import { rangeQuery, type DeckView, type Flash } from "../src/web/view";
import { inOrder, type RouteThreadCounts } from "../src/core/sea-snapshot";
import {
  chat,
  claudeTerminal,
  event,
  facts,
  hoursAgo,
  listed,
  minutesAgo,
  NOW,
  ready,
  review,
  run,
  runFinished,
  terminal,
  ticket,
  workspace,
} from "./deck-fixtures";
import { hcInSentences } from "./helpers";

function view(
  f: Facts,
  o: { range?: LogRange; canChange?: boolean; flash?: Flash | null; armed?: DeckView["armed"]; routeThreads?: Record<string, RouteThreadCounts>; projects?: string[] } = {},
): DeckView {
  const range = o.range ?? "since-yesterday";
  return {
    data: { at: f.now, home: f.home, ...deck(f), logbook: logbook(f, range) },
    range,
    query: rangeQuery(range),
    canChange: o.canChange ?? true,
    machine: "devbox",
    service: { running: true },
    flash: o.flash ?? null,
    armed: o.armed ?? null,
    gen: 3,
    ...(o.routeThreads ? { routeThreads: o.routeThreads } : {}),
    ...(o.projects ? { projects: o.projects } : {}),
  };
}

/** A live claude run on ticket `id` in project app, in terminal t<id>. */
function agent(id: number, over: Parameters<typeof claudeTerminal>[0], ticketOver: Partial<ReturnType<typeof ticket>> = {}, runOver: Partial<ReturnType<typeof run>> = {}) {
  return {
    run: run({ id, ticket_id: id, terminal_id: `t${id}`, folder: `/ws/app/${id}`, launch_id: `L${id}`, ...runOver }),
    terminal: listed(claudeTerminal({ cwd: `/ws/app/${id}`, labels: { [RUN_LABEL]: `L${id}` }, ...over })),
    ticket: ticket({ id, title: `Ticket ${id}`, ...ticketOver }),
  };
}

/** Every mark the sea can draw: each state word, a machine out of reach, a crowded stop, a buoy, a rock, a number, the dotted route. */
function everyMark(): Facts {
  const agents = [
    agent(1, { id: "t1", status: "working", statusAt: minutesAgo(5) }),
    agent(2, { id: "t2", status: "working", statusAt: minutesAgo(40) }, {}, { harness_session_id: "s-quiet" }),
    agent(3, { id: "t3", status: "idle", statusAt: minutesAgo(50) }),
    agent(4, { id: "t4", status: "done", statusAt: minutesAgo(20) }, { status: "in_review" }),
    agent(5, { id: "t5", status: "blocked", blockedKind: "question", message: "answer: Swap or replace? (Swap · Replace)", statusAt: minutesAgo(3), labels: { [RUN_LABEL]: "L5", where: "agents / planner" } }),
    agent(6, { id: "t6", status: "error", message: "API Error: 529", statusAt: minutesAgo(9) }),
    agent(7, { id: "t7", status: "unknown" }, { status: "refined" }),
  ];
  return facts({
    sources: [
      { backend: "hc", machine: null, reach: "reachable", why: null },
      { backend: "hc", machine: "win-desk", reach: "out-of-reach", why: "Herdr reports it unreachable" },
    ],
    runs: [
      ...agents.map((a) => a.run),
      // A live run whose terminal is gone: lost.
      run({ id: 8, ticket_id: 8, terminal_id: "t8", folder: "/ws/app/8" }),
      // A run on a machine out of reach: greyed, no report.
      run({ id: 9, ticket_id: 9, terminal_id: "t9", machine: "win-desk", folder: "/ws/app/9" }),
    ],
    terminals: [...agents.map((a) => a.terminal), listed(claudeTerminal({ id: "tz", status: "working", cwd: "/home/me/notes" }))],
    tickets: [
      ...agents.map((a) => a.ticket),
      ticket({ id: 8 }),
      ticket({ id: 9 }),
      ticket({ id: 10, project: "quant", status: "in_review", title: "Slippage model for thin tickers" }),
      ticket({ id: 11, project: "quant", status: "blocked", blocked_reason: "waiting on credentials" }),
      ticket({ id: 12, project: "shorts", status: "inbox" }),
    ],
    reviews: [review({ ticket_id: 10, body: "The fit leaks next-day fills.\nMore." }), review({ ticket_id: 10, body: "Nit." })],
    chats: [chat({ sessionId: "s-quiet", folder: "/ws/app/2", lastActivityAt: minutesAgo(25) })],
    events: [runFinished({ run_id: 4, ticket_id: 4, at: minutesAgo(20) }, { turn: 2, message: "Done. Want the cart too?" })],
  });
}

/** The Tidy fold alone: it sits above the cards and the lighthouse, whose marks aren't Tidy's. */
const tidyFold = (html: string): string => html.match(/<details class="fold tidy"[^]*?<\/details>/)?.[0] ?? "";

const marksIn = (html: string): Set<string> =>
  new Set([...html.matchAll(/data-marks="([^"]*)"/g)].flatMap((m) => m[1].split(" ").filter(Boolean)));

describe("Y9: Herdr in every sentence", () => {
  test("no sentence on the Deck, its cards, boats, map key or Tidy says hc; hc is only inside a command", () => {
    const page = deckPage(view(everyMark()));
    expect(hcInSentences(page)).toEqual([]);
    // The check itself sees an hc in a sentence.
    expect(hcInSentences("<p>hc reports it busy.</p>")).toHaveLength(1);
  });
});

describe("the map key (4.3)", () => {
  test("MK3: every data-marks id drawn on the sea has a row in the map key", () => {
    const sea = DECK_REGIONS["deck.sea"](view(everyMark())).text;
    const drawn = marksIn(sea);
    expect(drawn.size).toBeGreaterThan(5);
    const key = mapKey().text;
    const rows = new Set([...key.matchAll(/data-key-mark="([^"]*)"/g)].map((m) => m[1]));
    for (const mark of drawn) expect([mark, rows.has(mark)]).toEqual([mark, true]);
  });

  test("MK2: two lists of a picture and a line of at most eight words, with no links or actions", () => {
    const key = mapKey().text;
    expect(key).toContain('<h3 class="label">Boats</h3>');
    expect(key).toContain('<h3 class="label">Projects</h3>');
    expect(key).not.toContain("<a ");
    // Its only button closes it (MK1).
    expect([...key.matchAll(/<button/g)].length).toBe(1);
    // The line after the bold word.
    for (const r of KEY_ROWS) {
      const line = typeof r.line === "string" ? r.line : r.line.text.replace(/<[^>]+>/g, "");
      expect([r.mark, line.split(/\s+/).filter((w) => w !== "" && w !== "·").length <= 8]).toEqual([r.mark, true]);
    }
  });

  test("MK1, acme-216: the rail's Key opens the key; the sea draws no band, legend or Key of its own; Close takes focus", () => {
    const v = view(everyMark());
    const rail = DECK_REGIONS["deck.glance"](v).text;
    expect(rail).toContain('<button type="button" class="btn ghost flat rail-key" popovertarget="mapkey" aria-label="Map key"');
    expect(rail).toContain('class="rail-key-ico"');
    const sea = DECK_REGIONS["deck.sea"](v).text;
    expect(sea).toContain('<h2 id="h-sea" class="sr">At sea</h2>');
    expect(sea).not.toContain("sea-legend");
    expect(sea).not.toContain("sec-h");
    expect(sea).not.toContain('popovertarget="mapkey"');
    expect(sea).not.toContain("C·X·P·A");
    const key = mapKey().text;
    expect(key).toMatch(/<div popover id="mapkey" role="dialog" aria-labelledby="mapkey-t"/);
    expect(key).toMatch(/popovertargetaction="hide" autofocus>Close</);
  });

  test("acme-216: the key names what the Deck draws now (dots, ORCH, the five-stop route, threads) and nothing it retired", () => {
    const key = mapKey().text;
    expect([...key.matchAll(/data-key-mark="([^"]*)"/g)].map((m) => m[1])).toEqual([
      "boat-sailing",
      "boat-anchored",
      "boat-blocked",
      "boat-finished",
      "boat-quiet",
      "boat-died",
      "boat-no-report",
      "letter",
      "far",
      "dot",
      "orch",
      "route",
      "buoy",
      "threads",
    ]);
    expect(key).toContain('<span class="pill-orch">ORCH</span>');
    expect(key).toContain('<span class="badge-threads has-ready">2</span>');
    for (const gone of ["+2", "rock", "stop n", "Waves", "A number"]) expect([gone, key.includes(gone)]).toEqual([gone, false]);
  });
});

describe("the sea (Option A: Live Activity Deck + Project Progress Cards + Harbor)", () => {
  test("4.2: every session and buoy is a button named by its slug, harness, machine, state and stop", () => {
    const sea = DECK_REGIONS["deck.sea"](view(everyMark())).text;
    const names = [...sea.matchAll(/<button type="button" class="mk[^"]*"[^>]*><span class="sr">([^<]*)<\/span>/g)].map((m) => m[1]);
    expect(names).toContain("acme-5, claude on devbox, blocked on you, In progress");
    expect(names).toContain("acme-9, claude on win-desk, no report, its machine out of reach, In progress");
    expect(names).toContain("acme-4, claude on devbox, finished, In review");
    expect(names).toContain("acme-10, no agent, 2 waiting");
    expect(names).toContain("claude on devbox in /home/me/notes, sailing, not on a ticket");
  });

  /** A boat's button, from its opening tag to its closing one. */
  const boatIn = (sea: string, slug: string) => {
    const at = sea.indexOf(`<span class="sr">${slug},`);
    const start = sea.lastIndexOf("<button", at);
    return sea.slice(start, sea.indexOf("</button>", at));
  };

  test("4.2, S1: an out-of-reach session carries far mark, dashed out-of-reach tone, and no live promotion", () => {
    const sea = DECK_REGIONS["deck.sea"](view(everyMark())).text;
    const far = boatIn(sea, "acme-9");
    expect(far).toContain('data-marks="far letter"');
    expect(far).toContain("is-far");
    expect(far).toContain("out of reach");
    const liveSection = sea.slice(sea.indexOf('class="sea-tier sea-live"'), sea.indexOf('class="sea-tier sea-projects"'));
    expect(liveSection).not.toContain("acme-9");
  });

  test("4.2, M9: a session Herdr reports nothing about is marked no-report, distinct from anchored", () => {
    const sea = DECK_REGIONS["deck.sea"](view(everyMark())).text;
    const none = boatIn(sea, "acme-7");
    expect(none).toContain('data-marks="boat-no-report letter"');
    expect(none).toContain("no report");
    expect(boatIn(sea, "acme-3")).toContain('data-marks="boat-anchored letter"');
    const key = mapKey().text;
    expect(key).toContain("<b>No report.</b> Herdr says nothing about it.");
    expect(key).toContain("<b>Outlined.</b> Its machine is out of reach.");
    expect(key).not.toContain("Greyed");
  });

  test("V8: each machine out of reach is named once, in a line closing the chart, with no since when devhq doesn't know", () => {
    const sea = DECK_REGIONS["deck.sea"](view(everyMark())).text;
    expect(sea).toContain('<p class="far-line">win-desk out of reach.</p>');
    expect(sea.indexOf('class="far-line"')).toBeGreaterThan(sea.lastIndexOf('class="proj-card'));
    expect(sea.match(/win-desk out of reach/g)!.length).toBe(1);
    // With nothing at sea it still closes the empty chart.
    const bare = facts({ sources: [{ backend: "hc", machine: null, reach: "reachable", why: null }, { backend: "hc", machine: "win-desk", reach: "out-of-reach", why: "Herdr reports it unreachable" }] });
    expect(DECK_REGIONS["deck.sea"](view(bare)).text).toContain('<p class="far-line">win-desk out of reach.</p>');
  });

  test("V9: marks at a stop order by urgency, longest in a state first", () => {
    const agents = [
      agent(1, { id: "t1", status: "working", statusAt: minutesAgo(5) }),
      agent(2, { id: "t2", status: "idle", statusAt: minutesAgo(50) }),
      agent(3, { id: "t3", status: "blocked", blockedKind: "permission", message: "approve Bash: ls", statusAt: minutesAgo(1) }),
      agent(4, { id: "t4", status: "unknown" }),
      agent(5, { id: "t5", status: "blocked", blockedKind: "permission", message: "approve Bash: pwd", statusAt: minutesAgo(9) }),
    ];
    const f = facts({
      sources: [
        { backend: "hc", machine: null, reach: "reachable", why: null },
        { backend: "hc", machine: "win-desk", reach: "out-of-reach", why: "Herdr reports it unreachable" },
      ],
      runs: [...agents.map((a) => a.run), run({ id: 6, ticket_id: 6, terminal_id: "t6", machine: "win-desk", folder: "/ws/app/6" })],
      terminals: agents.map((a) => a.terminal),
      tickets: [...agents.map((a) => a.ticket), ticket({ id: 6 }), ticket({ id: 7 })],
      reviews: [review({ ticket_id: 7, body: "Nit." })],
    });
    const stop = deck(f).sea[0].stops.find((s) => s.stop === "in_progress")!;
    const order = inOrder(stop.boats, stop.buoys).map((m) => (m.kind === "buoy" ? `buoy ${m.buoy.ticket}` : m.boat.ticket));
    expect(order).toEqual(["acme-5", "acme-3", "buoy acme-7", "acme-1", "acme-2", "acme-4", "acme-6"]);
  });

  test("LIVE NOW strip surfaces sailing & attention sessions with harness, machine, turn, context, Peek, and deduplicates popovers; omitted when 0 live", () => {
    const f = facts({
      tickets: [
        ticket({ id: 1, project: "devhq", status: "in_progress", title: "Deck Sea Chart redesign" }),
        ticket({ id: 2, project: "devhq", status: "done", title: "Lighthouse polish", updated_at: minutesAgo(15) }),
      ],
      runs: [run({ id: 1, ticket_id: 1, terminal_id: "t1", folder: "/ws/devhq/1", launch_id: "L1" })],
      terminals: [
        listed(claudeTerminal({ id: "t1", cwd: "/ws/devhq/1", status: "working", statusAt: minutesAgo(4), turn: 7, labels: { [RUN_LABEL]: "L1" } })),
      ],
    });
    const sea = DECK_REGIONS["deck.sea"](view(f)).text;
    expect(sea).toContain('<div class="sea-tier sea-live" aria-label="Live now">');
    // The boat itself, under sail (it bobs), its hull lettered for its harness.
    const live = sea.slice(sea.indexOf('<article class="live-card"'), sea.indexOf("</article>", sea.indexOf('<article class="live-card"')));
    expect(live).toContain('<span class="sea-boat is-live sail" aria-hidden="true"><span class="art"><svg aria-hidden="true"><use href="#b-sail"/></svg><span class="h" aria-hidden="true">C</span></span></span>');
    // Its machine as an icon, the full name on hover or focus; no wide text chip.
    expect(live).toContain('<span class="mico mico-home is-home" role="img" aria-label="devbox (home machine)" data-tip="devbox (home machine)" data-machine="devbox" tabindex="0">');
    expect(live).not.toContain("mchip");
    expect(sea).toContain('href="/run/acme-1">Peek</a>');
    expect(sea).toContain('<b>Sailing</b> · <span class="tnum">turn 7 · 4 min</span>');
    expect(sea).toContain('href="/t/acme-1">acme-1</a>');
    // Session appears in both LIVE NOW and Project Agents, but its popover dialog id is emitted only ONCE.
    expect(sea.match(/id="bc-run-1"/g)?.length).toBe(1);

    // When 0 sessions are sailing/attention, LIVE NOW strip is omitted completely.
    const calm = facts({
      tickets: [ticket({ id: 1, project: "devhq", status: "refined", title: "Queued work" })],
      terminals: [listed(claudeTerminal({ id: "t9", cwd: "/home/me/notes", status: "idle", statusAt: minutesAgo(30) }))],
    });
    const calmSea = DECK_REGIONS["deck.sea"](view(calm)).text;
    expect(calmSea).not.toContain('class="sea-tier sea-live"');
    expect(calmSea).toContain('class="sea-tier sea-projects"');
    expect(calmSea).toContain('class="sea-tier sea-harbor"');
  });

  test("PROJECTS cards show +N shipped today, Chrome threads pill, a nautical route bar of clickable stops, up to 3 Option 1 tickets + overflow, and sort active projects first", () => {
    const f = facts({
      tickets: [
        ticket({ id: 1, project: "devhq", status: "in_progress", title: "Deck Sea Chart redesign", updated_at: minutesAgo(5) }),
        ticket({ id: 2, project: "devhq", status: "in_review", title: "Canvas screenshots", updated_at: minutesAgo(10) }),
        ticket({ id: 3, project: "devhq", status: "refined", title: "Ready ticket", updated_at: minutesAgo(20) }),
        ticket({ id: 4, project: "devhq", status: "done", title: "Shipped A", updated_at: minutesAgo(12) }),
        ticket({ id: 5, project: "devhq", status: "done", title: "Shipped B", updated_at: minutesAgo(30) }),
        ticket({ id: 6, project: "devhq", status: "done", title: "Shipped last week", updated_at: NOW - 4 * 86_400_000 }),
        // payroll-api: 5 active tickets (1 blocked + 4 in_progress) -> 4 shown inline + "+1 more →"
        ticket({ id: 10, project: "payroll-api", status: "blocked", title: "Creds gate", blocked_reason: "sandbox", updated_at: minutesAgo(50) }),
        ticket({ id: 11, project: "payroll-api", status: "in_progress", title: "Active 1", updated_at: minutesAgo(60) }),
        ticket({ id: 12, project: "payroll-api", status: "in_progress", title: "Active 2", updated_at: minutesAgo(70) }),
        ticket({ id: 13, project: "payroll-api", status: "in_progress", title: "Active 3", updated_at: minutesAgo(80) }),
        ticket({ id: 14, project: "payroll-api", status: "in_review", title: "Active 4", updated_at: minutesAgo(90) }),
        // backlog: only todo
        ticket({ id: 20, project: "backlog", status: "inbox", title: "Someday", updated_at: minutesAgo(2) }),
      ],
    });
    const sea = DECK_REGIONS["deck.sea"](
      view(f, {
        routeThreads: {
          "project:devhq": { open: 1, acknowledged: 0, done: 1, total: 2, sampleTicket: "acme-1" },
        },
      }),
    ).text;

    // Order: devhq (shipped today + in_progress) before payroll-api (blocked/in_progress) before backlog (only todo).
    expect(sea.indexOf('data-route-key="project:devhq"')).toBeLessThan(sea.indexOf('data-route-key="project:payroll-api"'));
    expect(sea.indexOf('data-route-key="project:payroll-api"')).toBeLessThan(sea.indexOf('data-route-key="project:backlog"'));

    // +2 shipped today (excludes last week's done ticket), header badge + Done today chip + Chrome threads pill.
    expect(sea).toContain("+2 shipped today");
    expect(sea).toContain('href="/t/acme-1#t-tasks">2 threads · 1 ready</a>');
    // The route bar: each stage a stop on one track, its label and count in one centred box.
    // A stage too long for a phone carries its short word too, hidden from a reader, so no stop is cut to "In progr…".
    expect(sea).toContain(
      '<a class="rnode" href="/chart?project=devhq&amp;status=in_progress" title="In progress: 1 ticket"><span class="rmark" aria-hidden="true"></span><span class="rlab"><span class="rl"><span class="rl-full">In progress</span><span class="rl-short" aria-hidden="true">Doing</span></span><b class="rn tnum">1</b></span></a>',
    );
    expect(sea).toContain(
      '<a class="rnode" href="/chart?project=devhq&amp;status=done" title="Done today: 2 tickets"><span class="rmark" aria-hidden="true"></span><span class="rlab"><span class="rl"><span class="rl-full">Done today</span><span class="rl-short" aria-hidden="true">Done</span></span><b class="rn tnum">2</b></span></a>',
    );
    expect(sea).toContain('<span class="rl">Ready</span>');
    expect(sea).not.toContain("stage-chip");
    // Blocked chip appears on payroll-api (blocked=1) and NOT on devhq (blocked=0).
    const devhqCard = sea.slice(sea.indexOf('data-route-key="project:devhq"'), sea.indexOf("</article>", sea.indexOf('data-route-key="project:devhq"')));
    const payrollCard = sea.slice(sea.indexOf('data-route-key="project:payroll-api"'), sea.indexOf("</article>", sea.indexOf('data-route-key="project:payroll-api"')));
    expect(devhqCard).not.toContain("status=blocked");
    // Five stops on devhq, in order; To do and the others it has none of are zero.
    expect([...devhqCard.matchAll(/<span class="rl">(?:<span class="rl-full">)?([^<]+)<\/span>/g)].map((m) => m[1])).toEqual(["To do", "Ready", "In progress", "In review", "Done today"]);
    expect(devhqCard).toContain('<nav class="route-bar" aria-label="devhq stages">');
    expect(devhqCard).toContain('<li class="rstop st-todo is-zero is-passed">');
    expect(payrollCard).toContain('<a class="rnode" href="/chart?project=payroll-api&amp;status=blocked" title="Blocked: 1 ticket"><span class="rmark" aria-hidden="true"></span><span class="rlab"><span class="rl">Blocked</span><b class="rn tnum">1</b></span></a>');
    // Six stops switch to the short words on a wider card than five do.
    expect(payrollCard).toContain('<nav class="route-bar has-blocked" aria-label="payroll-api stages">');
    // PROJECTS is a kicker alone: its cards are their own count.
    expect(sea).toContain('<div class="sea-tier-h">\n    <h3 class="label">Projects</h3>\n  </div>');
    expect(sea).not.toMatch(/\d+ projects?</);
    // Option 1: a status dot and the title, the slug and status only in the hover text; blocked first, three shown, then +N more.
    expect(payrollCard).toContain('<li class="ptix" data-status="blocked"><span class="tdot st-blocked" aria-hidden="true"></span><a class="ptix-link" href="/t/acme-10" title="acme-10 · Blocked · Creds gate"><span class="sr">Blocked: </span><span class="ptix-title">Creds gate</span></a></li>');
    expect(payrollCard.match(/<li class="ptix"/g)?.length).toBe(3);
    expect(payrollCard).not.toContain("ptix-slug");
    expect(payrollCard).not.toContain("ptix-st");
    expect(payrollCard).toContain('href="/chart?project=payroll-api&amp;status=blocked,in_progress,in_review">+2 more</a>');
  });

  test("V4, S6: a project's card names it once, a link to its tickets on the Chart, with no line beneath; its queued tickets link there too", () => {
    const f = facts({ tickets: [ticket({ id: 1, project: "hearth home", status: "inbox" })] });
    const sea = DECK_REGIONS["deck.sea"](view(f)).text;
    expect(sea).toContain('<div class="proj-id"><a class="proj-name" href="/chart?project=hearth%20home">hearth home</a></div>');
    expect(sea).toContain('<p class="ptix-empty">No active tickets · <a href="/chart?project=hearth%20home">1 queued ticket</a></p>');
  });

  test("HARBOR collapses remaining idle chat-only sessions into a compact grid with Fleet piers link, excluding live sessions and deduplicating titles", () => {
    const f = facts({
      projects: [
        { name: "general", repo: "/home/me/general" },
        { name: "beacon", repo: "/home/me/projects/beacon" },
        { name: "ledger-api", repo: "/home/me/projects/ledger-api" },
      ],
      terminals: [
        listed(terminal({ id: "t1", cwd: "/home/me/general", app: "antigravity", status: "working", name: "UX triage bottleneck", statusAt: minutesAgo(3) })),
        listed(claudeTerminal({ id: "t2", cwd: "/home/me/general", status: "idle", name: "Herdr core on Proxmox host", statusAt: minutesAgo(60) })),
        listed(terminal({ id: "t3", cwd: "/home/me/projects/beacon", app: "antigravity", status: "idle", name: "Beacon", statusAt: minutesAgo(120) })),
        listed(claudeTerminal({ id: "t4", cwd: "/home/me/projects/ledger-api", status: "idle", name: "manager", statusAt: minutesAgo(180) })),
        listed(claudeTerminal({ id: "t5", machine: "alpha-box", cwd: "/root", status: "unknown", name: "Home network backup" })),
      ],
      sources: [
        { backend: "hc", machine: null, reach: "reachable", why: null },
        { backend: "hc", machine: "alpha-box", reach: "reachable", why: null },
      ],
    });
    const sea = DECK_REGIONS["deck.sea"](view(f)).text;
    const liveIdx = sea.indexOf('class="sea-tier sea-live"');
    const harborIdx = sea.indexOf('class="sea-tier sea-harbor"');
    expect(liveIdx).toBeGreaterThan(-1);
    expect(harborIdx).toBeGreaterThan(liveIdx);
    const harbor = sea.slice(harborIdx, sea.indexOf("<div popover", harborIdx));
    // Three heard from in the last day, open; the one with no time folded beneath.
    expect(harbor).toContain("3 anchored chats");
    expect(harbor).toContain('<details class="fold harbor-older" data-key="harbor-older"><summary><span>1 older anchored chat</span></summary>');
    expect(harbor.indexOf("Home network backup")).toBeGreaterThan(harbor.indexOf("harbor-older"));
    expect(harbor).toContain('href="/fleet#piers">Fleet piers →</a>');
    // Sailing chat-only session stays in LIVE NOW and is NOT duplicated in Harbor.
    expect(harbor).not.toContain("UX triage bottleneck");
    // Beacon's title equals its route name, so project tag isn't repeated; manager shows ledger-api; /root omits bare "root".
    // Each chat an anchored boat; its project beside it (never its own title again), then its machine as an icon.
    expect(harbor).toContain('<span class="sea-boat is-harbor" aria-hidden="true"><span class="art"><svg aria-hidden="true"><use href="#b-moor"/></svg>');
    expect(harbor).toContain('<span class="hb-title">Beacon</span><span class="hb-age">2h</span></button><span class="hb-meta"><span class="mico mico-home is-home"');
    expect(harbor).toContain('<span class="hb-title">manager</span><span class="hb-age">3h</span></button><span class="hb-meta"><span class="pchip">ledger-api</span><span class="mico mico-home is-home"');
    expect(harbor).toContain('<span class="hb-title">Home network backup</span><span class="hb-age">no report</span></button><span class="hb-meta"><span class="mico mico-remote" role="img" aria-label="alpha-box (remote machine over SSH)" data-tip="alpha-box (remote machine over SSH)" data-machine="alpha-box" tabindex="0">');
    expect(harbor).not.toContain("mchip");
  });

  test("acme-216: Harbor keeps the last day's chats open and folds the rest; all older, it is the fold alone; shared titles get a word apiece", () => {
    const chats = (ages: (number | null)[]) =>
      facts({
        terminals: ages.map((h, idx) =>
          listed(claudeTerminal({ id: `t${idx + 1}`, cwd: `/home/me/c${idx + 1}`, status: "idle", name: `Chat ${idx + 1}`, ...(h === null ? {} : { statusAt: hoursAgo(h) }) })),
        ),
      });
    const harborOf = (f: Facts) => {
      const sea = DECK_REGIONS["deck.sea"](view(f)).text;
      return sea.slice(sea.indexOf('class="sea-tier sea-harbor"'), sea.indexOf("<div popover", sea.indexOf('class="sea-tier sea-harbor"')));
    };
    const mixed = harborOf(chats([1, 23, 25, 48, null]));
    expect(mixed).toContain("2 anchored chats");
    expect(mixed).toContain('<summary><span>3 older anchored chats</span></summary>');
    const open = mixed.slice(0, mixed.indexOf("harbor-older"));
    expect(["Chat 1", "Chat 2"].every((t) => open.includes(t))).toBe(true);
    expect(["Chat 3", "Chat 4", "Chat 5"].some((t) => open.includes(t))).toBe(false);
    // All of them older than a day: no header, no open grid, one folded line that names the Harbor.
    const stale = harborOf(chats([30, 50]));
    expect(stale).not.toContain('class="sea-tier-h"');
    expect(stale).toContain('<details class="fold harbor-older" data-key="harbor-older"><summary><b>Harbor</b> <span>· 2 older anchored chats</span></summary>');
    expect(stale).toContain('href="/fleet#piers">Fleet piers →</a></details>');
    // None older: no fold.
    expect(harborOf(chats([1]))).not.toContain("harbor-older");

    // Two chats called "Cafe Storefront" in different folders: each its folder's name; in one folder: each its terminal.
    const twins = (folders: [string, string]) =>
      harborOf(
        facts({
          terminals: folders.map((cwd, idx) => listed(claudeTerminal({ id: `t${idx + 7}h`, cwd, status: "idle", name: "Cafe Storefront", statusAt: hoursAgo(1) }))),
        }),
      );
    const apart = twins(["/home/me/cafe-web", "/home/me/cafe-api"]);
    expect(apart).toContain('<span class="hb-title">Cafe Storefront</span><span class="hb-hint typed" aria-hidden="true">cafe-web</span>');
    expect(apart).toContain('<span class="hb-title">Cafe Storefront</span><span class="hb-hint typed" aria-hidden="true">cafe-api</span>');
    const together = twins(["/home/me/cafe", "/home/me/cafe"]);
    expect(together).toContain('<span class="hb-hint typed" aria-hidden="true">t7h</span>');
    expect(together).toContain('<span class="hb-hint typed" aria-hidden="true">t8h</span>');
    // A title of its own gets no hint.
    expect(mixed).not.toContain("hb-hint");
  });

  test("acme-216: an unmapped chat's project picker is quiet text on a row until pointed at or focused", () => {
    const css = readFileSync(join(import.meta.dir, "../src/web/assets/devhq.css"), "utf8");
    expect(css).toContain(":is(.hb-meta,.live-chips) .pmap.is-none .pmap-sel{border-color:transparent;background-color:transparent;color:var(--ink-3)}");
    expect(css).toContain(":is(.hb-meta,.live-chips) .pmap.is-none .pmap-sel:focus-visible{");
  });

  test("acme-192: a chat on no ticket gets a one-change project picker in its row and its card; a ticketed run, an orchestrator, or a device that can't change things gets none", () => {
    const f = facts({
      tickets: [ticket({ id: 1, project: "devhq", status: "in_progress", title: "Deck nautical blend" })],
      runs: [run({ id: 1, ticket_id: 1, terminal_id: "t1", folder: "/ws/devhq/1", launch_id: "L1" })],
      sources: [
        { backend: "hc", machine: null, reach: "reachable", why: null },
        { backend: "hc", machine: "thinkpad", reach: "reachable", why: null },
      ],
      terminals: [
        listed(claudeTerminal({ id: "t1", cwd: "/ws/devhq/1", status: "working", statusAt: minutesAgo(4), labels: { [RUN_LABEL]: "L1" } })),
        listed(claudeTerminal({ id: "t2", machine: "thinkpad", cwd: "/home/x", status: "idle", statusAt: minutesAgo(30), name: "Loose chat" })),
        listed(terminal({ id: "to", cwd: "/home/me/projects/meal-plan", app: "antigravity", status: "idle", labels: { [ROLE_LABEL]: ORCHESTRATOR_ROLE, [PROJECT_LABEL]: "meal-plan" } })),
      ],
    });
    const sea = DECK_REGIONS["deck.sea"](view(f, { projects: ["devhq", "meal-plan"], range: "today" })).text;
    const harbor = sea.slice(sea.indexOf('class="sea-tier sea-harbor"'), sea.indexOf("<div popover", sea.indexOf('class="sea-tier sea-harbor"')));
    // The remote loose chat: posts its terminal's address (escaped), No project chosen, the projects to pick, and Map for scripts off.
    expect(harbor).toContain(
      '<form class="pmap is-none" method="post" action="/sessions/thinkpad%2Ft2/project?range=today" data-pmap><label class="sr" for="pm-harbor-hc-thinkpad-t2">Project for Loose chat</label><select id="pm-harbor-hc-thinkpad-t2" name="project" class="pmap-sel" title="Map this chat to a project"><option value="" selected>No project</option><option value="devhq">devhq</option><option value="meal-plan">meal-plan</option></select><button type="submit" class="pmap-go">Map</button></form>',
    );
    // Its popover card offers the same picker.
    const card = sea.slice(sea.indexOf('id="bc-hc-thinkpad-t2"'), sea.indexOf("</div>\n</div>", sea.indexOf('id="bc-hc-thinkpad-t2"')));
    expect(card).toContain('<div class="card-pmap"><span class="label">Project</span><form class="pmap is-none"');
    // The ticketed run and the orchestrator follow their ticket and their label: no picker anywhere for them.
    expect(sea.match(/<form class="pmap/g)?.length).toBe(2);
    expect(sea).not.toContain("/sessions/t1/project");
    expect(sea).not.toContain("/sessions/to/project");
    // Unpaired: the project, if any, as a chip, never a form.
    expect(DECK_REGIONS["deck.sea"](view(f, { projects: ["devhq"], canChange: false })).text).not.toContain("data-pmap");
  });

  test("acme-192: a chat mapped by its devhq.project label leaves the Harbor for its project's card, preselected there; a sailing agent marks its stage on the route bar", () => {
    const f = facts({
      tickets: [
        ticket({ id: 1, project: "devhq", status: "in_progress", title: "Deck nautical blend" }),
        ticket({ id: 2, project: "devhq", status: "in_progress", title: "Machine icons" }),
      ],
      runs: [
        run({ id: 1, ticket_id: 1, terminal_id: "t1", folder: "/ws/devhq/1", launch_id: "L1" }),
        run({ id: 2, ticket_id: 2, terminal_id: "t2", folder: "/ws/devhq/2", launch_id: "L2" }),
      ],
      terminals: [
        listed(claudeTerminal({ id: "t1", cwd: "/ws/devhq/1", status: "working", statusAt: minutesAgo(4), labels: { [RUN_LABEL]: "L1" } })),
        listed(claudeTerminal({ id: "t2", cwd: "/ws/devhq/2", status: "working", statusAt: minutesAgo(6), labels: { [RUN_LABEL]: "L2" } })),
        listed(claudeTerminal({ id: "t9", cwd: "/home/me", status: "idle", statusAt: minutesAgo(30), name: "Mapped chat", labels: { [PROJECT_LABEL]: "devhq" } })),
      ],
    });
    const sea = DECK_REGIONS["deck.sea"](view(f, { projects: ["devhq", "meal-plan"] })).text;
    expect(sea).not.toContain('class="sea-tier sea-harbor"');
    const card = sea.slice(sea.indexOf('data-route-key="project:devhq"'), sea.indexOf("</article>", sea.indexOf('data-route-key="project:devhq"')));
    expect(card).toContain("Mapped chat");
    // Its popover's picker has devhq chosen.
    expect(sea).toContain('<option value="devhq" selected>devhq</option>');
    // Two agents sail In progress: one boat above that stop, counted, under sail; none elsewhere.
    expect(card).toContain('<li class="rstop st-in_progress is-passed"><span class="rboat sail" title="Machine icons · sailing\nDeck nautical blend · sailing"><svg aria-hidden="true" focusable="false"><use href="#b-sail"/></svg><b class="rboat-n tnum">2</b></span><a class="rnode"');
    expect(card.match(/class="rboat[ "]/g)?.length).toBe(1);
  });

  test("W26: a named session on no ticket has its name atop its popover card and its folder in who; one with no name keeps its folder atop", () => {
    const f = facts({
      tickets: [ticket({ id: 1, title: "Aging report importer" })],
      runs: [run({ id: 1, ticket_id: 1, terminal_id: "t1", folder: "/ws/app/1", launch_id: "L1" })],
      terminals: [
        listed(claudeTerminal({ id: "t1", cwd: "/ws/app/1", status: "working", labels: { [RUN_LABEL]: "L1" }, name: "devbox-claude-acme-1" })),
        listed(terminal({ id: "t4", cwd: "/home/me/a", foreground: { name: "codex", argv: ["codex"] }, name: "UX triage bottleneck" })),
        listed(terminal({ id: "t5", cwd: "/home/me/b", app: "antigravity", status: "idle", title: "◑ Retry the upload" })),
        listed(claudeTerminal({ id: "t6", cwd: "/home/me/notes", status: "idle", title: "claude", labels: { where: "work / tab 1" } })),
      ],
    });
    const sea = DECK_REGIONS["deck.sea"](view(f)).text;
    const card = (id: string) => sea.slice(sea.indexOf(`id="${id}"`), sea.indexOf("</div>\n</div>", sea.indexOf(`id="${id}"`)));
    expect(card("bc-hc-t4")).toContain('<b id="bc-hc-t4-t">UX triage bottleneck</b>');
    expect(card("bc-hc-t4")).toContain('<p class="who">codex on devbox in /home/me/a · not on a ticket</p>');
    expect(card("bc-hc-t6")).toContain('<b id="bc-hc-t6-t">/home/me/notes</b>');
    expect(card("bc-hc-t6")).toContain('<p class="who">claude on devbox · not on a ticket</p>');
    for (const letter of ["C", "X", "A"]) expect(sea).toContain(`<span class="h" aria-hidden="true">${letter}</span>`);
  });

  test("W26, S11: a boat's card has its title, who, state and how long, Herdr's message, and its chat as W21 gives it, leading to Peek", () => {
    const sea = DECK_REGIONS["deck.sea"](view(everyMark())).text;
    const card = sea.slice(sea.indexOf('id="bc-run-5"'), sea.indexOf("</div>\n</div>", sea.indexOf('id="bc-run-5"')));
    expect(card).toContain('<b id="bc-run-5-t"><a href="/t/acme-5">Ticket 5</a></b>');
    // W26: a buoy's card links to its ticket too.
    expect(sea).toContain('<b id="bc-buoy-acme-10-t"><a href="/t/acme-10">Slippage model for thin tickers</a></b>');
    expect(card).toContain("claude on devbox");
    expect(card).toContain("<b>Blocked on you</b> · 3 min");
    // W26, P7: what it wants as its waiting card shows it: the reading, never Herdr's raw line beside or in its place.
    expect(card).toContain('<p class="says"><b>Asks you</b></p><blockquote class="q md-body"><p>Swap or replace?</p></blockquote><p class="opts">It offers: Swap · Replace</p>');
    expect(card).not.toContain("answer: Swap or replace?");
    // No link and a terminal devhq can type into: Open its terminal, to Peek's pane, with where its chat is in Herdr beneath (W21).
    expect(card).toContain('<div class="acts"><a class="btn" href="/run/acme-5#screen">Open its terminal</a></div><p class="dest">Its chat is in Herdr · devbox › agents › planner</p>');
    expect(card).not.toContain("Open the chat");
    expect(card).not.toContain("hc attach");
    // P9: a session on a ticket has no "track it".
    expect(card).not.toContain("track it");
  });

  test("W26 (S20): a boat that wants to run something shows the reading, never \"approve Bash: …\"; one devhq can't read is Herdr's message, quoted", () => {
    const blocked = (message: string) => {
      const a = agent(3, { id: "t3", status: "blocked", blockedKind: "permission", message, statusAt: minutesAgo(2) });
      const sea = DECK_REGIONS["deck.sea"](view(facts({ tickets: [a.ticket], runs: [a.run], terminals: [a.terminal] }))).text;
      return { sea, card: sea.slice(sea.indexOf('id="bc-run-3"'), sea.indexOf("</div>\n</div>", sea.indexOf('id="bc-run-3"'))) };
    };
    const read = blocked("approve Bash: psql -f migrate.sql");
    expect(read.card).toContain('<p class="says"><b>Wants to run</b></p><code class="cmd">psql -f migrate.sql</code>');
    expect(read.sea).not.toContain("approve Bash");
    expect(blocked("Claude needs your permission").card).toContain('<blockquote class="q md-body"><p>Claude needs your permission</p></blockquote>');
  });

  test("S11: with a Remote Control link, a boat's card puts the destination line beneath its buttons, as a waiting card does", () => {
    const f = everyMark();
    f.chats.push(chat({ sessionId: "s-one", folder: "/ws/app/1", chatUrl: "https://claude.ai/code/session_one", title: "devbox-claude-acme-1" }));
    f.runs[0] = { ...f.runs[0], harness_session_id: "s-one" };
    const sea = DECK_REGIONS["deck.sea"](view(f)).text;
    const card = sea.slice(sea.indexOf('id="bc-run-1"'), sea.indexOf("</div>\n</div>", sea.indexOf('id="bc-run-1"')));
    expect(card).toContain('<div class="acts"><a class="btn" href="https://claude.ai/code/session_one" target="_blank" rel="noopener noreferrer">Open the chat</a><a class="lnk" href="/run/acme-1#screen">open its terminal</a></div><p class="dest">Remote Control · devbox-claude-acme-1</p>');
  });

  test("P9: a hand-started untracked session has a quiet track it, to Peek's fold, opened", () => {
    const f = everyMark();
    f.terminals.push(listed(claudeTerminal({ id: "t9", cwd: "/home/me/notes", status: "idle" })));
    const sea = DECK_REGIONS["deck.sea"](view(f)).text;
    const card = sea.slice(sea.indexOf('id="bc-hc-t9"'), sea.indexOf("</div>\n</div>", sea.indexOf('id="bc-hc-t9"')));
    expect(card).toContain('<a class="lnk" href="/run/t9?track=1#track">track it</a>');
  });

  test("untracked chats in a registered project's checkout integrate into its card's agents strip (no separate wavy sub-lane) with track-it cards", () => {
    const f = facts({
      projects: [
        { name: "touch", repo: "/home/me/projects/touch" },
        { name: "quant", repo: "/home/me/projects/quant" },
      ],
      tickets: [ticket({ id: 1, project: "touch", status: "in_progress", title: "Cadence sync", updated_at: minutesAgo(120) })],
      terminals: [
        listed(claudeTerminal({ id: "t1", cwd: "/home/me/projects/touch", status: "working", statusAt: minutesAgo(4) })),
        listed(claudeTerminal({ id: "t2", cwd: "/home/me/projects/quant", status: "idle", statusAt: minutesAgo(1) })),
      ],
    });
    const sea = DECK_REGIONS["deck.sea"](view(f)).text;
    // touch (open ticket + working untracked chat): appears in LIVE NOW with active ticket context, and in Project Card's agents strip.
    expect(sea).toContain('<div class="proj-agents" aria-label="touch agents">');
    expect(sea).toContain('Active:</span> <a class="ctx-ticket" href="/t/acme-1" title="acme-1 · Cadence sync">Cadence sync</a>');
    expect(sea).not.toContain("water dotted");
    // quant (idle untracked chat, 0 tickets): sits compactly in Harbor.
    expect(sea).toContain('class="sea-tier sea-harbor"');
    expect(sea).toContain("1 anchored chat");
    // Both untracked boats get their popover card with track it.
    expect(sea).toContain('href="/run/t1?track=1#track">track it</a>');
    expect(sea).toContain('href="/run/t2?track=1#track">track it</a>');
  });

  test("per-project orchestrators show ORCH badge and Orchestrator title (never General or raw prompt titles), with project orchestrator popover", () => {
    const f = facts({
      // A project registered at the folder above both orchestrators: their labels outrank it.
      projects: [
        { name: "general", repo: "/home/me/projects" },
        { name: "payroll-api", repo: "/home/me/projects/payroll-api" },
      ],
      tickets: [ticket({ id: 1, project: "payroll-api", status: "in_progress", title: "Aging work" })],
      terminals: [
        listed(
          terminal({
            id: "to1",
            cwd: "/home/me/projects/payroll-api",
            app: "antigravity",
            status: "idle",
            statusAt: minutesAgo(2),
            name: "payroll-api-orchestrator",
            title: "◑ Inspecting raw prompt snippet from agy",
            labels: {
              [ROLE_LABEL]: ORCHESTRATOR_ROLE,
              [PROJECT_LABEL]: "payroll-api",
              where: "Orchestrators / payroll-api Orchestrator",
            },
          }),
        ),
        listed(
          terminal({
            id: "to2",
            cwd: "/home/me/projects/meal-plan",
            app: null,
            foreground: null,
            status: "working",
            statusAt: minutesAgo(1),
            name: "meal-plan-orchestrator",
            labels: {
              [ROLE_LABEL]: ORCHESTRATOR_ROLE,
              [PROJECT_LABEL]: "meal-plan",
              where: "Orchestrators / meal-plan Orchestrator",
            },
          }),
        ),
      ],
    });

    const d = deck(f);
    expect(d.sea.map((r) => r.name)).toEqual(["meal-plan", "payroll-api"]);
    expect(d.sea.some((r) => r.name === "general" || r.kind === "loose")).toBe(false);

    const sea = DECK_REGIONS["deck.sea"](view(f)).text;
    // Sailing meal-plan orchestrator shows in LIVE NOW with ORCH pill and meal-plan project chip.
    expect(sea).toContain('<span class="pill-orch">ORCH</span>');
    expect(sea).toContain('<span class="pchip">meal-plan</span>');
    expect(sea).toContain('<span class="live-title">Orchestrator</span>');
    // Idle payroll-api orchestrator sits in payroll-api Project Card's agents strip.
    expect(sea).toContain('<div class="proj-agents" aria-label="payroll-api agents">');
    expect(sea).not.toContain("Inspecting raw prompt snippet");
    expect(sea).not.toContain("payroll-api-orchestrator");
    expect(sea).not.toContain(">general<");

    // Boat popover card labels it as project orchestrator and does not offer "track it".
    const card = sea.slice(sea.indexOf('id="bc-hc-to1"'), sea.indexOf("</div>\n</div>", sea.indexOf('id="bc-hc-to1"')));
    expect(card).toContain('<b id="bc-hc-to1-t">Orchestrator</b>');
    expect(card).toContain("project orchestrator");
    expect(card).not.toContain("track it");
  });

  test("prefers-reduced-motion gates the sailing beacon pulse animation cleanly", () => {
    const css = readFileSync(join(import.meta.dir, "../src/web/assets/devhq.css"), "utf8");
    expect(css).toContain("@media (prefers-reduced-motion:no-preference){\n  .sdot.sailing:not(.static)::after,.sea-beacon.is-sailing::after{");
  });
});

describe("the waiting list (3)", () => {
  test("W8, W9: four cards, then N more; each an article named by its kind and title", () => {
    const v = view(everyMark());
    const html = DECK_REGIONS["deck.waiting"](v).text;
    const total = v.data.counts.waiting;
    expect(total).toBeGreaterThan(4);
    expect(html).toContain(`<b>${total - 4} more waiting</b>`);
    expect(html).toContain('aria-label="Blocked: Ticket 5"');
    // W14: the count, those behind "more" too, for the title and favicon; nothing for a chime.
    expect(html).toContain(`data-count="${total}" aria-labelledby="h-wait"`);
    expect(html).not.toContain("data-blocked");
  });

  test("W9, S10: a card's first line is its kind and its time, the time last; who sits with the kind and wraps beneath it", () => {
    const html = DECK_REGIONS["deck.waiting"](view(everyMark())).text;
    expect(html).toMatch(/<header><span class="kw"><button type="button" class="word" popovertarget="w-[^"]+"><span class="kind attn">Blocked<\/span><\/button><span popover[^>]*>.*?<\/span><span>claude · devbox<\/span><\/span><time datetime="[^"]+">3 min<\/time><\/header>/);
  });

  test("W23–W25: a question is quoted and its options are text, never controls", () => {
    const html = DECK_REGIONS["deck.waiting"](view(everyMark())).text;
    expect(html).toContain('<p class="says"><b>Asks you</b></p><blockquote class="q md-body"><p>Swap or replace?</p></blockquote><p class="opts">It offers: Swap · Replace</p>');
    expect(html).not.toMatch(/<button[^>]*>\s*(Swap|Replace)\s*</);
  });

  test("a Blocked card devhq can answer in Herdr carries its prompt's answers, each a post naming the prompt it was drawn for; a device that can't change things gets none", () => {
    const f = facts({
      runs: [run({ id: 1, ticket_id: 1, terminal_id: "t1" })],
      terminals: [listed(claudeTerminal({ id: "t1", status: "blocked", blockedKind: null, message: "approve plan" }))],
      tickets: [ticket({ id: 1, title: "Plan it" })],
    });
    const blocked = view(f).data.shown.find((c) => c.kind === "blocked")!;
    const prompt = parseBlockedPrompt({
      harness: "claude",
      blockedKind: null,
      message: "approve plan",
      screenText: "Would you like to proceed?\n❯ 1. Yes, and auto-accept edits\n  2. Yes, and manually approve edits\n  3. Type here to tell Claude what to change\n",
    });
    const html = DECK_REGIONS["deck.waiting"]({ ...view(f), prompts: { [blocked.key]: prompt } }).text;
    const card = html.slice(html.indexOf('aria-label="Blocked: Plan it"'), html.indexOf("</article>", html.indexOf('aria-label="Blocked: Plan it"')));
    const answer = (keys: string, label: string, cls: string) =>
      `<form method="post" action="/sessions/acme-1/respond" data-prompt-respond><input type="hidden" name="action" value="keys"><input type="hidden" name="keys" value="${keys}"><input type="hidden" name="expected_message" value="approve plan"><input type="hidden" name="back" value="/"><input type="hidden" name="card" value="${blocked.key}"><button type="submit" class="${cls}" title="Presses ${keys.replaceAll(",", ", ")}">${label}</button></form>`;
    expect(card).toContain(answer("enter", "Yes, and auto-accept edits", "btn sm at-cursor"));
    expect(card).toContain(answer("down,enter", "Yes, and manually approve edits", "btn ghost sm"));
    expect(card).toContain(answer("esc", "Cancel (Esc)", "btn ghost sm danger"));
    // The prompt's box to type in is a typed answer, reached by its keys first, never a button that presses Enter on nothing.
    expect(card).toContain('<input type="hidden" name="action" value="text"><input type="hidden" name="keys" value="down,down">');
    expect(card).not.toContain(">Type here to tell Claude what to change</button>");
    expect(card).toContain('<details class="fold prompt-excerpt"><summary>The prompt on its screen</summary><pre class="cmd">Would you like to proceed?');
    // Its terminal is still its move.
    expect(card).toContain('<a class="btn" href="/run/acme-1#screen">Open its terminal</a>');
    expect(DECK_REGIONS["deck.waiting"]({ ...view(f, { canChange: false }), prompts: { [blocked.key]: prompt } }).text).not.toContain("data-prompt-respond");
  });

  test("W25: a message not in the harness's exact shape is quoted verbatim with no lead-in", () => {
    const f = facts({
      runs: [run({ id: 1, ticket_id: 1, terminal_id: "t1" })],
      terminals: [listed(claudeTerminal({ id: "t1", status: "blocked", blockedKind: "permission", message: "something <b>else</b>" }))],
      tickets: [ticket({ id: 1 })],
    });
    const html = DECK_REGIONS["deck.waiting"](view(f)).text;
    expect(html).toContain('<blockquote class="q md-body"><p>something &lt;b&gt;else&lt;/b&gt;</p></blockquote>');
    expect(html).not.toContain("Wants to");
  });

  test("W6: Finished's one move is Mark seen, a solid button cleared in place (W11); its title leads to the ticket's page; an unpaired device is offered to pair", () => {
    const f = everyMark();
    const html = DECK_REGIONS["deck.waiting"](view(f, { range: "today" })).text;
    const card = html.slice(html.indexOf('aria-label="Finished: Ticket 4"'), html.indexOf("</article>", html.indexOf('aria-label="Finished: Ticket 4"')));
    expect(card).toMatch(
      /<div class="acts"><form method="post" action="\/seen\/acme-4\?range=today" data-clear="Seen"><input type="hidden" name="card" value="finished:4:\d+"><button type="submit" class="btn">Mark seen<\/button><\/form><\/div>/,
    );
    expect(card).toContain('<h3><a href="/t/acme-4">Ticket 4</a></h3>');
    expect(card).not.toContain("/look");
    const unpaired = DECK_REGIONS["deck.waiting"](view(f, { canChange: false })).text;
    expect(unpaired).not.toContain("<form");
    expect(unpaired).toContain('<a class="btn ghost" href="/pair">Pair this device</a>');
    expect(unpaired).not.toContain("/look");
  });

  test("W6: Mark seen names the card, whose key names its run when it isn't its ticket's latest, so the right one is marked", () => {
    const f = everyMark();
    // A newer live run on ticket 4, its terminal working: the finished card is the older run's.
    f.runs.push(run({ id: 40, ticket_id: 4, terminal_id: "t40", folder: "/ws/app/40", launch_id: "L40", started_at: minutesAgo(5) }));
    f.terminals.push(listed(claudeTerminal({ id: "t40", status: "working", cwd: "/ws/app/40", labels: { [RUN_LABEL]: "L40" } })));
    const html = DECK_REGIONS["deck.waiting"](view(f)).text;
    expect(html).toMatch(/<form method="post" action="\/seen\/acme-4" data-clear="Seen"><input type="hidden" name="card" value="finished:4:\d+"><button/);
  });

  test("W21, M3, N2: no link: Open its terminal when devhq can type into it, with its place in Herdr beneath; where it can't (tmux), the place as text with the attach line and peek at its screen; no control anywhere is disabled or opens a note", () => {
    const f = everyMark();
    const html = deckPage(view(f));
    const card = html.slice(html.indexOf('aria-label="Blocked: Ticket 5"'), html.indexOf("</article>", html.indexOf('aria-label="Blocked: Ticket 5"')));
    expect(card).toContain('<div class="acts"><a class="btn" href="/run/acme-5#screen">Open its terminal</a></div><p class="dest">Its chat is in Herdr · devbox › agents › planner</p>');
    expect(card).not.toContain("Open the chat");
    // The same session in tmux: devhq can't type into it, so W21's third answer.
    const tmux = everyMark();
    const at = tmux.runs.findIndex((r) => r.id === 5);
    tmux.runs[at] = { ...tmux.runs[at], terminal_backend: "tmux" };
    tmux.terminals = tmux.terminals.map((t) => (t.facts.ref.id === "t5" ? listed(t.facts, "tmux") : t));
    tmux.sources.push({ backend: "tmux", machine: null, reach: "reachable", why: null });
    const tcard = deckPage(view(tmux));
    const blocked = tcard.slice(tcard.indexOf('aria-label="Blocked: Ticket 5"'), tcard.indexOf("</article>", tcard.indexOf('aria-label="Blocked: Ticket 5"')));
    expect(blocked).toContain('<p class="dest">Its chat is in Herdr · devbox › agents › planner</p><p class="dest">At a desk · <span class="typed desk">tmux attach -t t5</span></p><div class="acts"><a class="lnk" href="/run/acme-5">peek at its screen</a></div>');
    expect(blocked).not.toContain("Open its terminal");
    expect(html).not.toMatch(/<button[^>]*disabled/);
    expect(html).not.toContain("No chat to open</button>");
    expect(html).not.toMatch(/popovertarget="chat-/);
  });

  test("W11: an action that failed puts its reason under its card", () => {
    const f = everyMark();
    const key = deck(f).shown.concat(deck(f).more).find((c) => c.kind === "finished")!.key;
    const html = DECK_REGIONS["deck.waiting"](view(f, { flash: { kind: "failed", card: key, why: "No agent has run on acme-4." } })).text;
    expect(html).toContain('<p class="err" role="alert">No agent has run on acme-4.</p>');
  });

  describe("acme-216: the water's three states", () => {
    const sailingOn = (ids: number[]) => ({
      runs: ids.map((id) => run({ id, ticket_id: id, terminal_id: `t${id}`, folder: `/ws/app/${id}`, launch_id: `L${id}` })),
      terminals: ids.map((id) => listed(claudeTerminal({ id: `t${id}`, cwd: `/ws/app/${id}`, status: "working", statusAt: minutesAgo(4), labels: { [RUN_LABEL]: `L${id}` } }))),
      tickets: ids.map((id) => ticket({ id, status: "in_progress", title: `Ticket ${id}` })),
    });
    const regions = (f: Facts, o: Parameters<typeof view>[1] = {}) => {
      const v = view(f, o);
      return { v, waiting: DECK_REGIONS["deck.waiting"](v).text, sea: DECK_REGIONS["deck.sea"](v).text, page: deckPage(v) };
    };
    const liveStrip = (sea: string) => (sea.includes('class="sea-tier sea-live"') ? sea.slice(sea.indexOf('class="sea-tier sea-live"'), sea.indexOf('class="sea-tier sea-projects"')) : "");

    test("1, needs you: the cards with their answers in place, then only the live boats no card shows; no lighthouse", () => {
      const base = sailingOn([1, 2]);
      const f = facts({
        ...base,
        runs: [...base.runs, run({ id: 3, ticket_id: 3, terminal_id: "t3", folder: "/ws/app/3", launch_id: "L3" })],
        terminals: [
          ...base.terminals,
          listed(claudeTerminal({ id: "t3", cwd: "/ws/app/3", status: "blocked", blockedKind: null, message: "approve plan", statusAt: minutesAgo(2), labels: { [RUN_LABEL]: "L3" } })),
        ],
        tickets: [...base.tickets, ticket({ id: 3, status: "in_progress", title: "Plan it" })],
      });
      const blocked = view(f).data.shown.find((c) => c.kind === "blocked")!;
      const prompt = parseBlockedPrompt({ harness: "claude", blockedKind: null, message: "approve plan", screenText: "Would you like to proceed?\n❯ 1. Yes\n  2. No\n" });
      const v = { ...view(f), prompts: { [blocked.key]: prompt } };
      const waiting = DECK_REGIONS["deck.waiting"](v).text;
      const sea = DECK_REGIONS["deck.sea"](v).text;
      expect(waiting).toContain('aria-label="Blocked: Plan it"');
      expect(waiting).toContain("data-prompt-respond");
      expect(waiting).not.toContain("allclear");
      // The blocked session is its card: no second boat for it in the live strip; the two sailing still are.
      const live = liveStrip(sea);
      expect(live).not.toContain('data-mk-key="live:run:3"');
      expect(live).toContain('data-mk-key="live:run:1"');
      expect(live).toContain('data-mk-key="live:run:2"');
      // It still sails its project's card, and its popover is still drawn once.
      expect(sea).toContain('data-mk-key="proj:project:app:run:3"');
      expect(sea.match(/id="bc-run-3"/g)?.length).toBe(1);
    });

    test("1: a session sailing under a card about something else (a review) keeps its live boat", () => {
      const f = facts({ ...sailingOn([1]), reviews: [review({ ticket_id: 1, body: "Nit." })] });
      const { v, sea } = regions(f);
      expect(v.data.shown.map((c) => c.kind)).toEqual(["review"]);
      expect(liveStrip(sea)).toContain('data-mk-key="live:run:1"');
    });

    test("2, sailing only: no lighthouse and no card; the live strip leads the water under a bare Live kicker", () => {
      const { waiting, sea, page } = regions(facts(sailingOn([1])));
      expect(waiting).not.toContain("allclear");
      expect(waiting).not.toContain('class="sigs"');
      expect(page).not.toContain("All clear");
      expect(sea).toContain('<h3 class="label">Live</h3>\n  </div>');
      // The rail says how many sail; the strip doesn't say it again.
      expect(sea).not.toMatch(/\d+ (sailing|live)\b/);
      expect(sea.indexOf('class="sea-tier sea-live"')).toBeLessThan(sea.indexOf('class="sea-tier sea-projects"'));
    });

    test("3, calm sea: a compact lighthouse to the left of its words, the projects beneath", () => {
      const f = facts({ tickets: [ticket({ id: 1, status: "refined", title: "Queued" })] });
      const { waiting, sea, page } = regions(f);
      expect(waiting).toMatch(/<div class="allclear"><svg class="lh"[^]*<\/svg><div class="allclear-t"><strong>All clear · calm sea<\/strong><span>Nothing waiting and no agents sailing\.<\/span><\/div><\/div>/);
      expect(waiting).toContain('<circle class="i-mine lh-sun" cx="182" cy="20" r="15"/>');
      expect(waiting).toContain('id="lh-beam-g"');
      expect(waiting).toContain('d="M107.52 62H124.48L125.72 74H106.28Z" clip-path="url(#lh-tower-clip)"');
      // Tower walls are drawn after the stripe so the ink stroke frames it flush with uniform width.
      expect(waiting.indexOf('class="lh-edge"')).toBeGreaterThan(waiting.indexOf('class="i-attn"'));
      expect(sea).not.toContain("sea-live");
      expect(sea).toContain('class="sea-tier sea-projects"');
      expect(page.indexOf('class="allclear"')).toBeLessThan(page.indexOf('class="sea-tier sea-projects"'));
      const css = readFileSync(join(import.meta.dir, "../src/web/assets/devhq.css"), "utf8");
      expect(css).toContain("@media (prefers-reduced-motion:no-preference){\n  .lh-beam{animation:lh-beacon");
      expect(css).toMatch(/\.allclear\{display:flex;align-items:center;/);
    });

    test("one canvas: the waiting list and the sea share the water, each still its own live region, Tidy first", () => {
      const page = deckPage(view(facts({ tickets: [ticket({ id: 1 }), ticket({ id: 2, status: "inbox", filed_by: "agent" })] })));
      expect(page).toMatch(/<div class="deck-sea-shell"><section class="waiting" id="waiting" data-region="deck.waiting"[^]*<section class="sea" id="sea" data-region="deck.sea"[^]*<\/section><\/div><section class="logbook"/);
      const waiting = page.slice(page.indexOf('id="waiting"'), page.indexOf('id="sea"'));
      expect(waiting.indexOf('class="fold tidy"')).toBeGreaterThan(-1);
      expect(waiting.indexOf('class="fold tidy"')).toBeLessThan(waiting.indexOf('class="allclear"'));
    });
  });

  test("2.1 first run: nothing at all says how to start, once", () => {
    const html = deckPage(view(facts()));
    expect(html).toContain("<strong>Nothing here yet.</strong><p>Start an agent anywhere and it will appear.</p><code>devhq projects add &lt;url|path&gt;</code>");
    expect(html).not.toContain("All clear");
    expect(html).not.toContain("Nothing at sea");
    expect(html).toContain('<span class="rail-quiet">Quiet sea</span>');
  });

  test("acme-216: when the last ticket shipped today, Deck shows the calm-sea lighthouse beside +N shipped today, never first-run copy", () => {
    const html = deckPage(
      view(
        facts({
          tickets: [ticket({ id: 1, project: "devhq", status: "done", updated_at: minutesAgo(10) })],
        }),
      ),
    );
    expect(html).toContain("+1 shipped today");
    expect(html).toContain("All clear");
    expect(html).not.toContain("Nothing here yet.");
  });

  test("acme-216: a Blocked card on no ticket is titled by its session's name, else its folder, never a bare ~", () => {
    const blockedChat = (over: Partial<Parameters<typeof claudeTerminal>[0]>) =>
      DECK_REGIONS["deck.waiting"](view(facts({ terminals: [listed(claudeTerminal({ id: "t4", cwd: "/home/me", status: "blocked", blockedKind: "permission", message: "approve Bash: ls", ...over }))] }))).text;
    const named = blockedChat({ name: "Quant Stacks" });
    expect(named).toContain('aria-label="Blocked: Quant Stacks"');
    expect(named).toContain('<h3><a href="/run/t4">Quant Stacks</a></h3>');
    expect(blockedChat({})).toContain('<h3><a href="/run/t4">/home/me</a></h3>');
  });

  test("W16: Tidy is closed, counted, quiet; with nothing to tidy it isn't there", () => {
    const f = facts({ tickets: [ticket({ id: 1 }), ticket({ id: 2, status: "inbox", filed_by: "agent" })] });
    const html = DECK_REGIONS["deck.waiting"](view(f)).text;
    expect(html).toContain('<details class="fold tidy" data-key="fold-tidy"><summary><b>Tidy</b> <span>· 1 thing that can wait</span></summary>');
    expect(tidyFold(html)).toContain("<b>Tidy</b>");
    expect(tidyFold(html)).not.toContain("attn");
    expect(DECK_REGIONS["deck.waiting"](view(facts({ tickets: [ticket({ id: 1 })] }))).text).not.toContain("fold tidy");
  });
});

describe("Tidy's workspace lines (W16, N3, ruling 8)", () => {
  const merged = ready("/ws/app/old", "old", { id: 41 });
  const f = facts({
    workspaces: [workspace({ dir: "/ws/app/old", branch: "old", readiness: merged }), workspace({ dir: "/ws/app/gone", branch: "gone", present: false })],
  });

  test("a merged workspace: the fact first, Remove it asking twice; its folder gone, Mark it removed on one press", () => {
    const html = DECK_REGIONS["deck.waiting"](view(f)).text;
    expect(html).toContain(
      '<li><p><span class="typed">old</span> in app is merged. Every commit is on a remote.</p><div class="acts"><form method="post" action="/workspaces/merged/41/remove" data-clear="Removed" data-confirm="Press again to remove"><input type="hidden" name="card" value="merged:41"><input type="hidden" name="token" value=""><button type="submit" class="btn ghost sm">Remove it</button></form></div><p class="from" data-also hidden></p></li>',
    );
    // Never "safe", and no second source of the same fact.
    expect(html).not.toMatch(/safe to remove|nothing would be lost|suggests/);
    expect(html.match(/is merged\./g)?.length).toBe(1);
    // Mark it removed destroys nothing: one press, no confirmation.
    expect(html).toContain('<form method="post" action="/workspaces/cleanup" data-clear="Removed"><input type="hidden" name="project" value="app"><input type="hidden" name="branch" value="gone"><button type="submit" class="btn ghost sm">Mark it removed</button></form>');
    expect(tidyFold(html)).toContain("<b>Tidy</b>");
    expect(tidyFold(html)).not.toContain("attn");
    const unpaired = DECK_REGIONS["deck.waiting"](view(f, { canChange: false })).text;
    expect(unpaired).not.toContain("/workspaces/cleanup");
    expect(unpaired).not.toContain("/remove");
    expect(unpaired.match(/Pair this device/g)?.length).toBe(2);
  });

  test("armed by a first press made without the script: solid, saying what the second does, the token to bring back, and what else goes beneath, Tidy open", () => {
    const html = DECK_REGIONS["deck.waiting"](view(f, { armed: { event: 41, token: "-.99.sig", ms: 9_400, also: "NOTES.md and shots/ (2 files) go with it." } })).text;
    expect(html).toContain(
      '<form method="post" action="/workspaces/merged/41/remove" data-clear="Removed" data-confirm="Press again to remove" data-armed="1" data-armed-ms="9400" data-label="Remove it"><input type="hidden" name="card" value="merged:41"><input type="hidden" name="token" value="-.99.sig"><button type="submit" class="btn sm">Press again to remove</button></form>',
    );
    expect(html).toContain('<p class="from" data-also>NOTES.md and shots/ (2 files) go with it.</p>');
    expect(html).toContain('<details class="fold tidy" data-key="fold-tidy" open>');
    // Another line's token arms nothing here.
    expect(DECK_REGIONS["deck.waiting"](view(f, { armed: { event: 7, token: "-.99.sig", ms: 9_400, also: null } })).text).not.toContain("data-armed");
  });

  test("a refused press leaves the line, the refusal beneath it, Tidy open, and no toast", () => {
    const refused = view(f, { flash: { kind: "failed", card: "merged:41", why: "old has commits no remote has." } });
    const html = DECK_REGIONS["deck.waiting"](refused).text;
    expect(html).toContain('in app is merged. Every commit is on a remote.</p><p class="field-error" role="alert">old has commits no remote has.</p><div class="acts">');
    expect(html).toContain('<details class="fold tidy" data-key="fold-tidy" open>');
    expect(deckPage(refused).match(/old has commits no remote has\./g)?.length).toBe(1);
  });
});

describe("Tidy's tickets filed by agents (W16)", () => {
  test("one line for every agent's ticket still in his inbox, each named, and one way to them: the Chart", () => {
    const f = facts({
      tickets: [ticket({ id: 1 }), ticket({ id: 2, status: "inbox", title: "Retry the upload", filed_by: "agent:7" }), ticket({ id: 3, status: "inbox", title: "Pin the font", filed_by: "agent" })],
    });
    const html = DECK_REGIONS["deck.waiting"](view(f)).text;
    expect(html).toContain(
      '<li><p>2 tickets filed by agents are in your inbox: <span class="typed">acme-3</span> <a href="/t/acme-3">Pin the font</a>; <span class="typed">acme-2</span> <a href="/t/acme-2">Retry the upload</a>.</p><a class="btn ghost sm" href="/chart">Open the Chart</a></li>',
    );
    expect(tidyFold(html)).toContain("<b>Tidy</b>");
    expect(tidyFold(html)).not.toContain("attn");
  });
});

describe("the logbook (2.1)", () => {
  test("ranges as links, grouped by project, each named as a link to its tickets on the Chart, a long one's oldest lines folded", () => {
    const f = facts({
      tickets: [ticket({ id: 1, title: "Aging report importer" }), ticket({ id: 2, project: "touch cadence", title: "Cadence sync" })],
      runs: [run({ id: 1, ticket_id: 1, ended_at: minutesAgo(1) })],
      events: [
        event({ kind: "run.blocked", ticket_id: 1, run_id: 1, at: minutesAgo(20) }),
        ...[40, 50, 60, 70].map((m) => event({ kind: "run.finished", ticket_id: 2, at: minutesAgo(m) })),
      ],
    });
    const html = DECK_REGIONS["deck.logbook"](view(f)).text;
    // To the logbook itself, so a change of range doesn't jump to the top of the page.
    expect(html).toContain('<a href="/?range=since-yesterday#logbook" aria-current="true">Since yesterday</a>');
    expect(html).toContain('<a href="/?range=today#logbook">Today</a>');
    expect(html).toContain('<a href="/?range=this-week#logbook">This week</a>');
    expect(html).toContain('<section class="vg" aria-labelledby="lg-project-app">\n    <header><h3 id="lg-project-app"><a href="/chart?project=app">app</a></h3></header>');
    // A name that isn't an id's is made one; its link is encoded; the fold keeps the project's own name.
    expect(html).toContain('<section class="vg" aria-labelledby="lg-project-touch-cadence">\n    <header><h3 id="lg-project-touch-cadence"><a href="/chart?project=touch%20cadence">touch cadence</a></h3></header>');
    expect(html).toContain('<details class="fold" data-key="fold-project:touch cadence"><summary>1 more</summary>');
    // The newest first.
    expect(html.indexOf('id="lg-project-app"')).toBeLessThan(html.indexOf('id="lg-project-touch-cadence"'));
    // S4-G: a ticket's name is a link to its page.
    expect(html).toContain('claude <span class="w">stopped for you</span> on <a href="/t/acme-1">Aging report importer</a>.');
  });

  test("acme-216: a ticket shipped today is in the logbook, so it never says nothing happened beside +N shipped today", () => {
    const f = facts({
      tickets: [ticket({ id: 1, project: "devhq", status: "done", title: "Lighthouse polish", updated_at: minutesAgo(15) })],
      events: [event({ kind: "ticket.status", actor: "you", ticket_id: 1, at: minutesAgo(15), data: { from: "in_review", to: "done" } })],
    });
    const v = view(f, { range: "today" });
    // Its project has nothing open, so the sea draws no route for it: the rail counts the tickets, not the routes.
    expect(v.data.sea).toEqual([]);
    expect(DECK_REGIONS["deck.glance"](v).text).toContain("+1 shipped today");
    const book = DECK_REGIONS["deck.logbook"](v).text;
    expect(book).toContain('You shipped <a href="/t/acme-1">Lighthouse polish</a>.');
    expect(book).not.toContain("Nothing logged");
  });

  test("nothing in range says so, once: not every project named as silent too", () => {
    const html = DECK_REGIONS["deck.logbook"](view(facts({ tickets: [ticket({ id: 1 }), ticket({ id: 2, project: "web" })] }), { range: "today" })).text;
    expect(html).toContain("Nothing logged today.");
    expect(html.match(/class="silent"/g)?.length).toBe(1);
  });

  test("R8, A8: a time this week has its weekday on its own line, in a time element with the full datetime", () => {
    const f = facts({
      tickets: [ticket({ id: 1 })],
      events: [event({ kind: "run.finished", ticket_id: 1, at: minutesAgo(60 * 30) })],
    });
    const html = DECK_REGIONS["deck.logbook"](view(f, { range: "this-week" })).text;
    expect(html).toMatch(/<time datetime="2026-11-2\dT[\d:.]+Z"><small>Mon<\/small>\d\d:\d\d<\/time>/);
  });
});

describe("the shell (1.2, 1.4) and the page", () => {
  test("W14: the tab title counts every card; with none it is devhq", () => {
    const v = view(everyMark());
    expect(deckPage(v)).toContain(`<title>(${v.data.counts.waiting}) devhq</title>`);
    expect(titleOf(0)).toBe("devhq");
  });

  test("W20: the favicon is the mark, with the attention dot while any card waits; a PNG beside the SVG, each naming both marks", () => {
    const icons = (page: string) => [...page.matchAll(/<link rel="icon" type="([^"]+)"(?: sizes="32x32")? href="([^"]+)" data-plain="([^"]+)" data-attention="([^"]+)">/g)];
    const waiting = icons(deckPage(view(everyMark())));
    const clear = icons(deckPage(view(facts())));
    expect(waiting.map((m) => m[1])).toEqual(["image/png", "image/svg+xml"]);
    for (const [, type, href, plain, attention] of waiting) {
      const ext = type === "image/png" ? "png" : "svg";
      expect([href, plain, attention].map((u) => u.replace(/\?v=.*$/, ""))).toEqual([`/assets/mark-attention.${ext}`, `/assets/mark.${ext}`, `/assets/mark-attention.${ext}`]);
    }
    expect(clear.map((m) => m[2].replace(/\?v=.*$/, ""))).toEqual(["/assets/mark.png", "/assets/mark.svg"]);
  });

  test("S4-G: every ticket's name on the Deck links to its page (ui-spec 1.3)", () => {
    const html = deckPage(view(everyMark(), { range: "this-week" }));
    expect(html).toMatch(/<h3><a href="\/t\/acme-\d+">/);
  });

  test("F3: the page loads nothing from elsewhere; F5: Deck, Chart and Fleet, the current one marked", () => {
    const html = deckPage(view(everyMark()));
    for (const [, attr, url] of html.matchAll(/<(?:link|script|img)[^>]*?(href|src)="([^"]*)"/g)) expect([attr, url.startsWith("/assets/")]).toEqual([attr, true]);
    expect(html).not.toMatch(/fonts\.googleapis|cdn\.|unpkg/);
    expect(html).toContain('<a class="navlink" href="/" aria-current="page">Deck</a><a class="navlink" href="/chart">Chart</a><a class="navlink" href="/fleet">Fleet</a></nav>');
    // F11: the bottom bar holds page links only; Settings is the top bar's one utility link, at its end, a gear named Settings.
    const bottom = /<nav class="tabs" aria-label="Pages">(.*?)<\/nav>/s.exec(html)![1];
    expect([...bottom.matchAll(/>([A-Za-z]+)<\/a>/g)].map((m) => m[1])).toEqual(["Deck", "Chart", "Fleet"]);
    const top = /<header class="top">(.*?)<\/header>/s.exec(html)![1];
    // From S4 the palette's hint sits between them (TopBar), drawn hidden for the script to show.
    expect(top.trim()).toMatch(/<\/nav>\s*<button type="button" class="find" data-palette-open hidden[^>]*>.*?<\/button>\s*<a class="util" href="\/settings\/config" aria-label="Settings" title="Settings"><svg viewBox="0 0 24 24" aria-hidden="true">.*<\/svg><span class="util-word">Settings<\/span><\/a>$/s);
    // Below 360 px the word beside the mark hides; the mark's link keeps its name.
    expect(top).toContain('<a class="logo" href="/" aria-label="devhq, the Deck">');
    expect(top).toContain('<span class="logo-word">devhq</span></a>');
    // "+ Note" is retired from both bars (appendix B).
    expect(html).not.toMatch(/\+\s*Note/);
  });

  test("A2: one h1, a skip link, labelled regions, a status toast and a polite live region", () => {
    const html = deckPage(view(everyMark()));
    expect(html.match(/<h1/g)!.length).toBe(1);
    expect(html).toContain('<a class="skip" href="#main">Skip to main content</a>');
    expect(html).toContain('<html lang="en">');
    for (const r of ["waiting", "sea", "logbook"]) expect(html).toMatch(new RegExp(`<section class="${r}" id="${r}" data-region="deck.${r}"[^>]* aria-labelledby="h-`));
    expect(html).toContain('<div class="toast" id="toast" role="status">');
    expect(html).toContain('<div class="sr" id="announce" aria-live="polite">');
    // The stale banner says nothing until the script finds the page not live, and knows since when (TIDY-3).
    expect(html).toContain('<div class="banner stale" id="stale" role="status" hidden></div>');
  });

  test("R9: document order is phone order: Glance, waiting, sea, logbook", () => {
    const html = deckPage(view(everyMark()));
    const at = (s: string) => html.indexOf(s);
    expect(at('id="glance"')).toBeLessThan(at('id="waiting"'));
    expect(at('id="waiting"')).toBeLessThan(at('id="sea"'));
    expect(at('id="sea"')).toBeLessThan(at('id="logbook"'));
  });

  test("1.4, F10: Service down and Not paired are banners, each only when true; a machine out of reach is never one", () => {
    const f = everyMark();
    const banners = (v: DeckView) => DECK_REGIONS["shell.banners"](v).text;
    expect(banners(view(f))).toBe('<div class="banners" id="banners" data-region="shell.banners"></div>');
    const down = { ...view(f, { canChange: false }), service: { running: false as const, heardAt: null, start: "devhq watch install" } };
    expect(banners(down)).toContain("The devhq service isn't running. Everything you do still works. Live pages and PR checks are paused.</p><code>devhq watch install</code>");
    expect(banners(down)).toContain("This device can read but not change anything. To pair it, run <code>devhq pair</code> on devbox.");
    expect(banners(down)).not.toContain("win-desk");
    expect(banners(view(facts()))).toBe('<div class="banners" id="banners" data-region="shell.banners"></div>');
    // Nowhere on the page above the counts.
    const page = deckPage(view(f));
    expect(page.indexOf("win-desk out of reach")).toBeGreaterThan(page.indexOf('id="glance"'));
  });

  test("F9: no fuel when no harness has a fresh reading and none with a live session keeps a usage store: absent, not unknown", () => {
    const html = DECK_REGIONS["deck.glance"](view(everyMark())).text;
    expect(html).not.toMatch(/fuel|unknown/i);
  });

  test("acme-216: one rail under the top bar: each count only above zero, waiting to its cards, shipped to the Chart, then the Key", () => {
    const v = view(everyMark());
    const rail = DECK_REGIONS["deck.glance"](v).text;
    const { waiting, sailing } = v.data.counts;
    expect([waiting > 0, sailing > 0]).toEqual([true, true]);
    expect(rail).toMatch(/^<div class="rail" id="glance" data-region="deck.glance">/);
    expect(rail).toContain(`<a class="rail-pill attn" href="#waiting"><b class="tnum">${waiting}</b> waiting</a>`);
    expect(rail).toContain(`<span class="rail-pill sailing"><span class="sdot sailing" aria-hidden="true"></span><b class="tnum">${sailing}</b> sailing</span>`);
    // Nothing shipped today: no badge, and no "0" anywhere; the old boxes and their words are gone.
    expect(rail).not.toContain("shipped");
    expect(rail).not.toMatch(/Waiting on you|Anchored|<dl|<dt/);
    expect(rail).not.toContain("Quiet sea");
    expect(rail.indexOf("rail-now")).toBeLessThan(rail.indexOf('popovertarget="mapkey"'));
    // Each count is said once on the page: nothing in the water says how many wait or sail.
    const page = deckPage(v);
    expect(page.match(/ waiting<\/a>/g)?.length).toBe(1);
    expect(page.match(/<\/b> sailing</g)?.length).toBe(1);
    expect(page).not.toMatch(/sea-tier-meta">[^<]*(sailing|attention|live|project)/);

    const shipped = facts({
      tickets: [
        ticket({ id: 1, project: "devhq", status: "done", title: "A", updated_at: minutesAgo(15) }),
        ticket({ id: 2, project: "devhq", status: "done", title: "B", updated_at: minutesAgo(25) }),
      ],
    });
    const calm = DECK_REGIONS["deck.glance"](view(shipped)).text;
    expect(calm).toContain('<a class="rail-pill shipped" href="/chart?status=done">+2 shipped today</a>');
    expect(calm).not.toMatch(/waiting|sailing|Quiet sea/);
    // All three at zero: a quiet word, so the line isn't blank.
    expect(DECK_REGIONS["deck.glance"](view(facts({ tickets: [ticket({ id: 1 })] }))).text).toContain('<p class="rail-now"><span class="rail-quiet">Quiet sea</span></p>');
  });

  test("2.1 fuel: a gauge for each harness whose store has a fresh reading, one figure, the tighter window, filled and in words (M2); a live session's unknown one stays off the rail (acme-221)", () => {
    const f: Facts = {
      ...everyMark(),
      fuel: [
        { harness: "claude", reading: { fiveHour: { usedPct: 86, resetsAt: NOW + 72 * 60_000 }, week: { usedPct: 31, resetsAt: NOW + 3 * 86_400_000 }, at: minutesAgo(1) } },
        { harness: "codex", reading: null },
      ],
    };
    f.terminals = [...f.terminals, listed(terminal({ id: "t9", cwd: "/x", foreground: { name: "codex", argv: ["codex"] } }))];
    const html = DECK_REGIONS["deck.glance"](view(f)).text;
    expect(html).toContain(
      '<div class="rail-end"><div class="rail-fuel"><span class="label">Fuel</span><span class="gauge high" style="--v:86%"><i aria-hidden="true"></i><span>claude <b>86%</b> 5h</span></span>',
    );
    // Both windows and their resets are Peek's, never the Glance's.
    expect(html).not.toContain("resets");
    expect(html).not.toContain("the week");
    // codex runs, but its store couldn't answer: no hatched bar on the rail, which says nothing he can act on.
    expect(html).not.toContain("codex");
    expect(html).not.toContain("unknown");
    // High is said by the track and the weight, never the attention colour (K3).
    expect(html.slice(html.indexOf('class="rail-fuel"'))).not.toContain("attn");
  });

  test("2.1 fuel: Codex's fresh reading shows beside Claude's with no Codex session open; an unused harness that can't be read stays off", () => {
    const at = minutesAgo(1);
    const read = (pct: number) => ({ fiveHour: { usedPct: pct, resetsAt: NOW + 72 * 60_000 }, week: { usedPct: 10, resetsAt: NOW + 3 * 86_400_000 }, at });
    const base = everyMark();
    expect(base.terminals.some((t) => t.facts.foreground?.name === "codex")).toBe(false);
    const glance = (fuel: Facts["fuel"]) => DECK_REGIONS["deck.glance"](view({ ...base, fuel })).text;
    const both = glance([{ harness: "claude", reading: read(95) }, { harness: "codex", reading: read(21) }]);
    expect([...both.matchAll(/<span>(\w+) (?:<b>)?(\d+%)/g)].map((m) => [m[1], m[2]])).toEqual([
      ["claude", "95%"],
      ["codex", "21%"],
    ]);
    const unread = glance([{ harness: "claude", reading: read(95) }, { harness: "codex", reading: null }]);
    expect(unread).toContain("claude <b>95%</b> 5h");
    expect(unread).not.toContain("codex");
    expect(unread).not.toContain("unknown");
  });

  test("after Mark seen the page says so, with Undo as a form (W12)", () => {
    const html = deckPage(view(everyMark(), { flash: { kind: "seen", event: 41, ticket: "acme-4" } }));
    expect(html).toContain('<div class="toast" id="toast" role="status"><span>Marked seen.</span><form method="post" action="/seen/41/undo" data-undo><button type="submit">Undo</button></form></div>');
  });

  test("text from an agent or a ticket is escaped wherever it appears", () => {
    const f = facts({
      runs: [run({ id: 1, ticket_id: 1, terminal_id: "t1" })],
      terminals: [listed(terminal({ id: "t1", app: "claude-code", status: "error", message: "<script>x</script>" }))],
      tickets: [ticket({ id: 1, title: 'A "title" <img>' })],
    });
    const html = deckPage(view(f));
    expect(html).not.toContain("<script>x");
    expect(html).not.toContain("<img>");
    expect(html).toContain("A &quot;title&quot; &lt;img&gt;");
  });
});

describe("W4 (round 9): a service's Died card moves to the session's chat", () => {
  const died = (o: { chatUrl?: string; backend?: "hc" | "tmux" } = {}) => {
    const a = agent(5, { id: "t5", status: "working" }, {}, { workspace_uid: "w5", terminal_backend: o.backend ?? "hc" });
    const f = facts({
      tickets: [a.ticket],
      runs: [a.run],
      terminals: [listed(claudeTerminal({ id: "t5", cwd: "/ws/app/5", labels: { [RUN_LABEL]: "L5" }, status: "working" }), o.backend ?? "hc")],
      workspaces: [workspace({ dir: "/ws/app/5", uid: "w5", ticket_id: 5, branch: "checkout" })],
      events: [event({ kind: "service.died", actor: "daemon", run_id: 5, ticket_id: 5, at: minutesAgo(12), data: { service: "worker", dir: "/ws/app/5", pid: 1, port: 2 } })],
      chats: o.chatUrl ? [chat({ sessionId: "s5", folder: "/ws/app/5", chatUrl: o.chatUrl, title: "devbox-claude-acme-5" })] : [],
    });
    return DECK_REGIONS["deck.waiting"](view(f)).text;
  };

  test("it states the fact and its move is Open the chat, with no command on a phone", () => {
    const html = died({ chatUrl: "https://claude.ai/code/session_5" });
    expect(html).toContain('<p class="says">worker stopped running</p>');
    expect(html).toContain('<a class="btn" href="https://claude.ai/code/session_5" target="_blank" rel="noopener noreferrer">Open the chat</a>');
    expect(html).not.toContain("svc restart");
  });

  test("with no link, Open its terminal; with no button at all, where its chat is and the command (N2)", () => {
    expect(died()).toContain('<a class="btn" href="/run/acme-5#screen">Open its terminal</a>');
    expect(died()).not.toContain("svc restart");
    const tmux = died({ backend: "tmux" });
    expect(tmux).not.toContain('class="btn"');
    expect(tmux).toContain('<p class="from">Restart it at a desk:</p><code class="cmd">devhq svc restart worker -w checkout --project app</code>');
  });
});

describe("S2's moves: Resume, Start it again, and Tidy's restart line (W4, W12, W16)", () => {
  test("a lost terminal's Died card: Resume when devhq knows its conversation, else Start it again, each clearing the card; unpaired, Pair this device", () => {
    const lost = (over: Partial<ReturnType<typeof run>>) =>
      DECK_REGIONS["deck.waiting"](view(facts({ tickets: [ticket({ id: 4, title: "Importer" })], runs: [run({ id: 4, ticket_id: 4, terminal_id: "t4", ...over })] }))).text;
    // W27: beneath the button, what it will start: Resume, the run as it was (here codex, without asking); Start it again, a page's start.
    expect(lost({ harness_session_id: "S-4", harness: "codex", trust: "auto" })).toContain(
      '<form method="post" action="/resume/acme-4" data-clear="Resumed"><input type="hidden" name="card" value="died:lost:run:4"><button type="submit" class="btn">Resume</button></form></div><p class="dest">codex on devbox · runs without asking</p>',
    );
    expect(lost({})).toContain(
      '<form method="post" action="/start/acme-4" data-clear="Started"><input type="hidden" name="card" value="died:lost:run:4"><button type="submit" class="btn">Start it again</button></form></div><p class="dest">claude on devbox · asks before it acts</p>',
    );
    const unpaired = DECK_REGIONS["deck.waiting"](view(facts({ tickets: [ticket({ id: 4 })], runs: [run({ id: 4, ticket_id: 4, terminal_id: "t4" })] }), { canChange: false })).text;
    expect(unpaired).toContain('<a class="btn ghost" href="/pair">Pair this device</a>');
    expect(unpaired).not.toContain("/start/");
  });

  test("Tidy's restart line: one item for every session the restart took, each with its own button, quiet", () => {
    const f = facts({
      homeBootedAt: NOW - 3_600_000,
      tickets: [ticket({ id: 1, title: "Planner" }), ticket({ id: 2, title: "Importer" })],
      runs: [
        run({ id: 1, ticket_id: 1, started_at: NOW - 7_200_000, terminal_id: "t1", harness_session_id: "S-1" }),
        run({ id: 2, ticket_id: 2, harness: "pi", started_at: NOW - 7_200_000, ended_at: NOW - 3_000_000, end_reason: "lost" }),
      ],
    });
    const html = DECK_REGIONS["deck.waiting"](view(f)).text;
    expect(html).toContain("<summary><b>Tidy</b> <span>· 1 thing that can wait</span></summary>");
    expect(html).toContain("<p>2 sessions can be resumed since devbox restarted.</p>");
    // S2: Resume, or Start it again; W27: what each will start, beneath it.
    expect(html).toContain('<form method="post" action="/resume/acme-1" data-clear="Resumed"><button type="submit" class="btn ghost sm">Resume</button></form><p class="dest">claude on devbox · asks before it acts</p>');
    expect(html).toContain('pi on <a href="/t/acme-2">Importer</a> · <span class="typed">acme-2</span> · devhq doesn&#39;t know its conversation, so it starts afresh');
    expect(html).toContain('<form method="post" action="/start/acme-2" data-clear="Started"><button type="submit" class="btn ghost sm">Start it again</button></form><p class="dest">claude on devbox · asks before it acts</p>');
    expect(html).not.toContain("Start again<");
    // No card, no attention colour: it is Tidy's (W16).
    expect(html).not.toContain("<article");
    expect(tidyFold(html)).toContain("<b>Tidy</b>");
    expect(tidyFold(html)).not.toContain("attn");
  });

  test("after a start's redirect the toast says what started, with no Undo (W12)", () => {
    const page = deckPage(view(facts({ tickets: [ticket({ id: 1 })] }), { flash: { kind: "started", ticket: "acme-1", harness: "claude", resumed: false } }));
    expect(page).toContain("<span>Started claude on acme-1.</span>");
    // The toast alone: the key list beneath it names the toast's Undo key (Y2).
    expect(/<div class="toast" id="toast" role="status">(.*?)<\/div>/s.exec(page)![1]).not.toContain("Undo");
  });

  test("data-prompt-respond uses getAttribute('action') because the form holds <input name=\"action\"> which shadows form.action", () => {
    const js = readFileSync(join(import.meta.dir, "../src/web/assets/devhq.js"), "utf8");
    const block = js.slice(js.indexOf("data-prompt-respond"));
    expect(block).toContain('form.getAttribute("action")');
    expect(block).not.toContain("fetch(form.action");
  });
});
