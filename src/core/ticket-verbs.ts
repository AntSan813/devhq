/**
 * His ticket edits (design §7 ticket.*; ui-spec C3, T1, T2): make a ticket,
 * change one of its fields or its status, what it depends on, where it sits
 * by hand, archive it; and `undo`, which takes back any change whose event
 * holds the call that reverses it. Each change is written in one
 * transaction with an event saying who made it and holding that call, so
 * every edit on a page can be undone from its toast (C3).
 *
 * An edit carries what its editor showed (`was`): when the ticket's value
 * isn't that any more, it is refused and nothing is written, so two tabs
 * can't overwrite each other (S1's edit lost what another devhq wrote
 * meanwhile). A command he types without --was acts on the ticket as
 * it is now. These are his verbs: devhq never moves a ticket for him
 * (design §3).
 */
import { rmSync } from "fs";
import { dirname, resolve } from "path";
import { descriptionFrom } from "./args";
import { callChromeRpc, resolveChromeCaller } from "./chrome-client";
import { ChromeThreadStore } from "./chrome-threads";
import { projectNameAt } from "./config";
import { dbPath, getDb } from "./db";
import { addDependency, removeDependency } from "./dependencies";
import { editInEditor } from "./editor";
import { appendEvent, dataOf, getEvent, latestEventId, recordUndone, type Actor, type EventKind, type EventRow, type VerbCall } from "./ledger/events";
import { devhqDir } from "./paths";
import { refreshPrimers } from "./primer";
import { lookupProject, pickProject } from "./project-picker";
import { readServeInfo } from "./serve-info";
import { recordStatusTransition } from "./telemetry";
import { parseTicketBody, parseTicketMarkdown, renderTicketMarkdown } from "./ticket-markdown";
import { createTicket, getTicketById, getTicketBySlugOrThrow, isValidStatus, rankKey, TICKET_STATUSES, type Ticket, type TicketStatus } from "./tickets";
import type { ViewRecord } from "./views";
import type { Args, VerbContext, VerbResult, Written } from "./verbs";
import { DevhqError } from "../ui";

interface Who {
  actor: Actor;
  actorRef: string | null;
}

/** A change made: its event, and the call that takes it back. */
export interface Change {
  event: number;
  undo: VerbCall;
}

const tx = <T>(fn: () => T): T => getDb().transaction(fn).immediate();
const whoOf = (ctx: VerbContext): Who => ({ actor: ctx.actor, actorRef: ctx.actorRef });

/** Write an event about `t` with its undo: what every change here records. */
function record(t: Ticket, kind: EventKind, who: Who, at: number, data: Record<string, unknown>, undo: VerbCall): Change {
  const e = appendEvent({ kind, actor: who.actor, actor_ref: who.actorRef, project: t.project, ticket_id: t.id, data, undo, at });
  return { event: e.id, undo };
}

/** The ticket as it is inside the write, so a check and its write see the same row; refused if it was deleted meanwhile (v1's `ticket rm`). */
function now(t: Ticket): Ticket {
  const cur = getTicketById(t.id);
  if (!cur) throw new DevhqError(`${t.slug} was deleted since you looked. Nothing was saved.`, "TICKET_NOT_FOUND");
  return cur;
}

const lf = (s: string): string => s.replace(/\r\n?/g, "\n");
const quoted = (v: string): string => (v === "" ? "none" : `"${v.length > 60 ? `${v.slice(0, 59)}…` : v}"`);

/**
 * The refusal of an edit made on what is no longer there (A7: a page shows
 * it beside `field`): what it is now and what he saw, when that is short
 * enough to say; `said` when there is nothing worth quoting.
 */
export function changedSince(t: Pick<Ticket, "slug">, field: string, o: { label: string; now: string; saw: string } | { said: string }): DevhqError {
  const message = "said" in o ? `${o.said} Nothing was saved.` : `${t.slug} changed since you looked: its ${o.label} is ${quoted(o.now)} now, not ${quoted(o.saw)}. Nothing was saved.`;
  return new DevhqError(message, "TICKET_CHANGED", { field, hint: "Look at it again, and make your change on what is there now." });
}

// ── Fields ──────────────────────────────────────────────────────────────────

/**
 * The fields ticket.edit changes, one at a time: the six the Ticket page
 * edits (T1), and v1's four that the $EDITOR buffer also holds, so `devhq
 * ticket edit` loses none of what it saves. Status has its own verb (T2).
 */
export const EDIT_FIELDS = [
  "title",
  "overview",
  "story",
  "requirements",
  "technical_details",
  "blocked_reason",
  "archived_reason",
  "assignee",
  "external_ref",
  "is_epic",
] as const;
export type EditField = (typeof EDIT_FIELDS)[number];

