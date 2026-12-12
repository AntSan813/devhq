/**
 * Peek (ui-spec 2.6): one agent, read only. What it is doing, worked out
 * from Facts (pure), and a read of its screen (the edge). agent.peek is
 * both; a live page asks for the first alone, since reading every watched
 * screen each time anything changes would ask hc for far more than it shows.
 * Nothing here sends anything to a session (#23): his terminal is the
 * page's and its socket's (web/terminal-socket.ts).
 */
import { noChat, type ChatDestination } from "./agents/chat";
import { blockedView, HARNESS, type BlockedView } from "./agents/harness";
import type { TerminalRef } from "./agents/terminal";
import type { Facts, TerminalBackends, TicketFact } from "./facts";
import type { HarnessId } from "./harness-id";
import { actorOf, type Actor } from "./ledger/events";
import type { Run } from "./ledger/runs";
import { canResume, isOpen, machineName, resumeLaunch, sessionRef, startable, startLaunch, ticketRef, waitingList, wordsOf, type Launch, type SessionRef, type TicketRef } from "./needs";
import { gaugeOf, type FuelGauge } from "./fuel";
import { findTarget, holdOf, projectAt, workspaceAt, type Session } from "./sessions";
import type { StateWord } from "./state-words";
import type { TicketStatus } from "./tickets";
import type { Todo } from "./transcripts/reader";

type Target = ReturnType<typeof findTarget>;

/** What a page or the command line shows about the thing a verb was asked about. */
export interface Subject {
  ticket: TicketRef | null;
  run: number | null;
  session: SessionRef | null;
}

export function subjectOf(facts: Facts, t: Target): Subject {
  return {
    ticket: ticketRef(t.ticket),
    run: t.run?.id ?? null,
    session: t.session && sessionRef(facts, t.session),
  };
}

/** Why a target has no live session, in a few words. */
export function noSessionWhy(t: Target): string {
  if (t.run?.ended_at != null) return `its session ended at ${new Date(t.run.ended_at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`;
  return t.ticket ? "no agent is on this ticket" : "there is no session";
}

/** Who began a run, as Peek, the Ticket page and `devhq peek` say it. */
export const STARTED_BY: Readonly<Record<Actor, string>> = { you: "you", agent: "an agent", daemon: "devhq" };

export interface PeekFacts extends Subject {
  word: StateWord | null;
  /** When its state began, as far as hc says. */
  since: number | null;
  turn: number | null;
  /** Only while hc reports it blocked: devhq's reading of hc's message, and the message (W24, W25). */
  blocked: { view: BlockedView | null; message: string | null } | null;
  /** Only while hc reports it in error: hc's message, which its Died card quotes too (P6). */
  error: { message: string | null } | null;
  chat: ChatDestination;
  /** The harness's own to-do list; null when it keeps none, or no chat was matched. */
  todo: Todo | null;
  /** When its run began and who began it; `tracked` when he put a session he started by hand on its ticket (P9). */
  started: { at: number; by: Actor; tracked: boolean } | null;
  ended: { at: number; reason: Run["end_reason"] } | null;
  attach: string[] | null;
  /** Who and where, the session's or, once it has ended, its run's; null when neither is known. */
  who: { harness: HarnessId; machine: string; folder: string } | null;
  /** The live workspace it runs in, else its ticket's when no run is in one. */
  workspace: { uid: string; dir: string; machine: string | null } | null;
  /** The services that stopped under its run and aren't back, as their Died cards stand (W4), each with the command that restarts it at a desk. */
  stopped: { service: string; restart: string | null }[];
  /** Whether devhq resume can carry on a conversation of its ticket's: its run's, or, with none live, the ticket's latest devhq knows. */
  resumable: boolean;
  /**
   * With no session on its ticket, the one move that starts one (2.6, S2):
   * Resume when its conversation can be carried on, Start it again when it
   * can't, Start an agent for a ticket no agent has been on; and what it
   * will start (W27). Null with a session, or no ticket.
   */
  again: { move: AgainMove; launch: Launch } | null;
  /** Its harness's fuel while it runs; null when it isn't running, or its harness keeps no usage store (F9). */
  fuel: FuelGauge | null;
  /**
   * Whether the screen pane can become his terminal (2.6.1, T8): "herdr" for a
   * live terminal in Herdr within reach, "tmux" for one devhq can't attach to,
   * null with no live terminal to reach.
   */
  hold: "herdr" | "tmux" | null;
}

