/**
 * His ticket edit verbs and undo (core/ticket-verbs.ts; design §7, ui-spec
 * C3, T1, T2): each change with its event, its actor and its undo; the
 * refusal of an edit made on what is no longer there; cycles; and the
 * web API's routes onto them.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { writeFileSync } from "fs";
import { join } from "path";
import { getDb, resetDbPath, setDbPath } from "../src/core/db";
import { getDependencies } from "../src/core/dependencies";
import { eventsOfTicket, getEvent, type EventRow } from "../src/core/ledger/events";
import { registerProject } from "../src/core/registry";
import { ChromeThreadStore } from "../src/core/chrome-threads";
import { createTicket, getTicketBySlug, rankKey, type Ticket } from "../src/core/tickets";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { httpArgs, matchRoute, verbNamed, type VerbContext, type VerbResult } from "../src/core/verbs";
import { callVerb } from "./verb-call";
import { DevhqError } from "../src/ui";
import { cleanupTmpDirs, tmpDir } from "./helpers";

let dir: string;
beforeEach(() => {
  dir = tmpDir();
  setDbPath(join(dir, "test.db"));
  setUserConfigPath(join(dir, "user-config.yaml"));
  registerProject("app", "/repos/app");
});

afterEach(() => {
  resetDbPath();
  resetUserConfigPath();
  cleanupTmpDirs();
});

const idle = {
  id: "hc",
  can: { status: true, machines: true, events: false },
  run: async () => ({ machine: null, id: "t1" }),
  get: async () => null,
  list: async () => [],
  read: async () => ({ text: "", complete: true }),
  kill: async () => {},
  attachArgv: () => [],
  machines: async () => [],
} as never;

/** Him over HTTP from device 3, at a fixed time, unless `over` says otherwise. */
const web = (over: Partial<VerbContext> = {}): VerbContext => ({
  actor: "you",
  actorRef: "3",
  cwd: null,
  interactive: null,
  backends: { hc: idle, tmux: idle },
  transcripts: () => null,
  tidy: { doctor: () => [] },
  now: () => 1_800_000_000_000,
  ...over,
});

// Async, so a refusal of its arguments is a rejection too.
const call = async (verb: string, args: Record<string, unknown>, ctx: VerbContext = web()): Promise<VerbResult> => callVerb({ verb, args }, ctx);
const refused = async (p: Promise<unknown>): Promise<DevhqError> => {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(DevhqError);
  return err as DevhqError;
};
const fresh = (t: Ticket): Ticket => getTicketBySlug(t.slug)!;
const lastEvent = (t: Ticket): EventRow => eventsOfTicket(t.id).at(-1)!;
const undo = (event: unknown, ctx = web()) => call("undo", { event }, ctx);

// ── ticket.new ──────────────────────────────────────────────────────────────

describe("ticket.new", () => {
  test("makes a ticket in its project and status, writing who made it; its undo archives it", async () => {
    const r = await call("ticket.new", { title: "  Weekly planner ", project: "app", status: "refined", description: "Drag recipes." });
    const t = r.ticket as Ticket;
    expect(t).toMatchObject({ title: "Weekly planner", project: "app", status: "refined", description: "Drag recipes.", rank: null });
    expect(Object.keys(r).sort()).toEqual(["event", "ticket", "undo"]);
    const e = lastEvent(t);
    expect([e.kind, e.actor, e.actor_ref, e.at, JSON.parse(e.data)]).toEqual(["ticket.created", "you", "3", 1_800_000_000_000, { status: "refined" }]);
    expect(r.undo).toEqual({ verb: "ticket.archive", args: { ticket: t.slug, reason: "Undone: made by mistake.", was: "refined" } });
    expect(JSON.parse(e.undo!)).toEqual(r.undo);

    await undo(r.event);
    expect(fresh(t)).toMatchObject({ status: "archived", archived_reason: "Undone: made by mistake." });
  });

  test("over HTTP the project is the route's, and must be his; no file is read for the page; a voyage is no longer a place to put it", async () => {
    const route = matchRoute("POST", "/api/projects/app/tickets")!;
    expect(route.verb.name).toBe("ticket.new");
    expect(httpArgs(route.verb, { params: route.params, query: {}, body: { title: "From the Chart", status: "in_progress" } })).toEqual({
      project: "app",
      title: "From the Chart",
      status: "in_progress",
    });
    // A page loaded before voyages folded into projects (acme-225) may still send one: refused by name, not dropped.
    expect((await refused(call("ticket.new", { title: "x", project: "app", voyage: "3" }))).message).toBe('ticket.new takes no argument "voyage".');
    expect((await refused(call("ticket.new", { title: "x", project: "nope" }))).code).toBe("UNKNOWN_PROJECT");
    expect((await refused(call("ticket.new", { title: "x", project: "app", "description-file": "/etc/passwd" }))).message).toBe(
      "--description-file reads a file, so it works only at a terminal.",
    );
    expect((await refused(call("ticket.new", { title: "x", project: "app", status: "archived" }))).message).toBe("A new ticket can't start archived.");
    expect((await refused(call("ticket.new", { title: "x", project: "app", status: "someday" }))).code).toBe("INVALID_STATUS");
    expect(getDb().query("SELECT COUNT(*) AS n FROM tickets").get()).toEqual({ n: 0 });
  });

  test("at a terminal, --description-file is read from where the command runs", async () => {
    writeFileSync(join(dir, "brief.md"), "From a file.\n");
    const r = await call("ticket.new", { title: "Filed", project: "app", "description-file": "brief.md" }, web({ cwd: dir, interactive: { json: false } }));
    expect((r.ticket as Ticket).description).toBe("From a file.\n");
  });
});

