import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "fs";
import { join, relative } from "path";
import { RUN_LABEL, type Terminal, type TerminalFacts, type TerminalRef } from "../src/core/agents/terminal";
import { hcTerminal } from "../src/core/agents/terminal-hc";
import { argvArgs, matchVerb } from "../src/cli/verbs";
import { TEXT } from "../src/cli/text";
import { getDb, resetDbPath, setDbPath } from "../src/core/db";
import type { TerminalBackends } from "../src/core/facts";
import { eventsOfTicket } from "../src/core/ledger/events";
import { createRun, endRun, getRun } from "../src/core/ledger/runs";
import { deck, type Card } from "../src/core/needs";
import { readFacts } from "../src/core/facts";
import { registerProject, registerWorkspace } from "../src/core/registry";
import { sessionsOf } from "../src/core/sessions";
import { createTask } from "../src/core/tasks";
import { createTicket, getTicketBySlug, updateTicket, type Ticket } from "../src/core/tickets";
import type { TranscriptCache } from "../src/core/transcripts/cache";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { httpArgs, matchRoute, readArgs, VERBS, verbNamed, type VerbContext } from "../src/core/verbs";
import { chat, claudeTerminal, terminal } from "./deck-fixtures";
import { DevhqError } from "../src/ui";
import { cleanupTmpDirs, filesIn, tmpDir } from "./helpers";
import { makeStandins } from "./standins";

beforeEach(() => {
  const dir = tmpDir();
  setDbPath(join(dir, "test.db"));
  setUserConfigPath(join(dir, "user-config.yaml"));
});

afterEach(() => {
  resetDbPath();
  resetUserConfigPath();
  cleanupTmpDirs();
});

// ── A spy backend ───────────────────────────────────────────────────────────

const addr = (ref: TerminalRef) => (ref.machine ? `${ref.machine}/${ref.id}` : ref.id);

/** A Terminal over fixed terminals that records every method called on it. */
function spyTerminal(id: "hc" | "tmux", terminals: TerminalFacts[] = [], screens: Record<string, string> = {}) {
  const calls: string[] = [];
  const t: Terminal = {
    id,
    label: id === "hc" ? "Herdr Core" : "tmux",
    can: { status: id === "hc", machines: id === "hc", events: false, attach: false, manageHosts: false, daemonControl: false },
    run: async () => (calls.push("run"), { machine: null, id: "tnew" }),
    get: async (ref) => (calls.push("get"), terminals.find((x) => addr(x.ref) === addr(ref)) ?? null),
    list: async (q) => (calls.push("list"), terminals.filter((x) => q.machine === undefined || q.machine === "*" || x.ref.machine === q.machine)),
    read: async (ref) => {
      calls.push("read");
      const text = screens[addr(ref)];
      if (text === undefined) throw new Error(`no screen for ${addr(ref)}`);
      return { text, complete: true };
    },
    kill: async () => void calls.push("kill"),
    setLabel: async () => void calls.push("setLabel"),
    attachArgv: (ref) => (calls.push("attachArgv"), ["hc", "attach", addr(ref)]),
    machines: async () => (calls.push("machines"), []),
    send: async () => (calls.push("send"), "sent"),
    interrupt: async () => void calls.push("interrupt"),
    // Peek's terminal: a verb that reached for it would be seen here, as one that types.
    attach: async () => {
      calls.push("attach");
      throw new Error("no verb attaches to a terminal");
    },
  };
  return { terminal: t, calls };
}

function fakeCache(chats: ReturnType<typeof chat>[]): () => TranscriptCache {
  return () => ({
    refresh: async () => {
      throw new Error("a verb never runs the full refresh: that is the daemon's");
    },
    refreshFolders: async () => ({ files: 0, read: 0, bytesRead: 0, dropped: 0, failed: [] }),
    chatsForFolder: (folder) => chats.filter((c) => c.folder === folder),
    chatsActiveSince: (at) => chats.filter((c) => c.lastActivityAt >= at),
    chatBySession: (harness, id) => chats.find((c) => c.harness === harness && c.sessionId === id) ?? null,
    close: () => {},
  });
}

function ctxWith(backends: TerminalBackends, over: Partial<VerbContext> = {}): VerbContext {
  return {
    actor: "you",
    actorRef: null,
    cwd: "/",
    interactive: null,
    backends,
    transcripts: () => null,
    tidy: { doctor: () => [] },
    now: () => Date.now(),
    ...over,
  };
}

const run = (name: string, args: Record<string, unknown>, ctx: VerbContext) => {
  const verb = verbNamed(name);
  return verb.handler(readArgs(verb, args, (a) => `missing ${a.name}`), ctx);
};

/** A ticket with a live claude run in t1 (labelled with its launch id), blocked on a Bash command; `others` beside it. */
function blockedRun(others: TerminalFacts[] = []): { ticket: Ticket; hc: ReturnType<typeof spyTerminal>; ctx: VerbContext } {
  registerProject("app", "/repos/app");
  const ticket = createTicket({ project: "app", title: "Aging report importer" });
  createRun({ ticket_id: ticket.id, project: "app", folder: "/ws/app/aging", harness: "claude", terminal_backend: "hc", terminal_id: "t1", launch_id: "L1", trust: "ask", started_by: "you", harness_session_id: "s-1" });
  const hc = spyTerminal(
    "hc",
    [claudeTerminal({ id: "t1", cwd: "/ws/app/aging", status: "blocked", blockedKind: "permission", message: "approve Bash: psql -f m.sql", statusAt: Date.now() - 180_000, turn: 12, labels: { [RUN_LABEL]: "L1", where: "Projects / payroll-api" } }), ...others],
    { t1: "Do you want to proceed?\n" },
  );
  const ctx = ctxWith(
    { hc: hc.terminal, tmux: spyTerminal("tmux").terminal },
    { transcripts: fakeCache([chat({ sessionId: "s-1", folder: "/ws/app/aging", chatUrl: "https://claude.ai/code/session_1", title: "devbox-claude-acme-1" })]) },
  );
  return { ticket, hc, ctx };
}

// ── The table ───────────────────────────────────────────────────────────────

describe("the verb table (design §3, §7)", () => {
  test("names, command-line words and routes are each unique, and every route's segments are arguments", () => {
    const unique = (xs: string[]) => expect(new Set(xs).size).toBe(xs.length);
    unique(VERBS.map((v) => v.name));
    unique(VERBS.filter((v) => v.cli).map((v) => v.cli!.join(" ")));
    unique(VERBS.filter((v) => v.http).map((v) => `${v.http!.method} ${v.http!.path}`));
    for (const v of VERBS) {
      unique(v.args.map((a) => a.name));
      for (const seg of v.http?.path.split("/").filter((s) => s.startsWith(":")) ?? []) {
        expect([v.name, v.args.some((a) => a.name === seg.slice(1))]).toEqual([v.name, true]);
      }
    }
  });

  test("S1's verbs are there, on design §7's words and routes", () => {
    const row = (name: string) => {
      const v = verbNamed(name);
      return [v.cli?.join(" ") ?? null, v.http ? `${v.http.method} ${v.http.path}` : null];
    };
    expect(row("home")).toEqual(["", "GET /api/home"]);
    expect(row("agent.open")).toEqual(["open", "GET /api/runs/:target/chat"]);
    expect(row("agent.peek")).toEqual(["peek", "GET /api/runs/:target/screen"]);
    expect(row("agent.adopt")).toEqual(["adopt", "POST /api/runs/adopt"]);
    expect(row("seen")).toEqual(["seen", "POST /api/tickets/:ticket/seen"]);
    expect(row("review.open")).toEqual(["review open", "POST /api/tickets/:ticket/reviews/:pr/open"]);
  });

  test("S1's voyage verbs are gone, voyages folded into projects (acme-225): no verb is named voyage.*, nor is under devhq voyage or /api/voyages", () => {
    expect(VERBS.filter((v) => v.name.startsWith("voyage.") || v.cli?.[0] === "voyage" || v.http?.path.startsWith("/api/voyages")).map((v) => v.name)).toEqual([]);
  });

  test("S5's connection verbs and Look are gone (acme-223): no verb is named steer, brief, walked, standing, checked or look", () => {
    for (const name of ["steer", "brief", "walked", "standing", "checked", "look"]) {
      expect([name, VERBS.some((v) => v.name === name || v.cli?.[0] === name)]).toEqual([name, false]);
    }
  });

  test("every verb the command line names has a text renderer", () => {
    for (const v of VERBS.filter((v) => v.cli)) expect([v.name, typeof TEXT[v.name]]).toEqual([v.name, "function"]);
  });
});

