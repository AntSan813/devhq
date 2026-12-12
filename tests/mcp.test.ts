/**
 * The agent tools' MCP server, over real stdio: `devhq mcp <folder>` as a
 * harness starts it, against a fixture ledger in a temp home.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { mcpServer } from "../src/core/agents/harness/shared";
import { getDb, resetDbPath, setDbPath } from "../src/core/db";
import { createRun } from "../src/core/ledger/runs";
import { registerProject, registerWorkspace } from "../src/core/registry";
import { createTask, getTask } from "../src/core/tasks";
import { createTicket, getTicketBySlug, updateTicket, type Ticket } from "../src/core/tickets";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { getWorkspaceByDir } from "../src/core/workspaces";
import { LEGACY_VERSIONS, MODERN_VERSIONS, type ServerSpec } from "../src/mcp/protocol";
import { serveLines } from "../src/mcp/stdio";
import { applyMigrations } from "./db-test-helpers";
import { stripAnsi } from "./e2e-helpers";
import { cleanupTmpDirs, tmpDir } from "./helpers";

const ENTRY = resolve(import.meta.dir, "..", "src", "index.ts");
const TOOLS = [
  "ticket_view",
  "ticket_list",
  "ticket_file",
  "ticket_note",
  "task_add",
  "task_list",
  "task_view",
  "task_start",
  "task_done",
  "task_block",
  "task_unblock",
  "task_reply",
  "service_status",
  "service_wait",
  "service_why",
  "service_logs",
  "browser_tabs",
  "browser_connect",
  "browser_snapshot",
  "browser_click",
  "browser_type",
  "browser_scroll",
  "browser_hover",
  "browser_press",
  "browser_console",
  "browser_network",
  "browser_threads",
  "browser_thread_create",
  "browser_reply",
];

let home: string;
let wsDir: string;
let ticket: Ticket;
let runId: number;

beforeEach(() => {
  home = tmpDir();
  mkdirSync(join(home, ".devhq"), { recursive: true });
  setDbPath(join(home, ".devhq", "devhq.db"));
  setUserConfigPath(join(home, ".devhq", "config.yaml"));
  // A lone-worktree workspace (the folder is its checkout, with its devhq.yaml), on a ticket, with a live run.
  wsDir = join(home, "ws", "importer");
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(
    join(wsDir, "devhq.yaml"),
    `project:\n  name: app\n  workspaces_dir: ${join(home, "ws")}\n  base_branch: main\n  max_workspaces: 5\nservices:\n  web:\n    path: .\n    start: bun start\n    port: 3000\n`,
  );
  registerProject("app", join(home, "repo"));
  ticket = createTicket({ project: "app", title: "Aging report importer" });
  updateTicket(ticket.slug, { technical_details: "Reads CSV." });
  createTicket({ project: "app", title: "Done already", status: "done" });
  registerWorkspace("app", join(home, "repo"), { dir: wsDir, branch: "importer", index: 0, created_at: new Date().toISOString(), ticket_id: ticket.id });
  const ws = getWorkspaceByDir(wsDir)!;
  runId = createRun({ ticket_id: ticket.id, workspace_uid: ws.uid, project: "app", folder: wsDir, harness: "claude", terminal_backend: "hc", terminal_id: "t1", launch_id: "L1", trust: "ask", started_by: "you" }).id;
  // Its pull request, open, with a review waiting and one dismissed.
  const db = getDb();
  db.run(
    `INSERT INTO pull_requests (project, number, head_branch, title, state, is_draft, url, ticket_id, last_synced_at)
     VALUES ('app', 212, 'importer', 'Importer', 'OPEN', 0, 'https://github.com/acme/app/pull/212', ?, 1)`,
    [ticket.id],
  );
  const pr = (db.query("SELECT id FROM pull_requests").get() as { id: number }).id;
  db.run(`INSERT INTO pr_reviews (pull_request_id, gh_review_id, gh_node_id, author, state, body, submitted_at) VALUES (?, 1, 'R1', 'sam', 'CHANGES_REQUESTED', 'Handle UTF-16.', 100)`, [pr]);
  db.run(`INSERT INTO pr_reviews (pull_request_id, gh_review_id, gh_node_id, author, state, body, submitted_at) VALUES (?, 2, 'R2', 'bot', 'DISMISSED', 'old', 50)`, [pr]);
});

afterEach(() => {
  resetDbPath();
  resetUserConfigPath();
  cleanupTmpDirs();
});

type Reply = { jsonrpc: "2.0"; id: unknown; result?: Record<string, any>; error?: { code: number; message: string; data?: any } };

/** Start the server, send `messages` one per line, close stdin, and read every line it wrote. */
async function talk(messages: unknown[], o: { env?: Record<string, string>; argv?: string[]; raw?: string[] } = {}): Promise<{ replies: Reply[]; lines: string[]; stderr: string; code: number }> {
  const argv = o.argv ?? [process.execPath, "run", ENTRY, "mcp", wsDir];
  const proc = Bun.spawn(argv, {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, HOME: home, DEVHQ_HOME: home, ...o.env },
  });
  for (const line of [...messages.map((m) => JSON.stringify(m)), ...(o.raw ?? [])]) proc.stdin.write(`${line}\n`);
  await proc.stdin.end();
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  const lines = out.split("\n").filter((l) => l !== "");
  return { replies: lines.map((l) => JSON.parse(l) as Reply), lines, stderr: err, code };
}

