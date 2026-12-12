/**
 * Tasks (migration 0021, core/tasks.ts): the tables, rehearsed on a v1
 * ledger brought to 0020; the status bijection with Chrome threads; every
 * workflow function; the lossless, idempotent import from chrome-threads.db
 * (current and older files); and `devhq db import-chrome-threads`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdirSync } from "fs";
import { join } from "path";
import { defaultAnchor } from "../src/core/annotation-fields";
import type { AnnotationThread, AnnotationThreadAnchor, AnnotationThreadMessage, AnnotationThreadStatus } from "../src/core/chrome-protocol";
import { ChromeThreadStore, type QueuedDelivery } from "../src/core/chrome-threads";
import { appliedVersionsOf, getDb, resetDbPath, runMigrations, setDbPath } from "../src/core/db";
import { rehearse } from "../src/core/rehearse";
import {
  addTaskMessage,
  blockTask,
  completeTask,
  createTask,
  deleteTask,
  getTask,
  importChromeThreadsFromDb,
  listTasks,
  reopenTask,
  resolveTask,
  startTask,
  taskStatusToThreadStatus,
  threadStatusToTaskStatus,
  unblockTask,
  type TaskStatus,
} from "../src/core/tasks";
import { DevhqError } from "../src/ui";
import { applyMigrations } from "./db-test-helpers";
import { setupE2E } from "./e2e-helpers";
import { buildV1Database } from "./fixtures";
import { cleanupTmpDirs, filesIn, tmpDir } from "./helpers";

afterEach(() => {
  resetDbPath();
  cleanupTmpDirs();
});

const columnsOf = (db: Database, table: string) =>
  (db.query(`SELECT name FROM pragma_table_info('${table}') ORDER BY cid`).all() as { name: string }[]).map((c) => c.name);

const count = (db: Database, table: string) => (db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

function thrownBy(fn: () => unknown): DevhqError {
  try {
    fn();
  } catch (err) {
    if (err instanceof DevhqError) return err;
    throw err;
  }
  throw new Error("expected a DevhqError");
}

const quietly = <T>(fn: () => T): T => {
  const orig = console.error;
  console.error = () => {};
  try {
    return fn();
  } finally {
    console.error = orig;
  }
};

// ── Migration 0021 ──────────────────────────────────────────────────────────

describe("migration 0021: tasks and task_messages", () => {
  /** A v1 ledger brought to 0020, as his live one is before this lands. */
  function atV1Plus0020(): { dir: string; path: string } {
    const dir = tmpDir();
    const path = join(dir, "devhq.db");
    buildV1Database(path);
    applyMigrations(path, 20);
    return { dir, path };
  }

  test("rehearsed on a copy: it applies 0021 alone, adds the two tables empty, and every row stays", () => {
    const { dir, path } = atV1Plus0020();
    const copy = join(dir, "copy.db");
    copyFileSync(path, copy);
    const report = quietly(() => rehearse(copy));
    expect(report.checks.filter((c) => !c.ok)).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.applied).toEqual([21]);
    expect(report.tables.filter((t) => t.before === null)).toEqual([
      { table: "task_messages", before: null, after: 0 },
      { table: "tasks", before: null, after: 0 },
    ]);
    expect(report.checks.find((c) => c.name === "row counts unchanged")?.ok).toBe(true);
    expect(report.tables.filter((t) => t.before !== null && t.before !== t.after)).toEqual([]);
  });

  test("migrated: the columns, their defaults and checks; deleting a task deletes its messages", () => {
    const { dir, path } = atV1Plus0020();
    const db = new Database(path);
    db.exec("PRAGMA foreign_keys = ON");
    try {
      expect(quietly(() => runMigrations(db, dir)).applied).toEqual([21]);
      expect(appliedVersionsOf(db).at(-1)).toBe(21);
      expect(columnsOf(db, "tasks")).toEqual([
        "id", "ticket_slug", "title", "source", "kind", "status", "blocked_reason", "position", "session_id",
        "page_url", "page_key", "page_title", "selector", "target_text", "anchor_json", "delivery_state",
        "queued_prompt", "queued_brief_paths", "created_at", "updated_at", "resolved_at",
      ]);
      expect(columnsOf(db, "task_messages")).toEqual(["id", "task_id", "author", "body", "author_label", "created_at", "attachments_json"]);

      db.run("INSERT INTO tasks (id, title, created_at, updated_at) VALUES ('tsk-000001', 'one', 1, 1)");
      expect(db.query("SELECT source, kind, status, position, page_title, delivery_state FROM tasks").get()).toEqual({
        source: "human", kind: "task", status: "todo", position: 0, page_title: "", delivery_state: "sent",
      });
      for (const bad of ["source = 'robot'", "kind = 'pin'", "status = 'blocked'", "delivery_state = 'later'"]) {
        expect(() => db.run(`UPDATE tasks SET ${bad}`)).toThrow(/CHECK constraint failed/);
      }
      db.run("INSERT INTO task_messages (id, task_id, author, body, created_at) VALUES ('tmsg-1', 'tsk-000001', 'user', 'hi', 2)");
      expect(() => db.run("INSERT INTO task_messages (id, task_id, author, body, created_at) VALUES ('tmsg-2', 'tsk-gone', 'user', 'hi', 2)")).toThrow(
        /FOREIGN KEY constraint failed/,
      );
      db.run("DELETE FROM tasks WHERE id = 'tsk-000001'");
      expect(count(db, "task_messages")).toBe(0);
    } finally {
      db.close();
    }
  });

  test("a brand-new ledger has the tables, empty", () => {
    setDbPath(join(tmpDir(), "fresh.db"));
    expect(count(getDb(), "tasks")).toBe(0);
    expect(count(getDb(), "task_messages")).toBe(0);
  });
});

