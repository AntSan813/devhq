/**
 * Chrome Canvas's Google Docs-style annotation threads, kept as tasks in
 * devhq.db (migration 0021, core/tasks.ts): a thread is a task of kind
 * element, region or note, its messages the task's conversation, and its
 * status the task's by the bijection (open↔todo, acknowledged↔doing,
 * done↔review, resolved↔done). A plain task (kind `task`) is no thread:
 * every read and write here passes it by, so the Side Panel never shows one.
 *
 * Statuses in this file's SQL are task statuses, bound through the
 * bijection; the store's methods take and return thread statuses.
 */
import type { Database } from "bun:sqlite";
import { isAbsolute } from "path";
import { DevhqError } from "../ui";
import { attachmentsJson, clampSnippet, defaultAnchor, parseAttachments, parseBriefPaths } from "./annotation-fields";
import { feedbackRelPath } from "./chrome-feedback-paths";
import {
  normalizePageKey,
  normalizeThreadStatus,
  type AnnotationThread,
  type AnnotationThreadAnchor,
  type AnnotationThreadAttachment,
  type AnnotationThreadAuthor,
  type AnnotationThreadKind,
  type AnnotationThreadStatus,
  type FeedbackPin,
} from "./chrome-protocol";
import { getDb, openLedger, prepareLedger } from "./db";
import {
  getTask,
  hydrateTasks,
  insertTaskMessage,
  newTaskId,
  NEXT_POSITION_SQL,
  taskStatusToThreadStatus,
  taskTitle,
  threadStatusToTaskStatus,
  type Task,
  type TaskRow,
  type TaskSource,
  type TaskStoreOptions,
} from "./tasks";

export { normalizePageKey };

const DEFAULT_LIST_LIMIT = 200;
const MAX_LIST_LIMIT = 1_000;
const MAX_TEXT_SNIPPET = 180;

export interface ChromeThreadStoreOptions {
  /** An isolated ledger file (a test's), opened and closed by the store. */
  dbPath?: string;
  /** A connection to use as it is; the store never closes it. */
  db?: Database;
  now?: () => number;
}

export interface CreateThreadOptions {
  sessionId?: string | null;
  ticketSlug?: string | null;
  batchMessage?: string | null;
  now?: number;
}

export interface CreateNoteThreadInput {
  body: string;
  pageUrl?: string | null;
  pageTitle?: string | null;
  ticketSlug?: string | null;
  sessionId?: string | null;
  author?: AnnotationThreadAuthor;
  authorLabel?: string | null;
  reply?: string | null;
  replyAuthorLabel?: string | null;
  status?: Exclude<AnnotationThreadStatus, "resolved">;
  now?: number;
}

export interface ListThreadsOptions {
  pageUrl?: string;
  ticketSlug?: string;
  status?: AnnotationThreadStatus | "answered" | "active" | "all";
  includeResolved?: boolean;
  limit?: number;
}

export interface AddReplyInput {
  author: AnnotationThreadAuthor;
  body: string;
  authorLabel?: string | null;
  /** Optional user terminal reply inserted atomically right before an agent reply (`created_at: ts`, agent at `ts + 1`). */
  userReply?: string | null;
  /** Author label for `userReply` (defaults to `"via terminal"`). */
  userAuthorLabel?: string | null;
  sessionId?: string | null;
  ticketSlug?: string | null;
  /** Target status after replying (`"acknowledged"` by default for agent replies, `"open"` for user replies, or `"done"`). */
  status?: Exclude<AnnotationThreadStatus, "resolved">;
  /** Screenshots captured with this reply (saved under `~/.devhq/tmp/chrome-feedback/`). */
  attachments?: readonly AnnotationThreadAttachment[];
  now?: number;
}

/** What a queued thread waits to send: the prompt it was filed with, and the briefs that prompt names. */
export interface QueuedDelivery {
  prompt: string;
  briefPaths: string[];
}

/** Between two prompts queued on one thread, so they go as one message, in order. */
const QUEUED_PROMPT_SEPARATOR = "\n\n---\n\n";

