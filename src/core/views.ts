/**
 * Saved views of the Chart (ui-spec 2.2, C2, C5; migration 0019): what a
 * view is, how a page's address writes one, and what it does to the
 * Chart's rows. A view that isn't saved is its address alone, so it works
 * with scripts off (C2); a saved one is the same fields with a name and a
 * place in the list.
 *
 * Pure: ledger/views.ts keeps them, core/chart.ts makes the rows.
 *
 * The address: `kind`, `group`, `sort` and `cols` take one value each; each
 * filter takes values separated by commas, or the key given more than once
 * (as a form with several boxes sends it). `status=refined,in_review` keeps
 * the rows whose status is one of those; `not-status=done` the rows whose
 * status is none of them. Only what differs from DEFAULT_VIEW is written.
 */
import { HARNESSES } from "./harness-id";
import { WORDS, type StateWord } from "./state-words";
import { rankKey, STATUS_ROUTE, type TicketStatus } from "./tickets";
import { DevhqError } from "../ui";

export const VIEW_KINDS = ["table", "board"] as const;
export type ViewKind = (typeof VIEW_KINDS)[number];

export const GROUP_BYS = ["project", "status", "none"] as const;
export type GroupBy = (typeof GROUP_BYS)[number];

export const VIEW_SORTS = ["rank", "activity", "created"] as const;
export type ViewSort = (typeof VIEW_SORTS)[number];

/** The table's columns, in the order it draws them. */
export const VIEW_COLUMNS = ["slug", "title", "status", "agent", "where", "pr", "activity"] as const;
export type ViewColumn = (typeof VIEW_COLUMNS)[number];

// ── What a view filters on ──────────────────────────────────────────────────

/** What a row must carry for a view to filter, group and sort it: a Chart row (core/chart.ts ChartRow) is one. */
export interface ViewRow {
  ticket: { id: number; status: TicketStatus; project: string };
  /** Where he dragged it; null for one never moved, which sorts by when it was made (tickets.ts rankKey). */
  rank: number | null;
  agent: { word: StateWord; session: { harness: string; machine: string } } | null;
  /** Set when an agent filed it. */
  filedBy: unknown;
  pr: unknown;
  /** Its prerequisites that aren't done. */
  waitsOn: readonly string[];
  activityAt: number | null;
}

interface Filter {
  /** How the address names it. */
  field: string;
  /** The values it takes, when they are few; null for a name (a project, a machine). */
  values: readonly string[] | null;
  /** For a value from an open set: what it is, for a refusal, and whether a value is one. */
  takes?: string;
  fits?: (v: string) => boolean;
  /** A row's values: it matches `is` when one of them is listed, `not` when none is. */
  of: (r: ViewRow) => readonly string[];
}

const NO_AGENT = "none";
const STATE_WORDS = Object.keys(WORDS) as StateWord[];
const YES_NO = ["yes", "no"] as const;
const yesNo = (b: boolean) => [b ? "yes" : "no"];
const aName = (v: string) => v.trim() !== "";

/**
 * status and project are the ticket's; agent is its agent's state
 * word (ui-spec 9.3), or none; harness and machine are its agent's (a
 * ticket with no agent has neither); filed is who filed it; pr whether it
 * has a pull request; waits whether a ticket it depends on isn't done (C4).
 */
const FILTERS: readonly Filter[] = [
  { field: "status", values: STATUS_ROUTE, of: (r) => [r.ticket.status] },
  { field: "project", values: null, takes: "a project's name", fits: aName, of: (r) => [r.ticket.project] },
  { field: "agent", values: [...STATE_WORDS, NO_AGENT], of: (r) => [r.agent?.word ?? NO_AGENT] },
  { field: "harness", values: HARNESSES, of: (r) => (r.agent ? [r.agent.session.harness] : []) },
  { field: "machine", values: null, takes: "a machine's name", fits: aName, of: (r) => (r.agent ? [r.agent.session.machine] : []) },
  { field: "filed", values: ["you", "agent"], of: (r) => [r.filedBy ? "agent" : "you"] },
  { field: "pr", values: YES_NO, of: (r) => yesNo(r.pr !== null && r.pr !== undefined) },
  { field: "waits", values: YES_NO, of: (r) => yesNo(r.waitsOn.length > 0) },
];

const NOT = "not-";

/** Every filter key, in the order a view's address writes them: each filter, then its `not-`. */
export const FILTER_KEYS: readonly string[] = FILTERS.flatMap((f) => [f.field, `${NOT}${f.field}`]);

