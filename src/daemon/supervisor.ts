/**
 * The supervisor (design §3, §4 `daemon/`, §5.4): it follows what hc reports
 * about the runs devhq tracks and writes down what happened to them while
 * the developer is away. It never sends anything to a session, and nothing the developer
 * types waits for it.
 *
 * It holds a cursor and no state. What it compares a sighting with is the
 * ledger itself (the run's last blocked or unblocked event, whether it
 * recorded the sighting's turn finished), read and written in one
 * transaction, so a restart loses nothing and a sighting seen twice is
 * written once. One watcher runs per data folder (lock.ts): two would race
 * each other's stale sightings.
 *
 * A tracked run is a live row in `runs` on this backend. Its terminal is
 * the one carrying its `devhq.run` label (its launch id), else the one at
 * its terminal_id (terminal.ts matchRun). For any other session it writes
 * nothing: a chat on no ticket keeps no history (decision #25). Every event
 * has actor `daemon` and names the run, its ticket, project and workspace:
 *
 *   run.blocked    { blockedKind, message, seq? }  hc reports it blocked; a new
 *                                                  question while blocked is a new event
 *   run.unblocked  { status, seq? }                 it no longer is
 *   run.finished   { turn, message, seq? }          done, once per turn (hc's turn
 *                                                  rises each time it leaves working;
 *                                                  the stream's turn events say which)
 *   run.ended      { reason, exitCode, exitReason, exitSignal, seq? }
 *                  and the run row ends for `reason` (ledger/sightings.ts endReasonOf)
 *
 * `seq` is hc's, when the event came from the stream; an event already in
 * the ledger for the same seq isn't written again.
 *
 * How it sees. One `events()` stream from the home core, which also carries
 * the machines connected to it (hc's schema: a snapshot holds "terminals
 * here and on connected machines"), so one cursor covers them all. hc can't
 * replay from a seq: on every snapshot (the stream opening, reopening, or
 * hc's replacement after a subscriber fell behind) it checks every tracked
 * run against the snapshot, and asks hc about the ones not in it, which
 * fills whatever gap there was. It also checks every run every 30 s whether
 * the stream is up or not: the stream drops hc's `lost` and `removed`
 * changes, a machine's line can come and go, and a check is two hc calls a
 * run. When the stream ends it reconnects with a backoff.
 *
 * Each run asked of hc is one unit of a queue the stream's events share, so
 * a stale lookup never lands after a newer event, and the stream waits for
 * one run's lookup at most. An abort (SIGTERM) stops a check between runs,
 * and stops waiting for the lookup under way.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { devhqDir } from "../core/paths";
import {
  findRun,
  matchRun,
  sameRef,
  type MachineInfo,
  type Terminal,
  type TerminalEvent,
  type TerminalFacts,
  type TerminalRef,
  type TerminalStatus,
} from "../core/agents/terminal";
import type { EventRow } from "../core/ledger/events";
import { getRun, isStarting, liveRuns, runRef, type Run } from "../core/ledger/runs";
import { record, sightingOf, type Sighting } from "../core/ledger/sightings";

export const POLL_MS = 30_000;
export const BACKOFF = { firstMs: 1_000, maxMs: 60_000 };

// ── Time, faked in tests ────────────────────────────────────────────────────

export interface Clock {
  now(): number;
  /** Resolves after `ms`, or at once when `signal` aborts. Never rejects. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise((resolve) => {
      if (signal.aborted) return resolve();
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
    }),
};

const refKey = (ref: TerminalRef) => `${ref.machine ?? ""}/${ref.id}`;

/** What the stream has said lately about one terminal: enough to tell which turn a done finished. */
export interface Streamed {
  status: TerminalStatus | null;
  message: string | null;
  at: number;
  /** hc's turn count, as the snapshot or the last turn event gave it; null until one has. */
  turn: number | null;
  /** Whether the count has risen since the status last became working. */
  rose: boolean;
}

/** What a snapshot says about a terminal, for the stream's events that follow it. */
export const streamedOf = (f: TerminalFacts, now: number): Streamed => ({
  status: f.status,
  message: f.message,
  at: f.statusAt ?? now,
  turn: f.turn,
  rose: false,
});

/**
 * Fold a status or turn event into what the stream said about its terminal,
 * and say which turn a done finished, once the events settle it. hc raises
 * the count each time the status leaves working and sends the status and
 * the new count as two events, in an order this doesn't rely on: a done
 * that left working waits for its turn event, and a turn event that came
 * first is there when the done arrives. A done that didn't leave working
 * (idle, then done) is the turn already counted. Asking hc instead, after
 * the done, would find a later turn's status once he had answered.
 */