/** line: one line, never empty; text: as he wrote it; maybe: a line or none (""); flag: true or false. */
type FieldKind = "line" | "text" | "maybe" | "flag";

const FIELDS: Readonly<Record<EditField, { column: keyof Ticket; label: string; kind: FieldKind }>> = {
  title: { column: "title", label: "title", kind: "line" },
  overview: { column: "description", label: "overview", kind: "text" },
  story: { column: "story", label: "story", kind: "text" },
  requirements: { column: "requirements", label: "requirements", kind: "text" },
  technical_details: { column: "technical_details", label: "technical details", kind: "text" },
  blocked_reason: { column: "blocked_reason", label: "blocked reason", kind: "maybe" },
  archived_reason: { column: "archived_reason", label: "archived reason", kind: "maybe" },
  assignee: { column: "assignee", label: "owner", kind: "maybe" },
  external_ref: { column: "external_ref", label: "external reference", kind: "maybe" },
  is_epic: { column: "is_epic", label: "epic flag", kind: "flag" },
};

/**
 * A field's value as an edit writes it: a title on one line, trimmed;
 * long text as written, with a browser's CRLF line ends as LF; a reason or
 * a name trimmed, "" for none; the flag as "true" or "false". Both sides
 * of every comparison go through it.
 */
function asText(field: EditField, raw: string): string {
  switch (FIELDS[field].kind) {
    case "line":
      return raw.replace(/\s*[\r\n]+\s*/g, " ").trim();
    case "text":
      return lf(raw);
    case "maybe":
      return lf(raw).trim();
    case "flag":
      return raw.trim();
  }
}

/** A field of `t` as an edit names it (asText's form). */
export function fieldText(t: Ticket, field: EditField): string {
  const v = t[FIELDS[field].column];
  return FIELDS[field].kind === "flag" ? (v ? "true" : "false") : asText(field, (v as string | null) ?? "");
}

/** The column's value for `text`, or a refusal naming the field. */
function columnValue(field: EditField, text: string): string | number | null {
  switch (FIELDS[field].kind) {
    case "line":
      if (text === "") throw new DevhqError("A ticket needs a title.", "USAGE", { field });
      return text;
    case "text":
      return text;
    case "maybe":
      return text === "" ? null : text;
    case "flag":
      if (text !== "true" && text !== "false") throw new DevhqError(`${field} is true or false, not "${text}".`, "USAGE", { field });
      return text === "true" ? 1 : 0;
  }
}

/** Set one field, inside the caller's write; null when it already holds that. */
function editField(t: Ticket, field: EditField, value: string, was: string | undefined, who: Who, at: number): Change | null {
  const cur = now(t);
  const f = FIELDS[field];
  const next = asText(field, value);
  const column = columnValue(field, next);
  const before = fieldText(cur, field);
  // What he saw first: an edit made on another value is refused, though it would change nothing now.
  if (was !== undefined && asText(field, was) !== before) {
    throw changedSince(cur, field, f.kind === "text" ? { said: `${cur.slug}'s ${f.label} changed since you opened it.` } : { label: f.label, now: before, saw: asText(field, was) });
  }
  if (next === before) return null;
  getDb().run(`UPDATE tickets SET ${f.column} = ?, updated_at = ? WHERE id = ?`, [column, at, cur.id]);
  // The long fields' text is the ticket's, not the log's: the undo holds it, the event names the field.
  const data = f.kind === "text" ? { field } : { field, from: before, to: next };
  return record(cur, "ticket.edited", who, at, data, { verb: "ticket.edit", args: { ticket: cur.slug, field, value: before, was: next } });
}

// ── Status ──────────────────────────────────────────────────────────────────

/** v1's refusal of a status that isn't one, kept word for word. */
function checkStatus(status: string): TicketStatus {
  if (isValidStatus(status)) return status;
  throw new DevhqError(`Invalid status: ${status}.`, "INVALID_STATUS", {
    why: "Status is the ticket's place on its route; only the seven canonical values are accepted.",
    hint: `Valid statuses: ${TICKET_STATUSES.join(", ")}.`,
    field: "status",
  });
}

/** What an editor showed of a ticket's status: the status, and its archived reason ("" for none); either unchecked when left out. */
interface SawStatus {
  status?: string;
  reason?: string;
}

/**
 * Move a ticket to `to`, inside the caller's write; null when it is there
 * already. What the editor showed is checked first. Out of archived, its
 * archived reason goes, since it no longer says why it is put away: the
 * event keeps it, and its undo archives it again with it. So a move out of
 * archived is made on the reason he saw too, when he says what it was.
 */
