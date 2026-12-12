/**
 * The command palette:
 * one field that finds any page, ticket, project, saved view or verb, and
 * its results as HTML the server renders (§1.5: no page builds content
 * from JSON), which the page's script asks for at GET /palette?q= as he
 * types (assets/palette.js). Only the script makes the palette, so with
 * scripts off there is none and every action stays in the tab order (I2).
 *
 * The verbs are the verb table's rows, read here, each called by its
 * button's name (I4, moves.ts), never by its command's summary, which is
 * command-line help; every verb with a web route has a name there, which a
 * test holds. A result's second line says where it leads (I5): a ticket,
 * as its slug and title, or a page, "on Fleet".
 * - A verb whose first argument is a ticket (or a target) or a view is
 *   offered on each one his query names, and leads to that one's
 *   page, where its forms are. A move is offered on a ticket only where
 *   its button is (I4), asked of the same predicates the pages ask
 *   (OWN_PLACE): Stop where an agent is live, the chat only where devhq
 *   has its link on record
 *   (else its terminal, W21), the start its page offers (startOffered,
 *   C6), Make it wait on where its page has a ticket to choose, Archive on
 *   one not archived. Views are few, so the verb named alone is offered
 *   on each. A ticket's verb named alone leads where PAGE_OF says, or
 *   nowhere: the ticket's own result leads to its page.
 * - Each of his projects is a result leading to its tickets on the Chart.
 * - A move that changes something is offered only from a device that can
 *   change things (canChange): elsewhere its button is Pair this device.
 * - A verb that needs no such thing leads to the page PAGE_OF names.
 * - A verb the web doesn't do (no route, no page draws its form, or no
 *   button is named for it) is text under "At a desk": its command, with
 *   its summary's first sentence beneath (N2).
 * A move's own name outranks a word inside another's: "start" lists Start
 * an agent before the view Ready to start.
 * No verb runs from here, and none with arguments the palette guessed: each
 * result is a link to the page or form he confirms on, or, for Stop, the
 * first of its two presses, which only asks the server for its token and
 * leads to the armed button (N3). Nothing here types into a session (N1):
 * a link to Peek lands on its reading (T3).
 *
 * Pure but for paletteRoute, which reads the ledger (no hc, so a key press
 * costs a few queries) and answers the request.
 */
import { getDb } from "../core/db";
import { lookbackStart } from "../core/logbook";
import { HARNESSES, type HarnessId } from "../core/harness-id";
import { hasReadyTicket } from "../core/ledger/ready";
import { listViews } from "../core/ledger/views";
import { isOpen } from "../core/needs";
import { againMove, startOffered, type AgainMove } from "../core/peek";
import { projectNames } from "../core/registry";
import { projectChartHref } from "../core/sea-snapshot";
import { waitChoices } from "../core/ticket-page";
import { type TicketStatus } from "../core/tickets";
import type { TranscriptStore } from "../core/transcripts/cache";
import { DEFAULT_VIEW } from "../core/views";
import { labelOf, verbNamed, VERBS, type Verb } from "../core/verbs";
import { isChatUrl, type ChatDestination } from "../core/agents/chat";
import { DevhqError } from "../ui";
import { chartAddress } from "./chart";
import { cls, html, raw, type Html } from "./html";
import { STATUS_WORD, ticketHref } from "./parts";
import { MOVE_NAMES, OPEN_TERMINAL, START_AGAIN } from "./moves";
import type { WebRequest } from "./routes";
import { SETTINGS_TABS } from "./settings";
import { PAGES } from "./shell";
import type { RouteKit } from "./ticket";

// ── What the palette reads ──────────────────────────────────────────────────

export interface PaletteTicket {
  slug: string;
  title: string;
  status: TicketStatus;
  project: string;
  /**
   * Its live run, when one is on it, and where its chat is (W21): its link
   * on record, its terminal devhq can type into, or neither.
   */
  live: { run: number; chat: "link" | "terminal" | null } | null;
  /** The start its page's head offers (startOffered): Resume, Start it again or Start an agent; none while an agent is on it, or on a status that already says why (C6). */
  start: AgainMove | null;
  /** The tickets it waits on, by slug: its page offers Stop waiting on each. */
  waitsOn: readonly string[];
  /** The tickets that wait on it, by slug: none can be made a ticket it waits on. */
  holdsUp: readonly string[];
}

export interface PaletteData {
  verbs: readonly Verb[];
  tickets: readonly PaletteTicket[];
  views: readonly { id: number; name: string }[];
  /** His projects, each with its tickets on the Chart and a memory page. */
  projects: readonly string[];
  /** A ticket is ready (ledger/ready.ts): Fleet's Launch draws Start an agent only then. */
  ready: boolean;
  /** From this machine or a paired device: a move that changes something is offered only from one, as its button is drawn only for one. */
  canChange: boolean;
}

// ── Where each result leads ─────────────────────────────────────────────────

/** A result's action: a page, the first press of a two-press control, or the key list. A verb the web doesn't do is no action: it is text (Desk). */
export type Act = { go: string; newTab?: boolean } | { arm: string; fields: Readonly<Record<string, string>> } | { keys: true };

/**
 * Where the pages draw a verb's form, when that isn't the page of the
 * thing it names: a verb that needs no ticket or view, and one
 * named alone whose form is elsewhere than the list of its things. A
 * fragment names the field the form starts at, which the script opens and
 * focuses. A verb neither here nor on a thing's page is its command.
 */
