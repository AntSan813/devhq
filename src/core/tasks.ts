/**
 * Tasks: units of work under a ticket, in devhq.db (migration 0021). A
 * Chrome annotation is a task (source `human`, kind element, region or
 * note), and so is a step of a workspace agent's own plan (source `agent`,
 * kind `task`), so both live in one table with one conversation each
 * (docs/VISION.md §2). The statuses map one for one onto a Chrome thread's.
 *
 * Every function takes `{ db, now }`: the connection (getDb()'s by default)
 * and the clock (Date.now), so tests and the importer can pass their own.
 */
import { Database } from "bun:sqlite";
import { randomBytes } from "crypto";
import { existsSync } from "fs";
import { join, resolve } from "path";
import { DevhqError } from "../ui";
import { attachmentsJson, clampSnippet, parseAnchor, parseAttachments, parseBriefPaths } from "./annotation-fields";
import {
  normalizeThreadStatus,
  type AnnotationThreadAnchor,
  type AnnotationThreadAttachment,
  type AnnotationThreadAuthor,
  type AnnotationThreadKind,
  type AnnotationThreadStatus,
} from "./chrome-protocol";
import { getDb, readUntouched } from "./db";
import { devhqDir } from "./paths";

// ── Types ───────────────────────────────────────────────────────────────────