// ── ticket.edit ─────────────────────────────────────────────────────────────

describe("ticket.edit: one field", () => {
  test("changes the field, writing an event that names it, with an undo holding the value before", async () => {
    const t = createTicket({ project: "app", title: "Importer" });
    const r = await call("ticket.edit", { ticket: t.slug, field: "title", value: "Aging report importer", was: "Importer" });
    expect(fresh(t).title).toBe("Aging report importer");
    const e = lastEvent(t);
    expect([e.kind, e.actor, JSON.parse(e.data)]).toEqual(["ticket.edited", "you", { field: "title", from: "Importer", to: "Aging report importer" }]);
    expect(r.edits).toEqual([{ field: "title", event: e.id, undo: { verb: "ticket.edit", args: { ticket: t.slug, field: "title", value: "Importer", was: "Aging report importer" } } }]);
    await undo(e.id);
    expect(fresh(t).title).toBe("Importer");
    // A long field's text stays the ticket's: its event names the field, its undo holds the text.
    const story = await call("ticket.edit", { ticket: t.slug, field: "story", value: "As a biller…", was: "" });
    expect(JSON.parse(lastEvent(t).data)).toEqual({ field: "story" });
    expect((story.edits as { undo: unknown }[])[0].undo).toEqual({ verb: "ticket.edit", args: { ticket: t.slug, field: "story", value: "", was: "As a biller…" } });
  });

  test("an edit made on a value that changed since is refused, saying so beside its field, and writes nothing", async () => {
    const t = createTicket({ project: "app", title: "Importer" });
    // Two tabs open it; the first saves.
    await call("ticket.edit", { ticket: t.slug, field: "title", value: "First tab's", was: "Importer" });
    const err = await refused(call("ticket.edit", { ticket: t.slug, field: "title", value: "Second tab's", was: "Importer" }));
    expect([err.code, err.detail?.field, err.message]).toEqual([
      "TICKET_CHANGED",
      "title",
      `${t.slug} changed since you looked: its title is "First tab's" now, not "Importer". Nothing was saved.`,
    ]);
    expect(fresh(t).title).toBe("First tab's");
    await call("ticket.edit", { ticket: t.slug, field: "requirements", value: "CSV and XLSX.", was: "" });
    const long = await refused(call("ticket.edit", { ticket: t.slug, field: "requirements", value: "CSV only.", was: "" }));
    expect(long.message).toBe(`${t.slug}'s requirements changed since you opened it. Nothing was saved.`);
    expect(eventsOfTicket(t.id).map((e) => e.kind)).toEqual(["ticket.edited", "ticket.edited"]);
    // An undo is an edit like any other: what changed since it was made is refused, not overwritten.
    const first = eventsOfTicket(t.id)[0];
    await call("ticket.edit", { ticket: t.slug, field: "title", value: "Third", was: "First tab's" });
    expect((await refused(undo(first.id))).code).toBe("TICKET_CHANGED");
    expect(fresh(t).title).toBe("Third");
  });

  test("a browser's CRLF is LF; the same value again changes nothing; a reason or a name of \"\" is none; a title can't be empty", async () => {
    const t = createTicket({ project: "app", title: "T", story: "line one\nline two" });
    const r = await call("ticket.edit", { ticket: t.slug, field: "story", value: "line one\r\nline 2", was: "line one\r\nline two" });
    expect(fresh(t).story).toBe("line one\nline 2");
    expect(await call("ticket.edit", { ticket: t.slug, field: "story", value: "line one\r\nline 2", was: "line one\nline 2" })).toMatchObject({ changed: false, edits: [] });
    // What he saw is checked first: on a stale page, even an edit that would change nothing is refused.
    expect((await refused(call("ticket.edit", { ticket: t.slug, field: "story", value: "line one\r\nline 2", was: "stale" }))).code).toBe("TICKET_CHANGED");
    await call("ticket.edit", { ticket: t.slug, field: "blocked_reason", value: " waiting on credentials ", was: "" });
    expect(fresh(t).blocked_reason).toBe("waiting on credentials");
    await call("ticket.edit", { ticket: t.slug, field: "blocked_reason", value: "", was: "waiting on credentials" });
    expect(fresh(t).blocked_reason).toBeNull();
    expect((await refused(call("ticket.edit", { ticket: t.slug, field: "title", value: "  " }))).message).toBe("A ticket needs a title.");
    expect((await refused(call("ticket.edit", { ticket: t.slug, field: "is_epic", value: "yes" }))).message).toBe('is_epic is true or false, not "yes".');
    await call("ticket.edit", { ticket: t.slug, field: "is_epic", value: "true" });
    expect(fresh(t).is_epic).toBe(true);
    expect((await refused(call("ticket.edit", { ticket: t.slug, field: "colour", value: "x" }))).message).toContain("--field <title|overview|story");
    expect((await refused(call("ticket.edit", { ticket: t.slug, field: "title" }))).message).toBe('Give title its new value: --value "<text>" ("" clears it).');
    expect(r.changed).toBe(true);
  });

  test("with no field over HTTP it is refused: only a terminal opens an editor", async () => {
    const t = createTicket({ project: "app", title: "T" });
    expect((await refused(call("ticket.edit", { ticket: t.slug }))).code).toBe("NOT_INTERACTIVE");
  });
});

