/**
 * Peek's terminal script (src/web/assets/peek-terminal.js) in the fake
 * browser, with the real xterm.js parsing what arrives (tests/peek-page.ts):
 * what the page sends, and when it opens its socket at all. The pane is the
 * server's own, for a session on the hc stand-in; the socket is the test's,
 * or a real one to a devhq server attached to the stand-in core. What only a
 * real browser shows (drawing, focus, the touch keyboard, the colour queries
 * its theme answers) is checked in one (TESTING.md).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "path";
import type { Terminal } from "@xterm/xterm";
import { hcTerminal } from "../src/core/agents/terminal-hc";
import { findDevice } from "../src/core/devices";
import { getDb, resetDbPath, setDbPath } from "../src/core/db";
import { createRun } from "../src/core/ledger/runs";
import { registerProject } from "../src/core/registry";
import { createTicket } from "../src/core/tickets";
import { resetLogPath, setLogPath } from "../src/core/logger";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { startServer } from "../src/commands/ui";
import { handleRequest } from "../src/server/app";
import type { GuardContext } from "../src/server/guard";
import { webContext, type WebContext } from "../src/web/context";
import { regionsNow } from "../src/web/routes";
import { FakeEvent, type FakeElement } from "./fake-dom";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { keyFrame, loadPeekPage, originSocket, TestSocket, type PeekPage } from "./peek-page";
import { eventually, makeStandins, type Standins } from "./standins";

const HOST = "127.0.0.1:18999";
const LOCAL = "::ffff:127.0.0.1";
const GUARD: GuardContext = { served: { names: new Set(["localhost", "127.0.0.1"]), domain: "", machine: "devbox" }, requirePairing: false, findDevice };

let standins: Standins;
let web: WebContext;

beforeEach(() => {
  const dir = tmpDir();
  setDbPath(join(dir, "test.db"));
  setUserConfigPath(join(dir, "config.yaml"));
  setLogPath(join(dir, "logs"));
  // A session he started by hand: claude in Herdr, on no ticket.
  standins = makeStandins({
    hc: { terminals: [{ address: "t1", argv: ["env", "--", "claude"], cwd: "/home/me/notes", status: { state: "idle", app: "claude-code" } }], screens: { t1: "> what next?\n" } },
  });
  const hc = hcTerminal({ env: { ...process.env, ...standins.env } });
  web = webContext({ backends: { hc, tmux: { ...hc, id: "tmux", attach: undefined } }, openTranscripts: () => null, tidy: { doctor: () => [] }, supervising: true, regions: regionsNow });
});

afterEach(() => {
  web.stop();
  resetDbPath();
  resetUserConfigPath();
  resetLogPath();
  cleanupTmpDirs();
});

/** Peek's screen region for t1, as the server renders it, with the live region the script announces in. */
async function pane(host = HOST): Promise<string> {
  const res = await handleRequest(new Request(`http://${host}/region/run.t1.screen`, { headers: { host } }), LOCAL, GUARD, () => web);
  return `<div class="sr" id="announce" aria-live="polite"></div>${await res!.text()}`;
}

/** A page holding t1 through a test socket, attached on stream 1. */
async function holding(o: Parameters<typeof loadPeekPage>[1] = {}, html?: string) {
  const page = loadPeekPage(html ?? (await pane()), o);
  page.typeHere();
  await page.fontLoaded();
  const ws = page.sockets[0] as TestSocket;
  ws.open();
  ws.hear({ kind: "attached", stream: 1, cols: 80, rows: 24 });
  return { page, ws, term: page.term()! };
}

/** Once xterm has parsed all it was handed. */
const parsedBy = (term: Terminal) => new Promise<void>((resolve) => term.write("", resolve));

/** What the terminal shows, line by line. */
const lines = (term: Terminal) => Array.from({ length: term.buffer.active.length }, (_, y) => term.buffer.active.getLine(y)!.translateToString(true)).filter(Boolean);

const decode = (b: Uint8Array) => new TextDecoder().decode(b);

