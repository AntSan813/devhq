/**
 * What a sighting of a run's terminal writes to the ledger: the watcher's
 * reading of what hc reports (daemon/supervisor.ts), and the launcher's,
 * when a start finds the ticket's last run's terminal ended or gone
 * (agents/launch.ts). Both go through `record`, so a run ends once, for
 * the same reason, whoever saw it end.
 */
import { getDb } from "../db";
import type { BlockedKind, TerminalFacts, TerminalStatus } from "../agents/terminal";
import { appendEvent, latestEvent, type EventRow, type NewEvent } from "./events";
import { endRun, getRun, type EndReason, type Run } from "./runs";

// ── Pure: what a sighting adds ──────────────────────────────────────────────

/** One thing seen about a tracked run's terminal. `seq` is hc's, for what came from the stream. */
export type Sighting =
  | {
      kind: "status";
      status: TerminalStatus;
      blockedKind: BlockedKind | null;
      message: string | null;
      /** null when the stream didn't say and hc couldn't be asked. */
      turn: number | null;
      at: number;
      seq: number | null;
    }
  | { kind: "exit"; exitCode: number | null; exitReason: string | null; exitSignal: number | null; at: number; seq: number | null }
  | { kind: "gone"; at: number };

/** What the ledger already says about a run, for one sighting of it. */
export interface RunPast {
  /** Its last word on blocked, when that was run.blocked. */
  blocked: { blockedKind: BlockedKind | null; message: string | null } | null;
  /** Whether it has a run.finished for the sighting's turn. */
  turnFinished: boolean;
}

export interface Outcome {
  events: NewEvent[];
  end: { reason: EndReason; at: number } | null;
}

/** What a terminal's facts say, read at `now`: hc's own times when it gives them. */
export function sightingOf(facts: TerminalFacts | null, now: number): Sighting {
  if (!facts) return { kind: "gone", at: now };
  if (facts.state === "finished") {
    const { exitCode, exitReason, exitSignal } = facts;
    return { kind: "exit", exitCode, exitReason, exitSignal, at: facts.finishedAt ?? now, seq: null };
  }
  const { status, blockedKind, message, turn } = facts;
  return { kind: "status", status, blockedKind, message, turn, at: facts.statusAt ?? now, seq: null };
}

/**
 * Why a run ended, from hc's word for why its program did. A kill is
 * `stopped` whoever ran it: devhq's own stop ends the run itself first, and
 * a person closing the pane stopped it too. A program that ended by itself
 * exited or failed by its code. Anything else hc reports (holder_lost,
 * server_stop, host_shutdown, stopped_by_restart) is the machine's doing:
 * lost. With no word at all (tmux), the code decides.
 */
export function endReasonOf(exitReason: string | null, exitCode: number | null): EndReason {
  switch (exitReason) {
    case "killed":
      return "stopped";
    case "exited":
    case null:
      return exitCode === 0 ? "exited" : "failed";
    case "signaled":
      return "failed";
    default:
      return "lost";
  }
}

/** The events a sighting of a live run adds to what the ledger says, and whether the run ends. */
export function decide(run: Run, s: Sighting, past: RunPast): Outcome {
  const seq = s.kind === "gone" || s.seq === null ? {} : { seq: s.seq };
  const event = (kind: NewEvent["kind"], data: Record<string, unknown>): NewEvent => ({
    kind,
    actor: "daemon",
    project: run.project,
    ticket_id: run.ticket_id,
    workspace_uid: run.workspace_uid,
    run_id: run.id,
    at: s.at,
    data: { ...data, ...seq },
  });

  if (s.kind === "gone") {
    return {
      events: [event("run.ended", { reason: "lost", exitCode: null, exitReason: null, exitSignal: null })],
      end: { reason: "lost", at: s.at },
    };
  }
  if (s.kind === "exit") {
    const reason = endReasonOf(s.exitReason, s.exitCode);
    return {
      events: [event("run.ended", { reason, exitCode: s.exitCode, exitReason: s.exitReason, exitSignal: s.exitSignal })],
      end: { reason, at: s.at },
    };
  }

  const events: NewEvent[] = [];
  if (s.status === "blocked") {
    const same = past.blocked?.blockedKind === s.blockedKind && past.blocked?.message === s.message;
    if (!same) events.push(event("run.blocked", { blockedKind: s.blockedKind, message: s.message }));
  } else if (past.blocked) {
    events.push(event("run.unblocked", { status: s.status }));
  }
  if (s.status === "done" && s.turn !== null && !past.turnFinished) {
    events.push(event("run.finished", { turn: s.turn, message: s.message }));
  }
  return { events, end: null };
}

// ── The ledger edge ─────────────────────────────────────────────────────────

/**
 * What the ledger says about `run`, for sighting `s`. A turn is finished
 * once whatever order its sightings come in: compared with only the last
 * turn recorded, a slow look at turn 1 landing after turn 2 would write
 * turn 1 again, and the next look turn 2 again.
 */
function pastOf(run: Run, s: Sighting): RunPast {
  const q = { ticket_id: run.ticket_id, run_id: run.id };
  const block = latestEvent({ ...q, kinds: ["run.blocked", "run.unblocked"] });
  const turn = s.kind === "status" ? s.turn : null;
  const data = (e: EventRow) => JSON.parse(e.data) as Record<string, unknown>;
  return {
    blocked:
      block?.kind === "run.blocked"
        ? { blockedKind: (data(block).blockedKind as BlockedKind | null) ?? null, message: (data(block).message as string | null) ?? null }
        : null,
    turnFinished: turn !== null && latestEvent({ ...q, kinds: ["run.finished"], data: { turn } }) !== null,
  };
}

/** Whether a run still names the terminal it named when `seen` was read: its machine, terminal id and launch id. */
export const sameTerminal = (run: Run, seen: Run) =>
  run.machine === seen.machine && run.terminal_id === seen.terminal_id && run.launch_id === seen.launch_id;

/**
 * Write what a sighting of a run adds, once. `seen` is the run's row as it
 * was when the sighting was looked up. One immediate transaction rereads
 * the run and its past, so a run ended meanwhile, or a second watcher that
 * got there first, means nothing more is written. So does a run whose
 * terminal changed since: a launch that recorded its terminal while an
 * empty lookup was under way is running, not lost, and what was seen at
 * its old terminal isn't about it.
 */
export function record(seen: Run, s: Sighting): EventRow[] {
  return getDb()
    .transaction(() => {
      const run = getRun(seen.id);
      if (!run || run.ended_at !== null || !sameTerminal(run, seen)) return [];
      const { events, end } = decide(run, s, pastOf(run, s));
      const fresh = events.filter((e) => {
        const seq = e.data?.seq;
        return typeof seq !== "number" || !latestEvent({ ticket_id: run.ticket_id, run_id: run.id, kinds: [e.kind], data: { seq } });
      });
      if (end) endRun(run.id, end.reason, end.at);
      return fresh.map(appendEvent);
    })
    .immediate();
}
