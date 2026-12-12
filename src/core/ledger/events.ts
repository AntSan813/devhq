import { getDb } from "../db";
import { DevhqError } from "../../ui";

/**
 * The event log (design §5.4, migration 0015). An event records that a fact
 * was observed, or a change made, at a time, and who did it. It is never a
 * status: whether an agent is blocked now is asked of its terminal.
 *
 * The process that acts writes its own event, in the same transaction as the
 * change when there is one: appendEvent opens none of its own.
 */

export const ACTORS = ["you", "agent", "daemon"] as const;
export type Actor = (typeof ACTORS)[number];

/**
 * Who acted, read from what a row stored (an event's actor, a run's
 * started_by). A rule or a schedule, both gone with #44, was devhq acting
 * on its own, so their rows, and any actor devhq no longer has, read as
 * the daemon's: devhq. Every reader that says who acted asks this.
 */
export function actorOf(stored: string): Actor;
export function actorOf(stored: string | null): Actor | null;
export function actorOf(stored: string | null): Actor | null {
  if (stored === null) return null;
  return (ACTORS as readonly string[]).includes(stored) ? (stored as Actor) : "daemon";
}

/** The event kinds v2.0 writes. v1's rows carry its own kinds (`workspace_created`, …). */
const EVENT_KINDS = [
  "ticket.created",
  // An agent added a note to its ticket's technical details (ticket_note).
  "ticket.noted",
  "ticket.status",
  // ticket.voyage (a ticket moved between voyages) is no longer written: its rows stay, and nothing tells them
  // (voyages folded into projects).
  "run.started",
  "run.blocked",
  "run.unblocked",
  "run.finished",
  // A read saw a finished run's terminal report something other than done: it left done.
  "run.left_done",
  "run.ended",
  "run.seen",
  // He took the keyboard of a session's terminal in Peek (ui-spec T9): never what he typed.
  "run.typed",
  "service.stopped",
  "service.died",
  "service.restarted",
  "pr.opened",
  "pr.merged",
  "review.arrived",
  "workspace.created",
  "workspace.ready",
  // A workspace written ready isn't merged any more: a repo of it has commits since (core/merged.ts).
  "workspace.unready",
  "workspace.removed",
  // brief.given, walkthrough.done and check.done (S5's /steer, /walkthrough and /check) are no longer written: their rows stay, and
  // nothing tells them.
  "device.paired",
  // ── S4-B: his edits to tickets and views, each with its undo (core/ticket-verbs.ts, ledger/views.ts) ──
  // One field of a ticket changed: data.field names it, and its undo holds the value before.
  "ticket.edited",
  // He put a ticket before or after another (tickets.rank).
  "ticket.ranked",
  // A ticket came to depend on another, or stopped: data.on is the other's slug.
  "ticket.dep_added",
  "ticket.dep_removed",
  // A saved view made, changed or brought back; removed; moved in the list.
  "view.saved",
  "view.removed",
  "view.moved",
] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

/** A call to one verb, as the verb table names it: how an event says what reverses it. */
export interface VerbCall {
  verb: string;
  args: Record<string, unknown>;
}

export interface EventRow {
  id: number;
  /** Epoch ms. */
  at: number;
  kind: string;
  /** As stored: null on events from before devhq recorded who acted (every v1 event), and a rule or a schedule on old rows. Read it with actorOf. */
  actor: string | null;
  /** Device id or run id. */
  actor_ref: string | null;
  project: string | null;
  ticket_id: number | null;
  workspace_uid: string | null;
  run_id: number | null;
  /** A small JSON object. */
  data: string;
  /** A VerbCall as JSON, when one reverses this event. */
  undo: string | null;
}

export interface NewEvent {
  kind: EventKind;
  actor: Actor;
  actor_ref?: string | null;
  project?: string | null;
  ticket_id?: number | null;
  workspace_uid?: string | null;
  run_id?: number | null;
  data?: Record<string, unknown>;
  undo?: VerbCall | null;
  /** Epoch ms; now when omitted. */
  at?: number;
}

const COLUMNS = "id, at, kind, actor, actor_ref, project, ticket_id, workspace_uid, run_id, data, undo";

export function appendEvent(event: NewEvent): EventRow {
  if (!(ACTORS as readonly string[]).includes(event.actor)) {
    throw new DevhqError(`Unknown actor "${event.actor}". Valid: ${ACTORS.join(", ")}`, "INVALID_EVENT");
  }
  if (!(EVENT_KINDS as readonly string[]).includes(event.kind)) {
    throw new DevhqError(`Unknown event kind "${event.kind}".`, "INVALID_EVENT");
  }
  return getDb()
    .query(
      `INSERT INTO events (at, kind, actor, actor_ref, project, ticket_id, workspace_uid, run_id, data, undo)
       VALUES ($at, $kind, $actor, $actor_ref, $project, $ticket_id, $workspace_uid, $run_id, $data, $undo)
       RETURNING ${COLUMNS}`,
    )
    .get({
      $at: event.at ?? Date.now(),
      $kind: event.kind,
      $actor: event.actor,
      $actor_ref: event.actor_ref ?? null,
      $project: event.project ?? null,
      $ticket_id: event.ticket_id ?? null,
      $workspace_uid: event.workspace_uid ?? null,
      $run_id: event.run_id ?? null,
      $data: JSON.stringify(event.data ?? {}),
      $undo: event.undo ? JSON.stringify(event.undo) : null,
    }) as EventRow;
}