// Everything a program may ask its terminal that xterm.js 6 would answer through onData, and the window reports it answers only when allowed.
const QUERIES = [
  "\x1b[c", "\x1b[0c", // DA1
  "\x1b[>c", "\x1b[>0c", // DA2
  "\x1b[=c", // DA3
  "\x1b[5n", "\x1b[6n", // DSR, the cursor's position
  "\x1b[?6n", "\x1b[?15n", // DEC's DSR
  "\x1b[4$p", "\x1b[?2026$p", "\x1b[?1049$p", // DECRQM
  "\x1b[>0q", // XTVERSION
  "\x1bP$qm\x1b\\", "\x1bP$qr\x1b\\", '\x1bP$q"q\x1b\\', // DECRQSS
  "\x1b]4;1;?\x07", "\x1b]4;2;#ff0000;3;?\x1b\\", "\x1b]10;?\x07", "\x1b]11;?\x1b\\", "\x1b]12;?\x07", "\x1b]10;#ffffff;?\x07", // colours asked for
  "\x1b[14t", "\x1b[16t", "\x1b[18t", // window reports
].join("");

describe("what the page sends: his keys, and nothing xterm says of its own (T3, T4, W22; S3-fix4 #4)", () => {
  test("a query in the agent's output gets no answer from the page: not a byte goes, and his own key still does", async () => {
    const { ws, term } = await holding();
    ws.hear(`${QUERIES}done$ `);
    await parsedBy(term);
    expect(lines(term).join("\n")).toContain("done$");
    expect(ws.keys().map(decode)).toEqual([]);
    term.input("y");
    expect(ws.keys()).toHaveLength(1);
    expect(decode(ws.keys()[0]).endsWith("y")).toBe(true);
  });

  test("a malformed colour sequence is read as far as it can be and the rest dropped: the page never writes it back to itself (S3-fix5 #4)", async () => {
    const { ws, term } = await holding();
    let writes = 0;
    const write = term.write.bind(term);
    term.write = ((data: string | Uint8Array, done?: () => void) => (writes++, write(data, done))) as typeof term.write;
    // A "?" where a colour's number goes, among colours asked for and set; a number that is no colour's; a spec with a control in it.
    ws.hear("\x1b]4;?;#ff0000\x07\x1b]4;0;?;?;#ff0000\x07\x1b]4;1;#00ff00;x;?\x07\x1b]4;999;#0000ff;2;?\x07\x1b]10;?;#ffffff\x07\x1b]11;a\x01b;?\x07after$ ");
    await parsedBy(term);
    await Bun.sleep(100);
    const settled = writes;
    await Bun.sleep(150);
    expect(writes).toBe(settled);
    expect(lines(term).join("\n")).toContain("after$");
    expect(ws.keys()).toEqual([]);
  });

  test("an Alt-click moves no cursor: xterm would send arrow keys for it", async () => {
    const { term } = await holding();
    expect(term.options.altClickMovesCursor).toBe(false);
  });

  test("two pages hold one terminal: a query in its output makes neither answer, so the one he isn't using takes no size", async () => {
    const server = startServer(0, "127.0.0.1", () => web);
    const host = `127.0.0.1:${server.port}`;
    const pages: PeekPage[] = [];
    const size = () => {
      // The stand-in keeps its state once something changed it: before the first attach there is none.
      const t = standins.hc().terminals.find((x) => x.address === "t1");
      return t ? `${t.cols}x${t.rows}` : "unknown";
    };
    try {
      const html = await pane(host);
      const Socket = originSocket(host);
      for (const [cols, rows] of [[100, 30], [120, 40]]) {
        const page = loadPeekPage(html, { Socket, host, size: { cols, rows } });
        pages.push(page);
        page.typeHere();
        await page.fontLoaded();
        // Type here takes the size: the later page holds it.
        expect(await eventually(() => size() === `${cols}x${rows}`)).toBe(true);
      }
      standins.hcOutput("t1", `${QUERIES}asked$ `);
      expect(await eventually(() => pages.every((p) => lines(p.term()!).join("\n").includes("asked$")))).toBe(true);
      await Bun.sleep(300);
      expect(standins.calls("hc").filter((c) => c.typed !== undefined)).toEqual([]);
      expect(size()).toBe("120x40");
    } finally {
      for (const p of pages) for (const s of p.sockets as WebSocket[]) s.close();
      server.stop(true);
    }
  });
});