describe("reading arguments", () => {
  test("values are read by kind; unknown, missing and out-of-range ones are refused", () => {
    const peek = verbNamed("agent.peek");
    expect(readArgs(peek, { target: "t3", lines: "40" }, () => "m")).toEqual({ target: "t3", lines: 40 });
    expect(() => readArgs(peek, { target: "t3", lines: "many" }, () => "m")).toThrow("--lines <n> must be a whole number");
    expect(() => readArgs(peek, {}, (a) => `Missing ${a.name}`)).toThrow("Missing target");
    expect(() => readArgs(peek, { target: "t3", force: true }, () => "m")).toThrow('agent.peek takes no argument "force"');
    expect(() => readArgs(verbNamed("home"), { range: "forever" }, () => "m")).toThrow("is one of today, since-yesterday, this-week");
    // A number given for text, as a view named by its id: still the text it is named by.
    expect(readArgs(verbNamed("view.rm"), { view: 3 }, () => "m")).toEqual({ view: "3" });
  });

  test("HTTP: a route names its verb and path arguments; GET reads the query, POST the body", () => {
    const m = matchRoute("GET", "/api/runs/thinkpad%2Ft3/screen")!;
    expect(m.verb.name).toBe("agent.peek");
    expect(httpArgs(m.verb, { params: m.params, query: { lines: "200" }, body: null })).toEqual({ target: "thinkpad/t3", lines: 200 });
    const seen = matchRoute("POST", "/api/tickets/acme-127/seen")!;
    expect(httpArgs(seen.verb, { params: seen.params, query: {}, body: {} })).toEqual({ ticket: "acme-127" });
    expect(matchRoute("DELETE", "/api/seen/42")).toMatchObject({ verb: { name: "seen.undo" }, params: { event: "42" } });
    expect(matchRoute("GET", "/api/nothing")).toBeNull();
    expect(matchRoute("POST", "/api/home")).toBeNull();
  });

  test("the command line: words name the verb, the longest first; bare devhq is home", () => {
    const name = (argv: string[]) => matchVerb(argv)?.verb.name ?? null;
    expect(name([])).toBe("home");
    expect(name(["--json"])).toBe("home");
    expect(name(["open", "acme-1"])).toBe("agent.open");
    expect(name(["seen", "acme-1"])).toBe("seen");
    expect(name(["seen", "undo", "4"])).toBe("seen.undo");
    expect(name(["view", "move", "x", "2"])).toBe("view.move");
    expect(name(["view"])).toBeNull();
    expect(name(["ticket", "list"])).toBeNull();
    expect(argvArgs(verbNamed("view.move"), ["Blocked", "2", "--json"])).toEqual({ view: "Blocked", to: 2 });
    expect(() => argvArgs(verbNamed("view.move"), ["Blocked"])).toThrow("Missing <place>.\n\nUsage: devhq view move <view> <place> [--json]");
  });
});

// ── #23: no verb sends text to a session ────────────────────────────────────

describe("#23: no verb sends text or keys to a session", () => {
  test("every handler in the table, run for real, touches terminals only to start, list, get, read, name and kill them", async () => {
    const { ticket, hc, ctx } = blockedRun([claudeTerminal({ id: "t2", cwd: "/home/me/p", status: "idle" })]);
    const tmux = spyTerminal("tmux");
    const other = createTicket({ project: "app", title: "Other" });
    const prev = { EDITOR: process.env.EDITOR, VISUAL: process.env.VISUAL };
    process.env.EDITOR = "true";
    process.env.VISUAL = "";
    const seenFirst = await run("seen", { ticket: ticket.slug }, { ...ctx, backends: { hc: hc.terminal, tmux: tmux.terminal } });
    // Something for undo to take back: a view moved.
    const moved = await run("view.move", { view: "Blocked", to: 1 }, ctx);
    // A pin of his and a task to delete, for the task verbs: none reaches a terminal, the agent finishing his pin included.
    const pin = createTask({ ticketSlug: ticket.slug, title: "The button is off by 2px", kind: "element" });
    const scrap = createTask({ ticketSlug: ticket.slug, title: "Scrap" });
    const calls: Record<string, Record<string, unknown>> = {
      home: {},
      "agent.open": { target: ticket.slug },
      "agent.peek": { target: ticket.slug, lines: 50 },
      "agent.adopt": { terminal: "t2", ticket: other.slug },
      // Refused: t2 is on a ticket once adopted, and "app" is no registered project. Mapping only labels a terminal.
      "agent.project": { terminal: "t2", project: "app" },
      "review.open": { ticket: ticket.slug, pr: 212 },
      seen: { ticket: ticket.slug },
      "seen.undo": { event: seenFirst.event },
      // Refused here (the project isn't on disk, no conversation is known), which is the point: whatever a start does, it sends nothing.
      "agent.start": { ticket: other.slug },
      "agent.resume": { ticket: other.slug },
      // The other ticket's run (the adopted t2), so ticket.file and ticket.note still have L1's live run to file under.
      "agent.stop": { target: other.slug },
      // No such run: refused before it could do anything.
      "run.forget": { run: 999, yes: true },
      "ticket.ready": {},
      "ticket.file": { title: "Fix the flaky import test", reason: "it failed twice here" },
      "ticket.note": { text: "The importer reads UTF-16 files too." },
      "project.link-memory": { name: "app", "dry-run": true },
      // The workspace verbs, refused for want of a repo on disk or a workspace there: none reaches a terminal either way.
      "workspace.create": { branch: "feat", project: "app" },
      "workspace.list": {},
      "workspace.status": { "no-fetch": true },
      "workspace.cleanup": { branch: "feat", project: "app" },
      "workspace.convert": { branch: "feat" },
      "workspace.add-repo": { branch: "feat", adding: "app" },
      // Settings': a temp config file and ledger; none touches a terminal.
      "config.show": {},
      "config.set": { org: "acme" },
      "project.list": { all: true },
      "project.add": { source: "/no/such/repo" },
      "project.archive": { name: "nope" },
      "project.unarchive": { name: "nope" },
      // No such project: refused before it could relabel a terminal (which only names one).
      "project.edit": { project: "nope", name: "nope2" },
      "project.rename": { project: "nope", name: "nope2" },
      "device.list": {},
      "device.revoke": { id: 99 },
      // Fleet reads the harbour: hc's terminals and machines, the ledger; no harness is asked whether it can run.
      fleet: {},
      // S4-B: his ticket edits and saved views, in the ledger; view.list reads the Chart's facts, so it lists terminals.
      "ticket.new": { title: "Write the importer", project: "app" },
      "ticket.edit": { ticket: other.slug, field: "title", value: "Other, renamed", was: "Other" },
      "ticket.status": { ticket: other.slug, status: "refined", was: "inbox" },
      "ticket.dep.add": { ticket: other.slug, on: ticket.slug },
      "ticket.dep.rm": { ticket: other.slug, on: ticket.slug },
      "ticket.rank": { ticket: other.slug, before: ticket.slug },
      "ticket.archive": { ticket: other.slug, reason: "done in another ticket", was: "refined" },
      "view.list": {},
      "view.save": { name: "Mine", query: "kind=board&group=status" },
      "view.rm": { view: "Mine" },
      "view.move": { view: "All work", to: 6 },
      // No such removal: refused before it could do anything.
      "view.restore": { event: 999 },
      undo: { event: moved.event },
      // v2 Phase 1: a ticket's tasks, in the ledger.
      "task.add": { title: "Write the parser", ticket: ticket.slug, agent: true },
      "task.list": { all: true, status: "all" },
      "task.view": { id: pin.id },
      "task.start": { id: pin.id },
      "task.block": { id: pin.id, reason: "Waits on the design" },
      "task.unblock": { id: pin.id },
      "task.reply": { id: pin.id, message: "Moved it 2px left.", agent: true },
      "task.done": { id: pin.id, note: "Fixed.", agent: true },
      "task.resolve": { id: pin.id },
      "task.reopen": { id: pin.id },
      "task.rm": { id: scrap.id },
    };
    const mayRefuse = new Set([
      "agent.project", "agent.start", "agent.resume", "agent.stop", "run.forget", "workspace.create", "workspace.cleanup", "workspace.convert", "workspace.add-repo",
      "project.add", "project.archive", "project.unarchive", "project.edit", "project.rename", "device.revoke", "view.restore",
    ]);
    // A scratch ~/.agents for link-memory, never the real one.
    const userHome = tmpDir();
    mkdirSync(join(userHome, ".agents", "memory"), { recursive: true });
    writeFileSync(join(userHome, ".agents", "memory", "projects.json"), "{}\n");
    try {
      // A verb added to the table without a case here fails, so the walk covers the whole table.
      expect(Object.keys(calls).sort()).toEqual(VERBS.map((v) => v.name).sort());
      for (const v of VERBS) {
        // The filing verbs answer an agent: the run's session, by the launch id it carries.
        const launchId = v.name === "ticket.file" || v.name === "ticket.note" ? "L1" : null;
        const ran = v.handler(readArgs(v, calls[v.name], (a) => `missing ${a.name}`), {
          ...ctx,
          launchId,
          userHome,
          availability: async () => [],
          backends: { hc: hc.terminal, tmux: tmux.terminal },
        });
        await (mayRefuse.has(v.name) ? ran.catch((err) => expect(err).toBeInstanceOf(DevhqError)) : ran);
      }
    } finally {
      process.env.EDITOR = prev.EDITOR;
      process.env.VISUAL = prev.VISUAL;
    }
    const touched = new Set([...hc.calls, ...tmux.calls]);
    // Neither send, interrupt nor attach: no verb types into a session or holds its terminal (#23, #33). A label names one.
    expect([...touched].filter((c) => !["run", "list", "get", "read", "attachArgv", "machines", "kill", "setLabel"].includes(c))).toEqual([]);
    expect(hc.calls).toContain("read");
    // agent.stop stopped the blocked run: the positive control that a verb reaching for a terminal is seen.
    expect(hc.calls).toContain("kill");
  });
});

