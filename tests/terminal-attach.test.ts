/**
 * Peek's terminal through hc (ui-spec 2.6.1; impl/verified-facts.md, "hc
 * attach"): the attachment against the stand-in core, which speaks hc's
 * framed protocol over `hc connect` (tests/standins/hc.ts). The real core
 * is checked by scripts/hc-smoke.ts, never by the suite.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { BACKOFF_MS, closeReason, hcAttach, type AttachNote, type Attachment } from "../src/core/agents/hc-attach";
import { CALL_TIMEOUT_MS, HcConnection, STREAM_WINDOW } from "../src/core/agents/hc-wire";
import { hcTerminal } from "../src/core/agents/terminal-hc";
import type { TerminalRef } from "../src/core/agents/terminal";
import { cleanupTmpDirs } from "./helpers";
import { eventually, makeStandins, type Standins } from "./standins";
import type { HcFixture } from "./standins/hc";

afterEach(() => cleanupTmpDirs());

const ASK = { cols: 100, rows: 30, history: 1000, display: { fg: "#eaf2f5", bg: "#10181c", cursor: "#f5e8b4", cell: [8, 17] as [number, number] }, caller: null };
const T1: TerminalRef = { machine: null, id: "t1" };

/** A sink that keeps what it is handed: the bytes per stream, and the notes. */
function sink() {
  const out = new Map<number, Uint8Array[]>();
  const notes: AttachNote[] = [];
  return {
    out,
    notes,
    text: (stream: number) => new TextDecoder().decode(Buffer.concat(out.get(stream) ?? [])),
    bytes: (stream: number) => (out.get(stream) ?? []).reduce((n, b) => n + b.length, 0),
    sink: {
      output(stream: number, bytes: Uint8Array) {
        out.set(stream, [...(out.get(stream) ?? []), bytes]);
      },
      note(n: AttachNote) {
        notes.push(n);
      },
    },
  };
}

const SHELL: HcFixture = { terminals: [{ address: "t1", argv: ["env", "--", "bash"], cwd: "/w" }], screens: { t1: "spike$ ls\nnotes.txt\nspike$ " } };

function rig(fixture: HcFixture = SHELL, backoffMs?: number[]) {
  const standins = makeStandins({ hc: fixture });
  return { standins, terminal: hcTerminal({ env: { ...process.env, ...standins.env }, ...(backoffMs ? { backoffMs } : {}) }) };
}

const live: Attachment[] = [];
afterEach(() => {
  for (const a of live.splice(0)) a.detach();
});
async function attach(r: ReturnType<typeof rig>, s: ReturnType<typeof sink>, ask = ASK): Promise<Attachment> {
  const a = await r.terminal.attach!(T1, ask, s.sink);
  live.push(a);
  return a;
}
const connects = (st: Standins) => st.calls("hc").filter((c) => c.argv[0] === "connect");

