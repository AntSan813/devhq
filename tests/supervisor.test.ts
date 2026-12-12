import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { getDb, resetDbPath, setDbPath } from "../src/core/db";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { createTicket } from "../src/core/tickets";
import { createRun, getRun, type Run } from "../src/core/ledger/runs";
import { eventsOfTicket, eventsSince, type EventRow } from "../src/core/ledger/events";
import { hcAddress, hcTerminal } from "../src/core/agents/terminal-hc";
import { RUN_LABEL, type Terminal, type TerminalEvent, type TerminalFacts, type TerminalRef, type TerminalStatus } from "../src/core/agents/terminal";
import { decide, endReasonOf, record, sightingOf, type RunPast, type Sighting } from "../src/core/ledger/sightings";
import {
  followTurn,
  POLL_MS,
  readCursors,
  runAt,
  supervisor,
  type Clock,
  type Streamed,
  type SupervisorOptions,
} from "../src/daemon/supervisor";
import { eventually, makeStandins, type Standins } from "./standins";
import { running } from "./terminal-contract";
import type { HcFixture, HcStatus } from "./standins/hc";

let dir: string;
const stops: (() => Promise<void>)[] = [];

beforeEach(() => {
  dir = tmpDir();
  setDbPath(join(dir, "devhq.db"));
  setUserConfigPath(join(dir, "config.yaml"));
});

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  resetDbPath();
  resetUserConfigPath();
  cleanupTmpDirs();
});

const BLOCKED: HcStatus = { state: "blocked", kind: "permission", app: "claude-code", msg: "approve Bash: touch probe.txt" };
const WORKING: HcStatus = { state: "working", app: "claude-code", msg: "Touching probe.txt" };
const DONE: HcStatus = { state: "done", app: "claude-code", msg: "Touched it." };

// ── A ledger, a stand-in hc, and runs on it ─────────────────────────────────

interface Tracked {
  run: Run;
  ref: TerminalRef;
  address: string;
}

interface Rig {
  standins: Standins;
  terminal: Terminal;
  cursorFile: string;
  /** A run devhq tracks: a ticket, its terminal on the stand-in, and the live row. */
  track(o?: { machine?: string; adopted?: boolean }): Promise<Tracked>;
  /** A session devhq doesn't track: a terminal with no run label and no run row. */
  untracked(): Promise<Tracked["address"]>;
  /** What the stream would open with now: the live terminals, at hc's current seq. */
  snapshot(): Promise<Extract<TerminalEvent, { kind: "snapshot" }>>;
}

function rig(fixture: HcFixture = {}): Rig {
  const standins = makeStandins({ hc: { machines: [{ name: "thinkpad", state: "connected" }], ...fixture } });
  const terminal = hcTerminal({ env: { ...process.env, ...standins.env } });
  let n = 0;
  return {
    standins,
    terminal,
    cursorFile: join(dir, "cursors.json"),
    async track(o = {}) {
      n++;
      const ticket = createTicket({ project: "app", title: `Ticket ${n}` });
      const launchId = `launch-${n}`;
      const machine = o.machine ?? null;
      const ref = await terminal.run({ machine, argv: ["claude"], cwd: dir, labels: o.adopted ? {} : { [RUN_LABEL]: launchId } });
      const run = createRun({
        ticket_id: ticket.id,
        project: "app",
        folder: dir,
        harness: "claude",
        machine,
        terminal_backend: "hc",
        terminal_id: ref.id,
        launch_id: o.adopted ? null : launchId,
        trust: "ask",
        started_by: "you",
      });
      return { run, ref, address: hcAddress(ref) };
    },
    async untracked() {
      return hcAddress(await terminal.run({ machine: null, argv: ["claude"], cwd: dir, labels: { where: "Projects / 3" } }));
    },
    async snapshot() {
      const live = (await terminal.list({})).filter((t) => t.state === "live");
      return { kind: "snapshot", seq: standins.hc().seq, terminals: live };
    },
  };
}

/** A run's events as kind and data, with hc's seq kept apart since its value is hc's to choose. */
function logOf(t: Tracked): { kind: string; data: Record<string, unknown>; seq?: number }[] {
  return eventsOfTicket(t.run.ticket_id).map((e) => {
    const { seq, ...data } = JSON.parse(e.data) as Record<string, unknown>;
    return seq === undefined ? { kind: e.kind, data } : { kind: e.kind, data, seq: seq as number };
  });
}
const kindsOf = (t: Tracked) => logOf(t).map((e) => e.kind);

async function until(check: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  if (!(await eventually(check, timeoutMs))) throw new Error(`timed out waiting for ${what}`);
}

/** A supervisor running in the background, stopped after the test. */
function start(r: Rig, o: Partial<SupervisorOptions> = {}) {
  const ac = new AbortController();
  const notes: string[] = [];
  const wrote: EventRow[] = [];
  const done = supervisor({
    terminal: r.terminal,
    cursorFile: r.cursorFile,
    onNote: (l) => notes.push(l),
    onWrite: (e) => wrote.push(e),
    ...o,
  }).run(ac.signal);
  const stop = async () => {
    ac.abort();
    await done;
  };
  stops.push(stop);
  return { notes, wrote, stop, opened: () => until(() => notes.some((n) => n.startsWith("Following")), "the stream to open") };
}

// ── Time and streams, scripted ──────────────────────────────────────────────

