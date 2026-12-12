/**
 * One watcher per data folder. Two watchers on one ledger race each other's
 * stale sightings (a slow one's "blocked" landing after the other's
 * "unblocked"), so `devhq watch` holds an exclusive lock on
 * `~/.devhq/watcher.lock` for as long as it runs: a core/file-lock.ts lock,
 * which the kernel drops when the watcher ends, however it ends.
 *
 * Beside it, `watcher.lock.pid` names the holder, for the refusal's message
 * and for the pages' "service down" banner. Whether a watcher runs is asked
 * of the lock itself, never of a pid file a killed one left behind.
 */
import { join } from "path";
import { lockHolder, takeFileLock, waitForLock, type HeldLock } from "../core/file-lock";
import { devhqDir } from "../core/paths";

export function watcherLockFile(): string {
  return join(devhqDir(), "watcher.lock");
}

export type WatcherLock = HeldLock;

/**
 * Take the lock on `file`, waiting up to `waitMs` (default: a moment) for
 * its holder to let go; or who holds it, a running watcher's pid, or null
 * when that can't be told.
 */
export function takeWatcherLock(file = watcherLockFile(), o: { waitMs?: number } = {}): { held: WatcherLock } | { heldBy: number | null } {
  const got = takeFileLock(file, o);
  return "held" in got ? got : { heldBy: got.heldBy?.pid ?? null };
}

/** How often a serve serving the pages alone tries for the watcher lock again. */
export const LOCK_RETRY_MS = 3_000;

/**
 * The watcher lock once its holder lets go, for a serve serving the pages
 * alone; null if `signal` ends first. Each try waits not at all, so the
 * pages it serves meanwhile are never held up, not even for the moment
 * takeWatcherLock gives a holder's probe.
 */
export async function watcherLockWhenFree(file: string, signal: AbortSignal, o: { everyMs?: number } = {}): Promise<WatcherLock | null> {
  try {
    return await waitForLock(file, { everyMs: o.everyMs ?? LOCK_RETRY_MS, signal });
  } catch (err) {
    if (signal.aborted) return null;
    throw err;
  }
}

/**
 * The watcher holding the lock, or null when none does: its pid and when it
 * took the lock, or both null when the lock is held but its pid file names
 * no one live.
 */
export function watcherHolder(file = watcherLockFile()): { pid: number | null; since: number | null } | null {
  const held = lockHolder(file);
  return held && { pid: held.heldBy?.pid ?? null, since: held.heldBy?.since ?? null };
}