describe("attaching (T1, T3, T4)", () => {
  test("attaches with resumed, his size, the history and the display facts; the first paint is CAN, a reset and the screen", async () => {
    const r = rig();
    const s = sink();
    await attach(r, s);
    expect(s.notes[0]).toEqual({ kind: "attached", stream: 1, cols: 100, rows: 30 });
    expect(connects(r.standins).find((c) => c.attached)).toMatchObject({ attached: "t1", cols: 100, rows: 30, resumed: true, history: 1000, caller: null });
    expect(await eventually(() => s.text(1).includes("notes.txt"))).toBe(true);
    expect(s.text(1).startsWith("\x18\x1b[!p")).toBe(true);
  });

  test("his keys reach the program, and what it prints comes back", async () => {
    const r = rig();
    const s = sink();
    const a = await attach(r, s);
    a.passKeys(1, new TextEncoder().encode("echo hi\r"));
    expect(await eventually(() => connects(r.standins).some((c) => c.typed === "echo hi\r"))).toBe(true);
    expect(await eventually(() => s.text(1).includes("echo hi\r\n"))).toBe(true);
  });

  test("resizing sets the terminal's size, and the size event says so", async () => {
    const r = rig();
    const s = sink();
    const a = await attach(r, s);
    a.focus(true);
    a.resize(120, 40);
    expect(await eventually(() => s.notes.some((n) => n.kind === "size" && n.cols === 120 && n.rows === 40))).toBe(true);
    expect(r.standins.hc().terminals[0]).toMatchObject({ cols: 120, rows: 40 });
  });

  test("letting go gives the size back: to the viewer active before, or to the headless size with none (T4, as the core's rule says)", async () => {
    const r = rig();
    // Another viewer (Herdr's pane, say) at 80x24, active first.
    const herdr = await attach(r, sink(), { ...ASK, cols: 80, rows: 24 });
    herdr.focus(true);
    expect(await eventually(() => r.standins.hc().terminals[0].cols === 80)).toBe(true);
    const peek = await attach(r, sink());
    // Attaching with resumed takes nothing from the active viewer.
    await Bun.sleep(150);
    expect(r.standins.hc().terminals[0]).toMatchObject({ cols: 80, rows: 24 });
    peek.focus(true);
    peek.resize(100, 30);
    expect(await eventually(() => r.standins.hc().terminals[0].cols === 100)).toBe(true);
    peek.detach();
    expect(await eventually(() => r.standins.hc().terminals[0].cols === 80 && r.standins.hc().terminals[0].rows === 24)).toBe(true);
    herdr.detach();
    expect(await eventually(() => r.standins.hc().terminals[0].cols === 200 && r.standins.hc().terminals[0].rows === 120)).toBe(true);
  });

  test("the program keeps running after a detach, and nothing more is heard", async () => {
    const r = rig();
    const s = sink();
    const a = await attach(r, s);
    a.detach();
    await Bun.sleep(200);
    expect(r.standins.hc().terminals[0].state).toBe("live");
    expect(s.notes.filter((n) => n.kind !== "attached")).toEqual([]);
  });

  test("a finished terminal, one that isn't there, and the terminal devhq runs in are refused, as hc refuses them", async () => {
    const r = rig({ terminals: [{ address: "t1", argv: ["sh"], cwd: "/" }, { address: "t2", argv: ["sh"], cwd: "/", state: "finished", exit_code: 0 }] });
    const s = sink();
    await expect(r.terminal.attach!({ machine: null, id: "t2" }, ASK, s.sink)).rejects.toMatchObject({ code: "HC_FINISHED" });
    await expect(r.terminal.attach!({ machine: null, id: "t9" }, ASK, s.sink)).rejects.toMatchObject({ code: "HC_NOT_FOUND" });
    await expect(r.terminal.attach!(T1, { ...ASK, caller: "t1" }, s.sink)).rejects.toMatchObject({ code: "HC_REFUSED" });
    // Each refusal let its connection go.
    await Bun.sleep(150);
    expect(r.standins.hc().viewers ?? []).toEqual([]);
  });
});

describe("flow control, end to end (decision 6)", () => {
  test("hc sends a stream's window and waits; credit for what was taken in lets the rest through; credit for an old stream is dropped", async () => {
    const big = "x".repeat(600_000);
    const r = rig({ terminals: [{ address: "t1", argv: ["sh"], cwd: "/" }], screens: { t1: big } });
    const s = sink();
    const a = await attach(r, s);
    expect(await eventually(() => s.bytes(1) === STREAM_WINDOW)).toBe(true);
    await Bun.sleep(200);
    expect(s.bytes(1)).toBe(STREAM_WINDOW);
    // A credit naming a stream that isn't this one's is no credit.
    a.credit(7, STREAM_WINDOW);
    await Bun.sleep(150);
    expect(s.bytes(1)).toBe(STREAM_WINDOW);
    a.credit(1, STREAM_WINDOW);
    expect(await eventually(() => s.bytes(1) > STREAM_WINDOW)).toBe(true);
    // Never more than the window beyond what was credited.
    await Bun.sleep(150);
    expect(s.bytes(1)).toBe(2 * STREAM_WINDOW);
    a.credit(1, 10 * STREAM_WINDOW);
    expect(await eventually(() => s.text(1).length > 600_000)).toBe(true);
  });
});