function fakeClock(start = Date.now()) {
  let now = start;
  const sleepers: { until: number; resolve: () => void }[] = [];
  const clock: Clock = {
    now: () => now,
    sleep: (ms, signal) =>
      new Promise((resolve) => {
        if (signal.aborted) return resolve();
        sleepers.push({ until: now + ms, resolve });
        signal.addEventListener("abort", () => resolve(), { once: true });
      }),
  };
  return {
    clock,
    /** What is left of each sleep waiting, shortest first. */
    waiting: () => sleepers.map((s) => s.until - now).sort((a, b) => a - b),
    advance(ms: number) {
      now += ms;
      for (const s of sleepers.filter((x) => x.until <= now)) {
        sleepers.splice(sleepers.indexOf(s), 1);
        s.resolve();
      }
    },
  };
}

/** One events stream a test feeds by hand. */
class Channel {
  private items: (TerminalEvent | null)[] = [];
  private wake: (() => void) | null = null;
  push(e: TerminalEvent) {
    this.items.push(e);
    this.wake?.();
  }
  end() {
    this.items.push(null);
    this.wake?.();
  }
  async *iterate(signal: AbortSignal): AsyncGenerator<TerminalEvent> {
    for (;;) {
      while (this.items.length === 0) {
        if (signal.aborted) return;
        await new Promise<void>((r) => {
          this.wake = r;
          signal.addEventListener("abort", () => r(), { once: true });
        });
      }
      const e = this.items.shift()!;
      if (e === null) return;
      yield e;
    }
  }
}

/** The rig's terminal, with each open of the stream taking the next of `opens`: a channel, or an error it fails with. */
function scriptedStreams(base: Terminal, opens: (Channel | Error)[]): Terminal {
  return {
    ...base,
    events(_q, signal) {
      const next = opens.shift() ?? new Channel();
      if (next instanceof Error) {
        return (async function* (): AsyncGenerator<TerminalEvent> {
          throw next;
        })();
      }
      return next.iterate(signal);
    },
  };
}

const statusEvent = (r: Rig, ref: TerminalRef, s: HcStatus): TerminalEvent => ({
  kind: "status",
  ref,
  seq: r.standins.hc().seq,
  status: s.state,
  blockedKind: (s.kind as "permission" | "question" | "auth" | undefined) ?? null,
  message: s.msg ?? null,
  at: Date.now(),
});

// ── Through the real stream ─────────────────────────────────────────────────

