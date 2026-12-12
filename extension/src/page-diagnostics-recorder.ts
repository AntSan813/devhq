/**
 * devhq's page diagnostics recorder. Runs in the page's own JavaScript world
 * (`MAIN`), because only there can it see what the page logs and fetches
 * without a debugger: annotations' "Recent page errors" come from it, and an
 * agent's first read of a page devhq attached to late gets its earlier
 * requests from it (`mergeDiagnostics` in `cdp-driver.ts`).
 *
 * It keeps, in memory and for this page only:
 * - console errors and warnings, uncaught exceptions, and unhandled promise
 *   rejections (100 errors and 100 warnings, so warnings never evict errors);
 * - failed `fetch`/XHR requests and failed script/stylesheet/image loads
 *   (100), plus the most recent successful requests (50).
 * Secrets in URLs and text are blanked as they are recorded; request headers,
 * cookies, and request bodies are never read. A failed response's body is
 * sampled (400 characters, text only) from a clone, so the page's own reader
 * still gets every byte.
 *
 * Every hook passes the page's call through untouched and swallows its own
 * errors, and reading what the page passed never runs the page's code (no
 * getters, no `toString`): devhq must never change what a page does. The content script reads
 * the buffers over a pair of window events (`page-diagnostics.ts`) and treats
 * what comes back as untrusted, since the page can write anything here.
 */
import {
  clampText,
  DIAGNOSTICS_REQUEST_EVENT,
  DIAGNOSTICS_RESPONSE_EVENT,
  isSensitiveKey,
  MAX_CONSOLE_ERRORS,
  MAX_CONSOLE_WARNINGS,
  MAX_ERROR_CHARS,
  MAX_FAILED_REQUESTS,
  MAX_MESSAGE_CHARS,
  MAX_OK_REQUESTS,
  MAX_SNIPPET_CHARS,
  MAX_STACK_CHARS,
  MAX_STACK_LINES,
  MAX_URL_CHARS,
  redactSecrets,
  REDACTED,
  type ConsoleEntry,
  type ConsoleLevel,
  type NetworkEntry,
} from "../../src/core/chrome-diagnostics";

/** Marks a page as recorded: injecting the recorder again is a no-op. */
export const DIAGNOSTICS_MARK = Symbol.for("devhq.diagnostics.v1");

/** The parts of `window` the recorder touches; a real `Window` is one. */
export interface PageWindow extends EventTarget {
  console: Console;
  fetch?: typeof fetch;
  XMLHttpRequest?: typeof XMLHttpRequest;
  location: { href: string };
  performance: Pick<Performance, "now"> & Partial<Pick<Performance, "getEntriesByName">>;
  CustomEvent: typeof CustomEvent;
  document?: { readyState: string; scripts: { length: number } };
}

/** A first-in, first-out buffer of at most `max` entries that counts what it evicted. */
export class Ring<T> {
  readonly items: T[] = [];
  dropped = 0;
  constructor(private readonly max: number) {}
  push(item: T): T {
    this.items.push(item);
    if (this.items.length > this.max) {
      this.items.shift();
      this.dropped++;
    }
    return item;
  }
  clear(): void {
    this.items.length = 0;
    this.dropped = 0;
  }
}

// ── Turning console arguments into one line of text ────────────────────────
//
// The console itself shows objects without running page code, so describing
// them must not either: no getters, no `toString`/`valueOf`, no
// `Symbol.toStringTag` lookups. Values are read only through property
// descriptors, kinds are told apart with `instanceof`. (A `Proxy` still sees
// its `ownKeys` and `getOwnPropertyDescriptor` traps: no script can tell one apart.)

const MAX_DEPTH = 2;
const MAX_ITEMS = 10;
const MAX_NESTED_STRING = 120;
/** What a request's URL reads as when the page passed something devhq won't stringify for it. */
const UNREADABLE_URL = "[URL not a string]";

/** An own data property's value, or null for a missing one or an accessor (which is never called). */
function ownData(obj: object, key: PropertyKey): { value: unknown } | null {
  const d = Object.getOwnPropertyDescriptor(obj, key);
  return d && "value" in d ? { value: d.value } : null;
}

const isError = (v: unknown): v is Error => v instanceof Error;

