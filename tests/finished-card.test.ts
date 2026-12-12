/**
 * The Deck's Finished card behind the guard (design §11, W6, W12) for a run
 * in a real folder workspace whose shots/ holds two stills. The card shows
 * the newest still, its one move Mark seen, and reads the run's own
 * workspace only. A temp ledger, git fixtures, and a terminal backend over
 * fixed terminals; nothing reaches hc or GitHub.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "fs";
import { join } from "path";
import { RUN_LABEL, type Terminal, type TerminalFacts } from "../src/core/agents/terminal";
import { getDb } from "../src/core/db";
import { findDevice } from "../src/core/devices";
import { appendEvent } from "../src/core/ledger/events";
import { createRun, type Run } from "../src/core/ledger/runs";
import { resetLogPath, setLogPath } from "../src/core/logger";
import { createTicket, updateTicket, type Ticket } from "../src/core/tickets";
import { createWorkspace } from "../src/core/workspace-create";
import type { Workspace } from "../src/core/workspaces";
import { handleRequest } from "../src/server/app";
import type { GuardContext, ServedHosts } from "../src/server/guard";
import { webContext, type WebContext } from "../src/web/context";
import { regionsNow } from "../src/web/routes";
import { claudeTerminal } from "./deck-fixtures";
import { setupWorld, teardownWorld, type World } from "./workspace-fixtures";

const SERVED: ServedHosts = { names: new Set(["localhost", "127.0.0.1"]), domain: "dev.localhost", machine: "devbox" };
const guard: GuardContext = { served: SERVED, requirePairing: false, findDevice };
const LOCAL = "::ffff:127.0.0.1";
const HOST = "127.0.0.1:18805";

function fixedTerminal(terminals: TerminalFacts[]): Terminal {
  const addr = (r: { machine: string | null; id: string }) => (r.machine ? `${r.machine}/${r.id}` : r.id);
  return {
    id: "hc",
    label: "Herdr Core",
    can: { status: true, machines: true, events: false, attach: false, manageHosts: false, daemonControl: false },
    run: async () => ({ machine: null, id: "tnew" }),
    get: async (ref) => terminals.find((t) => addr(t.ref) === addr(ref)) ?? null,
    list: async () => terminals,
    read: async () => ({ text: "", complete: true }),
    kill: async () => {},
    attachArgv: (ref) => ["hc", "attach", addr(ref)],
    machines: async () => [],
    send: async () => "sent",
    interrupt: async () => {},
  };
}

let world: World;
let web: WebContext;
let terminals: TerminalFacts[];

beforeEach(() => {
  world = setupWorld();
  setLogPath(join(world.dir, "logs"));
  terminals = [];
  const hc = fixedTerminal(terminals);
  web = webContext({ backends: { hc, tmux: { ...hc, id: "tmux" } }, openTranscripts: () => null, tidy: { doctor: () => [] }, readFuel: async () => [], supervising: true, regions: regionsNow });
});

afterEach(() => {
  web.stop();
  resetLogPath();
  teardownWorld();
});

function call(path: string, o: { method?: string; headers?: Record<string, string>; body?: BodyInit } = {}) {
  const req = new Request(`http://${HOST}${path}`, { method: o.method ?? "GET", headers: { host: HOST, ...o.headers }, body: o.body, redirect: "manual" });
  return handleRequest(req, LOCAL, guard, () => web);
}

const post = (path: string, fields: Record<string, string>) =>
  call(path, { method: "POST", headers: { origin: `http://${HOST}`, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });

const events = (kind: string): number => (getDb().query("SELECT COUNT(*) AS n FROM events WHERE kind = ?").get(kind) as { n: number }).n;

interface Finished {
  ws: Workspace;
  ticket: Ticket;
  run: Run;
}

/**
 * A folder workspace of cafe; its shots/ holds before-cart.png and, newer,
 * after-cart.png; claude finished there a minute ago, asking about the cart.
 */
async function finished(o: { shots?: boolean } = {}): Promise<Finished> {
  const { repo, config } = world.project("cafe");
  const { workspace: ws } = await createWorkspace({ projectRoot: repo, config, branch: "roast" });
  if (o.shots !== false) {
    mkdirSync(join(ws.dir, "shots"), { recursive: true });
    writeFileSync(join(ws.dir, "shots", "before-cart.png"), "png");
    writeFileSync(join(ws.dir, "shots", "after-cart.png"), "png");
    const at = Date.now() / 1000;
    utimesSync(join(ws.dir, "shots", "before-cart.png"), at - 600, at - 600);
    utimesSync(join(ws.dir, "shots", "after-cart.png"), at - 60, at - 60);
  }
  const ticket = createTicket({ project: "cafe", title: "Roast-date badge" });
  updateTicket(ticket.slug, { status: "in_review" });
  const started = Date.now() - 40 * 60_000;
  // Made before its run began, as agent start makes it.
  getDb().run("UPDATE workspaces SET created_at = ? WHERE uid = ?", [new Date(started - 60_000).toISOString(), ws.uid]);
  const run = createRun({
    ticket_id: ticket.id,
    workspace_uid: ws.uid,
    project: "cafe",
    folder: ws.dir,
    harness: "claude",
    terminal_backend: "hc",
    terminal_id: "t1",
    launch_id: "L1",
    trust: "ask",
    started_by: "you",
    started_at: started,
  });
  terminals.push(claudeTerminal({ id: "t1", status: "done", statusAt: Date.now() - 60_000, message: "Badge is on. Want the cart too?", labels: { [RUN_LABEL]: "L1" }, cwd: ws.dir }));
  appendEvent({ kind: "run.finished", actor: "daemon", ticket_id: ticket.id, run_id: run.id, project: "cafe", data: { turn: 1, message: "Badge is on. Want the cart too?" }, at: Date.now() - 60_000 });
  return { ws, ticket, run };
}

