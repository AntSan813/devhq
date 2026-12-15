/**
 * Peek's terminal socket (ui-spec 2.6.1, T10): who may open one, what it
 * carries, and the logbook's line for each hold (T9). The terminal is the
 * stand-in core's, speaking hc's frames (tests/standins/hc.ts); no test
 * here reaches the real hc.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "path";
import { ensureChromeToken, pinChromeOrigin } from "../src/core/chrome-token";
import { createPairingCode, findDevice, redeemPairingCode, revokeDevice } from "../src/core/devices";
import { hcTerminal } from "../src/core/agents/terminal-hc";
import { getDb, setDbPath, resetDbPath } from "../src/core/db";
import { eventsSince } from "../src/core/ledger/events";
import { createRun } from "../src/core/ledger/runs";
import { setLogPath, resetLogPath } from "../src/core/logger";
import { registerProject } from "../src/core/registry";
import { createTicket } from "../src/core/tickets";
import { setUserConfigPath, resetUserConfigPath } from "../src/core/user-config";
import { startServer } from "../src/commands/ui";
import { handleRequest } from "../src/server/app";
import { checkUpgrade, DEVICE_COOKIE, isOwnOrigin, type GuardContext, type ServedHosts } from "../src/server/guard";
import { webContext, type WebContext } from "../src/web/context";
import { regionsNow } from "../src/web/routes";
import { holdAsk, terminalPath, terminalSocketHandler, type TerminalSocket } from "../src/web/terminal-socket";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { keyFrame } from "./peek-page";
import { eventually, makeStandins, type Standins } from "./standins";
import type { HcFixture } from "./standins/hc";

const SERVED: ServedHosts = { names: new Set(["localhost", "127.0.0.1", "[::1]", "devbox", "192.168.0.10"]), domain: "dev.localhost", machine: "devbox" };
const PAIRING_OFF: GuardContext = { served: SERVED, requirePairing: false, findDevice };
const PAIRING_ON: GuardContext = { ...PAIRING_OFF, requirePairing: true };
const LOCAL = "::ffff:127.0.0.1";
const PHONE = "::ffff:192.168.0.20";
const HOST = "192.168.0.10:18558";

let standins: Standins;
let web: WebContext;

const HC: HcFixture = {
  terminals: [
    // A session he started by hand: claude in Herdr, on no ticket.
    { address: "t1", argv: ["env", "--", "claude"], cwd: "/home/me/notes", status: { state: "idle", app: "claude-code" } },
    // A run's, on a ticket.
    { address: "t2", argv: ["env", "--", "claude"], cwd: "/ws/app/1", status: { state: "working", app: "claude-code" }, labels: { "devhq.run": "L2" } },
  ],
  screens: { t1: "> what next?\n", t2: "Working…\n" },
};

beforeEach(() => {
  const dir = tmpDir();
  setDbPath(join(dir, "test.db"));
  setUserConfigPath(join(dir, "config.yaml"));
  setLogPath(join(dir, "logs"));
  standins = makeStandins({ hc: HC });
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

/** An upgrade asked of the dashboard, with what reached the upgrade (nothing, when it was refused before). */
async function ask(o: { host?: string; origin?: string | null; from?: string; ctx?: GuardContext; path?: string; cookie?: string }) {
  const host = o.host ?? HOST;
  const headers: Record<string, string> = { host, upgrade: "websocket", connection: "Upgrade" };
  if (o.origin !== null) headers.origin = o.origin ?? `http://${host}`;
  if (o.cookie) headers.cookie = o.cookie;
  const upgraded: unknown[] = [];
  const res = await handleRequest(new Request(`http://${host}${o.path ?? terminalPath("t1")}`, { headers }), o.from ?? PHONE, o.ctx ?? PAIRING_OFF, () => web, (data) => {
    upgraded.push(data);
    return true;
  });
  return { res, upgraded };
}