function errorHead(e: { name?: unknown; message?: unknown }): string {
  const name = typeof e.name === "string" && e.name ? e.name : "Error";
  return typeof e.message === "string" && e.message ? `${name}: ${e.message}` : name;
}

/** A frame in devhq's own hooks (a failed fetch's error is made inside the wrapper): never the page's code. */
const OWN_FRAME = /\/page-diagnostics-main\.js:\d/;

/** The first few `at …` frames of a V8 stack, without the message line it starts with or devhq's own frames. */
export function stackFrames(stack: unknown): string | undefined {
  if (typeof stack !== "string") return undefined;
  const lines = stack.slice(0, MAX_STACK_CHARS * 4).split("\n").map((l) => l.trim()).filter((l) => !OWN_FRAME.test(l));
  const frames = lines.filter((l) => l.startsWith("at "));
  const picked = (frames.length ? frames : lines.slice(1)).slice(0, MAX_STACK_LINES).map((l) => l.slice(0, 300));
  return picked.length ? clampText(redactSecrets(picked.join("\n")), MAX_STACK_CHARS) : undefined;
}

function describeNode(n: Node): string {
  if (n.nodeType === 1) {
    const el = n as Element;
    const id = el.id ? `#${el.id}` : "";
    const cls = typeof el.className === "string" ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 3).map((c) => `.${c}`).join("") : "";
    return `<${el.nodeName.toLowerCase()}${id}${cls}>`;
  }
  if (n.nodeType === 3) return `#text ${JSON.stringify((n.textContent ?? "").slice(0, 60))}`;
  return n.nodeName;
}

function constructorName(obj: object): string {
  const proto = Object.getPrototypeOf(obj);
  if (!proto || proto === Object.prototype) return "";
  const ctor = ownData(proto, "constructor")?.value;
  const name = typeof ctor === "function" ? ownData(ctor, "name")?.value : undefined;
  return typeof name === "string" && name !== "Object" ? name : "";
}

function describeSlot(obj: object, key: string, depth: number, ancestors: Set<object>): string {
  const d = Object.getOwnPropertyDescriptor(obj, key);
  if (!d) return "<empty>";
  if ("value" in d) return describeValue(d.value, depth, ancestors);
  return d.get && d.set ? "[Getter/Setter]" : d.get ? "[Getter]" : "[Setter]";
}

/**
 * A value as a short, readable string: never deeper than two levels, never
 * more than ten items, cycles marked, secrets blanked, and no page code run
 * to read it (accessors show as `[Getter]`).
 */
export function describeValue(v: unknown, depth = 0, ancestors: Set<object> = new Set()): string {
  switch (typeof v) {
    case "string":
      return depth === 0 ? v : JSON.stringify(v.length > MAX_NESTED_STRING ? `${v.slice(0, MAX_NESTED_STRING)}…` : v);
    case "number":
    case "boolean":
    case "undefined":
      return String(v);
    case "bigint":
      return `${v}n`;
    case "symbol":
      return v.toString();
    case "function": {
      const name = ownData(v, "name")?.value;
      return `ƒ ${typeof name === "string" && name ? name : "anonymous"}()`;
    }
  }
  if (v === null) return "null";
  const obj = v as object;
  if (ancestors.has(obj)) return "[Circular]";
  try {
    if (isError(obj)) return errorHead(obj);
    if (typeof Node === "function" && obj instanceof Node) return describeNode(obj);
    if (typeof Window === "function" && obj instanceof Window) return "Window";
    if (obj instanceof Date) return Number.isNaN(obj.getTime()) ? "Invalid Date" : obj.toISOString();
    if (obj instanceof RegExp) return `/${obj.source}/${obj.flags}`;
    if (obj instanceof Map) return `Map(${obj.size})`;
    if (obj instanceof Set) return `Set(${obj.size})`;
    if (obj instanceof Promise) return "Promise";
    ancestors.add(obj);
    try {
      if (Array.isArray(obj)) {
        const length = ownData(obj, "length")?.value;
        const n = typeof length === "number" ? length : 0;
        if (depth >= MAX_DEPTH) return `Array(${n})`;
        const items = Array.from({ length: Math.min(n, MAX_ITEMS) }, (_, i) => describeSlot(obj, String(i), depth + 1, ancestors));
        return `[${items.join(", ")}${n > MAX_ITEMS ? `, …${n - MAX_ITEMS} more` : ""}]`;
      }
      const ctor = constructorName(obj);
      if (depth >= MAX_DEPTH) return ctor ? `${ctor} {…}` : "{…}";
      const keys = Object.keys(obj);
      const fields = keys
        .slice(0, MAX_ITEMS)
        .map((k) => `${k}: ${isSensitiveKey(k) ? `"${REDACTED}"` : describeSlot(obj, k, depth + 1, ancestors)}`);
      return `${ctor ? `${ctor} ` : ""}{${fields.join(", ")}${keys.length > MAX_ITEMS ? ", …" : ""}}`;
    } finally {
      ancestors.delete(obj);
    }
  } catch {
    return "[unreadable]";
  }
}