// ── Status bijection ────────────────────────────────────────────────────────

describe("task status ↔ Chrome thread status", () => {
  const PAIRS: [TaskStatus, AnnotationThreadStatus][] = [
    ["todo", "open"],
    ["doing", "acknowledged"],
    ["review", "done"],
    ["done", "resolved"],
  ];

  test("maps one for one, both ways, and round-trips", () => {
    for (const [task, thread] of PAIRS) {
      expect(taskStatusToThreadStatus(task)).toBe(thread);
      expect(threadStatusToTaskStatus(thread)).toBe(task);
      expect(threadStatusToTaskStatus(taskStatusToThreadStatus(task))).toBe(task);
      expect(taskStatusToThreadStatus(threadStatusToTaskStatus(thread))).toBe(thread);
    }
    expect(new Set(PAIRS.map(([task]) => taskStatusToThreadStatus(task))).size).toBe(4);
  });
});

// ── The store ───────────────────────────────────────────────────────────────

describe("tasks", () => {
  beforeEach(() => {
    setDbPath(join(tmpDir(), "devhq.db"));
    for (const slug of ["acme-1", "acme-2"]) {
      getDb().run("INSERT INTO tickets (project, title, slug, created_at, updated_at) VALUES ('acme', ?, ?, 1, 1)", [slug, slug]);
    }
  });

  const at = (ms: number) => ({ now: () => ms });

  describe("createTask", () => {
    test("a human task in todo, first on its ticket, with his first message", () => {
      const t = createTask({ ticketSlug: " acme-1 ", title: "  Fix the header  ", body: " It overlaps ", authorLabel: "via CLI" }, at(100));
      expect(t.id).toMatch(/^tsk-[0-9a-f]{6}$/);
      expect(t).toMatchObject({
        ticketSlug: "acme-1",
        title: "Fix the header",
        source: "human",
        kind: "task",
        status: "todo",
        blockedReason: null,
        position: 0,
        sessionId: null,
        pageUrl: null,
        pageKey: null,
        pageTitle: "",
        anchor: null,
        deliveryState: "sent",
        queuedPrompt: null,
        queuedBriefPaths: [],
        createdAt: 100,
        updatedAt: 100,
        resolvedAt: null,
      });
      expect(t.messages).toHaveLength(1);
      expect(t.messages[0]).toEqual({ id: t.messages[0]!.id, taskId: t.id, author: "user", body: "It overlaps", authorLabel: "via CLI", createdAt: 100 });
      expect(t.messages[0]!.id).toMatch(/^tmsg-[0-9a-f]{8}$/);
      expect(getTask(t.id)).toEqual(t);
    });

    test("an agent's first message is the agent's; a blank body writes none", () => {
      const agent = createTask({ ticketSlug: "acme-1", title: "Write tests", body: "Plan: cover the store", source: "agent", sessionId: "sess-9" });
      expect(agent.messages.map((m) => m.author)).toEqual(["agent"]);
      expect(agent.sessionId).toBe("sess-9");
      expect(createTask({ ticketSlug: "acme-1", title: "Quiet", body: "   " }).messages).toEqual([]);
    });

    test("positions count up per ticket, from 0, and tasks on no ticket have their own", () => {
      const pos = (slug: string | null) => createTask({ ticketSlug: slug, title: "t" }).position;
      expect([pos("acme-1"), pos("acme-1"), pos("acme-2"), pos("acme-1"), pos(null), pos(null)]).toEqual([0, 1, 0, 2, 0, 1]);
    });

    test("refuses a blank title and a ticket no ticket has, unless told not to check", () => {
      expect(thrownBy(() => createTask({ title: "  " })).code).toBe("INVALID_TASK");
      const missing = thrownBy(() => createTask({ ticketSlug: "acme-404", title: "t" }));
      expect(missing.code).toBe("TICKET_NOT_FOUND");
      expect(count(getDb(), "tasks")).toBe(0);
      expect(createTask({ ticketSlug: "acme-404", title: "t", validateTicket: false }).ticketSlug).toBe("acme-404");
    });

    test("writes to the connection it is given", () => {
      const other = new Database(":memory:");
      try {
        quietly(() => runMigrations(other, tmpDir()));
        const t = createTask({ title: "elsewhere" }, { db: other });
        expect(getTask(t.id, { db: other })?.title).toBe("elsewhere");
        expect(getTask(t.id)).toBeNull();
      } finally {
        other.close();
      }
    });
  });

  test("getTask: null for no such task; messages oldest first", () => {
    expect(getTask("tsk-nope")).toBeNull();
    const t = createTask({ title: "t", body: "first" }, at(10));
    addTaskMessage(t.id, { author: "agent", body: "third" }, at(30));
    addTaskMessage(t.id, { author: "user", body: "second" }, at(20));
    expect(getTask(` ${t.id} `)!.messages.map((m) => m.body)).toEqual(["first", "second", "third"]);
  });

  describe("listTasks", () => {
    test("his tasks first, then the agent's plan, each by position then age; done left out unless asked for", () => {
      // acme-1's positions: agent A 0, human A 1, agent B 2, human B 3; acme-2's: other 0.
      createTask({ ticketSlug: "acme-1", title: "agent A", source: "agent" }, at(1));
      createTask({ ticketSlug: "acme-1", title: "human A", kind: "element" }, at(2));
      createTask({ ticketSlug: "acme-1", title: "agent B", source: "agent" }, at(3));
      const humanB = createTask({ ticketSlug: "acme-1", title: "human B" }, at(4));
      const otherTicket = createTask({ ticketSlug: "acme-2", title: "other" }, at(5));
      resolveTask(humanB.id);

      const titles = (tasks: { title: string }[]) => tasks.map((t) => t.title);
      expect(titles(listTasks({ ticketSlug: "acme-1" }))).toEqual(["human A", "agent A", "agent B"]);
      expect(titles(listTasks({ ticketSlug: "acme-1", includeDone: true }))).toEqual(["human A", "human B", "agent A", "agent B"]);
      expect(titles(listTasks({ status: "done" }))).toEqual(["human B"]);
      expect(titles(listTasks())).toEqual(["other", "human A", "agent A", "agent B"]);
      expect(titles(listTasks({ ticketSlug: "acme-1", source: "agent" }))).toEqual(["agent A", "agent B"]);
      expect(titles(listTasks({ kind: "element" }))).toEqual(["human A"]);
      expect(titles(listTasks({ ticketSlug: "acme-1", limit: 2 }))).toEqual(["human A", "agent A"]);
      expect(listTasks({ ticketSlug: "acme-2" })).toEqual([getTask(otherTicket.id)!]);
    });

    test("ties on position and age keep the order they were made in", () => {
      createTask({ title: "first", ticketSlug: "acme-1" }, at(7));
      createTask({ title: "second", ticketSlug: "acme-1" }, at(7));
      getDb().run("UPDATE tasks SET position = 0");
      expect(listTasks().map((t) => t.title)).toEqual(["first", "second"]);
    });

    test("hydrates each task's own messages", () => {
      const a = createTask({ title: "a", body: "about a" });
      const b = createTask({ title: "b" });
      addTaskMessage(b.id, { author: "agent", body: "about b" });
      const listed = listTasks();
      expect(listed.find((t) => t.id === a.id)!.messages.map((m) => m.body)).toEqual(["about a"]);
      expect(listed.find((t) => t.id === b.id)!.messages.map((m) => m.body)).toEqual(["about b"]);
    });
  });

  test("startTask: doing on its session, unblocked and unresolved; without a session it keeps its own", () => {
    const t = createTask({ title: "t", sessionId: "sess-1" }, at(1));
    blockTask(t.id, "waiting on design", at(2));
    resolveTask(t.id, at(3));
    expect(startTask(t.id, {}, at(4))).toMatchObject({ status: "doing", sessionId: "sess-1", blockedReason: null, resolvedAt: null, updatedAt: 4 });
    expect(startTask(t.id, { sessionId: " sess-2 " }, at(5))).toMatchObject({ status: "doing", sessionId: "sess-2", updatedAt: 5 });
  });

  describe("completeTask", () => {
    test("the agent finishing his pin puts it in review for him to check; his finishing it is done", () => {
      for (const kind of ["element", "region", "note"] as const) {
        const pin = createTask({ ticketSlug: "acme-1", title: `pin ${kind}`, kind }, at(1));
        blockTask(pin.id, "stuck", at(2));
        const reviewed = completeTask(pin.id, { actor: "agent", note: "Padding fixed", authorLabel: "claude" }, at(3));
        expect(reviewed).toMatchObject({ status: "review", resolvedAt: null, blockedReason: null, updatedAt: 3 });
        expect(reviewed.messages.at(-1)).toMatchObject({ author: "agent", body: "Padding fixed", authorLabel: "claude", createdAt: 3 });
        expect(completeTask(pin.id, { actor: "user" }, at(4))).toMatchObject({ status: "done", resolvedAt: 4 });
      }
    });

    test("the agent finishing a plain task, his or its own, is done, and a blank note says nothing", () => {
      const plan = createTask({ ticketSlug: "acme-1", title: "step", source: "agent" }, at(1));
      const his = createTask({ ticketSlug: "acme-1", title: "his task" }, at(1));
      for (const t of [plan, his]) {
        const done = completeTask(t.id, { actor: "agent", note: "  " }, at(9));
        expect(done).toMatchObject({ status: "done", resolvedAt: 9 });
        expect(done.messages).toEqual([]);
      }
    });
  });

  test("resolveTask, reopenTask", () => {
    const t = createTask({ title: "t", kind: "region" }, at(1));
    blockTask(t.id, "why", at(2));
    expect(resolveTask(t.id, at(3))).toMatchObject({ status: "done", resolvedAt: 3, blockedReason: null, updatedAt: 3 });
    blockTask(t.id, "again", at(4));
    expect(reopenTask(t.id, at(5))).toMatchObject({ status: "todo", resolvedAt: null, blockedReason: null, updatedAt: 5 });
  });

  test("blockTask needs a reason and leaves the status; unblockTask clears it", () => {
    const t = startTask(createTask({ title: "t" }).id);
    expect(thrownBy(() => blockTask(t.id, "   ")).code).toBe("INVALID_TASK");
    expect(blockTask(t.id, "  waiting on API keys ", at(7))).toMatchObject({ status: "doing", blockedReason: "waiting on API keys", updatedAt: 7 });
    expect(unblockTask(t.id, at(8))).toMatchObject({ status: "doing", blockedReason: null, updatedAt: 8 });
  });

  test("addTaskMessage: appended with its screenshots, the task touched, its status kept; a blank one refused", () => {
    const t = createTask({ title: "t" }, at(1));
    const shots = [
      { kind: "crop" as const, relPath: "cap-1/pin-1.png" },
      { kind: "viewport" as const, relPath: "cap-1/viewport.png" },
    ];
    const after = addTaskMessage(t.id, { author: "user", body: " look here ", authorLabel: "Side Panel", attachments: shots }, at(6));
    expect(after).toMatchObject({ status: "todo", updatedAt: 6 });
    expect(after.messages).toEqual([{ id: after.messages[0]!.id, taskId: t.id, author: "user", body: "look here", authorLabel: "Side Panel", createdAt: 6, attachments: shots }]);
    expect(thrownBy(() => addTaskMessage(t.id, { author: "user", body: " " })).code).toBe("INVALID_TASK");
  });

  test("deleteTask removes it and its messages, and says whether there was one", () => {
    const t = createTask({ title: "t", body: "hello" });
    expect(deleteTask(t.id)).toBe(true);
    expect(getTask(t.id)).toBeNull();
    expect(count(getDb(), "task_messages")).toBe(0);
    expect(deleteTask(t.id)).toBe(false);
  });

  test("every change to a task that isn't there is TASK_NOT_FOUND, and writes nothing", () => {
    const changes = [
      () => startTask("tsk-nope"),
      () => completeTask("tsk-nope", { actor: "user", note: "x" }),
      () => resolveTask("tsk-nope"),
      () => reopenTask("tsk-nope"),
      () => blockTask("tsk-nope", "why"),
      () => unblockTask("tsk-nope"),
      () => addTaskMessage("tsk-nope", { author: "user", body: "x" }),
    ];
    for (const change of changes) expect(thrownBy(change).code).toBe("TASK_NOT_FOUND");
    expect(count(getDb(), "task_messages")).toBe(0);
  });
});

