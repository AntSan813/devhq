/**
 * The Ticket page's model (ui-spec 2.5): one ticket, what is happening on
 * it now, what it waits on and holds up, its fields, its images, and its log.
 * `ticketPage` is pure: facts and rows in, the page's data out. `readTicketPage`
 * is its edge, reading the rows the facts don't carry (the ticket whole, its
 * edges, events, images, and its workspace's services and slug); it writes
 * nothing.
 *
 * The log is the ticket's events, newest first, each said as a sentence
 * about "it" with who did it beside it (2.5 region 7). An event devhq has
 * no sentence for is left out rather than shown by its kind (F4: nothing
 * devhq says is a database name).
 */
import { getDependencies, getDependents } from "./dependencies";
import type { Facts, WorkspaceFact } from "./facts";
import { filingRun, isFiledByAgent } from "./filed-by";
import { serviceStates, type ServiceState } from "./fleet-read";
import { actorOf, dataOf, eventsOfTicket, type EventRow } from "./ledger/events";
import { runsOfTicket, type Run } from "./ledger/runs";
import type { Part } from "./logbook";
import { isOpen, waitingList, type Card } from "./needs";
import { byProject, peekOf, type PeekFacts, type TrackChoices } from "./peek";
import { sessionsOf, type Session } from "./sessions";
import { listTicketImages, type TicketImage } from "./ticket-images";
import type { Ticket, TicketStatus } from "./tickets";
import { getWorkspaceByUid } from "./workspaces";

/** A service its workspace declares: running or stopped, addressable (a page a browser opens) or not, its port and Caddy's address for it. */
export type TicketService = Pick<ServiceState, "name" | "url" | "port" | "running" | "addressable">;

/** Another ticket, as the page names it: a link to its page, with its status. */
export interface TicketMention {
  slug: string;
  title: string;
  status: TicketStatus;
}

/** One line of the log: when, who, and what, as parts so a ticket in it can be a link. */
export interface LogLine {
  at: number;
  event: number;
  who: string;
  /** Whether it was his: the page sets his apart (K2 is for his words; this is only a mark beside them). */
  mine: boolean;
  parts: Part[];
  /** Taken back since by an undo. */
  undone: boolean;
}

export interface TicketPage {
  ticket: Ticket;
  /** Who filed it: he did, or an agent's run, with its reason in its words. */
  filed: { by: "you" } | { by: "agent"; run: number | null; reason: string | null };
  /** What is happening on it now (Peek's facts for it): its live session, chat, to-do list, workspace, and the move that starts one. */
  peek: PeekFacts;
  /** Its live workspace, with its branch, project and Caddy slug; null with none. */
  workspace: { uid: string; dir: string; branch: string; project: string; machine: string | null; slug: string | null } | null;
  /** Every service that workspace declares, running or not, with its port and where Caddy serves it; null where devhq can't tell (another machine, no workspace). */
  services: TicketService[] | null;
  /** The cards waiting on him about it (ui-spec 3), for its head's waiting state. */
  cards: Card[];
  waitsOn: TicketMention[];
  holdsUp: TicketMention[];
  /** What "Make it wait on" offers: the open tickets it doesn't wait on or hold up already, grouped by project (S7). */
  canWaitOn: TrackChoices["groups"];
  log: LogLine[];
  images: TicketImage[];
}

// ── The log ─────────────────────────────────────────────────────────────────

const STATUS_SAID: Readonly<Record<string, string>> = {
  inbox: "To do",
  refined: "Ready",
  in_progress: "In progress",
  blocked: "Blocked",
  in_review: "In review",
  done: "Done",
  archived: "Archived",
};

/** A field as a sentence names it: "its technical details", "its blocked reason". */
const FIELD_WORDS: Readonly<Record<string, string>> = {
  title: "title",
  overview: "overview",
  story: "story",
  requirements: "requirements",
  technical_details: "technical details",
  blocked_reason: "blocked reason",
  archived_reason: "archived reason",
  assignee: "owner",
  external_ref: "external reference",
  is_epic: "epic flag",
};

/** A field in words: its own, else its name with spaces; never a name read off an object's prototype (one from an address). */
export const fieldWordOf = (field: string): string => (Object.hasOwn(FIELD_WORDS, field) ? FIELD_WORDS[field]! : field.replace(/_/g, " "));

const ENDED_SAID: Readonly<Record<string, string>> = { exited: "exited", failed: "failed", migrated: "was carried over from devhq v1" };

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" ? v : null);
const quoted = (v: string): string => `"${v.length > 60 ? `${v.slice(0, 59)}…` : v}"`;
const status = (v: unknown): string => STATUS_SAID[String(v)] ?? String(v);

interface LogInputs {
  ticket: Pick<Ticket, "id">;
  /** The ticket's runs, for which harness an agent's event was. */
  runs: readonly Run[];
  /** Every ticket by slug, for the ones an event names. */
  tickets: readonly { slug: string; title: string }[];
  /** The home machine's name, for a run on none. */
  home: string;
}

