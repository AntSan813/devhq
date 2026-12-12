/**
 * The verb table (design §3 "One verb table", §7). Each row is one action:
 * its name, its arguments as data, its handler, the words that name it on
 * the command line, and its HTTP route. The command line (src/cli/verbs.ts),
 * the web API and the agent tools (src/mcp/tools.ts: ticket_file and
 * ticket_note) are projections of this table, so none repeats a verb's
 * arguments or how to read them.
 *
 * The table holds no logic of its own: a handler reads its arguments and
 * calls the module that owns the action. No verb sends text or keys to a
 * session (#23); a test walks the table to hold that.
 *
 * S1's verbs: home, agent.open, review.open (the Review card's open),
 * agent.peek, agent.adopt and seen (with seen.undo, its undo); its voyage.*
 * went when voyages folded into projects.
 * S2's: agent.start, agent.stop, agent.resume and ticket.ready; ticket.file
 * and ticket.note (an agent's); project.link-memory; run.forget; and the
 * workspace verbs (workspace-verbs.ts), Tidy's cleanup among them; and
 * Settings' config.*, project.* and device.*. S4's: his ticket edits (ticket.new, .edit,
 * .status, .dep.add, .dep.rm, .rank, .archive), view.* and undo
 * (ticket-verbs.ts, view-verbs.ts). v2 Phase 1's: task.*, a ticket's tasks
 * (task-verbs.ts), which the agent tools task_* project too. v1's commands
 * stay where they are until a slice replaces them.
 */
import { hostname } from "os";
import { noChat, type ChatDestination } from "./agents/chat";
import { harnessOf } from "./agents/harness";
import { forgetRun, resumableRun, startAgent, startNext, stopRun, stopTerminal, type LaunchDeps, type StartAsk, type Stopped } from "./agents/launch";
import { hcAddress, parseAddress } from "./agents/terminal-hc";
import { RUN_LABEL, sameRef } from "./agents/terminal";
import type { CheckResult } from "./doctor";
import { getDb } from "./db";
import { readFacts, type Facts, type TerminalBackends } from "./facts";
import type { FuelReading } from "./fuel";
import { DEFAULT_HARNESS, HARNESSES, type HarnessId } from "./harness-id";
import { appendEvent, eventsOfTicket, removeEvent, setUndo, type Actor, type VerbCall } from "./ledger/events";
import { readyTickets } from "./ledger/ready";
import { createRun, getRun, liveRunOfTicket, liveRuns, runRef, runsOfTicket, DEFAULT_TRUST, TRUSTS, type Run, type Trust } from "./ledger/runs";
import { DEFAULT_RANGE, LOG_RANGES, logbook, type Logbook, type LogRange } from "./logbook";
import { canResume, clearedSince, deck, finishedCardOf, isOpen, machineName, parseFinishedKey, type Deck } from "./needs";
import { noSessionWhy, peekOf, readScreen, subjectOf } from "./peek";
import { linkMemory } from "./memory-link";
import { isPullRequestUrl, markReviewsAcknowledged, prsOfTicket } from "./pr-sync";
import { findTarget, projectAt, sessionsOf, workspaceAt, type Session } from "./sessions";
import { mapSessionProject, relabelProject } from "./session-project";
import { agentHere, fileTicket, noteTicket } from "./ticket-filing";
import { createTicket, getTicketById, getTicketBySlug, getTicketBySlugOrThrow, type Ticket } from "./tickets";
import { withLockedWorkspace } from "./workspace-lock";
import { narratorFor, SILENT } from "./services";
import {
  workspaceAddRepo,
  workspaceCleanup,
  workspaceConvert,
  workspaceCreate,
  workspaceList,
  workspaceStatus,
  type CleanupAsk,
  type WorkspaceVoice,
} from "./workspace-verbs";
import type { TranscriptStore } from "./transcripts/cache";
import { existsSync } from "fs";
import { listDevices, revokeDevice } from "./devices";
import { logInfo } from "./logger";
import { addProject } from "./project-add";
import { editProject } from "./project-edit";
import { regenerateAndReload } from "./caddy";
import { archiveProject, listProjects, unarchiveProject } from "./registry";
import { checkSettingsEdit, EDITABLE_SETTINGS, loadUserConfig, PAIRING_SET_IN_FILE, saveUserConfig, userConfigPath, type SettingsEdit } from "./user-config";
import { refuseBaseDomainOverPreviews } from "./previews";
import { homedir } from "os";
import { EDIT_FIELDS, ticketArchive, ticketDepAdd, ticketDepRm, ticketEdit, ticketEditField, ticketNew, ticketRank, ticketStatus, undoEvent } from "./ticket-verbs";
import { viewList, viewMove, viewRestore, viewRm, viewSave } from "./view-verbs";
import { DevhqError } from "../ui";
import type { HarnessAvailability } from "./fleet";
import { fleetVerb } from "./fleet-read";
import { withFinishedStills } from "./finished-stills";
import { TASK_VERBS } from "./task-verbs";

// ── The shape of a verb ─────────────────────────────────────────────────────

/** "json": any JSON value, which its handler reads; only a JSON input carries one (a POST's body, or a verb's stdin). */
export type ArgKind = "string" | "number" | "boolean" | "json";

export interface ArgSpec {
  name: string;
  kind: ArgKind;
  /** A word in order on the command line; otherwise a --flag. */
  positional?: boolean;
  required?: boolean;
  /** How usage names its value: "<ticket>". */
  label?: string;
  /** The values it may take, when they are few. */
  oneOf?: readonly string[];
  /** A one-letter flag that is the same on the command line: "y" is -y. */
  alias?: string;
}

export interface HttpRoute {
  method: "GET" | "POST" | "DELETE";
  /** Each `:name` segment is the argument of that name; the rest come from the query (GET, DELETE) or the JSON body. */
  path: string;
}

/** What a verb is run with: who asks, from where, and the edges it may touch. */
export interface VerbContext {
  actor: Actor;
  /** Device id over HTTP; null on the command line. */
  actorRef: string | null;
  /** The folder the command runs in; null over HTTP. */
  cwd: string | null;
  /** The launch id of the agent session it comes from (DEVHQ_LAUNCH_ID), when one does. */
  launchId?: string | null;
  /** The login home, where ~/.agents is (default: the account's). */
  userHome?: string;
  /** A person at a terminal: a verb that edits in $EDITOR may open it. null over HTTP. */
  interactive: { json: boolean } | null;
  backends: TerminalBackends;
  transcripts: () => TranscriptStore | null;
  /** doctor's checks, for Settings › Doctor; never the Deck's. */
  tidy: { doctor: () => CheckResult[] };
  /** The harnesses' usage stores (default: read them now). */
  fuel?: () => Promise<FuelReading[]>;
  /** Whether each harness can run on home (default: check them now); a page's server keeps the last answer. */
  availability?: () => Promise<HarnessAvailability[]>;
  /** Called after a ticket moves to `done` so linked Chrome threads promote to `done` and sync live. */
  onTicketDone?: (ticketSlug: string) => void | Promise<void>;
  now: () => number;
}

export type VerbResult = Record<string, unknown>;
export type Args = Record<string, unknown>;

export interface Verb {
  name: string;
  /** One line, for help. */
  summary: string;
  args: readonly ArgSpec[];
  /** The words that name it: [] for bare `devhq`, ["ticket", "new"]. */
  cli: readonly string[] | null;
  http: HttpRoute | null;
  handler(args: Args, ctx: VerbContext): Promise<VerbResult>;
  /**
   * The verb's whole work as one write to the ledger, made in the caller's
   * transaction when there is one: what an event's undo may call, so undo
   * makes it and marks the event undone together, or not at all.
   */
  change?(args: Args, ctx: VerbContext): Written;
}

/** A change made by Verb.change: its result, and what follows once it is written (a workspace's primer rewritten). */
export interface Written {
  result: VerbResult;
  after?: () => void | Promise<void>;
}

/** A verb that is one write (Verb.change): its handler makes it in its own transaction, then what follows it. */
const writes = (change: (args: Args, ctx: VerbContext) => Written): Pick<Verb, "handler" | "change"> => ({
  change,
  handler: async (args, ctx) => {
    const w = change(args, ctx);
    await w.after?.();
    return w.result;
  },
});

// ── Reading arguments, for every projection ─────────────────────────────────

/**
 * Raw values (argv words, path segments, query strings or JSON) as the
 * verb's arguments, or a USAGE error naming the first that's wrong.
 * `missing` words the error for an argument not given.
 */