// ── Importing chrome-threads.db ─────────────────────────────────────────────

const LONG_NOTE = `The   launch button\n\toverlaps the status rail on narrow screens; ${"it should wrap below the rail instead of covering it ".repeat(4)}`;

/** chrome-threads.db's tables as its store last made them, before devhq.db's tasks took its threads. */
const LEGACY_SCHEMA = `
  CREATE TABLE threads (
    id TEXT PRIMARY KEY, page_url TEXT NOT NULL, page_key TEXT NOT NULL, page_title TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL CHECK (kind IN ('element', 'region', 'note')), selector TEXT, target_text TEXT, anchor_json TEXT NOT NULL,
    session_id TEXT, ticket_slug TEXT, status TEXT NOT NULL CHECK (status IN ('open', 'acknowledged', 'done', 'resolved')),
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, resolved_at INTEGER,
    delivery_state TEXT NOT NULL DEFAULT 'sent', queued_prompt TEXT, queued_brief_paths TEXT
  );
  CREATE TABLE thread_messages (
    id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    author TEXT NOT NULL CHECK (author IN ('user', 'agent')), body TEXT NOT NULL, author_label TEXT,
    created_at INTEGER NOT NULL, attachments_json TEXT
  );
`;

/** A pin's anchor as the store saved it for the deck's launch button, scrolled 120px down. */
const pinAnchor = (pinKind: "element" | "region"): AnnotationThreadAnchor => ({
  selector: pinKind === "element" ? "header.deck > button.cta" : null,
  tag: "button",
  textSnippet: "Launch agent",
  pinKind,
  docX: 100,
  docY: 320,
  rect: { x: 100, y: 200, width: 120, height: 32 },
  viewport: { width: 1440, height: 900, dpr: 2, scrollX: 0, scrollY: 120 },
  reactComponents: ["DeckHeader", "LaunchButton"],
});