function moveStatus(t: Ticket, to: TicketStatus, saw: SawStatus, who: Who, at: number, reason?: string | null): Change | null {
  const cur = now(t);
  if (saw.status !== undefined && saw.status !== cur.status) throw changedSince(cur, "status", { label: "status", now: cur.status, saw: saw.status });
  const reasonNow = cur.archived_reason ?? "";
  if (saw.reason !== undefined && cur.status === "archived" && to !== "archived" && lf(saw.reason).trim() !== reasonNow) {
    throw changedSince(cur, "archived_reason", { label: "archived reason", now: reasonNow, saw: lf(saw.reason).trim() });
  }
  if (cur.status === to) return null;
  const leaving = cur.status === "archived" ? cur.archived_reason : null;
  const kept = to === "archived" ? (reason === undefined ? cur.archived_reason : reason) : cur.status === "archived" ? null : cur.archived_reason;
  getDb().run("UPDATE tickets SET status = ?, archived_reason = ?, updated_at = ? WHERE id = ?", [to, kept, at, cur.id]);
  recordStatusTransition(cur.id, cur.status, to, at);
  const undo: VerbCall =
    leaving !== null
      ? { verb: "ticket.archive", args: { ticket: cur.slug, reason: leaving, was: to } }
      : { verb: "ticket.status", args: { ticket: cur.slug, status: cur.status, was: to, ...(to === "archived" ? { "reason-was": kept ?? "" } : {}) } };
  const why = to === "archived" ? kept : leaving;
  return record(cur, "ticket.status", who, at, { from: cur.status, to, ...(why !== null ? { reason: why } : {}) }, undo);
}

// ── ticket.new ──────────────────────────────────────────────────────────────

/** The reason a new ticket's undo archives it with. */
export const UNDONE_NEW = "Undone: made by mistake.";

/** The project a new ticket is in: the one named, else the one whose folder this is, else the one to pick (v1's way, kept). */
async function projectOf(args: Args, ctx: VerbContext): Promise<string> {
  if (args.project !== undefined) return lookupProject(args.project as string).name;
  const here = ctx.cwd === null ? null : projectNameAt(ctx.cwd);
  if (here) return here;
  const atTerminal = ctx.interactive !== null && !ctx.interactive.json && process.stdin.isTTY === true;
  return (await pickProject({ verb: "create a ticket", isInteractive: atTerminal })).name;
}

const NEW_USAGE = 'Usage: devhq ticket new "<title>" [--description "..." | --description-file <path|->] [--project <name>]';

async function descriptionOf(args: Args, ctx: VerbContext): Promise<string> {
  const file = args["description-file"] as string | undefined;
  // A file is read where the command runs; over HTTP there is no such place, and the server's files are no one's to send.
  if (file !== undefined && ctx.cwd === null) throw new DevhqError("--description-file reads a file, so it works only at a terminal.", "USAGE", { field: "description-file" });
  const flags = { description: args.description as string | undefined, "description-file": file === undefined || file === "-" ? file : resolve(ctx.cwd!, file) };
  return (await descriptionFrom(flags, NEW_USAGE)) ?? "";
}

/**
 * Make a ticket: in its project, in the status named (else the inbox).
 * Its undo archives it, as devhq deletes no ticket (#37).
 */
export async function ticketNew(args: Args, ctx: VerbContext): Promise<VerbResult> {
  const status = checkStatus((args.status as string | undefined) ?? "inbox");
  if (status === "archived") throw new DevhqError("A new ticket can't start archived.", "USAGE", { field: "status" });
  const project = await projectOf(args, ctx);
  const description = await descriptionOf(args, ctx);
  const who = whoOf(ctx);
  const made = tx(() => {
    const ticket = createTicket({ project, title: asText("title", args.title as string), description, status });
    const change = record(ticket, "ticket.created", who, ctx.now(), { status }, {
      verb: "ticket.archive",
      args: { ticket: ticket.slug, reason: UNDONE_NEW, was: status },
    });
    return { ticket, ...change };
  });
  return { ticket: made.ticket, event: made.event, undo: made.undo };
}

// ── ticket.edit ─────────────────────────────────────────────────────────────