export function getEvent(id: number): EventRow | null {
  return (getDb().query(`SELECT ${COLUMNS} FROM events WHERE id = ?`).get(id) as EventRow | null) ?? null;
}

/** The newest event's id, 0 when there is none. */
export function latestEventId(): number {
  return (getDb().query("SELECT MAX(id) AS id FROM events").get() as { id: number | null }).id ?? 0;
}

/** One event's data, as written. */
export const dataOf = (e: Pick<EventRow, "data">): Record<string, unknown> => {
  try {
    const v = JSON.parse(e.data) as unknown;
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

/** Mark an event undone, when and by whom, and clear its undo: it can't be taken back twice. */
export function recordUndone(id: number, o: { at: number; actor: Actor }): EventRow {
  return getDb()
    .transaction(() => {
      getDb().run("UPDATE events SET data = ?, undo = NULL WHERE id = ?", [JSON.stringify({ ...dataOf(getEvent(id)!), undone: { at: o.at, actor: o.actor } }), id]);
      return getEvent(id)!;
    })
    .immediate();
}

/** Record the call that reverses an event, once the event's own id is known (an undo that names it). */
export function setUndo(id: number, undo: VerbCall): void {
  getDb().run("UPDATE events SET undo = ? WHERE id = ?", [JSON.stringify(undo), id]);
}

/**
 * Take back one event of `kind`, for a mark he made and then undid (a seen
 * mark). Never for an observed fact: those are the log. Says whether it
 * was there.
 */
export function removeEvent(id: number, kind: EventKind): boolean {
  return getDb().run("DELETE FROM events WHERE id = ? AND kind = ?", [id, kind]).changes > 0;
}

// Every read returns events in the order they happened (time, then id).

/** A ticket's events. */
export function eventsOfTicket(ticketId: number): EventRow[] {
  return getDb()
    .query(`SELECT ${COLUMNS} FROM events WHERE ticket_id = ? ORDER BY at, id`)
    .all(ticketId) as EventRow[];
}

/** Every event at or after `at` (epoch ms). */
export function eventsSince(at: number): EventRow[] {
  return getDb().query(`SELECT ${COLUMNS} FROM events WHERE at >= ? ORDER BY at, id`).all(at) as EventRow[];
}

/** The newest event of these kinds of each workspace that has one, by its uid: newest by id, whatever its `at` (latestEvent). */
export function latestEventOfEachWorkspace(kinds: readonly EventKind[]): Map<string, EventRow> {
  const marks = kinds.map(() => "?").join(", ");
  const rows = getDb()
    .query(`SELECT ${COLUMNS} FROM events WHERE id IN (SELECT MAX(id) FROM events WHERE workspace_uid IS NOT NULL AND kind IN (${marks}) GROUP BY workspace_uid)`)
    .all(...kinds) as EventRow[];
  return new Map(rows.map((e) => [e.workspace_uid!, e]));
}

/** A `data` field latestEvent may match on: a plain name, since it is written into a JSON path. */
const DATA_FIELD = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The newest of a ticket's events of these kinds (or of a workspace's,
 * which needn't have a ticket), optionally of one run, with `data` fields
 * equal to the values given, and at or after `since`: what a watcher
 * compares a sighting with, so each change is written once however often
 * it is seen. Newest is the last written (highest id), not the latest
 * `at`: a watcher writes what it saw in the order it saw it, and an
 * event's `at` may be the earlier time its source says the change
 * happened.
 */
export function latestEvent(
  q: ({ ticket_id: number; workspace_uid?: undefined } | { ticket_id?: undefined; workspace_uid: string }) & {
    kinds: readonly EventKind[];
    run_id?: number;
    data?: Record<string, string | number>;
    since?: number;
  },
): EventRow | null {
  const fields = Object.entries(q.data ?? {});
  for (const [name] of fields) {
    if (!DATA_FIELD.test(name)) throw new DevhqError(`Can't match on the event field "${name}".`, "INVALID_EVENT");
  }
  const params: Record<string, string | number> = q.ticket_id !== undefined ? { $ticket: q.ticket_id } : { $workspace: q.workspace_uid! };
  q.kinds.forEach((k, i) => (params[`$k${i}`] = k));
  fields.forEach(([, v], i) => (params[`$d${i}`] = v));
  if (q.run_id !== undefined) params.$run = q.run_id;
  if (q.since !== undefined) params.$since = q.since;
  const where = [
    q.ticket_id !== undefined ? "ticket_id = $ticket" : "workspace_uid = $workspace",
    `kind IN (${q.kinds.map((_, i) => `$k${i}`).join(", ")})`,
    ...(q.run_id !== undefined ? ["run_id = $run"] : []),
    ...(q.since !== undefined ? ["at >= $since"] : []),
    ...fields.map(([name], i) => `json_extract(data, '$.${name}') = $d${i}`),
  ];
  return (
    (getDb()
      .query(`SELECT ${COLUMNS} FROM events WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT 1`)
      .get(params) as EventRow | null) ?? null
  );
}