/** `%d`/`%f` of a number or numeric string; anything else is NaN rather than converted with page code. */
function asNumber(arg: unknown, integer: boolean): string {
  const n = typeof arg === "number" ? arg : typeof arg === "string" ? Number.parseFloat(arg) : typeof arg === "bigint" ? Number(arg) : Number.NaN;
  return String(integer ? Math.trunc(n) : n);
}

/**
 * One console call's arguments as the console would print them, `%s`/`%d`/
 * `%o`/`%c` substitutions applied (React's warnings use them), plus the stack
 * of the first `Error` among them.
 */
export function formatConsoleArgs(args: readonly unknown[]): { message: string; stack?: string } {
  const rest = [...args];
  const parts: string[] = [];
  if (typeof rest[0] === "string" && rest[0].includes("%")) {
    const format = rest.shift() as string;
    parts.push(
      format.replace(/%[sdifoOc]/g, (spec) => {
        if (rest.length === 0) return spec;
        const arg = rest.shift();
        switch (spec) {
          case "%c":
            return "";
          case "%d":
          case "%i":
            return asNumber(arg, true);
          case "%f":
            return asNumber(arg, false);
          case "%s":
            return typeof arg === "string" ? arg : describeValue(arg, 1);
          default:
            return describeValue(arg, 1);
        }
      }),
    );
  }
  for (const arg of rest) parts.push(describeValue(arg));
  const error = args.find(isError);
  const message = clampText(redactSecrets(parts.join(" ").slice(0, MAX_MESSAGE_CHARS * 2)), MAX_MESSAGE_CHARS).trim();
  const stack = error ? stackFrames(error.stack) : undefined;
  return stack ? { message, stack } : { message };
}

// ── Requests ────────────────────────────────────────────────────────────────

/** Response types worth sampling: text, JSON, XML, JavaScript, form data. Never images, fonts, or other binary. */
const TEXTUAL_TYPE = /^\s*(?:text\/|application\/(?:[\w.-]*\+)?(?:json|xml|javascript|x-www-form-urlencoded)\b)/i;

/**
 * How long the sample may wait on a slow body. A clone is a branch of a teed
 * stream, and the page's own cancel of the body only reaches the server once
 * both branches cancel, so the sample never holds it longer than this.
 */
export const SNIPPET_READ_MS = 1_000;

function snippetText(raw: string): string | undefined {
  return clampText(redactSecrets(raw.slice(0, MAX_SNIPPET_CHARS * 2)), MAX_SNIPPET_CHARS).trim() || undefined;
}

/**
 * The start of a failed response's body, read from a clone (the page's own
 * reader still gets every byte), only as far as the snippet needs, and for
 * at most `SNIPPET_READ_MS`.
 */
export async function responseSnippet(res: Response, timeoutMs = SNIPPET_READ_MS): Promise<string | undefined> {
  if (!TEXTUAL_TYPE.test(res.headers.get("content-type") ?? "")) return undefined;
  const reader = res.clone().body?.getReader();
  if (!reader) return undefined;
  const giveUp = setTimeout(() => {
    reader.cancel().catch(() => {});
  }, timeoutMs);
  const decoder = new TextDecoder();
  let text = "";
  try {
    while (text.length < MAX_SNIPPET_CHARS) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    clearTimeout(giveUp);
    reader.cancel().catch(() => {});
  }
  return snippetText(text);
}

