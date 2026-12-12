/**
 * A lock on a file, exclusive or shared, held for as long as the holder
 * wants it or lives, whichever is shorter.
 *
 * The lock is SQLite's: the file is an empty database in rollback-journal
 * mode (SQLite's default; never WAL, whose readers lock nothing). An
 * exclusive holder keeps an exclusive transaction (BEGIN EXCLUSIVE) open on
 * it, never committed, which no other holder of either kind can share; a
 * shared holder keeps a read transaction open, which any number of shared
 * holders share and an exclusive one waits out. Each is an fcntl lock the
 * kernel drops when the process ends, however it ends, so a holder killed
 * with SIGKILL leaves nothing stale to clean up, and the file itself is
 * never deleted (deleting a held lock file would let a second holder lock a
 * new one). bun has no flock(2); SQLite is already here. SQLite also keeps
 * two connections of one process from both holding it exclusively, so a
 * second take from the same process is refused like any other, and the
 * lock serializes work within a process as well as between processes. A
 * held lock is kept by the HeldLock its holder holds: one nothing refers to
 * any more is closed when it is collected, and let go with it.
 *
 * Beside it, `<file>.pid` names the exclusive holder, and
 * `<file>.shared.<pid>.<n>` each shared one: its pid, when its process
 * started (clock ticks since boot) and what it is doing, for a refusal's
 * message and for the pages' banners. Each is written after the lock is
 * taken and removed when it is let go, but a killed holder leaves its file
 * behind, so a file only ever names a holder: whether one exists is asked of
 * the lock itself (lockHolder), with a try that doesn't wait and is let go
 * at once.
 */
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { basename, dirname, join } from "path";
import { processStartTicks, processStat } from "./process";

export interface HeldLock {
  /** Let go of it: the next holder may take it. */
  release(): void;
}

/** exclusive: one holder, and no other of either kind. shared: any number of shared holders at once. */
export type LockMode = "exclusive" | "shared";

/** A holder its pid file names. */
export interface LockHolder {
  pid: number;
  /** Epoch ms when it took the lock. */
  since: number;
  /** What it said it is doing, or null. */
  what: string | null;
  /** It holds the lock shared, with others perhaps; absent for the exclusive holder. */
  shared?: true;
}

/** The lock, or who holds it: null when its pid file names no one live. */
export type LockAttempt = { held: HeldLock } | { heldBy: LockHolder | null };

/**
 * How long a take waits at least: lockHolder's try holds the lock for a
 * moment, and a take in that moment must not be refused for it.
 */
const PROBE_GRACE_MS = 250;

const busy = (err: unknown): boolean => (err as { code?: unknown }).code === "SQLITE_BUSY";

interface TakeOptions {
  /** Default exclusive. */
  mode?: LockMode;
  /** What the holder is doing, for whoever finds it held. */
  what?: string;
}

/**
 * Take the lock on `file`, waiting up to `waitMs` (default: a moment,
 * PROBE_GRACE_MS) for its holder to let go. The wait blocks this whole
 * process, a holder in it included: waitForLock is the wait that doesn't.
 */
export function takeFileLock(file: string, o: TakeOptions & { waitMs?: number } = {}): LockAttempt {
  return tryLock(file, Math.max(PROBE_GRACE_MS, Math.round(o.waitMs ?? 0)), o);
}

/**
 * Take the lock on `file` once its holder lets go, however long that is,
 * without blocking: each try waits not at all (a busy_timeout would hold up
 * the whole process, and with it a holder in this one), so a try that meets
 * lockHolder's moment only tries again. `onWait` is told who holds it, once,
 * if anyone. A `signal` that aborts ends the wait, rejecting with its reason.
 */
export async function waitForLock(
  file: string,
  o: TakeOptions & { everyMs?: number; signal?: AbortSignal; onWait?(heldBy: LockHolder | null): void } = {},
): Promise<HeldLock> {
  o.signal?.throwIfAborted();
  let got = tryLock(file, 0, o);
  if ("heldBy" in got) o.onWait?.(got.heldBy);
  while ("heldBy" in got) {
    await pause(o.everyMs ?? 50, o.signal);
    got = tryLock(file, 0, o);
  }
  return got.held;
}

/** `ms` passing, or `signal` aborting first, which rejects with its reason. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = () => {
      signal?.removeEventListener("abort", aborted);
      resolve();
    };
    const timer = setTimeout(done, ms);
    const aborted = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    signal?.addEventListener("abort", aborted, { once: true });
  });
}

/** Shared holders' files are told apart by their pid and a count kept per process. */
let sharedTakes = 0;

