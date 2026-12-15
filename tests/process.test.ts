import { describe, expect, test, afterEach } from "bun:test";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpDir, cleanupTmpDirs, freePort, pidsRunning, PORT_SERVER, sessionOf, uniqueSleep, waitForPortServer } from "./helpers";
import {
  wrapWithExec,
  writeServiceProcess,
  readServiceProcess,
  removeServiceProcess,
  readAllServiceProcesses,
  isRunning,
  pidsDir,
  logsDir,
  spawnService,
  killSession,
  ownPortHolders,
  serviceMarker,
  serviceLiveness,
  serviceRunning,
  processStartTicks,
  processStat,
  readExitRecord,
  runCommand,
  runFiles,
  serviceFileStem,
  serviceLogPath,
  type ServiceProcess,
} from "../src/core/process";

afterEach(() => {
  cleanupTmpDirs();
});

// ── wrapWithExec ────────────────────────────────────────────────────────────

describe("wrapWithExec", () => {
  test("wraps simple commands with exec", () => {
    expect(wrapWithExec("node server.js")).toBe("exec node server.js");
  });

  test("wraps commands with flags", () => {
    expect(wrapWithExec("node server.js --port=3000")).toBe(
      "exec node server.js --port=3000",
    );
  });

  test("skips commands with &&", () => {
    expect(wrapWithExec("npm install && npm start")).toBe(
      "npm install && npm start",
    );
  });

  test("skips commands with ||", () => {
    expect(wrapWithExec("cmd1 || cmd2")).toBe("cmd1 || cmd2");
  });

  test("skips commands with ;", () => {
    expect(wrapWithExec("cmd1; cmd2")).toBe("cmd1; cmd2");
  });

  test("skips commands with pipe", () => {
    expect(wrapWithExec("cmd1 | cmd2")).toBe("cmd1 | cmd2");
  });

  test("skips commands with leading KEY=VAL environment assignments or existing exec", () => {
    expect(wrapWithExec("NODE_ENV=production bun run server.ts")).toBe("NODE_ENV=production bun run server.ts");
    expect(wrapWithExec("FOO=bar BAZ='a b' node app.js")).toBe("FOO=bar BAZ='a b' node app.js");
    expect(wrapWithExec("exec node server.js")).toBe("exec node server.js");
    expect(wrapWithExec("echo one\necho two")).toBe("echo one\necho two");
  });
});

// ── ServiceProcess file operations ──────────────────────────────────────────

describe("ServiceProcess file operations", () => {
  test("write and read round-trip", () => {
    const dir = tmpDir();
    const proc: ServiceProcess = { pid: 12345, sid: 12345, port: 3000 };
    writeServiceProcess(dir, "api", proc);
    expect(readServiceProcess(dir, "api")).toEqual(proc);
  });

  test("returns null for missing process file", () => {
    const dir = tmpDir();
    expect(readServiceProcess(dir, "nonexistent")).toBeNull();
  });

  test("removes process file", () => {
    const dir = tmpDir();
    writeServiceProcess(dir, "api", { pid: 12345, sid: 12345, port: 3000 });
    removeServiceProcess(dir, "api");
    expect(readServiceProcess(dir, "api")).toBeNull();
  });

  test("remove is safe for non-existent file", () => {
    const dir = tmpDir();
    removeServiceProcess(dir, "nonexistent");
  });

  test("reads all service processes from directory", () => {
    const dir = tmpDir();
    writeServiceProcess(dir, "api", { pid: 111, sid: 111, port: 3000 });
    writeServiceProcess(dir, "web", { pid: 222, sid: 222, port: 3001 });
    writeServiceProcess(dir, "worker", { pid: 333, sid: 333, port: 3002 });

    const all = readAllServiceProcesses(dir);
    expect(all).toEqual({
      api: { pid: 111, sid: 111, port: 3000 },
      web: { pid: 222, sid: 222, port: 3001 },
      worker: { pid: 333, sid: 333, port: 3002 },
    });
  });

  test("readAll returns empty for fresh directory", () => {
    const dir = tmpDir();
    const all = readAllServiceProcesses(dir);
    expect(all).toEqual({});
  });

  test("api/web and api~web are two services with files of their own; a name with neither / nor % keeps the name it always had (review s2f #5)", () => {
    const dir = tmpDir();
    const tilde: ServiceProcess = { pid: 111, sid: 111, port: 3000 };
    writeServiceProcess(dir, "api~web", tilde);
    // Not api/web's: it isn't running, and has no pid file.
    expect(readServiceProcess(dir, "api/web")).toBeNull();
    expect(serviceRunning(readServiceProcess(dir, "api/web"), dir, "api/web")).toBe(false);
    const slash: ServiceProcess = { pid: 222, sid: 222, port: 3001 };
    writeServiceProcess(dir, "api/web", slash);
    writeServiceProcess(dir, "100%", { pid: 333, sid: 333, port: 3002 });
    writeServiceProcess(dir, "api%2Fweb", { pid: 444, sid: 444, port: 3003 });
    expect(readServiceProcess(dir, "api~web")).toEqual(tilde);
    expect(readServiceProcess(dir, "api/web")).toEqual(slash);
    expect(Object.keys(readAllServiceProcesses(dir)).sort()).toEqual(["100%", "api%2Fweb", "api/web", "api~web"]);
    expect(new Set(["api/web", "api~web", "api%2Fweb", "100%"].map((n) => serviceLogPath(dir, n))).size).toBe(4);
    // Every name before added repos had neither: its files are where they were.
    for (const name of ["web", "api-v2", "db_1", "api~web"]) expect(serviceFileStem(name)).toBe(name);
    // A file no name maps to is nobody's.
    writeFileSync(join(pidsDir(dir), "api%zz.json"), JSON.stringify(slash));
    expect(Object.keys(readAllServiceProcesses(dir))).not.toContain("api%zz");
  });

  test("reads leave a workspace as they found it: no .devhq folder appears", () => {
    // The watcher reads every live run's workspace; it must not make folders there.
    const dir = tmpDir();
    expect(readServiceProcess(dir, "api")).toBeNull();
    expect(readAllServiceProcesses(dir)).toEqual({});
    removeServiceProcess(dir, "api");
    expect(existsSync(join(dir, ".devhq"))).toBe(false);
  });
});

