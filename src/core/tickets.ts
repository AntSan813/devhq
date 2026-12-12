import { getDb } from "./db";
import { loadUserConfig } from "./user-config";
import { recordStatusTransition } from "./telemetry";
import { FILED_BY_YOU } from "./filed-by";
import { ticketImagesForgetter } from "./ticket-images";
import { DevhqError } from "../ui";

// ── Types ────────────────────────────────────────────────────────────────────

export const TICKET_STATUSES = [
  "inbox",
  "refined",
  "in_progress",
  "blocked",
  "in_review",
  "done",
  "archived",
] as const;

export type TicketStatus = (typeof TICKET_STATUSES)[number];

/** The statuses in route order (ui-spec 2.8, V5): blocked after the stops it sits between, archived last. */
export const STATUS_ROUTE: readonly TicketStatus[] = ["inbox", "refined", "in_progress", "in_review", "blocked", "done", "archived"];

export interface Ticket {
  id: number;
  slug: string;
  project: string;
  title: string;
  /** Short overview/summary. Structured detail lives in the three fields below. */
  description: string;
  technical_details: string;
  requirements: string;
  story: string;
  /** Free-text identity (email/handle) of the owner. Nullable. */
  assignee: string | null;
  /** Presentation flag: an epic is still a ticket; its children are the tickets
   *  that depend on it (see core/dependencies.ts). */
  is_epic: boolean;
  /** Who filed it (migration 0017): "you", or an agent ("agent:<run id>"; ticket-filing.ts). */
  filed_by: string;
  /** Why an agent filed it, in its words; null for his. */
  filed_reason: string | null;
  status: TicketStatus;
  external_ref: string | null;
  blocked_reason: string | null;
  archived_reason: string | null;
  /** Where he dragged it among the others (migration 0019); null for one never moved: see rankKey. */
  rank: number | null;
  created_at: number;
  updated_at: number;
}

/** Where a ticket sorts among the others by hand: where he dragged it, else when it was made (its id). */
export const rankKey = (t: { id: number; rank: number | null }): number => t.rank ?? t.id;

export interface CreateTicketInput {
  project: string;
  title: string;
  description?: string;
  technical_details?: string;
  requirements?: string;
  story?: string;
  assignee?: string | null;
  is_epic?: boolean;
  status?: TicketStatus;
  /** Default "you". */
  filed_by?: string;
  filed_reason?: string | null;
}

export interface UpdateTicketInput {
  title?: string;
  description?: string;
  technical_details?: string;
  requirements?: string;
  story?: string;
  assignee?: string | null;
  is_epic?: boolean;
  status?: TicketStatus;
  blocked_reason?: string | null;
  archived_reason?: string | null;
  external_ref?: string | null;
}

export interface ListTicketsOptions {
  project?: string;
  status?: TicketStatus;
}

// ── Validation ──────────────────────────────────────────────────────────────

export function isValidStatus(s: string): s is TicketStatus {
  return (TICKET_STATUSES as readonly string[]).includes(s);
}

function assertValidStatus(s: string): asserts s is TicketStatus {
  if (!isValidStatus(s)) {
    throw new DevhqError(
      `Invalid status "${s}". Valid: ${TICKET_STATUSES.join(", ")}`,
      "INVALID_TICKET_STATUS",
    );
  }
}

// ── CRUD ────────────────────────────────────────────────────────────────────

/**
 * Create a ticket. Slug is generated from the autoincrement id inside the
 * same transaction as the INSERT, so callers always see a fully-formed row.
 * Its project is where it belongs: tickets.voyage_id (migration 0013) is
 * left NULL, since voyages folded into projects.
 */
export function createTicket(input: CreateTicketInput): Ticket {
  if (!input.title.trim()) {
    throw new DevhqError("Ticket title is required", "INVALID_TICKET", { field: "title" });
  }
  if (!input.project.trim()) {
    throw new DevhqError("Ticket project is required", "INVALID_TICKET", { field: "project" });
  }
  const status = input.status ?? "inbox";
  assertValidStatus(status);

  const db = getDb();
  const now = Date.now();

  const { org } = loadUserConfig();

  const tx = db.transaction(() => {
    const result = db
      .prepare(
        `INSERT INTO tickets
           (project, title, description, technical_details, requirements, story,
            assignee, is_epic, status, filed_by, filed_reason, created_at, updated_at)
         VALUES
           ($project, $title, $description, $technical_details, $requirements, $story,
            $assignee, $is_epic, $status, $filed_by, $filed_reason, $created_at, $updated_at)`,
      )
      .run({
        $project: input.project,
        $title: input.title,
        $description: input.description ?? "",
        $technical_details: input.technical_details ?? "",
        $requirements: input.requirements ?? "",
        $story: input.story ?? "",
        $assignee: input.assignee ?? null,
        $is_epic: input.is_epic ? 1 : 0,
        $status: status,
        $filed_by: input.filed_by ?? FILED_BY_YOU,
        $filed_reason: input.filed_reason ?? null,
        $created_at: now,
        $updated_at: now,
      });
    const id = Number(result.lastInsertRowid);
    const slug = `${org}-${id}`;
    db.prepare("UPDATE tickets SET slug = $slug WHERE id = $id").run({ $slug: slug, $id: id });
    recordStatusTransition(id, null, status, now);
    return id;
  });

  const id = tx();
  return getTicketByIdOrThrow(id);
}

