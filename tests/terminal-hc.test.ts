import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from "fs";
import { join } from "path";
import {
  classifyMachineAddFailure,
  daemonActionArgs,
  daemonStatusFromHc,
  extractHcStderrDetail,
  factsFromHc,
  hcAddress,
  hcTerminal,
  machineAddArgs,
  machineDetailFromHc,
  machineLoginArgs,
  machineRemoveArgs,
  machineRenameArgs,
  machineState,
  machineUpdateArgs,
  parseAddress,
  parseEventLine,
  parseHcError,
  parseHcVersion,
  parsePutResult,
  programArgv,
  labelArgs,
  putFileArgs,
  runArgs,
  runStartedNothing,
  sanitizePutFilename,
  sanitizeTerminalName,
  shellRunArgs,
  statusFacts,
  validateMachineName,
  validateMachineTarget,
  type HcTerminalJson,
} from "../src/core/agents/terminal-hc";
import { HOST_AUTH_ROLE, ROLE_LABEL, RUN_LABEL, type TerminalEvent } from "../src/core/agents/terminal";
import { DevhqError } from "../src/ui";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { makeStandins, type Standins } from "./standins";
import { catchUp, fallBehind, type HcFixture, type HcState } from "./standins/hc";
import { writeState } from "./standins/lib";
import { contractSuite, hostileNames, nextEvents, running, until, type Rig } from "./terminal-contract";

const FIXTURE: HcFixture = {
  machines: [{ name: "thinkpad", state: "connected" }],
  run: { sh: { screen: "hello-from-run\n" }, bash: { exitCode: 3 } },
};

function hcRig(fixture: HcFixture = FIXTURE): Rig & { standins: Standins } {
  const standins = makeStandins({ hc: fixture });
  return {
    terminal: hcTerminal({ env: { ...process.env, ...standins.env } }),
    standins,
    report: (ref, status) => standins.setHcStatus(hcAddress(ref), status),
    breakTool: () => standins.script("hc", { ...fixture, fail: { kind: "unavailable", message: "the core isn't answering" } }),
    otherMachine: "thinkpad",
    cleanup: () => standins.shutdown(),
  };
}

contractSuite("hc", hcTerminal().can, hcRig);

afterEach(() => cleanupTmpDirs());

const readlinkOr = (path: string) => {
  try {
    return readlinkSync(path);
  } catch {
    return "";
  }
};

// A record as the real `hc get --json` prints it (devbox, hc 0.1.21), trimmed of fields devhq doesn't read.
const RECORD: HcTerminalJson = {
  address: "t1p",
  cwd: "/home/dev/devhq-v2/scratch",
  exit_code: null,
  foreground: { argv: ["claude", "--remote-control"], name: "claude", pid: 4242 },
  created_ms: 1795496690000,
  labels: { "devhq.run": "42", where: "Projects / devhq v2" },
  pid: 4240,
  state: "live",
  status: { app: "claude-code", kind: "permission", msg: "approve Bash: touch evprobe.txt", state: "blocked" },
  status_ms: 1795496702539,
  turn: 2,
};

describe("hc: argv", () => {
  test("run starts it in the background, outliving its parent, without notes, with labels and folder", () => {
    expect(
      runArgs({
        machine: "thinkpad",
        argv: ["claude", "--name", "x y", "go on"],
        cwd: "/w/a b",
        labels: { [RUN_LABEL]: "42", where: "Projects / devhq" },
        name: "thinkpad-claude-acme-42",
      }),
    ).toEqual([
      "run", "--bg", "--json", "--outlive-parent", "--no-notify",
      "--name", "thinkpad-claude-acme-42",
      "--label", "devhq.run=42", "--label", "where=Projects / devhq",
      "--cwd", "/w/a b",
      "--on", "thinkpad",
      "--", "env", "--", "claude", "--name", "x y", "go on",
    ]);
    expect(runArgs({ machine: null, argv: ["sleep", "1"], cwd: "/w", labels: {} })).toEqual([
      "run", "--bg", "--json", "--outlive-parent", "--no-notify", "--cwd", "/w", "--", "env", "--", "sleep", "1",
    ]);
  });

  test("an environment goes through env(1), still as argv, since hc's CLI can't pass one", () => {
    expect(programArgv({ argv: ["claude", "go"], env: { DEVHQ_HOME: "/h", X: "a b" } })).toEqual(["env", "--", "DEVHQ_HOME=/h", "X=a b", "claude", "go"]);
  });

  test("what a launch unsets never reaches the program: env -u, before -- (review s2a #9)", () => {
    const spec = { argv: ["sh", "-c", 'echo "key=${ANTHROPIC_API_KEY-none} code=${CLAUDECODE-none} home=$DEVHQ_HOME"'], env: { DEVHQ_HOME: "/h" }, unset: ["ANTHROPIC_API_KEY", "CLAUDECODE"] };
    expect(programArgv(spec)).toEqual(["env", "-u", "ANTHROPIC_API_KEY", "-u", "CLAUDECODE", "--", "DEVHQ_HOME=/h", ...spec.argv]);
    const run = runArgs({ machine: null, cwd: "/w", labels: {}, ...spec });
    expect(run.slice(run.indexOf("env"))).toEqual(programArgv(spec));
    // As hc starts it, inside a process that has a (fake) key and a parent Claude's marker.
    const r = Bun.spawnSync(programArgv(spec), { env: { PATH: process.env.PATH ?? "", ANTHROPIC_API_KEY: "sk-ant-fake-for-test", CLAUDECODE: "1" } });
    expect(r.stdout.toString().trim()).toBe("key=none code=none home=/h");
  });

  test("a name to unset that isn't a variable's is refused, as one to set is", async () => {
    await expect(hcTerminal({ bin: "/nonexistent/hc" }).run({ machine: null, argv: ["sh"], cwd: "/", labels: {}, unset: ["X=1"] })).rejects.toMatchObject({ code: "RUN_BAD_ENV" });
  });

  test("every program goes through env(1): hc takes a first word that names a template for the template", () => {
    // A template called claude would otherwise start in place of the claude binary.
    expect(programArgv({ argv: ["claude", "go on"], env: {} })).toEqual(["env", "--", "claude", "go on"]);
    expect(programArgv({ argv: ["/usr/bin/claude"] })).toEqual(["env", "--", "/usr/bin/claude"]);
    // A lone word hc would run as a shell line stays one program too.
    expect(programArgv({ argv: ["echo devhq-smoke-line; exit 5"] })).toEqual(["env", "--", "echo devhq-smoke-line; exit 5"]);
    expect(programArgv({ argv: ["/opt/My App/bin/agent"] })).toEqual(["env", "--", "/opt/My App/bin/agent"]);
  });

  test("through env(1), a program's name is the program: no option, line or substitution", () => {
    const dir = tmpDir();
    let wrapped = 0;
    for (const name of hostileNames(dir)) {
      for (const words of [[name], [name, "arg"]]) {
        for (const env of [undefined, { DEVHQ_X: "1" }]) {
          const argv = programArgv({ argv: words, env });
          expect(argv.slice(0, 2)).toEqual(["env", "--"]);
          wrapped++;
          // As hc runs it: the argv exec'd as it is. 127 is env finding no program by that name.
          const r = Bun.spawnSync(argv, { cwd: dir, env: { PATH: process.env.PATH ?? "" } });
          expect([argv, r.exitCode]).toEqual([argv, 127]);
        }
      }
    }
    expect(wrapped).toBe(hostileNames(dir).length * 4);
    expect(readdirSync(dir)).toEqual([]);
  });

  test("addresses: t7 on home, machine/t7 elsewhere, both ways", () => {
    expect(hcAddress({ machine: null, id: "t7" })).toBe("t7");
    expect(hcAddress({ machine: "thinkpad", id: "t3" })).toBe("thinkpad/t3");
    expect(parseAddress("192.168.0.10/t1b")).toEqual({ machine: "192.168.0.10", id: "t1b" });
    expect(parseAddress("t4")).toEqual({ machine: null, id: "t4" });
    expect(hcTerminal().attachArgv({ machine: "thinkpad", id: "t3" })).toEqual(["hc", "attach", "thinkpad/t3"]);
  });

  test("the stand-in saw the flags the contract requires", async () => {
    const rig = hcRig();
    await rig.terminal.run({ machine: null, argv: ["sleep", "30"], cwd: "/w", labels: { [RUN_LABEL]: "1" }, env: { A: "1" } });
    const [call] = rig.standins.calls("hc");
    expect(call.argv).toEqual(expect.arrayContaining(["--bg", "--json", "--outlive-parent", "--no-notify"]));
    expect(call.argv.slice(call.argv.indexOf("--"))).toEqual(["--", "env", "--", "A=1", "sleep", "30"]);
    expect(rig.standins.hc().terminals[0]).toMatchObject({ argv: ["env", "--", "A=1", "sleep", "30"], labels: { [RUN_LABEL]: "1" }, notify: false });
  });
});

