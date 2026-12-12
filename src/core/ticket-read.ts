/**
 * Reading tickets as an agent reads them (design §8): one ticket in full,
 * live, with the reviews waiting on its pull request and its images' files
 * (ticket_view, and `devhq ticket view`); and a list that is never silently
 * narrowed, which says what it left out and how to see it (ticket_list).
 */
import { getDependencies, getDependents } from "./dependencies";
import { getReviews, prsOfTicket } from "./pr-sync";
import { ticketImagesFor, type TicketImage } from "./ticket-images";
import { getTicketBySlugOrThrow, isValidStatus, listTickets, TICKET_STATUSES, type Ticket, type TicketStatus } from "./tickets";
import type { Workspace } from "./workspaces";
import { DevhqError } from "../ui";

/** Another ticket as a view lists it: one it depends on, or one that depends on it. */
export interface DependencyRef {
  slug: string;
  title: string;
  status: TicketStatus;
}

/**
 * Everything about a ticket, as `ticket view` prints it and `--json` emits
 * it: every field, what it depends on, what it blocks, and which of its
 * dependencies are still open (its blockers, beside `blocked_reason`).
 * Agents read their ticket through this, live, instead of a snapshot file.
 */
export interface TicketView extends Ticket {
  depends_on: DependencyRef[];
  blocks: DependencyRef[];
  /** Slugs of the dependencies not yet done (or archived). */
  blocked_by: string[];
}

/** A dependency that is done, or was dropped, no longer holds a ticket up. */
const SETTLED: readonly TicketStatus[] = ["done", "archived"];

export function ticketView(t: Ticket, dependsOn: Ticket[], blocks: Ticket[]): TicketView {
  const ref = (d: Ticket): DependencyRef => ({ slug: d.slug, title: d.title, status: d.status });
  return {
    ...t,
    depends_on: dependsOn.map(ref),
    blocks: blocks.map(ref),
    blocked_by: dependsOn.filter((d) => !SETTLED.includes(d.status)).map((d) => d.slug),
  };
}

export interface WaitingReview {
  author: string;
  /** GitHub's word: CHANGES_REQUESTED, COMMENTED, APPROVED. */
  state: string;
  body: string;
  submitted_at: number;
  /** When he took it to the agent's chat from devhq; null while he hasn't. */
  acknowledged_at: number | null;
}

/** A ticket for an agent: the view, who filed it, its pull request and the reviews waiting on it. */
export interface AgentTicketView extends TicketView {
  pr: { number: number; url: string; title: string; state: string; draft: boolean } | null;
  /**
   * The reviews on its pull request while it is open, oldest first,
   * dismissed ones left out: what is waiting on it. A failed check is one
   * too, its state CHECK_FAILED and its author the check's name. A merged
   * or closed one has none waiting.
   */
  reviews: WaitingReview[];
  /**
   * Its images, by name, each the file an agent opens: its workspace's
   * copy, else the one devhq keeps (ruling 8). The paths are the point: an
   * agent can read an image from disk, never from a link.
   */
  images: TicketImage[];
}

/**
 * The ticket `slug`, read live, as ticket_view gives it. `here` is the
 * workspace of the agent asking, whose copies of its images it lists
 * (ticketImagesFor); null when it is in none.
 */
export function viewTicket(slug: string, here?: Workspace | null): AgentTicketView {
  const t = getTicketBySlugOrThrow(slug);
  const mine = prsOfTicket(t.id);
  const pr = mine.find((p) => p.state === "OPEN") ?? mine[0] ?? null;
  const reviews =
    pr && pr.state === "OPEN"
      ? getReviews(pr.id)
          .filter((r) => r.state !== "DISMISSED")
          .map(({ author, state, body, submitted_at, acknowledged_at }) => ({ author, state, body, submitted_at, acknowledged_at }))
      : [];
  return {
    ...ticketView(t, getDependencies(t.id), getDependents(t.id)),
    pr: pr && { number: pr.number, url: pr.url, title: pr.title, state: pr.state, draft: pr.is_draft },
    reviews,
    images: ticketImagesFor(t.id, here),
  };
}

// ── The list ────────────────────────────────────────────────────────────────

export interface TicketFilter {
  /** A status, "open" (not done or archived: the default) or "all". */
  status?: string;
  project?: string;
}

export interface ListedTicket {
  slug: string;
  title: string;
  status: TicketStatus;
  project: string;
  /** "you", or the run of the agent that filed it ("agent:<run id>"). */
  filed_by: string;
}

export interface TicketList {
  tickets: ListedTicket[];
  /** Every ticket there is, before any filter. */
  total: number;
  /** What each filter left out, and how to see those: never silently narrowed. */
  left_out: { count: number; why: string; see: string }[];
}

const OPEN = (s: TicketStatus) => !SETTLED.includes(s);

/**
 * Every ticket, then each filter in turn, saying how many it left out.
 * By default only open ones, and that is said too.
 */
export function listTicketsFiltered(filter: TicketFilter = {}): TicketList {
  const status = filter.status ?? "open";
  if (status !== "open" && status !== "all" && !isValidStatus(status)) {
    throw new DevhqError(`status is "open", "all" or one of ${TICKET_STATUSES.join(", ")}, not ${JSON.stringify(status)}.`, "USAGE");
  }
  const all = listTickets();
  const left_out: TicketList["left_out"] = [];
  const keep = (tickets: Ticket[], fits: (t: Ticket) => boolean, why: string, see: string): Ticket[] => {
    const kept = tickets.filter(fits);
    if (kept.length < tickets.length) left_out.push({ count: tickets.length - kept.length, why, see });
    return kept;
  };
  let shown = all;
  if (status !== "all") {
    shown =
      status === "open"
        ? keep(shown, (t) => OPEN(t.status), "done or archived", 'status "all" lists them')
        : keep(shown, (t) => t.status === status, `not ${status}`, 'status "all" lists every status');
  }
  if (filter.project !== undefined) shown = keep(shown, (t) => t.project === filter.project, `in other projects than ${filter.project}`, "leave out project");
  return {
    tickets: shown.map((t) => ({ slug: t.slug, title: t.title, status: t.status, project: t.project, filed_by: t.filed_by })),
    total: all.length,
    left_out,
  };
}

