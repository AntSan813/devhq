import { describe, expect, test, afterEach } from "bun:test";
import { spawnSync } from "child_process";
import { join } from "path";
import { cleanupTmpDirs } from "./helpers";
import { eventually, makeStandins, type Standins } from "./standins";

/**
 * The stand-ins themselves: what they answer has to match the real tools'
 * shapes, or a suite built on them (S1's Terminal contract suite on hc)
 * tests the wrong thing.
 */

afterEach(() => cleanupTmpDirs());

function call(s: Standins, tool: string, args: string[], input?: string) {
  const r = spawnSync(tool, args, { env: { ...process.env, ...s.env }, encoding: "utf8", input });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, json: () => JSON.parse(r.stdout) };
}

// Keys of the real `hc get` output (inputs/hc-get-sample.json, hc 0.1.21).
const HC_GET_KEYS = [
  "address", "argv", "cols", "created_ms", "cwd", "die_with_parent", "exit_code", "finished_ms", "foreground",
  "identity", "keep", "labels", "name", "notify", "parent", "pid", "reason", "reported", "rm", "rows", "screen",
  "signal", "state", "status", "status_ms", "template", "title", "turn",
];

describe("hc stand-in", () => {
  test("run --bg returns the new terminal, with the real get's fields", () => {
    const s = makeStandins({
      hc: { run: { claude: { status: { state: "idle", app: "claude-code", msg: "" } } } },
    });
    const run = call(s, "hc", ["run", "--bg", "--name", "devbox-claude-1", "--cwd", "/w", "--label", "devhq.run=7", "claude", "go"]);
    expect(run.status).toBe(0);
    const t = run.json();
    expect(Object.keys(t).sort()).toEqual(HC_GET_KEYS);
    expect(t).toMatchObject({
      address: "t1",
      argv: ["claude", "go"],
      cwd: "/w",
      name: "devbox-claude-1",
      labels: { "devhq.run": "7" },
      state: "live",
      status: { state: "idle", app: "claude-code" },
    });
    expect(call(s, "hc", ["get", "devbox-claude-1"]).json()).toEqual(t);
    expect(call(s, "hc", ["run", "--bg", "--name", "devbox-claude-1", "claude"]).status).not.toBe(0);
  });

  test("--on names a machine, and the address carries it", () => {
    const s = makeStandins({ hc: { machines: [{ name: "thinkpad", state: "connected" }] } });
    expect(call(s, "hc", ["run", "--bg", "--on", "thinkpad", "bash"]).json().address).toBe("thinkpad/t1");
    const unknown = call(s, "hc", ["run", "--bg", "--on", "nowhere", "bash"]);
    expect(unknown.status).not.toBe(0);
    expect(JSON.parse(unknown.stderr).error.kind).toBe("machine_unknown");
  });

  test("ls summarises live terminals as the real ls does, filtered by label", () => {
    const s = makeStandins({
      hc: { machines: [{ name: "wsl", state: "connected" }], run: { claude: { status: { state: "working", app: "claude-code" } } } },
    });
    call(s, "hc", ["run", "--bg", "--label", "devhq.ws=a", "--label", "where=Projects / devhq", "claude"]);
    call(s, "hc", ["run", "--bg", "--label", "devhq.ws=b", "bash"]);
    call(s, "hc", ["kill", "t2"]);
    const ls = call(s, "hc", ["ls"]).json();
    expect(ls).toEqual({
      hidden_finished: 1,
      machines: [{ name: "wsl", state: "connected" }],
      terminals: [{ address: "t1", agent: "claude-code", cwd: process.cwd(), state: "live", status: "working", turn: 0, where: "Projects / devhq" }],
    });
    expect(call(s, "hc", ["ls", "--all", "--label", "devhq.ws=b"]).json().terminals.map((t: { address: string }) => t.address)).toEqual(["t2"]);
  });

  test("send refuses a blocked or finished terminal; --force and --if as hc does", () => {
    const s = makeStandins();
    call(s, "hc", ["run", "--bg", "claude"]);
    s.setHcStatus("t1", { state: "blocked", kind: "permission", app: "claude-code", msg: "approve Bash: touch probe-file.txt" });
    const blocked = call(s, "hc", ["send", "t1", "hello"]);
    expect(blocked.status).toBe(9);
    expect(JSON.parse(blocked.stderr).error.kind).toBe("blocked");
    expect(call(s, "hc", ["send", "--force", "t1", "hello"]).json()).toEqual({ started: true, status: "blocked", turn: 0 });
    expect(call(s, "hc", ["send", "--if", "idle", "t1", "x"]).status).toBe(10);
    expect(call(s, "hc", ["read", "t1"]).stdout).toBe("hello\n");
    expect(s.calls("hc").find((c) => c.sent)?.sent).toBe("hello");

    call(s, "hc", ["kill", "t1"]);
    expect(call(s, "hc", ["send", "t1", "again"]).status).toBe(11);
  });

  test("kill reads as hc reports a killed terminal; a turn ends when working stops", () => {
    const s = makeStandins();
    call(s, "hc", ["run", "--bg", "claude"]);
    s.setHcStatus("t1", { state: "working", app: "claude-code" });
    s.setHcStatus("t1", { state: "done", app: "claude-code", msg: "Finished." });
    expect(call(s, "hc", ["get", "t1"]).json().turn).toBe(1);
    expect(call(s, "hc", ["kill", "t1"]).json()).toMatchObject({ state: "finished", reason: "killed", exit_code: 129, status: null });
    const missing = call(s, "hc", ["get", "t9"]);
    expect(missing.status).toBe(3);
    expect(JSON.parse(missing.stderr).error.kind).toBe("not_found");
  });

  test("events opens with a snapshot of the matching live terminals, then any scripted lines", () => {
    const extra = { jsonrpc: "2.0", method: "event", params: { type: "title", terminal: "t2", seq: 999, data: { title: "x" } } };
    const s = makeStandins({ hc: { events: [extra], eventsThen: "exit" } });
    call(s, "hc", ["run", "--bg", "--label", "devhq.run=1", "claude"]);
    call(s, "hc", ["run", "--bg", "--label", "devhq.run=2", "claude"]);
    call(s, "hc", ["run", "--bg", "--label", "devhq.run=1", "bash"]);
    call(s, "hc", ["kill", "t3"]);
    const lines = (r: { stdout: string }) => r.stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const all = lines(call(s, "hc", ["events", "--json"]));
    expect(all[0]).toMatchObject({ channel: null, seq: s.hc().seq });
    expect(all[0].terminals.map((t: { address: string }) => t.address)).toEqual(["t1", "t2"]);
    expect(Object.keys(all[0].terminals[0]).sort()).toEqual(HC_GET_KEYS);
    expect(all[1]).toEqual(extra);
    const one = lines(call(s, "hc", ["events", "--json", "--label", "devhq.run=1"]));
    expect(one.map((l) => l.terminals?.map((t: { address: string }) => t.address) ?? l)).toEqual([["t1"]]);
    expect(lines(call(s, "hc", ["events", "--json", "--terminal", "t2"]))).toHaveLength(2);
  });

  test("events follows each change as the real stream reports it, with a rising seq and heartbeats", async () => {
    const s = makeStandins({ hc: { heartbeatMs: 150, run: { bash: { exitCode: 3 } } } });
    call(s, "hc", ["run", "--bg", "--label", "devhq.run=0", "claude"]);
    const stream = Bun.spawn(["hc", "events", "--json", "--label", "devhq.run=1"], {
      env: { ...process.env, ...s.env },
      stdout: "pipe",
    });
    const got: Record<string, any>[] = [];
    const reader = (async () => {
      let buffer = "";
      for await (const chunk of stream.stdout.pipeThrough(new TextDecoderStream())) {
        buffer += chunk;
        for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
          got.push(JSON.parse(buffer.slice(0, nl)));
          buffer = buffer.slice(nl + 1);
        }
      }
    })();
    try {
      expect(await eventually(() => got.length > 0)).toBe(true);
      call(s, "hc", ["run", "--bg", "--label", "devhq.run=1", "claude"]);
      s.setHcStatus("t2", { state: "working", app: "claude-code", msg: "Creating empty evprobe.txt file" });
      s.setHcStatus("t2", { state: "blocked", kind: "permission", app: "claude-code", msg: "approve Bash: touch evprobe.txt" });
      s.setHcStatus("t2", { state: "blocked", kind: "question", app: "claude-code", msg: "answer: Swap or replace? (Swap · Replace)" });
      s.setHcStatus("t2", { state: "blocked", app: "claude-code" });
      s.setHcStatus("t1", { state: "working", app: "claude-code" });
      call(s, "hc", ["kill", "t2"]);
      call(s, "hc", ["run", "--bg", "--label", "devhq.run=1", "bash", "-c", "exit 3"]);
      expect(await eventually(() => got.filter((l) => l.params?.type === "finished").length === 2)).toBe(true);
      expect(await eventually(() => got.some((l) => l.method === "heartbeat"))).toBe(true);
    } finally {
      stream.kill();
      await reader;
    }

    expect(got[0]).toEqual({ channel: null, seq: 1001, terminals: [] });
    const events = got.filter((l) => l.method === "event").map((l) => l.params);
    expect(events.map((e) => `${e.terminal} ${e.type}`)).toEqual([
      // Leaving "working" for "blocked" ends a turn, as hc counts them.
      "t2 created", "t2 status", "t2 status", "t2 turn", "t2 status", "t2 status", "t2 finished", "t3 created", "t3 finished",
    ]);
    const seqs = events.map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(seqs[0]).toBeGreaterThan(1001);
    expect(events[2].data).toEqual({
      records: {},
      reported: true,
      status: { state: "blocked", kind: "permission", app: "claude-code", msg: "approve Bash: touch evprobe.txt" },
    });
    expect(events[3].data).toEqual({ state: "live", turn: 1 });
    expect(events[5].data.status).toEqual({ state: "blocked", app: "claude-code" });
    expect(events[6].data).toMatchObject({ exit_code: 129, reason: "killed", signal: null });
    expect(events[8].data).toMatchObject({ exit_code: 3, reason: "exited", signal: null });
    const beat = got.find((l) => l.method === "heartbeat");
    expect(beat).toEqual({ jsonrpc: "2.0", method: "heartbeat", params: { seq: expect.any(Number) } });
  });

  test("every verb takes --json; read --json says when only the screen came back", () => {
    const s = makeStandins({ hc: { run: { claude: { screen: "hello\n" } } } });
    call(s, "hc", ["run", "--bg", "--json", "--outlive-parent", "--no-notify", "--", "claude"]);
    expect(call(s, "hc", ["get", "--json", "t1"]).json().address).toBe("t1");
    expect(call(s, "hc", ["read", "--json", "--lines", "50", "t1"]).json()).toEqual({ complete: true, how: "history", text: "hello\n", why: null });
    s.setHcStatus("t1", { state: "working", app: "claude-code" });
    expect(call(s, "hc", ["read", "--json", "--lines", "50", "t1"]).json()).toEqual({ complete: false, how: "screen", text: "hello\n", why: "working" });
    expect(call(s, "hc", ["interrupt", "--json", "t1"]).json()).toEqual({ key: "esc", outcome: "stopped" });
    expect(call(s, "hc", ["kill", "--json", "t1"]).json().state).toBe("finished");
    expect(call(s, "hc", ["kill", "--json", "t1"]).status).toBe(0);
  });

  test("a scripted exitCode ends the program just after run returns it live", () => {
    const s = makeStandins({ hc: { run: { bash: { exitCode: 3 } } } });
    expect(call(s, "hc", ["run", "--bg", "bash", "-c", "exit 3"]).json().state).toBe("live");
    expect(call(s, "hc", ["get", "t1"]).json()).toMatchObject({ state: "finished", reason: "exited", exit_code: 3, status: null });
  });

  test("an unknown machine exits 4; fail makes every call fail as hc reports it", () => {
    const s = makeStandins();
    const unknown = call(s, "hc", ["get", "nowhere/t1"]);
    expect(unknown.status).toBe(4);
    expect(JSON.parse(unknown.stderr).error.kind).toBe("machine_unknown");
    s.script("hc", { fail: { kind: "unavailable", message: "core unreachable" } });
    for (const args of [["ls", "--json"], ["get", "t1"], ["machine", "ls", "--json"]]) {
      const r = call(s, "hc", args);
      expect(r.status).toBe(1);
      expect(JSON.parse(r.stderr).error).toEqual({ kind: "unavailable", message: "core unreachable", hint: null });
    }
  });
});

