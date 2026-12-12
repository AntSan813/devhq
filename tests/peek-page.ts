/**
 * Peek's terminal script (src/web/assets/peek-terminal.js) in a page of the
 * fake browser (fake-dom.ts), with the real xterm.js parsing what arrives:
 * the page's terminal is xterm's own, answering what a program asks it as
 * it would in the browser, but never opened on an element, so it draws
 * nothing. Its socket is the test's (TestSocket), or a real one to a devhq
 * server (originSocket). The fit addon proposes the size the test gives,
 * since nothing is laid out here. What only a real browser shows (drawing,
 * focus, the touch keyboard, the colour queries its theme answers) is
 * checked there, not here.
 */
import { Terminal, type ITerminalOptions } from "@xterm/xterm";
import { readFileSync } from "fs";
import { join } from "path";
import { FakeDocument, FakeEvent, type FakeElement } from "./fake-dom";

const SCRIPT = readFileSync(join(import.meta.dir, "..", "src", "web", "assets", "peek-terminal.js"), "utf8");

/** The socket a page opens, the test's to drive: it says when it opened, what arrives, and keeps what the page sent. */
export class TestSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = TestSocket.CONNECTING;
  binaryType = "blob";
  sent: (string | Uint8Array)[] = [];
  onopen: ((e: unknown) => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: unknown) => void) | null = null;
  constructor(public url: string) {}
  send(data: string | Uint8Array | ArrayBuffer): void {
    this.sent.push(typeof data === "string" ? data : new Uint8Array(data instanceof ArrayBuffer ? data : data.slice()));
  }
  close(): void {
    if (this.readyState === TestSocket.CLOSED) return;
    this.readyState = TestSocket.CLOSED;
    this.onclose?.({});
  }
  // ── the test's side ──
  open(): void {
    this.readyState = TestSocket.OPEN;
    this.onopen?.({});
  }
  /** A note (an object, sent as JSON text), or the terminal's output (bytes, or text as its UTF-8). */
  hear(m: Record<string, unknown> | string | Uint8Array): void {
    const data = typeof m === "string" ? new TextEncoder().encode(m) : m instanceof Uint8Array ? m : null;
    this.onmessage?.({ data: data ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : JSON.stringify(m) });
  }
  /** What the page sent as keys: each binary frame. */
  keys(): Uint8Array[] {
    return this.sent.filter((x): x is Uint8Array => typeof x !== "string");
  }
  /** What the page sent as JSON. */
  json(): Record<string, unknown>[] {
    return this.sent.filter((x): x is string => typeof x === "string").map((x) => JSON.parse(x));
  }
}

/** A real WebSocket carrying the Origin a page at `host` sends, as the browser does. */
export function originSocket(host: string): typeof WebSocket {
  return class extends WebSocket {
    constructor(url: string) {
      super(url, { headers: { origin: `http://${host}` } } as unknown as string[]);
    }
  };
}

export interface PeekPage {
  doc: FakeDocument;
  /** The page's xterm while it holds the terminal; null before Type here. */
  term(): Terminal | null;
  /** Every socket the page opened, in order. */
  sockets: TestSocket[] & WebSocket[];
  /** He presses Type here. */
  typeHere(): void;
  /** The font the terminal waits for has loaded (or failed to): the press goes on. */
  fontLoaded(): Promise<void>;
  /** He hides the page (another tab, the phone locked). */
  hide(): void;
  /** He shows it again. */
  show(): void;
  /** He clicks `el`, as a bubbling click the document hears. */
  click(el: FakeElement): void;
  /** A frame from the page, as the server reads one: the stream it was typed for, then his bytes. */
}

/**
 * Load peek-terminal.js into a page whose body is `bodyHtml` (the screen
 * region as the server renders it, and the live region it announces in).
 * `size` is what the fit addon proposes for the pane; `touch` makes it a
 * phone's coarse pointer (the key row shows); `Socket` is the WebSocket it
 * opens; `hidden` loads it in a tab not shown.
 */
