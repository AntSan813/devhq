/**
 * The edge where the pages' facts are read: one call gathers everything the
 * Deck, Peek and "open the chat" need into a plain Facts object, so that
 * sessions.ts, needs.ts, logbook.ts and state-words.ts stay pure (design §4:
 * they "read nothing themselves").
 *
 * Nothing here decides anything. A source that can't answer says so: a
 * machine that can't be read is out of reach, never "no agents" (ui-spec
 * 1.4), and a usage store that couldn't be read is unknown, never absent.
 *
 * It writes one thing: that a run it sees has left done (`run.left_done`),
 * so a Finished card a page showed gone can't come back from the old finish
 * once the run's terminal is gone or out of reach (W13).
 */
import { readFileSync } from "fs";
import { hostname } from "os";
import { HARNESS } from "./agents/harness";
import { hcTerminal } from "./agents/terminal-hc";
import { tmuxTerminal } from "./agents/terminal-tmux";
import { matchRun, type Machine, type MachineInfo, type Terminal, type TerminalFacts, type TerminalStatus } from "./agents/terminal";
import { getDb } from "./db";
import { appendEvent, eventsOfTicket, eventsSince, latestEventOfEachWorkspace, type EventRow } from "./ledger/events";
import { finishesLeft, standingFinish, type FinishedStill } from "./needs";
import { runRef, runsLiveOrEndedSince, type Run, type TerminalBackend } from "./ledger/runs";
import { logWarn, toErrorPayload } from "./logger";
import { getReviews, getStoredPRs } from "./pr-sync";
import { listTickets, type TicketStatus } from "./tickets";
import { openTranscriptCache, type TranscriptCache } from "./transcripts/cache";
import type { ChatRecord } from "./transcripts/reader";
import { lookbackStart } from "./logbook";
import { sessionsOf, type Session } from "./sessions";
import { fuelHarnesses, readFuel, type FuelReading } from "./fuel";
import { folderFacts } from "./workspace-missing";
import { READY_KINDS } from "./merged";
import { liveProjects, madeEvents } from "./registry";
import { listWorkspaces } from "./workspaces";

export type Reach = "reachable" | "out-of-reach";

/** Whether one backend could be read on one machine. */
export interface SourceFacts {
  backend: TerminalBackend;
  /** null = home. */
  machine: Machine;
  reach: Reach;
  /** Why it is out of reach, as the backend said it. */
  why: string | null;
}

/** A terminal a backend listed, with the line a person runs to attach to it. */
export interface ListedTerminal {
  backend: TerminalBackend;
  facts: TerminalFacts;
  attach: string[];
}

/**
 * A source that couldn't answer this time, beyond the terminal backends in
 * `sources`, and why: a page says so rather than show its absence as
 * nothing (ui-spec 1.4).
 */
export interface Unanswered {
  /** machines: which other machines hc has. transcripts: the chats' evidence (chat links, quiet). */
  source: "machines" | "transcripts";
  why: string;
}

export interface TicketFact {
  id: number;
  slug: string;
  project: string;
  title: string;
  status: TicketStatus;
  blocked_reason: string | null;
  /** "you", or the agent that filed it (ticket-filing.ts). */
  filed_by: string;
  filed_reason: string | null;
  /** Where he dragged it (tickets.rank); null for one never moved. */
  rank: number | null;
  updated_at: number;
}

/** A registered project that isn't archived, and its main checkout. */
export interface ProjectFact {
  name: string;
  repo: string;
}

/** A live workspace (not removed). */
export interface WorkspaceFact {
  uid: string;
  dir: string;
  /** null = home. */
  machine: Machine;
  project: string;
  branch: string;
  ticket_id: number | null;
  created_at: string;
  /** The id of the event that made it (registry.ts madeEvents): one made again in a removed one's folder keeps its uid, and is another. 0 when none says. */
  made: number;
  /** Whether its folder is there; null on another machine, where it can't be looked at from here. */
  present: boolean | null;
  /** Its newest event of merged.ts READY_KINDS, by id, whatever its time: whether Tidy shows its merged line (merged.ts lineShows). */
  readiness: EventRow | null;
}

/** A review on an open pull request that hasn't been acknowledged. */
export interface ReviewFact {
  id: number;
  ticket_id: number;
  /** Its pull request: a project's number, since two repos of one ticket may each have a #7. */
  pr: { project: string; number: number; url: string; title: string };
  author: string;
  state: string;
  body: string;
  submitted_at: number;
}