describe("gh stand-in", () => {
  test("answers the first scripted prefix, from a file too; anything else fails like an unauthed gh", () => {
    const s = makeStandins({
      gh: {
        answers: [
          { args: ["pr", "list"], stdout: "[]" },
          { args: ["pr", "view"], stdoutFile: join(import.meta.dir, "gh-pr-view-reviews.json") },
        ],
      },
    });
    expect(call(s, "gh", ["pr", "list", "--json", "number"]).stdout).toBe("[]");
    expect(call(s, "gh", ["pr", "view", "15152", "--json", "reviews"]).json().reviews.length).toBeGreaterThan(0);
    const other = call(s, "gh", ["repo", "delete"]);
    expect(other.status).toBe(4);
    expect(s.calls("gh").map((c) => c.argv.slice(0, 2))).toEqual([["pr", "list"], ["pr", "view"], ["repo", "delete"]]);
  });
});

describe("every stand-in", () => {
  test("records HOME and DEVHQ_* but nothing else from the environment", () => {
    const s = makeStandins();
    const r = spawnSync("codex", ["--full-auto", "x"], {
      env: { ...process.env, ...s.env, DEVHQ_HOME: "/h", SOME_TOKEN: "secret" },
      encoding: "utf8",
    });
    expect(r.status).toBe(0);
    const [c] = s.calls("codex");
    expect(c.argv).toEqual(["--full-auto", "x"]);
    expect(Object.keys(c.env).every((k) => k === "HOME" || k.startsWith("DEVHQ_"))).toBe(true);
    expect(c.env).toMatchObject({ DEVHQ_HOME: "/h", DEVHQ_STANDIN_DIR: s.dir });
    expect(JSON.stringify(c)).not.toContain("secret");
  });
});
