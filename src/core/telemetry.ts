import { getDb } from "./db";

/**
 * Record a ticket status transition. Pass `from = null` for the synthetic
 * creation row inserted on ticket creation.
 *
 * Caller is responsible for being inside a transaction if atomicity with the
 * canonical mutation matters — this helper does not open one of its own.
 */
export function recordStatusTransition(
  ticketId: number,
  from: string | null,
  to: string,
  at: number,
): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO ticket_status_transitions (ticket_id, from_status, to_status, at)
     VALUES ($ticket_id, $from, $to, $at)`,
  ).run({ $ticket_id: ticketId, $from: from, $to: to, $at: at });
}

export type EventKind =
  | "project_added"
  | "project_archived"
  | "project_unarchived"
  | "project_removed"
  | "project_renamed"
  | "project_moved"
  | "workspace_created"
  | "workspace_cleaned";

/**
 * Record a generic lifecycle event. `project` is the project name (or null if
 * not project-scoped). `ref` is kind-specific — workspace dir for workspace
 * events; the name it had for project_renamed, and the repo it was at for
 * project_moved; null for other project events. Returns the event's id.
 */
export function recordEvent(
  kind: EventKind,
  project: string | null,
  ref: string | null,
  at: number,
): number {
  const db = getDb();
  const result = db.prepare(
    `INSERT INTO events (kind, at, project, ref)
     VALUES ($kind, $at, $project, $ref)`,
  ).run({ $kind: kind, $at: at, $project: project, $ref: ref });
  return Number(result.lastInsertRowid);
}