describe("ticket.edit: the whole ticket in $EDITOR", () => {
  const editor = (script: string) => {
    const path = join(dir, "editor.ts");
    writeFileSync(path, script);
    return `${process.execPath} ${path}`;
  };
  const atTerminal = () => web({ actorRef: null, cwd: dir, interactive: { json: true } });
  const withEditor = async <T>(cmd: string, fn: () => Promise<T>): Promise<T> => {
    const prev = { EDITOR: process.env.EDITOR, VISUAL: process.env.VISUAL };
    process.env.EDITOR = cmd;
    process.env.VISUAL = "";
    try {
      return await fn();
    } finally {
      process.env.EDITOR = prev.EDITOR;
      process.env.VISUAL = prev.VISUAL;
    }
  };

  test("each field it saves is one edit, with its own undo; a status changed in it is a status change", async () => {
    const t = createTicket({ project: "app", title: "Importer", description: "Reads CSV." });
    const script = editor(`
      const f = process.argv[2];
      let s = await Bun.file(f).text();
      s = s.replace("title: Importer", "title: Aging importer").replace("status: inbox", "status: refined").replace("Reads CSV.", "Reads CSV and XLSX.");
      await Bun.write(f, s);
    `);
    const r = await withEditor(script, () => call("ticket.edit", { ticket: t.slug }, atTerminal()));
    expect(fresh(t)).toMatchObject({ title: "Aging importer", status: "refined", description: "Reads CSV and XLSX." });
    expect((r.edits as { field: string }[]).map((e) => e.field)).toEqual(["title", "overview", "status"]);
    expect(eventsOfTicket(t.id).map((e) => e.kind)).toEqual(["ticket.edited", "ticket.edited", "ticket.status"]);
  });

  test("a field another tab changed while the editor was open refuses the whole save, and his edit stays in its file", async () => {
    const t = createTicket({ project: "app", title: "Importer" });
    // The editor saves a new title, and meanwhile another tab changes it.
    const script = editor(`
      import { Database } from "bun:sqlite";
      const f = process.argv[2];
      await Bun.write(f, (await Bun.file(f).text()).replace("title: Importer", "title: From the editor").replace("## Story\\n", "## Story\\n\\nA story.\\n"));
      const db = new Database(${JSON.stringify(join(dir, "test.db"))});
      db.run("UPDATE tickets SET title = 'From the other tab' WHERE id = ${t.id}");
      db.close();
    `);
    const err = await withEditor(script, () => refused(call("ticket.edit", { ticket: t.slug }, atTerminal())));
    expect(err.code).toBe("TICKET_CHANGED");
    expect(err.message).toMatch(new RegExp(`^${t.slug} changed since you looked: its title is "From the other tab" now, not "Importer"\\. Nothing was saved\\. Your edit is saved in (.+); run devhq ticket edit ${t.slug} again to make it\\.$`));
    const saved = /saved in (.+); run/.exec(err.message)![1];
    expect(await Bun.file(saved).text()).toContain("title: From the editor");
    expect(fresh(t)).toMatchObject({ title: "From the other tab", story: "" });
    expect(eventsOfTicket(t.id)).toEqual([]);
  });

  test("what he left as it opened is no edit: another tab's change to another field, the status among them, stays", async () => {
    const t = createTicket({ project: "app", title: "Importer" });
    const script = editor(`
      import { Database } from "bun:sqlite";
      const f = process.argv[2];
      await Bun.write(f, (await Bun.file(f).text()).replace("title: Importer", "title: From the editor"));
      const db = new Database(${JSON.stringify(join(dir, "test.db"))});
      db.run("UPDATE tickets SET status = 'in_review', story = 'Theirs.' WHERE id = ${t.id}");
      db.close();
    `);
    const r = await withEditor(script, () => call("ticket.edit", { ticket: t.slug }, atTerminal()));
    expect((r.edits as { field: string }[]).map((e) => e.field)).toEqual(["title"]);
    expect(fresh(t)).toMatchObject({ title: "From the editor", status: "in_review", story: "Theirs." });
  });

  test("out of archived in the editor, the reason goes with the status move, whose undo archives it again with it (review #8)", async () => {
    const t = createTicket({ project: "app", title: "T" });
    await call("ticket.archive", { ticket: t.slug, reason: "Duplicate" });
    const script = editor(`const f = process.argv[2]; await Bun.write(f, (await Bun.file(f).text()).replace("status: archived", "status: refined").replace(/archived_reason: .*\\n/, ""));`);
    const r = await withEditor(script, () => call("ticket.edit", { ticket: t.slug }, atTerminal()));
    expect((r.edits as { field: string }[]).map((e) => e.field)).toEqual(["status"]);
    expect(fresh(t)).toMatchObject({ status: "refined", archived_reason: null });
    await undo((r.edits as { event: number }[])[0].event);
    expect(fresh(t)).toMatchObject({ status: "archived", archived_reason: "Duplicate" });
  });

  test("into archived in the editor, its reason is the archive's, one change with one undo", async () => {
    const t = createTicket({ project: "app", title: "T" });
    const script = editor(`const f = process.argv[2]; await Bun.write(f, (await Bun.file(f).text()).replace("status: inbox", "status: archived\\narchived_reason: Not needed"));`);
    const r = await withEditor(script, () => call("ticket.edit", { ticket: t.slug }, atTerminal()));
    expect((r.edits as { field: string }[]).map((e) => e.field)).toEqual(["status"]);
    expect(fresh(t)).toMatchObject({ status: "archived", archived_reason: "Not needed" });
    await undo((r.edits as { event: number }[])[0].event);
    expect(fresh(t)).toMatchObject({ status: "inbox", archived_reason: null });
  });

  test("long text he didn't touch is no edit, though the buffer trims it: another tab's change to it doesn't refuse his title (review #8)", async () => {
    const t = createTicket({ project: "app", title: "Fix bug", description: "Details\n" });
    const script = editor(`
      import { Database } from "bun:sqlite";
      const f = process.argv[2];
      await Bun.write(f, (await Bun.file(f).text()).replace("title: Fix bug", "title: Fix the bug"));
      const db = new Database(${JSON.stringify(join(dir, "test.db"))});
      db.run("UPDATE tickets SET description = 'Details, from the other tab.\\n' WHERE id = ${t.id}");
      db.close();
    `);
    const r = await withEditor(script, () => call("ticket.edit", { ticket: t.slug }, atTerminal()));
    expect((r.edits as { field: string }[]).map((e) => e.field)).toEqual(["title"]);
    expect(fresh(t)).toMatchObject({ title: "Fix the bug", description: "Details, from the other tab.\n" });
  });

  test("a status that isn't one is refused, where v1 dropped it; an unchanged buffer changes nothing", async () => {
    const t = createTicket({ project: "app", title: "T" });
    const bad = editor(`const f = process.argv[2]; await Bun.write(f, (await Bun.file(f).text()).replace("status: inbox", "status: someday"));`);
    expect((await withEditor(bad, () => refused(call("ticket.edit", { ticket: t.slug }, atTerminal())))).message).toStartWith("Invalid status: someday.");
    expect(await withEditor("true", () => call("ticket.edit", { ticket: t.slug }, atTerminal()))).toMatchObject({ changed: false, edits: [] });
  });
});