/** A view's filters: each key of FILTER_KEYS it uses, with its values. */
export type Filters = Readonly<Partial<Record<string, readonly string[]>>>;

export interface ViewSpec {
  kind: ViewKind;
  filters: Filters;
  group: GroupBy;
  sort: ViewSort;
  columns: readonly ViewColumn[];
}

/** A saved view: its fields, with its name and its place in the list. */
export interface View extends ViewSpec {
  id: number;
  name: string;
  /** 0 first. */
  position: number;
  created_at: number;
}

/** The Chart with nothing chosen: every ticket but the archived, by project, the last active first. */
export const DEFAULT_VIEW: ViewSpec = { kind: "table", filters: {}, group: "project", sort: "activity", columns: VIEW_COLUMNS };

const filterOf = (key: string): Filter | undefined => FILTERS.find((f) => f.field === (key.startsWith(NOT) ? key.slice(NOT.length) : key));

// ── The address ─────────────────────────────────────────────────────────────

const ONE_VALUE: Readonly<Record<string, readonly string[]>> = { kind: VIEW_KINDS, group: GROUP_BYS, sort: VIEW_SORTS };
const COLS = "cols";

/** The keys a view's address may hold. */
export const VIEW_KEYS: readonly string[] = [...Object.keys(ONE_VALUE), COLS, ...FILTER_KEYS];

const refuse = (message: string, field: string): never => {
  throw new DevhqError(message, "USAGE", { field });
};

const listed = (xs: readonly string[], last: "or" | "and") => (xs.length === 1 ? xs[0] : `${xs.slice(0, -1).join(", ")} ${last} ${xs.at(-1)}`);

/** An address as its keys, each with its values: split at the commas the address writes, then decoded, so a comma in a name (%2C) stays in it. */
type Pairs = readonly (readonly [key: string, values: readonly string[]])[];

/**
 * The query of what he gave: a page's query, with or without "?", or a
 * whole address or path he copied, which keeps only its query, none when
 * it has no "?" (the default view's own address). A fragment is never part
 * of it. A bare query keeps every "?" it holds, as a value may hold one.
 */
function queryPart(text: string): string {
  const s = text.trim().split("#")[0];
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) || s.startsWith("/")) {
    const q = s.indexOf("?");
    return q === -1 ? "" : s.slice(q + 1);
  }
  return s.startsWith("?") ? s.slice(1) : s;
}

const decoded = (v: string): string => {
  try {
    return decodeURIComponent(v.replace(/\+/g, " "));
  } catch {
    return v;
  }
};

/** An address's pairs. A page's own URLSearchParams has its values decoded already: there each comma separates. */
function pairsOf(query: string | URLSearchParams): Pairs {
  if (typeof query !== "string") return [...query].map(([k, v]) => [k, v.split(",")] as const);
  return queryPart(query)
    .split("&")
    .filter((part) => part !== "")
    .map((part) => {
      const eq = part.indexOf("=");
      const [k, v] = eq === -1 ? [part, ""] : [part.slice(0, eq), part.slice(eq + 1)];
      return [decoded(k), v.split(",").map(decoded)] as const;
    });
}

/** The values a key was given: every one, without blanks or repeats. */
function valuesOf(pairs: Pairs, key: string): string[] {
  return [...new Set(pairs.flatMap(([k, vs]) => (k === key ? vs : [])).map((v) => v.trim()).filter((v) => v !== ""))];
}

/** Values in the order the address writes them: a filter's own order, else names sorted. */
function inOrder(f: Filter, values: readonly string[]): string[] {
  return f.values ? f.values.filter((v) => values.includes(v)) : [...values].sort();
}

/**
 * Voyages folded into projects, but a views row saved
 * before then, or an address bookmarked, still says `group=voyage` or
 * filters on `voyage` / `not-voyage`. Read so, such a view groups by
 * project and keeps its other filters, rather than being refused.
 */
const RETIRED_FILTERS: ReadonlySet<string> = new Set(["voyage", "not-voyage"]);
const RETIRED_GROUPS: Readonly<Record<string, GroupBy>> = { voyage: "project" };

const withoutRetired = (pairs: Pairs): Pairs =>
  pairs
    .filter(([k]) => !RETIRED_FILTERS.has(k))
    .map(([k, vs]) => [k, k === "group" ? vs.map((v) => RETIRED_GROUPS[v.trim()] ?? v) : vs] as const);

/**
 * The view an address names, checked whole: an unknown key, or a value a
 * key doesn't take, is refused with a sentence naming it (`field`). A key
 * in `ignore` is the page's own (a flash message, say) and is left alone.
 */
