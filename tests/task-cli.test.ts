/**
 * `devhq task …` end to end (core/task-verbs.ts through cli/verbs.ts): every
 * subcommand, as text and as --json's one line, against a fixture ledger in
 * a temp home. The ticket a task goes under is the workspace's the command
 * runs in, unless --ticket names one; outside every workspace a list spans
 * every ticket and an add is refused.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "fs";
import { join } from "path";
import { getDb, resetDbPath, setDbPath } from "../src/core/db";
import { registerProject, registerWorkspace } from "../src/core/registry";
import { createTask, getTask, insertTaskMessage, type Task } from "../src/core/tasks";
import { createTicket, type Ticket } from "../src/core/tickets";
import { setupE2E, stripAnsi, type E2E } from "./e2e-helpers";
import { cleanupTmpDirs } from "./helpers";

let e: E2E;
let wsDir: string;
let ticket: Ticket;
let other: Ticket;

/** Run in-process against the test's ledger: the one its devhq reads. */
function inLedger<T>(fn: () => T): T {
  setDbPath(join(e.home, ".devhq", "devhq.db"));
  try {
    return fn();
  } finally {
    resetDbPath();
  }
}

beforeEach(() => {
  e = setupE2E();
  wsDir = join(e.home, "ws", "importer");
  mkdirSync(wsDir, { recursive: true });
  inLedger(() => {
    registerProject("app", join(e.home, "repo"));
    ticket = createTicket({ project: "app", title: "Aging report importer" });
    other = createTicket({ project: "app", title: "Other" });
    registerWorkspace("app", join(e.home, "repo"), { dir: wsDir, branch: "importer", index: 0, created_at: new Date().toISOString(), ticket_id: ticket.id });
  });
});

afterEach(() => {
  resetDbPath();
  cleanupTmpDirs();
});

/** `devhq task <args>`, in the workspace unless `cwd` says otherwise. */
const task = (args: string[], cwd = wsDir) => e.run(["task", ...args], { cwd });

/** Its --json line, and its exit code. */
function json(args: string[], cwd = wsDir): { code: number | null; body: Record<string, any> } {
  const r = task([...args, "--json"], cwd);
  const lines = r.stdout.split("\n").filter((l) => l !== "");
  expect([args.join(" "), lines.length]).toEqual([args.join(" "), 1]);
  return { code: r.status, body: JSON.parse(lines[0]) };
}

const text = (args: string[], cwd = wsDir): string => {
  const r = task(args, cwd);
  expect([args.join(" "), r.status, r.stderr]).toEqual([args.join(" "), 0, ""]);
  return stripAnsi(r.stdout);
};

const read = (id: string): Task => inLedger(() => getTask(id)!);

describe("devhq task add", () => {
  test("in a workspace: under its ticket, his, todo, last; --body is his first message; the text names it", () => {
    const added = json(["add", "Parse UTF-16", "--body", "The March file is UTF-16."]);
    expect(added.code).toBe(0);
    expect(added.body).toMatchObject({
      ok: true,
      task: { ticketSlug: ticket.slug, title: "Parse UTF-16", source: "human", kind: "task", status: "todo", position: 0, messages: [{ author: "user", body: "The March file is UTF-16." }] },
    });
    const out = text(["add", "Second"]);
    const id = out.match(/Added (tsk-[0-9a-f]+)/)![1];
    expect(out).toBe(`✓ Added ${id} · Second\n  ${ticket.slug} · todo · human\n`);
    expect(read(id)).toMatchObject({ ticketSlug: ticket.slug, position: 1 });
  });

  test("--agent: a step of the agent's plan, its body the agent's; --ticket names another ticket, from anywhere", () => {
    const step = json(["add", "Write the parser", "--agent", "--body", "Starting with the header."]);
    expect(step.body.task).toMatchObject({ source: "agent", messages: [{ author: "agent", body: "Starting with the header." }] });
    const elsewhere = json(["add", "Check the totals", "--ticket", other.slug], e.home);
    expect(elsewhere.body.task).toMatchObject({ ticketSlug: other.slug, source: "human" });
  });

  test("refused, writing nothing: outside every workspace with no --ticket, a ticket that isn't, a blank title", () => {
    const nowhere = json(["add", "Lost"], e.home);
    expect(nowhere).toMatchObject({ code: 1, body: { ok: false, error: { code: "NO_TICKET_HERE" } } });
    expect(json(["add", "Lost", "--ticket", "nope-1"]).body.error.code).toBe("TICKET_NOT_FOUND");
    expect(json(["add", "   "]).body.error.code).toBe("INVALID_TASK");
    const missing = task(["add"]);
    expect([missing.status, stripAnsi(missing.stdout + missing.stderr)]).toEqual([1, expect.stringContaining('Usage: devhq task add "<title>" [--ticket <slug>] [--body "<text>"] [--agent] [--json]')]);
    expect(inLedger(() => getDb().query("SELECT COUNT(*) AS n FROM tasks").get())).toEqual({ n: 0 });
  });
});