export function readArgs(verb: Verb, raw: Record<string, unknown>, missing: (a: ArgSpec) => string): Args {
  const refuse = (message: string, field?: string): never => {
    throw new DevhqError(message, "USAGE", field ? { field } : undefined);
  };
  const known = new Set(verb.args.map((a) => a.name));
  for (const key of Object.keys(raw)) if (!known.has(key)) refuse(`${verb.name} takes no argument "${key}".`);
  const args: Args = {};
  for (const a of verb.args) {
    const v = raw[a.name];
    if (v === undefined || v === null) {
      if (a.required) refuse(missing(a), a.name);
      continue;
    }
    const value = coerce(a, v) ?? refuse(`${labelOf(a)} must be ${a.kind === "number" ? "a whole number" : a.kind === "boolean" ? "true or false" : "text"}, not ${JSON.stringify(v)}.`, a.name);
    if (a.oneOf && !a.oneOf.includes(String(value))) refuse(`${labelOf(a)} is one of ${a.oneOf.join(", ")}, not ${JSON.stringify(value)}.`, a.name);
    args[a.name] = value;
  }
  return args;
}

function coerce(a: ArgSpec, v: unknown): unknown {
  switch (a.kind) {
    case "string":
      return typeof v === "string" ? v : typeof v === "number" ? String(v) : null;
    case "number": {
      const n = typeof v === "number" ? v : typeof v === "string" && /^-?\d+$/.test(v.trim()) ? Number(v) : NaN;
      return Number.isSafeInteger(n) ? n : null;
    }
    case "boolean":
      return typeof v === "boolean" ? v : v === "true" || v === "1" ? true : v === "false" || v === "0" ? false : null;
    case "json":
      return v;
  }
}

export const labelOf = (a: ArgSpec): string => a.label ?? (a.positional ? `<${a.name}>` : `--${a.name}`);

/** The verb a method and path name, with its path's arguments. */
export function matchRoute(method: string, path: string): { verb: Verb; params: Record<string, string> } | null {
  const segments = path.split("/").filter(Boolean);
  for (const verb of VERBS) {
    if (!verb.http || verb.http.method !== method) continue;
    const pattern = verb.http.path.split("/").filter(Boolean);
    if (pattern.length !== segments.length) continue;
    const params: Record<string, string> = {};
    const fits = pattern.every((p, i) => {
      if (p.startsWith(":")) {
        params[p.slice(1)] = decodeURIComponent(segments[i]);
        return true;
      }
      return p === segments[i];
    });
    if (fits) return { verb, params };
  }
  return null;
}

/** An HTTP request's arguments: its path's, then its query's (GET, DELETE) or its JSON body's. */
export function httpArgs(verb: Verb, req: { params: Record<string, string>; query: Record<string, string>; body: Record<string, unknown> | null }): Args {
  const fromRequest = verb.http?.method === "POST" ? (req.body ?? {}) : req.query;
  return readArgs(verb, { ...fromRequest, ...req.params }, (a) => `${verb.name} needs ${labelOf(a)}.`);
}

// ── Facts for a verb ────────────────────────────────────────────────────────

const factsFor = (ctx: Pick<VerbContext, "backends" | "transcripts" | "fuel" | "now">): Promise<Facts> =>
  readFacts({ terminals: ctx.backends, transcripts: ctx.transcripts, fuel: ctx.fuel, now: ctx.now() });

// ── home ────────────────────────────────────────────────────────────────────

export type Home = Deck & { at: number; home: string; logbook: Logbook };

/** What home answers: the Deck, and the logbook at `range`. */
export function homeOf(facts: Facts, range: LogRange, sessions: readonly Session[] = sessionsOf(facts)): Home {
  return { at: facts.now, home: facts.home, ...deck(facts, sessions), logbook: logbook(facts, range) };
}

/** Facts as home reads them, for a page that keeps them for every range at once: with each Finished card's newest still (S4-E). */
export const homeFacts = async (ctx: Pick<VerbContext, "backends" | "transcripts" | "fuel" | "now">): Promise<Facts> => withFinishedStills(await factsFor(ctx));

async function home(args: Args, ctx: VerbContext): Promise<VerbResult> {
  return { ...homeOf(await homeFacts(ctx), (args.range as LogRange | undefined) ?? DEFAULT_RANGE) };
}

// ── agent.open, agent.peek ──────────────────────────────────────────────────

async function open(args: Args, ctx: VerbContext): Promise<VerbResult> {
  const facts = await factsFor(ctx);
  const sessions = sessionsOf(facts);
  const target = findTarget(facts, sessions, args.target as string);
  const subject = subjectOf(facts, target);
  const chat: ChatDestination = subject.session?.chat ?? noChat(noSessionWhy(target));
  return { ...subject, chat };
}

/**
 * The Review card's move (W5): acknowledge the reviews on a pull request, so
 * the card leaves as he uses it, and say where to go. `to` "chat" goes to
 * the ticket's agent's chat when it is a Remote Control link, and otherwise
 * to the pull request; "terminal" to Peek's pane on its agent's terminal,
 * when devhq can type into it (it takes no keyboard: T3), and otherwise as
 * "chat"; "review" goes to the pull request. Each address is
 * checked (isChatUrl, isPullRequestUrl): with nowhere to go it refuses, and
 * nothing is acknowledged. A plain `open` acknowledges nothing.
 *
 * A pull request is its project's number: a ticket whose workspace holds
 * two repos may have a #7 in each, and `project` says which. Without it,
 * the number must name one of them.
 */
async function reviewOpen(args: Args, ctx: VerbContext): Promise<VerbResult> {
  const ticket = getTicketBySlugOrThrow(args.ticket as string);
  const named = prsOfTicket(ticket.id).filter((p) => p.number === args.pr && (args.project === undefined || p.project === args.project));
  if (named.length > 1) {
    throw new DevhqError(`${ticket.slug} has a PR ${args.pr} in ${named.map((p) => p.project).join(" and ")}.`, "AMBIGUOUS_PR", {
      hint: `Say which: devhq review open ${ticket.slug} ${args.pr} --project ${named[0].project}`,
    });
  }
  const facts = await factsFor(ctx);
  const target = findTarget(facts, sessionsOf(facts), ticket.slug);
  const subject = subjectOf(facts, target);
  const chat: ChatDestination = subject.session?.chat ?? noChat(noSessionWhy(target));
  const pr = named[0] ?? null;
  const review = pr && isPullRequestUrl(pr.url) ? { kind: "review" as const, url: pr.url } : null;
  const pane = args.to === "terminal" && subject.session?.hold === "herdr" ? { kind: "terminal" as const, url: `/run/${encodeURIComponent(subject.session.target)}#screen` } : null;
  const to = pane ?? (args.to !== "review" && chat.kind === "remote" ? { kind: "chat" as const, url: chat.url } : review);
  if (!to) {
    throw new DevhqError(
      pr
        ? `devhq won't open PR ${pr.number}: ${pr.url} isn't a GitHub pull request's address.`
        : `devhq has no record of PR ${args.pr}${args.project === undefined ? "" : ` in ${args.project as string}`} on ${ticket.slug}.`,
      "NO_DESTINATION",
      { hint: "Its reviews stay on the list. devhq pr sync reads the pull request again." },
    );
  }
  const reviews = pr ? facts.reviews.filter((r) => r.ticket_id === ticket.id && r.pr.project === pr.project && r.pr.number === pr.number) : [];
  return { ...subject, chat, to, acknowledged: markReviewsAcknowledged(reviews.map((r) => r.id), ctx.now()) };
}

export type { Screen } from "./peek";

async function peek(args: Args, ctx: VerbContext): Promise<VerbResult> {
  const facts = await factsFor(ctx);
  const { peek, session, why } = peekOf(facts, sessionsOf(facts), args.target as string);
  return { ...peek, screen: await readScreen(ctx, facts, session, why, args.lines as number | undefined) };
}

// ── agent.adopt ─────────────────────────────────────────────────────────────

const TERMINAL_ADDRESS = /^(?:[^/\s]+\/)?t[0-9a-z]+$/;

/**
 * What a new ticket for an adopted session is to be (Track it's second
 * form, P9), checked before anything is written: a title he typed, and one
 * of his projects.
 */
function newTicketAsk(args: Args): { title: string; project: string } {
  const title = String(args.title ?? "").trim();
  if (title === "") throw new DevhqError("Give the new ticket a title.", "USAGE", { field: "title" });
  const project = String(args.project ?? "").trim();
  if (project === "") throw new DevhqError("Say which project the new ticket is in: --project <name>.", "USAGE", { field: "project" });
  if (!Object.hasOwn(listProjects(), project)) {
    throw new DevhqError(`There is no project called "${project}".`, "PROJECT_NOT_FOUND", { field: "project", hint: "devhq projects list names them." });
  }
  return { title, project };
}

/** An open ticket, or the refusal to put a session on a closed one. */
function openTicket(t: Ticket): Ticket {
  if (isOpen(t.status)) return t;
  throw new DevhqError(`${t.slug} is ${t.status}: put it on an open ticket, or a new one.`, "TICKET_CLOSED", { field: "ticket" });
}

