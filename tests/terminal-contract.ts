/**
 * The Terminal contract suite (design §5.1): what every backend must do,
 * written once and run against each one (terminal-hc.test.ts,
 * terminal-tmux.test.ts) on the stand-ins in tests/standins, and against
 * the real tmux on a private server (terminal-tmux-real.test.ts).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "fs";
import { join } from "path";
import { findRun, RUN_LABEL, type RunSpec, type Terminal, type TerminalEvent, type TerminalRef } from "../src/core/agents/terminal";
import { statFields } from "../src/core/agents/terminal-tmux";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import type { HcStatus } from "./standins/hc";

export interface Rig {
  terminal: Terminal;
  /** Make ref's program report `status`, as it would itself (backends that can report status). */
  report?(ref: TerminalRef, status: HcStatus | null): void;
  /** From now on the backend's tool can't answer, like a core or server that is down. */
  breakTool(): void;
  /** A machine other than home that the backend can run on (backends with machines). */
  otherMachine?: string;
  /** End what the rig started for the test: stand-in panes, a private tmux server. */
  cleanup(): void;
  /** The programs it starts really run, so the suite can check what they did (the hc stand-in runs nothing). */
  runs?: boolean;
}

/**
 * The programs the suite runs. The hc stand-in runs nothing, so an hc rig
 * scripts what each would show (PRINTED on the screen, exit code 3).
 */
export const PROGRAMS = {
  stays: ["sleep", "30"],
  prints: ["sh", "-c", "echo hello-from-run; sleep 30"],
  exits3: ["bash", "-c", "exit 3"],
};
export const PRINTED = "hello-from-run";

/**
 * Program names that env(1), a shell's exec or a shell line would read as
 * something else: an option, a line to run, a command substitution. Run as
 * themselves, each is just a program that isn't there. Any that ran
 * something would leave a file in `dir`.
 */
export const hostileNames = (dir: string) => [
  "-S sh -c 'exit 5'",
  "-i",
  "-c",
  "--",
  `it's "quoted"`,
  `$(touch ${dir}/pwned)`,
  `\`touch ${dir}/pwned\``,
  `x; touch ${dir}/pwned`,
];

/** Whether `pid` is a process that hasn't ended (Linux): a zombie has ended, only not yet been reaped. */
export function running(pid: number): boolean {
  try {
    const f = statFields(readFileSync(`/proc/${pid}/stat`, "utf8"));
    return f !== null && f.state !== "Z" && f.state !== "X";
  } catch {
    return false;
  }
}