/** What the editor's buffer says each field is: v1's reading of it (an empty line clears a name or a reason). */
function bufferFields(text: string): { fields: Record<EditField, string>; titled: boolean; status: string | null } {
  const { meta, body } = parseTicketMarkdown(text);
  const sections = parseTicketBody(body);
  const line = (v: unknown) => (typeof v === "string" ? v : "");
  return {
    fields: {
      title: typeof meta.title === "string" ? meta.title : "",
      overview: sections.description,
      story: sections.story,
      requirements: sections.requirements,
      technical_details: sections.technical_details,
      blocked_reason: line(meta.blocked_reason),
      archived_reason: line(meta.archived_reason),
      assignee: line(meta.assignee),
      external_ref: line(meta.external_ref),
      is_epic: meta.is_epic === true ? "true" : "false",
    },
    titled: typeof meta.title === "string",
    status: typeof meta.status === "string" ? meta.status : null,
  };
}

export interface Edit extends Change {
  field: EditField | "status";
}

/**
 * Every field the editor changed, as one edit each, against what it
 * opened: one changed since is refused, and so is the whole save. A field
 * is changed when it reads otherwise than the buffer it opened did, read
 * back the same way: the buffer trims long text, so text he didn't touch
 * is no edit. A title line he took out leaves the title as it was, as v1
 * had it; one he emptied is refused. A status that isn't one is refused
 * too, where v1 dropped it without a word. An archived reason goes with a
 * move into or out of archived: into it, it is the archive's reason; out
 * of it, it goes, as ticket.status has it.
 */
function applyBuffer(opened: Ticket, text: string, who: Who, at: number): Edit[] {
  const shown = bufferFields(renderTicketMarkdown(opened)).fields;
  const { fields, titled, status } = bufferFields(text);
  if (!titled) fields.title = shown.title;
  const next = status === null ? opened.status : checkStatus(status);
  const moving = next !== opened.status;
  const withStatus = moving && (next === "archived" || opened.status === "archived");
  return tx(() => {
    const edits: Edit[] = [];
    for (const field of EDIT_FIELDS) {
      if (field === "archived_reason" && withStatus) continue;
      if (asText(field, fields[field]) === asText(field, shown[field])) continue;
      const change = editField(opened, field, fields[field], fieldText(opened, field), who, at);
      if (change) edits.push({ field, ...change });
    }
    // Only what he changed: a status he left as it opened is no edit, whatever it is now.
    const reason = next === "archived" ? asText("archived_reason", fields.archived_reason) || null : undefined;
    const moved = moving ? moveStatus(opened, next, { status: opened.status, reason: opened.archived_reason ?? "" }, who, at, reason) : null;
    if (moved) edits.push({ field: "status", ...moved });
    return edits;
  });
}

const refreshTitles = (opened: Ticket, ticket: Ticket) => () => {
  // Its workspace's primer names it.
  if (ticket.title !== opened.title) refreshPrimers([ticket.id]);
};

/** Change one field (`field`, `value`, and `was`, what the editor showed): ticket.edit as one write, which an undo makes. */
export function ticketEditField(args: Args, ctx: VerbContext): Written {
  const opened = getTicketBySlugOrThrow(args.ticket as string);
  if (args.field === undefined) throw new DevhqError(`Say which field: --field ${EDIT_FIELDS.join("|")}.`, "USAGE", { field: "field" });
  if (args.value === undefined) throw new DevhqError(`Give ${args.field as string} its new value: --value "<text>" ("" clears it).`, "USAGE", { field: "value" });
  const field = args.field as EditField;
  const change = tx(() => editField(opened, field, args.value as string, args.was as string | undefined, whoOf(ctx), ctx.now()));
  const edits: Edit[] = change ? [{ field, ...change }] : [];
  const ticket = getTicketById(opened.id)!;
  return { result: { ticket, edits, changed: edits.length > 0 }, after: refreshTitles(opened, ticket) };
}

/**
 * Change one field (ticketEditField), or, with none named, open the whole
 * ticket in $EDITOR, as v1 did, and make each change it saves, checked
 * against what it opened. A save that is refused keeps its file, and says
 * where.
 */