/**
 * Make a session he started by hand a run on a ticket (Track it, P9): an
 * open one, or one it makes (`title`, `project`), In
 * progress since an agent is already on it, in the same transaction as the
 * run, so a refusal leaves no ticket behind. Its terminal keeps no devhq
 * label: a run is found by its terminal id when no label names it (design
 * §5.1). It records no session id, which Herdr doesn't report: devhq
 * matches its chat only by when it began, a guess made afresh on each read
 * (sessions.ts). Its trust
 * is "ask", since devhq can't see how he started it. It writes nothing in
 * the session's folder: a run and its events in the ledger, under the
 * workspace's lock when the folder is a workspace's. These checks are the
 * verb's, whatever form or command asks: the ticket is open, and a session
 * in a project's workspace or checkout goes on that project's tickets; one
 * in no project's folder, on any project's.
 */
async function adopt(args: Args, ctx: VerbContext): Promise<VerbResult> {
  const address = args.terminal as string;
  if (!TERMINAL_ADDRESS.test(address)) {
    throw new DevhqError(`"${address}" isn't a terminal: name it as Herdr does, t3 or workstation/t3.`, "USAGE");
  }
  const ref = parseAddress(address);
  if ((args.ticket === undefined) === (args.title === undefined)) {
    throw new DevhqError("Name the ticket to put it on, or make one with --title and --project, but not both.", "USAGE", { field: args.ticket === undefined ? "ticket" : "title" });
  }
  const existing = args.ticket === undefined ? null : openTicket(getTicketBySlugOrThrow(args.ticket as string));
  const fresh = existing ? null : newTicketAsk(args);
  const live = await ctx.backends.hc.get(ref);
  if (!live || live.state === "finished") {
    throw new DevhqError(`There is no live terminal ${address} to adopt.`, "TERMINAL_GONE", { hint: "Herdr's command hc ls lists the live ones." });
  }
  const facts = await factsFor(ctx);
  // A live run holds the terminal: by the launch id its label carries, else by where the run says its terminal is.
  const holds = (r: Run): boolean => {
    if (r.ended_at !== null) return false;
    if (r.launch_id !== null && r.launch_id === live.labels[RUN_LABEL]) return true;
    const at = runRef(r);
    return r.terminal_backend === "hc" && at !== null && sameRef(at, ref);
  };
  const claimed = (holder: Run, slug: string | undefined) => new DevhqError(`${address} is already run #${holder.id}, on ${slug ?? "a ticket"}.`, "RUN_CLAIMED");
  const holder = facts.runs.find(holds);
  if (holder) throw claimed(holder, facts.tickets.find((t) => t.id === holder.ticket_id)?.slug);
  // An open ticket takes one live run (the runs index holds it in a race): one with an agent already on it is refused.
  const busy = existing && facts.runs.find((r) => r.ended_at === null && r.ticket_id === existing.id);
  if (busy) {
    throw new DevhqError(`${existing.slug} already has run #${busy.id} on it.`, "RUN_CLAIMED", { hint: "Put it on another ticket, or on a new one." });
  }
  const harness = (args.harness as HarnessId | undefined) ?? harnessOf(live)?.id;
  if (!harness) {
    const seen = live.app ? ` (it reports "${live.app}")` : live.foreground ? ` (its program is ${live.foreground.name})` : "";
    throw new DevhqError(`Herdr doesn't say which harness runs in ${address}${seen}.`, "ADOPT_HARNESS_UNKNOWN", {
      hint: `Say which: devhq adopt ${address} ${existing?.slug ?? `--title "${fresh!.title}" --project ${fresh!.project}`} --harness claude`,
    });
  }
  // A session in a project's workspace or checkout goes on that project's tickets, so its run, ticket and workspace agree.
  const project = existing?.project ?? fresh!.project;
  const here = projectAt(facts, live.cwd, ref.machine);
  if (here !== null && project !== here) {
    throw new DevhqError(`${address} works in ${live.cwd}, which is ${here}'s: put it on a ticket in ${here}, not ${project}.`, "PROJECT_MISMATCH", {
      field: existing ? "ticket" : "project",
    });
  }
  // The workspace it runs in, whoever's ticket that is: one live run per workspace (the runs index holds it in a race).
  const workspace = workspaceAt(facts, live.cwd, ref.machine);
  const inWorkspace = workspace && facts.runs.find((r) => r.ended_at === null && r.workspace_uid === workspace.uid);
  if (inWorkspace) {
    const slug = facts.tickets.find((t) => t.id === inWorkspace.ticket_id)?.slug ?? "a ticket";
    throw new DevhqError(`${address} is in ${workspace.dir}, the workspace of run #${inWorkspace.id} on ${slug}, which is live.`, "RUN_CLAIMED", {
      hint: "A workspace has one live run: stop that one first, or open its chat.",
    });
  }

  const record = () => getDb().transaction((): { run: Run; ticket: Ticket } => {
    // Again under the write lock: two adopts of one terminal at once both passed the look above, and no index can
    // hold it (a terminal at home has no machine, and SQLite's NULLs never clash). A refusal here undoes the ticket too.
    const taken = liveRuns().find(holds);
    if (taken) throw claimed(taken, getTicketById(taken.ticket_id)?.slug);
    // The ticket as it is now, which another tab may have closed since.
    const ticket = existing ? openTicket(getTicketById(existing.id) ?? existing) : createTicket({ project, title: fresh!.title, status: "in_progress" });
    if (!existing) {
      appendEvent({ kind: "ticket.created", actor: ctx.actor, actor_ref: ctx.actorRef, project: ticket.project, ticket_id: ticket.id, data: { for: address } });
    }
    const created = createRun({
      ticket_id: ticket.id,
      workspace_uid: workspace?.uid ?? null,
      project: ticket.project,
      folder: live.cwd,
      harness,
      machine: ref.machine,
      terminal_backend: "hc",
      terminal_id: ref.id,
      harness_session_id: null,
      trust: "ask",
      started_by: ctx.actor,
      started_at: ctx.now(),
    });
    appendEvent({
      kind: "run.started",
      actor: ctx.actor,
      actor_ref: ctx.actorRef,
      project: ticket.project,
      ticket_id: ticket.id,
      workspace_uid: created.workspace_uid,
      run_id: created.id,
      data: { adopted: true, terminal: address, harness },
      at: created.started_at,
    });
    return { run: created, ticket };
  }).immediate();
  // Under its workspace's lock, shared, so no run is adopted into a folder a cleanup is removing or a convert moving.
  const { run, ticket } = workspace ? await withLockedWorkspace(workspace, "devhq adopt", record, { mode: "shared" }) : record();
  return { run, ticket: ticket.slug, made: existing === null, terminal: address, machine: machineName(facts, ref.machine) };
}

// ── agent.project ───────────────────────────────────────────────────────────

/** Map a chat started by hand to a project, or take it off one (session-project.ts). */
async function mapProject(args: Args, ctx: VerbContext): Promise<VerbResult> {
  const address = args.terminal as string;
  if (!TERMINAL_ADDRESS.test(address)) {
    throw new DevhqError(`"${address}" isn't a terminal: name it as Herdr does, t3 or workstation/t3.`, "USAGE", { field: "terminal" });
  }
  const project = (args.project as string | undefined)?.trim() || null;
  if ((project === null) !== (args.clear === true)) {
    throw new DevhqError("Name the project to map it to, or --clear to take it off one, but not both.", "USAGE", { field: "project" });
  }
  const facts = await factsFor(ctx);
  const mapped = await mapSessionProject(facts, ctx.backends, address, project, Object.keys(listProjects()).sort());
  logInfo("core", "session_project_mapped", { ...mapped });
  return { ...mapped };
}

// ── agent.start, agent.resume, agent.stop ───────────────────────────────────

const launchDeps = (ctx: VerbContext): LaunchDeps => ({ backends: ctx.backends, now: ctx.now });

/** What every start and resume is asked the same way: trust, model, effort, the memory gate's force, and who. */
function launchAsk(args: Args, ctx: VerbContext) {
  return {
    model: args.model as string | undefined,
    effort: args.effort as string | undefined,
    force: { lowMemory: args["force-low-memory"] === true },
    actor: ctx.actor,
    actorRef: ctx.actorRef,
  };
}

const usage = (message: string): never => {
  throw new DevhqError(message, "USAGE");
};

/**
 * `devhq start <ticket>`, or `--next` for the first ticket in the ready
 * queue. `--on` names the machine; home is no machine (null) whether it
 * is left out or named.
 */
