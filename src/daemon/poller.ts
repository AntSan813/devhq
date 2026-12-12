/**
 * The pull request poller (design §3: nothing inbound from the internet;
 * GitHub is polled by the daemon). It runs beside the supervisor in the
 * watcher (`devhq watch`, `devhq serve`), so a review is on the Deck within
 * two minutes with no page open (S3), and no page request calls gh but
 * Tidy's Remove it, which asks just before it removes (workspace-remove.ts).
 *
 * It asks about each followed workspace in turn (core/pr-sync.ts), which
 * writes pr.opened, pr.merged, review.arrived, workspace.ready and
 * workspace.unready, each once, with actor `daemon`; and about every pull
 * request stored as open whose workspace is gone, until it merges or
 * closes. It never sends anything to a session.
 *
 * A merged line is taken back by what is local alone (pr-sync.ts
 * recordReadiness: a commit since, a pull request stored as open), so
 * each round first looks at every followed workspace's, gh answering or
 * not, and while one stands no wait for GitHub keeps it from the next
 * round for more than FAST_MS.
 *
 * How often: every FAST_MS while a run is live in a workspace, a pull
 * request of it was open when last asked, or a branch of it has commits on
 * origin newer than the last merge of a pull request on that branch (one
 * may open on it any moment, agent or not: pr-sync.ts pushedUnmerged,
 * branch by branch, so one repo's merge never slows another's); otherwise
 * every SLOW_MS. The open pull requests whose workspace is gone, every
 * FAST_MS. It wakes at least every FAST_MS, so a run started in a quiet
 * workspace, a branch pushed, or a workspace it hasn't asked about yet (a
 * new one, or every one after a restart), is asked about within a minute.
 * Every gh and git call is stopped when the watcher stops.
 *
 * GitHub's rate limit. Before each round it reads the GraphQL budget that
 * `gh pr list` and `gh pr view` spend (`gh api rate_limit`, which spends
 * none). With less than RESERVE of it left, kept for the agents and for
 * him, it waits for the budget to refill. A call refused for a rate limit
 * (a secondary limit never shows in the budget) stops the round and backs
 * off, from BACKOFF.firstMs doubling to BACKOFF.maxMs; the next round reads
 * the budget again.
 *
 * gh missing or not logged in means the pull requests are unknown, never
 * that there are none: it says so once, writes nothing, leaves every row as
 * it was, and asks again a minute later, to be sure, then every SLOW_MS,
 * saying so when gh answers again. Nothing it meets fails the watcher.
 *
 * It keeps when it last had GitHub's answer, and why it couldn't since
 * (core/github-status.ts): two rounds in a row that couldn't ask put the
 * "GitHub quiet" banner on every page, and the next that can takes it off.
 * A round in which any gh call failed (a pull request list or view that
 * timed out or met a server error, an origin gh couldn't name) is one that
 * couldn't ask, though the budget answered and other workspaces went on;
 * what devhq can't tell for a reason that isn't GitHub (a repo not on
 * GitHub, a list cut at its limit) is not.
 *
 * Its only state is when it last asked about each workspace, and whether a
 * pull request of it was open, in memory: after a restart it asks about
 * every workspace, and the rows keep that from writing anything twice.
 */
import type { EventRow } from "../core/ledger/events";
import { liveRunOfWorkspace } from "../core/ledger/runs";
import { recordGitHubAnswered, recordGitHubFailed } from "../core/github-status";
import { defaultGhRunner, rateLimit, type GhRunner, type GhTrouble } from "../core/pr";
import { standingLine } from "../core/merged";
import { stopsAll } from "../core/pr-sync";
import { followedWorkspaces, openWithoutWorkspace, pushedUnmerged, recordReadiness, syncStoredPRs, syncWorkspacePRs } from "../core/pr-sync";
import type { Workspace } from "../core/workspaces";
import { realClock, type Clock } from "./supervisor";

export const FAST_MS = 60_000;
export const SLOW_MS = 10 * 60_000;
export const BACKOFF = { firstMs: 60_000, maxMs: 30 * 60_000 };
/** The share of GitHub's budget the poller leaves to the agents and to him. */
export const RESERVE = 0.1;

export interface PollerOptions {
  gh?: GhRunner;
  clock?: Clock;
  fastMs?: number;
  slowMs?: number;
  backoff?: { firstMs: number; maxMs: number };
  /** Where it keeps whether GitHub answers (default: beside the ledger, core/github-status.ts). */
  statusFile?: string;
  /** Each event it writes, as it writes it. */
  onWrite?(event: EventRow): void;
  /** A line about gh or GitHub: unknown, waiting, answering again. */
  onNote?(line: string): void;
}