/** Every line of devhq's source (src/) that sends keys or text to a terminal, as `file: line`. */
function keySendingLines(): string[] {
  const root = join(import.meta.dir, "..");
  const src = join(root, "src");
  const files = (readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts"));
  // hc's keys verb is named only where it is called: "keys" alone is a word in many lists.
  const SENDS = /\bsendKeys\(|["']send-keys["']|\[\s*["'](send|interrupt)["']|\bcall\(\[\s*["']keys["']|\.(send|sendForce|pressKeys|interrupt|passKeys)!?\(/;
  return files.flatMap((f) =>
    readFileSync(join(src, f), "utf8")
      .split("\n")
      .filter((l) => SENDS.test(l) && !/^\s*(\*|\/\/)/.test(l))
      .map((l) => `${relative(root, join(src, f))}: ${l.trim()}`),
  ).sort();
}

describe("#23, #33, #48: nothing in the codebase sends keys to a session but a launch, Peek's socket, and Chrome Canvas's explicit user Send", () => {
  test("every place that types into a terminal starts its program, passes his keys from his socket, or is Chrome Canvas's single explicit user Send site (#48)", () => {
    expect(keySendingLines().filter((l) => !l.startsWith("src/core/agents/hc-wire.ts") && !l.startsWith("src/core/agents/hc-attach.ts"))).toEqual([
      // send is called only by Chrome Canvas (#48); interrupt has no caller in v2.0 (#23).
      'src/core/agents/terminal-hc.ts: const r = await call(["interrupt", "--json", hcAddress(ref)]);',
      'src/core/agents/terminal-hc.ts: const r = await call(["send", "--json", "--", hcAddress(ref), text], SEND_TIMEOUT_MS);',
      'src/core/agents/terminal-tmux.ts: const r = runner(["send-keys", "-t", target(ref.id), "C-c"]);',
      "src/core/agents/terminal-tmux.ts: sendKeys({ ...at(ref.id), line: text }, runner);",
      // A launch: the program's exec line, into the fresh window it runs in.
      "src/core/agents/terminal-tmux.ts: sendKeys({ session, windowName, line: execLine(spec) }, runner);",
      // The primitive itself.
      'src/core/tmux.ts: "send-keys",',
      "src/core/tmux.ts: export function sendKeys(",
      // #33: his keys, from his open socket, while he holds Peek's terminal. The one caller of passKeys.
      "src/web/terminal-socket.ts: if (s.attachment) s.attachment.passKeys(stream, frame.subarray(4));",
      // #48 (amending #23): localhost-only Chrome Canvas bridge, bearer-token & pinned-origin gated — sole synchronous user-triggered send site.
      "src/core/chrome-bridge.ts: const outcome = await this.backends.hc.send(resolved.ref, prompt);",
      // Amending #23 as #48 did: his explicit answer to a blocked prompt, from Canvas's Side Panel or a paired page's
      // Blocked card, through one function, only while it is blocked on the prompt he saw. No verb reaches it.
      'src/core/agents/terminal-hc.ts: const r = await call(["keys", "--json", hcAddress(ref), ...promptKeys(keys)], SEND_TIMEOUT_MS);',
      'src/core/agents/terminal-hc.ts: const r = await call(["send", "--force", "--json", "--", hcAddress(ref), promptText(text)], SEND_TIMEOUT_MS);',
      'src/core/blocked-respond.ts: if (answer.keys.length > 0 && (await terminal.pressKeys!(ref, answer.keys)) === "gone") return GONE;',
      'src/core/blocked-respond.ts: if (answer.text !== null && (await terminal.sendForce!(ref, answer.text)) === "gone") return GONE;',
    ].sort());
  });

  test("a terminal's input (a DATA frame on its stream) is sent only by passKeys, AUTOMATIC_INPUT never, and only the server reaches the socket's handler", () => {
    const root = join(import.meta.dir, "..");
    const src = join(root, "src");
    const files = (readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts"));
    const code = (f: string) => readFileSync(join(src, f), "utf8").split("\n").filter((l) => !/^\s*(\*|\/\/)/.test(l));
    const using = (pattern: RegExp) => files.flatMap((f) => code(f).filter((l) => pattern.test(l)).map((l) => `${f}: ${l.trim()}`)).sort();
    // DATA goes on channel 0 as JSON-RPC (a call), and on a stream only for a "keys" input, which only passKeys makes.
    expect(using(/KIND\.DATA\b/).filter((l) => !l.includes("f.kind") && !l.includes("kind !== KIND.DATA") && !l.includes("kind === KIND.DATA"))).toEqual([
      'core/agents/hc-attach.ts: if (p.name === "attached" && i.stream === p.stream) return p.conn.send(p.channel, KIND.DATA, i.bytes);',
      "core/agents/hc-wire.ts: this.send(0, KIND.DATA, body);",
    ]);
    const attach = code("core/agents/hc-attach.ts").join("\n");
    expect(attach).toMatch(/case "keys":\s*if \(p\.name === "attached" && i\.stream === p\.stream\) return p\.conn\.send\(p\.channel, KIND\.DATA, i\.bytes\);/);
    expect(using(/type: "keys",/)).toEqual(['core/agents/hc-attach.ts: post({ type: "keys", stream: of, bytes });']);
    expect(attach).toMatch(/passKeys\(of, bytes\) \{\s*post\(\{ type: "keys", stream: of, bytes \}\);\s*\}/);
    // AUTOMATIC_INPUT is named, so a frame can be read, and never sent.
    expect(using(/AUTOMATIC_INPUT/)).toEqual(["core/agents/hc-wire.ts: export const KIND = { DATA: 0, CREDIT: 1, CLOSE: 2, RESIZE: 3, FOCUS: 4, FACTS: 5, AUTOMATIC_INPUT: 6 } as const;"]);
    // The socket's handler is the server's alone: no verb, poller or command line reaches it.
    expect(using(/terminalSocketHandler/)).toEqual([
      "commands/ui.ts: else terminalSocketHandler.close?.(ws as ServerWebSocket<TerminalSocket>, code, reason);",
      "commands/ui.ts: else terminalSocketHandler.open?.(ws as ServerWebSocket<TerminalSocket>);",
      'commands/ui.ts: import { terminalSocketHandler, type TerminalSocket } from "../web/terminal-socket";',
      "commands/ui.ts: terminalSocketHandler.message(ws as ServerWebSocket<TerminalSocket>, message);",
      "web/terminal-socket.ts: export const terminalSocketHandler: WebSocketHandler<TerminalSocket> = {",
    ]);
    // #48: Chrome Canvas's dispatchFeedback has exactly one caller across src/, directly inside the `feedback.send` WebSocket case.
    expect(using(/\bdispatchFeedback\s*\(/)).toEqual([
      "core/chrome-bridge.ts: async dispatchFeedback(batch: FeedbackBatch): Promise<FeedbackDispatchResult> {",
      "server/chrome.ts: .dispatchFeedback(batch)",
    ]);
    const chromeRouteSrc = code("server/chrome.ts").join("\n");
    expect(chromeRouteSrc).toMatch(/case "feedback\.send":\s*\{[\s\S]*?s\.bridge\s*\.dispatchFeedback\(batch\)[\s\S]*?return;\s*\}/);
    const betweenFeedbackCaseAndCall = chromeRouteSrc.slice(
      chromeRouteSrc.indexOf('case "feedback.send":'),
      chromeRouteSrc.indexOf(".dispatchFeedback(batch)"),
    );
    expect(betweenFeedbackCaseAndCall.match(/\bcase\s+"/g)).toEqual(['case "']);
    // A blocked prompt's answer has two callers, each his explicit press: Canvas's Side Panel and a page's Blocked card or Peek. No verb.
    expect(using(/\brespondToBlockedTerminal\s*\(/)).toEqual([
      "core/blocked-respond.ts: export async function respondToBlockedTerminal(terminal: Terminal, ref: TerminalRef, req: BlockedRespondRequest): Promise<BlockedRespondResult> {",
      "core/chrome-bridge.ts: const result = await respondToBlockedTerminal(t.backend, t.resolved.ref, req);",
      "web/routes.ts: const result = await respondToBlockedTerminal(r.web().verbs.backends.hc, s.terminal.ref, {",
    ]);
    expect(using(/\brespondSessionBlockedPrompt\s*\(/)).toEqual([
      "core/chrome-bridge.ts: async respondSessionBlockedPrompt(sessionKey: string, req: BlockedRespondRequest): Promise<BlockedRespondResult> {",
      "server/chrome.ts: .respondSessionBlockedPrompt(sessionKey, {",
    ]);
  });
});

// ── The S1 handlers ─────────────────────────────────────────────────────────

describe("home", () => {
  test("the Deck and the logbook, from the facts it gathers, Tidy included; it never runs doctor, whose failed checks are Settings › Doctor's (acme-220)", async () => {
    const { ticket, ctx } = blockedRun();
    let asked = 0;
    const caddy = { name: "caddy", state: "failed" as const, detail: "Caddy isn't running.", fix: "devhq daemon start" };
    const r = await run("home", {}, { ...ctx, tidy: { doctor: () => (asked++, [caddy]) } });
    expect(r).toMatchObject({
      counts: { waiting: 1, sailing: 0, anchored: 0 },
      shown: [{ kind: "blocked", ticket: { slug: ticket.slug }, view: { says: "wants-to-run", text: "psql -f m.sql" } }],
      more: [],
      tidy: [],
      logbook: { range: "since-yesterday", groups: [] },
    });
    expect(asked).toBe(0);
  });
});

describe("agent.open (design §7, W21)", () => {
  test("a ticket's run: its Remote Control link", async () => {
    const { ticket, ctx } = blockedRun();
    expect(await run("agent.open", { target: ticket.slug }, ctx)).toMatchObject({
      ticket: { slug: ticket.slug },
      chat: { kind: "remote", url: "https://claude.ai/code/session_1", line: "Remote Control · devbox-claude-acme-1" },
    });
  });

  test("without a link, its place in Herdr; with no agent on the ticket, no chat to open and why", async () => {
    const { ctx } = blockedRun();
    const r = await run("agent.open", { target: "t1" }, { ...ctx, transcripts: () => null });
    expect(r.chat).toMatchObject({ kind: "herdr", place: ["Projects", "payroll-api"], attach: ["hc", "attach", "t1"] });
    const idle = createTicket({ project: "app", title: "Idle" });
    expect((await run("agent.open", { target: idle.slug }, ctx)).chat).toEqual({ kind: "none", line: "No chat to open", why: "no agent is on this ticket", attach: null });
  });

  test("W9: the target a card names opens exactly its session, not the ticket's run beside it", async () => {
    const { ticket, ctx } = blockedRun([
      claudeTerminal({ id: "t2", cwd: "/ws/app/aging/src", status: "blocked", blockedKind: "question", message: "answer: Ship? (Yes · No)", labels: { where: "Projects / hand" } }),
    ]);
    registerWorkspace("app", "/repos/app", { dir: "/ws/app/aging", branch: "aging", index: 1, created_at: "2026-11-01", ticket_id: ticket.id });
    const home = await run("home", {}, { ...ctx, transcripts: () => null });
    const hand = [...(home.shown as Card[]), ...(home.more as Card[])].find((c) => c.session?.key === "hc:t2")!;
    expect(hand).toMatchObject({ kind: "blocked", ticket: { slug: ticket.slug }, session: { target: "t2" } });
    const opened = await run("agent.open", { target: hand.session!.target }, { ...ctx, transcripts: () => null });
    expect(opened).toMatchObject({ session: { key: "hc:t2" }, chat: { kind: "herdr", place: ["Projects", "hand"] } });
  });

  test("something that names nothing is refused", async () => {
    const { ctx } = blockedRun();
    await expect(run("agent.open", { target: "nope" }, ctx)).rejects.toThrow('Nothing called "nope"');
  });
});

describe("review.open (W5: the Review card's move)", () => {
  /** A pull request of `ticket` with reviews not yet acknowledged; their ids. */
  function reviewsOn(ticketId: number, number: number, count: number, url = `https://github.com/acme/app/pull/${number}`, project = "app"): number[] {
    const db = getDb();
    const pr = (db
      .query(`INSERT INTO pull_requests (project, number, head_branch, title, state, url, ticket_id, last_synced_at) VALUES (?, ?, 'b', 'PR', 'OPEN', ?, ?, 0) RETURNING id`)
      .get(project, number, url, ticketId) as { id: number }).id;
    return Array.from({ length: count }, (_, i) =>
      (db
        .query(`INSERT INTO pr_reviews (pull_request_id, gh_review_id, gh_node_id, author, state, body, submitted_at) VALUES (?, ?, ?, 'codex', 'COMMENTED', 'Nit.', ?) RETURNING id`)
        .get(pr, number * 100 + i, `${project}-n${number}-${i}`, Date.now() - 60_000) as { id: number }).id,
    );
  }
  const acknowledged = (ids: number[]) =>
    ids.map((id) => (getDb().query("SELECT acknowledged_at FROM pr_reviews WHERE id = ?").get(id) as { acknowledged_at: number | null }).acknowledged_at !== null);

  test("opens the chat and acknowledges that pull request's reviews, so the card leaves; a plain open acknowledges nothing", async () => {
    const { ticket, ctx } = blockedRun();
    const mine = reviewsOn(ticket.id, 212, 2);
    const other = reviewsOn(ticket.id, 213, 1);
    await run("agent.open", { target: ticket.slug }, ctx);
    expect(acknowledged([...mine, ...other])).toEqual([false, false, false]);

    const r = await run("review.open", { ticket: ticket.slug, pr: 212 }, { ...ctx, now: () => 1_795_000_000_000 });
    expect(r).toMatchObject({
      ticket: { slug: ticket.slug },
      chat: { kind: "remote", url: "https://claude.ai/code/session_1" },
      to: { kind: "chat", url: "https://claude.ai/code/session_1" },
      acknowledged: 2,
    });
    expect(acknowledged([...mine, ...other])).toEqual([true, true, false]);
    const cards = async () => {
      const d = deck(await readFacts({ terminals: ctx.backends, transcripts: () => null }));
      return [...d.shown, ...d.more].filter((c) => c.kind === "review").map((c) => (c as { pr: { number: number } }).pr.number);
    };
    expect(await cards()).toEqual([213]);
  });

  test("M5: with no chat link, Read the review goes to the pull request and acknowledges its reviews; --to review does so with a link too", async () => {
    registerProject("app", "/repos/app");
    const ticket = createTicket({ project: "app", title: "No agent" });
    const ids = reviewsOn(ticket.id, 300, 1);
    const ctx = ctxWith({ hc: spyTerminal("hc").terminal, tmux: spyTerminal("tmux").terminal });
    expect(await run("review.open", { ticket: ticket.slug, pr: 300 }, ctx)).toMatchObject({
      chat: { kind: "none" },
      to: { kind: "review", url: "https://github.com/acme/app/pull/300" },
      acknowledged: 1,
    });
    expect(acknowledged(ids)).toEqual([true]);
    const linked = blockedRun();
    reviewsOn(linked.ticket.id, 301, 1);
    expect(await run("review.open", { ticket: linked.ticket.slug, pr: 301, to: "review" }, linked.ctx)).toMatchObject({
      chat: { kind: "remote" },
      to: { kind: "review", url: "https://github.com/acme/app/pull/301" },
    });
  });

  test("W5: --to terminal goes to Peek's pane on the agent's terminal and acknowledges, where devhq can type into it; with no agent, to the pull request", async () => {
    const linked = blockedRun();
    const ids = reviewsOn(linked.ticket.id, 302, 1);
    expect(await run("review.open", { ticket: linked.ticket.slug, pr: 302, to: "terminal" }, linked.ctx)).toMatchObject({
      to: { kind: "terminal", url: `/run/${linked.ticket.slug}#screen` },
      acknowledged: 1,
    });
    expect(acknowledged(ids)).toEqual([true]);
    registerProject("app", "/repos/app");
    const alone = createTicket({ project: "app", title: "No agent" });
    reviewsOn(alone.id, 303, 1);
    const ctx = ctxWith({ hc: spyTerminal("hc").terminal, tmux: spyTerminal("tmux").terminal });
    expect(await run("review.open", { ticket: alone.slug, pr: 303, to: "terminal" }, ctx)).toMatchObject({ to: { kind: "review", url: "https://github.com/acme/app/pull/303" } });
  });

  test("the same number in two of a ticket's repos is two cards, each acknowledged alone; without --project such a number is refused", async () => {
    const { ticket, ctx } = blockedRun();
    registerProject("lib", "/repos/lib");
    const app = reviewsOn(ticket.id, 7, 1);
    const lib = reviewsOn(ticket.id, 7, 1, "https://github.com/acme/lib/pull/7", "lib");
    const cards = async () => {
      const d = deck(await readFacts({ terminals: ctx.backends, transcripts: () => null }));
      return [...d.shown, ...d.more].filter((c) => c.kind === "review").map((c) => [c.key, (c as { pr: { project: string } }).pr.project]).sort();
    };
    expect(await cards()).toEqual([
      [`review:${ticket.id}:app:7`, "app"],
      [`review:${ticket.id}:lib:7`, "lib"],
    ]);
    const vague = (await run("review.open", { ticket: ticket.slug, pr: 7 }, ctx).catch((e) => e)) as DevhqError;
    expect([vague.code, vague.message]).toEqual(["AMBIGUOUS_PR", `${ticket.slug} has a PR 7 in app and lib.`]);
    expect(acknowledged([...app, ...lib])).toEqual([false, false]);
    expect(await run("review.open", { ticket: ticket.slug, pr: 7, project: "lib", to: "review" }, ctx)).toMatchObject({ to: { url: "https://github.com/acme/lib/pull/7" }, acknowledged: 1 });
    expect(acknowledged([...app, ...lib])).toEqual([false, true]);
    expect(await cards()).toEqual([[`review:${ticket.id}:app:7`, "app"]]);
  });

  test("only a GitHub pull request's address is a destination: another is refused, and nothing is acknowledged", async () => {
    registerProject("app", "/repos/app");
    const ticket = createTicket({ project: "app", title: "Odd row" });
    const ids = reviewsOn(ticket.id, 302, 1, "https://evil.example/acme/app/pull/302");
    const ctx = ctxWith({ hc: spyTerminal("hc").terminal, tmux: spyTerminal("tmux").terminal });
    await expect(run("review.open", { ticket: ticket.slug, pr: 302 }, ctx)).rejects.toThrow("isn't a GitHub pull request's address");
    await expect(run("review.open", { ticket: ticket.slug, pr: 999 }, ctx)).rejects.toThrow("devhq has no record of PR 999");
    expect(acknowledged(ids)).toEqual([false]);
  });
});

describe("agent.peek (read only, P1, P5)", () => {
  test("the screen, labelled with its terminal and when it was read, and the Blocked view with hc's message", async () => {
    const { ticket, ctx, hc } = blockedRun();
    const r = await run("agent.peek", { target: ticket.slug, lines: 80 }, { ...ctx, now: () => 1_795_000_000_000 });
    expect(r).toMatchObject({
      word: "blocked",
      turn: 12,
      blocked: { view: { says: "wants-to-run" }, message: "approve Bash: psql -f m.sql" },
      screen: { ok: true, terminal: "t1", readAt: 1_795_000_000_000, text: "Do you want to proceed?\n", complete: true },
      attach: ["hc", "attach", "t1"],
      started: { by: "you" },
    });
    expect(hc.calls.filter((c) => c === "read")).toHaveLength(1);
  });

  test("states: a lost terminal, an ended run, a ticket with no agent", async () => {
    const { ticket, ctx } = blockedRun();
    const gone = { ...ctx, backends: { ...ctx.backends, hc: spyTerminal("hc").terminal } };
    expect((await run("agent.peek", { target: ticket.slug }, gone)).screen).toEqual({ ok: false, why: "Couldn't read the screen: its terminal is gone." });
    getDb().run("UPDATE runs SET ended_at = ?, end_reason = 'stopped'", [Date.now() - 60_000]);
    const ended = await run("agent.peek", { target: "1" }, gone);
    expect(ended).toMatchObject({ word: null, ended: { reason: "stopped" }, screen: { ok: false } });
    expect((ended.screen as { why: string }).why).toMatch(/^Its session ended at \d\d:\d\d\.$/);
    const idle = createTicket({ project: "app", title: "Idle" });
    expect((await run("agent.peek", { target: idle.slug }, gone)).screen).toEqual({ ok: false, why: "No agent is on this ticket." });
  });
});

describe("agent.stop --run: the run he means", () => {
  test("once another agent has taken the ticket it is refused, stopping nothing; the live one named stops; with none live, nothing stops", async () => {
    const { ticket, hc, ctx } = blockedRun([claudeTerminal({ id: "t3", cwd: "/ws/app/aging", labels: { [RUN_LABEL]: "L3" } })]);
    const first = getRun(1)!;
    // Another agent took the ticket since he looked at run 1.
    endRun(first.id, "stopped");
    const second = createRun({ ticket_id: ticket.id, project: "app", folder: "/ws/app/aging", harness: "codex", terminal_backend: "hc", terminal_id: "t3", launch_id: "L3", trust: "ask", started_by: "you" });

    const err = await run("agent.stop", { target: ticket.slug, run: first.id }, ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DevhqError);
    expect(err).toMatchObject({ code: "RUN_REPLACED" });
    expect((err as DevhqError).message).toBe(`A different agent is on ${ticket.slug} now: run #${second.id}, codex, not run #${first.id}, the one you asked to stop.`);
    expect(hc.calls).not.toContain("kill");
    expect(getRun(second.id)!.ended_at).toBeNull();
    // By its run id as the target, the same.
    expect(await run("agent.stop", { target: String(second.id), run: first.id }, ctx).catch((e: DevhqError) => e.code)).toBe("RUN_REPLACED");

    expect(await run("agent.stop", { target: ticket.slug, run: second.id }, ctx)).toMatchObject({ ended: true, killed: "t3", run: { id: second.id, end_reason: "stopped" } });
    expect(await run("agent.stop", { target: ticket.slug, run: second.id }, ctx)).toMatchObject({ ended: false, run: null });
  });

  test("the command line takes --run", () => {
    const m = matchVerb(["stop", "acme-1", "--run", "7"])!;
    expect(m.verb.name).toBe("agent.stop");
    expect(argvArgs(m.verb, m.rest)).toEqual({ target: "acme-1", run: 7 });
  });
});

describe("agent.adopt", () => {
  function adoptRig() {
    registerProject("app", "/repos/app");
    const ticket = createTicket({ project: "app", title: "T" });
    registerWorkspace("app", "/repos/app", { dir: "/ws/app/t", branch: "t", index: 1, created_at: "2026-11-01", ticket_id: ticket.id });
    const hand = claudeTerminal({ id: "t5", cwd: "/ws/app/t/src", status: "idle", startedAt: Date.now() - 3 * 3_600_000 });
    const hc = spyTerminal("hc", [hand, terminal({ id: "t6", app: null, cwd: "/x" }), claudeTerminal({ id: "t7", state: "finished" })]);
    const own = chat({ sessionId: "s-hand", folder: "/ws/app/t/src", startedAt: Date.now() - 2 * 3_600_000, chatUrl: "https://claude.ai/code/session_hand" });
    const ctx = ctxWith({ hc: hc.terminal, tmux: spyTerminal("tmux").terminal }, { transcripts: fakeCache([own]) });
    return { ticket, ctx };
  }

  test("makes a session he started by hand a run on the ticket, in its workspace, persisting no guessed session id, and logs it", async () => {
    const { ticket, ctx } = adoptRig();
    const r = await run("agent.adopt", { terminal: "t5", ticket: ticket.slug }, ctx);
    const uid = (getDb().query("SELECT uid FROM workspaces WHERE dir = '/ws/app/t'").get() as { uid: string }).uid;
    expect(getRun((r.run as { id: number }).id)).toMatchObject({
      ticket_id: ticket.id,
      workspace_uid: uid,
      folder: "/ws/app/t/src",
      harness: "claude",
      machine: null,
      terminal_backend: "hc",
      terminal_id: "t5",
      launch_id: null,
      // Its chat is matched by when it began, each time: a guess, so never recorded as its session id.
      harness_session_id: null,
      trust: "ask",
      started_by: "you",
      ended_at: null,
    });
    expect(eventsOfTicket(ticket.id).map((e) => [e.kind, e.actor, JSON.parse(e.data)])).toEqual([
      ["run.started", "you", { adopted: true, terminal: "t5", harness: "claude" }],
    ]);
    // Now it is the ticket's run: found by its terminal id, since it carries no label.
    const facts = await readFacts({ terminals: ctx.backends, transcripts: () => null });
    expect(deck(facts).sea.flatMap((r) => r.stops.flatMap((s) => s.boats)).map((b) => b.session.key)).toEqual([`run:${(r.run as { id: number }).id}`]);
    // Its chat, the one transcript begun since its terminal did.
    expect((await run("agent.open", { target: ticket.slug }, ctx)).chat).toMatchObject({ kind: "remote", url: "https://claude.ai/code/session_hand" });
  });

  test("P9: on a new ticket: it makes the ticket, In progress, in its project, and the run on it, in one action", async () => {
    const { ctx } = adoptRig();
    const r = await run("agent.adopt", { terminal: "t5", title: "Weekly planner", project: "app" }, ctx);
    const made = getTicketBySlug(r.ticket as string)!;
    expect(made).toMatchObject({ title: "Weekly planner", project: "app", status: "in_progress" });
    expect(r).toMatchObject({ made: true, terminal: "t5", run: { ticket_id: made.id } });
    expect(eventsOfTicket(made.id).map((e) => [e.kind, e.actor])).toEqual([["ticket.created", "you"], ["run.started", "you"]]);
    // Its session is the new ticket's run now: adopting it again is refused.
    const second = await run("agent.adopt", { terminal: "t5", title: "Again", project: "app" }, { ...ctx }).catch((e) => e);
    expect(second).toBeInstanceOf(DevhqError);
    expect((second as DevhqError).code).toBe("RUN_CLAIMED");
  });

  test("P9: a new ticket's refusals leave nothing behind: no title, an unknown project, a ticket named as well, or a session it can't adopt", async () => {
    const { ticket, ctx } = adoptRig();
    const count = () => (getDb().query("SELECT COUNT(*) AS n FROM tickets").get() as { n: number }).n;
    const before = count();
    await expect(run("agent.adopt", { terminal: "t5", title: "  ", project: "app" }, ctx)).rejects.toMatchObject({ code: "USAGE", detail: { field: "title" } });
    await expect(run("agent.adopt", { terminal: "t5", title: "X", project: "nope" }, ctx)).rejects.toMatchObject({ code: "PROJECT_NOT_FOUND", detail: { field: "project" } });
    await expect(run("agent.adopt", { terminal: "t5", title: "X" }, ctx)).rejects.toMatchObject({ code: "USAGE", detail: { field: "project" } });
    await expect(run("agent.adopt", { terminal: "t5", title: "X", project: "app", ticket: ticket.slug }, ctx)).rejects.toMatchObject({ code: "USAGE" });
    await expect(run("agent.adopt", { terminal: "t5" }, ctx)).rejects.toMatchObject({ code: "USAGE" });
    // t6 reports no harness: refused before the ticket is made.
    await expect(run("agent.adopt", { terminal: "t6", title: "X", project: "app" }, ctx)).rejects.toMatchObject({ code: "ADOPT_HARNESS_UNKNOWN" });
    expect(count()).toBe(before);
  });

  test("P9: an open ticket with an agent already on it is refused, naming its run", async () => {
    const { ticket, ctx } = adoptRig();
    createRun({ ticket_id: ticket.id, project: "app", folder: "/w", harness: "claude", terminal_backend: "hc", terminal_id: "t8", trust: "ask", started_by: "you" });
    await expect(run("agent.adopt", { terminal: "t5", ticket: ticket.slug }, ctx)).rejects.toThrow(`${ticket.slug} already has run #`);
  });

  test("adopting writes nothing in the session's folder, a workspace's or not: the run and its events are the ledger's", async () => {
    const { ticket, ctx } = adoptRig();
    const dir = tmpDir();
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "a.ts"), "x\n");
    registerWorkspace("app", "/repos/app", { dir, branch: "w", index: 2, created_at: "2026-11-01", ticket_id: null });
    const hc = spyTerminal("hc", [claudeTerminal({ id: "t9", cwd: join(dir, "src"), status: "idle" })]);
    const before = filesIn(dir);
    await run("agent.adopt", { terminal: "t9", ticket: ticket.slug }, { ...ctx, backends: { hc: hc.terminal, tmux: spyTerminal("tmux").terminal } });
    expect(filesIn(dir)).toEqual(before);
  });

  test("a terminal in another ticket's workspace is recorded in that workspace, and refused while a live run holds it", async () => {
    const { ticket, ctx } = adoptRig();
    const uid = (getDb().query("SELECT uid FROM workspaces WHERE dir = '/ws/app/t'").get() as { uid: string }).uid;
    const other = createTicket({ project: "app", title: "Other" });
    // No run holds it: the run is where its terminal is.
    const adopted = await run("agent.adopt", { terminal: "t5", ticket: other.slug }, ctx);
    expect(adopted.run).toMatchObject({ ticket_id: other.id, workspace_uid: uid });
    getDb().run("UPDATE runs SET ended_at = ?, end_reason = 'stopped'", [Date.now()]);

    const holder = createRun({ ticket_id: ticket.id, workspace_uid: uid, project: "app", folder: "/ws/app/t", harness: "claude", terminal_backend: "hc", terminal_id: "t9", trust: "ask", started_by: "you" });
    const third = createTicket({ project: "app", title: "Third" });
    await expect(run("agent.adopt", { terminal: "t5", ticket: third.slug }, ctx)).rejects.toMatchObject({
      code: "RUN_CLAIMED",
      message: `t5 is in /ws/app/t, the workspace of run #${holder.id} on ${ticket.slug}, which is live.`,
    });
    expect(getDb().query("SELECT COUNT(*) AS n FROM runs WHERE ended_at IS NULL").get()).toEqual({ n: 1 });
  });

  test("a terminal started in one folder whose agent works in another is where the agent works: in the sessions, adopted, and for its chat (S3-fix3 #1)", async () => {
    registerProject("app", "/repos/app");
    const ticket = createTicket({ project: "app", title: "T" });
    registerWorkspace("app", "/repos/app", { dir: "/ws/app/t", branch: "t", index: 1, created_at: "2026-11-01", ticket_id: ticket.id });
    // As the real hc reports a terminal started in ~ whose shell then ran Claude in the workspace: cwd is where it started.
    const standins = makeStandins({
      hc: {
        terminals: [
          {
            address: "t5",
            argv: ["zsh"],
            cwd: "/home/me",
            created_ms: Date.now() - 3 * 3_600_000,
            foreground: { argv: ["claude"], cwd: "/ws/app/t/src", name: "claude", pid: 4242 },
            status: { state: "idle", app: "claude-code" },
            reported: true,
          },
        ],
      },
    });
    const own = chat({ sessionId: "s-hand", folder: "/ws/app/t/src", startedAt: Date.now() - 2 * 3_600_000, chatUrl: "https://claude.ai/code/session_hand" });
    const ctx = ctxWith({ hc: hcTerminal({ env: { ...process.env, ...standins.env } }), tmux: spyTerminal("tmux").terminal }, { transcripts: fakeCache([own]) });

    const before = await readFacts({ terminals: ctx.backends, transcripts: fakeCache([own]) });
    const [hand] = sessionsOf(before);
    expect(hand).toMatchObject({ run: null, folder: "/ws/app/t/src", ticket: { id: ticket.id }, chat: { sessionId: "s-hand" } });

    const r = await run("agent.adopt", { terminal: "t5", ticket: ticket.slug }, ctx);
    const uid = (getDb().query("SELECT uid FROM workspaces WHERE dir = '/ws/app/t'").get() as { uid: string }).uid;
    expect(getRun((r.run as { id: number }).id)).toMatchObject({ workspace_uid: uid, folder: "/ws/app/t/src", terminal_id: "t5" });
    expect((await run("agent.open", { target: ticket.slug }, ctx)).chat).toMatchObject({ kind: "remote", url: "https://claude.ai/code/session_hand" });
  });

  test("two adopts of one terminal at once: one wins, the other is RUN_CLAIMED, and the loser leaves no ticket behind", async () => {
    const { ctx } = adoptRig();
    // In no workspace, so no workspace's index stands between them: only the terminal is shared.
    const hc = spyTerminal("hc", [claudeTerminal({ id: "t9", cwd: "/home/me/notes", status: "idle" })]);
    const both = { ...ctx, backends: { hc: hc.terminal, tmux: spyTerminal("tmux").terminal } };
    const count = (table: string) => (getDb().query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    const tickets = count("tickets");
    const results = await Promise.allSettled([
      run("agent.adopt", { terminal: "t9", title: "One", project: "app" }, both),
      run("agent.adopt", { terminal: "t9", title: "Two", project: "app" }, both),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toMatchObject({ code: "RUN_CLAIMED" });
    expect((lost.reason as Error).message).toStartWith("t9 is already run #");
    expect(getDb().query("SELECT COUNT(*) AS n FROM runs WHERE ended_at IS NULL AND terminal_id = 't9'").get()).toEqual({ n: 1 });
    expect(count("tickets")).toBe(tickets + 1);
  });

  test("the verb's own checks, whatever form sent it: a closed ticket, and a project's own name only (constructor and toString are none)", async () => {
    const { ctx } = adoptRig();
    for (const status of ["done", "archived"] as const) {
      const closed = createTicket({ project: "app", title: `Closed ${status}`, status });
      await expect(run("agent.adopt", { terminal: "t5", ticket: closed.slug }, ctx)).rejects.toMatchObject({ code: "TICKET_CLOSED", detail: { field: "ticket" } });
    }
    const tickets = (getDb().query("SELECT COUNT(*) AS n FROM tickets").get() as { n: number }).n;
    for (const project of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      await expect(run("agent.adopt", { terminal: "t5", title: "X", project }, ctx)).rejects.toMatchObject({ code: "PROJECT_NOT_FOUND", detail: { field: "project" } });
    }
    expect((getDb().query("SELECT COUNT(*) AS n FROM tickets").get() as { n: number }).n).toBe(tickets);
    // Closed in another tab while devhq asked Herdr about the terminal: the write looks again, and writes nothing.
    const open = createTicket({ project: "app", title: "Open when asked" });
    const hc = spyTerminal("hc", [claudeTerminal({ id: "t9", cwd: "/home/me/notes", status: "idle" })]);
    const get = hc.terminal.get;
    hc.terminal.get = async (ref, signal) => (updateTicket(open.slug, { status: "done" }), get(ref, signal));
    await expect(run("agent.adopt", { terminal: "t9", ticket: open.slug }, { ...ctx, backends: { hc: hc.terminal, tmux: spyTerminal("tmux").terminal } })).rejects.toMatchObject({ code: "TICKET_CLOSED" });
    expect(getDb().query("SELECT COUNT(*) AS n FROM runs").get()).toEqual({ n: 0 });
  });

  test("a session in a project's workspace or checkout goes only on that project's tickets; one in no project, on any project's", async () => {
    const { ctx } = adoptRig();
    registerProject("hearth", "/repos/hearth");
    const theirs = createTicket({ project: "hearth", title: "Pantry" });
    const tickets = () => (getDb().query("SELECT COUNT(*) AS n FROM tickets").get() as { n: number }).n;
    const before = tickets();
    const hc = spyTerminal("hc", [
      claudeTerminal({ id: "t5", cwd: "/ws/app/t/src", status: "idle" }),
      claudeTerminal({ id: "t6", cwd: "/repos/app/lib", status: "idle" }),
      claudeTerminal({ id: "t7", cwd: "/home/me/notes", status: "idle" }),
    ]);
    const here = { ...ctx, backends: { hc: hc.terminal, tmux: spyTerminal("tmux").terminal } };
    // t5 is in app's workspace, t6 in app's checkout: hearth's ticket, or a new one in hearth, is refused.
    for (const terminal of ["t5", "t6"]) {
      await expect(run("agent.adopt", { terminal, ticket: theirs.slug }, here)).rejects.toMatchObject({ code: "PROJECT_MISMATCH", detail: { field: "ticket" } });
      await expect(run("agent.adopt", { terminal, title: "Pantry two", project: "hearth" }, here)).rejects.toMatchObject({ code: "PROJECT_MISMATCH", detail: { field: "project" } });
    }
    expect(tickets()).toBe(before);
    expect(getDb().query("SELECT COUNT(*) AS n FROM runs").get()).toEqual({ n: 0 });
    // t7 is in no project's folder: any project's ticket will do.
    const r = await run("agent.adopt", { terminal: "t7", ticket: theirs.slug }, here);
    expect(r.run).toMatchObject({ ticket_id: theirs.id, project: "hearth", workspace_uid: null });
  });

  test("refuses a terminal already a run's, one that isn't live, one hc names no harness for, and a bad address", async () => {
    const { ticket, ctx } = adoptRig();
    await run("agent.adopt", { terminal: "t5", ticket: ticket.slug }, ctx);
    const second = createTicket({ project: "app", title: "Second" });
    await expect(run("agent.adopt", { terminal: "t5", ticket: second.slug }, ctx)).rejects.toThrow("t5 is already run #");
    await expect(run("agent.adopt", { terminal: "t7", ticket: second.slug }, ctx)).rejects.toThrow("There is no live terminal t7 to adopt.");
    await expect(run("agent.adopt", { terminal: "t6", ticket: second.slug }, ctx)).rejects.toThrow("Herdr doesn't say which harness runs in t6");
    await expect(run("agent.adopt", { terminal: "bogus", ticket: second.slug }, ctx)).rejects.toThrow("isn't a terminal");
    const named = await run("agent.adopt", { terminal: "t6", ticket: second.slug, harness: "codex" }, ctx);
    expect(named.run).toMatchObject({ harness: "codex", terminal_id: "t6", workspace_uid: null });
  });
});

describe("seen and its undo (W6, W12)", () => {
  test("marks the ticket's latest run seen, so its Finished card leaves; the undo brings it back", async () => {
    registerProject("app", "/repos/app");
    const ticket = createTicket({ project: "app", title: "Roast-date badge" });
    createRun({ ticket_id: ticket.id, project: "app", folder: "/w", harness: "claude", terminal_backend: "hc", terminal_id: "t1", launch_id: "L1", trust: "ask", started_by: "you" });
    const hc = spyTerminal("hc", [claudeTerminal({ id: "t1", status: "done", statusAt: Date.now() - 60_000, labels: { [RUN_LABEL]: "L1" } })]);
    const ctx = ctxWith({ hc: hc.terminal, tmux: spyTerminal("tmux").terminal });
    const kinds = async () => {
      const d = deck(await readFacts({ terminals: ctx.backends, transcripts: () => null }));
      return [...d.shown, ...d.more].map((c) => c.kind);
    };
    expect(await kinds()).toEqual(["finished"]);

    const marked = await run("seen", { ticket: ticket.slug }, ctx);
    expect(marked).toMatchObject({ ticket: ticket.slug, undo: { verb: "seen.undo", args: { event: marked.event } } });
    const [event] = eventsOfTicket(ticket.id);
    expect([event.kind, event.actor, JSON.parse(event.undo!)]).toEqual(["run.seen", "you", { verb: "seen.undo", args: { event: marked.event } }]);
    expect(await kinds()).toEqual([]);

    expect(await run("seen.undo", { event: marked.event }, ctx)).toEqual({ event: marked.event, removed: true });
    expect(await kinds()).toEqual(["finished"]);
    // Taking back a mark that's gone, or something that isn't a seen mark, removes nothing.
    expect(await run("seen.undo", { event: marked.event }, ctx)).toEqual({ event: marked.event, removed: false });
    const other = (getDb().query("INSERT INTO events (kind, at, data) VALUES ('run.finished', 1, '{}') RETURNING id").get() as { id: number }).id;
    expect(await run("seen.undo", { event: other }, ctx)).toEqual({ event: other, removed: false });
  });

  test("marks the run it is told, the card's, though it isn't the ticket's latest; and only one of that ticket's", async () => {
    registerProject("app", "/repos/app");
    const ticket = createTicket({ project: "app", title: "Two runs" });
    const base = { ticket_id: ticket.id, project: "app", folder: "/w", harness: "claude" as const, terminal_backend: "hc" as const, trust: "ask" as const, started_by: "you" as const };
    const first = endRun(createRun({ ...base, started_at: Date.now() - 7_200_000 }).id, "exited", Date.now() - 3_600_000);
    const second = createRun({ ...base, started_at: Date.now() - 1_800_000 });
    const ctx = ctxWith({ hc: spyTerminal("hc").terminal, tmux: spyTerminal("tmux").terminal });
    expect(await run("seen", { ticket: ticket.slug, run: first.id }, ctx)).toMatchObject({ run: first.id });
    expect(await run("seen", { ticket: ticket.slug }, ctx)).toMatchObject({ run: second.id });
    expect(eventsOfTicket(ticket.id).map((e) => [e.kind, e.run_id])).toEqual([
      ["run.seen", first.id],
      ["run.seen", second.id],
    ]);
    const other = createTicket({ project: "app", title: "Other" });
    const elsewhere = createRun({ ...base, ticket_id: other.id });
    await expect(run("seen", { ticket: ticket.slug, run: elsewhere.id }, ctx)).rejects.toMatchObject({ code: "RUN_NOT_ON_TICKET" });
    // Over HTTP the card's run comes in the body.
    const route = matchRoute("POST", `/api/tickets/${ticket.slug}/seen`)!;
    expect(httpArgs(route.verb, { params: route.params, query: {}, body: { run: first.id } })).toEqual({ ticket: ticket.slug, run: first.id });
  });

  test("refuses a ticket no agent has run on", async () => {
    registerProject("app", "/repos/app");
    const ticket = createTicket({ project: "app", title: "Untouched" });
    await expect(run("seen", { ticket: ticket.slug }, ctxWith({ hc: spyTerminal("hc").terminal, tmux: spyTerminal("tmux").terminal }))).rejects.toThrow(
      "No agent has run on",
    );
  });
});
