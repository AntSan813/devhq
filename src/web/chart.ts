/**
 * The Chart at /chart and /chart/view/:id (ui-spec 2.2): his saved views
 * with their counts, the view's filters as chips, its grouping and sort,
 * Table or Board, a ticket's title and status edited in place, tickets
 * moved between statuses and places, and "+ Ticket". Its live
 * region is a pure function of a ChartView, and is what GET
 * /region/chart.rows (a view its address writes) or /region/chart.view.<id>
 * (a saved one) returns.
 *
 * Every control is a link or a form, so all of it works with scripts off
 * (F1, I2): a drag's plain equivalent is the row's status select or its
 * Edit fold (up one, down one). The script adds drag and drop,
 * posts without a reload, and the toast's Undo (C3). Each form carries
 * what its editor showed (`was`), so a change made on what is no longer
 * there is refused, and the refusal is said beside its field (A7).
 *
 * Addresses: bare /chart is the Chart link's, and opens the first view in
 * his list (C7, routes.ts); /chart with a query is a view its address
 * writes (views.ts), never bare; a saved view is /chart/view/:id. A change
 * made on a saved view leads to /chart with the view's address changed and
 * `from` naming the view it came from, so Save view can offer to save over
 * it. Nothing is saved silently (C2).
 * What an address says beyond its view (`from`, what an action said) is
 * believed only as the server signed it, so one made by hand only filters.
 *
 * Document order is phone order (R9): a row's title and its sub-lines
 * come first, then slug and status, then the agent and the time. On the
 * desk the cells take their columns by grid area, and on the phone every
 * cell names its place, so one that is omitted moves nothing (R10).
 */
import type { Chart, ChartGroup, ChartRow } from "../core/chart";
import { HARNESSES } from "../core/harness-id";
import { dataOf, type EventRow } from "../core/ledger/events";
import { startable, type Card } from "../core/needs";
import { WORDS, type StateWord } from "../core/state-words";
import { rankText } from "../core/ticket-verbs";
import { STATUS_ROUTE, type TicketStatus } from "../core/tickets";
import { DEFAULT_VIEW, FILTER_KEYS, GROUP_BYS, parseViewQuery, VIEW_COLUMNS, VIEW_KEYS, VIEW_SORTS, viewQuery, type GroupBy, type ViewColumn, type ViewSort, type ViewSpec } from "../core/views";
import { DevhqError } from "../ui";
import { cls, html, raw, type Html } from "./html";
import { DOWN_ONE, moveName } from "./moves";
import { idOf, peekHref, PENNANT, since, stateWord, STATUS_WORD, statusHeading, tasksHref, threadsBadge, when, WORD_MEANING } from "./parts";
import { bannersRegion, page, signalAttrs } from "./shell";
import { signature, signs } from "./sign";
import type { Frame } from "./view";

// ── The address ─────────────────────────────────────────────────────────────

/** The filters a view's address names, without their `not-`. */
const FILTERS = FILTER_KEYS.filter((k) => !k.startsWith("not-"));

/** The filter form's "is" or "is not" for a filter (`how-status=not`): the page's, read into the view's address. */
const howKey = (field: string) => `how-${field}`;

/** What an action's redirect said, under these keys: its toast, or a refusal, the form and field it was about, and what he had sent. */
const SAID_KEYS: readonly string[] = ["done", "event", "why", "field", "form", "value", "n-title", "n-project", "n-status", "v-name"];

/**
 * Keys of the Chart's address that are the page's, not the view's: where
 * a changed view came from, the filter form's own fields, and what an
 * action's redirect said with its signature.
 */
export const CHART_PAGE_KEYS: readonly string[] = ["from", "apply", ...SAID_KEYS, "sig", ...FILTERS.map(howKey)];

/** What its script takes out of the address once the page has said it (shell.ts said): what an action said and its signature, never a key of the view's. */
export const CHART_SAID: readonly string[] = [...SAID_KEYS, "sig"];

// ── What only the server writes there ───────────────────────────────────────
// An address is anyone's to write, so what it says beyond the view is
// believed only when the server signed it (sign.ts): what an action said,
// the saved view a change came from, and the Undo a toast offers. An
// address made by hand can only filter (the S4-F review's 9).

/** Long enough that none is guessed, short enough for an address. */
const SIG_LENGTH = 16;

const saidParts = (said: Readonly<Record<string, string>>) => ["chart.said", SAID_KEYS.filter((k) => said[k] !== undefined).map((k) => [k, said[k]])];

/** What an action's redirect says, with its signature (`sig`) over what it said, so the page it goes to believes it. */
export function sealed(said: Readonly<Record<string, string>>): Record<string, string> {
  return { ...said, sig: signature(saidParts(said), SIG_LENGTH) };
}

/** What an address says an action said, when the server signed it: otherwise nothing. */
export function saidOf(q: URLSearchParams): Readonly<Record<string, string>> | null {
  const said = Object.fromEntries(SAID_KEYS.flatMap((k) => (q.get(k) === null ? [] : [[k, q.get(k)!]])));
  return Object.keys(said).length > 0 && signs(q.get("sig"), saidParts(said), SIG_LENGTH) ? said : null;
}

/** How an address names the saved view a change came from: its id and signature, so only the page's own links and forms name it. */
const fromText = (id: number): string => `${id}.${signature(["chart.from", id], SIG_LENGTH)}`;

/** The saved view an address's `from` names, when the server wrote it. */
export function fromOf(text: string | null): number | null {
  const m = /^([1-9]\d{0,15})\.([A-Za-z0-9_-]+)$/.exec(text ?? "");
  return m && signs(m[2], ["chart.from", Number(m[1])], SIG_LENGTH) ? Number(m[1]) : null;
}

/** The filter form's values as the view's address writes them: a filter marked "is not" is its not-<filter>. */
function asView(params: URLSearchParams): URLSearchParams {
  const out = new URLSearchParams();
  for (const [k, v] of params) {
    if (k.startsWith("how-")) continue;
    out.append(FILTERS.includes(k) && params.get(howKey(k)) === "not" ? `not-${k}` : k, v);
  }
  return out;
}

/** The view a page's address names, or the default one with why, when it names a filter or a value no view has. */
export function chartSpecOf(params: URLSearchParams): { spec: ViewSpec; bad: string | null } {
  try {
    return { spec: parseViewQuery(asView(params), { ignore: CHART_PAGE_KEYS }), bad: null };
  } catch (err) {
    if (!(err instanceof DevhqError)) throw err;
    return { spec: DEFAULT_VIEW, bad: err.message };
  }
}

