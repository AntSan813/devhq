/**
 * The full Chart through handleRequest (ui-spec 2.2, C2, C3, A7, F1): its
 * pages and addresses, and every action as a form post and a redirect back
 * to the view it came from, or JSON for the page's script; each with its
 * Undo, each refused when what its form showed is no longer so, the reason
 * beside its field and what he sent kept. A temp ledger, and a terminal
 * backend with no terminals; nothing reaches hc.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "path";
import type { Terminal } from "../src/core/agents/terminal";
import { getDb, resetDbPath, setDbPath } from "../src/core/db";
import { listDependencyEdges } from "../src/core/dependencies";
import { findDevice } from "../src/core/devices";
import { listViews } from "../src/core/ledger/views";
import { DEFAULT_VIEW } from "../src/core/views";
import { resetLogPath, setLogPath } from "../src/core/logger";
import { registerProject } from "../src/core/registry";
import { createTicket, getTicketBySlug, updateTicket, type Ticket } from "../src/core/tickets";
import { ticketDepAdd, ticketEditField, ticketStatus } from "../src/core/ticket-verbs";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { handleRequest } from "../src/server/app";
import type { GuardContext } from "../src/server/guard";
import { webContext, type WebContext } from "../src/web/context";
import { chartAddress } from "../src/web/chart";
import { regionsNow } from "../src/web/routes";
import { cleanupTmpDirs, tmpDir } from "./helpers";

const guard: GuardContext = { served: { names: new Set(["127.0.0.1"]), domain: "dev.localhost", machine: "devbox" }, requirePairing: false, findDevice };
const HOST = "127.0.0.1:18558";

const noTerminals: Terminal = {
  id: "hc",
  label: "Herdr Core",
  can: { status: true, machines: true, events: false, attach: false, manageHosts: false, daemonControl: false },
  run: async () => ({ machine: null, id: "tnew" }),
  get: async () => null,
  list: async () => [],
  read: async () => ({ text: "", complete: true }),
  kill: async () => {},
  attachArgv: (ref) => ["hc", "attach", ref.id],
  machines: async () => [],
  send: async () => "sent",
  interrupt: async () => {},
};

let web: WebContext;

beforeEach(() => {
  const dir = tmpDir();
  setDbPath(join(dir, "test.db"));
  setUserConfigPath(join(dir, "config.yaml"));
  setLogPath(join(dir, "logs"));
  web = webContext({ backends: { hc: noTerminals, tmux: { ...noTerminals, id: "tmux" } }, openTranscripts: () => null, tidy: { doctor: () => [] }, supervising: true, regions: regionsNow });
});

afterEach(() => {
  web.stop();
  resetDbPath();
  resetUserConfigPath();
  resetLogPath();
  cleanupTmpDirs();
});

function call(path: string, o: { method?: string; headers?: Record<string, string>; body?: BodyInit } = {}) {
  const req = new Request(`http://${HOST}${path}`, { method: o.method ?? "GET", headers: { host: HOST, ...o.headers }, body: o.body });
  return handleRequest(req, "::ffff:127.0.0.1", guard, () => web) as Promise<Response>;
}

const post = (path: string, fields: Record<string, string>, headers: Record<string, string> = {}) =>
  call(path, { method: "POST", headers: { origin: `http://${HOST}`, "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(fields).toString() });

/** The same post, as the page's script sends it. */
const postJson = async (path: string, fields: Record<string, string>) => (await post(path, fields, { accept: "application/json" })).json() as Promise<Record<string, any>>;

const page = async (path: string) => (await call(path)).text();

/** Where a redirect goes, as path and query. */
const located = (res: Response) => {
  const to = new URL(res.headers.get("location")!, "http://x");
  return { path: to.pathname, q: Object.fromEntries(to.searchParams), href: `${to.pathname}${to.search}` };
};

