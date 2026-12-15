/**
 * One tab an agent reads or drives, over the Chrome DevTools Protocol (CDP)
 * through `chrome.debugger`: what devhq's agent tools do once `agent-control.ts`
 * has settled that agents may use the tab and has attached to it.
 *
 * - Acting: CDP's input events, which the page sees as the person's own
 *   (`isTrusted`, real hit-testing, real `:hover`, the browser's own defaults
 *   for Tab, Enter, Space and Escape). The agent's own Escape is bracketed
 *   with the overlay's `agentKey`, so it never trips the person's kill
 *   switch, and its clicks are aimed off the Stop pill. Once an action is
 *   aborted, not one more event is sent.
 * - Reading: refs (`e1`, `e2`, ...) from `Accessibility.getFullAXTree`, mapped
 *   to DOM nodes and cleared when the page navigates, with devhq's own UI
 *   left out so an agent is never handed a ref to its own Stop; a screenshot;
 *   the console and network from the moment of attaching, sanitized through
 *   `chrome-diagnostics.ts` as they are recorded.
 * - Showing it: the overlay and the DOM steps around each event run in an
 *   isolated world of devhq's (`agent-page.ts`), put back on every page the
 *   tab loads.
 *
 * The transport is one function, so all of it runs in a test against a
 * scripted fake; nothing here touches `chrome.*`.
 */
import type { BrowserAction, BrowserActionResult, ActionTarget, KeyModifier } from "../../src/core/chrome-actions";
import {
  MAX_CONSOLE_ERRORS,
  MAX_CONSOLE_WARNINGS,
  MAX_FAILED_REQUESTS,
  MAX_OK_REQUESTS,
  sanitizeConsoleEntry,
  sanitizeNetworkEntry,
  type ConsoleEntry,
  type ConsoleLevel,
  type DiagnosticsBuffer,
  type NetworkEntry,
  type PageDiagnostics,
} from "../../src/core/chrome-diagnostics";
import type { DomInteractiveElement, DomSnapshot } from "../../src/core/chrome-protocol";
import {
  AGENT_HANDLE,
  AGENT_STOP_BINDING,
  AGENT_WORLD,
  isPageRefusal,
  type AgentPage,
  type Approach,
  type PageRefusal,
  type Point,
  type ScrollState,
  type TargetSummary,
} from "./agent-page";

/** `chrome.debugger.sendCommand` for one tab. */
export interface CdpTransport {
  send(method: string, params?: Record<string, unknown>): Promise<any>;
}

/** A refusal or failure an agent reads, with a code it can act on. */
export class AgentActionError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export const USER_STOPPED_MESSAGE = "User stopped agent control";

export function userStopped(): AgentActionError {
  return new AgentActionError("USER_STOPPED", USER_STOPPED_MESSAGE);
}

/** Why an aborted action ended: the reason it was aborted with, else the person's Stop. */
function abortReason(signal: AbortSignal): AgentActionError {
  return signal.reason instanceof AgentActionError ? signal.reason : userStopped();
}

export const PAGE_NAVIGATED_MESSAGE =
  "The page navigated or reloaded before the action reported back. Take a new browser_snapshot to see where it landed.";

/** What an action reports; the background adds the tab's ID, URL, and title. */
export type ActionOutcome = Omit<BrowserActionResult, "tabId" | "url" | "title">;

/** What a snapshot reports; the background adds the screenshot. */
export type PageSnapshot = Omit<DomSnapshot, "screenshotPngBase64" | "screenshotError">;

const MAX_INTERACTIVE = 150;
/** Accessibility nodes resolved per snapshot: room for the ones the DOM turns down without stalling on a huge page. */
const MAX_AX_CANDIDATES = 400;
/** Requests seen starting but not finishing; a page that never finishes them cannot grow this past the cap. */
const MAX_IN_FLIGHT = 300;
const OBJECT_GROUP = "devhq-agent";

// ── Keys ────────────────────────────────────────────────────────────────────

/** CDP's modifier bit for each. */
const MODIFIER_BITS: Record<KeyModifier, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };

/** Windows virtual key codes, which Chrome's input pipeline still keys on. */
const KEY_CODES: Record<string, number> = {
  Enter: 13,
  Escape: 27,
  Tab: 9,
  Backspace: 8,
  Delete: 46,
  " ": 32,
  ArrowUp: 38,
  ArrowDown: 40,
  ArrowLeft: 37,
  ArrowRight: 39,
  Home: 36,
  End: 35,
  PageUp: 33,
  PageDown: 34,
  Insert: 45,
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, 112 + i])),
  ".": 190,
  ",": 188,
  "/": 191,
  "-": 189,
  "=": 187,
  ";": 186,
  "'": 222,
  "[": 219,
  "]": 221,
  "\\": 220,
  "`": 192,
};

