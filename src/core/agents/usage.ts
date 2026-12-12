/**
 * Fuel: how much of a harness's plan is used, in its 5-hour window and its
 * week, and when each resets. Read only from what the harness's own CLI
 * stores on this machine or reports by its own command: devhq calls no
 * external usage API itself. Anything the store can't answer is null,
 * never zero. A reader returns the newest reading its store holds, however
 * old: asOf says what of it still stands at a given moment, so a reading
 * kept a while (the pages keep the last one) is judged when it is shown.
 *
 * Where each harness keeps its local usage cache:
 * - Claude Code keeps the last answer of the endpoint its /usage screen
 *   asks in `~/.claude.json` (`$CLAUDE_CONFIG_DIR/.claude.json` when set),
 *   under `cachedUsageUtilization`: `{fetchedAtMs, accountUuid,
 *   utilization: {five_hour, seven_day, …}}`, each window
 *   `{utilization: 0–100, resets_at: ISO}` or null. Undocumented, so every
 *   field is read defensively and a shape that changed reads as unknown.
 * - Codex writes its rate limits into its session files
 *   (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`) with each turn's
 *   token count: an `event_msg` whose payload is `{type: "token_count",
 *   rate_limits: {limit_id, primary, secondary}}`, each window
 *   `{used_percent, window_minutes, resets_at}` (epoch seconds) or null.
 *   The window's length says which it is: 300 minutes, or 10080 for the
 *   week. `limit_id` names the limit a line measures: Codex 0.167 keeps
 *   more than one (codex-rs/codex-api/src/rate_limits.rs), and only
 *   "codex", the plan's own, is its fuel. An older Codex wrote one limit
 *   and no id.
 * - agy keeps no usage file under ~/.gemini, but reports its quotas with
 *   `agy usage --json`: `{status: "SUCCESS", command: {name: "usage",
 *   data: {groups: [{name, buckets: [{id, window: "5h" | "weekly",
 *   remaining_fraction: 0–1, reset_time: ISO}]}]}}}`. Each group is a model
 *   family with its own buckets; the tightest bucket of each window is its
 *   fuel, since that is the one that stops him first. It asks agy's
 *   service, so it is run with a time limit and kept for a few minutes.
 * - pi bills API keys, and keeps no plan windows: it has no `usage`.
 */
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { runBounded, type BoundedResult } from "../run-bounded";

export interface UsageWindow {
  /** The share used, 0 to 100. */
  usedPct: number;
  /** When it resets, epoch ms; null when the store didn't say. */
  resetsAt: number | null;
}

export interface UsageSnapshot {
  /** The 5-hour window; null when unknown, or when the plan has none. */
  fiveHour: UsageWindow | null;
  /** The 7-day window; null when unknown. */
  week: UsageWindow | null;
  /** When the harness read these figures, epoch ms: how stale they are is the caller's to show. */
  at: number;
}

export interface UsageSource {
  /** The account's home (default: accountHome). Not DEVHQ_HOME: these files are the harness's, not devhq's. */
  home?: string;
  env?: Record<string, string | undefined>;
  /** Now, epoch ms: which recent session files Codex's reader looks in. */
  now?: number;
}

/** The account's home, where the harnesses keep their files: HOME as it is now, else the OS's. */
export const accountHome = (): string => process.env.HOME || homedir();

const FIVE_HOURS_MIN = 300;
const WEEK_MIN = 7 * 24 * 60;

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const pct = (v: number) => Math.min(100, Math.max(0, v));

/**
 * How long after its store measured it a window's share is still told. A
 * store measures only while its harness is used, so an old reading says
 * what the window held then, not now; without this, a window whose reset
 * the store didn't say was told for ever (review s2f #7). The 5-hour
 * window is given an hour past its length, the week two days.
 */
export const FRESH_FOR_MS = { fiveHour: 6 * 3_600_000, week: 2 * 86_400_000 } as const;

/**
 * A reading as it stands at `now`. A window whose reset has passed since,
 * or that was measured longer ago than FRESH_FOR_MS, is unknown again: its
 * window may hold use since, from elsewhere, so it isn't zero either. A
 * reading with no window left says nothing: null.
 */
export function asOf(reading: UsageSnapshot | null, now: number): UsageSnapshot | null {
  if (!reading) return null;
  const age = now - reading.at;
  const live = (w: UsageWindow | null, freshFor: number) => (w && age <= freshFor && (w.resetsAt === null || w.resetsAt > now) ? w : null);
  const fiveHour = live(reading.fiveHour, FRESH_FOR_MS.fiveHour);
  const week = live(reading.week, FRESH_FOR_MS.week);
  return fiveHour || week ? { ...reading, fiveHour, week } : null;
}

// ── Claude ──────────────────────────────────────────────────────────────────

/** Where Claude Code keeps its config, the usage cache with it. */
export function claudeConfigFile(home: string, env: Record<string, string | undefined>): string {
  return join(env.CLAUDE_CONFIG_DIR || home, ".claude.json");
}