export function followTurn(
  was: Streamed | undefined,
  e: Extract<TerminalEvent, { kind: "status" | "turn" }>,
): { now: Streamed; finished: number | null } {
  const before: Streamed = was ?? { status: null, message: null, at: 0, turn: null, rose: false };
  if (e.kind === "turn") {
    const now = { ...before, turn: e.turn, rose: true };
    return { now, finished: now.status === "done" ? e.turn : null };
  }
  const now = { ...before, status: e.status, message: e.message, at: e.at, rose: e.status === "working" ? false : before.rose };
  const waitingForTurn = before.status === "working" && !before.rose;
  return { now, finished: e.status === "done" && !waitingForTurn ? now.turn : null };
}

/** The run a stream event's terminal belongs to: where a check last found it, else its terminal_id. */
export function runAt(ref: TerminalRef, runs: readonly Run[], foundAt: ReadonlyMap<string, number>): Run | null {
  const found = foundAt.get(refKey(ref));
  if (found !== undefined) return runs.find((r) => r.id === found) ?? null;
  // A run found elsewhere by its label has moved: its old id may be another terminal's now.
  const located = new Set(foundAt.values());
  return (
    runs.find((r) => {
      const recorded = runRef(r);
      return !located.has(r.id) && recorded !== null && sameRef(recorded, ref);
    }) ?? null
  );
}

// ── The cursor ──────────────────────────────────────────────────────────────

/** The last seq seen on a core's stream, and when. */
export interface Cursor {
  seq: number;
  at: number;
}

/** Keyed by the machine whose core's stream it follows: "home" for this one, the only stream there is. */
export type Cursors = Record<string, Cursor>;

export const HOME_CURSOR = "home";

function cursorFile(): string {
  return join(devhqDir(), "cursors.json");
}

/** The cursors on file, or none when there is no file or it doesn't read. */
export function readCursors(file = cursorFile()): Cursors {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Cursors;
  } catch {
    return {};
  }
}

/** One stream's cursor, written with the others kept, through a temp file and a rename. */
function writeCursor(file: string, key: string, cursor: Cursor): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...readCursors(file), [key]: cursor }) + "\n");
  renameSync(tmp, file);
}

// ── The loops ───────────────────────────────────────────────────────────────

export interface SupervisorOptions {
  terminal: Terminal;
  clock?: Clock;
  pollMs?: number;
  backoff?: { firstMs: number; maxMs: number };
  /** Where the cursor is kept (default ~/.devhq/cursors.json). */
  cursorFile?: string;
  /** Each event it writes, as it writes it. */
  onWrite?(event: EventRow): void;
  /** A line about the stream: opened, ended, failed, reconnecting. */
  onNote?(line: string): void;
}

export interface ReconcileResult {
  wrote: EventRow[];
  /** Runs hc couldn't be asked about: nothing is written for them, since no answer is not "gone". */
  unchecked: { run: number; why: string }[];
}

/** Runs one callback at a time, in the order given: a stream event and one run's check never interleave. */
function serialize(): <T>(fn: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return (fn) => {
    const next = tail.then(fn, fn);
    tail = next.catch(() => {});
    return next;
  };
}

/** What a wait cut short by an abort rejects with. */
class Aborted extends Error {
  constructor() {
    super("the watcher is stopping");
  }
}

/**
 * `p`, or Aborted as soon as `signal` fires. The hc call under way is given
 * the same signal, which ends it and what it started, so the watcher's
 * process doesn't linger on it; this only makes the abort read as Aborted.
 */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Aborted());
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(new Aborted());
    signal.addEventListener("abort", stop, { once: true });
    p.then(
      (value) => {
        signal.removeEventListener("abort", stop);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", stop);
        reject(err);
      },
    );
  });
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

const lineProblem = (machine: string, line: MachineInfo["state"] | undefined) =>
  line === "connected" ? null : `${machine} is ${line ?? "not a machine Herdr knows"}`;

/** Each machine's line state, or why hc couldn't list them. */
type Lines = Map<string, MachineInfo["state"]> | string;

