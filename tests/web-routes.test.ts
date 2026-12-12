/**
 * The pages behind the guard (ui-spec 1.3, 1.5, F1–F3): routes, actions as
 * form posts and redirects, the verb table over HTTP, the event stream, and
 * the live hub's parts. A temp ledger and a terminal backend over fixed
 * terminals; nothing reaches hc.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync, existsSync } from "fs";
import { hostname } from "os";
import { join } from "path";
import { PROJECT_LABEL, RUN_LABEL, type Terminal, type TerminalEvent, type TerminalFacts } from "../src/core/agents/terminal";
import { getDb, resetDbPath, setDbPath } from "../src/core/db";
import { findDevice } from "../src/core/devices";
import { appendEvent } from "../src/core/ledger/events";
import { createRun, endRun, getRun } from "../src/core/ledger/runs";
import { resetLogPath, setLogPath } from "../src/core/logger";
import { registerProject, registerWorkspace } from "../src/core/registry";
import { getWorkspaceByDir } from "../src/core/workspaces";
import { createTask, deleteTask, startTask } from "../src/core/tasks";
import { createTicket, getTicketBySlug, updateTicket } from "../src/core/tickets";
import type { TranscriptStore } from "../src/core/transcripts/cache";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { handleRequest } from "../src/server/app";
import type { GuardContext, ServedHosts } from "../src/server/guard";
import { ASSET_DIR, assetUrl } from "../src/web/assets";
import { lastKnown, webContext, type WebContext } from "../src/web/context";
import { eventStream, ledgerMark, liveHub, teeEvents, transcriptKeeper } from "../src/web/live";
import { CSP, regionsNow } from "../src/web/routes";
import { recordGitHubAnswered, recordGitHubFailed } from "../src/core/github-status";
import { CURSOR_FRESH_MS, serviceState } from "../src/web/service";
import { bannersRegion } from "../src/web/shell";
import type { Frame } from "../src/web/view";
import { takeWatcherLock, watcherLockFile } from "../src/daemon/lock";
import { claudeTerminal } from "./deck-fixtures";
import { cleanupTmpDirs, tmpDir } from "./helpers";

const SERVED: ServedHosts = { names: new Set(["localhost", "127.0.0.1", "[::1]", "devbox", "192.168.0.10"]), domain: "dev.localhost", machine: "devbox" };
/** With require_pairing on; pairingOff is the default. */
const guard: GuardContext = { served: SERVED, requirePairing: true, findDevice };
const pairingOff: GuardContext = { ...guard, requirePairing: false };
const LOCAL = "::ffff:127.0.0.1";
const HOST = "127.0.0.1:18558";

/** How many times a page's facts asked hc for its terminals, and how many screens it read. */
let lists = 0;
let reads = 0;
/** What a blocked prompt's answer pressed and typed, by terminal. */
let pressed: string[][] = [];
let typed: string[][] = [];

function fixedTerminal(terminals: TerminalFacts[]): Terminal {
  const addr = (r: { machine: string | null; id: string }) => (r.machine ? `${r.machine}/${r.id}` : r.id);
  return {
    id: "hc",
    label: "Herdr Core",
    can: { status: true, machines: true, events: false, attach: false, manageHosts: false, daemonControl: false },
    run: async () => ({ machine: null, id: "tnew" }),
    get: async (ref) => terminals.find((t) => addr(t.ref) === addr(ref)) ?? null,
    list: async () => (lists++, terminals),
    read: async (ref) => (reads++, { text: `screen of ${addr(ref)}\n`, complete: true }),
    kill: async () => {},
    attachArgv: (ref) => ["hc", "attach", addr(ref)],
    machines: async () => [],
    send: async () => "sent",
    pressKeys: async (ref, keys) => (pressed.push([addr(ref), ...keys]), "sent"),
    sendForce: async (ref, text) => (typed.push([addr(ref), text]), "sent"),
    interrupt: async () => {},
    // As hc label does: set the label, or remove it with no value.
    setLabel: async (ref, key, value) => {
      const t = terminals.find((x) => addr(x.ref) === addr(ref));
      if (!t) throw new Error(`no terminal ${addr(ref)}`);
      if (value === null) delete t.labels[key];
      else t.labels[key] = value;
    },
  };
}

let web: WebContext;
let terminals: TerminalFacts[];
/** The web's clock: Date.now, unless a test moves it. */
let clock: () => number;

beforeEach(() => {
  const dir = tmpDir();
  setDbPath(join(dir, "test.db"));
  setUserConfigPath(join(dir, "config.yaml"));
  setLogPath(join(dir, "logs"));
  terminals = [];
  pressed = [];
  typed = [];
  clock = Date.now;
  const hc = fixedTerminal(terminals);
  web = webContext({
    backends: { hc, tmux: { ...hc, id: "tmux" } },
    openTranscripts: () => null,
    tidy: { doctor: () => [] },
    supervising: true,
    regions: regionsNow,
    now: () => clock(),
  });
});

afterEach(() => {
  web.stop();
  resetDbPath();
  resetUserConfigPath();
  resetLogPath();
  cleanupTmpDirs();
});

function call(path: string, o: { method?: string; headers?: Record<string, string>; body?: BodyInit; from?: string; host?: string; ctx?: GuardContext } = {}) {
  const host = o.host ?? HOST;
  const req = new Request(`http://${host}${path}`, { method: o.method ?? "GET", headers: { host, ...o.headers }, body: o.body });
  return handleRequest(req, o.from ?? LOCAL, o.ctx ?? guard, () => web);
}

