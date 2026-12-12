/**
 * Peek and the Chart as pure functions of data (ui-spec 2.2, 2.6, 5, 7, 9,
 * 10): facts from the deck fixtures in, HTML out. Rule ids are the spec's.
 */
import { describe, expect, test } from "bun:test";
import { RUN_LABEL } from "../src/core/agents/terminal";
import { chart, type ChartLedger } from "../src/core/chart";
import type { Facts } from "../src/core/facts";
import { peekOf, trackChoices, type Screen } from "../src/core/peek";
import { sessionsOf } from "../src/core/sessions";
import { chartAddress, chartPage, chartSpecOf, rowsRegion, type ChartView } from "../src/web/chart";
import { DEFAULT_VIEW, type View, type ViewSpec } from "../src/core/views";
import { FOOT, moreRegion, parsePeekRegion, peekPage, peekRegion, peekRegions, type PeekView } from "../src/web/peek";
import { STOP_ARMED } from "../src/web/confirm";
import type { Frame } from "../src/web/view";
import {
  chat,
  claudeTerminal,
  event,
  facts,
  listed,
  minutesAgo,
  NOW,
  review,
  run,
  runFinished,
  serviceDied,
  ticket,
  workspace,
} from "./deck-fixtures";
import { hcInSentences } from "./helpers";

const FRAME: Frame = { service: { running: true }, canChange: true, machine: "devbox", waiting: 2 };

/** A live claude run on ticket `id`, in terminal t<id>. */
function agent(id: number, over: Parameters<typeof claudeTerminal>[0], runOver: Partial<ReturnType<typeof run>> = {}) {
  return {
    run: run({ id, ticket_id: id, terminal_id: `t${id}`, folder: `/ws/app/${id}`, launch_id: `L${id}`, ...runOver }),
    terminal: listed(claudeTerminal({ cwd: `/ws/app/${id}`, labels: { [RUN_LABEL]: `L${id}` }, ...over })),
  };
}

/**
 * Every row kind the Chart draws: each agent state that matters, no agent,
 * blocked, waiting on another, a review, a died service, done. In four
 * projects: app, pantry, recipes, and docs-site, whose one ticket is done.
 */
function board(): Facts {
  const agents = [
    agent(1, { id: "t1", status: "blocked", blockedKind: "permission", message: "approve Bash: psql -f m.sql", statusAt: minutesAgo(3), turn: 12 }, { harness_session_id: "s1" }),
    agent(2, { id: "t2", status: "working", statusAt: minutesAgo(5) }),
    agent(3, { id: "t3", status: "idle", statusAt: minutesAgo(50) }),
    agent(5, { id: "t5", status: "working", statusAt: minutesAgo(30) }),
  ];
  return facts({
    runs: agents.map((a) => a.run),
    terminals: agents.map((a) => a.terminal),
    tickets: [
      ticket({ id: 1, project: "app", title: "Aging report importer" }),
      ticket({ id: 2, project: "app", title: "Worklist", status: "in_progress" }),
      ticket({ id: 3, project: "pantry", title: "Grocery list", status: "in_review" }),
      ticket({ id: 4, project: "pantry", title: "Pantry", status: "refined" }),
      ticket({ id: 5, project: "pantry", title: "Checkout" }),
      ticket({ id: 6, project: "app", title: "Payer portal", status: "blocked", blocked_reason: "waiting on sandbox credentials" }),
      ticket({ id: 7, project: "pantry", title: "Thin tickers", status: "in_review" }),
      ticket({ id: 8, project: "docs-site", title: "Shipped long ago", status: "done" }),
      ticket({ id: 9, project: "recipes", title: "Recipe scaling", status: "inbox" }),
      ticket({ id: 10, project: "app", title: "Gone", status: "archived" }),
    ],
    reviews: [review({ ticket_id: 7, body: "Leaks next-day fills." }), review({ ticket_id: 7, body: "Nit." })],
    events: [
      serviceDied({ run_id: 5, ticket_id: 5, at: minutesAgo(6) }, { service: "worker", dir: "/ws/app/5", pid: 1, port: 2 }),
      event({ kind: "ticket.status", ticket_id: 4, at: minutesAgo(2) }),
    ],
    chats: [chat({ sessionId: "s1", folder: "/ws/app/1", chatUrl: "https://claude.ai/code/session_1", title: "devbox-claude-acme-1", todo: { done: 2, total: 4, current: "Apply 0042", items: [
      { text: "Parse the CSV", state: "done" },
      { text: "Map payers", state: "done" },
      { text: "Apply 0042", state: "current" },
      { text: "Worklist query", state: "waiting" },
    ] } })],
  });
}

const LEDGER: ChartLedger = {
  prs: [
    { ticket_id: 3, number: 80, url: "https://github.com/acme/app/pull/80", state: "MERGED", draft: false },
    { ticket_id: 3, number: 88, url: "https://github.com/acme/app/pull/88", state: "OPEN", draft: false },
    { ticket_id: 8, number: 40, url: "https://github.com/acme/app/pull/40", state: "MERGED", draft: false },
  ],
  deps: [
    { ticket_id: 4, depends_on_id: 3 },
    { ticket_id: 4, depends_on_id: 8 },
  ],
};

/** Saved views as a fresh ledger seeds some: every ticket in one list, and the open ones by project. */
const VIEWS: View[] = [
  { id: 1, name: "All work", position: 0, created_at: 0, ...DEFAULT_VIEW, group: "none" },
  { id: 2, name: "By project", position: 1, created_at: 0, ...DEFAULT_VIEW, filters: { "not-status": ["done"] } },
];

/** The open tickets by project, saved as "By project". */
const OPEN = "not-status=done";

/** The Chart at the address `query` writes (or the saved view `over.savedId` names). */
function chartView(f: Facts, query = OPEN, over: Partial<ChartView> = {}, projects: string[] = ["app"]): ChartView {
  const saved = over.savedId ? VIEWS.find((x) => x.id === over.savedId) : null;
  const spec: ViewSpec = saved ?? chartSpecOf(new URLSearchParams(query)).spec;
  return {
    chart: chart(f, sessionsOf(f), LEDGER, { spec, views: VIEWS, savedId: over.savedId ?? null, projects }),
    frame: FRAME,
    now: f.now,
    gen: 4,
    savedId: null,
    from: null,
    here: saved ? `/chart/view/${saved.id}` : chartAddress(spec),
    bad: null,
    gone: false,
    flash: null,
    refused: null,
    ...over,
  };
}

/** One row's or card's markup, by its ticket's slug: no row holds another list item. */
const rowOf = (html: string, slug: string): string => {
  const at = html.indexOf(`data-key="t-${slug}"`);
  return at === -1 ? "" : html.slice(at, html.indexOf("</li>", at));
};