/** One try for the lock, SQLite waiting up to `busyMs` for its holder. */
function tryLock(file: string, busyMs: number, o: TakeOptions): LockAttempt {
  const shared = o.mode === "shared";
  mkdirSync(dirname(file), { recursive: true });
  const db = new Database(file, { create: true });
  try {
    db.exec(`PRAGMA busy_timeout = ${busyMs}`);
    if (shared) {
      // A read transaction holds SQLite's shared lock from its first read until it ends.
      db.exec("BEGIN");
      db.query("SELECT count(*) FROM sqlite_master").get();
    } else {
      db.exec("BEGIN EXCLUSIVE");
    }
  } catch (err) {
    db.close();
    if (!busy(err)) throw err;
    return { heldBy: namedHolder(file) };
  }
  // A shared take clears away the files of shared holders that have ended, which no exclusive holder's file replaces.
  if (shared) sharedHolders(file);
  const pidFile = shared ? `${file}.shared.${process.pid}.${++sharedTakes}` : `${file}.pid`;
  const doing = (o.what ?? "").replace(/\s+/g, " ").trim();
  writeFileSync(pidFile, `${process.pid} ${processStartTicks(process.pid) ?? ""} ${doing}`.trimEnd() + "\n");
  let released = false;
  return {
    held: {
      release() {
        if (released) return;
        released = true;
        // While still holding it, so no next holder's pid file is removed.
        rmSync(pidFile, { force: true });
        db.exec("ROLLBACK");
        db.close();
      },
    },
  };
}

/**
 * Whether the lock on `file` is held, by a holder of either kind: a try for
 * it exclusively that doesn't wait, let go at once when it succeeds.
 * "unknown" when the file can't be tried.
 */
function lockState(file: string): "held" | "free" | "unknown" {
  if (!existsSync(file)) return "free";
  let db: Database;
  try {
    db = new Database(file, { readwrite: true });
  } catch {
    return "unknown";
  }
  try {
    db.exec("PRAGMA busy_timeout = 0");
    db.exec("BEGIN EXCLUSIVE");
    db.exec("ROLLBACK");
    return "free";
  } catch (err) {
    return busy(err) ? "held" : "unknown";
  } finally {
    db.close();
  }
}

/**
 * The holder a pid file names, or "gone" when it names a process that has
 * ended. Only a live process (not a zombie) that started when the file says
 * counts; a pid file from before start times were recorded names its pid
 * alone, which a reused pid would match, so it names no one.
 */
function holderIn(pidFile: string): LockHolder | "gone" | null {
  try {
    const [pidText, ticksText, ...what] = readFileSync(pidFile, "utf8").trim().split(" ");
    const pid = Number(pidText);
    const ticks = Number(ticksText);
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ticks) || ticks <= 0) return null;
    const stat = processStat(pid);
    if (!stat || stat.state === "Z" || stat.start !== ticks) return "gone";
    return { pid, since: statSync(pidFile).mtimeMs, what: what.join(" ") || null };
  } catch {
    return null; // None, or its holder hasn't written it yet.
  }
}

/**
 * Who holds the lock on `file`, as its pid files name them: the exclusive
 * holder, else the shared holder whose file is oldest (files written within
 * one tick of the clock tie: then any of them). A shared holder's file
 * naming a process that has ended is one a killed holder left, and is
 * removed when seen: there is one per take, so they would gather.
 */
function namedHolder(file: string): LockHolder | null {
  const exclusive = holderIn(`${file}.pid`);
  if (exclusive && exclusive !== "gone") return exclusive;
  return sharedHolders(file).sort((a, b) => a.since - b.since)[0] ?? null;
}

/** The shared holders their files name, clearing away each file whose holder has ended. */
function sharedHolders(file: string): LockHolder[] {
  const prefix = `${basename(file)}.shared.`;
  let names: string[];
  try {
    names = readdirSync(dirname(file)).filter((n) => n.startsWith(prefix));
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const path = join(dirname(file), name);
    const holder = holderIn(path);
    if (holder === "gone") rmSync(path, { force: true });
    return holder && holder !== "gone" ? [{ ...holder, shared: true as const }] : [];
  });
}

/**
 * Whether the lock on `file` is held, and by whom: null when it is free;
 * otherwise `heldBy`, the holder its pid file names, or null when the file
 * names no one live (a holder that hasn't written it yet, or whose file was
 * removed). The lock says whether one holds it; when it can't be tried, the
 * pid file alone decides.
 */
export function lockHolder(file: string): { heldBy: LockHolder | null } | null {
  const state = lockState(file);
  if (state === "free") return null;
  const heldBy = namedHolder(file);
  return heldBy || state === "held" ? { heldBy } : null;
}