const T0 = 1_700_000_000_000;

/** A thread on the deck, as chrome-threads.db holds one, with its messages' bodies, authors and screenshots. */
function deckThread(
  n: number,
  over: Partial<Omit<AnnotationThread, "messages">> & { messages: Omit<AnnotationThreadMessage, "id" | "threadId">[] },
): AnnotationThread {
  const id = `th-a0000${n}`;
  return {
    id,
    pageUrl: "http://localhost:8558/deck/?filter=open#top",
    pageKey: "http://localhost:8558/deck",
    pageTitle: "Deck — devhq",
    kind: "element",
    selector: "header.deck > button.cta",
    targetText: "Launch agent",
    anchor: pinAnchor("element"),
    sessionId: null,
    ticketSlug: "acme-1",
    status: "open",
    createdAt: T0 + n * 1_000,
    updatedAt: T0 + n * 1_000,
    resolvedAt: null,
    ...over,
    messages: over.messages.map((m, i) => ({ id: `msg-a00${n}000${i}`, threadId: id, ...m })),
  };
}

/** What the queued thread waits to send. */
const QUEUED: QueuedDelivery = { prompt: "Rename the button", briefPaths: ["/tmp/chrome-feedback/cap-4/brief.md"] };

/**
 * The threads of buildLegacyThreads' file: one in each of the four
 * statuses, a note, screenshots on a first message and on a reply, a queued
 * one (QUEUED), on two tickets and on none.
 */