describe("hc: what its JSON means", () => {
  test("a terminal record as facts", () => {
    expect(factsFromHc(RECORD)).toEqual({
      ref: { machine: null, id: "t1p" },
      state: "live",
      status: "blocked",
      blockedKind: "permission",
      message: "approve Bash: touch evprobe.txt",
      statusAt: 1795496702539,
      app: "claude-code",
      turn: 2,
      pid: 4240,
      foregroundPid: 4242,
      foreground: { name: "claude", argv: ["claude", "--remote-control"] },
      startedAt: 1795496690000,
      cwd: "/home/dev/devhq-v2/scratch",
      labels: { "devhq.run": "42", where: "Projects / devhq v2" },
      exitCode: null,
      exitReason: null,
      exitSignal: null,
      finishedAt: null,
    });
    // hc leaves `foreground` out of a terminal it has only just started.
    const { foreground: _, ...fresh } = RECORD;
    expect(factsFromHc(fresh)).toMatchObject({ foregroundPid: null, foreground: null });
    const killed = { ...RECORD, state: "finished", status: null, exit_code: 129, foreground: null, reason: "killed", signal: null, finished_ms: 1795496800000 };
    expect(factsFromHc(killed, { machine: "thinkpad", id: "t1p" })).toMatchObject({
      ref: { machine: "thinkpad", id: "t1p" },
      state: "finished",
      status: "unknown",
      app: null,
      foregroundPid: null,
      foreground: null,
      exitCode: 129,
      exitReason: "killed",
      exitSignal: null,
      finishedAt: 1795496800000,
    });
    // A killed sleep: no exit code, the signal instead. A terminal its machine lost says so.
    expect(factsFromHc({ ...killed, exit_code: null, signal: 1 })).toMatchObject({ exitCode: null, exitReason: "killed", exitSignal: 1 });
    expect(factsFromHc({ ...killed, exit_code: null, reason: "holder_lost" }).exitReason).toBe("holder_lost");
    // A live terminal's reason (spawn_pending) is no exit's.
    expect(factsFromHc({ ...RECORD, reason: "spawn_pending" }).exitReason).toBeNull();
    // Explicit name and live OSC title are preserved when non-empty, omitted when blank/null.
    expect(factsFromHc({ ...RECORD, name: " manager-fork ", title: "Manager ⑂" })).toMatchObject({
      name: "manager-fork",
      title: "Manager ⑂",
    });
    expect(factsFromHc({ ...RECORD, name: null, title: "   " })).not.toHaveProperty("name");
    expect(factsFromHc({ ...RECORD, name: null, title: "   " })).not.toHaveProperty("title");
  });

  test("its folder is where its foreground program works, which hc gives beside the folder it started in (S3-fix3 #1)", () => {
    // A terminal started in ~ that runs Claude in a project: hc's cwd is where it started, foreground.cwd where Claude is.
    const moved = { ...RECORD, cwd: "/home/dev", foreground: { argv: ["claude"], cwd: "/home/dev/projects/payroll-api", name: "claude", pid: 4242 } };
    expect(factsFromHc(moved).cwd).toBe("/home/dev/projects/payroll-api");
    // With no foreground program to ask (just started, or finished), the folder it started in.
    const { foreground: _, ...fresh } = moved;
    expect(factsFromHc(fresh).cwd).toBe("/home/dev");
    expect(factsFromHc({ ...moved, state: "finished", foreground: null }).cwd).toBe("/home/dev");
  });

  test("status words pass through; a kind only means something when blocked", () => {
    expect(statusFacts({ state: "blocked", kind: "question", msg: "answer: Swap or replace? (Swap · Replace)" })).toMatchObject({
      status: "blocked",
      blockedKind: "question",
      message: "answer: Swap or replace? (Swap · Replace)",
    });
    expect(statusFacts({ state: "blocked", kind: "auth" }).blockedKind).toBe("auth");
    expect(statusFacts({ state: "blocked" }).blockedKind).toBeNull();
    expect(statusFacts({ state: "blocked", kind: "something-new" }).blockedKind).toBeNull();
    expect(statusFacts({ state: "working", kind: "permission", msg: "" })).toMatchObject({ status: "working", blockedKind: null, message: "" });
    expect(statusFacts({ state: "pondering" }).status).toBe("unknown");
    expect(statusFacts(null)).toEqual({ status: "unknown", blockedKind: null, message: null, app: null });
  });

  test("machine line states", () => {
    expect(["connected", "connecting", "needs_login", "unreachable"].map(machineState)).toEqual([
      "connected", "connecting", "needs_login", "unreachable",
    ]);
    expect(machineState("teleporting")).toBe("unreachable");
  });

  test("capabilities, version, daemonStatusFromHc, and machineDetailFromHc parse real hc 0.1.21 shapes", () => {
    const t = hcTerminal();
    expect(t.id).toBe("hc");
    expect(t.label).toBe("Herdr Core");
    expect(t.can).toEqual({
      status: true,
      machines: true,
      events: true,
      attach: true,
      manageHosts: true,
      daemonControl: true,
    });

    expect(parseHcVersion("hc 0.1.21\n")).toBe("0.1.21");
    expect(parseHcVersion("herdr-core 0.1.23\n")).toBe("0.1.23");
    expect(parseHcVersion("   \n")).toBeNull();

    expect(
      daemonStatusFromHc({
        core: { id: "d3d8ca93", name: "dev-server" },
        version: "0.1.21",
        pid: 3368128,
        uptime_ms: 1291603476,
        live: 15,
        finished: 0,
      }),
    ).toEqual({
      running: true,
      version: "0.1.21",
      homeHost: "dev-server",
      detail: "pid 3368128 · 15 live",
    });

    expect(daemonStatusFromHc({ running: false, version: null, core: null, pid: null })).toEqual({
      running: false,
      version: null,
      homeHost: null,
      detail: null,
    });

    expect(
      machineDetailFromHc({
        name: "alpha-box",
        host: "alpha-box",
        target: "root@10.0.0.10",
        state: "connected",
        version: "0.1.23",
      }),
    ).toEqual({
      name: "alpha-box",
      state: "connected",
      host: "alpha-box",
      target: "root@10.0.0.10",
      version: "0.1.23",
    });
    expect(machineDetailFromHc({ name: "box", state: "unknown_future", host: "", target: "  ", version: null })).toEqual({
      name: "box",
      state: "unreachable",
      host: null,
      target: null,
      version: null,
    });
  });

  test("host/daemon validators, argv builders, and interactive auth classifier enforce strict flag-injection rejection", () => {
    expect(validateMachineName("alpha-box")).toBe("alpha-box");
    expect(validateMachineName("prod-box_01.local")).toBe("prod-box_01.local");
    for (const bad of ["", "   ", "-flag", "--via", "bad name", "a/b", "a..b", "x;id", "x".repeat(65)]) {
      expect(() => validateMachineName(bad)).toThrow(DevhqError);
    }

    expect(validateMachineTarget("alpha-box")).toBe("alpha-box");
    expect(validateMachineTarget("root@10.0.0.10")).toBe("root@10.0.0.10");
    expect(validateMachineTarget("can@10.0.0.7:2222")).toBe("can@10.0.0.7:2222");
    expect(validateMachineTarget("root@[fd00::1]:2222")).toBe("root@[fd00::1]:2222");
    for (const bad of [
      "",
      "-oProxyCommand=id",
      "--via",
      "-bad@host",
      "user@host;id",
      "user@host name",
      "host:0",
      "host:70000",
      "user@host$(whoami)",
    ]) {
      expect(() => validateMachineTarget(bad)).toThrow(DevhqError);
    }

    expect(sanitizeTerminalName("Host Login: Alpha Box!")).toBe("host-login-alpha-box");
    expect(sanitizeTerminalName("---", "fallback")).toBe("fallback");

    expect(daemonActionArgs("start")).toEqual(["server", "start", "--json"]);
    expect(daemonActionArgs("restart")).toEqual(["server", "restart", "--json"]);
    expect(machineAddArgs({ target: "root@10.0.0.10", name: "alpha-box", json: true, install: true })).toEqual([
      "machine", "add", "--json", "--install", "--name", "alpha-box", "--", "root@10.0.0.10",
    ]);
    expect(machineAddArgs({ target: "vps", json: false })).toEqual(["machine", "add", "--", "vps"]);
    expect(machineLoginArgs("alpha-box")).toEqual(["machine", "login", "--", "alpha-box"]);
    expect(machineUpdateArgs("alpha-box")).toEqual(["machine", "update", "--json", "--", "alpha-box"]);
    expect(machineRenameArgs("alpha-box", "proxmox")).toEqual(["machine", "rename", "--json", "--", "alpha-box", "proxmox"]);
    expect(machineRemoveArgs("alpha-box")).toEqual(["machine", "rm", "--json", "--", "alpha-box"]);
    expect(shellRunArgs({ machine: "alpha-box", labels: { where: "alpha-box / Shell" } })).toEqual([
      "run", "--bg", "--json", "--outlive-parent", "--no-notify", "--label", "where=alpha-box / Shell", "--on", "alpha-box",
    ]);
    expect(shellRunArgs({ machine: null, cwd: "/home/me", name: "Dev Shell" })).toEqual([
      "run", "--bg", "--json", "--outlive-parent", "--no-notify", "--name", "dev-shell", "--cwd", "/home/me",
    ]);

    expect(
      extractHcStderrDetail(
        'Permission denied (publickey,password).\n{"error":{"kind":"needs_login","message":"logging in failed","hint":"ssh said why, above"}}\n',
      ),
    ).toBe("Permission denied (publickey,password).");

    const authNeeded = classifyMachineAddFailure(
      { kind: "needs_login", message: "logging in to ssh://box failed", hint: "ssh said why, above" },
      'Permission denied (publickey,keyboard-interactive).\n{"error":{"kind":"needs_login"}}\n',
    );
    expect(authNeeded.needsInteractiveAuth).toBe(true);
    expect(authNeeded.error).toContain("Permission denied");
    expect(authNeeded.hint).toContain("interactive authentication");

    const hostKey = classifyMachineAddFailure(
      { kind: "unreachable", message: "ssh failed", hint: null },
      "Host key verification failed.\n",
    );
    expect(hostKey.needsInteractiveAuth).toBe(true);

    const netRefused = classifyMachineAddFailure(
      { kind: "needs_login", message: "logging in to ssh://127.0.0.1:1 failed", hint: "ssh said why, above" },
      'ssh: connect to host 127.0.0.1 port 1: Connection refused\n{"error":{"kind":"needs_login"}}\n',
    );
    expect(netRefused.needsInteractiveAuth).toBe(false);
    expect(netRefused.error).toContain("Connection refused");
  });

  test("errors: hc's JSON on stderr, or its first line", () => {
    const notFound = '{"error":{"hint":"see `hc ls --all`","kind":"not_found","message":"no terminal \\"t9\\""}}\n';
    expect(parseHcError(notFound, 3)).toEqual({ kind: "not_found", message: 'no terminal "t9"', hint: "see `hc ls --all`" });
    expect(parseHcError("\nsegfault\n", 139)).toEqual({ kind: "unknown", message: "segfault", hint: null });
    expect(parseHcError("", 1).message).toContain("exited 1");
  });

  test("a run that threw started nothing only when hc answered so, or was never asked; a timeout, an abort or an unreadable answer is unknown", () => {
    const err = (code: string) => new DevhqError("x", code);
    for (const code of ["HC_UNREACHABLE", "HC_NAME_TAKEN", "HC_MACHINE_UNKNOWN", "HC_NOT_INSTALLED", "RUN_NO_PROGRAM", "RUN_BAD_PROGRAM", "RUN_BAD_ENV"]) {
      expect([code, runStartedNothing(err(code))]).toEqual([code, true]);
    }
    for (const code of ["HC_TIMEOUT", "HC_ABORTED", "HC_UNKNOWN", "START_FAILED"]) expect([code, runStartedNothing(err(code))]).toEqual([code, false]);
    expect(runStartedNothing(new SyntaxError("Unexpected end of JSON input"))).toBe(false);
  });
});

