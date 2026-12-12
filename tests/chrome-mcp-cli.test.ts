/**
 * End-to-end tests for:
 * - `devhq chrome token` & `devhq chrome status` CLI commands
 * - `devhq mcp <workspace>` browser tools (`browser_tabs`, `browser_connect`,
 *   `browser_snapshot`, the page actions, `browser_console`, `browser_network`) and their `devhq chrome` CLI
 *   equivalents, talking over localhost HTTP to a live server and connected
 *   Chrome extension WebSocket.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";

setDefaultTimeout(20_000);
import { existsSync, mkdirSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { startServer } from "../src/commands/ui";
import { hcTerminal } from "../src/core/agents/terminal-hc";
import { ensureChromeToken } from "../src/core/chrome-token";
import { resetDbPath, setDbPath } from "../src/core/db";
import { createRun } from "../src/core/ledger/runs";
import { resetLogPath, setLogPath } from "../src/core/logger";
import { registerProject, registerWorkspace } from "../src/core/registry";
import { clearServeInfo, writeServeInfo } from "../src/core/serve-info";
import { createTicket } from "../src/core/tickets";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { getWorkspaceByDir } from "../src/core/workspaces";
import { webContext, type WebContext } from "../src/web/context";
import { regionsNow } from "../src/web/routes";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { eventually, makeStandins, type Standins } from "./standins";
import type { HcFixture } from "./standins/hc";

const ENTRY = resolve(import.meta.dir, "..", "src", "index.ts");
const EXT_ORIGIN = "chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const VALID_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

let savedDevhqHome: string | undefined;
let home: string;
let wsDir: string;
let standins: Standins;
let web: WebContext | null = null;
let server: ReturnType<typeof startServer> | null = null;

beforeEach(() => {
  savedDevhqHome = process.env.DEVHQ_HOME;
  home = tmpDir();
  process.env.DEVHQ_HOME = home;
  mkdirSync(join(home, ".devhq"), { recursive: true });
  setDbPath(join(home, ".devhq", "devhq.db"));
  setUserConfigPath(join(home, ".devhq", "config.yaml"));
  setLogPath(join(home, ".devhq", "logs"));

  wsDir = join(home, "ws", "demo");
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(
    join(wsDir, "devhq.yaml"),
    `project:\n  name: app\n  workspaces_dir: ${join(home, "ws")}\n  base_branch: main\n  max_workspaces: 5\n`,
  );
  registerProject("app", join(home, "repo"));
  const ticket = createTicket({ project: "app", title: "Polish header" });
  registerWorkspace("app", join(home, "repo"), {
    dir: wsDir,
    branch: "demo",
    index: 0,
    created_at: new Date().toISOString(),
    ticket_id: ticket.id,
  });
  const ws = getWorkspaceByDir(wsDir)!;
  createRun({
    ticket_id: ticket.id,
    workspace_uid: ws.uid,
    project: "app",
    folder: wsDir,
    harness: "claude",
    terminal_backend: "hc",
    terminal_id: "t1",
    launch_id: "L-chrome",
    trust: "ask",
    started_by: "you",
  });

  const hcFixture: HcFixture = {
    terminals: [
      { address: "t1", argv: ["env", "--", "claude"], cwd: wsDir, status: { state: "idle", app: "claude-code" }, labels: { "devhq.run": "L-chrome" } },
    ],
  };
  standins = makeStandins({ hc: hcFixture });
});

afterEach(() => {
  clearServeInfo(process.pid);
  server?.stop(true);
  server = null;
  web?.stop();
  web = null;
  resetDbPath();
  resetUserConfigPath();
  resetLogPath();
  if (savedDevhqHome === undefined) delete process.env.DEVHQ_HOME;
  else process.env.DEVHQ_HOME = savedDevhqHome;
  cleanupTmpDirs();
});

async function runCli(args: string[], extraEnv: Record<string, string> = {}) {
  const proc = Bun.spawn([process.execPath, "run", ENTRY, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, HOME: home, DEVHQ_HOME: home, ...extraEnv },
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}

async function talkMcp(messages: unknown[], extraEnv: Record<string, string> = {}) {
  const proc = Bun.spawn([process.execPath, "run", ENTRY, "mcp", wsDir], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, HOME: home, DEVHQ_HOME: home, ...extraEnv },
  });
  for (const m of messages) proc.stdin.write(`${JSON.stringify(m)}\n`);
  await proc.stdin.end();
  const [out, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  const replies = out
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as { id?: unknown; result?: Record<string, any>; error?: unknown });
  return { replies, stderr, code };
}

const INIT = { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } };
const call = (id: number, name: string, args: Record<string, unknown> = {}) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name, arguments: args },
});

describe("devhq chrome CLI", () => {
  test("token creates/reads/rotates and status reports serveRunning false when stopped", async () => {
    const first = await runCli(["chrome", "token", "--json"]);
    expect(first.code).toBe(0);
    const t1 = JSON.parse(first.stdout) as { ok: boolean; token: string; host: string; lanEnabled: boolean; wsUrl: string };
    expect(t1.ok).toBe(true);
    expect(t1.token).toMatch(/^[0-9a-f]{64}$/);
    expect(t1.host).toBe("127.0.0.1");
    expect(t1.lanEnabled).toBe(false);
    expect(t1.wsUrl).toContain("ws://127.0.0.1:");

    // Explicit LAN bind address in config.yaml surfaces in `devhq chrome token --json`.
    writeFileSync(join(home, ".devhq", "config.yaml"), "serve_host: 192.168.0.10\n");
    const lanTok = await runCli(["chrome", "token", "--json"]);
    expect(lanTok.code).toBe(0);
    expect(JSON.parse(lanTok.stdout)).toMatchObject({
      ok: true,
      token: t1.token,
      host: "192.168.0.10",
      lanEnabled: true,
      url: "http://192.168.0.10:8558",
      wsUrl: "ws://192.168.0.10:8558/chrome/ws",
    });
    writeFileSync(join(home, ".devhq", "config.yaml"), "");

    const rotated = await runCli(["chrome", "token", "--rotate", "--json"]);
    expect(rotated.code).toBe(0);
    const t2 = JSON.parse(rotated.stdout) as { token: string; rotated: boolean; originReset: boolean };
    expect(t2.rotated).toBe(true);
    expect(t2.originReset).toBe(true);
    expect(t2.token).not.toBe(t1.token);

    const pinned = await runCli(["chrome", "token", "--pin", "cccccccccccccccccccccccccccccccc", "--json"]);
    expect(pinned.code).toBe(0);
    expect(JSON.parse(pinned.stdout)).toMatchObject({
      ok: true,
      token: t2.token,
      pinnedOrigin: "chrome-extension://cccccccccccccccccccccccccccccccc",
    });

    const reset = await runCli(["chrome", "token", "--reset-origin", "--json"]);
    expect(reset.code).toBe(0);
    expect(JSON.parse(reset.stdout)).toMatchObject({ ok: true, token: t2.token, pinnedOrigin: null, originReset: true });

    const status = await runCli(["chrome", "status", "--json"]);
    expect(status.code).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({ ok: true, serveRunning: false, connected: false });
  });
});

describe("devhq mcp browser tools end-to-end", () => {
  test("returns SERVE_NOT_RUNNING cleanly when devhq serve is stopped", async () => {
    const { replies, code } = await talkMcp([INIT, call(1, "browser_tabs")]);
    expect(code).toBe(0);
    const r = replies.find((x) => x.id === 1)!.result!;
    expect(r.isError).toBe(true);
    expect(JSON.parse(r.content[0].text)).toMatchObject({ ok: false, error: { code: "SERVE_NOT_RUNNING" } });
  });

  test("lists tabs, connects from agent side, captures snapshot PNG to disk, and reflects in `devhq chrome status`", async () => {
    const token = ensureChromeToken();
    const hc = hcTerminal({ env: { ...process.env, ...standins.env } });
    web = webContext({
      backends: { hc, tmux: { ...hc, id: "tmux", attach: undefined } },
      openTranscripts: () => null,
      tidy: { doctor: () => [] },
      supervising: true,
      regions: regionsNow,
    });
    server = startServer(0, "127.0.0.1", () => web!);
    writeServeInfo({ pid: process.pid, host: "127.0.0.1", port: server.port!, startedAt: Date.now() });

    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/chrome/ws`, {
      headers: { Origin: EXT_ORIGIN },
    } as unknown as string[]);

    const seenHighlights: unknown[] = [];
    await new Promise<void>((resolveOpen, rejectOpen) => {
      ws.addEventListener("open", () => resolveOpen(), { once: true });
      ws.addEventListener("error", () => rejectOpen(new Error("ws failed")), { once: true });
    });

    let welcomed = false;
    ws.addEventListener("message", (ev) => {
      const m = JSON.parse(String(ev.data)) as Record<string, any>;
      if (m.type === "welcome") welcomed = true;
      if (m.type === "rpc.request") {
        if (m.method === "tabs.list") {
          ws.send(
            JSON.stringify({
              type: "rpc.response",
              id: m.id,
              ok: true,
              result: {
                tabs: [{ tabId: 19, windowId: 1, url: "http://localhost:8558/deck", title: "Deck", active: true, updatedAt: Date.now() }],
              },
            }),
          );
        } else if (m.method === "tab.highlight") {
          seenHighlights.push(m.params);
          ws.send(JSON.stringify({ type: "rpc.response", id: m.id, ok: true, result: { shown: true } }));
        } else if (m.method === "tab.snapshot") {
          ws.send(
            JSON.stringify({
              type: "rpc.response",
              id: m.id,
              ok: true,
              result: {
                tabId: 19,
                url: "http://localhost:8558/deck",
                title: "Deck",
                viewport: { width: 1280, height: 720, dpr: 2 },
                headings: [{ level: 1, text: "Deck", selector: "h1" }],
                interactive: [],
                textPreview: "Deck",
                screenshotPngBase64: VALID_PNG_BASE64,
              },
            }),
          );
        }
      }
    });

    ws.send(JSON.stringify({ type: "hello", token, version: 1 }));
    expect(await eventually(() => welcomed)).toBe(true);

    try {
      // 1. Discover tabs and connect from the agent side.
      const env = { DEVHQ_LAUNCH_ID: "L-chrome", HC_TERMINAL_ID: "t1" };
      const first = await talkMcp([INIT, call(1, "browser_tabs")], env);
      expect(first.code).toBe(0);
      const tabsPayload = JSON.parse(first.replies.find((x) => x.id === 1)!.result!.content[0].text);
      expect(tabsPayload).toMatchObject({ ok: true, connected: true, tabs: [expect.objectContaining({ tabId: 19 })] });

      const second = await talkMcp([INIT, call(2, "browser_connect", { tab_id: 19 })], env);
      expect(second.code).toBe(0);
      const connectPayload = JSON.parse(second.replies.find((x) => x.id === 2)!.result!.content[0].text);
      expect(connectPayload).toMatchObject({ ok: true, binding: { tabId: 19, boundBy: "agent" } });
      expect(await eventually(() => seenHighlights.length === 1)).toBe(true);

      // 2. Subsequent call without tab_id resolves the bound tab and saves PNG to disk.
      const third = await talkMcp([INIT, call(3, "browser_snapshot")], env);
      expect(third.code).toBe(0);
      const snapPayload = JSON.parse(third.replies.find((x) => x.id === 3)!.result!.content[0].text);
      expect(snapPayload).toMatchObject({ ok: true, tabId: 19, url: "http://localhost:8558/deck" });
      expect(typeof snapPayload.screenshotPath).toBe("string");
      expect(existsSync(snapPayload.screenshotPath)).toBe(true);

      // `devhq chrome status --json` sees the live extension and active binding!
      const status = await runCli(["chrome", "status", "--json"]);
      expect(status.code).toBe(0);
      expect(JSON.parse(status.stdout)).toMatchObject({
        ok: true,
        serveRunning: true,
        connected: true,
        bindings: [expect.objectContaining({ tabId: 19, boundBy: "agent" })],
      });

      // CLI equivalents for harnesses without MCP tools (devhq chrome tabs|connect|snapshot).
      const cliTabs = await runCli(["chrome", "tabs", "--json"], env);
      expect(cliTabs.code).toBe(0);
      expect(JSON.parse(cliTabs.stdout)).toMatchObject({ ok: true, connected: true, boundTabId: 19 });

      const cliConnect = await runCli(["chrome", "connect", "19", "--json"], env);
      expect(cliConnect.code).toBe(0);
      expect(JSON.parse(cliConnect.stdout)).toMatchObject({ ok: true, binding: { tabId: 19, boundBy: "agent" } });

      const cliSnap = await runCli(["chrome", "snapshot", "--json"], env);
      expect(cliSnap.code).toBe(0);
      const cliSnapJson = JSON.parse(cliSnap.stdout) as { ok: boolean; tabId: number; screenshotPath: string };
      expect(cliSnapJson).toMatchObject({ ok: true, tabId: 19 });
      expect(existsSync(cliSnapJson.screenshotPath)).toBe(true);

      // 3. Tool-created note threads & terminal-to-thread reply mapping (CLI + MCP, acme-194).
      // 3a. CLI `devhq chrome thread new` without `--url` auto-infers app origin from the caller's bound tab (#19 -> http://localhost:8558/).
      const cliNote = await runCli(
        [
          "chrome",
          "thread",
          "new",
          "Terminal reported: fix chart legend spacing",
          "--ticket",
          "acme-194",
          "--reply",
          "Acknowledged — fixing legend spacing now.",
          "--json",
        ],
        env,
      );
      expect(cliNote.code).toBe(0);
      const cliNoteJson = JSON.parse(cliNote.stdout) as {
        ok: boolean;
        syncedToBrowser: boolean;
        thread: {
          id: string;
          kind: string;
          pageUrl: string;
          pageKey: string;
          status: string;
          ticketSlug: string | null;
          messages: { author: string; body: string; authorLabel: string | null }[];
        };
      };
      expect(cliNoteJson).toMatchObject({
        ok: true,
        syncedToBrowser: true,
        thread: {
          kind: "note",
          pageUrl: "http://localhost:8558/",
          pageKey: "http://localhost:8558/",
          status: "acknowledged",
          ticketSlug: "acme-194",
        },
      });
      expect(cliNoteJson.thread.messages).toHaveLength(2);
      expect(cliNoteJson.thread.messages[0]).toMatchObject({
        author: "user",
        body: "Terminal reported: fix chart legend spacing",
        authorLabel: "via terminal",
      });
      expect(cliNoteJson.thread.messages[1]).toMatchObject({
        author: "agent",
        body: "Acknowledged — fixing legend spacing now.",
      });

      // 3b. CLI `devhq chrome reply --as user` appends a terminal-attributed user message and reopens to `open`.
      const cliUserReply = await runCli(
        ["chrome", "reply", cliNoteJson.thread.id, "Go with option A", "--as", "user", "--json"],
        env,
      );
      expect(cliUserReply.code).toBe(0);
      const cliUserReplyJson = JSON.parse(cliUserReply.stdout);
      expect(cliUserReplyJson).toMatchObject({
        ok: true,
        syncedToBrowser: true,
        thread: { id: cliNoteJson.thread.id, status: "open" },
      });
      expect(cliUserReplyJson.thread.messages[2]).toMatchObject({
        author: "user",
        body: "Go with option A",
        authorLabel: "via terminal",
      });

      // 3c. CLI `devhq chrome reply --user-reply` records user terminal reply + agent update atomically.
      const cliAtomicReply = await runCli(
        [
          "chrome",
          "reply",
          cliNoteJson.thread.id,
          "Shipped option A!",
          "--user-reply",
          "Confirmed option A looks great",
          "--done",
          "--json",
        ],
        env,
      );
      expect(cliAtomicReply.code).toBe(0);
      const cliAtomicJson = JSON.parse(cliAtomicReply.stdout);
      expect(cliAtomicJson).toMatchObject({
        ok: true,
        syncedToBrowser: true,
        thread: { id: cliNoteJson.thread.id, status: "done" },
      });
      expect(cliAtomicJson.thread.messages).toHaveLength(5);
      expect(cliAtomicJson.thread.messages[3]).toMatchObject({
        author: "user",
        body: "Confirmed option A looks great",
        authorLabel: "via terminal",
      });
      expect(cliAtomicJson.thread.messages[4]).toMatchObject({
        author: "agent",
        body: "Shipped option A!",
      });

      // Invalid CLI combos fail cleanly with non-zero exit.
      const badCombo = await runCli(
        ["chrome", "reply", cliNoteJson.thread.id, "hi", "--as", "user", "--user-reply", "nope"],
        env,
      );
      expect(badCombo.code).not.toBe(0);

      // 3d. MCP `browser_thread_create` (explicit global note via `pageUrl: ""`) & `browser_reply` with `userReply` / `author: "user"`.
      const mcpCreate = await talkMcp(
        [
          INIT,
          call(4, "browser_thread_create", {
            body: "Global note from MCP",
            pageUrl: "",
            ticketSlug: "acme-194",
          }),
        ],
        env,
      );
      expect(mcpCreate.code).toBe(0);
      const mcpCreatePayload = JSON.parse(mcpCreate.replies.find((x) => x.id === 4)!.result!.content[0].text);
      expect(mcpCreatePayload).toMatchObject({
        ok: true,
        syncedToBrowser: true,
        thread: {
          kind: "note",
          pageUrl: "",
          pageKey: "",
          status: "open",
          ticketSlug: "acme-194",
        },
      });
      const mcpNoteId = mcpCreatePayload.thread.id as string;

      const mcpAtomic = await talkMcp(
        [
          INIT,
          call(5, "browser_reply", {
            threadId: mcpNoteId,
            userReply: "Use crisp NOTE badge",
            message: "Added crisp NOTE badge in Canvas and /t/:slug.",
            status: "done",
          }),
        ],
        env,
      );
      expect(mcpAtomic.code).toBe(0);
      const mcpAtomicPayload = JSON.parse(mcpAtomic.replies.find((x) => x.id === 5)!.result!.content[0].text);
      expect(mcpAtomicPayload.thread.status).toBe("done");
      expect(mcpAtomicPayload.thread.messages).toHaveLength(3);
      expect(mcpAtomicPayload.thread.messages[1]).toMatchObject({
        author: "user",
        body: "Use crisp NOTE badge",
        authorLabel: "via terminal",
      });
      expect(mcpAtomicPayload.thread.messages[2]).toMatchObject({
        author: "agent",
        body: "Added crisp NOTE badge in Canvas and /t/:slug.",
      });

      const mcpUserOnly = await talkMcp(
        [
          INIT,
          call(6, "browser_reply", {
            threadId: mcpNoteId,
            author: "user",
            message: "Looks awesome, thanks!",
          }),
        ],
        env,
      );
      expect(mcpUserOnly.code).toBe(0);
      const mcpUserOnlyPayload = JSON.parse(mcpUserOnly.replies.find((x) => x.id === 6)!.result!.content[0].text);
      expect(mcpUserOnlyPayload.thread.status).toBe("open");
      expect(mcpUserOnlyPayload.thread.messages[3]).toMatchObject({
        author: "user",
        body: "Looks awesome, thanks!",
        authorLabel: "via terminal",
      });

      // Zero hc.send() calls triggered by any CLI/MCP note creation or reply (#48).
      expect(standins.calls("hc").filter((c) => c.argv[0] === "send")).toEqual([]);
    } finally {
      ws.close();
    }
  });

  test("drives the bound tab with page actions through MCP and `devhq chrome click|type|scroll|hover|press`", async () => {
    const token = ensureChromeToken();
    const hc = hcTerminal({ env: { ...process.env, ...standins.env } });
    web = webContext({
      backends: { hc, tmux: { ...hc, id: "tmux", attach: undefined } },
      openTranscripts: () => null,
      tidy: { doctor: () => [] },
      supervising: true,
      regions: regionsNow,
    });
    server = startServer(0, "127.0.0.1", () => web!);
    writeServeInfo({ pid: process.pid, host: "127.0.0.1", port: server.port!, startedAt: Date.now() });

    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/chrome/ws`, { headers: { Origin: EXT_ORIGIN } } as unknown as string[]);
    await new Promise<void>((resolveOpen, rejectOpen) => {
      ws.addEventListener("open", () => resolveOpen(), { once: true });
      ws.addEventListener("error", () => rejectOpen(new Error("ws failed")), { once: true });
    });
    const tabs = [{ tabId: 21, windowId: 1, url: "http://localhost:8558/settings", title: "Settings", active: true, updatedAt: Date.now() }];
    const acted: Record<string, any>[] = [];
    let welcomed = false;
    ws.addEventListener("message", (ev) => {
      const m = JSON.parse(String(ev.data)) as Record<string, any>;
      if (m.type === "welcome") welcomed = true;
      if (m.type !== "rpc.request") return;
      const reply = (result: unknown) => ws.send(JSON.stringify({ type: "rpc.response", id: m.id, ok: true, result }));
      if (m.method === "tabs.list") reply({ tabs });
      else if (m.method === "tab.highlight") reply({ shown: true });
      else if (m.method === "tab.act") {
        acted.push(m.params.action);
        const a = m.params.action;
        reply({
          action: a.kind,
          url: "http://localhost:8558/settings",
          title: "Settings",
          ...(a.kind === "press" ? { defaultPrevented: false, emulated: "submit" } : { target: { ref: "e2", tag: "input", label: "Name", rect: { x: 0, y: 0, width: 100, height: 20 } } }),
          ...(a.kind === "type" ? { value: a.text, submitted: a.submit } : {}),
          ...(a.kind === "scroll" ? { scroll: { x: 0, y: a.amount ?? 640, moved: true } } : {}),
        });
      }
    });
    ws.send(JSON.stringify({ type: "hello", token, version: 1 }));
    expect(await eventually(() => welcomed)).toBe(true);

    try {
      const env = { DEVHQ_LAUNCH_ID: "L-chrome", HC_TERMINAL_ID: "t1" };
      const connected = await talkMcp([INIT, call(1, "browser_connect", { tab_id: 21 })], env);
      expect(JSON.parse(connected.replies.find((x) => x.id === 1)!.result!.content[0].text)).toMatchObject({ ok: true });

      // MCP: a click on the bound tab, and a bad argument refused before devhq serve is asked.
      const mcp = await talkMcp([INIT, call(2, "browser_click", { ref: "e2" }), call(3, "browser_click", { ref: "e2", doubleClick: true })], env);
      expect(mcp.code).toBe(0);
      const clicked = JSON.parse(mcp.replies.find((x) => x.id === 2)!.result!.content[0].text);
      expect(clicked).toMatchObject({ ok: true, action: "click", tabId: 21, target: { ref: "e2" }, dataNotice: expect.stringContaining("Untrusted webpage data") });
      const refused = mcp.replies.find((x) => x.id === 3)!.result!;
      expect(refused.isError).toBe(true);
      expect(JSON.parse(refused.content[0].text)).toMatchObject({ ok: false, error: { code: "USAGE", message: 'browser_click takes no argument "doubleClick".' } });
      expect(acted).toHaveLength(1);

      // CLI equivalents for harnesses without MCP tools.
      const typed = await runCli(["chrome", "type", "Ada", "Lovelace", "--ref", "e2", "--clear", "--submit", "--json"], env);
      expect(typed.code).toBe(0);
      expect(JSON.parse(typed.stdout)).toMatchObject({ ok: true, action: "type", value: "Ada Lovelace", submitted: true });
      const human = await runCli(["chrome", "click", "e2", "--double"], env);
      expect(human.code).toBe(0);
      expect(human.stdout).toContain('Clicked e2 <input> "Name"');
      expect((await runCli(["chrome", "hover", "--at", "40,60", "--json"], env)).code).toBe(0);
      expect((await runCli(["chrome", "scroll", "down", "--amount", "300", "--json"], env)).code).toBe(0);
      const pressed = await runCli(["chrome", "press", "enter", "--mod", "shift", "--ref", "e2"], env);
      expect(pressed.code).toBe(0);
      expect(pressed.stdout).toContain("Pressed Enter");
      expect(acted.slice(1)).toEqual([
        { kind: "type", target: { ref: "e2" }, text: "Ada Lovelace", clear: true, submit: true },
        { kind: "click", target: { ref: "e2" }, button: "left", doubleClick: true },
        { kind: "hover", target: { x: 40, y: 60 } },
        { kind: "scroll", target: null, direction: "down", amount: 300 },
        { kind: "press", target: { ref: "e2" }, key: "Enter", modifiers: ["Shift"] },
      ]);

      // Usage errors name the problem and never reach the tab.
      const noTarget = await runCli(["chrome", "click"], env);
      expect(noTarget.code).not.toBe(0);
      expect(noTarget.stderr + noTarget.stdout).toContain("browser_click needs a target");
      const wrongFlag = await runCli(["chrome", "scroll", "down", "--submit"], env);
      expect(wrongFlag.code).not.toBe(0);
      expect(wrongFlag.stderr + wrongFlag.stdout).toContain("devhq chrome scroll takes no --submit.");
      expect(acted).toHaveLength(6);

      // #48: driving a page never types into a terminal.
      expect(standins.calls("hc").filter((c) => c.argv[0] === "send")).toEqual([]);
    } finally {
      ws.close();
    }
  });

  test("reads the bound tab's console and failed requests through MCP and `devhq chrome console|network`", async () => {
    const token = ensureChromeToken();
    const hc = hcTerminal({ env: { ...process.env, ...standins.env } });
    web = webContext({
      backends: { hc, tmux: { ...hc, id: "tmux", attach: undefined } },
      openTranscripts: () => null,
      tidy: { doctor: () => [] },
      supervising: true,
      regions: regionsNow,
    });
    server = startServer(0, "127.0.0.1", () => web!);
    writeServeInfo({ pid: process.pid, host: "127.0.0.1", port: server.port!, startedAt: Date.now() });

    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/chrome/ws`, { headers: { Origin: EXT_ORIGIN } } as unknown as string[]);
    await new Promise<void>((resolveOpen, rejectOpen) => {
      ws.addEventListener("open", () => resolveOpen(), { once: true });
      ws.addEventListener("error", () => rejectOpen(new Error("ws failed")), { once: true });
    });
    const now = Date.now();
    const tabs = [{ tabId: 31, windowId: 1, url: "http://localhost:5173/cart", title: "Cart", active: true, updatedAt: now }];
    const reads: Record<string, any>[] = [];
    let welcomed = false;
    ws.addEventListener("message", (ev) => {
      const m = JSON.parse(String(ev.data)) as Record<string, any>;
      if (m.type === "welcome") welcomed = true;
      if (m.type !== "rpc.request") return;
      const reply = (result: unknown) => ws.send(JSON.stringify({ type: "rpc.response", id: m.id, ok: true, result }));
      if (m.method === "tabs.list") reply({ tabs });
      else if (m.method === "tab.highlight") reply({ shown: true });
      else if (m.method === "tab.diagnostics") {
        reads.push(m.params);
        reply({
          url: "http://localhost:5173/cart",
          capturing: true,
          startedAt: now - 10_000,
          lateStart: false,
          console: [
            { id: 1, ts: now - 3_000, level: "warn", message: "Each child in a list should have a unique key prop." },
            { id: 2, ts: now - 2_000, level: "exception", message: "Uncaught TypeError: cart.items is undefined", stack: "at Cart (http://localhost:5173/src/Cart.tsx:9:3)" },
          ],
          network: [
            { id: 3, ts: now - 1_500, transport: "fetch", method: "POST", url: "http://localhost:5173/api/checkout?token=[REDACTED]", status: 500, statusText: "Internal Server Error", durationMs: 41, failed: true, responseSnippet: '{"error":"boom"}' },
            { id: 4, ts: now - 1_000, transport: "xhr", method: "GET", url: "http://localhost:5173/api/cart", status: 200, durationMs: 8, failed: false },
          ],
          dropped: { console: 0, network: 0 },
        });
      }
    });
    ws.send(JSON.stringify({ type: "hello", token, version: 1 }));
    expect(await eventually(() => welcomed)).toBe(true);

    try {
      const env = { DEVHQ_LAUNCH_ID: "L-chrome", HC_TERMINAL_ID: "t1" };
      const listed = await talkMcp([INIT, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }], env);
      const tools = listed.replies.find((x) => x.id === 1)!.result!.tools as { name: string; inputSchema: { properties: Record<string, unknown> } }[];
      expect(Object.keys(tools.find((t) => t.name === "browser_console")!.inputSchema.properties)).toEqual(["tab_id", "level", "limit", "clear"]);
      expect(Object.keys(tools.find((t) => t.name === "browser_network")!.inputSchema.properties)).toEqual(["tab_id", "failed_only", "limit", "clear"]);

      const connected = await talkMcp([INIT, call(2, "browser_connect", { tab_id: 31 })], env);
      expect(JSON.parse(connected.replies.find((x) => x.id === 2)!.result!.content[0].text)).toMatchObject({ ok: true });

      // MCP: the bound tab by default; a bad argument refused before devhq serve is asked.
      const mcp = await talkMcp(
        [INIT, call(3, "browser_console", { level: "error" }), call(4, "browser_network", {}), call(5, "browser_console", { level: "verbose" })],
        env,
      );
      expect(mcp.code).toBe(0);
      const consoleOut = JSON.parse(mcp.replies.find((x) => x.id === 3)!.result!.content[0].text);
      expect(consoleOut).toMatchObject({
        ok: true,
        tabId: 31,
        entries: [{ level: "exception", message: "Uncaught TypeError: cart.items is undefined" }],
        counts: { errors: 1, warnings: 1, shown: 1 },
        dataNotice: expect.stringContaining("Untrusted webpage data"),
      });
      const networkOut = JSON.parse(mcp.replies.find((x) => x.id === 4)!.result!.content[0].text);
      expect(networkOut.requests).toEqual([expect.objectContaining({ method: "POST", status: 500, url: "http://localhost:5173/api/checkout?token=[REDACTED]" })]);
      const refused = mcp.replies.find((x) => x.id === 5)!.result!;
      expect(refused.isError).toBe(true);
      expect(JSON.parse(refused.content[0].text)).toMatchObject({ ok: false, error: { code: "USAGE" } });
      expect(reads).toEqual([
        { tabId: 31, clear: null },
        { tabId: 31, clear: null },
      ]);

      // CLI equivalents for harnesses without MCP tools.
      const asJson = await runCli(["chrome", "network", "31", "--all", "--clear", "--json"], env);
      expect(asJson.code).toBe(0);
      expect(JSON.parse(asJson.stdout)).toMatchObject({ ok: true, tabId: 31, cleared: true, counts: { failed: 1, total: 2, shown: 2 } });
      expect(reads.at(-1)).toEqual({ tabId: 31, clear: "network" });
      const plain = (s: string) => s.replace(/\u001b\[[0-9;]*m/g, "");
      const human = await runCli(["chrome", "console"], env);
      expect(human.code).toBe(0);
      const consoleText = plain(human.stdout);
      expect(consoleText).toContain("exception  Uncaught TypeError: cart.items is undefined\n      at Cart (http://localhost:5173/src/Cart.tsx:9:3)");
      expect(consoleText).toContain("warn  Each child in a list should have a unique key prop.");
      expect(consoleText).toContain("1 error, 1 warning recorded; showing 2.");
      const failedHuman = plain((await runCli(["chrome", "network"], env)).stdout);
      expect(failedHuman).toContain("500  POST http://localhost:5173/api/checkout?token=[REDACTED]  fetch · 41 ms");
      expect(failedHuman).toContain('      {"error":"boom"}');
      expect(failedHuman).toContain("1 failed of 2 requests recorded; showing 1.");
      expect(failedHuman).not.toContain("/api/cart ");

      // Usage errors name the problem and never reach the tab.
      const readsBefore = reads.length;
      const wrongFlag = await runCli(["chrome", "network", "--level", "error"], env);
      expect(wrongFlag.code).not.toBe(0);
      expect(wrongFlag.stderr + wrongFlag.stdout).toContain("devhq chrome network takes no --level.");
      const badLimit = await runCli(["chrome", "console", "--limit", "500"], env);
      expect(badLimit.code).not.toBe(0);
      expect(badLimit.stderr + badLimit.stdout).toContain("browser_console's limit must be an integer from 1 to 100.");
      expect(reads).toHaveLength(readsBefore);

      // #48: reading a page never types into a terminal.
      expect(standins.calls("hc").filter((c) => c.argv[0] === "send")).toEqual([]);
    } finally {
      ws.close();
    }
  });
});
