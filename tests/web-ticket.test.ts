/**
 * The Ticket page behind the guard (ui-spec 2.5, T1, T2, F1, A7, N3, S4
 * rulings 7 and 8): each region present and absent, the fields edited in
 * place with undo and the stale refusal beside its field, the status
 * control, what it waits on, images uploaded with scripts off and served
 * fenced, Stop and Start coming back here, and the live hub watching its
 * regions. A temp ledger, a temp ~/.agents and a terminal backend over
 * fixed terminals; nothing reaches hc, an agent or the real home.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "fs";
import { hostname } from "os";
import { join } from "path";
import { RUN_LABEL, type Terminal, type TerminalFacts } from "../src/core/agents/terminal";
import { getDb, resetDbPath, setDbPath } from "../src/core/db";
import { findDevice } from "../src/core/devices";
import { addDependency } from "../src/core/dependencies";
import { appendEvent, type EventRow } from "../src/core/ledger/events";
import { createRun, type Run } from "../src/core/ledger/runs";
import { resetLogPath, setLogPath } from "../src/core/logger";
import { registerProject, registerWorkspace } from "../src/core/registry";
import { addTicketImage, ticketImagesDir } from "../src/core/ticket-images";
import type { Facts } from "../src/core/facts";
import type { ServiceState } from "../src/core/fleet-read";
import { sessionsOf } from "../src/core/sessions";
import { ticketPage as model } from "../src/core/ticket-page";
import { blockTask, completeTask, createTask, getTask, listTasks, resolveTask, startTask, type Task } from "../src/core/tasks";
import { createTicket, deleteTicket, getTicketBySlug, updateTicket, type Ticket } from "../src/core/tickets";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { handleRequest } from "../src/server/app";
import type { GuardContext, ServedHosts } from "../src/server/guard";
import { webContext, type WebContext } from "../src/web/context";
import { CSP, regionsNow } from "../src/web/routes";
import { directUrl } from "../src/web/parts";
import { liveTerminal, servicesSaid, taskTally, TICKET_PARTS, TICKET_RENDER, type TicketView } from "../src/web/ticket";
import type { Frame } from "../src/web/view";
import { chat, claudeTerminal, event, facts, hoursAgo, listed, minutesAgo, run as fixtureRun, review, serviceDied, ticket, workspace } from "./deck-fixtures";
import { logbook, partsText } from "../src/core/logbook";
import { peekOf } from "../src/core/peek";
import { moreRegion } from "../src/web/peek";
import { peekText } from "../src/cli/text";
import { cleanupTmpDirs, tmpDir } from "./helpers";

const SERVED: ServedHosts = { names: new Set(["localhost", "127.0.0.1"]), domain: "dev.localhost", machine: "devbox" };
const guard: GuardContext = { served: SERVED, requirePairing: false, findDevice };
const LOCAL = "::ffff:127.0.0.1";
const HOST = "127.0.0.1:18807";

/** The first bytes of each kind devhq keeps, and an SVG. */
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46]);
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

function fixedTerminal(terminals: TerminalFacts[]): Terminal {
  const addr = (r: { machine: string | null; id: string }) => (r.machine ? `${r.machine}/${r.id}` : r.id);
  return {
    id: "hc",
    label: "Herdr Core",
    can: { status: true, machines: true, events: false, attach: true, manageHosts: false, daemonControl: false },
    run: async () => ({ machine: null, id: "tnew" }),
    get: async (ref) => terminals.find((t) => addr(t.ref) === addr(ref)) ?? null,
    list: async () => terminals,
    read: async () => ({ text: "", complete: true }),
    kill: async () => {},
    attachArgv: (ref) => ["hc", "attach", addr(ref)],
    attach: async () => {
      throw new Error("attach stub");
    },
    machines: async () => [],
    send: async () => "sent",
    interrupt: async () => {},
  };
}

let web: WebContext;
let terminals: TerminalFacts[];
let home: string;
const realHome = process.env.HOME;

beforeEach(() => {
  const dir = tmpDir();
  setDbPath(join(dir, "test.db"));
  setUserConfigPath(join(dir, "config.yaml"));
  setLogPath(join(dir, "logs"));
  // ~/.agents is the login home's: a scratch one for each test.
  home = tmpDir();
  process.env.HOME = home;
  terminals = [];
  const hc = fixedTerminal(terminals);
  web = webContext({
    backends: { hc, tmux: { ...hc, id: "tmux", label: "tmux", can: { ...hc.can, attach: false }, attach: undefined } },
    openTranscripts: () => null,
    tidy: { doctor: () => [] },
    readFuel: async () => [],
    readAvailability: async () => [],
    supervising: true,
    regions: regionsNow,
  });
});

afterEach(() => {
  web.stop();
  process.env.HOME = realHome;
  resetDbPath();
  resetUserConfigPath();
  resetLogPath();
  cleanupTmpDirs();
});

function call(path: string, o: { method?: string; headers?: Record<string, string>; body?: BodyInit } = {}) {
  const req = new Request(`http://${HOST}${path}`, { method: o.method ?? "GET", headers: { host: HOST, ...o.headers }, body: o.body });
  return handleRequest(req, LOCAL, guard, () => web) as Promise<Response>;
}