export async function ticketEdit(args: Args, ctx: VerbContext): Promise<VerbResult> {
  if (args.field !== undefined) {
    const w = ticketEditField(args, ctx);
    await w.after?.();
    return w.result;
  }
  const opened = getTicketBySlugOrThrow(args.ticket as string);
  if (args.value !== undefined || args.was !== undefined) throw new DevhqError(`Say which field: --field ${EDIT_FIELDS.join("|")}.`, "USAGE", { field: "field" });
  if (!ctx.interactive) throw new DevhqError("ticket edit with no --field opens an editor, so it runs only at a terminal.", "NOT_INTERACTIVE");
  const initial = renderTicketMarkdown(opened);
  const edited = editInEditor(initial, `${opened.slug}.md`, { stdout: ctx.interactive.json ? "stderr" : "stdout" });
  if (edited.text === initial) {
    rmSync(edited.path, { force: true });
    return { ticket: opened, edits: [], changed: false };
  }
  let edits: Edit[];
  try {
    edits = applyBuffer(opened, edited.text, whoOf(ctx), ctx.now());
  } catch (err) {
    if (!(err instanceof DevhqError)) throw err;
    // His edit isn't lost: the file stays, and the message says where.
    throw new DevhqError(`${err.message} Your edit is saved in ${edited.path}; run devhq ticket edit ${opened.slug} again to make it.`, err.code, err.detail);
  }
  rmSync(edited.path, { force: true });
  const ticket = getTicketById(opened.id)!;
  refreshTitles(opened, ticket)();
  return { ticket, edits, changed: edits.length > 0 };
}

// ── ticket.status, ticket.archive ───────────────────────────────────────────

/**
 * Auto-promote linked Chrome Canvas annotation threads (`open` / `acknowledged`)
 * to `done` when a ticket finishes. Uses the in-process hook when running inside
 * `devhq serve`, notifies running `devhq serve` over localhost RPC from CLI so
 * Chrome updates in real time, and falls back to updating the threads in
 * devhq.db directly when `devhq serve` is stopped or isn't this ledger's.
 * Best-effort: never fails the ticket status transition.
 */
async function promoteLinkedThreadsOnTicketDone(ticketSlug: string, ctx: VerbContext): Promise<void> {
  if (ctx.onTicketDone) {
    try {
      await ctx.onTicketDone(ticketSlug);
    } catch {
      // Never block or fail a ticket status update on Chrome bridge sync.
    }
    return;
  }

  // When this is the active devhqDir's ledger and `devhq serve` is running, promote via serve so Chrome updates live.
  if (resolve(dirname(dbPath())) === resolve(devhqDir()) && readServeInfo()) {
    try {
      const res = await callChromeRpc(
        "threads.ticket_done",
        resolveChromeCaller(ctx.cwd ?? process.cwd()),
        { ticket_slug: ticketSlug },
      );
      if (res.ok !== false) return;
    } catch {
      // Fall through to direct SQLite update when serve is unreachable.
    }
  }

  try {
    new ChromeThreadStore({ now: ctx.now }).markTicketThreadsDone(ticketSlug, ctx.now());
  } catch {
    // Best-effort offline promotion.
  }
}

/** His move of a ticket's status (T2: the status control, a Board drag, `devhq ticket status`). */
export function ticketStatus(args: Args, ctx: VerbContext): Written {
  const status = checkStatus(args.status as string);
  const t = getTicketBySlugOrThrow(args.ticket as string);
  const saw = { status: args.was as string | undefined, reason: args["reason-was"] as string | undefined };
  const { from, change } = tx(() => ({ from: now(t).status, change: moveStatus(t, status, saw, whoOf(ctx), ctx.now()) }));
  const movedToDone = change !== null && status === "done";
  return {
    result: { ticket: getTicketById(t.id)!, from, to: status, changed: change !== null, event: change?.event ?? null, undo: change?.undo ?? null },
    ...(movedToDone ? { after: () => promoteLinkedThreadsOnTicketDone(t.slug, ctx) } : {}),
  };
}

/** Put a ticket away, with why: v2's delete (#37). Its undo puts it back where it was. */
export function ticketArchive(args: Args, ctx: VerbContext): Written {
  const t = getTicketBySlugOrThrow(args.ticket as string);
  const given = args.reason === undefined ? null : lf(args.reason as string).trim() || null;
  const { from, change } = tx(() => ({ from: now(t).status, change: moveStatus(t, "archived", { status: args.was as string | undefined }, whoOf(ctx), ctx.now(), given) }));
  const ticket = getTicketById(t.id)!;
  return { result: { ticket, from, reason: ticket.archived_reason, changed: change !== null, event: change?.event ?? null, undo: change?.undo ?? null } };
}

// ── ticket.dep.add, ticket.dep.rm ───────────────────────────────────────────

const hasEdge = (from: number, on: number): boolean =>
  getDb().query("SELECT 1 FROM ticket_dependencies WHERE ticket_id = ? AND depends_on_id = ?").get(from, on) !== null;

/**
 * Make a ticket depend on another, or stop. A cycle and a ticket on itself
 * are refused (dependencies.ts). Neither carries `was`: the same edge again
 * changes nothing. An undo of one is refused once the edge was changed
 * again since (undo, below), so it never takes away an edge made later.
 */
