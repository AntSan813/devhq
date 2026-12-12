/**
 * The sea's tiers, worked out once: which sessions are Live
 * Now, which project cards show and in what order, and which chats wait in
 * the Harbor. The Deck draws them (web/sea.ts) and the Chrome Side Panel's
 * Sea tab reads them as one payload (buildSeaSnapshot), so the two never
 * disagree about a session. Pure: data in, data out.
 */
import { basename } from "path";
import type { AnnotationThread, ChromeSeaBoat, ChromeSeaProject, ChromeSeaSession, ChromeSeaSnapshot, ChromeSeaTicket } from "./chrome-protocol";
import type { TicketFact } from "./facts";
import { machineIconKind, machineTitle } from "./machine-icon";
import { projectRouteKey, type Boat, type Buoy, type Deck, type Route, type StopName } from "./needs";
import type { StateWord } from "./state-words";
import { MINUTE_MS } from "./when";

// ── Ordering ────────────────────────────────────────────────────────────────

export type Mark = { kind: "boat"; boat: Boat } | { kind: "buoy"; buoy: Buoy };

/** What each mark asks of him, most first: blocked, died, finished, a buoy, sailing, quiet, anchored, no report, out of reach. */
const RANK: Readonly<Record<StateWord, number>> = { blocked: 0, error: 1, lost: 1, finished: 2, sailing: 4, quiet: 5, anchored: 6, "no-report": 7 };
const BUOY_RANK = 3;
const FAR_RANK = 8;

const rankOf = (m: Mark): number => (m.kind === "buoy" ? BUOY_RANK : m.boat.session.reach === "out-of-reach" ? FAR_RANK : RANK[m.boat.word]);
const sinceOf = (m: Mark): number => (m.kind === "boat" ? (m.boat.since ?? Infinity) : Infinity);
const keyOf = (m: Mark): string => (m.kind === "boat" ? m.boat.session.key : `buoy:${m.buoy.ticket}`);

/** Marks ordered by urgency (blocked → died → finished → buoy → sailing → quiet → anchored → no report → out of reach), longest waiting first. */
export function inOrder(boats: readonly Boat[], buoys: readonly Buoy[]): Mark[] {
  return [...boats.map((boat): Mark => ({ kind: "boat", boat })), ...buoys.map((buoy): Mark => ({ kind: "buoy", buoy }))].sort(
    (a, b) => rankOf(a) - rankOf(b) || sinceOf(a) - sinceOf(b) || keyOf(a).localeCompare(keyOf(b)),
  );
}

// ── Which tier a session is in ──────────────────────────────────────────────

const LIVE_WORDS: ReadonlySet<StateWord> = new Set(["blocked", "error", "lost", "finished", "sailing", "quiet"]);
const ATTENTION_WORDS: ReadonlySet<StateWord> = new Set(["blocked", "error", "lost"]);

export const isLiveBoat = (b: Boat): boolean => b.session.reach !== "out-of-reach" && LIVE_WORDS.has(b.word);
export const isAttentionBoat = (b: Boat): boolean => b.session.reach !== "out-of-reach" && ATTENTION_WORDS.has(b.word);

/** What a session is called: its ticket's title, else its own name, else its folder's. */
export const boatLabel = (b: Boat): string => b.title ?? b.ticket ?? basename(b.session.folder);

