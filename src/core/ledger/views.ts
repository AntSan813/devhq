import { getDb } from "../db";
import { storedFields, viewOf, viewQuery, type View, type ViewRecord, type ViewSpec } from "../views";
import { DevhqError } from "../../ui";
import { appendEvent, dataOf, getEvent, setUndo, type Actor, type EventRow, type VerbCall } from "./events";

/**
 * The saved views (migration 0019): his, and the six devhq ships, which are
 * his to change and remove like any other. Each change is written with an
 * event saying who made it and the call that takes it back, in the same
 * transaction: a removed view comes back with its id, so an address that
 * named it names it again. core/views.ts says what a view is.
 */

export interface Who {
  actor: Actor;
  actor_ref?: string | null;
}

export interface ViewChange {
  view: View;
  /** null when nothing changed. */
  event: EventRow | null;
  undo: VerbCall | null;
}

const COLUMNS = "id, name, kind, filters, group_by, sort, columns, position, created_at";
const tx = <T>(fn: () => T): T => getDb().transaction(fn).immediate();

/** Every saved view, in the order of the list. */
export function listViews(): View[] {
  return (getDb().query(`SELECT ${COLUMNS} FROM views ORDER BY position, id`).all() as ViewRecord[]).map(viewOf);
}

const recordOf = (id: number): ViewRecord | null => (getDb().query(`SELECT ${COLUMNS} FROM views WHERE id = ?`).get(id) as ViewRecord | null) ?? null;
const recordNamed = (name: string): ViewRecord | null => (getDb().query(`SELECT ${COLUMNS} FROM views WHERE name = ?`).get(name) as ViewRecord | null) ?? null;

/** How an undo names a view: by its id, which "#3" always is. */
export const viewRef = (id: number): string => `#${id}`;