describe("the Chart's rows (2.2, C1, C4)", () => {
  test("by project, by name, each the last active first; archived tickets never unless named, done only where the view keeps it", () => {
    const f = board();
    const ask = (query: string) => chart(f, sessionsOf(f), LEDGER, { spec: chartSpecOf(new URLSearchParams(query)).spec, views: VIEWS, projects: ["app"] });
    const open = ask(OPEN);
    expect(open.groups.map((g) => [g.key, g.project, g.rows.map((r) => r.ticket.id)])).toEqual([
      ["project:app", "app", [1, 2, 6]],
      ["project:pantry", "pantry", [4, 5, 3, 7]],
      ["project:recipes", "recipes", [9]],
    ]);
    expect([open.count, open.total]).toEqual([8, 9]);
    const all = ask("");
    expect(all.groups.map((g) => g.project)).toEqual(["app", "docs-site", "pantry", "recipes"]);
    expect(all.count).toBe(9);
    expect(ask("status=archived").groups.map((g) => g.rows.map((r) => r.ticket.id))).toEqual([[10]]);
  });

  test("the project pills: each project's count under the view's other filters, the most first; one chosen keeps its siblings, and one chosen that holds none keeps its pill", () => {
    const f = board();
    const ask = (query: string) => chart(f, sessionsOf(f), LEDGER, { spec: chartSpecOf(new URLSearchParams(query)).spec, views: VIEWS, projects: ["app"] });
    const pills = { total: 8, items: [{ project: "pantry", count: 4 }, { project: "app", count: 3 }, { project: "recipes", count: 1 }] };
    expect(ask(OPEN).projectPills).toEqual(pills);
    expect(ask(`${OPEN}&project=app`).projectPills).toEqual(pills);
    expect(ask(`${OPEN}&project=docs-site`).projectPills.items).toContainEqual({ project: "docs-site", count: 0 });
  });

  test("a row: its agent's word and session, why it is blocked, what it waits on that isn't done, its open pull request, what waits on him", () => {
    const f = board();
    const rows = chart(f, sessionsOf(f), LEDGER, { spec: DEFAULT_VIEW, views: [], projects: [] }).groups.flatMap((g) => g.rows);
    const of = (id: number) => rows.find((r) => r.ticket.id === id)!;
    expect(of(1).agent).toMatchObject({ word: "blocked", session: { harness: "claude", machine: "devbox", terminal: "t1" } });
    expect(of(2).agent?.word).toBe("sailing");
    expect(of(4)).toMatchObject({ agent: null, waitsOn: ["acme-3"], pr: null });
    expect(of(6)).toMatchObject({ blockedReason: "waiting on sandbox credentials", agent: null });
    expect(of(3).pr).toEqual({ number: 88, url: "https://github.com/acme/app/pull/88", state: "OPEN", draft: false });
    expect(of(8).pr?.state).toBe("MERGED");
    expect(of(7).cards.map((c) => c.kind)).toEqual(["review"]);
    expect(of(5).cards.map((c) => c.kind)).toEqual(["died"]);
    // Last activity: the latest of its own change, its events and its agent's state.
    expect(of(4).activityAt).toBe(minutesAgo(2));
    expect(of(2).activityAt).toBe(minutesAgo(5));
  });

  test("a drag is no activity: a row he moved keeps its place in a view sorted by last active", () => {
    const f = board();
    f.events.push(event({ kind: "ticket.ranked", ticket_id: 9, at: minutesAgo(1) }));
    const rows = chart(f, sessionsOf(f), LEDGER, { spec: DEFAULT_VIEW, views: [], projects: [] }).groups.flatMap((g) => g.rows);
    expect(rows.find((r) => r.ticket.id === 9)!.activityAt).toBe(f.tickets.find((t) => t.id === 9)!.updated_at);
  });

  test("C5: a live change never reorders the groups: projects stay by name, statuses in route order", () => {
    const f = board();
    const groups = (g: Facts, query: string) => chart(g, sessionsOf(g), LEDGER, { spec: chartSpecOf(new URLSearchParams(query)).spec, views: [], projects: [] }).groups.map((x) => x.key);
    const before = [groups(f, ""), groups(f, "group=status")];
    // A pantry ticket becomes the latest active of all.
    f.events.push(event({ kind: "ticket.status", ticket_id: 7, at: minutesAgo(0) }));
    expect([groups(f, ""), groups(f, "group=status")]).toEqual(before);
    expect(before[1]).toEqual(["status:inbox", "status:refined", "status:in_progress", "status:in_review", "status:blocked", "status:done"]);
  });

  test("the saved views, each with its count now; the one the address names is current, else one with the same fields", () => {
    const f = board();
    const c = chart(f, sessionsOf(f), LEDGER, { spec: chartSpecOf(new URLSearchParams(OPEN)).spec, views: VIEWS, projects: [] });
    expect(c.views.map((x) => [x.view.name, x.count])).toEqual([["All work", 9], ["By project", 8]]);
    expect(c.saved?.name).toBe("By project");
    expect(chart(f, sessionsOf(f), LEDGER, { spec: chartSpecOf(new URLSearchParams("status=inbox")).spec, views: VIEWS, projects: [] }).saved).toBeNull();
  });

  test("the region: the views with their counts, the view's name and count, Table or Board, + Ticket; no line to /classic", () => {
    const html = rowsRegion(chartView(board())).text;
    expect(html).toContain('<nav class="views" aria-labelledby="h-views"><h2 id="h-views" class="sr">Views</h2>');
    expect(html).toContain('<a href="/chart/view/2" aria-current="true"><span class="vn">By project</span> <span class="n"><span class="sr">, </span>8<span class="sr"> tickets</span></span></a>');
    expect(html).toContain('<a href="/chart/view/1"><span class="vn">All work</span>');
    expect(html).toContain('<h2 id="h-chart">By project</h2><span class="cnt">8 tickets</span>');
    expect(html).toContain('<div class="seg" role="group" aria-label="Show it as"><a href="/chart?not-status=done" aria-current="true">Table</a><a href="/chart?kind=board&amp;not-status=done">Board</a></div>');
    expect(html).toContain('<summary class="btn">+ Ticket</summary>');
    expect(html).not.toContain("classic");
    // The project pills: All, then each project, the most first, each a link to the view with that project alone.
    expect(html).toContain(
      '<nav class="vbar" aria-label="Filter by project"><ul><li><a href="/chart?not-status=done" aria-current="true"><span class="vn">All</span> <span class="n"><span class="sr">, </span>8<span class="sr"> tickets</span></span></a></li><li><a href="/chart?not-status=done&amp;project=pantry"><span class="vn">pantry</span> <span class="n"><span class="sr">, </span>4<span class="sr"> tickets</span></span></a></li><li><a href="/chart?not-status=done&amp;project=app"><span class="vn">app</span>',
    );
    // Chosen, its pill is current and takes the filter off again.
    expect(rowsRegion(chartView(board(), `${OPEN}&project=app`)).text).toContain('<li><a href="/chart?not-status=done" aria-current="true"><span class="vn">app</span>');
    // A project's group says its name once (P1-8).
    expect(html).toContain('<h3 id="g-project-app">app</h3><span class="n"><span class="sr">, </span>3<span class="sr"> tickets</span></span>');
    expect(html).toContain('<h3 id="g-project-pantry">pantry</h3><span class="n"><span class="sr">, </span>4<span class="sr"> tickets</span></span>');
    // W14, W20: the count for the title and favicon, and nothing for a chime.
    expect(html).toContain('data-region="chart.rows" data-count="2" data-kind=');
    expect(html).not.toContain("data-blocked");
    // A saved view's region is named for it: its address has no query to fetch it by.
    expect(rowsRegion(chartView(board(), "", { savedId: 2 })).text).toContain('data-region="chart.view.2"');
  });

  test("C1: beneath the title, why it is blocked, what it waits on and what waits on him, without opening it", () => {
    const html = rowsRegion(chartView(board(), "")).text;
    expect(html).toContain('<small class="why">Blocked: waiting on sandbox credentials</small>');
    expect(html).toContain('<small>waits on <span class="typed">acme-3</span></small>');
    expect(html).toContain("<small>2 review comments are waiting</small>");
    expect(html).toMatch(/<small class="why">its worker service died <time[^>]*>6 min<\/time> ago<\/small>/);
  });

  test("C1: a ticket an agent filed says which run filed it and why, beneath its title; his say nothing of it", () => {
    const f = board();
    f.tickets.push(ticket({ id: 12, status: "inbox", title: "Retry the upload", filed_by: "agent:7", filed_reason: "It failed twice." }));
    f.tickets.push(ticket({ id: 13, status: "inbox", title: "Unknown run", filed_by: "agent" }));
    const html = rowsRegion(chartView(f, "")).text;
    expect(html).toContain("<small>filed by an agent (run 7): It failed twice.</small>");
    expect(html).toContain("<small>filed by an agent</small>");
    expect(html.match(/filed by an agent/g)?.length).toBe(2);
  });

  test("V8, 1.4: a row whose agent's machine is out of reach says so beneath its title, without since when devhq doesn't know", () => {
    const f = board();
    f.sources.push({ backend: "hc", machine: "win-desk", reach: "out-of-reach", why: "Herdr reports it unreachable" });
    f.runs.push(run({ id: 11, ticket_id: 9, harness: "pi", machine: "win-desk", terminal_id: "tb", folder: "/ws/app/9" }));
    const row = rowOf(rowsRegion(chartView(f)).text, "acme-9");
    expect(row).toContain("<small>win-desk out of reach</small>");
    expect(row).toContain('<span class="c-where">win-desk</span>');
    expect(row).toContain('<span class="sw">no report</span>');
  });

  test("K1, K3: the agent's state is a word that opens what it means, in the attention colour only for what needs him", () => {
    const html = rowsRegion(chartView(board())).text;
    expect(html).toContain('<span class="sw attn">blocked on you</span></button><span popover id="w-row-acme-1" class="word-pop" role="note"><b>Blocked on you.</b>');
    expect(html).toContain('<span class="sw go">sailing</span>');
    expect(html).toContain('<span class="sw">anchored</span>');
    expect(html).toContain('<span class="c-status attn">');
    // N2: Start, now that its verb exists, quiet, on an open ticket no agent is on; never on a done one, nor one he marked blocked (C6).
    const blocked = rowOf(html, "acme-6");
    expect(blocked).toContain('<small class="why">Blocked: waiting on sandbox credentials</small>');
    expect(blocked).toContain('<span class="c-agent nil">no agent</span>');
    expect(blocked).not.toContain("/start/");
    expect(html).toContain(
      // It comes back to the view it was pressed on.
      '<span class="c-agent nil">no agent · <form method="post" action="/start/acme-9" data-clear="Started"><input type="hidden" name="back" value="/chart?not-status=done"><button type="submit" class="lnk">Start</button></form></span>',
    );
    const done = rowOf(rowsRegion(chartView(board(), "")).text, "acme-8");
    expect(done).toContain('<span class="c-agent nil">no agent</span>');
    // Unpaired, no Start at all.
    expect(rowsRegion({ ...chartView(board()), frame: { ...FRAME, canChange: false } }).text).not.toContain("/start/");
  });

  test("a row's title opens its ticket's page; a live agent's harness opens its Peek; a pull request links out", () => {
    const html = rowsRegion(chartView(board(), "")).text;
    expect(html).toContain('<a class="open" href="/t/acme-1">Aging report importer</a>');
    expect(html).toContain('<a class="open" href="/t/acme-4">Pantry</a>');
    expect(rowOf(html, "acme-1")).toContain(' · <a href="/run/acme-1">claude</a></span>');
    // S10: "PR 88" never breaks after "PR" (a no-break space).
    expect(html).toContain('<a href="https://github.com/acme/app/pull/88" target="_blank" rel="noopener noreferrer">PR\u00a088</a>');
  });

  test("R9, R10: each row's cells come in phone order, each with its own place, so one left out moves nothing", () => {
    const row = rowOf(rowsRegion(chartView(board())).text, "acme-4");
    const order = ["c-title", "c-slug", "c-status", "c-agent", "c-where", "c-pr", "c-upd"].map((c) => row.indexOf(`class="${c}`));
    expect(order.every((at, i) => at > 0 && (i === 0 || at > order[i - 1]))).toBe(true);
    expect(row).toContain('<span class="c-upd"><span class="sr">Last active </span><time');
  });

  test("C2: a view's columns: those it leaves out have no cell and no heading, and the desk's grid has their tracks only (R3)", () => {
    const html = rowsRegion(chartView(board(), "cols=slug,title,status")).text;
    // S8: beneath the cells, a row's Edit fold, from the title's column to the row's end.
    expect(html).toContain(`<div class="tbl" style="--tcols:104px minmax(0,1fr) 116px;--tareas:&#39;slug title status&#39; &#39;. ed ed&#39;">`);
    expect(html).toContain('<div class="thead label" aria-hidden="true"><span class="c-slug">Ticket</span><span class="c-title">Title</span><span class="c-status">Status</span></div>');
    const row = rowOf(html, "acme-4");
    expect(["c-agent", "c-where", "c-pr", "c-upd"].map((c) => row.includes(`class="${c}`))).toEqual([false, false, false, false]);
  });

  test("P1-8: Active fits \"Sat 23:36\" on one line; Where narrows with no machine to say; a project's group says its name once, a status group the projects in it", () => {
    const all = "cols=slug,title,status,agent,where,pr,activity";
    expect(rowsRegion(chartView(board(), all)).text).toContain("--tcols:104px minmax(0,1fr) 116px 132px 64px 56px 72px;");
    const quiet = facts({ tickets: [ticket({ id: 1, project: "app" }), ticket({ id: 2, project: "web" })] });
    const html = rowsRegion(chartView(quiet, all)).text;
    expect(html).toContain("--tcols:104px minmax(0,1fr) 116px 132px 44px 56px 72px;");
    expect(html).toContain('<h3 id="g-project-app">app</h3><span class="n">');
    expect(html).toContain('<h3 id="g-project-web">web</h3><span class="n">');
    expect(rowsRegion(chartView(quiet, `${all}&group=status`)).text).toContain('<h3 id="g-status-in_progress">In progress</h3><span>app · web</span>');
  });

  test("P1-4: + Filter leaves out a filter with nothing to choose: Machine with no agent on a machine, back once one is, or while the view filters by one", () => {
    const quiet = facts({ tickets: [ticket({ id: 1 })] });
    const html = rowsRegion(chartView(quiet, "")).text;
    expect(html).not.toContain('id="fl-machine"');
    expect(html).toContain('id="fl-waits"');
    expect(rowsRegion(chartView(board(), "")).text).toContain('id="fl-machine"');
    expect(rowsRegion(chartView(quiet, "machine=win-desk")).text).toMatch(/id="fl-machine"[^]*?value="win-desk" checked/);
  });

  test("states: no tickets match, with Show all; none at all", () => {
    const f = facts({ tickets: [ticket({ id: 1, status: "done" })] });
    // Every ticket, the built default, by its own address: bare /chart opens the first saved view (C7).
    expect(rowsRegion(chartView(f)).text).toContain('No tickets match. <a href="/chart?group=project">Show all</a>.');
    expect(rowsRegion(chartView(facts())).text).toContain("No tickets yet. Make one with + Ticket.");
  });

  test("the page: Chart is current in the navigation, the tab title counts what waits and names the Chart (W14, P1-15), the region is live", () => {
    const page = chartPage(chartView(board()));
    expect(page).toContain('<a class="navlink" href="/chart" aria-current="page">Chart</a>');
    // The view on show names the tab before the Chart: the saved view it is, else the Chart alone.
    expect(page).toContain("<title>(2) By project · Chart · devhq</title>");
    expect(chartPage(chartView(board(), "group=status"))).toContain("<title>(2) Chart · devhq</title>");
    expect(page).toContain('data-region="chart.banners"');
    expect(page).toContain('<body data-gen="4" data-said="');
  });
});

