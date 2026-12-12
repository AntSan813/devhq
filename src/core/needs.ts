/**
 * The Deck, worked out from Facts (design §11, ui-spec 2.1, 3 and 4). Pure:
 * facts in; the waiting list, Tidy, the Glance counts and the sea out. Every
 * card is a fact that exists now and leaves by itself when it stops being
 * true. Nothing here is stored, and nothing asks him for something devhq
 * wants (W17).
 */
import { chatDestination, noChat, type ChatDestination } from "./agents/chat";
import { blockedView, HARNESS, type BlockedView } from "./agents/harness";
import type { Facts, Reach, TicketFact, Unanswered, WorkspaceFact } from "./facts";
import { filingRun, isFiledByAgent } from "./filed-by";
import { DEFAULT_HARNESS, type HarnessId } from "./harness-id";
import type { EventRow } from "./ledger/events";
import { DEFAULT_TRUST, FORGOTTEN, type Run, type Trust } from "./ledger/runs";
import type { TerminalStatus } from "./agents/terminal";
import { holdOf, runKey, sessionDisplayName, sessionsOf, type Session } from "./sessions";
import { whyNotMappable } from "./session-project";
import { stateWord, WORDS, type StateWord } from "./state-words";
import type { TicketStatus } from "./tickets";
import { DAY_MS, startOfDay } from "./when";
import { missingFolderLines, type MissingFolderLine } from "./workspace-missing";
import { glanceGauges, type FuelGauge } from "./fuel";
import { lineShows } from "./merged";
import { FAILED_CHECK } from "./pr";

// ── What the Deck shows ─────────────────────────────────────────────────────

export interface TicketRef {
  id: number;
  slug: string;
  title: string;
  project: string;
  status: TicketStatus;
}

/** The session a card or boat is about: who, where, and its chat. */
export interface SessionRef {
  key: string;
  harness: HarnessId;
  /** The machine's name (home's too). */
  machine: string;
  /** Whether that machine is home, where devhq runs. */
  home: boolean;
  folder: string;
  /** What the session calls itself (sessionDisplayName), so one on no ticket is named rather than shown as its folder; null with none. */
  name: string | null;
  run: number | null;
  /** Its terminal's address ("t3", "workstation/t3"), when it has one. */
  terminal: string | null;
  /**
   * The word that names exactly this session to a verb (open, peek): a
   * run's ticket, since a ticket has one live run; else the run; else, for a
   * session started by hand, its terminal, since its ticket names the run.
   */
  target: string;
  reach: Reach;
  chat: ChatDestination;
  /** Whether Peek can hold its terminal (2.6.1): "herdr" can be typed into, "tmux" can't; null with no live terminal in reach. */
  hold: "herdr" | "tmux" | null;
}

/** What a control that starts or resumes an agent will start (W27): which harness, on which machine, and whether it asks before it acts. */
export interface Launch {
  harness: HarnessId;
  machine: string;
  trust: Trust;
}

/** What a page's Start starts: the start verb's defaults, on home (verbs.ts start). */
export const startLaunch = (facts: Pick<Facts, "home">): Launch => ({ harness: DEFAULT_HARNESS, machine: facts.home, trust: DEFAULT_TRUST });

/** What Resume starts: the run whose conversation it carries on, as it was (verbs.ts resume). */
export const resumeLaunch = (facts: Pick<Facts, "home">, run: Pick<Run, "harness" | "machine" | "trust">): Launch => ({
  harness: run.harness,
  machine: machineName(facts, run.machine),
  trust: run.trust,
});

/** The one move a card offers (W9). */
export type Move =
  | { kind: "open-chat" }
  | { kind: "resume"; launch: Launch }
  /** Start an agent afresh on the card's ticket: Start it again, where devhq can't carry the conversation on. */
  | { kind: "start"; launch: Launch }
  /** Mark a finished run seen: `run` is the card's, which its key names to the seen verb; `latest`, whether it is its ticket's newest, so the command line can leave `--run` out. */
  | { kind: "seen"; run: number; latest: boolean };

interface CardBase {
  /** Stable while the fact stands, so a page can clear and undo it. */
  key: string;
  /** When the fact began; null when no source says. */
  at: number | null;
  ticket: TicketRef | null;
  session: SessionRef | null;
  move: Move;
}

export interface BlockedCard extends CardBase {
  kind: "blocked";
  /** devhq's reading of hc's message, only on its exact shape (W24, W25). */
  view: BlockedView | null;
  /** hc's message, verbatim (W23). */
  message: string | null;
}

export type DiedCause =
  /** `restart`: the command that restarts it at a desk, where its workspace is known: Peek's Facts and the Ticket's Now carry it, and the card only when its chat gives no button (W4, N2). */
  | { cause: "service"; service: string; restart: string | null }
  | { cause: "lost" }
  | { cause: "error"; message: string | null };

export interface DiedCard extends CardBase {
  kind: "died";
  what: DiedCause;
}

export interface ReviewCard extends CardBase {
  kind: "review";
  /** The pull request, by its project and number: a ticket's repos may each have a #7. */
  pr: { project: string; number: number; url: string; title: string };
  /** Who wrote the one quoted: a reviewer's login, or a failed check's name. */
  reviewer: string;
  /** Whether the one quoted is a failed check rather than a review. */
  check: boolean;
  /** The first review's first line, quoted; null when it has no text. */
  firstLine: string | null;
  /** Reviews and failed checks, together. */
  count: number;
  /** How many of them are failed checks. */
  checks: number;
}

/** The newest still in a Finished card's workspace's shots/, as its thumbnail (design §11), read for the Deck by finished-stills.ts. */
export interface FinishedStill {
  url: string;
  caption: string;
}