const LEGACY_THREADS: readonly AnnotationThread[] = [
  deckThread(1, { sessionId: "sess-1", messages: [{ author: "user", body: "Tighten badge padding", authorLabel: null, createdAt: T0 + 1_000 }] }),
  deckThread(2, {
    kind: "region",
    selector: null,
    anchor: pinAnchor("region"),
    status: "acknowledged",
    updatedAt: T0 + 3_000,
    messages: [
      { author: "user", body: LONG_NOTE.trim(), authorLabel: null, createdAt: T0 + 2_000 },
      { author: "agent", body: "On it", authorLabel: "claude", createdAt: T0 + 3_000, attachments: [{ kind: "crop", relPath: "cap-2/pin-1.png" }] },
    ],
  }),
  deckThread(3, {
    pageUrl: "http://localhost:8558/t/acme-2",
    pageKey: "http://localhost:8558/t/acme-2",
    pageTitle: "acme-2",
    kind: "note",
    selector: null,
    targetText: null,
    anchor: defaultAnchor(),
    ticketSlug: "acme-2",
    status: "done",
    updatedAt: T0 + 5_000,
    messages: [{ author: "user", body: "Make the header sticky", authorLabel: "via terminal", createdAt: T0 + 3_000 }],
  }),
  deckThread(4, {
    status: "resolved",
    updatedAt: T0 + 6_000,
    resolvedAt: T0 + 6_000,
    messages: [
      {
        author: "user",
        body: "Wrong colour",
        authorLabel: null,
        createdAt: T0 + 4_000,
        attachments: [
          { kind: "crop", relPath: "cap-3/pin-1.png" },
          { kind: "viewport", relPath: "cap-3/viewport.png" },
        ],
      },
    ],
  }),
  deckThread(5, {
    kind: "region",
    selector: null,
    anchor: pinAnchor("region"),
    ticketSlug: null,
    updatedAt: T0 + 8_000,
    deliveryState: "queued",
    messages: [{ author: "user", body: "Rename this", authorLabel: null, createdAt: T0 + 7_000 }],
  }),
];

