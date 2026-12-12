/**
 * Preloaded after tests/setup.ts (bunfig.toml): a watchdog on a thread of its
 * own that ends a run whose test runner has stopped moving, and says why.
 *
 * bun 1.3.9's Bun.spawnSync can wedge for good (oven-sh/bun#34069, fixed in
 * bun 1.4.3): a garbage collection that ends while a spawnSync waits runs
 * finalizers against the private event loop spawnSync waits on, its count of
 * open polls drifts down, and once a later spawnSync's poll brings it to zero
 * that loop stops polling. That spawnSync then never sees its child exit: the
 * child stays a zombie and the main thread spins at full CPU in native code.
 * No timer runs there, bun's own per-test timeout included, so the run stops
 * printing until something outside kills it. This thread still runs.
 *
 * Progress is a test starting or ending. A run with none for STALL_S, longer
 * than any test's own limit (the longest is 180 s), is wedged: the watchdog
 * prints where it stopped, the main thread's state and any child left
 * unreaped, then ends the process with SIGTERM, and SIGKILL 5 s later if a
 * handler a test installed took the SIGTERM (its JS can't run on a stuck
 * thread). DEVHQ_TEST_STALL_S sets the seconds; 0 turns it off (a debugger
 * paused on a breakpoint is no progress either).
 */
import { afterEach, beforeEach } from "bun:test";

const STALL_S = 240;
const stallS = Number(process.env.DEVHQ_TEST_STALL_S ?? STALL_S);

/** What the watchdog reads: [0] progress ticks, [1] tests started in the current file, [2] its path's length; the path's bytes after. */
const PATH_AT = 12;
const shared = new SharedArrayBuffer(PATH_AT + 1024);
const counters = new Int32Array(shared, 0, 3);
const pathBytes = new Uint8Array(shared, PATH_AT);

let file = "";
beforeEach(() => {
  if (Bun.main !== file) {
    file = Bun.main;
    Atomics.store(counters, 1, 0);
    Atomics.store(counters, 2, new TextEncoder().encodeInto(file, pathBytes).written);
  }
  Atomics.add(counters, 1, 1);
  Atomics.add(counters, 0, 1);
});
afterEach(() => void Atomics.add(counters, 0, 1));

if (stallS > 0) {
  const worker = new Worker(new URL("./stall-guard-worker.ts", import.meta.url).href, {
    workerData: { shared, pathAt: PATH_AT, pid: process.pid, stallMs: stallS * 1000 },
  } as WorkerOptions);
  // The run ends when its tests do, the watchdog with it.
  worker.unref();
}