export function getTicketBySlug(slug: string): Ticket | null {
  const db = getDb();
  const row = db.prepare("SELECT * FROM tickets WHERE slug = $slug").get({ $slug: slug });
  return row ? rowToTicket(row) : null;
}

export function getTicketById(id: number): Ticket | null {
  const db = getDb();
  const row = db.prepare("SELECT * FROM tickets WHERE id = $id").get({ $id: id });
  return row ? rowToTicket(row) : null;
}

export function getTicketBySlugOrThrow(slug: string): Ticket {
  const t = getTicketBySlug(slug);
  if (!t) {
    throw new DevhqError(
      `No ticket with slug "${slug}".`,
      "TICKET_NOT_FOUND",
      {
        hint: "Run 'devhq ticket list' to see available slugs (use --all to span all projects).",
      },
    );
  }
  return t;
}

function getTicketByIdOrThrow(id: number): Ticket {
  const t = getTicketById(id);
  if (!t) {
    throw new DevhqError(
      `No ticket with id ${id}.`,
      "TICKET_NOT_FOUND",
      { hint: "The ticket id is internal — use slugs (e.g. devhq-2). Run 'devhq ticket list' to find one." },
    );
  }
  return t;
}

export function listTickets(opts: ListTicketsOptions = {}): Ticket[] {
  const db = getDb();
  const where: string[] = [];
  const params: Record<string, string> = {};
  if (opts.project) {
    where.push("project = $project");
    params.$project = opts.project;
  }
  if (opts.status) {
    where.push("status = $status");
    params.$status = opts.status;
  }
  const sql =
    "SELECT * FROM tickets" +
    (where.length ? " WHERE " + where.join(" AND ") : "") +
    " ORDER BY id DESC";
  const rows = db.prepare(sql).all(params) as unknown[];
  return rows.map(rowToTicket);
}

export function updateTicket(slug: string, input: UpdateTicketInput): Ticket {
  const existing = getTicketBySlugOrThrow(slug);

  if (input.status !== undefined) assertValidStatus(input.status);

  const merged: Ticket = {
    ...existing,
    title: input.title ?? existing.title,
    description: input.description ?? existing.description,
    technical_details: input.technical_details ?? existing.technical_details,
    requirements: input.requirements ?? existing.requirements,
    story: input.story ?? existing.story,
    assignee: input.assignee !== undefined ? input.assignee : existing.assignee,
    is_epic: input.is_epic !== undefined ? input.is_epic : existing.is_epic,
    status: input.status ?? existing.status,
    blocked_reason:
      input.blocked_reason !== undefined ? input.blocked_reason : existing.blocked_reason,
    archived_reason:
      input.archived_reason !== undefined ? input.archived_reason : existing.archived_reason,
    external_ref:
      input.external_ref !== undefined ? input.external_ref : existing.external_ref,
    updated_at: Date.now(),
  };

  const db = getDb();
  const tx = db.transaction(() => {
    db.prepare(
      `UPDATE tickets SET
         title = $title,
         description = $description,
         technical_details = $technical_details,
         requirements = $requirements,
         story = $story,
         assignee = $assignee,
         is_epic = $is_epic,
         status = $status,
         blocked_reason = $blocked_reason,
         archived_reason = $archived_reason,
         external_ref = $external_ref,
         updated_at = $updated_at
       WHERE id = $id`,
    ).run({
      $title: merged.title,
      $description: merged.description,
      $technical_details: merged.technical_details,
      $requirements: merged.requirements,
      $story: merged.story,
      $assignee: merged.assignee,
      $is_epic: merged.is_epic ? 1 : 0,
      $status: merged.status,
      $blocked_reason: merged.blocked_reason,
      $archived_reason: merged.archived_reason,
      $external_ref: merged.external_ref,
      $updated_at: merged.updated_at,
      $id: merged.id,
    });
    if (merged.status !== existing.status) {
      recordStatusTransition(merged.id, existing.status, merged.status, merged.updated_at);
    }
  });
  tx();

  return getTicketByIdOrThrow(merged.id);
}

export function deleteTicket(slug: string): void {
  const existing = getTicketBySlugOrThrow(slug);
  // Its images go with it: the store, and the copies in the workspaces the delete leaves holding no ticket.
  const forgetImages = ticketImagesForgetter(existing.id);
  const db = getDb();
  db.prepare("DELETE FROM tickets WHERE id = $id").run({ $id: existing.id });
  forgetImages();
}

// ── Internal ────────────────────────────────────────────────────────────────

function rowToTicket(row: unknown): Ticket {
  const r = row as Record<string, unknown>;
  return {
    id: r.id as number,
    slug: r.slug as string,
    project: r.project as string,
    title: r.title as string,
    description: r.description as string,
    technical_details: (r.technical_details as string | null) ?? "",
    requirements: (r.requirements as string | null) ?? "",
    story: (r.story as string | null) ?? "",
    assignee: (r.assignee as string | null) ?? null,
    is_epic: Boolean(r.is_epic),
    filed_by: (r.filed_by as string | null) ?? FILED_BY_YOU,
    filed_reason: (r.filed_reason as string | null) ?? null,
    status: r.status as TicketStatus,
    external_ref: r.external_ref as string | null,
    blocked_reason: r.blocked_reason as string | null,
    archived_reason: r.archived_reason as string | null,
    rank: (r.rank as number | null) ?? null,
    created_at: r.created_at as number,
    updated_at: r.updated_at as number,
  };
}