const PAGE_OF: Readonly<Record<string, string>> = {
  home: "/",
  fleet: "/fleet",
  "agent.adopt": "/fleet",
  "agent.project": "/#sea",
  "agent.start": "/fleet#l-ticket",
  "ticket.ready": "/fleet#l-ticket",
  "workspace.list": "/fleet#piers",
  "workspace.status": "/fleet#piers",
  "ticket.new": "/chart#nt-title",
  "view.list": "/chart",
  // The form is on a view not saved (C2): the built default's address, since /chart opens his first saved view (C7).
  "view.save": `${chartAddress(DEFAULT_VIEW)}#sv-name`,
  "review.open": "/",
  seen: "/",
  // Rows' forms on the Chart, where he chooses the ticket: a row's Edit holds its title and, in a view sorted by his
  // order, Up one and Down one.
  "ticket.edit": "/chart",
  "ticket.status": "/chart",
  "ticket.rank": chartAddress({ ...DEFAULT_VIEW, sort: "rank" }),
  "config.show": "/settings/config",
  "config.set": "/settings/config",
  "project.list": "/settings/projects",
  "project.add": "/settings/projects#f-source",
  "project.edit": "/settings/projects",
  "project.archive": "/settings/projects",
  "project.unarchive": "/settings/projects",
  "device.list": "/settings/devices",
  "device.revoke": "/settings/devices",
};

/** A verb named alone whose page draws its button only sometimes: offered only when it does. Launch's Start an agent wants a ticket ready. */
const BARE_WHEN: Readonly<Record<string, (d: PaletteData) => boolean>> = {
  "agent.start": (d) => d.ready,
};

/**
 * The verbs an agent calls about its own run (the agent tools' ticket_file
 * and ticket_note): never offered to him, even as a command. They answer
 * the run they come from; his own ticket is ticket.new.
 */
const AGENTS_OWN: ReadonlySet<string> = new Set(["ticket.file", "ticket.note"]);

/** The things a verb's first argument can name, by that argument's name. */
const THINGS = ["ticket", "target", "view"] as const;
type ThingArg = (typeof THINGS)[number];

/** The thing a verb acts on: its first positional argument's, when that names a ticket or a view. */
function thingOf(v: Verb): ThingArg | null {
  const first = v.args.find((a) => a.positional);
  return first && (THINGS as readonly string[]).includes(first.name) ? (first.name as ThingArg) : null;
}

const peekHref = (slug: string) => `/run/${encodeURIComponent(slug)}`;
/** agent.open's page (paletteRoute): the chat, or Peek, which says where the chat is (W21). */
const openHref = (slug: string) => `/open/${encodeURIComponent(slug)}`;

/** A move offered on one ticket: what it is called when it isn't its verb's own name, and where it leads on a ticket, if it applies there. */
interface Offer {
  name?: string;
  /** A move of its own made through the verb (ticket.done): found by its own name and this, never by the verb's words. */
  move?: string;
  /** Offered when he names the move or the ticket, not only both: on every ticket it applies to, when he names only the move. */
  either: boolean;
  act: (t: PaletteTicket, d: PaletteData) => Act | null;
}

/**
 * The moves on one ticket offered only where its button is (I4), asked of
 * what its page asks, and leading there: Stop's first press (N3: an agent
 * on it), Peek (an agent on it), the chat (its link on record) or else its
 * terminal (devhq can type into it), the start the head offers (startOffered: Start an agent, Start it again or
 * Resume), the head's Done (open, as the head asks), Archive (the status
 * control's Archived, on one not archived), Make it wait on (its page has
 * a ticket to choose, waitChoices) and Stop waiting (it waits on another).
 * A ticket's place, its reviews and its Mark seen are no one ticket's form here: the
 * Chart's order, and the Deck's Review and Finished cards (PAGE_OF), which
 * stand only while they wait on him.
 */
const OWN_PLACE: Readonly<Record<string, readonly Offer[]>> = {
  // The first press asks for the token that names this run; the second, on Peek, is his.
  "agent.stop": [{ either: true, act: (t) => (t.live ? { arm: `/stop/${encodeURIComponent(t.slug)}`, fields: { run: String(t.live.run), token: "" } } : null) }],
  "agent.peek": [{ either: true, act: (t) => (t.live ? { go: peekHref(t.slug) } : null) }],
  // W21: Open the chat only where it opens the chat; with no link, Open its terminal where devhq can type into it.
  "agent.open": [
    { either: true, act: (t) => (t.live?.chat === "link" ? { go: openHref(t.slug), newTab: true } : null) },
    { name: OPEN_TERMINAL, either: true, act: (t) => (t.live?.chat === "terminal" ? { go: `${peekHref(t.slug)}#screen` } : null) },
  ],
  "agent.start": [
    { either: false, act: (t) => (t.start === "start" ? { go: ticketHref(t.slug) } : null) },
    { name: START_AGAIN, either: false, act: (t) => (t.start === "again" ? { go: ticketHref(t.slug) } : null) },
  ],
  "agent.resume": [{ either: true, act: (t) => (t.start === "resume" ? { go: ticketHref(t.slug) } : null) }],
  "ticket.status": [
    { either: false, act: (t) => ({ go: ticketHref(t.slug) }) },
    // T2: the head's Done, the status control's own shortcut, on a ticket not done.
    { name: MOVE_NAMES["ticket.done"]!, move: "ticket.done", either: true, act: (t) => (isOpen(t.status) ? { go: ticketHref(t.slug) } : null) },
  ],
  "ticket.archive": [{ either: false, act: (t) => (t.status !== "archived" ? { go: ticketHref(t.slug) } : null) }],
  "ticket.dep.add": [{ either: false, act: (t, d) => (waitChoices(t.slug, d.tickets, [...t.waitsOn, ...t.holdsUp]).length > 0 ? { go: ticketHref(t.slug) } : null) }],
  "ticket.dep.rm": [{ either: false, act: (t) => (t.waitsOn.length > 0 ? { go: ticketHref(t.slug) } : null) }],
  seen: [{ either: false, act: () => null }],
  "ticket.rank": [{ either: false, act: () => null }],
  "review.open": [{ either: false, act: () => null }],
};