const byId = (replies: Reply[], id: unknown) => replies.find((r) => r.id === id)!;
const call = (id: number, name: string, args: Record<string, unknown> = {}, meta?: Record<string, unknown>) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) },
});
const INIT = { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } };
const INITIALIZED = { jsonrpc: "2.0", method: "notifications/initialized" };
const MODERN = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} };

describe("the handshake", () => {
  test("legacy: initialize settles the version it asks for, or devhq's newest legacy one; the notification gets no reply; tools/list", async () => {
    const { replies, code } = await talk([INIT, INITIALIZED, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { jsonrpc: "2.0", id: 2, method: "ping" }]);
    expect(code).toBe(0);
    expect(replies.length).toBe(3);
    expect(byId(replies, 0).result).toMatchObject({
      protocolVersion: "2025-06-18",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "devhq" },
      instructions: expect.stringContaining("ticket_file"),
    });
    const tools = byId(replies, 1).result!.tools as { name: string; inputSchema: { type: string } }[];
    expect(tools.map((t) => t.name)).toEqual(TOOLS);
    expect(tools.every((t) => t.inputSchema.type === "object")).toBe(true);
    expect(byId(replies, 1).result!.resultType).toBeUndefined();
    expect(byId(replies, 2).result).toEqual({});

    const old = await talk([{ ...INIT, params: { ...INIT.params, protocolVersion: "1999-01-01" } }]);
    expect(old.replies[0].result!.protocolVersion).toBe(LEGACY_VERSIONS[0]);
  });

  test("modern: server/discover and every request carry the version; results say complete; an unknown version is refused naming devhq's", async () => {
    const { replies } = await talk([
      { jsonrpc: "2.0", id: "d", method: "server/discover", params: { _meta: MODERN } },
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: MODERN } },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: { ...MODERN, "io.modelcontextprotocol/protocolVersion": "1900-01-01" } } },
    ]);
    expect(byId(replies, "d").result).toEqual({
      resultType: "complete",
      supportedVersions: [...MODERN_VERSIONS, ...LEGACY_VERSIONS],
      capabilities: { tools: {} },
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "devhq", version: expect.any(String) } },
      instructions: expect.any(String),
    });
    expect(byId(replies, 1).result).toMatchObject({ resultType: "complete", tools: expect.any(Array) });
    expect(byId(replies, 2).error).toEqual({
      code: -32022,
      message: "Unsupported protocol version",
      data: { supported: [...MODERN_VERSIONS, ...LEGACY_VERSIONS], requested: "1900-01-01" },
    });
  });

  test("what isn't a request: bad JSON, an unknown method or tool, arguments that aren't an object; stdout holds JSON-RPC alone", async () => {
    const { replies, lines } = await talk(
      [INIT, { jsonrpc: "2.0", id: 1, method: "resources/list" }, call(2, "send_message", { text: "hi" }), { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "ticket_view", arguments: [] } }, []],
      { raw: ["{not json"] },
    );
    expect(byId(replies, 1).error).toMatchObject({ code: -32601 });
    expect(byId(replies, 2).error).toMatchObject({ code: -32602, message: "Unknown tool: send_message" });
    expect(byId(replies, 3).error).toMatchObject({ code: -32602 });
    expect(replies.filter((r) => r.id === null).map((r) => r.error!.code).sort()).toEqual([-32700, -32600].sort());
    expect(lines.every((l) => !l.includes("\n") && JSON.parse(l).jsonrpc === "2.0")).toBe(true);
  });

  test("2025-03-26's batches: one array back, a reply for each request in it and none for its notifications; one of notifications alone gets none", async () => {
    const init = { ...INIT, params: { ...INIT.params, protocolVersion: "2025-03-26" } };
    const { lines, code } = await talk([init], {
      raw: [
        JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "tools/list" }, INITIALIZED, { jsonrpc: "2.0", id: "p", method: "ping" }, call(2, "ticket_view")]),
        JSON.stringify([INITIALIZED]),
        JSON.stringify([{ ...init, id: 9 }, 7]),
      ],
    });
    expect(code).toBe(0);
    const out = lines.map((l) => JSON.parse(l) as Reply | Reply[]);
    expect(out.length).toBe(3);
    expect((out.find((o) => !Array.isArray(o)) as Reply).result!.protocolVersion).toBe("2025-03-26");
    const batches = out.filter((o): o is Reply[] => Array.isArray(o));
    const answered = batches.find((b) => b.some((r) => r.id === 1))!;
    expect(answered.map((r) => r.id)).toEqual([1, "p", 2]);
    expect((byId(answered, 1).result!.tools as { name: string }[]).map((t) => t.name)).toEqual(TOOLS);
    expect(byId(answered, "p").result).toEqual({});
    expect(byId(answered, 2).result!.structuredContent.ticket.slug).toBe(ticket.slug);
    // initialize can't be in one (Lifecycle), and what isn't a message in one is answered as such.
    expect(batches.find((b) => b.some((r) => r.id === 9))).toEqual([
      { jsonrpc: "2.0", id: 9, error: { code: -32600, message: "initialize can't be in a batch." } },
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Not a JSON-RPC 2.0 message." } },
    ]);
  });

  test("the command a harness's MCP config names (wire's mcpServer) starts this server, pinned to this home", async () => {
    // wire writes the config from a devhq whose home is this one.
    const was = process.env.DEVHQ_HOME;
    process.env.DEVHQ_HOME = home;
    const spec = (() => {
      try {
        return mcpServer({ root: wsDir });
      } finally {
        process.env.DEVHQ_HOME = was;
      }
    })();
    expect(spec.args.slice(-2)).toEqual(["mcp", wsDir]);
    expect(spec.env).toEqual({ DEVHQ_HOME: home });
    const { replies } = await talk([INIT, call(1, "ticket_view")], { argv: [spec.command, ...spec.args], env: spec.env });
    expect(byId(replies, 1).result!.structuredContent.ticket.slug).toBe(ticket.slug);
  });
});