export const TASK_SOURCES = ["human", "agent"] as const;
export type TaskSource = (typeof TASK_SOURCES)[number];
/** `task` for a plain task; a Chrome annotation keeps its kind. */
export type TaskKind = "task" | "element" | "region" | "note";
export const TASK_STATUSES = ["todo", "doing", "review", "done"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export type TaskMessageAuthor = AnnotationThreadAuthor;
export type TaskDeliveryState = "sent" | "queued";

export interface TaskMessage {
  id: string;
  taskId: string;
  author: TaskMessageAuthor;
  body: string;
  authorLabel: string | null;
  createdAt: number;
  /** Screenshots saved with this message (crop first, then viewport); absent when none. */
  attachments?: AnnotationThreadAttachment[];
}

export interface Task {
  id: string;
  ticketSlug: string | null;
  title: string;
  source: TaskSource;
  kind: TaskKind;
  status: TaskStatus;
  /** Why it is blocked; null when it isn't. */
  blockedReason: string | null;
  /** Its place among its ticket's tasks. */
  position: number;
  sessionId: string | null;
  pageUrl: string | null;
  pageKey: string | null;
  pageTitle: string;
  selector: string | null;
  targetText: string | null;
  /** Where its pin sits on the page; null for a task with no page. */
  anchor: AnnotationThreadAnchor | null;
  /** "queued" while what it says waits for its session to stop waiting on a prompt (#48). */
  deliveryState: TaskDeliveryState;
  queuedPrompt: string | null;
  queuedBriefPaths: string[];
  createdAt: number;
  updatedAt: number;
  resolvedAt: number | null;
  /** Oldest first. */
  messages: TaskMessage[];
}

export interface TaskStoreOptions {
  /** Default getDb(). */
  db?: Database;
  /** Default Date.now. */
  now?: () => number;
}

// ── Status bijection ────────────────────────────────────────────────────────

const THREAD_STATUS_OF_TASK: Readonly<Record<TaskStatus, AnnotationThreadStatus>> = {
  todo: "open",
  doing: "acknowledged",
  review: "done",
  done: "resolved",
};

const TASK_STATUS_OF_THREAD = Object.fromEntries(
  Object.entries(THREAD_STATUS_OF_TASK).map(([task, thread]) => [thread, task]),
) as Readonly<Record<AnnotationThreadStatus, TaskStatus>>;

/** A task's status as a Chrome thread says it: todo→open, doing→acknowledged, review→done, done→resolved. */
export function taskStatusToThreadStatus(status: TaskStatus): AnnotationThreadStatus {
  return THREAD_STATUS_OF_TASK[status];
}

/** The inverse of taskStatusToThreadStatus. */
export function threadStatusToTaskStatus(status: AnnotationThreadStatus): TaskStatus {
  return TASK_STATUS_OF_THREAD[status];
}

// ── Rows ────────────────────────────────────────────────────────────────────

/** A `tasks` row as SQLite returns it. */
export interface TaskRow {
  id: string;
  ticket_slug: string | null;
  title: string;
  source: TaskSource;
  kind: TaskKind;
  status: TaskStatus;
  blocked_reason: string | null;
  position: number;
  session_id: string | null;
  page_url: string | null;
  page_key: string | null;
  page_title: string;
  selector: string | null;
  target_text: string | null;
  anchor_json: string | null;
  delivery_state: TaskDeliveryState;
  queued_prompt: string | null;
  queued_brief_paths: string | null;
  created_at: number;
  updated_at: number;
  resolved_at: number | null;
}

interface TaskMessageRow {
  id: string;
  task_id: string;
  author: TaskMessageAuthor;
  body: string;
  author_label: string | null;
  created_at: number;
  attachments_json: string | null;
}

function toMessage(row: TaskMessageRow): TaskMessage {
  const attachments = parseAttachments(row.attachments_json);
  return {
    id: row.id,
    taskId: row.task_id,
    author: row.author,
    body: row.body,
    authorLabel: row.author_label,
    createdAt: row.created_at,
    ...(attachments.length > 0 ? { attachments } : {}),
  };
}

function toTask(row: TaskRow, messages: TaskMessage[]): Task {
  return {
    id: row.id,
    ticketSlug: row.ticket_slug,
    title: row.title,
    source: row.source,
    kind: row.kind,
    status: row.status,
    blockedReason: row.blocked_reason,
    position: row.position,
    sessionId: row.session_id,
    pageUrl: row.page_url,
    pageKey: row.page_key,
    pageTitle: row.page_title,
    selector: row.selector,
    targetText: row.target_text,
    anchor: row.anchor_json === null ? null : parseAnchor(row.anchor_json),
    deliveryState: row.delivery_state,
    queuedPrompt: row.queued_prompt,
    queuedBriefPaths: parseBriefPaths(row.queued_brief_paths),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    resolvedAt: row.resolved_at,
    messages,
  };
}

/** Each row as a Task, with its messages oldest first (one query for them all). */
export function hydrateTasks(db: Database, rows: TaskRow[]): Task[] {
  if (rows.length === 0) return [];
  const messageRows = db
    .query(
      `SELECT * FROM task_messages WHERE task_id IN (${rows.map(() => "?").join(", ")})
        ORDER BY created_at ASC, rowid ASC`,
    )
    .all(...rows.map((r) => r.id)) as TaskMessageRow[];
  const byTask = new Map<string, TaskMessage[]>();
  for (const m of messageRows) {
    const list = byTask.get(m.task_id);
    if (list) list.push(toMessage(m));
    else byTask.set(m.task_id, [toMessage(m)]);
  }
  return rows.map((row) => toTask(row, byTask.get(row.id) ?? []));
}

function storeOf(opts: TaskStoreOptions): { db: Database; now: () => number } {
  return { db: opts.db ?? getDb(), now: opts.now ?? Date.now };
}

/**
 * An id `<prefix>-<hex>` no row of `table` has. Tasks and their messages get
 * prefixes of their own (`tsk`, `tmsg`), never chrome-threads.db's `th` and
 * `msg`, so an import can never take a new one for a row it already copied.
 */
function freshId(db: Database, table: "tasks" | "task_messages", prefix: string, bytes: number): string {
  for (let attempt = 0; attempt < 16; attempt++) {
    const id = `${prefix}-${randomBytes(bytes).toString("hex")}`;
    if (!db.query(`SELECT 1 FROM ${table} WHERE id = ?`).get(id)) return id;
  }
  return `${prefix}-${randomBytes(bytes + 2).toString("hex")}`;
}

/** An id for a new task: `tsk-` and 6 hex digits (10 in the rare case those are all taken). */
export function newTaskId(db: Database): string {
  return freshId(db, "tasks", "tsk", 3);
}

/** The next position among the tasks of one ticket (bound to `?`; NULL is the tasks on no ticket). */
export const NEXT_POSITION_SQL = "(SELECT COALESCE(MAX(position), -1) + 1 FROM tasks WHERE ticket_slug IS ?)";

/** A task title is at most this long. */
const TASK_TITLE_MAX = 140;

/** A task's title: the first of `candidates` not blank, on one line, at most TASK_TITLE_MAX characters; else `fallback`. */
export function taskTitle(candidates: readonly (string | null | undefined)[], fallback: string): string {
  return candidates.map((t) => clampSnippet(t ?? "", TASK_TITLE_MAX)).find((t) => t !== "") ?? fallback;
}

/** The refusal for an id no task has. */
export const taskNotFound = (rawId: string): DevhqError =>
  new DevhqError(`No task "${rawId.trim()}".`, "TASK_NOT_FOUND", { hint: "devhq task list shows each task's id (--all: every ticket's)." });

function requireTaskRow(db: Database, rawId: string): TaskRow {
  const row = db.query("SELECT * FROM tasks WHERE id = ?").get(rawId.trim()) as TaskRow | null;
  if (!row) throw taskNotFound(rawId);
  return row;
}

/** Add one message to task `taskId`'s conversation, under a new `tmsg-` id. Leaves the task row as it is. */
export function insertTaskMessage(
  db: Database,
  taskId: string,
  m: { author: TaskMessageAuthor; body: string; authorLabel?: string | null; attachments?: readonly AnnotationThreadAttachment[]; at: number },
): void {
  db.query(
    `INSERT INTO task_messages (id, task_id, author, body, author_label, created_at, attachments_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    freshId(db, "task_messages", "tmsg", 4),
    taskId,
    m.author,
    m.body,
    m.authorLabel?.trim() || null,
    m.at,
    attachmentsJson(m.attachments),
  );
}

/** The columns a status change may set; updated_at is always set too. */
type TaskChange = Partial<Pick<TaskRow, "status" | "blocked_reason" | "resolved_at" | "session_id">>;

/** Apply `change` to task `id` (and write `message` with it, in one transaction), then read it back. */
function changeTask(
  rawId: string,
  change: (row: TaskRow, at: number) => TaskChange,
  opts: TaskStoreOptions,
  message?: (row: TaskRow) => { author: TaskMessageAuthor; body: string; authorLabel?: string | null } | null,
): Task {
  const { db, now } = storeOf(opts);
  const at = now();
  const id = db.transaction(() => {
    const row = requireTaskRow(db, rawId);
    const set = { ...change(row, at), updated_at: at };
    const columns = Object.keys(set);
    db.query(`UPDATE tasks SET ${columns.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`).run(
      ...columns.map((c) => set[c as keyof typeof set] ?? null),
      row.id,
    );
    const m = message?.(row);
    if (m) insertTaskMessage(db, row.id, { ...m, at });
    return row.id;
  }).immediate();
  return getTask(id, { db })!;
}

// ── Reading ─────────────────────────────────────────────────────────────────

export function getTask(rawId: string, opts: TaskStoreOptions = {}): Task | null {
  const { db } = storeOf(opts);
  const row = db.query("SELECT * FROM tasks WHERE id = ?").get(rawId.trim()) as TaskRow | null;
  return row ? hydrateTasks(db, [row])[0]! : null;
}

export interface ListTasksOptions {
  ticketSlug?: string;
  source?: TaskSource;
  kind?: TaskKind;
  /** Only tasks in this status (`done` included when asked for). */
  status?: TaskStatus;
  /** Done tasks are left out unless this is true or `status` is `done`. */
  includeDone?: boolean;
  limit?: number;
}

/** Tasks, his first (a pin or a task he made), then the agent's plan; each by position, then age. */
export function listTasks(filter: ListTasksOptions = {}, opts: TaskStoreOptions = {}): Task[] {
  const { db } = storeOf(opts);
  const where: string[] = [];
  const params: (string | number)[] = [];
  const add = (clause: string, value: string) => {
    where.push(clause);
    params.push(value);
  };
  const ticketSlug = filter.ticketSlug?.trim();
  if (ticketSlug) add("ticket_slug = ?", ticketSlug);
  if (filter.source) add("source = ?", filter.source);
  if (filter.kind) add("kind = ?", filter.kind);
  if (filter.status) add("status = ?", filter.status);
  else if (!filter.includeDone) where.push("status <> 'done'");
  const limit = filter.limit !== undefined && Number.isFinite(filter.limit) ? Math.max(1, Math.floor(filter.limit)) : -1;
  const rows = db
    .query(
      `SELECT * FROM tasks${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""}
        ORDER BY CASE source WHEN 'human' THEN 0 ELSE 1 END, position ASC, created_at ASC, rowid ASC
        LIMIT ?`,
    )
    .all(...params, limit) as TaskRow[];
  return hydrateTasks(db, rows);
}

// ── Writing ─────────────────────────────────────────────────────────────────

export interface CreateTaskInput {
  ticketSlug?: string | null;
  title: string;
  /** Its first message, when given and not blank: his words for a human task, the agent's for an agent's. */
  body?: string | null;
  /** Default human. */
  source?: TaskSource;
  /** Default task. */
  kind?: TaskKind;
  sessionId?: string | null;
  /** Label on its first message. */
  authorLabel?: string | null;
  /** Default true: refuse a ticket slug no ticket has. */
  validateTicket?: boolean;
}

/** A new task in `todo`, last among its ticket's (position = the ticket's highest + 1, from 0). */
export function createTask(input: CreateTaskInput, opts: TaskStoreOptions = {}): Task {
  const { db, now } = storeOf(opts);
  const title = input.title.trim();
  if (!title) throw new DevhqError("A task needs a title.", "INVALID_TASK", { field: "title" });
  const ticketSlug = input.ticketSlug?.trim() || null;
  if (ticketSlug && input.validateTicket !== false && !db.query("SELECT 1 FROM tickets WHERE slug = ?").get(ticketSlug)) {
    throw new DevhqError(`No ticket with slug "${ticketSlug}".`, "TICKET_NOT_FOUND", {
      hint: "Run 'devhq ticket list' to see available slugs (use --all to span all projects).",
    });
  }
  const source = input.source ?? "human";
  const body = input.body?.trim() ?? "";
  const at = now();
  const id = db.transaction(() => {
    const id = newTaskId(db);
    db.query(
      `INSERT INTO tasks (id, ticket_slug, title, source, kind, status, position, session_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'todo', ${NEXT_POSITION_SQL}, ?, ?, ?)`,
    ).run(id, ticketSlug, title, source, input.kind ?? "task", ticketSlug, input.sessionId?.trim() || null, at, at);
    if (body) {
      insertTaskMessage(db, id, { author: source === "agent" ? "agent" : "user", body, authorLabel: input.authorLabel, at });
    }
    return id;
  }).immediate();
  return getTask(id, { db })!;
}

/** Start it: `doing`, unblocked and unresolved, on `sessionId` when one is given. */
export function startTask(id: string, input: { sessionId?: string | null } = {}, opts: TaskStoreOptions = {}): Task {
  const sessionId = input.sessionId?.trim();
  return changeTask(
    id,
    () => ({ status: "doing", blocked_reason: null, resolved_at: null, ...(sessionId ? { session_id: sessionId } : {}) }),
    opts,
  );
}

export interface CompleteTaskInput {
  /** Who finished it. */
  actor: TaskMessageAuthor;
  /** Said with it, as a message, when not blank. */
  note?: string | null;
  authorLabel?: string | null;
}

/**
 * Finish it. The agent finishing his annotation (a human task that isn't a
 * plain `task`) puts it in `review`, for him to check on the page; anything
 * else is `done`.
 */
export function completeTask(id: string, input: CompleteTaskInput, opts: TaskStoreOptions = {}): Task {
  const note = input.note?.trim() ?? "";
  return changeTask(
    id,
    (row, at) =>
      input.actor === "agent" && row.source === "human" && row.kind !== "task"
        ? { status: "review", resolved_at: null, blocked_reason: null }
        : { status: "done", resolved_at: at, blocked_reason: null },
    opts,
    () => (note ? { author: input.actor, body: note, authorLabel: input.authorLabel } : null),
  );
}

/** Close it: `done`, whatever it was. */
export function resolveTask(id: string, opts: TaskStoreOptions = {}): Task {
  return changeTask(id, (_row, at) => ({ status: "done", resolved_at: at, blocked_reason: null }), opts);
}

/** Back to `todo`, unblocked and unresolved. */
export function reopenTask(id: string, opts: TaskStoreOptions = {}): Task {
  return changeTask(id, () => ({ status: "todo", resolved_at: null, blocked_reason: null }), opts);
}

export function blockTask(id: string, reason: string, opts: TaskStoreOptions = {}): Task {
  const why = reason.trim();
  if (!why) throw new DevhqError("Say why the task is blocked.", "INVALID_TASK", { field: "reason" });
  return changeTask(id, () => ({ blocked_reason: why }), opts);
}

export function unblockTask(id: string, opts: TaskStoreOptions = {}): Task {
  return changeTask(id, () => ({ blocked_reason: null }), opts);
}

export interface AddTaskMessageInput {
  author: TaskMessageAuthor;
  body: string;
  authorLabel?: string | null;
  attachments?: readonly AnnotationThreadAttachment[];
}

/** Add a message to its conversation. Its status stays as it is. */
export function addTaskMessage(id: string, input: AddTaskMessageInput, opts: TaskStoreOptions = {}): Task {
  const body = input.body.trim();
  if (!body) throw new DevhqError("A task message cannot be empty.", "INVALID_TASK", { field: "body" });
  const { db, now } = storeOf(opts);
  const at = now();
  const taskId = db.transaction(() => {
    const row = requireTaskRow(db, id);
    insertTaskMessage(db, row.id, { ...input, body, at });
    db.query("UPDATE tasks SET updated_at = ? WHERE id = ?").run(at, row.id);
    return row.id;
  }).immediate();
  return getTask(taskId, { db })!;
}

/** Delete it and its messages. False when there was no such task. */
export function deleteTask(id: string, opts: TaskStoreOptions = {}): boolean {
  const { db } = storeOf(opts);
  return db.query("DELETE FROM tasks WHERE id = ?").run(id.trim()).changes > 0;
}

// ── Importing chrome-threads.db ─────────────────────────────────────────────

export interface ChromeThreadsImport {
  /** Whether there was a file to import. */
  found: boolean;
  source: string;
  tasksImported: number;
  /** Threads already in devhq.db (by id), from an earlier import. */
  tasksSkipped: number;
  messagesImported: number;
  messagesSkipped: number;
}

/** chrome-threads.db's columns, every one an import copies; the ones older files lack read as their default. */
interface LegacyThreadRow {
  id: string;
  page_url: string;
  page_key: string;
  page_title: string;
  kind: AnnotationThreadKind;
  selector: string | null;
  target_text: string | null;
  anchor_json: string;
  session_id: string | null;
  ticket_slug: string | null;
  status: string;
  created_at: number;
  updated_at: number;
  resolved_at: number | null;
  delivery_state: string;
  queued_prompt: string | null;
  queued_brief_paths: string | null;
}

interface LegacyMessageRow {
  id: string;
  thread_id: string;
  author: TaskMessageAuthor;
  body: string;
  author_label: string | null;
  created_at: number;
  attachments_json: string | null;
}

/** Columns chrome-threads.db gained after it was first made (its store added them when it opened a file), with what a file without one means. */
const LATER_THREAD_COLUMNS: Record<string, string> = {
  ticket_slug: "NULL",
  delivery_state: "'sent'",
  queued_prompt: "NULL",
  queued_brief_paths: "NULL",
};
const LATER_MESSAGE_COLUMNS: Record<string, string> = { attachments_json: "NULL" };

/** Where Chrome threads were kept before devhq.db's tasks: what `devhq db import-chrome-threads` reads by default. */
export function chromeThreadsDbPath(): string {
  return join(devhqDir(), "chrome-threads.db");
}

/** Every thread and message in a chrome-threads.db, oldest first; none from a file without the tables. */
function readLegacyThreads(db: Database): { threads: LegacyThreadRow[]; messages: LegacyMessageRow[] } {
  const select = (table: string, columns: string[], later: Record<string, string>) => {
    const has = new Set((db.query(`SELECT name FROM pragma_table_info('${table}')`).all() as { name: string }[]).map((c) => c.name));
    if (has.size === 0) return [];
    const list = [...columns, ...Object.keys(later)].map((c) => (has.has(c) ? c : `${later[c]} AS ${c}`));
    return db.query(`SELECT ${list.join(", ")} FROM ${table} ORDER BY created_at ASC, rowid ASC`).all();
  };
  return {
    threads: select(
      "threads",
      ["id", "page_url", "page_key", "page_title", "kind", "selector", "target_text", "anchor_json", "session_id", "status", "created_at", "updated_at", "resolved_at"],
      LATER_THREAD_COLUMNS,
    ) as LegacyThreadRow[],
    messages: select(
      "thread_messages",
      ["id", "thread_id", "author", "body", "author_label", "created_at"],
      LATER_MESSAGE_COLUMNS,
    ) as LegacyMessageRow[],
  };
}

/**
 * Copy every thread of the chrome-threads.db at `legacyPath` into devhq.db
 * as a task, and every message into task_messages, keeping each id, column
 * and timestamp: source `human`, its status by threadStatusToTaskStatus (a
 * v1 `answered` is `acknowledged`, so `doing`), and a title from its first
 * message. Positions follow each ticket's existing tasks, oldest first.
 *
 * The file is read without being changed (readUntouched), and everything is
 * written in one transaction. A row already there by id is skipped, so
 * running it again copies only what is new. A row that breaks a constraint
 * fails the whole import rather than being dropped: ON CONFLICT(id) DO
 * NOTHING skips only a matching id, where INSERT OR IGNORE would also skip
 * a row its CHECKs refuse.
 */
export function importChromeThreadsFromDb(legacyPath: string, targetDb?: Database): ChromeThreadsImport {
  const source = resolve(legacyPath);
  const counts = { tasksImported: 0, tasksSkipped: 0, messagesImported: 0, messagesSkipped: 0 };
  if (!existsSync(source)) return { found: false, source, ...counts };

  const { threads, messages } = readUntouched(source, readLegacyThreads);
  const threadIds = new Set(threads.map((t) => t.id));
  const orphans = messages.filter((m) => !threadIds.has(m.thread_id)).map((m) => m.id);
  if (orphans.length > 0) {
    throw new DevhqError(
      `${source} has ${orphans.length} message${orphans.length === 1 ? "" : "s"} whose thread is gone (${orphans.slice(0, 5).join(", ")}${orphans.length > 5 ? ", …" : ""}). Nothing was imported.`,
      "IMPORT_ORPHAN_MESSAGES",
    );
  }
  const firstBody = new Map<string, string>();
  for (const m of messages) if (!firstBody.has(m.thread_id)) firstBody.set(m.thread_id, m.body);

  const db = targetDb ?? getDb();
  const insertTask = db.query(
    `INSERT INTO tasks
       (id, ticket_slug, title, source, kind, status, blocked_reason, position, session_id, page_url, page_key, page_title,
        selector, target_text, anchor_json, delivery_state, queued_prompt, queued_brief_paths, created_at, updated_at, resolved_at)
     VALUES (?, ?, ?, 'human', ?, ?, NULL, ${NEXT_POSITION_SQL}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO NOTHING`,
  );
  const insertMessageRow = db.query(
    `INSERT INTO task_messages (id, task_id, author, body, author_label, created_at, attachments_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO NOTHING`,
  );
  db.transaction(() => {
    for (const t of threads) {
      const { changes } = insertTask.run(
        t.id,
        t.ticket_slug,
        taskTitle([firstBody.get(t.id), t.target_text, t.page_title], t.id),
        t.kind,
        threadStatusToTaskStatus(normalizeThreadStatus(t.status) ?? "open"),
        t.ticket_slug,
        t.session_id,
        t.page_url,
        t.page_key,
        t.page_title,
        t.selector,
        t.target_text,
        t.anchor_json,
        t.delivery_state,
        t.queued_prompt,
        t.queued_brief_paths,
        t.created_at,
        t.updated_at,
        t.resolved_at,
      );
      counts[changes > 0 ? "tasksImported" : "tasksSkipped"]++;
    }
    for (const m of messages) {
      const { changes } = insertMessageRow.run(m.id, m.thread_id, m.author, m.body, m.author_label, m.created_at, m.attachments_json);
      counts[changes > 0 ? "messagesImported" : "messagesSkipped"]++;
    }
  }).immediate();
  return { found: true, source, ...counts };
}