// ── ticket.status, ticket.archive ───────────────────────────────────────────

describe("ticket.status and ticket.archive", () => {
  test("a move is recorded with who made it and the move back; one made on a status that changed since is refused", async () => {
    const t = createTicket({ project: "app", title: "T" });
    const r = await call("ticket.status", { ticket: t.slug, status: "in_review", was: "inbox" });
    expect(r).toMatchObject({ from: "inbox", to: "in_review", changed: true, undo: { verb: "ticket.status", args: { ticket: t.slug, status: "inbox", was: "in_review" } } });
    expect(JSON.parse(lastEvent(t).data)).toEqual({ from: "inbox", to: "in_review" });
    // The time-in-status figures (Settings › Stats) see it.
    expect(getDb().query("SELECT from_status, to_status FROM ticket_status_transitions WHERE ticket_id = ? ORDER BY id").all(t.id)).toEqual([
      { from_status: null, to_status: "inbox" },
      { from_status: "inbox", to_status: "in_review" },
    ]);
    const stale = await refused(call("ticket.status", { ticket: t.slug, status: "done", was: "inbox" }));
    expect([stale.code, stale.detail?.field, stale.message]).toEqual(["TICKET_CHANGED", "status", `${t.slug} changed since you looked: its status is "in_review" now, not "inbox". Nothing was saved.`]);
    expect(await call("ticket.status", { ticket: t.slug, status: "in_review" })).toMatchObject({ changed: false, event: null, undo: null });
    await undo(r.event);
    expect(fresh(t).status).toBe("inbox");
  });

  test("archive puts it away with why; its undo puts it back as it was, and the reason, which no longer says anything, goes", async () => {
    const t = createTicket({ project: "app", title: "T", status: "refined" });
    const r = await call("ticket.archive", { ticket: t.slug, reason: "Done in acme-12.", was: "refined" });
    expect(fresh(t)).toMatchObject({ status: "archived", archived_reason: "Done in acme-12." });
    expect(JSON.parse(lastEvent(t).data)).toEqual({ from: "refined", to: "archived", reason: "Done in acme-12." });
    expect(r.undo).toEqual({ verb: "ticket.status", args: { ticket: t.slug, status: "refined", was: "archived", "reason-was": "Done in acme-12." } });
    expect(await call("ticket.archive", { ticket: t.slug })).toMatchObject({ changed: false });

    const back = await undo(r.event);
    expect(fresh(t)).toMatchObject({ status: "refined", archived_reason: null });
    // That move out of archived keeps the reason in its event, names the event it undoes, and its own undo archives it again with it.
    const out = back.result as VerbResult;
    expect(JSON.parse(getEvent(out.event as number)!.data)).toEqual({ from: "archived", to: "refined", reason: "Done in acme-12.", undoes: r.event });
    expect(out.undo).toEqual({ verb: "ticket.archive", args: { ticket: t.slug, reason: "Done in acme-12.", was: "refined" } });
    await undo(out.event);
    expect(fresh(t)).toMatchObject({ status: "archived", archived_reason: "Done in acme-12." });
  });
});

// ── ticket.dep.add, ticket.dep.rm ───────────────────────────────────────────