describe("supervisor: what it writes for a tracked run, from the stream", () => {
  test("blocked, then unblocked: each once, with hc's kind and message, actor daemon, naming the run", async () => {
    const r = rig();
    const a = await r.track();
    const w = start(r);
    await w.opened();

    r.standins.setHcStatus(a.address, BLOCKED);
    await until(() => kindsOf(a).length === 1, "run.blocked");
    // hc saying the same again (a turn or title change around it) is no new question.
    r.standins.setHcStatus(a.address, BLOCKED);
    r.standins.setHcStatus(a.address, WORKING);
    await until(() => kindsOf(a).length === 2, "run.unblocked");

    expect(logOf(a)).toEqual([
      { kind: "run.blocked", data: { blockedKind: "permission", message: "approve Bash: touch probe.txt" }, seq: expect.any(Number) },
      { kind: "run.unblocked", data: { status: "working" }, seq: expect.any(Number) },
    ]);
    const [blocked] = eventsOfTicket(a.run.ticket_id);
    expect(blocked).toMatchObject({ actor: "daemon", project: "app", ticket_id: a.run.ticket_id, run_id: a.run.id, workspace_uid: null });
    expect(w.wrote.map((e) => e.kind)).toEqual(["run.blocked", "run.unblocked"]);
    // A new question while still blocked is a new event.
    r.standins.setHcStatus(a.address, { ...BLOCKED, kind: "question", msg: "answer: Swap or replace? (Swap · Replace)" });
    r.standins.setHcStatus(a.address, { ...BLOCKED, kind: "question", msg: "answer: Keep both? (Yes · No)" });
    await until(() => kindsOf(a).length === 4, "two questions");
    expect(logOf(a).slice(2).map((e) => e.data.message)).toEqual(["answer: Swap or replace? (Swap · Replace)", "answer: Keep both? (Yes · No)"]);
  });

  test("working, then done: run.finished once a turn, with the turn and hc's message", async () => {
    const r = rig();
    const a = await r.track();
    const w = start(r);
    await w.opened();

    r.standins.setHcStatus(a.address, WORKING);
    r.standins.setHcStatus(a.address, DONE);
    await until(() => kindsOf(a).length === 1, "run.finished");
    // Done again without working in between is the same turn.
    r.standins.setHcStatus(a.address, { state: "idle", app: "claude-code" });
    r.standins.setHcStatus(a.address, DONE);
    r.standins.setHcStatus(a.address, WORKING);
    r.standins.setHcStatus(a.address, { ...DONE, msg: "Done again." });
    await until(() => kindsOf(a).length === 2, "the second turn's run.finished");
    expect(logOf(a)).toEqual([
      { kind: "run.finished", data: { turn: 1, message: "Touched it." }, seq: expect.any(Number) },
      { kind: "run.finished", data: { turn: 2, message: "Done again." }, seq: expect.any(Number) },
    ]);
  });

  test("a done resumed from at once is still finished: its turn is the stream's, not a later get's", async () => {
    const r = rig();
    const a = await r.track();
    const w = start(r);
    await w.opened();

    // He answers it straight away: by the time the watcher could ask hc, it is working again.
    r.standins.setHcStatus(a.address, WORKING);
    r.standins.setHcStatus(a.address, DONE);
    r.standins.setHcStatus(a.address, WORKING);
    r.standins.setHcStatus(a.address, { ...DONE, msg: "Second." });
    r.standins.setHcStatus(a.address, WORKING);
    await until(() => kindsOf(a).length === 2, "both turns' run.finished");
    expect(logOf(a)).toEqual([
      { kind: "run.finished", data: { turn: 1, message: "Touched it." }, seq: expect.any(Number) },
      { kind: "run.finished", data: { turn: 2, message: "Second." }, seq: expect.any(Number) },
    ]);
    // Nothing asked hc for a turn: the stream said it.
    expect(r.standins.calls("hc").filter((c) => c.argv[0] === "get" && c.argv.includes(a.address))).toHaveLength(0);
  });

  test("a turn and its done, in either order on the stream, finish that turn once", async () => {
    const r = rig();
    const a = await r.track();
    const b = await r.track();
    const stream = new Channel();
    const w = start(r, { terminal: scriptedStreams(r.terminal, [stream]) });
    stream.push(await r.snapshot());
    await w.opened();
    let seq = r.standins.hc().seq;
    const status = (t: Tracked, st: HcStatus): TerminalEvent => ({ ...statusEvent(r, t.ref, st), seq: ++seq });
    const turn = (t: Tracked, n: number): TerminalEvent => ({ kind: "turn", ref: t.ref, seq: ++seq, turn: n });

    // a: the done, then the turn it ended (as hc's stand-in sends them). b: the turn, then the done.
    for (const e of [status(a, WORKING), status(a, DONE), turn(a, 1), status(b, WORKING), turn(b, 1), status(b, DONE)]) stream.push(e);
    await until(() => kindsOf(a).length === 1 && kindsOf(b).length === 1, "each run's run.finished");
    // Done again with no working between is the same turn; working, blocked (a turn not done), working, done is the next.
    for (const e of [status(a, { state: "idle", app: "claude-code" }), status(a, DONE)]) stream.push(e);
    for (const e of [status(b, WORKING), status(b, BLOCKED), turn(b, 2), status(b, WORKING), status(b, { ...DONE, msg: "Third." }), turn(b, 3)]) stream.push(e);
    await until(() => kindsOf(b).length === 4, "b's blocked, unblocked and turn 3");
    expect(logOf(a).map((e) => [e.kind, e.data])).toEqual([["run.finished", { turn: 1, message: "Touched it." }]]);
    expect(logOf(b).map((e) => [e.kind, e.data.turn ?? null])).toEqual([
      ["run.finished", 1],
      ["run.blocked", null],
      ["run.unblocked", null],
      ["run.finished", 3],
    ]);
  });

  test("an exit ends the run: exited with code 0, failed with another, at hc's finish time", async () => {
    const r = rig();
    const ok = await r.track();
    const bad = await r.track();
    const w = start(r);
    await w.opened();

    r.standins.endHcTerminal(ok.address, { reason: "exited", exitCode: 0 });
    r.standins.endHcTerminal(bad.address, { reason: "exited", exitCode: 2 });
    await until(() => kindsOf(ok).length === 1 && kindsOf(bad).length === 1, "both run.ended");
    expect(logOf(ok)).toEqual([
      { kind: "run.ended", data: { reason: "exited", exitCode: 0, exitReason: "exited", exitSignal: null }, seq: expect.any(Number) },
    ]);
    expect(logOf(bad)[0].data).toMatchObject({ reason: "failed", exitCode: 2 });
    const finishedAt = r.standins.hc().terminals.find((t) => t.address === ok.address)!.finished_ms;
    expect(getRun(ok.run.id)).toMatchObject({ ended_at: finishedAt, end_reason: "exited" });
    expect(eventsOfTicket(ok.run.ticket_id)[0].at).toBe(finishedAt!);
    expect(getRun(bad.run.id)?.end_reason).toBe("failed");
  });

  test("a kill ends the run as stopped: a killed agent, and a killed program with only a signal", async () => {
    const r = rig();
    const agent = await r.track();
    const sleeper = await r.track();
    const w = start(r);
    await w.opened();

    await r.terminal.kill(agent.ref);
    r.standins.endHcTerminal(sleeper.address, { reason: "killed", exitCode: null, signal: 1 });
    await until(() => kindsOf(agent).length === 1 && kindsOf(sleeper).length === 1, "both run.ended");
    expect(logOf(agent)[0].data).toEqual({ reason: "stopped", exitCode: 129, exitReason: "killed", exitSignal: null });
    expect(logOf(sleeper)[0].data).toEqual({ reason: "stopped", exitCode: null, exitReason: "killed", exitSignal: 1 });
    expect(getRun(agent.run.id)?.end_reason).toBe("stopped");
  });

  test("a lost terminal ends the run as lost: one its machine lost, and one hc no longer has at all", async () => {
    const r = rig();
    const dropped = await r.track();
    const vanished = await r.track();
    const w = start(r);
    await w.opened();

    r.standins.endHcTerminal(dropped.address, { reason: "holder_lost", exitCode: null });
    await until(() => kindsOf(dropped).length === 1, "run.ended for the dropped one");
    expect(logOf(dropped)[0].data).toEqual({ reason: "lost", exitCode: null, exitReason: "holder_lost", exitSignal: null });

    // The stream carries no exit for a terminal hc removed: the next check of every run finds it gone.
    r.standins.removeHcTerminal(vanished.address);
    const { wrote, unchecked } = await supervisor({ terminal: r.terminal, cursorFile: r.cursorFile }).reconcile();
    expect(unchecked).toEqual([]);
    expect(wrote.map((e) => [e.kind, JSON.parse(e.data)])).toEqual([
      ["run.ended", { reason: "lost", exitCode: null, exitReason: null, exitSignal: null }],
    ]);
    expect(getRun(vanished.run.id)?.end_reason).toBe("lost");
  });

  test("a session devhq doesn't track gets nothing, beside a tracked one that does", async () => {
    const r = rig();
    const other = await r.untracked();
    const a = await r.track();
    const w = start(r);
    await w.opened();

    r.standins.setHcStatus(other, BLOCKED);
    r.standins.setHcStatus(other, WORKING);
    r.standins.setHcStatus(other, DONE);
    r.standins.endHcTerminal(other, { reason: "exited", exitCode: 0 });
    // The positive control: the tracked run's change, after all of those, is written.
    r.standins.setHcStatus(a.address, BLOCKED);
    await until(() => kindsOf(a).length === 1, "the tracked run's run.blocked");
    expect(eventsSince(0).map((e) => [e.kind, e.run_id])).toEqual([["run.blocked", a.run.id]]);
    await supervisor({ terminal: r.terminal, cursorFile: r.cursorFile }).reconcile();
    expect(eventsSince(0)).toHaveLength(1);
  });

  test("a run on another machine is followed there; one adopted with no label of its own, by its terminal id", async () => {
    const r = rig();
    const away = await r.track({ machine: "thinkpad" });
    const adopted = await r.track({ adopted: true });
    const w = start(r);
    await w.opened();

    r.standins.setHcStatus(away.address, BLOCKED);
    r.standins.setHcStatus(adopted.address, BLOCKED);
    await until(() => kindsOf(away).length === 1 && kindsOf(adopted).length === 1, "both run.blocked");
    expect(away.address).toStartWith("thinkpad/");
  });
});

