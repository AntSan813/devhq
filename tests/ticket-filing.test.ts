import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "path";
import { chartRows } from "../src/core/chart";
import { getDb, resetDbPath, setDbPath } from "../src/core/db";
import type { TicketFact } from "../src/core/facts";
import { filedByAgent, filingRun, isFiledByAgent } from "../src/core/filed-by";
import { eventsOfTicket } from "../src/core/ledger/events";
import { createRun, endRun } from "../src/core/ledger/runs";
import { deck } from "../src/core/needs";
import { registerProject, registerWorkspace } from "../src/core/registry";
import { agentHere, fileTicket, noteTicket, withNote } from "../src/core/ticket-filing";
import { createTicket, getTicketBySlug, updateTicket } from "../src/core/tickets";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { getWorkspaceByDir } from "../src/core/workspaces";
import { ticketTools } from "../src/mcp/tools";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { facts, ticket } from "./deck-fixtures";
import { setupE2E } from "./e2e-helpers";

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

const WS = "/ws/app/importer";

/** His ticket, its workspace, and a live claude run in it with launch id L1. */
function agentAtWork() {
  registerProject("app", "/repos/app");
  const ticket = createTicket({ project: "app", title: "Aging report importer" });
  registerWorkspace("app", "/repos/app", { dir: WS, branch: "importer", index: 0, created_at: new Date().toISOString(), ticket_id: ticket.id });
  const ws = getWorkspaceByDir(WS)!;
  const run = createRun({ ticket_id: ticket.id, workspace_uid: ws.uid, project: "app", folder: WS, harness: "claude", terminal_backend: "hc", terminal_id: "t1", launch_id: "L1", trust: "ask", started_by: "you" });
  return { ticket: getTicketBySlug(ticket.slug)!, ws, run };
}

const FILING = { title: "Retry the flaky upload", description: "It times out under load.", reason: "It failed twice while I tested the importer." };

describe("filed_by", () => {
  test("names his, an agent's run, or an agent with no run", () => {
    expect(filedByAgent(12)).toBe("agent:12");
    expect(filedByAgent(null)).toBe("agent");
    expect([isFiledByAgent("you"), isFiledByAgent("agent"), isFiledByAgent("agent:12")]).toEqual([false, true, true]);
    expect([filingRun("agent:12"), filingRun("agent"), filingRun("you")]).toEqual([12, null, null]);
  });
});

describe("which agent asks", () => {
  test("the live run its launch id names, wherever it runs from", () => {
    const { run, ws, ticket } = agentAtWork();
    const here = agentHere({ launchId: "L1", folder: "/somewhere/else" });
    expect([here.run?.id, here.workspace?.uid, here.ticket?.slug]).toEqual([run.id, ws.uid, ticket.slug]);
  });

  test("with no launch id, the live run of the workspace holding the folder, a repo below it included", () => {
    const { run } = agentAtWork();
    expect(agentHere({ launchId: null, folder: join(WS, "app", "src") }).run?.id).toBe(run.id);
    expect(agentHere({ launchId: null, folder: "/elsewhere" })).toEqual({ launch: null, run: null, workspace: null, ticket: null });
  });

  test("a launch id whose run has ended isn't that run, nor the run that replaced it: the session outlived its run, and is no run's", () => {
    const { run, ws, ticket } = agentAtWork();
    endRun(run.id, "stopped");
    const replacement = createRun({ ticket_id: ticket.id, workspace_uid: ws.uid, project: "app", folder: WS, harness: "codex", terminal_backend: "hc", terminal_id: "t2", launch_id: "L2", trust: "ask", started_by: "you" });
    expect(agentHere({ launchId: "L2", folder: WS }).run?.id).toBe(replacement.id);
    const here = agentHere({ launchId: "L1", folder: WS });
    expect([here.run, here.ticket, here.workspace?.uid, here.launch?.run?.id]).toEqual([null, null, ws.uid, run.id]);
    // A launch id devhq has no run for is no run's either.
    expect(agentHere({ launchId: "L9", folder: WS })).toMatchObject({ run: null, ticket: null, launch: { id: "L9", run: null } });
  });
});