export function parseViewQuery(query: string | URLSearchParams, o: { ignore?: readonly string[] } = {}): ViewSpec {
  const params = withoutRetired(pairsOf(query));
  const ignored = new Set(o.ignore ?? []);
  for (const key of new Set(params.map(([k]) => k))) {
    if (ignored.has(key) || VIEW_KEYS.includes(key)) continue;
    refuse(`A view has no filter "${key}". Its filters are ${listed(FILTERS.map((f) => f.field), "and")}, each also as not-<filter>.`, key);
  }
  const one = <T extends string>(key: string, fallback: T): T => {
    const given = valuesOf(params, key);
    if (given.length === 0) return fallback;
    if (given.length > 1) refuse(`A view has one ${key}, not ${listed(given, "and")}.`, key);
    if (!ONE_VALUE[key].includes(given[0])) refuse(`A view's ${key} is ${listed(ONE_VALUE[key], "or")}, not "${given[0]}".`, key);
    return given[0] as T;
  };
  const filters: Record<string, string[]> = {};
  for (const key of FILTER_KEYS) {
    const given = valuesOf(params, key);
    if (given.length === 0) continue;
    const f = filterOf(key)!;
    const bad = given.find((v) => (f.values ? !f.values.includes(v) : !f.fits!(v)));
    if (bad !== undefined) refuse(`${key} is ${f.values ? `one of ${f.values.join(", ")}` : f.takes}, not "${bad}".`, key);
    filters[key] = inOrder(f, given);
  }
  const cols = valuesOf(params, COLS);
  const unknownCol = cols.find((c) => !(VIEW_COLUMNS as readonly string[]).includes(c));
  if (unknownCol !== undefined) refuse(`A view's columns are ${listed(VIEW_COLUMNS, "and")}, not "${unknownCol}".`, COLS);
  if (cols.length > 0 && !cols.includes("title")) refuse("A view always shows its tickets' titles: cols must include title.", COLS);
  return {
    kind: one("kind", DEFAULT_VIEW.kind),
    filters,
    group: one("group", DEFAULT_VIEW.group),
    sort: one("sort", DEFAULT_VIEW.sort),
    columns: cols.length === 0 ? DEFAULT_VIEW.columns : VIEW_COLUMNS.filter((c) => cols.includes(c)),
  };
}

/** A view's address: what differs from DEFAULT_VIEW, in one order, so a view has one address. "" for the default. */
export function viewQuery(spec: ViewSpec): string {
  const enc = (vs: readonly string[]) => vs.map(encodeURIComponent).join(",");
  const parts: string[] = [];
  if (spec.kind !== DEFAULT_VIEW.kind) parts.push(`kind=${spec.kind}`);
  if (spec.group !== DEFAULT_VIEW.group) parts.push(`group=${spec.group}`);
  if (spec.sort !== DEFAULT_VIEW.sort) parts.push(`sort=${spec.sort}`);
  if (spec.columns.join() !== DEFAULT_VIEW.columns.join()) parts.push(`${COLS}=${enc(spec.columns)}`);
  for (const key of FILTER_KEYS) {
    const vs = spec.filters[key];
    if (vs && vs.length > 0) parts.push(`${key}=${enc(vs)}`);
  }
  return parts.join("&");
}

/** A view as its address reads it again: the one form of it, which viewQuery writes. */
export const sameView = (a: ViewSpec, b: ViewSpec): boolean => viewQuery(a) === viewQuery(b);

// ── As the views table keeps it ─────────────────────────────────────────────

/** A views row's own fields (migration 0019). */
export interface ViewRecord {
  id: number;
  name: string;
  kind: string;
  filters: string;
  group_by: string;
  sort: string;
  columns: string;
  position: number;
  created_at: number;
}

/** A view's fields as the table keeps them. */
export function storedFields(spec: ViewSpec): Pick<ViewRecord, "kind" | "filters" | "group_by" | "sort" | "columns"> {
  const filters = Object.fromEntries(FILTER_KEYS.flatMap((k) => (spec.filters[k]?.length ? [[k, spec.filters[k]]] : [])));
  return { kind: spec.kind, filters: JSON.stringify(filters), group_by: spec.group, sort: spec.sort, columns: JSON.stringify(spec.columns) };
}