/** Write LEGACY_THREADS into a new chrome-threads.db at `path`, and return them. */
function buildLegacyThreads(path: string): readonly AnnotationThread[] {
  const db = new Database(path, { create: true });
  try {
    db.exec(LEGACY_SCHEMA);
    for (const t of LEGACY_THREADS) {
      const queued = t.deliveryState === "queued";
      db.run(
        `INSERT INTO threads (id, page_url, page_key, page_title, kind, selector, target_text, anchor_json, session_id, ticket_slug,
           status, created_at, updated_at, resolved_at, delivery_state, queued_prompt, queued_brief_paths)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          t.id, t.pageUrl, t.pageKey, t.pageTitle, t.kind, t.selector, t.targetText, JSON.stringify(t.anchor), t.sessionId, t.ticketSlug,
          t.status, t.createdAt, t.updatedAt, t.resolvedAt, queued ? "queued" : "sent",
          queued ? QUEUED.prompt : null, queued ? JSON.stringify(QUEUED.briefPaths) : null,
        ],
      );
      for (const m of t.messages) {
        db.run("INSERT INTO thread_messages VALUES (?, ?, ?, ?, ?, ?, ?)", [
          m.id, t.id, m.author, m.body, m.authorLabel, m.createdAt, m.attachments ? JSON.stringify(m.attachments) : null,
        ]);
      }
    }
  } finally {
    db.close();
  }
  return LEGACY_THREADS;
}

/** The thread columns an import keeps as they are (all but status, which it maps). */
const KEPT_THREAD_COLUMNS = [
  "id", "ticket_slug", "kind", "page_url", "page_key", "page_title", "selector", "target_text", "anchor_json",
  "session_id", "created_at", "updated_at", "resolved_at", "delivery_state", "queued_prompt", "queued_brief_paths",
];

const pick = (row: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.map((k) => [k, row[k]]));

/** chrome-threads.db's rows, read raw. */
function legacyRows(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    return {
      threads: db.query("SELECT * FROM threads ORDER BY id").all() as Record<string, unknown>[],
      messages: db
        .query("SELECT id, thread_id AS task_id, author, body, author_label, created_at, attachments_json FROM thread_messages ORDER BY id")
        .all(),
    };
  } finally {
    db.close();
  }
}

describe("importChromeThreadsFromDb", () => {
  let legacyDir: string;
  let legacyPath: string;

  beforeEach(() => {
    setDbPath(join(tmpDir(), "devhq.db"));
    legacyDir = tmpDir();
    legacyPath = join(legacyDir, "chrome-threads.db");
  });

  const tasksTable = () => getDb().query("SELECT * FROM tasks ORDER BY id").all() as Record<string, unknown>[];
  const messagesTable = () =>
    getDb().query("SELECT id, task_id, author, body, author_label, created_at, attachments_json FROM task_messages ORDER BY id").all();

  test("copies every thread and message, keeping every id, column and timestamp, statuses mapped", () => {
    const threads = buildLegacyThreads(legacyPath);
    const legacy = legacyRows(legacyPath);
    const before = filesIn(legacyDir);

    const r = importChromeThreadsFromDb(legacyPath);

    expect(r).toEqual({ found: true, source: legacyPath, tasksImported: 5, tasksSkipped: 0, messagesImported: 6, messagesSkipped: 0 });
    expect(filesIn(legacyDir)).toEqual(before);
    const tasks = tasksTable();
    expect(tasks.map((t) => pick(t, KEPT_THREAD_COLUMNS))).toEqual(legacy.threads.map((t) => pick(t, KEPT_THREAD_COLUMNS)));
    expect(tasks.map((t) => t.status)).toEqual(legacy.threads.map((t) => threadStatusToTaskStatus(t.status as AnnotationThreadStatus)));
    expect(new Set(tasks.map((t) => t.status))).toEqual(new Set(["todo", "doing", "review", "done"]));
    expect(tasks.every((t) => t.source === "human" && t.blocked_reason === null)).toBe(true);
    expect(messagesTable()).toEqual(legacy.messages);

    // Read back through the Chrome store, each task is its thread: the same anchor, messages and screenshots, the status one for one.
    const store = new ChromeThreadStore();
    const byId = (a: AnnotationThread, b: AnnotationThread) => a.id.localeCompare(b.id);
    expect(store.listThreads({ status: "all" }).sort(byId)).toEqual([...threads].sort(byId));
    const queuedId = threads.find((t) => t.deliveryState === "queued")!.id;
    expect(store.getQueuedDelivery(queuedId)).toEqual(QUEUED);
    expect(getTask(queuedId)).toMatchObject({ queuedPrompt: QUEUED.prompt, queuedBriefPaths: QUEUED.briefPaths, ticketSlug: null });
  });

  test("titles: the first message on one line, at most 140 characters", () => {
    const threads = buildLegacyThreads(legacyPath);
    importChromeThreadsFromDb(legacyPath);
    const title = (note: string) => getTask(threads.find((t) => t.messages[0]!.body === note)!.id)!.title;
    expect(title("Tighten badge padding")).toBe("Tighten badge padding");
    const long = title(LONG_NOTE.trim());
    expect(long).toHaveLength(140);
    expect(long.startsWith("The launch button overlaps the status rail")).toBe(true);
    expect(long.endsWith("…")).toBe(true);
    expect(long).not.toMatch(/\s{2}|\n|\t/);
  });

  test("positions follow each ticket's tasks, oldest thread first", () => {
    createTask({ ticketSlug: "acme-1", title: "already here", validateTicket: false }, { now: () => 1 });
    buildLegacyThreads(legacyPath);
    importChromeThreadsFromDb(legacyPath);
    const order = (slug: string | null) =>
      getDb()
        .query("SELECT position FROM tasks WHERE ticket_slug IS ? ORDER BY created_at")
        .all(slug)
        .map((r) => (r as { position: number }).position);
    expect(order("acme-1")).toEqual([0, 1, 2, 3]);
    expect(order("acme-2")).toEqual([0]);
    expect(order(null)).toEqual([0]);
  });

  test("running it again copies nothing; a message added since is all a later run copies", () => {
    const threads = buildLegacyThreads(legacyPath);
    importChromeThreadsFromDb(legacyPath);
    const [tasks, messages] = [tasksTable(), messagesTable()];

    expect(importChromeThreadsFromDb(legacyPath)).toMatchObject({ tasksImported: 0, tasksSkipped: 5, messagesImported: 0, messagesSkipped: 6 });
    expect(tasksTable()).toEqual(tasks);
    expect(messagesTable()).toEqual(messages);

    const legacy = new Database(legacyPath);
    legacy.run("INSERT INTO thread_messages VALUES ('msg-b0000001', ?, 'user', 'One more thing', NULL, 1800000000000, NULL)", [threads[0]!.id]);
    legacy.close();
    expect(importChromeThreadsFromDb(legacyPath)).toMatchObject({ tasksImported: 0, tasksSkipped: 5, messagesImported: 1, messagesSkipped: 6 });
    expect(getTask(threads[0]!.id)!.messages.at(-1)).toMatchObject({ body: "One more thing", createdAt: 1_800_000_000_000 });
  });

  test("an older file, before tickets, screenshots and queueing: v1's answered is doing, and titles fall back", () => {
    const db = new Database(legacyPath);
    db.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY, page_url TEXT NOT NULL, page_key TEXT NOT NULL, page_title TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL CHECK (kind IN ('element', 'region')), selector TEXT, target_text TEXT, anchor_json TEXT NOT NULL,
        session_id TEXT, status TEXT NOT NULL CHECK (status IN ('open', 'answered', 'resolved')),
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, resolved_at INTEGER
      );
      CREATE TABLE thread_messages (
        id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        author TEXT NOT NULL CHECK (author IN ('user', 'agent')), body TEXT NOT NULL, author_label TEXT, created_at INTEGER NOT NULL
      );
      INSERT INTO threads VALUES ('th-aaaaaa', 'http://x/a', 'x/a', 'Page A', 'element', 'button', 'Save', '{"docX":1}', NULL, 'answered', 1, 3, NULL);
      INSERT INTO threads VALUES ('th-bbbbbb', 'http://x/b', 'x/b', 'Page B', 'region', NULL, NULL, '{}', 's1', 'open', 2, 2, NULL);
      INSERT INTO threads VALUES ('th-cccccc', 'http://x/c', 'x/c', '', 'region', NULL, NULL, '{}', NULL, 'resolved', 4, 5, 5);
      INSERT INTO thread_messages VALUES ('msg-1', 'th-aaaaaa', 'user', '   ', NULL, 1);
      INSERT INTO thread_messages VALUES ('msg-2', 'th-aaaaaa', 'agent', 'Done', 'claude', 3);
    `);
    db.close();

    expect(importChromeThreadsFromDb(legacyPath)).toMatchObject({ tasksImported: 3, messagesImported: 2 });
    expect(getDb().query("SELECT id, title, status, ticket_slug, delivery_state, queued_prompt, queued_brief_paths, resolved_at FROM tasks ORDER BY id").all()).toEqual([
      { id: "th-aaaaaa", title: "Save", status: "doing", ticket_slug: null, delivery_state: "sent", queued_prompt: null, queued_brief_paths: null, resolved_at: null },
      { id: "th-bbbbbb", title: "Page B", status: "todo", ticket_slug: null, delivery_state: "sent", queued_prompt: null, queued_brief_paths: null, resolved_at: null },
      { id: "th-cccccc", title: "th-cccccc", status: "done", ticket_slug: null, delivery_state: "sent", queued_prompt: null, queued_brief_paths: null, resolved_at: 5 },
    ]);
    expect(getDb().query("SELECT id, task_id, attachments_json FROM task_messages ORDER BY id").all()).toEqual([
      { id: "msg-1", task_id: "th-aaaaaa", attachments_json: null },
      { id: "msg-2", task_id: "th-aaaaaa", attachments_json: null },
    ]);
    expect(importChromeThreadsFromDb(legacyPath)).toMatchObject({ tasksImported: 0, tasksSkipped: 3, messagesImported: 0, messagesSkipped: 2 });
  });

  test("no file: found false, and devhq.db isn't even opened", () => {
    const ledger = join(tmpDir(), "never.db");
    setDbPath(ledger);
    expect(importChromeThreadsFromDb(legacyPath)).toEqual({
      found: false, source: legacyPath, tasksImported: 0, tasksSkipped: 0, messagesImported: 0, messagesSkipped: 0,
    });
    expect(existsSync(ledger)).toBe(false);
  });

  test("a file without the tables imports nothing", () => {
    new Database(legacyPath).close();
    expect(importChromeThreadsFromDb(legacyPath)).toMatchObject({ found: true, tasksImported: 0, messagesImported: 0 });
  });

  test("a message whose thread is gone stops the import before it writes anything", () => {
    buildLegacyThreads(legacyPath);
    const db = new Database(legacyPath);
    db.exec("PRAGMA foreign_keys = OFF");
    db.run("INSERT INTO thread_messages (id, thread_id, author, body, created_at) VALUES ('msg-orphan', 'th-gone', 'user', 'lost', 1)");
    db.close();
    const err = thrownBy(() => importChromeThreadsFromDb(legacyPath));
    expect(err.code).toBe("IMPORT_ORPHAN_MESSAGES");
    expect(err.message).toContain("msg-orphan");
    expect(count(getDb(), "tasks")).toBe(0);
  });

  test("a row the tasks table refuses fails the whole import, never dropped quietly", () => {
    buildLegacyThreads(legacyPath);
    const db = new Database(legacyPath);
    // The newest thread, so the ones before it were written first and must be rolled back.
    db.run("UPDATE threads SET delivery_state = 'later' WHERE id = (SELECT id FROM threads ORDER BY created_at DESC LIMIT 1)");
    db.close();
    expect(() => importChromeThreadsFromDb(legacyPath)).toThrow(/CHECK constraint failed/);
    expect(count(getDb(), "tasks")).toBe(0);
    expect(count(getDb(), "task_messages")).toBe(0);
  });
});