/** Poll an async check until it holds or `timeoutMs` passes; returns whether it held. */
export async function until(check: () => Promise<boolean>, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return true;
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** The next `n` events that `keep` accepts, failing after `timeoutMs`. */
export async function nextEvents(
  it: AsyncIterator<TerminalEvent>,
  n: number,
  keep: (e: TerminalEvent) => boolean = (e) => e.kind !== "heartbeat",
  timeoutMs = 10_000,
): Promise<TerminalEvent[]> {
  const got: TerminalEvent[] = [];
  const deadline = Date.now() + timeoutMs;
  while (got.length < n) {
    const left = deadline - Date.now();
    const step = await Promise.race([it.next(), new Promise<"late">((r) => setTimeout(() => r("late"), Math.max(left, 0)))]);
    if (step === "late") throw new Error(`only ${got.length} of ${n} events within ${timeoutMs} ms: ${JSON.stringify(got)}`);
    if (step.done) throw new Error(`the stream ended after ${got.length} of ${n} events`);
    if (keep(step.value)) got.push(step.value);
  }
  return got;
}

const ids = (facts: { ref: TerminalRef }[]) => facts.map((f) => f.ref.id).sort();

export function contractSuite(name: string, can: Terminal["can"], make: () => Rig): void {
  // Known before any test runs, to skip by: a rig made only to ask is cleaned up at once.
  const probe = make();
  const rigRuns = probe.runs === true;
  probe.cleanup();
  describe(`Terminal contract: ${name}`, () => {
    let rig: Rig;
    let t: Terminal;
    let cwd: string;
    let started: TerminalRef[];

    beforeEach(() => {
      rig = make();
      t = rig.terminal;
      cwd = tmpDir();
      started = [];
    });

    afterEach(async () => {
      for (const ref of started) await t.kill(ref).catch(() => {});
      rig.cleanup();
      cleanupTmpDirs();
    });

    const spec = (over: Partial<RunSpec> = {}): RunSpec => ({
      machine: null,
      argv: PROGRAMS.stays,
      cwd,
      labels: { "devhq.ws": "w1" },
      ...over,
    });
    const run = async (over: Partial<RunSpec> = {}) => {
      const ref = await t.run(spec(over));
      started.push(ref);
      return ref;
    };

    test("the backend says what it can do", () => {
      expect(t.can).toEqual(can);
      expect(typeof t.events).toBe(can.events ? "function" : "undefined");
      expect(typeof t.machines).toBe(can.machines ? "function" : "undefined");
      expect(typeof t.attach).toBe(can.attach ? "function" : "undefined");
    });

    test("run starts it live on home, and get reads back its folder and labels", async () => {
      const labels = { [RUN_LABEL]: "r1", "devhq.ws": "w1", where: "Projects / devhq v2" };
      const ref = await run({ labels, name: "devbox-sleep-1" });
      expect(ref.machine).toBeNull();
      expect(await t.get(ref)).toMatchObject({ ref, state: "live", cwd, labels, exitCode: null });
    });

    test("get answers null for a terminal that doesn't exist", async () => {
      await run();
      expect(await t.get({ machine: null, id: "never-was" })).toBeNull();
    });

    test("a read that can't be answered throws: no answer is not gone", async () => {
      const ref = await run();
      rig.breakTool();
      await expect(t.get(ref)).rejects.toThrow();
      await expect(t.list({})).rejects.toThrow();
    });

    test("list finds runs by their labels and their machine", async () => {
      const a = await run({ labels: { [RUN_LABEL]: "a", "devhq.ws": "w1" } });
      const b = await run({ labels: { [RUN_LABEL]: "b", "devhq.ws": "w1" } });
      expect(ids(await t.list({ labels: { [RUN_LABEL]: "a" } }))).toEqual([a.id]);
      expect(ids(await t.list({ labels: { "devhq.ws": "w1" } }))).toEqual(ids([{ ref: a }, { ref: b }]));
      expect(await t.list({ labels: { "devhq.ws": "w2" } })).toEqual([]);
      for (const machine of [null, "*" as const, undefined]) {
        expect(ids(await t.list({ machine, labels: { "devhq.ws": "w1" } }))).toEqual(ids([{ ref: a }, { ref: b }]));
      }
      expect(ids(await t.list({}))).toEqual(expect.arrayContaining([a.id, b.id]));
    });

    test("read shows what the program printed", async () => {
      const ref = await run({ argv: PROGRAMS.prints });
      expect(await until(async () => (await t.read(ref, { lines: 100 })).text.includes(PRINTED))).toBe(true);
      expect(typeof (await t.read(ref)).complete).toBe("boolean");
    });

    test("read of a terminal that doesn't exist throws TERMINAL_GONE", async () => {
      await expect(t.read({ machine: null, id: "never-was" })).rejects.toMatchObject({ code: "TERMINAL_GONE" });
    });

    test("kill ends it, and killing again or killing nothing is fine", async () => {
      const labels = { [RUN_LABEL]: "k1" };
      const ref = await run({ labels });
      await t.kill(ref);
      const after = await t.get(ref);
      expect(after === null || after.state === "finished").toBe(true);
      await t.kill(ref);
      await t.kill({ machine: null, id: "never-was" });
      expect((await t.list({ labels })).filter((f) => f.state === "live")).toEqual([]);
    });

    test.skipIf(!rigRuns || process.platform !== "linux")("kill ends the whole tree, even what ignores SIGHUP and SIGTERM in a group of its own", async () => {
      // A job-control shell: its background job leads a group of its own in the pane's session, which a hangup doesn't reach.
      const script = "trap '' HUP TERM; set -m; sleep 300 & echo $! > job.pid; echo $$ > main.pid; wait";
      const ref = await run({ argv: ["bash", "-c", script] });
      const pidFiles = ["main.pid", "job.pid"].map((f) => join(cwd, f));
      expect(await until(async () => pidFiles.every(existsSync))).toBe(true);
      const pids = pidFiles.map((f) => Number(readFileSync(f, "utf8")));
      expect(pids.map(running)).toEqual([true, true]);
      await t.kill(ref);
      // kill resolves only once the tree is gone.
      expect(pids.map(running)).toEqual([false, false]);
      const after = await t.get(ref);
      expect(after === null || after.state === "finished").toBe(true);
    }, 20_000);

    test("a program that ends on its own reads finished, with its exit code", async () => {
      const ref = await run({ argv: PROGRAMS.exits3 });
      expect(await until(async () => (await t.get(ref))?.state === "finished")).toBe(true);
      expect(await t.get(ref)).toMatchObject({ state: "finished", exitCode: 3 });
    });

    test("a run with no program is refused: it would start a shell", async () => {
      await expect(t.run(spec({ argv: [] }))).rejects.toMatchObject({ code: "RUN_NO_PROGRAM" });
    });

    test("a program name with \"=\", or an environment name that isn't one, is refused: env(1) would take it for something else", async () => {
      await expect(t.run(spec({ argv: ["A=B", "go"] }))).rejects.toMatchObject({ code: "RUN_BAD_PROGRAM" });
      for (const name of ["A=B", "-S", "X Y", "X; touch pwned", "$(touch pwned)", "1X", ""]) {
        await expect(t.run(spec({ env: { [name]: "1" } }))).rejects.toMatchObject({ code: "RUN_BAD_ENV" });
      }
      // A value is the variable's, whatever it holds.
      const ref = await run({ env: { DEVHQ_X: "a=b; $(touch pwned) -S" } });
      expect(await t.get(ref)).toMatchObject({ state: "live" });
    });

    test.skipIf(!rigRuns)("a program's name reaches the program as itself: no option, line or substitution", async () => {
      for (const [i, name] of hostileNames(cwd).entries()) {
        const ref = await run({ argv: [name, "arg"], env: i % 2 ? { DEVHQ_X: "1" } : undefined });
        expect(await until(async () => (await t.get(ref))?.state === "finished", 5_000)).toBe(true);
        expect([name, (await t.get(ref))?.exitCode]).toEqual([name, 127]);
      }
      expect(readdirSync(cwd)).toEqual([]);
    }, 30_000);

    test("a second run under a live terminal's name is refused", async () => {
      await run({ name: "devbox-twice" });
      await expect(t.run(spec({ name: "devbox-twice" }))).rejects.toThrow();
    });

    test("a program that reports nothing reads unknown, never a guess", async () => {
      const ref = await run();
      expect(await t.get(ref)).toMatchObject({ status: "unknown", blockedKind: null, message: null, app: null });
    });

    test.skipIf(!can.status)("status, blocked kind and message are the program's own words, verbatim", async () => {
      const ref = await run();
      const as = async (status: HcStatus | null) => {
        rig.report!(ref, status);
        return t.get(ref);
      };
      const question = "answer: Swap or replace? (Swap · Replace)";
      expect(await as({ state: "blocked", kind: "question", app: "claude-code", msg: question })).toMatchObject({
        status: "blocked",
        blockedKind: "question",
        message: question,
        app: "claude-code",
        statusAt: expect.any(Number),
      });
      expect(await as({ state: "blocked", kind: "permission", app: "claude-code", msg: "approve Bash: touch probe-file.txt" })).toMatchObject({
        status: "blocked",
        blockedKind: "permission",
        message: "approve Bash: touch probe-file.txt",
      });
      expect(await as({ state: "blocked", app: "claude-code" })).toMatchObject({ status: "blocked", blockedKind: null, message: null });
      expect(await as({ state: "working", app: "claude-code", msg: "Creating empty evprobe.txt file" })).toMatchObject({
        status: "working",
        blockedKind: null,
        message: "Creating empty evprobe.txt file",
      });
      expect(await as(null)).toMatchObject({ status: "unknown", blockedKind: null, message: null });
    });

    test("findRun goes by the run's label first, then by id", async () => {
      const a = await run({ labels: { [RUN_LABEL]: "ra" } });
      const b = await run({ labels: { [RUN_LABEL]: "rb" } });
      const adopted = await run({ labels: { where: "Projects / 3" } });
      // The label wins over a recorded id that now points elsewhere (a core restart).
      expect((await findRun(t, { id: "ra", ref: b }))?.ref).toEqual(a);
      // No terminal carries the label: the id finds one devhq adopted, which has no run label…
      expect((await findRun(t, { id: "rz", ref: adopted }))?.ref).toEqual(adopted);
      // …but not one that is another run's.
      expect(await findRun(t, { id: "rz", ref: a })).toBeNull();
      expect(await findRun(t, { id: "rz", ref: null })).toBeNull();
      // A run devhq adopted has no label of its own: its ref finds it, unless that terminal is another run's.
      expect((await findRun(t, { id: null, ref: adopted }))?.ref).toEqual(adopted);
      expect(await findRun(t, { id: null, ref: a })).toBeNull();
      expect(await findRun(t, { id: null, ref: null })).toBeNull();
    });

    test("findRun prefers the live terminal when a relaunch reused the label", async () => {
      const first = await run({ labels: { [RUN_LABEL]: "rr" }, name: "devbox-rr-1" });
      await t.kill(first);
      const second = await run({ labels: { [RUN_LABEL]: "rr" }, name: "devbox-rr-2" });
      expect(await findRun(t, { id: "rr", ref: first })).toMatchObject({ ref: second, state: "live" });
    });

    test("attachArgv is what a person runs: the backend's own tool, aimed at the terminal", async () => {
      const ref = await run();
      const argv = t.attachArgv(ref);
      expect(argv[0]).toBe(t.id);
      expect(argv.join(" ")).toContain(ref.id);
    });

    test.skipIf(can.machines)("without machines, a run elsewhere is refused", async () => {
      await expect(t.run(spec({ machine: "thinkpad" }))).rejects.toMatchObject({ code: "TERMINAL_NO_MACHINES" });
    });

    test.skipIf(!can.machines)("a run on another machine is addressed there, and listed by it", async () => {
      const other = rig.otherMachine!;
      const labels = { "devhq.ws": "wm" };
      const away = await run({ machine: other, labels });
      const here = await run({ labels });
      expect(away.machine).toBe(other);
      expect((await t.get(away))?.ref).toEqual(away);
      expect(ids(await t.list({ machine: other, labels }))).toEqual([away.id]);
      expect(ids(await t.list({ machine: null, labels }))).toEqual([here.id]);
      expect(ids(await t.list({ machine: "*", labels }))).toEqual(ids([{ ref: away }, { ref: here }]));
      expect(await t.machines!()).toContainEqual({ name: other, state: "connected" });
    });

    test.skipIf(!can.events)("events: a snapshot, then status and exit as they happen, in seq order", async () => {
      const labels = { "devhq.ws": "ev" };
      const before = await run({ labels });
      await run({ labels: { "devhq.ws": "elsewhere" } });
      const ac = new AbortController();
      const it = t.events!({ labels }, ac.signal)[Symbol.asyncIterator]();
      const [snapshot] = await nextEvents(it, 1);
      // Not toMatchObject with expect.any: bun 1.3.9's writes the matcher into the object it checks.
      if (snapshot.kind !== "snapshot") throw new Error(`the stream opened with ${snapshot.kind}, not a snapshot`);
      expect(typeof snapshot.seq).toBe("number");
      expect(snapshot.terminals.map((f) => f.ref)).toEqual([before]);

      rig.report!(before, { state: "blocked", kind: "permission", app: "claude-code", msg: "approve Bash: touch evprobe.txt" });
      const after = await run({ labels, argv: PROGRAMS.exits3 });
      await t.kill(before);
      const seen = await nextEvents(it, 3, (e) => e.kind === "status" || e.kind === "exit");
      expect(seen).toEqual([
        { kind: "status", ref: before, seq: expect.any(Number), status: "blocked", blockedKind: "permission", message: "approve Bash: touch evprobe.txt", at: expect.any(Number) },
        { kind: "exit", ref: after, seq: expect.any(Number), exitCode: 3, exitReason: "exited", exitSignal: null, at: expect.any(Number) },
        { kind: "exit", ref: before, seq: expect.any(Number), exitCode: expect.anything(), exitReason: "killed", exitSignal: null, at: expect.any(Number) },
      ]);
      const seqs = [snapshot, ...seen].map((e) => e.seq);
      expect(seqs).toEqual([...seqs].sort((x, y) => x - y));
      expect(new Set(seqs).size).toBe(seqs.length);

      ac.abort();
      expect(await it.next()).toEqual({ done: true, value: undefined });
    });

    test("send and interrupt (v2.x only): sent to a live terminal, gone once it has ended", async () => {
      const ref = await run();
      expect(await t.send(ref, "hello")).toBe("sent");
      await t.interrupt(ref);
      await t.kill(ref);
      expect(await t.send(ref, "again")).toBe("gone");
      await t.interrupt(ref);
      expect(await t.send({ machine: null, id: "never-was" }, "x")).toBe("gone");
    });

    test.skipIf(!can.status)("send never types past a prompt waiting on a person", async () => {
      const ref = await run();
      rig.report!(ref, { state: "blocked", kind: "permission", app: "claude-code", msg: "approve Bash: rm -rf build" });
      expect(await t.send(ref, "yes")).toBe("blocked");
    });
  });
}