/** A verb on a ticket with no button elsewhere: its form is on the ticket's page, offered when he names both. */
const ON_ITS_PAGE: readonly Offer[] = [{ either: false, act: (t) => ({ go: ticketHref(t.slug) }) }];

// ── Entries ─────────────────────────────────────────────────────────────────

/** What a result says it is. */
type Tag = "Page" | "View" | "Ticket" | "Project" | "Do" | "Keys";

/** Each tag's place among results that match equally well. */
const ORDER: Readonly<Record<Tag, number>> = { Page: 0, View: 1, Ticket: 2, Project: 3, Do: 4, Keys: 5 };

interface Words {
  /** The words of what it is called: a match here counts most. */
  name: readonly string[];
  /** Every other word it can be found by. */
  rest: readonly string[];
}

export interface Entry {
  tag: Tag;
  label: string;
  /** A second line saying where it leads (I5): a ticket's slug and title, or a page, "on Fleet". */
  detail: string | null;
  /** Whether the detail is typed (a slug): the typed face (9.4). */
  typed: boolean;
  act: Act;
  words: Words;
  /** For a verb on a thing: the words of the verb and of the thing apart, both of which the query must name (OWN_PLACE's need only one). */
  pair?: { verb: Words; thing: Words; either: boolean };
  /** A verb named alone, leading to the page its form is on: after the results on one thing that match as well. */
  bare?: true;
  /** A move that changes something: offered only from a device that can change things. */
  changes?: true;
  /** A ticket done or archived: after an open one that matches as well, since open work is what he looks for. */
  closed?: true;
  /** A verb named alone whose page draws its button only sometimes: offered only then (BARE_WHEN). */
  when?: (d: PaletteData) => boolean;
}

/** A verb the web doesn't do: its command, to run at a desk, with its summary's first sentence (N2, I5). */
export interface Desk {
  command: string;
  about: string;
  words: Words;
}

/** Lower-case words, and each word with its punctuation kept whole ("devhq-42", "agent.stop"), so either finds it. */
function searchWords(...texts: (string | null | undefined)[]): string[] {
  return [...new Set(texts.flatMap((t) => (t ? [...t.toLowerCase().split(/\s+/), ...t.toLowerCase().split(/[^\p{L}\p{N}]+/u)] : [])).filter(Boolean))];
}

const words = (name: string[], rest: string[] = []): Words => ({ name, rest });
const merge = (a: Words, b: Words): Words => ({ name: [...a.name, ...b.name], rest: [...a.rest, ...b.rest] });

/**
 * What a verb is called here: its button's name (moves.ts). A verb the
 * table forgot is called by its summary's first clause until it is named,
 * which a test fails on (I4).
 */
export function verbLabel(v: Verb): string {
  return MOVE_NAMES[v.name] ?? firstSentence(v.summary).slice(0, -1);
}

/**
 * What a command does, as "At a desk" says it beneath the command (I5,
 * 9.5): its summary's first clause, as a sentence, "Stop a workspace's
 * services and remove it."; the rest of a summary is command-line help.
 */