describe("hc: the events stream, line by line (shapes captured 2026-11-25)", () => {
  const event = (type: string, data: unknown, terminal = "t1p", seq = 1130) =>
    JSON.stringify({ jsonrpc: "2.0", method: "event", params: { type, terminal, seq, data } });

  test("the first line is a snapshot of the matching live terminals", () => {
    expect(parseEventLine(JSON.stringify({ channel: null, seq: 1127, terminals: [RECORD] }))).toEqual({
      kind: "snapshot",
      seq: 1127,
      terminals: [factsFromHc(RECORD)],
    });
  });

  test("status events carry the kind and message; a cleared status is unknown", () => {
    const blocked = event("status", {
      records: {},
      reported: true,
      status: { app: "claude-code", kind: "permission", msg: "approve Bash: touch evprobe.txt", state: "blocked" },
    });
    expect(parseEventLine(blocked, 99)).toEqual({
      kind: "status",
      ref: { machine: null, id: "t1p" },
      seq: 1130,
      status: "blocked",
      blockedKind: "permission",
      message: "approve Bash: touch evprobe.txt",
      at: 99,
    });
    expect(parseEventLine(event("status", { records: {}, reported: true, status: null }, "thinkpad/t3"), 5)).toMatchObject({
      ref: { machine: "thinkpad", id: "t3" },
      status: "unknown",
      blockedKind: null,
      message: null,
    });
  });

  test("finished is the exit, at its finished_ms, with hc's reason and signal: a plain exit, a killed sleep, a killed claude", () => {
    const at = 1795570000000;
    expect(parseEventLine(event("finished", { exit_code: 3, finished_ms: at, reason: "exited", signal: null }))).toEqual({
      kind: "exit",
      ref: { machine: null, id: "t1p" },
      seq: 1130,
      exitCode: 3,
      exitReason: "exited",
      exitSignal: null,
      at,
    });
    expect(parseEventLine(event("finished", { exit_code: null, finished_ms: at, reason: "killed", signal: 1 }))).toMatchObject({
      exitCode: null,
      exitReason: "killed",
      exitSignal: 1,
    });
    expect(parseEventLine(event("finished", { exit_code: 129, finished_ms: at, reason: "killed", signal: null }))).toMatchObject({
      exitCode: 129,
      exitReason: "killed",
      exitSignal: null,
    });
  });

  test("missed, sent to a subscriber that fell behind, is a fresh snapshot with its seq", () => {
    const fresh: TerminalEvent = { kind: "snapshot", seq: 1140, terminals: [factsFromHc(RECORD)] };
    // As hc's schema README shows it…
    expect(parseEventLine(JSON.stringify({ jsonrpc: "2.0", method: "missed", params: { seq: 1140, terminals: [RECORD] } }))).toEqual(fresh);
    // …and with the snapshot beside the method, as the stream's first line carries it.
    expect(parseEventLine(JSON.stringify({ jsonrpc: "2.0", method: "missed", seq: 1140, terminals: [RECORD] }))).toEqual(fresh);
    // A missed with no snapshot can't be caught up from: the stream must be reopened.
    expect(() => parseEventLine('{"jsonrpc":"2.0","method":"missed","params":{"seq":1140}}')).toThrow();
  });

  test("turn says the turn count rose, with its new value", () => {
    expect(parseEventLine(event("turn", { state: "live", turn: 4 }, "thinkpad/t3", 1133))).toEqual({
      kind: "turn",
      ref: { machine: "thinkpad", id: "t3" },
      seq: 1133,
      turn: 4,
    });
    // A turn with no count says nothing.
    expect(parseEventLine(event("turn", { state: "live" }))).toBeNull();
  });

  test("heartbeats carry the seq; other changes aren't contract events; junk throws", () => {
    expect(parseEventLine('{"jsonrpc":"2.0","method":"heartbeat","params":{"seq":1131}}')).toEqual({ kind: "heartbeat", seq: 1131 });
    for (const [type, data] of [
      ["created", RECORD],
      ["foreground", { argv: ["sleep", "60"], cwd: "/w", name: "sleep", pid: 7 }],
      ["foreground", null],
      ["labels", { labels: { where: "Projects / devhq v2" } }],
      ["title", { title: "Evprobe.txt touch command" }],
    ] as const) {
      expect(parseEventLine(event(type, data))).toBeNull();
    }
    expect(parseEventLine('{"jsonrpc":"2.0","method":"something-new","params":{}}')).toBeNull();
    expect(() => parseEventLine("not json")).toThrow();
    expect(() => parseEventLine('{"what":1}')).toThrow();
  });
});