function claudeWindow(w: unknown): UsageWindow | null {
  if (!isRecord(w) || !finite(w.utilization)) return null;
  const resets = typeof w.resets_at === "string" ? Date.parse(w.resets_at) : NaN;
  return { usedPct: pct(w.utilization), resetsAt: Number.isNaN(resets) ? null : resets };
}

/**
 * Claude Code's cached usage, from its parsed config: null when there is
 * no cache, when it is for another account than the one logged in, or
 * when it holds neither window.
 */
export function parseClaudeUsage(config: unknown): UsageSnapshot | null {
  if (!isRecord(config)) return null;
  const cache = config.cachedUsageUtilization;
  if (!isRecord(cache) || !finite(cache.fetchedAtMs) || !isRecord(cache.utilization)) return null;
  const account = isRecord(config.oauthAccount) ? config.oauthAccount.accountUuid : undefined;
  if (typeof account === "string" && typeof cache.accountUuid === "string" && account !== cache.accountUuid) return null;
  const fiveHour = claudeWindow(cache.utilization.five_hour);
  const week = claudeWindow(cache.utilization.seven_day);
  return fiveHour || week ? { fiveHour, week, at: cache.fetchedAtMs } : null;
}

export async function claudeUsage(o: UsageSource = {}): Promise<UsageSnapshot | null> {
  const file = claudeConfigFile(o.home ?? accountHome(), o.env ?? process.env);
  let config: unknown;
  try {
    config = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    // None, or caught while Claude Code rewrites it: unknown for now.
    return null;
  }
  return parseClaudeUsage(config);
}

// ── Codex ───────────────────────────────────────────────────────────────────

/** Where Codex keeps its session files. */
export function codexSessionsDir(home: string, env: Record<string, string | undefined>): string {
  return join(env.CODEX_HOME || join(home, ".codex"), "sessions");
}

function codexWindow(w: Record<string, unknown>, at: number): UsageWindow | null {
  if (!finite(w.used_percent)) return null;
  const resetsAt = finite(w.resets_at) ? w.resets_at * 1000 : finite(w.resets_in_seconds) ? at + w.resets_in_seconds * 1000 : null;
  return { usedPct: pct(w.used_percent), resetsAt };
}

/** The limit whose windows are Codex's fuel. */
export const CODEX_LIMIT_ID = "codex";

/**
 * The rate limits one rollout line carries for the codex limit, or null
 * for any other line, another limit's included: two limits' windows never
 * mix. Each window is placed by its length; one that doesn't say (older
 * Codex) by its slot, primary being the 5-hour one.
 */
export function parseCodexLine(line: string): UsageSnapshot | null {
  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(entry) || !isRecord(entry.payload) || entry.payload.type !== "token_count") return null;
  const limits = entry.payload.rate_limits;
  const at = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
  if (!isRecord(limits) || Number.isNaN(at)) return null;
  if (limits.limit_id !== undefined && limits.limit_id !== CODEX_LIMIT_ID) return null;
  const reading: UsageSnapshot = { fiveHour: null, week: null, at };
  for (const [slot, fallback] of [["primary", "fiveHour"], ["secondary", "week"]] as const) {
    const w = limits[slot];
    if (!isRecord(w)) continue;
    const minutes = w.window_minutes;
    const which = minutes === FIVE_HOURS_MIN ? "fiveHour" : minutes === WEEK_MIN ? "week" : minutes === undefined ? fallback : null;
    if (which && !reading[which]) reading[which] = codexWindow(w, at);
  }
  return reading.fiveHour || reading.week ? reading : null;
}

/** How much of a session file's end is read: rate limits come with every turn, so the last ones are near it. */
const TAIL_BYTES = 512 * 1024;

function tail(file: string): string {
  const fd = openSync(file, "r");
  try {
    const size = statSync(file).size;
    const length = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(length);
    readSync(fd, buf, 0, length, size - length);
    return buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** The newest rate limits in a session file, or null. */
export function lastCodexReading(file: string): UsageSnapshot | null {
  const lines = tail(file).split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes("rate_limits")) continue;
    const reading = parseCodexLine(lines[i]);
    if (reading) return reading;
  }
  return null;
}

const subdirs = (dir: string): string[] => {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^\d+$/.test(d.name))
      .map((d) => d.name)
      .sort()
      .reverse();
  } catch {
    return [];
  }
};

/** Session files written in the last `days` days (by their day folder), most recently written first, with when that was. */
export function recentRollouts(sessions: string, now: number, days = 8): { path: string; mtime: number }[] {
  const since = new Date(now - days * 24 * 3600_000).toISOString().slice(0, 10);
  const found: { path: string; mtime: number }[] = [];
  for (const y of subdirs(sessions)) {
    if (`${y}-12-31` < since) break;
    for (const m of subdirs(join(sessions, y))) {
      if (`${y}-${m}-31` < since) break;
      for (const d of subdirs(join(sessions, y, m))) {
        if (`${y}-${m}-${d}` < since) break;
        const dir = join(sessions, y, m, d);
        for (const name of readdirSync(dir)) {
          if (!name.startsWith("rollout-") || !name.endsWith(".jsonl")) continue;
          try {
            found.push({ path: join(dir, name), mtime: statSync(join(dir, name)).mtimeMs });
          } catch {
            // Gone since the listing.
          }
        }
      }
    }
  }
  return found.sort((a, b) => b.mtime - a.mtime);
}