const depending = (adding: boolean) =>
  function (args: Args, ctx: VerbContext): Written {
    const t = getTicketBySlugOrThrow(args.ticket as string);
    const on = getTicketBySlugOrThrow(args.on as string);
    const change = tx((): Change | null => {
      if (hasEdge(t.id, on.id) === adding) return null;
      if (adding) addDependency(t.id, on.id);
      else removeDependency(t.id, on.id);
      return record(t, adding ? "ticket.dep_added" : "ticket.dep_removed", whoOf(ctx), ctx.now(), { on: on.slug }, {
        verb: adding ? "ticket.dep.rm" : "ticket.dep.add",
        args: { ticket: t.slug, on: on.slug },
      });
    });
    return { result: { ticket: t.slug, on: on.slug, changed: change !== null, event: change?.event ?? null, undo: change?.undo ?? null } };
  };

export const ticketDepAdd = depending(true);
export const ticketDepRm = depending(false);

// ── ticket.rank ─────────────────────────────────────────────────────────────

/** A rank as `was` names it: the number, or "none" for a ticket never moved. */
export const rankText = (rank: number | null): string => (rank === null ? "none" : String(rank));

function rankOf(text: string, field: string): number | null {
  if (text.trim() === "none") return null;
  const n = Number(text);
  if (text.trim() === "" || !Number.isFinite(n)) throw new DevhqError(`--${field} is a ticket's rank, a number or none, not "${text}".`, "USAGE", { field });
  return n;
}

interface Placed {
  id: number;
  slug: string;
  rank: number | null;
}

/**
 * A number strictly between `lo` and `hi`, never a whole one; null when
 * none is left. A ticket never moved is placed by its id, a whole number,
 * and so is every ticket made later: a rank that is never whole ties with
 * none of them, now or later, so there is always room beside it.
 */
function pick(lo: number, hi: number): number | null {
  let m = lo + (hi - lo) / 2;
  while (Number.isInteger(m) && m > lo) m = lo + (m - lo) / 2;
  return m > lo && m < hi ? m : null;
}

/**
 * A rank just after `prev` and just before `next`, either end open. At the
 * end it stays below the next whole number, so a ticket made later still
 * comes after it, as a new ticket does after every other.
 */
function between(prev: Placed | undefined, next: Placed | undefined): number | null {
  if (prev && next) return pick(rankKey(prev), rankKey(next));
  if (prev) return pick(rankKey(prev), Math.floor(rankKey(prev)) + 1);
  return pick(rankKey(next!) - 1, rankKey(next!));
}

/** Every ticket in the one order: rank, else when it was made. */
const inOrder = (): Placed[] => (getDb().query("SELECT id, slug, rank FROM tickets").all() as Placed[]).sort((a, b) => rankKey(a) - rankKey(b) || a.id - b.id);

/**
 * Number every ticket again in `order`, keeping it, when no number is left
 * between two: each one whose rank changes gets its event, so none changes
 * unseen (a page holding its old rank is refused, and says so), but
 * `moving`, whose own event says where it went. The new ranks, by id.
 */
function renumber(order: readonly Placed[], moving: number, who: Who, at: number): Map<number, number> {
  const ranks = new Map(order.map((x, i) => [x.id, i + 0.5]));
  const set = getDb().prepare("UPDATE tickets SET rank = ? WHERE id = ?");
  for (const x of order) {
    const to = ranks.get(x.id)!;
    // The one being moved has its own event.
    if (x.rank === to || x.id === moving) continue;
    set.run(to, x.id);
    const t = getTicketById(x.id)!;
    appendEvent({ kind: "ticket.ranked", actor: who.actor, actor_ref: who.actorRef, project: t.project, ticket_id: t.id, data: { from: x.rank, to, renumbered: true }, at });
  }
  return ranks;
}

/**
 * Put a ticket just before or just after another, in the one order of every
 * ticket (rank, else when it was made): so it is next to that ticket in any
 * column or group that holds both. Or, with `at`, give it that rank: how
 * its undo puts it back where it was, whatever moved around it since. Its
 * new rank is between its new neighbours'; when no number is left there,
 * every ticket is numbered again, each with its event.
 *
 * `was` is its rank as he saw it, and `anchor-was` the other ticket's: a
 * drag made on a place that changed since is refused, so a second tab
 * can't put it somewhere he never chose.
 */