function xhrSnippet(xhr: XMLHttpRequest): string | undefined {
  if (!TEXTUAL_TYPE.test(xhr.getResponseHeader("content-type") ?? "")) return undefined;
  if (xhr.responseType === "" || xhr.responseType === "text") return snippetText(xhr.responseText);
  if (xhr.responseType === "json") return snippetText(JSON.stringify(xhr.response) ?? "");
  return undefined;
}

/**
 * The method and URL a page asked for, read without running its code: a
 * string, a `URL`, or a `Request`, and `init.method` only as plain data.
 * Anything else (an object with its own `toString`) is left to `fetch`; the
 * URL comes from the response instead.
 */
function requestOf(input: unknown, init: unknown): { method: string; url: string | null } {
  let url: string | null = null;
  let method = "GET";
  if (typeof input === "string") url = input;
  else if (typeof URL === "function" && input instanceof URL) url = input.href;
  else if (typeof Request === "function" && input instanceof Request) {
    url = input.url;
    method = input.method;
  }
  const initMethod = init && typeof init === "object" ? ownData(init, "method")?.value : undefined;
  if (typeof initMethod === "string") method = initMethod;
  return { method: method.toUpperCase(), url };
}

// ── Installing it ───────────────────────────────────────────────────────────

/** Start recording in `win`. False when it already records (a second injection), which changes nothing. */
export function installPageDiagnostics(win: PageWindow): boolean {
  const marked = win as unknown as Record<symbol, unknown>;
  if (marked[DIAGNOSTICS_MARK]) return false;
  const startedAt = Date.now();
  // Loaded with the page (document_start) there is no script yet; injected later, some may already have logged or fetched.
  const lateStart = win.document ? win.document.readyState !== "loading" || win.document.scripts.length > 0 : false;
  try {
    Object.defineProperty(win, DIAGNOSTICS_MARK, { value: { version: 1, startedAt }, enumerable: false });
  } catch {
    return false;
  }

  const errors = new Ring<ConsoleEntry>(MAX_CONSOLE_ERRORS);
  const warnings = new Ring<ConsoleEntry>(MAX_CONSOLE_WARNINGS);
  const failedRequests = new Ring<NetworkEntry>(MAX_FAILED_REQUESTS);
  const okRequests = new Ring<NetworkEntry>(MAX_OK_REQUESTS);
  let nextId = 1;
  // A getter or a hook that logs while we record must not loop back into the recorder.
  let recording = false;

  const absoluteUrl = (raw: string): string => {
    const head = raw.slice(0, MAX_URL_CHARS * 2);
    try {
      return new URL(head, win.location.href).href;
    } catch {
      return head;
    }
  };

  const recordConsole = (level: ConsoleLevel, message: string, extra: Pick<ConsoleEntry, "stack" | "source" | "line" | "col">) => {
    const ring = level === "warn" ? warnings : errors;
    const last = ring.items[ring.items.length - 1];
    if (last && last.level === level && last.message === message && last.stack === extra.stack && last.source === extra.source) {
      last.count = (last.count ?? 1) + 1;
      last.ts = Date.now();
      return;
    }
    const defined = Object.fromEntries(Object.entries(extra).filter(([, v]) => v !== undefined && v !== ""));
    ring.push({ id: nextId++, ts: Date.now(), level, message, ...defined });
  };

  const guarded = (fn: () => void) => {
    if (recording) return;
    recording = true;
    try {
      fn();
    } catch {
      // Recording is best-effort; the page's own call already went (or goes) through untouched.
    } finally {
      recording = false;
    }
  };

  const recordRequest = (entry: Omit<NetworkEntry, "id">): NetworkEntry => {
    const clean: NetworkEntry = {
      ...entry,
      id: nextId++,
      url: clampText(redactSecrets(entry.url), MAX_URL_CHARS),
      ...(entry.error ? { error: clampText(redactSecrets(entry.error), MAX_ERROR_CHARS) } : {}),
    };
    return (clean.failed ? failedRequests : okRequests).push(clean);
  };

  // Console errors and warnings: the page's call goes through first-class, unchanged.
  for (const level of ["error", "warn"] as const) {
    const original = win.console[level];
    if (typeof original !== "function") continue;
    win.console[level] = new Proxy(original, {
      apply(target, thisArg, args: unknown[]) {
        guarded(() => {
          const { message, stack } = formatConsoleArgs(args);
          recordConsole(level, message, { stack });
        });
        return Reflect.apply(target, thisArg, args);
      },
    });
  }

  // Uncaught exceptions (on window), and scripts, stylesheets, and images that failed to load (on their element).
  win.addEventListener(
    "error",
    (event) =>
      guarded(() => {
        const target = event.target as { tagName?: unknown; src?: unknown; href?: unknown; currentSrc?: unknown } | null;
        if (target && target !== (win as EventTarget) && typeof target.tagName === "string") {
          const raw = [target.currentSrc, target.src, target.href].find((u): u is string => typeof u === "string" && u !== "");
          if (!raw) return;
          const url = absoluteUrl(raw);
          let status = 0;
          try {
            const timing = win.performance.getEntriesByName?.(url, "resource").at(-1) as { responseStatus?: unknown } | undefined;
            if (typeof timing?.responseStatus === "number") status = timing.responseStatus;
          } catch {
            // Resource timing is a nicety: without it the failure is still recorded.
          }
          recordRequest({
            ts: Date.now(),
            transport: "resource",
            method: "GET",
            url,
            status,
            durationMs: 0,
            failed: true,
            error: `<${target.tagName.toLowerCase()}> failed to load`,
          });
          return;
        }
        const e = event as ErrorEvent;
        const error: unknown = e.error;
        const raw = e.message || (isError(error) ? errorHead(error) : "Script error.");
        const message = clampText(redactSecrets(raw.slice(0, MAX_MESSAGE_CHARS * 2)), MAX_MESSAGE_CHARS);
        recordConsole("exception", message, {
          stack: isError(error) ? stackFrames(error.stack) : undefined,
          source: e.filename ? clampText(redactSecrets(e.filename), MAX_URL_CHARS) : undefined,
          line: e.lineno || undefined,
          col: e.colno || undefined,
        });
      }),
    true,
  );

  win.addEventListener("unhandledrejection", (event) =>
    guarded(() => {
      const { message, stack } = formatConsoleArgs([(event as PromiseRejectionEvent).reason]);
      recordConsole("rejection", message || "Unhandled promise rejection", { stack });
    }),
  );

  // fetch: the page gets a promise settling exactly as the browser's does, one step later. Not the browser's own
  // promise: watching that one would mark its rejection handled, and an ignored failed fetch must still surface
  // as an unhandled rejection.
  const nativeFetch = win.fetch;
  if (typeof nativeFetch === "function") {
    win.fetch = new Proxy(nativeFetch, {
      apply(target, thisArg, args: unknown[]) {
        const started = win.performance.now();
        const ts = Date.now();
        const promise = Reflect.apply(target, thisArg, args) as Promise<Response>;
        let request: { method: string; url: string | null } = { method: "GET", url: null };
        try {
          request = requestOf(args[0], args[1]);
        } catch {
          // A hostile argument (a proxy whose traps throw): the request still goes, unlabeled.
        }
        const { method, url } = request;
        const durationMs = () => Math.round(win.performance.now() - started);
        return promise.then(
          (res) => {
            guarded(() => {
              const failed = res.status >= 400;
              const entry = recordRequest({
                ts,
                transport: "fetch",
                method,
                url: url === null ? res.url || UNREADABLE_URL : absoluteUrl(url),
                status: res.status,
                ...(res.statusText ? { statusText: res.statusText } : {}),
                durationMs: durationMs(),
                failed,
              });
              // Cloned before the page's own handlers run, so its body is still unread.
              if (failed) {
                responseSnippet(res).then(
                  (snippet) => {
                    if (snippet) entry.responseSnippet = snippet;
                  },
                  () => {},
                );
              }
            });
            return res;
          },
          (err: unknown) => {
            guarded(() => {
              const aborted = err instanceof DOMException && err.name === "AbortError";
              recordRequest({
                ts,
                transport: "fetch",
                method,
                url: url === null ? UNREADABLE_URL : absoluteUrl(url),
                status: 0,
                durationMs: durationMs(),
                failed: !aborted,
                error: aborted ? "aborted by the page" : isError(err) ? errorHead(err) : "rejected",
              });
            });
            throw err;
          },
        );
      },
    });
  }

  // XMLHttpRequest: note what open() was given once the browser accepted it, report once loadend fires. Listeners go
  // on through the addEventListener captured now, before a page library (zone.js) can wrap it.
  const Xhr = win.XMLHttpRequest;
  const addListener = EventTarget.prototype.addEventListener;
  if (typeof Xhr === "function") {
    const proto = Xhr.prototype;
    const opened = new WeakMap<object, { method: string; url: string | null }>();
    proto.open = new Proxy(proto.open, {
      apply(target, xhr: object, args: unknown[]) {
        const result = Reflect.apply(target, xhr, args);
        try {
          const [method, url] = args;
          opened.set(xhr, {
            method: typeof method === "string" ? method.toUpperCase() : "GET",
            url: typeof url === "string" ? absoluteUrl(url) : typeof URL === "function" && url instanceof URL ? url.href : null,
          });
        } catch {
          opened.delete(xhr);
        }
        return result;
      },
    });
    proto.send = new Proxy(proto.send, {
      apply(target, xhr: XMLHttpRequest, args: unknown[]) {
        const req = opened.get(xhr);
        const listening = new AbortController();
        try {
          if (req) watchXhr(xhr, req, listening.signal);
        } catch {
          // Unwatched, never broken.
        }
        try {
          return Reflect.apply(target, xhr, args);
        } catch (err) {
          // The browser refused to send: nothing will load, and a later send() must not report twice.
          listening.abort();
          throw err;
        }
      },
    });
  }

  /** Report one send once it ends: the listeners go away with `signal` if the browser refuses the send. */
  function watchXhr(xhr: XMLHttpRequest, req: { method: string; url: string | null }, signal: AbortSignal): void {
    const started = win.performance.now();
    const ts = Date.now();
    let outcome: "load" | "error" | "timeout" | "abort" = "load";
    const on = (type: string, fn: () => void) => addListener.call(xhr, type, fn, { once: true, signal });
    for (const type of ["error", "timeout", "abort"] as const) {
      on(type, () => {
        outcome = type;
      });
    }
    on("loadend", () =>
      guarded(() => {
        const aborted = outcome === "abort";
        const status = xhr.status;
        const entry = recordRequest({
          ts,
          transport: "xhr",
          method: req.method,
          url: req.url ?? (xhr.responseURL || UNREADABLE_URL),
          status,
          ...(xhr.statusText ? { statusText: xhr.statusText } : {}),
          durationMs: Math.round(win.performance.now() - started),
          failed: !aborted && (status >= 400 || status === 0),
          ...(aborted ? { error: "aborted by the page" } : status === 0 ? { error: outcome === "timeout" ? "timed out" : "network error" } : {}),
        });
        if (status >= 400) {
          const snippet = xhrSnippet(xhr);
          if (snippet) entry.responseSnippet = snippet;
        }
      }),
    );
  }

  // The content script's reads: answer synchronously, then empty a buffer if asked.
  const merged = <T extends { id: number }>(a: Ring<T>, b: Ring<T>) => [...a.items, ...b.items].sort((x, y) => x.id - y.id);
  win.addEventListener(DIAGNOSTICS_REQUEST_EVENT, (event) => {
    try {
      const detail: unknown = (event as CustomEvent).detail;
      if (typeof detail !== "string" || detail.length > 1_000) return;
      const req = JSON.parse(detail) as { id?: unknown; clear?: unknown };
      if (typeof req.id !== "string") return;
      const reply = JSON.stringify({
        id: req.id,
        capturing: true,
        startedAt,
        lateStart,
        console: merged(errors, warnings),
        network: merged(failedRequests, okRequests),
        dropped: { console: errors.dropped + warnings.dropped, network: failedRequests.dropped + okRequests.dropped },
      });
      if (req.clear === "console" || req.clear === "all") {
        errors.clear();
        warnings.clear();
      }
      if (req.clear === "network" || req.clear === "all") {
        failedRequests.clear();
        okRequests.clear();
      }
      win.dispatchEvent(new win.CustomEvent(DIAGNOSTICS_RESPONSE_EVENT, { detail: reply }));
    } catch {
      // No answer reads as "not capturing", which is the truth if we can't answer.
    }
  });
  return true;
}
