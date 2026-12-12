import { getDb } from "./db";
import { getTicketById, type Ticket } from "./tickets";
import { DevhqError } from "../ui";

/**
 * Ticket dependency graph. An edge (ticket_id=A, depends_on_id=B) reads
 * "A depends on B" — equivalently "B is a dependency of A". The graph drives
 * epic rollups and board grouping; it deliberately does NOT influence tmux
 * topology (each TAR runs in its own per-ticket session — see DESIGN.md §5).
 *
 * The table can't express acyclicity declaratively, so cycle and self-edge
 * rejection live here. All public functions operate on ticket ids; the command
 * layer resolves slugs.
 */

// ── Edge CRUD ─────────────────────────────────────────────────────────────────

/**
 * Add a "ticketId depends on dependsOnId" edge. Idempotent — re-adding an
 * existing edge is a no-op. Rejects self-edges, unknown tickets, and any edge
 * that would introduce a cycle.
 */
export function addDependency(ticketId: number, dependsOnId: number): void {
  if (ticketId === dependsOnId) {
    throw new DevhqError(
      "A ticket can't depend on itself.",
      "INVALID_DEPENDENCY",
    );
  }
  requireTicket(ticketId);
  requireTicket(dependsOnId);

  // A new edge A→B is a cycle iff B can already reach A by following
  // depends-on edges (i.e. A is an ancestor of B). Check before inserting.
  if (dependsOn(dependsOnId, ticketId)) {
    throw new DevhqError(
      `Adding this dependency would create a cycle ` +
        `(#${dependsOnId} already depends on #${ticketId}).`,
      "DEPENDENCY_CYCLE",
    );
  }

  getDb()
    .prepare(
      `INSERT OR IGNORE INTO ticket_dependencies (ticket_id, depends_on_id, created_at)
       VALUES ($ticket_id, $depends_on_id, $created_at)`,
    )
    .run({ $ticket_id: ticketId, $depends_on_id: dependsOnId, $created_at: Date.now() });
}

/** Remove a dependency edge. No-op if it doesn't exist. */
export function removeDependency(ticketId: number, dependsOnId: number): void {
  getDb()
    .prepare(
      `DELETE FROM ticket_dependencies
        WHERE ticket_id = $ticket_id AND depends_on_id = $depends_on_id`,
    )
    .run({ $ticket_id: ticketId, $depends_on_id: dependsOnId });
}

// ── Direct neighbors ──────────────────────────────────────────────────────────

/** Tickets that `ticketId` directly depends on (its prerequisites). */
export function getDependencies(ticketId: number): Ticket[] {
  return neighborTickets(
    `SELECT depends_on_id AS id FROM ticket_dependencies
      WHERE ticket_id = $id ORDER BY depends_on_id`,
    ticketId,
  );
}

/** Tickets that directly depend on `ticketId` (its dependents/children). */
export function getDependents(ticketId: number): Ticket[] {
  return neighborTickets(
    `SELECT ticket_id AS id FROM ticket_dependencies
      WHERE depends_on_id = $id ORDER BY ticket_id`,
    ticketId,
  );
}

/** Every edge, for a page that shows each ticket's prerequisites at once. */
export function listDependencyEdges(): { ticket_id: number; depends_on_id: number }[] {
  return getDb()
    .prepare("SELECT ticket_id, depends_on_id FROM ticket_dependencies ORDER BY ticket_id, depends_on_id")
    .all() as { ticket_id: number; depends_on_id: number }[];
}

// ── Reachability ──────────────────────────────────────────────────────────────

/**
 * True if `fromId` (transitively) depends on `toId`. Iterative DFS over
 * depends-on edges; guards against pre-existing cycles defensively even though
 * addDependency prevents them.
 */
export function dependsOn(fromId: number, toId: number): boolean {
  const db = getDb();
  const stmt = db.prepare(
    "SELECT depends_on_id FROM ticket_dependencies WHERE ticket_id = $id",
  );
  const seen = new Set<number>();
  const stack: number[] = [fromId];
  while (stack.length) {
    const cur = stack.pop()!;
    if (seen.has(cur)) continue;
    seen.add(cur);
    const rows = stmt.all({ $id: cur }) as { depends_on_id: number }[];
    for (const r of rows) {
      if (r.depends_on_id === toId) return true;
      stack.push(r.depends_on_id);
    }
  }
  return false;
}

// ── Internal ──────────────────────────────────────────────────────────────────

function requireTicket(id: number): void {
  if (!getTicketById(id)) {
    throw new DevhqError(`No ticket with id ${id}.`, "TICKET_NOT_FOUND");
  }
}

function neighborTickets(sql: string, ticketId: number): Ticket[] {
  const ids = getDb().prepare(sql).all({ $id: ticketId }) as { id: number }[];
  const out: Ticket[] = [];
  for (const { id } of ids) {
    const t = getTicketById(id);
    if (t) out.push(t); // skip dangling ids (shouldn't happen with FK cascade)
  }
  return out;
}