export function ticketRank(args: Args, ctx: VerbContext): Written {
  const before = args.before as string | undefined;
  const after = args.after as string | undefined;
  const at = args.at === undefined ? undefined : rankOf(args.at as string, "at");
  if ([before, after, at].filter((x) => x !== undefined).length !== 1) {
    throw new DevhqError("Say where it goes: --before <ticket> or --after <ticket>, one of them.", "USAGE", { field: "before" });
  }
  const anchorField = before === undefined ? "after" : "before";
  const anchorSlug = before ?? after;
  if (args["anchor-was"] !== undefined && anchorSlug === undefined) throw new DevhqError("--anchor-was goes with --before or --after.", "USAGE", { field: "anchor-was" });
  const t = getTicketBySlugOrThrow(args.ticket as string);
  const seen = anchorSlug === undefined ? null : getTicketBySlugOrThrow(anchorSlug);
  if (seen?.id === t.id) throw new DevhqError("A ticket can't go before or after itself.", "USAGE", { field: anchorField });
  const saw = args.was === undefined ? undefined : rankOf(args.was as string, "was");
  const anchorSaw = args["anchor-was"] === undefined ? undefined : rankOf(args["anchor-was"] as string, "anchor-was");
  const who = whoOf(ctx);
  const when = ctx.now();
  const done = tx(() => {
    const cur = now(t);
    // A rank is a number between its neighbours', and means nothing quoted.
    if (saw !== undefined && saw !== cur.rank) throw changedSince(cur, "rank", { said: `${cur.slug} was moved since you looked.` });
    const all = inOrder();
    const here = all.findIndex((x) => x.id === cur.id);
    const old = { prev: all[here - 1], next: all[here + 1] };
    const others = all.filter((x) => x.id !== cur.id);
    let rank: number | null;
    let ranks: Map<number, number> | null = null;
    if (at !== undefined) {
      if (at === cur.rank) return { rank: cur.rank, change: null };
      rank = at;
    } else {
      // The other ticket as it is inside the write: one removed since is refused, never a place guessed.
      const anchor = getTicketById(seen!.id);
      if (!anchor) throw new DevhqError(`${seen!.slug} was deleted since you looked. Nothing was saved.`, "TICKET_NOT_FOUND", { field: anchorField });
      if (anchorSaw !== undefined && anchorSaw !== anchor.rank) throw changedSince(anchor, anchorField, { said: `${anchor.slug} was moved since you looked.` });
      const i = others.findIndex((x) => x.id === anchor.id) + (before === undefined ? 1 : 0);
      const [prev, next] = [others[i - 1], others[i]];
      if (prev?.id === old.prev?.id && next?.id === old.next?.id) return { rank: cur.rank, change: null };
      rank = between(prev, next);
      if (rank === null) {
        ranks = renumber([...others.slice(0, i), cur, ...others.slice(i)], cur.id, who, when);
        rank = ranks.get(cur.id)!;
      }
    }
    getDb().run("UPDATE tickets SET rank = ? WHERE id = ?", [rank, cur.id]);
    // Back where it was: its rank before, which places it as it was among every ticket that hasn't moved since.
    // Numbered again, that is a rank between its old neighbours' new ones.
    const renumbered = (x: Placed | undefined) => x && { ...x, rank: ranks!.get(x.id)! };
    const back = ranks ? (between(renumbered(old.prev), renumbered(old.next)) ?? cur.rank) : cur.rank;
    const change = record(cur, "ticket.ranked", who, when, { ...(at !== undefined ? { at } : before === undefined ? { after } : { before }), from: cur.rank, to: rank }, {
      verb: "ticket.rank",
      args: { ticket: cur.slug, at: rankText(back), was: rankText(rank) },
    });
    return { rank, change };
  });
  return {
    result: {
      ticket: t.slug,
      ...(at !== undefined ? { at: rankText(at) } : before === undefined ? { after } : { before }),
      rank: done.rank,
      changed: done.change !== null,
      event: done.change?.event ?? null,
      undo: done.change?.undo ?? null,
    },
  };
}

// ── undo ────────────────────────────────────────────────────────────────────

/** What an event changed, as undo compares it with later events: a ticket's field, status, place or an edge; a view. */
function aspectsOf(e: EventRow): string[] {
  const d = dataOf(e);
  const t = (aspect: string) => `ticket ${e.ticket_id} ${aspect}`;
  switch (e.kind) {
    // A new ticket's undo archives it.
    case "ticket.created":
    case "ticket.status":
      return [t("status"), t("archived_reason")];
    case "ticket.edited":
      return typeof d.field === "string" ? [t(d.field)] : [];
    case "ticket.noted":
      return [t("technical_details")];
    case "ticket.ranked":
      return [t("rank")];
    case "ticket.dep_added":
    case "ticket.dep_removed":
      return [t(`on ${String(d.on)}`)];
    case "view.saved":
    case "view.moved":
      return [`view ${String(d.view)}`];
    case "view.removed":
      return [`view ${String((d.view as ViewRecord | undefined)?.id)}`];
    default:
      return [];
  }
}