async function start(args: Args, ctx: VerbContext): Promise<VerbResult> {
  const on = args.on as string | undefined;
  const common: Omit<StartAsk, "ticket" | "take" | "resume"> = {
    ...launchAsk(args, ctx),
    harness: (args.harness as HarnessId | undefined) ?? DEFAULT_HARNESS,
    machine: on === undefined || on === hostname() ? null : on,
    trust: (args.trust as Trust | undefined) ?? DEFAULT_TRUST,
    kickoff: args["no-kickoff"] !== true,
  };
  if (args.next === true) {
    if (args.ticket !== undefined) usage("Name a ticket, or --next for the first ready one: not both.");
    if (args.ready === true) usage("--ready goes with a named ticket: --next only starts ready ones.");
    if (args.take === true) usage("--take replaces a named ticket's agent; --next only starts tickets no agent is on.");
    return { ...(await startNext(readyTickets({ project: args.project as string | undefined }), common, launchDeps(ctx))) };
  }
  if (args.project !== undefined) usage("--project goes with --next: a named ticket is already in its project.");
  if (args.ticket === undefined) usage("Name a ticket to start, or --next for the first ready one.");
  const ticket = getTicketBySlugOrThrow(args.ticket as string);
  return {
    ...(await startAgent({ ...common, ticket, take: args.take === true, ready: args.ready === true }, launchDeps(ctx))),
  };
}

/** `devhq resume <ticket>`: carry on its latest conversation devhq knows, as a new run, with the resume line. */
async function resume(args: Args, ctx: VerbContext): Promise<VerbResult> {
  const ticket = getTicketBySlugOrThrow(args.ticket as string);
  const from = resumableRun(ticket);
  return {
    ...(await startAgent(
      {
        ...launchAsk(args, ctx),
        ticket,
        harness: from.harness,
        machine: from.machine,
        trust: (args.trust as Trust | undefined) ?? from.trust,
        kickoff: true,
        take: args.take === true,
        resume: from,
      },
      launchDeps(ctx),
    )),
  };
}

/**
 * `devhq stop <target>`: kill an agent's terminal and its whole tree, and
 * end its run. A ticket names its live run, as the ledger has it, so a run
 * whose terminal hc no longer lists still ends; a run id names that run; a
 * terminal names the run that holds it, or a session he started by hand,
 * whose terminal is killed. Stopping what isn't running changes nothing.
 *
 * `--run` is the run he means, as Peek's Stop names the one it showed: a
 * target whose run is another now (an agent took the ticket since he
 * looked) is refused, stopping nothing, so a confirmation never stops a
 * run he didn't see. With it, a session he started by hand isn't killed.
 * `--no-run` says he means a session no run holds, as Peek's Stop does for
 * one he started by hand: a run on the target now (one started or adopted
 * since he looked) is refused the same way.
 */
async function stop(args: Args, ctx: VerbContext): Promise<VerbResult> {
  const target = args.target as string;
  const meant = args.run as number | undefined;
  const noRun = args["no-run"] === true;
  if (noRun && meant !== undefined) usage("--run names the run you mean, --no-run says you mean none: give one of them.");
  const who = { actor: ctx.actor, actorRef: ctx.actorRef };
  const result = (stopped: Stopped | null, ticket: string | null, terminal: string | null = null) => ({
    target,
    ticket,
    run: stopped?.run ?? null,
    killed: stopped?.killed ?? terminal,
    ended: stopped?.ended ?? false,
    resumable: stopped !== null && canResume(stopped.run),
  });
  const stopIt = async (run: Run | null, ticket: string | null) => {
    if (run === null) return result(null, ticket);
    if ((meant !== undefined && run.id !== meant) || noRun) {
      const name = ticket ?? target;
      const asked = noRun ? "when no agent's run was on it" : `not run #${meant}, the one you asked to stop`;
      throw new DevhqError(`A different agent is on ${name} now: run #${run.id}, ${run.harness}, ${asked}.`, "RUN_REPLACED", {
        hint: `Nothing was stopped. Look at it first (devhq peek ${name}), and stop it from there if you mean to.`,
      });
    }
    return result(await stopRun(run, launchDeps(ctx), who), ticket);
  };
  const ticket = getTicketBySlug(target);
  if (ticket) return stopIt(liveRunOfTicket(ticket.id), ticket.slug);
  const byId = /^\d+$/.test(target) ? getRun(Number(target)) : null;
  if (byId) return stopIt(byId, getTicketById(byId.ticket_id)?.slug ?? null);
  const facts = await factsFor(ctx);
  const found = findTarget(facts, sessionsOf(facts), target);
  if (found.run) return stopIt(found.run, found.ticket?.slug ?? null);
  if (!found.session?.terminal || meant !== undefined) return result(null, found.ticket?.slug ?? null);
  return result(null, found.ticket?.slug ?? null, await stopTerminal(ctx.backends, found.session.terminal.ref));
}

// ── run.forget ──────────────────────────────────────────────────────────────

/**
 * `devhq run forget <run> --yes`: end a live run hc can never answer about
 * as lost, stopping nothing (launch.ts forgetRun). A deliberate act at the
 * command line, so it asks for --yes and no page offers it. It says where
 * its terminal may still run, and the line that kills it there.
 */
async function runForget(args: Args, ctx: VerbContext): Promise<VerbResult> {
  const id = args.run as number;
  const run = getRun(id);
  if (!run) throw new DevhqError(`There is no run #${id}.`, "RUN_NOT_FOUND", { hint: "devhq peek <ticket> says which run is on a ticket." });
  const ticket = getTicketById(run.ticket_id)?.slug ?? null;
  const ref = runRef(run);
  const terminal = ref && run.terminal_backend === "hc" ? hcAddress(ref) : null;
  const said = { ticket, machine: run.machine ?? hostname(), terminal, kill: terminal ? ["hc", "kill", terminal] : null };
  if (run.ended_at !== null) return { run, forgotten: false, ...said };
  if (args.yes !== true) {
    throw new DevhqError(`Forgetting run #${id} ends it as lost and stops nothing: say so with --yes.`, "CONFIRM_NEEDED", {
      why: "Its terminal may still be running, and devhq won't know of it after this.",
      hint: `devhq run forget ${id} --yes`,
    });
  }
  const forgot = forgetRun(run, { actor: ctx.actor, actorRef: ctx.actorRef }, ctx.now());
  return { run: forgot.run, forgotten: forgot.ended, ...said };
}

// ── ticket.ready ────────────────────────────────────────────────────────────

async function ticketReady(args: Args): Promise<VerbResult> {
  return {
    tickets: readyTickets({ project: args.project as string | undefined }).map(({ slug, title, project }) => ({ slug, title, project })),
  };
}

// ── seen, seen.undo ─────────────────────────────────────────────────────────

/**
 * Mark a ticket's run seen, the one its Finished card is about (`run`), or
 * else its latest: the card leaves (W6), and the toast can take the mark
 * back (W12).
 *
 * With `card`, the key of the Finished card a page showed, it marks only
 * that card, while it stands now as it was shown: a page's press never
 * marks a turn he hasn't seen, and its time is matched, never trusted. A
 * card cleared since (a second press, another tab, its run ended or left
 * done, a day went by) is refused, as is one whose run finished again
 * since. The write checks again that nothing cleared it, so two presses at
 * once write one mark, and its Undo takes back the whole of it.
 */