export interface FinishedCard extends CardBase {
  kind: "finished";
  /** The agent's last line, quoted only when it ends in a question mark (W6). */
  lastLine: string | null;
  /** Its newest still; null with none, or when it wasn't read: only the Deck's read gathers them (verbs.ts homeFacts). */
  still: FinishedStill | null;
}

export type Card = BlockedCard | DiedCard | ReviewCard | FinishedCard;
export type CardKind = Card["kind"];

/** A session a restart took, and the one move that brings it back (W16). */
export interface Resumable {
  ticket: TicketRef;
  run: number;
  harness: HarnessId;
  /** resume carries its conversation on; start begins afresh, where devhq doesn't know its conversation. */
  move: "resume" | "start";
  /** What that move will start (W27). */
  launch: Launch;
}

/** A ticket an agent filed, as Tidy lists it. */
export interface FiledTicket {
  slug: string;
  title: string;
  /** The run that filed it, when devhq knows it. */
  run: number | null;
  reason: string | null;
}

/**
 * A workspace merged and safe to remove (W16): the poller's workspace.ready
 * said every commit of it merged and nothing in it unsaved (merged.ts).
 * `event` is that workspace.ready, which its Remove names.
 */
export interface MergedLine {
  kind: "merged";
  event: number;
  at: number;
  /** The workspace's uid. */
  workspace: string;
  project: string;
  branch: string;
}

export type TidyItem =
  | MergedLine
  /** A workspace whose folder is gone: its one move records it removed (workspace-missing.ts). */
  | MissingFolderLine
  /** Sessions home's restart took (its name in `machine`), each with its move. */
  | { kind: "resumable"; machine: string; sessions: Resumable[] }
  /** Tickets agents filed that are still in his inbox: one line for them all (W16). */
  | { kind: "filed"; tickets: FiledTicket[] };

export type StopName = "todo" | "ready" | "in_progress" | "in_review" | "done";

export interface Boat {
  session: SessionRef;
  /** The hull's letter: C claude, X codex, P pi, A agy (ui-spec 4.2). */
  letter: string;
  ticket: string | null;
  /** What to call it, on its caption and card (W26): its ticket's title, else the session's own name (sessionDisplayName); null with neither. */
  title: string | null;
  /** Role from Herdr `devhq.role` label (e.g. `"orchestrator"`), or null. */
  role?: "orchestrator" | null;
  /** Its ticket's or run's project, else its Herdr `devhq.project` label, or null (sessions.ts Session.project). */
  project?: string | null;
  /** Whether it can be mapped to a project from the Deck (session-project.ts whyNotMappable). */
  mappable: boolean;
  word: StateWord;
  /** Herdr turn count when > 0, else null. */
  turn: number | null;
  /** When its state began, as far as a source says. */
  since: number | null;
  /** hc's message, verbatim. */
  message: string | null;
  /** While hc reports it blocked: devhq's reading of that message, only on its exact shape (W24, W25), which its card shows in place of the message (W26, P7). */
  view: BlockedView | null;
}

/** A ticket with no agent and something waiting (ui-spec 4.2). */
export interface Buoy {
  ticket: string;
  count: number;
}

export interface Stop {
  stop: StopName;
  label: string;
  /** Percent of the route's width (V5). */
  at: number;
  /** Tickets here with no boat and no buoy: the stop shows their number (V6). */
  tickets: string[];
  boats: Boat[];
  buoys: Buoy[];
}

/** Tickets marked blocked: a rock between Ready and In progress (V5). */
export interface Rock {
  at: number;
  tickets: string[];
  boats: Boat[];
  buoys: Buoy[];
}

/** An active ticket surfaced directly inside a project card on the Deck. */
export interface RouteTicket {
  slug: string;
  title: string;
  status: TicketStatus;
  project: string;
  updatedAt: number;
  /** Count of waiting cards when no live agent sits on this ticket (a buoy). */
  waiting: number;
}

/** Per-stage ticket counts on a route, plus how many finished since local midnight. */
export interface RouteCounts {
  todo: number;
  ready: number;
  in_progress: number;
  in_review: number;
  blocked: number;
  done: number;
  doneToday: number;
}

export interface Route {
  /** "project:<name>", or "loose". */
  key: string;
  kind: "project" | "loose";
  /** Its project's name; LOOSE_ROUTE for the loose route. */
  name: string;
  activityAt: number | null;
  /** Empty on routes with no ticket stops (the loose route, or a project with only sessions on no ticket). */
  stops: Stop[];
  rock: Rock | null;
  /** Boats on no ticket: on its project's route when the session has one (sessions.ts Session.project), else on `loose`. */
  boats: Boat[];
  /** Distinct non-archived ticket counts per stage on this route, plus doneToday (since local midnight). */
  counts: RouteCounts;
  /** Active tickets (blocked, in_progress, in_review) ordered blocked → in_progress → in_review, newest updated first. */
  activeTickets: RouteTicket[];
  /** Tickets marked done since local midnight, newest updated first. */
  shippedToday: { slug: string; title: string; updatedAt: number }[];
}

export interface MachineState {
  name: string;
  reach: Reach;
  why: string | null;
}