// ── isRunning ───────────────────────────────────────────────────────────────

describe("isRunning", () => {
  test("returns true for current process", () => {
    expect(isRunning(process.pid)).toBe(true);
  });

  test("returns false for non-existent PID", () => {
    expect(isRunning(999999)).toBe(false);
  });
});

// ── serviceLiveness ─────────────────────────────────────────────────────────

describe("serviceLiveness: is the pid file's process still the service?", () => {
  const marker = serviceMarker("/ws/a", "api");
  /** A /proc holding one process: `pid`, started at `start` ticks, with `environ`. */
  function fakeProc(pid: number, o: { start: number; state?: string; environ?: string[] | null }): string {
    const dir = tmpDir();
    mkdirSync(join(dir, String(pid)));
    // The name may hold spaces and parentheses; the fields after it are fixed.
    const after = [o.state ?? "S", ...Array.from({ length: 18 }, (_, i) => String(i + 1)), String(o.start), "0", "0"];
    writeFileSync(join(dir, String(pid), "stat"), `${pid} (a (weird) name) ${after.join(" ")}\n`);
    if (o.environ !== null) writeFileSync(join(dir, String(pid), "environ"), (o.environ ?? []).join("\0"));
    return dir;
  }
  const me = (start?: number): ServiceProcess => ({ pid: process.pid, sid: process.pid, port: 3000, ...(start === undefined ? {} : { start }) });
  const markers = ["PATH=/bin", "DEVHQ_WORKSPACE=/ws/a", "DEVHQ_SERVICE=api"];

  test("the start time recorded with the pid decides: the same is running, another is a pid reused", () => {
    expect(serviceLiveness(me(500), marker, fakeProc(process.pid, { start: 500 }))).toBe("running");
    expect(serviceLiveness(me(500), marker, fakeProc(process.pid, { start: 501, environ: markers }))).toBe("dead");
  });

  test("no process by that number, or a zombie, is dead", () => {
    expect(serviceLiveness({ pid: 999_999, sid: 999_999, port: 1, start: 5 }, marker, fakeProc(999_999, { start: 5 }))).toBe("dead");
    expect(serviceLiveness(me(500), marker, fakeProc(process.pid, { start: 500, state: "Z" }))).toBe("dead");
  });

  test("with no start time recorded, the markers decide: this service's, another's, or none to tell by", () => {
    expect(serviceLiveness(me(), marker, fakeProc(process.pid, { start: 9, environ: markers }))).toBe("running");
    expect(serviceLiveness(me(), marker, fakeProc(process.pid, { start: 9, environ: ["DEVHQ_WORKSPACE=/ws/b", "DEVHQ_SERVICE=api"] }))).toBe("dead");
    // A service a devhq before the markers started has none, as has any other process.
    expect(serviceLiveness(me(), marker, fakeProc(process.pid, { start: 9, environ: ["PATH=/bin"] }))).toBe("unknown");
    expect(serviceLiveness(me(), marker, fakeProc(process.pid, { start: 9, environ: null }))).toBe("unknown");
  });

  test("with no /proc to read, a live pid is unknown, never running", () => {
    expect(serviceLiveness(me(500), marker, join(tmpDir(), "no-proc"))).toBe("unknown");
  });

  test.skipIf(process.platform !== "linux")("on the real /proc: a service spawned records its start, and is itself", async () => {
    const dir = tmpDir();
    const proc = await spawnService("sleep 60", dir, join(dir, "x.log"), serviceMarker(dir, "api"));
    try {
      expect(proc.start).toBe(processStartTicks(proc.pid)!);
      expect(serviceLiveness(proc, serviceMarker(dir, "api"))).toBe("running");
      expect(serviceLiveness({ ...proc, start: proc.start! - 1 }, serviceMarker(dir, "api"))).toBe("dead");
    } finally {
      try { process.kill(-proc.sid, "SIGKILL"); } catch {}
    }
  });

  test.skipIf(process.platform !== "linux")("serviceRunning, what a status shows: a reused pid isn't the service, unknown is shown running, no pid file is stopped", async () => {
    const dir = tmpDir();
    const proc = await spawnService("sleep 60", dir, join(dir, "x.log"), serviceMarker(dir, "api"));
    try {
      expect(serviceRunning(proc, dir, "api")).toBe(true);
      expect(serviceRunning({ ...proc, start: proc.start! - 1 }, dir, "api")).toBe(false);
      // A pid file from before devhq recorded start times, of a process it can't tell: as devhq always has.
      expect(serviceRunning({ pid: process.pid, sid: process.pid, port: 1 }, dir, "api")).toBe(true);
      expect(serviceRunning(null, dir, "api")).toBe(false);
    } finally {
      try { process.kill(-proc.sid, "SIGKILL"); } catch {}
    }
  });
});

