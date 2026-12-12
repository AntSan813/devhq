/**
 * Page diagnostics for agents (`browser_console`, `browser_network`) and for
 * annotations (the "Recent page errors" in `feedback.md`): what a page logged
 * and which of its requests failed. Annotations' come from the extension's
 * in-page recorder (`extension/src/page-diagnostics-recorder.ts`); agents'
 * from the CDP driver (`extension/src/cdp-driver.ts`), which records through
 * `chrome.debugger` and puts the recorder's earlier entries first.
 * Everything here comes from the page, which can write anything into it, so
 * every hop that receives it (the extension, then devhq serve) runs it
 * through these sanitizers again.
 *
 * Pure TypeScript with no Node or Bun imports, like `chrome-protocol.ts`:
 * the extension bundles share it.
 */

import { isLocalOrLanHost, normalizePreviewDomains, previewDomainPatterns } from "./chrome-protocol";

/** Window events the content script and the page's recorder talk over; their payloads are JSON strings. */
export const DIAGNOSTICS_REQUEST_EVENT = "__devhq_diagnostics_request_v1";
export const DIAGNOSTICS_RESPONSE_EVENT = "__devhq_diagnostics_response_v1";

/** The recorder's per-buffer caps. Errors and warnings are kept apart so a flood of warnings never evicts an error. */
export const MAX_CONSOLE_ERRORS = 100;
export const MAX_CONSOLE_WARNINGS = 100;
export const MAX_FAILED_REQUESTS = 100;
export const MAX_OK_REQUESTS = 50;

export const MAX_MESSAGE_CHARS = 600;
export const MAX_STACK_LINES = 5;
export const MAX_STACK_CHARS = 1_000;
export const MAX_URL_CHARS = 1_000;
export const MAX_SNIPPET_CHARS = 400;
export const MAX_ERROR_CHARS = 200;

export const DEFAULT_DIAGNOSTICS_LIMIT = 50;
export const MAX_DIAGNOSTICS_LIMIT = 100;

/** A recorder reply larger than this is refused unread: the honest maximum is a few hundred KB. */
export const MAX_DIAGNOSTICS_RESPONSE_CHARS = 2_000_000;

/** What an annotation brings along: errors from this long before it, at most this many of each kind. */
export const RECENT_ERRORS_WINDOW_MS = 5 * 60_000;
export const RECENT_ERRORS_PER_KIND = 5;

export type ConsoleLevel = "error" | "warn" | "exception" | "rejection";
export type NetworkTransport = "fetch" | "xhr" | "resource";
export type DiagnosticsBuffer = "console" | "network";
/** What a read may empty afterwards: one buffer, or both (when the person allows the agent back on a tab). */
export type DiagnosticsClear = DiagnosticsBuffer | "all";

export interface ConsoleEntry {
  id: number;
  ts: number;
  level: ConsoleLevel;
  message: string;
  /** How many times in a row the page logged exactly this. */
  count?: number;
  source?: string;
  line?: number;
  col?: number;
  stack?: string;
}

export interface NetworkEntry {
  id: number;
  ts: number;
  transport: NetworkTransport;
  method: string;
  url: string;
  /** HTTP status; 0 when no response arrived (network error, CORS, timeout, abort). */
  status: number;
  statusText?: string;
  durationMs: number;
  /** A 4xx/5xx, a network error, or a timeout. A request the page cancelled itself is not a failure. */
  failed: boolean;
  error?: string;
  responseSnippet?: string;
}

/** One read of a page's buffers. */
export interface PageDiagnostics {
  /** The page as the content script sees it (never as the page reports itself). */
  url: string;
  /** Whether the recorder is running in the page; false when devhq couldn't start it there. */
  capturing: boolean;
  /** When the recorder started watching this page (epoch ms). */
  startedAt: number | null;
  /** The recorder arrived after the page's own scripts had started (injected, not loaded with it): earlier output may be missing. */
  lateStart: boolean;
  console: ConsoleEntry[];
  network: NetworkEntry[];
  /** Entries evicted by the caps since the page loaded (or since the buffer was last cleared). */
  dropped: { console: number; network: number };
}