/**
 * A view's address on the Chart: its one form (viewQuery), and the saved
 * view it came from. Never bare /chart, which opens his first saved view
 * (C7): the built default, which viewQuery writes as nothing, names its
 * grouping, so it stays a view he can reach while he has saved ones.
 */
export function chartAddress(spec: ViewSpec, from: number | null = null): string {
  const q = [viewQuery(spec), from === null ? "" : `from=${fromText(from)}`].filter(Boolean).join("&");
  return `/chart?${q || `group=${DEFAULT_VIEW.group}`}`;
}

/** The saved view's address. */
export const savedAddress = (id: number): string => `/chart/view/${id}`;

/** Where the Chart link lands (C7): the first view in his list; with none saved, the built default at bare /chart. */
export const chartHome = (views: readonly { id: number }[]): string => (views.length > 0 ? savedAddress(views[0].id) : "/chart");

/**
 * The page a form came from, as its `back` field names it: the Chart's own
 * address and nothing else, as its path, and the view's keys and `from`,
 * never what an earlier action said there. Anything else is /chart.
 */
export function chartBack(text: unknown): { path: string; keep: Record<string, string> } {
  const m = typeof text === "string" ? /^(\/chart(?:\/view\/\d+)?)(?:\?([^#]*))?$/.exec(text) : null;
  if (!m) return { path: "/chart", keep: {} };
  const keep: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(m[2] ?? "")) {
    if (k === "from" || VIEW_KEYS.includes(k)) keep[k] = keep[k] === undefined ? v : `${keep[k]},${v}`;
  }
  return { path: m[1], keep };
}

// ── Regions ─────────────────────────────────────────────────────────────────

/** A view its address writes is chart.rows; a saved one chart.view.<id>, since its address has no query to fetch it by. */
export const chartRegionName = (savedId: number | null): string => (savedId === null ? "chart.rows" : `chart.view.${savedId}`);

/** The Chart region a name is: the banners, or the rows of a view (`saved` its id, or null for one its address writes). */
export function parseChartRegion(name: string): { banners: true } | { banners: false; saved: number | null } | null {
  if (name === "chart.banners") return { banners: true };
  if (name === "chart.rows") return { banners: false, saved: null };
  const m = /^chart\.view\.([1-9]\d*)$/.exec(name);
  return m ? { banners: false, saved: Number(m[1]) } : null;
}

export const isChartRegion = (name: string): boolean => parseChartRegion(name) !== null;

// ── The view ────────────────────────────────────────────────────────────────

/** What an action said, as its toast: the text and, when it can be taken back, the Undo form's action. */
export interface ChartFlash {
  text: string;
  undo: string | null;
}

/**
 * A change refused with scripts off: which form sent it (`t:<slug>:<what>`
 * a row's status, title or place, `new` + Ticket, `add:<group>` or
 * `add:foot:<group>` a group's add form, `save` Save view, `this` the saved view's own, `undo` a
 * toast's Undo), the field it was about, what he had sent, and why. A form
 * on the page shows again with what he sent and the reason beside the
 * field (A7); any other is said in the toast.
 */
export interface ChartRefused {
  form: string;
  field: string | null;
  why: string;
  sent: Readonly<Record<string, string>>;
}

export interface ChartView {
  chart: Chart;
  frame: Frame;
  now: number;
  gen: number;
  /** The saved view its address named; null at /chart. */
  savedId: number | null;
  /** The saved view a changed view came from (?from=): what Save over saves. */
  from: { id: number; name: string } | null;
  /** The page's own address: where each form comes back to. */
  here: string;
  /** Why its address named no view, said above the default view. */
  bad: string | null;
  /** The saved view its address named is gone: said above the default view. */
  gone: boolean;
  flash: ChartFlash | null;
  refused: ChartRefused | null;
}

/** The saved view a change made here comes from: this one, or the one this came from; none for a view that was removed. */
const fromId = (v: ChartView): number | null => (v.gone ? null : (v.savedId ?? v.from?.id ?? null));

/** The address of the view `spec`, from this page: a change on a saved view keeps where it came from. */
const linkTo = (v: ChartView, spec: ViewSpec): string => chartAddress(spec, fromId(v));

// ── Toasts ──────────────────────────────────────────────────────────────────

/** Names an event's toast reads: a ticket's slug, or a view's name, by id. */
export interface ToastNames {
  slug(ticketId: number | null): string;
  view(id: number): string;
}

/** What a change on the Chart says in its toast, from the event that records it, so a redirect says what the script would. */
export function chartToast(e: EventRow, names: ToastNames): string {
  const d = dataOf(e);
  const slug = names.slug(e.ticket_id);
  switch (e.kind) {
    case "ticket.status":
      // As its column heads it: "to To do" reads, "to to do" doesn't.
      return `Moved ${slug} to ${STATUS_ROUTE.includes(d.to as TicketStatus) ? statusHeading(d.to as TicketStatus) : String(d.to)}.`;
    case "ticket.edited":
      return d.field === "title" ? `Renamed ${slug}.` : `Changed ${slug}.`;
    case "ticket.ranked":
      return `Moved ${slug}.`;
    case "ticket.created":
      return `Made ${slug}.`;
    case "view.saved":
      return d.made === true ? `Saved the view ${String(d.name)}.` : d.restored !== undefined ? `The view ${String(d.name)} is back.` : `Saved over the view ${String(d.name)}.`;
    case "view.removed":
      return `Removed the view ${String((d.view as { name?: string } | undefined)?.name ?? "")}.`;
    case "view.moved":
      return `Moved the view ${names.view(Number(d.view))} to place ${String(d.to)}.`;
    default:
      return "Done.";
  }
}

/**
 * A change made on the Chart, as its event records it: a status set (never
 * to archived, which takes a reason, on its page), a title, a place, a
 * ticket made, a view saved, removed or moved; never the events
 * an undo wrote. Only these are toasted, and only these does its Undo
 * take back (the S4-F review's 1).
 */
export function isChartChange(e: EventRow): boolean {
  const d = dataOf(e);
  if (d.undoes !== undefined) return false;
  switch (e.kind) {
    case "ticket.status":
      return d.to !== "archived";
    case "ticket.edited":
      return d.field === "title";
    case "ticket.ranked":
    case "ticket.created":
    case "view.saved":
    case "view.removed":
    case "view.moved":
      return true;
    default:
      return false;
  }
}

const undoParts = (id: number) => ["chart.undo", id];

/** The Undo form's action for a change that can be taken back (C3), signed: the Chart's Undo takes back only what it offered. */
export const undoAction = (e: Pick<EventRow, "id" | "undo">): string | null => (e.undo ? `/chart/undo/${e.id}?k=${signature(undoParts(e.id), SIG_LENGTH)}` : null);

/** Whether the Chart offered the Undo of event `id`: its action's `k` is the server's. */
export const undoOffered = (id: number, k: string | null): boolean => signs(k, undoParts(id), SIG_LENGTH);

// ── Labels ──────────────────────────────────────────────────────────────────

const GROUP_LABEL: Readonly<Record<GroupBy, string>> = { project: "Project", status: "Status", none: "Nothing" };
const SORT_LABEL: Readonly<Record<ViewSort, string>> = { rank: "Your order", activity: "Last active", created: "Newest" };
const COLUMN_LABEL: Readonly<Record<ViewColumn, string>> = { slug: "Ticket", title: "Title", status: "Status", agent: "Agent", where: "Where", pr: "PR", activity: "Active" };
/** Each column's cell, by class, and its width on the desk (R3: pixels, the title takes the rest inside the 900 px sheet). */
const COLUMN_CELL: Readonly<Record<ViewColumn, { cell: string; width: string }>> = {
  slug: { cell: "c-slug", width: "104px" },
  title: { cell: "c-title", width: "minmax(0,1fr)" },
  status: { cell: "c-status", width: "116px" },
  agent: { cell: "c-agent", width: "132px" },
  where: { cell: "c-where", width: "64px" },
  pr: { cell: "c-pr", width: "56px" },
  // "Sat 23:36" on one line (P1-8).
  activity: { cell: "c-upd", width: "72px" },
};

/** Where's width in a view no row of which has a machine: room for its heading alone (P1-8). */
const WHERE_EMPTY_WIDTH = "44px";

const FILTER_LABEL: Readonly<Record<string, string>> = {
  status: "Status",
  project: "Project",
  agent: "Agent",
  harness: "Harness",
  machine: "Machine",
  filed: "Filed by",
  pr: "Pull request",
  waits: "Waits on another",
};

/** What a filter's value reads as. */
function valueLabel(field: string, value: string): string {
  switch (field) {
    case "status":
      return STATUS_WORD[value as TicketStatus] ?? value;
    case "agent":
      return value === "none" ? "no agent" : (WORDS[value as StateWord]?.text ?? value);
    case "filed":
      return value === "agent" ? "an agent" : value;
    default:
      return value;
  }
}

/** The values a filter can take, as its form offers them: a closed set, or the names the tickets hold, and any it names already. */
function valuesOf(c: Chart, field: string, chosen: readonly string[]): string[] {
  const offered = ((): string[] => {
    switch (field) {
      case "status":
        return [...STATUS_ROUTE];
      case "agent":
        return [...(Object.keys(WORDS) as StateWord[]), "none"];
      case "harness":
        return [...HARNESSES];
      case "filed":
        return ["you", "agent"];
      case "pr":
      case "waits":
        return ["yes", "no"];
      case "project":
        return [...new Set([...c.held.projects, ...c.projects])].sort();
      case "machine":
        return c.held.machines;
      default:
        return [];
    }
  })();
  return [...offered, ...chosen.filter((x) => !offered.includes(x))];
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** A group's name, as its header says it; null for a view grouped by nothing. */
function groupName(g: ChartGroup): string | null {
  if (g.status) return statusHeading(g.status);
  return g.project;
}

/** A count for a screen reader beside its number. */
const countSaid = (n: number): Html => html`<span class="n"><span class="sr">, </span>${n}<span class="sr"> ${n === 1 ? "ticket" : "tickets"}</span></span>`;

// ── Fields and their refusals (A7) ──────────────────────────────────────────

/** The refusal of the form `form`, when it is the one he sent. */
const refusedAt = (v: ChartView, form: string): ChartRefused | null => (v.refused && v.refused.form === form ? v.refused : null);

/** A row's forms, each a refusal's `t:<slug>:<what>`: its status and title, each refused beside its one field, and its place, in its Edit fold. */
export type RowForm = "status" | "title" | "rank";

/** The field each row form's refusal is said beside, whatever the verb named (`was` is no field he can fix); none for its place. */
export const ROW_FIELD: Readonly<Record<RowForm, string | null>> = { status: "status", title: "value", rank: null };

export const rowFormId = (slug: string, what: RowForm): string => `t:${slug}:${what}`;

/** How a row's forms write what they showed of a ticket (`was`): its status, its title, its place. */
export function shownWas(what: RowForm, t: { status: string; title: string; rank: number | null }): string {
  switch (what) {
    case "status":
      return t.status;
    case "title":
      return t.title;
    case "rank":
      return rankText(t.rank);
  }
}

/** Whether the view draws a row's status form: a board's every card does, a table's rows with the Status column. */
const drawsStatus = (spec: ViewSpec): boolean => spec.kind === "board" || spec.columns.includes("status");

/** Whether the form a refusal came from is on this page, to say it beside its field; otherwise the toast says it. */
function formDrawn(v: ChartView, form: string): boolean {
  if (!v.frame.canChange) return false;
  if (form === "new") return true;
  if (form === "save") return v.chart.saved === null;
  if (form === "this") return v.savedId !== null && !v.gone && v.chart.saved !== null;
  if (form.startsWith("add:foot:")) return v.chart.spec.kind === "board" && v.chart.groups.some((g) => g.key === form.slice(9) && takesTickets(g));
  if (form.startsWith("add:")) return v.chart.groups.some((g) => g.key === form.slice(4) && takesTickets(g));
  const row = /^t:(.+):([a-z]+)$/.exec(form);
  if (!row || !v.chart.groups.some((g) => g.rows.some((r) => r.ticket.slug === row[1]))) return false;
  return row[2] !== "status" || drawsStatus(v.chart.spec);
}

const errId = (formId: string) => `e-${formId}`;

/** The line saying why, beside the field it is about (A7). */
const errLine = (formId: string, why: string): Html => html`<p class="err" id="${errId(formId)}" role="alert">${why}</p>`;

/** A form's fields with its refusal beside the one it was about, or at the end when it was about none of them. */
function fieldsWith(formId: string, refused: ChartRefused | null, fields: readonly { name: string; control: Html }[]): Html {
  const at = refused ? fields.findIndex((f) => f.name === refused.field) : -1;
  return html`${fields.map((f, i) => html`${f.control}${i === at && errLine(formId, refused!.why)}`)}${refused && at === -1 && errLine(formId, refused.why)}`;
}

/** aria-describedby for the field its form's refusal is about. */
const describedBy = (formId: string, refused: ChartRefused | null, name: string): Html =>
  refused && refused.field === name ? raw(` aria-describedby="${errId(formId)}"`) : raw("");

const hidden = (name: string, value: string): Html => html`<input type="hidden" name="${name}" value="${value}">`;

const options = (values: readonly { value: string; label: string }[], chosen: string): Html =>
  html`${values.map((o) => html`<option value="${o.value}"${o.value === chosen ? raw(" selected") : ""}>${o.label}</option>`)}`;

// ── A ticket's controls ─────────────────────────────────────────────────────

/** Statuses a ticket can be moved to here: every one but archived, which is put away with its reason on its own page; archived too when it is there. */
const statusChoices = (status: TicketStatus) => STATUS_ROUTE.filter((s) => s !== "archived" || status === "archived").map((s) => ({ value: s, label: STATUS_WORD[s] }));

/** The ticket's status, edited in place: a select that posts ticket.status with what it showed (T2, C3). The script posts it as it changes. */
function statusForm(v: ChartView, r: ChartRow): Html {
  const t = r.ticket;
  const id = `st-${idOf(t.slug)}`;
  const mine = refusedAt(v, rowFormId(t.slug, "status"));
  return html`<form class="st" method="post" action="/chart/t/${encodeURIComponent(t.slug)}/status" data-chart data-auto>${hidden("was", t.status)}${hidden("back", v.here)}<label class="sr" for="${id}">Status of ${t.slug}</label>${fieldsWith(id, mine, [
    {
      name: "status",
      control: html`<select id="${id}" name="status"${describedBy(id, mine, "status")}>${options(statusChoices(t.status), mine?.sent.value ?? t.status)}</select><button type="submit" class="btn sm ghost set">Set</button>`,
    },
  ])}</form>`;
}

interface Neighbours {
  prev: ChartRow | undefined;
  next: ChartRow | undefined;
}

/**
 * The row's Edit fold (T1: the title is the one field edited here; every
 * other field on its own page): its title, and, in a view sorted by his
 * order, up one and down one, the plain equivalents of a drag (I2). Each a
 * form posting with what it showed.
 */
function editFold(v: ChartView, r: ChartRow, nav: Neighbours): Html {
  const t = r.ticket;
  const key = idOf(t.slug);
  const action = (what: string) => `/chart/t/${encodeURIComponent(t.slug)}/${what}`;
  const forTitle = refusedAt(v, rowFormId(t.slug, "title"));
  const forPlace = refusedAt(v, rowFormId(t.slug, "rank"));
  const titleId = `ti-${key}`;
  const place = (dir: "before" | "after", other: ChartRow, label: string) =>
    html`<form class="mv" method="post" action="${action("rank")}" data-chart data-move="${dir === "before" ? "up" : "down"}">${hidden(dir, other.ticket.slug)}${hidden("was", rankText(r.rank))}${hidden("anchor-was", rankText(other.rank))}${hidden("back", v.here)}<button type="submit" class="btn sm ghost">${label}</button></form>`;
  const ordered = v.chart.spec.sort === "rank" && (nav.prev || nav.next);
  return html`<details class="ed" data-key="ed-${t.slug}"${forTitle || forPlace ? raw(" open") : ""}><summary class="lnk">Edit<span class="sr"> ${t.slug}</span></summary>
  <form class="ed-f" method="post" action="${action("title")}" data-chart>${hidden("was", t.title)}${hidden("back", v.here)}${fieldsWith(titleId, forTitle, [
    {
      name: "value",
      control: html`<label for="${titleId}">Title</label><span class="ed-row"><input id="${titleId}" name="value" value="${forTitle?.sent.value ?? t.title}" required autocomplete="off"${describedBy(titleId, forTitle, "value")}><button type="submit" class="btn sm">Save</button></span>`,
    },
  ])}</form>
  ${ordered && html`<div class="ed-place" role="group" aria-label="Its place">${nav.prev && place("before", nav.prev, moveName("ticket.rank"))}${nav.next && place("after", nav.next, DOWN_ONE)}</div>`}
  ${forPlace && errLine(`ed-${key}`, forPlace.why)}
</details>`;
}

// ── Rows ────────────────────────────────────────────────────────────────────

/** What waits on him about the ticket, as a line beneath its title. A blocked or failing agent says so in its own cell (C1). */
export function cardLine(c: Card, now: number): Html | null {
  switch (c.kind) {
    case "review":
      return html`<small>${c.count > 1 ? `${c.count} review comments are waiting` : "a review is waiting"}</small>`;
    case "finished":
      return html`<small>finished, not looked at yet</small>`;
    case "died":
      if (c.what.cause === "service") return html`<small class="why">its ${c.what.service} service died${c.at !== null && html` ${since(c.at, now)} ago`}</small>`;
      if (c.what.cause === "lost" && c.session?.terminal === null) return html`<small class="why">its agent's terminal was lost</small>`;
      return null;
    case "blocked":
      return null;
  }
}

/** Beneath the title (C1): why it is blocked, what it waits on, who filed it, what waits on him. */
function subLines(r: ChartRow, now: number): Html {
  const far = r.agent?.session.reach === "out-of-reach";
  return html`${[
    r.blockedReason && html`<small class="why">Blocked: ${r.blockedReason}</small>`,
    r.waitsOn.length > 0 && html`<small>waits on <span class="typed">${r.waitsOn.join(", ")}</span></small>`,
    r.filedBy && html`<small>filed by an agent${r.filedBy.run === null ? "" : ` (run ${r.filedBy.run})`}${r.filedBy.reason ? `: ${r.filedBy.reason}` : ""}</small>`,
    ...r.cards.map((c) => cardLine(c, now)),
    // V8, 1.4: said where the row is, never in a banner; devhq doesn't know since when.
    far && html`<small>${r.agent!.session.machine} out of reach</small>`,
  ]}`;
}

/** Its workspace, where work is under way that no agent devhq sees is doing (a subagent run outside Herdr): its branch, and where it is in the tip. */
function workspaceTag(ws: NonNullable<ChartRow["workspace"]>): Html {
  const tip = `Workspace on ${ws.branch}: ${ws.dir}${ws.machine === null ? "" : ` on ${ws.machine}`}`;
  return html`<span class="ws-tag" title="${tip}"><span class="ws-k">ws</span><span class="ws-b typed">${ws.branch}</span></span>`;
}

/** Whether the agent cell has nothing to say: no agent, and no workspace its work is under way in. */
const agentNil = (r: ChartRow): boolean => !r.agent && !r.workspace;

/**
 * The agent: its state as a word that opens what it means, and its
 * harness, which opens Peek while it has a terminal; else its workspace,
 * else "no agent"; either of those with a quiet Start, since devhq runs no
 * agent on it.
 */
function agentLine(r: ChartRow, v: ChartView): Html {
  if (!r.agent) {
    // N2: a move shown once its verb exists; quiet, as a row's link is.
    const start =
      v.frame.canChange &&
      startable(r.ticket.status) &&
      html`<form method="post" action="/start/${encodeURIComponent(r.ticket.slug)}" data-clear="Started">${hidden("back", v.here)}<button type="submit" class="lnk">Start</button></form>`;
    // The tag spaces itself from Start (CSS), so in a narrow cell Start wraps under it without a stray " · ".
    return r.workspace ? html`${workspaceTag(r.workspace)}${start}` : html`no agent${start && html` · ${start}`}`;
  }
  return agentNamed(r.agent, r.ticket.slug);
}

/** Its Chrome threads that aren't resolved, as a pill to its Task Board; nothing for none. */
const threadsOf = (r: ChartRow): Html | null => r.threads && html` ${threadsBadge(r.threads, tasksHref(r.ticket.slug))}`;

/** A row's agent: its state as a word that opens what it means, and its harness, which opens Peek while it has a terminal (C1). */
export function agentNamed(agent: NonNullable<ChartRow["agent"]>, slug: string): Html {
  const { word, session } = agent;
  const peek = peekHref(session);
  return html`${stateWord({
    id: `row-${idOf(slug)}`,
    word: WORDS[word].text,
    meaning: WORD_MEANING[word],
    attention: PENNANT[word].attention,
    plain: true,
    strong: word === "sailing",
  })} · ${peek ? html`<a href="${peek}">${session.harness}</a>` : session.harness}`;
}

/** Its pull request: a link out only to GitHub's own address for it (core/chart.ts), else its number. */
function prLine(r: ChartRow): Html {
  const pr = r.pr!;
  const state = pr.state === "OPEN" ? (pr.draft ? "draft" : null) : pr.state.toLowerCase();
  // A no-break space: "PR 212" never breaks after "PR" in a narrow column (S10).
  const name = `PR\u00a0${pr.number}`;
  return html`${pr.url === null ? name : html`<a href="${pr.url}" target="_blank" rel="noopener noreferrer">${name}</a>`}${state && html` <small>${state}</small>`}`;
}

/** The machine its agent is on, which its Where column says; none with no agent. */
const machineOf = (r: ChartRow): string | null => r.agent?.session.machine ?? null;

/**
 * What a row or card carries for a drag (the script reads them): which
 * ticket, and what it showed of its status and place; data-drag when he
 * can move it, whatever columns the view shows.
 */
const dragData = (r: ChartRow, v: ChartView): Html =>
  html`data-slug="${r.ticket.slug}" data-status="${r.ticket.status}" data-rank="${rankText(r.rank)}"${v.frame.canChange ? raw(" data-drag") : ""}`;

function row(r: ChartRow, v: ChartView, cols: ReadonlySet<ViewColumn>, nav: Neighbours): Html {
  const t = r.ticket;
  const far = r.agent?.session.reach === "out-of-reach";
  const where = machineOf(r);
  const change = v.frame.canChange;
  return html`<li class="${cls("trow", far && "far")}" id="t-${idOf(t.slug)}" data-key="t-${t.slug}" ${dragData(r, v)}>
  <div class="c-title"><a class="open" href="/t/${encodeURIComponent(t.slug)}">${t.title}</a>${threadsOf(r)}${subLines(r, v.now)}</div>
  ${cols.has("slug") && html`<span class="c-slug typed">${t.slug}</span>`}
  ${cols.has("status") && html`<span class="${cls("c-status", t.status === "blocked" && "attn")}">${change ? statusForm(v, r) : STATUS_WORD[t.status]}</span>`}
  ${cols.has("agent") && html`<span class="${cls("c-agent", agentNil(r) && "nil")}">${agentLine(r, v)}</span>`}
  ${cols.has("where") && (where ? html`<span class="c-where">${where}</span>` : html`<span class="c-where nil"></span>`)}
  ${cols.has("pr") && (r.pr ? html`<span class="c-pr">${prLine(r)}</span>` : html`<span class="c-pr nil">none</span>`)}
  ${cols.has("activity") && html`<span class="c-upd">${r.activityAt === null ? html`<span class="unknown">unknown</span>` : html`<span class="sr">Last active </span>${when(r.activityAt, v.now)}`}</span>`}
  ${change && editFold(v, r, nav)}
</li>`;
}

/** A board's card (BoardCard): compact header (project + slug), Airtable-style click-to-edit title, quiet agent/Edit footer, and status form (revealed in Edit or scripts-off). */
function card(r: ChartRow, v: ChartView, nav: Neighbours): Html {
  const t = r.ticket;
  const far = r.agent?.session.reach === "out-of-reach";
  const href = `/t/${encodeURIComponent(t.slug)}`;
  return html`<li class="${cls("kc", far && "far")}" id="t-${idOf(t.slug)}" data-key="t-${t.slug}" ${dragData(r, v)}>
  <a class="kc-open" href="${href}" tabindex="-1" aria-hidden="true"></a>
  <div class="kc-top"><span class="vt">${t.project}</span><span class="kc-s"><span class="typed">${t.slug}</span>${r.pr && html` · ${prLine(r)}`}</span></div>
  <a class="open" href="${href}">${t.title}</a>${threadsOf(r)}${subLines(r, v.now)}
  <div class="kc-foot"><span class="${cls("kc-a", agentNil(r) && "nil")}">${agentLine(r, v)}${r.agent && !far && html` · ${r.agent.session.machine}`}</span>${v.frame.canChange && editFold(v, r, nav)}</div>
  ${v.frame.canChange && html`<span class="kc-st">${statusForm(v, r)}</span>`}
</li>`;
}

const neighbours = (rows: readonly ChartRow[], i: number): Neighbours => ({ prev: rows[i - 1], next: rows[i + 1] });

// ── "+ Ticket" and the add rows ─────────────────────────────────────────────

/** A filter that names one value: what a new ticket in this view starts with. */
const onlyOne = (spec: ViewSpec, field: string): string | null => (spec.filters[field]?.length === 1 ? spec.filters[field]![0] : null);

/** The status a new ticket in this view starts in: the one the view keeps, else the inbox. */
function newStatus(spec: ViewSpec): TicketStatus {
  const s = onlyOne(spec, "status");
  return s && s !== "archived" ? (s as TicketStatus) : "inbox";
}

/**
 * The project field of a new ticket: none to choose when he has one
 * project, else a select with `chosen` chosen. With nothing chosen (`chosen`
 * null, or not one of his) it starts unchosen and must be chosen, never one
 * that happens to sort first (2.2).
 */
function projectField(v: ChartView, formId: string, refused: ChartRefused | null, chosen: string | null): { name: string; control: Html } {
  const projects = v.chart.projects;
  if (projects.length === 1) return { name: "project", control: hidden("project", projects[0]) };
  const shown = refused?.sent["n-project"] ?? (chosen && projects.includes(chosen) ? chosen : "");
  const id = `${formId}-project`;
  const choose = shown === "" ? [{ value: "", label: "Choose a project" }] : [];
  return {
    name: "project",
    control: html`<label for="${id}">Project</label><select id="${id}" name="project" required${describedBy(formId, refused, "project")}>${options([...choose, ...projects.map((p) => ({ value: p, label: p }))], shown)}</select>`,
  };
}

/** "+ Ticket" in the page's head: title, project and status, through ticket.new; its Undo puts it away (C3). */
function newTicket(v: ChartView): Html {
  const spec = v.chart.spec;
  const refused = refusedAt(v, "new");
  const f = "nt";
  return html`<details class="newt" data-key="new-ticket"${refused ? raw(" open") : ""}><summary class="btn">${moveName("ticket.new")}</summary>
<form class="nt-f" method="post" action="/chart/tickets" data-chart>${hidden("back", v.here)}${hidden("form", "new")}${fieldsWith(f, refused, [
    { name: "title", control: html`<label for="${f}-title">Title</label><input id="${f}-title" name="title" value="${refused?.sent["n-title"] ?? ""}" required autocomplete="off"${describedBy(f, refused, "title")}>` },
    projectField(v, f, refused, onlyOne(spec, "project")),
    {
      name: "status",
      control: html`<label for="${f}-status">Status</label><select id="${f}-status" name="status"${describedBy(f, refused, "status")}>${options(statusChoices("inbox"), refused?.sent["n-status"] ?? newStatus(spec))}</select>`,
    },
  ])}<button type="submit" class="btn">Add</button></form>
</details>`;
}

/** Whether a group takes a ticket, made in it or moved to it: not the archived. */
const takesTickets = (g: ChartGroup): boolean => g.status !== "archived";

/** The row or column control adding a ticket to a group: starts with the group's status or project (2.2). None for one that takes none. */
function addRow(v: ChartView, g: ChartGroup, place: "row" | "head" | "foot"): Html | null {
  if (!v.frame.canChange || !takesTickets(g)) return null;
  const spec = v.chart.spec;
  const name = groupName(g);
  const foot = place === "foot";
  const formKey = foot ? `add:foot:${g.key}` : `add:${g.key}`;
  const formId = `add-${foot ? "foot-" : ""}${idOf(g.key)}`;
  const dataKey = `add-${foot ? "foot-" : ""}${g.key}`;
  const refused = refusedAt(v, formKey);
  const fixed: Html[] = [hidden("back", v.here), hidden("form", formKey), hidden("status", g.status ?? newStatus(spec))];
  const project = g.project ?? (g.projects.length === 1 ? g.projects[0] : null);
  const fields = [
    {
      name: "title",
      control: html`<label for="${formId}">+ ticket${name !== null && ` in ${name}`}</label><input id="${formId}" name="title" value="${refused?.sent["n-title"] ?? ""}" required autocomplete="off"${describedBy(formId, refused, "title")}>`,
    },
    project && v.chart.projects.includes(project) ? { name: "project", control: hidden("project", project) } : projectField(v, formId, refused, g.projects[0] ?? onlyOne(spec, "project")),
  ];
  const inner = html`<form class="add-f" method="post" action="/chart/tickets" data-chart>${fixed}${fieldsWith(formId, refused, fields)}<button type="submit" class="btn sm ghost">Add</button></form>`;
  if (place === "row") return html`<li class="add">${inner}</li>`;
  if (place === "foot") {
    return html`<li class="add col-foot-add"><details class="col-add col-add-foot" data-key="${dataKey}"${refused ? raw(" open") : ""}><summary class="col-foot-btn"><span aria-hidden="true">+</span> Add ticket${name !== null && html`<span class="sr"> in ${name}</span>`}</summary>${inner}</details></li>`;
  }
  const addLabel = name !== null ? `Add ticket in ${name}` : "Add ticket";
  return html`<div class="add"><details class="col-add" data-key="${dataKey}"${refused ? raw(" open") : ""}><summary class="col-plus" aria-label="${addLabel}" title="${addLabel}"><span aria-hidden="true">+</span><span class="sr"> ${addLabel}</span></summary>${inner}</details></div>`;
}

// ── The tools: views, project pills, chips, group and sort, Table or Board ──

/** The saved views with their counts (ViewList): a horizontal strip across the top of the 900 px sheet. */
function viewList(v: ChartView): Html {
  const current = v.chart.saved?.id ?? null;
  return html`<nav class="views" aria-labelledby="h-views"><h2 id="h-views" class="sr">Views</h2><ul>${v.chart.views.map(
    ({ view, count }) => html`<li><a href="${savedAddress(view.id)}"${view.id === current ? raw(' aria-current="true"') : ""}><span class="vn">${view.name}</span> ${countSaid(count)}</a></li>`,
  )}</ul></nav>`;
}

/** 1-click project filter strip: keeps every sibling project reachable in one click without opening + Filter. */
function projectBar(v: ChartView): Html | null {
  const { total, items } = v.chart.projectPills;
  const spec = v.chart.spec;
  const chosen = spec.filters.project ?? [];
  const excluded = spec.filters["not-project"] ?? [];
  const filtered = chosen.length > 0 || excluded.length > 0;
  if (items.length <= 1 && !filtered) return null;
  const baseFilters = Object.fromEntries(Object.entries(spec.filters).filter(([k]) => k !== "project" && k !== "not-project"));
  const allHref = linkTo(v, { ...spec, filters: baseFilters });
  return html`<nav class="vbar" aria-label="Filter by project"><ul><li><a href="${allHref}"${!filtered ? raw(' aria-current="true"') : ""}><span class="vn">All</span> ${countSaid(total)}</a></li>${items.map((item) => {
    const active = excluded.length === 0 && chosen.length === 1 && chosen[0] === item.project;
    const href = active ? allHref : linkTo(v, { ...spec, filters: { ...baseFilters, project: [item.project] } });
    return html`<li><a href="${href}"${active ? raw(' aria-current="true"') : ""}><span class="vn">${item.project}</span> ${countSaid(item.count)}</a></li>`;
  })}</ul></nav>`;
}

/** The view's filters as chips (FilterChip), each with × to take it off. */
function chips(v: ChartView): Html | null {
  const spec = v.chart.spec;
  const on = FILTER_KEYS.filter((k) => (spec.filters[k]?.length ?? 0) > 0);
  if (on.length === 0) return null;
  return html`<ul class="chips" aria-label="Filters">${on.map((k) => {
    const not = k.startsWith("not-");
    const field = not ? k.slice(4) : k;
    const words = spec.filters[k]!.map((x) => valueLabel(field, x)).join(" or ");
    const rest = Object.fromEntries(Object.entries(spec.filters).filter(([key]) => key !== k));
    return html`<li><a class="f chip" href="${linkTo(v, { ...spec, filters: rest })}" aria-label="Take off the filter: ${FILTER_LABEL[field]} ${not ? "is not" : "is"} ${words}">${FILTER_LABEL[field]} <b>${not ? "is not" : "is"}</b> ${words} <span aria-hidden="true">×</span></a></li>`;
  })}</ul>`;
}

/** One filter's fieldset: is or is not, then a box for each value it can take; none for a filter with no value to choose (a Machine no ticket's agent is on). */
function filterSet(v: ChartView, field: string): Html | null {
  const spec = v.chart.spec;
  const is = spec.filters[field] ?? [];
  const isNot = spec.filters[`not-${field}`] ?? [];
  const not = is.length === 0 && isNot.length > 0;
  const chosen = not ? isNot : is;
  const values = valuesOf(v.chart, field, chosen);
  if (values.length === 0) return null;
  const id = `fl-${field}`;
  return html`<fieldset class="fl"><legend>${FILTER_LABEL[field]}</legend><label class="sr" for="${id}">${FILTER_LABEL[field]}: is, or is not</label><select id="${id}" name="${howKey(field)}"><option value="">is</option><option value="not"${not ? raw(" selected") : ""}>is not</option></select>${values.map(
    (x) => html`<label class="ck"><input type="checkbox" name="${field}" value="${x}"${chosen.includes(x) ? raw(" checked") : ""}> ${valueLabel(field, x)}</label>`,
  )}</fieldset>`;
}

/**
 * The view's grouping, sort, filters and columns, as one form that goes to
 * the view it names (a GET: it changes nothing). With scripts off its
 * Apply goes; with them on a change to the grouping or the sort goes at
 * once. A board is always by status, so it has no grouping to choose.
 */
function viewForm(v: ChartView): Html {
  const spec = v.chart.spec;
  const from = fromId(v);
  const board = spec.kind === "board";
  const select = <T extends string>(name: string, label: string, values: readonly T[], labels: Readonly<Record<T, string>>, chosen: T) =>
    html`<label class="sel"><span>${label}</span><select name="${name}" data-go>${options(values.map((x) => ({ value: x, label: labels[x] })), chosen)}</select></label>`;
  const cols = new Set(spec.columns);
  return html`<form class="vf" method="get" action="/chart">${hidden("apply", "1")}${from !== null && hidden("from", fromText(from))}${hidden("kind", spec.kind)}${
    board ? hidden("group", spec.group) : select("group", "Group by", GROUP_BYS, GROUP_LABEL, spec.group)
  }${select("sort", "Sort by", VIEW_SORTS, SORT_LABEL, spec.sort)}<button type="submit" class="btn sm ghost apply">Apply</button>
<details class="filt" data-key="filters"><summary class="f">+ Filter</summary><div class="filt-b">${FILTERS.map((f) => filterSet(v, f))}${
    board
      ? spec.columns.map((c) => hidden("cols", c))
      : html`<fieldset class="fl"><legend>Columns</legend>${hidden("cols", "title")}${VIEW_COLUMNS.filter((c) => c !== "title").map(
          (c) => html`<label class="ck"><input type="checkbox" name="cols" value="${c}"${cols.has(c) ? raw(" checked") : ""}> ${COLUMN_LABEL[c]}</label>`,
        )}<p class="hint-l">The title is always shown.</p></fieldset>`
  }<div class="filt-go"><button type="submit" class="btn sm">Apply</button></div></div></details></form>`;
}

/** Table or Board (Segmented): two links to the same view drawn either way. */
function segmented(v: ChartView): Html {
  const spec = v.chart.spec;
  const one = (kind: "table" | "board", label: string) => html`<a href="${linkTo(v, { ...spec, kind })}"${spec.kind === kind ? raw(' aria-current="true"') : ""}>${label}</a>`;
  return html`<div class="seg" role="group" aria-label="Show it as">${one("table", "Table")}${one("board", "Board")}</div>`;
}

/** C2: a view not saved offers Save view, and, when it came from a saved one, Save over it. A saved one can be moved in the list or removed. */
function saving(v: ChartView): Html | null {
  if (!v.frame.canChange) return null;
  const c = v.chart;
  const query = viewQuery(c.spec);
  if (!c.saved) {
    const refused = refusedAt(v, "save");
    return html`<details class="sv" data-key="save-view"${refused ? raw(" open") : ""}><summary class="btn sm ghost">${moveName("view.save")}</summary><form class="sv-f" method="post" action="/chart/views" data-chart>${hidden("back", v.here)}${hidden("form", "save")}${hidden("query", query)}${fieldsWith("sv", refused, [
      { name: "name", control: html`<label for="sv-name">Name</label><span class="ed-row"><input id="sv-name" name="name" value="${refused?.sent["v-name"] ?? ""}" required autocomplete="off"${describedBy("sv", refused, "name")}><button type="submit" class="btn sm">Save</button></span>` },
    ])}</form>${
      v.from &&
      html`<form class="sv-f" method="post" action="/chart/views" data-chart>${hidden("back", v.here)}${hidden("form", "save")}${hidden("query", query)}${hidden("view", `#${v.from.id}`)}${hidden("name", v.from.name)}<button type="submit" class="btn sm ghost">Save over ${v.from.name}</button></form>`
    }</details>`;
  }
  if (v.savedId === null || v.gone) return null;
  const refused = refusedAt(v, "this");
  const at = c.views.findIndex((x) => x.view.id === c.saved!.id) + 1;
  return html`<details class="sv" data-key="this-view"${refused ? raw(" open") : ""}><summary class="lnk">Move or remove this view</summary><p class="hint-l">The Chart opens on the first view in this list.</p><form class="sv-f" method="post" action="/chart/views/${c.saved.id}/move" data-chart>${hidden("back", v.here)}${hidden("form", "this")}<label for="tv-to">Its place in the list</label><span class="ed-row"><select id="tv-to" name="to">${options(c.views.map((_, i) => ({ value: String(i + 1), label: String(i + 1) })), String(at))}</select><button type="submit" class="btn sm ghost">Move</button></span></form><form class="sv-f" method="post" action="/chart/views/${c.saved.id}/rm" data-chart>${hidden("back", v.here)}${hidden("form", "this")}<button type="submit" class="btn sm ghost">Remove this view</button></form>${refused && errLine("tv", refused.why)}</details>`;
}

function tools(v: ChartView): Html {
  const c = v.chart;
  const chipList = chips(v);
  const saveControl = saving(v);
  return html`<div class="tools">
  <div class="tools-h"><h2 id="h-chart">${c.saved?.name ?? "This view"}</h2><span class="cnt">${plural(c.count, "ticket")}</span>${segmented(v)}${v.frame.canChange ? newTicket(v) : html`<a class="btn ghost sm" href="/pair">Pair this device</a>`}</div>
  ${v.gone && html`<p class="said">That view was removed. This is every ticket.</p>`}
  ${v.bad && html`<p class="said">That address names no view: ${v.bad} This is every ticket.</p>`}
  <div class="tools-bar">${projectBar(v)}<div class="tools-f">${viewForm(v)}</div><span class="tools-break" aria-hidden="true"></span>${chipList}${saveControl && html`<div class="tools-save">${saveControl}</div>`}</div>
</div>`;
}

// ── Table and Board ─────────────────────────────────────────────────────────

/**
 * The desk's grid for the columns the view shows, in their order (R3),
 * and beneath them a row's Edit fold, from the title's column to the row's
 * end, so a title is edited in full (2.2). Where narrows when no row has a
 * machine to say, and gives the title the room.
 */
function tableGrid(c: Chart): string {
  const order = VIEW_COLUMNS.filter((x) => c.spec.columns.includes(x));
  const title = order.indexOf("title");
  const fold = order.map((_, i) => (i < title ? "." : "ed")).join(" ");
  const placed = c.groups.some((g) => g.rows.some((r) => machineOf(r) !== null));
  const width = (x: ViewColumn) => (x === "where" && !placed ? WHERE_EMPTY_WIDTH : COLUMN_CELL[x].width);
  return `--tcols:${order.map(width).join(" ")};--tareas:'${order.map((x) => COLUMN_CELL[x].cell.slice(2)).join(" ")}' '${fold}'`;
}

function table(v: ChartView): Html {
  const c = v.chart;
  const cols = new Set(c.spec.columns);
  const order = VIEW_COLUMNS.filter((x) => cols.has(x));
  return html`<div class="tbl" style="${tableGrid(c)}">
  ${c.groups.length > 0 && html`<div class="thead label" aria-hidden="true">${order.map((x) => html`<span class="${COLUMN_CELL[x].cell}">${COLUMN_LABEL[x]}</span>`)}</div>`}
  ${c.groups.map((g) => {
    const name = groupName(g);
    const id = `g-${idOf(g.key)}`;
    // A project's group says its name once, not "ledger-api ledger-api"; a status group, the projects its rows are in.
    const projects = g.projects.filter((p) => p.toLowerCase() !== name?.toLowerCase());
    return html`<section class="tg" data-group="${g.key}"${g.status && html` data-status="${g.status}"`} aria-labelledby="${name === null ? "h-chart" : id}">
    ${name !== null && html`<header><h3 id="${id}">${name}</h3>${projects.length > 0 && html`<span>${projects.join(" · ")}</span>`}${countSaid(g.rows.length)}</header>`}
    <ul class="rows">${g.rows.map((r, i) => row(r, v, cols, neighbours(g.rows, i)))}${addRow(v, g, "row")}</ul>
  </section>`;
  })}
</div>`;
}

/** The view by status, its columns in route order (2.2): scrollable card lists with a + button in each column header and a + Add ticket button at the bottom of each list. */
function board(v: ChartView): Html {
  return html`<div class="board" tabindex="0" role="group" aria-label="Board by status. It scrolls sideways.">${v.chart.groups.map((g) => {
    const id = `col-${g.status}`;
    return html`<section class="col" data-group="${g.key}" data-status="${g.status}" aria-labelledby="${id}"><div class="col-head"><h3 id="${id}"><span class="vn">${statusHeading(g.status!)}</span> ${countSaid(g.rows.length)}</h3>${addRow(v, g, "head")}</div>
  <ul class="cards">${g.rows.map((r, i) => card(r, v, neighbours(g.rows, i)))}${addRow(v, g, "foot")}</ul>
</section>`;
  })}</div>`;
}

/** None match, or none at all. */
function empty(v: ChartView): Html | null {
  const c = v.chart;
  if (c.count > 0) return null;
  if (c.total === 0) return html`<p class="silent">No tickets yet.${v.frame.canChange && " Make one with + Ticket."}</p>`;
  return html`<p class="silent">No tickets match. <a href="${chartAddress(DEFAULT_VIEW)}">Show all</a>.</p>`;
}

export function rowsRegion(v: ChartView): Html {
  const c = v.chart;
  const spec = c.spec;
  // A board always has its columns to drop into, and a table grouped by status its every status.
  const drawn = spec.kind === "board" || c.count > 0 || spec.group === "status";
  return html`<section class="chart-rows" id="chart-rows" data-region="${chartRegionName(v.savedId)}"${signalAttrs(v.frame)} data-kind="${spec.kind}" data-group-by="${spec.kind === "board" ? "status" : spec.group}" data-sort="${spec.sort}" aria-labelledby="h-chart">
<div class="chart-grid">
  ${viewList(v)}
  <div class="chart-main">
  ${tools(v)}
  ${empty(v)}
  ${drawn && (spec.kind === "board" ? board(v) : table(v))}
  </div>
</div>
</section>`;
}

/** A Chart region by name: the banners, or the rows of the view it names. */
export const chartRegion = (name: string, v: ChartView): Html => (name === "chart.banners" ? bannersRegion(v.frame, "chart.banners", v.now) : rowsRegion(v));

/** The toast after an action, with Undo when it can be taken back (C3); or a refusal whose form isn't on the page to say it beside its field. */
function toastOf(v: ChartView): Html | null {
  if (v.refused) return formDrawn(v, v.refused.form) ? null : html`<span>${v.refused.why}</span>`;
  if (!v.flash) return null;
  return html`<span>${v.flash.text}</span>${v.flash.undo && html`<form method="post" action="${v.flash.undo}" data-undo>${hidden("back", v.here)}<button type="submit">Undo</button></form>`}`;
}

export function chartPage(v: ChartView): string {
  return page({
    heading: "Chart",
    current: "chart",
    waiting: v.frame.waiting,
    titleName: v.chart.saved ? `${v.chart.saved.name} · Chart` : "Chart",
    banners: chartRegion("chart.banners", v),
    said: CHART_SAID,
    main: rowsRegion(v),
    toast: toastOf(v),
    gen: v.gen,
  });
}