/** How many session files fuel reads at most, when the newest hold no reading (sessions just started, other limits'). */
const MAX_ROLLOUTS = 20;

/**
 * The newest reading across the recent session files, by when it was
 * measured: the file written last may hold only an older one (a session
 * that measured at 12:00 and wrote an unrelated line at 12:04, beside one
 * that measured at 12:03). A file last written before the best reading so
 * far can't hold a newer one, so the search stops there.
 */
export async function codexUsage(o: UsageSource = {}): Promise<UsageSnapshot | null> {
  const now = o.now ?? Date.now();
  let best: UsageSnapshot | null = null;
  for (const { path, mtime } of recentRollouts(codexSessionsDir(o.home ?? accountHome(), o.env ?? process.env), now).slice(0, MAX_ROLLOUTS)) {
    // A second's slack, for a file system that keeps whole seconds.
    if (best && mtime + 1000 < best.at) break;
    try {
      const reading = lastCodexReading(path);
      if (reading && (!best || reading.at > best.at)) best = reading;
    } catch {
      // Unreadable: the next one.
    }
  }
  return best;
}

// ── agy ─────────────────────────────────────────────────────────────────────

/** One bucket as the window it measures, or null for one that doesn't read. A reset at or before the epoch is agy saying none. */
function agyBucket(b: unknown): { which: "fiveHour" | "week"; window: UsageWindow } | null {
  if (!isRecord(b) || !finite(b.remaining_fraction)) return null;
  const which = b.window === "5h" ? "fiveHour" : b.window === "weekly" ? "week" : null;
  if (!which) return null;
  const resets = typeof b.reset_time === "string" ? Date.parse(b.reset_time) : NaN;
  return { which, window: { usedPct: pct((1 - b.remaining_fraction) * 100), resetsAt: Number.isFinite(resets) && resets > 0 ? resets : null } };
}

/**
 * `agy usage --json`'s answer as a reading measured at `now`: each window
 * its tightest bucket across every group. Null for an answer that isn't a
 * usage one that succeeded, or that holds neither window.
 */
export function parseAgyUsage(raw: unknown, now: number): UsageSnapshot | null {
  if (!isRecord(raw) || raw.status !== "SUCCESS" || !isRecord(raw.command) || raw.command.name !== "usage") return null;
  const data = raw.command.data;
  if (!isRecord(data) || !Array.isArray(data.groups)) return null;
  const reading: UsageSnapshot = { fiveHour: null, week: null, at: now };
  for (const group of data.groups) {
    if (!isRecord(group) || !Array.isArray(group.buckets)) continue;
    for (const bucket of group.buckets) {
      const b = agyBucket(bucket);
      const had = b && reading[b.which];
      if (b && (!had || b.window.usedPct > had.usedPct)) reading[b.which] = b.window;
    }
  }
  return reading.fiveHour || reading.week ? reading : null;
}

/** How long `agy usage` may take before it is stopped. */
export const AGY_USAGE_TIMEOUT_MS = 5_000;
/** How long an answer of agy's is kept, in this process, before it is asked again: each asks agy's service. */
export const AGY_USAGE_TTL_MS = 180_000;

export interface AgyUsageOptions {
  /** Runs agy's command (default: runBounded, AGY_USAGE_TIMEOUT_MS). */
  exec?: (argv: readonly string[]) => Promise<BoundedResult>;
  now?: number;
  ttlMs?: number;
}

// The answer in flight or last had, shared so callers at once ask agy once.
let agyKept: { at: number; reading: Promise<UsageSnapshot | null> } | null = null;

/** Forgets the kept answer, so the next read asks agy. */
export const forgetAgyUsage = (): void => {
  agyKept = null;
};

async function askAgy(exec: NonNullable<AgyUsageOptions["exec"]>, now: number): Promise<UsageSnapshot | null> {
  try {
    const r = await exec(["agy", "usage", "--json"]);
    return r.exitCode === 0 && r.stopped === null ? parseAgyUsage(JSON.parse(r.stdout), now) : null;
  } catch {
    // Not there to run, or not JSON: unknown for now.
    return null;
  }
}

/**
 * agy's usage, kept for AGY_USAGE_TTL_MS: one that couldn't answer is kept
 * as unknown too, so a missing or stalled agy isn't asked on every read.
 */
export function agyUsage(o: AgyUsageOptions = {}): Promise<UsageSnapshot | null> {
  const now = o.now ?? Date.now();
  if (agyKept && now - agyKept.at < (o.ttlMs ?? AGY_USAGE_TTL_MS)) return agyKept.reading;
  // env: this process's PATH, as it is now; Bun.spawn would otherwise hand agy the one it started with.
  const exec = o.exec ?? ((argv: readonly string[]) => runBounded(argv, { timeoutMs: AGY_USAGE_TIMEOUT_MS, env: process.env }));
  agyKept = { at: now, reading: askAgy(exec, now) };
  return agyKept.reading;
}
