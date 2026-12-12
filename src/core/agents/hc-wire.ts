/**
 * hc's framed protocol over `hc connect`, as hc 0.1.21 documents it
 * (herdr-core schema/README.md, "Framed mode") and the spike checked it
 * against the real core (impl/verified-facts.md, "hc attach"):
 *
 *   [channel u32 LE][kind u8][len u32 LE][payload]   payload ≤ 16 MiB
 *
 * `hc connect` copies its stdin and stdout to the core's socket unchanged.
 * The connection starts in plain mode: a `hello` with `framed: true` gets
 * its reply as one plain line, and every byte after it is frames. Channel 0
 * carries JSON-RPC both ways as DATA; an attach or an events subscription
 * gets a stream channel of its own, credited by the bytes its reader has
 * taken in.
 *
 * Nothing here types into a terminal. A stream channel's DATA is sent only
 * by the attachment's passKeys (hc-attach.ts), with bytes his own socket
 * sent; AUTOMATIC_INPUT is named for reading frames and never sent.
 */
import type { Subprocess } from "bun";
import { DevhqError } from "../../ui";

export const KIND = { DATA: 0, CREDIT: 1, CLOSE: 2, RESIZE: 3, FOCUS: 4, FACTS: 5, AUTOMATIC_INPUT: 6 } as const;
const HEADER = 9;
export const MAX_PAYLOAD = 16 << 20;
/** The credit a stream starts with: the core sends this much before it waits for CREDIT. */
export const STREAM_WINDOW = 256 << 10;

export interface Frame {
  channel: number;
  kind: number;
  payload: Uint8Array;
}

export function encodeFrame(channel: number, kind: number, payload: Uint8Array = new Uint8Array()): Uint8Array {
  const out = new Uint8Array(HEADER + payload.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, channel, true);
  view.setUint8(4, kind);
  view.setUint32(5, payload.length, true);
  out.set(payload, HEADER);
  return out;
}

export function u32le(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
}

export const readU32 = (p: Uint8Array): number => new DataView(p.buffer, p.byteOffset, p.byteLength).getUint32(0, true);

export function sizePayload(cols: number, rows: number): Uint8Array {
  const b = new Uint8Array(4);
  const v = new DataView(b.buffer);
  v.setUint16(0, cols, true);
  v.setUint16(2, rows, true);
  return b;
}

export function readSize(p: Uint8Array): { cols: number; rows: number } {
  const v = new DataView(p.buffer, p.byteOffset, p.byteLength);
  return { cols: v.getUint16(0, true), rows: v.getUint16(2, true) };
}

/** Splits a byte stream into frames; the bytes of a frame not yet whole wait for the next push. */
export class FrameSplitter {
  private buf = new Uint8Array(0);

  push(chunk: Uint8Array): Frame[] {
    const joined = new Uint8Array(this.buf.length + chunk.length);
    joined.set(this.buf);
    joined.set(chunk, this.buf.length);
    const frames: Frame[] = [];
    let at = 0;
    while (joined.length - at >= HEADER) {
      const view = new DataView(joined.buffer, joined.byteOffset + at, HEADER);
      const len = view.getUint32(5, true);
      if (len > MAX_PAYLOAD) throw new Error(`a frame of ${len} bytes is over hc's ${MAX_PAYLOAD}`);
      if (joined.length - at < HEADER + len) break;
      frames.push({ channel: view.getUint32(0, true), kind: view.getUint8(4), payload: joined.slice(at + HEADER, at + HEADER + len) });
      at += HEADER + len;
    }
    this.buf = joined.slice(at);
    return frames;
  }
}

/** hc's error for a call, in devhq's shape: HC_<KIND>, with hc's message and hint. */
export function rpcError(method: string, error: { message?: string; data?: { kind?: string; hint?: string | null } } | undefined): DevhqError {
  const kind = error?.data?.kind ?? "unknown";
  const hint = error?.data?.hint;
  return new DevhqError(`Herdr's ${method} failed: ${error?.message ?? kind}`, `HC_${kind.toUpperCase()}`, hint ? { hint } : undefined);
}

