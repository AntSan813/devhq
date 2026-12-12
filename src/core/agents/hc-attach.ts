/**
 * Peek's terminal through hc (ui-spec 2.6.1): one `hc connect` per held
 * terminal, carrying an `events.subscribe` filtered to that terminal (its
 * size, loss and end: the page's other regions follow its status) and one
 * `terminal.attach` (impl/verified-facts.md, "hc attach", build decisions 2,
 * 5, 6, 7 and 10).
 *
 * - It attaches with `resumed: true`, so attaching alone takes the size
 *   from no other viewer: Peek takes it with FOCUS, RESIZE or a key, all
 *   his. When he lets go the core gives the size to the viewer active
 *   before him, or back to its headless size.
 * - Flow control is end to end: the sink is handed each DATA as hc sent it,
 *   and hc is credited only when the sink says it has taken the bytes in.
 *   A reattach starts a new stream with a fresh window, so a credit names
 *   its stream and one for an old stream is dropped.
 * - The one way it types is passKeys, with bytes his own socket sent for
 *   the stream attached now (W22, N1). It never sends AUTOMATIC_INPUT.
 *
 * A hold is one state machine. Everything that can happen to it is an input
 * on its one queue, taken in order and each handled whole before the next:
 * hc's events, the replies to its calls, a connection's end, its timers, and
 * what the page asks (keys, size, focus, credit, let go). It never waits
 * inside a step: a connection, a call or a timer is started, and what comes
 * of it is an input naming the step that started it, so one that comes back
 * after the hold moved on is known for stale and let go.
 *
 *   connecting   a connection being opened, then subscribed to the terminal's events
 *   attaching    terminal.attach asked on it
 *   attached     a stream: his keys go to it and its output comes back
 *   waiting      its program was lost: waiting for hc's `restarted`, or a while, then asking again
 *   backing off  the connection went: waiting a while before the next try
 *   ended        for good: nothing more is opened, asked or said
 *
 * - The phase holds the one connection the hold has, so it closes it as it
 *   moves to a phase without it; one that opens after the hold moved on is
 *   closed as it lands. Its end, whenever it comes, leads to the next try
 *   or to the end: never to a wait on a dead connection.
 * - Only `attaching` has an attach in flight, and it is entered only once
 *   the last one has settled; a `restarted` heard meanwhile is kept, not
 *   acted on. The connection settles a call's reply a turn after the
 *   frames read with it, and keeps a new stream's frames until its reply
 *   is read, so the restart can be heard before an attach it came after:
 *   refused as not back yet, or whose stream closes as lost in the frames
 *   kept for it, that attach is asked again at once.
 * - The page is told what it may do: `attached` (keys go), `waiting` (none
 *   do, and why), `ended`. A key that can't go to the stream it was typed
 *   for is refused with `dropped`, never let fall silently.
 * - Tries at a core that went away are counted over the whole hold, so one
 *   that keeps going away after it came back runs out of them as one that
 *   stays away does; waits for a new shell are counted until it attaches.
 */
import { DevhqError } from "../../ui";
import { logWarn, toErrorPayload } from "../logger";
import { eventLines, KIND, sizePayload, u32le, type Frame, type HcConnection } from "./hc-wire";

/** What the viewer looks like, so the core answers a program's colour and cell-size queries itself. */
export interface DisplayFacts {
  fg: string | null;
  bg: string | null;
  cursor: string | null;
  /** A cell's size in pixels, [width, height]. */
  cell: [number, number] | null;
}

export interface AttachAsk {
  cols: number;
  rows: number;
  /** Lines of scrollback above the screen in the first paint. */
  history: number;
  display: DisplayFacts;
  /** The terminal devhq itself runs in (HC_TERMINAL_ID), which it must never attach to. */
  caller: string | null;
}