export function loadPeekPage(
  bodyHtml: string,
  o: { size?: { cols: number; rows: number }; touch?: boolean; Socket?: unknown; host?: string; refresh?: (names: string[]) => Promise<void>; hidden?: boolean } = {},
): PeekPage {
  const doc = new FakeDocument(bodyHtml, {});
  if (o.hidden) doc.visibilityState = "hidden";
  const sockets: unknown[] = [];
  let made: Terminal | null = null;
  let fontDone: (() => void) | null = null;
  const Base = (o.Socket ?? TestSocket) as new (url: string) => unknown;
  const Socket = class extends (Base as new (url: string) => object) {
    constructor(url: string) {
      super(url);
      sockets.push(this);
    }
  };
  /** xterm.js itself, never opened on an element: it parses and answers, and draws nothing. */
  class PageTerminal extends Terminal {
    constructor(options: ITerminalOptions) {
      super(options);
      made = this;
    }
    override open(): void {}
  }
  const size = o.size ?? { cols: 80, rows: 24 };
  const FitAddon = class {
    activate() {}
    dispose() {}
    proposeDimensions() {
      return size;
    }
  };
  const listeners = new Map<string, ((e: unknown) => void)[]>();
  const window: Record<string, unknown> = {
    Terminal: PageTerminal,
    FitAddon: { FitAddon },
    WebSocket: Socket,
    isSecureContext: false,
    matchMedia: (q: string) => ({ matches: q.includes("pointer: coarse") ? o.touch === true : true }),
    addEventListener: (t: string, fn: (e: unknown) => void) => listeners.set(t, [...(listeners.get(t) ?? []), fn]),
    removeEventListener: (t: string, fn: (e: unknown) => void) => listeners.set(t, (listeners.get(t) ?? []).filter((x) => x !== fn)),
    devhq: { refresh: o.refresh ?? (() => Promise.resolve()) },
  };
  Object.assign(doc, {
    fonts: {
      load: () =>
        new Promise<void>((resolve) => {
          fontDone = resolve;
        }),
    },
  });
  const run = new Function("window", "document", "location", "history", "WebSocket", "ResizeObserver", "CSS", "navigator", SCRIPT);
  run(
    window,
    doc,
    { protocol: "http:", host: o.host ?? "127.0.0.1:18999" },
    { pushState() {}, back() {} },
    Socket,
    class {
      observe() {}
      disconnect() {}
    },
    // Every name the script quotes in a selector, escaped as the browser's CSS.escape would its quotes and backslashes.
    { escape: (s: string) => s.replace(/["\\]/g, "\\$&") },
    {},
  );
  return {
    doc,
    term: () => made,
    sockets: sockets as TestSocket[] & WebSocket[],
    typeHere() {
      const b = doc.querySelector("[data-type-here]");
      if (!b) throw new Error("no Type here on the page");
      doc.dispatch("click", b as FakeElement, {} as Partial<FakeEvent>);
    },
    async fontLoaded() {
      fontDone?.();
      fontDone = null;
      await Promise.resolve();
      await Promise.resolve();
    },
    hide() {
      doc.visibilityState = "hidden";
      for (const fn of doc.listeners.get("visibilitychange") ?? []) fn(new FakeEvent("visibilitychange"));
    },
    show() {
      doc.visibilityState = "visible";
      for (const fn of doc.listeners.get("visibilitychange") ?? []) fn(new FakeEvent("visibilitychange"));
    },
    click(el) {
      doc.dispatch("click", el, {} as Partial<FakeEvent>);
    },
  };
}

/** A key frame as the page sends one: the stream it was typed for (u32, little-endian), then the bytes. */
export function keyFrame(stream: number, text: string): Uint8Array {
  const bytes = new TextEncoder().encode(text);
  const out = new Uint8Array(4 + bytes.length);
  new DataView(out.buffer).setUint32(0, stream, true);
  out.set(bytes, 4);
  return out;
}
