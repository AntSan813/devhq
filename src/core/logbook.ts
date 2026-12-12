/**
 * The logbook (ui-spec 2.1): what happened to his tickets, grouped by
 * project, over Today, Since yesterday or This week. Pure: events in,
 * entries out. An entry is a time and one sentence about a ticket: an agent
 * started, or put on it from a session he started by hand, stopped for him,
 * finished, he typed into its terminal (T9), a pull request opened or
 * merged, a review arrived, a service died, a terminal was lost. It is not a list of
 * chats and carries no state word. An event about no ticket (every v1 kind,
 * whose actor is NULL) is left out.
 *
 * A sentence is a list of parts, so the CLI writes it as text and a page
 * links its ticket, without either rewording it.
 */
import type { Facts, TicketFact, WorkspaceFact } from "./facts";
import { actorOf, type Actor, type EventRow } from "./ledger/events";
import type { Run } from "./ledger/runs";
import { DAY_MS, startOfDay } from "./when";

export type LogRange = "today" | "since-yesterday" | "this-week";
export const LOG_RANGES: readonly { range: LogRange; label: string }[] = [
  { range: "today", label: "Today" },
  { range: "since-yesterday", label: "Since yesterday" },
  { range: "this-week", label: "This week" },
];
export const DEFAULT_RANGE: LogRange = "since-yesterday";

/** ui-spec 2.1: three lines per project; the rest fold. */
export const LINES_PER_GROUP = 3;

/** Where a range starts: midnight today, midnight yesterday, or midnight six days ago (seven days with today). */
export function rangeStart(range: LogRange, now: number): number {
  return startOfDay(now, range === "today" ? 0 : range === "since-yesterday" ? 1 : 6);
}

/** The earliest moment any page looks back to: the logbook's week (ui-spec 2.1), or a day for the cards. */
export const lookbackStart = (now: number): number => Math.min(rangeStart("this-week", now), now - DAY_MS);

export type Part =
  | { text: string }
  | { ticket: { slug: string; title: string } }
  | { pr: { number: number; url: string | null } }
  /** An attention phrase: "stopped for you", "died", "lost". */
  | { attention: string }
  /** A name devhq doesn't own, set off: a service, a workspace. */
  | { name: string };

export interface LogEntry {
  at: number;
  event: number;
  kind: string;
  /** The ticket's slug. */
  ticket: string;
  parts: Part[];
}

/** A project's entries. */
export interface LogGroup {
  project: string;
  /** Newest first: the first LINES_PER_GROUP shown, the rest folded. */
  shown: LogEntry[];
  folded: LogEntry[];
}

export interface Logbook {
  range: LogRange;
  since: number;
  /** The group with the latest entry first. */
  groups: LogGroup[];
}

