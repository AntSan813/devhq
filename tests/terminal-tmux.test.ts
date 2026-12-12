import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";

setDefaultTimeout(20_000);
import { spawnSync, type SpawnSyncReturns } from "child_process";
import { RUN_LABEL } from "../src/core/agents/terminal";
import { execLine, factsFromWindow, runId, statFields, tmuxTerminal } from "../src/core/agents/terminal-tmux";
import type { TmuxRunner } from "../src/core/tmux";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { makeStandins, type Standins } from "./standins";
import { contractSuite, until, type Rig } from "./terminal-contract";

function runnerFor(standins: Standins) {
  const env = { ...process.env, ...standins.env };
  return (args: string[]) => spawnSync("tmux", args, { encoding: "utf8", env });
}

function tmuxRig(): Rig {
  const standins = makeStandins();
  return {
    terminal: tmuxTerminal({ runner: runnerFor(standins), killGraceMs: 200 }),
    breakTool: () => standins.script("tmux", { fail: "lost server" }),
    cleanup: () => standins.shutdown(),
    runs: true,
  };
}

contractSuite("tmux", tmuxTerminal().can, tmuxRig);

let open: Standins[] = [];
afterEach(() => {
  for (const s of open) s.shutdown();
  open = [];
  cleanupTmpDirs();
});

describe("tmux: pure parts", () => {
  test("the line typed into the window execs the program, quoted, with its environment, or ends the shell", () => {
    expect(execLine({ argv: ["claude", "--name", "it's", "go on"] })).toBe(`exec env -- claude --name 'it'\\''s' 'go on' || exit`);
    expect(execLine({ argv: ["sleep", "30"], env: { DEVHQ_HOME: "/h/a b" } })).toBe("exec env -- DEVHQ_HOME='/h/a b' sleep 30 || exit");
    // Through env --, a name that starts with "-" is the program, not an option to exec or env.
    expect(execLine({ argv: ["-c", "x"] })).toBe("exec env -- -c x || exit");
    // What a launch unsets is gone before the program starts (review s2a #9).
    expect(execLine({ argv: ["claude"], env: { DEVHQ_HOME: "/h" }, unset: ["ANTHROPIC_API_KEY"] })).toBe("exec env -u ANTHROPIC_API_KEY -- DEVHQ_HOME=/h claude || exit");
  });

  test("a run's id is its name in the characters a tmux target holds, or a fresh one", () => {
    expect(runId("devbox-claude-acme-126")).toBe("devbox-claude-acme-126");
    expect(runId("a.b:c d")).toBe("a-b-c-d");
    expect(runId(undefined)).toMatch(/^run-[0-9a-f]{8}$/);
  });

  test("a window row as facts: live, dead with its status, dead by a signal, or not devhq's", () => {
    const meta = JSON.stringify({ cwd: "/w", labels: { [RUN_LABEL]: "7" } });
    expect(factsFromWindow(["devhq-r7", "r7", "4242", "0", "", meta])).toEqual({
      ref: { machine: null, id: "r7" },
      state: "live",
      status: "unknown",
      blockedKind: null,
      message: null,
      statusAt: null,
      app: null,
      turn: 0,
      pid: 4242,
      foregroundPid: null,
      foreground: null,
      startedAt: null,
      cwd: "/w",
      labels: { [RUN_LABEL]: "7" },
      exitCode: null,
      exitReason: null,
      exitSignal: null,
      finishedAt: null,
    });
    // tmux keeps the status, not why it ended: that stays unknown rather than guessed.
    expect(factsFromWindow(["devhq-r7", "r7", "4242", "1", "3", meta])).toMatchObject({ state: "finished", pid: null, exitCode: 3, exitReason: null });
    expect(factsFromWindow(["devhq-r7", "r7", "4242", "1", "", meta])).toMatchObject({ state: "finished", exitCode: null });
    // v1's agent windows and placeholders carry no @devhq; someone else's session isn't devhq-<window>.
    expect(factsFromWindow(["devhq-ant-1", "ant-1", "1", "0", "", ""])).toBeNull();
    expect(factsFromWindow(["devhq-r7", "_devhq", "1", "0", "", ""])).toBeNull();
    expect(factsFromWindow(["work", "r7", "1", "0", "", meta])).toBeNull();
    expect(factsFromWindow(["devhq-r7", "r7", "1", "0", "", "{not json"])).toBeNull();
  });

  test("a /proc stat line's state, group and session, past a command name that holds anything", () => {
    expect(statFields("4242 (sleep) S 4240 4241 4240 34816 4241 4194304 98 0 0 0")).toEqual({ state: "S", pgid: 4241, sid: 4240 });
    expect(statFields("77 (a) (b c) Z 1 77 70 0 -1")).toEqual({ state: "Z", pgid: 77, sid: 70 });
    expect(statFields("")).toBeNull();
  });

  test("attachArgv attaches to the run's session and selects its window, as v1's agent attach does", () => {
    expect(tmuxTerminal().attachArgv({ machine: null, id: "r7" })).toEqual([
      "tmux", "attach-session", "-t", "=devhq-r7", ";", "select-window", "-t", "=devhq-r7:=r7",
    ]);
  });

  test("declares label and all-false extended capabilities with no hostControl", () => {
    const t = tmuxTerminal();
    expect(t.id).toBe("tmux");
    expect(t.label).toBe("tmux");
    expect(t.can).toEqual({
      status: false,
      machines: false,
      events: false,
      attach: false,
      manageHosts: false,
      daemonControl: false,
    });
    expect(t.hostControl).toBeUndefined();
  });
});