describe("ending and coming back (decision 10)", () => {
  test("its program ending ends the stream with hc's reason, after the output it had", async () => {
    const r = rig();
    const s = sink();
    await attach(r, s);
    r.standins.hcOutput("t1", "bye\r\n");
    r.standins.endHcTerminal("t1", { reason: "exited", exitCode: 3 });
    expect(await eventually(() => s.notes.some((n) => n.kind === "ended"))).toBe(true);
    expect(s.notes.at(-1)).toEqual({ kind: "ended", reason: "exited", exitCode: 3, signal: null });
    expect(s.text(1)).toContain("bye");
  });

  test("a lost program waits for its new shell, then attaches again on hc's restarted, with a fresh paint on a new stream", async () => {
    const r = rig();
    const s = sink();
    await attach(r, s);
    r.standins.loseHcTerminal("t1");
    expect(await eventually(() => s.notes.some((n) => n.kind === "waiting" && n.why === "lost"))).toBe(true);
    r.standins.restartHcTerminal("t1", "fresh$ ");
    expect(await eventually(() => s.notes.some((n) => n.kind === "attached" && n.stream === 2))).toBe(true);
    expect(await eventually(() => s.text(2).includes("fresh$"))).toBe(true);
    expect(s.notes.some((n) => n.kind === "ended")).toBe(false);
  });

  test("keys typed for a stream that is no longer attached reach no new shell: only keys for the stream attached now go (S3-fix4 #5)", async () => {
    const r = rig();
    const s = sink();
    const a = await attach(r, s);
    r.standins.loseHcTerminal("t1");
    expect(await eventually(() => s.notes.some((n) => n.kind === "waiting" && n.why === "lost"))).toBe(true);
    // Typed while it waited: there is no stream to take it.
    a.passKeys(1, new TextEncoder().encode("while lost\r"));
    r.standins.restartHcTerminal("t1", "fresh$ ");
    expect(await eventually(() => s.notes.some((n) => n.kind === "attached" && n.stream === 2))).toBe(true);
    // Typed for the lost program, arriving after the new shell attached: dropped. For the new stream: it goes.
    a.passKeys(1, new TextEncoder().encode("rm -rf build\r"));
    a.passKeys(2, new TextEncoder().encode("ls\r"));
    expect(await eventually(() => connects(r.standins).some((c) => c.typed === "ls\r"))).toBe(true);
    await Bun.sleep(150);
    expect(connects(r.standins).filter((c) => c.typed !== undefined).map((c) => c.typed)).toEqual(["ls\r"]);
  });

  test("a lost program killed before its new shell came ends the stream", async () => {
    const r = rig();
    const s = sink();
    await attach(r, s);
    r.standins.loseHcTerminal("t1");
    expect(await eventually(() => s.notes.some((n) => n.kind === "waiting"))).toBe(true);
    r.standins.endHcTerminal("t1", { reason: "killed", signal: 9 });
    expect(await eventually(() => s.notes.some((n) => n.kind === "ended"))).toBe(true);
    expect(s.notes.at(-1)).toMatchObject({ kind: "ended", reason: "killed" });
  });

  test("the core going away is tried again with backoff: it subscribes and attaches afresh, and his keys reach the program again", async () => {
    const r = rig(SHELL, [20, 50, 100]);
    const s = sink();
    const a = await attach(r, s);
    r.standins.restartHcCore();
    expect(await eventually(() => s.notes.some((n) => n.kind === "waiting" && n.why === "herdr"))).toBe(true);
    expect(await eventually(() => s.notes.some((n) => n.kind === "attached" && n.stream === 2))).toBe(true);
    expect(connects(r.standins).filter((c) => c.attached).length).toBe(2);
    a.passKeys(2, new TextEncoder().encode("again\r"));
    expect(await eventually(() => connects(r.standins).some((c) => c.typed === "again\r"))).toBe(true);
  });

  test("a core that doesn't come back ends the stream once the backoff is spent", async () => {
    const r = rig(SHELL, [20, 20]);
    const s = sink();
    await attach(r, s);
    r.standins.script("hc", { terminals: [], fail: { kind: "unavailable", message: "the core isn't answering" } });
    r.standins.restartHcCore();
    expect(await eventually(() => s.notes.some((n) => n.kind === "ended"))).toBe(true);
    expect(s.notes.at(-1)).toEqual({ kind: "ended", reason: "unreachable", exitCode: null, signal: null });
  });

  test("the backoff tries for about half a minute", () => {
    const total = BACKOFF_MS.reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThan(20_000);
    expect(total).toBeLessThan(40_000);
  });

  test("CLOSE's reason: hc's JSON; no finish time is a lost program; empty is a stream closed", () => {
    const enc = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));
    expect(closeReason(enc({ reason: "exited", exit_code: 7, signal: null, finished_ms: 1 }))).toEqual({ kind: "ended", reason: "exited", exitCode: 7, signal: null });
    expect(closeReason(enc({ reason: "killed", exit_code: null, signal: 1, finished_ms: 1 }))).toEqual({ kind: "ended", reason: "killed", exitCode: null, signal: 1 });
    expect(closeReason(enc({ reason: "signaled", exit_code: null, signal: 9, finished_ms: null }))).toBeNull();
    expect(closeReason(new Uint8Array())).toEqual({ kind: "ended", reason: "closed", exitCode: null, signal: null });
  });
});