/** The two CDP key events for a key (a `KeyboardEvent.key`) and its modifiers, as a person's keystroke reads to the page. */
export function keyEventsFor(key: string, modifiers: readonly KeyModifier[]): Record<string, unknown>[] {
  const shifted = modifiers.includes("Shift");
  const single = [...key].length === 1;
  const letter = single && /[a-z]/i.test(key);
  const digit = single && /\d/.test(key);
  const shownKey = letter && shifted ? key.toUpperCase() : key;
  const code = letter ? `Key${key.toUpperCase()}` : digit ? `Digit${key}` : key === " " ? "Space" : single ? "" : key;
  const keyCode = letter ? key.toUpperCase().charCodeAt(0) : digit ? key.charCodeAt(0) : (KEY_CODES[key] ?? 0);
  // Text only for a keystroke that types: never under Control, Meta or Alt, which make it a shortcut.
  const typing = !modifiers.some((m) => m !== "Shift");
  const text = key === "Enter" ? "\r" : single ? shownKey : undefined;
  const bits = modifiers.reduce((sum, m) => sum + MODIFIER_BITS[m], 0);
  const base = { key: shownKey, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers: bits };
  return [
    text !== undefined && typing ? { type: "keyDown", ...base, text, unmodifiedText: text } : { type: "rawKeyDown", ...base },
    { type: "keyUp", ...base },
  ];
}

/** Delay between typed characters: brisk, and a whole field in well under a second. */
export function typingDelayMs(chars: number): number {
  return chars <= 0 ? 0 : Math.min(24, Math.floor(600 / chars));
}

const MOUSE_BUTTONS: Record<"left" | "middle" | "right", number> = { left: 1, right: 2, middle: 4 };

// ── The accessibility tree ──────────────────────────────────────────────────

export interface AxNode {
  nodeId: string;
  ignored?: boolean;
  role?: { value?: unknown };
  name?: { value?: unknown };
  properties?: { name: string; value?: { value?: unknown } }[];
  childIds?: string[];
  parentId?: string;
  backendDOMNodeId?: number;
}

/** Roles that name a control by themselves. */
const INTERACTIVE_ROLES: ReadonlySet<string> = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "checkbox",
  "radio",
  "switch",
  "slider",
  "spinbutton",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "tab",
  "treeitem",
  "PopUpButton",
  "MenuListOption",
  "DisclosureTriangle",
  "ColorWell",
  "DateTime",
  "InputTime",
]);
const DOCUMENT_ROLES: ReadonlySet<string> = new Set(["RootWebArea", "WebArea"]);

export interface InteractiveAxNode {
  backendNodeId: number;
  /** Its accessibility role, or null when that says nothing (a focusable or editable `generic`) and the DOM must decide. */
  role: string | null;
}

/**
 * The tree's controls in document order, as candidates for refs: every node
 * with a control's role, and every focusable or editable one the DOM may
 * still count as a control. The DOM nodes in `omitted` (devhq's own UI) are
 * left out with everything under them.
 */
export function interactiveAxNodes(nodes: readonly AxNode[], omitted: ReadonlySet<number>, max = MAX_AX_CANDIDATES): InteractiveAxNode[] {
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const root = nodes.find((n) => !n.parentId || !byId.has(n.parentId));
  const out: InteractiveAxNode[] = [];
  const stack: AxNode[] = root ? [root] : [];
  while (stack.length && out.length < max) {
    const node = stack.pop()!;
    if (node.backendDOMNodeId !== undefined && omitted.has(node.backendDOMNodeId)) continue;
    for (const id of [...(node.childIds ?? [])].reverse()) {
      const child = byId.get(id);
      if (child) stack.push(child);
    }
    if (node.ignored || node.backendDOMNodeId === undefined) continue;
    const role = typeof node.role?.value === "string" ? node.role.value : "";
    if (INTERACTIVE_ROLES.has(role)) {
      out.push({ backendNodeId: node.backendDOMNodeId, role });
      continue;
    }
    const props = new Map((node.properties ?? []).map((p) => [p.name, p.value?.value]));
    if (!DOCUMENT_ROLES.has(role) && (props.get("focusable") === true || typeof props.get("editable") === "string")) {
      out.push({ backendNodeId: node.backendDOMNodeId, role: null });
    }
  }
  return out;
}

// ── Console and network ─────────────────────────────────────────────────────

/** The newest `capacity` entries, oldest first, counting what newer ones pushed out. */
class Ring<T> {
  private items: T[] = [];
  dropped = 0;

  constructor(private readonly capacity: number) {}

  push(item: T): void {
    this.items.push(item);
    if (this.items.length > this.capacity) {
      this.items.shift();
      this.dropped += 1;
    }
  }

  last(): T | undefined {
    return this.items[this.items.length - 1];
  }

  replaceLast(item: T): void {
    this.items[this.items.length - 1] = item;
  }

  list(): T[] {
    return [...this.items];
  }

  clear(): void {
    this.items = [];
    this.dropped = 0;
  }
}

interface RemoteObject {
  type?: string;
  subtype?: string;
  value?: unknown;
  unserializableValue?: string;
  description?: string;
  objectId?: string;
}

function remoteText(object: RemoteObject): string {
  if (object.value !== undefined) return typeof object.value === "string" ? object.value : JSON.stringify(object.value);
  return object.unserializableValue ?? object.description ?? object.type ?? "";
}

const str = (v: unknown): string => (typeof v === "string" ? v : v === undefined || v === null ? "" : String(v));
const finite = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

interface CallFrame {
  functionName?: string;
  url?: string;
  lineNumber?: number;
  columnNumber?: number;
}

function stackText(frames: readonly CallFrame[] | undefined): string | undefined {
  if (!frames?.length) return undefined;
  return frames
    .slice(0, 5)
    .map((f) => `    at ${f.functionName || "<anonymous>"} (${str(f.url)}:${(f.lineNumber ?? 0) + 1}:${(f.columnNumber ?? 0) + 1})`)
    .join("\n");
}