describe("the tickets tools", () => {
  test("ticket_view: this workspace's ticket, live, with the reviews waiting on its pull request; another by slug", async () => {
    const other = createTicket({ project: "app", title: "Other" });
    const { replies } = await talk([INIT, call(1, "ticket_view"), call(2, "ticket_view", { slug: other.slug }), call(3, "ticket_view", { slug: "nope-1" }), call(4, "ticket_view", { status: "done" })]);
    const mine = byId(replies, 1).result!;
    expect(mine.isError).toBe(false);
    expect(JSON.parse(mine.content[0].text)).toEqual(mine.structuredContent);
    expect(mine.structuredContent.ticket).toMatchObject({
      slug: ticket.slug,
      project: "app",
      technical_details: "Reads CSV.",
      filed_by: "you",
      pr: { number: 212, state: "OPEN", url: "https://github.com/acme/app/pull/212" },
      reviews: [{ author: "sam", state: "CHANGES_REQUESTED", body: "Handle UTF-16.", acknowledged_at: null }],
    });
    expect(byId(replies, 2).result!.structuredContent.ticket.slug).toBe(other.slug);
    expect(byId(replies, 3).result).toMatchObject({ isError: true, structuredContent: { ok: false, error: { code: "TICKET_NOT_FOUND" } } });
    expect(byId(replies, 4).result).toMatchObject({ isError: true, structuredContent: { error: { message: 'ticket_view takes no argument "status".' } } });
  });

  test("devhq ticket view, for a harness without the tools, gives the same as ticket_view, and prints the reviews waiting", async () => {
    const { replies } = await talk([INIT, call(1, "ticket_view")]);
    const cli = (args: string[]) => Bun.spawnSync([process.execPath, "run", ENTRY, "ticket", "view", ticket.slug, ...args], { env: { ...process.env, HOME: home, DEVHQ_HOME: home } });
    const json = cli(["--json"]);
    expect(JSON.parse(json.stdout.toString())).toEqual(byId(replies, 1).result!.structuredContent.ticket);
    const text = stripAnsi(cli([]).stdout.toString());
    expect(text).toContain("project: app");
    expect(text).toContain("https://github.com/acme/app/pull/212");
    expect(text).toContain("Reviews waiting on the pull request");
    expect(text).toContain("    Handle UTF-16.");
  });

  test("ticket_list: open ones by default, saying what it left out and how to see them", async () => {
    registerProject("lib", join(home, "lib"));
    const lib = createTicket({ project: "lib", title: "Shared parser", status: "done" });
    const { replies } = await talk([INIT, call(1, "ticket_list"), call(2, "ticket_list", { status: "all", project: "lib" }), call(3, "ticket_list", { status: "sideways" })]);
    const open = byId(replies, 1).result!.structuredContent;
    expect(open.tickets.map((t: { slug: string }) => t.slug)).toEqual([ticket.slug]);
    expect(open).toMatchObject({ ok: true, total: 3, left_out: [{ count: 2, why: "done or archived", see: 'status "all" lists them' }] });
    expect(byId(replies, 2).result!.structuredContent).toMatchObject({
      tickets: [{ slug: lib.slug, project: "lib" }],
      left_out: [{ count: 2, why: "in other projects than lib", see: "leave out project" }],
    });
    expect(byId(replies, 3).result!.isError).toBe(true);
  });

  test("ticket_file: into the inbox as this run's, found by its launch id or, without one, by the workspace's live run", async () => {
    const filing = { title: "Retry the upload", description: "Times out under load.", reason: "It failed twice." };
    const withId = await talk([INIT, call(1, "ticket_file", filing)], { env: { DEVHQ_LAUNCH_ID: "L1" } });
    const without = await talk([INIT, call(1, "ticket_file", { ...filing, title: "Second" }), call(2, "ticket_file", { title: "No reason", description: "" })]);
    for (const r of [byId(withId.replies, 1), byId(without.replies, 1)]) {
      expect(r.result!.structuredContent.ticket).toMatchObject({ status: "inbox", project: "app", filed_by: `agent:${runId}` });
    }
    expect(getTicketBySlug(byId(withId.replies, 1).result!.structuredContent.ticket.slug)).toMatchObject({ filed_reason: "It failed twice.", description: "Times out under load." });
    expect(byId(without.replies, 2).result).toMatchObject({ isError: true, structuredContent: { error: { code: "USAGE" } } });
  });

  test("ticket_note: appended to this ticket's technical details, and nothing else; no argument sets a status", async () => {
    const { replies } = await talk([INIT, call(1, "ticket_note", { text: "UTF-16 too." }), call(2, "ticket_note", { text: "x", status: "done" })]);
    expect(byId(replies, 1).result!.structuredContent.technical_details).toMatch(new RegExp(`^Reads CSV\\.\\n\\nNote from run ${runId}, .* UTC:\\nUTF-16 too\\.$`));
    expect(byId(replies, 2).result).toMatchObject({ isError: true, structuredContent: { error: { message: 'ticket.note takes no argument "status".' } } });
    expect(getTicketBySlug(ticket.slug)!.status).toBe("inbox");
  });
});