async function seen(args: Args, ctx: VerbContext): Promise<VerbResult> {
  const ticket = getTicketBySlugOrThrow(args.ticket as string);
  const runs = runsOfTicket(ticket.id);
  const card = args.card === undefined ? null : parseFinishedKey(args.card as string);
  if (args.card !== undefined && (card === null || (args.run !== undefined && card.run !== args.run))) {
    throw new DevhqError(`${String(args.card)} isn't a Finished card${args.run === undefined ? "" : ` of run #${String(args.run)}`}.`, "USAGE", { field: "card" });
  }
  const asked = (args.run as number | undefined) ?? card?.run;
  const run = asked === undefined ? runs[0] : runs.find((r) => r.id === asked);
  if (asked !== undefined && !run) throw new DevhqError(`Run #${asked} isn't one of ${ticket.slug}'s.`, "RUN_NOT_ON_TICKET");
  if (!run) throw new DevhqError(`No agent has run on ${ticket.slug}, so there is nothing to mark seen.`, "NO_RUN");
  if (card !== null) {
    const facts = await factsFor(ctx);
    const stands = finishedCardOf(facts, sessionsOf(facts), run.id);
    if (stands === null) throw notWaiting(run, ticket);
    if (stands.key !== args.card) {
      throw new DevhqError(`Run #${run.id} on ${ticket.slug} finished again since that page was drawn, so nothing was marked seen.`, "FINISHED_AGAIN", {
        hint: "Look at what it did since, then mark it seen.",
      });
    }
  }
  const event = getDb().transaction(() => {
    if (card !== null && clearedSince(eventsOfTicket(ticket.id), run.id, card.at)) throw notWaiting(run, ticket);
    const row = appendEvent({
      kind: "run.seen",
      actor: ctx.actor,
      actor_ref: ctx.actorRef,
      project: ticket.project,
      ticket_id: ticket.id,
      workspace_uid: run.workspace_uid,
      run_id: run.id,
      at: ctx.now(),
    });
    const undo: VerbCall = { verb: "seen.undo", args: { event: row.id } };
    setUndo(row.id, undo);
    return { ...row, undo: JSON.stringify(undo) };
  }).immediate();
  return { ticket: ticket.slug, run: run.id, event: event.id, undo: JSON.parse(event.undo) };
}

const notWaiting = (run: Run, ticket: Ticket): DevhqError =>
  new DevhqError(`Run #${run.id} on ${ticket.slug} isn't waiting on you any more, so nothing was marked seen.`, "NOT_WAITING");

function seenUndo(args: Args): Written {
  return { result: { event: args.event, removed: removeEvent(args.event as number, "run.seen") } };
}

// ── ticket.file, ticket.note ────────────────────────────────────────────────

/** A ticket as the filing verbs answer with it. */
const filedRef = (t: Ticket) => ({ slug: t.slug, title: t.title, project: t.project, status: t.status, filed_by: t.filed_by });

const agentOf = (ctx: VerbContext) => agentHere({ launchId: ctx.launchId ?? null, folder: ctx.cwd });

/** An agent files something worth doing that isn't its ticket, into his inbox (design §8). */
async function ticketFile(args: Args, ctx: VerbContext): Promise<VerbResult> {
  const here = agentOf(ctx);
  const ticket = fileTicket(
    here,
    { title: args.title as string, description: (args.description as string | undefined) ?? "", reason: args.reason as string },
    { asAgent: ctx.actor === "agent", at: ctx.now() },
  );
  return { ticket: filedRef(ticket), reason: ticket.filed_reason, from: here.ticket?.slug ?? null };
}

/** An agent adds a note to its own ticket's technical details; nothing else of the ticket changes. */
async function ticketNote(args: Args, ctx: VerbContext): Promise<VerbResult> {
  const ticket = noteTicket(agentOf(ctx), args.text as string, { asAgent: ctx.actor === "agent", at: ctx.now() });
  return { ticket: filedRef(ticket), technical_details: ticket.technical_details };
}

// ── project.link-memory ─────────────────────────────────────────────────────

/** Map a project's folders in ~/.agents/memory/projects.json, only because he ran this (decision #19). */
async function projectLinkMemory(args: Args, ctx: VerbContext): Promise<VerbResult> {
  return { ...linkMemory(args.name as string, { home: ctx.userHome ?? homedir(), dryRun: args["dry-run"] === true }) };
}

// ── workspace.* ─────────────────────────────────────────────────────────────

/** How a workspace verb speaks while it works: steps to the terminal (stderr under --json), none over HTTP; it asks only a person at a terminal. */
const voiceOf = (ctx: VerbContext): WorkspaceVoice => ({
  say: ctx.interactive ? narratorFor(ctx.interactive.json) : SILENT,
  ask: ctx.interactive !== null && !ctx.interactive.json && process.stdin.isTTY === true,
  cwd: ctx.cwd,
});

const opt = (v: unknown) => v as string | undefined;

async function wsCreate(args: Args, ctx: VerbContext): Promise<VerbResult> {
  return {
    ...(await workspaceCreate(
      {
        branch: args.branch as string,
        project: opt(args.project),
        ticket: opt(args.ticket),
        newTicket: opt(args["new-ticket"]),
        template: opt(args.template),
        noTemplate: args["no-template"] === true,
        actor: ctx.actor,
      },
      voiceOf(ctx),
    )),
  };
}

async function wsList(args: Args): Promise<VerbResult> {
  return { ...(await workspaceList({ project: opt(args.project) })) };
}

async function wsStatus(args: Args, ctx: VerbContext): Promise<VerbResult> {
  return { ...(await workspaceStatus({ project: opt(args.project), noFetch: args["no-fetch"] === true }, ctx.now())) };
}

/** A workspace.cleanup call's arguments, as workspace-verbs.ts asks. */
const cleanupAskOf = (args: Args): CleanupAsk => ({
  merged: typeof args.merged === "number" ? args.merged : undefined,
  branch: opt(args.branch),
  project: opt(args.project),
  stale: args.stale === true,
  yes: args.yes === true,
  dryRun: args["dry-run"] === true,
  force: args.force === true,
  markRemoved: args["mark-removed"] === true,
});

async function wsCleanup(args: Args, ctx: VerbContext): Promise<VerbResult> {
  return { ...(await workspaceCleanup(cleanupAskOf(args), voiceOf(ctx), ctx.now())) };
}

async function wsConvert(args: Args, ctx: VerbContext): Promise<VerbResult> {
  return { ...(await workspaceConvert({ branch: args.branch as string, back: args.back === true, project: opt(args.project) }, voiceOf(ctx))) };
}

async function wsAddRepo(args: Args, ctx: VerbContext): Promise<VerbResult> {
  return { ...(await workspaceAddRepo({ branch: args.branch as string, adding: args.adding as string, project: opt(args.project) }, voiceOf(ctx))) };
}

// ── config.*, project.*, device.* (Settings, ui-spec 2.8) ───────────────────

const editOf = (args: Args): SettingsEdit =>
  Object.fromEntries(EDITABLE_SETTINGS.flatMap((k) => (args[k] === undefined ? [] : [[k, args[k]]]))) as SettingsEdit;

async function configShow(): Promise<VerbResult> {
  return { config: loadUserConfig(), path: userConfigPath(), editable: EDITABLE_SETTINGS, pairing: PAIRING_SET_IN_FILE };
}

/**
 * Change settings in ~/.devhq/config.yaml: checked whole first, so a bad
 * value changes nothing and names its field. require_pairing is never
 * changed here (decision #30): the pages can't change who may change things.
 */
async function configSet(args: Args): Promise<VerbResult> {
  if (args.require_pairing !== undefined) {
    throw new DevhqError(PAIRING_SET_IN_FILE.said, "PAIRING_SET_IN_FILE", { hint: PAIRING_SET_IN_FILE.how, field: "require_pairing" });
  }
  const edit = editOf(args);
  if (Object.keys(edit).length === 0) throw new DevhqError(`Name a setting to change: ${EDITABLE_SETTINGS.map((k) => `--${k}`).join(", ")}.`, "USAGE");
  // Checked against the file as the save finds it, which another devhq may have changed since this one read it.
  let before = loadUserConfig();
  const config = saveUserConfig(edit, (current) => {
    checkSettingsEdit(edit);
    refuseBaseDomainOverPreviews(edit, current);
    before = current;
  });
  const changed = EDITABLE_SETTINGS.filter((k) => before[k] !== config[k]);
  // Every route's host ends in it.
  if (changed.includes("base_domain")) regenerateAndReload();
  // That they changed, not to what: org or base_domain may be his business alone.
  logInfo("core", "settings_update", { fields: changed });
  return { config, path: userConfigPath(), changed };
}

async function projectList(args: Args): Promise<VerbResult> {
  const live = listProjects();
  const all = args.all === true ? listProjects({ includeArchived: true }) : live;
  return {
    projects: Object.entries(all).map(([name, p]) => ({
      name,
      repo: p.repo,
      present: existsSync(p.repo),
      archived: !Object.hasOwn(live, name),
      workspaces: Object.keys(p.workspaces).length,
    })),
  };
}

async function projectAdd(args: Args, ctx: VerbContext): Promise<VerbResult> {
  // A name registered elsewhere is moved only at a terminal, where `devhq projects add` asks.
  const added = await addProject(
    { source: args.source as string, dir: args.dir as string | undefined, name: args.name as string | undefined },
    { say: voiceOf(ctx).say, repoint: async () => false },
  );
  return { project: added };
}

/** A registered project, archived or not, or PROJECT_NOT_FOUND. */
function projectNamed(name: string): { repo: string; archived: boolean } {
  const all = listProjects({ includeArchived: true });
  if (!Object.hasOwn(all, name)) throw new DevhqError(`Project not found: ${name}`, "PROJECT_NOT_FOUND", { hint: "Settings › Projects lists them, or devhq projects list --archived." });
  return { repo: all[name].repo, archived: !Object.hasOwn(listProjects(), name) };
}

/** Archive a project: hidden from the registry, its workspaces and tickets kept, so unarchive restores it. */
async function projectArchive(args: Args): Promise<VerbResult> {
  const name = args.name as string;
  const p = projectNamed(name);
  if (!p.archived) {
    archiveProject(name);
    // Caddy serves no archived project's routes or previews.
    regenerateAndReload();
  }
  return { name, repo: p.repo, already: p.archived };
}

async function projectUnarchive(args: Args): Promise<VerbResult> {
  const name = args.name as string;
  const p = projectNamed(name);
  if (p.archived) {
    unarchiveProject(name);
    regenerateAndReload();
  }
  return { name, repo: p.repo, already: !p.archived };
}

/**
 * Rename a project, point it at its repo's new folder, or both
 * (project-edit.ts). Renamed, the live terminals labelled with its old name
 * take the new one, as far as they can be reached. Caddy's routes are made
 * again: each project's are read from its repo.
 */
async function projectEdit(args: Args, ctx: VerbContext): Promise<VerbResult> {
  const newName = args.name as string | undefined;
  const newRepo = args.repo as string | undefined;
  if (newName === undefined && newRepo === undefined) throw new DevhqError("Say what to change: --name <new name>, --repo <folder>, or both.", "USAGE");
  const edit = await editProject({ name: args.project as string, newName, newRepo }, ctx.now());
  const relabelled = edit.name === edit.was ? 0 : await relabelProject(ctx.backends, edit.was, edit.name);
  if (edit.changed) regenerateAndReload();
  // That it changed, not to what, as settings_update logs.
  logInfo("core", "project_edited", { renamed: edit.name !== edit.was, moved: edit.repo !== edit.wasRepo, yamlUpdated: edit.yamlUpdated, relabelled });
  return { ...edit, relabelled };
}

async function deviceList(): Promise<VerbResult> {
  return { devices: listDevices(), requirePairing: loadUserConfig().require_pairing };
}

async function deviceRevoke(args: Args, ctx: VerbContext): Promise<VerbResult> {
  return { ...revokeDevice(args.id as number, ctx.now()) };
}

// ── The call an undo holds ─────────────────────────────────────────────────

/** A call as one write (Verb.change), its arguments read now, as any projection's are; null for a verb whose work isn't one, or no verb devhq has. */
export function writerOf(call: VerbCall): ((ctx: VerbContext) => Written) | null {
  const verb = VERBS.find((v) => v.name === call.verb);
  if (!verb?.change) return null;
  const args = readArgs(verb, call.args, (a) => `${call.verb} needs ${labelOf(a)}.`);
  return (ctx) => verb.change!(args, ctx);
}

/** A call as he would type it: `devhq stop devhq-42 --run 7`. */
export function commandOf(call: VerbCall): string {
  const verb = VERBS.find((v) => v.name === call.verb);
  if (!verb?.cli) return `${call.verb} ${JSON.stringify(call.args)}`;
  const quoted = (v: unknown) => (/^[\w./:@%+=,-]+$/.test(String(v)) ? String(v) : `'${String(v).replace(/'/g, "'\\''")}'`);
  const words = verb.args.flatMap((a) => {
    const v = call.args[a.name];
    if (v === undefined || v === false) return [];
    if (a.positional) return Array.isArray(v) ? v.map(quoted) : [quoted(v)];
    return v === true ? [`--${a.name}`] : [`--${a.name}`, quoted(v)];
  });
  return ["devhq", ...verb.cli, ...words].join(" ");
}

// ── The table ───────────────────────────────────────────────────────────────

const target: ArgSpec = { name: "target", kind: "string", positional: true, required: true, label: "<ticket|run|terminal>" };

const branchArg: ArgSpec = { name: "branch", kind: "string", positional: true, required: true, label: "<branch>" };
const eventArg: ArgSpec = { name: "event", kind: "number", positional: true, required: true, label: "<event>" };
const projectFlag: ArgSpec = { name: "project", kind: "string", label: "--project <name>" };
const ticketArg: ArgSpec = { name: "ticket", kind: "string", positional: true, required: true, label: "<ticket>" };
const wasFlag: ArgSpec = { name: "was", kind: "string", label: '--was "<what you saw>"' };
const onFlag: ArgSpec = { name: "on", kind: "string", required: true, label: "--on <ticket>" };
const viewArg: ArgSpec = { name: "view", kind: "string", positional: true, required: true, label: "<view>" };

export const VERBS: readonly Verb[] = [
  {
    name: "home",
    summary: "What is waiting on you, and what every agent is doing",
    args: [{ name: "range", kind: "string", oneOf: LOG_RANGES.map((r) => r.range), label: "--range <today|since-yesterday|this-week>" }],
    cli: [],
    http: { method: "GET", path: "/api/home" },
    handler: home,
  },
  {
    name: "agent.open",
    summary: "Where an agent's chat is: its Remote Control link, or its place in Herdr",
    args: [target],
    cli: ["open"],
    http: { method: "GET", path: "/api/runs/:target/chat" },
    handler: open,
  },
  {
    name: "review.open",
    summary:
      "Take a pull request's reviews off the list and say where to read them: the agent's chat when it has a link, else the pull request (--to review: the pull request; --to terminal: Peek's pane on the agent's terminal). --project says whose PR it is when the ticket has that number in two repos",
    args: [
      { name: "ticket", kind: "string", positional: true, required: true, label: "<ticket>" },
      { name: "pr", kind: "number", positional: true, required: true, label: "<pr>" },
      { name: "to", kind: "string", oneOf: ["chat", "terminal", "review"], label: "--to <chat|terminal|review>" },
      projectFlag,
    ],
    cli: ["review", "open"],
    http: { method: "POST", path: "/api/tickets/:ticket/reviews/:pr/open" },
    handler: reviewOpen,
  },
  {
    name: "agent.peek",
    summary: "Read an agent's screen, without touching it",
    args: [target, { name: "lines", kind: "number", label: "--lines <n>" }],
    cli: ["peek"],
    http: { method: "GET", path: "/api/runs/:target/screen" },
    handler: peek,
  },
  {
    name: "agent.adopt",
    summary: "Make a session you started by hand a run on a ticket: an open one, or a new one with --title and --project, In progress",
    args: [
      { name: "terminal", kind: "string", positional: true, required: true, label: "<terminal>" },
      { name: "ticket", kind: "string", positional: true, label: "[<ticket>]" },
      { name: "title", kind: "string", label: "--title <title>" },
      { name: "project", kind: "string", label: "--project <project>" },
      { name: "harness", kind: "string", oneOf: HARNESSES, label: "--harness <claude|codex|pi|agy>" },
    ],
    cli: ["adopt"],
    http: { method: "POST", path: "/api/runs/adopt" },
    handler: adopt,
  },
  {
    name: "agent.project",
    summary: "Map a chat you started by hand, on no ticket, to a project, so the Deck, Fleet and Canvas show it there (its Herdr terminal's devhq.project label); --clear takes it off its project",
    args: [
      { name: "terminal", kind: "string", positional: true, required: true, label: "<terminal>" },
      { name: "project", kind: "string", positional: true, label: "[<project>]" },
      { name: "clear", kind: "boolean" },
    ],
    cli: ["map"],
    http: { method: "POST", path: "/api/sessions/:terminal/project" },
    handler: mapProject,
  },
  {
    name: "agent.start",
    summary:
      "Start an agent on a ticket, in its workspace (made if it has none), with its chat ready: claude unless --harness says, its permission prompts on unless --trust auto, told to follow its workspace instructions unless --no-kickoff. --next starts the first ready ticket; --ready starts the one named only while it is ready still (what Fleet's Launch offered); --take stops the agent already on it first",
    args: [
      { name: "ticket", kind: "string", positional: true, label: "[<ticket>]" },
      { name: "harness", kind: "string", oneOf: HARNESSES, label: "--harness <claude|codex|pi|agy>" },
      { name: "on", kind: "string", label: "--on <machine>" },
      { name: "trust", kind: "string", oneOf: TRUSTS, label: "--trust <ask|auto>" },
      { name: "no-kickoff", kind: "boolean" },
      { name: "model", kind: "string", label: "--model <model>" },
      { name: "effort", kind: "string", label: "--effort <effort>" },
      { name: "next", kind: "boolean" },
      { name: "project", kind: "string", label: "--project <name>" },
      { name: "take", kind: "boolean" },
      { name: "ready", kind: "boolean" },
      { name: "force-low-memory", kind: "boolean" },
    ],
    cli: ["start"],
    http: { method: "POST", path: "/api/runs" },
    handler: start,
  },
  {
    name: "agent.resume",
    summary:
      "Carry on a ticket's last conversation devhq knows, as a new run in the same workspace, told to carry on where it left off. --take stops the agent still on it first",
    args: [
      { name: "ticket", kind: "string", positional: true, required: true, label: "<ticket>" },
      { name: "trust", kind: "string", oneOf: TRUSTS, label: "--trust <ask|auto>" },
      { name: "model", kind: "string", label: "--model <model>" },
      { name: "effort", kind: "string", label: "--effort <effort>" },
      { name: "take", kind: "boolean" },
      { name: "force-low-memory", kind: "boolean" },
    ],
    cli: ["resume"],
    http: { method: "POST", path: "/api/runs/:ticket/resume" },
    handler: resume,
  },
  {
    name: "agent.stop",
    summary:
      "Stop an agent: kill its terminal and everything running in it, and end its run. Stopping what isn't running changes nothing. --run names the run you mean: if another agent is on it now, it is refused. --no-run means a session no run holds (one started by hand): if a run holds it now, it is refused",
    args: [target, { name: "run", kind: "number", label: "--run <id>" }, { name: "no-run", kind: "boolean" }],
    cli: ["stop"],
    http: { method: "DELETE", path: "/api/runs/:target" },
    handler: stop,
  },
  {
    name: "run.forget",
    summary:
      "End a live run Herdr can never answer about (its machine gone for good) as lost, stopping nothing: its terminal may still be running. It asks for --yes, and says Herdr's hc kill line when it knows the terminal",
    args: [
      { name: "run", kind: "number", positional: true, required: true, label: "<run>" },
      { name: "yes", kind: "boolean" },
    ],
    cli: ["run", "forget"],
    http: null,
    handler: runForget,
  },
  {
    name: "ticket.ready",
    summary: "The tickets ready to start, oldest first: status refined, everything they depend on done or archived, and no agent on them",
    args: [{ name: "project", kind: "string", label: "--project <name>" }],
    cli: ["ticket", "ready"],
    http: { method: "GET", path: "/api/ready" },
    handler: ticketReady,
  },
  {
    name: "seen",
    summary: "Mark a ticket's finished run seen, taking it off the waiting list: its latest run, or the one --run names",
    args: [
      { name: "ticket", kind: "string", positional: true, required: true, label: "<ticket>" },
      { name: "run", kind: "number", label: "--run <id>" },
      { name: "card", kind: "string", label: "--card <key>" },
    ],
    cli: ["seen"],
    http: { method: "POST", path: "/api/tickets/:ticket/seen" },
    handler: seen,
  },
  {
    name: "seen.undo",
    summary: "Take back a seen mark",
    args: [{ name: "event", kind: "number", positional: true, required: true, label: "<event>" }],
    cli: ["seen", "undo"],
    http: { method: "DELETE", path: "/api/seen/:event" },
    ...writes(seenUndo),
  },
  {
    name: "ticket.file",
    summary:
      "For an agent: file something worth doing that isn't its ticket into his inbox, in its ticket's project, marked as filed by its run. Not for your own tickets: those are ticket new",
    args: [
      { name: "title", kind: "string", positional: true, required: true, label: '"<title>"' },
      { name: "reason", kind: "string", required: true, label: '--reason "<why it is worth doing>"' },
      { name: "description", kind: "string", label: '--description "<what>"' },
    ],
    cli: ["ticket", "file"],
    http: null,
    handler: ticketFile,
  },
  {
    name: "ticket.note",
    summary: "For an agent: add a note to its own ticket's technical details. It changes nothing else, its status least of all",
    args: [{ name: "text", kind: "string", positional: true, required: true, label: '"<note>"' }],
    cli: ["ticket", "note"],
    http: null,
    handler: ticketNote,
  },
  {
    name: "project.link-memory",
    summary:
      "Add a project's folders (its repo, its workspaces folder, any workspace elsewhere) to ~/.agents/memory/projects.json, so its agents share its memory. Shows the change, then writes it whole; --dry-run only shows it. devhq never writes there otherwise",
    args: [
      { name: "name", kind: "string", positional: true, required: true, label: "<project>" },
      { name: "dry-run", kind: "boolean" },
    ],
    cli: ["project", "link-memory"],
    http: null,
    handler: projectLinkMemory,
  },
  {
    name: "config.show",
    summary: "devhq's settings in ~/.devhq/config.yaml, as they are in effect",
    args: [],
    cli: ["config", "show"],
    http: { method: "GET", path: "/api/config" },
    handler: configShow,
  },
  {
    name: "config.set",
    summary:
      "Change settings in ~/.devhq/config.yaml: --org, --base_domain, --quiet_nudges, --min_free_memory_mb. Each is checked first, and one that is wrong changes nothing. require_pairing changes only in the file itself, on this machine",
    args: [
      { name: "org", kind: "string", label: "--org <slug prefix>" },
      { name: "base_domain", kind: "string", label: "--base_domain <domain>" },
      { name: "quiet_nudges", kind: "boolean", label: "--quiet_nudges <true|false>" },
      { name: "min_free_memory_mb", kind: "number", label: "--min_free_memory_mb <MB>" },
      { name: "require_pairing", kind: "boolean", label: "--require_pairing" },
    ],
    cli: ["config", "set"],
    http: { method: "POST", path: "/api/config" },
    handler: configSet,
  },
  {
    name: "project.list",
    summary: "The registered projects, with their repos and workspaces; --all adds the archived ones",
    args: [{ name: "all", kind: "boolean" }],
    cli: null,
    http: { method: "GET", path: "/api/projects/list" },
    handler: projectList,
  },
  {
    name: "project.add",
    summary: "Register a project: a git URL is cloned first (into --dir, else ~/projects/<name>), a path must be a git repo. Its name is --name, else its devhq.yaml's. devhq projects add is its command",
    args: [
      { name: "source", kind: "string", positional: true, required: true, label: "<url|path>" },
      { name: "dir", kind: "string", label: "--dir <folder>" },
      { name: "name", kind: "string", label: "--name <name>" },
    ],
    cli: null,
    http: { method: "POST", path: "/api/projects/add" },
    handler: projectAdd,
  },
  {
    name: "project.archive",
    summary: "Archive a project: hidden from the registry, its workspaces and tickets kept. devhq projects rm is its command",
    args: [{ name: "name", kind: "string", positional: true, required: true, label: "<project>" }],
    cli: null,
    http: { method: "POST", path: "/api/projects/:name/archive" },
    handler: projectArchive,
  },
  {
    name: "project.unarchive",
    summary: "Bring an archived project back, with its workspaces and tickets. devhq projects unarchive is its command",
    args: [{ name: "name", kind: "string", positional: true, required: true, label: "<project>" }],
    cli: null,
    http: { method: "POST", path: "/api/projects/:name/unarchive" },
    handler: projectUnarchive,
  },
  {
    name: "project.edit",
    summary:
      "Rename a project (--name), point it at its repo's new folder (--repo), or both. A rename moves its tickets, workspaces, runs, events and saved views onto the new name in one go, and its devhq.yaml's project.name too when that named the old one",
    args: [
      { name: "project", kind: "string", positional: true, required: true, label: "<project>" },
      { name: "name", kind: "string", label: "--name <new name>" },
      { name: "repo", kind: "string", label: "--repo <folder>" },
    ],
    cli: ["projects", "edit"],
    http: { method: "POST", path: "/api/projects/:project/edit" },
    handler: projectEdit,
  },
  {
    name: "project.rename",
    summary: "Rename a project, as devhq projects edit <project> --name <new name> does",
    args: [
      { name: "project", kind: "string", positional: true, required: true, label: "<project>" },
      { name: "name", kind: "string", positional: true, required: true, label: "<new-name>" },
    ],
    cli: ["projects", "rename"],
    http: null,
    handler: projectEdit,
  },
  {
    name: "device.list",
    summary: "The devices paired with devhq pair, and whether pairing is required. devhq pair --list is its command",
    args: [],
    cli: null,
    http: { method: "GET", path: "/api/devices" },
    handler: deviceList,
  },
  {
    name: "device.revoke",
    summary: "Revoke a paired device: it can read but no longer change anything. devhq pair --revoke is its command",
    args: [{ name: "id", kind: "number", positional: true, required: true, label: "<id>" }],
    cli: null,
    http: { method: "POST", path: "/api/devices/:id/revoke" },
    handler: deviceRevoke,
  },
  {
    name: "workspace.create",
    summary:
      "Create a workspace on a branch: a folder holding the project's worktree at <project>/, .devhq/, NOTES.md and shots/, its ports allocated and routed. --ticket links a ticket and --new-ticket makes one; --template applies one (default: the project's), --no-template none. All or nothing",
    args: [
      branchArg,
      projectFlag,
      { name: "ticket", kind: "string", label: "--ticket <slug>" },
      { name: "new-ticket", kind: "string", label: '--new-ticket "<title>"' },
      { name: "template", kind: "string", label: "--template <name>" },
      { name: "no-template", kind: "boolean" },
    ],
    cli: ["workspace", "create"],
    http: { method: "POST", path: "/api/workspaces/create" },
    handler: wsCreate,
  },
  {
    name: "workspace.list",
    summary: "Every workspace, by project: its services and which run, its ports, and its uncommitted changes",
    args: [projectFlag],
    cli: ["workspace", "list"],
    http: { method: "GET", path: "/api/workspaces" },
    handler: wsList,
  },
  {
    name: "workspace.status",
    summary: "Each workspace's state, by what needs you first (dirty, missing, behind base, merged, stale, active, idle), after fetching origin unless --no-fetch",
    args: [projectFlag, { name: "no-fetch", kind: "boolean" }],
    cli: ["workspace", "status"],
    http: { method: "GET", path: "/api/workspaces/status" },
    handler: wsStatus,
  },
  {
    name: "workspace.cleanup",
    summary:
      "Stop a workspace's services and remove it, then sync its project's other workspaces against base, skipping a finished one (none of its pull requests open, each repo's head in one that merged or in its base): a sync would end its merged line. One with uncommitted changes, commits no remote has, or a checkout git can't read is kept, saying what it would lose, unless --force; one a run is live in always is. Its record stays, so its history resolves. --merged names it by the workspace.ready of its merged line instead, as Tidy's Remove it does, and removes it only while Tidy shows that line and it is merged by what is true then: GitHub asked now, none of its pull requests open, and each repo's head in one that merged, which saves its commits no remote branch has (a squash merge whose branch was deleted); never forced. --mark-removed only records one whose folder is already gone, refusing one whose folder is there, as Tidy's Mark it removed does. --stale removes every merged one (--dry-run lists them; -y doesn't ask)",
    args: [
      { name: "branch", kind: "string", positional: true, label: "<branch>" },
      projectFlag,
      { name: "merged", kind: "number", label: "--merged <event>" },
      { name: "stale", kind: "boolean" },
      { name: "yes", kind: "boolean", alias: "y" },
      { name: "dry-run", kind: "boolean" },
      { name: "force", kind: "boolean" },
      { name: "mark-removed", kind: "boolean" },
    ],
    cli: ["workspace", "cleanup"],
    http: { method: "POST", path: "/api/workspaces/cleanup" },
    handler: wsCleanup,
  },
  {
    name: "workspace.convert",
    summary:
      "Make a lone worktree a folder workspace, holding its repo at <project>/ beside .devhq/, NOTES.md and shots/; --back makes a folder workspace of one repo a lone worktree again. It keeps its path, needs no live run and its services stopped, and puts everything back if it fails",
    args: [branchArg, { name: "back", kind: "boolean" }, projectFlag],
    cli: ["workspace", "convert"],
    http: { method: "POST", path: "/api/workspaces/convert" },
    handler: wsConvert,
  },
  {
    name: "workspace.add-repo",
    summary:
      "Add a worktree of another project's repo, on the workspace's branch, at <workspace>/<project>/, converting a lone worktree first. Its services run under svc as <project>/<service>, its addressable ones on ports of their own, routed by Caddy. --project names the workspace's own project when several have one on <branch>",
    args: [branchArg, { name: "adding", kind: "string", positional: true, required: true, label: "<project>" }, projectFlag],
    cli: ["workspace", "add-repo"],
    http: { method: "POST", path: "/api/workspaces/add-repo" },
    handler: wsAddRepo,
  },
  // ── fleet (S4 C) ──
  {
    name: "fleet",
    summary: "What is running where, and whether there is room for more: fuel, each machine's room (the spawn check's memory gate), its sessions and services, and what Launch could start",
    args: [],
    cli: ["fleet"],
    http: { method: "GET", path: "/api/fleet" },
    handler: fleetVerb,
  },
  // ── S4-B: his ticket edits, his saved views, and undo (ticket-verbs.ts, view-verbs.ts) ──
  // Each change writes an event holding its undo. An edit's --was is what its editor showed: one
  // the ticket no longer has is refused.
  {
    name: "ticket.new",
    summary:
      "Make a ticket in this folder's project, or --project's: --description, or --description-file (- reads stdin); --status, else the inbox. Its undo archives it",
    args: [
      { name: "title", kind: "string", positional: true, required: true, label: '"<title>"' },
      projectFlag,
      { name: "status", kind: "string", label: "--status <status>" },
      { name: "description", kind: "string", label: '--description "<text>"' },
      { name: "description-file", kind: "string", label: "--description-file <path|->" },
    ],
    cli: ["ticket", "new"],
    http: { method: "POST", path: "/api/projects/:project/tickets" },
    handler: ticketNew,
  },
  {
    name: "ticket.edit",
    summary:
      "Change one field: --field and --value (\"\" clears it), with --was, what you saw, so it is refused if it is something else now. With no --field, open the whole ticket in $EDITOR and make each change you save, refused if one changed since it opened",
    args: [
      ticketArg,
      { name: "field", kind: "string", oneOf: EDIT_FIELDS, label: `--field <${EDIT_FIELDS.join("|")}>` },
      { name: "value", kind: "string", label: '--value "<text>"' },
      wasFlag,
    ],
    cli: ["ticket", "edit"],
    http: { method: "POST", path: "/api/tickets/:ticket/edit" },
    handler: ticketEdit,
    change: ticketEditField,
  },
  {
    name: "ticket.status",
    summary:
      "Move a ticket to a status: inbox, refined, in_progress, blocked, in_review, done or archived. --was is the status you saw; out of archived, its archived reason goes, and --reason-was is the reason you saw",
    args: [
      ticketArg,
      { name: "status", kind: "string", positional: true, required: true, label: "<status>" },
      wasFlag,
      { name: "reason-was", kind: "string", label: '--reason-was "<the archived reason you saw>"' },
    ],
    cli: ["ticket", "status"],
    http: { method: "POST", path: "/api/tickets/:ticket/status" },
    ...writes(ticketStatus),
  },
  {
    name: "ticket.dep.add",
    summary: "Make a ticket depend on the --on ticket. One that would close a loop is refused",
    args: [ticketArg, onFlag],
    cli: ["ticket", "dep", "add"],
    http: { method: "POST", path: "/api/tickets/:ticket/deps" },
    ...writes(ticketDepAdd),
  },
  {
    name: "ticket.dep.rm",
    summary: "Stop a ticket depending on the --on ticket",
    args: [ticketArg, onFlag],
    cli: ["ticket", "dep", "rm"],
    http: { method: "DELETE", path: "/api/tickets/:ticket/deps/:on" },
    ...writes(ticketDepRm),
  },
  {
    name: "ticket.rank",
    summary:
      "Put a ticket just --before or just --after another, in the order a view sorted by rank shows, or --at a rank (how its undo puts it back). --was is its rank as you saw it (none for one never moved), --anchor-was the other ticket's",
    args: [
      ticketArg,
      { name: "before", kind: "string", label: "--before <ticket>" },
      { name: "after", kind: "string", label: "--after <ticket>" },
      { name: "at", kind: "string", label: "--at <rank|none>" },
      wasFlag,
      { name: "anchor-was", kind: "string", label: "--anchor-was <rank|none>" },
    ],
    cli: ["ticket", "rank"],
    http: { method: "POST", path: "/api/tickets/:ticket/rank" },
    ...writes(ticketRank),
  },
  {
    name: "ticket.archive",
    summary: "Put a ticket away, with --reason why: devhq deletes no ticket. --was is the status you saw. Its undo puts it back as it was",
    args: [ticketArg, { name: "reason", kind: "string", label: '--reason "<why>"' }, wasFlag],
    cli: ["ticket", "archive"],
    http: { method: "POST", path: "/api/tickets/:ticket/archive" },
    ...writes(ticketArchive),
  },
  {
    name: "view.list",
    summary: "The saved views of the Chart, in their order, each with its address and how many tickets it holds now",
    args: [],
    cli: ["view", "list"],
    http: { method: "GET", path: "/api/views" },
    handler: viewList,
  },
  {
    name: "view.save",
    summary:
      "Save a view of the Chart: --query is its address (the page's, or the part after ?). A new one goes last in the list; --view saves over that one, keeping its place. A name another view has is refused",
    args: [
      { name: "name", kind: "string", positional: true, required: true, label: '"<name>"' },
      { name: "query", kind: "string", label: '--query "<address>"' },
      { name: "view", kind: "string", label: "--view <view>" },
    ],
    cli: ["view", "save"],
    http: { method: "POST", path: "/api/views" },
    ...writes(viewSave),
  },
  {
    name: "view.rm",
    summary: "Remove a saved view, one devhq shipped too. Its undo brings it back as it was",
    args: [viewArg],
    cli: ["view", "rm"],
    http: { method: "DELETE", path: "/api/views/:view" },
    ...writes(viewRm),
  },
  {
    name: "view.move",
    summary: "Put a saved view at a place in the list: 1 is first",
    args: [viewArg, { name: "to", kind: "number", positional: true, required: true, label: "<place>" }],
    cli: ["view", "move"],
    http: { method: "POST", path: "/api/views/:view/position" },
    ...writes(viewMove),
  },
  {
    // view.rm's undo, made only by undo: it reads the removed view from its event.
    name: "view.restore",
    summary: "Bring back the view an event removed",
    args: [eventArg],
    cli: null,
    http: null,
    ...writes(viewRestore),
  },
  {
    name: "undo",
    summary: "Take back what an event did, once: the call it holds, as you. A change made on it since is refused, not overwritten",
    args: [eventArg],
    cli: ["undo"],
    http: { method: "POST", path: "/api/events/:event/undo" },
    handler: (args, ctx) => undoEvent(args, ctx, { writerOf }),
  },
  ...TASK_VERBS,
];

export function verbNamed(name: string): Verb {
  const verb = VERBS.find((v) => v.name === name);
  if (!verb) throw new DevhqError(`There is no verb "${name}".`, "UNKNOWN_VERB");
  return verb;
}