/** The errors an annotation carries to `feedback.md`: only failures, only recent. */
export interface PageErrorDigest {
  console: ConsoleEntry[];
  network: NetworkEntry[];
}

// ── Secrets ────────────────────────────────────────────────────────────────

const SENSITIVE_KEY = /^(?:.*(?:token|secret|passw|apikey|api[-_]key|auth|session|jwt|signature|credential|cookie|private[-_]?key).*|key|sig|code|pwd|otp|pin)$/i;

/** Whether a query parameter, JSON key, or object property names something secret. */
export function isSensitiveKey(rawKey: string): boolean {
  let key = rawKey.trim();
  try {
    key = decodeURIComponent(key);
  } catch {
    // Malformed escapes: judge the raw text.
  }
  return SENSITIVE_KEY.test(key);
}

export const REDACTED = "[REDACTED]";

/**
 * Blank out secrets in a URL or in free text holding URLs: sensitive query,
 * fragment, and form parameters (`?token=abc` → `?token=[REDACTED]`, the whole
 * value, `;` and parentheses included), passwords in `user:pass@host`,
 * sensitive JSON string fields (cut-off ones too, since samples are
 * truncated), bearer tokens, and JWTs. Errs toward hiding (`?author=` goes
 * too): a missing value costs less than a leaked one. Idempotent, so every
 * hop can apply it again.
 */
