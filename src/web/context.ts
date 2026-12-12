/**
 * What the web pages run with, made once per server: the terminal
 * backends, the transcript cache kept warm in the background, doctor's
 * checks (Settings › Doctor's slow source) cached, the live hub, and whether this process is the service.
 * A request reads what these hold and never waits on a cold rebuild.
 */
import { resolve } from "path";
import { ChromeBridge } from "../core/chrome-bridge";
import type { CheckResult } from "../core/doctor";
import { defaultBackends, type TerminalBackends } from "../core/facts";
import { logWarn, toErrorPayload } from "../core/logger";
import type { Screen } from "../core/peek";
import { fuelHarnesses, readFuel, type FuelReading } from "../core/fuel";
import type { HarnessAvailability } from "../core/fleet";
import { readAvailability } from "../core/fleet-read";
import { HARNESSES } from "../core/harness-id";
import { openTranscriptCache, type TranscriptStore } from "../core/transcripts/cache";
import type { VerbContext } from "../core/verbs";
import { followEvents, liveHub, standardSources, transcriptKeeper, type EventFeed, type LiveHub, type TranscriptKeeper } from "./live";
import { serviceState, type ServiceState } from "./service";

export type WebVerbContext = Pick<VerbContext, "backends" | "transcripts" | "tidy" | "fuel" | "availability" | "onTicketDone" | "now">;

export interface WebContext {
  verbs: WebVerbContext;
  service(): ServiceState;
  hub: LiveHub;
  keeper: TranscriptKeeper;
  chrome: ChromeBridge;
  screens: ScreenReads;
  /** How long Peek's page waits for hc to read a screen before it shows itself with the screen to come. */
  screenWaitMs: number;
  /** Starts or stops a workspace's services (the Ticket page's Start and Stop services). */
  services: ServiceRunner;
  stop(): void;
}

/** What the Ticket page does to a workspace's services: `devhq svc start` or `devhq svc stop`. */
export type ServiceVerb = "start" | "stop";

/** What `devhq svc <verb> --json` printed: its one result line, or the error it failed with. */
export interface ServiceAnswer {
  ok: boolean;
  started?: { name: string }[];
  alreadyRunning?: { name: string }[];
  failed?: { name: string; reason: string }[];
  stopped?: string[];
  error?: { code: string; message: string };
}

/** Run `devhq svc <verb>` on the workspace of `branch` in `project`. */
export type ServiceRunner = (verb: ServiceVerb, ws: { branch: string; project: string }) => Promise<ServiceAnswer>;

export const SCREEN_WAIT_MS = 2_500;
/** How long a finished read is kept for the pending page that started it to pick up. */
export const SCREEN_KEEP_MS = 60_000;

/** Reads of sessions' screens, one in flight per session (Codex F2 finding 1). */
export interface ScreenReads {
  /**
   * A read of session `key`'s screen with `lines` of history, made by
   * `read`. While one for that session is in flight it joins it, so asking
   * again never starts another; a read with other lines waits for it, so hc
   * reads one screen at a time per session. `pick` is the id a pending page
   * was given: its read's result, or a newer one's, while it is kept.
   */
  read(key: string, lines: number | null, pick: number | null, read: () => Promise<Screen>): { id: number; screen: Promise<Screen> };
}

export function screenReads(o: { now?: () => number; keepMs?: number } = {}): ScreenReads {
  const now = o.now ?? Date.now;
  const keepMs = o.keepMs ?? SCREEN_KEEP_MS;
  type Entry = { id: number; lines: number | null; screen: Promise<Screen>; settledAt: number | null };
  const latest = new Map<string, Entry>();
  let next = 0;
  return {
    read(key, lines, pick, read) {
      for (const [k, e] of latest) if (e.settledAt !== null && now() - e.settledAt > keepMs) latest.delete(k);
      const cur = latest.get(key);
      if (cur && cur.lines === lines && (cur.settledAt === null || (pick !== null && cur.id >= pick))) return cur;
      const after = cur && cur.settledAt === null ? cur.screen.then(read, read) : read();
      const entry: Entry = { id: ++next, lines, screen: after, settledAt: null };
      const settle = () => void (entry.settledAt = now());
      entry.screen.then(settle, settle);
      latest.set(key, entry);
      return entry;
    },
  };
}