const post = (path: string, fields: Record<string, string>, headers: Record<string, string> = {}) =>
  call(path, { method: "POST", headers: { origin: `http://${HOST}`, "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(fields).toString() });

/** A multipart post, as the upload form sends it with scripts off. */
function upload(path: string, file: { name: string; bytes: Uint8Array; type?: string }, headers: Record<string, string> = {}) {
  const form = new FormData();
  form.append("image", new File([new Uint8Array(file.bytes)], file.name, { type: file.type ?? "application/octet-stream" }));
  return call(path, { method: "POST", headers: { origin: `http://${HOST}`, ...headers }, body: form });
}

const page = async (slug: string, query = "") => (await call(`/t/${slug}${query}`)).text();

/** A ticket in a registered project. */
function aTicket(title = "Weekly planner: drag recipes onto days") {
  registerProject("meal-plan", "/repos/meal-plan");
  const t = createTicket({ project: "meal-plan", title, description: "The planner shows a grid." });
  return getTicketBySlug(t.slug)!;
}

/** A live claude session on the ticket, in Herdr. */
function liveRun(ticketId: number) {
  createRun({ ticket_id: ticketId, project: "meal-plan", folder: "/ws/meal-plan/planner", harness: "claude", terminal_backend: "hc", terminal_id: "t1", launch_id: "L1", trust: "ask", started_by: "you" });
  terminals.push(claudeTerminal({ id: "t1", cwd: "/ws/meal-plan/planner", status: "working", statusAt: Date.now() - 120_000, turn: 7, labels: { "devhq.launch": "L1" } }));
}

const location = (res: Response) => res.headers.get("location");

describe("/t/:slug (ui-spec 2.5)", () => {
  test("every region, in phone order, rendered on the server", async () => {
    const t = aTicket();
    const res = await call(`/t/${t.slug}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe(CSP);
    const html = await res.text();
    expect(html).toContain("<h1>Ticket</h1>");
    expect(html).toContain(`<title>Weekly planner: drag recipes onto days · devhq</title>`);
    // P1-2: the ticket's own words before Now, so a phone opens on them; the desk's two columns are the ticket's words and the rest beside them.
    const order = ["head", "tasks", "fields", "images", "now", "todo", "links", "log"].map((p) => html.indexOf(`data-region="ticket.${t.slug}.${p}"`));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html).not.toContain(`data-region="ticket.${t.slug}.memory"`);
    expect(html).not.toContain('id="t-memory"');
    const main = html.indexOf('<div class="t-main">');
    const side = html.indexOf('<div class="t-side">');
    expect([main < order[1]!, order[3]! < side, side < order[4]!]).toEqual([true, true, true]);
    // Head: compact two-column layout — identity (breadcrumb · filed date + title) on the left, controls (status + verbs) on the right.
    expect(html).toContain(`<div class="t-head-id">\n    <div class="t-head-meta">\n      <nav class="crumbs" aria-label="Breadcrumb"><a href="/chart">Chart</a> › <a href="/chart?project=meal-plan">meal-plan</a> › <span class="typed">${t.slug}</span></nav>\n      <span class="t-sep" aria-hidden="true">·</span>\n      <p class="t-filed">filed by you,`);
    expect(html).not.toContain(`<p class="voy"><span class="typed">${t.slug}</span>`);
    expect(html).toContain('<div class="t-head-ctl">');
    expect(html).toContain('<option value="inbox" selected>To do</option>');
    expect(html).toContain(`<input type="hidden" name="was" value="inbox">`);
    // No agent: Start an agent, saying what it starts (W27); Done; no Stop.
    // P1-1: Start an agent and Done side by side in one row, what it starts beneath the row, not between them.
    expect(html).toMatch(
      new RegExp(`<div class="acts"><form method="post" action="/start/${t.slug}"><input type="hidden" name="back" value="ticket"><button type="submit" class="btn">Start an agent</button></form><form method="post" action="/t/${t.slug}/status">.*?>Done</button></form></div><p class="dest">claude on [^<]+ · asks before it acts</p>`),
    );
    expect(html).not.toContain("Stop the agent");
    expect(html).toContain("No agent is on it.");
    // Populated fields (Title & Overview) show immediately; empty optional spec fields collapse into native <details> pills (F1).
    expect(html).toContain("The planner shows a grid.");
    expect(html).toContain('<details class="t-add-field" data-key="add-requirements"><summary><span aria-hidden="true">+</span> Requirements</summary>');
    expect(html).toContain('<details class="t-add-field" data-key="add-story"><summary><span aria-hidden="true">+</span> Story</summary>');
    expect(html).toContain('<details class="t-add-field" data-key="add-technical_details"><summary><span aria-hidden="true">+</span> Technical details</summary>');
    expect(html).not.toContain('<details class="t-add-field" data-key="add-overview"');
    // A ticket made outside the verb table (v1's way) has no events yet.
    expect(html).toContain("Nothing logged yet.");
    expect(html).toContain("Images</h3><p>None yet.");
  });

  test("a ticket that isn't there is a 404 that says so", async () => {
    const res = await call("/t/nope-1");
    expect(res.status).toBe(404);
    expect(await res.text()).toContain("There is no ticket called nope-1.");
  });

  test("/t/:slug/look is gone with Look (acme-223): no page answers there", async () => {
    const t = aTicket();
    expect((await call(`/t/${t.slug}/look`)).status).toBe(404);
  });

  test("with a live run: Now names it, the head has where to answer it (W21) and Stop, and no Start", async () => {
    const t = aTicket();
    liveRun(t.id);
    const html = await page(t.slug);
    expect(html).toContain(`claude on ${hostname()} · turn 7 · `);
    expect(html).toContain(">sailing</span>");
    expect(html).toContain(`<a class="lnk" href="/run/${t.slug}">Peek</a>`);
    // No Remote Control link, but Herdr: Open its terminal, to Peek's pane, the head's one solid button (TK4).
    expect(html).toContain(`<a class="btn" href="/run/${t.slug}#screen">Open its terminal</a>`);
    expect(html).toContain(`action="/stop/${t.slug}" data-confirm="Press again to stop"><input type="hidden" name="back" value="ticket">`);
    expect(html).not.toContain("Start an agent");
  });

  test("a status that offers no start (C6): blocked, done, archived", async () => {
    const t = aTicket();
    updateTicket(t.slug, { status: "done" });
    const html = await page(t.slug);
    expect(html).not.toContain("Start an agent");
    expect(html).not.toContain(">Done</button>");
    expect(html).toContain('<option value="done" selected>Done</option>');
  });

  test("empty optional spec fields stay collapsed in native <details> pills until populated or refused (F1)", async () => {
    registerProject("meal-plan", "/repos/meal-plan");
    const t = createTicket({ project: "meal-plan", title: "Minimal ticket", description: "" });

    // Only Title is immediately shown; all four optional spec fields fold into closed <details class="t-add-field"> pills.
    const initial = await page(t.slug);
    expect(initial).toContain('<h4 class="label">Title</h4>');
    expect(initial).not.toContain('<h4 class="label">Overview</h4>');
    expect(initial).not.toContain('<h4 class="label">Requirements</h4>');
    expect(initial).toContain('<details class="t-add-field" data-key="add-overview">');
    expect(initial).toContain('<details class="t-add-field" data-key="add-requirements">');
    expect(initial).toContain('<details class="t-add-field" data-key="add-story">');
    expect(initial).toContain('<details class="t-add-field" data-key="add-technical_details">');
    expect(initial).not.toContain('<details class="t-add-field" data-key="add-overview" open>');

    // Posting via the collapsed form works with scripts off and promotes Overview to immediately visible!
    const saved = await post(`/t/${t.slug}/edit`, { field: "overview", value: "Now populated.", was: "" });
    expect(saved.status).toBe(303);
    const afterSave = await page(t.slug);
    expect(afterSave).toContain('<h4 class="label">Overview</h4>');
    expect(afterSave).toContain("Now populated.");
    expect(afterSave).not.toContain('data-key="add-overview"');
    expect(afterSave).toContain('data-key="add-requirements"');

    // A refusal on an empty field (server cleared it to "" while browser held old `was`) auto-opens it with user's text!
    updateTicket(t.slug, { description: "" });
    const refusedEmpty = await post(`/t/${t.slug}/edit`, {
      field: "overview",
      value: "My unsaved overview draft",
      was: "Now populated.",
    });
    expect(refusedEmpty.status).toBe(409);
    const refusedHtml = await refusedEmpty.text();
    expect(refusedHtml).toContain('<h4 class="label">Overview</h4>');
    expect(refusedHtml).toContain('<details class="edit" data-key="edit-overview" open>');
    expect(refusedHtml).toContain("My unsaved overview draft");
    expect(refusedHtml).toContain('<p class="err" id="f-overview-err" role="alert">');
  });

  test("P1-3: an add form's help sits beneath its row, so Add lines up with the control, not the help", () => {
    const f = facts({ tickets: [ticket({ id: 1 })] });
    const html = TICKET_RENDER.images(view(f)).text;
    expect(html).toMatch(/<input type="file" id="t-image"[^>]*><\/div>\s*<button type="submit" class="btn ghost sm">Add<\/button>\s*<p class="field-help" id="t-image-help">/);
  });
});

/** A task as the store hydrates one, for the regions' pure renders: his plain task unless `o` says otherwise. */
function aTask(o: Partial<Task> & { id: string }, now: number): Task {
  return {
    ticketSlug: "acme-1",
    title: o.id,
    source: "human",
    kind: "task",
    status: "todo",
    blockedReason: null,
    position: 0,
    sessionId: null,
    pageUrl: null,
    pageKey: null,
    pageTitle: "",
    selector: null,
    targetText: null,
    anchor: null,
    deliveryState: "sent",
    queuedPrompt: null,
    queuedBriefPaths: [],
    createdAt: now - 1_000,
    updatedAt: now - 1_000,
    resolvedAt: null,
    messages: [],
    ...o,
  };
}

const ANCHOR = (selector: string | null, tag: string | null, rect = { x: 0, y: 0, width: 10, height: 10 }) => ({
  selector,
  tag,
  textSnippet: null,
  docX: 0,
  docY: 0,
  rect,
  viewport: { width: 1280, height: 800, dpr: 1 },
});

/** The li of the task `id` in a rendered region. */
function cardOf(html: string, id: string): string {
  const at = html.indexOf(`<span class="typed t-tk-id">${id}</span>`);
  if (at < 0) throw new Error(`no card for ${id}`);
  const start = html.lastIndexOf('<li class="t-tk"', at);
  return html.slice(start, html.indexOf("\n  </li>", at));
}

describe("the Task Board (acme-226; docs/VISION.md §2)", () => {
  test("always drawn, above the ticket's fields, with the add form: none yet, no agent plan", async () => {
    const t = aTicket();
    const html = await page(t.slug);
    const tasks = html.indexOf(`data-region="ticket.${t.slug}.tasks"`);
    expect(tasks).toBeGreaterThan(html.indexOf('<div class="t-main">'));
    expect(tasks).toBeLessThan(html.indexOf(`data-region="ticket.${t.slug}.fields"`));
    expect(html).toContain('<section class="sec" id="t-tasks" aria-labelledby="h-t-tasks">');
    expect(html).toContain('<div class="sec-h"><h3 id="h-t-tasks">Tasks</h3></div>');
    expect(html).toContain("None yet. Add one here, or pin one on the running app in Chrome.");
    expect(html).toMatch(new RegExp(`<form method="post" action="/t/${t.slug}/tasks" class="t-add t-tk-add">\\s*<div class="field"><label for="t-task">Add a task</label><input type="text" id="t-task" name="title" maxlength="140" required autocomplete="off" value=""></div>\\s*<button type="submit" class="btn ghost sm">Add</button>`));
    expect(html).not.toContain("Agent plan");
    expect(html).not.toContain("t-tk-tally");
  });

  test("a Chrome pin is his task: its status, Pin, page, target and conversation; the region is served alone; the ticket done puts it in Ready", async () => {
    const t = aTicket("Polish Canvas v2");
    terminals.push(claudeTerminal({ id: "t1", cwd: "/ws/meal-plan/planner", status: "idle" }));
    const pin = {
      id: "pin-1",
      index: 1,
      kind: "element" as const,
      url: "http://127.0.0.1:8558/chart",
      title: "Chart",
      viewport: { width: 1280, height: 800, dpr: 2 },
      note: "Tighten status pill margin",
      regionRect: { x: 100, y: 120, width: 80, height: 24 },
      createdAt: Date.now(),
      elements: [
        {
          selector: "section.chart > span.status",
          tag: "span",
          id: null,
          classes: ["status"],
          role: null,
          ariaLabel: null,
          text: "In progress",
          outerHtml: '<span class="status">In progress</span>',
          rect: { x: 100, y: 120, width: 80, height: 24 },
          computedStyles: {},
        },
      ],
    };
    const sent = await web.chrome.dispatchFeedback({
      id: "batch-t2",
      sessionKey: "hc:t1",
      tabId: 1,
      url: "http://127.0.0.1:8558/chart",
      title: "Chart",
      viewport: { width: 1280, height: 800, dpr: 2 },
      message: "Tighten status pill margin",
      ticketSlug: t.slug,
      pins: [pin],
    });
    expect(sent.status).toBe("sent");
    const tid = sent.threadIds![0]!;
    await web.chrome.mcpReplyThread(tid, "Adjusted margin to 4px.", { hcTerminalId: "t1" });

    const html = await page(t.slug);
    const card = cardOf(html, tid);
    expect(html).toContain('<span class="t-tk-tally" data-complete="false">1 open</span>');
    expect(card).toContain('<span class="t-tk-st" data-status="doing">Doing</span><span class="t-tk-kind">Pin</span><p class="t-tk-title">Tighten status pill margin</p>');
    expect(card).toContain('<a class="t-tk-open" href="http://127.0.0.1:8558/chart" target="_blank" rel="noopener noreferrer">Open page ↗</a>');
    expect(card).toContain('<span class="typed t-tk-path">/chart</span><span class="typed t-tk-target">section.chart &gt; span.status</span>');
    expect(card).toContain('<span class="t-tk-conv-n">2 messages</span><span class="t-tk-conv-last">Agent · claude · t1: Adjusted margin to 4px.</span>');
    // Doing: Done, and no Start; the reply goes to this task.
    expect(card).toContain(`<form method="post" action="/t/${t.slug}/tasks/${tid}/status"><input type="hidden" name="action" value="done"><button type="submit" class="btn ghost flat">Done<span class="sr">: Tighten status pill margin</span></button></form>`);
    expect(card).not.toContain('value="start"');
    expect(card).toContain(`<form method="post" action="/t/${t.slug}/tasks/${tid}/reply" class="t-add t-tk-reply">`);

    const region = await call(`/region/ticket.${t.slug}.tasks`);
    expect(region.status).toBe(200);
    const regionHtml = await region.text();
    expect(regionHtml.startsWith(`<div class="contents" data-region="ticket.${t.slug}.tasks">`)).toBe(true);
    expect(regionHtml).toContain("Adjusted margin to 4px.");

    // The ticket done promotes its pin to the agent's "ready": he resolves it from here.
    expect((await post(`/t/${t.slug}/status`, { status: "done", was: t.status })).status).toBe(303);
    const ready = cardOf(await page(t.slug), tid);
    expect(ready).toContain('<span class="t-tk-st" data-status="review">Ready</span>');
    expect(ready).toContain('<input type="hidden" name="action" value="resolve"><button type="submit" class="btn ghost flat">Resolve');
    expect(await page(t.slug)).toContain('<span class="t-tk-tally" data-complete="false">1 ready</span>');
  });

  test("his tasks come first, then the add form, then the agent's plan, folded, whatever order they were made in", async () => {
    const t = aTicket();
    const step1 = createTask({ ticketSlug: t.slug, title: "Read planner.ts", source: "agent" });
    const step2 = createTask({ ticketSlug: t.slug, title: "Write the drag test", source: "agent" });
    const mine = createTask({ ticketSlug: t.slug, title: "Rename the planner tab", body: "It says Planner 2." });
    completeTask(step1.id, { actor: "agent" });
    startTask(step2.id);

    const html = await page(t.slug);
    const at = (s: string) => html.indexOf(s);
    expect(at("Your pins and tasks")).toBeGreaterThan(0);
    expect([at("Your pins and tasks") < at("Rename the planner tab"), at("Rename the planner tab") < at('id="t-task"'), at('id="t-task"') < at("Agent plan")]).toEqual([true, true, true]);
    // A step under way opens the plan; its tally counts the agent's steps, not his.
    expect(html).toContain('<details class="fold t-plan" data-key="t-plan" open><summary><b>Agent plan</b> <span>· 1/2 done</span></summary><ol class="todo">');
    expect(html).toContain('<li class="is-done" data-status="done"><span aria-hidden="true">✓</span><div class="t-pl-step">Read planner.ts<span class="sr">, done</span></div></li>');
    expect(html).toContain('<li class="is-current" data-status="doing"><span aria-hidden="true">▸</span><div class="t-pl-step">Write the drag test<span class="sr">, in progress</span></div></li>');
    // The agent's steps aren't his cards: no moves or reply on them.
    expect(html).not.toContain(`/tasks/${step2.id}/`);
    expect(html).toContain('<span class="t-tk-tally" data-complete="false">1 open</span>');
    // His task made from the command line: no badge, no page, its first message in its conversation, Start and Done.
    const card = cardOf(html, mine.id);
    expect(card).toContain('<span class="t-tk-st" data-status="todo">To do</span><p class="t-tk-title">Rename the planner tab</p>');
    expect(card).not.toContain("t-tk-kind");
    expect(card).not.toContain("Open page");
    expect(card).toContain('<span class="t-tk-conv-n">1 message</span><span class="t-tk-conv-last">You: It says Planner 2.</span>');
    expect(card).toContain('value="start"><button type="submit" class="btn ghost flat">Start');
    expect(card).toContain('value="done"><button type="submit" class="btn ghost flat">Done');

    // The plan all done: folded shut.
    completeTask(step2.id, { actor: "agent" });
    expect(await page(t.slug)).toContain('<details class="fold t-plan" data-key="t-plan"><summary><b>Agent plan</b> <span>· 2/2 done</span></summary>');
  });

  test("a blocked step opens the plan and says why; a blocked task of his says it, with Unblock, and the tally counts it", async () => {
    const t = aTicket();
    const step = createTask({ ticketSlug: t.slug, title: "Run the e2e suite", source: "agent" });
    blockTask(step.id, "Playwright isn't installed");
    const mine = createTask({ ticketSlug: t.slug, title: "Pick the empty-state copy" });
    blockTask(mine.id, "Waiting on the copy");
    const html = await page(t.slug);
    expect(html).toContain('<details class="fold t-plan" data-key="t-plan" open>');
    expect(html).toContain('<li class="is-blocked" data-status="todo"><span aria-hidden="true">!</span><div class="t-pl-step">Run the e2e suite<span class="sr">, blocked</span><p class="t-tk-why">Blocked: Playwright isn&#39;t installed</p></div></li>');
    const card = cardOf(html, mine.id);
    expect(card).toContain('data-blocked="1"');
    expect(card).toContain('<span class="t-tk-st" data-status="todo">To do</span><span class="t-tk-st" data-status="blocked">Blocked</span>');
    expect(card).toContain('<p class="t-tk-why">Blocked: Waiting on the copy</p>');
    expect(card).toContain('value="unblock"><button type="submit" class="btn ghost flat">Unblock');
    expect(html).toContain('<span class="t-tk-tally" data-complete="false">1 open · 1 blocked</span>');
  });

  test("his done tasks fold beneath the open ones, each with Reopen and no reply; all done, the tally says so", async () => {
    const t = aTicket();
    const a = createTask({ ticketSlug: t.slug, title: "First" });
    const b = createTask({ ticketSlug: t.slug, title: "Second" });
    resolveTask(a.id);
    let html = await page(t.slug);
    expect(html).toContain('<details class="fold t-tk-done" data-key="t-tk-done"><summary>1 completed</summary><ul class="t-tasks">');
    expect(html.indexOf(`>${b.id}<`)).toBeLessThan(html.indexOf("1 completed"));
    const done = cardOf(html, a.id);
    expect(done).toContain('value="reopen"><button type="submit" class="btn ghost flat">Reopen');
    expect(done).not.toContain("t-tk-reply");
    resolveTask(b.id);
    html = await page(t.slug);
    expect(html).toContain('<span class="t-tk-tally" data-complete="true">2/2 done</span>');
    expect(html).toContain("2 completed");
  });

  test("the tally: open, ready and blocked while any is; every count only of his", () => {
    const f = facts({ tickets: [ticket({ id: 1 })] });
    const tally = (tasks: Task[]) => taskTally(tasks.filter((x) => x.source === "human"))?.said ?? null;
    const of = (id: string, o: Partial<Task>) => aTask({ id, ...o }, f.now);
    expect(tally([])).toBeNull();
    expect(tally([of("a", { status: "todo" }), of("b", { status: "doing" }), of("c", { status: "review", kind: "element" })])).toBe("2 open · 1 ready");
    expect(tally([of("a", { status: "done" }), of("b", { status: "done" }), of("c", { status: "doing", source: "agent" })])).toBe("2/2 done");
    expect(tally([of("a", { status: "todo", blockedReason: "why" }), of("b", { status: "done", blockedReason: "stale" })])).toBe("1 open · 1 blocked");
  });

  test("Open page is only an http or https address: a javascript: one draws none", () => {
    const f = facts({ tickets: [ticket({ id: 1 })] });
    const v = view(f, {
      tasks: [
        aTask({ id: "tsk-aaa001", kind: "element", title: "Check button", pageUrl: "javascript:alert(1)", pageKey: "javascript:alert(1)", selector: "button.x", anchor: ANCHOR("button.x", "button") }, f.now),
        aTask({ id: "tsk-aaa002", kind: "element", title: "Great heading", status: "review", pageUrl: "https://app.dev.localhost/dashboard", pageKey: "https://app.dev.localhost/dashboard", selector: "h1", anchor: ANCHOR("h1", "h1") }, f.now),
      ],
    });
    const html = TICKET_RENDER.tasks(v).text;
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain('<a class="t-tk-open" href="https://app.dev.localhost/dashboard" target="_blank" rel="noopener noreferrer">Open page ↗</a>');
    expect(html).toContain('<span class="t-tk-tally" data-complete="false">1 open · 1 ready</span>');
  });

  test("markdown (acme-203): messages render it, escaped; the folded line reads it plain", () => {
    const f = facts({ tickets: [ticket({ id: 1 })] });
    const msg = (id: string, author: "user" | "agent", body: string, at: number) => ({ id, taskId: "tsk-md0001", author, body, authorLabel: null, createdAt: at });
    const v = view(f, {
      tasks: [
        aTask(
          {
            id: "tsk-md0001",
            kind: "note",
            title: "Make the pill tighter",
            messages: [
              msg("tmsg-00000001", "user", "Make the **pill** tighter", f.now - 2_000),
              msg("tmsg-00000002", "agent", "## Done\n\nChanged `chart.ts`:\n\n```css\n.pill { margin: 4px }\n```\n\n[x](javascript:alert(1)) <img src=x onerror=alert(1)>", f.now - 1_000),
            ],
          },
          f.now,
        ),
      ],
    });
    const html = TICKET_RENDER.tasks(v).text;
    expect(html).toContain('<span class="t-tk-conv-last">Agent: Done Changed chart.ts: .pill { margin: 4px } [x](javascript:alert(1)) &lt;img src=x onerror=alert(1)&gt;</span>');
    expect(html).toContain('<div class="t-tk-body md-body"><p>Make the <strong>pill</strong> tighter</p></div>');
    expect(html).toContain(
      '<div class="t-tk-body md-body"><p class="md-h md-h2">Done</p><p>Changed <code>chart.ts</code>:</p><pre class="md-code"><code>.pill { margin: 4px }</code></pre><p>[x](javascript:alert(1)) &lt;img src=x onerror=alert(1)&gt;</p></div>',
    );
    expect(html).not.toContain("<img");
  });

  test("a note is badged Note, with no page or target; who said each message, with its label", () => {
    const f = facts({ tickets: [ticket({ id: 1 })] });
    const v = view(f, {
      tasks: [
        aTask(
          {
            id: "tsk-pin001",
            kind: "element",
            status: "review",
            title: "Tighten header gap",
            pageUrl: "http://192.168.0.10:8558/chart",
            pageKey: "http://192.168.0.10:8558/chart",
            selector: "section.chart > header",
            anchor: { ...ANCHOR("section.chart > header", "header", { x: 0, y: 0, width: 200, height: 40 }), reactComponents: ["ChartHeader"] },
            messages: [
              { id: "tmsg-00000001", taskId: "tsk-pin001", author: "user", body: "Tighten header gap", authorLabel: null, createdAt: f.now - 2_000 },
              { id: "tmsg-00000002", taskId: "tsk-pin001", author: "user", body: "Go with option A", authorLabel: "via terminal", createdAt: f.now - 1_500 },
              { id: "tmsg-00000003", taskId: "tsk-pin001", author: "agent", body: "Shipped option A!", authorLabel: "devhq orchestrator", createdAt: f.now - 1_000 },
            ],
          },
          f.now,
        ),
        aTask(
          {
            id: "tsk-note01",
            kind: "note",
            status: "doing",
            title: "Sync terminal replies onto Canvas threads",
            messages: [{ id: "tmsg-00000004", taskId: "tsk-note01", author: "user", body: "Sync terminal replies onto Canvas threads", authorLabel: "via terminal", createdAt: f.now - 1_200 }],
          },
          f.now,
        ),
        aTask({ id: "tsk-reg001", kind: "region", title: "This corner", anchor: ANCHOR(null, null, { x: 4, y: 4, width: 120.4, height: 80.6 }) }, f.now),
      ],
    });
    const html = TICKET_RENDER.tasks(v).text;
    expect(html).toContain("You · via terminal");
    expect(html).toContain("Agent · devhq orchestrator");
    expect(cardOf(html, "tsk-pin001")).toContain('<span class="typed t-tk-target">&lt;ChartHeader&gt; section.chart &gt; header</span>');
    expect(cardOf(html, "tsk-reg001")).toContain('<span class="typed t-tk-target">Region (120×81)</span>');
    const note = cardOf(html, "tsk-note01");
    expect(note).toContain('<span class="t-tk-kind">Note</span>');
    expect(note).not.toContain("Open page ↗");
    expect(note).not.toContain("t-tk-target");
    expect(note).not.toContain("t-tk-path");
  });
});

describe("the Task Board's posts: add, move, reply (acme-226)", () => {
  test("Add: his task, last of his, through task.add; back at the board with the toast; JSON when the script asks", async () => {
    const t = aTicket();
    const res = await post(`/t/${t.slug}/tasks`, { title: "  Tighten the header  " });
    expect(res.status).toBe(303);
    expect(location(res)).toBe(`/t/${t.slug}?done=task-added&name=Tighten+the+header#t-tasks`);
    const [added] = listTasks({ ticketSlug: t.slug });
    expect([added!.title, added!.source, added!.kind, added!.status]).toEqual(["Tighten the header", "human", "task", "todo"]);
    expect(await (await call(location(res)!)).text()).toContain('<div class="toast" id="toast" role="status"><span>Added the task “Tighten the header”.</span></div>');

    const json = await post(`/t/${t.slug}/tasks`, { title: "Second" }, { accept: "application/json" });
    expect(json.status).toBe(200);
    const body = (await json.json()) as { ok: boolean; toast: string; result: { task: Task } };
    expect([body.ok, body.toast, body.result.task.title, body.result.task.position]).toEqual([true, "Added the task “Second”.", "Second", 1]);
  });

  test("Add refused: a blank title is the page again, the board held, the refusal beside the form", async () => {
    const t = aTicket();
    const res = await post(`/t/${t.slug}/tasks`, { title: "   " });
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain(`<div class="contents" data-region="ticket.${t.slug}.tasks" data-held>`);
    expect(html).toContain('<p class="err" id="t-task-err" role="alert">A task needs a title.</p>');
    expect(html).toContain('aria-describedby="t-task-err" autofocus>');
    expect(html).toContain('<span>Not saved — check the task.</span>');
    expect(listTasks({ ticketSlug: t.slug, includeDone: true })).toEqual([]);
  });

  test("Move: start, done, reopen, block with why, unblock, resolve from Ready; each back at the board saying what it did", async () => {
    const t = aTicket();
    const task = createTask({ ticketSlug: t.slug, title: "Rename the tab" });
    const move = (action: string, more: Record<string, string> = {}) => post(`/t/${t.slug}/tasks/${task.id}/status`, { action, ...more });
    const state = () => {
      const x = getTask(task.id)!;
      return [x.status, x.blockedReason];
    };
    let res = await move("start");
    expect([res.status, location(res)]).toEqual([303, `/t/${t.slug}?done=task-moved&name=start#t-tasks`]);
    expect(state()).toEqual(["doing", null]);
    expect(await (await call(location(res)!)).text()).toContain("<span>Started the task.</span>");
    await move("block", { reason: "Waiting on copy" });
    expect(state()).toEqual(["doing", "Waiting on copy"]);
    await move("unblock");
    expect(state()).toEqual(["doing", null]);
    res = await move("done");
    expect(state()).toEqual(["done", null]);
    expect(await (await call(location(res)!)).text()).toContain("<span>Marked the task done.</span>");
    await move("reopen");
    expect(state()).toEqual(["todo", null]);

    // A pin the agent finished waits in Ready; Resolve closes it.
    const pin = createTask({ ticketSlug: t.slug, title: "The pill", kind: "element" });
    completeTask(pin.id, { actor: "agent" });
    expect(getTask(pin.id)!.status).toBe("review");
    expect((await post(`/t/${t.slug}/tasks/${pin.id}/status`, { action: "resolve" })).status).toBe(303);
    expect(getTask(pin.id)!.status).toBe("done");
  });

  test("Move refused: an action it doesn't know, a block with no why, another ticket's task or none; nothing changes", async () => {
    const t = aTicket();
    const other = createTicket({ project: "meal-plan", title: "Another" });
    const theirs = createTask({ ticketSlug: other.slug, title: "Theirs" });
    const task = createTask({ ticketSlug: t.slug, title: "Mine" });

    const bad = await post(`/t/${t.slug}/tasks/${task.id}/status`, { action: "delete" });
    expect(bad.status).toBe(400);
    const badHtml = await bad.text();
    expect(badHtml).toContain('<p class="err t-tk-err" role="alert">A task moves by start, done, resolve, reopen, unblock, block, not &quot;delete&quot;.</p>');

    const why = await post(`/t/${t.slug}/tasks/${task.id}/status`, { action: "block", reason: " " }, { accept: "application/json" });
    expect(why.status).toBe(400);
    expect(((await why.json()) as { error: { message: string } }).error.message).toBe("Say why the task is blocked.");

    const cross = await post(`/t/${t.slug}/tasks/${theirs.id}/status`, { action: "done" });
    expect(cross.status).toBe(404);
    expect(await cross.text()).toContain(`${t.slug} has no task &quot;${theirs.id}&quot;, so nothing was changed.`);
    expect((await post(`/t/${t.slug}/tasks/tsk-ffffff/status`, { action: "done" })).status).toBe(404);
    expect([getTask(task.id)!.status, getTask(theirs.id)!.status]).toEqual(["todo", "todo"]);
  });

  test("Reply: a message of his in its conversation, its status kept; a blank one comes back open, holding nothing lost; another ticket's is refused", async () => {
    const t = aTicket();
    const task = createTask({ ticketSlug: t.slug, title: "The header" });
    startTask(task.id);
    const res = await post(`/t/${t.slug}/tasks/${task.id}/reply`, { message: "Make it **bolder**" });
    expect([res.status, location(res)]).toEqual([303, `/t/${t.slug}?done=task-replied#t-tasks`]);
    const after = getTask(task.id)!;
    expect([after.status, after.messages.map((m) => [m.author, m.body])]).toEqual(["doing", [["user", "Make it **bolder**"]]]);
    const card = cardOf(await page(t.slug), task.id);
    expect(card).toContain('<div class="t-tk-body md-body"><p>Make it <strong>bolder</strong></p></div>');

    const blank = await post(`/t/${t.slug}/tasks/${task.id}/reply`, { message: "  " });
    expect(blank.status).toBe(400);
    const html = await blank.text();
    expect(html).toContain(`<details class="t-tk-conv" data-key="tk-conv-${task.id}" open>`);
    expect(html).toContain(`<p class="err" id="tk-reply-${task.id}-err" role="alert">A task message cannot be empty.</p>`);

    const other = createTicket({ project: "meal-plan", title: "Another" });
    const theirs = createTask({ ticketSlug: other.slug, title: "Theirs" });
    expect((await post(`/t/${t.slug}/tasks/${theirs.id}/reply`, { message: "hi" })).status).toBe(404);
    expect(getTask(theirs.id)!.messages).toEqual([]);
  });

  test("an unpaired device reads the board and posts nothing on it", async () => {
    const f = facts({ tickets: [ticket({ id: 1 })] });
    const html = TICKET_RENDER.tasks(view(f, { frame: { canChange: false }, tasks: [aTask({ id: "tsk-ro0001", title: "Read only" }, f.now)] })).text;
    expect(html).toContain("Read only");
    expect(html).not.toContain("<form");
    expect(html).not.toContain("t-tk-acts");
  });
});

describe("the workspace on the Ticket page: direct addresses, Open workspace in Chrome, Start and Stop services (acme-226)", () => {
  const WS = "uid-/ws/meal-plan/1";
  const svc = (name: string, o: Partial<ServiceState> = {}): ServiceState => ({
    workspace: WS,
    name,
    url: `https://${name}.acme-1-planner.dev.localhost`,
    port: 30_000,
    preview: null,
    running: true,
    addressable: true,
    ...o,
  });
  const MIXED = [
    svc("db", { addressable: false, url: null, port: 30010 }),
    svc("ui", { port: 30011 }),
    svc("api", { port: 30012 }),
    svc("worker", { running: false, addressable: false, url: null, port: 30013 }),
  ];
  const slugs = { [WS]: "acme-1-planner" };

  test("directUrl: the host the page was asked by (IPv4, loopback, localhost, a name, bracketed IPv6), at the service's port; null for anything else", () => {
    expect(directUrl("192.168.0.10:8558", 30001)).toBe("http://192.168.0.10:30001");
    expect(directUrl("192.168.0.10", 30001)).toBe("http://192.168.0.10:30001");
    expect(directUrl("127.0.0.1:8558", 30001)).toBe("http://127.0.0.1:30001");
    expect(directUrl("localhost:8558", 30001)).toBe("http://localhost:30001");
    expect(directUrl("devbox:8558", 30001)).toBe("http://devbox:30001");
    expect(directUrl("[fe80::1]:8558", 30001)).toBe("http://[fe80::1]:30001");
    expect(directUrl("[::1]", 30002)).toBe("http://[::1]:30002");
    expect(directUrl(null, 30001)).toBeNull();
    expect(directUrl("", 30001)).toBeNull();
    expect(directUrl("::1", 30001)).toBeNull();
    expect(directUrl("192.168.0.10:8558", 0)).toBeNull();
    expect(directUrl("192.168.0.10:8558", 65_536)).toBeNull();
    expect(directUrl("192.168.0.10:8558", 3.5)).toBeNull();
    expect(directUrl("evil.example/path", 30001)).toBeNull();
    expect(directUrl("user@devbox", 30001)).toBeNull();
  });

  test("on a LAN host: Open workspace in Chrome to the first running addressable service, carrying what the extension binds; every running service at its direct address; a stopped one said; Start and Stop both offered", () => {
    const v = view(busy(), { services: MIXED, slugs, requestHost: "192.168.0.10:8558" });
    const now = TICKET_RENDER.now(v).text;
    const session = v.page.peek.session!.key;
    expect(session).toBeTruthy();
    expect(now).toContain(
      `<a class="btn sm t-open-ws" href="http://192.168.0.10:30011" target="_blank" rel="noopener" data-open-workspace-tab data-workspace-url="http://192.168.0.10:30011" data-workspace-slug="acme-1-planner" data-ticket-slug="acme-1" data-session-id="${session}">Open workspace in Chrome ↗</a>`,
    );
    expect(now.match(/data-open-workspace-tab/g)).toHaveLength(1);
    expect(now).toContain('<li><span>db</span> <span class="typed">:30010</span></li>');
    expect(now).toContain('<li><span>ui</span> <a class="typed" href="http://192.168.0.10:30011" target="_blank" rel="noopener noreferrer">http://192.168.0.10:30011</a></li>');
    expect(now).toContain('<li><span>api</span> <a class="typed" href="http://192.168.0.10:30012" target="_blank" rel="noopener noreferrer">http://192.168.0.10:30012</a></li>');
    expect(now).toContain('<li class="stopped"><span>worker</span> <span class="dest">stopped</span></li>');
    // Caddy's address is the fallback, not shown beside a direct one.
    expect(now).not.toContain("dev.localhost");
    expect(now).toContain('<form method="post" action="/t/acme-1/services/start"><button type="submit" class="btn ghost sm">Start services</button></form>');
    expect(now).toContain('<form method="post" action="/t/acme-1/services/stop"><button type="submit" class="btn ghost flat">Stop services</button></form>');
    // The moves sit atop Now, before its facts.
    expect(now.indexOf('class="t-ws"')).toBeLessThan(now.indexOf('<dl class="facts">'));
  });

  test("loopback and IPv6 hosts link there; with no host (the live hub's look) Caddy's address stands in", () => {
    const loop = TICKET_RENDER.now(view(busy(), { services: MIXED, slugs, requestHost: "127.0.0.1:8558" })).text;
    expect(loop).toContain('data-workspace-url="http://127.0.0.1:30011"');
    expect(loop).toContain('href="http://127.0.0.1:30012"');
    const v6 = TICKET_RENDER.now(view(busy(), { services: MIXED, slugs, requestHost: "[fe80::1]:8558" })).text;
    expect(v6).toContain('data-workspace-url="http://[fe80::1]:30011"');
    const hub = TICKET_RENDER.now(view(busy(), { services: MIXED, slugs })).text;
    expect(hub).toContain('data-workspace-url="https://ui.acme-1-planner.dev.localhost"');
    // An addressable service with no port devhq knows: Caddy's address alone.
    const noPort = TICKET_RENDER.now(view(busy(), { services: [svc("ui", { port: null })], slugs, requestHost: "192.168.0.10:8558" })).text;
    expect(noPort).toContain('data-workspace-url="https://ui.acme-1-planner.dev.localhost"');
  });

  test("none running: Start services, and no Open or Stop; all running: Stop alone; a slug-less workspace sends an empty slug", () => {
    const off = TICKET_RENDER.now(view(busy(), { services: MIXED.map((s) => ({ ...s, running: false })), slugs, requestHost: "192.168.0.10:8558" })).text;
    expect(off).toContain(">Start services</button>");
    expect(off).not.toContain("Stop services");
    expect(off).not.toContain("data-open-workspace-tab");
    expect(off).toContain('<li class="stopped"><span>ui</span> <span class="dest">stopped</span></li>');
    const on = TICKET_RENDER.now(view(busy(), { services: MIXED.map((s) => ({ ...s, running: true })), requestHost: "192.168.0.10:8558" })).text;
    expect(on).toContain(">Stop services</button>");
    expect(on).not.toContain("Start services");
    expect(on).toContain('data-workspace-slug=""');
  });

  test("only addressable services open in Chrome: none running, no button, though Stop is offered", () => {
    const now = TICKET_RENDER.now(view(busy(), { services: [svc("db", { addressable: false, url: null, port: 30010 })], slugs, requestHost: "192.168.0.10:8558" })).text;
    expect(now).not.toContain("data-open-workspace-tab");
    expect(now).toContain(">Stop services</button>");
  });

  test("an unpaired device may open the workspace (that changes nothing) but neither start nor stop it", () => {
    const now = TICKET_RENDER.now(view(busy(), { services: MIXED, slugs, requestHost: "192.168.0.10:8558", frame: { canChange: false } })).text;
    expect(now).toContain("data-open-workspace-tab");
    expect(now).not.toContain("<form");
  });

  test("a workspace on another machine: its services aren't read, so nothing to open, start or stop", () => {
    const base = busy();
    const f: Facts = { ...base, workspaces: base.workspaces.map((w) => (w.ticket_id === 1 ? { ...w, machine: "mbp" } : w)) };
    const now = TICKET_RENDER.now(view(f, { services: MIXED, slugs, requestHost: "192.168.0.10:8558" })).text;
    expect(now).not.toContain('class="t-ws"');
    expect(now).toMatch(/On another machine: devhq can(&#39;|')t see them from here\./);
  });

  test("servicesSaid: what started, ran already or failed; what stopped; the error it failed with", () => {
    expect(servicesSaid("start", { ok: true, started: [{ name: "ui" }, { name: "api" }], alreadyRunning: [{ name: "db" }], failed: [] })).toBe("Started ui, api. db was already running.");
    expect(servicesSaid("start", { ok: true, started: [], alreadyRunning: [{ name: "ui" }, { name: "db" }], failed: [] })).toBe("ui, db were already running.");
    expect(servicesSaid("start", { ok: false, started: [], alreadyRunning: [], failed: [{ name: "api", reason: "pre_start failed" }] })).toBe("api didn't start: pre_start failed.");
    expect(servicesSaid("start", { ok: true, started: [], alreadyRunning: [], failed: [] })).toBe("Nothing to start.");
    expect(servicesSaid("stop", { ok: true, stopped: ["ui", "db"], failed: [] })).toBe("Stopped ui, db.");
    expect(servicesSaid("stop", { ok: true, stopped: [], failed: [] })).toBe("Nothing was running.");
    expect(servicesSaid("stop", { ok: false, stopped: [], failed: [{ name: "db", reason: "still running after SIGKILL" }] })).toBe("db didn't stop: still running after SIGKILL.");
    expect(servicesSaid("start", { ok: false, error: { code: "MEMORY_LOW", message: "Free memory is low." } })).toBe("Free memory is low.");
  });

  /** A ticket with a workspace on this machine, its folder there. */
  function withWorkspace() {
    const t = aTicket();
    registerWorkspace("meal-plan", "/repos/meal-plan", { dir: tmpDir(), branch: "acme-1-planner", index: 0, created_at: new Date().toISOString(), ticket_id: t.id });
    return t;
  }

  test("Start services runs devhq svc start on the ticket's workspace and comes back to Now saying what it did", async () => {
    const t = withWorkspace();
    const calls: unknown[] = [];
    web.services = async (verb, ws) => (calls.push([verb, ws]), { ok: true, started: [{ name: "ui" }], alreadyRunning: [{ name: "db" }], failed: [] });
    const res = await post(`/t/${t.slug}/services/start`, {});
    expect(res.status).toBe(303);
    expect(location(res)).toBe(`/t/${t.slug}?done=services&name=Started+ui.+db+was+already+running.#t-now`);
    expect(calls).toEqual([["start", { branch: "acme-1-planner", project: "meal-plan" }]]);
    expect(await (await call(location(res)!)).text()).toContain('<div class="toast" id="toast" role="status"><span>Started ui. db was already running.</span></div>');
  });

  test("Stop services: a failure is said, not hidden; JSON when the script asks", async () => {
    const t = withWorkspace();
    web.services = async () => ({ ok: false, stopped: ["ui"], failed: [{ name: "db", reason: "still running after SIGKILL" }] });
    const res = await post(`/t/${t.slug}/services/stop`, {});
    expect(res.status).toBe(303);
    expect(new URL(location(res)!, "http://x").searchParams.get("name")).toBe("Stopped ui. db didn't stop: still running after SIGKILL.");
    const json = await post(`/t/${t.slug}/services/stop`, {}, { accept: "application/json" });
    expect(json.status).toBe(200);
    expect(((await json.json()) as { ok: boolean; toast: string }).toast).toBe("Stopped ui. db didn't stop: still running after SIGKILL.");
  });

  test("a runner that throws is said in the toast; a ticket with no workspace is refused and nothing runs", async () => {
    const t = withWorkspace();
    web.services = async () => {
      throw new Error("spawn ENOENT");
    };
    const res = await post(`/t/${t.slug}/services/start`, {});
    expect(new URL(location(res)!, "http://x").searchParams.get("name")).toBe("devhq svc start couldn't run: spawn ENOENT");

    const bare = aTicket("No workspace");
    let ran = false;
    web.services = async () => ((ran = true), { ok: true });
    const refused = await post(`/t/${bare.slug}/services/start`, {});
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain(`<span>${bare.slug} has no workspace, so there are no services to start.</span>`);
    expect(ran).toBe(false);
  });
});

describe("the live terminal on the Ticket page (acme-226)", () => {
  test("with a live run in Herdr: Peek's pane, set to connect by itself, beneath the head and in no region, with xterm and the pane's script loaded", async () => {
    const t = aTicket();
    liveRun(t.id);
    const html = await page(t.slug);
    const section = /<section class="screen t-term"[^>]*>/.exec(html)?.[0];
    expect(section).toBe(
      `<section class="screen t-term" id="t-term" data-hold="/run/${t.slug}/terminal" data-term="t1" data-auto-connect="1" data-term-live="0" aria-labelledby="h-t-term">`,
    );
    expect(html).toContain(`<h3 id="h-t-term">Live terminal · <span class="typed">t1</span></h3><span class="t-term-state" data-term-state>Not connected</span><a class="end" href="/run/${t.slug}#screen">Pop out to Peek</a><button type="button" class="btn ghost sm" data-term-toggle hidden>Reconnect</button>`);
    expect(html).toContain('<p class="none foot" data-foot data-scripted="Connecting to watch it live.">');
    // Outside every region a live update replaces: after the head's, before the columns.
    const at = html.indexOf('id="t-term"');
    expect(at).toBeGreaterThan(html.indexOf(`data-region="ticket.${t.slug}.head"`));
    expect(at).toBeLessThan(html.indexOf('<div class="t-main">'));
    expect(section).not.toContain("data-region");
    // Peek's own files: xterm.js, its fit addon and its stylesheet, the pane's script, and their licence.
    for (const asset of ["vendor/xterm.css", "vendor/xterm.js", "vendor/addon-fit.js", "peek-terminal.js", "vendor/xterm-LICENSE.txt"]) expect(html).toContain(`/assets/${asset}?v=`);
    // The live hub's regions never carry it, so no swap drops its socket.
    const regions = await regionsNow(web, new Set(TICKET_PARTS.map((p) => `ticket.${t.slug}.${p}`)));
    expect(Object.values(regions).some((r) => r.includes("t-term"))).toBe(false);
  });

  test("no live session: no terminal, and none of xterm's files", async () => {
    const t = aTicket();
    const html = await page(t.slug);
    expect(html).not.toContain("t-term");
    expect(html).not.toContain("xterm");
    expect(html).not.toContain("peek-terminal.js");
  });

  test("a device that can't change anything can't attach (T10), so it gets no terminal; nor does a session devhq can't attach to", () => {
    expect(liveTerminal(view(busy()))).not.toBeNull();
    expect(liveTerminal(view(busy(), { frame: { canChange: false } }))).toBeNull();
    const base = busy();
    const tmux: Facts = { ...base, runs: base.runs.map((r) => ({ ...r, terminal_backend: "tmux" as const })) };
    expect(liveTerminal(view(tmux))).toBeNull();
  });
});

describe("edits in place (T1), with undo (W12) and the stale refusal (A7)", () => {
  test("a field saved: redirect, the toast with Undo, and Undo puts it back", async () => {
    const t = aTicket("Old title");
    const res = await post(`/t/${t.slug}/edit`, { field: "title", value: "New title", was: "Old title" });
    expect(res.status).toBe(303);
    const to = location(res)!;
    // Back at the section it was made in (P0-2), not the page's top.
    expect(to).toMatch(new RegExp(`^/t/${t.slug}\\?done=edited&name=title&event=\\d+#t-fields$`));
    expect(getTicketBySlug(t.slug)!.title).toBe("New title");
    const event = Number(new URL(to, "http://x").searchParams.get("event"));
    const html = await (await call(to)).text();
    expect(html).toContain(`<span>Saved its title.</span><form method="post" action="/t/${t.slug}/undo/${event}"><button type="submit">Undo</button></form>`);
    expect(html).toContain("changed its title from &quot;Old title&quot; to &quot;New title&quot;.");
    const undone = await post(`/t/${t.slug}/undo/${event}`, {});
    expect(location(undone)).toBe(`/t/${t.slug}?done=undone`);
    expect(getTicketBySlug(t.slug)!.title).toBe("Old title");
    expect(await page(t.slug, "?done=undone")).toContain("<span>Undone.</span>");
  });

  test("a long field, edited from what the page showed", async () => {
    const t = aTicket();
    const res = await post(`/t/${t.slug}/edit`, { field: "requirements", value: "Drag from the list.\r\nWorks at 390 px.", was: "" });
    expect(res.status).toBe(303);
    expect(getTicketBySlug(t.slug)!.requirements).toBe("Drag from the list.\nWorks at 390 px.");
  });

  test("stale: refused, nothing saved, the refusal beside its field, what he typed still in it", async () => {
    const t = aTicket("Mine");
    updateTicket(t.slug, { title: "Theirs" });
    const res = await post(`/t/${t.slug}/edit`, { field: "title", value: "My better title", was: "Mine" });
    expect(res.status).toBe(409);
    expect(getTicketBySlug(t.slug)!.title).toBe("Theirs");
    const html = await res.text();
    expect(html).toContain('<details class="edit" data-key="edit-title" open>');
    // P0-2: the refused field takes the focus as the page loads, and the toast says it wasn't saved, though the field is a screen away.
    expect(html).toContain('value="My better title" required aria-describedby="f-title-err" autofocus>');
    expect(html.match(/<(input|select|textarea)[^>]* autofocus/g)).toHaveLength(1);
    expect(html).toContain('<div class="toast" id="toast" role="status"><span>Not saved — check its title.</span></div>');
    expect(html).toContain(`<p class="err" id="f-title-err" role="alert">${t.slug} changed since you looked: its title is &quot;Theirs&quot; now, not &quot;Mine&quot;. Nothing was saved.`);
    // What he saves next is made on what is there now, which the page shows.
    expect(html).toContain('<input type="hidden" name="field" value="title"><input type="hidden" name="was" value="Theirs">');
  });

  test("stale long text: his text kept in its box, the refusal beside it", async () => {
    const t = aTicket();
    updateTicket(t.slug, { story: "Someone else's story." });
    const res = await post(`/t/${t.slug}/edit`, { field: "story", value: "On Sunday I plan the week.", was: "" });
    expect(res.status).toBe(409);
    const html = await res.text();
    expect(html).toMatch(/<textarea id="f-story" name="value" rows="\d+" aria-describedby="f-story-err" autofocus>\nOn Sunday I plan the week\.<\/textarea>/);
    expect(html).toContain(`${t.slug}&#39;s story changed since you opened it. Nothing was saved.`);
    expect(getTicketBySlug(t.slug)!.story).toBe("Someone else's story.");
  });

  test("an empty title is refused beside the title", async () => {
    const t = aTicket("Kept");
    const res = await post(`/t/${t.slug}/edit`, { field: "title", value: "  ", was: "Kept" });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('<p class="err" id="f-title-err" role="alert">A ticket needs a title.');
  });

  test("an undo of a change changed again since is refused, and the toast says why", async () => {
    const t = aTicket("One");
    const first = location(await post(`/t/${t.slug}/edit`, { field: "title", value: "Two", was: "One" }))!;
    await post(`/t/${t.slug}/edit`, { field: "title", value: "Three", was: "Two" });
    const event = new URL(first, "http://x").searchParams.get("event");
    const res = await post(`/t/${t.slug}/undo/${event}`, {});
    expect(res.status).toBe(409);
    expect(await res.text()).toMatch(/<div class="toast" id="toast" role="status"><span>[^<]*changed since: #\d+ changed it again after #\d+/);
    expect(getTicketBySlug(t.slug)!.title).toBe("Three");
  });

  test("the same value again changes nothing and says so, with no Undo", async () => {
    const t = aTicket("Same");
    const res = await post(`/t/${t.slug}/edit`, { field: "title", value: "Same", was: "Same" });
    expect(location(res)).toBe(`/t/${t.slug}?done=unchanged#t-fields`);
    expect(await page(t.slug, "?done=unchanged")).toContain('<div class="toast" id="toast" role="status"><span>Nothing changed.</span></div>');
  });

  test("a field the page doesn't edit is refused by the verb's own list", async () => {
    const t = aTicket();
    const res = await post(`/t/${t.slug}/edit`, { field: "status", value: "done", was: "inbox" });
    expect(res.status).toBe(400);
    expect(getTicketBySlug(t.slug)!.status).toBe("inbox");
  });
});

describe("the status control (T2)", () => {
  test("a move, with Undo; Done is the same control's", async () => {
    const t = aTicket();
    const res = await post(`/t/${t.slug}/status`, { status: "in_review", was: "inbox" });
    expect(location(res)).toMatch(new RegExp(`^/t/${t.slug}\\?done=moved&name=in_review&event=\\d+$`));
    expect(getTicketBySlug(t.slug)!.status).toBe("in_review");
    const html = await (await call(location(res)!)).text();
    expect(html).toContain("<span>Moved it to In review.</span>");
    expect(html).toContain("moved it from To do to In review.");
    await post(`/t/${t.slug}/status`, { status: "done", was: "in_review" });
    expect(getTicketBySlug(t.slug)!.status).toBe("done");
  });

  test("a move made on a status that changed since is refused beside the control", async () => {
    const t = aTicket();
    updateTicket(t.slug, { status: "in_progress" });
    const res = await post(`/t/${t.slug}/status`, { status: "done", was: "inbox" });
    expect(res.status).toBe(409);
    const html = await res.text();
    expect(html).toContain('<p class="err" id="t-status-err" role="alert">');
    expect(html).toContain("its status is &quot;in_progress&quot; now, not &quot;inbox&quot;");
    expect(getTicketBySlug(t.slug)!.status).toBe("in_progress");
  });

  test("Archived puts it away with why (#37), and a move out of it is made on the reason he saw", async () => {
    const t = aTicket();
    const res = await post(`/t/${t.slug}/status`, { status: "archived", was: "inbox", reason: "Folded into the grocery list" });
    expect(location(res)).toMatch(/done=archived&event=\d+$/);
    expect(getTicketBySlug(t.slug)!.archived_reason).toBe("Folded into the grocery list");
    const html = await page(t.slug);
    expect(html).toContain('<input type="hidden" name="reason-was" value="Folded into the grocery list">');
    expect(html).toContain("archived it: &quot;Folded into the grocery list&quot;.");
    const back = await post(`/t/${t.slug}/status`, { status: "refined", was: "archived", "reason-was": "Folded into the grocery list" });
    expect(back.status).toBe(303);
    expect(getTicketBySlug(t.slug)!.status).toBe("refined");
  });
});

describe("waits on, holds up (region 5)", () => {
  test("added and taken off, each with Undo; each other ticket a link", async () => {
    const t = aTicket();
    const other = createTicket({ project: "meal-plan", title: "Grocery list from the plan" });
    const res = await post(`/t/${t.slug}/deps`, { on: other.slug });
    expect(location(res)).toMatch(new RegExp(`done=waits&name=${other.slug}&event=\\d+#t-links$`));
    let html = await page(t.slug);
    expect(html).toContain(`<li><a href="/t/${other.slug}">Grocery list from the plan</a>`);
    expect(html).toContain(`made it wait on <a href="/t/${other.slug}">Grocery list from the plan</a>.`);
    // From the other side: it holds this one up.
    expect(await page(other.slug)).toContain(`<a href="/t/${t.slug}">Weekly planner: drag recipes onto days</a>`);
    const rm = await post(`/t/${t.slug}/deps/rm`, { on: other.slug });
    expect(location(rm)).toMatch(/done=unwaits/);
    html = await page(t.slug);
    expect(html).toContain("Waits on</h4><p class=\"dest\">Nothing.</p>");
  });

  test("one that would close a loop, or names no ticket, is refused beside the field, his choice kept", async () => {
    const t = aTicket();
    const middle = createTicket({ project: "meal-plan", title: "Middle" });
    const far = createTicket({ project: "meal-plan", title: "Far" });
    // far waits on middle, which waits on this one: far is offered (it holds this up only through middle), and refused.
    addDependency(middle.id, t.id);
    addDependency(far.id, middle.id);
    const loop = await post(`/t/${t.slug}/deps`, { on: far.slug });
    expect(loop.status).toBe(409);
    const html = await loop.text();
    expect(html).toContain('<select id="t-on" name="on" required aria-describedby="t-on-err" autofocus>');
    expect(html).toContain("<span>Not saved — check what it waits on.</span>");
    expect(html).toContain(`<option value="${far.slug}" selected>${far.slug} · Far</option>`);
    expect(html).toContain('<p class="err" id="t-on-err" role="alert">');
    const none = await post(`/t/${t.slug}/deps`, { on: "nope-9" });
    expect(none.status).toBe(404);
    expect(await none.text()).toContain('id="t-on-err"');
  });

  test("the r9b review's 4: refused when no other open ticket is left to offer, the refusal is still said where he asked", async () => {
    const t = aTicket();
    const other = createTicket({ project: "meal-plan", title: "Grocery list from the plan" });
    // Since his page drew it: the other ticket was made to wait on this one, so none is left to offer here.
    addDependency(other.id, t.id);
    const refused = await post(`/t/${t.slug}/deps`, { on: other.slug });
    expect(refused.status).toBe(409);
    const html = await refused.text();
    expect(html).toContain("No other open ticket to make it wait on.");
    expect(html).toMatch(/<p class="err" id="t-on-err" role="alert">[^<]+<\/p>/);
  });

  test("S7: Make it wait on is a select of open tickets with a placeholder, this ticket's project first, newest first in each; not itself, nor linked, nor done", async () => {
    const t = aTicket();
    registerProject("groceries", "/repos/groceries");
    const a = createTicket({ project: "groceries", title: "List by aisle" });
    const b = createTicket({ project: "meal-plan", title: "Older one" });
    const waited = createTicket({ project: "meal-plan", title: "Waited on" });
    const holder = createTicket({ project: "meal-plan", title: "Holds" });
    const done = createTicket({ project: "meal-plan", title: "Done one" });
    const newer = createTicket({ project: "meal-plan", title: "Newer one" });
    updateTicket(done.slug, { status: "done" });
    addDependency(t.id, waited.id);
    addDependency(holder.id, t.id);
    const html = await page(t.slug);
    const select = html.slice(html.indexOf('<select id="t-on"'), html.indexOf("</select>", html.indexOf('<select id="t-on"')));
    expect(select).toContain('<option value="" disabled selected>Wait on a ticket…</option>');
    expect(select).toContain(`<optgroup label="groceries"><option value="${a.slug}">${a.slug} · List by aisle</option></optgroup>`);
    // This ticket's own project comes first; remaining projects alphabetically; newest first in each.
    expect(select.indexOf('label="meal-plan"')).toBeLessThan(select.indexOf('label="groceries"'));
    expect(select.indexOf(`<option value="${newer.slug}">`)).toBeGreaterThan(select.indexOf('label="meal-plan"'));
    expect(select.indexOf(`<option value="${newer.slug}">`)).toBeLessThan(select.indexOf(`<option value="${b.slug}">`));
    for (const not of [t, waited, holder, done]) expect(select).not.toContain(`value="${not.slug}"`);
    expect(html).not.toContain("Another ticket's slug.");
  });
});

describe("images (region 7; rulings 7 and 8)", () => {
  test("uploaded with scripts off: kept, a thumbnail, served fenced", async () => {
    const t = aTicket();
    const res = await upload(`/t/${t.slug}/images`, { name: "drag on phone.png", bytes: PNG, type: "image/png" });
    expect(res.status).toBe(303);
    expect(location(res)).toBe(`/t/${t.slug}?done=image&name=drag-on-phone.png#t-images`);
    expect(readdirSync(ticketImagesDir(t.id))).toEqual(["drag-on-phone.png"]);
    const html = await page(t.slug, "?done=image&name=drag-on-phone.png");
    expect(html).toContain(`<img src="/t/${t.slug}/images/drag-on-phone.png" alt="drag-on-phone.png" loading="lazy">`);
    expect(html).toContain("<span>Added drag-on-phone.png.</span>");
    const img = await call(`/t/${t.slug}/images/drag-on-phone.png`);
    expect(img.status).toBe(200);
    expect(img.headers.get("content-type")).toBe("image/png");
    expect(img.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(img.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await img.arrayBuffer())).toEqual(PNG);
  });

  test("refused by type: an SVG, a name that lies about its bytes, nothing chosen; each said beside the upload", async () => {
    const t = aTicket();
    const svg = await upload(`/t/${t.slug}/images`, { name: "x.svg", bytes: SVG });
    expect(svg.status).toBe(400);
    expect(await svg.text()).toContain('<p class="err" id="t-image-err" role="alert">x.svg is an SVG, which devhq refuses');
    const lie = await upload(`/t/${t.slug}/images`, { name: "photo.png", bytes: JPEG });
    expect(lie.status).toBe(400);
    expect(await lie.text()).toContain("photo.png isn&#39;t a PNG: its bytes are a JPEG&#39;s. Name it photo.jpg.");
    const form = new FormData();
    const none = await call(`/t/${t.slug}/images`, { method: "POST", headers: { origin: `http://${HOST}` }, body: form });
    expect(await none.text()).toContain("Choose an image to add.");
    expect(existsSync(ticketImagesDir(t.id))).toBe(false);
  });

  test("refused by size: one past 10 MB, whether its request says so first or not", async () => {
    const t = aTicket();
    const big = new Uint8Array(10 * 1024 * 1024 + 1);
    big.set(PNG);
    const res = await upload(`/t/${t.slug}/images`, { name: "big.png", bytes: big });
    expect([400, 413]).toContain(res.status);
    expect(await res.text()).toContain("10 MB");
    const said = await call(`/t/${t.slug}/images`, { method: "POST", headers: { origin: `http://${HOST}`, "content-length": String(20 * 1024 * 1024), "content-type": "multipart/form-data; boundary=x" }, body: "--x--" });
    expect(said.status).toBe(413);
    expect(existsSync(ticketImagesDir(t.id))).toBe(false);
  });

  test("the route's confinement: only its own folder's images, by a plain name, never through a link, never SVG", async () => {
    const t = aTicket();
    const other = createTicket({ project: "meal-plan", title: "Other" });
    addTicketImage(t, { name: "mine.png", bytes: PNG });
    addTicketImage(getTicketBySlug(other.slug)!, { name: "theirs.png", bytes: PNG });
    const outside = join(tmpDir(), "secret.png");
    writeFileSync(outside, PNG);
    symlinkSync(outside, join(ticketImagesDir(t.id), "link.png"));
    writeFileSync(join(ticketImagesDir(t.id), "x.svg"), SVG);
    const status = async (p: string) => (await call(p)).status;
    expect(await status(`/t/${t.slug}/images/mine.png`)).toBe(200);
    expect(await status(`/t/${t.slug}/images/theirs.png`)).toBe(404);
    expect(await status(`/t/${t.slug}/images/link.png`)).toBe(403);
    expect(await status(`/t/${t.slug}/images/x.svg`)).toBe(403);
    expect(await status(`/t/${t.slug}/images/..%2F..%2Ftest.db`)).toBe(403);
    expect(await status(`/t/${t.slug}/images/.hidden.png`)).toBe(403);
    expect(await status(`/t/${t.slug}/images/none.png`)).toBe(404);
    const refused = await call(`/t/${t.slug}/images/link.png`);
    expect(refused.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
  });

  test("taking one off asks twice (N3): the first press arms it, the second takes it off", async () => {
    const t = aTicket();
    addTicketImage(t, { name: "shot.png", bytes: PNG });
    const first = await post(`/t/${t.slug}/images/rm`, { name: "shot.png", token: "" });
    expect(first.status).toBe(303);
    const armed = location(first)!;
    expect(armed).toMatch(new RegExp(`^/t/${t.slug}\\?armed=shot.png&token=[^#]+#t-images$`));
    expect(readdirSync(ticketImagesDir(t.id))).toEqual(["shot.png"]);
    const html = await (await call(armed)).text();
    expect(html).toContain('data-confirm="Press again to remove" data-armed="1"');
    expect(html).toContain(' aria-describedby="img-shot-png">Press again to remove</button>');
    const token = new URL(armed, "http://x").searchParams.get("token")!;
    const second = await post(`/t/${t.slug}/images/rm`, { name: "shot.png", token });
    expect(location(second)).toBe(`/t/${t.slug}?done=image-removed&name=shot.png#t-images`);
    expect(existsSync(join(ticketImagesDir(t.id), "shot.png"))).toBe(false);
    // The script's first press is answered with the token alone, and nothing is done.
    addTicketImage(t, { name: "again.png", bytes: PNG });
    const json = await (await post(`/t/${t.slug}/images/rm`, { name: "again.png", token: "" }, { accept: "application/json" })).json();
    expect(json).toMatchObject({ ok: true, ms: 10_000 });
    expect(typeof json.confirm).toBe("string");
    expect(existsSync(join(ticketImagesDir(t.id), "again.png"))).toBe(true);
  });
});

describe("the review of the Ticket page (review G)", () => {
  /** The region `id` as the refused page drew it: its opening tag. */
  const regionTag = (html: string, id: string) => /<[a-z]+ [^>]*>/.exec(html.slice(html.lastIndexOf("<", html.indexOf(`id="${id}"`))))![0];

  test("G1: a refused edit, move, edge or image holds its region, so a live update after it never takes his text or the refusal", async () => {
    const t = aTicket("Mine");
    updateTicket(t.slug, { title: "Theirs" });
    expect(regionTag(await (await post(`/t/${t.slug}/edit`, { field: "title", value: "My better title", was: "Mine" })).text(), "t-fields")).toContain(" data-held");
    expect(regionTag(await (await post(`/t/${t.slug}/status`, { status: "done", was: "in_review" })).text(), "t-head")).toContain(" data-held");
    expect(regionTag(await (await post(`/t/${t.slug}/deps`, { on: "nope-99" })).text(), "t-links")).toContain(" data-held");
    expect(regionTag(await (await upload(`/t/${t.slug}/images`, { name: "x.svg", bytes: SVG })).text(), "t-images")).toContain(" data-held");
    // Not refused: no region is held.
    expect(await page(t.slug)).not.toContain("data-held");
  });

  test("G2: the images folder that is a link, or a name in it that is one (to a hidden file too), is never followed", async () => {
    const t = aTicket();
    const other = getTicketBySlug(createTicket({ project: "meal-plan", title: "Other" }).slug)!;
    addTicketImage(other, { name: "theirs.png", bytes: PNG });
    // Ticket t's folder is a link to the other ticket's.
    mkdirSync(join(ticketImagesDir(t.id), ".."), { recursive: true });
    symlinkSync(ticketImagesDir(other.id), ticketImagesDir(t.id));
    expect((await call(`/t/${t.slug}/images/theirs.png`)).status).not.toBe(200);

    const u = getTicketBySlug(createTicket({ project: "meal-plan", title: "Third" }).slug)!;
    addTicketImage(u, { name: "shown.png", bytes: PNG });
    writeFileSync(join(ticketImagesDir(u.id), ".private.png"), PNG);
    symlinkSync(join(ticketImagesDir(u.id), ".private.png"), join(ticketImagesDir(u.id), "pic.png"));
    symlinkSync(join(ticketImagesDir(u.id), "shown.png"), join(ticketImagesDir(u.id), "alias.png"));
    expect((await call(`/t/${u.slug}/images/shown.png`)).status).toBe(200);
    expect((await call(`/t/${u.slug}/images/pic.png`)).status).toBe(403);
    expect((await call(`/t/${u.slug}/images/alias.png`)).status).toBe(403);
  });

  test("G4: Undo on a ticket's page takes back only that ticket's events; another's is refused, and its page offers no Undo for one", async () => {
    const a = aTicket("Alpha");
    const b = getTicketBySlug(createTicket({ project: "meal-plan", title: "Beta" }).slug)!;
    const theirs = new URL(location(await post(`/t/${b.slug}/edit`, { field: "title", value: "Beta two", was: "Beta" }))!, "http://x").searchParams.get("event")!;
    const res = await post(`/t/${a.slug}/undo/${theirs}`, {});
    expect(res.status).toBe(409);
    expect(await res.text()).toContain(`isn&#39;t one of ${a.slug}&#39;s changes`);
    expect(getTicketBySlug(b.slug)!.title).toBe("Beta two");
    expect(await page(a.slug, `?done=edited&name=title&event=${theirs}`)).not.toContain(`/undo/${theirs}`);
  });

  test("G5: an archived ticket's reason is changed from the status control, with Undo; one changed since is refused beside it", async () => {
    const t = aTicket();
    await post(`/t/${t.slug}/status`, { status: "archived", was: "inbox", reason: "old" });
    const res = await post(`/t/${t.slug}/status`, { status: "archived", was: "archived", "reason-was": "old", reason: "duplicate of meal-plan-9" });
    expect(location(res)).toMatch(new RegExp(`^/t/${t.slug}\\?done=edited&name=archived_reason&event=\\d+$`));
    expect(getTicketBySlug(t.slug)!.archived_reason).toBe("duplicate of meal-plan-9");
    expect(await (await call(location(res)!)).text()).toContain("<span>Saved its archived reason.</span>");
    const stale = await post(`/t/${t.slug}/status`, { status: "archived", was: "archived", "reason-was": "old", reason: "mine" });
    expect(stale.status).toBe(409);
    expect(await stale.text()).toContain('<p class="err" id="t-status-err" role="alert">');
    expect(getTicketBySlug(t.slug)!.archived_reason).toBe("duplicate of meal-plan-9");
  });

  test("G6: a log line links a pull request only at GitHub's address", async () => {
    const t = aTicket();
    appendEvent({ kind: "pr.opened", actor: "daemon", ticket_id: t.id, project: "meal-plan", data: { number: 7, url: "https://evil.example/phish" } });
    appendEvent({ kind: "pr.opened", actor: "daemon", ticket_id: t.id, project: "meal-plan", data: { number: 8, url: "https://github.com/acme/meal-plan/pull/8" } });
    const html = await page(t.slug);
    expect(html).not.toContain("evil.example");
    expect(html).toContain('<a href="https://github.com/acme/meal-plan/pull/8" target="_blank" rel="noopener noreferrer">PR 8</a>');
  });

  test("G7: a long field that begins with a new line keeps it in its box, so saving it untouched changes nothing", async () => {
    const t = aTicket();
    updateTicket(t.slug, { story: "\nOn Sunday I plan." });
    // The parser drops one new line straight after <textarea>: the page writes one more.
    expect(await page(t.slug)).toMatch(/<textarea id="f-story" name="value" rows="\d+">\n\nOn Sunday I plan\.<\/textarea>/);
    updateTicket(t.slug, { story: "Theirs" });
    const refused = await (await post(`/t/${t.slug}/edit`, { field: "story", value: "\nMine", was: "\nOn Sunday I plan." })).text();
    expect(refused).toMatch(/<textarea id="f-story" name="value" rows="\d+" aria-describedby="f-story-err" autofocus>\n\nMine<\/textarea>/);
  });

  test("G8: a toast never reads a name from the address off an object's prototype", async () => {
    const t = aTicket();
    const html = await page(t.slug, "?done=edited&name=toString");
    expect(html).not.toContain("function");
    expect(html).toContain("<span>Saved its toString.</span>");
  });

  test("G9: a ticket deleted while its refusal is drawn is the page's 404 that says so, never the server's bare error", async () => {
    const t = aTicket("Mine");
    updateTicket(t.slug, { title: "Theirs" });
    // It goes as the refused page reads Herdr.
    const list = web.verbs.backends.hc.list;
    web.verbs.backends.hc.list = async () => {
      deleteTicket(t.slug);
      return list();
    };
    const res = await post(`/t/${t.slug}/edit`, { field: "title", value: "My better title", was: "Mine" });
    expect(res.status).toBe(404);
    expect(await res.text()).toContain(`There is no ticket called ${t.slug}.`);
  });
});

describe("Stop and Start come back to the ticket", () => {
  test("Stop's first press without the script: this page, armed", async () => {
    const t = aTicket();
    liveRun(t.id);
    const first = await post(`/stop/${t.slug}`, { back: "ticket", run: "1", token: "" });
    const to = location(first)!;
    expect(to).toMatch(new RegExp(`^/t/${t.slug}\\?stop=`));
    const html = await (await call(to)).text();
    expect(html).toContain('data-confirm="Press again to stop" data-armed="1"');
    expect(html).toContain('<button type="submit" class="btn sm">Press again to stop</button>');
  });

  test("a refused start comes back here, saying why in the toast", async () => {
    const t = aTicket();
    const res = await post(`/start/${t.slug}`, { back: "ticket" });
    const to = location(res)!;
    expect(to.startsWith(`/t/${t.slug}?why=`)).toBe(true);
    expect(await (await call(to)).text()).toMatch(/<div class="toast" id="toast" role="status"><span>[^<]+<\/span><\/div>/);
  });
});

describe("live regions (1.5)", () => {
  test("/region/ticket.<slug>.<part> is one region as the page drew it; the hub renders the watched ones", async () => {
    const t = aTicket();
    const res = await call(`/region/ticket.${t.slug}.fields`);
    expect(res.status).toBe(200);
    const region = await res.text();
    expect(region.startsWith(`<section class="sec" id="t-fields" data-region="ticket.${t.slug}.fields"`)).toBe(true);
    expect((await call(`/region/ticket.${t.slug}.nope`)).status).toBe(404);
    expect((await call(`/region/ticket.${t.slug}.memory`)).status).toBe(404);
    expect((await call("/region/ticket.nope-9.head")).status).toBe(404);
    const now = await regionsNow(web, new Set([`ticket.${t.slug}.head`, `ticket.${t.slug}.log`, "ticket.nope-9.head"]));
    expect(Object.keys(now).sort()).toEqual([`ticket.${t.slug}.head`, `ticket.${t.slug}.log`]);
    expect(now[`ticket.${t.slug}.log`]).toContain("Nothing logged yet.");
  });

  test("the log, newest first, each marked with who did it", async () => {
    const t = aTicket();
    appendEvent({ kind: "ticket.created", actor: "you", project: "meal-plan", ticket_id: t.id, data: { status: "inbox" }, at: Date.now() - 60_000 });
    await post(`/t/${t.slug}/status`, { status: "refined", was: "inbox" });
    appendEvent({ kind: "ticket.noted", actor: "agent", project: "meal-plan", ticket_id: t.id, data: {} });
    const html = await page(t.slug);
    const log = html.slice(html.indexOf('data-region="ticket.' + t.slug + '.log"'));
    const noted = log.indexOf("added a note to its technical details.");
    const moved = log.indexOf("moved it from To do to Ready.");
    const made = log.indexOf("made it, in To do.");
    expect(noted).toBeGreaterThan(0);
    expect(noted < moved && moved < made).toBe(true);
    expect(log).toContain('<span class="who">an agent</span> added a note');
    expect(log).toContain('<span class="who you">you</span> moved it');
  });
});

describe("Briefs and walkthroughs are gone (acme-223)", () => {
  test("no brief region, and a brief.given or walkthrough.done row left in the ledger is told nowhere in its log", async () => {
    const t = aTicket();
    for (const kind of ["brief.given", "walkthrough.done"]) {
      getDb().run("INSERT INTO events (kind, actor, project, ticket_id, at, data) VALUES (?, 'you', 'meal-plan', ?, ?, '{}')", [kind, t.id, Date.now() - 60_000]);
    }
    const html = await page(t.slug);
    expect(html).not.toContain("t-brief");
    expect(html).not.toContain("/steer");
    expect(html).not.toContain("/walkthrough");
    expect((await call(`/region/ticket.${t.slug}.brief`)).status).toBe(404);
  });
});

// ── Each region, present and absent (pure: a TicketView in, markup out) ──

const FRAME: Frame = { service: { running: true } as Frame["service"], canChange: true, machine: "devbox", waiting: 1 };

/** A whole ticket row, as readTicketPage gets it. */
const row = (over: Partial<Ticket> = {}): Ticket => ({
  id: 1, slug: "acme-1", project: "meal-plan", title: "Weekly planner", description: "", technical_details: "", requirements: "", story: "",
  assignee: null, is_epic: false, filed_by: "you", filed_reason: null, status: "in_progress", external_ref: null,
  blocked_reason: null, archived_reason: null, rank: null, created_at: hoursAgo(30), updated_at: hoursAgo(1), ...over,
});

/** The ticket with a live claude run in its workspace, its chat keeping a to-do list, and another ticket with a workspace of its own. */
function busy(): Facts {
  return facts({
    tickets: [ticket({ id: 1, project: "meal-plan", title: "Weekly planner" }), ticket({ id: 2, project: "meal-plan", title: "Grocery list" })],
    runs: [fixtureRun({ id: 1, ticket_id: 1, terminal_id: "t1", folder: "/ws/meal-plan/1", launch_id: "L1", workspace_uid: "uid-/ws/meal-plan/1", project: "meal-plan" })],
    terminals: [listed(claudeTerminal({ id: "t1", cwd: "/ws/meal-plan/1", labels: { [RUN_LABEL]: "L1" }, status: "blocked", blockedKind: "question", message: "Swap or replace?", statusAt: minutesAgo(4), turn: 3 }))],
    chats: [chat({ sessionId: "s1", folder: "/ws/meal-plan/1", todo: { done: 1, total: 2, current: "Touch drag", items: [{ text: "Mouse drag", state: "done" }, { text: "Touch drag", state: "current" }] } })],
    workspaces: [workspace({ dir: "/ws/meal-plan/1", project: "meal-plan", ticket_id: 1, branch: "acme-1-planner" }), workspace({ dir: "/ws/meal-plan/2", project: "meal-plan", ticket_id: 2, branch: "acme-2-grocery" })],
  });
}

/** busy(), its session's chat with a Remote Control link. */
const busyWithChat = (url: string): Facts => {
  const f = busy();
  return { ...f, chats: f.chats.map((c) => ({ ...c, chatUrl: url })) };
};

function view(
  f: Facts,
  o: {
    ticket?: Partial<Ticket>;
    services?: ServiceState[];
    slugs?: Record<string, string | null>;
    runs?: Run[];
    events?: EventRow[];
    frame?: Partial<Frame>;
    tasks?: Task[];
  } & Partial<Pick<TicketView, "done" | "refused" | "requestHost">> = {},
): TicketView {
  const t = row(o.ticket);
  const p = model({
    facts: f,
    sessions: sessionsOf(f),
    ticket: t,
    events: o.events ?? f.events,
    runs: o.runs ?? f.runs,
    waitsOn: [],
    holdsUp: [],
    images: [],
    services: o.services ?? [],
    slugs: o.slugs ?? {},
  });
  return {
    page: p,
    frame: { ...FRAME, ...o.frame },
    now: f.now,
    gen: 1,
    done: o.done ?? null,
    refused: o.refused ?? null,
    stopArmed: null,
    imageArmed: null,
    tasks: o.tasks ?? [],
    requestHost: o.requestHost ?? null,
  };
}

describe("old rows by a rule or a schedule, both gone with #44, read as devhq (CUT-44 fix, review item 3)", () => {
  for (const old of ["rule", "schedule"]) {
    test(`a run a ${old} started, and its events: the logbook, Peek, the Ticket page and devhq peek each say devhq`, () => {
      const base = busy();
      const f: Facts = {
        ...base,
        runs: base.runs.map((r) => ({ ...r, started_by: old })),
        events: [
          event({ kind: "run.started", actor: old, actor_ref: "merged-cleanup", run_id: 1, ticket_id: 1, at: minutesAgo(30) }),
          event({ kind: "ticket.status", actor: old, ticket_id: 1, data: { from: "refined", to: "in_progress" }, at: minutesAgo(20) }),
        ],
      };
      const book = logbook(f, "this-week").groups.flatMap((g) => [...g.shown, ...g.folded].map((e) => partsText(e.parts)));
      expect(book).toContain("devhq started claude on Weekly planner, on " + f.home + ".");
      const peek = peekOf(f, sessionsOf(f), "acme-1").peek;
      expect(peek.started?.by).toBe("daemon");
      const pages = [
        moreRegion({ target: "acme-1", lines: null, peek, screen: "pending", readId: 1, frame: FRAME, now: f.now, gen: 1, stopArmed: null, toast: null, track: null, trackOpen: false, trackAsked: {} }).text,
        TICKET_RENDER.now(view(f)).text,
        TICKET_RENDER.log(view(f)).text,
        peekText({ ...peek, screen: { ok: false, why: "not read" } }).join("\n"),
      ];
      expect(pages[0]).toContain(", by devhq</dd>");
      expect(pages[1]).toContain(", by devhq</dd>");
      expect(pages[2]).toContain('<span class="who">devhq</span> moved it from Ready to In progress.');
      expect(pages[2]).toContain('<span class="who">devhq</span> started claude on devbox.');
      expect(pages[3]).toContain(", by devhq");
      for (const said of pages) expect(said).not.toMatch(/undefined|\b(rule|schedule)\b/);
    });
  }
});

describe("each region, present and absent", () => {
  test("head: the waiting state when a card waits on him about it; none when none does", () => {
    const head = TICKET_RENDER.head(view(busy())).text;
    expect(head).toContain('<span class="kind attn">Blocked</span>');
    expect(TICKET_RENDER.head(view(facts({ tickets: [ticket({ id: 1 })] }))).text).not.toContain('class="t-wait"');
  });

  test("head: who filed it, an agent quoted in its own words (F4)", () => {
    const f = facts({ tickets: [ticket({ id: 1 })] });
    const head = TICKET_RENDER.head(view(f, { ticket: { filed_by: "agent:12", filed_reason: "the import test flakes" } })).text;
    expect(head).toContain("filed by an agent (run 12), ");
    expect(head).toContain("<q>the import test flakes</q>");
  });

  test("now: the run, who started it, its workspace and services with links; or none of them", () => {
    const now = TICKET_RENDER.now(
      view(busy(), {
        services: [
          { workspace: "uid-/ws/meal-plan/1", name: "web", url: "https://web.planner.dev.localhost", port: 30418, preview: null, running: true, addressable: true },
          { workspace: "uid-/ws/meal-plan/1", name: "api", url: null, port: 30419, preview: null, running: true, addressable: false },
        ],
      }),
    ).text;
    expect(now).toContain(`claude on devbox · turn 3 · `);
    expect(now).toContain(">blocked on you</span>");
    expect(now).toContain("Started</dt><dd><time");
    expect(now).toContain(', by you</dd>');
    expect(now).toContain('<span class="typed">acme-1-planner</span> · <span class="typed">/ws/meal-plan/1</span>');
    expect(now).toContain('<a class="typed" href="https://web.planner.dev.localhost" target="_blank" rel="noopener noreferrer">https://web.planner.dev.localhost</a>');
    expect(now).toContain('<span class="typed">:30419</span>');
    const idle = TICKET_RENDER.now(view(facts({ tickets: [ticket({ id: 1 })] }))).text;
    expect(idle).toContain("No agent is on it.");
    expect(idle).not.toContain("Workspace");
    expect(idle).not.toContain("Services");
  });

  test("now: a running service's phone preview draws no QR code or phone control (acme-223); Caddy's address is still its link", () => {
    const up = TICKET_RENDER.now(view(busy(), { services: [{ workspace: "uid-/ws/meal-plan/1", name: "web", url: "https://web.planner.dev.localhost", port: 30418, preview: "http://acme-1-web.192-168-0-10.sslip.io", running: true, addressable: true }] })).text;
    expect(up).toContain('href="https://web.planner.dev.localhost"');
    expect(up).not.toContain("sslip.io");
    expect(up).not.toContain("<svg");
    expect(up).not.toContain("Preview");
  });

  test("to-do: the harness's own list, read only; absent when it keeps none", () => {
    expect(TICKET_RENDER.todo(view(busy())).text).toContain("1 of 2 · its own list");
    expect(TICKET_RENDER.todo(view(facts({ tickets: [ticket({ id: 1 })] }))).text).toBe('<div class="contents" data-region="ticket.acme-1.todo"></div>');
  });

  test("links: what it waits on and holds up, and nothing of whom its workspace shares files with (#44)", () => {
    const links = TICKET_RENDER.links(view(busy())).text;
    expect(links).toContain('<h3 id="h-t-links">Waits on, holds up</h3>');
    expect(links).not.toMatch(/shares files/i);
  });

  test("TK4: a finished ticket's solid button is Mark seen, posting the card it drew back to this page; its chat is an outline, with its line beneath it", () => {
    const f = facts({
      tickets: [ticket({ id: 1 })],
      runs: [fixtureRun({ id: 1, ticket_id: 1, terminal_id: "t1", launch_id: "L1" })],
      terminals: [listed(claudeTerminal({ id: "t1", labels: { [RUN_LABEL]: "L1" }, status: "done", statusAt: minutesAgo(3) }))],
    });
    const head = TICKET_RENDER.head(view(f)).text;
    expect(head).toContain('<span class="kind">Finished</span>');
    expect(head).toContain('<p class="says">finished, not looked at yet</p>');
    expect(head).toMatch(
      /<form method="post" action="\/t\/acme-1\/seen"><input type="hidden" name="card" value="finished:1:\d+"><button type="submit" class="btn">Mark seen<\/button><\/form><a class="btn ghost" href="\/run\/acme-1#screen">Open its terminal<\/a>/,
    );
    expect(head.match(/class="btn"/g)).toHaveLength(1);
    expect(head).not.toContain("/look");
    // An unpaired device can't mark anything: it is offered to pair.
    expect(TICKET_RENDER.head(view(f, { frame: { canChange: false } })).text).toContain('<a class="btn ghost" href="/pair">Pair this device</a>');
  });

  test("TK4: a blocked ticket's head says what it asks, as its card does, and its solid button is the chat, the destination beneath its row (S5, P1-1)", () => {
    const f = busyWithChat("https://claude.ai/code/session_1");
    const head = TICKET_RENDER.head(view(f)).text;
    // Herdr's message in a shape devhq doesn't read is quoted, as the card quotes it (W25).
    expect(head).toContain('<span class="kind attn">Blocked</span>');
    expect(head).toContain('</span><blockquote class="q md-body"><p>Swap or replace?</p></blockquote></div>');
    expect(head).toMatch(/<div class="acts"><a class="btn" href="https:\/\/claude\.ai\/code\/session_1" target="_blank" rel="noopener noreferrer">Open the chat<\/a><a class="lnk" href="\/run\/acme-1#screen">open its terminal<\/a><form [^]*?>Done<\/button><\/form><\/div><p class="dest">/);
    expect(head.match(/class="btn"/g)).toHaveLength(1);
  });

  test("TK4, W4: a stopped service's head says it and its move is the chat; Now has the desk command beside the service", () => {
    const f = facts({
      tickets: [ticket({ id: 1, project: "meal-plan" })],
      runs: [fixtureRun({ id: 1, ticket_id: 1, terminal_id: "t1", launch_id: "L1", workspace_uid: "uid-/ws/meal-plan/1", project: "meal-plan" })],
      terminals: [listed(claudeTerminal({ id: "t1", labels: { [RUN_LABEL]: "L1" }, status: "working" }))],
      workspaces: [workspace({ dir: "/ws/meal-plan/1", project: "meal-plan", ticket_id: 1, branch: "acme-1-planner" })],
      events: [serviceDied({ run_id: 1, ticket_id: 1, at: minutesAgo(12) }, { service: "worker", dir: "/ws/meal-plan/1", pid: 41, port: 30412 })],
    });
    const head = TICKET_RENDER.head(view(f)).text;
    expect(head).toContain('<span class="kind attn">Died</span>');
    expect(head).toContain('<p class="says">worker stopped running</p>');
    expect(head).toContain('<a class="btn" href="/run/acme-1#screen">Open its terminal</a>');
    expect(head).not.toContain("svc restart");
    const now = TICKET_RENDER.now(view(f)).text;
    expect(now).toContain('<li class="stopped"><span>worker stopped running</span><p class="from">Restart it at a desk:</p><code class="cmd">devhq svc restart worker -w acme-1-planner --project meal-plan</code></li>');
  });

  test("the r9b review's 5: after home restarted, a service that died under the lost run is no card on the head, and the lost terminal's chat is no move", () => {
    const f = facts({
      homeBootedAt: minutesAgo(30),
      tickets: [ticket({ id: 1, project: "meal-plan" })],
      runs: [fixtureRun({ id: 1, ticket_id: 1, terminal_id: "t1", launch_id: "L1", started_at: hoursAgo(2), harness_session_id: "S-1", workspace_uid: "uid-/ws/meal-plan/1", project: "meal-plan" })],
      workspaces: [workspace({ dir: "/ws/meal-plan/1", project: "meal-plan", ticket_id: 1, branch: "acme-1-planner" })],
      events: [serviceDied({ run_id: 1, ticket_id: 1, at: minutesAgo(40) }, { service: "worker", dir: "/ws/meal-plan/1", pid: 41, port: 30412 })],
    });
    const head = TICKET_RENDER.head(view(f)).text;
    expect(head).not.toContain("worker stopped running");
    expect(head).not.toContain('class="btn"');
  });

  test("TK4: a lost run's solid button is Resume, saying what it starts, posting back here", () => {
    const f = facts({ tickets: [ticket({ id: 1 })], runs: [fixtureRun({ id: 1, ticket_id: 1, terminal_id: "t1", harness_session_id: "S-1" })] });
    const head = TICKET_RENDER.head(view(f)).text;
    expect(head).toContain('<div class="acts"><form method="post" action="/resume/acme-1"><input type="hidden" name="back" value="ticket"><button type="submit" class="btn">Resume</button></form>');
    expect(head).toMatch(/>Done<\/button><\/form><\/div><p class="dest">claude on /);
    expect(head.match(/class="btn"/g)).toHaveLength(1);
  });

  test("the r9b review's 6: a lost run on a status that already says why (C6) offers no Resume or Start it again, and its lost terminal no chat", () => {
    const f = facts({ tickets: [ticket({ id: 1 })], runs: [fixtureRun({ id: 1, ticket_id: 1, terminal_id: "t1", harness_session_id: "S-1" })] });
    for (const status of ["blocked", "done", "archived"] as const) {
      const head = TICKET_RENDER.head(view(f, { ticket: { status } })).text;
      expect([status, /action="\/(resume|start)\//.test(head)]).toEqual([status, false]);
      expect([status, head.includes("Open its terminal") || head.includes("Open the chat")]).toEqual([status, false]);
    }
  });

  test("a review waiting on a ticket no agent is on: the review's move is solid, and the start its page offers is beside it in outline, as the palette offers it", () => {
    const f = facts({
      tickets: [ticket({ id: 1 })],
      runs: [fixtureRun({ id: 1, ticket_id: 1, terminal_id: "t1", harness_session_id: "S-1", ended_at: minutesAgo(30), end_reason: "exited" })],
      reviews: [review({ ticket_id: 1, body: "Please rename this." })],
    });
    const head = TICKET_RENDER.head(view(f)).text;
    expect(head).toContain(">Read the review</button>");
    expect(head).toContain('<form method="post" action="/resume/acme-1"><input type="hidden" name="back" value="ticket"><button type="submit" class="btn ghost">Resume</button></form>');
    expect(head.match(/class="btn"/g)).toHaveLength(1);
    // Done, on a status that already says why, none.
    expect(TICKET_RENDER.head(view(f, { ticket: { status: "done" } })).text).not.toContain("/resume/acme-1");
  });

  test("S6: Blocked because only while it is Blocked, or while it holds text", () => {
    const f = facts({ tickets: [ticket({ id: 1 })] });
    expect(TICKET_RENDER.fields(view(f, { ticket: { status: "in_progress" } })).text).not.toContain("Blocked because");
    expect(TICKET_RENDER.fields(view(f, { ticket: { status: "blocked" } })).text).toContain('<h4 class="label">Blocked because</h4>');
    expect(TICKET_RENDER.fields(view(f, { ticket: { status: "in_progress", blocked_reason: "waiting on the API key" } })).text).toContain("waiting on the API key");
  });

  test("an unpaired device, when pairing is required, reads everything and changes nothing", () => {
    const v = view(busy(), { frame: { canChange: false } });
    const all = TICKET_PARTS.map((p) => TICKET_RENDER[p](v).text).join("");
    expect(all).not.toContain('method="post"');
    expect(all).toContain('<a class="btn ghost sm" href="/pair">Pair this device</a>');
  });
});