describe("the task tools", () => {
  const ids = (structured: { tasks: { id: string }[] }) => structured.tasks.map((t) => t.id);

  test("tools/list: each takes its verb's arguments, typed and required as the verb has them, and never --agent: a tool is always the agent", async () => {
    const { replies } = await talk([INIT, { jsonrpc: "2.0", id: 1, method: "tools/list" }]);
    const tools = byId(replies, 1).result!.tools as { name: string; inputSchema: Record<string, any> }[];
    const schema = (name: string) => tools.find((t) => t.name === name)!.inputSchema;
    expect(schema("task_add")).toMatchObject({ type: "object", required: ["title"], additionalProperties: false });
    expect(Object.keys(schema("task_add").properties)).toEqual(["title", "ticket", "body"]);
    expect(schema("task_list").required).toBeUndefined();
    expect(schema("task_list").properties).toMatchObject({
      all: { type: "boolean" },
      source: { type: "string", enum: ["human", "agent"] },
      status: { type: "string", enum: ["open", "all", "todo", "doing", "review", "done"] },
    });
    expect(schema("task_block").required).toEqual(["id", "reason"]);
    expect(schema("task_reply").required).toEqual(["id", "message"]);
    for (const name of ["task_add", "task_done", "task_reply"]) expect([name, "agent" in schema(name).properties]).toEqual([name, false]);
  });

  test("task_add and task_list: on this workspace's ticket by default, as the agent's plan below his tasks; another ticket's, or every one's, when asked", async () => {
    const other = createTicket({ project: "app", title: "Other" });
    const pin = createTask({ ticketSlug: ticket.slug, title: "Header misaligned", kind: "element" });
    const old = createTask({ ticketSlug: ticket.slug, title: "Read the CSV" });
    getDb().run("UPDATE tasks SET status = 'done' WHERE id = ?", [old.id]);
    const theirs = createTask({ ticketSlug: other.slug, title: "Check the totals" });

    const added = await talk([INIT, call(1, "task_add", { title: "Write the parser", body: "Header first." }), call(2, "task_add", { title: "Elsewhere", ticket: other.slug })]);
    const step = byId(added.replies, 1).result!;
    expect(step).toMatchObject({
      isError: false,
      structuredContent: { ok: true, task: { ticketSlug: ticket.slug, title: "Write the parser", source: "agent", kind: "task", status: "todo", messages: [{ author: "agent", body: "Header first." }] } },
    });
    const stepId = step.structuredContent.task.id as string;
    const elsewhere = byId(added.replies, 2).result!.structuredContent.task;
    expect(elsewhere).toMatchObject({ ticketSlug: other.slug, source: "agent" });

    // Reads and refusals only: what each answers doesn't hang on the order they run in.
    const { replies } = await talk([
      INIT,
      call(1, "task_list"),
      call(2, "task_list", { all: true }),
      call(3, "task_list", { ticket: other.slug }),
      call(4, "task_list", { source: "agent" }),
      call(5, "task_list", { status: "all" }),
      call(6, "task_add", { title: "Mine", agent: true }),
      call(7, "task_add", {}),
    ]);
    expect(byId(replies, 1).result!.structuredContent).toMatchObject({ ok: true, ticket: ticket.slug, status: "open", done_hidden: 1 });
    expect(ids(byId(replies, 1).result!.structuredContent)).toEqual([pin.id, stepId]);
    expect(byId(replies, 2).result!.structuredContent.ticket).toBeNull();
    expect(ids(byId(replies, 2).result!.structuredContent).sort()).toEqual([pin.id, theirs.id, stepId, elsewhere.id].sort());
    expect(ids(byId(replies, 3).result!.structuredContent)).toEqual([theirs.id, elsewhere.id]);
    expect(ids(byId(replies, 4).result!.structuredContent)).toEqual([stepId]);
    expect(ids(byId(replies, 5).result!.structuredContent)).toEqual([pin.id, old.id, stepId]);
    expect(byId(replies, 6).result).toMatchObject({ isError: true, structuredContent: { ok: false, error: { code: "USAGE", message: 'task_add takes no argument "agent".' } } });
    expect(byId(replies, 7).result).toMatchObject({ isError: true, structuredContent: { error: { code: "USAGE", message: "task_add needs title." } } });
  });

  test("task_start, task_block, task_reply and task_done, as the agent: done finishes its own step and a task he added, and puts his pin in review", async () => {
    const step = createTask({ ticketSlug: ticket.slug, title: "Write the parser", source: "agent" });
    const finished = createTask({ ticketSlug: ticket.slug, title: "Read the header", source: "agent" });
    const mine = createTask({ ticketSlug: ticket.slug, title: "Parse UTF-16" });
    const pin = createTask({ ticketSlug: ticket.slug, title: "Header misaligned", kind: "element", body: "Off by 2px." });
    const region = createTask({ ticketSlug: ticket.slug, title: "Footer overlaps", kind: "region" });

    const { replies } = await talk([
      INIT,
      call(1, "task_start", { id: step.id }),
      call(2, "task_block", { id: mine.id, reason: "Waits on the sample file" }),
      call(3, "task_reply", { id: pin.id, message: "Which button?" }),
      call(4, "task_done", { id: finished.id, note: "Parsed it." }),
      call(5, "task_done", { id: region.id, note: "Moved the footer." }),
      call(6, "task_done", { id: mine.id }),
      call(7, "task_view", { id: "tsk-000000" }),
      call(8, "task_block", { id: step.id }),
    ]);
    for (const id of [1, 2, 3, 4, 5, 6]) expect([id, byId(replies, id).result!.isError]).toEqual([id, false]);
    expect(getTask(step.id)).toMatchObject({ status: "doing" });
    expect(getTask(finished.id)).toMatchObject({ status: "done", resolvedAt: expect.any(Number), messages: [{ author: "agent", body: "Parsed it." }] });
    // His region pin, finished by the agent: for him to check on the page.
    expect(getTask(region.id)).toMatchObject({ status: "review", resolvedAt: null, messages: [{ author: "agent", body: "Moved the footer." }] });
    // His own plain task is done whoever finishes it; its block cleared with it.
    expect(getTask(mine.id)).toMatchObject({ status: "done", blockedReason: null });
    expect(byId(replies, 7).result).toMatchObject({ isError: true, structuredContent: { error: { code: "TASK_NOT_FOUND" } } });
    expect(byId(replies, 8).result).toMatchObject({ isError: true, structuredContent: { error: { message: "task_block needs reason." } } });

    const after = await talk([INIT, call(1, "task_block", { id: step.id, reason: "Waits on the design" })]);
    expect(byId(after.replies, 1).result!.structuredContent.task).toMatchObject({ status: "doing", blockedReason: "Waits on the design" });
    const later = await talk([INIT, call(1, "task_unblock", { id: step.id }), call(2, "task_view", { id: pin.id })]);
    expect(byId(later.replies, 1).result!.structuredContent.task).toMatchObject({ status: "doing", blockedReason: null });
    expect(byId(later.replies, 2).result!.structuredContent.task).toMatchObject({
      id: pin.id,
      kind: "element",
      status: "todo",
      messages: [{ author: "user", body: "Off by 2px." }, { author: "agent", body: "Which button?" }],
    });
  });

  test("a session whose launch id names no live run gets no ticket of its own: task_add and task_list name one, as ticket_view does", async () => {
    const { replies } = await talk(
      [INIT, call(1, "task_list"), call(2, "task_add", { title: "Lost" }), call(3, "task_list", { ticket: ticket.slug }), call(4, "task_add", { title: "Placed", ticket: ticket.slug })],
      { env: { DEVHQ_LAUNCH_ID: "L-gone" } },
    );
    expect(byId(replies, 1).result).toMatchObject({ isError: true, structuredContent: { error: { code: "SESSION_RUN_ENDED" } } });
    expect(byId(replies, 2).result).toMatchObject({ isError: true, structuredContent: { error: { code: "SESSION_RUN_ENDED" } } });
    expect(byId(replies, 3).result).toMatchObject({ isError: false, structuredContent: { ticket: ticket.slug, tasks: [] } });
    expect(byId(replies, 4).result!.structuredContent.task).toMatchObject({ ticketSlug: ticket.slug, source: "agent" });
  });
});