describe("tmux: the backend against the stand-in", () => {
  test("a run's window keeps its pane after the program and holds devhq's labels and folder", async () => {
    const s = makeStandins();
    open.push(s);
    const cwd = tmpDir();
    const ref = await tmuxTerminal({ runner: runnerFor(s) }).run({
      machine: null,
      argv: ["sleep", "30"],
      cwd,
      labels: { [RUN_LABEL]: "7" },
      name: "devbox-sleep-7",
    });
    expect(ref).toEqual({ machine: null, id: "devbox-sleep-7" });
    const window = s.tmux().sessions["devhq-devbox-sleep-7"].windows.find((w) => w.name === "devbox-sleep-7")!;
    expect(window.options).toEqual({ "remain-on-exit": "on", "@devhq": JSON.stringify({ cwd, labels: { [RUN_LABEL]: "7" } }) });
    expect(s.calls("tmux").find((c) => c.argv[0] === "send-keys")!.argv).toContain("exec env -- sleep 30 || exit");
  });

  test("a program that can't be started ends its run with exit 127, not with its shell left live", async () => {
    const s = makeStandins();
    open.push(s);
    const t = tmuxTerminal({ runner: runnerFor(s) });
    const ref = await t.run({ machine: null, argv: ["devhq-no-such-program"], cwd: tmpDir(), labels: {} });
    expect(await until(async () => (await t.get(ref))?.state === "finished", 3_000)).toBe(true);
    expect(await t.get(ref)).toMatchObject({ state: "finished", exitCode: 127 });
  });

  test("run refuses a session that already exists, such as a v1 agent's, and closes nothing", async () => {
    const s = makeStandins();
    open.push(s);
    const tmux = runnerFor(s);
    tmux(["new-session", "-d", "-s", "devhq-ant-1", "-n", "_devhq"]);
    const t = tmuxTerminal({ runner: tmux });
    await expect(t.run({ machine: null, argv: ["sleep", "30"], cwd: tmpDir(), labels: {}, name: "ant-1" })).rejects.toMatchObject({
      code: "TMUX_WINDOW_EXISTS",
    });
    expect(Object.keys(s.tmux().sessions)).toEqual(["devhq-ant-1"]);
    // Nor is a v1 agent's window one of its runs, to find or to kill.
    expect(await t.get({ machine: null, id: "ant-1" })).toBeNull();
    await t.kill({ machine: null, id: "ant-1" });
    expect(Object.keys(s.tmux().sessions)).toEqual(["devhq-ant-1"]);
  });

  test("no tmux server running means no runs, not a failure", async () => {
    const s = makeStandins();
    open.push(s);
    const t = tmuxTerminal({ runner: runnerFor(s) });
    expect(await t.list({})).toEqual([]);
    expect(await t.get({ machine: null, id: "r1" })).toBeNull();
  });

  test("another machine can't be asked about: tmux only sees this one", async () => {
    const t = tmuxTerminal({ runner: runnerFor(makeStandins()) });
    await expect(t.get({ machine: "thinkpad", id: "r1" })).rejects.toMatchObject({ code: "TERMINAL_NO_MACHINES" });
    await expect(t.list({ machine: "thinkpad" })).rejects.toMatchObject({ code: "TERMINAL_NO_MACHINES" });
  });
});

describe("tmux: no answer is not gone", () => {
  /** A tmux that answers every call so. */
  const answering = (r: Partial<SpawnSyncReturns<string>>): TmuxRunner => () => ({
    pid: 0,
    output: [],
    stdout: "",
    stderr: "",
    status: 1,
    signal: null,
    ...r,
  });
  const spawnFailed = (code: string) => answering({ status: null, error: Object.assign(new Error(`spawnSync tmux ${code}`), { code }) });

  test("only tmux saying nothing is there reads as no runs: no server, no socket at all, or a server with no session", async () => {
    // What tmux 3.6a prints for a stale socket, for one that doesn't exist (devbox, private sockets), and for a server whose last session has ended.
    for (const stderr of [
      "no server running on /tmp/tmux-1000/default\n",
      "error connecting to /tmp/tmux-1000/devhq-x (No such file or directory)\n",
      "no current target\n",
    ]) {
      const t = tmuxTerminal({ runner: answering({ stderr }) });
      expect(await t.list({})).toEqual([]);
      expect(await t.get({ machine: null, id: "r1" })).toBeNull();
    }
  });

  test("any other failure throws: a socket it may not open, a lost server, a tmux it couldn't start", async () => {
    for (const runner of [
      answering({ stderr: "error connecting to /tmp/tmux-1000/default (Permission denied)\n" }),
      answering({ stderr: "server exited unexpectedly\n" }),
      spawnFailed("EMFILE"),
      spawnFailed("EACCES"),
      spawnFailed("ENOENT"),
    ]) {
      const t = tmuxTerminal({ runner });
      await expect(t.get({ machine: null, id: "r1" })).rejects.toMatchObject({ code: "TMUX_LIST_FAILED" });
      await expect(t.list({})).rejects.toMatchObject({ code: "TMUX_LIST_FAILED" });
    }
  });
});