const ANNOTATION_KINDS: readonly AnnotationThreadKind[] = ["element", "region", "note"];

/** The thread kinds as an SQL list: a `tasks` row is a thread when `kind IN ${THREAD_KINDS}`. */
const THREAD_KINDS = `(${ANNOTATION_KINDS.map((k) => `'${k}'`).join(", ")})`;

/** A thread status as the task status stored for it. */
const stored = threadStatusToTaskStatus;
const RESOLVED = stored("resolved");

/**
 * SET clause putting a thread on ticket `?` (the same slug bound three
 * times): last among that ticket's tasks, or where it was when it is on that
 * ticket already. SQLite reads every right-hand side from the row as it was.
 */
const ON_TICKET_SQL = `position = CASE WHEN ticket_slug IS ? THEN position ELSE ${NEXT_POSITION_SQL} END, ticket_slug = ?`;

function cleanTicketSlug(raw: string | null | undefined): string | null {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  return trimmed || null;
}

function isThread(task: Task): task is Task & { kind: AnnotationThreadKind } {
  return (ANNOTATION_KINDS as readonly string[]).includes(task.kind);
}

/** A thread task as the Chrome protocol says it. */
function threadOf(task: Task & { kind: AnnotationThreadKind }): AnnotationThread {
  return {
    id: task.id,
    pageUrl: task.pageUrl ?? "",
    pageKey: task.pageKey ?? "",
    pageTitle: task.pageTitle,
    kind: task.kind,
    selector: task.selector,
    targetText: task.targetText,
    anchor: task.anchor ?? defaultAnchor(),
    sessionId: task.sessionId,
    ticketSlug: task.ticketSlug,
    status: taskStatusToThreadStatus(task.status),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    resolvedAt: task.resolvedAt,
    messages: task.messages.map(({ taskId, ...m }) => ({ ...m, threadId: taskId })),
    ...(task.deliveryState === "queued" ? { deliveryState: "queued" as const } : {}),
  };
}

/** A new thread's row, and its first messages, oldest first. */
interface NewThread {
  source: TaskSource;
  kind: AnnotationThreadKind;
  status: AnnotationThreadStatus;
  pageUrl: string;
  pageKey: string;
  pageTitle: string;
  selector: string | null;
  targetText: string | null;
  anchor: AnnotationThreadAnchor;
  sessionId: string | null;
  ticketSlug: string | null;
  createdAt: number;
  updatedAt: number;
  messages: { author: AnnotationThreadAuthor; body: string; authorLabel: string | null; at: number }[];
}

/**
 * Chrome threads in devhq.db. By default it reads and writes getDb()'s
 * connection, the one ledger every devhq process shares, asked for anew on
 * each call so a test's setDbPath reaches it; `dbPath` gives it a ledger
 * of its own instead, and `db` one its caller owns.
 */
export class ChromeThreadStore {
  /** Null for getDb()'s. */
  private readonly fixedDb: Database | null;
  private readonly ownsDb: boolean;
  private readonly now: () => number;
  private closed = false;

  constructor(opts: ChromeThreadStoreOptions = {}) {
    this.now = opts.now ?? Date.now;
    if (opts.db) {
      prepareLedger(opts.db);
      this.fixedDb = opts.db;
      this.ownsDb = false;
    } else if (opts.dbPath !== undefined) {
      this.fixedDb = openLedger(opts.dbPath);
      this.ownsDb = true;
    } else {
      this.fixedDb = null;
      this.ownsDb = false;
    }
  }

  private get db(): Database {
    return this.fixedDb ?? getDb();
  }

  /** What core/tasks.ts's functions take to read and write this store's ledger, on its clock. */
  taskOptions(): TaskStoreOptions {
    return { db: this.db, now: this.now };
  }