/** Three tickets in app. */
function sea(): { a: Ticket; b: Ticket; c: Ticket } {
  registerProject("app", "/repos/app");
  const a = createTicket({ project: "app", title: "Aging report importer" });
  const b = createTicket({ project: "app", title: "Worklist", status: "refined" });
  const c = createTicket({ project: "app", title: "Grocery list" });
  return { a, b, c };
}

const now = (slug: string) => getTicketBySlug(slug)!;

describe("the pages (1.3, C2)", () => {
  test("/chart/view/:id is a saved view, current in the list with its count; its region is named for it; one removed says so, as a 404", async () => {
    sea();
    const views = listViews();
    expect(views.map((v) => v.name)).toEqual(["Open work", "All work", "Ready to start", "In review", "Blocked", "Filed by agents"]);
    const html = await page(`/chart/view/${views[2].id}`);
    expect(html).toContain('<h2 id="h-chart">Ready to start</h2><span class="cnt">1 ticket</span>');
    expect(html).toContain(`<a href="/chart/view/${views[2].id}" aria-current="true"><span class="vn">Ready to start</span> <span class="n"><span class="sr">, </span>1<span class="sr"> ticket</span>`);
    expect(html).toContain(`data-region="chart.view.${views[2].id}"`);
    expect(await (await call(`/region/chart.view.${views[2].id}`)).text()).toContain(">Worklist</a>");
    const gone = await call("/chart/view/99");
    expect(gone.status).toBe(404);
    expect(await gone.text()).toContain("That view was removed. This is every ticket.");
    expect((await call("/chart/nope")).status).toBe(404);
  });

  test("C7: bare /chart opens the first view in his list, marked current, and says so in its Move fold; /chart with a query is This view; with no saved view left, /chart is the built default", async () => {
    sea();
    updateTicket(createTicket({ project: "app", title: "Shipped" }).slug, { status: "done" });
    const [first] = listViews();
    for (const method of ["GET", "HEAD"]) {
      const res = await call("/chart", { method });
      expect([method, res.status, res.headers.get("location")]).toEqual([method, 303, `/chart/view/${first.id}`]);
    }
    const html = await page(`/chart/view/${first.id}`);
    expect(html).toContain('<h2 id="h-chart">Open work</h2>');
    expect(html).toContain(`<a href="/chart/view/${first.id}" aria-current="true"><span class="vn">Open work</span>`);
    expect(html).not.toContain(">Shipped</a>");
    expect(html).toContain('<summary class="lnk">Move or remove this view</summary><p class="hint-l">The Chart opens on the first view in this list.</p>');
    // An address with a query is a view he is shaping, not saved; the built default, by its own address, every ticket.
    const shaped = await call(chartAddress(DEFAULT_VIEW));
    expect(shaped.status).toBe(200);
    const all = await shaped.text();
    expect(all).toContain('<h2 id="h-chart">This view</h2>');
    expect(all).toContain(">Shipped</a>");
    expect(all).not.toMatch(/<a href="\/chart\/view\/\d+" aria-current="true">/);
    // He moves another view first: that is the Chart now.
    const ready = listViews().find((v) => v.name === "Ready to start")!;
    await postJson(`/chart/views/${ready.id}/move`, { to: "1" });
    expect((await call("/chart")).headers.get("location")).toBe(`/chart/view/${ready.id}`);
    for (const v of listViews()) await postJson(`/chart/views/${v.id}/rm`, {});
    const bare = await call("/chart");
    expect(bare.status).toBe(200);
    const none = await bare.text();
    expect(none).toContain('<h2 id="h-chart">This view</h2>');
    expect(none).toContain(">Shipped</a>");
  });

  test("the view form's Apply goes to the view's one address, keeping where it came from; an address no view has is said", async () => {
    sea();
    // `from` as the page's own form carries it: signed, so an address made by hand can't name a view to save over.
    const from = new URL(chartAddress(DEFAULT_VIEW, 2), "http://x").searchParams.get("from")!;
    const res = await call(`/chart?apply=1&from=${from}&kind=table&group=status&sort=activity&status=done&how-status=not&cols=title&cols=slug`);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`/chart?group=status&cols=slug,title&not-status=done&from=${from}`);
    expect((await call("/chart?apply=1&from=2&group=status")).headers.get("location")).toBe("/chart?group=status");
    expect(await page("/chart?colour=red")).toContain('That address names no view: A view has no filter &quot;colour&quot;.');
  });
});

