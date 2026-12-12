/**
 * Fleet behind the guard (ui-spec 2.3, 1.5, F1): the page and its regions,
 * the `fleet` verb over HTTP, Launch posted as a form with scripts off
 * (a refusal comes back as the line beneath it), and the live hub
 * watching its regions. A temp ledger and a terminal backend over fixed
 * terminals; nothing reaches hc or a harness.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { hostname } from "os";
import { join } from "path";
import type { Terminal, TerminalFacts } from "../src/core/agents/terminal";
import { resetDbPath, setDbPath } from "../src/core/db";
import { findDevice } from "../src/core/devices";
import type { HarnessAvailability } from "../src/core/fleet";
import { readFleet } from "../src/core/fleet-read";
import { resetLogPath, setLogPath } from "../src/core/logger";
import { registerProject } from "../src/core/registry";
import { createTicket, updateTicket } from "../src/core/tickets";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { verbNamed, VERBS } from "../src/core/verbs";
import { handleRequest } from "../src/server/app";
import type { GuardContext, ServedHosts } from "../src/server/guard";
import { AVAILABLE_RETRY_MS, AVAILABLE_TTL_MS, webContext, type WebContext } from "../src/web/context";
import { changed, CSP, regionsNow, verbContext } from "../src/web/routes";
import { claudeTerminal } from "./deck-fixtures";
import { cleanupTmpDirs, tmpDir } from "./helpers";

const SERVED: ServedHosts = { names: new Set(["localhost", "127.0.0.1"]), domain: "dev.localhost", machine: "devbox" };
const guard: GuardContext = { served: SERVED, requirePairing: false, findDevice };
const LOCAL = "::ffff:127.0.0.1";
const HOST = "127.0.0.1:18558";

const AVAILABLE: HarnessAvailability[] = [
  { harness: "claude", answer: { ok: true } },
  { harness: "codex", answer: { ok: true } },
  { harness: "pi", answer: { ok: false, why: "pi isn't on the login PATH on devbox" } },
  { harness: "agy", answer: { ok: false, why: "agy isn't on the login PATH on devbox" } },
];

function fixedTerminal(terminals: TerminalFacts[]): Terminal {
  const addr = (r: { machine: string | null; id: string }) => (r.machine ? `${r.machine}/${r.id}` : r.id);
  return {
    id: "hc",
    label: "Herdr Core",
    can: { status: true, machines: true, events: false, attach: false, manageHosts: false, daemonControl: false },
    run: async () => ({ machine: null, id: "tnew" }),
    get: async (ref) => terminals.find((t) => addr(t.ref) === addr(ref)) ?? null,
    list: async () => (lists++, terminals),
    read: async () => ({ text: "", complete: true }),
    kill: async () => {},
    attachArgv: (ref) => ["hc", "attach", addr(ref)],
    machines: async () => [{ name: "win-desk", state: "unreachable" }],
    send: async () => "sent",
    interrupt: async () => {},
  };
}

let web: WebContext;
let checks = 0;
/** How many times a page's facts asked hc for its terminals. */
let lists = 0;