/** The one move that starts an agent on a ticket no agent is on (2.6, S2): Resume, Start it again, Start an agent. */
export type AgainMove = "resume" | "again" | "start";

/**
 * That move, from the ticket's newest run among the facts' (or none):
 * Resume when devhq can carry its conversation on, Start it again when it
 * can't, Start an agent when the facts hold no run on it.
 */
export const againMove = (last: Pick<Run, "harness" | "harness_session_id"> | null): AgainMove => (last === null ? "start" : canResume(last) ? "resume" : "again");

/**
 * The start a ticket's page offers (2.5, C6): its again move, on a status
 * it can be started from; none on one whose status already says why. The
 * Ticket page's head and the palette both ask this.
 */
export const startOffered = (status: TicketStatus, again: AgainMove | null): AgainMove | null => (again !== null && startable(status) ? again : null);

/** A ticket's newest run among the facts' (live, or ended within their window), as runsOfTicket orders them. */
const lastRunOf = (facts: Facts, ticketId: number): Run | null =>
  facts.runs.filter((r) => r.ticket_id === ticketId).reduce<Run | null>((a, r) => (a === null || r.started_at > a.started_at || (r.started_at === a.started_at && r.id > a.id) ? r : a), null);

/** A target's Peek, everything but the screen; and the session, for reading the screen. Throws TARGET_NOT_FOUND. */
export function peekOf(facts: Facts, sessions: readonly Session[], target: string): { peek: PeekFacts; session: Session | null; why: string } {
  const found = findTarget(facts, sessions, target);
  // A ticket no agent is on any more is about its last run (2.6, agent gone: "This session ended at 14:30.").
  const t = found.run || found.session || !found.ticket ? found : { ...found, run: lastRunOf(facts, found.ticket.id) };
  const s = t.session;
  const cards = waitingList(facts, sessions);
  const term = s?.terminal ?? null;
  const subject = subjectOf(facts, t);
  const why = noSessionWhy(t);
  const at = s ?? t.run;
  const workspaceUid = s?.run?.workspace_uid ?? t.run?.workspace_uid ?? null;
  // The run Resume carries on: its own, or, with none, the ticket's latest that can be.
  const resumeFrom = (t.run ? [t.run] : t.ticket ? facts.runs.filter((r) => r.ticket_id === t.ticket!.id) : [])
    .filter(canResume)
    .reduce<Run | null>((a, r) => (a === null || r.started_at > a.started_at || (r.started_at === a.started_at && r.id > a.id) ? r : a), null);
  // A ticket's workspace is its own while no run is in it: uncommitted work makes it live, run or no run.
  const workspace =
    (workspaceUid ? facts.workspaces.find((w) => w.uid === workspaceUid) : null) ??
    (s ? facts.workspaces.find((w) => w.machine === s.machine && w.dir === s.folder) : null) ??
    (t.ticket ? facts.workspaces.find((w) => w.ticket_id === t.ticket!.id) : null) ??
    null;
  return {
    session: s,
    why,
    peek: {
      ...subject,
      word: s ? (wordsOf(facts, sessions, cards).get(s.key) ?? null) : null,
      since: term?.statusAt ?? null,
      turn: term?.turn ?? null,
      blocked: s && term?.status === "blocked" ? { view: blockedView(HARNESS[s.harness], term.blockedKind, term.message), message: term.message } : null,
      error: s && term?.status === "error" ? { message: term.message } : null,
      chat: subject.session?.chat ?? noChat(why),
      todo: s?.chat?.todo ?? null,
      started: t.run ? { at: t.run.started_at, by: actorOf(t.run.started_by), tracked: t.run.launch_id === null && t.run.end_reason !== "migrated" } : null,
      ended: t.run?.ended_at != null ? { at: t.run.ended_at, reason: t.run.end_reason } : null,
      attach: s?.attach ?? null,
      who: at ? { harness: at.harness, machine: machineName(facts, at.machine), folder: at.folder } : null,
      workspace: workspace && { uid: workspace.uid, dir: workspace.dir, machine: workspace.machine },
      stopped: cards.flatMap((c) => (s && c.kind === "died" && c.what.cause === "service" && c.session?.key === s.key ? [{ service: c.what.service, restart: c.what.restart }] : [])),
      resumable: resumeFrom !== null,
      again: s || !t.ticket ? null : { move: againMove(t.run), launch: resumeFrom ? resumeLaunch(facts, resumeFrom) : startLaunch(facts) },
      fuel: s ? gaugeOf(facts.fuel, s.harness, facts.now) : null,
      hold: holdOf(s),
    },
  };
}