// ── devhq db import-chrome-threads ──────────────────────────────────────────

describe("devhq db import-chrome-threads (CLI)", () => {
  function home() {
    const e = setupE2E();
    const devhqDir = join(e.home, ".devhq");
    mkdirSync(devhqDir, { recursive: true });
    return { e, devhqDir };
  }

  const jsonLine = (r: { stdout: string }) => {
    const lines = r.stdout.split("\n").filter((l) => l !== "");
    expect(lines).toHaveLength(1);
    return JSON.parse(lines[0]!);
  };

  test("imports ~/.devhq/chrome-threads.db into devhq.db, and a second run copies nothing", () => {
    const { e, devhqDir } = home();
    buildLegacyThreads(join(devhqDir, "chrome-threads.db"));

    const first = e.run(["db", "import-chrome-threads", "--json"]);
    expect(first.status).toBe(0);
    expect(jsonLine(first)).toEqual({
      ok: true, found: true, source: join(devhqDir, "chrome-threads.db"), tasksImported: 5, tasksSkipped: 0, messagesImported: 6, messagesSkipped: 0,
    });
    expect(first.stderr).toContain("Imported 5 threads as tasks and 6 messages");

    const again = e.run(["db", "import-chrome-threads"]);
    expect(again.status).toBe(0);
    expect(again.stdout).toContain("Imported 0 threads as tasks and 0 messages");
    expect(again.stdout).toContain("(5 threads and 6 messages were already there)");

    const db = new Database(join(devhqDir, "devhq.db"), { readonly: true });
    try {
      expect([count(db, "tasks"), count(db, "task_messages")]).toEqual([5, 6]);
    } finally {
      db.close();
    }
  });

  test("--from reads the file named; one that isn't there is DB_NOT_FOUND; no default file is nothing to do", () => {
    const { e, devhqDir } = home();
    const elsewhere = join(tmpDir(), "copy.db");
    buildLegacyThreads(elsewhere);
    expect(jsonLine(e.run(["db", "import-chrome-threads", "--from", elsewhere, "--json"]))).toMatchObject({ ok: true, found: true, tasksImported: 5 });

    const missing = e.run(["db", "import-chrome-threads", "--from", join(tmpDir(), "nope.db"), "--json"]);
    expect(missing.status).not.toBe(0);
    expect(jsonLine(missing)).toMatchObject({ ok: false, error: { code: "DB_NOT_FOUND" } });

    const none = e.run(["db", "import-chrome-threads"]);
    expect(none.status).toBe(0);
    expect(none.stdout).toContain(`No ${join(devhqDir, "chrome-threads.db")}: nothing to import.`);
  });

  test("on a ledger at 0020 it refuses, naming 0021, and writes nothing", () => {
    const { e, devhqDir } = home();
    const ledger = join(devhqDir, "devhq.db");
    applyMigrations(ledger, 20);
    buildLegacyThreads(join(devhqDir, "chrome-threads.db"));

    const r = e.run(["db", "import-chrome-threads", "--json"]);
    expect(r.status).not.toBe(0);
    const out = jsonLine(r);
    expect(out).toMatchObject({ ok: false, error: { code: "DB_NEEDS_MIGRATION" } });
    expect(out.error.message).toContain("0021_create_tasks.sql");
    const db = new Database(ledger, { readonly: true });
    try {
      expect(appliedVersionsOf(db).at(-1)).toBe(20);
      expect(db.query("SELECT 1 FROM sqlite_master WHERE name = 'tasks'").get()).toBeNull();
    } finally {
      db.close();
    }
  });
});
