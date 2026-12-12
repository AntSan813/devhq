/**
 * Live updates (ui-spec 1.5). The page opens one event stream; each message
 * names regions that changed, and the page fetches each again as HTML. No
 * page is built from JSON in the browser.
 *
 * The hub finds out what changed without a request doing the work: it
 * follows hc's events (one stream per server), polls the ledger's marks
 * every 1.5 s, hears when the background transcript refresh read something,
 * and ticks every 30 s for what time changes (a "3 min", a card's day). On
 * any of these it renders every region once and names those whose HTML
 * differs from last time. It runs only while a page is listening.
 */
import { getDb } from "../core/db";
import type { Terminal, TerminalEvent } from "../core/agents/terminal";
import { logWarn, toErrorPayload } from "../core/logger";
import type { TranscriptStore } from "../core/transcripts/cache";

export const LEDGER_POLL_MS = 1_500;
export const TICK_MS = 30_000;
export const PING_MS = 15_000;
const DEBOUNCE_MS = 200;

// ── The ledger's marks ──────────────────────────────────────────────────────

/**
 * A short string that changes whenever a row the Deck reads does: an event
 * written or removed, a ticket moved, a run started or ended, a review
 * arrived or was answered, a pull request opened
 * or closed (with no event when it closes unmerged), a workspace removed, a
 * dependency added or removed (v1 writes no event for one, and it changes
 * the ready queue), a task added, changed or removed (`devhq task` and the
 * agents' task_* tools write them from other processes, with no event).
 * Aggregates over primary keys, so it costs a few index reads.
 */
export function ledgerMark(): string {
  const row = getDb()
    .query(
      `SELECT
         (SELECT COUNT(*) || '.' || COALESCE(MAX(id), 0) FROM events) AS events,
         (SELECT COUNT(*) || '.' || COALESCE(MAX(updated_at), 0) FROM tickets) AS tickets,
         (SELECT COUNT(*) || '.' || COALESCE(MAX(id), 0) || '.' || COUNT(ended_at) FROM runs) AS runs,
         (SELECT COUNT(*) || '.' || COALESCE(MAX(id), 0) || '.' || COUNT(acknowledged_at) FROM pr_reviews) AS reviews,
         (SELECT COUNT(*) || '.' || COALESCE(SUM(CASE state WHEN 'OPEN' THEN id ELSE 0 END), 0) FROM pull_requests) AS prs,
         (SELECT COUNT(*) || '.' || COUNT(removed_at) FROM workspaces) AS workspaces,
         (SELECT COUNT(*) || '.' || COALESCE(SUM(ticket_id * 65536 + depends_on_id), 0) FROM ticket_dependencies) AS deps,
         (SELECT COUNT(*) || '.' || COALESCE(MAX(updated_at), 0) FROM tasks) AS tasks`,
    )
    .get() as Record<string, string>;
  return Object.values(row).join("|");
}

// ── hc's events, shared ─────────────────────────────────────────────────────

export type EventFeed = (listener: (e: TerminalEvent) => void) => () => void;

/**
 * A Terminal whose events stream also tells `feed`'s listeners every event,
 * so the supervisor and the live pages share one `hc events` process.
 */