const CONSOLE_API_LEVELS: Record<string, ConsoleLevel> = { error: "error", assert: "error", warning: "warn" };
const LOG_LEVELS: Record<string, ConsoleLevel> = { error: "error", warning: "warn" };

function transportOf(type: string): NetworkEntry["transport"] {
  return type === "Fetch" ? "fetch" : type === "XHR" ? "xhr" : "resource";
}

interface InFlight {
  loaderId: string;
  ts: number;
  /** CDP's monotonic seconds, for the duration. */
  started: number;
  method: string;
  url: string;
  transport: NetworkEntry["transport"];
  status: number;
  statusText?: string;
}

/** Entries from before this (epoch ms) are hidden: when the person let the agent back, or when it last cleared that buffer. */
export interface DiagnosticsFloors {
  console: number;
  network: number;
}

/**
 * What the agent reads for the page in the tab. Devhq's CDP capture covers
 * the page from the moment devhq attached; for a page already loaded then,
 * what the in-page recorder caught before that moment comes first, so the
 * page's load is not lost. Nothing before a floor is shown, and each entry is
 * numbered afresh in time order.
 */
export function mergeDiagnostics(o: {
  url: string;
  captured: { console: readonly ConsoleEntry[]; network: readonly NetworkEntry[]; dropped: { console: number; network: number } };
  /** When CDP capture of this page began. */
  since: number;
  /** The page loaded while devhq was attached, so the capture has it all. */
  fromStart: boolean;
  recorded: PageDiagnostics | null;
  floors: DiagnosticsFloors;
}): PageDiagnostics {
  const earlier = !o.fromStart && o.recorded?.capturing ? o.recorded : null;
  const before = <T extends { ts: number }>(list: readonly T[], floor: number) => list.filter((e) => e.ts >= floor && e.ts < o.since);
  const renumber = <T extends { ts: number; id: number }>(list: T[]) =>
    list.sort((a, b) => a.ts - b.ts).map((e, i) => ({ ...e, id: i + 1 }));
  // Chrome replays the page's earlier console messages on attach: the recorder's copy of those wins when it has one.
  const capturedConsole = o.captured.console.filter((e) => e.ts >= o.floors.console && (!earlier || e.ts >= o.since));
  return {
    url: o.url,
    capturing: true,
    startedAt: earlier?.startedAt ?? o.since,
    lateStart: o.fromStart ? false : earlier ? earlier.lateStart : true,
    console: renumber([...(earlier ? before(earlier.console, o.floors.console) : []), ...capturedConsole]),
    network: renumber([...(earlier ? before(earlier.network, o.floors.network) : []), ...o.captured.network.filter((e) => e.ts >= o.floors.network)]),
    dropped: {
      console: o.captured.dropped.console + (earlier?.dropped.console ?? 0),
      network: o.captured.dropped.network + (earlier?.dropped.network ?? 0),
    },
  };
}

// ── The driver ──────────────────────────────────────────────────────────────