// ── Restarts, gaps and the fallback ─────────────────────────────────────────

describe("supervisor: a restart, a gap, a stream that ends", () => {
  test("a restart resumes from the cursor and fills the gap from hc once, with no duplicates", async () => {
    const r = rig();
    const a = await r.track();
    let w = start(r);
    await w.opened();
    r.standins.setHcStatus(a.address, BLOCKED);
    await until(() => kindsOf(a).length === 1, "run.blocked");
    await w.stop();
    const before = readCursors(r.cursorFile).home;
    expect(before.seq).toBe(logOf(a)[0].seq!);

    // While no watcher runs, it is answered and finishes a turn.
    r.standins.setHcStatus(a.address, WORKING);
    r.standins.setHcStatus(a.address, DONE);

    w = start(r);
    await w.opened();
    await until(() => kindsOf(a).length === 3, "the gap's events");
    expect(w.notes[0]).toContain(`last saw seq ${before.seq}`);
    // From hc's record, so no seq; at hc's time for the change.
    expect(logOf(a).slice(1)).toEqual([
      { kind: "run.unblocked", data: { status: "done" } },
      { kind: "run.finished", data: { turn: 1, message: "Touched it." } },
    ]);
    expect(readCursors(r.cursorFile).home.seq).toBeGreaterThan(before.seq);
    await w.stop();

    // Again, with nothing new: nothing written. The next change, after its gap fill, is the only new event.
    w = start(r);
    await w.opened();
    r.standins.setHcStatus(a.address, BLOCKED);
    await until(() => kindsOf(a).length === 4, "the next run.blocked");
    await supervisor({ terminal: r.terminal, cursorFile: r.cursorFile }).reconcile();
    expect(kindsOf(a)).toEqual(["run.blocked", "run.unblocked", "run.finished", "run.blocked"]);
  });

  test("a snapshot mid-stream after a gap: reconciled against, its seq the new floor and cursor", async () => {
    const r = rig();
    const a = await r.track();
    const stream = new Channel();
    const w = start(r, { terminal: scriptedStreams(r.terminal, [stream]) });
    stream.push(await r.snapshot());
    await w.opened();

    r.standins.setHcStatus(a.address, BLOCKED);
    stream.push(statusEvent(r, a.ref, BLOCKED));
    await until(() => kindsOf(a).length === 1, "run.blocked");

    // The gap: hc moves on and this watcher hears none of it, then hc sends a fresh snapshot.
    r.standins.setHcStatus(a.address, WORKING);
    const hidden = statusEvent(r, a.ref, WORKING);
    r.standins.setHcStatus(a.address, DONE);
    const fresh = await r.snapshot();
    stream.push(fresh);
    await until(() => kindsOf(a).length === 3, "what the gap hid");
    expect(logOf(a).slice(1)).toEqual([
      { kind: "run.unblocked", data: { status: "done" } },
      { kind: "run.finished", data: { turn: 1, message: "Touched it." } },
    ]);
    expect(readCursors(r.cursorFile).home.seq).toBe(fresh.seq);
    expect(w.notes).toContainEqual(expect.stringContaining(`fresh snapshot at seq ${fresh.seq}`));

    // What the gap hid arriving late is at or below the snapshot: ignored. The same snapshot again adds nothing.
    stream.push(hidden);
    stream.push(hidden);
    stream.push(fresh);
    r.standins.setHcStatus(a.address, { ...BLOCKED, msg: "approve Bash: rm probe.txt" });
    const next = statusEvent(r, a.ref, { ...BLOCKED, msg: "approve Bash: rm probe.txt" });
    stream.push(next);
    await until(() => kindsOf(a).length === 4, "the change after the snapshot");
    expect(kindsOf(a)).toEqual(["run.blocked", "run.unblocked", "run.finished", "run.blocked"]);
    expect(readCursors(r.cursorFile).home.seq).toBe(next.seq);
  });

  test("an event already written for its seq is harmless written again", async () => {
    const r = rig();
    const a = await r.track();
    const seen: Sighting = { kind: "status", status: "blocked", blockedKind: "permission", message: "approve Bash: ls", turn: 0, at: 1, seq: 1500 };
    expect(record(a.run, seen)).toHaveLength(1);
    expect(record(a.run, { ...seen, status: "working", seq: 1501 })).toHaveLength(1);
    // A replay of seq 1500, after it was unblocked, would read as blocked again; its seq says it was written.
    expect(record(a.run, seen)).toEqual([]);
    expect(kindsOf(a)).toEqual(["run.blocked", "run.unblocked"]);
  });

  test("run.finished is written once per turn, whatever order the sightings come in", async () => {
    const r = rig();
    const a = await r.track();
    const done = (turn: number, at: number): Sighting => ({ kind: "status", status: "done", blockedKind: null, message: `Turn ${turn}.`, turn, at, seq: null });
    // A slow watcher's look at turn 1 commits after another recorded turn 2; then a fresh look sees turn 2.
    for (const s of [done(1, 1), done(2, 2), done(1, 3), done(2, 4)]) record(a.run, s);
    expect(logOf(a)).toEqual([
      { kind: "run.finished", data: { turn: 1, message: "Turn 1." } },
      { kind: "run.finished", data: { turn: 2, message: "Turn 2." } },
    ]);
  });

  test("the stream ends: every run is still checked every 30 s, and it reconnects with a backoff (time faked)", async () => {
    const r = rig();
    const a = await r.track();
    const time = fakeClock();
    const first = new Channel();
    const back = new Channel();
    const refused = () => new Error("hc events: the core isn't answering");
    const w = start(r, {
      clock: time.clock,
      backoff: { firstMs: 1_000, maxMs: 4_000 },
      terminal: scriptedStreams(r.terminal, [first, refused(), refused(), refused(), back]),
    });
    first.push(await r.snapshot());
    await w.opened();
    first.end();
    // The stream's backoff and the 30 s check are both waiting.
    await until(() => time.waiting().join() === "1000,30000", "the first backoff");

    r.standins.setHcStatus(a.address, BLOCKED);
    // It doesn't come back: 1 s, 2 s, then 4 s, the most it waits.
    for (const [after, next] of [[1_000, "2000,29000"], [2_000, "4000,27000"], [4_000, "4000,23000"]] as const) {
      time.advance(after);
      await until(() => time.waiting().join() === next, `the backoff after ${after} ms`);
    }
    expect(kindsOf(a)).toEqual([]);

    // 30 s after the stream ended, the check of every run finds it blocked. The stream's next try is due too.
    time.advance(23_000);
    await until(() => kindsOf(a).length === 1, "the 30 s check's run.blocked");
    expect(logOf(a)).toEqual([{ kind: "run.blocked", data: { blockedKind: "permission", message: "approve Bash: touch probe.txt" } }]);

    // The stream back: a fresh snapshot, and the backoff starts over from 1 s when it next ends.
    back.push(await r.snapshot());
    await until(() => w.notes.some((n) => n.startsWith("Back on Herdr's events stream")), "the stream back");
    back.end();
    await until(() => time.waiting().join() === "1000,30000", "a backoff from 1 s again");
    expect(w.notes.filter((n) => n.startsWith("Reconnecting"))).toHaveLength(2);
    expect(kindsOf(a)).toEqual(["run.blocked"]);
  });
});