describe("hc: the backend against the stand-in", () => {
  test("get answers null when hc says not found, and throws for an unknown machine", async () => {
    const t = hcRig().terminal;
    expect(await t.get({ machine: null, id: "t9" })).toBeNull();
    await expect(t.get({ machine: "nowhere", id: "t1" })).rejects.toMatchObject({ code: "HC_MACHINE_UNKNOWN" });
  });

  test("list is one hc events call: its opening snapshot's live terminals, every machine's, labels and all", async () => {
    const rig = hcRig({
      ...FIXTURE,
      terminals: [
        { address: "t1", cwd: "/a", labels: { [RUN_LABEL]: "a", where: "Projects / a" }, status: { state: "working", app: "claude-code" } },
        { address: "thinkpad/t2", cwd: "/b", labels: { [RUN_LABEL]: "b" } },
        ...Array.from({ length: 40 }, (_, i) => ({ address: `t${(i + 10).toString(36)}`, state: "finished" as const, exit_code: 0 })),
      ],
    });
    const listed = await rig.terminal.list({});
    expect(listed.map((f) => [f.ref, f.labels, f.status])).toEqual([
      [{ machine: null, id: "t1" }, { [RUN_LABEL]: "a", where: "Projects / a" }, "working"],
      [{ machine: "thinkpad", id: "t2" }, { [RUN_LABEL]: "b" }, "unknown"],
    ]);
    expect((await rig.terminal.list({ machine: "thinkpad" })).map((f) => f.ref.id)).toEqual(["t2"]);
    expect((await rig.terminal.list({ labels: { [RUN_LABEL]: "a" } })).map((f) => f.ref.id)).toEqual(["t1"]);
    // No ls, no get per terminal: the stream is read for its snapshot and closed.
    expect(rig.standins.calls("hc").map((c) => c.argv)).toEqual([
      ["events", "--json"],
      ["events", "--json"],
      ["events", "--json"],
    ]);
  });

  test("get and list give the folder its foreground program works in, not the one it started in (S3-fix3 #1)", async () => {
    const rig = hcRig();
    const ref = await rig.terminal.run({ machine: null, argv: ["claude"], cwd: "/home/me", labels: { [RUN_LABEL]: "f" } });
    expect((await rig.terminal.get(ref))!.cwd).toBe("/home/me");
    rig.standins.moveHcForeground(hcAddress(ref), "/home/me/projects/docs-site");
    expect((await rig.terminal.get(ref))!.cwd).toBe("/home/me/projects/docs-site");
    expect((await rig.terminal.list({ labels: { [RUN_LABEL]: "f" } })).map((f) => f.cwd)).toEqual(["/home/me/projects/docs-site"]);
    // hc itself still says where it started.
    expect(rig.standins.hc().terminals[0]).toMatchObject({ cwd: "/home/me", foreground: { cwd: "/home/me/projects/docs-site" } });
  });

  test("a finished terminal isn't listed; get reads it, with its exit code and why it ended", async () => {
    const t = hcRig().terminal;
    const ref = await t.run({ machine: null, argv: ["bash", "-c", "exit 3"], cwd: "/w", labels: { [RUN_LABEL]: "x" } });
    expect(await t.list({ labels: { [RUN_LABEL]: "x" } })).toEqual([]);
    expect(await t.get(ref)).toMatchObject({ ref, state: "finished", exitCode: 3, exitReason: "exited" });
    const killed = await t.run({ machine: null, argv: ["sleep", "30"], cwd: "/w", labels: { [RUN_LABEL]: "k" } });
    await t.kill(killed);
    const facts = await t.get(killed);
    expect(facts).toMatchObject({ ref: killed, state: "finished", exitCode: 129, exitReason: "killed" });
    expect(typeof facts!.finishedAt).toBe("number");
  });

  test("list fails as hc does when the core can't answer", async () => {
    const down = hcRig({ fail: { kind: "unavailable", message: "the core isn't answering" } }).terminal;
    await expect(down.list({})).rejects.toMatchObject({ code: "HC_UNAVAILABLE", message: "Herdr's hc events failed: the core isn't answering" });
  });

  test("read says when hc could give only the screen", async () => {
    const rig = hcRig();
    const ref = await rig.terminal.run({ machine: null, argv: ["sh"], cwd: "/w", labels: {} });
    rig.report!(ref, { state: "working", app: "claude-code" });
    expect(await rig.terminal.read(ref, { lines: 100 })).toEqual({ text: "hello-from-run\n", complete: false });
    expect(rig.standins.calls("hc").at(-1)!.argv).toEqual(["read", "--json", "--lines", "100", "t1"]);
  });

  test("machines lists hc's machines in their line states", async () => {
    const t = hcRig({ machines: [{ name: "thinkpad", state: "connected" }, { name: "wsl", state: "needs_login" }] }).terminal;
    expect(await t.machines!()).toEqual([
      { name: "thinkpad", state: "connected" },
      { name: "wsl", state: "needs_login" },
    ]);
  });

  test("hostControl reads daemonStatus and machineDetails from hc server status and machine ls", async () => {
    const t = hcRig({
      server: { name: "dev-server", version: "0.1.21", pid: 4444 },
      machines: [
        { name: "alpha-box", state: "connected", host: "alpha-box", target: "root@10.0.0.10", version: "0.1.23" },
        { name: "laptop", state: "needs_login", host: "laptop.local", target: "dev@laptop.local", version: null },
      ],
      terminals: [{ address: "t1", cwd: "/w" }],
    }).terminal;

    expect(await t.hostControl!.daemonStatus!()).toEqual({
      running: true,
      version: "0.1.21",
      homeHost: "dev-server",
      detail: "pid 4444 · 1 live",
    });

    expect(await t.hostControl!.machineDetails!()).toEqual([
      { name: "alpha-box", state: "connected", host: "alpha-box", target: "root@10.0.0.10", version: "0.1.23" },
      { name: "laptop", state: "needs_login", host: "laptop.local", target: "dev@laptop.local", version: null },
    ]);

    // When daemon status fails, daemonStatus degrades cleanly to running: false while still probing hc --version.
    const stopped = hcRig({
      server: { fail: { kind: "unavailable", message: "core is not running" } },
    }).terminal;
    expect(await stopped.hostControl!.daemonStatus!()).toEqual({
      running: false,
      version: "0.1.21",
      homeHost: null,
      detail: "core is not running",
    });
  });

  test("hostControl mutating actions (daemonAction, add/update/rename/remove, interactive auth) and runShell execute strict argv cleanly", async () => {
    const rig = hcRig({
      server: { name: "dev-server", version: "0.1.21", pid: 5000 },
      machines: [{ name: "alpha-box", state: "connected", host: "alpha-box", target: "root@10.0.0.10", version: "0.1.20" }],
    });
    const hc = rig.terminal;

    // 1. Daemon restart
    const restart = await hc.hostControl!.daemonAction!("restart");
    expect(restart.ok).toBe(true);
    expect(restart.detail).toContain("restarted");
    expect(rig.standins.calls("hc").at(-1)!.argv).toEqual(["server", "restart", "--json"]);

    // 2. Add host (valid + flag-injection rejected before spawning hc)
    const beforeBadCalls = rig.standins.calls("hc").length;
    const badTarget = await hc.hostControl!.addMachine!({ target: "-oProxyCommand=id" });
    expect(badTarget.ok).toBe(false);
    expect(badTarget.error).toContain("Invalid host target");
    expect(rig.standins.calls("hc").length).toBe(beforeBadCalls);

    const added = await hc.hostControl!.addMachine!({ target: "dev@10.0.0.55:2222", name: "lab" });
    expect(added).toEqual({
      ok: true,
      machine: {
        name: "lab",
        state: "connected",
        host: "10.0.0.55",
        target: "dev@10.0.0.55:2222",
        version: "0.1.21",
      },
    });
    expect(rig.standins.calls("hc").at(-1)!.argv).toEqual([
      "machine", "add", "--json", "--install", "--name", "lab", "--", "dev@10.0.0.55:2222",
    ]);

    // 3. Update, rename, remove
    const upd = await hc.hostControl!.updateMachine!("alpha-box");
    expect(upd.ok).toBe(true);
    expect(upd.detail).toContain("v0.1.21");

    const ren = await hc.hostControl!.renameMachine!("lab", "homelab");
    expect(ren).toEqual({ ok: true });
    expect((await hc.hostControl!.machineDetails!()).map((m) => m.name)).toEqual(["alpha-box", "homelab"]);

    const rm = await hc.hostControl!.removeMachine!("homelab");
    expect(rm).toEqual({ ok: true });
    expect((await hc.hostControl!.machineDetails!()).map((m) => m.name)).toEqual(["alpha-box"]);

    // 4. Interactive host auth launches local terminal with devhq.role=host-auth and non-JSON argv
    const loginRef = await hc.hostControl!.launchInteractiveHostCommand!({ kind: "login", targetOrName: "alpha-box" });
    expect(loginRef.machine).toBeNull();
    const loginTerm = await hc.get(loginRef);
    expect(loginTerm?.labels[ROLE_LABEL]).toBe(HOST_AUTH_ROLE);
    expect(loginTerm?.labels.where).toBe("Host Auth / Login alpha-box");
    expect(rig.standins.hc().terminals.find((t) => t.address === loginRef.id)?.argv).toEqual([
      "env", "--", "hc", "machine", "login", "--", "alpha-box",
    ]);

    const addRef = await hc.hostControl!.launchInteractiveHostCommand!({ kind: "add", targetOrName: "root@10.0.0.9", name: "vps" });
    expect(addRef.machine).toBeNull();
    expect(rig.standins.hc().terminals.find((t) => t.address === addRef.id)?.argv).toEqual([
      "env", "--", "hc", "machine", "add", "--name", "vps", "--", "root@10.0.0.9",
    ]);

    // 5. Plain shell launch on home and remote machine (remote omits --cwd to land in remote home)
    const remoteShell = await hc.runShell!({ machine: "alpha-box", labels: { where: "alpha-box / Shell" } });
    expect(remoteShell.machine).toBe("alpha-box");
    expect(rig.standins.calls("hc").at(-1)!.argv).toEqual([
      "run", "--bg", "--json", "--outlive-parent", "--no-notify", "--label", "where=alpha-box / Shell", "--on", "alpha-box",
    ]);
    expect((await hc.get(remoteShell))?.cwd).toBe("/root");

    // 6. Interactive auth detection on addMachine failure
    const authRig = hcRig({
      machineAddFail: {
        kind: "needs_login",
        message: "logging in to ssh://root@10.0.0.9 failed",
        hint: "ssh said why, above",
        stderr: "Permission denied (publickey,password).",
      },
    });
    const authRes = await authRig.terminal.hostControl!.addMachine!({ target: "root@10.0.0.9" });
    expect(authRes.ok).toBe(false);
    expect(authRes.needsInteractiveAuth).toBe(true);
    expect(authRes.error).toContain("Permission denied");
    expect(authRes.hint).toContain("interactive authentication");
  });

  test("events: a status leaving working comes with the turn it ended", async () => {
    const rig = hcRig();
    const ref = await rig.terminal.run({ machine: null, argv: ["claude"], cwd: "/w", labels: { [RUN_LABEL]: "t" } });
    const ac = new AbortController();
    const it = rig.terminal.events!({ labels: { [RUN_LABEL]: "t" } }, ac.signal)[Symbol.asyncIterator]();
    try {
      await nextEvents(it, 1);
      rig.report!(ref, { state: "working", app: "claude-code" });
      rig.report!(ref, { state: "done", app: "claude-code", msg: "Done." });
      const seen = await nextEvents(it, 3, (e) => e.kind === "status" || e.kind === "turn");
      expect(seen.map((e) => (e.kind === "turn" ? ["turn", e.turn] : [e.kind, e.kind === "status" ? e.status : null]))).toEqual([
        ["status", "working"],
        ["status", "done"],
        ["turn", 1],
      ]);
      expect(seen[2]).toEqual({ kind: "turn", ref, seq: expect.any(Number), turn: 1 });
    } finally {
      ac.abort();
    }
  });

  test("events: heartbeats come through with the seq to hold", async () => {
    const t = hcRig({ ...FIXTURE, heartbeatMs: 100 }).terminal;
    const ac = new AbortController();
    const it = t.events!({}, ac.signal)[Symbol.asyncIterator]();
    try {
      const [snapshot, beat] = await nextEvents(it, 2, () => true);
      expect(snapshot.kind).toBe("snapshot");
      expect(beat).toEqual({ kind: "heartbeat", seq: snapshot.seq });
    } finally {
      ac.abort();
    }
  });

  test("events: after a missed snapshot, events it already holds are dropped", async () => {
    const status = (seq: number, state: string) => ({
      jsonrpc: "2.0",
      method: "event",
      params: { type: "status", terminal: "t1", seq, data: { records: {}, reported: true, status: { app: "claude-code", state } } },
    });
    const t = hcRig({
      ...FIXTURE,
      events: [
        status(1001, "working"),
        { jsonrpc: "2.0", method: "missed", params: { seq: 1005, terminals: [{ ...RECORD, address: "t1" }] } },
        // Queued before hc noticed: the snapshot already holds these.
        status(1004, "idle"),
        status(1005, "done"),
        status(1006, "working"),
        { jsonrpc: "2.0", method: "heartbeat", params: { seq: 1006 } },
      ],
      eventsThen: "exit",
    }).terminal;
    const seen: string[] = [];
    for await (const e of t.events!({}, new AbortController().signal)) {
      seen.push(e.kind === "status" ? `status ${e.status}@${e.seq}` : `${e.kind}@${e.seq}`);
    }
    expect(seen).toEqual(["snapshot@1000", "status working@1001", "snapshot@1005", "status working@1006", "heartbeat@1006"]);
  });

  test("events: a subscriber that fell behind gets the facts it missed as a fresh snapshot", async () => {
    const rig = hcRig();
    const t = rig.terminal;
    const labels = { "devhq.ws": "behind" };
    const waiting = await t.run({ machine: null, argv: ["sleep", "30"], cwd: "/w", labels });
    const ending = await t.run({ machine: null, argv: ["sleep", "30"], cwd: "/w", labels });
    const ac = new AbortController();
    const it = t.events!({ labels }, ac.signal)[Symbol.asyncIterator]();
    try {
      const [opened] = await nextEvents(it, 1);
      if (opened.kind !== "snapshot") throw new Error(`opened with ${opened.kind}`);
      const change = (f: (s: HcState) => void) => {
        const state = rig.standins.hc();
        f(state);
        writeState("hc", state, rig.standins.dir);
      };
      // While it lags, an agent blocks and another run ends: hc drops both events for it.
      change(fallBehind);
      rig.report!(waiting, { state: "blocked", kind: "question", app: "claude-code", msg: "answer: Swap or replace? (Swap · Replace)" });
      await t.kill(ending);
      change(catchUp);
      rig.report!(waiting, { state: "working", app: "claude-code" });

      const [missed, after] = await nextEvents(it, 2);
      if (missed.kind !== "snapshot") throw new Error(`fell behind, then got ${missed.kind}`);
      expect(missed.seq).toBeGreaterThan(opened.seq);
      // It replaces what the consumer held: the ended run is no longer in it, and the blocked one says so.
      expect(missed.terminals.map((f) => [f.ref.id, f.status, f.blockedKind])).toEqual([[waiting.id, "blocked", "question"]]);
      expect(after).toMatchObject({ kind: "status", ref: waiting, status: "working" });
      expect(after.seq).toBeGreaterThan(missed.seq);
    } finally {
      ac.abort();
    }
  });

  test("events: a character split across two writes is read whole", async () => {
    const dir = tmpDir();
    const message = "answer: Swap or replace? (Swap · Replace)";
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: "event",
      params: { type: "status", terminal: "t1", seq: 1001, data: { records: {}, reported: true, status: { state: "blocked", kind: "question", msg: message } } },
    });
    const bytes = Buffer.from(`{"channel":null,"seq":1000,"terminals":[]}\n${line}\n`);
    const cut = bytes.indexOf(Buffer.from("·")) + 1; // inside the two bytes of "·"
    writeFileSync(join(dir, "first"), bytes.subarray(0, cut));
    writeFileSync(join(dir, "rest"), bytes.subarray(cut));
    const bin = join(dir, "hc");
    writeFileSync(bin, `#!/bin/sh\ncat "${dir}/first"\nsleep 0.2\ncat "${dir}/rest"\n`);
    chmodSync(bin, 0o755);
    const seen: TerminalEvent[] = [];
    for await (const e of hcTerminal({ bin }).events!({}, new AbortController().signal)) seen.push(e);
    expect(seen.map((e) => e.kind)).toEqual(["snapshot", "status"]);
    expect(seen[1]).toMatchObject({ kind: "status", status: "blocked", blockedKind: "question", message });
  });

  test("events: a stream hc refuses throws its error; a consumer may stop early", async () => {
    const rig = hcRig({ ...FIXTURE, fail: { kind: "unavailable", message: "the core isn't answering" } });
    const refused = rig.terminal.events!({}, new AbortController().signal)[Symbol.asyncIterator]();
    await expect(refused.next()).rejects.toMatchObject({ code: "HC_UNAVAILABLE" });

    const t = hcRig().terminal;
    for await (const e of t.events!({}, new AbortController().signal)) {
      expect(e.kind).toBe("snapshot");
      break;
    }
  });

  describe.skipIf(process.platform !== "linux")("events: aborting ends the stream at once, and everything hc events started", () => {
    /** An `hc events` that prints `lines` in one write, then ignores the polite signals with a child holding its output. */
    function stubborn(lines: unknown[]) {
      const dir = tmpDir();
      const bin = join(dir, "hc");
      const text = lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
      writeFileSync(join(dir, "lines"), text);
      writeFileSync(bin, `#!/bin/sh\ntrap '' TERM HUP INT\necho $$ > "$PIDS/hc"\nsleep 30 & echo $! > "$PIDS/child"\ncat "$PIDS/lines"\nwait\n`);
      chmodSync(bin, 0o755);
      const pid = (name: string) => Number(readFileSync(join(dir, name), "utf8"));
      return {
        terminal: hcTerminal({ bin, env: { ...process.env, PIDS: dir } }),
        gone: () => until(async () => !running(pid("hc")) && !running(pid("child")), 1_000),
        cleanup: () => {
          for (const name of ["hc", "child"]) {
            try {
              process.kill(pid(name), "SIGKILL");
            } catch {
              // Gone.
            }
          }
        },
      };
    }
    const snapshot = { channel: null, seq: 1000, terminals: [] };
    const statusLine = (seq: number) => ({
      jsonrpc: "2.0",
      method: "event",
      params: { type: "status", terminal: "t1", seq, data: { records: {}, reported: true, status: { state: "working" } } },
    });
    const soon = <T>(p: Promise<T>) => Promise.race([p, Bun.sleep(1_000).then(() => "still waiting" as const)]);

    test("nothing hc already sent is yielded after the abort", async () => {
      const hc = stubborn([snapshot, statusLine(1001), statusLine(1002)]);
      try {
        const ac = new AbortController();
        const it = hc.terminal.events!({}, ac.signal)[Symbol.asyncIterator]();
        expect((await it.next()).value).toMatchObject({ kind: "snapshot" });
        ac.abort();
        expect(await soon(it.next())).toEqual({ done: true, value: undefined });
        expect(await hc.gone()).toBe(true);
      } finally {
        hc.cleanup();
      }
    });

    test("a read already waiting ends with the abort, though hc ignores SIGTERM", async () => {
      const hc = stubborn([snapshot]);
      try {
        const ac = new AbortController();
        const it = hc.terminal.events!({}, ac.signal)[Symbol.asyncIterator]();
        expect((await it.next()).value).toMatchObject({ kind: "snapshot" });
        const waiting = it.next();
        await Bun.sleep(100);
        ac.abort();
        expect(await soon(waiting)).toEqual({ done: true, value: undefined });
        expect(await hc.gone()).toBe(true);
      } finally {
        hc.cleanup();
      }
    });

    test("a signal aborted before the stream opens yields nothing", async () => {
      const hc = stubborn([snapshot]);
      try {
        const ac = new AbortController();
        ac.abort();
        expect(await soon(hc.terminal.events!({}, ac.signal)[Symbol.asyncIterator]().next())).toEqual({ done: true, value: undefined });
      } finally {
        hc.cleanup();
      }
    });
  });

  test("a missing hc says so", async () => {
    await expect(hcTerminal({ bin: join(tmpDir(), "no-hc") }).get({ machine: null, id: "t1" })).rejects.toMatchObject({ code: "HC_NOT_INSTALLED" });
  });

  test.skipIf(process.platform !== "linux")("a call that doesn't answer in time fails, ending what it started and letting go of its output", async () => {
    const dir = tmpDir();
    const slow = join(dir, "hc");
    // An hc that hangs with a child of its own, and one that left its group (setsid) still holding its output.
    writeFileSync(
      slow,
      `#!/bin/sh\nsleep 30 & echo $! > "$PIDS/child"\nsetsid sleep 30 & echo $! > "$PIDS/escaped"\necho $$ > "$PIDS/hc"\nwait\n`,
    );
    chmodSync(slow, 0o755);
    const pid = (name: string) => Number(readFileSync(join(dir, name), "utf8"));
    const t = hcTerminal({ bin: slow, timeoutMs: 500, env: { ...process.env, PIDS: dir } });
    // Its output reaches us over pipes (socket pairs, under bun): the ones opened for this call must all close.
    const ends = () => readdirSync("/proc/self/fd").map((fd) => readlinkOr(`/proc/self/fd/${fd}`)).filter((l) => /^(pipe|socket):/.test(l));
    const before = new Set(ends());
    const began = Date.now();
    try {
      await expect(t.get({ machine: null, id: "t1" })).rejects.toMatchObject({ code: "HC_TIMEOUT" });
      expect(Date.now() - began).toBeLessThan(2_000);
      // Its group is gone: hc and its child, not only hc.
      expect(await until(async () => !running(pid("hc")) && !running(pid("child")), 1_000)).toBe(true);
      // The one that left its group still holds its end of them, but ours are closed.
      expect(running(pid("escaped"))).toBe(true);
      expect(await until(async () => ends().every((l) => before.has(l)), 1_000)).toBe(true);
    } finally {
      for (const name of ["hc", "child", "escaped"]) {
        try {
          process.kill(pid(name), "SIGKILL");
        } catch {
          // Gone, or never started.
        }
      }
    }
  });

  test.skipIf(process.platform !== "linux")("a call under way stops when its signal aborts, ending what it started, well inside hc's own timeout", async () => {
    const dir = tmpDir();
    const hung = join(dir, "hc");
    // Every call hangs, ls and get and the events stream alike, with a child of its own.
    writeFileSync(hung, `#!/bin/sh
sleep 30 & echo $! > "$PIDS/child-$1"
echo $$ > "$PIDS/hc-$1"
wait
`);
    chmodSync(hung, 0o755);
    const pid = (name: string) => Number(readFileSync(join(dir, name), "utf8"));
    const t = hcTerminal({ bin: hung, timeoutMs: 30_000, env: { ...process.env, PIDS: dir } });
    const calls: [string, (signal: AbortSignal) => Promise<unknown>][] = [
      ["get", (signal) => t.get({ machine: null, id: "t1" }, signal)],
      ["events", (signal) => t.list({}, signal)],
      ["machine", (signal) => t.machines!(signal)],
    ];
    try {
      for (const [verb, call] of calls) {
        const ac = new AbortController();
        const pending = call(ac.signal);
        expect(await until(async () => existsSync(join(dir, `hc-${verb}`)), 2_000)).toBe(true);
        const aborted = Date.now();
        ac.abort();
        await expect(pending).rejects.toMatchObject({ code: "HC_ABORTED" });
        expect([verb, Date.now() - aborted < 1_000]).toEqual([verb, true]);
        expect(await until(async () => !running(pid(`hc-${verb}`)) && !running(pid(`child-${verb}`)), 1_000)).toBe(true);
      }
      // One already aborted starts nothing.
      const done = new AbortController();
      done.abort();
      await expect(t.get({ machine: null, id: "t2" }, done.signal)).rejects.toMatchObject({ code: "HC_ABORTED" });
    } finally {
      for (const f of readdirSync(dir).filter((f) => /^(hc|child)-/.test(f))) {
        try {
          process.kill(pid(f), "SIGKILL");
        } catch {
          // Gone.
        }
      }
    }
  });
});