/** Who did it, as the log marks it: you, the agent's harness, devhq. */
function whoOf(e: EventRow, run: Run | null): string {
  switch (actorOf(e.actor)) {
    case "you":
      return "you";
    case "agent":
      return run?.harness ?? "an agent";
    default:
      // The watcher saw it (daemon), or devhq v1 wrote it with no actor: an agent's own doing is its harness's, a pull
      // request's GitHub's. A run devhq started itself (a retired rule's or schedule's) was devhq's doing, not the agent's.
      if (run && e.kind.startsWith("run.") && e.kind !== "run.started") return run.harness;
      return e.kind.startsWith("pr.") ? "GitHub" : "devhq";
  }
}

/** What an event did to "it", or null for one the log doesn't tell. */
function said(e: EventRow, run: Run | null, i: LogInputs): Part[] | null {
  const d = dataOf(e);
  const other = (slug: unknown): Part => {
    const s = String(slug);
    const t = i.tickets.find((x) => x.slug === s);
    return t ? { ticket: { slug: t.slug, title: t.title } } : { name: s };
  };
  const pr: Part = { pr: { number: num(d.number) ?? 0, url: str(d.url) } };
  const harness = run?.harness ?? str(d.harness) ?? "an agent";
  switch (e.kind) {
    case "ticket.created":
      return [{ text: `made it, in ${status(d.status ?? "inbox")}.` }];
    case "ticket.edited": {
      const field = fieldWordOf(String(d.field));
      // A long field's text is the ticket's, not the log's: the event names the field alone.
      if (!("from" in d) && !("to" in d)) return [{ text: `changed its ${field}.` }];
      const from = String(d.from ?? "");
      const to = String(d.to ?? "");
      if (d.field === "is_epic") return [{ text: to === "true" ? "marked it an epic." : "unmarked it as an epic." }];
      if (from === "") return [{ text: `set its ${field} to ${quoted(to)}.` }];
      if (to === "") return [{ text: `cleared its ${field}.` }];
      return [{ text: `changed its ${field} from ${quoted(from)} to ${quoted(to)}.` }];
    }
    case "ticket.status": {
      const why = str(d.reason);
      if (d.to === "archived") return [{ text: `archived it${why ? `: ${quoted(why)}` : ""}.` }];
      return [{ text: `moved it from ${status(d.from)} to ${status(d.to)}.` }];
    }
    case "ticket.dep_added":
      return [{ text: "made it wait on " }, other(d.on), { text: "." }];
    case "ticket.dep_removed":
      return [{ text: "stopped it waiting on " }, other(d.on), { text: "." }];
    case "ticket.ranked":
      // Numbered again beside another's move: nothing he did to this one.
      return d.renumbered === true ? null : [{ text: "moved it in the order." }];
    case "ticket.noted":
      return [{ text: "added a note to its technical details." }];
    case "run.started": {
      const on = run ? ` on ${run.machine ?? i.home}` : "";
      if (d.adopted === true) return [{ text: `put ${harness} on it${on && `,${on}`}.` }];
      return [{ text: `${typeof d.resumed === "number" ? "resumed" : "started"} ${harness}${on}.` }];
    }
    case "run.blocked":
      return [{ attention: "stopped for you" }, { text: "." }];
    case "run.unblocked":
      return [{ text: "went on." }];
    case "run.finished":
      return [{ text: "finished a turn." }];
    case "run.ended": {
      const reason = str(d.reason) ?? run?.end_reason ?? null;
      if (reason === "lost") return [{ text: "lost its terminal: it is " }, { attention: "lost" }, { text: "." }];
      if (reason === "stopped") return [{ text: `stopped ${harness}.` }];
      return reason && ENDED_SAID[reason] ? [{ text: `${ENDED_SAID[reason]}.` }] : null;
    }
    case "run.seen":
      return [{ text: "marked it seen." }];
    case "run.typed":
      // T9: that he typed, never what.
      return [{ text: `typed into ${harness}'s terminal.` }];
    case "service.died":
      return [{ text: "The " }, { name: str(d.service) ?? "a" }, { text: " service " }, { attention: "died" }, { text: "." }];
    case "service.stopped":
      return [{ text: "stopped the " }, { name: str(d.service) ?? "a" }, { text: " service." }];
    case "service.restarted":
      return [{ text: "restarted the " }, { name: str(d.service) ?? "a" }, { text: " service." }];
    case "pr.opened":
      return [pr, { text: " opened." }];
    case "pr.merged":
      return [pr, { text: " merged." }];
    case "review.arrived": {
      const check = str(d.check);
      if (check) return [{ text: `${check} failed on ` }, pr, { text: "." }];
      return [{ text: "reviewed " }, pr, { text: "." }];
    }
    case "workspace.created":
      return [{ text: "made its workspace." }];
    case "workspace.ready":
      return [{ text: "its workspace is ready." }];
    case "workspace.unready":
      return [{ text: "its workspace isn't merged any more." }];
    case "workspace.removed":
      return [{ text: "removed its workspace." }];
    default:
      return null;
  }
}

/** A review's author is who did it: GitHub's, never devhq's. */
const reviewer = (e: EventRow): string | null => (e.kind === "review.arrived" && !str(dataOf(e).check) ? str(dataOf(e).reviewer) : null);

