/**
 * The watchdog tests/stall-guard.ts starts on a thread of its own, so it
 * runs while the test process's main thread can't: it ends the run once no
 * test has started or ended for `stallMs`, saying where it stopped and what
 * the main thread and its children were doing.
 */
import { readdirSync, writeSync } from "fs";
import { workerData } from "worker_threads";
import { processStat } from "../src/core/process";

const { shared, pathAt, pid, stallMs } = workerData as { shared: SharedArrayBuffer; pathAt: number; pid: number; stallMs: number };
const counters = new Int32Array(shared, 0, 3);
const pathBytes = new Uint8Array(shared, pathAt);

/** How long a run SIGTERM didn't end has before SIGKILL. */
const KILL_AFTER_MS = 5_000;

/** The test process's children that have exited and that it hasn't reaped. */
function unreaped(): string[] {
  if (process.platform === "darwin") {
    const r = Bun.spawnSync(["ps", "-w", "-w", "-a", "-x", "-o", "pid=,ppid=,state=,ucomm="]);
    if (r.exitCode !== 0) return [];
    const left: string[] = [];
    for (const line of r.stdout.toString().split("\n")) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
      if (!m) continue;
      if (Number(m[2]) === pid && m[3].startsWith("Z")) {
        // macOS `ps` wraps zombie command names in parentheses, e.g. "(true)".
        const name = m[4].trim().replace(/^\((.*)\)$/, "$1");
        left.push(`  its child ${m[1]} (${name}) has exited and was never reaped`);
      }
    }
    return left;
  }
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return [];
  }
  const left: string[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const s = processStat(Number(entry));
    if (s?.ppid === pid && s.state === "Z") left.push(`  its child ${entry} (${s.name}) has exited and was never reaped`);
  }
  return left;
}

async function diagnosis(quietMs: number): Promise<string> {
  const path = new TextDecoder().decode(pathBytes.slice(0, Atomics.load(counters, 2))) || "(no test had started)";
  const lines = [
    `\ndevhq tests: no test has started or ended for ${Math.round(quietMs / 1000)} s, so the run is stuck. ` +
      `The last to start was test ${Atomics.load(counters, 1)} of ${path}; a hang before a file's first test shows the file before it.`,
  ];
  // Its main thread, whose id is the process's; a clock tick is 1/100 s, so ticks in a second are a percentage.
  const mainThread = () => (process.platform === "darwin" ? processStat(pid) : processStat(pid, `/proc/${pid}/task`));
  const before = mainThread();
  await Bun.sleep(1000);
  const after = mainThread();
  if (before && after) lines.push(`  bun's main thread: state ${after.state}, ${after.cpuTicks - before.cpuTicks}% of a CPU over the last second`);
  const zombies = unreaped();
  lines.push(...zombies);
  if (zombies.length > 0 && after?.state === "R") {
    lines.push("  A main thread running flat out with a child it never reaped is how bun 1.3.9's Bun.spawnSync wedges (oven-sh/bun#34069, fixed in bun 1.4.3).");
  }
  lines.push("  Ending the run.\n");
  return lines.join("\n");
}

let seen = Atomics.load(counters, 0);
let since = Date.now();
const timer = setInterval(async () => {
  const now = Atomics.load(counters, 0);
  if (now !== seen) {
    seen = now;
    since = Date.now();
    return;
  }
  if (Date.now() - since < stallMs) return;
  clearInterval(timer);
  try {
    writeSync(2, await diagnosis(Date.now() - since));
  } finally {
    process.kill(pid, "SIGTERM");
    // A SIGTERM handler code under test installed takes the signal, and its JS never runs on a stuck thread.
    setTimeout(() => process.kill(pid, "SIGKILL"), KILL_AFTER_MS);
  }
}, Math.min(5_000, stallMs / 4));