const dataOf = (e: EventRow): Record<string, unknown> => {
  try {
    const parsed = JSON.parse(e.data) as unknown;
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" ? v : null);

/** Who an actor is, as a sentence's subject. */
const WHO: Readonly<Record<Actor, string>> = { you: "You", daemon: "devhq", agent: "An agent" };

/**
 * The status moves the logbook tells, so it shows the work the Deck counts
 * as shipped today: the verb with a subject, the verb with none, and what
 * follows the ticket. Other moves (back to the inbox, archived) aren't told.
 */
const STATUS_SAID: Readonly<Record<"done" | "in_review" | "blocked", { active: string; passive: string; tail: Part[] }>> = {
  done: { active: "shipped", passive: "was shipped.", tail: [{ text: "." }] },
  in_review: { active: "put", passive: "was put in review.", tail: [{ text: " in review." }] },
  blocked: { active: "marked", passive: "was marked blocked.", tail: [{ text: " blocked." }] },
};

/** What a sentence reads beside its event: the runs, the workspaces, and home's name. */
export interface SentenceFacts {
  readonly runs: readonly Run[];
  readonly workspaces: readonly Pick<WorkspaceFact, "dir" | "uid" | "branch">[];
  readonly home: string;
}

/**
 * The sentence an event makes about its ticket, or null for one the
 * logbook doesn't tell: the agents' work and what came of it.
 */
export function eventSentence(facts: SentenceFacts, e: EventRow, ticket: TicketFact): Part[] | null {
  const t: Part = { ticket: { slug: ticket.slug, title: ticket.title } };
  const run = e.run_id === null ? null : (facts.runs.find((r) => r.id === e.run_id) ?? null);
  const agent = run?.harness ?? "an agent";
  const data = dataOf(e);
  const pr = (): Part => ({ pr: { number: num(data.number) ?? 0, url: str(data.url) } });

  switch (e.kind) {
    case "run.started": {
      const on = run ? `, on ${run.machine ?? facts.home}` : "";
      const verb = data.adopted === true ? "put" : typeof data.resumed === "number" ? "resumed" : "started";
      const actor = actorOf(e.actor);
      const who = actor === null ? null : WHO[actor];
      return who ? [{ text: `${who} ${verb} ${agent} on ` }, t, { text: `${on}.` }] : [{ text: `${agent} was ${verb} on ` }, t, { text: `${on}.` }];
    }
    case "run.typed":
      // T9: that he typed, never what.
      return e.actor === "you" ? [{ text: `You typed into ${run?.harness ?? str(data.harness) ?? "an agent"} on ` }, t, { text: "." }] : null;
    case "run.blocked":
      return [{ text: `${agent} ` }, { attention: "stopped for you" }, { text: " on " }, t, { text: "." }];
    case "run.finished":
      return [{ text: `${agent} finished ` }, t, { text: "." }];
    case "run.ended":
      return (str(data.reason) ?? run?.end_reason) === "lost"
        ? [{ text: `${agent}'s terminal on ` }, t, { text: " was " }, { attention: "lost" }, { text: "." }]
        : null;
    case "service.died": {
      const service = str(data.service) ?? "a";
      const ws = facts.workspaces.find((w) => w.dir === str(data.dir)) ?? facts.workspaces.find((w) => w.uid === e.workspace_uid);
      const where: Part[] = ws ? [{ text: " in " }, { name: ws.branch }, { text: "." }] : [{ text: " on " }, t, { text: "." }];
      return [{ text: "The " }, { name: service }, { text: " service " }, { attention: "died" }, ...where];
    }
    case "pr.opened":
      return [pr(), { text: " opened for " }, t, { text: "." }];
    case "pr.merged":
      return [pr(), { text: " merged: " }, t, { text: "." }];
    case "ticket.status": {
      // A move he took back, or the undo that took it back, tells nothing: the ticket is where it was.
      if (data.undone !== undefined || typeof data.undoes === "number") return null;
      const to = str(data.to);
      const said = to === "done" || to === "in_review" || to === "blocked" ? STATUS_SAID[to] : null;
      if (!said) return null;
      const actor = actorOf(e.actor);
      return actor === null ? [t, { text: ` ${said.passive}` }] : [{ text: `${WHO[actor]} ${said.active} ` }, t, ...said.tail];
    }
    case "review.arrived": {
      const check = str(data.check);
      if (check) return [{ text: `${check} failed on ` }, pr(), { text: " for " }, t, { text: "." }];
      const reviewer = str(data.reviewer);
      return [{ text: reviewer ? `${reviewer} reviewed ` : "A review arrived on " }, pr(), { text: " for " }, t, { text: "." }];
    }
    default:
      return null;
  }
}

export function logbook(facts: Facts, range: LogRange = DEFAULT_RANGE): Logbook {
  const since = rangeStart(range, facts.now);
  const ticketOf = (e: EventRow): TicketFact | null => {
    const id = e.ticket_id ?? (e.run_id === null ? null : (facts.runs.find((r) => r.id === e.run_id)?.ticket_id ?? null));
    return id === null ? null : (facts.tickets.find((t) => t.id === id) ?? null);
  };

  const byProject = new Map<string, LogEntry[]>();
  for (const e of facts.events) {
    if (e.at < since || e.at > facts.now) continue;
    const ticket = ticketOf(e);
    const parts = ticket && eventSentence(facts, e, ticket);
    if (!ticket || !parts) continue;
    const entries = byProject.get(ticket.project) ?? [];
    entries.push({ at: e.at, event: e.id, kind: e.kind, ticket: ticket.slug, parts });
    byProject.set(ticket.project, entries);
  }

  const groups = [...byProject]
    .map(([project, entries]): LogGroup => {
      const newest = [...entries].sort((a, b) => b.at - a.at || b.event - a.event);
      return { project, shown: newest.slice(0, LINES_PER_GROUP), folded: newest.slice(LINES_PER_GROUP) };
    })
    .sort((a, b) => b.shown[0].at - a.shown[0].at || a.project.localeCompare(b.project));
  return { range, since, groups };
}

/** A sentence as plain text, for the command line. */
export function partsText(parts: readonly Part[]): string {
  return parts
    .map((p) =>
      "text" in p ? p.text : "ticket" in p ? p.ticket.title : "pr" in p ? `PR ${p.pr.number}` : "attention" in p ? p.attention : p.name,
    )
    .join("");
}