/**
 * An attachment made straight with hcAttach, so a test can hold back the connection a reconnect opens (`opened`), or
 * change what a connection hands it (`wrap`).
 */
function direct(
  r: ReturnType<typeof rig>,
  s: ReturnType<typeof sink>,
  o: { backoffMs?: number[]; shellWaitMs?: number[]; opened?: (n: number) => Promise<void> | void; callTimeoutMs?: number; wrap?: (c: HcConnection) => void } = {},
) {
  let n = 0;
  return hcAttach("t1", ASK, s.sink, {
    connect: async () => {
      const c = await HcConnection.open({ env: { ...process.env, ...r.standins.env }, ...(o.callTimeoutMs ? { callTimeoutMs: o.callTimeoutMs } : {}) });
      o.wrap?.(c);
      await o.opened?.(++n);
      return c;
    },
    ...(o.backoffMs ? { backoffMs: o.backoffMs } : {}),
    ...(o.shellWaitMs ? { shellWaitMs: o.shellWaitMs } : {}),
  }).then((a) => (live.push(a), a));
}

/**
 * A connection that hands over each terminal.attach answer only once it has ended, when it ends soon after: the order
 * the attachment sees when the core's end comes in the same read as its answer, since a reply is settled a turn after
 * the frames read with it.
 */
function endBeforeAttachReply(c: HcConnection): void {
  const call = c.call.bind(c);
  c.call = (<T,>(method: string, params?: Record<string, unknown>) => {
    const answer = call<T>(method, params);
    if (method !== "terminal.attach") return answer;
    const ended = () => eventually(() => c.isEnded, 300);
    return answer.then(
      async (v) => (await ended(), v),
      async (err) => {
        await ended();
        throw err;
      },
    );
  }) as typeof c.call;
}