export interface DriverOptions {
  /** The isolated world's bundled script (`agent-world.js`). */
  worldSource: string;
  /** The person pressed Stop, or Escape, on the page. */
  onStop: () => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

type PageMethod = keyof AgentPage;
/** A DOM node in the isolated world, by its CDP object ID. */
interface NodeHandle {
  objectId: string;
}

/** CDP's words for a call the page navigated out from under. */
const NAVIGATED_ERROR = /Cannot find context with specified id|Execution context was destroyed|Inspected target navigated or closed|No frame with given id|Cannot find default execution context/i;

const CALL_HANDLE = `function (method, el, ...args) { return globalThis.${AGENT_HANDLE}[method](el, ...args); }`;

function unwrap<T>(answer: T | PageRefusal): T {
  if (isPageRefusal(answer)) throw new AgentActionError(answer.refused.code, answer.refused.message);
  return answer;
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** One action's way to wait (abandoned the moment it is aborted) and its abort signal, which input checks before each event. */
interface ActContext {
  step: <T>(p: Promise<T>) => Promise<T>;
  signal: AbortSignal;
}

export class CdpDriver {
  private refs = new Map<string, number>();
  private mainFrameId: string | null = null;
  private mainLoaderId: string | null = null;
  /** The isolated world's execution context on the page now; null between pages. */
  private world: number | null = null;
  private worldScript: string | null = null;
  /** The page's own (default) execution contexts in the main frame: the console the agent reads. */
  private readonly pageContexts = new Set<number>();
  private navigations = 0;
  private attachedAt = 0;
  /** When the page now in the tab committed, if devhq was attached by then; null for the page it found. */
  private documentSince: number | null = null;
  private seq = 0;
  private readonly errors = new Ring<ConsoleEntry>(MAX_CONSOLE_ERRORS);
  private readonly warnings = new Ring<ConsoleEntry>(MAX_CONSOLE_WARNINGS);
  private readonly failed = new Ring<NetworkEntry>(MAX_FAILED_REQUESTS);
  private readonly succeeded = new Ring<NetworkEntry>(MAX_OK_REQUESTS);
  private readonly inFlight = new Map<string, InFlight>();
  private lastConsole: ConsoleEntry | null = null;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly transport: CdpTransport,
    private readonly opts: DriverOptions,
  ) {
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? realSleep;
  }

  private send<T = any>(method: string, params?: Record<string, unknown>): Promise<T> {
    return this.transport.send(method, params);
  }

  /** Turn on what the tools read, and put devhq's world on this page and every one after it. */
  async start(): Promise<void> {
    this.attachedAt = this.now();
    await this.send("Page.enable");
    const { frameTree } = await this.send("Page.getFrameTree");
    this.mainFrameId = frameTree.frame.id;
    this.mainLoaderId = frameTree.frame.loaderId ?? null;
    // After the frame is known, so the page's contexts (reported first) are recognized as the main frame's.
    for (const domain of ["Runtime", "Log", "Network"]) await this.send(`${domain}.enable`);
    await this.send("Runtime.addBinding", { name: AGENT_STOP_BINDING, executionContextName: AGENT_WORLD });
    const { identifier } = await this.send("Page.addScriptToEvaluateOnNewDocument", { source: this.opts.worldSource, worldName: AGENT_WORLD });
    this.worldScript = identifier;
    const { executionContextId } = await this.send("Page.createIsolatedWorld", { frameId: this.mainFrameId, worldName: AGENT_WORLD });
    this.world = executionContextId;
    await this.send("Runtime.evaluate", { expression: this.opts.worldSource, contextId: executionContextId });
  }

  /** Take the overlay off and stop putting devhq's world on new pages. Best effort: the tab may be gone. */
  async stop(): Promise<void> {
    await this.overlay("remove");
    if (this.worldScript) await this.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: this.worldScript }).catch(() => {});
    this.refs.clear();
  }

  /** One CDP event for this tab. */
  handleEvent(method: string, params: any): void {
    switch (method) {
      case "Runtime.bindingCalled":
        if (params?.name === AGENT_STOP_BINDING && params.executionContextId === this.world) this.opts.onStop();
        return;
      case "Runtime.executionContextCreated": {
        const context = params?.context;
        if (context?.auxData?.frameId !== this.mainFrameId) return;
        if (context.name === AGENT_WORLD) this.world = context.id;
        else if (context.auxData?.isDefault === true) this.pageContexts.add(context.id);
        return;
      }
      case "Runtime.executionContextDestroyed":
        if (params?.executionContextId === this.world) this.world = null;
        this.pageContexts.delete(params?.executionContextId);
        return;
      case "Runtime.executionContextsCleared":
        this.world = null;
        this.pageContexts.clear();
        return;
      case "Page.frameNavigated":
        if (params?.frame && !params.frame.parentId) this.newDocument(params.frame);
        return;
      case "Runtime.consoleAPICalled": {
        const level = CONSOLE_API_LEVELS[str(params?.type)];
        if (!level || !this.pageContexts.has(params.executionContextId)) return;
        const frames: CallFrame[] | undefined = params.stackTrace?.callFrames;
        this.recordConsole({
          ts: params.timestamp,
          level,
          message: ((params.args ?? []) as RemoteObject[]).map(remoteText).join(" "),
          source: frames?.[0]?.url,
          line: frames?.[0] ? (frames[0].lineNumber ?? 0) + 1 : undefined,
          col: frames?.[0] ? (frames[0].columnNumber ?? 0) + 1 : undefined,
          stack: stackText(frames),
        });
        return;
      }
      case "Runtime.exceptionThrown": {
        const details = params?.exceptionDetails ?? {};
        if (details.executionContextId !== undefined && !this.pageContexts.has(details.executionContextId)) return;
        this.recordConsole({
          ts: params.timestamp,
          level: /^Uncaught \(in promise\)/.test(str(details.text)) ? "rejection" : "exception",
          message: str(details.exception?.description ?? details.text),
          source: details.url,
          line: finite(details.lineNumber) === undefined ? undefined : details.lineNumber + 1,
          col: finite(details.columnNumber) === undefined ? undefined : details.columnNumber + 1,
          stack: stackText(details.stackTrace?.callFrames),
        });
        return;
      }
      case "Log.entryAdded": {
        const entry = params?.entry ?? {};
        const level = LOG_LEVELS[str(entry.level)];
        if (!level) return;
        this.recordConsole({
          ts: entry.timestamp,
          level,
          message: str(entry.text),
          source: entry.url,
          line: finite(entry.lineNumber) === undefined ? undefined : entry.lineNumber + 1,
        });
        return;
      }
      case "Network.requestWillBeSent": {
        const url = str(params?.request?.url);
        if (!url || url.startsWith("data:")) return;
        const id = str(params.requestId);
        if (!this.inFlight.has(id) && this.inFlight.size >= MAX_IN_FLIGHT) return;
        this.inFlight.set(id, {
          loaderId: str(params.loaderId),
          ts: finite(params.wallTime) === undefined ? this.now() : Math.round(params.wallTime * 1000),
          started: finite(params.timestamp) ?? 0,
          method: str(params.request.method) || "GET",
          url,
          transport: transportOf(str(params.type)),
          status: 0,
        });
        return;
      }
      case "Network.responseReceived": {
        const flight = this.inFlight.get(str(params?.requestId));
        if (!flight || !params.response) return;
        flight.status = finite(params.response.status) ?? 0;
        if (params.response.statusText) flight.statusText = str(params.response.statusText);
        return;
      }
      case "Network.loadingFinished":
      case "Network.loadingFailed": {
        const id = str(params?.requestId);
        const flight = this.inFlight.get(id);
        if (!flight) return;
        this.inFlight.delete(id);
        const failedLoad = method === "Network.loadingFailed";
        const end = finite(params.timestamp);
        const entry = sanitizeNetworkEntry({
          id: ++this.seq,
          ts: flight.ts,
          transport: flight.transport,
          method: flight.method,
          url: flight.url,
          status: flight.status,
          statusText: flight.statusText,
          durationMs: end !== undefined && flight.started ? Math.round((end - flight.started) * 1000) : 0,
          // A request the page cancelled itself is not a failure.
          failed: failedLoad ? params.canceled !== true : flight.status >= 400,
          error: failedLoad ? str(params.errorText) || "failed" : undefined,
        });
        if (entry) (entry.failed ? this.failed : this.succeeded).push(entry);
        return;
      }
    }
  }

  /** A new page in the main frame: its refs, console, and requests start over. */
  private newDocument(frame: { id?: string; loaderId?: string }): void {
    this.navigations += 1;
    this.mainFrameId = frame.id ?? this.mainFrameId;
    this.mainLoaderId = frame.loaderId ?? null;
    this.documentSince = this.now();
    this.refs.clear();
    this.lastConsole = null;
    for (const ring of [this.errors, this.warnings, this.failed, this.succeeded]) ring.clear();
    for (const [id, flight] of this.inFlight) if (flight.loaderId !== this.mainLoaderId) this.inFlight.delete(id);
  }

  private recordConsole(raw: { ts: unknown; level: ConsoleLevel; message: string; source?: unknown; line?: number; col?: number; stack?: string }): void {
    const entry = sanitizeConsoleEntry({ ...raw, id: ++this.seq, ts: finite(raw.ts) ?? this.now(), source: str(raw.source) || undefined });
    if (!entry) return;
    const ring = entry.level === "warn" ? this.warnings : this.errors;
    const last = this.lastConsole;
    // The same message again, nothing between: one entry, counted, as the in-page recorder keeps it.
    if (last && ring.last() === last && last.level === entry.level && last.message === entry.message && last.source === entry.source) {
      this.lastConsole = { ...last, count: (last.count ?? 1) + 1 };
      ring.replaceLast(this.lastConsole);
      return;
    }
    ring.push(entry);
    this.lastConsole = entry;
  }

  // ── The isolated world ────────────────────────────────────────────────────

  /** A failure as the agent reads it: the page navigating under a call is `PAGE_NAVIGATED`, whatever CDP called it. */
  private translate(err: unknown, navigationsBefore: number): AgentActionError {
    if (err instanceof AgentActionError) return err;
    const message = err instanceof Error ? err.message : String(err);
    if (this.navigations !== navigationsBefore || NAVIGATED_ERROR.test(message)) return new AgentActionError("PAGE_NAVIGATED", PAGE_NAVIGATED_MESSAGE);
    return new AgentActionError("ACTION_FAILED", message);
  }

  private requireWorld(): number {
    if (this.world === null) throw new AgentActionError("PAGE_NAVIGATED", PAGE_NAVIGATED_MESSAGE);
    return this.world;
  }

  private async callRemote(method: PageMethod, el: NodeHandle | null, args: unknown[], byValue: boolean): Promise<RemoteObject> {
    const toArg = (v: unknown) => (v && typeof v === "object" && "objectId" in v ? v : { value: v });
    const { result, exceptionDetails } = await this.send("Runtime.callFunctionOn", {
      executionContextId: this.requireWorld(),
      functionDeclaration: CALL_HANDLE,
      arguments: [{ value: method }, el ?? { value: null }, ...args.map(toArg)],
      returnByValue: byValue,
      awaitPromise: true,
      objectGroup: OBJECT_GROUP,
    });
    if (exceptionDetails) throw new Error(str(exceptionDetails.exception?.description ?? exceptionDetails.text));
    return result ?? {};
  }

  /** A handle method's answer, by value. */
  private async call<T>(method: PageMethod, el: NodeHandle | null, ...args: unknown[]): Promise<T> {
    return (await this.callRemote(method, el, args, true)).value as T;
  }

  /** A handle method that answers with a DOM node (or a string, or null). */
  private async callForNode(method: PageMethod, ...args: unknown[]): Promise<NodeHandle | string | null> {
    const result = await this.callRemote(method, null, args, false);
    if (result.subtype === "node" && result.objectId) return { objectId: result.objectId };
    return typeof result.value === "string" ? result.value : null;
  }

  /** Call the overlay, if it is on the page now. Never fails an action. */
  private async overlay(method: PageMethod, ...args: unknown[]): Promise<void> {
    if (this.world === null) return;
    await this.call(method, null, ...args).catch(() => {});
  }

  /** A DOM node from a snapshot's ref, in devhq's world; null once it has left the page. */
  private async resolveBackend(backendNodeId: number): Promise<NodeHandle | null> {
    try {
      const { object } = await this.send("DOM.resolveNode", { backendNodeId, executionContextId: this.requireWorld(), objectGroup: OBJECT_GROUP });
      return object?.objectId ? { objectId: object.objectId } : null;
    } catch {
      return null;
    }
  }

  private async backendIdOf(node: NodeHandle): Promise<number | null> {
    const described = await this.send("DOM.describeNode", { objectId: node.objectId }).catch(() => null);
    return typeof described?.node?.backendNodeId === "number" ? described.node.backendNodeId : null;
  }

  /** The ref the latest snapshot gave a node, if it gave it one. */
  private async refOf(node: NodeHandle): Promise<string | null> {
    const id = await this.backendIdOf(node);
    if (id === null) return null;
    for (const [ref, backend] of this.refs) if (backend === id) return ref;
    return null;
  }

  /**
   * devhq's own UI in the page, as DOM nodes. Asked of devhq's world, which
   * holds the overlay's host by reference, so a page cannot rename or swap
   * it to get it into an agent's snapshot.
   */
  private async ownHosts(): Promise<Set<number>> {
    const ids = new Set<number>();
    const list = await this.callRemote("hosts", null, [], false).catch(() => null);
    if (!list?.objectId) return ids;
    const { result } = await this.send("Runtime.getProperties", { objectId: list.objectId, ownProperties: true });
    for (const prop of (result ?? []) as { name: string; value?: RemoteObject }[]) {
      if (!/^\d+$/.test(prop.name) || !prop.value?.objectId) continue;
      const id = await this.backendIdOf({ objectId: prop.value.objectId });
      if (id !== null) ids.add(id);
    }
    return ids;
  }

  private release(): void {
    void this.send("Runtime.releaseObjectGroup", { objectGroup: OBJECT_GROUP }).catch(() => {});
  }

  /** The agent's input, one event at a time, and not one more once `signal` aborts. */
  private async input(method: "Input.dispatchMouseEvent" | "Input.dispatchKeyEvent", events: readonly Record<string, unknown>[], signal: AbortSignal): Promise<void> {
    for (const event of events) {
      if (signal.aborted) throw abortReason(signal);
      await this.send(method, event);
    }
  }

  // ── Reading ───────────────────────────────────────────────────────────────

  /**
   * The page as an agent reads it, its controls under refs from the
   * accessibility tree. Chrome's tree holds devhq's overlay too (a closed
   * shadow root hides it from the page's scripts, not from accessibility):
   * it is left out, so an agent never reads the person's pill as page
   * content, nor gets a ref to its own Stop.
   */
  async snapshot(tabId: number, includeDom: boolean): Promise<PageSnapshot> {
    const navigationsBefore = this.navigations;
    try {
      const summary = await this.call<Omit<PageSnapshot, "tabId" | "interactive">>("page", null, includeDom);
      if (!includeDom) return { tabId, ...summary, interactive: [] };
      const omitted = await this.ownHosts();
      const { nodes } = await this.send<{ nodes?: AxNode[] }>("Accessibility.getFullAXTree");
      const picked = interactiveAxNodes(nodes ?? [], omitted);
      const handles = await Promise.all(picked.map((p) => this.resolveBackend(p.backendNodeId)));
      const live = picked.flatMap((p, i) => (handles[i] ? [{ ...p, handle: handles[i]! }] : []));
      const described = live.length
        ? await this.call<(Omit<DomInteractiveElement, "ref"> | null)[]>("describe", null, live.map((p) => p.role), ...live.map((p) => p.handle))
        : [];
      const refs = new Map<string, number>();
      const interactive: DomInteractiveElement[] = [];
      for (let i = 0; i < live.length && interactive.length < MAX_INTERACTIVE; i++) {
        const element = described[i];
        if (!element) continue;
        const ref = `e${interactive.length + 1}`;
        refs.set(ref, live[i].backendNodeId);
        interactive.push({ ref, ...element });
      }
      this.refs = refs;
      return { tabId, ...summary, interactive };
    } catch (err) {
      throw this.translate(err, navigationsBefore);
    } finally {
      this.release();
    }
  }

  /** The visible page as a PNG data URL; refused when the page navigated during the capture, whose pixels may be either page's. */
  async screenshot(): Promise<string> {
    const navigationsBefore = this.navigations;
    const { data } = await this.send<{ data: string }>("Page.captureScreenshot", { format: "png" }).catch((err: unknown) => {
      throw this.translate(err, navigationsBefore);
    });
    if (this.navigations !== navigationsBefore) throw new AgentActionError("PAGE_NAVIGATED", PAGE_NAVIGATED_MESSAGE);
    return `data:image/png;base64,${data}`;
  }

  /** The page's console and requests (`clear` empties one buffer once read). */
  async diagnostics(clear: DiagnosticsBuffer | null, floors: DiagnosticsFloors): Promise<PageDiagnostics> {
    const navigationsBefore = this.navigations;
    const { url } = await this.call<{ url: string }>("page", null, false).catch((err: unknown) => {
      throw this.translate(err, navigationsBefore);
    });
    // Read (and cleared) even when not shown, so the recorder never holds what the agent emptied.
    const recorded = await this.call<PageDiagnostics>("recorded", null, clear).catch(() => null);
    const view = mergeDiagnostics({
      url,
      captured: {
        console: [...this.errors.list(), ...this.warnings.list()],
        network: [...this.failed.list(), ...this.succeeded.list()],
        dropped: { console: this.errors.dropped + this.warnings.dropped, network: this.failed.dropped + this.succeeded.dropped },
      },
      since: this.documentSince ?? this.attachedAt,
      fromStart: this.documentSince !== null,
      recorded,
      floors,
    });
    if (clear === "console") {
      this.errors.clear();
      this.warnings.clear();
      this.lastConsole = null;
    } else if (clear === "network") {
      this.failed.clear();
      this.succeeded.clear();
    }
    return view;
  }

  // ── Acting ────────────────────────────────────────────────────────────────

  /** Carry out one action as `label`, showing the person the agent's pointer. `signal` aborts it, with its reason (the person's Stop by default). */
  async act(action: BrowserAction, label: string, signal: AbortSignal): Promise<ActionOutcome> {
    const navigationsBefore = this.navigations;
    const stopped = new Promise<never>((_, reject) => {
      if (signal.aborted) reject(abortReason(signal));
      signal.addEventListener("abort", () => reject(abortReason(signal)), { once: true });
    });
    stopped.catch(() => {});
    const ctx: ActContext = { step: <T>(p: Promise<T>): Promise<T> => Promise.race([p, stopped]), signal };
    try {
      await ctx.step(this.overlay("activate", label));
      const outcome = await this.run(action, ctx);
      // A Stop that landed while the last event was dispatching still wins.
      if (signal.aborted) throw abortReason(signal);
      return outcome;
    } catch (err) {
      if (signal.aborted) throw abortReason(signal);
      throw this.translate(err, navigationsBefore);
    } finally {
      this.release();
    }
  }

  /** The node an action targets, or why it can't be found. */
  private async target(t: ActionTarget, ctx: ActContext): Promise<{ node: NodeHandle; at: Point | null; name: string; ref: string | null }> {
    if ("ref" in t) {
      const backendNodeId = this.refs.get(t.ref);
      if (backendNodeId === undefined) throw new AgentActionError("REF_NOT_FOUND", `No element ${t.ref} in the latest snapshot. Take a new browser_snapshot.`);
      const node = await ctx.step(this.resolveBackend(backendNodeId));
      if (!node) throw new AgentActionError("STALE_REF", `Element ${t.ref} has left the page. Take a new browser_snapshot.`);
      return { node, at: null, name: `Element ${t.ref}`, ref: t.ref };
    }
    if ("selector" in t) {
      const found = await ctx.step(this.callForNode("query", t.selector));
      if (found === "bad-selector") throw new AgentActionError("BAD_SELECTOR", `"${t.selector}" is not a valid CSS selector.`);
      if (!found || typeof found === "string") throw new AgentActionError("TARGET_NOT_FOUND", `No element matches "${t.selector}".`);
      return { node: found, at: null, name: `The element matching "${t.selector}"`, ref: await ctx.step(this.refOf(found)) };
    }
    const found = await ctx.step(this.callForNode("elementAt", t.x, t.y));
    if (!found || typeof found === "string") throw new AgentActionError("TARGET_NOT_FOUND", `No element at (${t.x}, ${t.y}).`);
    return { node: found, at: { x: t.x, y: t.y }, name: `The element at (${t.x}, ${t.y})`, ref: await ctx.step(this.refOf(found)) };
  }

  /** Resolve a target, bring it on screen, and glide the agent's pointer onto it (off the Stop pill, to `click`). */
  private async approach(t: ActionTarget, ctx: ActContext, click: boolean) {
    const target = await this.target(t, ctx);
    const reached = unwrap(await ctx.step(this.call<Approach | PageRefusal>("approach", target.node, target.at, target.name, click)));
    await ctx.step(this.overlay("glideTo", reached.point.x, reached.point.y));
    return { ...reached, node: target.node, summary: { ref: target.ref, ...reached.target } };
  }

  private async run(action: BrowserAction, ctx: ActContext): Promise<ActionOutcome> {
    switch (action.kind) {
      case "hover": {
        const a = await this.approach(action.target, ctx, false);
        await ctx.step(this.input("Input.dispatchMouseEvent", [{ type: "mouseMoved", ...a.point }], ctx.signal));
        return { action: "hover", target: a.summary };
      }
      case "click": {
        const a = await this.approach(action.target, ctx, true);
        if (a.disabled) throw new AgentActionError("TARGET_DISABLED", `${a.described} is disabled.`);
        await ctx.step(this.overlay("ripple", a.point.x, a.point.y));
        const button = action.button;
        const presses = action.doubleClick ? [1, 2] : [1];
        await ctx.step(
          this.input("Input.dispatchMouseEvent", [
            { type: "mouseMoved", ...a.point },
            ...presses.flatMap((clickCount) => [
              { type: "mousePressed", ...a.point, button, buttons: MOUSE_BUTTONS[button], clickCount },
              { type: "mouseReleased", ...a.point, button, buttons: 0, clickCount },
            ]),
          ], ctx.signal),
        );
        return {
          action: "click",
          target: a.summary,
          ...(a.coveredBy ? { warning: `${a.coveredBy} covers the target's center, so the click landed on it, as a person's would.` } : {}),
        };
      }
      case "type": {
        const { node, summary } = await this.typingTarget(action.target, ctx);
        const { clearing } = unwrap(await ctx.step(this.call<{ clearing: boolean } | PageRefusal>("prepareTyping", node, action.clear)));
        if (clearing) await ctx.step(this.input("Input.dispatchKeyEvent", keyEventsFor("Backspace", []), ctx.signal));
        const chars = [...action.text];
        const delay = typingDelayMs(chars.length);
        for (const ch of chars) {
          await ctx.step(this.input("Input.dispatchKeyEvent", keyEventsFor(ch === "\n" ? "Enter" : ch, []), ctx.signal));
          if (delay > 0) await ctx.step(this.sleep(delay));
        }
        await this.call("commitTyping", node).catch(() => {});
        let submitted = false;
        if (action.submit) {
          await ctx.step(this.call("watch", null));
          const navigationsBefore = this.navigations;
          await ctx.step(this.input("Input.dispatchKeyEvent", keyEventsFor("Enter", []), ctx.signal));
          const seen = await this.call<{ submitted: boolean }>("watched", null).catch(() => null);
          submitted = seen?.submitted === true || this.navigations !== navigationsBefore;
        }
        const value = await this.call<{ value: string | null; redacted?: true }>("value", node).catch(() => ({ value: null }));
        return { action: "type", target: summary, ...value, ...(action.submit ? { submitted } : {}) };
      }
      case "press": {
        let node: NodeHandle | null = null;
        let summary: (TargetSummary & { ref: string | null }) | null = null;
        if (action.target) {
          const a = await this.approach(action.target, ctx, false);
          node = a.node;
          summary = a.summary;
          unwrap(await ctx.step(this.call<true | PageRefusal>("preparePress", node, true, action.key, action.modifiers)));
        } else {
          const focused = await ctx.step(this.callForNode("focused"));
          if (focused && typeof focused !== "string") {
            node = focused;
            summary = { ref: await ctx.step(this.refOf(focused)), ...(await ctx.step(this.call<TargetSummary>("summary", focused))) };
            unwrap(await ctx.step(this.call<true | PageRefusal>("preparePress", node, false, action.key, action.modifiers)));
          }
        }
        const pageRoot = node ? await ctx.step(this.call<boolean>("isPageRoot", node)) : true;
        const editable = node ? await ctx.step(this.call<boolean>("isEditable", node)) : false;
        await ctx.step(this.call("watch", null));
        // CDP's Escape is as trusted as the person's: bracketed, so the overlay doesn't take the agent's for theirs.
        const escape = action.key === "Escape";
        if (escape) await ctx.step(this.overlay("agentKey", true));
        try {
          await ctx.step(this.input("Input.dispatchKeyEvent", keyEventsFor(action.key, action.modifiers), ctx.signal));
        } finally {
          if (escape) await this.overlay("agentKey", false);
        }
        const seen = await this.call<{ keyPrevented: boolean | null }>("watched", null).catch(() => null);
        const value = editable && node ? await this.call<{ value: string | null; redacted?: true }>("value", node).catch(() => ({ value: null })) : null;
        return {
          action: "press",
          ...(summary && !pageRoot ? { target: summary } : {}),
          ...(value ?? {}),
          defaultPrevented: seen?.keyPrevented === true,
          // The browser carries out its own defaults for a trusted key: devhq emulates none.
          emulated: null,
        };
      }
      case "scroll": {
        const target = action.target ? await this.target(action.target, ctx) : null;
        if (target && !action.direction) {
          const r = await ctx.step(this.call<{ point: Point; target: TargetSummary; scroll: ScrollState }>("revealSmoothly", target.node));
          await ctx.step(this.overlay("glideTo", r.point.x, r.point.y));
          return { action: "scroll", target: { ref: target.ref, ...r.target }, scroll: r.scroll };
        }
        const plan = await ctx.step(
          this.call<{ point: Point; delta: { left: number; top: number }; target: TargetSummary | null }>("wheelPlan", target?.node ?? null, action.direction, action.amount),
        );
        await ctx.step(this.overlay("glideTo", plan.point.x, plan.point.y));
        await ctx.step(this.call("watch", null));
        await ctx.step(this.input("Input.dispatchMouseEvent", [{ type: "mouseWheel", ...plan.point, deltaX: plan.delta.left, deltaY: plan.delta.top }], ctx.signal));
        const seen = await ctx.step(this.call<{ wheelPrevented: boolean }>("watched", null));
        const scroll = await ctx.step(this.call<ScrollState>("wheelResult", null));
        return {
          action: "scroll",
          ...(plan.target ? { target: { ref: target?.ref ?? null, ...plan.target } } : {}),
          scroll,
          ...(seen.wheelPrevented ? { warning: "The page handled the wheel event itself instead of scrolling." } : {}),
        };
      }
    }
  }

  /** The field `browser_type` types into: its target, else whatever has focus. */
  private async typingTarget(target: ActionTarget | null, ctx: ActContext) {
    if (target) {
      const a = await this.approach(target, ctx, false);
      return { node: a.node, summary: a.summary };
    }
    const focused = await ctx.step(this.callForNode("focused"));
    if (!focused || typeof focused === "string") {
      throw new AgentActionError("NO_FOCUSED_FIELD", "No field has focus. Pass a ref, selector, or x and y for the field to type into.");
    }
    const reached = unwrap(await ctx.step(this.call<Approach | PageRefusal>("approach", focused, null, "The focused field", false)));
    await ctx.step(this.overlay("glideTo", reached.point.x, reached.point.y));
    return { node: focused, summary: { ref: await ctx.step(this.refOf(focused)), ...reached.target } };
  }
}