export interface Deck {
  /** The Glance's fuel: each harness whose usage store has a fresh reading (ui-spec 2.1, F9; fuel.ts glanceGauges). */
  fuel: FuelGauge[];
  /** Glance (ui-spec 2.1): waiting counts every card, those behind "more" too. */
  counts: { waiting: number; sailing: number; anchored: number };
  /**
   * Tickets moved to done since local midnight, in every project: read from
   * the tickets, not the routes, since a project whose last ticket shipped
   * today draws no route (V4) but the logbook still tells that it shipped.
   */
  shippedToday: number;
  /** W8: at most four. */
  shown: Card[];
  /** Behind "N more waiting", in the same order. */
  more: Card[];
  tidy: TidyItem[];
  sea: Route[];
  machines: MachineState[];
  /** What else couldn't answer: machines hc couldn't list are unknown, not absent; transcripts unread cost chat links and quiet (ui-spec 1.4). */
  unanswered: Unanswered[];
}

/** W8. */
export const SHOWN_CARDS = 4;
/** W4, W6: a Died or Finished card leaves after a day regardless. */
export const CARD_LIFETIME_MS = DAY_MS;

export const STOPS: readonly { stop: StopName; label: string; at: number }[] = [
  { stop: "todo", label: "To do", at: 4 },
  { stop: "ready", label: "Ready", at: 27 },
  { stop: "in_progress", label: "In progress", at: 50 },
  { stop: "in_review", label: "In review", at: 73 },
  { stop: "done", label: "Done", at: 96 },
];
export const ROCK_AT = 38;

export const LOOSE_ROUTE = "Not on a ticket";

/** A project's route key, which a Chrome thread count (sea-snapshot.ts seaThreadCounts) is filed under too. */
export const projectRouteKey = (project: string): string => `project:${project}`;

const HULL_LETTER: Readonly<Record<HarnessId, string>> = { claude: "C", codex: "X", pi: "P", agy: "A" };

const OPEN_STATUSES: readonly TicketStatus[] = ["inbox", "refined", "in_progress", "blocked", "in_review"];
export const isOpen = (status: TicketStatus): boolean => OPEN_STATUSES.includes(status);

/**
 * A status a ticket can be started from (C6): not one he marked blocked,
 * nor a done or archived one, where the status already says why. Every
 * Start, Resume and Start it again on a page asks this, and the palette
 * with them, so none offers one another doesn't.
 */
export const startable = (status: TicketStatus): boolean => status !== "blocked" && status !== "done" && status !== "archived";

// ── Small readers ───────────────────────────────────────────────────────────