/** Compact age for tight rows ("<1m", "4m", "2h", "3d"). */
export function compactAge(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / MINUTE_MS);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / (24 * 60))}d`;
}

/** A boat with the route it sails, and where on it: the stage its ticket is at (null: on no ticket), and that stage's label. */
export interface BoatEntry {
  boat: Boat;
  route: Route;
  stage: StopName | "blocked" | null;
  stopLabel: string | null;
}

/** Every boat on a route once (ticketed, then untracked), with its stage. */
export function routeBoatEntries(r: Route): BoatEntry[] {
  const seen = new Set<string>();
  const out: BoatEntry[] = [];
  const push = (boat: Boat, stage: BoatEntry["stage"], stopLabel: string | null) => {
    if (seen.has(boat.session.key)) return;
    seen.add(boat.session.key);
    out.push({ boat, route: r, stage, stopLabel });
  };
  if (r.rock) for (const b of r.rock.boats) push(b, "blocked", "marked blocked");
  for (const s of r.stops) for (const b of s.boats) push(b, s.stop, s.label);
  for (const b of r.boats) push(b, null, null);
  return out;
}

/** A route's boats in urgency order. */
export function orderedEntries(entries: readonly BoatEntry[]): BoatEntry[] {
  const byKey = new Map(entries.map((e) => [e.boat.session.key, e]));
  return inOrder(entries.map((e) => e.boat), []).flatMap((m) => (m.kind === "boat" ? [byKey.get(m.boat.session.key)!] : []));
}

/** Project cards with live or attention boats first, then those that shipped today, then those moving, then the latest touched. */
function sortProjectRoutes(routes: readonly Route[]): Route[] {
  const rank = (r: Route) => ({
    live: routeBoatEntries(r).some((e) => isLiveBoat(e.boat)) ? 1 : 0,
    shipped: r.counts.doneToday > 0 ? 1 : 0,
    moving: r.counts.in_progress + r.counts.blocked > 0 ? 1 : 0,
  });
  return [...routes].sort((a, b) => {
    const [ra, rb] = [rank(a), rank(b)];
    return rb.live - ra.live || rb.shipped - ra.shipped || rb.moving - ra.moving || (b.activityAt ?? -Infinity) - (a.activityAt ?? -Infinity) || a.name.localeCompare(b.name);
  });
}

export interface SeaTiers {
  /** Sailing and attention sessions from every route, most urgent first. */
  live: BoatEntry[];
  /** Routes with ticket stops, as project cards. */
  projects: Route[];
  /** Chats on routes with no ticket stops that aren't live: orchestrators first, then the latest. */
  harbor: BoatEntry[];
}

export function seaTiers(sea: readonly Route[]): SeaTiers {
  const liveByKey = new Map<string, BoatEntry>();
  for (const e of sea.flatMap(routeBoatEntries)) {
    if (isLiveBoat(e.boat) && !liveByKey.has(e.boat.session.key)) liveByKey.set(e.boat.session.key, e);
  }
  const harbor = sea
    .filter((r) => r.stops.length === 0)
    .flatMap(routeBoatEntries)
    .filter((e) => !liveByKey.has(e.boat.session.key))
    .sort(
      (a, b) =>
        Number(b.boat.role === "orchestrator") - Number(a.boat.role === "orchestrator") ||
        (b.boat.since ?? -Infinity) - (a.boat.since ?? -Infinity) ||
        a.route.name.localeCompare(b.route.name) ||
        boatLabel(a.boat).localeCompare(boatLabel(b.boat)),
    );
  return { live: orderedEntries([...liveByKey.values()]), projects: sortProjectRoutes(sea.filter((r) => r.stops.length > 0)), harbor };
}

// ── Chrome threads per route ────────────────────────────────────────────────

/** Active (not resolved) Chrome annotation threads, by status: what a Deck route and a Chart row count. */
export interface ThreadTally {
  open: number;
  acknowledged: number;
  done: number;
  total: number;
}

export const emptyTally = (): ThreadTally => ({ open: 0, acknowledged: 0, done: 0, total: 0 });

/** Counts one active thread into `tally`, in place. */
export function tallyThread(tally: ThreadTally, status: AnnotationThread["status"]): void {
  if (status === "open") tally.open++;
  else if (status === "acknowledged") tally.acknowledged++;
  else if (status === "done") tally.done++;
  tally.total++;
}

/** Active Chrome annotation threads counted per route key (`project:<name>`, or `loose`). */
export interface RouteThreadCounts extends ThreadTally {
  /** A linked ticket to jump to, preferring one whose thread is ready (done). */
  sampleTicket: string | null;
}

/** Count active threads onto the route their ticket sails, else the route their session sails. */
export function seaThreadCounts(
  active: readonly Pick<AnnotationThread, "ticketSlug" | "sessionId" | "status">[],
  tickets: readonly Pick<TicketFact, "slug" | "project">[],
  sea: readonly Route[],
): Record<string, RouteThreadCounts> {
  if (active.length === 0) return {};
  const ticketRoute = new Map(tickets.map((t) => [t.slug, projectRouteKey(t.project)]));
  const sessionRoute = new Map(sea.flatMap((r) => routeBoatEntries(r).map((e) => [e.boat.session.key, r.key] as const)));
  const out: Record<string, RouteThreadCounts> = {};
  for (const th of active) {
    const key = (th.ticketSlug ? ticketRoute.get(th.ticketSlug) : undefined) ?? (th.sessionId ? sessionRoute.get(th.sessionId) : undefined);
    if (!key) continue;
    const cur = (out[key] ??= { ...emptyTally(), sampleTicket: null });
    tallyThread(cur, th.status);
    if (th.ticketSlug && (cur.sampleTicket === null || th.status === "done")) cur.sampleTicket = th.ticketSlug;
  }
  return out;
}

// ── The snapshot ────────────────────────────────────────────────────────────

/** Where the Chart lists a project's tickets. */
export const projectChartHref = (project: string): string => `/chart?project=${encodeURIComponent(project)}`;

export interface SeaSnapshotInput {
  deck: Pick<Deck, "counts" | "sea" | "shippedToday">;
  routeThreads: Readonly<Record<string, RouteThreadCounts>>;
  /** The projects a chat may be mapped to. */
  projects: readonly string[];
  now: number;
}

function seaSession(e: BoatEntry, now: number): ChromeSeaSession {
  const b = e.boat;
  return {
    key: b.session.key,
    target: b.session.terminal ?? b.session.target,
    name: boatLabel(b),
    project: b.project ?? null,
    harness: b.session.harness,
    letter: b.letter,
    machine: b.session.machine,
    machineIconKind: machineIconKind(b.session.machine, b.session.home),
    machineTitle: machineTitle(b.session.machine, b.session.home),
    isHome: b.session.home,
    status: b.word,
    attention: isAttentionBoat(b),
    role: b.role ?? null,
    ticketSlug: b.ticket,
    ticketTitle: b.ticket ? b.title : null,
    turns: b.turn,
    ageLabel: b.since !== null ? compactAge(now - b.since) : null,
    message: b.message,
    outOfReach: b.session.reach === "out-of-reach",
    canMapProject: b.mappable,
  };
}

const seaBoat = (e: BoatEntry): ChromeSeaBoat => ({
  key: e.boat.session.key,
  name: boatLabel(e.boat),
  status: e.boat.word,
  stage: e.stage,
  harness: e.boat.session.harness,
  letter: e.boat.letter,
});

function seaProject(r: Route, threads: RouteThreadCounts | undefined): ChromeSeaProject {
  return {
    key: r.key,
    slug: r.name,
    name: r.name,
    chartHref: projectChartHref(r.name),
    counts: {
      todo: r.counts.todo,
      ready: r.counts.ready,
      inProgress: r.counts.in_progress,
      inReview: r.counts.in_review,
      blocked: r.counts.blocked,
      doneToday: r.counts.doneToday,
    },
    activeTickets: r.activeTickets.map((t): ChromeSeaTicket => ({ slug: t.slug, title: t.title, status: t.status, waiting: t.waiting })),
    activeBoats: orderedEntries(routeBoatEntries(r).filter((e) => isLiveBoat(e.boat))).map(seaBoat),
    threadCount: threads?.total ?? 0,
    readyThreadCount: threads?.done ?? 0,
  };
}

/** The Deck's sea as the Side Panel's Sea tab reads it: the same tiers, in the same order. */
export function buildSeaSnapshot(i: SeaSnapshotInput): ChromeSeaSnapshot {
  const tiers = seaTiers(i.deck.sea);
  return {
    at: i.now,
    summary: {
      waiting: i.deck.counts.waiting,
      sailing: i.deck.counts.sailing,
      anchored: i.deck.counts.anchored,
      // The Deck's own figure, so the rail and the Side Panel never disagree.
      shippedToday: i.deck.shippedToday,
    },
    liveNow: tiers.live.map((e) => seaSession(e, i.now)),
    projects: tiers.projects.map((r) => seaProject(r, i.routeThreads[r.key])),
    harbor: tiers.harbor.map((e) => seaSession(e, i.now)),
    availableProjects: [...i.projects].sort(),
  };
}