export const DOCTOR_TTL_MS = 10 * 60_000;
/** How old a fuel reading may be before it is read again, behind the pages: the stores change as the harnesses run. */
export const FUEL_TTL_MS = 60_000;

/** How soon a slow read that failed is tried again: not on every ask after it, which would start it again each time. */
export const RETRY_MS = 30_000;

/**
 * The last value of a slow read, read again in the background once it is
 * older than `ttlMs` (which may depend on the value). Before the first
 * read finishes there is nothing to show, and it says so by throwing: a
 * source that can't answer yet is unknown to its caller, never shown as
 * empty. A read that fails keeps the last value, and is tried again after
 * RETRY_MS at the soonest. `answered` hears each read that answers.
 */
export function lastKnown<T>(read: () => Promise<T>, ttlMs: number | ((v: T) => number), now: () => number = Date.now, o: { answered?: (v: T) => void } = {}): () => T {
  let value: { at: number; v: T } | null = null;
  let pending = false;
  let failedAt: number | null = null;
  const ttl = (v: T) => (typeof ttlMs === "number" ? ttlMs : ttlMs(v));
  const again = () => {
    if (pending || (failedAt !== null && now() - failedAt < Math.min(RETRY_MS, value ? ttl(value.v) : RETRY_MS))) return;
    pending = true;
    read()
      .then((v) => {
        value = { at: now(), v };
        failedAt = null;
        o.answered?.(v);
      })
      .catch((err) => {
        failedAt = now();
        logWarn("ui", "tidy_source_failed", toErrorPayload(err));
      })
      .finally(() => (pending = false));
  };
  return () => {
    if (!value || now() - value.at >= ttl(value.v)) again();
    if (!value) throw new Error("not read yet");
    return value.v;
  };
}

/**
 * The harnesses' fuel as last read, read again behind the pages once it is
 * older than FUEL_TTL_MS, and first read as the server starts. Until that
 * first read answers, each store is unknown: it exists, and hasn't said.
 */
function keptFuel(read: () => Promise<FuelReading[]>, now: () => number): () => Promise<FuelReading[]> {
  const last = lastKnown(read, FUEL_TTL_MS, now);
  const unread = (): FuelReading[] => fuelHarnesses().map((harness) => ({ harness, reading: null }));
  const get = async (): Promise<FuelReading[]> => {
    try {
      return last();
    } catch {
      return unread();
    }
  };
  void get();
  return get;
}

/** How old the harnesses' availability on home may be before it is checked again, behind the pages: an install or a login changes it, and rarely. */
export const AVAILABLE_TTL_MS = 5 * 60_000;
/** How soon a check that couldn't answer for some harness is made again. */
export const AVAILABLE_RETRY_MS = 30_000;

/**
 * Whether each harness can run on home, as last checked, checked again
 * behind the pages once it is older than AVAILABLE_TTL_MS, or than
 * AVAILABLE_RETRY_MS when a check couldn't answer. Each check runs a login
 * shell, so it is made only once a page asks (Fleet's Launch), and until
 * it answers each harness is unchecked: never refused for it. A no older
 * than its time isn't held against a harness while it is checked again:
 * he may have installed it since. Each answer is `answered` (the live hub,
 * so an open Fleet shows it then, not at the next tick).
 */
function keptAvailability(read: () => Promise<HarnessAvailability[]>, now: () => number, answered: () => void): () => Promise<HarnessAvailability[]> {
  const ttl = (v: readonly HarnessAvailability[]) => (v.some((a) => a.answer === null) ? AVAILABLE_RETRY_MS : AVAILABLE_TTL_MS);
  let readAt = 0;
  const last = lastKnown(read, ttl, now, {
    answered: () => {
      readAt = now();
      answered();
    },
  });
  return async () => {
    try {
      const v = last();
      return now() - readAt >= ttl(v) ? v.map((a) => (a.answer && !a.answer.ok ? { ...a, answer: null } : a)) : v;
    } catch {
      return HARNESSES.map((harness) => ({ harness, answer: null }));
    }
  };
}

const ENTRY = resolve(import.meta.dir, "../index.ts");

/**
 * doctor's checks, from `devhq doctor --json` in its own process: doctor
 * runs a login shell and other tools synchronously, which would stall every
 * page this server holds open.
 */