/** The ticket's events as its log: newest first, each that the log tells, with who did it. Pure. */
export function ticketLog(events: readonly EventRow[], i: LogInputs): LogLine[] {
  return events
    .flatMap((e): LogLine[] => {
      const run = e.run_id === null ? null : (i.runs.find((r) => r.id === e.run_id) ?? null);
      const parts = said(e, run, i);
      if (!parts) return [];
      return [{ at: e.at, event: e.id, who: reviewer(e) ?? whoOf(e, run), mine: e.actor === "you", parts, undone: dataOf(e).undone !== undefined }];
    })
    .sort((a, b) => b.at - a.at || b.event - a.event);
}

// ── The page ────────────────────────────────────────────────────────────────

export interface TicketPageInputs {
  facts: Facts;
  sessions: readonly Session[];
  ticket: Ticket;
  events: readonly EventRow[];
  runs: readonly Run[];
  waitsOn: readonly TicketMention[];
  holdsUp: readonly TicketMention[];
  images: readonly TicketImage[];
  /** The services home's workspaces declare (fleet-read.ts serviceStates), by workspace uid. */
  services: readonly ServiceState[];
  /** Its workspaces' Caddy slugs (the workspaces row's), by uid. */
  slugs: Readonly<Record<string, string | null>>;
}

/** The workspace its page is about (Peek's: the one its live run is in, else its own), as facts list it; null with none. Pure. */
export function ticketWorkspace(facts: Facts, sessions: readonly Session[], slug: string): WorkspaceFact | null {
  const { peek } = peekOf(facts, sessions, slug);
  return peek.workspace ? (facts.workspaces.find((w) => w.uid === peek.workspace!.uid) ?? null) : null;
}

/**
 * The tickets one can be made to wait on (S7), as its page's select offers
 * them: the other open tickets, less those it already waits on or holds
 * up (`linked`, by slug). The palette offers Make it wait on only where
 * there is one. Pure.
 */
export const waitChoices = <T extends { slug: string; status: TicketStatus }>(slug: string, tickets: readonly T[], linked: readonly string[]): T[] =>
  tickets.filter((x) => x.slug !== slug && isOpen(x.status) && !linked.includes(x.slug));

/** Put this ticket's own project first in the dependency picker; remaining projects follow alphabetically. */
function projectFirst(groups: TrackChoices["groups"], project: string): TrackChoices["groups"] {
  const mine = groups.filter((g) => g.project === project);
  const rest = groups.filter((g) => g.project !== project);
  return [...mine, ...rest];
}

/** The page's data. Pure. */
export function ticketPage(i: TicketPageInputs): TicketPage {
  const t = i.ticket;
  const { peek } = peekOf(i.facts, i.sessions, t.slug);
  const ws = ticketWorkspace(i.facts, i.sessions, t.slug);
  return {
    ticket: t,
    filed: isFiledByAgent(t.filed_by) ? { by: "agent", run: filingRun(t.filed_by), reason: t.filed_reason } : { by: "you" },
    peek,
    workspace: ws && { uid: ws.uid, dir: ws.dir, branch: ws.branch, project: ws.project, machine: ws.machine, slug: i.slugs[ws.uid] ?? null },
    services:
      ws && ws.machine === null ? i.services.filter((s) => s.workspace === ws.uid).map(({ name, url, port, running, addressable }) => ({ name, url, port, running, addressable })) : null,
    cards: waitingList(i.facts, i.sessions).filter((c) => c.ticket?.id === t.id),
    waitsOn: [...i.waitsOn],
    holdsUp: [...i.holdsUp],
    canWaitOn: projectFirst(byProject(waitChoices(t.slug, i.facts.tickets, [...i.waitsOn, ...i.holdsUp].map((m) => m.slug))), t.project),
    log: ticketLog(i.events, { ticket: t, runs: i.runs, tickets: i.facts.tickets, home: i.facts.home }),
    images: [...i.images],
  };
}

// ── The edge ────────────────────────────────────────────────────────────────

/** The page of `ticket`, from facts a page read: its rows read now. Reads only. */
export function readTicketPage(facts: Facts, ticket: Ticket): TicketPage {
  const sessions = sessionsOf(facts);
  const mention = ({ slug, title, status }: Ticket): TicketMention => ({ slug, title, status });
  // Only the workspace the page is about has its services read: one on home, whose pid files devhq can see.
  const primary = ticketWorkspace(facts, sessions, ticket.slug);
  const ws = primary && primary.machine === null ? [primary] : [];
  return ticketPage({
    facts,
    sessions,
    ticket,
    events: eventsOfTicket(ticket.id),
    runs: runsOfTicket(ticket.id),
    waitsOn: getDependencies(ticket.id).map(mention),
    holdsUp: getDependents(ticket.id).map(mention),
    images: listTicketImages(ticket.id),
    services: serviceStates(ws),
    slugs: Object.fromEntries(ws.map((w) => [w.uid, getWorkspaceByUid(w.uid)?.slug ?? null])),
  });
}