describe("the hold starts only on a page he can see, at the pane he pressed (T5; S3-fix4 #6)", () => {
  test("a page hidden while the terminal's font loaded holds nothing: no socket, and the pane stays a reading", async () => {
    const page = loadPeekPage(await pane());
    page.typeHere();
    page.hide();
    await page.fontLoaded();
    expect(page.sockets).toHaveLength(0);
    expect(page.doc.querySelector("section.screen")!.hasAttribute("data-held")).toBe(false);
  });

  test("a pane a live update replaced while the font loaded holds nothing either", async () => {
    const html = await pane();
    const page = loadPeekPage(html);
    page.typeHere();
    const old = page.doc.querySelector("section.screen") as FakeElement;
    const fresh = page.doc.createElement("section");
    old.replaceWith(fresh);
    await page.fontLoaded();
    expect(page.sockets).toHaveLength(0);
  });

  test("on a page in view, the press holds once the font is in: the positive control", async () => {
    const page = loadPeekPage(await pane());
    page.typeHere();
    expect(page.sockets).toHaveLength(0);
    await page.fontLoaded();
    expect(page.sockets).toHaveLength(1);
    expect(page.doc.querySelector("section.screen")!.hasAttribute("data-held")).toBe(true);
    // The mark the keys and the palette stand down for (the S4-H review's 1): the terminal's alone, not a region's hold.
    expect(page.doc.querySelector("section.screen")!.hasAttribute("data-typing")).toBe(true);
  });
});

describe("what the page writes and looks up itself (S3-fix4 #10)", () => {
  test("the session's end is written as plain text: Herdr's words carry no sequence of their own", async () => {
    const { ws, term } = await holding();
    ws.hear("kept line\r\n");
    ws.hear({ kind: "ended", reason: "exited\x1b[2J\x1b[H\x1b]0;owned\x07", exitCode: 3, signal: null });
    await parsedBy(term);
    // The screen wasn't cleared, and the words are there as words.
    expect(lines(term)).toContain("kept line");
    expect(lines(term).at(-1)).toBe("[t1 exited[2J[H]0;owned 3]");
  });

  test("letting go finds its pane again by a name that needs escaping in a selector", async () => {
    const html = (await pane()).replaceAll('data-region="run.t1.screen"', 'data-region="run.t&quot;1.screen"');
    const { page } = await holding({ refresh: () => Promise.resolve() }, html);
    const letGo = page.doc.querySelector(".let-go") as FakeElement;
    for (const fn of letGo.listeners.get("click") ?? []) fn(new FakeEvent("click"));
    expect(page.doc.querySelector("section.screen")!.hasAttribute("data-typing")).toBe(false);
    await Bun.sleep(10);
    // The read came back as it was, so the reading is put back where it was.
    expect((page.doc.querySelector(".reading") as FakeElement).hidden).toBe(false);
    expect(page.doc.querySelector("[data-type-here]")!.hasAttribute("hidden")).toBe(false);
  });
});

/** The Ticket page's live terminal, for a ticket whose run is in t1, as the server renders it, with the live region the script announces in. */
async function ticketPane(host = HOST): Promise<{ html: string; slug: string }> {
  registerProject("notes", "/home/me/notes");
  const t = createTicket({ project: "notes", title: "Watch it" });
  createRun({ ticket_id: t.id, project: "notes", folder: "/home/me/notes", harness: "claude", terminal_backend: "hc", terminal_id: "t1", launch_id: "L1", trust: "ask", started_by: "you" });
  const res = await handleRequest(new Request(`http://${host}/t/${t.slug}`, { headers: { host } }), LOCAL, GUARD, () => web);
  const m = /<section class="screen t-term"[\s\S]*?<\/section>/.exec(await res!.text());
  if (!m) throw new Error("no live terminal on the Ticket page");
  return { html: `<div class="sr" id="announce" aria-live="polite"></div>${m[0]}`, slug: t.slug };
}