/** A view by its name (any case) or its id: "#3" is always the id, "3" a view named so, else the id. */
export function findViewOrThrow(ref: string): View {
  const trimmed = ref.trim();
  const byId = (id: string | undefined) => (id === undefined ? null : recordOf(Number(id)));
  const found = trimmed.startsWith("#") ? byId(/^#(\d+)$/.exec(trimmed)?.[1]) : (recordNamed(trimmed) ?? byId(/^(\d+)$/.exec(trimmed)?.[1]));
  if (!found) throw new DevhqError(`There is no view called "${ref}".`, "VIEW_NOT_FOUND", { hint: "devhq view list names them." });
  return viewOf(found);
}

/** A view's name as kept: trimmed, single spaces; refuses an empty one and one holding a control character. */
export function cleanViewName(raw: string): string {
  const name = raw.trim().replace(/\s+/g, " ");
  if (name === "") throw new DevhqError("A view needs a name.", "USAGE", { field: "name" });
  if (/\p{Cc}/u.test(name)) throw new DevhqError("A view's name can't hold a control character.", "USAGE", { field: "name" });
  return name;
}

/** Positions 0, 1, 2… for `ids` in this order: the list as he left it, with no gaps. */
function renumber(ids: readonly number[]): void {
  const set = getDb().prepare("UPDATE views SET position = ? WHERE id = ? AND position != ?");
  ids.forEach((id, i) => set.run(i, id, i));
}

const orderNow = (): number[] => (getDb().query("SELECT id FROM views ORDER BY position, id").all() as { id: number }[]).map((r) => r.id);

/**
 * Save a view: a new one, at the end of the list, or, with `over`, the
 * changed fields of that one, which keeps its id and place (and takes the
 * new name, if it has one). A name another view has is refused: devhq
 * never saves over a view he didn't name.
 */
export function saveView(o: { name: string; spec: ViewSpec; over?: number; by: Who; at: number }): ViewChange {
  const name = cleanViewName(o.name);
  const fields = storedFields(o.spec);
  return tx((): ViewChange => {
    const before = o.over === undefined ? null : recordOf(o.over);
    if (o.over !== undefined && !before) throw new DevhqError(`There is no view #${o.over}.`, "VIEW_NOT_FOUND", { hint: "devhq view list names them." });
    const holder = recordNamed(name);
    if (holder && holder.id !== before?.id) {
      throw new DevhqError(`There is a view called "${holder.name}" already.`, "VIEW_NAME_TAKEN", {
        field: "name",
        hint: before ? "Give it another name." : `Give this one another name, or save over that one: devhq view save "${holder.name}" --view ${viewRef(holder.id)} --query …`,
      });
    }
    if (before) {
      const old = viewOf(before);
      if (before.name === name && viewQuery(old) === viewQuery(o.spec)) return { view: old, event: null, undo: null };
      getDb().run("UPDATE views SET name = ?, kind = ?, filters = ?, group_by = ?, sort = ?, columns = ? WHERE id = ?", [
        name, fields.kind, fields.filters, fields.group_by, fields.sort, fields.columns, before.id,
      ]);
      const undo: VerbCall = { verb: "view.save", args: { name: before.name, query: viewQuery(old), view: viewRef(before.id) } };
      const event = appendEvent({ kind: "view.saved", actor: o.by.actor, actor_ref: o.by.actor_ref ?? null, data: { view: before.id, name, from: before.name, made: false }, undo, at: o.at });
      return { view: viewOf(recordOf(before.id)!), event, undo };
    }
    const position = (getDb().query("SELECT COALESCE(MAX(position) + 1, 0) AS p FROM views").get() as { p: number }).p;
    const made = getDb()
      .query(`INSERT INTO views (name, kind, filters, group_by, sort, columns, position, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${COLUMNS}`)
      .get(name, fields.kind, fields.filters, fields.group_by, fields.sort, fields.columns, position, o.at) as ViewRecord;
    const undo: VerbCall = { verb: "view.rm", args: { view: viewRef(made.id) } };
    const event = appendEvent({ kind: "view.saved", actor: o.by.actor, actor_ref: o.by.actor_ref ?? null, data: { view: made.id, name, made: true }, undo, at: o.at });
    return { view: viewOf(made), event, undo };
  });
}

/** Remove a view, a shipped one too. Its event keeps the whole row, so its undo brings it back as it was. */
export function removeView(id: number, by: Who, at: number): ViewChange & { event: EventRow; undo: VerbCall } {
  return tx(() => {
    const row = recordOf(id);
    if (!row) throw new DevhqError(`There is no view #${id}.`, "VIEW_NOT_FOUND", { hint: "devhq view list names them." });
    getDb().run("DELETE FROM views WHERE id = ?", [id]);
    renumber(orderNow());
    const event = appendEvent({ kind: "view.removed", actor: by.actor, actor_ref: by.actor_ref ?? null, data: { view: row }, at });
    // The undo names the event that holds the row, so it is set once the event has its id.
    const undo: VerbCall = { verb: "view.restore", args: { event: event.id } };
    setUndo(event.id, undo);
    return { view: viewOf(row), event: { ...event, undo: JSON.stringify(undo) }, undo };
  });
}

/**
 * Bring back the view a view.removed event took away: its id, name, fields
 * and place. Refused when its name or id has been taken since.
 */
export function restoreView(eventId: number, by: Who, at: number): ViewChange {
  return tx((): ViewChange => {
    const e = getEvent(eventId);
    const row = e?.kind === "view.removed" ? (dataOf(e).view as ViewRecord | undefined) : undefined;
    if (!row) throw new DevhqError(`Event #${eventId} isn't a view's removal.`, "NOTHING_TO_UNDO");
    if (recordOf(row.id)) throw new DevhqError(`The view "${row.name}" is back already.`, "ALREADY_UNDONE");
    const holder = recordNamed(row.name);
    if (holder) {
      throw new DevhqError(`There is a view called "${holder.name}" now, so "${row.name}" can't come back as it was.`, "VIEW_NAME_TAKEN", {
        hint: `Rename that one first: devhq view save "<new name>" --view ${viewRef(holder.id)} --query "${viewQuery(viewOf(holder))}"`,
      });
    }
    getDb().run(`INSERT INTO views (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
      row.id, row.name, row.kind, row.filters, row.group_by, row.sort, row.columns, row.position, row.created_at,
    ]);
    const others = orderNow().filter((id) => id !== row.id);
    renumber([...others.slice(0, row.position), row.id, ...others.slice(row.position)]);
    const undo: VerbCall = { verb: "view.rm", args: { view: viewRef(row.id) } };
    const event = appendEvent({ kind: "view.saved", actor: by.actor, actor_ref: by.actor_ref ?? null, data: { view: row.id, name: row.name, restored: eventId }, undo, at });
    return { view: viewOf(recordOf(row.id)!), event, undo };
  });
}

/** Put a view at place `to` in the list (1 first; past the end is last). */
export function moveView(id: number, to: number, by: Who, at: number): ViewChange & { from: number; to: number } {
  if (!Number.isSafeInteger(to) || to < 1) throw new DevhqError(`A view's place in the list is 1 or more, not ${to}.`, "USAGE", { field: "to" });
  return tx(() => {
    const row = recordOf(id);
    if (!row) throw new DevhqError(`There is no view #${id}.`, "VIEW_NOT_FOUND", { hint: "devhq view list names them." });
    const order = orderNow();
    const from = order.indexOf(id) + 1;
    const place = Math.min(to, order.length);
    if (place === from) return { view: viewOf(row), event: null, undo: null, from, to: place };
    const others = order.filter((x) => x !== id);
    renumber([...others.slice(0, place - 1), id, ...others.slice(place - 1)]);
    const undo: VerbCall = { verb: "view.move", args: { view: viewRef(id), to: from } };
    const event = appendEvent({ kind: "view.moved", actor: by.actor, actor_ref: by.actor_ref ?? null, data: { view: id, from, to: place }, undo, at });
    return { view: viewOf(recordOf(id)!), event, undo, from, to: place };
  });
}