// ── Directory creation ──────────────────────────────────────────────────────

describe("directory helpers", () => {
  test("pidsDir creates .devhq/pids directory", () => {
    const dir = tmpDir();
    const p = pidsDir(dir);
    expect(p).toBe(join(dir, ".devhq", "pids"));
    expect(existsSync(p)).toBe(true);
  });

  test("logsDir creates .devhq/logs directory", () => {
    const dir = tmpDir();
    const l = logsDir(dir);
    expect(l).toBe(join(dir, ".devhq", "logs"));
    expect(existsSync(l)).toBe(true);
  });
});

// ── spawnService ────────────────────────────────────────────────────────────

describe("spawnService", () => {
  test("returns the program's own pid, its session's, and when it started", async () => {
    const dir = tmpDir();
    const logFile = join(dir, "test.log");

    const before = Date.now();
    const proc = await spawnService("sleep 60", dir, logFile, {});
    try {
      expect(proc.pid).toBeGreaterThan(0);
      expect(isRunning(proc.pid)).toBe(true);
      // The pid is sleep's (exec'd), led by the wrapper's session. The
      // subshell hands it over just before its exec, so the name may lag.
      const comm = () => processStat(proc.pid)?.name;
      for (let i = 0; i < 50 && comm() !== "sleep"; i++) await Bun.sleep(10);
      expect(comm()).toBe("sleep");
      expect(proc.sid).not.toBe(proc.pid);
      expect(sessionOf(proc.pid)).toBe(proc.sid);
      expect(proc.started_at).toBeGreaterThanOrEqual(before);
      // The handover is gone once read: beside the log, only its times.
      expect(readdirSync(dir).sort()).toEqual(["test.log", "test.times"]);
    } finally {
      try { process.kill(-proc.sid, "SIGKILL"); } catch {}
    }
  });

  test("two starts at once on one log each get their own program's pid, in their own session", async () => {
    const dir = tmpDir();
    const logFile = join(dir, "test.log");
    const [first, second] = [uniqueSleep(), uniqueSleep()];
    const started = await Promise.allSettled([spawnService(`sleep ${first}`, dir, logFile, {}), spawnService(`sleep ${second}`, dir, logFile, {})]);
    try {
      const [a, b] = started.map((s) => (s.status === "fulfilled" ? s.value : null));
      expect(pidsRunning("sleep", first)).toEqual([a!.pid]);
      expect(pidsRunning("sleep", second)).toEqual([b!.pid]);
      for (const p of [a!, b!]) expect(sessionOf(p.pid)).toBe(p.sid);
      expect(a!.sid).not.toBe(b!.sid);
    } finally {
      for (const pid of [...pidsRunning("sleep", first), ...pidsRunning("sleep", second)]) {
        const sid = sessionOf(pid);
        if (sid) {
          try { process.kill(-sid, "SIGKILL"); } catch {}
        }
      }
    }
  });

  test("a program that leaves the session at once (`setsid server` as its command) is still the one handed over", async () => {
    const dir = tmpDir();
    const marker = uniqueSleep();
    try {
      for (let i = 0; i < 5; i++) {
        // Comma operator keeps the command free of `;`, so wrapWithExec still `exec`s it in place.
        const proc = await spawnService(`perl -MPOSIX=setsid -e 'setsid(), exec @ARGV' -- sleep ${marker}`, dir, join(dir, `run${i}.log`), {});
        // Handed over just before the execs (setsid's, then sleep's).
        for (let j = 0; j < 50 && pidsRunning("sleep", marker).length === 0; j++) await Bun.sleep(10);
        expect(pidsRunning("sleep", marker)).toEqual([proc.pid]);
        process.kill(proc.pid, "SIGKILL");
        await killSession(proc.sid);
      }
    } finally {
      for (const pid of pidsRunning("sleep", marker)) process.kill(pid, "SIGKILL");
    }
  }, 15_000);

  test("writes output to log file", async () => {
    const dir = tmpDir();
    const logFile = join(dir, "test.log");

    await spawnService("echo hello-from-service", dir, logFile, {});

    // Wait for process to finish and flush
    await new Promise((r) => setTimeout(r, 500));

    const content = readFileSync(logFile, "utf8");
    expect(content).toContain("hello-from-service");
  });

  test("passes environment variables", async () => {
    const dir = tmpDir();
    const logFile = join(dir, "test.log");

    await spawnService("echo $MY_TEST_VAR", dir, logFile, {
      MY_TEST_VAR: "test-value-42",
    });

    await new Promise((r) => setTimeout(r, 500));

    const content = readFileSync(logFile, "utf8");
    expect(content).toContain("test-value-42");
  });

  test("runs service commands with leading KEY=VAL env assignments cleanly instead of exiting 127", async () => {
    const dir = tmpDir();
    const logFile = join(dir, "env-prefix.log");

    await spawnService("FOO=bar_inline sh -c 'echo inline=$FOO'", dir, logFile, {});

    for (let i = 0; i < 40 && (readExitRecord(logFile) === null || !readFileSync(logFile, "utf8").includes("inline=bar_inline")); i++) {
      await Bun.sleep(50);
    }

    expect(readExitRecord(logFile)).toMatchObject({ code: 0, signal: null });
    expect(readFileSync(logFile, "utf8")).toContain("inline=bar_inline");
  });

  test("starts a new log and times file, with no exit record, leaving the last run's files to what still holds them", async () => {
    const dir = tmpDir();
    const logFile = join(dir, "test.log");
    const files = runFiles(logFile);

    // Stale content that is LONGER than the new output
    writeFileSync(logFile, "STALE_MARKER\n".repeat(100));
    writeFileSync(files.times, "1 0\n".repeat(100));
    writeFileSync(files.exit, "7 1\n");
    // Held open, as a follow holds the log it reads: what it holds is the last run's, untouched.
    const held = [openSync(logFile, "r"), openSync(files.times, "r")];
    try {
      await spawnService("sleep 0.3; echo fresh-output", dir, logFile, {});
      expect(readExitRecord(logFile)).toBeNull();
      await new Promise((r) => setTimeout(r, 700));

      expect(readFileSync(logFile, "utf8")).toBe("fresh-output\n");
      expect(readFileSync(files.times, "utf8")).toMatch(/^\d+ 0\n$/);
      expect(held.map((fd) => fstatSync(fd).ino)).not.toContain(statSync(logFile).ino);
      expect(held.map((fd) => fstatSync(fd).ino)).not.toContain(statSync(files.times).ino);
      expect(fstatSync(held[0]).size).toBe("STALE_MARKER\n".length * 100);
    } finally {
      for (const fd of held) closeSync(fd);
    }
  });

  test("keeps when each line came: the first line of each second, by its index", async () => {
    const dir = tmpDir();
    const logFile = join(dir, "test.log");

    const before = Math.floor(Date.now() / 1000);
    await spawnService("echo one; echo two; sleep 1.1; echo three; printf no-newline", dir, logFile, {});
    await new Promise((r) => setTimeout(r, 1700));

    expect(readFileSync(logFile, "utf8")).toBe("one\ntwo\nthree\nno-newline\n");
    const marks = readFileSync(runFiles(logFile).times, "utf8").trim().split("\n").map((l) => l.split(" ").map(Number));
    expect(marks.map(([, line]) => line)).toEqual([0, 2]);
    expect(marks[0][0]).toBeGreaterThanOrEqual(before);
    expect(marks[1][0]).toBeGreaterThan(marks[0][0]);
  });

  test("records how a run ended by itself: its exit code, or the signal that killed it", async () => {
    const dir = tmpDir();
    const exited = join(dir, "exited.log");
    await spawnService("sleep 0.1; exit 3", dir, exited, {});
    const killed = join(dir, "killed.log");
    const proc = await spawnService("sleep 60", dir, killed, {});
    process.kill(proc.pid, "SIGKILL");
    await new Promise((r) => setTimeout(r, 400));

    expect(readExitRecord(exited)).toMatchObject({ code: 3, signal: null, at: expect.any(Number) });
    // A kill of the pid devhq keeps is the service's end, not an orphaned program.
    expect(readExitRecord(killed)).toMatchObject({ code: 137, signal: "SIGKILL" });
    expect(isRunning(proc.pid)).toBe(false);
  });

  /** A PATH whose first folder holds `links` (name to the program it runs), ahead of the rest of PATH, or instead of it. */
  function pathWith(links: Record<string, string>, o: { only?: boolean } = {}): string {
    const bin = tmpDir();
    for (const [name, target] of Object.entries(links)) symlinkSync(target, join(bin, name));
    return o.only ? bin : `${bin}:${process.env.PATH}`;
  }

  // mawk reads a pipe in blocks, so under it a line waited for the block to fill or the program to end.
  test.skipIf(!Bun.which("mawk"))("the log grows line by line as the service prints, whichever awk is installed", async () => {
    const dir = tmpDir();
    const logFile = join(dir, "test.log");
    const proc = await spawnService("printf 'one\\n'; sleep 1.2; printf 'two\\n'; sleep 30", dir, logFile, { PATH: pathWith({ awk: Bun.which("mawk")! }) });
    try {
      await Bun.sleep(500);
      expect(readFileSync(logFile, "utf8")).toBe("one\n");
      await Bun.sleep(1200);
      expect(readFileSync(logFile, "utf8")).toBe("one\ntwo\n");
      // Each line at the second it came.
      const marks = readFileSync(runFiles(logFile).times, "utf8").trim().split("\n").map((l) => l.split(" ").map(Number));
      expect(marks.map(([, line]) => line)).toEqual([0, 1]);
      expect(marks[1][0]).toBeGreaterThan(marks[0][0]);
    } finally {
      try { process.kill(-proc.sid, "SIGKILL"); } catch {}
    }
  });

  test("a line is in the log as it is printed, before its newline, so a forced stop loses none of it", async () => {
    const dir = tmpDir();
    const logFile = join(dir, "test.log");
    // It ignores SIGTERM, so the stop ends it, and everything in its session, with SIGKILL.
    const proc = await spawnService("trap '' TERM; printf 'fatal-without-newline'; sleep 30", dir, logFile, {});
    try {
      await Bun.sleep(300);
      expect(readFileSync(logFile, "utf8")).toBe("fatal-without-newline");
      expect(await killSession(proc.sid)).toBe(true);
      expect(readFileSync(logFile, "utf8")).toBe("fatal-without-newline");
    } finally {
      try { process.kill(-proc.sid, "SIGKILL"); } catch {}
    }
  }, 10_000);

  test("without perl, which writes its log, a service isn't started, and says why", async () => {
    const dir = tmpDir();
    const PATH = pathWith({ bash: Bun.which("bash")!, sleep: Bun.which("sleep")! }, { only: true });
    const marker = uniqueSleep();
    await expect(spawnService(`sleep ${marker}`, dir, join(dir, "test.log"), { PATH })).rejects.toThrow("perl isn't on PATH, and it writes the service's log");
    expect(pidsRunning("sleep", marker)).toEqual([]);
  });
});