export interface Facts {
  now: number;
  /** The home machine's name. */
  home: string;
  /** When home last started, epoch ms; null where the kernel doesn't say. A run on home begun before it was lost to the restart. */
  homeBootedAt: number | null;
  sources: SourceFacts[];
  terminals: ListedTerminal[];
  /** Live runs, and those that ended since `since`. */
  runs: Run[];
  /** Events since `since`, in the order they happened. */
  events: EventRow[];
  /** Earliest moment `runs` and `events` cover. */
  since: number;
  tickets: TicketFact[];
  /** His live projects, by name: what a session's folder is matched against (sessions.ts projectAt). */
  projects: ProjectFact[];
  workspaces: WorkspaceFact[];
  /** The chats of the sessions' folders and sessions; empty when transcripts weren't read. */
  chats: ChatRecord[];
  reviews: ReviewFact[];
  /** Each harness that keeps a usage store, as its store was last read (fuel.ts). */
  fuel: FuelReading[];
  unanswered: Unanswered[];
  /** Each Finished card's newest still, by run (null with none): only the Deck's read gathers them (verbs.ts homeFacts, finished-stills.ts). */
  finishedStills?: Readonly<Record<number, FinishedStill | null>>;
}

export interface TerminalBackends {
  hc: Terminal;
  tmux: Terminal;
}

export const defaultBackends = (): TerminalBackends => ({ hc: hcTerminal(), tmux: tmuxTerminal() });

export interface ReadFactsOptions {
  terminals?: TerminalBackends;
  /** The transcript cache to refresh and read; null reads no transcripts. Default: ~/.devhq/cache/transcripts.db. */
  transcripts?: () => TranscriptCache | null;
  /** The harnesses' usage stores (default: read now, readFuel); a page's server hands its last reading. */
  fuel?: () => Promise<FuelReading[]>;
  now?: number;
  home?: string;
  /** Default: the kernel's boot time (bootTime). */
  homeBootedAt?: number | null;
}

/** When this machine last started, from /proc/stat's btime (epoch seconds), in ms; null without one (not Linux). */
export function bootTime(statFile = "/proc/stat"): number | null {
  try {
    const m = /^btime\s+(\d+)\s*$/m.exec(readFileSync(statFile, "utf8"));
    return m ? Number(m[1]) * 1000 : null;
  } catch {
    return null;
  }
}

export async function readFacts(o: ReadFactsOptions = {}): Promise<Facts> {
  const now = o.now ?? Date.now();
  const since = lookbackStart(now);
  const backends = o.terminals ?? defaultBackends();
  const runs = runsLiveOrEndedSince(since);
  const { sources, terminals, machinesUnknown } = await readTerminals(backends, runs);
  const listed = listWorkspaces();
  const present = new Map(folderFacts(listed).map((f) => [f.uid, f.present]));
  const made = madeEvents();
  const readiness = latestEventOfEachWorkspace(READY_KINDS);
  const workspaces = listed.map(({ uid, dir, machine, project, branch, ticket_id, created_at }) => ({
    uid,
    dir,
    machine,
    project,
    branch,
    ticket_id,
    created_at,
    made: made.get(dir) ?? 0,
    present: present.get(uid) ?? null,
    readiness: readiness.get(uid) ?? null,
  }));
  const fuel = await attempt("fuel", o.fuel ?? (() => readFuel()));

  const read: Facts = {
    now,
    home: o.home ?? hostname(),
    homeBootedAt: o.homeBootedAt !== undefined ? o.homeBootedAt : bootTime(),
    sources,
    terminals,
    runs,
    events: eventsSince(since),
    since,
    tickets: listTickets().map(({ id, slug, project, title, status, blocked_reason, filed_by, filed_reason, rank, updated_at }) => ({
      id, slug, project, title, status, blocked_reason, filed_by, filed_reason, rank, updated_at,
    })),
    projects: liveProjects(),
    workspaces,
    chats: [],
    reviews: openReviews(),
    // Stores that couldn't be read at all are each unknown, never absent: they exist.
    fuel: fuel ?? fuelHarnesses().map((harness) => ({ harness, reading: null })),
    unanswered: machinesUnknown === null ? [] : [{ source: "machines", why: machinesUnknown }],
  };
  // The chats are the live sessions' evidence, so the sessions say which to read.
  const sessions = sessionsOf(read);
  const chats = await readChats(o.transcripts ?? openTranscriptCache, sessions);
  return {
    ...read,
    events: [...read.events, ...recordLeftDone(finishesLeft(read, sessions), now)],
    chats: chats.found,
    unanswered: [...read.unanswered, ...(chats.unread === null ? [] : [{ source: "transcripts" as const, why: chats.unread }])],
  };
}