export function teeEvents(terminal: Terminal): { terminal: Terminal; feed: EventFeed } {
  const listeners = new Set<(e: TerminalEvent) => void>();
  const events = terminal.events;
  const tee: Terminal = {
    ...terminal,
    ...(events && {
      async *events(q, signal) {
        for await (const e of events.call(terminal, q, signal)) {
          for (const l of listeners) l(e);
          yield e;
        }
      },
    }),
  };
  return {
    terminal: tee,
    feed: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
}

/** Follow a terminal's events with a backoff, for a server that runs no supervisor (`devhq ui`). */
export function followEvents(terminal: Terminal): EventFeed {
  return (listener) => {
    if (!terminal.events) return () => {};
    const ac = new AbortController();
    void (async () => {
      let failures = 0;
      while (!ac.signal.aborted) {
        try {
          for await (const e of terminal.events!({}, ac.signal)) {
            failures = 0;
            listener(e);
          }
        } catch {
          // hc down or missing: the banner for its machine says so; keep trying quietly.
        }
        if (ac.signal.aborted) return;
        await new Promise((r) => setTimeout(r, Math.min(60_000, 1_000 * 2 ** failures++)));
      }
    })();
    return () => ac.abort();
  };
}

// ── The transcript cache, refreshed in the background ───────────────────────

export interface TranscriptKeeper {
  /** Open the cache and begin its first read, behind the pages; a cache that can't open is logged, and each view says why. */
  start(): void;
  /**
   * The cache to read now, warm or not; its refreshes do nothing, so a
   * request never waits on one. As `open` answers: null reads no
   * transcripts, and a cache that couldn't open throws why, on every view.
   */
  view(): TranscriptStore | null;
  /** Refresh soon (debounced): hc reported a session change. */
  refreshSoon(): void;
  /** Call `fn` after each refresh that read or dropped anything. */
  onChange(fn: () => void): () => void;
  stop(): void;
}

/**
 * One cache for the whole server, opened on first use and refreshed every
 * minute and when hc reports a change, never on a request's path: on a real
 * home the first build reads for about a minute, and until it is done the
 * pages show what the cache has.
 */
export function transcriptKeeper(open: () => TranscriptStore | null, o: { everyMs?: number; soonMs?: number } = {}): TranscriptKeeper {
  let cache: TranscriptStore | null | undefined;
  // Why it couldn't open, kept: a reader is told so, as it would be opening it itself.
  let unopened: unknown = null;
  let running: Promise<void> | null = null;
  let again = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let soon: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  const listeners = new Set<() => void>();

  const refresh = (): void => {
    if (!cache || stopped) return;
    if (running) {
      again = true;
      return;
    }
    const c = cache;
    running = (async () => {
      try {
        const r = await c.refresh();
        if (r.read > 0 || r.dropped > 0) for (const l of listeners) l();
      } catch (err) {
        logWarn("ui", "transcripts_refresh_failed", toErrorPayload(err));
      } finally {
        running = null;
        if (again && !stopped) {
          again = false;
          refresh();
        }
      }
    })();
  };

  const start = (): TranscriptStore | null => {
    if (cache !== undefined) return cache;
    try {
      cache = open();
    } catch (err) {
      logWarn("ui", "transcripts_unopened", toErrorPayload(err));
      unopened = err;
      cache = null;
    }
    if (cache) {
      refresh();
      timer = setInterval(refresh, o.everyMs ?? 60_000);
    }
    return cache;
  };

  return {
    start() {
      start();
    },
    view() {
      const c = start();
      if (c === null && unopened !== null) throw unopened;
      const none = async () => ({ files: 0, read: 0, bytesRead: 0, dropped: 0, failed: [] });
      return c && { refresh: none, refreshFolders: none, chatsForFolder: c.chatsForFolder, chatsActiveSince: c.chatsActiveSince, chatBySession: c.chatBySession, actionsOf: c.actionsOf, actionsMark: c.actionsMark, caughtUp: c.caughtUp, close: () => {} };
    },
    refreshSoon() {
      if (!start() || soon) return;
      soon = setTimeout(() => {
        soon = null;
        refresh();
      }, o.soonMs ?? 3_000);
    },
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      if (soon) clearTimeout(soon);
      void (running ?? Promise.resolve()).then(() => cache?.close());
    },
  };
}

// ── The hub ─────────────────────────────────────────────────────────────────

export interface LiveHub {
  /** Rises each time regions change: a page rendered at an older one has missed something. */
  gen(): number;
  /**
   * Hear which regions changed. A page names the regions it shows, and the
   * hub renders only regions someone watches; one that names none hears of
   * every region the hub renders.
   */
  subscribe(fn: (regions: string[]) => void, watching?: readonly string[]): () => void;
  /** Something may have changed: look soon. */
  poke(): void;
  stop(): void;
}

export interface HubOptions {
  /** The watched regions' HTML, as it would render now, or a fingerprint of it. A name it can't render it leaves out. */
  regions(names: ReadonlySet<string>): Promise<Record<string, string>>;
  /** Start what pokes the hub; returns what stops it. Run while anyone listens. */
  sources(poke: () => void): () => void;
  debounceMs?: number;
}