  /** Throws THREAD_NOT_FOUND unless `id` is a thread's. */
  private requireThread(id: string): void {
    if (!this.db.query(`SELECT 1 FROM tasks WHERE id = ? AND kind IN ${THREAD_KINDS}`).get(id)) {
      throw new DevhqError(`Annotation thread "${id}" not found.`, "THREAD_NOT_FOUND");
    }
  }

  private insertThread(t: NewThread): AnnotationThread {
    const db = this.db;
    const id = db.transaction(() => {
      const id = newTaskId(db);
      db.query(
        `INSERT INTO tasks
           (id, ticket_slug, title, source, kind, status, position, session_id, page_url, page_key, page_title,
            selector, target_text, anchor_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ${NEXT_POSITION_SQL}, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        t.ticketSlug,
        taskTitle([t.messages[0]?.body, t.targetText, t.pageTitle], id),
        t.source,
        t.kind,
        stored(t.status),
        t.ticketSlug,
        t.sessionId,
        t.pageUrl,
        t.pageKey,
        t.pageTitle,
        t.selector,
        t.targetText,
        JSON.stringify(t.anchor),
        t.createdAt,
        t.updatedAt,
      );
      for (const m of t.messages) insertTaskMessage(db, id, m);
      return id;
    }).immediate();
    return this.getThread(id)!;
  }

  createThreadFromPin(pin: FeedbackPin, opts: CreateThreadOptions = {}): AnnotationThread {
    const ts = opts.now ?? this.now();
    const kind: AnnotationThreadKind = pin.kind === "region" ? "region" : "element";
    const primary = pin.elements[0] ?? null;
    // Regions anchor by document coordinates rather than an arbitrary child selector.
    const selector = kind === "element" ? (primary?.selector?.trim() || null) : null;
    const rawTargetText = primary?.text?.trim() || primary?.ariaLabel?.trim() || "";
    const targetText = rawTargetText ? clampSnippet(rawTargetText, MAX_TEXT_SNIPPET) : null;

    const docX = Math.round(pin.regionRect.x + (pin.viewport.scrollX ?? 0));
    const docY = Math.round(pin.regionRect.y + (pin.viewport.scrollY ?? 0));
    const anchor: AnnotationThreadAnchor = {
      selector,
      tag: primary?.tag ?? null,
      textSnippet: targetText,
      pinKind: pin.kind,
      docX,
      docY,
      rect: { ...pin.regionRect },
      viewport: { ...pin.viewport },
      ...(primary?.reactComponents?.length ? { reactComponents: [...primary.reactComponents] } : {}),
    };

    const note = pin.note.trim();
    const batchFallback = opts.batchMessage?.trim() ?? "";
    const body =
      note ||
      batchFallback ||
      (selector
        ? `Pinned ${selector}`
        : `Pinned region (${Math.round(pin.regionRect.width)}×${Math.round(pin.regionRect.height)})`);

    const pageKey = normalizePageKey(pin.url);

    let ticketSlug = cleanTicketSlug(opts.ticketSlug);
    if (!ticketSlug && selector) {
      const sibling = this.db
        .query(
          `SELECT ticket_slug FROM tasks
            WHERE page_key = ? AND selector = ? AND status <> ? AND ticket_slug IS NOT NULL AND kind IN ${THREAD_KINDS}
            ORDER BY updated_at DESC, created_at DESC, rowid DESC
            LIMIT 1`,
        )
        .get(pageKey, selector, RESOLVED) as { ticket_slug: string } | null;
      ticketSlug = cleanTicketSlug(sibling?.ticket_slug);
    }

    return this.insertThread({
      source: "human",
      kind,
      status: "open",
      pageUrl: pin.url,
      pageKey,
      pageTitle: pin.title ?? "",
      selector,
      targetText,
      anchor,
      sessionId: opts.sessionId?.trim() || null,
      ticketSlug,
      createdAt: ts,
      updatedAt: ts,
      messages: [{ author: "user", body, authorLabel: null, at: ts }],
    });
  }

  /**
   * Create a non-pinned `note` thread (e.g. reported directly in chat/terminal),
   * optionally appending an immediate agent acknowledgement reply atomically
   * inside one transaction.
   */
  createThread(input: CreateNoteThreadInput): AnnotationThread {
    const body = input.body.trim();
    if (!body) {
      throw new DevhqError("Thread message cannot be empty.", "USAGE");
    }
    const author: AnnotationThreadAuthor = input.author === "agent" ? "agent" : "user";
    const authorLabel =
      input.authorLabel !== undefined
        ? input.authorLabel?.trim() || null
        : author === "user"
          ? "via terminal"
          : null;
    const reply = input.reply?.trim() || null;
    const status: Exclude<AnnotationThreadStatus, "resolved"> = input.status ?? (reply ? "acknowledged" : "open");
    if (status !== "open" && status !== "acknowledged" && status !== "done") {
      throw new DevhqError(`Invalid thread status "${String(status)}": expected open, acknowledged, or done.`, "USAGE");
    }

    const cleanUrl = input.pageUrl?.trim() ?? "";
    const ts = input.now ?? this.now();
    return this.insertThread({
      source: author === "agent" ? "agent" : "human",
      kind: "note",
      status,
      pageUrl: cleanUrl,
      pageKey: cleanUrl ? normalizePageKey(cleanUrl) : "",
      pageTitle: input.pageTitle?.trim() ?? "",
      selector: null,
      targetText: null,
      anchor: defaultAnchor(),
      sessionId: input.sessionId?.trim() || null,
      ticketSlug: cleanTicketSlug(input.ticketSlug),
      createdAt: ts,
      updatedAt: reply ? ts + 1 : ts,
      messages: [
        { author, body, authorLabel, at: ts },
        ...(reply ? [{ author: "agent" as const, body: reply, authorLabel: input.replyAuthorLabel?.trim() || null, at: ts + 1 }] : []),
      ],
    });
  }

  getThread(rawId: string): AnnotationThread | null {
    const task = getTask(rawId, { db: this.db });
    return task && isThread(task) ? threadOf(task) : null;
  }

  listThreads(opts: ListThreadsOptions = {}): AnnotationThread[] {
    const where: string[] = [`kind IN ${THREAD_KINDS}`];
    const params: (string | number)[] = [];

    if (opts.pageUrl && opts.pageUrl.trim()) {
      where.push("page_key = ?");
      params.push(normalizePageKey(opts.pageUrl));
    }

    if (opts.ticketSlug && opts.ticketSlug.trim()) {
      where.push("ticket_slug = ?");
      params.push(opts.ticketSlug.trim());
    }

    const normalizedStatus =
      typeof opts.status === "string" && opts.status !== "active" && opts.status !== "all"
        ? normalizeThreadStatus(opts.status)
        : null;
    if (normalizedStatus) {
      where.push("status = ?");
      params.push(stored(normalizedStatus));
    } else if (opts.status === "active" || (opts.status !== "all" && !opts.includeResolved)) {
      where.push("status <> ?");
      params.push(RESOLVED);
    }

    const limit =
      typeof opts.limit === "number" && Number.isFinite(opts.limit)
        ? Math.max(1, Math.min(MAX_LIST_LIMIT, Math.floor(opts.limit)))
        : DEFAULT_LIST_LIMIT;

    const db = this.db;
    const rows = db
      .query(`SELECT * FROM tasks WHERE ${where.join(" AND ")} ORDER BY updated_at DESC, created_at DESC, rowid DESC LIMIT ?`)
      .all(...params, limit) as TaskRow[];
    return hydrateTasks(db, rows).filter(isThread).map(threadOf);
  }

  addReply(rawId: string, input: AddReplyInput): AnnotationThread {
    const id = rawId.trim();
    const body = input.body.trim();
    if (!body) {
      throw new DevhqError("Reply message cannot be empty.", "USAGE");
    }
    const ts = input.now ?? this.now();
    const trimmedUserReply = input.author === "agent" ? (input.userReply?.trim() || null) : null;
    const msgTs = trimmedUserReply ? ts + 1 : ts;
    const nextStatus: AnnotationThreadStatus =
      input.author === "agent" ? (input.status ?? "acknowledged") : (input.status ?? "open");

    const db = this.db;
    db.transaction(() => {
      const existing = db.query(`SELECT session_id, ticket_slug FROM tasks WHERE id = ? AND kind IN ${THREAD_KINDS}`).get(id) as Pick<
        TaskRow,
        "session_id" | "ticket_slug"
      > | null;
      if (!existing) {
        throw new DevhqError(`Annotation thread "${id}" not found.`, "THREAD_NOT_FOUND");
      }
      const nextSessionId = input.sessionId?.trim() || existing.session_id;
      const nextTicketSlug = input.ticketSlug !== undefined ? cleanTicketSlug(input.ticketSlug) : existing.ticket_slug;
      if (trimmedUserReply) {
        insertTaskMessage(db, id, {
          author: "user",
          body: trimmedUserReply,
          authorLabel: input.userAuthorLabel?.trim() || "via terminal",
          at: ts,
        });
      }
      insertTaskMessage(db, id, { author: input.author, body, authorLabel: input.authorLabel, attachments: input.attachments, at: msgTs });
      db.query(
        `UPDATE tasks SET status = ?, updated_at = ?, resolved_at = NULL, session_id = ?, ${ON_TICKET_SQL} WHERE id = ?`,
      ).run(stored(nextStatus), msgTs, nextSessionId, nextTicketSlug, nextTicketSlug, nextTicketSlug, id);
    }).immediate();

    return this.getThread(id)!;
  }

  /** Record the screenshots saved for a thread's opening message (they are written after the thread exists). */
  attachToFirstMessage(rawId: string, attachments: readonly AnnotationThreadAttachment[]): AnnotationThread {
    const id = rawId.trim();
    const first = this.db
      .query(
        `SELECT m.id FROM task_messages m JOIN tasks t ON t.id = m.task_id
          WHERE m.task_id = ? AND t.kind IN ${THREAD_KINDS}
          ORDER BY m.created_at ASC, m.rowid ASC LIMIT 1`,
      )
      .get(id) as { id: string } | null;
    if (!first) {
      throw new DevhqError(`Annotation thread "${id}" not found.`, "THREAD_NOT_FOUND");
    }
    this.db.query("UPDATE task_messages SET attachments_json = ? WHERE id = ?").run(attachmentsJson(attachments), first.id);
    return this.getThread(id)!;
  }

  /** A message's `index`th attachment, looked up strictly by thread + message id (never by a client path). */
  getMessageAttachment(rawThreadId: string, rawMessageId: string, index: number): AnnotationThreadAttachment | null {
    if (!Number.isInteger(index) || index < 0) return null;
    const row = this.db
      .query(
        `SELECT m.attachments_json FROM task_messages m JOIN tasks t ON t.id = m.task_id
          WHERE m.id = ? AND m.task_id = ? AND t.kind IN ${THREAD_KINDS}`,
      )
      .get(rawMessageId.trim(), rawThreadId.trim()) as { attachments_json: string | null } | null;
    return row ? (parseAttachments(row.attachments_json)[index] ?? null) : null;
  }

  /**
   * Top-level capture directories the temp-dir pruner must keep: those still
   * shown by tasks not done (unresolved threads), and those holding a queued
   * thread's brief, which its prompt names and which must be there when it is
   * finally sent. Any task's screenshots count, not only a thread's: the
   * pruner deletes files, whoever shows them.
   */
  activeAttachmentDirs(): Set<string> {
    const rows = this.db
      .query(
        `SELECT m.attachments_json FROM task_messages m JOIN tasks t ON t.id = m.task_id
          WHERE t.status <> ? AND m.attachments_json IS NOT NULL`,
      )
      .all(RESOLVED) as { attachments_json: string }[];
    const queued = this.db
      .query("SELECT queued_brief_paths FROM tasks WHERE delivery_state = 'queued' AND queued_brief_paths IS NOT NULL")
      .all() as { queued_brief_paths: string }[];
    return new Set([
      ...rows.flatMap((r) => parseAttachments(r.attachments_json).map((a) => a.relPath.split("/", 1)[0])),
      ...queued.flatMap((q) =>
        parseBriefPaths(q.queued_brief_paths).flatMap((path) => {
          const rel = feedbackRelPath(path);
          // A brief outside the capture root is in no directory the pruner removes.
          return rel.startsWith("..") || isAbsolute(rel) ? [] : [rel.split("/", 1)[0]];
        }),
      ),
    ]);
  }

  /**
   * Mark a thread queued: saved while its session waited on a prompt, its
   * `prompt` to be sent by his explicit Send. A thread already queued keeps
   * what it held and adds this after it, so a reply made while it waited
   * goes in the same message; every thread queued with that same prompt (one
   * batch's pins) holds the joined one too, so the batch still goes once.
   */
  markThreadQueued(rawId: string, input: { prompt: string; briefPath: string | null; now?: number }): AnnotationThread {
    const id = rawId.trim();
    const row = this.db
      .query(`SELECT delivery_state, queued_prompt, queued_brief_paths FROM tasks WHERE id = ? AND kind IN ${THREAD_KINDS}`)
      .get(id) as Pick<TaskRow, "delivery_state" | "queued_prompt" | "queued_brief_paths"> | null;
    if (!row) throw new DevhqError(`Annotation thread "${id}" not found.`, "THREAD_NOT_FOUND");
    const ts = input.now ?? this.now();
    const held = row.delivery_state === "queued" ? row.queued_prompt : null;
    const briefs = JSON.stringify([...(held === null ? [] : parseBriefPaths(row.queued_brief_paths)), ...(input.briefPath ? [input.briefPath] : [])]);
    if (held !== null) {
      this.db
        .query(
          `UPDATE tasks SET queued_prompt = ?, queued_brief_paths = ?, updated_at = ?
            WHERE delivery_state = 'queued' AND queued_prompt = ? AND kind IN ${THREAD_KINDS}`,
        )
        .run(`${held}${QUEUED_PROMPT_SEPARATOR}${input.prompt}`, briefs, ts, held);
    } else {
      this.db
        .query("UPDATE tasks SET delivery_state = 'queued', queued_prompt = ?, queued_brief_paths = ?, updated_at = ? WHERE id = ?")
        .run(input.prompt, briefs, ts, id);
    }
    return this.getThread(id)!;
  }

  /** What a queued thread waits to send, or null when it isn't queued. */
  getQueuedDelivery(rawId: string): QueuedDelivery | null {
    const row = this.db
      .query(
        `SELECT queued_prompt, queued_brief_paths FROM tasks
          WHERE id = ? AND delivery_state = 'queued' AND queued_prompt IS NOT NULL AND kind IN ${THREAD_KINDS}`,
      )
      .get(rawId.trim()) as Pick<TaskRow, "queued_prompt" | "queued_brief_paths"> | null;
    return row ? { prompt: row.queued_prompt!, briefPaths: parseBriefPaths(row.queued_brief_paths) } : null;
  }

  /**
   * `prompt` was sent: every thread queued with it (one batch's pins, sent as
   * one message) is sent now, and returned by id. A thread whose queue grew
   * while it was being sent (a reply joined it) keeps only what came after.
   */
  markPromptDelivered(prompt: string, now?: number): string[] {
    const ts = now ?? this.now();
    const db = this.db;
    const grownFrom = `${prompt}${QUEUED_PROMPT_SEPARATOR}`;
    return db.transaction(() => {
      const rows = db
        .query(`SELECT id, queued_prompt FROM tasks WHERE delivery_state = 'queued' AND queued_prompt IS NOT NULL AND kind IN ${THREAD_KINDS}`)
        .all() as Pick<TaskRow, "id" | "queued_prompt">[];
      return rows.flatMap((r) => {
        if (r.queued_prompt === prompt) {
          db.query("UPDATE tasks SET delivery_state = 'sent', queued_prompt = NULL, queued_brief_paths = NULL, updated_at = ? WHERE id = ?").run(ts, r.id);
          return [r.id];
        }
        if (r.queued_prompt!.startsWith(grownFrom)) {
          db.query("UPDATE tasks SET queued_prompt = ?, updated_at = ? WHERE id = ?").run(r.queued_prompt!.slice(grownFrom.length), ts, r.id);
        }
        return [];
      });
    }).immediate();
  }

  linkThreadToTicket(rawId: string, ticketSlug: string | null, now?: number): AnnotationThread {
    const id = rawId.trim();
    this.requireThread(id);
    const cleaned = cleanTicketSlug(ticketSlug);
    this.db.query(`UPDATE tasks SET ${ON_TICKET_SQL}, updated_at = ? WHERE id = ?`).run(cleaned, cleaned, cleaned, now ?? this.now(), id);
    return this.getThread(id)!;
  }

  markThreadDone(rawId: string, now?: number): AnnotationThread {
    const id = rawId.trim();
    this.requireThread(id);
    this.db
      .query("UPDATE tasks SET status = ?, resolved_at = NULL, blocked_reason = NULL, updated_at = ? WHERE id = ?")
      .run(stored("done"), now ?? this.now(), id);
    return this.getThread(id)!;
  }

  /**
   * Promote every non-resolved (`open` / `acknowledged`) thread linked to
   * `rawTicketSlug` to `done` ("Ready" for user verification). Leaves already-`done`
   * and `resolved` threads untouched.
   */
  markTicketThreadsDone(rawTicketSlug: string, now?: number): AnnotationThread[] {
    const slug = cleanTicketSlug(rawTicketSlug);
    if (!slug) return [];
    const ts = now ?? this.now();
    const db = this.db;
    const promotable = `ticket_slug = ? AND status IN (?, ?) AND kind IN ${THREAD_KINDS}`;
    const from = [slug, stored("open"), stored("acknowledged")];
    const ids = db.transaction(() => {
      const rows = db.query(`SELECT id FROM tasks WHERE ${promotable}`).all(...from) as { id: string }[];
      db.query(`UPDATE tasks SET status = ?, resolved_at = NULL, blocked_reason = NULL, updated_at = ? WHERE ${promotable}`).run(
        stored("done"),
        ts,
        ...from,
      );
      return rows.map((r) => r.id);
    }).immediate();
    return ids.map((id) => this.getThread(id)).filter((t): t is AnnotationThread => t !== null);
  }

  resolveThread(rawId: string, now?: number): AnnotationThread {
    const id = rawId.trim();
    this.requireThread(id);
    const ts = now ?? this.now();
    this.db
      .query("UPDATE tasks SET status = ?, resolved_at = ?, blocked_reason = NULL, updated_at = ? WHERE id = ?")
      .run(RESOLVED, ts, ts, id);
    return this.getThread(id)!;
  }

  reopenThread(rawId: string, now?: number): AnnotationThread {
    const id = rawId.trim();
    this.requireThread(id);
    const latest = this.db
      .query("SELECT author FROM task_messages WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(id) as { author: AnnotationThreadAuthor } | null;
    const nextStatus: AnnotationThreadStatus = latest?.author === "agent" ? "acknowledged" : "open";
    this.db
      .query("UPDATE tasks SET status = ?, resolved_at = NULL, blocked_reason = NULL, updated_at = ? WHERE id = ?")
      .run(stored(nextStatus), now ?? this.now(), id);
    return this.getThread(id)!;
  }

  deleteThread(rawId: string): boolean {
    const id = rawId.trim();
    if (!id) return false;
    return this.db.query(`DELETE FROM tasks WHERE id = ? AND kind IN ${THREAD_KINDS}`).run(id).changes > 0;
  }

  /** Close the ledger it opened for `dbPath`; getDb()'s and a given `db` are never its to close. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.ownsDb) {
      try {
        this.fixedDb?.close();
      } catch {
        // Ignore already-closed race.
      }
    }
  }
}