export type AttachNote =
  /** Attached (again): a fresh paint follows on `stream`, drawn for the grid. */
  | { kind: "attached"; stream: number; cols: number; rows: number }
  /** The terminal's grid changed: this viewer set it, or another did. */
  | { kind: "size"; cols: number; rows: number }
  /** No stream for now, so no key goes: its program was lost and Herdr is starting a new shell, or Herdr itself went away and is being asked again. */
  | { kind: "waiting"; why: "lost" | "herdr" }
  /** Keys typed for `stream` went nowhere: it had gone, and there was no stream for them or a newer one. */
  | { kind: "dropped"; stream: number; bytes: number }
  /** The stream is over for good: its program ended, the terminal went, or Herdr didn't come back. Nothing more is heard. */
  | { kind: "ended"; reason: string; exitCode: number | null; signal: number | null };

type Ended = Extract<AttachNote, { kind: "ended" }>;

export interface AttachSink {
  /** Bytes of the terminal's output, on `stream`: credit them once taken in. */
  output(stream: number, bytes: Uint8Array): void;
  note(n: AttachNote): void;
}

export interface Attachment {
  /**
   * His keys, typed for `stream`: bytes his own open socket sent. The only
   * DATA devhq ever sends a terminal. Keys for a stream that isn't the one
   * attached now don't go: typed for a program that was lost, or before a
   * reattach, they would land in a new shell he never saw. Each such is
   * refused with a `dropped` note.
   */
  passKeys(stream: number, bytes: Uint8Array): void;
  resize(cols: number, rows: number): void;
  focus(on: boolean): void;
  /** `bytes` of `stream`'s output have been taken in. */
  credit(stream: number, bytes: number): void;
  /** Lets go: the program keeps running. */
  detach(): void;
}

export interface HcAttachDeps {
  connect: () => Promise<HcConnection>;
  /** How long to wait before each try at a core that went away (default about 30 s in all). */
  backoffMs?: readonly number[];
  /** How long to wait for a lost program's new shell before asking for it again, each time (default about 30 s in all). */
  shellWaitMs?: readonly number[];
}

export const BACKOFF_MS = [250, 500, 1_000, 2_000, 4_000, 8_000, 15_000] as const;
/** hc starts a lost program's new shell after about 1.5 s and says `restarted`; asking again covers a `restarted` never heard. */
export const SHELL_WAIT_MS = [2_000, 4_000, 8_000, 16_000] as const;

/** Why a stream ended, from a CLOSE's JSON: null for one whose program was lost and is being restarted. */
export function closeReason(payload: Uint8Array): Ended | null {
  if (payload.length === 0) return { kind: "ended", reason: "closed", exitCode: null, signal: null };
  let d: { reason?: string; exit_code?: number | null; signal?: number | null; finished_ms?: number | null };
  try {
    d = JSON.parse(new TextDecoder().decode(payload));
  } catch {
    return { kind: "ended", reason: "closed", exitCode: null, signal: null };
  }
  // A kept terminal's lost program: no finish time, since hc starts its new shell (verified-facts, "Loss").
  if (d.finished_ms === null) return null;
  return { kind: "ended", reason: d.reason ?? "closed", exitCode: d.exit_code ?? null, signal: d.signal ?? null };
}

/** A failed attach that means the terminal is done with, not that the core is away. */
const FOR_GOOD = new Set(["HC_FINISHED", "HC_NOT_FOUND", "HC_MACHINE_UNKNOWN", "HC_REFUSED", "HC_INVALID_PARAMS"]);

const codeOf = (err: unknown): string => (err instanceof DevhqError ? err.code : "");

const ended = (reason: string, exitCode: number | null = null, signal: number | null = null): Ended => ({ kind: "ended", reason, exitCode, signal });

type AttachReply = { channel: number; terminal: { cols: number; rows: number } };
type HcEvent = Parameters<Parameters<typeof eventLines>[2]>[0];
type Why = "lost" | "herdr";

/** Where the hold is; `step` names the call or timer the phase waits on, so what a stale one brings is told apart. */
type Phase =
  | { name: "connecting"; step: number; conn: HcConnection | null }
  | { name: "attaching"; step: number; conn: HcConnection; why: Why; restarted: boolean }
  | { name: "attached"; conn: HcConnection; channel: number; stream: number; restarted: boolean }
  | { name: "waiting"; step: number; conn: HcConnection }
  | { name: "backingOff"; step: number }
  | { name: "ended" };