/** What the page sent besides credits, in order: each JSON message's type, and "key" for a key frame. */
const sentOrder = (ws: TestSocket) =>
  ws.sent.flatMap((x) => (typeof x !== "string" ? ["key"] : JSON.parse(x).type === "credit" ? [] : [JSON.parse(x).type as string]));

const typedEvents = () => (getDb().query("SELECT COUNT(*) AS n FROM events WHERE kind = 'run.typed'").get() as { n: number }).n;

describe("the Ticket page's live terminal: it connects by itself to watch, and sends nothing until he types (acme-226; T3, T5)", () => {
  const state = (page: PeekPage) => page.doc.querySelector("[data-term-state]")!.textContent;
  const footer = (page: PeekPage) => page.doc.querySelector("[data-foot]")!.textContent;

  test("in view, it connects once its font is in; its hold asks to watch, and no key, focus or size goes, whatever the agent's output asks", async () => {
    const { html, slug } = await ticketPane();
    const page = loadPeekPage(html, { size: { cols: 100, rows: 30 } });
    expect(page.sockets).toHaveLength(0);
    await page.fontLoaded();
    expect(page.sockets).toHaveLength(1);
    const ws = page.sockets[0] as TestSocket;
    expect(ws.url).toBe(`ws://127.0.0.1:18999/run/${slug}/terminal`);
    ws.open();
    ws.hear({ kind: "attached", stream: 1, cols: 120, rows: 40 });
    ws.hear(`${QUERIES}watching$ `);
    const term = page.term()!;
    await parsedBy(term);
    await Bun.sleep(30);
    expect(lines(term).join("\n")).toContain("watching$");
    expect(ws.keys()).toEqual([]);
    expect(sentOrder(ws)).toEqual(["hold"]);
    expect(ws.json()[0]).toMatchObject({ type: "hold", cols: 100, rows: 30, watch: true });
    // Drawn at the terminal's own size, taken from no one.
    expect([term.cols, term.rows]).toEqual([120, 40]);
    const section = page.doc.querySelector("section.t-term")!;
    expect([section.hasAttribute("data-typing"), section.classList.contains("held")]).toEqual([false, false]);
    expect(state(page)).toBe("Live");
    expect(footer(page)).toBe("Watching live. Nothing reaches the agent until you click into it and type.");
  });

  test("his first key takes it: its focus and size go before the key, for the stream it was typed for", async () => {
    const { html } = await ticketPane();
    const page = loadPeekPage(html, { size: { cols: 100, rows: 30 } });
    await page.fontLoaded();
    const ws = page.sockets[0] as TestSocket;
    ws.open();
    ws.hear({ kind: "attached", stream: 1, cols: 120, rows: 40 });
    page.term()!.input("y");
    expect(sentOrder(ws)).toEqual(["hold", "focus", "resize", "key"]);
    expect(ws.json().filter((m) => m.type === "focus" || m.type === "resize")).toEqual([{ type: "focus", focused: true }, { type: "resize", cols: 100, rows: 30 }]);
    expect(ws.keys()).toEqual([keyFrame(1, "y")]);
    expect(page.doc.querySelector("section.t-term")!.classList.contains("held")).toBe(true);
    expect(state(page)).toBe("Typing");
    expect(footer(page)).toStartWith("Every key goes to the agent.");
    // Taken once: the next key is a key alone.
    page.term()!.input("z");
    expect(sentOrder(ws)).toEqual(["hold", "focus", "resize", "key", "key"]);
  });

  test("loaded in a tab not shown, it connects nothing until shown; hidden while it watches, it lets go, and watches again once shown", async () => {
    const { html } = await ticketPane();
    const page = loadPeekPage(html, { hidden: true });
    await page.fontLoaded();
    expect(page.sockets).toHaveLength(0);
    page.show();
    await page.fontLoaded();
    expect(page.sockets).toHaveLength(1);
    const first = page.sockets[0] as TestSocket;
    first.open();
    first.hear({ kind: "attached", stream: 1, cols: 80, rows: 24 });
    page.hide();
    expect(first.readyState).toBe(TestSocket.CLOSED);
    expect(state(page)).toBe("Not connected");
    expect(footer(page)).toBe("Disconnected: the page was hidden. Not connected. Reconnect to watch it live.");
    expect(page.doc.querySelector("section.t-term .term")).toBeNull();
    page.show();
    await page.fontLoaded();
    expect(page.sockets).toHaveLength(2);
    expect(first.keys()).toEqual([]);
  });

  test("Let go disconnects it until he presses Reconnect, whatever the page does meanwhile; the connection dropping says so", async () => {
    const { html } = await ticketPane();
    const page = loadPeekPage(html);
    await page.fontLoaded();
    const ws = page.sockets[0] as TestSocket;
    ws.open();
    const toggle = page.doc.querySelector("[data-term-toggle]")!;
    expect([toggle.textContent, toggle.hidden]).toEqual(["Let go", false]);
    page.click(toggle);
    expect(ws.readyState).toBe(TestSocket.CLOSED);
    expect([state(page), toggle.textContent, footer(page)]).toEqual(["Not connected", "Reconnect", "Not connected. Reconnect to watch it live."]);
    page.hide();
    page.show();
    await page.fontLoaded();
    expect(page.sockets).toHaveLength(1);
    page.click(toggle);
    await page.fontLoaded();
    expect(page.sockets).toHaveLength(2);
    const again = page.sockets[1] as TestSocket;
    again.open();
    expect(again.json()[0]).toMatchObject({ type: "hold", watch: true });
    again.close();
    expect(footer(page)).toBe("Disconnected: the connection to devhq dropped. Not connected. Reconnect to watch it live.");
  });

  test("the session ending leaves what it showed in view, with no Reconnect", async () => {
    const { html } = await ticketPane();
    const page = loadPeekPage(html);
    await page.fontLoaded();
    const ws = page.sockets[0] as TestSocket;
    ws.open();
    ws.hear({ kind: "attached", stream: 1, cols: 80, rows: 24 });
    ws.hear("last words\r\n");
    ws.hear({ kind: "ended", reason: "exited", exitCode: 0, signal: null });
    await parsedBy(page.term()!);
    expect(lines(page.term()!)).toContain("last words");
    expect(state(page)).toBe("Ended");
    expect(page.doc.querySelector("[data-term-toggle]")!.hidden).toBe(true);
  });

  test("Peek's pane, with no data-auto-connect, still connects nothing until Type here", async () => {
    const page = loadPeekPage(await pane());
    await page.fontLoaded();
    await Bun.sleep(10);
    expect(page.sockets).toHaveLength(0);
    page.typeHere();
    await page.fontLoaded();
    expect(page.sockets).toHaveLength(1);
  });

  test("through a real socket: watching takes the size from no other viewer and writes no logbook line; his first key takes the size, writes the one line and reaches the agent", async () => {
    const server = startServer(0, "127.0.0.1", () => web);
    const host = `127.0.0.1:${server.port}`;
    const pages: PeekPage[] = [];
    const size = () => {
      const t = standins.hc().terminals.find((x) => x.address === "t1");
      return t ? `${t.cols}x${t.rows}` : "unknown";
    };
    try {
      const Socket = originSocket(host);
      // Another viewer has it: Peek, held at 120x40.
      const peek = loadPeekPage(await pane(host), { Socket, host, size: { cols: 120, rows: 40 } });
      pages.push(peek);
      peek.typeHere();
      await peek.fontLoaded();
      // Wait for Peek's hold to finish attaching (both its resize in hc and its own run.typed event).
      expect(await eventually(() => size() === "120x40" && typedEvents() === 1)).toBe(true);
      const typedBefore = typedEvents();

      const { html } = await ticketPane(host);
      const watcher = loadPeekPage(html, { Socket, host, size: { cols: 101, rows: 31 } });
      pages.push(watcher);
      await watcher.fontLoaded();
      const shown = (text: string) => () => lines(watcher.term()!).join("\n").includes(text);
      // Attached: its first paint is the screen as it stands, then what the agent prints.
      expect(await eventually(shown("what next?"))).toBe(true);
      standins.hcOutput("t1", "watched$ ");
      expect(await eventually(shown("watched$"))).toBe(true);
      await Bun.sleep(200);
      expect(size()).toBe("120x40");
      expect(typedEvents()).toBe(typedBefore);
      expect(standins.calls("hc").filter((c) => c.typed !== undefined)).toEqual([]);

      watcher.term()!.input("x");
      expect(await eventually(() => size() === "101x31")).toBe(true);
      expect(await eventually(() => typedEvents() === typedBefore + 1)).toBe(true);
      expect(await eventually(() => standins.calls("hc").some((c) => c.typed !== undefined))).toBe(true);
    } finally {
      for (const p of pages) for (const s of p.sockets as WebSocket[]) s.close();
      server.stop(true);
    }
  });
});