describe("every hc connect it opens is closed when the hold ends, whatever ends it (S3-fix4 #2)", () => {
  const attachedCount = (st: Standins) => connects(st).filter((c) => c.attached).length;

  test("a connection that opens after he let go is closed as it lands, and attaches nothing", async () => {
    const r = rig();
    const s = sink();
    let opened = 0;
    let release!: () => void;
    const heldBack = new Promise<void>((resolve) => (release = resolve));
    const a = await direct(r, s, { backoffMs: [20], opened: (n) => ((opened = n), n === 2 ? heldBack : undefined) });
    r.standins.restartHcCore();
    // The core went; the try at it has its connection open, not yet handed back.
    expect(await eventually(() => opened === 2)).toBe(true);
    a.detach();
    release();
    expect(await eventually(() => r.standins.liveConnects().length === 0, 3_000)).toBe(true);
    await Bun.sleep(200);
    expect(attachedCount(r.standins)).toBe(1);
  });

  test("an attach refused for a reason it doesn't know, while trying again, closes that try's connection: none are left once it gives up", async () => {
    const r = rig(SHELL, [20, 20, 20]);
    const s = sink();
    await attach(r, s);
    r.standins.script("hc", { ...SHELL, attach: { fail: { kind: "internal", message: "the core is confused" } } });
    r.standins.restartHcCore();
    expect(await eventually(() => s.notes.some((n) => n.kind === "ended"))).toBe(true);
    expect(s.notes.at(-1)).toEqual({ kind: "ended", reason: "unreachable", exitCode: null, signal: null });
    // Three tries, three connections, each closed.
    expect(connects(r.standins).filter((c) => typeof c.pid === "number")).toHaveLength(4);
    expect(await eventually(() => r.standins.liveConnects().length === 0, 3_000)).toBe(true);
  });

  test("two restarts heard while it attaches again make one attach: no second stream left open behind the first", async () => {
    const r = rig();
    const s = sink();
    await attach(r, s);
    r.standins.loseHcTerminal("t1");
    expect(await eventually(() => s.notes.some((n) => n.kind === "waiting" && n.why === "lost"))).toBe(true);
    r.standins.restartHcTerminal("t1", "fresh$ ");
    r.standins.restartHcTerminal("t1");
    expect(await eventually(() => s.notes.some((n) => n.kind === "attached" && n.stream === 2))).toBe(true);
    await Bun.sleep(300);
    expect(s.notes.filter((n) => n.kind === "attached").map((n) => (n as { stream: number }).stream)).toEqual([1, 2]);
    expect(attachedCount(r.standins)).toBe(2);
    expect((r.standins.hc().viewers ?? []).filter((v) => v.terminal === "t1")).toHaveLength(1);
  });

  test("a restart heard in the same read as the attach it refused is not missed: it attaches at once", async () => {
    const r = rig({ ...SHELL, terminals: [{ ...SHELL.terminals![0], lost: true }], attach: { restartAsRefused: true } });
    const s = sink();
    await direct(r, s);
    expect(await eventually(() => s.notes.some((n) => n.kind === "attached"), 3_000)).toBe(true);
    expect(s.notes.filter((n) => n.kind === "attached").map((n) => (n as { stream: number }).stream)).toEqual([1]);
  });

  test("a core that keeps going away after it came back runs out of tries, as one that stays away does; its last connection is closed", async () => {
    const r = rig(SHELL, [20, 20, 20]);
    const s = sink();
    await attach(r, s);
    for (let flap = 1; flap <= 3; flap++) {
      r.standins.restartHcCore();
      expect(await eventually(() => s.notes.some((n) => n.kind === "attached" && n.stream === flap + 1))).toBe(true);
    }
    r.standins.restartHcCore();
    expect(await eventually(() => s.notes.some((n) => n.kind === "ended"))).toBe(true);
    expect(s.notes.at(-1)).toEqual({ kind: "ended", reason: "unreachable", exitCode: null, signal: null });
    expect(await eventually(() => r.standins.liveConnects().length === 0, 3_000)).toBe(true);
  });

  test("a call Herdr never answers fails in its time, and its connection goes with it", async () => {
    const r = rig({ ...SHELL, attach: { hang: true } });
    const s = sink();
    const began = Date.now();
    await expect(direct(r, s, { callTimeoutMs: 300 })).rejects.toMatchObject({ code: "HC_TIMEOUT" });
    expect(Date.now() - began).toBeLessThan(5_000);
    expect(await eventually(() => r.standins.liveConnects().length === 0, 3_000)).toBe(true);
    expect(CALL_TIMEOUT_MS).toBe(10_000);
  });

  test("the plain ways it ends leave no connection: let go, its program ending, a refused first attach", async () => {
    const r = rig();
    const a = await attach(r, sink());
    a.detach();
    const ended = sink();
    await attach(r, ended);
    r.standins.endHcTerminal("t1", { reason: "exited", exitCode: 0 });
    expect(await eventually(() => ended.notes.some((n) => n.kind === "ended"))).toBe(true);
    await expect(r.terminal.attach!({ machine: null, id: "t9" }, ASK, sink().sink)).rejects.toMatchObject({ code: "HC_NOT_FOUND" });
    expect(await eventually(() => r.standins.liveConnects().length === 0, 3_000)).toBe(true);
  });
});

