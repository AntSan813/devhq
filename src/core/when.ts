/**
 * Times and durations as devhq writes them (ui-spec 9.4), in the machine's
 * own time zone. Pure: every function takes the moment it is "now".
 */

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

/** Local midnight at the start of the day `at` falls in, or of the day `daysBack` days before it. */
export function startOfDay(at: number, daysBack = 0): number {
  const day = new Date(at);
  day.setHours(0, 0, 0, 0);
  day.setDate(day.getDate() - daysBack);
  return day.getTime();
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const two = (n: number) => String(n).padStart(2, "0");

/**
 * "14:05" today, "Mon 22:40" in the six days before or after (a reset to
 * come: a week's, a 5-hour window's past midnight), "3 Nov" further off.
 */
export function formatWhen(at: number, now: number): string {
  const d = new Date(at);
  const clock = `${two(d.getHours())}:${two(d.getMinutes())}`;
  if (at >= startOfDay(now) && at < startOfDay(now, -1)) return clock;
  if (at >= startOfDay(now, 6) && at < startOfDay(now, -7)) return `${WEEKDAYS[d.getDay()]} ${clock}`;
  return `${d.getDate()} ${MONTHS[d.getMonth()]}`;
}

/** "Tue 24 Nov 14:22": a moment in full, past or to come. */
export function formatStamp(at: number): string {
  const d = new Date(at);
  return `${WEEKDAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** "under 1 min", "3 min", "1 h 12", "2 h", "2 d". No seconds. */
export function formatDuration(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / MINUTE_MS);
  if (minutes < 1) return "under 1 min";
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 24 * 60) {
    const rest = minutes % 60;
    return rest === 0 ? `${Math.floor(minutes / 60)} h` : `${Math.floor(minutes / 60)} h ${two(rest)}`;
  }
  return `${Math.floor(minutes / (24 * 60))} d`;
}

const UNIT_MS: Record<string, number> = { ms: 1, s: 1000, m: MINUTE_MS, h: HOUR_MS, d: DAY_MS };

/**
 * A duration as devhq.yaml and the flags write it: `500ms`, `2s`, `10m`,
 * `1h`, `1d`, or a bare number of seconds. Null for anything else, so the
 * caller words the refusal for where the value came from.
 */
export function parseDuration(text: string | number): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/.exec(String(text).trim());
  return m ? Math.round(Number(m[1]) * UNIT_MS[m[2] ?? "s"]) : null;
}

/** A short wait as a command line says it: "0.4s", "12.0s". */
export const formatSeconds = (ms: number): string => `${(Math.max(0, ms) / 1000).toFixed(1)}s`;

/**
 * The moment a `--since` names: a duration before `now` (`10m`), a time
 * today (`14:05`), or a date and time (`2026-11-25 14:05`, ISO). Null for
 * anything else.
 */
export function parseSince(text: string, now: number): number | null {
  const t = text.trim();
  const ago = /^\d/.test(t) && !/[-:T]/.test(t) ? parseDuration(t) : null;
  if (ago !== null) return now - ago;
  const clock = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(t);
  if (clock) {
    const [h, min, s] = [Number(clock[1]), Number(clock[2]), Number(clock[3] ?? 0)];
    if (h > 23 || min > 59 || s > 59) return null;
    const day = new Date(now);
    day.setHours(h, min, s, 0);
    return day.getTime();
  }
  // A date alone is local midnight, as a date and time without a zone is local: Date.parse reads it as UTC.
  const local = /^\d{4}-\d{2}-\d{2}$/.test(t) ? `${t}T00:00` : t.replace(" ", "T");
  const at = /^\d{4}-\d{2}-\d{2}/.test(t) ? Date.parse(local) : NaN;
  return Number.isNaN(at) ? null : at;
}