describe("keys across a reconnect (T7; S3-fix4 #5)", () => {
  const press = (b: FakeElement) => {
    for (const fn of b.listeners.get("click") ?? []) fn(new FakeEvent("click"));
  };

  test("each key goes after the stream it was typed for", async () => {
    const { ws, term } = await holding();
    term.input("y");
    ws.hear({ kind: "attached", stream: 2, cols: 80, rows: 24 });
    term.input("z");
    expect(ws.keys()).toEqual([keyFrame(1, "y"), keyFrame(2, "z")]);
  });

  test("while Herdr has no stream for him, the key row is disabled and nothing he presses or types goes; attached again, keys go for the new stream", async () => {
    const { page, ws, term } = await holding({ touch: true });
    const keys = page.doc.querySelectorAll(".keyrow button");
    expect(keys.map((k) => k.getAttribute("aria-label"))).toEqual(["Control C, interrupt", "Escape", "Tab", "Left arrow", "Down arrow", "Up arrow", "Right arrow", "Enter"]);
    expect(keys.some((k) => k.disabled)).toBe(false);
    for (const why of ["lost", "herdr"]) {
      ws.hear({ kind: "waiting", why });
      expect(keys.every((k) => k.disabled)).toBe(true);
      press(keys[0]);
      press(keys[7]);
      term.input("x");
      expect(ws.keys()).toEqual([]);
    }
    ws.hear({ kind: "attached", stream: 2, cols: 80, rows: 24 });
    expect(keys.some((k) => k.disabled)).toBe(false);
    press(keys[0]);
    expect(ws.keys()).toEqual([keyFrame(2, "\x03")]);
  });

  const footer = (page: PeekPage) => page.doc.querySelector("[data-foot]")!.textContent;

  test("until Herdr has attached it, the page is paused and says so: nothing he types or presses goes (S3-fix5 #5)", async () => {
    const page = loadPeekPage(await pane(), { touch: true });
    page.typeHere();
    await page.fontLoaded();
    const ws = page.sockets[0] as TestSocket;
    ws.open();
    const keys = page.doc.querySelectorAll(".keyrow button");
    expect(keys.every((k) => k.disabled)).toBe(true);
    expect(footer(page)).toBe("Asking Herdr for the terminal.");
    page.term()!.input("x");
    press(keys[7]);
    expect(ws.keys()).toEqual([]);
    ws.hear({ kind: "attached", stream: 1, cols: 80, rows: 24 });
    expect(keys.some((k) => k.disabled)).toBe(false);
    expect(footer(page)).toStartWith("Every key goes to the agent.");
    page.term()!.input("y");
    expect(ws.keys()).toEqual([keyFrame(1, "y")]);
  });

  test("keys the server couldn't pass on are said to have gone nowhere, so he types them again; his next key that goes takes the words back (S3-fix5 #5)", async () => {
    const { page, ws, term } = await holding();
    ws.hear({ kind: "dropped", stream: 1, bytes: 3 });
    expect(footer(page)).toBe("What you just typed didn't reach the agent: Herdr's terminal changed under it. Type it again.");
    term.input("a");
    expect(footer(page)).toStartWith("Every key goes to the agent.");
    // While it waits, the words say both.
    ws.hear({ kind: "waiting", why: "herdr" });
    ws.hear({ kind: "dropped", stream: 1, bytes: 1 });
    expect(footer(page)).toBe("Herdr went away. devhq is asking it again. What you just typed didn't reach the agent: Herdr's terminal changed under it. Type it again.");
  });
});