describe("a session that outlived its run, its tools kept alive", () => {
  test("never acts as the run that replaced it: its filing is an agent devhq can't name's, and its note is refused", async () => {
    const { run, ws, ticket } = agentAtWork();
    const tools = ticketTools(WS, "L1");
    const tool = (name: string) => tools.find((t) => t.name === name)!;
    endRun(run.id, "stopped");
    createRun({ ticket_id: ticket.id, workspace_uid: ws.uid, project: "app", folder: WS, harness: "codex", terminal_backend: "hc", terminal_id: "t2", launch_id: "L2", trust: "ask", started_by: "you" });

    const filed = await tool("ticket_file").call(FILING);
    expect(filed.result.ticket).toMatchObject({ project: "app", status: "inbox", filed_by: "agent" });
    const [event] = eventsOfTicket(getTicketBySlug((filed.result.ticket as { slug: string }).slug)!.id);
    expect([event.run_id, event.actor_ref]).toEqual([null, null]);

    const noted = await tool("ticket_note").call({ text: "Found it." });
    expect(noted).toMatchObject({ isError: true, result: { ok: false, error: { code: "SESSION_RUN_ENDED", message: expect.stringContaining(`run ${run.id}`) } } });
    expect(getTicketBySlug(ticket.slug)!.technical_details).toBe("");
    expect(eventsOfTicket(ticket.id).some((e) => e.kind === "ticket.noted")).toBe(false);

    const viewed = await tool("ticket_view").call({});
    expect(viewed).toMatchObject({ isError: true, result: { error: { code: "SESSION_RUN_ENDED" } } });
  });
});

describe("ticket_file", () => {
  test("files into his inbox, in its ticket's project, marked as its run's, with an event that says so", () => {
    const { run, ticket, ws } = agentAtWork();
    const filed = fileTicket(agentHere({ launchId: "L1", folder: null }), FILING, { asAgent: false, at: 5_000 });
    expect(filed).toMatchObject({
      project: "app",
      title: FILING.title,
      description: FILING.description,
      status: "inbox",
      filed_by: `agent:${run.id}`,
      filed_reason: FILING.reason,
    });
    const [event] = eventsOfTicket(filed.id);
    expect(event).toMatchObject({ kind: "ticket.created", actor: "agent", actor_ref: String(run.id), project: "app", run_id: run.id, workspace_uid: ws.uid, at: 5_000 });
    expect(JSON.parse(event.data)).toEqual({ filed_from: ticket.slug, reason: FILING.reason });
  });

  test("its ticket's project, though its workspace is another project's; with no ticket, its workspace's project", () => {
    registerProject("app", "/repos/app");
    registerProject("lib", "/repos/lib");
    const libTicket = createTicket({ project: "lib", title: "Shared parser" });
    registerWorkspace("app", "/repos/app", { dir: WS, branch: "importer", index: 0, created_at: new Date().toISOString(), ticket_id: libTicket.id });
    const ws = getWorkspaceByDir(WS)!;
    createRun({ ticket_id: libTicket.id, workspace_uid: ws.uid, project: "app", folder: WS, harness: "claude", terminal_backend: "hc", terminal_id: "t1", launch_id: "L1", trust: "ask", started_by: "you" });
    expect(fileTicket(agentHere({ launchId: "L1", folder: null }), FILING, { asAgent: false }).project).toBe("lib");

    const bare = "/ws/app/bare";
    registerWorkspace("app", "/repos/app", { dir: bare, branch: "bare", index: 1, created_at: new Date().toISOString() });
    expect(fileTicket(agentHere({ launchId: null, folder: bare }), FILING, { asAgent: true }).project).toBe("app");
  });

  test("from the command line it needs an agent's run; an agent tool with none files as an agent of the workspace", () => {
    agentAtWork();
    getDb().run("UPDATE runs SET ended_at = 1, end_reason = 'stopped'");
    const here = agentHere({ launchId: null, folder: WS });
    expect(() => fileTicket(here, FILING, { asAgent: false })).toThrow("no agent's run is here");
    const filed = fileTicket(here, FILING, { asAgent: true });
    expect([filed.project, filed.filed_by]).toEqual(["app", "agent"]);
    expect(() => fileTicket(agentHere({ launchId: null, folder: "/elsewhere" }), FILING, { asAgent: true })).toThrow("isn't a devhq workspace");
  });

  test("a title or reason that is only space is refused, and nothing is filed", () => {
    agentAtWork();
    const here = agentHere({ launchId: "L1", folder: null });
    expect(() => fileTicket(here, { ...FILING, title: "  " }, { asAgent: true })).toThrow("The title can't be empty");
    expect(() => fileTicket(here, { ...FILING, reason: "" }, { asAgent: true })).toThrow("The reason can't be empty");
    expect(getDb().query("SELECT count(*) AS n FROM tickets").get()).toEqual({ n: 1 });
  });
});