// ── Track it (P9) ───────────────────────────────────────────────────────────

/** What Track it offers a session on no ticket: the open tickets it can go on, and what a new one can be. */
export interface TrackChoices {
  /** Open tickets with no agent on them, grouped by project: only its folder's project's, when it is in one (#41). */
  groups: { project: string; tickets: { slug: string; project: string; title: string }[] }[];
  /** The projects a new ticket can be in: the folder's alone when it is in one, else every one of his. */
  projects: string[];
  /** The project whose folder the session is in, which a new ticket is in, fixed; null when it is in none. */
  project: string | null;
}

const slugNumber = (slug: string): number => Number(/(\d+)$/.exec(slug)?.[1] ?? 0);

/** Tickets as a select offers them (Track it, the Ticket's Make it wait on): grouped by project, by name, the newest first in each. */
export function byProject(tickets: readonly TicketFact[]): TrackChoices["groups"] {
  return [...new Set(tickets.map((t) => t.project))]
    .sort((a, b) => a.localeCompare(b))
    .map((project) => ({
      project,
      tickets: tickets
        .filter((t) => t.project === project)
        .sort((a, b) => slugNumber(b.slug) - slugNumber(a.slug))
        .map((t) => ({ slug: t.slug, project: t.project, title: t.title })),
    }));
}

/**
 * Track it's choices for session `s` (P9), or null when it has a ticket.
 * The folder's project is the one whose workspace or checkout holds the
 * session's folder (projectAt). A session in a project's folder goes on
 * that project's tickets alone (#41), as agent.adopt insists, so only
 * those are offered and a new one is in it; one in no project's folder may
 * go on any.
 */
export function trackChoices(facts: Facts, s: Session | null): TrackChoices | null {
  if (!s || s.run || s.ticket) return null;
  const project = projectAt(facts, s.folder, s.machine);
  const busy = new Set(facts.runs.filter((r) => r.ended_at === null).map((r) => r.ticket_id));
  const open = facts.tickets.filter((t) => isOpen(t.status) && !busy.has(t.id) && (project === null || t.project === project));
  return {
    groups: byProject(open),
    projects: project === null ? facts.projects.map((p) => p.name).sort((a, b) => a.localeCompare(b)) : [project],
    project,
  };
}

// ── The screen (the edge) ───────────────────────────────────────────────────

export type Screen =
  | { ok: true; terminal: string; readAt: number; text: string; complete: boolean }
  | { ok: false; why: string };

const addressOf = (ref: TerminalRef) => (ref.machine ? `${ref.machine}/${ref.id}` : ref.id);

/** A read of the session's terminal, labelled with when it was read (P1); or why there is none. Never throws. */
export async function readScreen(
  o: { backends: TerminalBackends; now: () => number },
  facts: Facts,
  s: Session | null,
  why: string,
  lines: number | undefined,
): Promise<Screen> {
  if (!s) return { ok: false, why: `${why[0].toUpperCase()}${why.slice(1)}.` };
  if (s.reach === "out-of-reach") return { ok: false, why: `Couldn't read the screen: ${machineName(facts, s.machine)} is out of reach.` };
  if (!s.terminal) return { ok: false, why: "Couldn't read the screen: its terminal is gone." };
  const backend = o.backends[s.run?.terminal_backend ?? "hc"];
  try {
    const { text, complete } = await backend.read(s.terminal.ref, lines === undefined ? undefined : { lines });
    return { ok: true, terminal: addressOf(s.terminal.ref), readAt: o.now(), text, complete };
  } catch (err) {
    return { ok: false, why: `Couldn't read the screen: ${err instanceof Error ? err.message : String(err)}` };
  }
}