/**
 * Records that each run left done, once: a second read, or another devhq
 * at the same moment, finds the finish already cleared and writes nothing.
 * A write that fails costs only the record: this read's cards stand anyway.
 */
function recordLeftDone(left: readonly { run: Run; status: TerminalStatus }[], at: number): EventRow[] {
  return left.flatMap(({ run, status }) => {
    try {
      return getDb()
        .transaction((): EventRow[] =>
          standingFinish(eventsOfTicket(run.ticket_id), run.id)
            ? [
                appendEvent({
                  kind: "run.left_done",
                  actor: "daemon",
                  project: run.project,
                  ticket_id: run.ticket_id,
                  workspace_uid: run.workspace_uid,
                  run_id: run.id,
                  data: { status },
                  at,
                }),
              ]
            : [],
        )
        .immediate();
    } catch (err) {
      logWarn("core", "left_done_unrecorded", { run: run.id, ...toErrorPayload(err) });
      return [];
    }
  });
}

// ── Terminals ───────────────────────────────────────────────────────────────

const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * hc's live terminals on home and every connected machine in one listing,
 * then one `get` for each live run missing from it, which tells a terminal
 * that finished from one that is gone; tmux on home only when a live run
 * uses it. hc's machine list is the word on a machine it names: one it
 * reports down is out of reach, and keeps none of its terminals.
 */
async function readTerminals(backends: TerminalBackends, runs: readonly Run[]) {
  const sources: SourceFacts[] = [];
  const terminals: ListedTerminal[] = [];
  const listed = (backend: TerminalBackend, facts: TerminalFacts): ListedTerminal => ({ backend, facts, attach: backends[backend].attachArgv(facts.ref) });

  const { machines, failed } = await askMachines(backends.hc);
  const down = new Set(machines.filter((m) => m.state !== "connected").map((m) => m.name));
  for (const m of machines.filter((m) => down.has(m.name))) {
    sources.push({ backend: "hc", machine: m.name, reach: "out-of-reach", why: `Herdr reports it ${m.state.replace("_", " ")}` });
  }
  const [hc, tmux] = await Promise.all([
    readHc(backends.hc, machines, down),
    runs.some((r) => r.ended_at === null && r.terminal_backend === "tmux") ? readTmux(backends.tmux) : null,
  ]);
  for (const [backend, read] of [["hc", hc], ["tmux", tmux]] as const) {
    if (!read) continue;
    sources.push(...read.sources);
    terminals.push(...read.found.map((facts) => listed(backend, facts)));
  }

  // A live run its machine's listing doesn't hold: one get says whether it finished or is gone.
  const reached = (machine: Machine) => sources.some((s) => s.backend === "hc" && s.machine === machine && s.reach === "reachable");
  const missing = runs.filter(
    (r) =>
      r.ended_at === null &&
      r.terminal_backend === "hc" &&
      runRef(r) !== null &&
      reached(r.machine) &&
      matchRun(hc.found, { id: r.launch_id, ref: runRef(r) }) === null,
  );
  await Promise.all(
    missing.map(async (r) => {
      const ref = runRef(r)!;
      try {
        const got = await backends.hc.get(ref);
        if (got && matchRun([got], { id: r.launch_id, ref })) terminals.push(listed("hc", got));
      } catch (err) {
        // No answer is not "gone": the machine is out of reach for this read.
        const at = sources.findIndex((s) => s.backend === "hc" && s.machine === r.machine);
        sources[at] = { backend: "hc", machine: r.machine, reach: "out-of-reach", why: reasonOf(err) };
      }
    }),
  );

  // Runs on a machine hc didn't name (or couldn't be asked about) can't be read either.
  const named = new Set(sources.map((s) => `${s.backend}\0${s.machine ?? ""}`));
  for (const run of runs) {
    if (run.ended_at !== null || named.has(`${run.terminal_backend}\0${run.machine ?? ""}`)) continue;
    named.add(`${run.terminal_backend}\0${run.machine ?? ""}`);
    sources.push({
      backend: run.terminal_backend,
      machine: run.machine,
      reach: "out-of-reach",
      why: failed ?? `${run.terminal_backend} doesn't know the machine ${run.machine}`,
    });
  }
  return { sources, terminals, machinesUnknown: failed };
}

interface Listing {
  sources: SourceFacts[];
  found: TerminalFacts[];
}

/**
 * hc's one listing, and how each machine it covers answered. A machine
 * whose terminals the listing holds answered, though hc's machine list
 * didn't name it (that list failed, or the machine connected since).
 */