export function redactSecrets(text: string): string {
  return text
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s/?#@:]+):[^\s/?#@]+@/gi, `$1:${REDACTED}@`)
    // `?` ends a key, or `https://a/cb?code` would be judged as one key and its
    // secret missed; it ends a value too, so `?next=/cb?code=x` reaches `code`.
    .replace(/(^|[?&#;\s])([^=?&#;\s"'<>`]{1,100})=([^?&#;\s"'<>`]*)/g, (m, sep: string, key: string, value: string) =>
      value && value !== REDACTED && isSensitiveKey(key) ? `${sep}${key}=${REDACTED}` : m,
    )
    // A secret's value runs on past `;` and `?`, which only ended it above so a secret after one is caught too.
    .replace(/(=\[REDACTED\])[;?][^&#\s"'<>`]*/g, "$1")
    .replace(/("([^"\\]{1,100})"\s*:\s*)"(?:[^"\\]|\\.)*\\?(?:"|$)/g, (m, head: string, key: string) =>
      isSensitiveKey(key) ? `${head}"${REDACTED}"` : m,
    )
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/g, `Bearer ${REDACTED}`)
    .replace(/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}(?:\.[A-Za-z0-9_-]*)?/g, REDACTED);
}

// ── Sanitizing what the page wrote ──────────────────────────────────────────

/** Control characters (bar newline and tab) and bidi overrides: never let page text restyle a terminal or reorder a line. */
const UNSAFE_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

export function clampText(raw: string, max: number): string {
  const clean = raw.replace(UNSAFE_CHARS, "");
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

/** Page text, cut to twice its cap first so a huge forged field costs nothing, then redacted and clamped. */
function pageText(v: string, max: number): string {
  return clampText(redactSecrets(v.slice(0, max * 2)), max).trim();
}

function text(v: unknown, max: number): string | undefined {
  if (typeof v !== "string") return undefined;
  const out = pageText(v, max);
  return out ? out : undefined;
}

function int(v: unknown, min: number, max: number): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : undefined;
}

const CONSOLE_LEVELS: readonly ConsoleLevel[] = ["error", "warn", "exception", "rejection"];
const TRANSPORTS: readonly NetworkTransport[] = ["fetch", "xhr", "resource"];
const MAX_TS = 8.64e15;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function sanitizeConsoleEntry(raw: unknown): ConsoleEntry | null {
  if (!isRecord(raw)) return null;
  const id = int(raw.id, 0, Number.MAX_SAFE_INTEGER);
  const ts = int(raw.ts, 0, MAX_TS);
  const level = CONSOLE_LEVELS.find((l) => l === raw.level);
  const message = typeof raw.message === "string" ? pageText(raw.message, MAX_MESSAGE_CHARS) : undefined;
  if (id === undefined || ts === undefined || !level || message === undefined) return null;
  const count = int(raw.count, 1, 1_000_000);
  const source = text(raw.source, MAX_URL_CHARS);
  const line = int(raw.line, 0, 10_000_000);
  const col = int(raw.col, 0, 10_000_000);
  const stack =
    typeof raw.stack === "string"
      ? text(raw.stack.slice(0, MAX_STACK_CHARS * 2).split("\n").slice(0, MAX_STACK_LINES).join("\n"), MAX_STACK_CHARS)
      : undefined;
  return {
    id,
    ts,
    level,
    message,
    ...(count && count > 1 ? { count } : {}),
    ...(source ? { source } : {}),
    ...(line ? { line } : {}),
    ...(col ? { col } : {}),
    ...(stack ? { stack } : {}),
  };
}

export function sanitizeNetworkEntry(raw: unknown): NetworkEntry | null {
  if (!isRecord(raw)) return null;
  const id = int(raw.id, 0, Number.MAX_SAFE_INTEGER);
  const ts = int(raw.ts, 0, MAX_TS);
  const transport = TRANSPORTS.find((t) => t === raw.transport);
  const url = text(raw.url, MAX_URL_CHARS);
  const status = int(raw.status, 0, 999);
  if (id === undefined || ts === undefined || !transport || !url || status === undefined || typeof raw.failed !== "boolean") return null;
  const method = typeof raw.method === "string" && /^[A-Za-z-]{1,16}$/.test(raw.method) ? raw.method.toUpperCase() : "GET";
  const statusText = text(raw.statusText, 100);
  const error = text(raw.error, MAX_ERROR_CHARS);
  const responseSnippet = text(raw.responseSnippet, MAX_SNIPPET_CHARS);
  return {
    id,
    ts,
    transport,
    method,
    url,
    status,
    ...(statusText ? { statusText } : {}),
    durationMs: int(raw.durationMs, 0, 3_600_000) ?? 0,
    failed: raw.failed,
    ...(error ? { error } : {}),
    ...(responseSnippet ? { responseSnippet } : {}),
  };
}

function entries<T>(raw: unknown, max: number, one: (v: unknown) => T | null): T[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(-max)
    .map(one)
    .filter((e): e is T => e !== null);
}

const MAX_CONSOLE_ENTRIES = MAX_CONSOLE_ERRORS + MAX_CONSOLE_WARNINGS;
const MAX_NETWORK_ENTRIES = MAX_FAILED_REQUESTS + MAX_OK_REQUESTS;

/** A page's buffers as the recorder answered (`url` is filled in by the reader), or null when they aren't buffers at all. */
export function sanitizePageDiagnostics(raw: unknown): PageDiagnostics | null {
  if (!isRecord(raw) || typeof raw.url !== "string") return null;
  const dropped = isRecord(raw.dropped) ? raw.dropped : {};
  const byId = <T extends { id: number }>(a: T, b: T) => a.id - b.id;
  return {
    url: clampText(raw.url, 4_000),
    capturing: raw.capturing === true,
    startedAt: int(raw.startedAt, 0, MAX_TS) ?? null,
    lateStart: raw.lateStart === true,
    console: entries(raw.console, MAX_CONSOLE_ENTRIES, sanitizeConsoleEntry).sort(byId),
    network: entries(raw.network, MAX_NETWORK_ENTRIES, sanitizeNetworkEntry).sort(byId),
    dropped: {
      console: int(dropped.console, 0, Number.MAX_SAFE_INTEGER) ?? 0,
      network: int(dropped.network, 0, Number.MAX_SAFE_INTEGER) ?? 0,
    },
  };
}

/** Buffers for a page the recorder isn't running in. */
export function notCapturing(url: string): PageDiagnostics {
  return { url, capturing: false, startedAt: null, lateStart: false, console: [], network: [], dropped: { console: 0, network: 0 } };
}

// ── Annotations: recent errors only ─────────────────────────────────────────

const isErrorLevel = (e: ConsoleEntry) => e.level !== "warn";

/**
 * The last few console errors and failed requests from the five minutes
 * before `now`, or null when the page has been healthy, so a clean page adds
 * nothing to `feedback.md`.
 */
export function recentPageErrors(diag: PageDiagnostics | null, now: number): PageErrorDigest | null {
  if (!diag) return null;
  const recent = (ts: number) => now - ts <= RECENT_ERRORS_WINDOW_MS;
  const digest = {
    console: diag.console.filter((e) => isErrorLevel(e) && recent(e.ts)).slice(-RECENT_ERRORS_PER_KIND),
    network: diag.network.filter((e) => e.failed && recent(e.ts)).slice(-RECENT_ERRORS_PER_KIND),
  };
  return digest.console.length || digest.network.length ? digest : null;
}

/** An annotation's digest as devhq serve accepts it: re-sanitized, failures only, capped; null when empty or malformed. */
export function sanitizePageErrorDigest(raw: unknown): PageErrorDigest | null {
  if (!isRecord(raw)) return null;
  const digest = {
    console: entries(raw.console, RECENT_ERRORS_PER_KIND, sanitizeConsoleEntry).filter(isErrorLevel),
    network: entries(raw.network, RECENT_ERRORS_PER_KIND, sanitizeNetworkEntry).filter((e) => e.failed),
  };
  return digest.console.length || digest.network.length ? digest : null;
}

// ── The agent tools' arguments ──────────────────────────────────────────────

export const DIAGNOSTICS_METHODS = ["browser_console", "browser_network"] as const;
export type DiagnosticsMethod = (typeof DIAGNOSTICS_METHODS)[number];

export function isDiagnosticsMethod(m: unknown): m is DiagnosticsMethod {
  return typeof m === "string" && (DIAGNOSTICS_METHODS as readonly string[]).includes(m);
}

export type ConsoleLevelFilter = "all" | "error" | "warn";

export type DiagnosticsQuery =
  | { buffer: "console"; tabId: number | null; level: ConsoleLevelFilter; limit: number; clear: boolean }
  | { buffer: "network"; tabId: number | null; failedOnly: boolean; limit: number; clear: boolean };

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const ALLOWED_KEYS: Record<DiagnosticsMethod, readonly string[]> = {
  browser_console: ["tab_id", "level", "limit", "clear"],
  browser_network: ["tab_id", "failed_only", "limit", "clear"],
};

/** Parse `browser_console` / `browser_network` wire arguments. Unknown keys are refused, never ignored. */
export function parseDiagnosticsQuery(method: DiagnosticsMethod, args: Record<string, unknown>): Parsed<DiagnosticsQuery> {
  for (const key of Object.keys(args)) {
    if (!ALLOWED_KEYS[method].includes(key)) return { ok: false, error: `${method} takes no argument "${key}".` };
  }
  let tabId: number | null = null;
  if (args.tab_id !== undefined) {
    if (typeof args.tab_id !== "number" || !Number.isInteger(args.tab_id) || args.tab_id < 0) {
      return { ok: false, error: `${method}'s tab_id must be a non-negative integer.` };
    }
    tabId = args.tab_id;
  }
  let limit = DEFAULT_DIAGNOSTICS_LIMIT;
  if (args.limit !== undefined) {
    if (typeof args.limit !== "number" || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > MAX_DIAGNOSTICS_LIMIT) {
      return { ok: false, error: `${method}'s limit must be an integer from 1 to ${MAX_DIAGNOSTICS_LIMIT}.` };
    }
    limit = args.limit;
  }
  if (args.clear !== undefined && typeof args.clear !== "boolean") return { ok: false, error: `${method}'s clear must be a boolean.` };
  const clear = args.clear === true;
  if (method === "browser_console") {
    const level = args.level === undefined ? "all" : args.level;
    if (level !== "all" && level !== "error" && level !== "warn") {
      return { ok: false, error: 'browser_console\'s level must be "all", "error", or "warn".' };
    }
    return { ok: true, value: { buffer: "console", tabId, level, limit, clear } };
  }
  if (args.failed_only !== undefined && typeof args.failed_only !== "boolean") {
    return { ok: false, error: "browser_network's failed_only must be a boolean." };
  }
  return { ok: true, value: { buffer: "network", tabId, failedOnly: args.failed_only !== false, limit, clear } };
}

// ── What the agent gets back ────────────────────────────────────────────────

type Timed<T extends { ts: number }> = Omit<T, "ts" | "id"> & { at: string };

const timed = <T extends { ts: number; id: number }>({ ts, id: _id, ...rest }: T): Timed<T> => ({ at: new Date(ts).toISOString(), ...rest });

interface DiagnosticsViewBase {
  url: string;
  capturing: boolean;
  capturingSince: string | null;
  /** Said when the agent should know the picture is partial (capture started late, or couldn't start). */
  note?: string;
  /** Entries the buffer's cap evicted before this read. */
  dropped: number;
  cleared: boolean;
}

export interface ConsoleView extends DiagnosticsViewBase {
  entries: Timed<ConsoleEntry>[];
  counts: { errors: number; warnings: number; shown: number };
}

export interface NetworkView extends DiagnosticsViewBase {
  requests: Timed<NetworkEntry>[];
  counts: { failed: number; total: number; shown: number };
}

function viewNote(diag: PageDiagnostics): string | undefined {
  if (!diag.capturing) {
    return "devhq isn't capturing on this page yet. Reload the page so its console and requests are recorded from the start.";
  }
  if (diag.lateStart) {
    return "devhq started watching this page after its scripts had begun to run, so anything they logged or fetched before then is missing. Reload the page to capture it from the start.";
  }
  return undefined;
}

/** The newest `query.limit` matching entries, oldest first, with what the agent needs to judge how complete they are. */
export function diagnosticsView(diag: PageDiagnostics, query: DiagnosticsQuery): ConsoleView | NetworkView {
  const note = viewNote(diag);
  const base = {
    url: redactSecrets(diag.url),
    capturing: diag.capturing,
    capturingSince: diag.startedAt === null ? null : new Date(diag.startedAt).toISOString(),
    ...(note ? { note } : {}),
    dropped: diag.dropped[query.buffer],
    cleared: query.clear,
  };
  if (query.buffer === "console") {
    const matching = diag.console.filter((e) => query.level === "all" || (query.level === "warn" ? e.level === "warn" : isErrorLevel(e)));
    const shown = matching.slice(-query.limit);
    const errors = diag.console.filter(isErrorLevel).length;
    return {
      ...base,
      entries: shown.map(timed),
      counts: { errors, warnings: diag.console.length - errors, shown: shown.length },
    };
  }
  const matching = query.failedOnly ? diag.network.filter((e) => e.failed) : diag.network;
  const shown = matching.slice(-query.limit);
  return {
    ...base,
    requests: shown.map(timed),
    counts: { failed: diag.network.filter((e) => e.failed).length, total: diag.network.length, shown: shown.length },
  };
}

// ── Where the recorder runs from `document_start` ──────────────────────────

/** A match pattern for one host's pages, every port: `http://192.168.0.10/*`. */
const HOST_PATTERN = /^https?:\/\/(\[[0-9a-f:.]+\]|[a-z0-9.-]+)\/\*$/i;

/**
 * The patterns worth asking Chrome about for the hub's host: its pages under
 * either scheme, unless the manifest already grants them. None for a host that
 * isn't localhost or private LAN.
 */
export function diagnosticsHostPatterns(host: string, manifestMatches: readonly string[]): string[] {
  const bare = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!isLocalOrLanHost(bare)) return [];
  const inUrl = bare.includes(":") ? `[${bare}]` : bare;
  return [`http://${inUrl}/*`, `https://${inUrl}/*`].filter((p) => !manifestMatches.includes(p));
}

/**
 * What the recorder is registered on: the manifest's own localhost hosts, plus
 * the private-LAN host patterns and the patterns of the hub's preview domains
 * (previewDomainPatterns) Chrome says it has already granted. Anything else in
 * `grantedPatterns` (`<all_urls>`, another wildcard, a public host) is dropped,
 * so a broad grant never widens it past the LAN and those domains.
 */
export function buildDiagnosticsScriptMatches(
  manifestMatches: readonly string[],
  grantedPatterns: readonly string[],
  previewDomains: readonly string[] = [],
): string[] {
  const preview = new Set(normalizePreviewDomains(previewDomains).flatMap(previewDomainPatterns));
  const allowed = grantedPatterns.filter((p) => {
    if (preview.has(p)) return true;
    const host = HOST_PATTERN.exec(p)?.[1];
    return host !== undefined && isLocalOrLanHost(host);
  });
  return [...new Set([...manifestMatches, ...allowed])];
}
