/**
 * Builders for Facts, for the pure modules that read them (sessions, needs,
 * state words, logbook, chat). Each fills what a test doesn't say with a
 * plain default: a live hc terminal on home with no report, a live claude
 * run, an open ticket in project "app".
 *
 * NOW is Tue 24 Nov 2026, 14:22 in this machine's time zone, like the
 * Deck's mockups.
 */
import type { TerminalFacts } from "../src/core/agents/terminal";
import type { Facts, ListedTerminal, ReviewFact, TicketFact, WorkspaceFact } from "../src/core/facts";
import { lookbackStart } from "../src/core/logbook";
import type { EventRow } from "../src/core/ledger/events";
import type { Run } from "../src/core/ledger/runs";
import type { ChatRecord } from "../src/core/transcripts/reader";
import { MINUTE_MS } from "../src/core/when";

export const NOW = new Date(2026, 10, 24, 14, 22).getTime();
export const minutesAgo = (m: number): number => NOW - m * MINUTE_MS;
export const hoursAgo = (h: number): number => NOW - h * 60 * MINUTE_MS;

export function terminal(over: Partial<TerminalFacts> & { id: string; machine?: string | null }): TerminalFacts {
  const { id, machine = null, ...rest } = over;
  return {
    ref: { machine, id },
    state: "live",
    status: "unknown",
    blockedKind: null,
    message: null,
    statusAt: null,
    app: null,
    turn: 0,
    pid: 4000,
    foregroundPid: 4001,
    foreground: null,
    // Before a run's default start and a chat's: a session's transcript begins after it does.
    startedAt: hoursAgo(2),
    cwd: "/",
    labels: {},
    exitCode: null,
    exitReason: null,
    exitSignal: null,
    finishedAt: null,
    ...rest,
  };
}

/** A claude-code terminal, as hc reports one. */
export const claudeTerminal = (over: Partial<TerminalFacts> & { id: string; machine?: string | null }): TerminalFacts =>
  terminal({ app: "claude-code", ...over });

export function listed(facts: TerminalFacts, backend: ListedTerminal["backend"] = "hc"): ListedTerminal {
  const address = facts.ref.machine ? `${facts.ref.machine}/${facts.ref.id}` : facts.ref.id;
  return { backend, facts, attach: backend === "hc" ? ["hc", "attach", address] : ["tmux", "attach", "-t", address] };
}

let nextRun = 1;
export function run(over: Partial<Run> & { ticket_id: number }): Run {
  const id = over.id ?? nextRun++;
  return {
    id,
    workspace_uid: null,
    project: "app",
    folder: "/ws/app/a",
    harness: "claude",
    machine: null,
    terminal_backend: "hc",
    terminal_id: null,
    launch_id: null,
    harness_session_id: null,
    trust: "ask",
    started_by: "you",
    started_at: hoursAgo(1),
    ended_at: null,
    end_reason: null,
    ...over,
  };
}

export function ticket(over: Partial<TicketFact> & { id: number }): TicketFact {
  return {
    slug: `acme-${over.id}`,
    project: "app",
    title: `Ticket ${over.id}`,
    status: "in_progress",
    blocked_reason: null,
    filed_by: "you",
    filed_reason: null,
    rank: null,
    updated_at: hoursAgo(2),
    ...over,
  };
}

let nextEvent = 1;
export function event(over: Partial<Omit<EventRow, "data">> & { kind: string; data?: Record<string, unknown> | string }): EventRow {
  const { data = {}, ...rest } = over;
  return {
    id: nextEvent++,
    at: minutesAgo(30),
    actor: "daemon",
    actor_ref: null,
    project: "app",
    ticket_id: null,
    workspace_uid: null,
    run_id: null,
    undo: null,
    ...rest,
    data: typeof data === "string" ? data : JSON.stringify(data),
  };
}

/** The poller's workspace.ready for the workspace fixture at `dir` (pr-sync.ts recordReadiness): Tidy's merged line, as that workspace's `readiness`. */
export const ready = (dir: string, branch = "b", over: Partial<Omit<EventRow, "data">> = {}): EventRow =>
  event({ kind: "workspace.ready", actor: "daemon", workspace_uid: `uid-${dir}`, data: { branch, dir, prs: [7] }, ...over });

// The supervisor's events (task E), in exactly the shapes it writes, actor daemon. One from a
// check of hc rather than its stream carries no seq.
type Ids = { run_id: number; ticket_id?: number | null; at?: number; seq?: number };
const daemon = (kind: string, ids: Ids, data: Record<string, unknown>): EventRow => {
  const { seq, ...rest } = ids;
  return event({ kind, actor: "daemon", ...rest, data: seq === undefined ? data : { ...data, seq } });
};
export const runBlocked = (ids: Ids, d: { blockedKind: string | null; message: string | null }) => daemon("run.blocked", ids, d);
export const runUnblocked = (ids: Ids, d: { status: string }) => daemon("run.unblocked", ids, d);
export const runFinished = (ids: Ids, d: { turn: number; message: string | null } = { turn: 1, message: null }) => daemon("run.finished", ids, d);
export const runEnded = (
  ids: Ids,
  d: { reason: "stopped" | "exited" | "failed" | "lost"; exitCode: number | null; exitReason: string | null; exitSignal: number | null },
) => daemon("run.ended", ids, d);
type ServiceData = { service: string; dir: string; pid: number | null; port: number | null };
export const serviceDied = (ids: Ids, d: ServiceData) => daemon("service.died", ids, d);
export const serviceRestarted = (ids: Ids, d: ServiceData) => daemon("service.restarted", ids, d);

export function chat(over: Partial<ChatRecord> & { sessionId: string; folder: string }): ChatRecord {
  return {
    harness: "claude",
    file: `/home/me/.claude/projects/x/${over.sessionId}.jsonl`,
    title: null,
    startedAt: hoursAgo(1),
    lastActivityAt: minutesAgo(1),
    lastHumanAt: null,
    chatUrl: null,
    todo: null,
    prUrls: [],
    ...over,
  };
}

export const workspace = (over: Partial<WorkspaceFact> & { dir: string }): WorkspaceFact => ({
  uid: `uid-${over.dir}`,
  machine: null,
  project: "app",
  branch: "b",
  ticket_id: null,
  created_at: "2026-11-01T00:00:00.000Z",
  made: 0,
  present: true,
  readiness: null,
  ...over,
});

let nextReview = 1;
export function review(over: Partial<ReviewFact> & { ticket_id: number }): ReviewFact {
  return {
    id: nextReview++,
    pr: { project: "app", number: 212, url: "https://github.com/acme/app/pull/212", title: "PR" },
    author: "codex",
    state: "COMMENTED",
    body: "",
    submitted_at: hoursAgo(1),
    ...over,
  };
}

/** Facts with home reachable on hc and nothing else, plus `over`. */
export function facts(over: Partial<Facts> = {}): Facts {
  return {
    now: NOW,
    home: "devbox",
    homeBootedAt: null,
    sources: [{ backend: "hc", machine: null, reach: "reachable", why: null }],
    terminals: [],
    runs: [],
    events: [],
    since: lookbackStart(NOW),
    tickets: [],
    projects: [],
    workspaces: [],
    chats: [],
    reviews: [],
    fuel: [],
    unanswered: [],
    ...over,
  };
}