describe("devhq task list", () => {
  /** On the workspace's ticket: the agent's step first made, then his pin, his task, and one of his done; one on the other ticket. */
  function seed() {
    return inLedger(() => {
      const step = createTask({ ticketSlug: ticket.slug, title: "Write the parser", source: "agent" });
      const pin = createTask({ ticketSlug: ticket.slug, title: "Header misaligned", kind: "element" });
      const mine = createTask({ ticketSlug: ticket.slug, title: "Parse UTF-16", body: "See the March file." });
      const old = createTask({ ticketSlug: ticket.slug, title: "Read the CSV" });
      getDb().run("UPDATE tasks SET status = 'done', resolved_at = 1 WHERE id = ?", [old.id]);
      getDb().run("UPDATE tasks SET blocked_reason = 'Waits on the design' WHERE id = ?", [pin.id]);
      const theirs = createTask({ ticketSlug: other.slug, title: "Check the totals" });
      return { step, pin, mine, old, theirs };
    });
  }
  const ids = (body: Record<string, any>) => (body.tasks as { id: string }[]).map((t) => t.id);

  test("in a workspace: its ticket's open tasks, his first, the done one counted, not shown", () => {
    const { step, pin, mine } = seed();
    const { code, body } = json(["list"]);
    expect(code).toBe(0);
    expect(body).toMatchObject({ ok: true, ticket: ticket.slug, status: "open", source: null, done_hidden: 1 });
    expect(ids(body)).toEqual([pin.id, mine.id, step.id]);
    // A list gives each task's messages as a count; task view gives them.
    expect(body.tasks[1]).toMatchObject({ messageCount: 1 });
    expect(body.tasks[1].messages).toBeUndefined();

    const out = text(["list"]);
    expect(out).toContain(`Tasks on ${ticket.slug}`);
    expect(out).toMatch(new RegExp(`${pin.id}\\s+todo\\s+human pin\\s+Header misaligned\\s+blocked: Waits on the design`));
    expect(out).toMatch(new RegExp(`${mine.id}\\s+todo\\s+human\\s+Parse UTF-16\\s+1 message`));
    expect(out).toMatch(new RegExp(`${step.id}\\s+todo\\s+agent\\s+Write the parser`));
    expect(out).toContain("1 done not shown: --status all shows them.");
    expect(out).not.toContain("ticket");
  });

  test("--status: done ones alone, or all of them; --source: his or the agent's", () => {
    const { step, pin, mine, old } = seed();
    expect(ids(json(["list", "--status", "done"]).body)).toEqual([old.id]);
    expect(json(["list", "--status", "done"]).body.done_hidden).toBe(0);
    expect(ids(json(["list", "--status", "all"]).body)).toEqual([pin.id, mine.id, old.id, step.id]);
    expect(ids(json(["list", "--source", "agent"]).body)).toEqual([step.id]);
    expect(ids(json(["list", "--source", "human", "--status", "todo"]).body)).toEqual([pin.id, mine.id]);
    expect(json(["list", "--status", "sideways"]).body.error.code).toBe("USAGE");
  });

  test("--all and --ticket: every ticket's, or one named; outside a workspace, every ticket's; both at once is refused", () => {
    const { step, pin, mine, theirs } = seed();
    const all = json(["list", "--all"]).body;
    expect(all.ticket).toBeNull();
    // listTasks' order: his first, then by place among each ticket's tasks (theirs is its ticket's first).
    expect(ids(all)).toEqual([theirs.id, pin.id, mine.id, step.id]);
    expect(json(["list"], e.home).body).toMatchObject({ ticket: null, tasks: all.tasks });
    expect(ids(json(["list", "--ticket", other.slug]).body)).toEqual([theirs.id]);
    expect(json(["list", "--ticket", "nope-1"]).body.error.code).toBe("TICKET_NOT_FOUND");
    expect(json(["list", "--all", "--ticket", other.slug]).body.error).toMatchObject({ code: "USAGE", message: "--all lists every ticket's tasks, so it takes no --ticket." });
    // Spanning tickets, the text says whose ticket each is on.
    const out = text(["list", "--all"]);
    expect(out).toContain("Tasks on every ticket");
    expect(out).toMatch(new RegExp(`${theirs.id}\\s+todo\\s+human\\s+${other.slug}\\s+Check the totals`));
  });

  test("none: says so, and still counts the done ones", () => {
    expect(text(["list"])).toBe(`No tasks on ${ticket.slug}.\n`);
    inLedger(() => {
      const old = createTask({ ticketSlug: other.slug, title: "Old" });
      getDb().run("UPDATE tasks SET status = 'done' WHERE id = ?", [old.id]);
    });
    expect(text(["list", "--ticket", other.slug])).toBe(`No tasks on ${other.slug}.\n1 done not shown: --status all shows them.\n`);
  });
});