// ── Shutdown, and the stream, during a reconcile ────────────────────────────

/** The rig's terminal with each lookup by label (`list`) held until the test lets it answer: hc's answer, or none. */
function heldLookups(base: Terminal) {
  const waiting: ((empty: boolean) => void)[] = [];
  let calls = 0;
  const terminal: Terminal = {
    ...base,
    list: async (q) => {
      calls++;
      const empty = await new Promise<boolean>((resolve) => waiting.push(resolve));
      return empty ? [] : base.list(q);
    },
  };
  stops.push(async () => {
    for (const answer of waiting.splice(0)) answer(true);
  });
  return {
    terminal,
    calls: () => calls,
    held: () => waiting.length,
    answer: () => waiting.shift()?.(false),
    answerNothing: () => waiting.shift()?.(true),
  };
}

describe("supervisor: shutdown, and the stream, during a reconcile", () => {
  test("an abort stops a reconcile at once: the lookup under way isn't waited for, and no other run is looked up", async () => {
    const r = rig();
    await r.track();
    await r.track();
    const time = fakeClock();
    const lookups = heldLookups(r.terminal);
    const ac = new AbortController();
    const done = supervisor({ terminal: scriptedStreams(lookups.terminal, [new Channel()]), cursorFile: r.cursorFile, clock: time.clock }).run(ac.signal);
    await until(() => time.waiting().includes(POLL_MS), "the 30 s check to be waiting");
    time.advance(POLL_MS);
    await until(() => lookups.calls() === 1, "the first run's lookup");

    ac.abort();
    const settled = await Promise.race([done.then(() => "stopped"), Bun.sleep(1_000).then(() => "still running")]);
    expect(settled).toBe("stopped");
    expect(lookups.calls()).toBe(1);
    // When the lookup under way answers at last, with no terminal by its label, hc isn't asked at its id.
    const asked = () => r.standins.calls("hc").length;
    const before = asked();
    lookups.answerNothing();
    await Bun.sleep(300);
    expect(asked()).toBe(before);
  });

  test("a check of every run holds the stream for one run's lookup at most", async () => {
    const r = rig();
    await r.track();
    await r.track();
    const c = await r.track();
    const time = fakeClock();
    const lookups = heldLookups(r.terminal);
    const stream = new Channel();
    start(r, { terminal: scriptedStreams(lookups.terminal, [stream]), clock: time.clock });
    await until(() => time.waiting().includes(POLL_MS), "the 30 s check to be waiting");
    time.advance(POLL_MS);
    await until(() => lookups.calls() === 1, "the first run's lookup");

    // c blocks while the first run's lookup is under way; that lookup answers, and the second's begins.
    r.standins.setHcStatus(c.address, BLOCKED);
    stream.push(statusEvent(r, c.ref, BLOCKED));
    lookups.answer();
    await until(() => lookups.calls() === 2, "the second run's lookup");
    await until(() => kindsOf(c).length === 1, "c's run.blocked, written between the two lookups");
    expect(lookups.held()).toBe(1);
    lookups.answer();
    await until(() => lookups.calls() === 3, "c's own lookup");
    lookups.answer();
    expect(kindsOf(c)).toEqual(["run.blocked"]);
  });

  test("a snapshot's runs are checked against it at once; those it lacks are looked up one at a time between the stream's events", async () => {
    const r = rig();
    const gone = await r.track();
    const alsoGone = await r.track();
    const b = await r.track();
    for (const t of [gone, alsoGone]) r.standins.endHcTerminal(t.address, { reason: "exited", exitCode: 0 });
    const lookups = heldLookups(r.terminal);
    const stream = new Channel();
    const w = start(r, { terminal: scriptedStreams(lookups.terminal, [stream]) });
    r.standins.setHcStatus(b.address, BLOCKED);
    stream.push(await r.snapshot());
    await w.opened();
    // b, in the snapshot, needed no lookup.
    await until(() => kindsOf(b).length === 1, "b's run.blocked, from the snapshot");
    await until(() => lookups.calls() === 1, "the first lookup of a run the snapshot lacks");

    r.standins.setHcStatus(b.address, WORKING);
    stream.push(statusEvent(r, b.ref, WORKING));
    lookups.answer();
    await until(() => lookups.calls() === 2, "the second lookup");
    await until(() => kindsOf(b).length === 2, "b's run.unblocked, written between the two lookups");
    expect(lookups.held()).toBe(1);
    lookups.answer();
    await until(() => kindsOf(gone).length === 1 && kindsOf(alsoGone).length === 1, "both finished runs' run.ended");
    expect([...logOf(gone), ...logOf(alsoGone)].map((e) => e.data.reason)).toEqual(["exited", "exited"]);
  });
});