async function readHc(hc: Terminal, machines: readonly MachineInfo[], down: ReadonlySet<string>): Promise<Listing> {
  const up = machines.filter((m) => !down.has(m.name)).map((m) => m.name);
  const source = (machine: Machine, why: string | null): SourceFacts => ({ backend: "hc", machine, reach: why === null ? "reachable" : "out-of-reach", why });
  try {
    const found = (await hc.list({ machine: "*" })).filter((t) => t.ref.machine === null || !down.has(t.ref.machine));
    const extra = [...new Set(found.flatMap((t) => (t.ref.machine !== null && !up.includes(t.ref.machine) ? [t.ref.machine] : [])))];
    return { found, sources: [null, ...up, ...extra].map((m) => source(m, null)) };
  } catch (err) {
    return { found: [], sources: [null, ...up].map((m) => source(m, reasonOf(err))) };
  }
}

async function readTmux(tmux: Terminal): Promise<Listing> {
  try {
    return { found: await tmux.list({ machine: null }), sources: [{ backend: "tmux", machine: null, reach: "reachable", why: null }] };
  } catch (err) {
    return { found: [], sources: [{ backend: "tmux", machine: null, reach: "out-of-reach", why: reasonOf(err) }] };
  }
}

/** The other machines hc's core knows, and how it reaches each, or why it couldn't say. */
async function askMachines(hc: Terminal): Promise<{ machines: MachineInfo[]; failed: string | null }> {
  if (!hc.machines) return { machines: [], failed: null };
  try {
    return { machines: await hc.machines(), failed: null };
  } catch (err) {
    return { machines: [], failed: `couldn't ask Herdr which machines are connected: ${reasonOf(err)}` };
  }
}

// ── Transcripts ─────────────────────────────────────────────────────────────

/**
 * The chats that may be the sessions': by session id where a run knows it,
 * and every chat filed under a session's folder, for the sessions on home,
 * where the transcripts are. The cache is read as it is, after refreshing
 * only those folders' transcripts: the full refresh is the daemon's, and a
 * cold cache is no transcript evidence yet, not a wait. Transcripts are
 * evidence: when they can't be read, from opening the cache on, the pages
 * lose chat links and quiet, nothing else, and `unread` says why.
 */
async function readChats(open: () => TranscriptCache | null, sessions: readonly Session[]): Promise<{ found: ChatRecord[]; unread: string | null }> {
  let cache: TranscriptCache | null;
  try {
    cache = open();
  } catch (err) {
    logWarn("core", "transcripts_unopened", toErrorPayload(err));
    return { found: [], unread: `couldn't open the transcript cache: ${reasonOf(err)}` };
  }
  if (cache === null) return { found: [], unread: null };
  const onHome = sessions.filter((s) => s.machine === null && HARNESS[s.harness].transcripts() !== null);
  const folders = [...new Set(onHome.map((s) => s.folder))];
  let unread: string | null = null;
  try {
    try {
      await cache.refreshFolders(folders);
    } catch (err) {
      // What the cache already holds is still evidence.
      logWarn("core", "transcripts_unrefreshed", toErrorPayload(err));
      unread = `couldn't refresh the transcripts: ${reasonOf(err)}`;
    }
    const found = [
      ...onHome.flatMap((s) => {
        const chat = s.run?.harness_session_id ? cache.chatBySession(s.harness, s.run.harness_session_id) : null;
        return chat ? [chat] : [];
      }),
      ...folders.flatMap((f) => cache.chatsForFolder(f)),
    ];
    const byKey = new Map(found.map((c) => [`${c.harness}\0${c.sessionId}`, c]));
    return { found: [...byKey.values()], unread };
  } catch (err) {
    logWarn("core", "transcripts_unread", toErrorPayload(err));
    return { found: [], unread: `couldn't read the transcripts: ${reasonOf(err)}` };
  } finally {
    cache.close();
  }
}

// ── The ledger ──────────────────────────────────────────────────────────────

/** Reviews not yet acknowledged on open pull requests linked to a ticket. A dismissed review asks nothing. */
function openReviews(): ReviewFact[] {
  return getStoredPRs()
    .filter((pr) => pr.state === "OPEN" && pr.ticket_id !== null)
    .flatMap((pr) =>
      getReviews(pr.id)
        .filter((r) => r.acknowledged_at === null && r.state !== "DISMISSED")
        .map((r) => ({
          id: r.id,
          ticket_id: pr.ticket_id!,
          pr: { project: pr.project, number: pr.number, url: pr.url, title: pr.title },
          author: r.author,
          state: r.state,
          body: r.body,
          submitted_at: r.submitted_at,
        })),
    );
}

async function attempt<T>(source: string, read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (err) {
    logWarn("core", "fact_source_unread", { source, ...toErrorPayload(err) });
    return null;
  }
}