type Input =
  | { type: "opened"; step: number; conn: HcConnection }
  | { type: "subscribed"; step: number; channel: number }
  | { type: "replied"; step: number; conn: HcConnection; reply: AttachReply }
  /** The step's call failed: opening, subscribing or attaching. */
  | { type: "failed"; step: number; err: unknown }
  | { type: "event"; conn: HcConnection; event: HcEvent }
  | { type: "frame"; conn: HcConnection; channel: number; frame: Frame }
  /** Every frame hc sent a stream before its reply was read has been taken. */
  | { type: "caughtUp"; conn: HcConnection; channel: number }
  | { type: "gone"; conn: HcConnection }
  | { type: "timer"; step: number }
  | { type: "keys"; stream: number; bytes: Uint8Array }
  | { type: "resize"; cols: number; rows: number }
  | { type: "focus"; on: boolean }
  | { type: "credit"; stream: number; bytes: number }
  | { type: "detach" };

/**
 * Attach to `address`. The first attach's refusal is thrown (a finished
 * terminal, one that isn't there, the terminal devhq runs in, a core that
 * can't be reached), but for a lost program waiting for its new shell,
 * which waits like any later loss.
 */
export function hcAttach(address: string, ask: AttachAsk, sink: AttachSink, deps: HcAttachDeps): Promise<Attachment> {
  const backoff = deps.backoffMs ?? BACKOFF_MS;
  const shellWait = deps.shellWaitMs ?? SHELL_WAIT_MS;
  let phase: Phase = { name: "ended" };
  let steps = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stream = 0;
  /** Bytes of the attached stream's output handed to the sink and not yet credited. */
  let outstanding = 0;
  let size = { cols: ask.cols, rows: ask.rows };
  /** Tries at a core that went away, over the whole hold. */
  let tries = 0;
  /** Waits for a new shell since it was last attached. */
  let shellWaits = 0;
  /** What the page was last told it may do. */
  let told: "attached" | Why | null = null;
  /** The first attach has settled, so a failure is said to the page, not thrown to the caller. */
  let started = false;
  let begin!: (a: Attachment) => void;
  let refuse!: (err: unknown) => void;
  const first = new Promise<Attachment>((resolve, reject) => ((begin = resolve), (refuse = reject)));

  const attachment: Attachment = {
    passKeys(of, bytes) {
      post({ type: "keys", stream: of, bytes });
    },
    resize: (cols, rows) => post({ type: "resize", cols, rows }),
    focus: (on) => post({ type: "focus", on }),
    credit: (of, bytes) => post({ type: "credit", stream: of, bytes }),
    detach: () => post({ type: "detach" }),
  };

  const queue: Input[] = [];
  let draining = false;
  /** The one way in: inputs are taken one at a time, in the order they came, and one that comes while another is taken waits its turn. */
  function post(input: Input): void {
    queue.push(input);
    if (draining) return;
    draining = true;
    try {
      for (let next = queue.shift(); next; next = queue.shift()) step(next);
    } catch (err) {
      // A step that threw is a bug: the hold ends rather than stopping half-way, holding a connection.
      queue.length = 0;
      logWarn("core", "terminal_hold_broke", { terminal: address, ...toErrorPayload(err) });
      if (started) finish(ended("error"));
      else fail(err);
    } finally {
      draining = false;
    }
  }

  const connOf = (p: Phase): HcConnection | null => ("conn" in p ? p.conn : null);

  /** Into `next`: its timer is cleared, a connection it doesn't keep is closed, and the page is told when what it may do changes. */
  function enter(next: Phase): void {
    clearTimeout(timer);
    const had = connOf(phase);
    if (had && had !== connOf(next)) had.close();
    phase = next;
    if (!started || next.name === "attached" || next.name === "ended") return;
    const why: Why = next.name === "waiting" ? "lost" : next.name === "attaching" ? next.why : "herdr";
    if (told === why) return;
    told = why;
    sink.note({ kind: "waiting", why });
  }

  function connect(): void {
    const step = ++steps;
    enter({ name: "connecting", step, conn: null });
    deps.connect().then(
      (conn) => post({ type: "opened", step, conn }),
      (err) => post({ type: "failed", step, err }),
    );
  }

  function attach(conn: HcConnection, why: Why): void {
    const step = ++steps;
    enter({ name: "attaching", step, conn, why, restarted: false });
    conn
      .call<AttachReply>("terminal.attach", {
        terminal: address,
        cols: size.cols,
        rows: size.rows,
        history: ask.history,
        resumed: true,
        display: ask.display,
        ...(ask.caller ? { caller: ask.caller } : {}),
      })
      .then(
        (reply) => post({ type: "replied", step, conn, reply }),
        (err) => post({ type: "failed", step, err }),
      );
  }

  /** Its program was lost: wait for its new shell on `conn`, a while at a time, then end. */
  function wait(conn: HcConnection): void {
    if (shellWaits >= shellWait.length) return started ? finish(ended("lost")) : fail(new DevhqError("Its program was lost, and devhq waits for no new shell.", "HC_UNAVAILABLE"));
    if (!started) start();
    const step = ++steps;
    enter({ name: "waiting", step, conn });
    timer = setTimeout(() => post({ type: "timer", step }), shellWait[shellWaits++]);
  }

  /** The connection went, or can't be used: wait a while, then try again, while tries are left. */
  function backOff(): void {
    if (tries >= backoff.length) return finish(ended("unreachable"));
    const step = ++steps;
    enter({ name: "backingOff", step });
    timer = setTimeout(() => post({ type: "timer", step }), backoff[tries++]);
  }

  function start(): void {
    started = true;
    begin(attachment);
  }

  /** Over, said to the page (with `n`) or not (he let go). */
  function finish(n: Ended | null): void {
    enter({ name: "ended" });
    if (n) sink.note(n);
  }

  /** Over before the first attach settled: the caller hears why. */
  function fail(err: unknown): void {
    enter({ name: "ended" });
    refuse(err);
  }

  function step(i: Input): void {
    const p = phase;
    switch (i.type) {
      case "opened": {
        // Opened after the hold moved on: nobody's, so closed as it lands.
        if (p.name !== "connecting" || p.step !== i.step || p.conn) return i.conn.close();
        const conn = i.conn;
        // The same phase, now holding its connection.
        phase = { ...p, conn };
        conn.onEnd(() => post({ type: "gone", conn }));
        conn.call<{ channel: number }>("events.subscribe", { terminal: address }).then(
          (sub) => post({ type: "subscribed", step: p.step, channel: sub.channel }),
          (err) => post({ type: "failed", step: p.step, err }),
        );
        return;
      }

      case "subscribed": {
        if (p.name !== "connecting" || p.step !== i.step || !p.conn) return;
        const conn = p.conn;
        // Events hc sent before the reply was read come now, as inputs after this one.
        eventLines(conn, i.channel, (event) => post({ type: "event", conn, event }));
        return attach(conn, "herdr");
      }

      case "replied": {
        // An attach answered after the hold moved on: its stream is let go at once.
        if (p.name !== "attaching" || p.step !== i.step) return i.conn.send(i.reply.channel, KIND.CLOSE);
        const { conn, reply } = i;
        const channel = reply.channel;
        stream++;
        outstanding = 0;
        shellWaits = 0;
        if (!started) start();
        enter({ name: "attached", conn, channel, stream, restarted: p.restarted });
        told = "attached";
        sink.note({ kind: "attached", stream, cols: reply.terminal.cols, rows: reply.terminal.rows });
        // The frames hc sent the stream before its reply was read come now, as inputs; then caughtUp.
        conn.listen(channel, (frame) => post({ type: "frame", conn, channel, frame }));
        return post({ type: "caughtUp", conn, channel });
      }

      case "failed": {
        if (!("step" in p) || p.step !== i.step) return;
        if (p.name === "connecting") return started ? backOff() : fail(i.err);
        if (p.name !== "attaching") return;
        const code = codeOf(i.err);
        // Not back yet: its new shell is waited for, unless hc said `restarted` while it was asked.
        if (code === "HC_UNAVAILABLE") return p.restarted ? attach(p.conn, "lost") : wait(p.conn);
        if (!started) return fail(i.err);
        if (FOR_GOOD.has(code)) return finish(ended(code === "HC_FINISHED" ? "exited" : "gone"));
        // The connection went, the core didn't answer, or answered as it shouldn't: this connection goes, and the next try.
        return backOff();
      }

      case "event": {
        if (connOf(p) !== i.conn || i.event.method !== "event") return;
        const { type, data = {} } = i.event.params ?? {};
        if (type === "size" && typeof data.cols === "number" && typeof data.rows === "number") return sink.note({ kind: "size", cols: data.cols, rows: data.rows });
        if (type === "restarted") {
          if (p.name === "waiting") return attach(p.conn, "lost");
          // Kept: the attach asked now may be refused for the loss this restart ended, or its stream close for it.
          if (p.name === "attaching") phase = { ...p, restarted: true };
          // Attached, it is another's: the stream is live.
          return;
        }
        // Before the first attach settled, its own reply says the terminal is gone; attached, the stream's CLOSE says it after its output.
        if (!started || p.name === "attached") return;
        if (type === "finished") return finish(ended(String(data.reason ?? "exited"), (data.exit_code as number | null) ?? null, (data.signal as number | null) ?? null));
        if (type === "removed") return finish(ended("removed"));
        return;
      }

      case "frame": {
        if (p.name !== "attached" || p.conn !== i.conn || p.channel !== i.channel) return;
        const f = i.frame;
        if (f.kind === KIND.DATA) {
          outstanding += f.payload.length;
          return sink.output(p.stream, f.payload);
        }
        if (f.kind !== KIND.CLOSE) return;
        p.conn.unlisten(p.channel);
        const end = closeReason(f.payload);
        if (end) return finish(end);
        // Lost in the frames held for it, with a restart heard while it was asked: that restart may be this loss's.
        return p.restarted ? attach(p.conn, "lost") : wait(p.conn);
      }

      case "caughtUp":
        if (p.name === "attached" && p.conn === i.conn && p.channel === i.channel && p.restarted) phase = { ...p, restarted: false };
        return;

      case "gone":
        if (connOf(p) !== i.conn) return;
        if (!started) return fail(new DevhqError("Herdr's connection ended before it attached the terminal.", "HC_CONNECTION_ENDED"));
        return backOff();

      case "timer":
        if (!("step" in p) || p.step !== i.step) return;
        if (p.name === "backingOff") return connect();
        if (p.name === "waiting") return attach(p.conn, "lost");
        return;

      case "keys":
        if (p.name === "attached" && i.stream === p.stream) return p.conn.send(p.channel, KIND.DATA, i.bytes);
        // Over, the page has been told: nothing more is said.
        if (p.name !== "ended") sink.note({ kind: "dropped", stream: i.stream, bytes: i.bytes.length });
        return;

      case "resize":
        // Kept for the next attach too.
        size = { cols: i.cols, rows: i.rows };
        if (p.name === "attached") p.conn.send(p.channel, KIND.RESIZE, sizePayload(i.cols, i.rows));
        return;

      case "focus":
        if (p.name === "attached") p.conn.send(p.channel, KIND.FOCUS, new Uint8Array([i.on ? 1 : 0]));
        return;

      case "credit": {
        if (p.name !== "attached" || i.stream !== p.stream) return;
        const n = Math.min(i.bytes, outstanding);
        if (n <= 0) return;
        outstanding -= n;
        return p.conn.send(p.channel, KIND.CREDIT, u32le(n));
      }

      case "detach":
        if (p.name === "ended") return;
        // Closing the connection detaches too: the CLOSE goes first, then the pipe.
        if (p.name === "attached") p.conn.send(p.channel, KIND.CLOSE);
        return finish(null);
    }
  }

  connect();
  return first;
}
