/**
 * Fuel as the pages show it (ui-spec 2.1 Glance, 2.6 Peek's facts, F9): for
 * each harness that keeps a usage store (`Harness.usage`, agents/usage.ts),
 * the share of its 5-hour window and of its week used, and when each
 * resets. A harness with no store has no fuel at all: absent, never
 * "unknown". One whose store couldn't answer is unknown, never zero, and
 * so is one whose reading is too old to tell (agents/usage.ts asOf), which
 * says when it was last read.
 *
 * `readFuel` is the edge, reading each store once; the rest is pure, so
 * the Deck and Peek make their gauges from facts. A page's server keeps the
 * last reading and reads again behind the pages (web/context.ts), so no
 * request waits on a store.
 */
import { HARNESS, type Harness } from "./agents/harness";
import { asOf, type UsageSnapshot, type UsageWindow } from "./agents/usage";
import { HARNESSES, type HarnessId } from "./harness-id";
import { formatDuration, formatWhen } from "./when";

/** One harness's store as it was read: its reading, or null when it couldn't answer. */
export interface FuelReading {
  harness: HarnessId;
  reading: UsageSnapshot | null;
}

/** A gauge: its windows as they stand now. Unknown when neither is known. */
export interface FuelGauge {
  harness: HarnessId;
  fiveHour: UsageWindow | null;
  week: UsageWindow | null;
  known: boolean;
  /** When its store last measured, epoch ms, however long ago; null when it holds no reading. */
  readAt: number | null;
}

/** The share at and above which a gauge is high (ui-spec 5, Gauge). */
export const HIGH_PCT = 80;

/** The harnesses that keep a usage store, in the table's order. */
export const fuelHarnesses = (harness: Readonly<Record<HarnessId, Harness>> = HARNESS): HarnessId[] => HARNESSES.filter((h) => harness[h].usage);

/** Each store, read once; one that fails is unknown. */
export async function readFuel(harness: Readonly<Record<HarnessId, Harness>> = HARNESS): Promise<FuelReading[]> {
  return Promise.all(fuelHarnesses(harness).map(async (h) => ({ harness: h, reading: await harness[h].usage!().catch(() => null) })));
}

/** A store's reading as its gauge at `now`: a window that reset since, or was measured too long ago, is unknown again. */
export function gaugeFrom(read: FuelReading, now: number): FuelGauge {
  const live = asOf(read.reading, now);
  return { harness: read.harness, fiveHour: live?.fiveHour ?? null, week: live?.week ?? null, known: live !== null, readAt: read.reading?.at ?? null };
}

/** `harness`'s gauge at `now`, or null for a harness that keeps no store (absent, F9). */
export function gaugeOf(readings: readonly FuelReading[], harness: HarnessId, now: number): FuelGauge | null {
  const read = readings.find((r) => r.harness === harness);
  return read ? gaugeFrom(read, now) : null;
}

/** The gauges for `harnesses` (each once, in the table's order), leaving out those with no store. */
export function gaugesFor(readings: readonly FuelReading[], harnesses: Iterable<HarnessId>, now: number): FuelGauge[] {
  const wanted = new Set(harnesses);
  return HARNESSES.filter((h) => wanted.has(h)).flatMap((h) => gaugeOf(readings, h, now) ?? []);
}

/**
 * The Glance's gauges (ui-spec 2.1), in the table's order: every harness
 * whose store has a fresh reading, whether or not a session of it is open
 * (Codex's 21% beside Claude's 95% says where to start the next one). An
 * unknown one stays off the rail, running or not: a hatched bar there says
 * nothing actionable. Fleet's Fuel shows every store,
 * unknown ones with when each was last read.
 */
export function glanceGauges(readings: readonly FuelReading[], now: number): FuelGauge[] {
  return gaugesFor(readings, HARNESSES, now).filter((g) => g.known);
}

/** One window's share, named: "86% of 5 h" is `{ pct: 86, of: "5 h" }`. */
export interface FuelFigure {
  pct: number;
  of: "5 h" | "the week";
  resetsAt: number | null;
}

/** A gauge's known windows, the 5-hour one first. */
export const figuresOf = (g: FuelGauge): FuelFigure[] =>
  [
    g.fiveHour && { pct: Math.round(g.fiveHour.usedPct), of: "5 h" as const, resetsAt: g.fiveHour.resetsAt },
    g.week && { pct: Math.round(g.week.usedPct), of: "the week" as const, resetsAt: g.week.resetsAt },
  ].filter((f): f is FuelFigure => !!f);

/**
 * The tighter of a gauge's windows: the one nearer its end, the 5-hour one
 * on a tie; null when neither is known. The Glance shows it alone (2.1, M2),
 * and every gauge's track is filled to it.
 */
export const tighterOf = (g: FuelGauge): FuelFigure | null =>
  figuresOf(g).reduce<FuelFigure | null>((t, f) => (t === null || f.pct > t.pct ? f : t), null);

/** Whether a share is high (ui-spec 5, Gauge): at or above HIGH_PCT. */
export const isHighPct = (pct: number): boolean => pct >= HIGH_PCT;

/** Whether a gauge is high: either window at or above HIGH_PCT. */
export const isHigh = (g: FuelGauge): boolean => figuresOf(g).some((f) => isHighPct(f.pct));

/** "unknown", or "unknown (last read 3 Nov)" for a reading too old to tell. */
const unknownWords = (g: FuelGauge, now: number): string => (g.readAt === null ? "unknown" : `unknown (last read ${formatWhen(g.readAt, now)})`);

/**
 * "62% of 5 h, resets in 1 h 12 · 31% of the week, resets in 3 d", or
 * "unknown", or "unknown (last read 3 Nov)" for a reading too old to tell:
 * a gauge in words, the same on every page.
 */
export function fuelWordsOf(g: FuelGauge, now: number): string {
  if (!g.known) return unknownWords(g, now);
  return figuresOf(g)
    .map((f) => `${f.pct}% of ${f.of}${resetWords(f, now)}`)
    .join(" · ");
}

/** ", resets in 1 h 12", or nothing when the store doesn't say. */
export const resetWords = (f: FuelFigure, now: number): string => (f.resetsAt === null ? "" : `, resets in ${formatDuration(f.resetsAt - now)}`);

/** The share a gauge's track is filled to: its tighter window's; null when unknown. */
export const fillOf = (g: FuelGauge): number | null => tighterOf(g)?.pct ?? null;