const post = (path: string, fields: Record<string, string> = {}, headers: Record<string, string> = {}) =>
  call(path, { method: "POST", headers: { origin: `http://${HOST}`, "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(fields).toString() });

/** A ticket whose run finished ten minutes ago and that he hasn't looked at. */
/** A ticket whose run finished ten minutes ago, with its Finished card's key: what its Mark seen posts. */
function finishedTicket() {
  registerProject("app", "/repos/app");
  const t = createTicket({ project: "app", title: "Roast-date badge" });
  const r = createRun({ ticket_id: t.id, project: "app", folder: "/ws/app/badge", harness: "claude", terminal_backend: "hc", terminal_id: "t1", launch_id: "L1", trust: "ask", started_by: "you" });
  const at = Date.now() - 600_000;
  terminals.push(claudeTerminal({ id: "t1", status: "done", statusAt: at, labels: { [RUN_LABEL]: "L1" }, cwd: "/ws/app/badge" }));
  appendEvent({ kind: "run.finished", actor: "daemon", ticket_id: t.id, run_id: r.id, project: "app", data: { turn: 1, message: "Done." }, at });
  return Object.assign(t, { key: `finished:${r.id}:${at}` });
}

describe("routes (1.3)", () => {
  test("/ is the Deck, rendered on the server, loading nothing from elsewhere (F1, F3)", async () => {
    finishedTicket();
    const res = await call("/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe(CSP);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const html = await res.text();
    expect(html).toContain("<title>(1) devhq</title>");
    expect(html).toContain('aria-label="Finished: Roast-date badge"');
  });

  test("v1's board is gone: /classic and /index.html land on the Chart, and nothing is left of it to import (decision #37)", async () => {
    for (const path of ["/classic", "/index.html"]) {
      for (const method of ["GET", "HEAD"]) {
        const res = await call(path, { method });
        expect([path, method, res.status, res.headers.get("location")]).toEqual([path, method, 303, "/chart"]);
      }
    }
    const src = join(import.meta.dir, "..", "src");
    expect(existsSync(join(src, "server", "static"))).toBe(false);
    const files = (readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts"));
    const importing = files.filter((f) => /from "[^"]*(server\/static|\.\/static)(\.ts)?"/.test(readFileSync(join(src, f), "utf8")));
    expect(importing).toEqual([]);
  });

  test("/region/<name> is one region's HTML; an unknown one is 404", async () => {
    finishedTicket();
    const html = await (await call("/region/deck.waiting?range=today")).text();
    expect(html.startsWith('<section class="waiting" id="waiting" data-region="deck.waiting"')).toBe(true);
    expect(html).toContain('action="/seen/devhq-1?range=today"');
    expect((await call("/region/nope")).status).toBe(404);
  });

  test("a burst of region fetches shares one read of hc; an action forgets it, so the page after shows what it did", async () => {
    const t = finishedTicket();
    lists = 0;
    await Promise.all(["deck.waiting", "deck.sea", "deck.glance"].map((r) => call(`/region/${r}`)));
    expect(lists).toBe(1);
    // Marking it seen reads hc once itself, to check its card still stands.
    await post(`/seen/${t.slug}`, { card: t.key });
    expect(await (await call("/")).text()).toContain("<title>devhq</title>");
    expect(lists).toBe(3);
  });

  test("when the hub reads afresh, every range's kept read goes: a region fetched at Today then shows the change", async () => {
    const t = finishedTicket();
    expect(await (await call("/region/deck.glance?range=today")).text()).toContain('<a class="rail-pill attn" href="#waiting"><b class="tnum">1</b> waiting</a>');
    // Seen from elsewhere (the command line, another server): no action of this server's says so.
    appendEvent({ kind: "run.seen", actor: "you", ticket_id: t.id, run_id: 1, project: "app" });
    await regionsNow(web, new Set(["deck.glance"]));
    expect(await (await call("/region/deck.glance?range=today")).text()).not.toContain("waiting</a>");
  });

  test("a change only This week shows still changes the logbook's region, so a page open at This week hears of it", async () => {
    registerProject("app", "/repos/app");
    const t = createTicket({ project: "app", title: "Pantry import" });
    appendEvent({ kind: "pr.merged", actor: "you", ticket_id: t.id, project: "app", data: { number: 40 }, at: Date.now() - 3 * 24 * 3_600_000 });
    const before = await regionsNow(web, new Set(["deck.logbook"]));
    updateTicket(t.slug, { title: "Pantry import, by aisle" });
    const after = await regionsNow(web, new Set(["deck.logbook"]));
    expect(after["deck.logbook"]).not.toBe(before["deck.logbook"]);
  });

  test("assets are served by devhq, hashed and kept; fonts come with their licence", async () => {
    const url = assetUrl("devhq.css");
    const res = await call(url);
    expect(res.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(res.headers.get("cache-control")).toContain("immutable");
    expect((await call("/assets/fonts/libre-franklin-600.woff2")).headers.get("content-type")).toBe("font/woff2");
    // W20: the favicon's PNG, for a browser that takes no SVG one, is devhq's too (F3).
    for (const mark of ["mark.png", "mark-attention.png"]) {
      const png = await call(assetUrl(mark));
      expect([mark, png.headers.get("content-type"), [...new Uint8Array(await png.arrayBuffer()).slice(1, 4)]]).toEqual([mark, "image/png", [0x50, 0x4e, 0x47]]);
    }
    expect((await call("/assets/nope.css")).status).toBe(404);
    for (const f of ["libre-franklin-400", "libre-franklin-500", "libre-franklin-600", "libre-franklin-700", "courier-prime-400", "courier-prime-700"]) {
      expect(existsSync(join(ASSET_DIR, "fonts", `${f}.woff2`))).toBe(true);
    }
    expect(existsSync(join(ASSET_DIR, "fonts", "OFL-libre-franklin.txt"))).toBe(true);
  });

  test("Peek's terminal is devhq's own copy of the pinned xterm.js 6.0.0 and fit addon 0.11.0, with their licences (F3)", async () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")) as { dependencies: Record<string, string> };
    // Exact pins: the fit addon reads xterm's private API, so the two move together.
    expect([pkg.dependencies["@xterm/xterm"], pkg.dependencies["@xterm/addon-fit"]]).toEqual(["6.0.0", "0.11.0"]);
    const xterm = join(import.meta.dir, "..", "node_modules", "@xterm", "xterm");
    const served = await call(assetUrl("vendor/xterm.js"));
    expect(served.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(Buffer.from(await served.arrayBuffer()).equals(readFileSync(join(xterm, "lib", "xterm.js")))).toBe(true);
    expect((await call(assetUrl("vendor/xterm.css"))).headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect((await call(assetUrl("vendor/addon-fit.js"))).status).toBe(200);
    for (const licence of ["vendor/xterm-LICENSE.txt", "vendor/addon-fit-LICENSE.txt"]) expect(await (await call(assetUrl(licence))).text()).toContain("Permission is hereby granted, free of charge");
  });

  test("S4-G: a ticket's page answers at /t/:slug, and the Deck's and Peek's ticket names link there (ui-spec 1.3)", async () => {
    finishedTicket();
    expect((await call("/t/devhq-1")).status).toBe(200);
    for (const path of ["/", "/run/1"]) expect([path, (await (await call(path)).text()).includes('href="/t/devhq-1"')]).toEqual([path, true]);
  });

  test("/chart with a query is the view its address writes, every ticket but the archived by default; its region the same; bare /chart opens the first saved view (C7)", async () => {
    const t = finishedTicket();
    updateTicket(createTicket({ project: "app", title: "Shipped" }).slug, { status: "done" });
    expect((await call("/chart")).headers.get("location")).toBe("/chart/view/1");
    const all = await (await call("/chart?group=project")).text();
    expect(all).toContain("<h1>Chart</h1>");
    expect(all).toContain(`<a class="open" href="/t/${t.slug}">${t.title}</a>`);
    expect(all).toContain(">Shipped</a>");
    // An address bookmarked before voyages folded into projects still reads: grouped by project, its voyage filter dropped.
    const old = await call("/chart?group=voyage&voyage=3");
    expect(old.status).toBe(200);
    expect(await old.text()).toContain(`<a class="open" href="/t/${t.slug}">${t.title}</a>`);
    const open = await (await call("/chart?kind=board&not-status=done")).text();
    expect(open).toContain('<h2 id="h-chart">Open work</h2>');
    expect(open).not.toContain("Shipped");
    const region = await (await call("/region/chart.rows?not-status=done")).text();
    expect(region.startsWith('<section class="chart-rows" id="chart-rows" data-region="chart.rows"')).toBe(true);
    expect(region).not.toContain("Shipped");
  });

  test("/run/<target> is Peek: one read of the screen; a run, a ticket or a terminal names it; nothing by that name is 404", async () => {
    const t = finishedTicket();
    reads = 0;
    const page = await (await call("/run/1")).text();
    expect(page).toContain("<h1>Peek</h1>");
    expect(page).toContain("<pre>screen of t1</pre>");
    expect(reads).toBe(1);
    expect(await (await call(`/run/${t.slug}`)).text()).toContain('data-region="run.devhq-1.head"');
    expect(await (await call("/run/t1")).text()).toContain('data-region="run.t1.screen"');
    const missing = await call("/run/nothing");
    expect(missing.status).toBe(404);
    expect(await missing.text()).toContain("Nothing called &quot;nothing&quot; is here");
  });

  test("Peek's regions: the screen is read when it is asked for, and no other region reads one", async () => {
    finishedTicket();
    reads = 0;
    expect(await (await call("/region/run.1.head")).text()).toContain('data-region="run.1.head"');
    expect(await (await call("/region/run.1.more")).text()).toContain('data-region="run.1.more"');
    expect(reads).toBe(0);
    expect(await (await call("/region/run.1.screen?lines=40")).text()).toContain('href="/run/1?lines=40" data-refresh="run.1.screen"');
    expect(reads).toBe(1);
    // A terminal that went while its page was open: its regions say there is nothing here, not an error.
    expect(await (await call("/region/run.t9.head")).text()).toContain("There is no session here.");
  });

  test("one screen read per session at a time: a pending page's ask, read again and a burst all join it; the next read starts after (Codex F2 finding 1)", async () => {
    finishedTicket();
    let started = 0;
    let release: (text: string) => void = () => {};
    const stalled = fixedTerminal(terminals);
    stalled.read = () => (started++, new Promise((r) => (release = (text) => r({ text, complete: true }))));
    web.stop();
    web = webContext({ backends: { hc: stalled, tmux: { ...stalled, id: "tmux" } }, openTranscripts: () => null, tidy: { doctor: () => [] }, supervising: true, regions: regionsNow, screenWaitMs: 20 });
    const page = await (await call("/run/1")).text();
    const id = page.match(/data-pending="(\d+)"/)![1];
    expect(page).toContain("Reading the screen. Herdr hasn't answered yet.");
    // The page's own ask for that read, ten more like it, and five plain "read again"s while it's out.
    const asks = [...Array.from({ length: 11 }, () => call(`/region/run.1.screen?read=${id}`)), ...Array.from({ length: 5 }, () => call("/region/run.1.screen"))];
    await Bun.sleep(30);
    expect(started).toBe(1);
    release("the one reading\n");
    const bodies = await Promise.all(asks.map(async (a) => (await a).text()));
    expect(bodies.every((b) => b.includes("<pre>the one reading</pre>"))).toBe(true);
    expect(started).toBe(1);
    // A page that asks for its read after it finished still gets it; read again once it's done reads afresh.
    expect(await (await call(`/region/run.1.screen?read=${id}`)).text()).toContain("<pre>the one reading</pre>");
    expect(started).toBe(1);
    const again = call("/region/run.1.screen");
    await Bun.sleep(10);
    expect(started).toBe(2);
    release("read again\n");
    expect(await (await again).text()).toContain("<pre>read again</pre>");
    // More lines while a read is out waits its turn: hc reads one screen at a time for a session.
    const plain = call("/region/run.1.screen");
    await Bun.sleep(10);
    const more = call("/region/run.1.screen?lines=200");
    await Bun.sleep(10);
    expect(started).toBe(3);
    release("plain\n");
    await plain;
    await Bun.sleep(10);
    expect(started).toBe(4);
    release("more\n");
    expect(await (await more).text()).toContain("<pre>more</pre>");
  });

  test("a terminal on another machine is named with its slash, encoded or not", async () => {
    registerProject("app", "/repos/app");
    const remote = claudeTerminal({ id: "t3", machine: "thinkpad", status: "working", cwd: "/home/me/notes" });
    const base = fixedTerminal([]);
    const hc: Terminal = {
      ...base,
      list: async (q) => (q.machine === null ? [] : [remote]),
      machines: async () => [{ name: "thinkpad", state: "connected" }],
    };
    web.stop();
    web = webContext({ backends: { hc, tmux: { ...hc, id: "tmux" } }, openTranscripts: () => null, tidy: { doctor: () => [] }, supervising: true, regions: regionsNow });
    for (const path of ["/run/thinkpad/t3", "/run/thinkpad%2Ft3"]) {
      const html = await (await call(path)).text();
      expect([path, html.includes("Not on a ticket"), html.includes("<pre>screen of thinkpad/t3</pre>")]).toEqual([path, true, true]);
    }
  });

  test("regionsNow renders only the regions asked for, reads no screen, and leaves out a name it doesn't know", async () => {
    finishedTicket();
    reads = 0;
    const out = await regionsNow(web, new Set(["chart.rows", "run.1.head", "run.1.screen", "nope"]));
    expect(Object.keys(out).sort()).toEqual(["chart.rows", "run.1.head"]);
    expect(reads).toBe(0);
  });
});

describe("actions are form posts and redirects (F1, W11, W12)", () => {
  test("Mark seen posts, redirects to the Deck saying so with Undo, and the card leaves; Undo brings it back", async () => {
    const t = finishedTicket();
    const res = await post(`/seen/${t.slug}?range=today`, { card: t.key });
    expect(res.status).toBe(303);
    const location = new URL(res.headers.get("location")!, "http://x");
    expect(Object.fromEntries(location.searchParams)).toMatchObject({ range: "today", done: "seen", ticket: t.slug });
    const page = await (await call(`${location.pathname}${location.search}`)).text();
    expect(page).toContain("<title>devhq</title>");
    expect(page).toContain(`<span>Marked seen.</span><form method="post" action="/seen/${location.searchParams.get("event")}/undo?range=today" data-undo>`);
    const undone = await post(`/seen/${location.searchParams.get("event")}/undo`);
    expect(undone.headers.get("location")).toBe("/?done=unseen");
    expect(await (await call("/")).text()).toContain("<title>(1) devhq</title>");
  });

  test("the Ticket page's Mark seen posts its card, comes back there saying so with Undo, and the card leaves; Undo brings it back; a card no longer standing is refused in its toast", async () => {
    const t = finishedTicket();
    expect(await (await call(`/t/${t.slug}`)).text()).toContain(`<form method="post" action="/t/${t.slug}/seen"><input type="hidden" name="card" value="${t.key}">`);
    const res = await post(`/t/${t.slug}/seen`, { card: t.key });
    expect(res.status).toBe(303);
    const location = new URL(res.headers.get("location")!, "http://x");
    expect([location.pathname, location.searchParams.get("done")]).toEqual([`/t/${t.slug}`, "seen"]);
    const event = location.searchParams.get("event")!;
    const page = await (await call(`${location.pathname}${location.search}`)).text();
    expect(page).toContain(`<span>Marked seen.</span><form method="post" action="/t/${t.slug}/undo/${event}"><button type="submit">Undo</button></form>`);
    expect(page).not.toContain(`action="/t/${t.slug}/seen"`);
    // The same card again: it isn't waiting any more, so nothing is marked, and the toast says why.
    const again = await post(`/t/${t.slug}/seen`, { card: t.key });
    expect(again.status).toBe(409);
    expect(await again.text()).toContain("isn&#39;t waiting on you any more, so nothing was marked seen.");
    const undone = await post(`/t/${t.slug}/undo/${event}`);
    expect(new URL(undone.headers.get("location")!, "http://x").searchParams.get("done")).toBe("undone");
    expect(await (await call(`/t/${t.slug}`)).text()).toContain(`action="/t/${t.slug}/seen"`);
  });

  test("asked for JSON, an action answers with the toast and its undo, for the page's script", async () => {
    const t = finishedTicket();
    const res = await post(`/seen/${t.slug}`, { card: t.key }, { accept: "application/json" });
    const body = (await res.json()) as { ok: boolean; toast: string; undo: string };
    expect(body).toMatchObject({ ok: true, toast: "Marked seen." });
    expect(body.undo).toMatch(/^\/seen\/\d+\/undo$/);
  });

  test("a refused action comes back with what happened, beside its card, with scripts on or off", async () => {
    registerProject("app", "/repos/app");
    const t = createTicket({ project: "app", title: "Never run" });
    const res = await post(`/seen/${t.slug}`, { card: "finished:9:1" });
    const location = new URL(res.headers.get("location")!, "http://x");
    expect(location.searchParams.get("failed")).toBe("finished:9:1");
    expect(location.searchParams.get("why")).toContain(`Run #9 isn't one of ${t.slug}'s.`);
    const json = await post(`/seen/${t.slug}`, { card: "finished:9:1" }, { accept: "application/json" });
    expect(json.status).toBe(409);
    expect(((await json.json()) as { error: { code: string } }).error.code).toBe("RUN_NOT_ON_TICKET");
    // A post that names no card is refused, never read as the ticket's latest run.
    const none = await post(`/seen/${t.slug}`, {}, { accept: "application/json" });
    expect([none.status, ((await none.json()) as { error: { code: string } }).error.code]).toEqual([400, "USAGE"]);
  });

  test("Tidy's move for a workspace whose folder is gone records it removed, through the cleanup verb, and says so", async () => {
    const repo = tmpDir();
    spawnSync("git", ["init", "-q", "-b", "main", repo]);
    registerProject("app", repo);
    const dir = join(tmpDir(), "ws", "gone");
    registerWorkspace("app", repo, { dir, branch: "gone", index: 1, created_at: "2026-11-01" });
    const before = await (await call("/")).text();
    expect(before).toContain(`The folder of <span class="typed">gone</span> in app is gone`);
    expect(before).toContain(
      `<form method="post" action="/workspaces/cleanup" data-clear="Removed"><input type="hidden" name="project" value="app"><input type="hidden" name="branch" value="gone"><button type="submit" class="btn ghost sm">Mark it removed</button></form>`,
    );
    const res = await post("/workspaces/cleanup", { project: "app", branch: "gone" });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/?done=removed&branch=gone&missing=1");
    expect(getWorkspaceByDir(dir)).toBeNull();
    const after = await (await call(res.headers.get("location")!)).text();
    expect(after).toContain("Marked gone removed. Its folder was already gone.");
    expect(after).not.toContain("Mark it removed");
    // Gone from the ledger, the verb refuses a second time, and the page says why.
    const again = await post("/workspaces/cleanup", { project: "app", branch: "gone" }, { accept: "application/json" });
    expect(await again.json()).toMatchObject({ ok: false, error: { code: "WORKSPACE_NOT_FOUND" } });
  });

  test("not paired: an unpaired phone reads the Deck with Pair this device, and its post is refused by the guard", async () => {
    finishedTicket();
    const phone = { host: "192.168.0.10:18558", from: "::ffff:192.168.0.20" };
    const html = await (await call("/", phone)).text();
    expect(html).toContain('<a class="btn ghost" href="/pair">Pair this device</a>');
    expect(html).toContain("This device can read but not change anything.");
    const refused = await call("/seen/devhq-1", { ...phone, method: "POST", headers: { origin: "http://192.168.0.10:18558" } });
    expect(refused.status).toBe(403);
  });

  test("pairing off: an unpaired phone's pages never mention pairing, and its Mark seen goes through", async () => {
    const t = finishedTicket();
    const phone = { host: "192.168.0.10:18558", from: "::ffff:192.168.0.20", ctx: pairingOff };
    for (const path of ["/", "/region/deck.waiting", "/region/shell.banners", "/chart/view/1", "/chart?group=status", "/run/1", `/run/${t.slug}`]) {
      const html = await (await call(path, phone)).text();
      expect([path, html.match(/pair/i)?.[0] ?? null]).toEqual([path, null]);
    }
    expect(await (await call("/", phone)).text()).toContain(`action="/seen/${t.slug}"`);
    const seen = await call(`/seen/${t.slug}`, {
      ...phone,
      method: "POST",
      headers: { origin: "http://192.168.0.10:18558", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ card: t.key }).toString(),
    });
    expect(seen.status).toBe(303);
    expect(seen.headers.get("location")).not.toContain("failed");
  });
});

describe("Track it's post (P9)", () => {
  /** A session he started by hand, on no ticket, in claude. */
  const hand = () => terminals.push(claudeTerminal({ id: "t9", cwd: "/home/me/notes", status: "idle" }));

  test("on an open ticket: adopted, Peek at the ticket's address with the toast and no Undo, Facts saying it was tracked, and the logbook's line", async () => {
    registerProject("app", "/repos/app");
    const t = createTicket({ project: "app", title: "Weekly planner" });
    hand();
    const page = await (await call("/run/t9")).text();
    expect(page).toContain('id="track"');
    const res = await post("/track/t9", { ticket: t.slug });
    expect([res.status, res.headers.get("location")]).toEqual([303, `/run/${t.slug}?done=tracked&ticket=${t.slug}`]);
    const after = await (await call(res.headers.get("location")!)).text();
    expect(after).toContain(`<div class="toast" id="toast" role="status"><span>Tracking it on ${t.slug}.</span></div>`);
    expect(after).not.toContain('id="track"');
    expect(after).toMatch(/By hand, outside devhq\. Tracked <time[^>]*>[^<]*<\/time>, by you\./);
    const logbook = await (await call("/region/deck.logbook?range=today")).text();
    expect(logbook).toContain("You put claude on");
  });

  test("on a new ticket: made In progress and adopted in one action; a refusal goes back to the fold, open, saying why, and makes nothing", async () => {
    registerProject("app", "/repos/app");
    hand();
    const refused = await post("/track/t9", { title: "", project: "app" });
    const back = new URL(refused.headers.get("location")!, "http://x");
    expect([refused.status, back.pathname, back.searchParams.get("field")]).toEqual([303, "/run/t9", "title"]);
    const again = await (await call(`${back.pathname}${back.search}`)).text();
    expect(again).toContain('data-key="fold-track" open>');
    expect(again).toContain("Give the new ticket a title.");
    expect((getDb().query("SELECT COUNT(*) AS n FROM tickets").get() as { n: number }).n).toBe(0);
    const res = await post("/track/t9", { title: "Notes cleanup", project: "app" });
    const slug = new URL(res.headers.get("location")!, "http://x").searchParams.get("ticket")!;
    expect(getTicketBySlug(slug)).toMatchObject({ title: "Notes cleanup", project: "app", status: "in_progress" });
  });
  test("a refusal keeps what he typed: the title, or the ticket he picked, come back in the fold (S3-fix4 #8); agent.adopt still refuses another project's (#41)", async () => {
    registerProject("app", "/repos/app");
    registerProject("hearth", "/repos/hearth");
    const theirs = createTicket({ project: "hearth", title: "Pantry" });
    const ours = createTicket({ project: "app", title: "Notes index" });
    // In app's checkout: hearth's tickets are refused, though the fold offers only app's; a hand-made post still gets the refusal.
    terminals.push(claudeTerminal({ id: "t9", cwd: "/repos/app/notes", status: "idle" }));
    const fresh = await post("/track/t9", { title: "Notes cleanup & more", project: "hearth" });
    const back = new URL(fresh.headers.get("location")!, "http://x");
    expect([fresh.status, back.pathname, back.searchParams.get("field")]).toEqual([303, "/run/t9", "project"]);
    expect(back.searchParams.get("why")).toBe("t9 works in /repos/app/notes, which is app's: put it on a ticket in app, not hearth.");
    expect([back.searchParams.get("title"), back.searchParams.get("project")]).toEqual(["Notes cleanup & more", "hearth"]);
    const again = await (await call(`${back.pathname}${back.search}`)).text();
    expect(again).toContain('data-key="fold-track" open>');
    expect(again).toContain('<input type="text" id="track-title" name="title" required maxlength="200" autocomplete="off" value="Notes cleanup &amp; more">');
    // The project is the folder's, fixed: what he sent for it can't be offered back.
    expect(again).toContain('<input type="hidden" name="project" value="app">');
    expect(again).not.toContain('<select id="track-project"');
    // The open tickets it can go on: app's alone, under app's name.
    expect(again).toContain(`<optgroup label="app"><option value="${ours.slug}">${ours.slug} · app · Notes index</option></optgroup>`);
    expect(again).not.toContain(`value="${theirs.slug}"`);
    const picked = await post("/track/t9", { ticket: theirs.slug });
    const pickedBack = new URL(picked.headers.get("location")!, "http://x");
    expect([pickedBack.searchParams.get("field"), pickedBack.searchParams.get("ticket")]).toEqual(["ticket", theirs.slug]);
    const shown = await (await call(`${pickedBack.pathname}${pickedBack.search}`)).text();
    expect(shown).toContain('data-key="fold-track" open>');
    expect(shown).toContain(`<option value="${ours.slug}">${ours.slug} · app · Notes index</option>`);
    expect((getDb().query("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n).toBe(0);
  });
});

describe("what a hand-made address gets (S3-fix4 #10)", () => {
  test("a % that starts no escape is a 400 saying so, on every route that decodes its path: never a 500", async () => {
    for (const path of ["/run/%E0%A4%A", "/region/run.%ZZ.now", "/api/runs/%ZZ/chat", "/assets/%ZZ.css", "/track/%ZZ"]) {
      const res = await (path === "/track/%ZZ" ? post(path, { ticket: "x" }) : call(path));
      expect([path, res!.status, await res!.text()]).toEqual([path, 400, "That address isn't well formed: a % in it starts no escape."]);
    }
    const upgrade = await call("/run/%ZZ/terminal", { headers: { origin: `http://${HOST}`, upgrade: "websocket", connection: "Upgrade" } });
    expect(upgrade!.status).toBe(400);
  });

  test("Tracking it toasts only for the ticket the page is at, and one devhq has: an address made by hand says nothing", async () => {
    registerProject("app", "/repos/app");
    const t = createTicket({ project: "app", title: "Weekly planner" });
    const other = createTicket({ project: "app", title: "Other" });
    const toastOf = async (path: string) => /<div class="toast" id="toast" role="status">(.*?)<\/div>/.exec(await (await call(path))!.text())?.[1] ?? "";
    expect(await toastOf(`/run/${t.slug}?done=tracked&ticket=${t.slug}`)).toBe(`<span>Tracking it on ${t.slug}.</span>`);
    expect(await toastOf(`/run/${t.slug}?done=tracked&ticket=${other.slug}`)).toBe("");
    expect(await toastOf(`/run/${t.slug}?done=tracked&ticket=acme-999`)).toBe("");
    expect(await toastOf(`/run/${t.slug}?done=tracked&ticket=%3Cb%3Eyou%20won%3C%2Fb%3E`)).toBe("");
  });
});

describe("S2's actions: Stop, Start and Resume (P3, W4, W5, W16), through the guard", () => {
  /** A ticket with a live claude run in t1, idle. */
  function running() {
    registerProject("app", "/repos/app");
    const t = createTicket({ project: "app", title: "Worklist" });
    const r = createRun({ ticket_id: t.id, project: "app", folder: "/ws/app/w", harness: "claude", terminal_backend: "hc", terminal_id: "t1", launch_id: "L1", trust: "ask", started_by: "you" });
    terminals.push(claudeTerminal({ id: "t1", status: "idle", statusAt: Date.now() - 60_000, labels: { [RUN_LABEL]: "L1" }, cwd: "/ws/app/w" }));
    return { t, r };
  }

  /** Stop's first press, scripts off, for `run` on `target`: the token the server's redirect carries for the second. */
  const firstPress = async (target: string, run: number) => {
    const res = await post(`/stop/${target}`, { run: String(run), token: "" });
    return new URL(res.headers.get("location")!, "http://x").searchParams.get("stop")!;
  };

  test("Stop's first press without the script asks for the second, stopping nothing; the second, bringing the server's token, stops it and goes back to Peek", async () => {
    const { t, r } = running();
    const first = await post(`/stop/${t.slug}`, { run: String(r.id), token: "" });
    const asked = new URL(first.headers.get("location")!, "http://x");
    expect([first.status, asked.pathname, asked.searchParams.get("why")]).toEqual([303, `/run/${t.slug}`, null]);
    const token = asked.searchParams.get("stop")!;
    expect(token).toStartWith(`${r.id}.`);
    expect(getRun(r.id)!.ended_at).toBeNull();
    const asking = await (await call(`${asked.pathname}${asked.search}`)).text();
    expect(asking).toMatch(
      new RegExp(`data-confirm="Press again to stop" data-armed="1" data-armed-ms="\\d+" data-label="Stop the agent"><input type="hidden" name="run" value="${r.id}"><input type="hidden" name="token" value="${token}"><button type="submit" class="btn sm">Press again to stop</button>`),
    );

    const second = await post(`/stop/${t.slug}`, { run: String(r.id), token });
    expect([second.status, second.headers.get("location")]).toEqual([303, `/run/${t.slug}`]);
    expect(getRun(r.id)).toMatchObject({ end_reason: "stopped" });
    // Peek now says no agent is on it, and offers to start one.
    expect(await (await call(`/run/${t.slug}`)).text()).toContain(`action="/start/${t.slug}"`);
  });

  test("one request never stops it: sure=1, a made-up token, another target's, or one that lapsed is a first press again", async () => {
    const { t, r } = running();
    const tries: Record<string, string>[] = [{ sure: "1" }, { token: `${r.id}.${Date.now() + 5_000}.${"A".repeat(43)}` }, { token: await firstPress("t9", r.id) }];
    for (const fields of tries) {
      const res = await post(`/stop/${t.slug}`, { run: String(r.id), ...fields });
      expect([res.status, new URL(res.headers.get("location")!, "http://x").pathname]).toEqual([303, `/run/${t.slug}`]);
      expect(getRun(r.id)!.ended_at).toBeNull();
    }
    // Brought back after 10 s: asked again, with a new token, saying why.
    const token = await firstPress(t.slug, r.id);
    clock = () => Date.now() + 10_001;
    const late = new URL((await post(`/stop/${t.slug}`, { run: String(r.id), token })).headers.get("location")!, "http://x");
    expect(late.searchParams.get("why")).toBe("That confirmation had lapsed (they last 10 s), so it asks again.");
    expect(late.searchParams.get("stop")).not.toBe(token);
    expect(getRun(r.id)!.ended_at).toBeNull();
    clock = Date.now;
    // The page's script asks as JSON: its first press is the token, and nothing stops until it comes back.
    const json = await (await post(`/stop/${t.slug}`, { run: String(r.id), token: "" }, { accept: "application/json" })).json();
    expect(json).toEqual({ ok: true, confirm: expect.stringMatching(new RegExp(`^${r.id}\\.`)), ms: 10_000 });
    expect(getRun(r.id)!.ended_at).toBeNull();
    await post(`/stop/${t.slug}`, { run: String(r.id), token: json.confirm });
    expect(getRun(r.id)!.end_reason).toBe("stopped");
  });

  test("Stop names the run Peek showed: once another agent has taken the ticket, the confirmed press is refused and the new one runs on", async () => {
    const { t, r } = running();
    expect(await (await call(`/run/${t.slug}`)).text()).toContain(`<input type="hidden" name="run" value="${r.id}">`);
    const token = await firstPress(t.slug, r.id);
    // Another client replaces run r with b before the second press.
    endRun(r.id, "stopped");
    const b = createRun({ ticket_id: t.id, project: "app", folder: "/ws/app/w", harness: "codex", terminal_backend: "hc", terminal_id: "t2", launch_id: "L2", trust: "ask", started_by: "you" });
    terminals.push(claudeTerminal({ id: "t2", status: "working", labels: { [RUN_LABEL]: "L2" }, cwd: "/ws/app/w" }));

    // Even with the run field written over, the token's run is the one stopped.
    const res = await post(`/stop/${t.slug}`, { run: String(b.id), token });
    const at = new URL(res.headers.get("location")!, "http://x");
    expect([res.status, at.pathname]).toEqual([303, `/run/${t.slug}`]);
    expect(at.searchParams.get("why")).toContain(`A different agent is on ${t.slug} now: run #${b.id}`);
    expect(getRun(b.id)!.ended_at).toBeNull();
    // A token is good once, refused or not: the press that asks again gets a new one.
    const json = await post(`/stop/${t.slug}`, { run: String(r.id), token: await firstPress(t.slug, r.id) }, { accept: "application/json" });
    expect(json.status).toBe(409);
    expect(await json.json()).toMatchObject({ ok: false, error: { code: "RUN_REPLACED" } });
    expect(getRun(b.id)!.ended_at).toBeNull();
  });

  test("a token is good once: brought back again after it stopped the run, it stops nothing more, and asks again saying why (Gemini G4)", async () => {
    const { t, r } = running();
    const token = await firstPress(t.slug, r.id);
    await post(`/stop/${t.slug}`, { run: String(r.id), token });
    expect(getRun(r.id)!.end_reason).toBe("stopped");
    const again = new URL((await post(`/stop/${t.slug}`, { run: String(r.id), token })).headers.get("location")!, "http://x");
    expect(again.searchParams.get("why")).toBe("That confirmation has been used already, so it asks again.");
    expect(again.searchParams.get("stop")).not.toBe(token);
  });

  test("a token issued for no run (the first press named none) never stops a run that started since (Gemini G4)", async () => {
    registerProject("app", "/repos/app");
    const t = createTicket({ project: "app", title: "Worklist" });
    // The first press names no run: the ticket had none.
    const first = new URL((await post(`/stop/${t.slug}`, { token: "" })).headers.get("location")!, "http://x");
    const token = first.searchParams.get("stop")!;
    expect(token).toStartWith("-.");
    const b = createRun({ ticket_id: t.id, project: "app", folder: "/ws/app/w", harness: "codex", terminal_backend: "hc", terminal_id: "t2", launch_id: "L2", trust: "ask", started_by: "you" });
    terminals.push(claudeTerminal({ id: "t2", status: "working", labels: { [RUN_LABEL]: "L2" }, cwd: "/ws/app/w" }));
    const res = await post(`/stop/${t.slug}`, { token }, { accept: "application/json" });
    expect(await res.json()).toMatchObject({ ok: false, error: { code: "RUN_REPLACED" } });
    expect(getRun(b.id)!.ended_at).toBeNull();
  });

  test("a stop from another site is refused by the guard, and nothing ends", async () => {
    const { t, r } = running();
    const res = await post(`/stop/${t.slug}`, { sure: "1" }, { origin: "https://evil.example" });
    expect(res.status).toBe(403);
    expect(getRun(r.id)!.ended_at).toBeNull();
    const api = await call(`/api/runs/${t.slug}`, { method: "DELETE", headers: { origin: "https://evil.example" } });
    expect(api.status).toBe(403);
    expect(getRun(r.id)!.ended_at).toBeNull();
  });

  test("a start or resume refused comes back with why: to the Deck beside its card, to the Chart or Peek it came from, or as JSON", async () => {
    registerProject("app", "/repos/app");
    const t = createTicket({ project: "app", title: "Nowhere" });
    const deck = await post(`/start/${t.slug}`, { card: "review:1:212" });
    const at = new URL(deck.headers.get("location")!, "http://x");
    expect([deck.status, at.pathname, at.searchParams.get("failed")]).toEqual([303, "/", "review:1:212"]);
    expect(at.searchParams.get("why")).toContain("repo dir is missing");
    const chart = await post(`/start/${t.slug}`, { back: "chart" });
    expect(new URL(chart.headers.get("location")!, "http://x").pathname).toBe("/chart");
    expect(await (await call(chart.headers.get("location")!)).text()).toContain("repo dir is missing");
    // The quiet Start comes back to the view it was pressed on, keeping its address.
    const onView = new URL((await post(`/start/${t.slug}`, { back: "/chart?group=status&why=old" })).headers.get("location")!, "http://x");
    expect([onView.pathname, onView.searchParams.get("group"), onView.searchParams.get("why")]).toEqual(["/chart", "status", expect.stringContaining("repo dir is missing")]);
    expect((await post(`/start/${t.slug}`, { back: "/chart/view/3" })).headers.get("location")).toStartWith("/chart/view/3?");
    const peek = await post(`/resume/${t.slug}`, { back: "peek" });
    expect(new URL(peek.headers.get("location")!, "http://x").pathname).toBe(`/run/${t.slug}`);
    expect(await (await call(peek.headers.get("location")!)).text()).toContain(`devhq has no record of a conversation on ${t.slug} to carry on.`);
    const json = await post(`/resume/${t.slug}`, {}, { accept: "application/json" });
    expect(json.status).toBe(409);
    expect(await json.json()).toMatchObject({ ok: false, error: { code: "RESUME_UNKNOWN" } });
  });

  test("after its redirect the Deck says what started", async () => {
    const page = await (await call(`/?done=started&ticket=devhq-3&harness=claude`)).text();
    expect(page).toContain("<span>Started claude on devhq-3.</span>");
    expect(await (await call(`/?done=resumed&ticket=devhq-3&harness=codex`)).text()).toContain("<span>Resumed codex on devhq-3.</span>");
  });
});

describe("the Review card's move goes through review.open (W5)", () => {
  /** A ticket with a live agent whose chat is `chat`, and a review on its open pull request at `prUrl`. */
  function reviewed(chat: "remote" | "herdr" | "tmux" | "odd-link" | "no-agent", prUrl = "https://github.com/acme/app/pull/212") {
    registerProject("app", "/repos/app");
    const t = createTicket({ project: "app", title: "Thin tickers" });
    if (chat !== "no-agent") {
      createRun({ ticket_id: t.id, project: "app", folder: "/ws/app/thin", harness: "claude", terminal_backend: chat === "tmux" ? "tmux" : "hc", terminal_id: "t2", launch_id: "L2", harness_session_id: "s-thin", trust: "ask", started_by: "you" });
      terminals.push(claudeTerminal({ id: "t2", status: "idle", statusAt: Date.now() - 60_000, cwd: "/ws/app/thin", labels: { [RUN_LABEL]: "L2", where: "agents / thin" } }));
    }
    getDb().run("INSERT INTO pull_requests (project, number, head_branch, title, state, is_draft, url, ticket_id, last_synced_at) VALUES ('app', 212, 'thin', 'Thin', 'OPEN', 0, ?, ?, ?)", [prUrl, t.id, Date.now()]);
    getDb().run("INSERT INTO pr_reviews (pull_request_id, gh_review_id, gh_node_id, author, state, body, submitted_at) VALUES (1, 900, 'R_1', 'codex', 'COMMENTED', 'The fit leaks next-day fills.', ?)", [Date.now() - 120_000]);
    if (chat === "remote" || chat === "odd-link") {
      // An agent can write its own transcript: "odd-link" is one that names somewhere else as its chat.
      const chatUrl = chat === "remote" ? "https://claude.ai/code/session_thin" : "https://evil.example/code/session_thin";
      const record = { harness: "claude" as const, sessionId: "s-thin", file: "/x/s-thin.jsonl", folder: "/ws/app/thin", title: "devbox-claude-thin", startedAt: Date.now() - 3_600_000, lastActivityAt: Date.now() - 60_000, lastHumanAt: null, chatUrl, todo: null, prUrls: [] };
      const none = async () => ({ files: 0, read: 0, bytesRead: 0, dropped: 0, failed: [] });
      const cache: TranscriptStore = {
        refresh: none,
        refreshFolders: none,
        chatsForFolder: () => [record],
        chatsActiveSince: () => [record],
        chatBySession: (_h, id) => (id === "s-thin" ? record : null),
        actionsOf: () => ({ actions: [], mark: "0.0" }),
        actionsMark: () => "0.0",
        caughtUp: () => true,
        close: () => {},
      };
      web.stop();
      const hc = fixedTerminal(terminals);
      web = webContext({ backends: { hc, tmux: { ...hc, id: "tmux" } }, openTranscripts: () => cache, tidy: { doctor: () => [] }, supervising: true, regions: regionsNow });
    }
    return t;
  }
  const unacknowledged = () => (getDb().query("SELECT COUNT(*) AS n FROM pr_reviews WHERE acknowledged_at IS NULL").get() as { n: number }).n;
  /** The Review card's move: its form's opening tag and its button's label. */
  const moveOf = (deck: string) => {
    const card = deck.slice(deck.indexOf('aria-label="Review: Thin tickers"'), deck.indexOf("</article>", deck.indexOf('aria-label="Review: Thin tickers"')));
    return { form: card.match(/<form [^>]*>/)?.[0] ?? null, to: card.match(/name="to" value="(\w+)"/)?.[1] ?? null, label: card.match(/<button type="submit" class="btn">([^<]+)</)?.[1] ?? null, card };
  };

  test("a Remote Control chat: Open the chat posts in a new tab, the reviews are acknowledged, it redirects to the chat, and the card has left", async () => {
    const t = reviewed("remote");
    const m = moveOf(await (await call("/")).text());
    // noopener and no more: a form with noreferrer posts with Origin null, which the guard refuses as another site.
    expect(m.form).toBe(`<form method="post" action="/reviews/${t.slug}/212/open" target="_blank" rel="noopener" data-clear="Opened">`);
    expect([m.to, m.label]).toEqual(["chat", "Open the chat"]);
    expect(m.card).toContain('<a class="lnk" href="https://github.com/acme/app/pull/212" target="_blank" rel="noopener noreferrer">the pull request</a>');
    // Whose #212: the card names its project, since two of a ticket's repos may each have one.
    expect(m.card).toContain('<input type="hidden" name="project" value="app">');
    const res = await post(`/reviews/${t.slug}/212/open`, { card: `review:${t.id}:app:212`, to: "chat", project: "app" });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("https://claude.ai/code/session_thin");
    // The chat is told nothing of where it was opened from.
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(unacknowledged()).toBe(0);
    expect(await (await call("/")).text()).not.toContain('aria-label="Review: Thin tickers"');
  });

  test("W5, no link and a terminal devhq can type into: Open its terminal acknowledges the reviews and goes to Peek's pane, in this tab", async () => {
    const t = reviewed("herdr");
    const m = moveOf(await (await call("/")).text());
    // A plain post and redirect, the browser's own: Peek opens here, and the card is gone when he comes back.
    expect(m.form).toBe(`<form method="post" action="/reviews/${t.slug}/212/open">`);
    expect([m.to, m.label]).toEqual(["terminal", "Open its terminal"]);
    expect(m.card).toContain(`<p class="dest">Its chat is in Herdr · ${hostname()} › agents › thin</p>`);
    expect(m.card).toContain('<a class="lnk" href="https://github.com/acme/app/pull/212" target="_blank" rel="noopener noreferrer">the pull request</a>');
    const res = await post(`/reviews/${t.slug}/212/open`, { card: `review:${t.id}:212`, to: "terminal" });
    expect([res.status, res.headers.get("location")]).toEqual([303, `/run/${t.slug}#screen`]);
    expect(unacknowledged()).toBe(0);
    expect(await (await call("/")).text()).not.toContain('aria-label="Review: Thin tickers"');
  });

  test("M5, W5: a session devhq can't type into (tmux): Read the review acknowledges the reviews and sends the new tab to the pull request", async () => {
    const t = reviewed("tmux");
    const m = moveOf(await (await call("/")).text());
    expect(m.form).toBe(`<form method="post" action="/reviews/${t.slug}/212/open" target="_blank" rel="noopener" data-clear="Read">`);
    expect([m.to, m.label]).toEqual(["review", "Read the review"]);
    // Asking for its terminal gets the pull request: there is no terminal to go to.
    const res = await post(`/reviews/${t.slug}/212/open`, { card: `review:${t.id}:212`, to: "terminal" });
    expect([res.status, res.headers.get("location")]).toEqual([303, "https://github.com/acme/app/pull/212"]);
    expect(unacknowledged()).toBe(0);
  });

  test("W5, no agent on the ticket (ruling 4): Read the review through review.open, which takes the card off; no Start, and no word of the missing agent", async () => {
    const t = reviewed("no-agent");
    const m = moveOf(await (await call("/")).text());
    expect(m.form).toBe(`<form method="post" action="/reviews/${t.slug}/212/open" target="_blank" rel="noopener" data-clear="Read">`);
    expect([m.label, m.to]).toEqual(["Read the review", "review"]);
    expect(m.card).not.toContain("/start/");
    expect(m.card).not.toContain("No agent is on this ticket.");
    const res = await post(`/reviews/${t.slug}/212/open`, { card: `review:${t.id}:212`, to: "review" });
    expect(res.headers.get("location")).toBe("https://github.com/acme/app/pull/212");
    expect(unacknowledged()).toBe(0);
  });

  test("a pull request whose address isn't GitHub's is never a link on the card", async () => {
    reviewed("no-agent", "https://evil.example/acme/app/pull/212");
    expect(await (await call("/")).text()).not.toContain("evil.example");
  });

  test("seen from an unpaired device, a pull request whose address isn't GitHub's is no link either (Gemini G9)", async () => {
    reviewed("no-agent", "https://evil.example/acme/app/pull/212");
    const deck = await (await call("/", { host: "192.168.0.10:18558", from: "::ffff:192.168.0.20" })).text();
    expect(deck).toContain('aria-label="Review: Thin tickers"');
    expect(deck).not.toContain("evil.example");
  });

  test("a transcript that names another site as its chat is no chat link: the card reads the review, and nothing redirects there", async () => {
    const t = reviewed("odd-link");
    const deck = await (await call("/")).text();
    expect(deck).not.toContain("evil.example");
    // No link it trusts, and a terminal devhq can type into: Open its terminal.
    expect(moveOf(deck).label).toBe("Open its terminal");
    // Even a post that asks for the chat goes to the pull request.
    const res = await post(`/reviews/${t.slug}/212/open`, { card: `review:${t.id}:212`, to: "chat" });
    expect(res.headers.get("location")).toBe("https://github.com/acme/app/pull/212");
  });

  test("a pull request row whose address isn't GitHub's: no redirect off devhq, the reason beside the card, and its reviews stay", async () => {
    const t = reviewed("no-agent", "https://evil.example/acme/app/pull/212");
    const res = await post(`/reviews/${t.slug}/212/open`, { card: `review:${t.id}:212`, to: "review" });
    const location = new URL(res.headers.get("location")!, "http://x");
    expect(location.origin).toBe("http://x");
    expect(location.pathname).toBe("/");
    expect(location.searchParams.get("why")).toContain("isn't a GitHub pull request's address");
    expect(unacknowledged()).toBe(1);
    expect(await (await call(`/?${location.searchParams}`)).text()).toContain('aria-label="Review: Thin tickers"');
  });

  test("a plain chat open elsewhere acknowledges nothing, and the card stays", async () => {
    const t = reviewed("remote");
    expect(((await (await call(`/api/runs/${t.slug}/chat`)).json()) as { chat: { kind: string } }).chat.kind).toBe("remote");
    expect(unacknowledged()).toBe(1);
    expect(await (await call("/")).text()).toContain('aria-label="Review: Thin tickers"');
  });
});

describe("the verb table over HTTP (design §3)", () => {
  test("GET /api/home is the home payload; an unknown target is 404", async () => {
    finishedTicket();
    const home = (await (await call("/api/home")).json()) as { ok: boolean; counts: { waiting: number } };
    expect(home).toMatchObject({ ok: true, counts: { waiting: 1 } });
    const missing = await call("/api/runs/nothing/chat");
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { error: { code: string } }).error.code).toBe("TARGET_NOT_FOUND");
  });

  test("POST /api/tickets/:ticket/seen marks it seen; DELETE /api/seen/:event takes it back", async () => {
    const t = finishedTicket();
    const seen = (await (await call(`/api/tickets/${t.slug}/seen`, { method: "POST", headers: { origin: `http://${HOST}`, "content-type": "application/json" }, body: "{}" })).json()) as { ok: boolean; event: number };
    expect(seen.ok).toBe(true);
    const back = (await (await call(`/api/seen/${seen.event}`, { method: "DELETE", headers: { origin: `http://${HOST}` } })).json()) as { removed: boolean };
    expect(back.removed).toBe(true);
  });
});

// ── Live updates (1.5) ──────────────────────────────────────────────────────

async function firstChunks(res: Response, n: number): Promise<string> {
  const reader = res.body!.getReader();
  let text = "";
  for (let i = 0; i < n; i++) {
    const { value, done } = await reader.read();
    if (done) break;
    text += new TextDecoder().decode(value);
  }
  await reader.cancel();
  return text;
}

describe("the event stream", () => {
  test("GET /api/events is server-sent events: hello, and everything when the page was drawn at an older generation", async () => {
    const res = await call("/api/events?gen=99");
    expect(res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    const text = await firstChunks(res, 2);
    expect(text).toContain("event: hello\ndata: 0\n\n");
    expect(text).toContain("event: region\ndata: *\n\n");
  });

  test("the hub names only the regions whose HTML changed, runs its sources only while someone listens, and stops them after", async () => {
    let regions: Record<string, string> = { "deck.waiting": "a", "deck.sea": "s" };
    let poke: () => void = () => {};
    let running = false;
    let looks = 0;
    const hub = liveHub({
      regions: async () => (looks++, regions),
      sources: (p) => {
        poke = p;
        running = true;
        return () => (running = false);
      },
      debounceMs: 1,
    });
    hub.poke();
    await Bun.sleep(10);
    expect([looks, running]).toEqual([0, false]);

    const heard: string[][] = [];
    const unsubscribe = hub.subscribe((r) => heard.push(r));
    await Bun.sleep(20);
    expect([running, heard]).toEqual([true, [["*"]]]);
    regions = { ...regions, "deck.sea": "s2" };
    poke();
    await Bun.sleep(20);
    expect(heard).toEqual([["*"], ["deck.sea"]]);
    expect(hub.gen()).toBe(2);
    poke();
    await Bun.sleep(20);
    expect(heard.length).toBe(2);
    unsubscribe();
    expect(running).toBe(false);
  });

  test("the hub renders only what pages watch, tells each page only of its own regions, and a region newly watched hears once", async () => {
    const asked: string[][] = [];
    let regions: Record<string, string> = { "deck.waiting": "a", "chart.rows": "c", "run.1.head": "h" };
    const hub = liveHub({
      regions: async (names) => (asked.push([...names].sort()), Object.fromEntries(Object.entries(regions).filter(([k]) => names.has(k)))),
      sources: () => () => {},
      debounceMs: 1,
    });
    const deck: string[][] = [];
    const chart: string[][] = [];
    const offDeck = hub.subscribe((r) => deck.push(r), ["deck.waiting"]);
    await Bun.sleep(20);
    expect([asked.at(-1), deck]).toEqual([["deck.waiting"], [["*"]]]);
    hub.subscribe((r) => chart.push(r), ["chart.rows"]);
    await Bun.sleep(20);
    // Its first look: the Chart's page hears of its region once, and the Deck's of nothing.
    expect([asked.at(-1), chart, deck.length]).toEqual([["chart.rows", "deck.waiting"], [["chart.rows"]], 1]);
    regions = { ...regions, "deck.waiting": "a2", "run.1.head": "h2" };
    hub.poke();
    await Bun.sleep(20);
    expect([deck.at(-1), chart.length]).toEqual([["deck.waiting"], 1]);
    offDeck();
    hub.poke();
    await Bun.sleep(20);
    expect(asked.at(-1)).toEqual(["chart.rows"]);
    hub.stop();
  });

  test("GET /api/events subscribes for the regions the page names, the Deck's when it names none", async () => {
    const watched: (readonly string[] | undefined)[] = [];
    const hub = { gen: () => 0, poke: () => {}, stop: () => {}, subscribe: (_fn: unknown, w?: readonly string[]) => (watched.push(w), () => {}) };
    web.hub = hub;
    await firstChunks(await call("/api/events?gen=0&r=chart.rows&r=run.1.head"), 1);
    await firstChunks(await call("/api/events?gen=0"), 1);
    expect(watched[0]).toEqual(["chart.rows", "run.1.head"]);
    expect(watched[1]).toContain("deck.waiting");
  });

  test("HEAD /api/events answers with the stream's headers and subscribes nothing, however often it is asked", async () => {
    let live = 0;
    web.hub = { gen: () => 0, poke: () => {}, stop: () => {}, subscribe: () => (live++, () => live--) };
    for (let i = 0; i < 20; i++) {
      const res = await call("/api/events", { method: "HEAD" });
      expect(res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    }
    expect(live).toBe(0);
  });

  test("a stream unsubscribes on every way it can end: the page cancels it, or a send finds it closed", async () => {
    let live = 0;
    let send: (r: string[]) => void = () => {};
    const hub = { gen: () => 0, poke: () => {}, stop: () => {}, subscribe: (fn: (r: string[]) => void) => ((send = fn), live++, () => live--) };
    const cancelled = eventStream(hub, 0, new AbortController().signal).body!.getReader();
    await cancelled.read();
    expect(live).toBe(1);
    await cancelled.cancel();
    expect(live).toBe(0);
    const res = eventStream(hub, 0, new AbortController().signal);
    const reader = res.body!.getReader();
    await reader.read();
    reader.releaseLock();
    await res.body!.cancel();
    expect(live).toBe(0);
    // A send after the end changes nothing and throws nothing.
    send(["deck.waiting"]);
    expect(live).toBe(0);
  });

  test("a stream whose page goes away unsubscribes", async () => {
    let subscribed = 0;
    const hub = { gen: () => 0, poke: () => {}, stop: () => {}, subscribe: () => (subscribed++, () => subscribed--) };
    const ac = new AbortController();
    const res = eventStream(hub, 0, ac.signal);
    const reader = res.body!.getReader();
    await reader.read();
    expect(subscribed).toBe(1);
    ac.abort();
    expect(subscribed).toBe(0);
  });

  test("the supervisor and the pages share one hc events stream: each event reaches both", async () => {
    const events: TerminalEvent[] = [
      { kind: "snapshot", seq: 1, terminals: [] },
      { kind: "status", ref: { machine: null, id: "t1" }, seq: 2, status: "working", blockedKind: null, message: null, at: 1 },
    ];
    const base = fixedTerminal([]);
    const { terminal, feed } = teeEvents({ ...base, events: async function* () { yield* events; } });
    const heard: number[] = [];
    feed((e) => heard.push(e.seq));
    const read: number[] = [];
    for await (const e of terminal.events!({}, new AbortController().signal)) read.push(e.seq);
    expect([read, heard]).toEqual([[1, 2], [1, 2]]);
  });

  test("the ledger's mark moves when an event is written or a ticket changes", () => {
    registerProject("app", "/repos/app");
    const t = createTicket({ project: "app", title: "x" });
    const a = ledgerMark();
    appendEvent({ kind: "ticket.status", actor: "you", ticket_id: t.id });
    const b = ledgerMark();
    expect(b).not.toBe(a);
    getDb().run("UPDATE tickets SET updated_at = updated_at + 1 WHERE id = ?", [t.id]);
    expect(ledgerMark()).not.toBe(b);
    updateTicket(t.slug, { title: "y" });
  });

  test("a dependency v1 adds (no event, no ticket touched) moves the mark too, so Fleet's Launch hears it (S4-C review #12)", () => {
    registerProject("app", "/repos/app");
    const [a, b] = [createTicket({ project: "app", title: "a" }), createTicket({ project: "app", title: "b" })];
    const before = ledgerMark();
    getDb().run("INSERT INTO ticket_dependencies (ticket_id, depends_on_id, created_at) VALUES (?, ?, 1)", [a.id, b.id]);
    const added = ledgerMark();
    expect(added).not.toBe(before);
    getDb().run("DELETE FROM ticket_dependencies");
    expect(ledgerMark()).not.toBe(added);
  });

  test("a task added, changed or removed moves the mark: devhq task and the agents' tools write it from another process, with no event", () => {
    registerProject("app", "/repos/app");
    const t = createTicket({ project: "app", title: "x" });
    const before = ledgerMark();
    const task = createTask({ ticketSlug: t.slug, title: "Parse UTF-16" }, { now: () => 1_000 });
    const added = ledgerMark();
    expect(added).not.toBe(before);
    startTask(task.id, {}, { now: () => 2_000 });
    const started = ledgerMark();
    expect(started).not.toBe(added);
    deleteTask(task.id);
    expect(ledgerMark()).not.toBe(started);
  });

  test("a page request never waits on a transcript refresh: the keeper refreshes in the background and says when it read something", async () => {
    let refreshes = 0;
    let release: () => void = () => {};
    const cache: TranscriptStore = {
      refresh: () => (refreshes++, new Promise((r) => (release = () => r({ files: 1, read: 1, bytesRead: 10, dropped: 0, failed: [] })))),
      refreshFolders: () => {
        throw new Error("a request's folder refresh never reaches the server's cache");
      },
      chatsForFolder: () => [],
      chatsActiveSince: () => [],
      chatBySession: () => null,
      actionsOf: () => ({ actions: [], mark: "0.0" }),
      actionsMark: () => "0.0",
      caughtUp: () => true,
      close: () => {},
    };
    const keeper = transcriptKeeper(() => cache, { everyMs: 60_000, soonMs: 1 });
    let changed = 0;
    keeper.onChange(() => changed++);
    const view = keeper.view()!;
    // The view's refreshes answer at once, while the real one is still reading.
    expect(await view.refresh()).toMatchObject({ read: 0 });
    expect(await view.refreshFolders(["/w"])).toMatchObject({ read: 0 });
    expect(refreshes).toBe(1);
    release();
    await Bun.sleep(5);
    expect(changed).toBe(1);
    keeper.stop();
  });
});

describe("what the server holds", () => {
  test("fuel is read behind the pages: a store that hasn't answered is unknown, off the rail though its harness runs (acme-221), and no page waits on it; then its last reading shows", async () => {
    terminals.push(claudeTerminal({ id: "t1", status: "working", cwd: "/ws/app/x" }));
    let answer: (r: { harness: "claude" | "codex"; reading: null | { fiveHour: { usedPct: number; resetsAt: number }; week: null; at: number } }[]) => void = () => {};
    let reads = 0;
    const slow = webContext({
      backends: web.verbs.backends,
      openTranscripts: () => null,
      tidy: { doctor: () => [] },
      readFuel: () => (reads++, new Promise((r) => (answer = r))),
      supervising: true,
      regions: regionsNow,
    });
    try {
      const started = Date.now();
      const first = await (await handleRequest(new Request(`http://${HOST}/`, { headers: { host: HOST } }), LOCAL, guard, () => slow)).text();
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(first).toContain('data-region="deck.glance"');
      expect(first).not.toContain('class="rail-fuel"');
      answer([{ harness: "claude", reading: { fiveHour: { usedPct: 62, resetsAt: Date.now() + 3_600_000 }, week: null, at: Date.now() } }, { harness: "codex", reading: null }]);
      await Bun.sleep(10);
      // The live hub's next look, which reads facts afresh.
      const then = (await regionsNow(slow, new Set(["deck.glance"])))["deck.glance"];
      expect(then).toContain('<span class="gauge" style="--v:62%"><i aria-hidden="true"></i><span>claude 62% 5h</span>');
      // One read, started with the server, kept for every page since.
      expect(reads).toBe(1);
    } finally {
      slow.stop();
    }
  });

  test("the server's slow sources: nothing to show until the first read, then the last value while a new one is read", async () => {
    let n = 0;
    let now = 0;
    const read = lastKnown(async () => ++n, 1000, () => now);
    expect(() => read()).toThrow("not read yet");
    await Bun.sleep(1);
    expect(read()).toBe(1);
    now = 2000;
    expect(read()).toBe(1);
    await Bun.sleep(1);
    expect(read()).toBe(2);
  });

  test("a read that fails is tried again after a while, never on every ask, and keeps its last value meanwhile (S4-C review #7)", async () => {
    let n = 0;
    let now = 0;
    let fail = false;
    const read = lastKnown(async () => (n++, fail ? Promise.reject(new Error("no")) : n), 1000, () => now);
    expect(() => read()).toThrow("not read yet");
    await Bun.sleep(1);
    fail = true;
    now = 2000;
    expect(read()).toBe(1);
    await Bun.sleep(1);
    for (let i = 0; i < 5; i++) read();
    await Bun.sleep(1);
    expect(n).toBe(2);
    now = 2000 + 30_000;
    fail = false;
    read();
    await Bun.sleep(1);
    expect([n, read()]).toEqual([3, 3]);
  });

  test("Service down: the service is up in devhq serve, or while a watcher holds the lock, however long hc has been silent", () => {
    const home = tmpDir();
    const was = process.env.DEVHQ_HOME;
    process.env.DEVHQ_HOME = home;
    try {
      expect(serviceState(true, Date.now())).toEqual({ running: true });
      expect(serviceState(false, Date.now())).toEqual({ running: false, heardAt: null, start: "devhq watch install" });
      // A cursor alone, however fresh, is no watcher: devhq watch --once writes one and exits.
      mkdirSync(join(home, ".devhq"), { recursive: true });
      const at = Date.now() - 5_000;
      writeFileSync(join(home, ".devhq", "cursors.json"), JSON.stringify({ home: { seq: 7, at } }));
      expect(serviceState(false, Date.now())).toMatchObject({ running: false, heardAt: at });
      // A watcher holds the lock: up, and hc's long silence is its own state, not the service down.
      const got = takeWatcherLock(watcherLockFile());
      if (!("held" in got)) throw new Error("the lock should be free");
      try {
        expect(serviceState(false, Date.now())).toEqual({ running: true });
        expect(serviceState(false, Date.now() + 10 * CURSOR_FRESH_MS)).toEqual({ running: true, hcQuiet: { heardAt: at } });
      } finally {
        got.held.release();
      }
      expect(serviceState(false, Date.now()).running).toBe(false);
      // A pid file its watcher left when it was killed names no live watcher.
      writeFileSync(`${watcherLockFile()}.pid`, "999999999\n");
      expect(serviceState(false, Date.now()).running).toBe(false);
    } finally {
      if (was === undefined) delete process.env.DEVHQ_HOME;
      else process.env.DEVHQ_HOME = was;
    }
  });

  test("ruling 10: a ledger older than the code is a banner of its own, in Service down's place, whose start command would fail", () => {
    const home = tmpDir();
    const was = process.env.DEVHQ_HOME;
    process.env.DEVHQ_HOME = home;
    try {
      expect(serviceState(false, Date.now()).oldDatabase).toBeUndefined();
      // A newer devhq's files on disk while this server's connection is open: its last migration isn't in the ledger.
      getDb().run("DELETE FROM _migrations WHERE version = (SELECT MAX(version) FROM _migrations)");
      const down = serviceState(false, Date.now());
      expect(down).toMatchObject({ running: false, oldDatabase: true });
      expect(serviceState(true, Date.now())).toEqual({ running: true, oldDatabase: true });
      const frame: Frame = { service: down, canChange: true, machine: "devbox", waiting: 0 };
      const banners = bannersRegion(frame, "shell.banners", Date.now()).text;
      expect(banners).toContain("<p>This database is from an older devhq. The service won&#39;t start until you upgrade it.</p><code>devhq db migrate</code>");
      expect(banners).not.toContain("service isn't running");
    } finally {
      if (was === undefined) delete process.env.DEVHQ_HOME;
      else process.env.DEVHQ_HOME = was;
    }
  });

  test("hc quiet under a running watcher is a banner of its own; the service-down banner is for no watcher at all", () => {
    const frame = (service: Frame["service"]): Frame => ({ service, canChange: true, machine: "devbox", waiting: 0 });
    const quiet = bannersRegion(frame({ running: true, hcQuiet: { heardAt: new Date(2026, 10, 24, 14, 10).getTime() } }), "shell.banners", Date.now()).text;
    expect(quiet).toContain("Herdr isn't answering. devhq has heard nothing from it since <time");
    expect(quiet).not.toContain("service isn't running");
    expect(bannersRegion(frame({ running: true, hcQuiet: { heardAt: null } }), "shell.banners", Date.now()).text).toContain("has heard nothing from it since it started.");
    expect(bannersRegion(frame({ running: true }), "shell.banners", Date.now()).text).toBe('<div class="banners" id="banners" data-region="shell.banners"></div>');
  });

  test("M4: GitHub quiet shows a banner when GitHub stops answering (not when gh is simply logged out — Doctor covers that), and clears once it answers", () => {
    const frame = (service: Frame["service"]): Frame => ({ service, canChange: true, machine: "devbox", waiting: 0 });
    const at1410 = new Date(2026, 10, 24, 14, 10).getTime();
    const now = new Date(2026, 10, 24, 15, 0).getTime();
    const banner = (q: { loggedOut: boolean; since: number | null }) => bannersRegion(frame({ running: true, githubQuiet: q }), "shell.banners", now).text;
    expect(banner({ loggedOut: true, since: at1410 })).toBe('<div class="banners" id="banners" data-region="shell.banners"></div>');
    expect(banner({ loggedOut: false, since: at1410 })).toContain("<p>GitHub isn't answering, so reviews and pull requests haven't been checked since <time");
    expect(banner({ loggedOut: false, since: null })).toContain("<p>GitHub isn't answering, so reviews and pull requests haven't been checked.</p></div>");

    // What the poller keeps, beside the ledger, is what the service state says.
    const logout = { kind: "unauthenticated" as const, why: "gh auth login" };
    recordGitHubAnswered(at1410);
    recordGitHubFailed(logout, at1410 + 60_000);
    expect(serviceState(true, now)).not.toHaveProperty("githubQuiet");
    recordGitHubFailed(logout, at1410 + 120_000);
    expect(serviceState(true, now)).toMatchObject({ running: true, githubQuiet: { loggedOut: true, since: at1410 } });
    recordGitHubFailed({ kind: "missing", why: "gh isn't on the PATH" }, at1410 + 180_000);
    expect(serviceState(true, now)).not.toHaveProperty("githubQuiet");
    recordGitHubAnswered(at1410 + 240_000);
    expect(serviceState(true, now)).not.toHaveProperty("githubQuiet");
  });
});

describe("answering a blocked prompt from the Deck and Peek (POST /sessions/:target/respond)", () => {
  const json = { accept: "application/json" };
  const answer = async (res: Promise<Response | undefined>) => (await res)!;
  const blockedOnPlan = () => {
    const t = createTicket({ project: "app", title: "Plan the importer" });
    createRun({ ticket_id: t.id, project: "app", folder: "/ws/app/imp", harness: "claude", terminal_backend: "hc", terminal_id: "t1", launch_id: "L1", trust: "ask", started_by: "you" });
    const term = claudeTerminal({ id: "t1", status: "blocked", blockedKind: null, message: "approve plan", statusAt: Date.now() - 60_000, labels: { [RUN_LABEL]: "L1" }, cwd: "/ws/app/imp" });
    terminals.push(term);
    return { slug: t.slug, term };
  };

  test("the Blocked card and Peek draw its answers; a press sends exactly its keys or text, only on the prompt it was drawn for, and says so", async () => {
    const { slug, term } = blockedOnPlan();
    const waiting = await (await answer(call("/region/deck.waiting"))).text();
    expect(waiting).toContain(`action="/sessions/${slug}/respond" data-prompt-respond`);
    expect(waiting).toContain('<input type="hidden" name="expected_message" value="approve plan">');
    const peek = await (await answer(call(`/run/${slug}`))).text();
    expect(peek).toContain('<input type="hidden" name="back" value="/run/' + slug + '">');
    expect(peek).toContain(">Approve (Enter)</button>");

    // The script's press: keys, then a typed answer.
    const sent = await answer(post(`/sessions/${slug}/respond`, { action: "keys", keys: "enter", expected_message: "approve plan", back: "/" }, json));
    expect(sent.status).toBe(200);
    expect(await sent.json()).toEqual({ ok: true, status: "sent", toast: "Answered." });
    const text = await answer(post(`/sessions/${slug}/respond`, { action: "text", keys: "down,down", text: "Add tests first", expected_message: "approve plan" }, json));
    expect(await text.json()).toMatchObject({ ok: true, toast: "Sent your answer." });
    expect(pressed).toEqual([["t1", "enter"], ["t1", "down", "down"]]);
    expect(typed).toEqual([["t1", "Add tests first"]]);

    // Drawn for another prompt, a key no prompt takes, another site's page: nothing pressed.
    const stale = await answer(post(`/sessions/${slug}/respond`, { action: "keys", keys: "enter", expected_message: "approve Bash: rm -rf /" }, json));
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ ok: false, status: "stale", error: { message: "The prompt changed before your click landed — refreshed." } });
    const bad = await answer(post(`/sessions/${slug}/respond`, { action: "keys", keys: '["rm -rf ~"]' }, json));
    expect(bad.status).toBe(400);
    const elsewhere = await answer(post(`/sessions/${slug}/respond`, { action: "keys", keys: "enter" }, { origin: "https://evil.example" }));
    expect(elsewhere.status).toBe(403);
    expect(pressed).toHaveLength(2);

    // With scripts off: back where it came from, a refusal said there.
    const back = await answer(post(`/sessions/${slug}/respond`, { action: "keys", keys: "esc", expected_message: "approve ls", back: `/run/${slug}` }));
    expect(back.status).toBe(303);
    expect(back.headers.get("location")).toBe(`/run/${slug}?why=The+prompt+changed+before+your+click+landed+%E2%80%94+refreshed.`);
    const offsite = await answer(post(`/sessions/${slug}/respond`, { action: "keys", keys: "esc", expected_message: "approve plan", back: "https://evil.example/" }));
    expect(offsite.headers.get("location")).toBe("/");
    expect(pressed.at(-1)).toEqual(["t1", "esc"]);

    // Once it no longer waits, or for no session, nothing is pressed and the card is gone.
    term.status = "working";
    term.message = null;
    const moved = await answer(post(`/sessions/${slug}/respond`, { action: "keys", keys: "enter" }, json));
    expect(await moved.json()).toMatchObject({ ok: false, status: "not_blocked" });
    expect(await (await answer(post("/sessions/nope-9/respond", { action: "keys", keys: "enter" }, json))).json()).toMatchObject({ ok: false, status: "gone" });
    expect(pressed).toHaveLength(3);
    expect(await (await answer(call(`/run/${slug}`))).text()).not.toContain("data-prompt-respond");
  });
});

describe("acme-192: mapping a chat to a project (agent.project)", () => {
  const json = { accept: "application/json" };
  const answer = async (res: Promise<Response | undefined>) => (await res)!;
  const handChat = () => {
    registerProject("app", "/repos/app");
    registerProject("hearth", "/repos/hearth");
    const chat = claudeTerminal({ id: "t9", cwd: "/home/me", status: "idle", statusAt: Date.now() - 60_000, name: "Loose chat" });
    terminals.push(chat);
    return chat;
  };

  test("the Deck's picker maps it, the label lands on its terminal, and the sea shows it under the project; No project clears it", async () => {
    const chat = handChat();
    const mapped = (await (await answer(post("/sessions/t9/project", { project: "app" }, json))).json()) as { ok: boolean; toast: string; result: Record<string, unknown> };
    expect(mapped).toMatchObject({ ok: true, toast: "Mapped t9 to app.", result: { terminal: "t9", project: "app", was: null } });
    expect(chat.labels[PROJECT_LABEL]).toBe("app");
    const sea = await (await answer(call("/region/deck.sea"))).text();
    expect(sea).toContain('<option value="app" selected>app</option>');

    const cleared = (await (await answer(post("/sessions/t9/project", { project: "" }, json))).json()) as { ok: boolean; toast: string; result: Record<string, unknown> };
    expect(cleared).toMatchObject({ ok: true, toast: "Took t9 off app.", result: { terminal: "t9", project: null, was: "app" } });
    expect(chat.labels[PROJECT_LABEL]).toBeUndefined();

    // Without the script: the post goes back to the Deck.
    const res = await answer(post("/sessions/t9/project", { project: "hearth" }));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/?");
    expect(chat.labels[PROJECT_LABEL]).toBe("hearth");
  });

  test("the verb over HTTP: a project that isn't registered, a terminal on a ticket, and one that isn't there are refused, and nothing is labelled", async () => {
    const chat = handChat();
    const api = (terminal: string, body: Record<string, unknown>) =>
      answer(call(`/api/sessions/${encodeURIComponent(terminal)}/project`, { method: "POST", headers: { origin: `http://${HOST}`, "content-type": "application/json" }, body: JSON.stringify(body) }));

    const unknown = await api("t9", { project: "nope" });
    expect(unknown.status).toBeGreaterThanOrEqual(400);
    expect(await unknown.json()).toMatchObject({ ok: false, error: { code: "PROJECT_UNKNOWN" } });
    expect(chat.labels[PROJECT_LABEL]).toBeUndefined();

    const both = await api("t9", { project: "app", clear: true });
    expect(await both.json()).toMatchObject({ ok: false, error: { code: "USAGE" } });

    const t = createTicket({ project: "app", title: "Roast-date badge" });
    createRun({ ticket_id: t.id, project: "app", folder: "/ws/app/badge", harness: "claude", terminal_backend: "hc", terminal_id: "t1", launch_id: "L1", trust: "ask", started_by: "you" });
    terminals.push(claudeTerminal({ id: "t1", status: "working", labels: { [RUN_LABEL]: "L1" }, cwd: "/ws/app/badge" }));
    const onTicket = await api("t1", { project: "hearth" });
    expect(await onTicket.json()).toMatchObject({ ok: false, error: { code: "SESSION_NOT_MAPPABLE" } });
    expect(terminals.find((x) => x.ref.id === "t1")!.labels[PROJECT_LABEL]).toBeUndefined();

    const gone = await api("t404", { project: "app" });
    expect(await gone.json()).toMatchObject({ ok: false, error: { code: "TERMINAL_GONE" } });

    const ok = await api("t9", { project: "hearth" });
    expect(await ok.json()).toMatchObject({ ok: true, terminal: "t9", project: "hearth", was: null });
    expect(chat.labels[PROJECT_LABEL]).toBe("hearth");
  });
});