const dataOf = (e: EventRow): Record<string, unknown> => {
  try {
    const parsed = JSON.parse(e.data) as unknown;
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

export const machineName = (facts: Pick<Facts, "home">, machine: string | null): string => machine ?? facts.home;

export function ticketRef(ticket: TicketFact | null): TicketRef | null {
  if (!ticket) return null;
  return { id: ticket.id, slug: ticket.slug, title: ticket.title, project: ticket.project, status: ticket.status };
}

const address = (s: Session): string | null =>
  s.terminal ? (s.terminal.ref.machine ? `${s.terminal.ref.machine}/${s.terminal.ref.id}` : s.terminal.ref.id) : null;

export function sessionRef(facts: Facts, s: Session): SessionRef {
  const machine = machineName(facts, s.machine);
  const terminal = address(s);
  return {
    key: s.key,
    harness: s.harness,
    machine,
    home: s.machine === null,
    folder: s.folder,
    name: sessionDisplayName(s),
    run: s.run?.id ?? null,
    terminal,
    target: s.run ? (s.ticket?.slug ?? String(s.run.id)) : (terminal ?? s.key),
    reach: s.reach,
    chat: chatDestination({ harness: HARNESS[s.harness], chat: s.chat, terminal: s.terminal, attach: s.attach, machine, reach: s.reach }),
    hold: holdOf(s),
  };
}

/** An ended run as a card's session: who it was, and that its chat can't be reached through it. */
function endedRunRef(facts: Facts, run: Run, why: string): SessionRef {
  return {
    key: runKey(run.id),
    harness: run.harness,
    machine: machineName(facts, run.machine),
    home: run.machine === null,
    folder: run.folder,
    name: null,
    run: run.id,
    terminal: null,
    target: String(run.id),
    reach: "reachable",
    chat: noChat(why),
    hold: null,
  };
}

const latest = (values: readonly (number | null)[]): number | null =>
  values.reduce<number | null>((max, v) => (v === null ? max : max === null ? v : Math.max(max, v)), null);

// ── Finished (W6, W13) ──────────────────────────────────────────────────────

const CLEARS_FINISH = ["run.seen", "run.left_done"];

/** Whether he marked a run seen, or a read saw it leave done, at or after `at`: a finish then is cleared. */
export const clearedSince = (events: readonly EventRow[], runId: number, at: number): boolean =>
  events.some((e) => CLEARS_FINISH.includes(e.kind) && e.run_id === runId && e.at >= at);

/** A run's latest `run.finished`: the last written, not the latest `at`, since the supervisor may stamp a turn with hc's earlier time. */
export const latestFinish = (events: readonly EventRow[], runId: number): EventRow | null =>
  events.filter((e) => e.kind === "run.finished" && e.run_id === runId).reduce<EventRow | null>((l, e) => (l === null || e.id > l.id ? e : l), null);

/** A run's latest `run.finished` that nothing has cleared since: no seen mark, no read that saw it leave done. */
export function standingFinish(events: readonly EventRow[], runId: number): EventRow | null {
  const last = latestFinish(events, runId);
  return last && !clearedSince(events, runId, last.at) ? last : null;
}

/** A Finished card's key: its run and when it finished, so a mark made since that time is the one that cleared it. */
const finishedKey = (run: number, at: number): string => `finished:${run}:${at}`;

/** The run and finish a Finished card's key names; null for a key that isn't a Finished card's. */
export function parseFinishedKey(key: string): { run: number; at: number } | null {
  const m = /^finished:(\d+):(\d+)$/.exec(key);
  const run = m ? Number(m[1]) : NaN;
  const at = m ? Number(m[2]) : NaN;
  return Number.isSafeInteger(run) && run > 0 && Number.isSafeInteger(at) ? { run, at } : null;
}

/** The agent's last line on a finished run: hc's while it still reports done, else what the supervisor recorded of the turn (`finish`). */
export function finishMessage(term: Session["terminal"], finish: EventRow | null): string | null {
  if (term?.status === "done") return term.message;
  const said = finish ? dataOf(finish).message : null;
  return typeof said === "string" ? said : null;
}

/** A run's terminal reports a state other than done right now: it has left done. Unknown says nothing. */
const leftDoneNow = (s: Session | null): boolean => !!s?.terminal && s.terminal.status !== "done" && s.terminal.status !== "unknown";

/**
 * A run that went from working to done, which he hasn't looked at (W6):
 * hc reports it done, or the supervisor recorded `run.finished`, whichever
 * is later, and nothing cleared it since. It leaves when he marks it seen,
 * when a new turn starts or he looks at it in Herdr (hc reports something
 * other than done; the read that sees it records `run.left_done`, so the old
 * finish can't bring the card back once its terminal is gone or out of
 * reach, W13), when the run ends (an exit or a stop leaves done, and nothing
 * finishes after an end; a lost run is Died, a migrated one v1's), or
 * after a day.
 */
function finishedCards(facts: Facts, sessions: readonly Session[]): FinishedCard[] {
  return facts.runs.flatMap((run): FinishedCard[] => {
    if (run.ended_at !== null) return [];
    const session = sessions.find((s) => s.key === runKey(run.id)) ?? null;
    if (!session || session.lost || leftDoneNow(session)) return [];
    const term = session.terminal;
    const recorded = standingFinish(facts.events, run.id);
    const doneAt = term?.status === "done" && term.statusAt !== null && !clearedSince(facts.events, run.id, term.statusAt) ? term.statusAt : null;
    const at = latest([recorded?.at ?? null, doneAt]);
    if (at === null || facts.now - at > CARD_LIFETIME_MS) return [];
    const message = finishMessage(term, recorded);
    const ticket = facts.tickets.find((t) => t.id === run.ticket_id) ?? null;
    // As runsOfTicket orders them: latest started, then highest id.
    const newer = facts.runs.some(
      (o) => o.ticket_id === run.ticket_id && o.id !== run.id && (o.started_at > run.started_at || (o.started_at === run.started_at && o.id > run.id)),
    );
    return [
      {
        kind: "finished",
        key: finishedKey(run.id, at),
        at,
        ticket: ticketRef(ticket),
        session: sessionRef(facts, session),
        move: { kind: "seen", run: run.id, latest: !newer },
        lastLine: message !== null && message.trimEnd().endsWith("?") ? message : null,
        still: facts.finishedStills?.[run.id] ?? null,
      },
    ];
  });
}

/**
 * The live runs a read sees leave done: a finish still standing within the
 * card's day, and a terminal that now reports something other than done.
 * The edge that read the facts records each as `run.left_done`.
 */
export function finishesLeft(facts: Facts, sessions: readonly Session[] = sessionsOf(facts)): { run: Run; status: TerminalStatus }[] {
  return facts.runs.flatMap((run) => {
    const session = sessions.find((s) => s.key === runKey(run.id)) ?? null;
    if (run.ended_at !== null || !session || !leftDoneNow(session)) return [];
    const finish = standingFinish(facts.events, run.id);
    return finish && facts.now - finish.at <= CARD_LIFETIME_MS ? [{ run, status: session.terminal!.status }] : [];
  });
}

// ── Lost runs: to a restart (Tidy), or not (Died) ───────────────────────────

/**
 * Whether a run's terminal went with a restart of home: it ran on home,
 * began before home last started, and hadn't ended before then. Those are
 * what he expects gone after he restarts the machine, so they wait quietly
 * in Tidy (W16); any other lost terminal is a Died card (W4), one already
 * lost before the restart too.
 */
export const lostToRestart = (facts: Pick<Facts, "homeBootedAt">, run: Pick<Run, "machine" | "started_at" | "ended_at">): boolean =>
  run.machine === null &&
  facts.homeBootedAt !== null &&
  run.started_at < facts.homeBootedAt &&
  (run.ended_at === null || run.ended_at >= facts.homeBootedAt);

/** Whether devhq resume can carry a run's conversation on: its harness resumes, and devhq knows its session id. */
export const canResume = (run: Pick<Run, "harness" | "harness_session_id">): boolean =>
  HARNESS[run.harness].can.resume && run.harness_session_id !== null;

/** A lost run's move: Resume when its conversation can be carried on, else Start afresh, each with what it will start. */
const backMove = (facts: Facts, run: Run): Extract<Move, { kind: "resume" | "start" }> =>
  canResume(run) ? { kind: "resume", launch: resumeLaunch(facts, run) } : { kind: "start", launch: startLaunch(facts) };

/**
 * Whether a later run on the run's ticket took over after `at`: one live,
 * or one that ran. A start refused before it had a terminal (failed, no
 * terminal) never ran, so it leaves a lost run's card or line standing.
 */
const takenOver = (facts: Facts, run: Run, at: number): boolean =>
  facts.runs.some(
    (o) => o.id !== run.id && o.ticket_id === run.ticket_id && o.started_at > at && !(o.end_reason === "failed" && o.terminal_id === null),
  );

/**
 * The runs he forgot by hand (devhq run forget): ended lost on his word,
 * since he chose to, and their terminals may well run on as sessions he
 * started by hand. Neither a Died card nor Tidy's Resume line offers one.
 */
const forgottenRuns = (facts: Facts): Set<number> =>
  new Set(facts.events.flatMap((e) => (e.kind === "run.ended" && e.run_id !== null && dataOf(e).why === FORGOTTEN ? [e.run_id] : [])));

/** The runs lost to a restart of home that nothing has taken over, one a ticket, the latest; on open tickets only, and none he forgot. */
function resumables(facts: Facts, sessions: readonly Session[]): Resumable[] {
  const lostLive = new Set(sessions.flatMap((s) => (s.lost && s.run ? [s.run.id] : [])));
  const forgotten = forgottenRuns(facts);
  const latest = new Map<number, Run>();
  for (const r of facts.runs) {
    if (!lostToRestart(facts, r) || !(r.end_reason === "lost" || lostLive.has(r.id)) || forgotten.has(r.id) || takenOver(facts, r, r.started_at)) continue;
    const had = latest.get(r.ticket_id);
    if (!had || r.started_at > had.started_at) latest.set(r.ticket_id, r);
  }
  return [...latest.values()].flatMap((r): Resumable[] => {
    const ticket = facts.tickets.find((t) => t.id === r.ticket_id);
    if (!ticket || !isOpen(ticket.status)) return [];
    const back = backMove(facts, r);
    return [{ ticket: ticketRef(ticket)!, run: r.id, harness: r.harness, move: back.kind, launch: back.launch }];
  });
}

// ── Died (W4) ───────────────────────────────────────────────────────────────

/** What restarts a workspace's service at a desk: devhq's pages have no Restart (W4), so it is a command. */
export const restartCommand = (service: string, ws: { project: string; branch: string }): string => `devhq svc restart ${service} -w ${ws.branch} --project ${ws.project}`;

/** A service's Died fact, as its card, the Ticket's head and Now, and Peek's Facts say it (W4). */
export const stoppedRunning = (service: string): string => `${service} stopped running`;

function diedCards(facts: Facts, sessions: readonly Session[]): DiedCard[] {
  const ticketOf = (id: number | null) => (id === null ? null : (facts.tickets.find((t) => t.id === id) ?? null));
  const fresh = (at: number) => facts.now - at <= CARD_LIFETIME_MS;

  // hc reports the agent in error: its move is Open the chat. With no time to go by, it stays while hc says so.
  const errors = sessions
    .filter((s) => s.terminal?.status === "error" && (s.terminal.statusAt === null || fresh(s.terminal.statusAt)))
    .map((s): DiedCard => ({
      kind: "died",
      key: `died:error:${s.key}:${s.terminal!.statusAt ?? ""}`,
      at: s.terminal!.statusAt,
      ticket: ticketRef(s.ticket),
      session: sessionRef(facts, s),
      move: { kind: "open-chat" },
      what: { cause: "error", message: s.terminal!.message },
    }));

  // A live run whose terminal is gone, with no exit seen: nothing says when it went. One a restart took is Tidy's.
  const lostLive = sessions
    .filter((s) => s.lost && s.run && !lostToRestart(facts, s.run))
    .map((s): DiedCard => ({
      kind: "died",
      key: `died:lost:${s.key}`,
      at: null,
      ticket: ticketRef(s.ticket),
      session: sessionRef(facts, s),
      move: backMove(facts, s.run!),
      what: { cause: "lost" },
    }));

  // A run the supervisor ended as lost, until another run starts on its ticket, or for a day. Not one he forgot by hand.
  const forgotten = forgottenRuns(facts);
  const lostEnded = facts.runs
    .filter(
      (r) =>
        r.end_reason === "lost" &&
        r.ended_at !== null &&
        fresh(r.ended_at) &&
        !forgotten.has(r.id) &&
        !lostToRestart(facts, r) &&
        !takenOver(facts, r, r.ended_at),
    )
    .map((r): DiedCard => ({
      kind: "died",
      key: `died:lost:${runKey(r.id)}`,
      at: r.ended_at,
      ticket: ticketRef(ticketOf(r.ticket_id)),
      session: endedRunRef(facts, r, "its terminal is gone"),
      move: backMove(facts, r),
      what: { cause: "lost" },
    }));

  // A service that exited under a live run, until it is back, until its run ends, or for a day (W4). The
  // supervisor writes both as {service, dir, pid, port}: the same service in the same folder. Its move is
  // its session's chat: the agent started it in its own environment, and one line there restarts it. A run
  // whose session has gone (its terminal finished, the run not ended yet) or is lost has no agent to ask:
  // its card steps aside, as a Finished card does, for the lost run's own (Resume), or Tidy's after a restart.
  const serviceKey = (e: EventRow) => {
    const data = dataOf(e);
    return `${String(data.dir ?? e.workspace_uid ?? `run ${e.run_id}`)}\0${String(data.service ?? "")}`;
  };
  // Back after it died: later, or in the same millisecond and written after it.
  const after = (e: EventRow, died: EventRow) => e.at > died.at || (e.at === died.at && e.id > died.id);
  const services = facts.events
    .filter((e) => e.kind === "service.died" && fresh(e.at))
    .filter((died) => !facts.events.some((e) => e.kind === "service.restarted" && serviceKey(e) === serviceKey(died) && after(e, died)))
    .flatMap((e): DiedCard[] => {
      const data = dataOf(e);
      const run = facts.runs.find((r) => r.id === e.run_id) ?? null;
      if (!run || run.ended_at !== null) return [];
      const session = sessions.find((s) => s.key === runKey(run.id)) ?? null;
      if (!session || session.lost) return [];
      const ws =
        facts.workspaces.find((w) => typeof data.dir === "string" && w.dir === data.dir) ??
        facts.workspaces.find((w) => w.uid === (e.workspace_uid ?? run.workspace_uid));
      const service = typeof data.service === "string" ? data.service : "a service";
      return [
        {
          kind: "died",
          key: `died:service:${e.id}`,
          at: e.at,
          ticket: ticketRef(ticketOf(e.ticket_id ?? run.ticket_id)),
          session: sessionRef(facts, session),
          move: { kind: "open-chat" },
          what: { cause: "service", service, restart: ws ? restartCommand(service, ws) : null },
        },
      ];
    });

  return [...errors, ...lostLive, ...lostEnded, ...services];
}

// ── Blocked (W2) and Review (W5) ────────────────────────────────────────────

function blockedCards(facts: Facts, sessions: readonly Session[]): BlockedCard[] {
  return sessions
    .filter((s) => s.terminal?.status === "blocked")
    .map((s) => ({
      kind: "blocked",
      key: `blocked:${s.key}:${s.terminal!.statusAt ?? ""}`,
      at: s.terminal!.statusAt,
      ticket: ticketRef(s.ticket),
      session: sessionRef(facts, s),
      move: { kind: "open-chat" },
      view: blockedView(HARNESS[s.harness], s.terminal!.blockedKind, s.terminal!.message),
      message: s.terminal!.message,
    }));
}

const firstLineOf = (body: string): string | null => body.split("\n").map((l) => l.trim()).find((l) => l !== "") ?? null;

function reviewCards(facts: Facts, sessions: readonly Session[]): ReviewCard[] {
  const byPr = new Map<string, Facts["reviews"]>();
  for (const r of facts.reviews) {
    const key = `${r.ticket_id}\0${r.pr.project}\0${r.pr.number}`;
    byPr.set(key, [...(byPr.get(key) ?? []), r]);
  }
  return [...byPr.values()].map((reviews) => {
    const ordered = [...reviews].sort((a, b) => a.submitted_at - b.submitted_at || a.id - b.id);
    // The first that says something: an approval may carry no text.
    const first = ordered.find((r) => firstLineOf(r.body) !== null) ?? ordered[0];
    const ticket = facts.tickets.find((t) => t.id === first.ticket_id) ?? null;
    const session = sessions.find((s) => s.ticket?.id === first.ticket_id) ?? null;
    return {
      kind: "review",
      key: `review:${first.ticket_id}:${first.pr.project}:${first.pr.number}`,
      at: ordered.at(-1)!.submitted_at,
      ticket: ticketRef(ticket),
      session: session && sessionRef(facts, session),
      // W5 (ruling 4): Open the chat, or Read the review where the chat has no link, which the page decides. Starting
      // an agent doesn't deal with a review: devhq tells a new agent nothing.
      move: { kind: "open-chat" },
      pr: first.pr,
      reviewer: first.author,
      check: first.state === FAILED_CHECK,
      firstLine: firstLineOf(first.body),
      count: ordered.length,
      checks: ordered.filter((r) => r.state === FAILED_CHECK).length,
    };
  });
}

// ── The waiting list (W1, W7, W8) ───────────────────────────────────────────

const byOldest = (a: Card, b: Card) => (a.at ?? Infinity) - (b.at ?? Infinity) || a.key.localeCompare(b.key);
const byNewest = (a: Card, b: Card) => (b.at ?? -Infinity) - (a.at ?? -Infinity) || a.key.localeCompare(b.key);

/** The Finished card that stands for the run `runId` now, or null: what marking it seen is checked against. */
export const finishedCardOf = (facts: Facts, sessions: readonly Session[], runId: number): FinishedCard | null =>
  finishedCards(facts, sessions).find((c) => c.move.kind === "seen" && c.move.run === runId) ?? null;

/** Blocked, Died, Review, Finished; the longest-waiting first in the first two, the newest first in the others. */
export function waitingList(facts: Facts, sessions: readonly Session[]): Card[] {
  return [
    ...blockedCards(facts, sessions).sort(byOldest),
    ...diedCards(facts, sessions).sort(byOldest),
    ...reviewCards(facts, sessions).sort(byNewest),
    ...finishedCards(facts, sessions).sort(byNewest),
  ];
}

// ── Words and boats ─────────────────────────────────────────────────────────

/** Each session's state word (ui-spec 9.3), given the cards that stand. */
export function wordsOf(facts: Facts, sessions: readonly Session[], cards: readonly Card[]): Map<string, StateWord> {
  const finished = new Set(cards.filter((c) => c.kind === "finished").map((c) => c.session?.key));
  return new Map(
    sessions.map((s) => [
      s.key,
      stateWord({
        status: s.terminal?.status ?? null,
        lost: s.lost,
        finishedUnseen: finished.has(s.key),
        transcriptAt: s.chat?.lastActivityAt ?? null,
        now: facts.now,
      }),
    ]),
  );
}

function boatOf(facts: Facts, s: Session, word: StateWord, cards: readonly Card[]): Boat {
  const finishedAt = word === "finished" ? (cards.find((c) => c.kind === "finished" && c.session?.key === s.key)?.at ?? null) : null;
  return {
    session: sessionRef(facts, s),
    letter: HULL_LETTER[s.harness],
    ticket: s.ticket?.slug ?? null,
    title: s.ticket?.title ?? sessionDisplayName(s),
    role: s.role ?? null,
    project: s.project ?? null,
    mappable: whyNotMappable(s) === null,
    word,
    turn: s.terminal && s.terminal.turn > 0 ? s.terminal.turn : null,
    since: finishedAt ?? s.terminal?.statusAt ?? s.run?.started_at ?? null,
    message: s.terminal?.message ?? null,
    view: s.terminal?.status === "blocked" ? blockedView(HARNESS[s.harness], s.terminal.blockedKind, s.terminal.message) : null,
  };
}

// ── The sea (V1–V7) ─────────────────────────────────────────────────────────

const stopOf = (status: TicketStatus): StopName | "rock" | null => {
  switch (status) {
    case "inbox":
      return "todo";
    case "refined":
      return "ready";
    case "in_progress":
      return "in_progress";
    case "blocked":
      return "rock";
    case "in_review":
      return "in_review";
    case "done":
      return "done";
    default:
      return null;
  }
};

const ACTIVE_TICKET_ORDER: Readonly<Partial<Record<TicketStatus, number>>> = {
  blocked: 0,
  in_progress: 1,
  in_review: 2,
};

const EMPTY_ROUTE_COUNTS: RouteCounts = {
  todo: 0,
  ready: 0,
  in_progress: 0,
  in_review: 0,
  blocked: 0,
  done: 0,
  doneToday: 0,
};

/** A ticket moved to done since `since` (local midnight, for "shipped today"). */
const shippedSince =
  (since: number) =>
  (t: TicketFact): boolean =>
    t.status === "done" && t.updated_at >= since;

function seaOf(facts: Facts, sessions: readonly Session[], words: Map<string, StateWord>, cards: readonly Card[]): Route[] {
  const boats = new Map(sessions.map((s) => [s.key, boatOf(facts, s, words.get(s.key)!, cards)]));
  const tickets = facts.tickets.filter((t) => t.status !== "archived");
  const todayStart = startOfDay(facts.now);

  // What waits on a ticket no agent is on: its buoy's count (a review counts each of its comments).
  const waitingOn = new Map<number, number>();
  for (const c of cards) {
    if (!c.ticket || sessions.some((s) => s.ticket?.id === c.ticket!.id)) continue;
    waitingOn.set(c.ticket.id, (waitingOn.get(c.ticket.id) ?? 0) + (c.kind === "review" ? c.count : 1));
  }

  type Group = { project: string; tickets: TicketFact[]; untracked: Session[] };
  const groups = new Map<string, Group>();
  const groupOf = (project: string): Group => {
    const g = groups.get(project) ?? { project, tickets: [], untracked: [] };
    groups.set(project, g);
    return g;
  };
  for (const t of tickets) groupOf(t.project).tickets.push(t);
  // A live session on an archived ticket still sails its project's route.
  for (const t of new Set(sessions.flatMap((s) => (s.ticket?.status === "archived" ? [s.ticket] : [])))) groupOf(t.project).tickets.push(t);

  // A session on no ticket sails its project's route (sessions.ts Session.project); one with no project stays on the dotted "Not on a ticket" route (V2).
  const loose: Session[] = [];
  for (const s of sessions) {
    if (s.ticket) continue;
    if (s.project) groupOf(s.project).untracked.push(s);
    else loose.push(s);
  }

  const routes = [...groups.values()].flatMap((g): Route[] => {
    const ids = new Set(g.tickets.map((t) => t.id));
    const onRoute = sessions.filter((s) => s.ticket && ids.has(s.ticket.id));
    const hasTicketRoute = g.tickets.some((t) => isOpen(t.status)) || onRoute.length > 0;
    const untrackedBoats = g.untracked.map((s) => boats.get(s.key)!).sort((a, b) => a.session.key.localeCompare(b.session.key));
    // V4: a route for a project with an open ticket or a live session.
    if (!hasTicketRoute && untrackedBoats.length === 0) return [];
    const at = (t: TicketFact) => (t.status === "archived" ? "done" : stopOf(t.status));
    const place = (where: StopName | "rock") => {
      const here = g.tickets.filter((t) => at(t) === where);
      const boatsHere = onRoute.filter((s) => at(s.ticket!) === where).map((s) => boats.get(s.key)!).sort((a, b) => a.session.key.localeCompare(b.session.key));
      const sailed = new Set(onRoute.map((s) => s.ticket!.id));
      const buoys = here.filter((t) => !sailed.has(t.id) && waitingOn.has(t.id)).map((t) => ({ ticket: t.slug, count: waitingOn.get(t.id)! }));
      const quiet = here.filter((t) => !sailed.has(t.id) && !waitingOn.has(t.id) && t.status !== "archived").map((t) => t.slug);
      return { tickets: quiet, boats: boatsHere, buoys };
    };
    const rock = hasTicketRoute ? place("rock") : null;
    const liveTickets = g.tickets.filter((t) => t.status !== "archived");
    const shippedToday = liveTickets
      .filter(shippedSince(todayStart))
      .sort((a, b) => b.updated_at - a.updated_at || b.id - a.id)
      .map((t) => ({ slug: t.slug, title: t.title, updatedAt: t.updated_at }));
    const activeTickets: RouteTicket[] = liveTickets
      .filter((t) => t.status in ACTIVE_TICKET_ORDER)
      .sort((a, b) => ACTIVE_TICKET_ORDER[a.status]! - ACTIVE_TICKET_ORDER[b.status]! || b.updated_at - a.updated_at || b.id - a.id)
      .map((t) => ({
        slug: t.slug,
        title: t.title,
        status: t.status,
        project: t.project,
        updatedAt: t.updated_at,
        waiting: waitingOn.get(t.id) ?? 0,
      }));
    const counts: RouteCounts = {
      todo: liveTickets.filter((t) => t.status === "inbox").length,
      ready: liveTickets.filter((t) => t.status === "refined").length,
      in_progress: liveTickets.filter((t) => t.status === "in_progress").length,
      in_review: liveTickets.filter((t) => t.status === "in_review").length,
      blocked: liveTickets.filter((t) => t.status === "blocked").length,
      done: liveTickets.filter((t) => t.status === "done").length,
      doneToday: shippedToday.length,
    };
    return [
      {
        key: projectRouteKey(g.project),
        kind: "project",
        name: g.project,
        activityAt: latest([
          ...g.tickets.map((t) => t.updated_at),
          ...onRoute.map((s) => s.terminal?.statusAt ?? s.run?.started_at ?? null),
          ...g.untracked.map((s) => s.terminal?.statusAt ?? s.chat?.lastActivityAt ?? null),
          ...facts.events.filter((e) => e.ticket_id !== null && ids.has(e.ticket_id)).map((e) => e.at),
        ]),
        stops: hasTicketRoute ? STOPS.map((s) => ({ ...s, ...place(s.stop) })) : [],
        rock: rock && rock.tickets.length + rock.boats.length + rock.buoys.length > 0 ? { at: ROCK_AT, ...rock } : null,
        boats: untrackedBoats,
        counts,
        activeTickets,
        shippedToday,
      },
    ];
  });
  routes.sort((a, b) => (b.activityAt ?? -Infinity) - (a.activityAt ?? -Infinity) || a.name.localeCompare(b.name));

  // V2: sessions on no ticket and in no project sail the last route, dotted, with no stops.
  if (loose.length > 0) {
    routes.push({
      key: "loose",
      kind: "loose",
      name: LOOSE_ROUTE,
      activityAt: latest(loose.map((s) => s.terminal?.statusAt ?? null)),
      stops: [],
      rock: null,
      boats: loose.map((s) => boats.get(s.key)!),
      counts: { ...EMPTY_ROUTE_COUNTS },
      activeTickets: [],
      shippedToday: [],
    });
  }
  return routes;
}

// ── Tidy (W16) ──────────────────────────────────────────────────────────────

/**
 * Tickets agents filed that he hasn't moved out of the inbox, newest first.
 * Once he refines, starts or archives one, it is his, and leaves.
 */
export function filedTickets(facts: Pick<Facts, "tickets">): FiledTicket[] {
  return facts.tickets
    .filter((t) => t.status === "inbox" && isFiledByAgent(t.filed_by))
    .sort((a, b) => b.id - a.id)
    .map((t) => ({ slug: t.slug, title: t.title, run: filingRun(t.filed_by), reason: t.filed_reason }));
}

/**
 * The merged workspaces Tidy offers to remove, newest first: each whose
 * line shows (merged.ts lineShows, of its newest READY_KINDS by id: the
 * line stands, was written in the week the facts read back, its folder is
 * there and no agent is in it). The press that removes one asks the same
 * of the ledger (workspace-remove.ts shownLine).
 */
export function mergedLines(facts: {
  since: number;
  workspaces: readonly Pick<WorkspaceFact, "uid" | "project" | "branch" | "made" | "present" | "readiness">[];
  runs: readonly Pick<Run, "ended_at" | "workspace_uid">[];
}): MergedLine[] {
  return facts.workspaces
    .flatMap((ws): MergedLine[] => {
      const live = facts.runs.some((r) => r.ended_at === null && r.workspace_uid === ws.uid);
      const e = ws.readiness;
      return lineShows(e, ws, { live, since: facts.since }) ? [{ kind: "merged", event: e.id, at: e.at, workspace: ws.uid, project: ws.project, branch: ws.branch }] : [];
    })
    .sort((a, b) => b.at - a.at || b.event - a.event);
}

/**
 * The quiet fold beneath the cards, in W16's order: workspaces merged and
 * safe to remove, newest first, workspaces whose folder is gone (design §12.5),
 * tickets agents filed, and the sessions home's restart took (one line for
 * them all, each with its move). doctor's failed checks are setup, not
 * something that waits: they stay on Settings › Doctor.
 */
function tidyOf(facts: Facts, sessions: readonly Session[]): TidyItem[] {
  const back = resumables(facts, sessions);
  const filed = filedTickets(facts);
  return [
    ...mergedLines(facts),
    ...missingFolderLines(facts.workspaces),
    ...(filed.length > 0 ? [{ kind: "filed", tickets: filed } as const] : []),
    ...(back.length > 0 ? [{ kind: "resumable", machine: facts.home, sessions: back } as const] : []),
  ];
}

// ── The Deck ────────────────────────────────────────────────────────────────

export function deck(facts: Facts, sessions: readonly Session[] = sessionsOf(facts)): Deck {
  const cards = waitingList(facts, sessions);
  const words = wordsOf(facts, sessions, cards);
  const counted = (bucket: "sailing" | "anchored") => sessions.filter((s) => WORDS[words.get(s.key)!].counted === bucket).length;
  return {
    counts: { waiting: cards.length, sailing: counted("sailing"), anchored: counted("anchored") },
    shippedToday: facts.tickets.filter(shippedSince(startOfDay(facts.now))).length,
    fuel: glanceGauges(facts.fuel, facts.now),
    shown: cards.slice(0, SHOWN_CARDS),
    more: cards.slice(SHOWN_CARDS),
    tidy: tidyOf(facts, sessions),
    sea: seaOf(facts, sessions, words, cards),
    machines: facts.sources
      .filter((s) => s.backend === "hc")
      .map((s) => ({ name: machineName(facts, s.machine), reach: s.reach, why: s.why })),
    unanswered: facts.unanswered,
  };
}