describe("dependencies", () => {
  test("add and rm, each with its event and the other as its undo; the same edge again changes nothing", async () => {
    const a = createTicket({ project: "app", title: "A" });
    const b = createTicket({ project: "app", title: "B" });
    const added = await call("ticket.dep.add", { ticket: a.slug, on: b.slug });
    expect(added).toMatchObject({ ticket: a.slug, on: b.slug, changed: true, undo: { verb: "ticket.dep.rm", args: { ticket: a.slug, on: b.slug } } });
    expect([lastEvent(a).kind, JSON.parse(lastEvent(a).data)]).toEqual(["ticket.dep_added", { on: b.slug }]);
    expect(await call("ticket.dep.add", { ticket: a.slug, on: b.slug })).toMatchObject({ changed: false, event: null });
    await undo(added.event);
    expect(getDependencies(a.id)).toEqual([]);
    expect(await call("ticket.dep.rm", { ticket: a.slug, on: b.slug })).toMatchObject({ changed: false });
    expect(lastEvent(a).kind).toBe("ticket.dep_removed");
  });

  test("a cycle is refused, a long one too, and so is a ticket on itself: nothing is written", async () => {
    const [a, b, c] = ["A", "B", "C"].map((title) => createTicket({ project: "app", title }));
    await call("ticket.dep.add", { ticket: a.slug, on: b.slug });
    await call("ticket.dep.add", { ticket: b.slug, on: c.slug });
    expect((await refused(call("ticket.dep.add", { ticket: b.slug, on: a.slug }))).code).toBe("DEPENDENCY_CYCLE");
    expect((await refused(call("ticket.dep.add", { ticket: c.slug, on: a.slug }))).code).toBe("DEPENDENCY_CYCLE");
    expect((await refused(call("ticket.dep.add", { ticket: c.slug, on: c.slug }))).message).toBe("A ticket can't depend on itself.");
    expect(eventsOfTicket(c.id)).toEqual([]);
    // The web API: add by body, remove by the route.
    expect(matchRoute("POST", `/api/tickets/${a.slug}/deps`)?.verb.name).toBe("ticket.dep.add");
    expect(matchRoute("DELETE", `/api/tickets/${a.slug}/deps/${b.slug}`)).toMatchObject({ verb: { name: "ticket.dep.rm" }, params: { ticket: a.slug, on: b.slug } });
  });
});

// ── ticket.rank ─────────────────────────────────────────────────────────────

describe("ticket.rank", () => {
  const order = () => (getDb().query("SELECT id, slug, rank FROM tickets").all() as { id: number; slug: string; rank: number | null }[]).sort((x, y) => rankKey(x) - rankKey(y) || x.id - y.id).map((x) => x.slug);

  test("puts a ticket just before or after another in the one order; its undo puts it back where it was", async () => {
    const ts = ["A", "B", "C", "D"].map((title) => createTicket({ project: "app", title }));
    const [a, b, c, d] = ts.map((t) => t.slug);
    const moved = await call("ticket.rank", { ticket: d, before: b, was: "none" });
    expect(order()).toEqual([a, d, b, c]);
    expect(moved).toMatchObject({ ticket: d, before: b, rank: 1.5, changed: true, undo: { verb: "ticket.rank", args: { ticket: d, at: "none", was: "1.5" } } });
    expect(JSON.parse(lastEvent(ts[3]).data)).toEqual({ before: b, from: null, to: 1.5 });
    // To the end: below the next whole number, the place a ticket made later takes.
    expect((await call("ticket.rank", { ticket: a, after: c })).rank).toBe(3.5);
    expect(order()).toEqual([d, b, c, a]);
    expect(await call("ticket.rank", { ticket: b, after: d })).toMatchObject({ changed: false, event: null });
    // D was made last, and goes back there.
    await undo(moved.event);
    expect(order()).toEqual([b, c, a, d]);
  });

  test("one made on a place that changed since is refused; with no number left between two, every ticket is numbered again", async () => {
    const [a, b, c] = ["A", "B", "C"].map((title) => createTicket({ project: "app", title }));
    await call("ticket.rank", { ticket: c.slug, before: b.slug });
    const stale = await refused(call("ticket.rank", { ticket: c.slug, after: a.slug, was: "none" }));
    expect([stale.code, stale.detail?.field, stale.message]).toEqual(["TICKET_CHANGED", "rank", `${c.slug} was moved since you looked. Nothing was saved.`]);
    expect((await refused(call("ticket.rank", { ticket: c.slug, after: a.slug, was: "high" }))).message).toBe('--was is a ticket\'s rank, a number or none, not "high".');
    expect((await refused(call("ticket.rank", { ticket: c.slug, before: c.slug }))).message).toBe("A ticket can't go before or after itself.");
    expect((await refused(call("ticket.rank", { ticket: c.slug }))).message).toBe("Say where it goes: --before <ticket> or --after <ticket>, one of them.");

    // A and C a hair apart: nothing fits between them.
    getDb().run("UPDATE tickets SET rank = ? WHERE id = ?", [1 + Number.EPSILON, c.id]);
    getDb().run("UPDATE tickets SET rank = 1 WHERE id = ?", [a.id]);
    const r = await call("ticket.rank", { ticket: b.slug, after: a.slug });
    expect(order()).toEqual([a.slug, b.slug, c.slug]);
    expect(getDb().query("SELECT slug, rank FROM tickets ORDER BY rank").all()).toEqual([
      { slug: a.slug, rank: 0.5 },
      { slug: b.slug, rank: 1.5 },
      { slug: c.slug, rank: 2.5 },
    ]);
    expect(r.rank).toBe(1.5);
    // Numbered again, on purpose: each other ticket whose rank changed says so in its event.
    expect([a, c].map((t) => JSON.parse(lastEvent(t).data))).toEqual([
      { from: 1, to: 0.5, renumbered: true },
      { from: 1 + Number.EPSILON, to: 2.5, renumbered: true },
    ]);
    // Its undo puts it back between its old neighbours as they are numbered now.
    await undo(r.event);
    expect(order()).toEqual([a.slug, c.slug, b.slug]);
  });
});