// ── What it won't call gone ─────────────────────────────────────────────────

describe("supervisor: an abort ends the hc call under way", () => {
  test.skipIf(process.platform !== "linux")("a hung hc a reconcile is waiting on is killed within a second of the abort, so the watcher's process can exit", async () => {
    const bin = tmpDir();
    const pids = tmpDir();
    const hung = join(bin, "hc");
    writeFileSync(hung, `#!/bin/sh\nsleep 30 & echo $! > "$PIDS/child"\necho $$ > "$PIDS/hc"\nwait\n`);
    chmodSync(hung, 0o755);
    const pid = (name: string) => Number(readFileSync(join(pids, name), "utf8"));
    const ticket = createTicket({ project: "app", title: "Watched" });
    createRun({ ticket_id: ticket.id, project: "app", folder: "/w", harness: "claude", terminal_backend: "hc", terminal_id: "t1", launch_id: "L1", trust: "ask", started_by: "you" });
    const terminal = hcTerminal({ bin: hung, timeoutMs: 30_000, env: { ...process.env, PIDS: pids } });
    const ac = new AbortController();
    const pass = supervisor({ terminal, cursorFile: join(dir, "cursors.json") }).reconcile(ac.signal);
    try {
      expect(await eventually(() => existsSync(join(pids, "hc")), 5_000)).toBe(true);
      const aborted = Date.now();
      ac.abort();
      expect(await pass).toMatchObject({ wrote: [] });
      expect(await eventually(() => !running(pid("hc")) && !running(pid("child")), 1_000)).toBe(true);
      expect(Date.now() - aborted).toBeLessThan(1_000);
    } finally {
      for (const name of ["hc", "child"]) {
        try {
          process.kill(pid(name), "SIGKILL");
        } catch {
          // Gone.
        }
      }
    }
  });
});