export function liveHub(o: HubOptions): LiveHub {
  const subscribers = new Map<(regions: string[]) => void, ReadonlySet<string> | null>();
  let gen = 0;
  let last: Map<string, number | bigint> | null = null;
  let stopSources: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let checking = false;
  let again = false;

  const watched = (): Set<string> => new Set([...subscribers.values()].flatMap((names) => (names ? [...names] : [])));

  const broadcast = (regions: string[]) => {
    gen++;
    for (const [fn, names] of subscribers) {
      const theirs = names === null || regions.includes("*") ? regions : regions.filter((r) => names.has(r));
      if (theirs.length > 0) fn(theirs);
    }
  };

  async function check(): Promise<void> {
    if (checking) {
      again = true;
      return;
    }
    checking = true;
    try {
      const now = new Map(Object.entries(await o.regions(watched())).map(([k, v]) => [k, Bun.hash(v)]));
      if (last === null) {
        // The first look since nobody was listening: anything may have changed since a page was drawn.
        broadcast(["*"]);
      } else {
        // A region no one watched before has no last look: its page may have been drawn before a change, so it hears once.
        const changed = [...now.keys()].filter((k) => now.get(k) !== last!.get(k));
        if (changed.length > 0) broadcast(changed);
      }
      // Only what is watched is kept: a region watched again is compared afresh.
      last = now;
    } catch (err) {
      logWarn("ui", "live_check_failed", toErrorPayload(err));
    } finally {
      checking = false;
      if (again) {
        again = false;
        poke();
      }
    }
  }

  function poke(): void {
    if (subscribers.size === 0 || timer) return;
    timer = setTimeout(() => {
      timer = null;
      void check();
    }, o.debounceMs ?? DEBOUNCE_MS);
  }

  function stop(): void {
    stopSources?.();
    stopSources = null;
    if (timer) clearTimeout(timer);
    timer = null;
    last = null;
  }

  return {
    gen: () => gen,
    subscribe(fn, watching) {
      const names = watching ? new Set(watching) : null;
      const adds = names !== null && [...names].some((n) => !watched().has(n));
      subscribers.set(fn, names);
      if (!stopSources) {
        stopSources = o.sources(poke);
        poke();
      } else if (adds) {
        // Look now, so a region newly watched has its first look before anything else changes.
        poke();
      }
      return () => {
        subscribers.delete(fn);
        if (subscribers.size === 0) stop();
      };
    },
    poke,
    stop() {
      subscribers.clear();
      stop();
    },
  };
}

/** The usual sources: hc's events, the ledger's marks, the transcripts, and the clock. */
export function standardSources(o: { feed: EventFeed; keeper: TranscriptKeeper; mark?: () => string; pollMs?: number; tickMs?: number }) {
  return (poke: () => void): (() => void) => {
    const mark = o.mark ?? ledgerMark;
    let seen: string | null = null;
    const poll = setInterval(() => {
      try {
        const now = mark();
        if (seen !== null && now !== seen) poke();
        seen = now;
      } catch (err) {
        logWarn("ui", "ledger_mark_failed", toErrorPayload(err));
      }
    }, o.pollMs ?? LEDGER_POLL_MS);
    const tick = setInterval(poke, o.tickMs ?? TICK_MS);
    const unfeed = o.feed((e) => {
      if (e.kind === "heartbeat") return;
      poke();
      if (e.kind === "status" || e.kind === "exit" || e.kind === "snapshot") o.keeper.refreshSoon();
    });
    const unkeep = o.keeper.onChange(poke);
    return () => {
      clearInterval(poll);
      clearInterval(tick);
      unfeed();
      unkeep();
    };
  };
}

// ── GET /api/events ─────────────────────────────────────────────────────────

export const STREAM_HEADERS: Readonly<Record<string, string>> = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-cache, no-transform",
  "x-accel-buffering": "no",
};

/**
 * Server-sent events: `region` names what changed (space-separated, or `*`
 * for everything), `ping` every 15 s so a page can tell a live stream from a
 * dead one (Stale after 30 s, ui-spec 1.4). A page that says which
 * generation it was drawn at is told at once if it has missed a change.
 */
export function eventStream(hub: LiveHub, drawnAt: number | null, signal: AbortSignal, watching?: readonly string[]): Response {
  const encoder = new TextEncoder();
  let cleanup = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (event: string, data: string) => {
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${data}\n\n`));
        } catch {
          cleanup();
        }
      };
      send("hello", String(hub.gen()));
      if (drawnAt !== null && drawnAt !== hub.gen()) send("region", "*");
      const unsubscribe = hub.subscribe((regions) => send("region", regions.join(" ")), watching);
      const ping = setInterval(() => send("ping", ""), PING_MS);
      cleanup = () => {
        clearInterval(ping);
        unsubscribe();
        cleanup = () => {};
      };
      signal.addEventListener("abort", () => {
        cleanup();
        try {
          controller.close();
        } catch {
          // Already closed.
        }
      });
    },
    cancel() {
      cleanup();
    },
  });
  return new Response(stream, { headers: STREAM_HEADERS });
}