// ── undo ────────────────────────────────────────────────────────────────────

describe("undo", () => {
  test("takes back an event's change once; one with nothing to undo, or none at all, is refused", async () => {
    const t = createTicket({ project: "app", title: "T" });
    const r = await call("ticket.status", { ticket: t.slug, status: "done" });
    const done = await undo(r.event);
    expect(done).toMatchObject({ event: r.event, kind: "ticket.status", ticket: t.id, undone: { verb: "ticket.status", args: { ticket: t.slug, status: "inbox", was: "done" } } });
    const marked = getEvent(r.event as number)!;
    expect([marked.undo, JSON.parse(marked.data).undone]).toEqual([null, { at: 1_800_000_000_000, actor: "you" }]);
    expect((await refused(undo(r.event))).message).toBe(`Event #${r.event} has been undone already.`);
    expect((await refused(undo(9999))).message).toBe("There is no event #9999.");
    const noted = (getDb().query("INSERT INTO events (kind, at, data) VALUES ('run.finished', 1, '{}') RETURNING id").get() as { id: number }).id;
    expect((await refused(undo(noted))).message).toBe(`Event #${noted} (run.finished) has nothing to undo.`);
    expect(matchRoute("POST", "/api/events/12/undo")).toMatchObject({ verb: { name: "undo" }, params: { event: "12" } });
  });

  test("an older devhq's voyage move, still in an old database with its undo voyage.move, is refused by undo, and nothing changes (acme-225)", async () => {
    const t = createTicket({ project: "app", title: "T" });
    const moved = (getDb()
      .query("INSERT INTO events (kind, at, actor, ticket_id, data, undo) VALUES ('ticket.voyage', 1, 'you', ?, '{}', ?) RETURNING id")
      .get(t.id, JSON.stringify({ verb: "voyage.move", args: { ticket: t.slug, voyage: "none" } })) as { id: number }).id;
    const err = await refused(undo(moved));
    expect([err.code, err.message]).toEqual(["NOTHING_TO_UNDO", `Event #${moved}'s undo, voyage.move, isn't one devhq can make once.`]);
    expect(getEvent(moved)!.undo).not.toBeNull();
    expect(fresh(t)).toEqual(t);
  });
});

// ── The table ───────────────────────────────────────────────────────────────

describe("the edit verbs in the table", () => {
  test("on design §7's words and under /api/tickets", () => {
    const rows = ["ticket.new", "ticket.edit", "ticket.status", "ticket.dep.add", "ticket.dep.rm", "ticket.rank", "ticket.archive", "undo"].map((name) => {
      const v = verbNamed(name);
      return [name, v.cli?.join(" "), `${v.http!.method} ${v.http!.path}`];
    });
    expect(rows).toEqual([
      ["ticket.new", "ticket new", "POST /api/projects/:project/tickets"],
      ["ticket.edit", "ticket edit", "POST /api/tickets/:ticket/edit"],
      ["ticket.status", "ticket status", "POST /api/tickets/:ticket/status"],
      ["ticket.dep.add", "ticket dep add", "POST /api/tickets/:ticket/deps"],
      ["ticket.dep.rm", "ticket dep rm", "DELETE /api/tickets/:ticket/deps/:on"],
      ["ticket.rank", "ticket rank", "POST /api/tickets/:ticket/rank"],
      ["ticket.archive", "ticket archive", "POST /api/tickets/:ticket/archive"],
      ["undo", "undo", "POST /api/events/:event/undo"],
    ]);
    const edit = matchRoute("POST", "/api/tickets/acme-7/edit")!;
    expect(httpArgs(edit.verb, { params: edit.params, query: {}, body: { field: "story", value: "New", was: "Old" } })).toEqual({ ticket: "acme-7", field: "story", value: "New", was: "Old" });
  });
});

// ── The S4-B review (impl/review-s4b-gemini.txt) ────────────────────────────

