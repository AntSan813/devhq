import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { processStartTicks, processStat } from "../src/core/process";
import { takeWatcherLock, watcherHolder, watcherLockWhenFree } from "../src/daemon/lock";

const LOCK = join(import.meta.dir, "..", "src", "daemon", "lock.ts");
const children: ReturnType<typeof Bun.spawn>[] = [];

afterEach(async () => {
  for (const c of children.splice(0)) {
    c.kill("SIGKILL");
    await c.exited;
  }
  cleanupTmpDirs();
});

/** Another process holding the lock on `file`, until `holdMs` passes or it is killed. */
async function holder(file: string, holdMs = 60_000) {
  const p = Bun.spawn(
    [
      process.execPath,
      "-e",
      `import { takeWatcherLock } from ${JSON.stringify(LOCK)};
       const got = takeWatcherLock(${JSON.stringify(file)});
       if (!("held" in got)) process.exit(3);
       console.log("held");
       await Bun.sleep(${holdMs});
       got.held.release();`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  children.push(p);
  const reader = p.stdout.pipeThrough(new TextDecoderStream()).getReader();
  expect((await reader.read()).value?.trim()).toBe("held");
  return p;
}

describe("the watcher lock: one watcher per data folder", () => {
  test("held, it refuses another, naming the holder's pid; released, it can be taken again", () => {
    const file = join(tmpDir(), "watcher.lock");
    const first = takeWatcherLock(file);
    if (!("held" in first)) throw new Error("not taken");
    expect(takeWatcherLock(file)).toEqual({ heldBy: process.pid });
    first.held.release();
    const again = takeWatcherLock(file);
    expect("held" in again).toBe(true);
    if ("held" in again) again.held.release();
  });

  test("another process's lock refuses this one; killed with SIGKILL, it leaves none behind", async () => {
    const file = join(tmpDir(), "watcher.lock");
    const p = await holder(file);
    expect(takeWatcherLock(file)).toEqual({ heldBy: p.pid });
    p.kill("SIGKILL");
    await p.exited;
    // Its pid file is still there, naming a dead process: the lock is the kernel's, so that's no matter.
    expect(existsSync(`${file}.pid`)).toBe(true);
    const got = takeWatcherLock(file);
    expect("held" in got).toBe(true);
    if ("held" in got) got.held.release();
  });

  test("a serve serving the pages alone waits for it without ever holding up its process, and stops waiting when told", async () => {
    const file = join(tmpDir(), "watcher.lock");
    const p = await holder(file);
    // The page server's own timer: a try that blocked (takeWatcherLock's moment for a probe, 250 ms) would show as a gap.
    let last = Date.now();
    let longest = 0;
    const tick = setInterval(() => {
      longest = Math.max(longest, Date.now() - last);
      last = Date.now();
    }, 5);
    try {
      const ac = new AbortController();
      const waiting = watcherLockWhenFree(file, ac.signal, { everyMs: 10 });
      await Bun.sleep(400);
      expect(longest).toBeLessThan(150);
      p.kill("SIGKILL");
      await p.exited;
      const got = await waiting;
      expect(got).not.toBeNull();
      expect(watcherHolder(file)).toEqual({ pid: process.pid, since: expect.any(Number) });
      got!.release();

      const again = await holder(file);
      const stopping = new AbortController();
      const stopped = watcherLockWhenFree(file, stopping.signal, { everyMs: 10 });
      stopping.abort();
      expect(await stopped).toBeNull();
      expect(watcherHolder(file)).toEqual({ pid: again.pid, since: expect.any(Number) });
    } finally {
      clearInterval(tick);
    }
  });

  test("with a wait, it gets the lock once the holder lets go", async () => {
    const file = join(tmpDir(), "watcher.lock");
    await holder(file, 300);
    const started = Date.now();
    const got = takeWatcherLock(file, { waitMs: 5_000 });
    expect("held" in got).toBe(true);
    expect(Date.now() - started).toBeLessThan(4_000);
    if ("held" in got) got.held.release();
  });
});

describe("who holds the lock (the Service down banner, Codex F2 finding 3)", () => {
  test("a pid file names the holder only while the lock is held: a running holder is named, with when it took it", async () => {
    const file = join(tmpDir(), "watcher.lock");
    expect(watcherHolder(file)).toBeNull();
    const p = await holder(file);
    expect(watcherHolder(file)).toMatchObject({ pid: p.pid, since: expect.any(Number) });
    // The try that asked let go at once: the holder still has it, and once it is gone the lock is free.
    expect(takeWatcherLock(file)).toEqual({ heldBy: p.pid });
    p.kill("SIGKILL");
    await p.exited;
    expect(watcherHolder(file)).toBeNull();
  });

  test("a legacy pid file, a pid alone, naming a live process that holds nothing, is no holder", () => {
    const file = join(tmpDir(), "watcher.lock");
    const got = takeWatcherLock(file);
    if (!("held" in got)) throw new Error("the lock should be free");
    got.held.release();
    // This test's own process is alive, as a reused pid would be.
    writeFileSync(`${file}.pid`, `${process.pid}\n`);
    expect(watcherHolder(file)).toBeNull();
  });

  test("a held lock whose pid file names no one live is still held: a holder whose pid is unknown", async () => {
    const file = join(tmpDir(), "watcher.lock");
    const p = await holder(file);
    rmSync(`${file}.pid`);
    expect(watcherHolder(file)).toEqual({ pid: null, since: null });
    writeFileSync(`${file}.pid`, `${p.pid}\n`);
    expect(watcherHolder(file)).toEqual({ pid: null, since: null });
  });

  test("a watcher that died unreaped, a zombie with its pid and start time still matching, holds nothing", async () => {
    const file = join(tmpDir(), "watcher.lock");
    // sh starts the watcher in the background and becomes sleep, which never reaps it: once it exits it is a zombie.
    const script = `import { takeWatcherLock } from ${JSON.stringify(LOCK)};
      const got = takeWatcherLock(${JSON.stringify(file)});
      if (!("held" in got)) process.exit(3);
      console.log("held");
      process.exit(0);`;
    const sh = Bun.spawn(["sh", "-c", `"$0" -e "$1" & exec sleep 60`, process.execPath, script], { stdout: "pipe", stderr: "pipe" });
    children.push(sh);
    const reader = sh.stdout.pipeThrough(new TextDecoderStream()).getReader();
    expect((await reader.read()).value?.trim()).toBe("held");
    const [pid, ticks] = readFileSync(`${file}.pid`, "utf8").trim().split(/\s+/).map(Number);
    for (let i = 0; i < 100 && processStat(pid)?.state !== "Z"; i++) await Bun.sleep(20);
    expect(processStat(pid)?.state).toBe("Z");
    expect(processStartTicks(pid)).toBe(ticks);
    expect(watcherHolder(file)).toBeNull();
  });
});