describe("one state machine per hold: the orders hc's frames can come in (S3-fix5, the review of S3-fix4)", () => {
  const streams = (s: ReturnType<typeof sink>) => s.notes.flatMap((n) => (n.kind === "attached" ? [n.stream] : []));
  const viewers = (st: Standins) => (st.hc().viewers ?? []).filter((v) => v.terminal === "t1");
  const attaches = (st: Standins) => connects(st).filter((c) => c.attached).length;
  const opened = (st: Standins) => connects(st).filter((c) => typeof c.pid === "number").length;

  test("a restart heard as it subscribes again, once the core came back, makes one attach, not two (#1)", async () => {
    const r = rig({ ...SHELL, subscribe: { restartAsSubscribed: true } }, [20]);
    const s = sink();
    await attach(r, s);
    r.standins.loseHcTerminal("t1");
    expect(await eventually(() => s.notes.some((n) => n.kind === "waiting" && n.why === "lost"))).toBe(true);
    // The core restarts while the program waits for its new shell; subscribing again, the restart comes in the same read as the reply.
    r.standins.restartHcCore();
    expect(await eventually(() => streams(s).includes(2))).toBe(true);
    await Bun.sleep(300);
    expect(streams(s)).toEqual([1, 2]);
    expect(attaches(r.standins)).toBe(2);
    expect(viewers(r.standins)).toHaveLength(1);
  });

  test("an attach refused as not back yet, on a connection that ends just after, tries again: it never waits on a dead connection (#2)", async () => {
    const r = rig();
    const s = sink();
    await direct(r, s, { backoffMs: [20, 20, 20, 20], wrap: endBeforeAttachReply });
    r.standins.loseHcTerminal("t1");
    expect(await eventually(() => s.notes.some((n) => n.kind === "waiting" && n.why === "lost"))).toBe(true);
    r.standins.script("hc", { ...SHELL, attach: { thenHangUp: true, once: "refused-then-gone" } });
    r.standins.restartHcCore();
    // The try after the core came back is refused (still lost) and its connection ends at once: another try follows.
    expect(await eventually(() => opened(r.standins) >= 3)).toBe(true);
    r.standins.restartHcTerminal("t1", "fresh$ ");
    expect(await eventually(() => streams(s).includes(2))).toBe(true);
  });

  test("a program lost and restarted in the same read as the attach that reached it is attached again: the restart isn't swallowed (#3)", async () => {
    const r = rig({ ...SHELL, attach: { thenLose: true, once: "lost-as-attached" } });
    const s = sink();
    await attach(r, s);
    expect(await eventually(() => streams(s).includes(2), 3_000)).toBe(true);
    await Bun.sleep(200);
    expect(streams(s)).toEqual([1, 2]);
    expect(viewers(r.standins)).toHaveLength(1);
  });

  test("a connection that ends just after the core came back and attached again says so: the page waits through the backoff, and a key meanwhile is refused with a note (#5)", async () => {
    const r = rig();
    const s = sink();
    const a = await direct(r, s, { backoffMs: [20, 600, 20], wrap: endBeforeAttachReply });
    r.standins.script("hc", { ...SHELL, attach: { thenHangUp: true, once: "attached-then-gone" } });
    r.standins.restartHcCore();
    // The try after the core came back attaches, and its connection ends at once: once that is read, it is backing off.
    expect(await eventually(() => opened(r.standins) === 2 && r.standins.liveConnects().length === 0)).toBe(true);
    await Bun.sleep(150);
    expect(s.notes.at(-1)).toEqual({ kind: "waiting", why: "herdr" });
    // Typed for the last stream it heard of, during the backoff: not sent, and said so.
    const last = streams(s).at(-1)!;
    a.passKeys(last, new TextEncoder().encode("into nothing\r"));
    expect(s.notes.at(-1)).toEqual({ kind: "dropped", stream: last, bytes: 13 });
    expect(await eventually(() => opened(r.standins) === 3 && s.notes.at(-1)?.kind === "attached")).toBe(true);
    // No stream followed another without a wait between them, and nothing was typed.
    const kinds = s.notes.filter((n) => n.kind === "attached" || n.kind === "waiting").map((n) => n.kind);
    expect(kinds.some((k, i) => k === "attached" && kinds[i - 1] === "attached")).toBe(false);
    expect(connects(r.standins).filter((c) => c.typed !== undefined)).toEqual([]);
  });
});

describe("what never reaches a terminal (W22, N1)", () => {
  test("FOCUS, RESIZE and CREDIT carry no input, and AUTOMATIC_INPUT is never sent", async () => {
    const r = rig();
    const s = sink();
    const a = await attach(r, s);
    a.focus(true);
    a.focus(false);
    a.resize(90, 20);
    a.credit(1, 10);
    await Bun.sleep(200);
    const calls = connects(r.standins);
    expect(calls.filter((c) => c.typed !== undefined)).toEqual([]);
    expect(calls.filter((c) => c.automatic !== undefined)).toEqual([]);
    expect(calls.filter((c) => c.focus !== undefined).map((c) => c.focus)).toEqual([true, false]);
  });
});