describe("undo is atomic (review #1)", () => {
  test("two undos of one event at once: one takes it back, the other is refused, and the change is made once", async () => {
    const t = createTicket({ project: "app", title: "A" });
    const r = await call("ticket.edit", { ticket: t.slug, field: "title", value: "B", was: "A" });
    const event = (r.edits as { event: number }[])[0].event;
    const [one, two] = await Promise.allSettled([undo(event), undo(event)]);
    expect([one.status, two.status]).toEqual(["fulfilled", "rejected"]);
    expect(((two as PromiseRejectedResult).reason as DevhqError).code).toBe("ALREADY_UNDONE");
    expect(fresh(t).title).toBe("A");
    expect(eventsOfTicket(t.id).map((e) => e.kind)).toEqual(["ticket.edited", "ticket.edited"]);
  });

  test("a change and its event's undone mark are one write: when the mark can't be written, the change isn't either", async () => {
    const t = createTicket({ project: "app", title: "A" });
    const r = await call("ticket.edit", { ticket: t.slug, field: "title", value: "B", was: "A" });
    const event = (r.edits as { event: number }[])[0].event;
    // What a crash between the two would leave: the mark refused, after the change was made.
    getDb().run(`CREATE TRIGGER no_mark BEFORE UPDATE OF undo ON events WHEN OLD.id = ${event} AND NEW.undo IS NULL BEGIN SELECT RAISE(ABORT, 'the process died here'); END`);
    await refused(undo(event)).catch(() => undefined);
    expect(fresh(t).title).toBe("B");
    expect(getEvent(event)!.undo).not.toBeNull();
    expect(eventsOfTicket(t.id)).toHaveLength(1);
  });

  test("an older devhq's rule.fired, still in an old database with its undo rule.undo, is refused by undo, and nothing changes (#44)", async () => {
    const fired = (getDb()
      .query("INSERT INTO events (kind, at, actor, actor_ref, data, undo) VALUES ('rule.fired', 1, 'rule', 'r', '{}', ?) RETURNING id")
      .get(JSON.stringify({ verb: "rule.undo", args: { event: 0 } })) as { id: number }).id;
    const err = await refused(undo(fired));
    expect([err.code, err.message]).toEqual(["NOTHING_TO_UNDO", `Event #${fired}'s undo, rule.undo, isn't one devhq can make once.`]);
    expect(getEvent(fired)!.undo).not.toBeNull();
  });

  test("an edit's was is checked before it is found to change nothing: an undo after the field went back is refused, not spent (review #5.3)", async () => {
    const t = createTicket({ project: "app", title: "A" });
    const first = ((await call("ticket.edit", { ticket: t.slug, field: "title", value: "B", was: "A" })).edits as { event: number }[])[0].event;
    await call("ticket.edit", { ticket: t.slug, field: "title", value: "A", was: "B" });
    expect((await refused(undo(first))).code).toBe("TICKET_CHANGED");
    expect(getEvent(first)!.undo).not.toBeNull();
    // Status, the same way.
    const moved = await call("ticket.status", { ticket: t.slug, status: "refined", was: "inbox" });
    await call("ticket.status", { ticket: t.slug, status: "inbox", was: "refined" });
    expect((await refused(undo(moved.event))).code).toBe("TICKET_CHANGED");
  });
});

describe("ticket.rank's undo and stale drags (review #2, #4, #6)", () => {
  const order = () => (getDb().query("SELECT id, slug, rank FROM tickets").all() as { id: number; slug: string; rank: number | null }[]).sort((x, y) => rankKey(x) - rankKey(y) || x.id - y.id).map((x) => x.slug);

  test("its undo puts it back where it was, though its neighbours moved since", async () => {
    const [t1, t2, t3, t4] = ["T1", "T2", "T3", "T4"].map((title) => createTicket({ project: "app", title })).map((t) => t.slug);
    const e1 = await call("ticket.rank", { ticket: t1, after: t3 });
    await call("ticket.rank", { ticket: t2, after: t4 });
    expect(order()).toEqual([t3, t1, t4, t2]);
    await undo(e1.event);
    expect(order()).toEqual([t1, t3, t4, t2]);
  });

  test("an undo whose old neighbour sits next to it now still moves it back, never spending itself on nothing", async () => {
    const [t1, t2, t3] = ["T1", "T2", "T3"].map((title) => createTicket({ project: "app", title })).map((t) => t.slug);
    const e1 = await call("ticket.rank", { ticket: t1, after: t3 });
    await call("ticket.rank", { ticket: t2, after: t1 });
    expect(order()).toEqual([t3, t1, t2]);
    await undo(e1.event);
    expect(order()).toEqual([t1, t3, t2]);
  });

  test("a drag whose anchor moved since it was seen is refused", async () => {
    const [, t2, , t4, t5] = ["T1", "T2", "T3", "T4", "T5"].map((title) => createTicket({ project: "app", title })).map((t) => t.slug);
    await call("ticket.rank", { ticket: t2, after: t5 });
    const err = await refused(call("ticket.rank", { ticket: t4, before: t2, was: "none", "anchor-was": "none" }));
    expect([err.code, err.detail?.field, err.message]).toEqual(["TICKET_CHANGED", "before", `${t2} was moved since you looked. Nothing was saved.`]);
  });

  test("a drag to the end never takes a number a ticket made later is ordered by, so no one else's rank is renumbered", async () => {
    const [t1, t2, t3, t4] = ["T1", "T2", "T3", "T4"].map((title) => createTicket({ project: "app", title }));
    const e1 = await call("ticket.rank", { ticket: t1.slug, after: t2.slug });
    await call("ticket.rank", { ticket: t3.slug, after: t4.slug });
    const t5 = createTicket({ project: "app", title: "T5" });
    expect(order()).toEqual([t2.slug, t1.slug, t4.slug, t3.slug, t5.slug]);
    await call("ticket.rank", { ticket: t4.slug, after: t3.slug });
    expect(order()).toEqual([t2.slug, t1.slug, t3.slug, t4.slug, t5.slug]);
    expect([fresh(t2).rank, fresh(t5).rank]).toEqual([null, null]);
    await undo(e1.event);
    expect(order()).toEqual([t1.slug, t2.slug, t3.slug, t4.slug, t5.slug]);
  });

  test("an anchor deleted between its lookup and the write is refused, never a crash or a move to the top", async () => {
    const [, t2, , , t5] = ["T1", "T2", "T3", "T4", "T5"].map((title) => createTicket({ project: "app", title }));
    const db = join(dir, "test.db");
    // Another devhq holds the write: this one reads, then waits for it; meanwhile the anchor is removed.
    const other = new Database(db);
    other.exec("PRAGMA busy_timeout = 10000");
    other.exec("BEGIN IMMEDIATE");
    const script = join(dir, "rank.ts");
    writeFileSync(
      script,
      `import { setDbPath } from ${JSON.stringify(join(import.meta.dir, "../src/core/db"))};
       import { callVerb } from ${JSON.stringify(join(import.meta.dir, "verb-call"))};
       setDbPath(${JSON.stringify(db)});
       console.error("ready");
       try { console.log(JSON.stringify(await callVerb({ verb: "ticket.rank", args: { ticket: ${JSON.stringify(t5.slug)}, after: ${JSON.stringify(t2.slug)} } }, { actor: "you", actorRef: null, cwd: null, interactive: null, now: () => 1 } as never))); }
       catch (e) { console.log(JSON.stringify({ error: (e as { code?: string }).code ?? String(e) })); }`,
    );
    const proc = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "pipe", env: process.env });
    const reader = proc.stderr.getReader();
    for (let said = ""; !said.includes("ready"); ) said += new TextDecoder().decode((await reader.read()).value ?? new Uint8Array());
    await Bun.sleep(400);
    other.run("DELETE FROM tickets WHERE id = ?", [t2.id]);
    other.exec("COMMIT");
    other.close();
    const out = JSON.parse((await new Response(proc.stdout).text()).trim().split("\n").at(-1)!);
    await proc.exited;
    expect(out).toEqual({ error: "TICKET_NOT_FOUND" });
    expect(fresh(t5).rank).toBeNull();
  });
});