describe("devhq task view", () => {
  test("a pin in full: its page, target and place, and its whole conversation with each screenshot's file", () => {
    const pin = inLedger(() => {
      const pin = createTask({ ticketSlug: ticket.slug, title: "Header misaligned", kind: "element", body: "Off by 2px." });
      const anchor = { selector: "header > button", tag: "button", textSnippet: "Save", pinKind: "element", docX: 120.4, docY: 340, rect: { x: 100, y: 330, width: 40, height: 20 }, viewport: { width: 1280, height: 800, dpr: 2 } };
      getDb().run("UPDATE tasks SET page_url = ?, page_title = ?, selector = ?, target_text = ?, anchor_json = ?, session_id = ? WHERE id = ?", [
        "http://localhost:3000/report",
        "Aging report",
        "header > button",
        "Save",
        JSON.stringify(anchor),
        "hc:t1",
        pin.id,
      ]);
      insertTaskMessage(getDb(), pin.id, { author: "agent", body: "Moved it.\nCheck again?", attachments: [{ kind: "crop", relPath: "cap-1/pin-1.png" }], at: pin.createdAt + 1 });
      return pin;
    });
    const out = text(["view", pin.id]);
    const shot = join(e.home, ".devhq", "tmp", "chrome-feedback", "cap-1", "pin-1.png");
    expect(out).toContain(`${pin.id} · Header misaligned\n`);
    expect(out).toMatch(new RegExp(`ticket\\s+${ticket.slug}\\n`));
    expect(out).toMatch(/status\s+todo\n/);
    expect(out).toMatch(/whose\s+human pin \(element\)\n/);
    expect(out).toMatch(/page\s+Aging report · http:\/\/localhost:3000\/report\n/);
    expect(out).toMatch(/target\s+header > button · "Save"\n/);
    expect(out).toMatch(/pin\s+element <button> at 120,340 on a 1280×800 view\n/);
    expect(out).toMatch(/session\s+hc:t1\n/);
    expect(out).toContain("Conversation\n  user ");
    expect(out).toContain("    Off by 2px.\n  agent ");
    expect(out).toContain(`    Moved it.\n    Check again?\n    screenshot (crop): ${shot}\n`);

    const { body } = json(["view", pin.id]);
    expect(body.task).toMatchObject({
      id: pin.id,
      pageUrl: "http://localhost:3000/report",
      anchor: { selector: "header > button", docX: 120.4 },
      messages: [{ author: "user", body: "Off by 2px." }, { author: "agent", attachments: [{ kind: "crop", relPath: "cap-1/pin-1.png", path: shot }] }],
    });
  });

  test("a plain task has no page, and no conversation yet; one that isn't is refused", () => {
    const plain = inLedger(() => createTask({ ticketSlug: ticket.slug, title: "Parse UTF-16" }));
    const out = text(["view", plain.id]);
    expect(out).not.toMatch(/page|target|pin|session/);
    expect(out).toContain("Conversation\n  (none yet)\n");
    const missing = json(["view", "tsk-000000"]);
    expect(missing).toMatchObject({ code: 1, body: { ok: false, error: { code: "TASK_NOT_FOUND", message: 'No task "tsk-000000".' } } });
  });
});