// ── killSession ─────────────────────────────────────────────────────────────

describe("killSession", () => {
  test("kills a session group", async () => {
    const dir = tmpDir();
    const logFile = join(dir, "test.log");

    const proc = await spawnService("sleep 300", dir, logFile, {});
    expect(isRunning(proc.pid)).toBe(true);

    await killSession(proc.sid);
    expect(isRunning(proc.pid)).toBe(false);
    // A stop isn't an exit of its own.
    expect(readExitRecord(logFile)).toBeNull();
  });

  test("waits for the whole group, so what the service prints as it shuts down still lands", async () => {
    const dir = tmpDir();
    const logFile = join(dir, "test.log");

    const proc = await spawnService(`trap 'sleep 0.5; echo goodbye; exit 0' TERM; echo hello; while :; do sleep 0.1; done`, dir, logFile, {});
    await new Promise((r) => setTimeout(r, 200));
    expect(await killSession(proc.sid)).toBe(true);
    expect(isRunning(proc.pid)).toBe(false);
    expect(readFileSync(logFile, "utf8")).toContain("goodbye");
  });

  test("is safe for already-dead processes", async () => {
    const result = await killSession(999999);
    expect(result).toBe(true);
  });
});

// ── serviceMarker / ownPortHolders ──────────────────────────────────────────