describe("archived_reason in was (review #5)", () => {
  test("an archive's undo is refused once its reason was changed since", async () => {
    const t = createTicket({ project: "app", title: "T" });
    const archived = await call("ticket.archive", { ticket: t.slug, reason: "Duplicate", was: "inbox" });
    await call("ticket.edit", { ticket: t.slug, field: "archived_reason", value: "Legal hold: keep closed", was: "Duplicate" });
    expect((await refused(undo(archived.event))).code).toBe("TICKET_CHANGED");
    expect(fresh(t)).toMatchObject({ status: "archived", archived_reason: "Legal hold: keep closed" });
    // A move out of archived made on the reason he saw: refused when the reason changed since.
    const stale = await refused(call("ticket.status", { ticket: t.slug, status: "inbox", was: "archived", "reason-was": "Duplicate" }));
    expect([stale.code, stale.detail?.field]).toEqual(["TICKET_CHANGED", "archived_reason"]);
  });

  test("an archive made on a status that changed since is refused, though it is archived now", async () => {
    const t = createTicket({ project: "app", title: "T" });
    await call("ticket.archive", { ticket: t.slug, reason: "Reason B", was: "inbox" });
    const stale = await refused(call("ticket.archive", { ticket: t.slug, reason: "Reason A", was: "inbox" }));
    expect(stale.code).toBe("TICKET_CHANGED");
    expect(fresh(t).archived_reason).toBe("Reason B");
  });
});

describe("dependency undos are guarded (review #7)", () => {
  test("an add's undo after the edge was taken out and put back is refused: the edge is the later add's", async () => {
    const [a, b] = ["A", "B"].map((title) => createTicket({ project: "app", title }));
    const added = await call("ticket.dep.add", { ticket: a.slug, on: b.slug });
    await call("ticket.dep.rm", { ticket: a.slug, on: b.slug });
    await call("ticket.dep.add", { ticket: a.slug, on: b.slug });
    expect((await refused(undo(added.event))).code).toBe("TICKET_CHANGED");
    expect(getDependencies(a.id)).toHaveLength(1);
  });

  test("an rm's undo after the edge came and went again is refused too", async () => {
    const [a, b] = ["A", "B"].map((title) => createTicket({ project: "app", title }));
    await call("ticket.dep.add", { ticket: a.slug, on: b.slug });
    const removed = await call("ticket.dep.rm", { ticket: a.slug, on: b.slug });
    await call("ticket.dep.add", { ticket: a.slug, on: b.slug });
    await call("ticket.dep.rm", { ticket: a.slug, on: b.slug });
    expect((await refused(undo(removed.event))).code).toBe("TICKET_CHANGED");
    expect(getDependencies(a.id)).toEqual([]);
  });
});

describe("ticket.status -> done promotes linked Chrome Canvas threads", () => {
  test("moving a ticket to done promotes linked open & acknowledged threads in devhq.db without touching resolved or other tickets", async () => {
    const t = createTicket({ project: "app", title: "Ship canvas polish" });
    const other = createTicket({ project: "app", title: "Other work" });
    const store = new ChromeThreadStore();
    const mkPin = (id: string) => ({
      id,
      index: 1,
      kind: "element" as const,
      url: "http://localhost:8558/chart",
      title: "Chart",
      viewport: { width: 1280, height: 800, dpr: 1 },
      note: `Note ${id}`,
      elements: [],
      regionRect: { x: 10, y: 10, width: 40, height: 20 },
      createdAt: 1000,
    });
    const tOpen = store.createThreadFromPin(mkPin("p1"), { ticketSlug: t.slug });
    const tAck = store.createThreadFromPin(mkPin("p2"), { ticketSlug: t.slug });
    store.addReply(tAck.id, { author: "agent", body: "On it" });
    const tRes = store.createThreadFromPin(mkPin("p3"), { ticketSlug: t.slug });
    store.resolveThread(tRes.id);
    const tOther = store.createThreadFromPin(mkPin("p4"), { ticketSlug: other.slug });

    await call("ticket.status", { ticket: t.slug, status: "done" });

    expect(store.getThread(tOpen.id)?.status).toBe("done");
    expect(store.getThread(tAck.id)?.status).toBe("done");
    expect(store.getThread(tRes.id)?.status).toBe("resolved");
    expect(store.getThread(tOther.id)?.status).toBe("open");
  });
});