describe("the env tools", () => {
  test("service_status, service_wait, service_why and service_logs answer from SERVICE_TOOLS, a known failure as a tool error", async () => {
    const { replies } = await talk([
      INIT,
      call(1, "service_status"),
      call(2, "service_wait", { name: "web", timeout: "1s" }),
      call(3, "service_why", { name: "nope" }),
      call(4, "service_logs", { name: "web" }),
    ]);
    expect(byId(replies, 1).result).toMatchObject({ isError: false, structuredContent: { ok: true, services: [{ name: "web" }] } });
    expect(byId(replies, 2).result!.isError).toBe(false);
    expect(byId(replies, 2).result!.structuredContent.ok).toBe(false);
    expect(byId(replies, 3).result).toMatchObject({ isError: true, structuredContent: { ok: false, error: { code: expect.any(String) } } });
    expect(byId(replies, 4).result!.isError).toBe(true);
  });
});

describe("the transport", () => {
  /** A server with one tool that answers only when told to. */
  function slowServer() {
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const server: ServerSpec = {
      info: { name: "t", version: "0" },
      instructions: "",
      tools: [{ name: "slow", description: "", inputSchema: { type: "object" }, call: async () => (await gate, { result: { ok: true }, isError: false }) }],
    };
    return { server, release };
  }

  /** Lines fed one at a time, each once the previous has been read, then the end. */
  async function* feed(lines: string[], between: () => Promise<void> = async () => {}) {
    for (const line of lines) {
      yield `${line}\n`;
      await between();
    }
  }

  test("a slow call holds up no other request; a cancelled one is never answered; the end waits for what is in flight", async () => {
    const { server, release } = slowServer();
    const out: string[] = [];
    const lines = [call(1, "slow"), call(2, "slow"), { jsonrpc: "2.0", id: 3, method: "ping" }, { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } }].map((m) => JSON.stringify(m));
    const done = serveLines(feed(lines), (l) => void out.push(l), server);
    // The ping is answered while both slow calls wait.
    await new Promise((r) => setTimeout(r, 20));
    expect(out.map((l) => JSON.parse(l).id)).toEqual([3]);
    release();
    await done;
    expect(out.map((l) => JSON.parse(l).id)).toEqual([3, 1]);
    expect(out.every((l) => l.endsWith("\n") && l.indexOf("\n") === l.length - 1)).toBe(true);
  });

  test("a message split across reads, and a last line with no line break, are each read whole", async () => {
    const { server } = slowServer();
    const out: string[] = [];
    const ping = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" });
    async function* chunks() {
      yield new TextEncoder().encode(ping.slice(0, 10));
      yield new TextEncoder().encode(`${ping.slice(10)}\n${ping.replace("7", "8")}`);
    }
    await serveLines(chunks(), (l) => void out.push(l), server);
    expect(out.map((l) => JSON.parse(l).id)).toEqual([7, 8]);
  });

  test("on a ledger with migrations pending it still starts, and each ticket tool says the ledger is behind", async () => {
    resetDbPath();
    for (const f of ["devhq.db", "devhq.db-wal", "devhq.db-shm"]) rmSync(join(home, ".devhq", f), { force: true });
    applyMigrations(join(home, ".devhq", "devhq.db"), 16);
    const { replies, lines } = await talk([INIT, call(1, "ticket_view")]);
    expect(byId(replies, 0).result!.serverInfo.name).toBe("devhq");
    expect(byId(replies, 1).result).toMatchObject({ isError: true, structuredContent: { error: { code: "DB_NEEDS_MIGRATION" } } });
    expect(lines.length).toBe(2);
  });
});