describe("hc: setLabel (acme-192, a chat mapped to a project)", () => {
  test("labelArgs names the terminal and one key=value; key= removes it", () => {
    expect(labelArgs({ machine: null, id: "t7" }, "devhq.project", "devhq")).toEqual(["label", "--json", "t7", "devhq.project=devhq"]);
    expect(labelArgs({ machine: "thinkpad", id: "t2" }, "devhq.project", null)).toEqual(["label", "--json", "thinkpad/t2", "devhq.project="]);
  });

  test("hcTerminal.setLabel sets and removes a label on home and remote terminals; a gone one is TERMINAL_GONE; a bad key is refused before hc", async () => {
    const rig = hcRig({
      machines: [{ name: "thinkpad", state: "connected" }],
      terminals: [
        { address: "t1", state: "live", cwd: "/w/home", labels: { where: "Projects / Beacon" } },
        { address: "thinkpad/t2", state: "live", cwd: "/w/remote" },
      ],
    });
    try {
      await rig.terminal.setLabel!({ machine: null, id: "t1" }, "devhq.project", "devhq");
      await rig.terminal.setLabel!({ machine: "thinkpad", id: "t2" }, "devhq.project", "meal-plan");
      expect((await rig.terminal.get({ machine: null, id: "t1" }))!.labels).toMatchObject({ "devhq.project": "devhq", where: "Projects / Beacon" });
      expect((await rig.terminal.get({ machine: "thinkpad", id: "t2" }))!.labels["devhq.project"]).toBe("meal-plan");

      await rig.terminal.setLabel!({ machine: null, id: "t1" }, "devhq.project", null);
      const after = (await rig.terminal.get({ machine: null, id: "t1" }))!.labels;
      expect(after["devhq.project"]).toBeUndefined();
      expect(after.where).toBe("Projects / Beacon");

      await expect(rig.terminal.setLabel!({ machine: null, id: "t999" }, "devhq.project", "x")).rejects.toMatchObject({ code: "TERMINAL_GONE" });
      await expect(rig.terminal.setLabel!({ machine: null, id: "t1" }, "bad key=1", "x")).rejects.toMatchObject({ code: "HC_LABEL_KEY" });
      expect(rig.standins.calls("hc").filter((c) => c.argv[0] === "label").map((c) => c.argv.slice(2))).toEqual([
        ["t1", "devhq.project=devhq"],
        ["thinkpad/t2", "devhq.project=meal-plan"],
        ["t1", "devhq.project="],
        ["t999", "devhq.project=x"],
      ]);
    } finally {
      rig.cleanup?.();
    }
  });
});

