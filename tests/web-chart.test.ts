/**
 * The full Chart as a pure function of data (ui-spec 2.2, C1–C6, I2, A7,
 * R1): saved views, chips, grouping and sort, Table and Board, editing in
 * place, the plain equivalents of every drag, "+ Ticket" and the add rows,
 * Save view, refusals beside their fields, and the page's addresses. Facts
 * from the deck fixtures in, HTML out; no server.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { chart } from "../src/core/chart";
import type { Facts } from "../src/core/facts";
import { sessionsOf } from "../src/core/sessions";
import { DEFAULT_VIEW, VIEW_KEYS, type View, type ViewSpec } from "../src/core/views";
import { CHART_SAID, chartAddress, chartBack, chartPage, chartSpecOf, chartToast, fromOf, isChartChange, isChartRegion, parseChartRegion, rowsRegion, saidOf, sealed, undoAction, undoOffered, type ChartView } from "../src/web/chart";
import type { Frame } from "../src/web/view";
import { event, facts, ticket } from "./deck-fixtures";

const FRAME: Frame = { service: { running: true }, canChange: true, machine: "devbox", waiting: 0 };

const VIEWS: View[] = [
  { id: 1, name: "All work", position: 0, created_at: 0, ...DEFAULT_VIEW, group: "none" },
  { id: 2, name: "Open work", position: 1, created_at: 0, ...DEFAULT_VIEW, filters: { "not-status": ["done"] } },
  { id: 3, name: "Ready", position: 2, created_at: 0, ...DEFAULT_VIEW, kind: "board", filters: { status: ["refined"] } },
];

/** Three projects, tickets in several statuses, two of app's dragged into order. */
function sea(): Facts {
  return facts({
    tickets: [
      ticket({ id: 1, title: "Aging report importer", status: "in_progress", rank: 2.5 }),
      ticket({ id: 2, title: "Worklist", status: "refined", rank: 1.5 }),
      ticket({ id: 3, project: "pay", title: "Grocery list", status: "in_review" }),
      ticket({ id: 4, title: "Old idea", status: "inbox" }),
      ticket({ id: 5, project: "web", title: "Recipe scaling", status: "inbox" }),
      ticket({ id: 6, project: "pay", title: "Shipped", status: "done" }),
    ],
  });
}

/** His projects: where a new ticket can go. */
const PROJECTS = ["app", "pay", "web"];

function view(query = "", over: Partial<ChartView> = {}, o: { views?: View[]; projects?: string[]; f?: Facts } = {}): ChartView {
  const f = o.f ?? sea();
  const views = o.views ?? VIEWS;
  const saved = over.savedId ? views.find((x) => x.id === over.savedId) : null;
  const spec: ViewSpec = saved ?? chartSpecOf(new URLSearchParams(query)).spec;
  return {
    chart: chart(f, sessionsOf(f), { prs: [], deps: [] }, { spec, views, savedId: over.savedId ?? null, projects: o.projects ?? PROJECTS }),
    frame: FRAME,
    now: f.now,
    gen: 1,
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

const region = (query = "", over: Partial<ChartView> = {}, o: Parameters<typeof view>[2] = {}) => rowsRegion(view(query, over, o)).text;

const rowOf = (html: string, slug: string): string => {
  const at = html.indexOf(`data-key="t-${slug}"`);
  return at === -1 ? "" : html.slice(at, html.indexOf("</li>", at));
};

/** The markup from `start` to the end of the element it opens (no element of the same tag inside). */
const elementAt = (html: string, start: string, close: string): string => {
  const at = html.indexOf(start);
  return at === -1 ? "" : html.slice(at, html.indexOf(close, at) + close.length);
};

describe("the address (C2)", () => {
  test("the filter form's is not reads as not-<filter>; page keys are the page's; a filter no view has is said, with every ticket shown", () => {
    expect(chartSpecOf(new URLSearchParams("status=done&how-status=not&group=status&apply=1&from=2&why=x&done=chart&event=3")).spec).toEqual({
      ...DEFAULT_VIEW,
      group: "status",
      filters: { "not-status": ["done"] },
    });
    expect(chartSpecOf(new URLSearchParams("status=refined&status=in_review&how-status=")).spec.filters).toEqual({ status: ["refined", "in_review"] });
    const bad = chartSpecOf(new URLSearchParams("colour=red"));
    expect(bad.spec).toEqual(DEFAULT_VIEW);
    expect(bad.bad).toContain('A view has no filter "colour"');
  });

  test("a view's one address, with the saved view it came from, signed: only the server names it", () => {
    // Never bare /chart, which opens the first saved view (C7): the built default names its grouping.
    expect(chartAddress(DEFAULT_VIEW)).toBe("/chart?group=project");
    expect(chartSpecOf(new URLSearchParams("group=project")).spec).toEqual(DEFAULT_VIEW);
    expect(chartAddress(DEFAULT_VIEW, 2)).toMatch(/^\/chart\?from=2\.[\w-]{16}$/);
    const board = chartAddress({ ...DEFAULT_VIEW, kind: "board", filters: { status: ["refined"] } }, 3);
    expect(board).toMatch(/^\/chart\?kind=board&status=refined&from=3\.[\w-]{16}$/);
    const from = new URL(board, "http://x").searchParams.get("from")!;
    expect(fromOf(from)).toBe(3);
    for (const made of ["3", `4${from.slice(1)}`, `${from}x`, null]) expect(fromOf(made)).toBeNull();
  });

  test("what an action said is believed only as the server signed it: a key added, changed or left out, and it says nothing", () => {
    const said = sealed({ done: "chart", event: "4" });
    const q = (o: Record<string, string>) => new URLSearchParams({ group: "status", ...o });
    expect(saidOf(q(said))).toEqual({ done: "chart", event: "4" });
    expect(saidOf(q({ ...said, event: "5" }))).toBeNull();
    expect(saidOf(q({ ...said, why: "Click Save." }))).toBeNull();
    expect(saidOf(q({ done: "chart", event: "4" }))).toBeNull();
    expect(saidOf(q({}))).toBeNull();
  });

  test("back: only the Chart's own address, keeping the view's keys and from, never what an earlier action said", () => {
    expect(chartBack("/chart?group=status&not-status=done&from=2&why=nope&done=chart&event=4")).toEqual({ path: "/chart", keep: { group: "status", "not-status": "done", from: "2" } });
    expect(chartBack("/chart/view/3")).toEqual({ path: "/chart/view/3", keep: {} });
    for (const elsewhere of ["https://example.com/chart", "//example.com/chart", "/settings", "/chartx", undefined]) expect(chartBack(elsewhere)).toEqual({ path: "/chart", keep: {} });
  });

  test("the r9a review's 1: the page tells its script what an action said in its address, and nothing the view's address names, so a filter survives the load", () => {
    const body = /<body([^>]*)>/.exec(chartPage(view("harness=claude")))![1]!;
    const said = /data-said="([^"]*)"/.exec(body)![1]!.split(" ");
    expect(said).toEqual([...CHART_SAID]);
    for (const key of [...VIEW_KEYS, "from"]) expect(said).not.toContain(key);
    expect(said).toEqual(expect.arrayContaining(["done", "event", "why", "sig"]));
  });

  test("regions: chart.rows for a view its address writes, chart.view.<id> for a saved one, and the banners", () => {
    expect(parseChartRegion("chart.rows")).toEqual({ banners: false, saved: null });
    expect(parseChartRegion("chart.view.12")).toEqual({ banners: false, saved: 12 });
    expect(parseChartRegion("chart.banners")).toEqual({ banners: true });
    for (const no of ["chart.view.0", "chart.view.x", "chart", "deck.waiting"]) expect(isChartRegion(no)).toBe(false);
  });
});