// ── Peek ────────────────────────────────────────────────────────────────────

/** Text as the page writes it. */
const esc = (s: string) => s.replace(/'/g, "&#39;");

const READ: Screen = { ok: true, terminal: "t1", readAt: NOW, text: "Do you want to proceed?\n❯ 1. Yes\n\n", complete: true };

function peekView(f: Facts, target: string, screen: Screen | "pending" = READ, over: Partial<PeekView> = {}): PeekView {
  const { peek } = peekOf(f, sessionsOf(f), target);
  return { target, lines: null, peek, screen, readId: screen === "pending" ? 3 : null, frame: FRAME, now: f.now, gen: 7, stopArmed: null, toast: null, track: null, trackOpen: false, trackAsked: {}, ...over };
}

describe("whose workspace is whose (C1, 2.6)", () => {
  /** Tickets 1 and 2, each with a workspace of its own. */
  const both = (): Facts => ({
    ...board(),
    workspaces: [workspace({ dir: "/ws/app/1", branch: "a", ticket_id: 1 }), workspace({ dir: "/ws/app/2", branch: "b", ticket_id: 2 })],
  });

  test("neither a Chart row nor Peek says whom a workspace shares files with (#44)", () => {
    expect(rowsRegion(chartView(both())).text).not.toMatch(/shares files/i);
    expect(moreRegion(peekView(both(), "1")).text).not.toMatch(/shares files/i);
  });

  test("Peek finds a ticket's workspace through the ticket when no run is in it: uncommitted work is live too", () => {
    const f: Facts = {
      ...both(),
      tickets: [ticket({ id: 7 }), ticket({ id: 8 })],
      runs: [],
      terminals: [],
      workspaces: [workspace({ dir: "/ws/app/7", branch: "g", ticket_id: 7 }), workspace({ dir: "/ws/app/8", branch: "h", ticket_id: 8 })],
    };
    const { peek } = peekOf(f, sessionsOf(f), "acme-7");
    expect(peek.workspace).toMatchObject({ dir: "/ws/app/7" });
  });
});

describe("Peek's facts (2.6)", () => {
  test("a run's: who, its word, turn and since, hc's message read and verbatim, its chat, its to-do list, its workspace", () => {
    const f = { ...board(), workspaces: [workspace({ dir: "/ws/app/1", uid: "w1" })] };
    f.runs[0] = { ...f.runs[0], workspace_uid: "w1" };
    const { peek, session } = peekOf(f, sessionsOf(f), "acme-1");
    expect(session?.key).toBe("run:1");
    expect(peek).toMatchObject({
      word: "blocked",
      turn: 12,
      since: minutesAgo(3),
      blocked: { view: { says: "wants-to-run", text: "psql -f m.sql" }, message: "approve Bash: psql -f m.sql" },
      chat: { kind: "remote", url: "https://claude.ai/code/session_1" },
      todo: { done: 2, total: 4 },
      who: { harness: "claude", machine: "devbox", folder: "/ws/app/1" },
      workspace: { uid: "w1", dir: "/ws/app/1" },
      started: { by: "you" },
      ended: null,
    });
  });

  test("a session started by hand, named by its terminal, even on another machine; an ended run keeps who it was", () => {
    const f = facts({
      sources: [
        { backend: "hc", machine: null, reach: "reachable", why: null },
        { backend: "hc", machine: "thinkpad", reach: "reachable", why: null },
      ],
      terminals: [listed(claudeTerminal({ id: "t3", machine: "thinkpad", status: "working", cwd: "/home/me/notes" }))],
      runs: [run({ id: 4, ticket_id: 4, harness: "codex", machine: "thinkpad", folder: "/ws/app/4", ended_at: minutesAgo(10), end_reason: "stopped" })],
      tickets: [ticket({ id: 4 })],
    });
    const hand = peekOf(f, sessionsOf(f), "thinkpad/t3").peek;
    expect(hand).toMatchObject({ ticket: null, run: null, word: "sailing", started: null, who: { harness: "claude", machine: "thinkpad", folder: "/home/me/notes" } });
    const ended = peekOf(f, sessionsOf(f), "4");
    expect(ended.peek).toMatchObject({ session: null, word: null, ended: { at: minutesAgo(10), reason: "stopped" }, who: { harness: "codex", machine: "thinkpad" } });
    expect(ended.why).toMatch(/^its session ended at \d\d:\d\d$/);
    expect(() => peekOf(f, sessionsOf(f), "t99")).toThrow('Nothing called "t99"');
  });
});

describe("Peek's facts: a service that stopped (W4, round 9)", () => {
  test("names it and gives the desk command that restarts it, which its Died card leaves to the chat; none once it is back", () => {
    const f = { ...board(), workspaces: [workspace({ dir: "/ws/app/5", uid: "w5", ticket_id: 5, branch: "checkout" })] };
    const facts5 = moreRegion(peekView(f, "acme-5")).text;
    expect(facts5).toContain('<div><dt class="label">Service</dt><dd><span>worker stopped running</span><p class="from">Restart it at a desk:</p><code class="cmd">devhq svc restart worker -w checkout --project app</code></dd></div>');
    expect(peekOf(f, sessionsOf(f), "acme-5").peek.stopped).toEqual([{ service: "worker", restart: "devhq svc restart worker -w checkout --project app" }]);
    expect(moreRegion(peekView(f, "acme-2")).text).not.toContain("stopped running");
    const back = { ...f, events: [...f.events, event({ kind: "service.restarted", run_id: 5, ticket_id: 5, at: minutesAgo(1), data: { service: "worker", dir: "/ws/app/5", pid: 9, port: 2 } })] };
    expect(moreRegion(peekView(back, "acme-5")).text).not.toContain("stopped running");
  });
});

describe("Peek's Fuel fact (2.6, F9)", () => {
  test("its harness's gauge among the facts; absent for a harness with no store", () => {
    const f = { ...board(), fuel: [{ harness: "claude" as const, reading: { fiveHour: { usedPct: 40, resetsAt: NOW + 30 * 60_000 }, week: null, at: NOW } }] };
    const html = moreRegion(peekView(f, "acme-1")).text;
    expect(html).toContain(
      '<div><dt class="label">Fuel</dt><dd><span class="gauge" style="--v:40%"><i aria-hidden="true"></i><span>40% of 5 h, resets in 30 min</span></span></dd></div>',
    );
    expect(moreRegion(peekView({ ...f, fuel: [] }, "acme-1")).text).not.toContain("Fuel");
  });
});

describe("Peek's page (2.6)", () => {
  test("head: the pennant with its state, harness, machine, turn and how long; the title; project and slug", () => {
    const head = peekRegions(peekView(board(), "1")).head.text;
    expect(head).toContain('<span class="kind attn">Blocked</span>');
    expect(head).toContain("<span>claude · devbox · turn 12</span><span>for <time");
    // S4-G: the ticket's name links to its page, and its project's to the project's tickets on the Chart.
    expect(head).toContain('<h2><a href="/t/acme-1">Aging report importer</a></h2>');
    expect(head).toContain('<p class="voy"><a href="/chart?project=app">app</a> · <span class="typed">acme-1</span></p>');
    expect(head).toContain('data-region="run.1.head" data-count="2">');
  });

  test("W24, P7: what it's waiting for is the reading alone, never Herdr's raw line beside it; options stay text", () => {
    const now = peekRegions(peekView(board(), "1")).now.text;
    expect(now).toContain('<h3 id="h-wait">What it\'s waiting for</h3>');
    expect(now).toContain('<p class="says"><b>Wants to run</b></p><code class="cmd">psql -f m.sql</code></div>');
    expect(now).not.toContain("approve Bash");
    const asks = board();
    asks.terminals[0] = listed(claudeTerminal({ id: "t1", cwd: "/ws/app/1", labels: { [RUN_LABEL]: "L1" }, status: "blocked", blockedKind: "question", message: "answer: Swap or replace? (Swap · Replace)" }));
    const q = peekRegions(peekView(asks, "1")).now.text;
    expect(q).toContain('<p class="opts">It offers: Swap · Replace</p>');
    expect(q).not.toMatch(/<button[^>]*>(Swap|Replace)</);
    expect(q).not.toContain("answer: Swap");
    // A message devhq can't read is quoted alone, verbatim, with no lead-in (W25).
    const odd = board();
    odd.terminals[0] = listed(claudeTerminal({ id: "t1", cwd: "/ws/app/1", labels: { [RUN_LABEL]: "L1" }, status: "blocked", blockedKind: "question", message: "Pick a lane" }));
    expect(peekRegions(peekView(odd, "1")).now.text).toContain('<div class="pad"><blockquote class="q md-body"><p>Pick a lane</p></blockquote></div>');
    // Not blocked: no section.
    expect(peekRegions(peekView(board(), "2")).now.text).not.toContain("What it's waiting for");
  });

  test("W21: its chat, Open the chat and where that is", () => {
    const now = peekRegions(peekView(board(), "1")).now.text;
    expect(now).toContain('<a class="btn" href="https://claude.ai/code/session_1" target="_blank" rel="noopener noreferrer">Open the chat</a></div><p class="dest">Remote Control · devbox-claude-acme-1</p>');
  });

  test("W21, M3: a chat in Herdr is where it is, as text: no button, no why, and the attach line only in Facts", () => {
    const f = board();
    f.terminals[1] = listed(claudeTerminal({ id: "t2", cwd: "/ws/app/2", labels: { [RUN_LABEL]: "L2", where: "agents / planner-dnd" }, status: "working" }));
    const r = peekRegions(peekView(f, "2"));
    expect(r.now.text).toContain('<div class="pad"><p class="dest">Its chat is in Herdr · devbox › agents › planner-dnd</p></div>');
    expect(r.now.text).not.toMatch(/<button|Open the chat|found no chat link|hc attach/);
    expect(r.more.text).toContain('<dt class="label">At a desk</dt><dd>Herdr\'s command: <span class="typed desk">hc attach t2</span></dd>');
  });

  test("P1: the screen is a reading, labelled with its terminal and when it was read, with read again and more lines", () => {
    const screen = peekRegions(peekView(board(), "1")).screen.text;
    expect(screen).toMatch(/<h3 id="h-screen">Screen · <span class="typed">t1<\/span> · read <time datetime="[^"]+">\d\d:\d\d:\d\d<\/time><\/h3>/);
    expect(screen).toContain('<a class="end" href="/run/1" data-refresh="run.1.screen">read again</a><a href="/run/1?lines=200#screen">more lines</a>');
    expect(screen).toContain('<div class="reading" tabindex="0" role="region" aria-label="The screen, as Herdr read it"><pre>Do you want to proceed?\n❯ 1. Yes</pre></div>');
    // T1: a reading, which the footer says until he presses Type here (with the script; without it, that typing needs it).
    expect(screen).toContain(esc(FOOT.noScript));
    expect(screen).toContain("data-on-demand");
  });

  test("a blank screen says so; an agent on a machine out of reach says so in the head, and nothing else on the page does (F10)", () => {
    const blank = peekRegions(peekView(board(), "1", { ...READ, text: "\n\n" })).screen.text;
    expect(blank).toContain("Herdr read the screen, and it is blank.");
    expect(blank).not.toContain("<pre>");
    const f = board();
    f.sources.push({ backend: "hc", machine: "win-desk", reach: "out-of-reach", why: "Herdr reports it unreachable" });
    f.runs.push(run({ id: 11, ticket_id: 9, harness: "pi", machine: "win-desk", terminal_id: "tb", folder: "/ws/app/9" }));
    expect(peekRegions(peekView(f, "11")).head.text).toContain("<span>pi · win-desk, out of reach</span>");
    expect(peekRegions(peekView(f, "11")).banners.text).toBe('<div class="banners" id="banners" data-region="run.11.banners"></div>');
  });

  test("screen states: unreadable says why; before hc answers, it says so and asks again", () => {
    const far = peekRegions(peekView(board(), "1", { ok: false, why: "Couldn't read the screen: thinkpad is out of reach." })).screen.text;
    expect(far).toContain('<p class="none">Couldn&#39;t read the screen: thinkpad is out of reach.</p>');
    const pending = peekRegions(peekView(board(), "1", "pending")).screen.text;
    // The read's id, so the page's ask picks up that read instead of starting another.
    expect(pending).toContain('data-pending="3"');
    expect(pending).toContain("Reading the screen. Herdr hasn't answered yet.");
  });

  test("P6, S8: an agent in error shows what went wrong, hc's message verbatim, as its card quotes it", () => {
    const f = board();
    f.terminals[1] = listed(claudeTerminal({ id: "t2", cwd: "/ws/app/2", labels: { [RUN_LABEL]: "L2" }, status: "error", message: "API Error: 529 <overloaded>", statusAt: minutesAgo(9) }));
    const now = peekRegions(peekView(f, "2")).now.text;
    expect(now).toContain('<h3 id="h-wait">What went wrong</h3><p>As Herdr reports it.</p></div>\n  <div class="pad"><blockquote class="q md-body"><p>API Error: 529 &lt;overloaded&gt;</p></blockquote></div>');
    f.terminals[1] = listed(claudeTerminal({ id: "t2", cwd: "/ws/app/2", labels: { [RUN_LABEL]: "L2" }, status: "error", message: null }));
    expect(peekRegions(peekView(f, "2")).now.text).toContain("Herdr reports an error and says nothing more.");
  });

  test("to-do: N of M, its own list, each step's state said in words; absent when it keeps none", () => {
    const more = peekRegions(peekView(board(), "1")).more.text;
    expect(more).toContain("2 of 4 · its own list");
    expect(more).toContain('<li class="is-current"><span aria-hidden="true">▸</span><span>Apply 0042<span class="sr">, in progress</span></span></li>');
    expect(peekRegions(peekView(board(), "2")).more.text).not.toContain("To-do");
  });

  test("facts: started when and by whom, the folder, the attach line, and no Fuel while it has no source (F9)", () => {
    const more = peekRegions(peekView(board(), "1")).more.text;
    expect(more).toMatch(/<dt class="label">Started<\/dt><dd><time[^>]*>13:22<\/time>, by you<\/dd>/);
    expect(more).toContain('<dt class="label">Folder</dt><dd><span class="typed">/ws/app/1</span></dd>');
    expect(more).not.toMatch(/fuel|unknown/i);
    expect(more).toContain('<dt class="label">At a desk</dt><dd>Herdr\'s command: <span class="typed desk">hc attach t1</span></dd>');
    // Y8: no slice named.
    expect(more).not.toMatch(/\bS[0-9]\b/);
  });

  test("P3, P8: Stop is in the head, asks twice and stops the whole tree; the line saying so follows the button, shown only while armed; unpaired, it offers pairing", () => {
    const r = peekRegions(peekView(board(), "2"));
    expect(r.head.text).toContain(
      `<div class="halt"><form method="post" action="/stop/2" data-confirm="${STOP_ARMED}"><input type="hidden" name="run" value="2"><input type="hidden" name="token" value=""><button type="submit" class="btn ghost sm">Stop the agent</button></form><p class="from">It stops the agent and everything running in its terminal.</p></div>`,
    );
    // It is the head's last line, and the left column no longer ends with it.
    expect(r.head.text.indexOf('class="halt"')).toBeGreaterThan(r.head.text.indexOf('class="voy"'));
    expect(r.more.text).not.toContain("Stop the agent");
    // Its conversation known (run 1's session id is): it says Resume can carry it on.
    expect(peekRegions(peekView(board(), "1")).head.text).toContain("It stops the agent and everything running in its terminal. Its conversation can be resumed afterwards.");
    // The first press came without the script: the button asks for the second, armed with the server's token, for the run it was issued for.
    expect(peekRegions(peekView(board(), "1", READ, { stopArmed: { token: "1.99.sig", run: 1, ms: 9_400 } })).head.text).toContain(
      `data-confirm="${STOP_ARMED}" data-armed="1" data-armed-ms="9400" data-label="Stop the agent"><input type="hidden" name="run" value="1"><input type="hidden" name="token" value="1.99.sig"><button type="submit" class="btn sm">${STOP_ARMED}</button>`,
    );
    const unpaired = peekRegions(peekView(board(), "1", READ, { frame: { ...FRAME, canChange: false } })).head.text;
    expect(unpaired).toContain('<div class="halt"><a class="btn ghost sm" href="/pair">Pair this device</a></div>');
    expect(unpaired).not.toContain("<form");
  });

  test("P5, N1, T3: no field, and no control that sends text or keys: its one form is Stop's, and its one other control Type here, which the page's script makes into his terminal", () => {
    const page = peekPage(peekView(board(), "1"));
    const main = page.slice(page.indexOf("<main"), page.indexOf("</main>"));
    expect(main).not.toMatch(/<(textarea|select)\b|contenteditable/);
    expect([...main.matchAll(/<form [^>]*action="([^"]*)"/g)].map((m) => m[1])).toEqual(["/stop/1"]);
    for (const i of main.matchAll(/<input[^>]*>/g)) expect(i[0]).toContain('type="hidden"');
    // Its other buttons only open what a word means, or where a chat is; and Type here, hidden until the script shows it.
    for (const b of main.matchAll(/<button[^>]*>/g)) {
      expect(b[0].includes("popovertarget=") || b[0] === '<button type="submit" class="btn ghost sm">' || b[0] === '<button type="button" class="btn ghost sm" data-type-here hidden>').toBe(true);
    }
  });

  test("gone: the session ended at a time, with nothing to read or stop; nothing here: says so", () => {
    const f = board();
    f.runs[1] = { ...f.runs[1], ended_at: minutesAgo(10), end_reason: "exited" };
    const r = peekRegions(peekView(f, "2"));
    expect(r.head.text).toMatch(/<p class="gone">This session ended at <time[^>]*>14:12<\/time>\.<\/p>/);
    expect(r.screen.text).not.toContain("<section");
    expect(r.now.text).not.toContain("Its chat");
    expect(r.more.text).toMatch(/<dt class="label">Ended<\/dt><dd><time[^>]*>14:12<\/time>, it exited<\/dd>/);
    expect(r.more.text).not.toContain("Stop");
  });

  test("2.6, agent gone: Resume when its conversation can be carried on, else Start it again, or Start an agent where none has been; the section takes the button's words, and W27's line says what it starts", () => {
    const f = board();
    f.runs[1] = { ...f.runs[1], ended_at: minutesAgo(10), end_reason: "lost" };
    // Named by its ticket, Peek is about the ticket's last run: when it ended, and why.
    const gone = peekRegions(peekView(f, "acme-2"));
    expect(gone.head.text).toMatch(/<p class="gone">This session ended at <time[^>]*>14:12<\/time>\.<\/p>/);
    expect(gone.more.text).toMatch(/<dt class="label">Ended<\/dt><dd><time[^>]*>14:12<\/time>, its terminal was lost<\/dd>/);
    // A ticket no agent has been on: no facts, and no empty heading for them.
    const never = peekRegions(peekView(f, "acme-9"));
    expect(never.head.text).toContain('<p class="gone">No agent is on this ticket.</p>');
    expect(never.more.text).not.toContain("Facts");
    expect(never.more.text).toContain('<h3 id="h-again">Start an agent</h3>');
    expect(never.more.text).toContain('<form method="post" action="/start/acme-9"><input type="hidden" name="back" value="peek"><button type="submit" class="btn">Start an agent</button></form><p class="dest">claude on devbox · asks before it acts</p>');
    const fresh = gone.more.text;
    expect(fresh).toContain('<h3 id="h-again">Start it again</h3>');
    expect(fresh).toContain('<form method="post" action="/start/acme-2"><input type="hidden" name="back" value="peek"><button type="submit" class="btn">Start it again</button></form><p class="dest">claude on devbox · asks before it acts</p>');
    for (const old of ["Carry it on", "Start one<"]) expect(fresh).not.toContain(old);
    f.runs[1] = { ...f.runs[1], harness_session_id: "S-2", trust: "auto" };
    const again = peekRegions(peekView(f, "acme-2")).more.text;
    expect(again).toContain('<h3 id="h-again">Resume</h3>');
    expect(again).toContain('<form method="post" action="/resume/acme-2"><input type="hidden" name="back" value="peek"><button type="submit" class="btn">Resume</button></form><p class="dest">claude on devbox · runs without asking</p>');
    expect(again).toContain("A new run in the same workspace, told to carry on where it left off.");
  });

  test("its regions are named for the target, a terminal on another machine too", () => {
    expect(peekRegion("thinkpad/t3", "head")).toBe("run.thinkpad/t3.head");
    expect(parsePeekRegion("run.thinkpad/t3.head")).toEqual({ target: "thinkpad/t3", part: "head" });
    expect(parsePeekRegion("run.12.screen")).toEqual({ target: "12", part: "screen" });
    expect(parsePeekRegion("run.12.nope")).toBeNull();
    expect(parsePeekRegion("deck.waiting")).toBeNull();
  });

  test("the page: no page link is current, the title counts what waits and names the session (W14), the screen sits between the chat and the to-do list (R9)", () => {
    const page = peekPage(peekView(board(), "1"));
    expect(page).not.toContain('aria-current="page"');
    expect(page).toContain("<title>(2) Peek: Aging report importer · devhq</title>");
    // The script keeps the name as the count changes.
    expect(page).toContain('data-title-name="Peek: Aging report importer"');
    // R11: the columns sit in a frame of their own, which the screen fills beside the left column.
    expect(page).toContain('<div class="peek-frame"><div class="peek">');
    const at = (s: string) => page.indexOf(s);
    expect(at('id="h-chat"')).toBeLessThan(at('id="h-screen"'));
    expect(at('id="h-screen"')).toBeLessThan(at('id="h-todo"'));
    expect(at('id="h-todo"')).toBeLessThan(at('id="h-facts"'));
  });

  test("P1-13: a session on no ticket is headed and tabbed by its own name; with none, by its folder", () => {
    const f = board();
    f.terminals.push(listed({ ...claudeTerminal({ id: "t9", cwd: "/home/me/notes", status: "idle" }), name: "UX triage bottleneck" }));
    const named = peekPage(peekView(f, "t9"));
    expect(named).toContain("<h2>UX triage bottleneck</h2>");
    expect(named).toContain("<title>(2) Peek: UX triage bottleneck · devhq</title>");
    const bare = board();
    bare.terminals.push(listed(claudeTerminal({ id: "t9", cwd: "/home/me/notes", status: "idle" })));
    const folder = peekPage(peekView(bare, "t9"));
    expect(folder).toContain("<h2>/home/me/notes</h2>");
    expect(folder).toContain("<title>(2) Peek: notes · devhq</title>");
  });
});

// Keep the fixtures honest: a finished run reads finished on the Chart.
test("a finished run he hasn't looked at reads finished, and says so beneath the title", () => {
  const f = board();
  f.terminals[2] = listed(claudeTerminal({ id: "t3", cwd: "/ws/app/3", labels: { [RUN_LABEL]: "L3" }, status: "done", statusAt: minutesAgo(20) }));
  f.events.push(runFinished({ run_id: 3, ticket_id: 3, at: minutesAgo(20) }));
  const html = rowsRegion(chartView(f)).text;
  expect(html).toContain('<span class="sw">finished</span>');
  expect(html).toContain("<small>finished, not looked at yet</small>");
});

describe("Track it (P9)", () => {
  /** A session he started by hand in `folder`, on no ticket; his registered projects app and hearth. */
  const hand = (folder: string): Facts => {
    const f = board();
    f.terminals.push(listed(claudeTerminal({ id: "t9", cwd: folder, status: "idle" })));
    f.projects = [{ name: "app", repo: "/repos/app" }, { name: "hearth", repo: "/repos/hearth" }];
    return f;
  };
  const choices = (f: Facts) => trackChoices(f, peekOf(f, sessionsOf(f), "t9").session);

  test("#41: in a project's folder, its choices are that project's open tickets with no agent, under its name, the newest first, and a new ticket is in that project, fixed", () => {
    const f = hand("/repos/hearth/src");
    f.tickets.push(ticket({ id: 11, project: "hearth", title: "Leftovers into tomorrow's lunch" }));
    f.tickets.push(ticket({ id: 12, project: "hearth", title: "Shopping list" }));
    const c = choices(f)!;
    // Only hearth's: other projects' open tickets are no choice for a session in hearth's folder, as agent.adopt refuses them.
    expect(c.groups).toEqual([
      {
        project: "hearth",
        tickets: [
          { slug: "acme-12", project: "hearth", title: "Shopping list" },
          { slug: "acme-11", project: "hearth", title: "Leftovers into tomorrow's lunch" },
        ],
      },
    ]);
    expect(c.project).toBe("hearth");
    expect(c.projects).toEqual(["hearth"]);
  });

  test("#41: in no project's folder, every project's open tickets with no agent, grouped by project by name, and a new ticket in any of his projects", () => {
    const f = hand("/home/me/devhq-redesign");
    f.tickets.push(ticket({ id: 11, project: "hearth", title: "Leftovers into tomorrow's lunch" }));
    const c = choices(f)!;
    // Tickets with a live run (1, 2, 3, 5), done or archived ones (8, 10) are no choice.
    expect(c.groups).toEqual([
      { project: "app", tickets: [{ slug: "acme-6", project: "app", title: "Payer portal" }] },
      { project: "hearth", tickets: [{ slug: "acme-11", project: "hearth", title: "Leftovers into tomorrow's lunch" }] },
      { project: "pantry", tickets: [{ slug: "acme-7", project: "pantry", title: "Thin tickers" }, { slug: "acme-4", project: "pantry", title: "Pantry" }] },
      { project: "recipes", tickets: [{ slug: "acme-9", project: "recipes", title: "Recipe scaling" }] },
    ]);
    // His own first case (~/devhq-redesign): nothing is chosen for him, and a new ticket can be in any registered project.
    expect(c.project).toBeNull();
    expect(c.projects).toEqual(["app", "hearth"]);
    // A session on a ticket has no fold.
    expect(trackChoices(board(), peekOf(board(), sessionsOf(board()), "1").session)).toBeNull();
  });

  test("the fold: closed under the head, two forms that post and redirect with scripts off, each with Track it; the title is his to type", () => {
    const f = hand("/home/me/devhq-redesign");
    const v = peekView(f, "t9", READ, { track: choices(f) });
    const now = peekRegions(v).now.text;
    expect(now).toContain('<details class="fold track" id="track" data-key="fold-track"><summary><b>Track it</b> <span>· put this session on a ticket</span></summary>');
    expect(now.indexOf('id="track"')).toBeLessThan(now.indexOf('id="h-chat"'));
    expect([...now.matchAll(/<form method="post" action="([^"]+)"/g)].map((m) => m[1])).toEqual(["/track/t9", "/track/t9"]);
    // Its tickets in optgroups labelled by project; the new ticket's fields its title and project alone.
    expect(now).toContain('<label for="track-ticket">Ticket</label><select id="track-ticket" name="ticket" required><optgroup label="app"><option value="acme-6">acme-6 · app · Payer portal</option></optgroup><optgroup label="pantry">');
    expect(now).toContain('<input type="text" id="track-title" name="title" required maxlength="200" autocomplete="off">');
    expect(now).toContain('<option value="" selected disabled>Choose a project</option><option value="app">app</option><option value="hearth">hearth</option></select>');
    expect(now).toContain("It starts In progress, since an agent is already on it.");
    expect([...now.matchAll(/<button type="submit" class="btn ghost">Track it<\/button>/g)]).toHaveLength(2);
    // A boat's "track it" opens it; a refusal's fold comes back with the ticket he picked chosen again (S3-fix4 #8).
    expect(peekRegions({ ...v, trackOpen: true }).now.text).toContain('data-key="fold-track" open>');
    expect(peekRegions({ ...v, trackOpen: true, trackAsked: { ticket: "acme-4" } }).now.text).toContain('<option value="acme-4" selected>acme-4 · pantry · Pantry</option>');
    // #41: in a project's folder the new ticket's project is that one, fixed, said and sent, never a select.
    const inHearth = hand("/repos/hearth/src");
    const fixed = peekRegions(peekView(inHearth, "t9", READ, { track: choices(inHearth) })).now.text;
    expect(fixed).not.toContain('<select id="track-project"');
    expect(fixed).toContain('<input type="hidden" name="project" value="hearth">');
    expect(fixed).toContain(`<p class="field-help">In <b>hearth</b>, the project this session's folder is in.</p>`);
    // Unpaired, with pairing required: pairing in its place.
    const unpaired = peekRegions({ ...v, frame: { ...FRAME, canChange: false } }).now.text;
    expect(unpaired).toContain('<a class="btn ghost" href="/pair">Pair this device</a>');
    expect(unpaired).not.toContain("<form");
    // On a ticket, none.
    expect(peekRegions(peekView(board(), "1")).now.text).not.toContain("Track it");
  });

  test("Y9: no sentence on Peek says hc: blocked, sailing, a ticket with no agent, a session on no ticket with Track it; hc is only inside a command", () => {
    const f = board();
    f.terminals.push(listed(claudeTerminal({ id: "t9", cwd: "/home/me/notes", status: "idle" })));
    for (const target of ["1", "2", "5", "acme-6", "t9"]) {
      const v = peekView(f, target, READ, { track: target === "t9" ? trackChoices(f, peekOf(f, sessionsOf(f), "t9").session) : null });
      expect([target, hcInSentences(peekPage(v))]).toEqual([target, []]);
    }
    expect(peekPage(peekView(f, "1"))).toContain('<span class="typed desk">hc attach t1</span>');
  });

  test("Facts of a session put on a ticket: started by hand, outside devhq, and tracked when, by whom", () => {
    const f = board();
    f.runs[1] = { ...f.runs[1], launch_id: null, started_at: minutesAgo(12) };
    f.terminals[1] = listed(claudeTerminal({ id: "t2", cwd: "/ws/app/2", status: "working" }));
    const more = peekRegions(peekView(f, "2")).more.text;
    expect(more).toMatch(/<dt class="label">Started<\/dt><dd>By hand, outside devhq\. Tracked <time datetime="[^"]+">14:10<\/time>, by you\.<\/dd>/);
  });
});

describe("Peek's screen: a reading until Type here (2.6.1)", () => {
  const screenOf = (f: Facts, target: string, o: Parameters<typeof peekView>[3] = {}) => peekRegions(peekView(f, target, READ, o)).screen.text;

  test("T1, T8: a live terminal in Herdr: Type here in the bar, hidden until the page's script shows it, which the footer says typing needs; the socket's path and the terminal ride on the pane", () => {
    const s = screenOf(board(), "2");
    expect(s).toContain('data-hold="/run/2/terminal" data-term="t2"');
    expect(s).toContain('<button type="button" class="btn sm" data-type-here hidden>Type here</button>');
    expect(s).toContain(`<p class="none foot" data-foot data-scripted="${esc(FOOT.reading)}">${esc(FOOT.noScript)}</p>`);
    // T2: it sails, so the page reads it again every 5 s.
    expect(s).toContain('data-sailing="1"');
    expect(screenOf(board(), "3")).not.toContain("data-sailing");
  });

  test("K4: with a chat link, Open the chat is the page's one solid button and Type here an outline", () => {
    const page = peekPage(peekView(board(), "1"));
    expect(page).toContain('<a class="btn" href="https://claude.ai/code/session_1"');
    expect(page).toContain('<button type="button" class="btn ghost sm" data-type-here hidden>Type here</button>');
  });

  test("T10: with pairing required, an unpaired device has Pair this device to type in its place, and no socket to open", () => {
    const s = screenOf(board(), "2", { frame: { ...FRAME, canChange: false } });
    expect(s).toContain('<a class="btn ghost sm" href="/pair">Pair this device to type</a>');
    expect(s).toContain(esc(FOOT.unpaired));
    expect(s).not.toContain("data-hold");
    expect(s).not.toContain("data-type-here");
  });

  test("T8: a session in tmux has no Type here, and the footer says devhq can't type into it; one out of reach says only that", () => {
    const f = board();
    f.runs[1] = { ...f.runs[1], terminal_backend: "tmux" };
    f.terminals[1] = { ...f.terminals[1], backend: "tmux" };
    f.sources.push({ backend: "tmux", machine: null, reach: "reachable", why: null });
    const tmux = screenOf(f, "2");
    expect(tmux).toContain(esc(FOOT.tmux));
    expect(tmux).not.toContain("Type here");
    const far = board();
    far.runs[1] = { ...far.runs[1], machine: "win-desk" };
    far.terminals[1] = listed(claudeTerminal({ id: "t2", machine: "win-desk", cwd: "/ws/app/2", labels: { [RUN_LABEL]: "L2" } }));
    far.sources.push({ backend: "hc", machine: "win-desk", reach: "out-of-reach", why: "Herdr reports it unreachable" });
    const away = peekRegions(peekView(far, "2")).screen.text;
    expect(away).not.toContain("Type here");
    expect(away).not.toContain("data-hold");
  });

  test("only Peek loads the terminal: xterm.js, its fit addon and its stylesheet, served by devhq, with the licence linked; the Deck loads none", () => {
    const page = peekPage(peekView(board(), "2"));
    for (const name of ["vendor/xterm.css", "vendor/xterm.js", "vendor/addon-fit.js", "peek-terminal.js"]) expect(page).toContain(`/assets/${name}?v=`);
    expect(page).toMatch(/<link rel="license" href="\/assets\/vendor\/xterm-LICENSE\.txt\?v=[a-z0-9]+">/);
    // Its script comes after devhq.js, whose refresh it uses.
    expect(page.indexOf("devhq.js")).toBeLessThan(page.indexOf("peek-terminal.js"));
    expect(page.indexOf("vendor/xterm.js")).toBeLessThan(page.indexOf("peek-terminal.js"));
    expect(page).not.toMatch(/https?:\/\/(?!claude\.ai|github\.com)/);
  });
});