describe("editing in place: each change a form post with Undo (C3)", () => {
  test("a status set: back to the view it came from with a toast and Undo; Undo puts it back; as JSON, the same toast and Undo", async () => {
    const { a } = sea();
    const from = new URL(chartAddress(DEFAULT_VIEW, 2), "http://x").searchParams.get("from")!;
    const res = await post(`/chart/t/${a.slug}/status`, { status: "in_review", was: "inbox", back: `/chart?group=status&from=${from}&why=old` });
    const to = located(res);
    expect([res.status, to.path]).toEqual([303, "/chart"]);
    expect(to.q).toMatchObject({ group: "status", from, done: "chart" });
    expect(to.q.why).toBeUndefined();
    expect(now(a.slug).status).toBe("in_review");
    const html = await page(to.href);
    const back = `/chart?group=status&from=${from}`;
    const action = new RegExp(`<span>Moved ${a.slug} to In review.</span><form method="post" action="(/chart/undo/${to.q.event}\\?k=[\\w-]+)" data-undo><input type="hidden" name="back" value="${back.replace("?", "\\?").replace("&", "&amp;")}"><button type="submit">Undo</button></form>`).exec(html);
    expect(action).not.toBeNull();
    const undone = await post(action![1], { back });
    expect(located(undone)).toMatchObject({ path: "/chart", q: { group: "status", from, done: "undone" } });
    expect(now(a.slug).status).toBe("inbox");
    expect(await page(located(undone).href)).toContain('<div class="toast" id="toast" role="status"><span>Undone.</span></div>');
    // Undone once: the toast after it offers no second Undo.
    expect(await page(to.href)).not.toContain("/chart/undo/");
    const json = await postJson(`/chart/t/${a.slug}/status`, { status: "done", was: "inbox", back: "/chart" });
    const undo = String(json.undo);
    expect([json.ok, json.toast, undo]).toEqual([true, `Moved ${a.slug} to Done.`, expect.stringMatching(/^\/chart\/undo\/\d+\?k=[\w-]{16}$/)]);
    expect((await postJson(undo, {})).toast).toBe("Undone.");
    expect(now(a.slug).status).toBe("inbox");
  });

  test("A7: a status set on what is no longer there is refused, nothing written: the select keeps his choice, the reason beside it", async () => {
    const { a } = sea();
    ticketStatus({ ticket: a.slug, status: "blocked" }, { actor: "you", actorRef: null, now: Date.now } as never);
    const res = await post(`/chart/t/${a.slug}/status`, { status: "done", was: "inbox", back: "/chart" });
    const to = located(res);
    expect(to.q).toMatchObject({ form: `t:${a.slug}:status`, field: "status", value: "done" });
    expect(to.q.why).toContain(`${a.slug} changed since you looked: its status is "blocked" now, not "inbox". Nothing was saved.`);
    expect(now(a.slug).status).toBe("blocked");
    const html = await page(to.href);
    expect(html).toContain(`<select id="st-${a.slug}" name="status" aria-describedby="e-st-${a.slug}">`);
    expect(html).toContain('<option value="done" selected>done</option>');
    expect(html).toContain(`<p class="err" id="e-st-${a.slug}" role="alert">${a.slug} changed since you looked`);
    // Its was is what the page shows now: the next press is made on blocked.
    expect(html).toContain(`<input type="hidden" name="was" value="blocked"><input type="hidden" name="back" value="/chart?group=project"><label class="sr" for="st-${a.slug}">`);
    const json = await postJson(`/chart/t/${a.slug}/status`, { status: "done", was: "inbox" });
    expect(json).toMatchObject({ ok: false, error: { code: "TICKET_CHANGED", field: "status" } });
  });

  test("a form that doesn't say what it showed is refused, said beside its one field: the stale-edit check never goes quiet", async () => {
    const { a } = sea();
    const json = await postJson(`/chart/t/${a.slug}/status`, { status: "done" });
    expect(json).toMatchObject({ ok: false, error: { field: "status", message: expect.stringContaining("didn't say what it showed") } });
    expect(now(a.slug).status).toBe("inbox");
  });

  test("a title edited in place, and its Undo; refused when the title changed since, the fold open with what he typed", async () => {
    const { a } = sea();
    const json = await postJson(`/chart/t/${a.slug}/title`, { value: "Aging report importer, by payer", was: a.title });
    expect(json).toMatchObject({ ok: true, toast: `Renamed ${a.slug}.` });
    expect(now(a.slug).title).toBe("Aging report importer, by payer");
    await postJson(json.undo, {});
    expect(now(a.slug).title).toBe(a.title);
    updateTicket(a.slug, { title: "Renamed elsewhere" });
    const to = located(await post(`/chart/t/${a.slug}/title`, { value: "Mine", was: a.title, back: "/chart" }));
    expect(to.q).toMatchObject({ form: `t:${a.slug}:title`, field: "value", value: "Mine" });
    const html = await page(to.href);
    expect(html).toContain(`<details class="ed" data-key="ed-${a.slug}" open>`);
    expect(html).toContain(`<input id="ti-${a.slug}" name="value" value="Mine" required autocomplete="off" aria-describedby="e-ti-${a.slug}">`);
    expect(html).toContain(`its title is "Renamed elsewhere" now, not "Aging report importer"`.replace(/"/g, "&quot;"));
    expect(now(a.slug).title).toBe("Renamed elsewhere");
  });

  test("Up one and Down one (ticket.rank, with its place and its neighbour's as shown), and its Undo; refused when the neighbour moved since", async () => {
    const { a, b } = sea();
    // Sorted by his order, never moved: a then b, by when they were made.
    const json = await postJson(`/chart/t/${b.slug}/rank`, { before: a.slug, was: "none", "anchor-was": "none" });
    expect(json).toMatchObject({ ok: true, toast: `Moved ${b.slug}.` });
    const html = await page("/chart?sort=rank&project=app");
    expect(html.indexOf(`data-key="t-${b.slug}"`)).toBeLessThan(html.indexOf(`data-key="t-${a.slug}"`));
    await postJson(json.undo, {});
    const back = await page("/chart?sort=rank&project=app");
    expect(back.indexOf(`data-key="t-${a.slug}"`)).toBeLessThan(back.indexOf(`data-key="t-${b.slug}"`));
    await postJson(`/chart/t/${a.slug}/rank`, { after: b.slug, was: "none", "anchor-was": "none" });
    const stale = await postJson(`/chart/t/${b.slug}/rank`, { after: a.slug, was: "none", "anchor-was": "none" });
    expect(stale).toMatchObject({ ok: false, error: { code: "TICKET_CHANGED" } });
  });

  test("an Undo refused once a later change changed the same thing: said in the toast, nothing changed", async () => {
    const { a } = sea();
    const first = await postJson(`/chart/t/${a.slug}/status`, { status: "refined", was: "inbox" });
    await postJson(`/chart/t/${a.slug}/status`, { status: "done", was: "refined" });
    const res = await post(first.undo, { back: "/chart" });
    const to = located(res);
    expect(to.q.form).toBe("undo");
    expect(to.q.why).toContain(`${a.slug} changed since`);
    expect(now(a.slug).status).toBe("done");
    expect(await page(to.href)).toContain(`<div class="toast" id="toast" role="status"><span>${a.slug} changed since`);
  });
});

describe("+ Ticket and the add rows (ticket.new)", () => {
  test("made in the project and status the form gives, toasted with Undo, which puts it away", async () => {
    sea();
    registerProject("web", "/repos/web");
    const res = await post("/chart/tickets", { title: "Pantry import", project: "web", status: "refined", form: "add:project:web", back: "/chart?sort=rank" });
    const to = located(res);
    expect(to).toMatchObject({ path: "/chart", q: { sort: "rank", done: "chart" } });
    const html = await page(to.href);
    const said = /<span>Made ([a-z]+-\d+)\.<\/span><form method="post" action="\/chart\/undo\/\d+\?k=[\w-]+" data-undo>/.exec(html);
    expect(said).not.toBeNull();
    const made = getTicketBySlug(said![1])!;
    expect([made.title, made.project, made.status]).toEqual(["Pantry import", "web", "refined"]);
    const json = await postJson("/chart/tickets", { title: "Another", project: "app", status: "inbox" });
    expect(json.ok).toBe(true);
    await postJson(json.undo, {});
    expect(getTicketBySlug(json.result.ticket.slug)!.status).toBe("archived");
  });

  test("A7: refused, it goes back to the form it came from, what he typed kept, the reason beside the field", async () => {
    sea();
    registerProject("web", "/repos/web");
    const to = located(await post("/chart/tickets", { title: "Somewhere", project: "nope", form: "new", back: "/chart" }));
    expect(to.q).toMatchObject({ form: "new", "n-title": "Somewhere", "n-project": "nope" });
    const html = await page(to.href);
    expect(html).toContain('<details class="newt" data-key="new-ticket" open>');
    expect(html).toContain('<input id="nt-title" name="title" value="Somewhere" required autocomplete="off">');
    expect(html).toMatch(/<p class="err" id="e-nt" role="alert">[^<]*nope/);
  });
});

describe("saved views (view.save, view.rm, view.move; the exit check)", () => {
  test("Save view saves the address under his name and goes to it; listed with its count; it outlives the server; its Undo removes it", async () => {
    sea();
    const res = await post("/chart/views", { name: "Mine", query: "status=refined", form: "save", back: "/chart?status=refined" });
    const to = located(res);
    const mine = listViews().find((v) => v.name === "Mine")!;
    expect(to).toMatchObject({ path: `/chart/view/${mine.id}`, q: { done: "chart" } });
    expect(mine.filters).toEqual({ status: ["refined"] });
    // A new server on the same ledger (the dashboard restarted).
    web.stop();
    web = webContext({ backends: { hc: noTerminals, tmux: { ...noTerminals, id: "tmux" } }, openTranscripts: () => null, tidy: { doctor: () => [] }, supervising: true, regions: regionsNow });
    const html = await page(to.href);
    expect(html).toContain(`<a href="/chart/view/${mine.id}" aria-current="true"><span class="vn">Mine</span> <span class="n"><span class="sr">, </span>1<span class="sr"> ticket</span>`);
    expect(html).toContain('<h2 id="h-chart">Mine</h2>');
    expect(html).toContain("<span>Saved the view Mine.</span>");
    const undo = /action="(\/chart\/undo\/\d+\?k=[\w-]+)"/.exec(html)![1];
    await postJson(undo, {});
    expect(listViews().some((v) => v.name === "Mine")).toBe(false);
  });

  test("Save over the view it came from keeps its place; a name taken is refused beside the name field, what he typed kept", async () => {
    sea();
    const allWork = listViews()[1];
    await post("/chart/views", { name: allWork.name, view: `#${allWork.id}`, query: "group=status", back: `/chart?group=status&from=${allWork.id}` });
    expect(listViews()[1]).toMatchObject({ id: allWork.id, group: "status" });
    const to = located(await post("/chart/views", { name: "blocked", query: "status=inbox", form: "save", back: "/chart?status=inbox" }));
    expect(to.q).toMatchObject({ form: "save", field: "name", "v-name": "blocked" });
    const html = await page(to.href);
    expect(html).toContain('<input id="sv-name" name="name" value="blocked" required autocomplete="off" aria-describedby="e-sv">');
    expect(html).toContain('There is a view called &quot;Blocked&quot; already.');
  });

  test("a view moved in the list, and removed from its own page, which goes where the Chart link lands now (C7); Undo brings it back in its place", async () => {
    sea();
    const blocked = listViews().find((v) => v.name === "Blocked")!;
    const moved = await postJson(`/chart/views/${blocked.id}/move`, { to: "1" });
    expect(moved.toast).toBe("Moved the view Blocked to place 1.");
    expect(listViews()[0].name).toBe("Blocked");
    expect((await call("/chart")).headers.get("location")).toBe(`/chart/view/${blocked.id}`);
    const res = await post(`/chart/views/${blocked.id}/rm`, { back: `/chart/view/${blocked.id}` });
    const open = listViews()[0];
    expect(open.name).toBe("Open work");
    expect(located(res)).toMatchObject({ path: `/chart/view/${open.id}`, q: { done: "chart" } });
    expect(await page(located(res).href)).toContain("<span>Removed the view Blocked.</span>");
    const undo = /action="(\/chart\/undo\/\d+\?k=[\w-]+)"/.exec(await page(located(res).href))![1];
    await postJson(undo, {});
    expect(listViews()[0].name).toBe("Blocked");
  });
});

describe("live updates (1.5, C5)", () => {
  test("the hub's look at a saved view's region follows a change to its tickets, and to the view itself", async () => {
    const { b } = sea();
    const ready = listViews().find((v) => v.name === "Ready to start")!;
    const name = `chart.view.${ready.id}`;
    const before = (await regionsNow(web, new Set([name])))[name];
    expect(before).toContain(">Worklist</a>");
    updateTicket(b.slug, { title: "Worklist, by payer" });
    const after = (await regionsNow(web, new Set([name])))[name];
    expect(after).toContain(">Worklist, by payer</a>");
  });

  test("a toast's address can't offer the undo of anything but a Chart change", async () => {
    sea();
    const html = await page("/chart?done=chart&event=1");
    expect(html).not.toContain("/chart/undo/");
  });
});

describe("the S4-F review: what only the Chart may do", () => {
  const ctx = { actor: "you", actorRef: null, now: Date.now } as never;

  test("1: the Chart's Undo takes back only a change the Chart made: not a Ticket page edit, a dependency, or an address naming one", async () => {
    const { a, b } = sea();
    const requirements = (ticketEditField({ ticket: a.slug, field: "requirements", value: "Payer by payer" }, ctx).result as { edits: { event: number }[] }).edits[0].event;
    const title = (ticketEditField({ ticket: a.slug, field: "title", value: "Renamed on its page" }, ctx).result as { edits: { event: number }[] }).edits[0].event;
    const dep = (ticketDepAdd({ ticket: a.slug, on: b.slug }, ctx).result as { event: number }).event;
    for (const id of [requirements, title, dep]) {
      expect(await postJson(`/chart/undo/${id}`, {})).toMatchObject({ ok: false });
      expect(located(await post(`/chart/undo/${id}`, { back: "/chart" })).q.why).toBeDefined();
      expect(await page(`/chart?done=chart&event=${id}`)).not.toContain("/chart/undo/");
    }
    expect([now(a.slug).requirements, now(a.slug).title]).toEqual(["Payer by payer", "Renamed on its page"]);
    expect(listDependencyEdges()).toEqual([{ ticket_id: a.id, depends_on_id: b.id }]);
    // Its own change it still takes back.
    const mine = await postJson(`/chart/t/${a.slug}/status`, { status: "done", was: "inbox" });
    expect((await postJson(mine.undo, {})).ok).toBe(true);
    expect(now(a.slug).status).toBe("inbox");
  });

  test("9: an address made by hand can only filter: no toast, alert or filled-in form it names, and no Save over it chooses", async () => {
    const { a } = sea();
    const ready = listViews().find((v) => v.name === "Ready to start")!;
    for (const form of [`t:${a.slug}`, `t:${a.slug}:title`]) {
      const spoof = await page(`/chart?why=Click+Save+to+check+it&form=${form}&field=title&value=Spoofed`);
      expect(spoof).not.toContain("Click Save to check it");
      expect(spoof).not.toContain('value="Spoofed"');
      expect(spoof).not.toContain(`data-key="ed-${a.slug}" open`);
    }
    expect(await page("/chart?why=Your+session+lapsed.+Pair+again&form=undo")).not.toContain("Your session lapsed");
    expect(await page("/chart?done=undone")).not.toContain("Undone.");
    expect(await page(`/chart?status=done&from=${ready.id}`)).not.toContain("Save over");
    // His own way there still offers it: a change made on the saved view's page.
    const board = /<a href="([^"]+)">Board<\/a>/.exec(await page(`/chart/view/${ready.id}`))![1].replace(/&amp;/g, "&");
    expect(await page(board)).toContain("Save over Ready to start");
  });

  test("10: every refusal carries its field: a blank title, an unknown project, a status form missing what it showed", async () => {
    const { a } = sea();
    const blank = located(await post("/chart/tickets", { title: "   ", project: "app", form: "new", back: "/chart" }));
    expect(blank.q.field).toBe("title");
    expect(await page(blank.href)).toContain('<input id="nt-title" name="title" value="   " required autocomplete="off" aria-describedby="e-nt">');
    expect(located(await post("/chart/tickets", { title: "Somewhere", project: "nope", form: "new", back: "/chart" })).q.field).toBe("project");
    // S9: a project left unchosen (its select starts so, with two projects) is refused beside the project, nothing made.
    registerProject("web", "/repos/web");
    const count = () => (getDb().query("SELECT COUNT(*) AS n FROM tickets").get() as { n: number }).n;
    const before = count();
    const unchosen = located(await post("/chart/tickets", { title: "Somewhere", project: "", form: "new", back: "/chart" }));
    expect([unchosen.q.field, count()]).toEqual(["project", before]);
    const noWas = located(await post(`/chart/t/${a.slug}/status`, { status: "done", back: "/chart" }));
    const html = await page(noWas.href);
    expect(html).toContain(`<select id="st-${a.slug}" name="status" aria-describedby="e-st-${a.slug}">`);
    expect(html).not.toContain(`data-key="ed-${a.slug}" open`);
  });

  test("13: the Chart archives nothing without a reason: a status set to archived is refused, nothing written", async () => {
    const { a } = sea();
    expect(await postJson(`/chart/t/${a.slug}/status`, { status: "archived", was: "inbox" })).toMatchObject({ ok: false, error: { field: "status" } });
    expect(now(a.slug).status).toBe("inbox");
  });

  test("14: with scripts off, a status refused on a view showing no status column is said in the toast", async () => {
    const { a } = sea();
    ticketStatus({ ticket: a.slug, status: "blocked" }, ctx);
    const to = located(await post(`/chart/t/${a.slug}/status`, { status: "done", was: "inbox", back: "/chart?cols=slug,title" }));
    expect(await page(to.href)).toContain(`<div class="toast" id="toast" role="status"><span>${a.slug} changed since you looked`);
  });

  test("5: a refusal tells the page's script what the field holds now, so his next press is made on it, though the ticket left the view", async () => {
    const { a } = sea();
    updateTicket(a.slug, { title: "Renamed elsewhere" });
    expect((await postJson(`/chart/t/${a.slug}/title`, { value: "Mine", was: a.title })).error).toMatchObject({ field: "value", was: "Renamed elsewhere" });
    ticketStatus({ ticket: a.slug, status: "done" }, ctx);
    expect((await postJson(`/chart/t/${a.slug}/status`, { status: "refined", was: "inbox" })).error).toMatchObject({ field: "status", was: "done" });
  });
});