describe("devhq task start|block|unblock|reply|done|resolve|reopen|rm", () => {
  test("each changes the task as it says, in the ledger, as text and as --json", () => {
    const t = inLedger(() => createTask({ ticketSlug: ticket.slug, title: "Parse UTF-16" }));
    expect(text(["start", t.id])).toBe(`✓ Started ${t.id} · Parse UTF-16\n`);
    expect(read(t.id)).toMatchObject({ status: "doing" });

    expect(text(["block", t.id, "Waits on the sample file"])).toBe(`✓ Blocked ${t.id} · Parse UTF-16\n  Waits on the sample file\n`);
    expect(read(t.id)).toMatchObject({ status: "doing", blockedReason: "Waits on the sample file" });
    expect(json(["block", t.id, "  "]).body.error.code).toBe("INVALID_TASK");
    expect(json(["unblock", t.id]).body.task).toMatchObject({ status: "doing", blockedReason: null });

    expect(text(["reply", t.id, "Got the file."])).toBe(`✓ Replied on ${t.id} · Parse UTF-16\n  1 message now.\n`);
    expect(json(["reply", t.id, "Parsing it now.", "--agent"]).body.task.messages.map((m: { author: string }) => m.author)).toEqual(["user", "agent"]);

    const finished = json(["done", t.id, "--note", "Parsed."]).body.task;
    expect(finished).toMatchObject({ status: "done", resolvedAt: expect.any(Number) });
    expect(finished.messages.at(-1)).toMatchObject({ author: "user", body: "Parsed." });

    expect(text(["reopen", t.id])).toBe(`✓ Reopened ${t.id} · Parse UTF-16: todo\n`);
    expect(read(t.id)).toMatchObject({ status: "todo", resolvedAt: null });

    // His own task, finished by the agent: done, as a plain task is whoever finishes it.
    expect(text(["done", t.id, "--agent"])).toBe(`✓ Done: ${t.id} · Parse UTF-16\n`);

    expect(text(["rm", t.id])).toBe(`✓ Deleted ${t.id} · Parse UTF-16, and its 3 messages\n`);
    expect(read(t.id)).toBeNull();
    expect(json(["rm", t.id]).body.error.code).toBe("TASK_NOT_FOUND");
  });

  test("the agent finishing his pin puts it in review, for him to check and close; he finishing it, done", () => {
    const [pin, second] = inLedger(() => [
      createTask({ ticketSlug: ticket.slug, title: "Header misaligned", kind: "element" }),
      createTask({ ticketSlug: ticket.slug, title: "Footer", kind: "region" }),
    ]);
    expect(text(["done", pin.id, "--agent", "--note", "Moved it 2px."])).toBe(
      `✓ ${pin.id} · Header misaligned is in review\n  A pin is checked on its page, then closed: devhq task resolve ${pin.id}.\n`,
    );
    expect(read(pin.id)).toMatchObject({ status: "review", resolvedAt: null, messages: [{ author: "agent", body: "Moved it 2px." }] });
    expect(text(["resolve", pin.id])).toBe(`✓ Closed ${pin.id} · Header misaligned\n`);
    expect(read(pin.id)).toMatchObject({ status: "done", resolvedAt: expect.any(Number) });
    expect(json(["done", second.id]).body.task).toMatchObject({ status: "done" });
  });

  test("an id no task has is refused by every one, writing nothing", () => {
    for (const args of [["start", "tsk-0"], ["block", "tsk-0", "why"], ["unblock", "tsk-0"], ["reply", "tsk-0", "hi"], ["done", "tsk-0"], ["resolve", "tsk-0"], ["reopen", "tsk-0"], ["rm", "tsk-0"]]) {
      expect([args[0], json(args).body.error.code]).toEqual([args[0], "TASK_NOT_FOUND"]);
    }
  });
});

describe("devhq task", () => {
  test("alone, it lists every subcommand; one missing an argument says its usage", () => {
    const out = text([]);
    expect(out).toContain("Usage: devhq task <subcommand>");
    for (const sub of ["add", "list", "view", "start", "done", "resolve", "reopen", "block", "unblock", "reply", "rm"]) expect(out).toMatch(new RegExp(`^  ${sub} `, "m"));
    const r = task(["block", "tsk-1"]);
    expect([r.status, stripAnsi(r.stdout + r.stderr)]).toEqual([1, expect.stringContaining('Missing "<reason>".')]);
  });
});