type ChannelHandler = (frame: Frame) => void;

/** How long a call may go unanswered before it fails (HC_TIMEOUT): a core that stopped answering never holds a caller up. */
export const CALL_TIMEOUT_MS = 10_000;

export interface ConnectOptions {
  /** The hc to run (default: `hc` on PATH). */
  bin?: string;
  /** Its environment: the login's, so it finds the user's core. */
  env?: NodeJS.ProcessEnv;
  /** How long hello may take (default 10 s). */
  timeoutMs?: number;
  /** How long each call may take (default CALL_TIMEOUT_MS). */
  callTimeoutMs?: number;
}

/**
 * One `hc connect` in framed mode. `onEnd` hears once that its output
 * ended: the core went away (it restarted, or stopped), or close() was
 * called. Every stream on it ended with it; the programs keep running.
 */
export class HcConnection {
  private nextId = 1;
  private waiting = new Map<number, { method: string; resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private handlers = new Map<number, ChannelHandler>();
  /** Frames for a channel nobody listens on yet: an attach's first paint can arrive in the same read as its reply. */
  private early = new Map<number, Frame[]>();
  private ended = false;
  /** close() was called: nothing more is written. */
  private closing = false;
  private endListeners: (() => void)[] = [];

  private constructor(
    private proc: Subprocess<"pipe", "pipe", "pipe">,
    private callTimeoutMs: number,
  ) {}

  static async open(o: ConnectOptions = {}): Promise<HcConnection> {
    const bin = o.bin ?? "hc";
    let proc: Subprocess<"pipe", "pipe", "pipe">;
    try {
      proc = Bun.spawn([bin, "connect"], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: o.env ?? process.env });
    } catch (err) {
      throw new DevhqError(`Couldn't run ${bin}: ${(err as Error).message}`, "HC_NOT_INSTALLED", { hint: "Install Herdr, so its command hc is on the PATH." });
    }
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 0, method: "hello", params: { framed: true, generation: 1 } }) + "\n");
    proc.stdin.flush();
    const reader = proc.stdout.getReader();
    const timer = setTimeout(() => proc.kill(), o.timeoutMs ?? 10_000);
    try {
      let pending = new Uint8Array(0);
      for (;;) {
        const { value, done } = await reader.read();
        if (done) throw new DevhqError(`Herdr's hc connect ended before it said hello: ${(await new Response(proc.stderr).text()).trim() || "it printed nothing"}`, "HC_CONNECT");
        const joined = new Uint8Array(pending.length + value.length);
        joined.set(pending);
        joined.set(value, pending.length);
        const nl = joined.indexOf(10);
        if (nl < 0) {
          pending = joined;
          continue;
        }
        const reply = JSON.parse(new TextDecoder().decode(joined.slice(0, nl))) as { result?: { framed?: boolean }; error?: Parameters<typeof rpcError>[1] };
        if (reply.error) throw rpcError("hello", reply.error);
        if (reply.result?.framed !== true) throw new DevhqError("Herdr's hc connect didn't switch to framed mode.", "HC_CONNECT");
        const conn = new HcConnection(proc, o.callTimeoutMs ?? CALL_TIMEOUT_MS);
        void conn.pump(reader, joined.slice(nl + 1));
        return conn;
      }
    } catch (err) {
      proc.kill();
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  private async pump(reader: ReadableStreamDefaultReader<Uint8Array>, first: Uint8Array): Promise<void> {
    const splitter = new FrameSplitter();
    try {
      let chunk: Uint8Array = first;
      for (;;) {
        for (const f of splitter.push(chunk)) this.dispatch(f);
        const { value, done } = await reader.read();
        if (done) break;
        chunk = value;
      }
    } catch {
      // A frame that broke the protocol, or a read that failed: the connection is over either way.
    } finally {
      this.ended = true;
      for (const w of this.waiting.values()) w.reject(new DevhqError(`Herdr's ${w.method} got no answer: the connection ended.`, "HC_CONNECTION_ENDED"));
      this.waiting.clear();
      for (const l of this.endListeners.splice(0)) l();
      this.proc.kill();
    }
  }

  private dispatch(f: Frame): void {
    if (f.channel === 0) {
      if (f.kind !== KIND.DATA) return;
      const msg = JSON.parse(new TextDecoder().decode(f.payload)) as { id?: number; result?: unknown; error?: Parameters<typeof rpcError>[1] };
      const w = typeof msg.id === "number" ? this.waiting.get(msg.id) : undefined;
      if (!w) return;
      this.waiting.delete(msg.id!);
      if (msg.error) w.reject(rpcError(w.method, msg.error));
      else w.resolve(msg.result);
      return;
    }
    const h = this.handlers.get(f.channel);
    if (h) h(f);
    else this.early.set(f.channel, [...(this.early.get(f.channel) ?? []), f]);
  }

  /** One frame to the core. A DATA frame on a stream channel types into its terminal: only passKeys sends one (hc-attach.ts). */
  send(channel: number, kind: number, payload?: Uint8Array): void {
    if (this.ended || this.closing) return;
    this.proc.stdin.write(encodeFrame(channel, kind, payload));
    this.proc.stdin.flush();
  }

  /** One JSON-RPC call on channel 0: its result, or hc's error, or HC_TIMEOUT once it has gone unanswered too long. */
  call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    const body = new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    return new Promise<T>((resolve, reject) => {
      if (this.ended || this.closing) return reject(new DevhqError(`Herdr's ${method} wasn't asked: the connection had ended.`, "HC_CONNECTION_ENDED"));
      const timer = setTimeout(() => {
        if (!this.waiting.delete(id)) return;
        reject(new DevhqError(`Herdr's ${method} didn't answer in ${this.callTimeoutMs / 1000} s.`, "HC_TIMEOUT"));
      }, this.callTimeoutMs);
      const settle = (fn: () => void) => {
        clearTimeout(timer);
        fn();
      };
      this.waiting.set(id, { method, resolve: (v) => settle(() => resolve(v as T)), reject: (e) => settle(() => reject(e)) });
      this.send(0, KIND.DATA, body);
    });
  }

  /** Frames for `channel` from now on, after any that came before this was set. */
  listen(channel: number, handler: ChannelHandler): void {
    this.handlers.set(channel, handler);
    const early = this.early.get(channel) ?? [];
    this.early.delete(channel);
    for (const f of early) handler(f);
  }

  unlisten(channel: number): void {
    this.handlers.delete(channel);
  }

  onEnd(listener: () => void): void {
    if (this.ended) listener();
    else this.endListeners.push(listener);
  }

  get isEnded(): boolean {
    return this.ended;
  }

  /**
   * Ends the connection: the core detaches every viewer on it and ends its
   * subscriptions. What was written goes first; a connect that hasn't ended
   * on its own a moment later is stopped.
   */
  close(): void {
    this.closing = true;
    try {
      this.proc.stdin.end();
    } catch {
      // Already closed.
    }
    setTimeout(() => this.proc.kill(), 500).unref();
  }
}

/** An events channel's DATA as JSON lines, each credited as it is read. */
export function eventLines(conn: HcConnection, channel: number, onEvent: (msg: { method?: string; params?: { type?: string; terminal?: string; data?: Record<string, unknown> } }) => void): void {
  let carry = "";
  const dec = new TextDecoder();
  conn.listen(channel, (f) => {
    if (f.kind !== KIND.DATA) return;
    conn.send(channel, KIND.CREDIT, u32le(f.payload.length));
    carry += dec.decode(f.payload, { stream: true });
    const lines = carry.split("\n");
    carry = lines.pop() ?? "";
    for (const l of lines) {
      if (!l.trim()) continue;
      try {
        onEvent(JSON.parse(l));
      } catch {
        // A line that isn't JSON says nothing devhq reads.
      }
    }
  });
}