describe("who may open a terminal socket (T10)", () => {
  test("the page's own origin, on a served host, upgrades: from any device on the network while pairing is off (#34)", async () => {
    const { res, upgraded } = await ask({});
    expect(res).toBeUndefined();
    expect(upgraded).toHaveLength(1);
    expect(upgraded[0]).toMatchObject({ target: "t1", ref: { machine: null, id: "t1" } });
  });

  test("a cross-origin upgrade is refused before it upgrades: a browser applies no same-origin rule to a WebSocket", async () => {
    for (const origin of ["http://evil.example", "null", "http://192.168.0.10:9999", "http://localhost:18558", "file://"]) {
      const { res, upgraded } = await ask({ origin });
      expect([res?.status, upgraded.length, (await res!.json()).reason]).toEqual([403, 0, "cross_origin"]);
    }
  });

  test("a missing Origin is refused, even from this machine: the upgrade is a GET, which the plain guard lets through", async () => {
    for (const from of [PHONE, LOCAL]) {
      const { res, upgraded } = await ask({ origin: null, from });
      expect([res?.status, upgraded.length, (await res!.json()).reason]).toEqual([403, 0, "origin_missing"]);
    }
  });

  test("a wrong Host is refused, its Origin matching or not: that is DNS rebinding", async () => {
    for (const origin of ["http://evil.example:18558", undefined]) {
      const { res, upgraded } = await ask({ host: "evil.example:18558", origin });
      expect([res?.status, upgraded.length, (await res!.json()).reason]).toEqual([403, 0, "host_not_allowed"]);
    }
  });

  test("with require_pairing on, a device must be paired, as for every change; this machine needn't be", async () => {
    const refused = await ask({ ctx: PAIRING_ON });
    expect([refused.res?.status, refused.upgraded.length, (await refused.res!.json()).reason]).toEqual([403, 0, "not_paired"]);
    expect((await ask({ ctx: PAIRING_ON, from: LOCAL, host: "127.0.0.1:18558" })).upgraded).toHaveLength(1);
    const { code } = createPairingCode();
    const paired = redeemPairingCode(code, "phone");
    if (!paired.ok) throw new Error("pairing failed");
    const { upgraded } = await ask({ ctx: PAIRING_ON, cookie: `${DEVICE_COOKIE}=${paired.token}` });
    expect(upgraded).toHaveLength(1);
    expect(upgraded[0]).toMatchObject({ device: { id: paired.device.id } });
  });

  test("Origin is the page's own exactly: its scheme, name and port", () => {
    expect(isOwnOrigin("http://192.168.0.10:18558", "192.168.0.10:18558", "http")).toBe(true);
    expect(isOwnOrigin("HTTP://DevBox:8558", "devbox:8558", "http")).toBe(true);
    expect(isOwnOrigin("https://ui.x.dev.localhost", "ui.x.dev.localhost", "https")).toBe(true);
    expect(isOwnOrigin("http://192.168.0.10", "192.168.0.10:18558", "http")).toBe(false);
    expect(isOwnOrigin("http://192.168.0.10:18558/", "192.168.0.10:18558", "http")).toBe(false);
    expect(checkUpgrade(new Request("http://devbox:8558/", { headers: { host: "devbox:8558", origin: "http://devbox:8558" } }), PHONE, PAIRING_OFF)).toEqual({ allowed: true, device: null });
  });

  test("Origin's scheme is the request's own: http served directly, https only over TLS or through a proxy on this machine that says so (S3-fix4 #9)", () => {
    const upgrade = (url: string, origin: string, from: string, headers: Record<string, string> = {}) =>
      checkUpgrade(new Request(url, { headers: { host: new URL(url).host, origin, ...headers } }), from, PAIRING_OFF);
    const HTTPS = { "x-forwarded-proto": "https", "x-forwarded-for": "192.168.0.20" };
    // Served directly over http: an https page at the same name is another origin.
    expect(upgrade("http://devbox:8558/", "https://devbox:8558", PHONE)).toMatchObject({ allowed: false, reason: "cross_origin" });
    // Over TLS: only the https page.
    expect(upgrade("https://devbox:8558/", "https://devbox:8558", PHONE)).toEqual({ allowed: true, device: null });
    expect(upgrade("https://devbox:8558/", "http://devbox:8558", PHONE)).toMatchObject({ allowed: false, reason: "cross_origin" });
    // Through Caddy on this machine, which says https: the https page, never an http one (an injected page on port 80).
    expect(upgrade("http://ui.x.dev.localhost/", "https://ui.x.dev.localhost", LOCAL, HTTPS)).toEqual({ allowed: true, device: null });
    expect(upgrade("http://ui.x.dev.localhost/", "http://ui.x.dev.localhost", LOCAL, HTTPS)).toMatchObject({ allowed: false, reason: "cross_origin" });
    // A device on the network saying https is no proxy of this machine's: the request's own scheme holds.
    expect(upgrade("http://devbox:8558/", "https://devbox:8558", PHONE, HTTPS)).toMatchObject({ allowed: false, reason: "cross_origin" });
  });

  test("a terminal devhq can't type into, or nothing by that name, is refused without an upgrade (T8)", async () => {
    registerProject("app", "/repos/app");
    const t = createTicket({ project: "app", title: "In tmux" });
    createRun({ ticket_id: t.id, project: "app", folder: "/ws/app/1", harness: "claude", terminal_backend: "tmux", terminal_id: "t2", launch_id: "L2", trust: "ask", started_by: "you" });
    const tmux = await ask({ path: terminalPath(t.slug) });
    expect([tmux.res?.status, tmux.upgraded.length, await tmux.res!.text()]).toEqual([409, 0, "devhq can't type into this one: it runs in tmux, not Herdr."]);
    const none = await ask({ path: terminalPath("nope") });
    expect([none.res?.status, none.upgraded.length]).toEqual([404, 0]);
  });

  test("a plain GET of the socket's path is no upgrade", async () => {
    const res = await handleRequest(new Request(`http://${HOST}${terminalPath("t1")}`, { headers: { host: HOST, origin: `http://${HOST}` } }), PHONE, PAIRING_OFF, () => web);
    expect(res!.status).toBe(426);
  });
});