describe("hc: answering a blocked prompt (pressKeys, sendForce)", () => {
  test("pressKeys runs hc keys with names a prompt's answer may press; sendForce types past the prompt with --force; send never forces; a gone terminal says gone", async () => {
    const rig = hcRig({
      terminals: [
        { address: "t1", state: "live", cwd: "/w", status: { state: "blocked", kind: "permission", app: "claude-code", msg: "approve plan" } },
        { address: "t2", state: "finished", cwd: "/w" },
      ],
    });
    const t1 = { machine: null, id: "t1" };
    try {
      expect(await rig.terminal.pressKeys!(t1, ["down", "enter"])).toBe("sent");
      expect(await rig.terminal.pressKeys!(t1, ["y", "enter"])).toBe("sent");
      expect(await rig.terminal.sendForce!(t1, "  keep planning: add tests first  ")).toBe("sent");
      // send stays as it was (#48): refused at the prompt.
      expect(await rig.terminal.send(t1, "a queued comment")).toBe("blocked");
      expect(await rig.terminal.pressKeys!({ machine: null, id: "t2" }, ["enter"])).toBe("gone");
      expect(await rig.terminal.sendForce!({ machine: null, id: "t999" }, "x")).toBe("gone");
      // Refused before hc is asked: what no prompt's answer presses, too many keys, empty or long text.
      for (const keys of [["rm -rf ~"], ["alt+x"], ["f5"], [], Array(17).fill("up")]) {
        await expect(rig.terminal.pressKeys!(t1, keys)).rejects.toMatchObject({ code: "USAGE" });
      }
      await expect(rig.terminal.sendForce!(t1, " ")).rejects.toMatchObject({ code: "USAGE" });
      await expect(rig.terminal.sendForce!(t1, "x".repeat(4_001))).rejects.toMatchObject({ code: "USAGE" });
      const hc = rig.standins.calls("hc");
      // The stand-in records each call as it starts, and again with what it did (pressed, sent).
      const asked = (verb: string) => hc.filter((c) => c.argv[0] === verb && c.pressed === undefined && c.sent === undefined);
      expect(asked("keys").map((c) => c.argv)).toEqual([
        ["keys", "--json", "t1", "down", "enter"],
        ["keys", "--json", "t1", "y", "enter"],
        ["keys", "--json", "t2", "enter"],
      ]);
      expect(hc.filter((c) => Array.isArray(c.pressed)).map((c) => c.pressed)).toEqual([["down", "enter"], ["y", "enter"]]);
      const sends = asked("send").map((c) => c.argv);
      expect(sends[0]).toEqual(["send", "--force", "--json", "--", "t1", "keep planning: add tests first"]);
      expect(sends.filter((a) => a.includes("a queued comment"))).toEqual([["send", "--json", "--", "t1", "a queued comment"]]);
      expect(hc.filter((c) => typeof c.sent === "string").map((c) => c.sent)).toEqual(["keep planning: add tests first"]);
    } finally {
      rig.cleanup?.();
    }
  });
});