/** The Finished card on the Deck, as its HTML; "" when there is none. */
async function card(): Promise<string> {
  const html = await (await call("/")).text();
  const at = html.indexOf('aria-label="Finished: Roast-date badge"');
  return at < 0 ? "" : html.slice(at, html.indexOf("</article>", at));
}

const keyIn = (html: string): string | null => /name="card" value="([^"]+)"/.exec(html)?.[1] ?? null;

describe("the Finished card (design §11, W6)", () => {
  test("its newest still as a thumbnail, and Mark seen, its one solid move; no receipt line (acme-223)", async () => {
    const f = await finished();
    const c = await card();
    expect(c).toContain(`<figure class="thumb"><img src="/shots/${f.ws.uid}/after-cart.png" alt="after cart" loading="lazy" decoding="async"><figcaption>after cart</figcaption></figure>`);
    expect(c).not.toContain("rcpt-line");
    expect(c).toContain(`<form method="post" action="/seen/${f.ticket.slug}" data-clear="Seen"><input type="hidden" name="card" value="finished:${f.run.id}:`);
    expect(c).toContain('<button type="submit" class="btn">Mark seen</button>');
    expect(c).toContain(`<h3><a href="/t/${f.ticket.slug}">Roast-date badge</a></h3>`);
    // W6: its last line asks something, so it is quoted.
    expect(c).toContain('<blockquote class="q md-body"><p>Badge is on. Want the cart too?</p></blockquote>');
    // The still is served from the workspace's shots/, fenced (ruling 7).
    const still = await call(`/shots/${f.ws.uid}/after-cart.png`);
    expect([still.status, still.headers.get("content-security-policy")]).toEqual([200, "default-src 'none'; sandbox"]);
  });

  test("with no still: no picture, its quote and move still there", async () => {
    await finished({ shots: false });
    const c = await card();
    expect(c).not.toContain("<figure");
    expect(c).toContain("Badge is on. Want the cart too?");
    expect(c).toContain(">Mark seen</button>");
  });

  test("the live hub renders the same card for a Deck that watches it (1.5)", async () => {
    const f = await finished();
    const out = await regionsNow(web, new Set(["deck.waiting"]));
    expect(out["deck.waiting"]).toContain(`/shots/${f.ws.uid}/after-cart.png`);
  });

  test("Mark seen, pressed twice, writes one mark, and the card leaves", async () => {
    const f = await finished();
    const key = keyIn(await card())!;
    await post(`/seen/${f.ticket.slug}`, { card: key });
    await post(`/seen/${f.ticket.slug}`, { card: key });
    expect(events("run.seen")).toBe(1);
    expect(await card()).toBe("");
  });

  test("a still that went is gone from the card on the next read", async () => {
    const f = await finished();
    rmSync(join(f.ws.dir, "shots", "after-cart.png"));
    // The folder's mtime moved: listShots reads it again.
    const c = await card();
    expect(c).toContain(`/shots/${f.ws.uid}/before-cart.png`);
    expect(c).not.toContain("after-cart.png");
  });
});

describe("the run's own workspace, and no other (review E4)", () => {
  test("a workspace made again at its folder for another ticket lends the card no still", async () => {
    const f = await finished();
    const other = createTicket({ project: "cafe", title: "Another ticket" });
    // registry.ts keeps the folder's uid when a workspace is made there again.
    getDb().run("UPDATE workspaces SET created_at = ?, ticket_id = ? WHERE uid = ?", [new Date().toISOString(), other.id, f.ws.uid]);
    writeFileSync(join(f.ws.dir, "shots", "theirs.png"), "png");
    const c = await card();
    expect(c).not.toContain("<figure");
  });

  test("a removed workspace whose shots/ is still on disk shows no still", async () => {
    const f = await finished();
    getDb().run("UPDATE workspaces SET removed_at = ? WHERE uid = ?", [Date.now(), f.ws.uid]);
    const c = await card();
    expect(c).not.toContain("<figure");
  });
});