describe("supervisor: no answer is not gone", () => {
  test("hc down, or the run's machine off-line: the run is unchecked, nothing written, still live", async () => {
    const r = rig();
    const home = await r.track();
    const away = await r.track({ machine: "thinkpad" });
    r.standins.removeHcTerminal(away.address);
    r.standins.script("hc", { machines: [{ name: "thinkpad", state: "unreachable" }] });
    const check = () => supervisor({ terminal: r.terminal, cursorFile: r.cursorFile }).reconcile();

    expect(await check()).toEqual({ wrote: [], unchecked: [{ run: away.run.id, why: "thinkpad is unreachable" }] });
    r.standins.script("hc", { fail: { kind: "unavailable", message: "the core isn't answering" } });
    const down = await check();
    expect(down.wrote).toEqual([]);
    expect(down.unchecked.map((u) => u.run)).toEqual([home.run.id, away.run.id]);
    expect(down.unchecked[0].why).toContain("the core isn't answering");
    expect(getRun(away.run.id)?.ended_at).toBeNull();

    // Back on line, the terminal really is gone.
    r.standins.script("hc", { machines: [{ name: "thinkpad", state: "connected" }] });
    expect((await check()).wrote.map((e) => [e.run_id, JSON.parse(e.data).reason])).toEqual([[away.run.id, "lost"]]);
  });

  test("a launch that records its terminal while an empty lookup is under way isn't ended as lost", async () => {
    const r = rig();
    const time = fakeClock();
    const ticket = createTicket({ project: "app", title: "Starting late" });
    const run = createRun({
      ticket_id: ticket.id, project: "app", folder: dir, harness: "claude", terminal_backend: "hc",
      launch_id: "launch-late", trust: "ask", started_by: "you", started_at: time.clock.now(),
    });
    // At 59 s the lookup begins, with no terminal for it yet; its empty answer arrives at 61 s.
    time.advance(59_000);
    let asked!: () => void;
    const lookup = new Promise<void>((resolve) => (asked = resolve));
    let answer!: (t: TerminalFacts[]) => void;
    const slow: Terminal = {
      ...r.terminal,
      list: () => {
        asked();
        return new Promise((resolve) => (answer = resolve));
      },
    };
    const pass = supervisor({ terminal: slow, cursorFile: r.cursorFile, clock: time.clock }).reconcile();
    await lookup;
    // Meanwhile hc answers the launcher, which records the terminal (at 59.5 s).
    const ref = await r.terminal.run({ machine: null, argv: ["claude"], cwd: dir, labels: { [RUN_LABEL]: "launch-late" } });
    getDb().run("UPDATE runs SET terminal_id = ? WHERE id = ?", [ref.id, run.id]);
    time.advance(2_000);
    answer([]);

    expect(await pass).toEqual({ wrote: [], unchecked: [] });
    expect(getRun(run.id)).toMatchObject({ ended_at: null, end_reason: null, terminal_id: ref.id });
    expect(eventsOfTicket(ticket.id)).toEqual([]);
    // The next check finds it where the launcher said.
    r.standins.setHcStatus(hcAddress(ref), BLOCKED);
    const next = await supervisor({ terminal: r.terminal, cursorFile: r.cursorFile, clock: time.clock }).reconcile();
    expect(next.wrote.map((e) => e.kind)).toEqual(["run.blocked"]);
  });

  test("a run whose terminal isn't up yet is being started, not lost, for a minute", async () => {
    const r = rig();
    const ticket = createTicket({ project: "app", title: "Starting" });
    const run = createRun({
      ticket_id: ticket.id, project: "app", folder: dir, harness: "claude", terminal_backend: "hc",
      launch_id: "launch-new", trust: "ask", started_by: "you",
    });
    const time = fakeClock();
    const check = () => supervisor({ terminal: r.terminal, cursorFile: r.cursorFile, clock: time.clock }).reconcile();
    expect(await check()).toEqual({ wrote: [], unchecked: [] });
    time.advance(61_000);
    expect((await check()).wrote.map((e) => JSON.parse(e.data).reason)).toEqual(["lost"]);
    expect(getRun(run.id)?.end_reason).toBe("lost");
  });
});

// ── Pure parts ──────────────────────────────────────────────────────────────