/** A views row as a view, checked as its address would be: a row a later devhq wrote, with a filter this one lacks, is refused by name. */
export function viewOf(r: ViewRecord): View {
  // Written as an address, each value encoded, so a comma in one stays in it.
  const parts: string[] = [];
  const params = { append: (key: string, v: string) => parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(v)}`) };
  const json = (text: string, what: string): unknown => {
    try {
      return JSON.parse(text);
    } catch {
      throw new DevhqError(`The view "${r.name}" has ${what} devhq can't read.`, "INVALID_VIEW");
    }
  };
  for (const [key, values] of Object.entries(json(r.filters, "filters") as Record<string, unknown>)) {
    for (const v of Array.isArray(values) ? values : [values]) params.append(key, String(v));
  }
  for (const c of json(r.columns, "columns") as unknown[]) params.append(COLS, String(c));
  params.append("kind", r.kind);
  params.append("group", r.group_by);
  params.append("sort", r.sort);
  let spec: ViewSpec;
  try {
    spec = parseViewQuery(parts.join("&"));
  } catch (err) {
    if (!(err instanceof DevhqError)) throw err;
    throw new DevhqError(`The view "${r.name}" can't be read: ${err.message}`, "INVALID_VIEW");
  }
  return { id: r.id, name: r.name, position: r.position, created_at: r.created_at, ...spec };
}

// ── A view applied to the Chart's rows ──────────────────────────────────────

/**
 * Whether a row is in the view: it passes every filter, and is archived
 * only when the view's status filter names archived (an archived ticket is
 * one he put away, so no view shows it unasked).
 */
export function inView(spec: ViewSpec, row: ViewRow): boolean {
  if (row.ticket.status === "archived" && !spec.filters.status?.includes("archived")) return false;
  return FILTER_KEYS.every((key) => {
    const listed = spec.filters[key];
    if (!listed || listed.length === 0) return true;
    const has = filterOf(key)!.of(row).some((v) => listed.includes(v));
    return key.startsWith(NOT) ? !has : has;
  });
}

/** How many of `rows` the view holds: its count in the list of views. */
export const countView = (spec: ViewSpec, rows: readonly ViewRow[]): number => rows.filter((r) => inView(spec, r)).length;

const ORDER: Readonly<Record<ViewSort, (a: ViewRow, b: ViewRow) => number>> = {
  // Where he dragged them; one never moved by when it was made.
  rank: (a, b) => rankKey({ id: a.ticket.id, rank: a.rank }) - rankKey({ id: b.ticket.id, rank: b.rank }) || a.ticket.id - b.ticket.id,
  // The last active first; one with no activity known last.
  activity: (a, b) => (b.activityAt ?? -Infinity) - (a.activityAt ?? -Infinity) || b.ticket.id - a.ticket.id,
  // The newest first.
  created: (a, b) => b.ticket.id - a.ticket.id,
};

export interface ViewGroupOf<R> {
  /** Stable across reads: "status:in_review", "project:app", "all". */
  key: string;
  /** The status or project it is; both null for "all". */
  status: TicketStatus | null;
  project: string | null;
  rows: R[];
}

export interface Applied<R> {
  count: number;
  groups: ViewGroupOf<R>[];
}

/** The statuses a view can hold, in route order: its status filter's, less its not-status; archived only when named. */
export function statusesOf(spec: ViewSpec): TicketStatus[] {
  const named = spec.filters.status;
  const not = spec.filters[`${NOT}status`] ?? [];
  return STATUS_ROUTE.filter((s) => (named ? named.includes(s) : s !== "archived") && !not.includes(s));
}

/**
 * A view applied to the Chart's rows: those it holds, in groups, each
 * group's rows in the view's order. The groups' order depends on no row's
 * state, so a live update never reorders them (C5): statuses in route
 * order, every one the view can hold, empty or not, so a board has a column
 * to drop into; projects by name. Grouped by project, a group with no rows
 * isn't there.
 */
export function applyView<R extends ViewRow>(spec: ViewSpec, rows: readonly R[]): Applied<R> {
  const held = rows.filter((r) => inView(spec, r)).sort(ORDER[spec.sort]);
  const group = (key: string, parts: Partial<Omit<ViewGroupOf<R>, "key" | "rows">>, of: R[]): ViewGroupOf<R> => ({
    key,
    status: parts.status ?? null,
    project: parts.project ?? null,
    rows: of,
  });
  switch (spec.group) {
    case "none":
      return { count: held.length, groups: held.length === 0 ? [] : [group("all", {}, held)] };
    case "status":
      return { count: held.length, groups: statusesOf(spec).map((s) => group(`status:${s}`, { status: s }, held.filter((r) => r.ticket.status === s))) };
    case "project": {
      const projects = [...new Set(held.map((r) => r.ticket.project))].sort();
      return { count: held.length, groups: projects.map((p) => group(`project:${p}`, { project: p }, held.filter((r) => r.ticket.project === p))) };
    }
  }
}