describe("serviceMarker", () => {
  test("names the workspace folder (symlinks resolved) and the service", () => {
    const dir = tmpDir();
    const link = join(tmpDir(), "link");
    symlinkSync(dir, link);
    expect(serviceMarker(link, "web")).toEqual({
      DEVHQ_WORKSPACE: realpathSync(dir),
      DEVHQ_SERVICE: "web",
    });
    expect(serviceMarker("/no/such/ws", "web").DEVHQ_WORKSPACE).toBe("/no/such/ws");
  });
});

describe("ownPortHolders", () => {
  test("finds only a process carrying the marker that listens on the port", async () => {
    const mine = serviceMarker("/ws/a", "web");
    const theirs = serviceMarker("/ws/b", "web");
    const [myPort, theirPort] = [freePort(), freePort()];
    const spawned = [
      Bun.spawn([process.execPath, PORT_SERVER, String(myPort)], { env: { ...process.env, ...mine } }),
      Bun.spawn([process.execPath, PORT_SERVER, String(theirPort)], { env: { ...process.env, ...theirs } }),
    ];
    try {
      expect(await waitForPortServer(myPort)).not.toBeNull();
      expect(await waitForPortServer(theirPort)).not.toBeNull();

      expect(ownPortHolders(myPort, mine)).toEqual([spawned[0].pid]);
      // Another workspace's process on a port is never ours, whichever port we ask about.
      expect(ownPortHolders(theirPort, mine)).toEqual([]);
      // A marked process that doesn't hold the port isn't picked either.
      expect(ownPortHolders(freePort(), mine)).toEqual([]);
    } finally {
      for (const p of spawned) p.kill("SIGKILL");
    }
  });

  test("finds nothing without /proc (as on macOS)", () => {
    expect(ownPortHolders(1, serviceMarker("/ws/a", "web"), join(tmpDir(), "no-proc"))).toEqual([]);
  });
});

// ── runCommand ──────────────────────────────────────────────────────────────

describe("runCommand", () => {
  test("returns ok=true for successful commands", () => {
    const dir = tmpDir();
    const result = runCommand("echo hello", dir);
    expect(result.ok).toBe(true);
    expect(result.output).toContain("hello");
  });

  test("returns ok=false for failing commands", () => {
    const dir = tmpDir();
    const result = runCommand("exit 1", dir);
    expect(result.ok).toBe(false);
  });

  test("captures stdout and stderr", () => {
    const dir = tmpDir();
    const result = runCommand("echo out && echo err >&2", dir);
    expect(result.output).toContain("out");
    expect(result.output).toContain("err");
  });

  test("runs in the specified directory", () => {
    const dir = tmpDir();
    const result = runCommand("pwd", dir);
    expect(result.ok).toBe(true);
    expect(result.output).toContain(dir);
  });

  test("passes env variables to command", () => {
    const dir = tmpDir();
    const result = runCommand("echo $WS_TEST_CMD_VAR", dir, { WS_TEST_CMD_VAR: "hello123" });
    expect(result.ok).toBe(true);
    expect(result.output).toContain("hello123");
  });
});