/**
 * The refusal of an undo whose change was changed again since: a later
 * event on the same field, status, place, edge or view, that isn't
 * itself taken back by an undo after it. Each change's own `was` catches a
 * change v1 made, which writes no event; this catches one that put back
 * the value it saw (a dependency taken out and made again is the later
 * one's), so an undo never takes away a change made after it.
 */
function changedAfter(e: EventRow): DevhqError | null {
  const mine = new Set(aspectsOf(e));
  if (mine.size === 0) return null;
  const after = (e.ticket_id === null
    ? getDb().query("SELECT * FROM events WHERE id > ? AND kind LIKE 'view.%' ORDER BY id DESC").all(e.id)
    : getDb().query("SELECT * FROM events WHERE id > ? AND ticket_id = ? ORDER BY id DESC").all(e.id, e.ticket_id)) as EventRow[];
  const later = after.filter((x) => aspectsOf(x).some((a) => mine.has(a)));
  const ids = new Set(later.map((x) => x.id));
  const takenBack = new Set<number>();
  // Newest first: an undo that stands takes back the change it names; one taken back itself does nothing.
  const since = later.find((x) => {
    if (takenBack.has(x.id)) return false;
    const undoes = dataOf(x).undoes;
    if (typeof undoes === "number" && ids.has(undoes)) {
      takenBack.add(undoes);
      return false;
    }
    return true;
  });
  if (!since) return null;
  const said = `#${since.id} changed it again after #${e.id}, so undoing #${e.id} would undo that too. Nothing was changed.`;
  if (e.ticket_id === null) return new DevhqError(`That view changed since: ${said}`, "VIEW_CHANGED", { hint: "devhq view list shows it as it is now." });
  const slug = getTicketById(e.ticket_id)?.slug ?? `ticket ${e.ticket_id}`;
  return new DevhqError(`${slug} changed since: ${said}`, "TICKET_CHANGED", { hint: "Look at it again, and make your change on what is there now." });
}

/** An event that can be undone now, or the refusal saying why not. */
function undoable(id: number): EventRow & { undo: string } {
  const e = getEvent(id);
  if (!e) throw new DevhqError(`There is no event #${id}.`, "EVENT_NOT_FOUND");
  if (!e.undo) {
    const undone = dataOf(e).undone !== undefined;
    throw new DevhqError(undone ? `Event #${id} has been undone already.` : `Event #${id} (${e.kind}) has nothing to undo.`, undone ? "ALREADY_UNDONE" : "NOTHING_TO_UNDO");
  }
  return e as EventRow & { undo: string };
}

export interface UndoVerbs {
  /** The undo call as one write (Verb.change), or null for one that isn't. */
  writerOf(call: VerbCall): ((ctx: VerbContext) => Written) | null;
}

/**
 * Take back what an event did: the call it holds, as `ctx` says who, once.
 * The call, its event, and the mark that the event is undone are one
 * write, made only while the event is still to undo: two undos at once
 * take it back once, and a crash leaves it as it was or wholly undone. The
 * call's own checks hold (an edit's `was`), and so does changedAfter, so
 * what changed since is refused, not overwritten. The events the call
 * writes name the one they undo.
 */
export async function undoEvent(args: Args, ctx: VerbContext, verbs: UndoVerbs): Promise<VerbResult> {
  const id = args.event as number;
  const first = undoable(id);
  const undone = JSON.parse(first.undo) as VerbCall;
  const write = verbs.writerOf(undone);
  if (!write) throw new DevhqError(`Event #${id}'s undo, ${undone.verb}, isn't one devhq can make once.`, "NOTHING_TO_UNDO");
  const done = tx(() => {
    const e = undoable(id);
    if (e.undo !== first.undo) throw new DevhqError(`Event #${id} changed while it was being undone. Nothing was changed.`, "ALREADY_UNDONE");
    const refused = changedAfter(e);
    if (refused) throw refused;
    const before = latestEventId();
    const w = write(ctx);
    getDb().run("UPDATE events SET data = json_set(data, '$.undoes', ?) WHERE id > ?", [id, before]);
    // A seen mark's undo removes its event: then there is nothing left to mark.
    if (getEvent(id)) recordUndone(id, { at: ctx.now(), actor: ctx.actor });
    return w;
  });
  await done.after?.();
  return { event: id, kind: first.kind, ticket: first.ticket_id, undone, result: done.result };
}