beforeEach(() => {
  const dir = tmpDir();
  setDbPath(join(dir, "test.db"));
  setUserConfigPath(join(dir, "config.yaml"));
  setLogPath(join(dir, "logs"));
  checks = 0;
  lists = 0;
  const hc = fixedTerminal([claudeTerminal({ id: "t8", cwd: "/home/me/notes", status: "idle", statusAt: Date.now() - 60_000 })]);
  web = webContext({
    backends: { hc, tmux: { ...hc, id: "tmux" } },
    openTranscripts: () => null,
    tidy: { doctor: () => [] },
    readFuel: async () => [],
    readAvailability: async () => (checks++, AVAILABLE),
    supervising: true,
    regions: regionsNow,
  });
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
  return handleRequest(req, LOCAL, guard, () => web);
}

const post = (path: string, fields: Record<string, string>, headers: Record<string, string> = {}) =>
  call(path, { method: "POST", headers: { origin: `http://${HOST}`, "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(fields).toString() });

/** A ticket in the ready queue, in a project whose repo isn't there, so a start of it is refused. */
function readyTicket() {
  registerProject("app", "/repos/app");
  const t = createTicket({ project: "app", title: "Map key fits a phone" });
  updateTicket(t.slug, { status: "refined" });
  return t;
}

describe("/fleet (1.3)", () => {
  test("the page, rendered on the server: every region, the machine out of reach drawn as one, the hand-started session with track it", async () => {
    readyTicket();
    const res = await call("/fleet");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toBe(CSP);
    const html = await res.text();
    expect(html).toContain("<h1>Fleet</h1>");
    for (const r of ["fleet.banners", "fleet.fuel", "fleet.room", "fleet.piers", "fleet.launch"]) expect(html).toContain(`data-region="${r}"`);
    expect(html).toContain('<section class="pier far" aria-labelledby="pier-win-desk">');
    expect(html).toContain('<a class="lnk" href="/run/t8?track=1#track">track it</a>');
    expect(html).toContain('<option value="devhq-1" selected>devhq-1 · Map key fits a phone · app</option>');
  });

  test("/region/fleet.<part> is one region's HTML, as the page drew it; an unknown part is 404", async () => {
    readyTicket();
    const launch = await (await call("/region/fleet.launch")).text();
    expect(launch.startsWith('<section class="launch" id="launch" data-region="fleet.launch"')).toBe(true);
    expect((await call("/region/fleet.nope")).status).toBe(404);
  });

  test("the live hub renders the regions a Fleet page watches (1.5)", async () => {
    const out = await regionsNow(web, new Set(["fleet.piers", "fleet.launch", "deck.glance"]));
    expect(Object.keys(out).sort()).toEqual(["deck.glance", "fleet.launch", "fleet.piers"]);
    expect(out["fleet.piers"]).toContain('data-region="fleet.piers"');
  });

  test("a burst of region fetches shares one read; the page itself reads afresh", async () => {
    await Promise.all(["fleet.fuel", "fleet.room", "fleet.piers", "fleet.launch"].map((r) => call(`/region/${r}`)));
    expect(lists).toBe(1);
    await call("/fleet");
    expect(lists).toBe(2);
  });

  test("availability is checked behind the page and kept: the first look shows each harness unchecked, never refused, and the next its answer", async () => {
    readyTicket();
    const first = await (await call("/region/fleet.launch")).text();
    expect(first).toContain('<option value="pi">pi</option>');
    await Bun.sleep(10);
    const then = await (await call("/fleet")).text();
    expect(then).toContain("<option value=\"pi\" disabled>pi · can&#39;t start: pi isn&#39;t on the login PATH on devbox</option>");
    expect(checks).toBe(1);
  });
});

describe("the fleet verb", () => {
  test("is one row of the table: devhq fleet on the command line, GET /api/fleet over HTTP", async () => {
    const verb = VERBS.find((v) => v.name === "fleet")!;
    expect([verb.cli, verb.http]).toEqual([["fleet"], { method: "GET", path: "/api/fleet" }]);
    readyTicket();
    const res = await call("/api/fleet");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; piers: { machine: { name: string; reach: string } }[]; launch: { tickets: { slug: string }[] } };
    expect(body.ok).toBe(true);
    expect(body.piers.map((p) => [p.machine.reach])).toEqual([["reachable"], ["out-of-reach"]]);
    expect(body.launch.tickets.map((t) => t.slug)).toEqual(["devhq-1"]);
  });

  test("reads the harbour from the edge as the page does: Facts, the gate, the ready queue", async () => {
    readyTicket();
    const asked: (string | null)[] = [];
    const read = await readFleet(verbContext(web, null), { memory: (machine) => (asked.push(machine), { state: "unknown", machine, freeMb: null, totalMb: null, thresholdMb: 1024, top: [], services: [], why: "stand-in" }) });
    // FL2: the gate is asked of home alone, the one machine devhq starts agents on.
    expect(read.fleet.room.machines.map((m) => [m.machine.home, m.memory.why])).toEqual([[true, "stand-in"]]);
    expect(asked).toEqual([null]);
    expect(read.fleet.launch.chosen.ticket).toBe("devhq-1");
    expect(await verbNamed("fleet").handler({}, verbContext(web, null))).toMatchObject({ launch: { chosen: { ticket: "devhq-1" } } });
  });
});

describe("Launch, posted (F1, W12)", () => {
  test("with scripts off, a refusal goes back to Fleet, its why the line beneath Launch, and nothing started", async () => {
    const t = readyTicket();
    const res = await post("/fleet/launch", { ticket: t.slug, harness: "codex", on: hostname() });
    expect(res.status).toBe(303);
    const at = new URL(res.headers.get("location")!, "http://x");
    expect(at.pathname).toBe("/fleet");
    expect(at.searchParams.get("why")).toContain("repo dir is missing");
    const page = await (await call(`${at.pathname}${at.search}`)).text();
    expect(page).toMatch(/<p class="err" role="alert">[^<]*repo dir is missing/);
  });

  test("as the page's script posts it (JSON), the refusal is its answer; a harness that isn't one is refused before anything", async () => {
    const t = readyTicket();
    const json = await post("/fleet/launch", { ticket: t.slug, harness: "claude", on: hostname() }, { accept: "application/json" });
    expect(json.status).toBe(409);
    expect(await json.json()).toMatchObject({ ok: false });
    const bad = await post("/fleet/launch", { ticket: t.slug, harness: "vim", on: hostname() }, { accept: "application/json" });
    expect(await bad.json()).toMatchObject({ ok: false, error: { code: "USAGE", field: "harness" } });
  });

  test("another site can't launch anything", async () => {
    const t = readyTicket();
    expect((await post("/fleet/launch", { ticket: t.slug }, { origin: "https://evil.example" })).status).toBe(403);
  });
});

// ── The S4-C review (impl/review-s4c-gemini.txt) ────────────────────────────

describe("the S4-C review: Fleet behind the guard", () => {
  test("a change made through this server is seen by the next region fetch, inside the moment the regions share a read (review #1)", async () => {
    const t = readyTicket();
    expect(await (await call("/region/fleet.launch")).text()).toContain(`<option value="${t.slug}"`);
    updateTicket(t.slug, { status: "done" });
    changed(web);
    expect(await (await call("/region/fleet.launch")).text()).not.toContain(`<option value="${t.slug}"`);
  });

  test("Launch posts nothing it wasn't given: a harness or machine left out is refused, and nothing starts (review #8)", async () => {
    const t = readyTicket();
    const noHarness = await post("/fleet/launch", { ticket: t.slug, on: hostname() }, { accept: "application/json" });
    expect(await noHarness.json()).toMatchObject({ ok: false, error: { code: "USAGE", field: "harness" } });
    const noMachine = await post("/fleet/launch", { ticket: t.slug, harness: "claude" }, { accept: "application/json" });
    expect(await noMachine.json()).toMatchObject({ ok: false, error: { code: "USAGE", field: "on" } });
    const chooseAgain = await post("/fleet/launch", { ticket: "", harness: "claude", on: hostname() }, { accept: "application/json" });
    expect(await chooseAgain.json()).toMatchObject({ ok: false, error: { code: "USAGE", field: "ticket" } });
  });

  test("a refusal with scripts off goes back with what he chose, and the page chooses it again (review #6)", async () => {
    const t = readyTicket();
    const res = await post("/fleet/launch", { ticket: t.slug, harness: "codex", on: hostname() });
    const at = new URL(res.headers.get("location")!, "http://x");
    expect([at.searchParams.get("ticket"), at.searchParams.get("harness"), at.searchParams.get("on")]).toEqual([t.slug, "codex", hostname()]);
    const page = await (await call(`${at.pathname}${at.search}`)).text();
    expect(page).toContain('<option value="codex" selected>');
  });

  test("one read of facts serves every page's regions the hub renders at once (review #10)", async () => {
    await regionsNow(web, new Set(["fleet.piers", "fleet.launch", "chart.rows", "deck.glance"]));
    expect(lists).toBe(1);
  });
});

describe("the availability cache (S4-C review #7)", () => {
  const PI_NO: HarnessAvailability = { harness: "pi", answer: { ok: false, why: "pi isn't on the login PATH on devbox" } };
  const PI_YES: HarnessAvailability = { harness: "pi", answer: { ok: true } };

  function kept(answers: () => HarnessAvailability[]) {
    let at = 1_000_000;
    let pokes = 0;
    const hc = fixedTerminal([]);
    const ctx = webContext({ backends: { hc, tmux: { ...hc, id: "tmux" } }, openTranscripts: () => null, tidy: { doctor: () => [] }, readFuel: async () => [], readAvailability: async () => answers(), now: () => at, regions: async () => ({}) });
    ctx.hub.poke = () => void pokes++;
    return { ctx, pokes: () => pokes, later: (ms: number) => void (at += ms), pi: async () => (await ctx.verbs.availability!()).find((a) => a.harness === "pi")!.answer };
  }

  test("each check that answers tells the live hub, so an open Fleet shows it then, not at the next tick", async () => {
    const k = kept(() => [PI_NO]);
    expect(await k.pi()).toBeNull();
    await Bun.sleep(1);
    expect(k.pokes()).toBe(1);
    expect(await k.pi()).toEqual({ ok: false, why: "pi isn't on the login PATH on devbox" });
    k.ctx.stop();
  });

  test("a no older than its time isn't held against the harness while it is checked again", async () => {
    let answer = PI_NO;
    const k = kept(() => [answer]);
    await k.pi();
    await Bun.sleep(1);
    answer = PI_YES;
    k.later(AVAILABLE_TTL_MS);
    expect(await k.pi()).toBeNull();
    await Bun.sleep(1);
    expect(await k.pi()).toEqual({ ok: true });
    expect(k.pokes()).toBe(2);
    k.ctx.stop();
  });

  test("a check that couldn't run is unchecked, not a no, and is asked again soon", async () => {
    const k = kept(() => [{ harness: "pi", answer: null }]);
    await k.pi();
    await Bun.sleep(1);
    k.later(AVAILABLE_RETRY_MS);
    await k.pi();
    await Bun.sleep(1);
    expect(k.pokes()).toBe(2);
    k.ctx.stop();
  });
});
