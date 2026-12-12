import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
} from "fs";
import { join } from "path";
import { devhqDir } from "./paths";

// ── Types ────────────────────────────────────────────────────────────────────

export type LogLevel = "debug" | "info" | "warn" | "error";

/**
 * Coarse-grained source label so the UI viewer can group/filter:
 *   cli    — top-level command entry/exit, argv parsing
 *   ui     — dashboard HTTP requests
 *   agent  — autonomous-agent hooks (Stop / Notification / Bash)
 *   chrome — localhost Chrome bridge WebSocket/RPC events
 *   core   — anything else (registry, config, sync, services)
 */
export type LogSource = "cli" | "ui" | "agent" | "chrome" | "core";

export interface LogEntry {
  /** ISO 8601 with milliseconds. */
  ts: string;
  level: LogLevel;
  source: LogSource;
  /** Short snake_case identifier for the event class. Examples:
   *  "command_start", "command_end", "request", "error",
   *  "agent_stop_hook", "device_paired". */
  event: string;
  /** Free-form structured fields. Errors are normalized via toErrorPayload(). */
  [k: string]: unknown;
}

// ── Paths ────────────────────────────────────────────────────────────────────

const DEFAULT_LOG_DIR = join(devhqDir(), "logs");
let _logDir = DEFAULT_LOG_DIR;

/** Test seam: redirect log writes to a tmp dir. */
export function setLogPath(dir: string): void {
  _logDir = dir;
}
export function resetLogPath(): void {
  _logDir = DEFAULT_LOG_DIR;
}
export function logDir(): string {
  return _logDir;
}

/** Filename for the current day's log. Rotated daily, no compression. */
export function logFilePath(date: Date = new Date()): string {
  const yyyy = date.getUTCFullYear();
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(date.getUTCDate()).padStart(2, "0");
  return join(_logDir, `devhq-${yyyy}-${mm}-${dd}.log`);
}

// ── Level gating ─────────────────────────────────────────────────────────────

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

/**
 * Per-process minimum level. Defaults to "info"; overridable via the
 * DEVHQ_LOG_LEVEL env var ("debug" enables verbose tracing).
 */
function minLevel(): LogLevel {
  const env = (process.env.DEVHQ_LOG_LEVEL ?? "").toLowerCase();
  if (env === "debug" || env === "info" || env === "warn" || env === "error") {
    return env;
  }
  return "info";
}

// ── Write ────────────────────────────────────────────────────────────────────

/**
 * Append a single JSONL line to today's log file. Blocking sync write —
 * we'd rather take ~1ms per call than risk losing entries on a crash.
 *
 * Failures (disk full, permissions) are swallowed to avoid taking down the
 * caller for a logging side-effect; the "log everything" guarantee is
 * best-effort.
 */
export function logEvent(
  level: LogLevel,
  source: LogSource,
  event: string,
  fields: Record<string, unknown> = {},
): void {
  if (LEVEL_RANK[level] < LEVEL_RANK[minLevel()]) return;

  const entry: LogEntry = {
    ts: new Date().toISOString(),
    level,
    source,
    event,
    ...fields,
  };
  const line = JSON.stringify(entry) + "\n";

  try {
    mkdirSync(_logDir, { recursive: true });
    appendFileSync(logFilePath(), line, "utf8");
  } catch {
    // Logging must never throw upstream. Swallow.
  }
}

export const logDebug = (s: LogSource, e: string, f?: Record<string, unknown>) =>
  logEvent("debug", s, e, f);
export const logInfo = (s: LogSource, e: string, f?: Record<string, unknown>) =>
  logEvent("info", s, e, f);
export const logWarn = (s: LogSource, e: string, f?: Record<string, unknown>) =>
  logEvent("warn", s, e, f);
export const logError = (s: LogSource, e: string, f?: Record<string, unknown>) =>
  logEvent("error", s, e, f);

/**
 * Normalize an arbitrary thrown value into a fields-friendly shape so the
 * log entry has both message and stack searchable.
 */
export function toErrorPayload(err: unknown): Record<string, unknown> {
  if (err instanceof Error) {
    return {
      error: err.message,
      stack: err.stack,
      name: err.name,
      // DevhqError carries `code`; surface it so log filters can pick it up.
      code: (err as { code?: unknown }).code,
    };
  }
  return { error: String(err) };
}

// ── Read ─────────────────────────────────────────────────────────────────────

export interface ReadOptions {
  /** Inclusive lower bound on entry.ts (ISO 8601). Default: 7 days ago. */
  since?: string;
  /** Min level — entries below this are excluded. Default: "debug" (no filter). */
  level?: LogLevel;
  /** Restrict to one source. Default: any. */
  source?: LogSource;
  /** Free-text substring match across event+stringified fields. Default: any. */
  search?: string;
  /** Cap on number of rows returned (newest-first). Default: 500. */
  limit?: number;
}

/**
 * Scan the per-day log files in `_logDir`, parse JSONL, filter, and return
 * matching entries newest-first. Swallows malformed lines so a corrupt
 * entry doesn't take out the rest of the read.
 */
export function readLogs(opts: ReadOptions = {}): LogEntry[] {
  if (!existsSync(_logDir)) return [];

  const sinceMs = opts.since
    ? Date.parse(opts.since)
    : Date.now() - 7 * 86_400 * 1_000;
  const minRank = LEVEL_RANK[opts.level ?? "debug"];
  const limit = opts.limit ?? 500;
  const search = opts.search?.toLowerCase() ?? "";

  // Read newest files first (filenames sort lexicographically by date).
  const files = readdirSync(_logDir)
    .filter((f) => f.startsWith("devhq-") && f.endsWith(".log"))
    .sort()
    .reverse();

  const matches: LogEntry[] = [];
  for (const file of files) {
    const path = join(_logDir, file);
    let body = "";
    try {
      body = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    // Parse newest lines first — files are append-only, so reverse the line
    // array before iterating. Slightly slower than a tail-scan, but the per-
    // day files are small enough that the simplicity wins.
    const lines = body.split("\n").reverse();
    for (const line of lines) {
      if (!line.trim()) continue;
      let entry: LogEntry;
      try {
        entry = JSON.parse(line) as LogEntry;
      } catch {
        continue;
      }
      const tsMs = Date.parse(entry.ts);
      if (Number.isFinite(tsMs) && tsMs < sinceMs) continue;
      if (LEVEL_RANK[entry.level] < minRank) continue;
      if (opts.source && entry.source !== opts.source) continue;
      if (search) {
        const hay = (entry.event + " " + JSON.stringify(entry)).toLowerCase();
        if (!hay.includes(search)) continue;
      }
      matches.push(entry);
      if (matches.length >= limit) return matches;
    }
  }
  return matches;
}
