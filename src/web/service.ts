/**
 * Whether the devhq service (the watcher: `devhq serve` or `devhq watch`)
 * is running, for the "Service down" banner (ui-spec 1.4), and whether hc
 * is answering it. A watcher is running while it holds the watcher lock
 * (daemon/lock.ts), however long hc has been silent: an hc outage is its
 * own state, not the service down. This reads; it runs nothing, and nothing
 * a page does needs the service.
 */
import { ledgerBehind } from "../core/db";
import { gitHubQuiet, readGitHubStatus } from "../core/github-status";
import { watcherHolder } from "../daemon/lock";
import { HOME_CURSOR, readCursors } from "../daemon/supervisor";
import { ENABLE_LINE, unitState } from "../daemon/unit";

/**
 * The supervisor writes its cursor on every hc heartbeat (every 15 s) and
 * every event, so a watcher that has heard nothing for four heartbeats isn't
 * hearing hc.
 */
export const CURSOR_FRESH_MS = 60_000;

export type ServiceState = (
  | {
      running: true;
      /** Present while the watcher hears nothing from hc: when it last did, or null when it hasn't since it started. */
      hcQuiet?: { heardAt: number | null };
      /** Present while its poller has failed to ask GitHub twice running, gh being there (core/github-status.ts). */
      githubQuiet?: { loggedOut: boolean; since: number | null };
    }
  | {
      running: false;
      /** When a watcher last heard from hc, or null when none ever has. */
      heardAt: number | null;
      /** What starts it: write the unit first, or start the one installed. Printed, never run. */
      start: string;
    }
) & {
  /** The ledger is older than the code: the service won't start until `devhq db migrate` (ui-spec 1.4). */
  oldDatabase?: true;
};

/** `supervising`: this process runs the supervisor itself (`devhq serve`), so the service is up. */
export function serviceState(supervising: boolean, now: number): ServiceState {
  const old = ledgerBehind() ? ({ oldDatabase: true } as const) : {};
  const holder = watcherHolder();
  const heardAt = readCursors()[HOME_CURSOR]?.at ?? null;
  if (!supervising && !holder) return { running: false, heardAt, start: unitState("").installed ? ENABLE_LINE : "devhq watch install", ...old };
  // Silent for longer than four heartbeats, counted from when it last heard or from when it started.
  const quiet = holder !== null && now - Math.max(heardAt ?? 0, holder.since ?? 0) >= CURSOR_FRESH_MS;
  const github = gitHubQuiet(readGitHubStatus());
  return { running: true, ...(quiet ? { hcQuiet: { heardAt } } : {}), ...(github ? { githubQuiet: github } : {}), ...old };
}
