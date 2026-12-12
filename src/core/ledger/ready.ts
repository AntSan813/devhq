/**
 * The ready queue (design §7 `ticket ready`, `start --next`): the tickets
 * an agent could start on now. A ticket is ready when he has made it ready
 * (status refined, the Chart's "Ready"), every ticket it depends on is
 * settled (done or archived, as `ticket view` and the Chart count a
 * dependency), and no agent is live on it. Oldest ticket first.
 *
 * It decides nothing: which to start is `start --next`'s, and each start
 * claims its ticket atomically (agents/launch.ts), checking it is ready
 * again in the claim's own transaction (isReady), so two starts at once
 * never take the same one, and a queue read before is never trusted.
 */
import { getDb } from "../db";
import { getTicketById, type Ticket } from "../tickets";

/** Ticket `t` is ready: the SQL both the queue and a claim ask. */
const READY = `t.status = 'refined'
  AND NOT EXISTS (
    SELECT 1 FROM ticket_dependencies d JOIN tickets dep ON dep.id = d.depends_on_id
     WHERE d.ticket_id = t.id AND dep.status NOT IN ('done', 'archived'))
  AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.ticket_id = t.id AND r.ended_at IS NULL)`;

export function readyTickets(o: { project?: string } = {}): Ticket[] {
  const ids = getDb()
    .query(`SELECT t.id FROM tickets t WHERE ${READY} AND ($project IS NULL OR t.project = $project) ORDER BY t.id`)
    .all({ $project: o.project ?? null }) as { id: number }[];
  return ids.map(({ id }) => getTicketById(id)!);
}

/** Whether a ticket is ready now: what a claim checks in its own transaction. */
export function isReady(ticketId: number): boolean {
  return getDb().query(`SELECT 1 FROM tickets t WHERE t.id = ? AND ${READY}`).get(ticketId) !== null;
}

/** Whether any ticket is ready now: Fleet's Launch draws its Start an agent only then, and the palette offers it only then. */
export function hasReadyTicket(): boolean {
  return getDb().query(`SELECT 1 FROM tickets t WHERE ${READY} LIMIT 1`).get() !== null;
}
