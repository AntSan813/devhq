/**
 * Peek's terminal attach (src/core/agents/hc-attach.ts) under seeded random
 * schedules, against the hc stand-in's `connect` (tests/standins/hc.ts): its
 * program lost and restarted, the core restarting, attaches refused or never
 * answered, slow replies, the orders hc's frames can come in (a loss, a
 * restart or the connection's end in the same read as an answer), his keys
 * (for the stream attached now, and for one gone), resizes, credit, its
 * program ending and his letting go. A seed fixes the schedule; the
 * processes' timing is the machine's. After each run the hold's invariants
 * are checked:
 *
 * - no live `hc connect` once it is over: one still opening as it ended is
 *   closed as it lands;
 * - never two attaches at once: the attaches it has asked and not heard back
 *   from, with the streams it holds open, are never more than one, and the
 *   stand-in never has two of its viewers at once;
 * - every key it is handed while it lasts either goes to the stream it was
 *   typed for, then and there, or is refused with a `dropped` note, never
 *   both and never neither; no byte reaches the terminal that wasn't one of
 *   them; once it is over, a key is neither;
 * - it always comes to rest attached or ended, once hc behaves;
 * - the page never goes from one stream to the next without a `waiting`
 *   between, the streams count up by one, and nothing is said after the end.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { hcAttach, type AttachNote, type Attachment } from "../src/core/agents/hc-attach";
import { HcConnection, KIND } from "../src/core/agents/hc-wire";
import { cleanupTmpDirs } from "./helpers";
import { eventually, makeStandins } from "./standins";
import type { HcFixture } from "./standins/hc";

afterEach(() => cleanupTmpDirs());

const ASK = { cols: 100, rows: 30, history: 100, display: { fg: null, bg: null, cursor: null, cell: null }, caller: null };
const BASE: HcFixture = { terminals: [{ address: "t1", argv: ["sh"], cwd: "/", keep: true }], screens: { t1: "$ " }, tagViewers: true };
const BACKOFF_MS = [5, 10, 20, 40, 80, 120];
const SHELL_WAIT_MS = [60, 120, 240];
const CALL_TIMEOUT_MS = 400;
const enc = new TextEncoder();
const dec = new TextDecoder();

/** mulberry32: a small seeded generator, so a seed names its schedule. */
function generator(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** What a schedule's step does to hc, or asks of the hold. */
const STEPS = [
  ["lose", 4], ["restart", 4], ["core", 3], ["refuse", 1], ["unavailable", 1], ["hang", 1], ["slowAttach", 2], ["slowSubscribe", 1],
  ["thenLose", 2], ["thenHangUp", 2], ["restartAsSubscribed", 1], ["restartAsRefused", 1], ["keys", 8], ["staleKeys", 2], ["resize", 1], ["credit", 1], ["exit", 1],
] as const;
type Step = (typeof STEPS)[number][0] | "detach";

/** One seed's run: what went wrong, each with the schedule that led to it. */
async function run(seed: number): Promise<string[]> {
  const random = generator(seed);
  const between = (lo: number, hi: number) => lo + Math.floor(random() * (hi - lo + 1));
  const total = STEPS.reduce((n, [, w]) => n + w, 0);
  const choose = (): Step => {
    let r = random() * total;
    for (const [name, w] of STEPS) if ((r -= w) < 0) return name;
    return "keys";
  };
  const st = makeStandins({ hc: BASE });
  const problems: string[] = [];
  const schedule: string[] = [];
  const problem = (what: string) => problems.push(what);

  // What the hold says.
  const notes: AttachNote[] = [];
  const firstOutput = new Map<number, string>();
  let over = false;
  const sink = {
    output(stream: number, bytes: Uint8Array) {
      const was = firstOutput.get(stream) ?? "";
      if (was.length < 1_000) firstOutput.set(stream, was + dec.decode(bytes));
    },
    note(n: AttachNote) {
      if (over) problem(`a note after the hold was over: ${JSON.stringify(n)}`);
      notes.push(n);
      if (n.kind === "ended") over = true;
    },
  };

  // What it does with its connections: attaches asked and not heard back from, streams open, keys sent.
  let asked = 0;
  const open = new Set<string>();
  let most = 0;
  const sent: string[] = [];
  let conns = 0;
  const measure = () => (most = Math.max(most, asked + open.size));
  function watch(c: HcConnection): void {
    const id = ++conns;
    const name = (channel: number) => `${id}:${channel}`;
    const forget = () => {
      for (const k of [...open]) if (k.startsWith(`${id}:`)) open.delete(k);
    };
    c.onEnd(forget);
    const call = c.call.bind(c);
    c.call = (<T,>(method: string, params?: Record<string, unknown>) => {
      const answer = call<T>(method, params);
      if (method !== "terminal.attach") return answer;
      asked++;
      measure();
      return answer.then(
        (reply) => {
          asked--;
          if (!c.isEnded) open.add(name((reply as { channel: number }).channel));
          measure();
          return reply;
        },
        (err) => {
          asked--;
          throw err;
        },
      );
    }) as typeof c.call;
    const send = c.send.bind(c);
    c.send = (channel, kind, payload) => {
      if (channel !== 0 && kind === KIND.DATA && payload) sent.push(dec.decode(payload));
      if (channel !== 0 && kind === KIND.CLOSE) open.delete(name(channel));
      send(channel, kind, payload);
    };
    const listen = c.listen.bind(c);
    c.listen = (channel, handler) =>
      listen(channel, (f) => {
        if (f.kind === KIND.CLOSE) open.delete(name(channel));
        handler(f);
      });
    const close = c.close.bind(c);
    c.close = () => {
      forget();
      close();
    };
  }

  const knob = (k: Pick<HcFixture, "attach" | "subscribe">) => st.script("hc", { ...BASE, ...k });
  const lastStream = () => notes.reduce((s, n) => (n.kind === "attached" ? n.stream : s), 0);
  const state = () => notes.filter((n) => n.kind === "attached" || n.kind === "waiting" || n.kind === "ended").at(-1)?.kind ?? null;
  const keys: { text: string; stream: number; sent: boolean }[] = [];
  let a: Attachment | null = null;

  function type(stream: number): void {
    const text = `k${seed}.${keys.length + 1};`;
    const before = { notes: notes.length, sent: sent.length };
    const wasOver = over;
    a!.passKeys(stream, enc.encode(text));
    const went = sent.length === before.sent + 1 && sent.at(-1) === text;
    const refused = notes.slice(before.notes).filter((n) => n.kind === "dropped" && n.stream === stream && n.bytes === text.length).length;
    keys.push({ text, stream, sent: went });
    if (sent.length > before.sent + (went ? 1 : 0)) problem(`key ${text}: more than its own bytes were sent`);
    if (wasOver && (went || refused)) problem(`key ${text} for stream ${stream}, after the hold was over: ${went ? "sent" : "refused"}`);
    if (!wasOver && (went ? 1 : 0) + refused !== 1) problem(`key ${text} for stream ${stream}: ${went ? "sent and refused" : refused ? `refused ${refused} times` : "neither sent nor refused"}`);
  }

  async function act(step: Step, n: number): Promise<void> {
    const once = `${seed}.${n}`;
    switch (step) {
      case "lose":
        return st.loseHcTerminal("t1");
      case "restart":
        return st.restartHcTerminal("t1");
      case "core":
        return st.restartHcCore();
      case "refuse":
        return knob({ attach: { fail: { kind: "internal", message: "the core is confused" }, once } });
      case "unavailable":
        return knob({ attach: { fail: { kind: "unavailable", message: "not back yet" }, once } });
      case "hang":
        return knob({ attach: { hang: true, once } });
      case "slowAttach":
        return knob({ attach: { delayMs: between(10, 150), once } });
      case "slowSubscribe":
        return knob({ subscribe: { delayMs: between(10, 150), once } });
      case "thenLose":
        return knob({ attach: { thenLose: true, once } });
      case "thenHangUp":
        return knob({ attach: { thenHangUp: true, once } });
      case "restartAsSubscribed":
        return knob({ subscribe: { restartAsSubscribed: true, once } });
      case "restartAsRefused":
        return knob({ attach: { restartAsRefused: true, once } });
      case "keys":
        for (let k = between(1, 3); k > 0; k--) type(lastStream());
        return;
      case "staleKeys":
        return type(Math.max(0, lastStream() - between(1, 2)));
      case "resize":
        return a!.resize(between(40, 200), between(10, 60));
      case "credit":
        return a!.credit(lastStream() - between(0, 1), between(1, 4_096));
      case "exit":
        return st.endHcTerminal("t1", { reason: "exited", exitCode: between(0, 3) });
      case "detach":
        over = true;
        return a!.detach();
    }
  }

  try {
    // Now and then hc misbehaves from the first attach on.
    if (random() < 0.25) {
      const first = choose();
      if (!["keys", "staleKeys", "resize", "credit"].includes(first)) {
        schedule.push(`(before) ${first}`);
        await act(first, 0);
      }
    }
    try {
      a = await hcAttach("t1", ASK, sink, {
        connect: async () => {
          const c = await HcConnection.open({ env: { ...process.env, ...st.env }, callTimeoutMs: CALL_TIMEOUT_MS });
          watch(c);
          return c;
        },
        backoffMs: BACKOFF_MS,
        shellWaitMs: SHELL_WAIT_MS,
      });
    } catch (err) {
      // Refused before it began, as its first attach may be: then it is over, and must have left nothing.
      schedule.push(`refused: ${(err as Error).message}`);
      over = true;
    }

    const steps = a ? between(4, 14) : 0;
    for (let n = 1; n <= steps && !over; n++) {
      const step: Step = random() < 0.04 ? "detach" : choose();
      schedule.push(step);
      await act(step, n);
      await Bun.sleep(between(0, 60));
    }

    // hc behaves from here on: no more misbehaving, and a lost program gets its new shell. The hold must come to rest.
    st.script("hc", BASE);
    const deadline = Date.now() + 8_000;
    let calm = 0;
    while (!over && Date.now() < deadline && calm < 4) {
      if (st.hc().terminals.find((t) => t.address === "t1")?.lost) st.restartHcTerminal("t1");
      calm = state() === "attached" ? calm + 1 : 0;
      await Bun.sleep(50);
    }
    if (!over && state() !== "attached") problem(`it came to rest neither attached nor ended: ${state()}`);

    if (a && !over) {
      // The positive control: a key for the stream attached now goes, and reaches that stream's viewer.
      type(lastStream());
      const text = keys.at(-1)!.text;
      if (!(await eventually(() => st.calls("hc").some((c) => c.typed === text), 3_000))) problem(`its last key, ${text}, never reached the terminal`);
      over = true;
      a.detach();
    }

    // Over: every connection it opened is closed, and one that was still opening as it ended is closed as it lands.
    if (!(await eventually(() => st.liveConnects().length === 0, 4_000))) problem(`${st.liveConnects().length} hc connect still running once it was over`);
    await Bun.sleep(300);
    if (!(await eventually(() => st.liveConnects().length === 0, 3_000))) problem(`${st.liveConnects().length} hc connect running a while after it was over`);

    // Never two attaches at once, as it saw them and as the core did.
    if (most > 1) problem(`${most} attaches at once, asked or open`);
    const viewers = new Set<string>();
    let mostViewers = 0;
    for (const c of st.calls("hc")) {
      if (typeof c.attached === "string") viewers.add(String(c.viewer));
      if (typeof c.detached === "string") viewers.delete(c.detached);
      mostViewers = Math.max(mostViewers, viewers.size);
    }
    if (mostViewers > 1) problem(`the core had ${mostViewers} of its viewers at once`);

    // Each key that reached the terminal was one it sent, for the stream it was typed for.
    const viewerOf = (stream: number) => /\[viewer (\d+:\d+)\]/.exec(firstOutput.get(stream) ?? "")?.[1];
    for (const c of st.calls("hc").filter((x) => typeof x.typed === "string")) {
      const key = keys.find((k) => k.text === c.typed);
      if (!key) problem(`${JSON.stringify(c.typed)} reached the terminal, and no key of his was that`);
      else if (!key.sent) problem(`key ${key.text} reached the terminal, though it was refused`);
      else if (viewerOf(key.stream) !== c.viewer) problem(`key ${key.text}, typed for stream ${key.stream} (viewer ${viewerOf(key.stream)}), reached viewer ${String(c.viewer)}`);
    }

    // What the page was told: streams count up by one, and a new one only after a wait.
    const streams = notes.flatMap((n) => (n.kind === "attached" ? [n.stream] : []));
    if (streams.some((s, i) => s !== i + 1)) problem(`streams ${streams.join(",")}`);
    const told = notes.filter((n) => n.kind === "attached" || n.kind === "waiting").map((n) => n.kind);
    if (told.some((k, i) => k === "attached" && told[i - 1] === "attached")) problem(`a new stream with no wait between: ${told.join(",")}`);
  } catch (err) {
    problem(`the run threw: ${(err as Error).stack ?? err}`);
  } finally {
    if (a && !over) a.detach();
  }
  return problems.map((p) => `seed ${seed}: ${p}\n  schedule: ${schedule.join(", ")}\n  notes: ${notes.map((n) => n.kind + ("stream" in n ? n.stream : "why" in n ? `(${n.why})` : "reason" in n ? `(${n.reason})` : "")).join(", ")}`);
}

/** Runs `seeds` with at most `width` at once: the stand-in's connects are processes, and the machine has few cores. */
async function runAll(seeds: number[], width: number): Promise<string[]> {
  const queue = [...seeds];
  const out: string[] = [];
  await Promise.all(
    Array.from({ length: width }, async () => {
      for (let seed = queue.shift(); seed !== undefined; seed = queue.shift()) out.push(...(await run(seed)));
    }),
  );
  return out;
}

describe("the hold under seeded random schedules: lost, restarted, the core restarting, attaches refused, slow replies, his keys and his letting go (S3-fix5)", () => {
  const BATCH = 50;
  for (let from = 1; from <= 300; from += BATCH) {
    test(`seeds ${from} to ${from + BATCH - 1}: every invariant holds`, async () => {
      const failures = await runAll(Array.from({ length: BATCH }, (_, i) => from + i), 8);
      expect(failures).toEqual([]);
    }, 180_000);
  }
});