async function doctorChecks(): Promise<CheckResult[]> {
  const proc = Bun.spawn([process.execPath, "run", ENTRY, "doctor", "--json"], { stdin: "ignore", stdout: "pipe", stderr: "ignore", env: process.env });
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  const parsed = JSON.parse(out) as { checks?: CheckResult[] };
  if (!Array.isArray(parsed.checks)) throw new Error("devhq doctor --json printed no checks");
  return parsed.checks;
}

/**
 * `devhq svc start|stop --json` on one workspace, in its own process, so the
 * page's Start and Stop do exactly what the command does: a start runs
 * installs and hooks synchronously (process.ts runCommand), which here would
 * stall every page this server holds open, as doctor's checks would.
 */
async function runServicesCommand(verb: ServiceVerb, ws: { branch: string; project: string }): Promise<ServiceAnswer> {
  const proc = Bun.spawn([process.execPath, "run", ENTRY, "svc", verb, "--json", "-w", ws.branch, "--project", ws.project], { stdin: "ignore", stdout: "pipe", stderr: "ignore", env: process.env });
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  try {
    const answer = JSON.parse(out.trim().split("\n").at(-1) ?? "") as ServiceAnswer | null;
    if (typeof answer?.ok === "boolean") return answer;
  } catch {
    // Not its JSON line (it died before printing one): said below.
  }
  return { ok: false, error: { code: "SERVICE_UNREAD", message: `devhq svc ${verb} printed no result devhq could read (exit ${proc.exitCode}).` } };
}

export interface WebContextOptions {
  backends?: TerminalBackends;
  /** Opens the transcript cache the keeper holds; null reads no transcripts. */
  openTranscripts?: () => TranscriptStore | null;
  /** Reads the harnesses' usage stores (default: readFuel), kept and read again behind the pages. */
  readFuel?: () => Promise<FuelReading[]>;
  /** Checks whether each harness can run on home (default: readAvailability), kept and checked again behind the pages. */
  readAvailability?: () => Promise<HarnessAvailability[]>;
  tidy?: VerbContext["tidy"];
  now?: () => number;
  /** This process runs the supervisor (`devhq serve`). */
  supervising?: boolean;
  /** hc's events, when the supervisor already follows them; otherwise the hub follows its own. */
  feed?: EventFeed;
  /** The watched regions' HTML as it would render now, for the hub to compare. */
  regions(ctx: WebContext, names: ReadonlySet<string>): Promise<Record<string, string>>;
  mark?: () => string;
  screenWaitMs?: number;
  /** Starts and stops a workspace's services (default: runServicesCommand, `devhq svc` in its own process). */
  runServices?: ServiceRunner;
}

export function webContext(o: WebContextOptions): WebContext {
  const backends = o.backends ?? defaultBackends();
  const now = o.now ?? Date.now;
  const keeper = transcriptKeeper(o.openTranscripts ?? (() => openTranscriptCache()));
  const doctor = lastKnown<CheckResult[]>(doctorChecks, DOCTOR_TTL_MS, now);
  const fuel = keptFuel(o.readFuel ?? (() => readFuel()), now);
  const availability = keptAvailability(o.readAvailability ?? (() => readAvailability()), now, () => ctx.hub.poke());
  const tidy: VerbContext["tidy"] = o.tidy ?? { doctor };
  const feed = o.feed ?? followEvents(backends.hc);
  const chrome = new ChromeBridge({
    backends,
    transcripts: () => keeper.view(),
    feed,
    now,
    onThreadsChanged: () => ctx.hub.poke(),
  });
  const ctx: WebContext = {
    verbs: {
      backends,
      transcripts: () => keeper.view(),
      tidy,
      fuel,
      availability,
      onTicketDone: (slug) => {
        chrome.promoteThreadsForTicketDone(slug);
      },
      now,
    },
    service: () => serviceState(o.supervising === true, now()),
    hub: liveHub({ regions: (names) => o.regions(ctx, names), sources: standardSources({ feed, keeper, mark: o.mark }) }),
    keeper,
    chrome,
    screens: screenReads({ now }),
    screenWaitMs: o.screenWaitMs ?? SCREEN_WAIT_MS,
    services: o.runServices ?? runServicesCommand,
    stop() {
      chrome.stop();
      ctx.hub.stop();
      keeper.stop();
    },
  };
  return ctx;
}