describe("ticket_note", () => {
  test("appends to its own ticket's technical details under who and when, and changes nothing else", () => {
    const { ticket, run } = agentAtWork();
    updateTicket(ticket.slug, { technical_details: "Reads CSV.", status: "in_progress" });
    const at = Date.UTC(2026, 10, 28, 14, 5);
    const noted = noteTicket(agentHere({ launchId: "L1", folder: null }), "  It reads UTF-16 too.  ", { asAgent: false, at });
    expect(noted.technical_details).toBe(`Reads CSV.\n\nNote from run ${run.id}, 2026-11-28 14:05 UTC:\nIt reads UTF-16 too.`);
    expect([noted.status, noted.title, noted.description]).toEqual(["in_progress", ticket.title, ticket.description]);
    // Found by kind, not as the last: events are in time order, and the other events here are stamped with the real clock.
    expect(eventsOfTicket(ticket.id).filter((e) => e.kind === "ticket.noted")).toMatchObject([{ actor: "agent", run_id: run.id, at }]);
  });

  test("an empty ticket's details start with the note; no ticket, or an empty note, is refused", () => {
    expect(withNote("", "first", null, 0)).toBe("Note from an agent, 1970-01-01 00:00 UTC:\nfirst");
    agentAtWork();
    expect(() => noteTicket(agentHere({ launchId: "L1", folder: null }), " ", { asAgent: true })).toThrow("The note can't be empty");
    expect(() => noteTicket(agentHere({ launchId: null, folder: "/elsewhere" }), "x", { asAgent: true })).toThrow("no ticket");
    expect(() => noteTicket(agentHere({ launchId: null, folder: "/elsewhere" }), "x", { asAgent: false })).toThrow("no agent's run is here");
  });
});

describe("where filed tickets show", () => {
  const filedFacts = (over: Partial<TicketFact>[] = []) =>
    facts({
      tickets: [
        ticket({ id: 1 }),
        ticket({ id: 2, status: "inbox", filed_by: "agent:7", filed_reason: "It failed twice." }),
        ticket({ id: 3, status: "inbox", filed_by: "agent" }),
        ticket({ id: 4, status: "refined", filed_by: "agent:7", filed_reason: "Moved on." }),
      ].map((t, i) => ({ ...t, ...over[i] })),
    });

  test("Tidy has one line for agents' tickets still in his inbox, newest first; one he has moved on isn't on it", () => {
    expect(deck(filedFacts()).tidy.filter((t) => t.kind === "filed")).toEqual([
      {
        kind: "filed",
        tickets: [
          { slug: "acme-3", title: "Ticket 3", run: null, reason: null },
          { slug: "acme-2", title: "Ticket 2", run: 7, reason: "It failed twice." },
        ],
      },
    ]);
    expect(deck(filedFacts([{}, { status: "archived" }, { status: "in_progress" }])).tidy.filter((t) => t.kind === "filed")).toEqual([]);
  });

  test("a Chart row says which agent filed it and why; his rows say nothing", () => {
    const rows = chartRows(filedFacts(), [], { prs: [], deps: [] });
    const filedBy = (slug: string) => rows.find((r) => r.ticket.slug === slug)?.filedBy;
    expect([filedBy("acme-1"), filedBy("acme-2"), filedBy("acme-3")]).toEqual([
      null,
      { run: 7, reason: "It failed twice." },
      { run: null, reason: null },
    ]);
  });
});

describe("devhq ticket file and note, from an agent's shell", () => {
  test("the session's launch id names the run; v1's ticket subcommands still run beside them", () => {
    const e = setupE2E();
    const env = { DEVHQ_HOME: e.home };
    // The ledger the e2e devhq opens, written through this process's seam.
    setDbPath(join(e.home, ".devhq", "devhq.db"));
    const { run } = agentAtWork();
    const agent = { env: { ...env, DEVHQ_LAUNCH_ID: "L1" }, cwd: "/" };
    const filed = e.run(["ticket", "file", "Retry the upload", "--reason", "It failed twice", "--json"], agent);
    expect([filed.status, filed.stderr]).toEqual([0, expect.any(String)]);
    expect(JSON.parse(filed.stdout)).toMatchObject({
      ok: true,
      ticket: { status: "inbox", project: "app", filed_by: `agent:${run.id}` },
      reason: "It failed twice",
    });
    const noted = e.run(["ticket", "note", "Seen in CI too."], agent);
    expect([noted.status, noted.stdout]).toEqual([0, expect.stringContaining("Added the note")]);
    // Not an agent: no launch id, and / is no workspace.
    const his = e.run(["ticket", "file", "x", "--reason", "y"], { env, cwd: "/" });
    expect([his.status, his.stderr + his.stdout]).toEqual([1, expect.stringContaining('devhq ticket new "<title>"')]);
    const made = e.run(["ticket", "new", "Mine", "--project", "app"], { env, cwd: "/" });
    expect(made.status).toBe(0);
    const list = e.run(["ticket", "list", "--all"], { env, cwd: "/" });
    expect([list.status, list.stdout]).toEqual([0, expect.stringContaining("Retry the upload")]);
    expect(list.stdout).toContain("Mine");
  });
});