describe("views, chips, grouping and sort (C2)", () => {
  test("ViewList: each saved view links to its address with its count; the current one is marked", () => {
    const html = region("", { savedId: 3 });
    expect(html).toContain('<a href="/chart/view/3" aria-current="true"><span class="vn">Ready</span>');
    expect(html).toContain('<a href="/chart/view/1"><span class="vn">All work</span> <span class="n"><span class="sr">, </span>6<span class="sr"> tickets</span>');
  });

  test("FilterChip: each filter as a chip saying it in words, whose × takes it off and keeps the rest, and where the view came from", () => {
    const html = region("status=refined,in_review&project=app", { from: { id: 2, name: "Open work" } });
    const from = chartAddress(DEFAULT_VIEW, 2).slice("/chart?".length);
    expect(html).toContain('<ul class="chips" aria-label="Filters">');
    expect(html).toContain(`<a class="f chip" href="/chart?project=app&amp;${from}" aria-label="Take off the filter: Status is ready or in review">Status <b>is</b> ready or in review <span aria-hidden="true">×</span></a>`);
    expect(html).toContain(`href="/chart?status=refined,in_review&amp;${from}" aria-label="Take off the filter: Project is app"`);
    expect(region("not-project=pay,web")).toContain("Project <b>is not</b> pay or web");
    expect(region("")).not.toContain('class="chips"');
  });

  test("the view's form: a GET with group and sort, Apply for scripts off, and every filter's boxes with is or is not, its values ticked", () => {
    const html = region("not-status=done&sort=rank", { from: { id: 2, name: "Open work" } });
    const form = elementAt(html, '<form class="vf"', "</form>");
    expect(form).toMatch(/<form class="vf" method="get" action="\/chart"><input type="hidden" name="apply" value="1"><input type="hidden" name="from" value="2\.[\w-]{16}"><input type="hidden" name="kind" value="table">/);
    expect(form).toContain('<select name="group" data-go><option value="project" selected>Project</option><option value="status">Status</option><option value="none">Nothing</option></select>');
    expect(form).toContain('<option value="rank" selected>Your order</option>');
    expect(form).toContain('<button type="submit" class="btn sm ghost apply">Apply</button>');
    expect(form).toContain('<select id="fl-status" name="how-status"><option value="">is</option><option value="not" selected>is not</option></select>');
    expect(form).toContain('<label class="ck"><input type="checkbox" name="status" value="done" checked> done</label>');
    expect(form).toContain('<label class="ck"><input type="checkbox" name="status" value="inbox"> to do</label>');
    // Every filter with something to offer, each a set of boxes (no Machine: no agent is on one); then the columns.
    expect([...form.matchAll(/<legend>([^<]+)<\/legend>/g)].map((m) => m[1])).toEqual(["Status", "Project", "Agent", "Harness", "Filed by", "Pull request", "Waits on another", "Columns"]);
    // Open sets offer what the tickets hold and his projects, by name.
    const hearth = elementAt(region("", {}, { projects: [...PROJECTS, "hearth"] }), '<form class="vf"', "</form>");
    expect([...hearth.matchAll(/<input type="checkbox" name="project" value="([^"]+)">/g)].map((m) => m[1])).toEqual(["app", "hearth", "pay", "web"]);
    // Columns: the title always, the rest ticked as the view shows them.
    expect(form).toContain('<legend>Columns</legend><input type="hidden" name="cols" value="title"><label class="ck"><input type="checkbox" name="cols" value="slug" checked> Ticket</label>');
  });

  test("Segmented: Table or Board, links to the same view drawn either way; a board has no grouping to choose", () => {
    const html = region("status=refined");
    expect(html).toContain('<a href="/chart?status=refined" aria-current="true">Table</a><a href="/chart?kind=board&amp;status=refined">Board</a>');
    const board = region("kind=board&group=project");
    expect(board).toContain('<input type="hidden" name="group" value="project">');
    expect(board).not.toContain('name="group" data-go');
  });

  test("C2: a view not saved offers Save view, posting its address; one from a saved view also offers Save over it; nothing saves on its own", () => {
    const html = region("status=inbox", { from: { id: 2, name: "Open work" } });
    expect(html).toContain('<h2 id="h-chart">This view</h2>');
    const fold = elementAt(html, '<details class="sv" data-key="save-view"', "</details>");
    expect(fold).toContain('<summary class="btn sm ghost">Save view</summary><form class="sv-f" method="post" action="/chart/views" data-chart><input type="hidden" name="back" value="/chart?status=inbox"><input type="hidden" name="form" value="save"><input type="hidden" name="query" value="status=inbox">');
    expect(fold).toContain('<label for="sv-name">Name</label>');
    expect(fold).toContain('<input type="hidden" name="view" value="#2"><input type="hidden" name="name" value="Open work"><button type="submit" class="btn sm ghost">Save over Open work</button>');
    // The same fields as a saved view: it is that view, and nothing to save.
    const same = region("not-status=done");
    expect(same).toContain('<h2 id="h-chart">Open work</h2>');
    expect(same).not.toContain("Save view");
  });

  test("a saved view's page can move it in the list or remove it, each a form; no Save view", () => {
    const html = region("", { savedId: 2 });
    expect(html).toContain('<summary class="lnk">Move or remove this view</summary><p class="hint-l">The Chart opens on the first view in this list.</p>');
    expect(html).toContain('action="/chart/views/2/move"');
    expect(html).toContain('<select id="tv-to" name="to"><option value="1">1</option><option value="2" selected>2</option><option value="3">3</option></select>');
    expect(html).toContain('<form class="sv-f" method="post" action="/chart/views/2/rm" data-chart><input type="hidden" name="back" value="/chart/view/2"><input type="hidden" name="form" value="this"><button type="submit" class="btn sm ghost">Remove this view</button></form>');
    expect(html).not.toContain("Save view");
  });

  test("an address that names no view, or a saved view that was removed, says so above every ticket", () => {
    expect(region("", { bad: 'A view has no filter "colour".' })).toContain('<p class="said">That address names no view: A view has no filter &quot;colour&quot;. This is every ticket.</p>');
    expect(region("", { savedId: 9, gone: true })).toContain('<p class="said">That view was removed. This is every ticket.</p>');
  });

  test("groups: by status in route order with every status the view can hold; by project by name, the default; by nothing, one list without a header", () => {
    const status = region("group=status");
    const heads = [...status.matchAll(/<h3 id="g-status-([a-z_]+)">/g)].map((m) => m[1]);
    expect(heads).toEqual(["inbox", "refined", "in_progress", "in_review", "blocked", "done"]);
    expect([...region("").matchAll(/<h3 id="g-project-([a-z]+)">/g)].map((m) => m[1])).toEqual(["app", "pay", "web"]);
    // Grouped by project, one with no ticket in the view has no group.
    expect([...region("status=inbox").matchAll(/<h3 id="g-project-([a-z]+)">/g)].map((m) => m[1])).toEqual(["app", "web"]);
    const none = region("group=none");
    expect(none).toContain('<section class="tg" data-group="all" aria-labelledby="h-chart">');
    expect(none).not.toContain("<h3");
  });
});

describe("editing in place (2.2, T1, C3, A7)", () => {
  test("the status is a select posting ticket.status with what it showed; Set for scripts off, which the script hides and posts as it changes", () => {
    const row = rowOf(region(""), "acme-1");
    expect(row).toContain(
      '<span class="c-status"><form class="st" method="post" action="/chart/t/acme-1/status" data-chart data-auto><input type="hidden" name="was" value="in_progress"><input type="hidden" name="back" value="/chart?group=project"><label class="sr" for="st-acme-1">Status of acme-1</label><select id="st-acme-1" name="status">',
    );
    expect(row).toContain('<option value="in_progress" selected>in progress</option>');
    // Archived is put away with its reason on its own page.
    expect(row).not.toContain('value="archived"');
    expect(row).toContain('<button type="submit" class="btn sm ghost set">Set</button>');
  });

  test("Edit: the title, with what it showed, its one form (T1: every other field on its page, its project among them)", () => {
    const row = rowOf(region(""), "acme-1");
    expect(row).toContain('<details class="ed" data-key="ed-acme-1"><summary class="lnk">Edit<span class="sr"> acme-1</span></summary>');
    expect(row).toContain('<form class="ed-f" method="post" action="/chart/t/acme-1/title" data-chart><input type="hidden" name="was" value="Aging report importer"><input type="hidden" name="back" value="/chart?group=project"><label for="ti-acme-1">Title</label>');
    expect(row).toContain('<input id="ti-acme-1" name="value" value="Aging report importer" required autocomplete="off">');
    expect(row.match(/<form class="ed-f"/g)?.length).toBe(1);
  });

  test("I2: sorted by his order, Up one and Down one move it before or after its neighbour, with its place and the neighbour's as it saw them; otherwise none", () => {
    const html = region("sort=rank&project=app");
    const first = rowOf(html, "acme-2");
    const second = rowOf(html, "acme-1");
    expect(html.indexOf('data-key="t-acme-2"')).toBeLessThan(html.indexOf('data-key="t-acme-1"'));
    expect(first).toContain('<form class="mv" method="post" action="/chart/t/acme-2/rank" data-chart data-move="down"><input type="hidden" name="after" value="acme-1"><input type="hidden" name="was" value="1.5"><input type="hidden" name="anchor-was" value="2.5">');
    expect(first).not.toContain('data-move="up"');
    expect(second).toContain('data-move="up"><input type="hidden" name="before" value="acme-2"><input type="hidden" name="was" value="2.5"><input type="hidden" name="anchor-was" value="1.5">');
    expect(region("project=app")).not.toContain('class="mv"');
    // A ticket never moved says so: none.
    expect(rowOf(region("sort=rank&project=pay"), "acme-3")).toContain('name="was" value="none"');
  });

  test("what a drag reads off each row: the ticket, its status and place as shown; and what the view lets a drag do", () => {
    const html = region("sort=rank");
    expect(html).toContain('<li class="trow" id="t-acme-1" data-key="t-acme-1" data-slug="acme-1" data-status="in_progress" data-rank="2.5" data-drag>');
    // Unpaired, none can be dragged.
    expect(rowsRegion({ ...view("sort=rank"), frame: { ...FRAME, canChange: false } }).text).not.toContain("data-drag");
    expect(html).toContain('data-kind="table" data-group-by="project" data-sort="rank"');
    // A project's group carries nothing for a drop, since a ticket's project is fixed; a status's carries its status.
    expect(html).toContain('<section class="tg" data-group="project:app" aria-labelledby="g-project-app">');
    expect(region("group=status")).toContain('<section class="tg" data-group="status:inbox" data-status="inbox" aria-labelledby="g-status-inbox">');
  });

  test("A7: a refused title edit shows the fold open, what he typed kept, and why beside the field", () => {
    const html = region("", { refused: { form: "t:acme-1:title", field: "value", why: "acme-1 changed since you looked: its title is \"New\" now, not \"Old\". Nothing was saved.", sent: { value: "My title" } } });
    const row = rowOf(html, "acme-1");
    expect(row).toContain('<details class="ed" data-key="ed-acme-1" open>');
    expect(row).toContain('<input id="ti-acme-1" name="value" value="My title" required autocomplete="off" aria-describedby="e-ti-acme-1"><button type="submit" class="btn sm">Save</button></span><p class="err" id="e-ti-acme-1" role="alert">acme-1 changed since you looked');
    // Said beside the field, not again in the toast.
    expect(chartPage(view("", { refused: { form: "t:acme-1:title", field: "value", why: "No.", sent: { value: "x" } } }))).toContain('<div class="toast" id="toast" role="status"></div>');
  });

  test("A7: a refused status keeps his choice in the select and says why beside it; the fold stays shut", () => {
    const row = rowOf(region("", { refused: { form: "t:acme-1:status", field: "status", why: "acme-1 changed since you looked.", sent: { value: "done" } } }), "acme-1");
    expect(row).toContain('<select id="st-acme-1" name="status" aria-describedby="e-st-acme-1">');
    expect(row).toContain('<option value="done" selected>done</option>');
    expect(row).toContain('<p class="err" id="e-st-acme-1" role="alert">acme-1 changed since you looked.</p>');
    expect(row).toContain('<details class="ed" data-key="ed-acme-1">');
  });

  test("a refused move up or down is said in the fold; one whose form isn't on the page (its row left the view, an Undo) in the toast", () => {
    const row = rowOf(region("sort=rank", { refused: { form: "t:acme-1:rank", field: null, why: "acme-1 was moved since you looked. Nothing was saved.", sent: {} } }), "acme-1");
    expect(row).toContain('open>');
    expect(row).toContain('<p class="err" id="e-ed-acme-1" role="alert">acme-1 was moved since you looked. Nothing was saved.</p>');
    expect(chartPage(view("status=done", { refused: { form: "t:acme-1:status", field: "status", why: "Gone.", sent: {} } }))).toContain('<div class="toast" id="toast" role="status"><span>Gone.</span></div>');
    // Nor where the view draws no status: a table without the Status column (the S4-F review's 14).
    expect(chartPage(view("cols=slug,title", { refused: { form: "t:acme-1:status", field: "status", why: "Hidden.", sent: {} } }))).toContain('<div class="toast" id="toast" role="status"><span>Hidden.</span></div>');
    expect(chartPage(view("", { refused: { form: "undo", field: null, why: "acme-1 changed since.", sent: {} } }))).toContain("<span>acme-1 changed since.</span>");
  });

  test("after an action, the toast says what it did with Undo, a form that comes back here (C3)", () => {
    const page = chartPage(view("status=inbox", { flash: { text: "Moved acme-1 to Done.", undo: "/chart/undo/7" } }));
    expect(page).toContain('<div class="toast" id="toast" role="status"><span>Moved acme-1 to Done.</span><form method="post" action="/chart/undo/7" data-undo><input type="hidden" name="back" value="/chart?status=inbox"><button type="submit">Undo</button></form></div>');
    expect(chartPage(view("", { flash: { text: "Undone.", undo: null } }))).toContain('<div class="toast" id="toast" role="status"><span>Undone.</span></div>');
  });

  test("unpaired, with pairing required: no form changes anything, the status is a word, and Pair this device is offered once", () => {
    const html = rowsRegion({ ...view(""), frame: { ...FRAME, canChange: false } }).text;
    expect(html).not.toContain('method="post"');
    expect(html).toContain('<span class="c-status">in progress</span>');
    expect(html).toContain('<a class="btn ghost sm" href="/pair">Pair this device</a>');
    expect(html.match(/Pair this device/g)?.length).toBe(1);
  });
});

describe("+ Ticket and the add rows (2.2)", () => {
  test("+ Ticket: title, project and status, starting from what the view keeps", () => {
    const html = region("status=refined&project=web");
    const fold = elementAt(html, '<details class="newt"', "</details>");
    expect(fold).toContain('<form class="nt-f" method="post" action="/chart/tickets" data-chart><input type="hidden" name="back" value="/chart?status=refined&amp;project=web"><input type="hidden" name="form" value="new">');
    expect([...fold.matchAll(/<label for="nt-([a-z]+)">/g)].map((m) => m[1])).toEqual(["title", "project", "status"]);
    expect(fold).toContain('<option value="web" selected>web</option>');
    expect(fold).toContain('<option value="refined" selected>ready</option>');
    // One project: nothing to choose.
    expect(elementAt(region("", {}, { projects: ["app"] }), '<details class="newt"', "</details>")).toContain('<input type="hidden" name="project" value="app">');
  });

  test("S9: + Ticket's project starts unchosen, and must be chosen, unless the view filters to one; its button is Add, as the add row's is (Y2)", () => {
    const fold = elementAt(region(""), '<details class="newt"', "</details>");
    expect(fold).toContain('<select id="nt-project" name="project" required><option value="" selected>Choose a project</option><option value="app">app</option><option value="pay">pay</option><option value="web">web</option></select>');
    expect(fold).toContain('<button type="submit" class="btn">Add</button>');
    expect(fold).not.toContain("Make it");
    expect(elementAt(region("project=web"), '<details class="newt"', "</details>")).toContain('<option value="web" selected>web</option>');
    expect(elementAt(region("project=web"), '<details class="newt"', "</details>")).not.toContain("Choose a project");
    // The add rows are Add too.
    expect(region("")).toContain('<button type="submit" class="btn sm ghost">Add</button>');
  });

  test("S8: a row's Edit fold is a cell of its own, after the row's cells, so it spans from the title's column to the row's end", () => {
    const row = rowOf(region(""), "acme-1");
    expect(row).toMatch(/<div class="c-title"><a class="open" href="\/t\/acme-1">Aging report importer<\/a><\/div>/);
    expect(row.indexOf('<details class="ed"')).toBeGreaterThan(row.indexOf('<span class="c-upd">'));
    expect(region("")).toContain(`--tareas:&#39;slug title status agent where pr upd&#39; &#39;. ed ed ed ed ed ed&#39;`);
    // With no slug column, the title is first: the fold spans the whole row.
    expect(region("cols=title,status")).toContain(`--tareas:&#39;title status&#39; &#39;ed ed&#39;`);
  });

  test("S10, S11: the Board's columns share its width down to 200 px; + Filter opens as a floating popover with marker, 44 px choices on touch, and sticky Apply at its foot (acme-179)", () => {
    const css = readFileSync(join(import.meta.dir, "../src/web/assets/devhq.css"), "utf8");
    expect(css).toContain(".board{position:relative;display:grid;grid-auto-flow:column;grid-auto-columns:minmax(200px,1fr);");
    expect(css).toContain(".filt{position:relative}");
    expect(css).toContain(".filt-b{position:absolute;");
    expect(css).not.toContain(".filt[open]{flex-basis:100%}");
    expect(css).not.toContain(".filt[open],");
    expect(css).toContain("details:not(.filt)::details-content{");
    expect(css).toContain(".filt[open]>summary::before{transform:rotate(90deg)}");
    expect(css).toMatch(/@media \(pointer: coarse\)\{\s*\.filt \.ck\{min-height:44px\}/);
    expect(css).toContain(".filt-go{position:sticky;bottom:0;");
    expect(region("")).toContain('<div class="filt-go"><button type="submit" class="btn sm">Apply</button></div></div></details></form>');
  });

  test("each group closes with a row adding a ticket there: its project and status filled in; none for archived", () => {
    const html = region("");
    const add = elementAt(html, '<li class="add"><form class="add-f" method="post" action="/chart/tickets" data-chart><input type="hidden" name="back" value="/chart?group=project"><input type="hidden" name="form" value="add:project:pay">', "</li>");
    expect(add).toContain('<input type="hidden" name="form" value="add:project:pay"><input type="hidden" name="status" value="inbox">');
    expect(add).toContain('<label for="add-project-pay">+ ticket in pay</label><input id="add-project-pay" name="title" value="" required autocomplete="off">');
    expect(add).toContain('<input type="hidden" name="project" value="pay">');
    // A status's group whose tickets are all in one project: that project.
    const status = region("group=status&status=in_review,done,archived");
    expect(elementAt(status, 'value="add:status:in_review"', "</li>")).toContain('<input type="hidden" name="project" value="pay">');
    expect(status).toContain('value="add:status:done"><input type="hidden" name="status" value="done">');
    expect(status).not.toContain("add:status:archived");
  });

  test("A7: a refused add keeps what he typed, its reason beside the field", () => {
    const html = region("", { refused: { form: "add:project:pay", field: "title", why: "A ticket needs a title.", sent: { "n-title": "  " } } });
    expect(elementAt(html, 'value="add:project:pay"', "</li>")).toContain('<input id="add-project-pay" name="title" value="  " required autocomplete="off" aria-describedby="e-add-project-pay"><p class="err" id="e-add-project-pay" role="alert">A ticket needs a title.</p>');
  });
});

describe("the Board (2.2, R1)", () => {
  test("the view by status: a column for each status it can hold, in route order, empty ones too; it scrolls inside its own box", () => {
    const html = region("kind=board");
    expect(html).toContain('<div class="board" tabindex="0" role="group" aria-label="Board by status. It scrolls sideways.">');
    expect([...html.matchAll(/<section class="col" data-group="status:([a-z_]+)"/g)].map((m) => m[1])).toEqual(["inbox", "refined", "in_progress", "in_review", "blocked", "done"]);
    expect(html).toContain('<h3 id="col-blocked"><span class="vn">Blocked</span> <span class="n"><span class="sr">, </span>0<span class="sr"> tickets</span></span></h3>');
    expect(html).toContain('data-kind="board" data-group-by="status"');
    expect(region("kind=board&status=refined")).toContain('data-group="status:refined"');
  });

  test("BoardCard: its project then its slug atop, title linking to its page, agent, its status in place and its Edit fold", () => {
    const board = region("kind=board");
    const card = rowOf(board, "acme-5");
    expect(board).toContain('<li class="kc" id="t-acme-5" data-key="t-acme-5" data-slug="acme-5" data-status="inbox" data-rank="none" data-drag>');
    expect(card).toContain('<div class="kc-top"><span class="vt">web</span><span class="kc-s"><span class="typed">acme-5</span></span></div>');
    expect(card).toContain('<a class="open" href="/t/acme-5">Recipe scaling</a>');
    expect(card).toContain('action="/chart/t/acme-5/status"');
    expect(card).toContain('<details class="ed" data-key="ed-acme-5">');
    expect(rowOf(board, "acme-1")).toContain('<span class="vt">app</span>');
  });

  test("each column header has a + Add ticket disclosure and each card list ends with a bottom + Add ticket disclosure with unique IDs and keys (acme-180)", () => {
    const html = region("kind=board&sort=rank");
    expect(html).toContain('<div class="add"><details class="col-add" data-key="add-status:refined"><summary class="col-plus" aria-label="Add ticket in Ready" title="Add ticket in Ready"><span aria-hidden="true">+</span><span class="sr"> Add ticket in Ready</span></summary><form class="add-f" method="post" action="/chart/tickets" data-chart><input type="hidden" name="back" value="/chart?kind=board&amp;sort=rank"><input type="hidden" name="form" value="add:status:refined"><input type="hidden" name="status" value="refined">');
    expect(html).toContain('<li class="add col-foot-add"><details class="col-add col-add-foot" data-key="add-foot-status:refined"><summary class="col-foot-btn"><span aria-hidden="true">+</span> Add ticket<span class="sr"> in Ready</span></summary><form class="add-f" method="post" action="/chart/tickets" data-chart><input type="hidden" name="back" value="/chart?kind=board&amp;sort=rank"><input type="hidden" name="form" value="add:foot:status:refined"><input type="hidden" name="status" value="refined">');
    // Every id and data-key on the Board is unique (no collision between header and bottom add forms).
    const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(ids).size).toBe(ids.length);
    const keys = [...html.matchAll(/\bdata-key="([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(keys).size).toBe(keys.length);
    // Archived column gets neither header nor bottom add.
    const withArchived = region("kind=board&status=inbox,archived");
    expect(withArchived).not.toContain("add:status:archived");
    expect(withArchived).not.toContain("add:foot:status:archived");
  });

  test("A7: a refusal on a column's bottom + Add ticket opens only the bottom form; in table view it falls back to the toast (acme-180)", () => {
    const refused = { form: "add:foot:status:refined", field: "title", why: "A ticket needs a title.", sent: { "n-title": "  " } };
    const boardHtml = region("kind=board", { refused });
    expect(boardHtml).toContain('<details class="col-add" data-key="add-status:refined">');
    expect(boardHtml).toContain('<details class="col-add col-add-foot" data-key="add-foot-status:refined" open>');
    expect(boardHtml).toContain('<p class="err" id="e-add-foot-status-refined" role="alert">A ticket needs a title.</p>');
    expect(chartPage(view("kind=board", { refused }))).toContain('<div class="toast" id="toast" role="status"></div>');
    // Table view has no bottom board disclosure, so the toast says why.
    expect(chartPage(view("group=status", { refused }))).toContain('<div class="toast" id="toast" role="status"><span>A ticket needs a title.</span></div>');
  });

  test("1-click project filter bar: All and each project with its count under the view's other filters, the most first; siblings stay reachable while filtered (acme-173)", () => {
    const bar = (query: string) => elementAt(region(query), '<nav class="vbar"', "</nav>");
    const all = bar("kind=board&not-status=done");
    expect(all).toContain('<nav class="vbar" aria-label="Filter by project"><ul><li><a href="/chart?kind=board&amp;not-status=done" aria-current="true"><span class="vn">All</span> <span class="n"><span class="sr">, </span>5<span class="sr"> tickets</span></span></a></li>');
    expect([...all.matchAll(/<span class="vn">([^<]+)<\/span>/g)].map((m) => m[1])).toEqual(["All", "app", "pay", "web"]);
    expect(all).toContain('<li><a href="/chart?kind=board&amp;not-status=done&amp;project=app"><span class="vn">app</span> <span class="n"><span class="sr">, </span>3<span class="sr"> tickets</span></span></a></li>');
    // Chosen, its pill is current and leads back to All; its siblings keep their counts and a click.
    const filtered = bar("kind=board&not-status=done&project=app");
    expect(filtered).toContain('<li><a href="/chart?kind=board&amp;not-status=done"><span class="vn">All</span>');
    expect(filtered).toContain('<li><a href="/chart?kind=board&amp;not-status=done" aria-current="true"><span class="vn">app</span>');
    expect(filtered).toContain('<li><a href="/chart?kind=board&amp;not-status=done&amp;project=pay"><span class="vn">pay</span> <span class="n"><span class="sr">, </span>1<span class="sr"> ticket</span></span></a></li>');
    // A project chosen that holds nothing still has its pill, to unchoose it.
    expect(bar("project=hearth")).toContain('<li><a href="/chart?group=project" aria-current="true"><span class="vn">hearth</span> <span class="n"><span class="sr">, </span>0<span class="sr"> tickets</span></span></a></li>');
    // One project in the view and none chosen: nothing to choose between.
    expect(region("status=done")).not.toContain('class="vbar"');
  });
});

describe("toasts from the ledger (C3)", () => {
  const names = { slug: (id: number | null) => `acme-${id}`, view: (id: number) => (id === 4 ? "Mine" : `#${id}`) };
  const say = (kind: string, data: Record<string, unknown>, ticket_id: number | null = 1) => chartToast(event({ kind, data, ticket_id }), names);

  test("each change says what it did, by name", () => {
    expect(say("ticket.status", { from: "inbox", to: "in_review" })).toBe("Moved acme-1 to In review.");
    expect(say("ticket.edited", { field: "title", from: "a", to: "b" })).toBe("Renamed acme-1.");
    expect(say("ticket.ranked", { from: null, to: 1.5 })).toBe("Moved acme-1.");
    expect(say("ticket.created", { status: "inbox" })).toBe("Made acme-1.");
    expect(say("view.saved", { view: 4, name: "Mine", made: true }, null)).toBe("Saved the view Mine.");
    expect(say("view.saved", { view: 4, name: "Mine", from: "Old", made: false }, null)).toBe("Saved over the view Mine.");
    expect(say("view.removed", { view: { id: 4, name: "Mine" } }, null)).toBe("Removed the view Mine.");
    expect(say("view.moved", { view: 4, from: 3, to: 1 }, null)).toBe("Moved the view Mine to place 1.");
  });

  test("Undo is offered only for an event that can be taken back", () => {
    const action = undoAction({ id: 7, undo: '{"verb":"ticket.status","args":{}}' })!;
    expect(action).toMatch(/^\/chart\/undo\/7\?k=[\w-]{16}$/);
    const k = new URL(action, "http://x").searchParams.get("k");
    expect([undoOffered(7, k), undoOffered(8, k), undoOffered(7, null)]).toEqual([true, false, false]);
    expect(undoAction({ id: 7, undo: null })).toBeNull();
  });

  test("the Chart's own changes, as their events record them: no other field, no archive, no undo's own event", () => {
    expect(isChartChange(event({ kind: "ticket.status", data: { from: "inbox", to: "done" } }))).toBe(true);
    expect(isChartChange(event({ kind: "ticket.edited", data: { field: "title" } }))).toBe(true);
    expect(isChartChange(event({ kind: "view.moved", data: { view: 4, to: 1 } }))).toBe(true);
    expect(isChartChange(event({ kind: "ticket.edited", data: { field: "requirements" } }))).toBe(false);
    expect(isChartChange(event({ kind: "ticket.status", data: { from: "inbox", to: "archived", reason: "x" } }))).toBe(false);
    expect(isChartChange(event({ kind: "ticket.status", data: { from: "done", to: "inbox", undoes: 3 } }))).toBe(false);
    for (const kind of ["run.seen", "rule.fired", "ticket.dep_added"]) expect(isChartChange(event({ kind, data: {} }))).toBe(false);
  });
});

describe("the S4-F review: what the Chart draws", () => {
  test("15: a pull request links out only when its address is GitHub's; any other is its number, unlinked", () => {
    const f = sea();
    const prs = [
      { ticket_id: 1, number: 7, url: "https://evil.example/pull/7", state: "OPEN", draft: false },
      { ticket_id: 3, number: 8, url: "https://github.com/acme/app/pull/8", state: "OPEN", draft: false },
    ];
    for (const kind of ["table", "board"]) {
      const spec = chartSpecOf(new URLSearchParams(`kind=${kind}`)).spec;
      const html = rowsRegion({ ...view(`kind=${kind}`), chart: chart(f, sessionsOf(f), { prs, deps: [] }, { spec, views: VIEWS, projects: PROJECTS }) }).text;
      expect(html).not.toContain("evil.example");
      expect(rowOf(html, "acme-1")).toContain("PR\u00a07");
      expect(rowOf(html, "acme-3")).toContain('<a href="https://github.com/acme/app/pull/8" target="_blank" rel="noopener noreferrer">PR\u00a08</a>');
    }
    // A card's pull request follows its slug atop it.
    const spec = chartSpecOf(new URLSearchParams("kind=board")).spec;
    const board = rowsRegion({ ...view("kind=board"), chart: chart(f, sessionsOf(f), { prs, deps: [] }, { spec, views: VIEWS, projects: PROJECTS }) }).text;
    expect(rowOf(board, "acme-3")).toContain('<div class="kc-top"><span class="vt">pay</span><span class="kc-s"><span class="typed">acme-3</span> \u00b7 <a href="https://github.com/acme/app/pull/8"');
  });
});

describe("a group's header (acme-223)", () => {
  test("a project's names it once; a status's names the projects its tickets are in; neither says when it was last steered: /steer is gone", () => {
    const html = region("");
    expect(elementAt(html, '<section class="tg" data-group="project:app"', "</header>")).toContain('<header><h3 id="g-project-app">app</h3><span class="n">');
    const status = region("group=status");
    expect(elementAt(status, '<section class="tg" data-group="status:inbox"', "</header>")).toContain('<header><h3 id="g-status-inbox">To do</h3><span>app \u00b7 web</span>');
    expect(html + status).not.toContain("steered");
  });
});

describe("the stylesheet holds the Chart's rules at every width", () => {
  test("every block in devhq.css is closed, so the Chart's block isn't inside another page's container query (390 px included)", () => {
    const css = readFileSync(join(import.meta.dir, "../src/web/assets/devhq.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, (c) => (c.startsWith("/* ── S4-F") ? "@@S4F@@" : ""));
    let depth = 0;
    let atChart: number | null = null;
    for (let i = 0; i < css.length; i++) {
      if (css[i] === "{") depth++;
      else if (css[i] === "}") depth--;
      else if (css.startsWith("@@S4F@@", i)) atChart = depth;
    }
    expect(atChart).toBe(0);
    expect(depth).toBe(0);
  });

  test("board columns and card lists establish positioning contexts so .sr labels inside footers never inflate .board vertical scrollHeight (acme-213)", () => {
    const css = readFileSync(join(import.meta.dir, "../src/web/assets/devhq.css"), "utf8");
    expect(css).toContain(".col{position:relative;");
    expect(css).toContain(".cards{position:relative;");
    expect(css).toMatch(/@container page \(min-width: 900px\)\{[\s\S]*?\.board\{[^}]*overflow-y:hidden/);
  });
});