describe("supervisor: pure parts", () => {
  test("why a run ended, from hc's word for why its program did", () => {
    expect(endReasonOf("killed", 129)).toBe("stopped");
    expect(endReasonOf("killed", null)).toBe("stopped");
    expect(endReasonOf("exited", 0)).toBe("exited");
    expect(endReasonOf("exited", 3)).toBe("failed");
    expect(endReasonOf("signaled", null)).toBe("failed");
    for (const machine of ["holder_lost", "server_stop", "host_shutdown", "stopped_by_restart", "something_new"]) {
      expect(endReasonOf(machine, null)).toBe("lost");
    }
    // A backend that can't say (tmux): the code decides.
    expect(endReasonOf(null, 0)).toBe("exited");
    expect(endReasonOf(null, null)).toBe("failed");
  });

  const RUN = { id: 7, ticket_id: 3, project: "app", workspace_uid: "ws1" } as Run;
  const NOTHING: RunPast = { blocked: null, turnFinished: false };
  const status = (over: Partial<Extract<Sighting, { kind: "status" }>>): Sighting => ({
    kind: "status", status: "working", blockedKind: null, message: null, turn: 1, at: 10, seq: null, ...over,
  });
  const kinds = (s: Sighting, past = NOTHING) => decide(RUN, s, past).events.map((e) => e.kind);

  test("decide: what each sighting adds to what the ledger says", () => {
    const blockedPast: RunPast = { blocked: { blockedKind: "permission", message: "approve Bash: ls" }, turnFinished: false };
    expect(kinds(status({ status: "blocked", blockedKind: "permission", message: "approve Bash: ls" }))).toEqual(["run.blocked"]);
    expect(kinds(status({ status: "blocked", blockedKind: "permission", message: "approve Bash: ls" }), blockedPast)).toEqual([]);
    expect(kinds(status({ status: "blocked", blockedKind: "permission", message: "approve Bash: rm" }), blockedPast)).toEqual(["run.blocked"]);
    expect(kinds(status({ status: "working" }), blockedPast)).toEqual(["run.unblocked"]);
    expect(kinds(status({ status: "unknown" }), blockedPast)).toEqual(["run.unblocked"]);
    expect(kinds(status({ status: "working" }))).toEqual([]);
    expect(kinds(status({ status: "done", turn: 2 }), blockedPast)).toEqual(["run.unblocked", "run.finished"]);
    expect(kinds(status({ status: "done", turn: 2 }), { ...NOTHING, turnFinished: true })).toEqual([]);
    // A done whose turn the stream didn't give, and hc couldn't: left for the next check.
    expect(kinds(status({ status: "done", turn: null }))).toEqual([]);

    const ended = decide(RUN, { kind: "exit", exitCode: 0, exitReason: "exited", exitSignal: null, at: 20, seq: 99 }, NOTHING);
    expect(ended.end).toEqual({ reason: "exited", at: 20 });
    expect(ended.events).toEqual([
      {
        kind: "run.ended", actor: "daemon", project: "app", ticket_id: 3, workspace_uid: "ws1", run_id: 7, at: 20,
        data: { reason: "exited", exitCode: 0, exitReason: "exited", exitSignal: null, seq: 99 },
      },
    ]);
    expect(decide(RUN, { kind: "gone", at: 30 }, NOTHING).end).toEqual({ reason: "lost", at: 30 });
  });

  test("sightingOf: hc's own times when it gives them", () => {
    const facts = {
      ref: { machine: null, id: "t1" }, state: "live", status: "blocked", blockedKind: "question", message: "answer: ok?",
      statusAt: 5, app: "claude-code", turn: 3, pid: 1, foregroundPid: 1, cwd: "/w", labels: {}, exitCode: null,
      exitReason: null, exitSignal: null, finishedAt: null,
    } as TerminalFacts;
    expect(sightingOf(facts, 100)).toEqual({ kind: "status", status: "blocked", blockedKind: "question", message: "answer: ok?", turn: 3, at: 5, seq: null });
    expect(sightingOf({ ...facts, statusAt: null }, 100)).toMatchObject({ at: 100 });
    expect(sightingOf({ ...facts, state: "finished", exitCode: 3, exitReason: "exited", finishedAt: 50 }, 100)).toEqual({
      kind: "exit", exitCode: 3, exitReason: "exited", exitSignal: null, at: 50, seq: null,
    });
    expect(sightingOf(null, 100)).toEqual({ kind: "gone", at: 100 });
  });

  test("followTurn: the turn a done finished, from the stream's status and turn events in either order", () => {
    const ref: TerminalRef = { machine: null, id: "t1" };
    const st = (status: TerminalStatus, message: string | null = null): TerminalEvent => ({ kind: "status", ref, seq: 0, status, blockedKind: null, message, at: 7 });
    const turn = (n: number): TerminalEvent => ({ kind: "turn", ref, seq: 0, turn: n });
    /** The turns finished, folding `events` from what a snapshot said. */
    const finishes = (from: Streamed | undefined, events: TerminalEvent[]) => {
      let was = from;
      return events.map((e) => {
        const { now, finished } = followTurn(was, e as Extract<TerminalEvent, { kind: "status" | "turn" }>);
        was = now;
        return finished;
      });
    };
    const working: Streamed = { status: "working", message: null, at: 1, turn: 3, rose: false };
    // The done, then its turn; the turn, then its done.
    expect(finishes(working, [st("done", "Done."), turn(4)])).toEqual([null, 4]);
    expect(finishes(working, [turn(4), st("done", "Done.")])).toEqual([null, 4]);
    // Done with no working before it is the turn already counted; a blocked turn is no finish.
    expect(finishes({ ...working, status: "idle" }, [st("done")])).toEqual([3]);
    expect(finishes(working, [st("blocked"), turn(4), st("working"), st("done"), turn(5)])).toEqual([null, null, null, null, 5]);
    // A terminal the snapshot didn't have: its count is known only once a turn event gives it.
    expect(finishes(undefined, [st("working"), st("done"), turn(1)])).toEqual([null, null, 1]);
    expect(finishes(undefined, [st("done")])).toEqual([null]);
    // The done's message and time are what a finish from its turn event carries.
    expect(followTurn(followTurn(working, st("done", "Done.") as never).now, turn(4) as never).now).toMatchObject({ message: "Done.", at: 7, turn: 4 });
  });

  test("runAt: the run a stream event's terminal belongs to", () => {
    const a = { id: 1, machine: null, terminal_id: "t3" } as Run;
    const b = { id: 2, machine: null, terminal_id: "t4" } as Run;
    const t = (id: string): TerminalRef => ({ machine: null, id });
    expect(runAt(t("t3"), [a, b], new Map())?.id).toBe(1);
    expect(runAt(t("t9"), [a, b], new Map())).toBeNull();
    // After a core restart a found a by its label at t7: its old id, t3, is someone else's now.
    const found = new Map([["/t7", 1]]);
    expect(runAt(t("t7"), [a, b], found)?.id).toBe(1);
    expect(runAt(t("t3"), [a, b], found)).toBeNull();
    expect(runAt(t("t4"), [a, b], found)?.id).toBe(2);
  });
});