export function firstSentence(summary: string): string {
  const first = summary.split(/:\s|\.\s|,\s|;\s|\s\(/)[0].replace(/(^|\s)--(?=\w)/g, "$1").replace(/\.$/, "");
  return `${first}.`;
}

/** The command that does it: devhq, its words, and the arguments it takes in order. */
export function deskCommand(v: Verb): string {
  return ["devhq", ...(v.cli ?? []), ...v.args.filter((a) => a.positional).map(labelOf)].join(" ");
}

/** A verb's words: what the palette calls it, its name and command words; then its summary, which finds nothing alone. */
const verbWords = (v: Verb, name: string | null | undefined): Words => words(searchWords(name, v.name, ...(v.cli ?? [])), searchWords(v.summary));

/** A ticket's words, made once for each ticket as it reads: the palette asks for them on every key he types. */
const ticketWordsMade = new Map<string, Words>();
const MAX_TICKET_WORDS = 20_000;
function ticketWords(t: PaletteTicket): Words {
  const key = `${t.slug}\0${t.title}\0${t.project}\0${t.status}`;
  let w = ticketWordsMade.get(key);
  if (!w) {
    // A bound, so titles edited over months don't pile up: past it, they are made again as asked for.
    if (ticketWordsMade.size >= MAX_TICKET_WORDS) ticketWordsMade.clear();
    w = words(searchWords(t.slug, t.title), searchWords(t.project, STATUS_WORD[t.status]));
    ticketWordsMade.set(key, w);
  }
  return w;
}

const settingsLabel = (tab: string) => `Settings › ${tab[0].toUpperCase()}${tab.slice(1)}`;

/** Where a page leads, as a result's second line says it (I5): "on Fleet", "in Settings › Doctor"; none when the name is that page's own. */
function placeOf(href: string, name: string): string | null {
  const path = href.split(/[?#]/)[0];
  const tab = /^\/settings\/([a-z]+)$/.exec(path);
  const place = path === "/" ? "on the Deck" : path === "/chart" ? "on the Chart" : path === "/fleet" ? "on Fleet" : tab ? `in ${settingsLabel(tab[1])}` : null;
  return place === null || place.endsWith(name) ? null : place;
}

/** What each page holds, by the names its sections go by, so "launch" finds Fleet and "logbook" the Deck. */
const PAGE_HOLDS: Readonly<Record<(typeof PAGES)[number]["page"], readonly string[]>> = {
  deck: ["waiting", "sea", "boats", "logbook", "tidy", "map", "key"],
  chart: ["tickets", "views", "table", "board", "filters"],
  fleet: ["fuel", "room", "machines", "piers", "sessions", "services", "launch"],
};

/** The key list: a result of its own, so the palette finds the keys too. */
const KEYS_ENTRY: Entry = { tag: "Keys", label: "Keys", detail: "Every key, and where it works", typed: false, act: { keys: true }, words: words(["keys", "keyboard", "shortcuts", "?"], ["list", "help"]) };

/** A move offered on each ticket (or target) it applies to: what it is called, its words, and where it leads on one. */
interface OnTicket {
  label: string;
  words: Words;
  /** Offered when he names the move or the ticket, not only both (OWN_PLACE's). */
  either: boolean;
  act: (t: PaletteTicket, d: PaletteData) => Act | null;
  /** It changes something: offered only from a device that can change things. */
  changes: boolean;
}

/** A verb offered on each view, named alone. */
interface OnFew {
  label: string;
  words: Words;
  /** It changes something: offered only from a device that can change things. */
  changes: boolean;
}

/** Whether a verb changes something (it posts): its button is drawn only for a device that can change things. */
const changes = (v: Verb): boolean => v.http !== null && v.http.method !== "GET";

/**
 * The verb table as the palette reads it, made once for each table (it
 * never changes while devhq runs): the pages and verbs that lead to one
 * page, the commands at a desk, and the verbs offered on each ticket or
 * view, which are matched against those per request.
 */
interface VerbIndex {
  pages: Entry[];
  /** Verbs named alone, each to the page its form is on, after the keys. */
  bare: Entry[];
  desk: Desk[];
  onTicket: OnTicket[];
  onView: OnFew[];
}

const indexed = new WeakMap<readonly Verb[], VerbIndex>();

function verbIndex(verbs: readonly Verb[]): VerbIndex {
  const made = indexed.get(verbs);
  if (made) return made;
  const pages: Entry[] = PAGES.map((p) => ({ tag: "Page", label: p.label, detail: null, typed: false, act: { go: p.href }, words: words(searchWords(p.label, p.page, ...PAGE_HOLDS[p.page])) }));
  for (const tab of SETTINGS_TABS) {
    pages.push({ tag: "Page", label: settingsLabel(tab), detail: null, typed: false, act: { go: `/settings/${tab}` }, words: words(searchWords(settingsLabel(tab))) });
  }
  const index: VerbIndex = { pages, bare: [], desk: [], onTicket: [], onView: [] };
  for (const v of verbs) {
    if (AGENTS_OWN.has(v.name)) continue;
    const named = MOVE_NAMES[v.name];
    const atDesk = () => {
      if (v.cli) index.desk.push({ command: deskCommand(v), about: firstSentence(v.summary), words: verbWords(v, named) });
    };
    // A verb the web doesn't do, or that no page draws a button for, has no thing to be offered on and no page: it is its command.
    if (v.http === null || named === null) {
      atDesk();
      continue;
    }
    const name = verbLabel(v);
    const thing = thingOf(v);
    const change = changes(v);
    const offers = OWN_PLACE[v.name] ?? (thing === "ticket" || thing === "target" ? ON_ITS_PAGE : []);
    for (const o of offers) {
      const label = o.name ?? name;
      index.onTicket.push({ label, words: o.move ? words(searchWords(label, o.move), searchWords(v.summary)) : verbWords(v, label), either: o.either, act: o.act, changes: change });
    }
    // Views are few: a verb on one is offered on each when he names the verb alone.
    if (thing === "view") index.onView.push({ label: name, words: verbWords(v, name), changes: change });
    // Named alone: the page its form is on. One offered on each ticket it applies to, or on each view, has no
    // page of its own unless PAGE_OF names one: the thing's own result leads to its page.
    const page = PAGE_OF[v.name] ?? null;
    if (page) {
      const when: ((d: PaletteData) => boolean) | undefined = BARE_WHEN[v.name];
      index.bare.push({ tag: "Do", label: name, detail: placeOf(page, name), typed: false, act: { go: page }, words: verbWords(v, name), bare: true, ...(change ? { changes: true as const } : {}), ...(when !== undefined ? { when } : {}) });
    }
    else if (!thing && offers.length === 0) atDesk();
  }
  indexed.set(verbs, index);
  return index;
}

const ticketEntry = (t: PaletteTicket): Entry => ({
  tag: "Ticket",
  label: t.title,
  detail: `${t.slug} · ${STATUS_WORD[t.status]}`,
  typed: true,
  act: { go: ticketHref(t.slug) },
  words: ticketWords(t),
  ...(isOpen(t.status) ? {} : { closed: true as const }),
});

/** A verb on one ticket, leading where `act` says. */
const onTicketEntry = (v: OnTicket, t: PaletteTicket, act: Act): Entry => {
  const tw = ticketWords(t);
  return { tag: "Do", label: v.label, detail: `${t.slug} · ${t.title}`, typed: true, act, words: merge(v.words, tw), pair: { verb: v.words, thing: tw, either: v.either } };
};

/** The results that aren't one ticket's: pages, his projects' memory, views, his projects, the verbs on each view, the keys, and the verbs named alone; in the order they rank on a tie. */
function fewEntries(d: PaletteData, index: VerbIndex): Entry[] {
  const entries = [...index.pages];
  for (const name of d.projects) {
    const label = `${name}'s memory`;
    entries.push({ tag: "Page", label, detail: null, typed: false, act: { go: `/memory/${encodeURIComponent(name)}` }, words: words(searchWords(label, name)) });
  }
  for (const v of d.views) entries.push({ tag: "View", label: v.name, detail: null, typed: false, act: { go: `/chart/view/${v.id}` }, words: words(searchWords(v.name), ["view"]) });
  for (const name of d.projects) {
    entries.push({ tag: "Project", label: name, detail: "on the Chart", typed: false, act: { go: projectChartHref(name) }, words: words(searchWords(name), ["project"]) });
  }
  entries.push(KEYS_ENTRY);
  for (const v of index.onView) {
    if (v.changes && !d.canChange) continue;
    for (const x of d.views) {
      const tw = words(searchWords(x.name));
      entries.push({ tag: "Do", label: v.label, detail: x.name, typed: false, act: { go: `/chart/view/${x.id}` }, words: merge(v.words, tw), pair: { verb: v.words, thing: tw, either: true } });
    }
  }
  entries.push(...index.bare.filter((e) => (d.canChange || !e.changes) && (e.when?.(d) ?? true)));
  return entries;
}

/** The moves on tickets this device is offered: those that change something only from one that can change things. */
const onTicketFor = (index: VerbIndex, d: PaletteData): OnTicket[] => (d.canChange ? index.onTicket : index.onTicket.filter((v) => !v.changes));

/**
 * Every result the palette can offer for `d`, and the verbs it can only
 * name as commands: each ticket, and each verb on each ticket it applies
 * to, made out in full. Only what lists every action uses it (#23's walk);
 * resultsFor matches without making them.
 */
export function paletteEntries(d: PaletteData): { entries: Entry[]; desk: Desk[] } {
  const index = verbIndex(d.verbs);
  const pairs = onTicketFor(index, d).flatMap((v) => d.tickets.flatMap((t) => {
    const act = v.act(t, d);
    return act ? [onTicketEntry(v, t, act)] : [];
  }));
  return { entries: [...fewEntries(d, index), ...d.tickets.map(ticketEntry), ...pairs], desk: index.desk };
}

// ── Matching ────────────────────────────────────────────────────────────────

/** The query as words: lower case, split at spaces, at most twelve of them. */
const queryWords = (q: string): string[] => q.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 12);

/** How well a word of the query finds `w`: 0 when it doesn't. A name's word counts most, a whole word more than its start. */
function wordScore(q: string, w: Words): number {
  const best = (list: readonly string[], whole: number, start: number) => list.reduce((s, x) => Math.max(s, x === q ? whole : x.startsWith(q) ? start : 0), 0);
  return Math.max(best(w.name, 4, 3), best(w.rest, 2, 1));
}

/**
 * The score of something whose words score `scores` (one for each word of
 * the query): 0 when a word finds nothing in it, or when none finds what
 * it is called (a summary's passing word finds nothing alone).
 */
function total(scores: readonly number[]): number {
  let sum = 0;
  let named = false;
  for (const s of scores) {
    if (s === 0) return 0;
    named ||= s >= 3;
    sum += s;
  }
  return named ? sum : 0;
}

const scoresOf = (q: readonly string[], w: Words): number[] => q.map((x) => wordScore(x, w));

/**
 * One more for a name that starts with what he typed (I4): a move's own
 * name outranks a word inside another's, so "start" lists Start an agent
 * before the view Ready to start. Only for something the query found.
 */
function ownName(q: readonly string[], label: string, s: number): number {
  return s > 0 && startsName(q.join(" "), label) ? s + 1 : s;
}

/** Each name as a query's start is matched against it, lower case and without a leading "+": made once per name, as a ticket's words are. */
const nameStartMade = new Map<string, string>();
function startsName(q: string, label: string): boolean {
  let start = nameStartMade.get(label);
  if (start === undefined) {
    if (nameStartMade.size >= MAX_TICKET_WORDS) nameStartMade.clear();
    start = label.toLowerCase().replace(/^[^\p{L}\p{N}]+/u, "");
    nameStartMade.set(label, start);
  }
  return start.startsWith(q);
}

/**
 * Its score for the query, as total says, and 0 for a verb on a thing
 * that the query doesn't name both of, unless either will do; one more for
 * a name that starts with the query.
 */
function score(q: readonly string[], e: { label: string; words: Words; pair?: Entry["pair"] }): number {
  if (!e.pair) return ownName(q, e.label, total(scoresOf(q, e.words)));
  return ownName(q, e.label, pairScore(scoresOf(q, e.pair.verb), scoresOf(q, e.pair.thing), e.pair.either));
}

/**
 * A verb on a thing, from each one's scores alone: the better of the two
 * for each word of the query, as total adds them. A verb that leads to the
 * thing's own page is offered only when he names both: the thing's own
 * result goes there already. Run for every ticket a verb may be on, so it
 * makes nothing.
 */
function pairScore(verb: readonly number[], thing: readonly number[], either: boolean): number {
  let sum = 0;
  let named = false;
  let verbNamed = false;
  let thingNamed = false;
  for (let i = 0; i < verb.length; i++) {
    const a = verb[i]!;
    const b = thing[i]!;
    verbNamed ||= a > 0;
    thingNamed ||= b > 0;
    const best = a > b ? a : b;
    if (best === 0) return 0;
    named ||= best >= 3;
    sum += best;
  }
  return named && (either || (verbNamed && thingNamed)) ? sum : 0;
}

/** At most this many results to choose from, and commands beneath them. */
const MAX_RESULTS = 12;
const MAX_DESK = 3;

/** Where an action leads, as one string: two results that lead the same way are one. */
const actKey = (a: Act): string => ("go" in a ? `go ${a.go}` : "arm" in a ? `arm ${a.arm}` : "keys");

interface Ranked {
  e: Entry;
  s: number;
  /** Its place in paletteEntries' order, which breaks the last tie. */
  at: number;
}

/** Equally good: a page before a ticket before a verb, an open ticket before a closed one, a verb on one thing before one named alone, and the shorter name, which the query says more of. */
const better = (a: Ranked, b: Ranked): number =>
  b.s - a.s ||
  ORDER[a.e.tag] - ORDER[b.e.tag] ||
  Number(!!a.e.closed) - Number(!!b.e.closed) ||
  Number(!!a.e.bare) - Number(!!b.e.bare) ||
  a.e.label.length - b.e.label.length ||
  a.e.label.localeCompare(b.e.label) ||
  a.at - b.at;

/** The best `k` of what is offered one by one, by `before`, kept sorted: what can't make the list is dropped as it comes. */
function bestOf(k: number, before: (a: Ranked, b: Ranked) => number): { offer: (r: Ranked) => void; items: Ranked[] } {
  const items: Ranked[] = [];
  return {
    items,
    offer(r) {
      if (items.length === k && before(r, items[k - 1]!) >= 0) return;
      let lo = 0;
      let hi = items.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (before(items[mid]!, r) <= 0) lo = mid + 1;
        else hi = mid;
      }
      items.splice(lo, 0, r);
      if (items.length > k) items.pop();
    },
  };
}

/**
 * The results for a query: the best first, one per place they lead to, at
 * most MAX_RESULTS; and the commands that match, at most MAX_DESK. An empty
 * query offers the pages, the saved views and the keys.
 *
 * Bounded however many tickets there are: each ticket's words are made
 * once (ticketWords) and scored once against the query; a verb on tickets
 * is scored once, and each pair is the two scores put together, never an
 * entry made for every ticket. Only the best MAX_RESULTS tickets, and of
 * each verb's pairs, are kept as they come, since the list never shows
 * more of either.
 */
export function resultsFor(d: PaletteData, q: string): { results: Entry[]; desk: Desk[] } {
  const index = verbIndex(d.verbs);
  const qw = queryWords(q);
  const qs = qw.join(" ");
  if (qw.length === 0) {
    const pages = new Set<string>([...PAGES.map((p) => p.href), `/settings/${SETTINGS_TABS[0]}`]);
    const first = [...index.pages, ...d.views.map((v): Entry => ({ tag: "View", label: v.name, detail: null, typed: false, act: { go: `/chart/view/${v.id}` }, words: words([]) })), KEYS_ENTRY];
    return { results: first.filter((e) => ("go" in e.act && e.tag === "Page" && pages.has(e.act.go)) || e.tag === "View" || e.tag === "Keys").slice(0, MAX_RESULTS), desk: [] };
  }
  const ranked: Ranked[] = [];
  const few = fewEntries(d, index);
  few.forEach((e, at) => {
    const s = score(qw, e);
    if (s > 0) ranked.push({ e, s, at });
  });
  // The tickets after the rest, then each verb's pairs, as paletteEntries lists them.
  let at = few.length;
  const tickets = bestOf(MAX_RESULTS, better);
  const thingTotals: number[] = [];
  const thingScores = d.tickets.map((t, i) => {
    const ts = scoresOf(qw, ticketWords(t));
    const s = total(ts);
    thingTotals.push(s);
    if (s > 0) tickets.offer({ e: ticketEntry(t), s: startsName(qs, t.title) ? s + 1 : s, at: at + i });
    return ts;
  });
  at += d.tickets.length;
  ranked.push(...tickets.items);
  for (const v of onTicketFor(index, d)) {
    const vs = scoresOf(qw, v.words);
    // Named in no word, a verb leads nowhere he asked about unless either will do, and then only on a ticket named whole.
    const named = vs.some((s) => s > 0);
    if (!named && !v.either) {
      at += d.tickets.length;
      continue;
    }
    // One verb's pairs share their tag and name, so they rank by score, then by the ticket's place: the best are kept as
    // they come, and only those are made into entries.
    const best: { s: number; i: number; act: Act }[] = [];
    // Its name starts with the query or doesn't, the same on every ticket.
    const plus = startsName(qs, v.label) ? 1 : 0;
    d.tickets.forEach((t, i) => {
      // Named in no word, the verb adds nothing: its pair scores as the ticket alone does (pairScore with every verb score 0).
      const paired = named ? pairScore(vs, thingScores[i]!, v.either) : thingTotals[i]!;
      const s = paired === 0 ? 0 : paired + plus;
      if (s === 0 || (best.length === MAX_RESULTS && s <= best[MAX_RESULTS - 1]!.s)) return;
      const act = v.act(t, d);
      if (!act) return;
      const after = best.findIndex((x) => x.s < s);
      best.splice(after === -1 ? best.length : after, 0, { s, i, act });
      if (best.length > MAX_RESULTS) best.pop();
    });
    ranked.push(...best.map((x) => ({ e: onTicketEntry(v, d.tickets[x.i]!, x.act), s: x.s, at: at + x.i })));
    at += d.tickets.length;
  }
  ranked.sort(better);
  const seen = new Set<string>();
  const results: Entry[] = [];
  for (const { e } of ranked) {
    const key = actKey(e.act);
    if (seen.has(key)) continue;
    seen.add(key);
    results.push(e);
    if (results.length === MAX_RESULTS) break;
  }
  const desk = index.desk
    .map((x) => ({ x, s: total(scoresOf(qw, x.words)) }))
    .filter((y) => y.s > 0)
    .sort((a, b) => b.s - a.s || a.x.command.localeCompare(b.x.command))
    .slice(0, MAX_DESK)
    .map((y) => y.x);
  return { results, desk };
}

// ── The fragment ────────────────────────────────────────────────────────────

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * One result as an option of the list: a link, or a button that posts its
 * form (outside the list) or opens the key list. The field's arrows choose
 * among them, and each is in the tab order too, so a long list scrolls
 * from the keyboard and every result is reached by Tab (I2).
 */
function option(e: Entry, i: number): Html {
  const id = `pal-o-${i}`;
  const inner = html`<span class="pal-k">${e.tag}</span><span class="pal-l">${e.label}</span>${e.detail !== null && html`<span class="${cls("pal-d", e.typed && "typed")}">${e.detail}</span>`}`;
  const a = e.act;
  if ("go" in a) return html`<a role="option" id="${id}" class="pal-o" href="${a.go}" aria-selected="false"${a.newTab ? raw(' target="_blank" rel="noopener noreferrer"') : ""}>${inner}</a>`;
  if ("arm" in a) return html`<button role="option" id="${id}" class="pal-o" type="submit" form="pal-f-${i}" aria-selected="false">${inner}</button>`;
  return html`<button role="option" id="${id}" class="pal-o" type="button" data-keys aria-selected="false">${inner}</button>`;
}

/** The form a two-press result posts, outside the list so the list holds options alone: its first press, with no token (N3). */
function armForm(e: Entry, i: number): Html | null {
  const a = e.act;
  if (!("arm" in a)) return null;
  return html`<form id="pal-f-${i}" method="post" action="${a.arm}" hidden>${Object.entries(a.fields).map(([k, v]) => html`<input type="hidden" name="${k}" value="${v}">`)}</form>`;
}

/**
 * The results as the palette shows them: the list, which the field drives
 * (role combobox, its active option by aria-activedescendant), the first
 * presses' forms, and the commands that match, as text. `data-said` is
 * what the polite live region says of them.
 */
export function resultsFragment(r: { results: readonly Entry[]; desk: readonly Desk[] }, q: string): Html {
  const n = r.results.length;
  const said = n === 0 ? (r.desk.length === 0 ? "Nothing matches." : `Nothing here does that. ${plural(r.desk.length, "command")} at a desk.`) : `${plural(n, "result")}.`;
  return html`<div class="pal-results" id="pal-results" data-count="${n}" data-said="${said}">${
    n > 0 && html`<div role="listbox" id="pal-list" aria-label="Results">${r.results.map(option)}</div>${r.results.map(armForm)}`
  }${n === 0 && r.desk.length === 0 && html`<p class="pal-none">Nothing matches <span class="typed">${q.trim()}</span>.</p>`}${
    r.desk.length > 0 &&
    html`<section class="pal-desk" aria-labelledby="pal-desk-h"><h3 id="pal-desk-h" class="label">At a desk</h3><ul>${r.desk.map((x) => html`<li><code class="cmd">${x.command}</code><p>${x.about}</p></li>`)}</ul></section>`
  }</div>`;
}

// ── The route ───────────────────────────────────────────────────────────────

interface RunRow {
  id: number;
  ticket_id: number;
  harness: HarnessId;
  harness_session_id: string | null;
  terminal_backend: string;
  ended_at: number | null;
}

/**
 * What the palette reads, from the ledger and the registry: nothing asks
 * hc, so a key press is a few small queries. Of each ticket, its slug,
 * title, status and project alone (its text, often long, is never read
 * here); of the runs the facts a page reads
 * hold (live, or ended since lookbackStart), which is live and whether its
 * chat link is on record (`linked`: the transcripts' record of its
 * session), and each ticket's newest, whose start its page offers
 * (againMove, startOffered); and what waits on what. The empty query, asked as the
 * palette opens (`words: false`), offers pages, views and the keys, so it
 * reads the views alone.
 */
export function readPalette(canChange: boolean, o: { words?: boolean; linked?: (harness: HarnessId, sessionId: string) => boolean; now?: number } = {}): PaletteData {
  const views = listViews().map((v) => ({ id: v.id, name: v.name }));
  if (o.words === false) return { verbs: VERBS, tickets: [], views, projects: [], ready: false, canChange };
  const db = getDb();
  const runs = db
    .query("SELECT id, ticket_id, harness, harness_session_id, terminal_backend, ended_at FROM runs WHERE ticket_id IS NOT NULL AND (ended_at IS NULL OR ended_at >= ?) ORDER BY started_at, id")
    .all(lookbackStart(o.now ?? Date.now())) as RunRow[];
  const live = new Map(runs.filter((r) => r.ended_at === null).map((r) => [r.ticket_id, r]));
  // Each ticket's newest run, newest last, as its page's head judges its start (peek.ts lastRunOf).
  const last = new Map(runs.map((r) => [r.ticket_id, r]));
  const deps = db.query("SELECT t.slug AS waits, d.slug AS on_ FROM ticket_dependencies x JOIN tickets t ON t.id = x.ticket_id JOIN tickets d ON d.id = x.depends_on_id").all() as { waits: string; on_: string }[];
  const linked = (from: "waits" | "on_", to: "waits" | "on_") => {
    const out = new Map<string, string[]>();
    for (const x of deps) out.set(x[from], [...(out.get(x[from]) ?? []), x[to]]);
    return out;
  };
  const waitsOn = linked("waits", "on_");
  const holdsUp = linked("on_", "waits");
  const tickets = db.query("SELECT id, slug, title, status, project FROM tickets ORDER BY id DESC").all() as { id: number; slug: string; title: string; status: TicketStatus; project: string }[];
  const chatOf = (r: RunRow): "link" | "terminal" | null =>
    r.harness_session_id !== null && o.linked?.(r.harness, r.harness_session_id) ? "link" : r.terminal_backend === "hc" ? "terminal" : null;
  // A run of a harness devhq no longer knows can't be carried on: started again.
  const known = (r: RunRow | undefined): RunRow | null => (r === undefined ? null : (HARNESSES as readonly string[]).includes(r.harness) ? r : { ...r, harness_session_id: null, harness: HARNESSES[0] });
  const ticketOf = (t: (typeof tickets)[number]): PaletteTicket => {
    const on = live.get(t.id);
    return {
      slug: t.slug,
      title: t.title,
      status: t.status,
      project: t.project,
      live: on ? { run: on.id, chat: chatOf(on) } : null,
      start: startOffered(t.status, on ? null : againMove(known(last.get(t.id)))),
      waitsOn: waitsOn.get(t.slug) ?? [],
      holdsUp: holdsUp.get(t.slug) ?? [],
    };
  };
  return {
    verbs: VERBS,
    tickets: tickets.map(ticketOf),
    views,
    projects: projectNames(),
    ready: hasReadyTicket(),
    canChange,
  };
}

/** The longest query read: more says nothing a shorter one doesn't. */
const MAX_QUERY = 200;

/**
 * GET /palette?q=: the results fragment. GET /open/<target>: agent.open on
 * the web, a link that changes nothing: to the session's chat when it has
 * a Remote Control link (only claude.ai's, isChatUrl), otherwise to Peek,
 * which says where its chat is (W21). The palette's Open the chat and the
 * key o lead here. Null for any other request.
 */
export async function paletteRoute(r: WebRequest, kit: RouteKit): Promise<Response | null> {
  const get = r.req.method === "GET" || r.req.method === "HEAD";
  if (!get) return null;
  const path = r.url.pathname;
  if (path === "/palette") {
    const q = (r.url.searchParams.get("q") ?? "").slice(0, MAX_QUERY);
    let store: TranscriptStore | null = null;
    try {
      store = r.web().verbs.transcripts();
    } catch {
      // A cache that couldn't open (the keeper logged why) has no links to give; the palette still answers.
    }
    // A chat link devhq has on record: the transcripts' chat for the session, only a Remote Control address (isChatUrl).
    const linked = (harness: HarnessId, sessionId: string): boolean => {
      const url = store?.chatBySession(harness, sessionId)?.chatUrl;
      return !!url && isChatUrl(url);
    };
    return kit.htmlResponse(resultsFragment(resultsFor(readPalette(r.canChange, { words: queryWords(q).length > 0, linked }), q), q).text);
  }
  const open = /^\/open\/([^/]+(?:\/[^/]+)?)$/.exec(path);
  if (open) {
    let target: string;
    try {
      target = decodeURIComponent(open[1]!);
    } catch {
      return new Response("That address isn't well formed.", { status: 400 });
    }
    const chat = await chatOf(r, kit, target);
    const to = chat?.kind === "remote" && isChatUrl(chat.url) ? chat.url : peekHref(target);
    return new Response(null, { status: 303, headers: { location: to, "referrer-policy": "no-referrer" } });
  }
  return null;
}

/** The target's chat, as agent.open says it; null when devhq knows no such target (Peek says so). */
async function chatOf(r: WebRequest, kit: RouteKit, target: string): Promise<ChatDestination | null> {
  try {
    const res = await verbNamed("agent.open").handler({ target }, kit.verbContext(r.web(), r.device));
    return (res.chat as ChatDestination | undefined) ?? null;
  } catch (err) {
    if (err instanceof DevhqError) return null;
    throw err;
  }
}