export function supervisor(o: SupervisorOptions) {
  const terminal = o.terminal;
  const clock = o.clock ?? realClock;
  const pollMs = o.pollMs ?? POLL_MS;
  const backoff = o.backoff ?? BACKOFF;
  const file = o.cursorFile ?? cursorFile();
  const note = (line: string) => o.onNote?.(line);
  const serial = serialize();
  // Where each tracked run's terminal was last found, by address: an address
  // book for the stream's events, which carry no labels. Each check of a run
  // moves its entry.
  const foundAt = new Map<string, number>();
  // hc: after a snapshot, ignore events whose seq is not above it.
  let floor = -1;
  // Each terminal's last status and turn on the stream since its snapshot, which pairs a done with its turn.
  let streamed = new Map<string, Streamed>();
  // Checks a snapshot left for after it (of the runs it lacks), so run() returns only once they have.
  const leftovers = new Set<Promise<void>>();

  const tracked = () => liveRuns().filter((r) => r.terminal_backend === terminal.id);
  const wrote = (events: EventRow[]) => {
    for (const e of events) o.onWrite?.(e);
    return events;
  };
  const saveCursor = (seq: number) => writeCursor(file, HOME_CURSOR, { seq, at: clock.now() });

  function locate(runId: number, ref: TerminalRef | null): void {
    for (const [key, id] of foundAt) if (id === runId) foundAt.delete(key);
    if (ref) foundAt.set(refKey(ref), runId);
  }
  /** An ended run is nobody's address any more. */
  function forgetEnded(live: readonly Run[]): void {
    const ids = new Set(live.map((r) => r.id));
    for (const [key, id] of foundAt) if (!ids.has(id)) foundAt.delete(key);
  }

  async function machineLines(signal: AbortSignal): Promise<Lines> {
    if (!terminal.machines) return new Map();
    try {
      return new Map((await untilAborted(terminal.machines(signal), signal)).map((m) => [m.name, m.state]));
    } catch (err) {
      if (err instanceof Aborted) throw err;
      return `Herdr couldn't list its machines: ${message(err)}`;
    }
  }

  /**
   * One run, asked of hc and written down, as one unit of the serial queue:
   * the stream waits for one run's lookup at most. Its row is read again
   * when its turn comes, since a stream event may have ended it meanwhile.
   */
  function check(runId: number, lines: Lines, signal: AbortSignal): Promise<{ wrote: EventRow[]; unchecked: string | null }> {
    const nothing = { wrote: [], unchecked: null };
    return serial(async () => {
      const run = getRun(runId);
      if (signal.aborted || !run || run.ended_at !== null) return nothing;
      // A machine hc can't reach answers nothing about its terminals, and nothing is not "gone".
      const offLine = run.machine === null ? null : typeof lines === "string" ? lines : lineProblem(run.machine, lines.get(run.machine));
      if (offLine) {
        locate(run.id, null);
        return { wrote: [], unchecked: offLine };
      }
      let facts: TerminalFacts | null;
      try {
        facts = await untilAborted(findRun(terminal, { id: run.launch_id, ref: runRef(run) }, signal), signal);
      } catch (err) {
        if (err instanceof Aborted) return nothing;
        locate(run.id, null);
        return { wrote: [], unchecked: message(err) };
      }
      // Being started: its launcher records the terminal once hc answers. Nothing to say yet.
      if (!facts && isStarting(run, clock.now())) return nothing;
      locate(run.id, facts?.ref ?? null);
      return { wrote: wrote(record(run, sightingOf(facts, clock.now()))), unchecked: null };
    });
  }

  /** `only` these runs, else every tracked run, against hc, one at a time, until `signal` aborts. */
  async function reconcile(signal: AbortSignal, only?: readonly Run[]): Promise<ReconcileResult> {
    const result: ReconcileResult = { wrote: [], unchecked: [] };
    const live = tracked();
    forgetEnded(live);
    const runs = only ?? live;
    let lines: Lines = new Map();
    try {
      if (runs.some((r) => r.machine !== null)) lines = await machineLines(signal);
    } catch {
      return result; // Aborted.
    }
    for (const run of runs) {
      if (signal.aborted) break;
      const checked = await check(run.id, lines, signal);
      result.wrote.push(...checked.wrote);
      if (checked.unchecked) result.unchecked.push({ run: run.id, why: checked.unchecked });
    }
    return result;
  }

  /**
   * A snapshot: what hc holds now, which replaces whatever this watcher
   * heard before. Every tracked run it has is checked against it at once,
   * with no call to hc. The ones it lacks (ended, on a machine that isn't
   * connected, or whose terminal hc no longer has) are asked of hc after it,
   * one at a time between the stream's next events, which fills whatever
   * gap there was.
   */
  function onSnapshot(e: Extract<TerminalEvent, { kind: "snapshot" }>, signal: AbortSignal): void {
    floor = e.seq;
    streamed = new Map(e.terminals.map((f) => [refKey(f.ref), streamedOf(f, clock.now())]));
    saveCursor(e.seq);
    const runs = tracked();
    forgetEnded(runs);
    const lacking: Run[] = [];
    for (const run of runs) {
      const facts = matchRun(e.terminals, { id: run.launch_id, ref: runRef(run) });
      if (!facts) {
        lacking.push(run);
        continue;
      }
      locate(run.id, facts.ref);
      wrote(record(run, sightingOf(facts, clock.now())));
    }
    if (lacking.length === 0) return;
    const later = reconcile(signal, lacking).then(
      () => {},
      (err) => note(`A check of the runs Herdr's snapshot lacks failed: ${message(err)}`),
    );
    leftovers.add(later);
    void later.then(() => leftovers.delete(later));
  }

  /** What a stream event says about a tracked run, if anything. */
  function sightingFrom(e: Extract<TerminalEvent, { ref: TerminalRef }>): Sighting | null {
    const key = refKey(e.ref);
    if (e.kind === "exit") {
      streamed.delete(key);
      return { kind: "exit", exitCode: e.exitCode, exitReason: e.exitReason, exitSignal: e.exitSignal, at: e.at, seq: e.seq };
    }
    const { now, finished } = followTurn(streamed.get(key), e);
    streamed.set(key, now);
    if (e.kind === "status") {
      const { status, blockedKind, message, at, seq } = e;
      return { kind: "status", status, blockedKind, message, turn: finished, at, seq };
    }
    // A turn event adds only the finish of a turn that ended done.
    return finished === null
      ? null
      : { kind: "status", status: "done", blockedKind: null, message: now.message, turn: finished, at: now.at, seq: e.seq };
  }

  async function onEvent(e: TerminalEvent, signal: AbortSignal): Promise<void> {
    if (e.kind === "heartbeat") return saveCursor(e.seq);
    if (e.kind === "snapshot") return onSnapshot(e, signal);
    if (e.seq <= floor) return;
    floor = e.seq;
    const run = runAt(e.ref, tracked(), foundAt);
    const sighting = run ? sightingFrom(e) : null;
    if (run && sighting) wrote(record(run, sighting));
    saveCursor(e.seq);
  }

  async function follow(signal: AbortSignal): Promise<void> {
    if (!terminal.events) return;
    // Y9: the notes say Herdr, the app he knows, never its command's name.
    const streamName = terminal.id === "hc" ? "Herdr's events stream" : `the ${terminal.id} events stream`;
    const capital = (s: string) => `${s[0].toUpperCase()}${s.slice(1)}`;
    const was = readCursors(file)[HOME_CURSOR];
    let failures = 0;
    while (!signal.aborted) {
      let opened = false;
      try {
        for await (const e of terminal.events({}, signal)) {
          if (e.kind === "snapshot") {
            if (opened) note(`Herdr sent a fresh snapshot at seq ${e.seq}: this watcher fell behind, so it checks every run again.`);
            else if (failures > 0) note(`Back on ${streamName} at seq ${e.seq}.`);
            else if (floor === -1) {
              const gap = was ? `; it last saw seq ${was.seq} at ${new Date(was.at).toISOString()}, and checks every run for what came between` : "";
              note(`Following ${streamName} from seq ${e.seq}${gap}.`);
            }
            opened = true;
            failures = 0;
          }
          await serial(() => onEvent(e, signal));
        }
        if (!signal.aborted) note(`${capital(streamName)} ended.`);
      } catch (err) {
        // Once per outage: a stream that won't open is retried quietly until it does.
        if (!signal.aborted && failures === 0) note(`${capital(streamName)} failed: ${message(err)}`);
      }
      if (signal.aborted) return;
      const wait = Math.min(backoff.maxMs, backoff.firstMs * 2 ** failures);
      if (failures === 0) note(`Reconnecting with a backoff from ${wait / 1000} s; checking every run every ${pollMs / 1000} s meanwhile.`);
      failures++;
      await clock.sleep(wait, signal);
    }
  }

  async function poll(signal: AbortSignal): Promise<void> {
    // The last reason noted for each run that couldn't be checked, so a long outage is one line, not one every 30 s.
    const noted = new Map<number, string>();
    for (;;) {
      await clock.sleep(pollMs, signal);
      if (signal.aborted) return;
      try {
        const { unchecked } = await reconcile(signal);
        for (const u of unchecked) if (noted.get(u.run) !== u.why) note(`Couldn't check run #${u.run}: ${u.why}`);
        noted.clear();
        for (const u of unchecked) noted.set(u.run, u.why);
      } catch (err) {
        note(`A check of the live runs failed: ${message(err)}`);
      }
    }
  }

  return {
    /** One pass over every tracked run, asking hc: `devhq watch --once`. */
    reconcile: (signal: AbortSignal = new AbortController().signal) => reconcile(signal),
    /** Follow the stream and poll until `signal` aborts. */
    run: async (signal: AbortSignal) => {
      await Promise.all([follow(signal), poll(signal)]);
      // The same abort cuts these short.
      await Promise.all(leftovers);
    },
  };
}