describe("hc: putFile (pasted images)", () => {
  test("sanitizePutFilename keeps safe basenames, enforces image extensions, and falls back cleanly", () => {
    expect(sanitizePutFilename("Screenshot 2026-12-06 at 10.15.22.PNG", ".png", 123)).toBe(
      "Screenshot-2026-12-06-at-10.15.22.png",
    );
    expect(sanitizePutFilename("../../etc/passwd", ".png", 123)).toBe("passwd.png");
    expect(sanitizePutFilename("C:\\Users\\a\\my photo (1).JPEG", ".png", 123)).toBe("my-photo-1.jpeg");
    expect(sanitizePutFilename("-rf.jpg", ".png", 123)).toBe("rf.jpg");
    expect(sanitizePutFilename(".hidden..name.webp", ".png", 123)).toBe("hidden-name.webp");
    expect(sanitizePutFilename("payload.exe", ".gif", 123)).toBe("payload.gif");
    expect(sanitizePutFilename("", ".webp", 999)).toBe("pasted-999.webp");
    expect(sanitizePutFilename("...", ".png", 999)).toBe("pasted-999.png");
  });

  test("putFileArgs builds strict `--` argv for local and remote terminals", () => {
    expect(putFileArgs({ machine: null, id: "t7" }, "/tmp/devhq-hc-put-x/shot.png")).toEqual([
      "put",
      "--json",
      "--",
      "t7",
      "/tmp/devhq-hc-put-x/shot.png",
    ]);
    expect(putFileArgs({ machine: "alpha-box", id: "t2" }, "/tmp/devhq-hc-put-x/shot.png")).toEqual([
      "put",
      "--json",
      "--",
      "alpha-box/t2",
      "/tmp/devhq-hc-put-x/shot.png",
    ]);
  });

  test("parsePutResult parses hc JSON output and falls back to plain single-line path", () => {
    expect(
      parsePutResult('{"bytes":42,"path":"/home/dev/.local/state/herdr-core/default/files/t7/shot.png"}\n'),
    ).toEqual({
      path: "/home/dev/.local/state/herdr-core/default/files/t7/shot.png",
      bytes: 42,
    });
    expect(parsePutResult("/tmp/plain-landed.png\n")).toEqual({ path: "/tmp/plain-landed.png" });
    expect(() => parsePutResult("   ")).toThrow(DevhqError);
    expect(() => parsePutResult('{"bytes":10}')).toThrow(DevhqError);
  });

  test("hcTerminal.putFile transfers bytes to local & remote terminals and cleans up temp files on success and failure", async () => {
    const rig = hcRig({
      machines: [{ name: "thinkpad", state: "connected" }],
      terminals: [
        { address: "t1", state: "live", cwd: "/w/home" },
        { address: "thinkpad/t2", state: "live", cwd: "/w/remote" },
        { address: "t3", state: "finished", cwd: "/w/done", exit_code: 0, reason: "exited" },
      ],
    });
    try {
      const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const localRes = await rig.terminal.putFile!(
        { machine: null, id: "t1" },
        { filename: "../clip shot.PNG", bytes: pngBytes },
      );
      expect(localRes.path).toBe("/home/devhq/.local/state/herdr-core/default/files/t1/clip-shot.png");
      expect(localRes.bytes).toBe(pngBytes.byteLength);

      const remoteRes = await rig.terminal.putFile!(
        { machine: "thinkpad", id: "t2" },
        { filename: "diagram.webp", bytes: pngBytes },
      );
      expect(remoteRes.path).toBe("/home/thinkpad/.local/state/herdr-core/default/files/t2/diagram.webp");
      expect(remoteRes.bytes).toBe(pngBytes.byteLength);

      // Verify exact argv recorded by stand-in AND that temp local files were removed in finally!
      const putCalls = rig.standins.calls("hc").filter((c) => c.argv[0] === "put");
      expect(putCalls).toHaveLength(2);
      expect(putCalls[0].argv.slice(0, 4)).toEqual(["put", "--json", "--", "t1"]);
      expect(putCalls[1].argv.slice(0, 4)).toEqual(["put", "--json", "--", "thinkpad/t2"]);
      expect(existsSync(putCalls[0].argv[4])).toBe(false);
      expect(existsSync(putCalls[1].argv[4])).toBe(false);

      // Missing & finished terminals throw TERMINAL_GONE and still remove their temp files.
      await expect(
        rig.terminal.putFile!({ machine: null, id: "t999" }, { filename: "x.png", bytes: pngBytes }),
      ).rejects.toMatchObject({ code: "TERMINAL_GONE" });
      await expect(
        rig.terminal.putFile!({ machine: null, id: "t3" }, { filename: "x.png", bytes: pngBytes }),
      ).rejects.toMatchObject({ code: "TERMINAL_GONE" });

      const allPutCalls = rig.standins.calls("hc").filter((c) => c.argv[0] === "put");
      for (const c of allPutCalls) {
        expect(existsSync(c.argv[4])).toBe(false);
      }

      // Pre-aborted signal fails immediately with HC_ABORTED without invoking hc.
      const ac = new AbortController();
      ac.abort();
      const beforeAbortCount = allPutCalls.length;
      await expect(
        rig.terminal.putFile!({ machine: null, id: "t1" }, { filename: "x.png", bytes: pngBytes }, ac.signal),
      ).rejects.toMatchObject({ code: "HC_ABORTED" });
      expect(rig.standins.calls("hc").filter((c) => c.argv[0] === "put").length).toBe(beforeAbortCount);
    } finally {
      rig.cleanup();
    }
  });
});