export interface Round {
  wrote: EventRow[];
  /** How many workspaces it asked about. */
  asked: number;
}

const clockTime = (at: number) => new Date(at).toTimeString().slice(0, 5);
const minutes = (ms: number) => `${Math.round(ms / 60_000)} min`;
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function prPoller(o: PollerOptions = {}) {
  const gh = o.gh ?? defaultGhRunner;
  const clock = o.clock ?? realClock;
  const fastMs = o.fastMs ?? FAST_MS;
  const slowMs = o.slowMs ?? SLOW_MS;
  const backoff = o.backoff ?? BACKOFF;
  const note = (line: string) => o.onNote?.(line);

  /** When it last asked about each workspace, by uid, and whether a pull request of it was open then. */
  const asked = new Map<string, { at: number; open: boolean }>();
  /** When it last asked about the open pull requests whose workspace is gone. */
  let storedAt = -Infinity;
  /** Whether `ws` is due at `now`: at once if never asked, else FAST_MS after it last was while it is busy (the head's), else SLOW_MS. */
  async function dueNow(ws: Workspace, now: number, signal: AbortSignal): Promise<boolean> {
    const last = asked.get(ws.uid);
    if (!last || now >= last.at + slowMs) return true;
    if (now < last.at + fastMs) return false;
    return last.open || liveRunOfWorkspace(ws.uid) !== null || (await pushedUnmerged(ws, signal));
  }
  /** Nothing is asked of GitHub before this. */
  let holdUntil = 0;
  /** Rate-limit refusals in a row, for the backoff. */
  let refusals = 0;
  /** Rounds in a row gh couldn't be asked in: a first is tried again soon, as it may be a blip. */
  let failedRounds = 0;
  /** What was last said about gh as a whole, so an outage is one line; null while it answers. */
  let said: string | null = null;
  /** What was last said about each workspace a repo of which gh couldn't answer for. */
  const saidOf = new Map<string, string>();

  /** Say `line` unless it was the last thing said about gh. */
  function sayOnce(key: string, line: string): void {
    if (said === key) return;
    said = key;
    note(line);
  }

  /** gh can't be asked now: hold every call, for as long as `trouble` calls for. */
  function hold(trouble: GhTrouble, now: number): void {
    failedRounds++;
    recordGitHubFailed(trouble, now, o.statusFile);
    switch (trouble.kind) {
      case "missing":
      case "unauthenticated": {
        holdUntil = now + (failedRounds === 1 ? fastMs : slowMs);
        const what = trouble.kind === "missing" ? "gh isn't on the PATH" : "gh isn't logged in (gh auth login)";
        const again = failedRounds === 1 ? `in ${minutes(fastMs)}, then every ${minutes(slowMs)}` : `every ${minutes(slowMs)}`;
        return sayOnce(trouble.kind, `${what}, so pull requests are unknown: nothing is recorded for them until it is. Asking again ${again}.`);
      }
      case "rate-limited":
      case "failed": {
        const wait = Math.min(backoff.maxMs, backoff.firstMs * 2 ** refusals++);
        holdUntil = now + wait;
        const what = trouble.kind === "rate-limited" ? "GitHub refused for its rate limit" : "gh couldn't reach GitHub";
        return sayOnce(trouble.kind, `${what} (${trouble.why}): pull requests are polled again at ${clockTime(holdUntil)}, backing off while it lasts.`);
      }
    }
  }

  /** A round some of whose gh calls failed (`trouble`): it hasn't had GitHub's answer, though it went on. */
  function partly(trouble: GhTrouble, now: number): void {
    failedRounds++;
    recordGitHubFailed(trouble, now, o.statusFile);
  }

  /** gh answered a whole round: say so if it hadn't been. */
  function answered(now: number): void {
    refusals = 0;
    failedRounds = 0;
    recordGitHubAnswered(now, o.statusFile);
    if (said === null) return;
    said = null;
    note("gh answers again: polling pull requests.");
  }

  /** A workspace's repo gh couldn't answer for: said once per reason, and again when it answers. */
  function aboutWorkspace(uid: string, branch: string, trouble: GhTrouble | null): void {
    if (trouble === null) {
      saidOf.delete(uid);
      return;
    }
    if (saidOf.get(uid) === trouble.why) return;
    saidOf.set(uid, trouble.why);
    note(`Some pull requests of ${branch} are unknown: ${trouble.why}.`);
  }

  /** One round: each standing merged line looked at, then, unless GitHub is held, the budget and every workspace due (`all`: every one), one at a time. */
  async function round(signal: AbortSignal, all = false): Promise<Round> {
    const result: Round = { wrote: [], asked: 0 };
    const wrote = (events: readonly EventRow[]) => {
      for (const e of events) o.onWrite?.(e);
      result.wrote.push(...events);
    };
    const now = clock.now();
    const followed = followedWorkspaces();
    for (const ws of followed) {
      if (signal.aborted) return result;
      const back = await recordReadiness(ws, null, { actor: "daemon", now }, signal);
      if (back) wrote([back]);
    }
    if (now < holdUntil) return result;
    const uids = new Set(followed.map((ws) => ws.uid));
    for (const uid of asked.keys()) if (!uids.has(uid)) asked.delete(uid);
    const asking: Workspace[] = [];
    for (const ws of followed) if (all || (await dueNow(ws, now, signal))) asking.push(ws);
    const stored = (all || now >= storedAt + fastMs) && openWithoutWorkspace().length > 0;
    if (signal.aborted || (asking.length === 0 && !stored)) return result;

    const budget = await rateLimit(gh, signal);
    if ("trouble" in budget) {
      hold(budget.trouble, now);
      return result;
    }
    const { remaining, limit, resetAt } = budget.value;
    if (remaining < limit * RESERVE) {
      holdUntil = Math.max(resetAt, now + 1_000);
      sayOnce(`budget:${resetAt}`, `GitHub's API budget is down to ${remaining} of ${limit}: leaving it to the agents and you, and polling pull requests again at ${clockTime(holdUntil)}.`);
      return result;
    }

    /** The first gh call of the round that failed, when one did. */
    let failed: GhTrouble | null = null;
    for (const ws of asking) {
      if (signal.aborted) return result;
      const synced = await syncWorkspacePRs(ws, { actor: "daemon", gh, now: clock.now(), signal });
      result.asked++;
      wrote(synced.wrote);
      if (signal.aborted) return result;
      if (synced.trouble && stopsAll(synced.trouble)) {
        hold(synced.trouble, clock.now());
        return result;
      }
      aboutWorkspace(ws.uid, ws.branch, synced.trouble);
      if (synced.trouble?.kind === "failed") failed ??= synced.trouble;
      asked.set(ws.uid, { at: clock.now(), open: synced.open });
    }
    if (stored) {
      const synced = await syncStoredPRs({ actor: "daemon", gh, now: clock.now(), signal });
      wrote(synced.wrote);
      if (signal.aborted) return result;
      if (synced.trouble && stopsAll(synced.trouble)) {
        hold(synced.trouble, clock.now());
        return result;
      }
      if (synced.trouble?.kind === "failed") failed ??= synced.trouble;
      storedAt = clock.now();
    }
    if (failed) partly(failed, clock.now());
    else answered(clock.now());
    return result;
  }

  /** How long to wait before the next round: until the hold ends (at most FAST_MS while a merged line stands), else the soonest a workspace could be due, at most FAST_MS. */
  function untilNext(): number {
    const now = clock.now();
    if (holdUntil > now) return followedWorkspaces().some((ws) => standingLine(ws) !== null) ? Math.min(holdUntil - now, fastMs) : holdUntil - now;
    // A workspace past its fast window may be busy by then: it is looked at again every FAST_MS.
    const next = followedWorkspaces().reduce((soonest, ws) => {
      const last = asked.get(ws.uid);
      return Math.min(soonest, last ? ([last.at + fastMs, last.at + slowMs].find((t) => t > now) ?? now + fastMs) : now);
    }, now + fastMs);
    return Math.max(1_000, next - now);
  }

  return {
    /** Every followed workspace once, now: `devhq watch --once`. */
    pass: (signal: AbortSignal = new AbortController().signal) => round(signal, true),
    /** Poll until `signal` aborts. */
    async run(signal: AbortSignal): Promise<void> {
      while (!signal.aborted) {
        try {
          await round(signal);
        } catch (err) {
          note(`A poll of the pull requests failed: ${message(err)}`);
        }
        let wait = fastMs;
        try {
          wait = untilNext();
        } catch {
          // The ledger couldn't be read: try again in a minute.
        }
        await clock.sleep(wait, signal);
      }
    },
  };
}
