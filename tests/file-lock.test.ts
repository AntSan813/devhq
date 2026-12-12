import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync } from "fs";
import { dirname, join } from "path";
import { lockHolder, takeFileLock, waitForLock } from "../src/core/file-lock";
import { cleanupTmpDirs, tmpDir } from "./helpers";

afterEach(() => cleanupTmpDirs());

// A holder in another process, one killed, a zombie and a legacy pid file are tested through the watcher lock (daemon-lock.test.ts).
describe("takeFileLock", () => {
  test("its holder says what it is doing; once let go, nobody holds it", () => {
    const file = join(tmpDir(), "locks", "x.lock");
    const got = takeFileLock(file, { what: "workspace convert /ws/a" });
    expect("held" in got).toBe(true);
    const holder = { pid: process.pid, since: expect.any(Number), what: "workspace convert /ws/a" };
    expect(takeFileLock(file)).toEqual({ heldBy: holder });
    expect(lockHolder(file)).toEqual({ heldBy: holder });
    if ("held" in got) got.held.release();
    expect(lockHolder(file)).toBeNull();
    const again = takeFileLock(file);
    expect("held" in again).toBe(true);
    if ("held" in again) again.held.release();
  });
});

describe("waitForLock", () => {
  test("waits, without blocking, for a holder in this same process, saying who it is once, and takes the lock when it lets go", async () => {
    const file = join(tmpDir(), "locks", "web.lock");
    const first = takeFileLock(file, { what: "svc start" });
    if (!("held" in first)) throw new Error("not taken");
    const waits: (number | null)[] = [];
    let got = false;
    const waiting = waitForLock(file, { everyMs: 10, what: "svc stop", onWait: (by) => waits.push(by?.pid ?? null) }).then((lock) => {
      got = true;
      return lock;
    });
    // The holder goes on while the other waits: the wait never holds up the process.
    await Bun.sleep(60);
    expect([got, waits]).toEqual([false, [process.pid]]);
    first.held.release();
    const second = await waiting;
    expect(waits).toEqual([process.pid]);
    expect(takeFileLock(file)).toEqual({ heldBy: { pid: process.pid, since: expect.any(Number), what: "svc stop" } });
    second.release();
    const third = takeFileLock(file);
    expect("held" in third).toBe(true);
    if ("held" in third) third.held.release();
  });

  test("a lock nobody holds is taken at once, with nothing to say", async () => {
    const waits: unknown[] = [];
    const lock = await waitForLock(join(tmpDir(), "free.lock"), { onWait: (by) => waits.push(by) });
    lock.release();
    expect(waits).toEqual([]);
  });
});

describe("shared and exclusive", () => {
  const FILE_LOCK = join(import.meta.dir, "..", "src", "core", "file-lock.ts");
  const children: ReturnType<typeof Bun.spawn>[] = [];
  afterEach(async () => {
    for (const c of children.splice(0)) {
      c.kill("SIGKILL");
      await c.exited;
    }
  });

  /** Another process holding the lock on `file` in `mode`, until it is killed. */
  async function holderElsewhere(file: string, mode: "shared" | "exclusive", what: string) {
    const p = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { takeFileLock } from ${JSON.stringify(FILE_LOCK)};
         const got = takeFileLock(${JSON.stringify(file)}, { mode: ${JSON.stringify(mode)}, what: ${JSON.stringify(what)} });
         if (!("held" in got)) process.exit(3);
         console.log("held");
         await Bun.sleep(60_000);
         got.held.release();`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    children.push(p);
    const reader = p.stdout.pipeThrough(new TextDecoderStream()).getReader();
    expect((await reader.read()).value?.trim()).toBe("held");
    return p;
  }

  test("shared holders share it, in this process and another; an exclusive take is refused, naming one of them", async () => {
    const file = join(tmpDir(), "locks", "ws.lock");
    const p = await holderElsewhere(file, "shared", "svc start");
    expect(takeFileLock(file, { what: "workspace cleanup" })).toEqual({ heldBy: { pid: p.pid, since: expect.any(Number), what: "svc start", shared: true } });
    const mine = takeFileLock(file, { mode: "shared", what: "devhq adopt" });
    expect("held" in mine).toBe(true);
    // Two shared holders: the refusal names one (files written within one clock tick have the same time).
    const refused = takeFileLock(file, { what: "workspace cleanup" });
    expect(refused).toEqual({ heldBy: expect.objectContaining({ shared: true }) });
    expect([p.pid, process.pid]).toContain("heldBy" in refused ? refused.heldBy!.pid : -1);
    expect(lockHolder(file)).toEqual({ heldBy: expect.objectContaining({ shared: true }) });
    if ("held" in mine) mine.held.release();
    p.kill("SIGKILL");
    await p.exited;
    // Gone with its holder: the exclusive take now has it, and refuses a shared one.
    const excl = takeFileLock(file, { what: "workspace cleanup" });
    expect("held" in excl).toBe(true);
    expect(takeFileLock(file, { mode: "shared" })).toEqual({ heldBy: { pid: process.pid, since: expect.any(Number), what: "workspace cleanup" } });
    if ("held" in excl) excl.held.release();
    expect(lockHolder(file)).toBeNull();
    // The killed holder's file is cleared away by the next shared take.
    expect(readdirSync(dirname(file)).filter((n) => n.includes(".shared."))).toEqual([`ws.lock.shared.${p.pid}.1`]);
    const again = takeFileLock(file, { mode: "shared" });
    expect(readdirSync(dirname(file)).filter((n) => n.includes(".shared.") && !n.includes(`.${process.pid}.`))).toEqual([]);
    if ("held" in again) again.held.release();
  });

  test("an exclusive holder in another process refuses a shared take, and a shared wait takes it once it lets go", async () => {
    const file = join(tmpDir(), "locks", "ws.lock");
    const p = await holderElsewhere(file, "exclusive", "workspace convert");
    expect(takeFileLock(file, { mode: "shared" })).toEqual({ heldBy: { pid: p.pid, since: expect.any(Number), what: "workspace convert" } });
    const waiting = waitForLock(file, { mode: "shared", everyMs: 20, what: "svc start" });
    p.kill("SIGKILL");
    const got = await waiting;
    expect(lockHolder(file)).toEqual({ heldBy: { pid: process.pid, since: expect.any(Number), what: "svc start", shared: true } });
    got.release();
    expect(readdirSync(dirname(file)).filter((n) => n.includes(".shared."))).toEqual([]);
    expect(lockHolder(file)).toBeNull();
  });

  test("a wait whose signal aborts stops waiting, rejecting with its reason, and takes nothing", async () => {
    const file = join(tmpDir(), "locks", "watcher.lock");
    const first = takeFileLock(file, { what: "devhq watch" });
    if (!("held" in first)) throw new Error("not taken");
    const ac = new AbortController();
    const waiting = waitForLock(file, { everyMs: 10_000, signal: ac.signal });
    ac.abort(new Error("stopping"));
    const started = Date.now();
    await expect(waiting).rejects.toThrow("stopping");
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(lockHolder(file)).toEqual({ heldBy: { pid: process.pid, since: expect.any(Number), what: "devhq watch" } });
    first.held.release();
  });
});