describe("the hold's first message, checked (it comes over the network)", () => {
  test("its size within bounds and its colours as #rrggbb, or nothing taken", () => {
    expect(holdAsk({ cols: 120, rows: 40, display: { fg: "#eaf2f5", bg: "#10181c", cursor: "#f5e8b4", cell: [8, 17] } }, null)).toEqual({
      cols: 120, rows: 40, history: 1000, display: { fg: "#eaf2f5", bg: "#10181c", cursor: "#f5e8b4", cell: [8, 17] }, caller: null,
    });
    expect(holdAsk({ cols: 120, rows: 40, display: { fg: "red;", cell: [0, 9e9] } }, "t9")).toMatchObject({ display: { fg: null, bg: null, cursor: null, cell: null }, caller: "t9" });
    expect(holdAsk({ cols: 0, rows: 40 }, null)).toBeNull();
    expect(holdAsk({ cols: 1e6, rows: 40 }, null)).toBeNull();
    expect(holdAsk({ cols: "80", rows: 24 }, null)).toBeNull();
  });
});

describe("a held terminal over a real socket", () => {
  test("Type here's socket attaches, passes his keys and nothing else, credits what the page took in, logs the hold once and never what he typed, and lets go on close", async () => {
    registerProject("app", "/repos/app");
    const t = createTicket({ project: "app", title: "Weekly planner" });
    createRun({ ticket_id: t.id, project: "app", folder: "/ws/app/1", harness: "claude", terminal_backend: "hc", terminal_id: "t2", launch_id: "L2", trust: "ask", started_by: "you" });
    const server = startServer(0, "127.0.0.1", () => web);
    const host = `127.0.0.1:${server.port}`;
    try {
      const ws = new WebSocket(`ws://${host}${terminalPath(t.slug)}`, { headers: { origin: `http://${host}` } } as unknown as string[]);
      ws.binaryType = "arraybuffer";
      const notes: { kind: string; stream?: number }[] = [];
      let painted = "";
      ws.onmessage = (e) => {
        if (typeof e.data === "string") notes.push(JSON.parse(e.data));
        else painted += new TextDecoder().decode(new Uint8Array(e.data as ArrayBuffer));
      };
      await new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = reject)));
      // Nothing is attached, and nothing typed, until the page asks to hold it.
      await Bun.sleep(100);
      expect(standins.calls("hc").filter((c) => c.argv[0] === "connect")).toEqual([]);
      ws.send(JSON.stringify({ type: "hold", cols: 100, rows: 30, display: { fg: "#eaf2f5", bg: "#10181c", cursor: "#f5e8b4", cell: [8, 17] } }));
      expect(await eventually(() => notes.some((n) => n.kind === "attached"))).toBe(true);
      expect(await eventually(() => painted.includes("Working…"))).toBe(true);
      ws.send(JSON.stringify({ type: "focus", focused: true }));
      ws.send(JSON.stringify({ type: "resize", cols: 110, rows: 32 }));
      ws.send(keyFrame(1, "yes\r"));
      ws.send(JSON.stringify({ type: "credit", stream: 1, bytes: 20 }));
      const connect = () => standins.calls("hc").filter((c) => c.argv[0] === "connect");
      expect(await eventually(() => connect().some((c) => c.typed === "yes\r"))).toBe(true);
      expect(await eventually(() => connect().some((c) => c.credited !== undefined))).toBe(true);
      expect(await eventually(() => standins.hc().terminals.find((x) => x.address === "t2")!.cols === 110)).toBe(true);
      expect(connect().filter((c) => c.typed !== undefined).map((c) => c.typed)).toEqual(["yes\r"]);
      // T9: one line in the logbook for the hold, naming whose session it was, and none of what he typed.
      const typed = eventsSince(0).filter((e) => e.kind === "run.typed");
      expect(typed).toHaveLength(1);
      expect(typed[0]).toMatchObject({ actor: "you", ticket_id: t.id, project: "app" });
      expect(JSON.parse(typed[0].data)).toEqual({ terminal: "t2", harness: "claude" });
      ws.close();
      expect(await eventually(() => (standins.hc().viewers ?? []).length === 0)).toBe(true);
      expect(standins.hc().terminals.find((x) => x.address === "t2")!.state).toBe("live");
    } finally {
      server.stop(true);
    }
  });

  test("a second hold while the first is attaching starts nothing: one attach, one logbook line, and closing the socket leaves no hc connect running (S3-fix4 #3)", async () => {
    const server = startServer(0, "127.0.0.1", () => web);
    const host = `127.0.0.1:${server.port}`;
    try {
      const ws = new WebSocket(`ws://${host}${terminalPath("t1")}`, { headers: { origin: `http://${host}` } } as unknown as string[]);
      const notes: { kind: string }[] = [];
      ws.onmessage = (e) => typeof e.data === "string" && notes.push(JSON.parse(e.data));
      await new Promise((resolve) => (ws.onopen = resolve));
      const hold = JSON.stringify({ type: "hold", cols: 80, rows: 24 });
      ws.send(hold);
      ws.send(hold);
      expect(await eventually(() => notes.some((n) => n.kind === "attached"))).toBe(true);
      await Bun.sleep(300);
      expect(standins.calls("hc").filter((c) => c.argv[0] === "connect" && c.attached)).toHaveLength(1);
      expect(notes.filter((n) => n.kind === "attached")).toHaveLength(1);
      expect(eventsSince(0).filter((e) => e.kind === "run.typed")).toHaveLength(1);
      ws.close();
      expect(await eventually(() => standins.liveConnects().length === 0, 3_000)).toBe(true);
      expect(standins.hc().viewers ?? []).toEqual([]);
    } finally {
      server.stop(true);
    }
  });

  test("keys go for the stream they were typed for: a frame for a stream lost meanwhile reaches no new shell, and a frame too short to name one is nothing (S3-fix4 #5)", async () => {
    const server = startServer(0, "127.0.0.1", () => web);
    const host = `127.0.0.1:${server.port}`;
    try {
      const ws = new WebSocket(`ws://${host}${terminalPath("t1")}`, { headers: { origin: `http://${host}` } } as unknown as string[]);
      const notes: { kind: string; stream?: number }[] = [];
      ws.onmessage = (e) => typeof e.data === "string" && notes.push(JSON.parse(e.data));
      await new Promise((resolve) => (ws.onopen = resolve));
      ws.send(JSON.stringify({ type: "hold", cols: 80, rows: 24 }));
      expect(await eventually(() => notes.some((n) => n.kind === "attached" && n.stream === 1))).toBe(true);
      standins.loseHcTerminal("t1");
      expect(await eventually(() => notes.some((n) => n.kind === "waiting"))).toBe(true);
      standins.restartHcTerminal("t1", "fresh$ ");
      expect(await eventually(() => notes.some((n) => n.kind === "attached" && n.stream === 2))).toBe(true);
      ws.send(keyFrame(1, "old\r"));
      ws.send(new Uint8Array([2, 0, 0]));
      ws.send(keyFrame(2, "new\r"));
      const typed = () => standins.calls("hc").filter((c) => c.typed !== undefined).map((c) => c.typed);
      expect(await eventually(() => typed().includes("new\r"))).toBe(true);
      await Bun.sleep(150);
      expect(typed()).toEqual(["new\r"]);
      ws.close();
    } finally {
      server.stop(true);
    }
  });

  test("a key that comes while the hold is still attaching goes nowhere, and the socket says so (S3-fix5 #5)", async () => {
    standins.script("hc", { ...HC, attach: { delayMs: 400 } });
    const server = startServer(0, "127.0.0.1", () => web);
    const host = `127.0.0.1:${server.port}`;
    try {
      const ws = new WebSocket(`ws://${host}${terminalPath("t1")}`, { headers: { origin: `http://${host}` } } as unknown as string[]);
      const notes: Record<string, unknown>[] = [];
      ws.onmessage = (e) => typeof e.data === "string" && notes.push(JSON.parse(e.data));
      await new Promise((resolve) => (ws.onopen = resolve));
      ws.send(JSON.stringify({ type: "hold", cols: 80, rows: 24 }));
      await Bun.sleep(100);
      ws.send(keyFrame(1, "early\r"));
      expect(await eventually(() => notes.some((n) => n.kind === "dropped"))).toBe(true);
      expect(notes.find((n) => n.kind === "dropped")).toEqual({ kind: "dropped", stream: 1, bytes: 6 });
      expect(await eventually(() => notes.some((n) => n.kind === "attached"))).toBe(true);
      await Bun.sleep(100);
      expect(standins.calls("hc").filter((c) => c.typed !== undefined)).toEqual([]);
      ws.close();
    } finally {
      server.stop(true);
    }
  });

  test("the session ending is said on the socket, which then closes", async () => {
    const server = startServer(0, "127.0.0.1", () => web);
    const host = `127.0.0.1:${server.port}`;
    try {
      const ws = new WebSocket(`ws://${host}${terminalPath("t1")}`, { headers: { origin: `http://${host}` } } as unknown as string[]);
      const notes: Record<string, unknown>[] = [];
      let closed = false;
      ws.onmessage = (e) => typeof e.data === "string" && notes.push(JSON.parse(e.data));
      ws.onclose = () => (closed = true);
      await new Promise((resolve) => (ws.onopen = resolve));
      ws.send(JSON.stringify({ type: "hold", cols: 80, rows: 24 }));
      expect(await eventually(() => notes.some((n) => n.kind === "attached"))).toBe(true);
      standins.endHcTerminal("t1", { reason: "exited", exitCode: 0 });
      expect(await eventually(() => closed)).toBe(true);
      expect(notes.at(-1)).toEqual({ kind: "ended", reason: "exited", exitCode: 0, signal: null });
    } finally {
      server.stop(true);
    }
  });

  test("malformed non-object JSON frames (such as null) and oversized frames close the socket without crashing serve", async () => {
    const server = startServer(0, "127.0.0.1", () => web);
    const host = `127.0.0.1:${server.port}`;
    try {
      for (const bad of ["null", "[]", "42", "not-json"]) {
        const ws = new WebSocket(`ws://${host}${terminalPath("t1")}`, { headers: { origin: `http://${host}` } } as unknown as string[]);
        let closeCode: number | null = null;
        ws.onclose = (e) => (closeCode = e.code);
        await new Promise((resolve) => (ws.onopen = resolve));
        ws.send(bad);
        expect(await eventually(() => closeCode !== null)).toBe(true);
        expect(closeCode).toBe(1003);
      }

      // Oversized terminal frame (> 1 MiB) closes cleanly with 1009, while large normal pastes (e.g. 70 KiB) are accepted.
      const big = new WebSocket(`ws://${host}${terminalPath("t1")}`, { headers: { origin: `http://${host}` } } as unknown as string[]);
      let bigCode: number | null = null;
      big.onclose = (e) => (bigCode = e.code);
      await new Promise((resolve) => (big.onopen = resolve));
      big.send("x".repeat(1024 * 1024 + 64));
      expect(await eventually(() => bigCode !== null)).toBe(true);
      expect(bigCode).toBe(1009);

      // Server is still healthy and accepts a real hold + 70 KiB paste frame immediately after.
      const ok = new WebSocket(`ws://${host}${terminalPath("t1")}`, { headers: { origin: `http://${host}` } } as unknown as string[]);
      const notes: Record<string, unknown>[] = [];
      ok.onmessage = (e) => typeof e.data === "string" && notes.push(JSON.parse(e.data));
      await new Promise((resolve) => (ok.onopen = resolve));
      ok.send(JSON.stringify({ type: "hold", cols: 80, rows: 24 }));
      expect(await eventually(() => notes.some((n) => n.kind === "attached"))).toBe(true);
      const largePaste = "a".repeat(70 * 1024);
      ok.send(keyFrame(1, largePaste));
      expect(await eventually(() => standins.calls("hc").some((c) => c.typed === largePaste))).toBe(true);
      ok.close();
    } finally {
      server.stop(true);
    }
  });

  test("Chrome /chrome/terminal/<target> attaches to plain shells on home and remote machines via backend attach capability", async () => {
    const shellStandins = makeStandins({
      hc: {
        machines: [{ name: "alpha-box", state: "connected", host: "alpha-box", target: "root@10.0.0.10" }],
        terminals: [
          { address: "t15", argv: ["/bin/zsh"], cwd: "/home/me", foreground: { argv: ["zsh"], cwd: "/home/me", name: "zsh", pid: 400 } },
          { address: "alpha-box/t2", argv: ["/bin/bash"], cwd: "/root", foreground: { argv: ["bash"], cwd: "/root", name: "bash", pid: 401 } },
        ],
        screens: { t15: "home-zsh$ ", "alpha-box/t2": "root@alpha-box:~# " },
      },
    });
    const savedHome = process.env.DEVHQ_HOME;
    const extHome = tmpDir();
    process.env.DEVHQ_HOME = extHome;
    const extOrigin = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const tok = ensureChromeToken();
    pinChromeOrigin(extOrigin);
    const hc = hcTerminal({ env: { ...process.env, ...shellStandins.env } });
    const shellWeb = webContext({
      backends: { hc, tmux: { ...hc, id: "tmux", can: { ...hc.can, attach: false }, attach: undefined } },
      openTranscripts: () => null,
      tidy: { doctor: () => [] },
      supervising: true,
      regions: regionsNow,
    });
    const server = startServer(0, "127.0.0.1", () => shellWeb);
    const host = `127.0.0.1:${server.port}`;
    try {
      // Peek /run/t15/terminal stays agent-scoped (404 for plain shells).
      const peekRes = await handleRequest(
        new Request(`http://${host}${terminalPath("t15")}`, {
          headers: { host, origin: `http://${host}`, upgrade: "websocket", connection: "Upgrade" },
        }),
        LOCAL,
        PAIRING_OFF,
        () => shellWeb,
        () => true,
      );
      expect(peekRes?.status).toBe(404);

      // Chrome Canvas /chrome/terminal/<target> attaches cleanly to BOTH home plain shell (t15) and remote plain shell (alpha-box/t2)!
      for (const [target, expectedPrompt, typedCmd] of [
        ["t15", "home-zsh$", "ls\r"],
        ["alpha-box/t2", "root@alpha-box:~#", "uptime\r"],
      ] as const) {
        const ws = new WebSocket(`ws://${host}/chrome/terminal/${encodeURIComponent(target)}`, {
          headers: { origin: extOrigin },
        } as unknown as string[]);
        ws.binaryType = "arraybuffer";
        const notes: { kind: string; stream?: number }[] = [];
        let painted = "";
        ws.onmessage = (e) => {
          if (typeof e.data === "string") notes.push(JSON.parse(e.data));
          else painted += new TextDecoder().decode(new Uint8Array(e.data as ArrayBuffer));
        };
        await new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = reject)));
        ws.send(JSON.stringify({ type: "hold", token: tok, cols: 90, rows: 28 }));
        expect(await eventually(() => notes.some((n) => n.kind === "attached"))).toBe(true);
        expect(await eventually(() => painted.includes(expectedPrompt))).toBe(true);
        ws.send(keyFrame(1, typedCmd));
        expect(await eventually(() => shellStandins.calls("hc").some((c) => c.typed === typedCmd && c.to === target))).toBe(true);
        ws.close();
      }
      const holdEvents = eventsSince(0).filter((e) => e.kind === "run.typed");
      expect(holdEvents.map((e) => JSON.parse(e.data))).toEqual([
        { terminal: "t15", harness: "shell" },
        { terminal: "alpha-box/t2", harness: "shell" },
      ]);
    } finally {
      server.stop(true);
      shellWeb.stop();
      shellStandins.shutdown();
      if (savedHome === undefined) delete process.env.DEVHQ_HOME;
      else process.env.DEVHQ_HOME = savedHome;
    }
  });

  test("revoking a paired device immediately disconnects its open terminal WebSocket and blocks passKeys", async () => {
    const { code } = createPairingCode();
    const paired = redeemPairingCode(code, "laptop");
    if (!paired.ok) throw new Error("pairing failed");

    // 1. Live server test: paired device connects via WebSocket (non-loopback via x-forwarded-for),
    // types before revocation, then device is revoked in-process -> socket closes and further keys never reach hc.
    const server = startServer(0, "127.0.0.1", () => web);
    const host = `127.0.0.1:${server.port}`;
    try {
      const ws = new WebSocket(`ws://${host}${terminalPath("t1")}`, {
        headers: {
          origin: `http://${host}`,
          cookie: `${DEVICE_COOKIE}=${paired.token}`,
          "x-forwarded-for": "192.168.0.20",
        },
      } as unknown as string[]);
      const notes: Record<string, unknown>[] = [];
      let closeCode: number | null = null;
      ws.onmessage = (e) => {
        if (typeof e.data === "string") notes.push(JSON.parse(e.data));
      };
      ws.onclose = (e) => {
        closeCode = e.code;
      };
      await new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = reject)));
      ws.send(JSON.stringify({ type: "hold", cols: 80, rows: 24 }));
      expect(await eventually(() => notes.some((n) => n.kind === "attached"))).toBe(true);
      ws.send(keyFrame(1, "before\r"));
      expect(await eventually(() => standins.calls("hc").some((c) => c.typed === "before\r"))).toBe(true);

      revokeDevice(paired.device.id);
      expect(await eventually(() => closeCode !== null)).toBe(true);
      expect(closeCode).toBe(1008);
      expect(notes.some((n) => n.kind === "refused")).toBe(true);
      try {
        ws.send(keyFrame(1, "after\r"));
      } catch {
        // Already closed on client side.
      }
      await Bun.sleep(150);
      expect(standins.calls("hc").some((c) => c.typed === "after\r")).toBe(false);
    } finally {
      server.stop(true);
    }

    // 2. Out-of-process revocation test (e.g. `devhq pair --revoke <id>` writing SQLite directly):
    // even without firing in-process callbacks, an incoming key frame is refused before passKeys.
    const { code: code2 } = createPairingCode();
    const paired2 = redeemPairingCode(code2, "phone");
    if (!paired2.ok) throw new Error("pairing failed");
    const passed: Uint8Array[] = [];
    let detached = false;
    const sentText: string[] = [];
    let closedWith: number | null = null;
    const data: TerminalSocket = {
      web,
      target: "t1",
      backend: "hc",
      ref: { machine: null, id: "t1" },
      who: { harness: "claude", ticketId: null, runId: null, project: null, workspaceUid: null },
      device: paired2.device,
      attachment: {
        passKeys: (_stream, bytes) => passed.push(bytes),
        resize: () => {},
        focus: () => {},
        credit: () => {},
        detach: () => {
          detached = true;
        },
      },
      holding: true,
      closed: false,
    };
    const fakeWs = {
      data,
      readyState: 1,
      sendText: (t: string) => sentText.push(t),
      sendBinary: () => {},
      close: (c: number) => {
        closedWith = c;
      },
    } as unknown as Parameters<NonNullable<typeof terminalSocketHandler.message>>[0];

    // Before revocation: key reaches passKeys.
    terminalSocketHandler.message!(fakeWs, Buffer.from(keyFrame(1, "ok")));
    expect(passed).toHaveLength(1);

    // Simulate out-of-process CLI revocation directly in SQLite.
    getDb().run("UPDATE devices SET revoked_at = ? WHERE id = ?", [Date.now(), paired2.device.id]);

    // After revocation: passKeys must NOT be called, attachment detached, socket closed with 1008.
    terminalSocketHandler.message!(fakeWs, Buffer.from(keyFrame(1, "blocked")));
    expect(passed).toHaveLength(1);
    expect(detached).toBe(true);
    expect(closedWith).toBe(1008);
    expect(sentText.some((t) => JSON.parse(t).kind === "refused")).toBe(true);
  });
});
