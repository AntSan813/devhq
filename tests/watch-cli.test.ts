import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "fs";
import { dirname, join, relative, resolve } from "path";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { setupE2E, stripAnsi, type E2E } from "./e2e-helpers";
import { resetDbPath, setDbPath } from "../src/core/db";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { createTicket } from "../src/core/tickets";
import { createRun, getRun } from "../src/core/ledger/runs";
import { appendEvent, eventsOfTicket } from "../src/core/ledger/events";
import { hcAddress, hcTerminal } from "../src/core/agents/terminal-hc";
import { RUN_LABEL } from "../src/core/agents/terminal";
import { DISABLE_LINE, ENABLE_LINE, RESTART_LINE, renderUnit } from "../src/daemon/unit";
import { readCursors } from "../src/daemon/supervisor";
import { eventually, makeStandins, type Standins } from "./standins";
import type { HcStatus } from "./standins/hc";

const children: ReturnType<typeof Bun.spawn>[] = [];

afterEach(async () => {
  for (const c of children.splice(0)) {
    c.kill("SIGKILL");
    await c.exited;
  }
  resetDbPath();
  resetUserConfigPath();
  cleanupTmpDirs();
});

const ROOT = resolve(import.meta.dir, "..");
const ENTRY = join(ROOT, "src", "index.ts");
const BLOCKED: HcStatus = { state: "blocked", kind: "permission", app: "claude-code", msg: "approve Bash: touch probe.txt" };

/** stdout as the one JSON line --json promises. */
function jsonLine(r: { stdout: string }): Record<string, any> {
  const lines = r.stdout.split("\n").filter((l) => l !== "");
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]);
}

/** Run `fn` against the e2e home's database in this process, then let the CLI have it. */
function inLedger<T>(e: E2E, fn: () => T): T {
  setDbPath(join(e.home, ".devhq", "devhq.db"));
  setUserConfigPath(join(e.home, ".devhq", "config.yaml"));
  try {
    return fn();
  } finally {
    resetDbPath();
    resetUserConfigPath();
  }
}

/** A tracked run in the e2e home's ledger, its terminal on `standins`' hc. */
async function trackedRun(e: E2E, standins: Standins) {
  const ref = await hcTerminal({ env: { ...process.env, ...standins.env } }).run({
    machine: null, argv: ["claude"], cwd: e.home, labels: { [RUN_LABEL]: "launch-1" },
  });
  const { run, ticket } = inLedger(e, () => {
    const ticket = createTicket({ project: "app", title: "Watched" });
    const run = createRun({
      ticket_id: ticket.id, project: "app", folder: e.home, harness: "claude", terminal_backend: "hc",
      terminal_id: ref.id, launch_id: "launch-1", trust: "ask", started_by: "you",
    });
    return { run, ticket };
  });
  return { run, ticket, address: hcAddress(ref) };
}

/** A PATH whose `systemctl` only leaves a mark, so a test can prove nothing ran it. */
function systemctlTrap(): { env: Record<string, string>; ran: () => boolean } {
  const bin = tmpDir();
  const mark = join(bin, "systemctl-ran");
  writeFileSync(join(bin, "systemctl"), `#!/bin/sh\necho "$@" >> ${mark}\n`);
  chmodSync(join(bin, "systemctl"), 0o755);
  return { env: { PATH: `${bin}:${process.env.PATH}` }, ran: () => existsSync(mark) };
}

describe("devhq watch --once", () => {
  test("a config.yaml that still has rules: and schedules: is read without error, and nothing comes of them", () => {
    const e = setupE2E();
    mkdirSync(join(e.home, ".devhq"), { recursive: true });
    writeFileSync(
      join(e.home, ".devhq", "config.yaml"),
      "rules:\n  merged-cleanup:\n    enabled: true\n  on-ready:\n    on: workspace.ready\n    do:\n      - verb: workspace.cleanup\n        args: { workspace: \"{{event.workspace}}\" }\nschedules:\n  sweep:\n    every: every 1m\n    do:\n      - verb: workspace.cleanup\n        args: { stale: true }\n",
    );
    expect(jsonLine(e.run(["watch", "--once", "--json"]))).toEqual({ ok: true, wrote: [], unchecked: [] });
    inLedger(e, () => appendEvent({ kind: "workspace.ready", actor: "daemon", project: "app", workspace_uid: "u1", data: {} }));
    expect(jsonLine(e.run(["watch", "--once", "--json"]))).toEqual({ ok: true, wrote: [], unchecked: [] });
  });

  test("nothing tracked: nothing to record, one JSON line, exit 0", () => {
    const e = setupE2E();
    const r = e.run(["watch", "--once", "--json"]);
    expect(r.status).toBe(0);
    expect(jsonLine(r)).toEqual({ ok: true, wrote: [], unchecked: [] });
    expect(stripAnsi(e.run(["watch", "--once"]).stdout)).toContain("Nothing new to record.");
  });

  test("prints what it wrote, once: a second pass finds nothing new", async () => {
    const e = setupE2E();
    const standins = makeStandins();
    const { run, ticket, address } = await trackedRun(e, standins);
    standins.setHcStatus(address, BLOCKED);

    const first = e.run(["watch", "--once"], { env: standins.env });
    expect(first.status).toBe(0);
    expect(stripAnsi(first.stdout)).toMatch(new RegExp(`run\\.blocked +run #${run.id} on ${ticket.slug}  permission: approve Bash: touch probe\\.txt`));
    const again = e.run(["watch", "--once", "--json"], { env: standins.env });
    expect(jsonLine(again)).toEqual({ ok: true, wrote: [], unchecked: [] });

    standins.endHcTerminal(address, { reason: "killed", exitCode: 129 });
    const ended = jsonLine(e.run(["watch", "--once", "--json"], { env: standins.env }));
    expect(ended.wrote).toEqual([
      expect.objectContaining({ kind: "run.ended", actor: "daemon", run_id: run.id, data: { reason: "stopped", exitCode: 129, exitReason: "killed", exitSignal: null } }),
    ]);
    expect(inLedger(e, () => getRun(run.id))?.end_reason).toBe("stopped");
    // It never followed the stream: each pass read the snapshot hc events opens with and let go (one
    // that followed it would not have returned), and asked get only for the run gone from it.
    expect(standins.calls("hc").map((c) => c.argv[0])).toEqual(["run", "events", "events", "events", "get"]);
  });

  test("hc not answering: the run is unchecked, nothing written, and it exits non-zero with its one line", async () => {
    const e = setupE2E();
    const standins = makeStandins();
    const { run } = await trackedRun(e, standins);
    standins.script("hc", { fail: { kind: "unavailable", message: "the core isn't answering" } });
    const r = e.run(["watch", "--once", "--json"], { env: standins.env });
    expect(r.status).toBe(1);
    const line = jsonLine(r);
    expect(line).toMatchObject({ ok: false, wrote: [], unchecked: [{ run: run.id }] });
    expect(line.unchecked[0].why).toContain("the core isn't answering");
    expect(stripAnsi(r.stderr)).toContain("1 live run couldn't be checked.");
    expect(inLedger(e, () => getRun(run.id))?.ended_at).toBeNull();
    const text = e.run(["watch", "--once"], { env: standins.env });
    expect(text.status).toBe(1);
    expect(stripAnsi(text.stdout + text.stderr)).toContain(`Couldn't check run #${run.id}`);
  });

  test("two watchers at once write each event once", async () => {
    const e = setupE2E();
    const standins = makeStandins();
    const { ticket, address } = await trackedRun(e, standins);
    standins.setHcStatus(address, BLOCKED);
    const spawn = () =>
      Bun.spawn(["bun", "run", ENTRY, "watch", "--once", "--json"], {
        env: { ...process.env, ...standins.env, HOME: e.home, DEVHQ_HOME: e.home },
        stdout: "pipe",
        stderr: "pipe",
      });
    const both = [spawn(), spawn(), spawn()];
    children.push(...both);
    const outs = await Promise.all(both.map(async (p) => ({ code: await p.exited, out: await new Response(p.stdout).text() })));
    expect(outs.map((o) => o.code)).toEqual([0, 0, 0]);
    expect(outs.flatMap((o) => JSON.parse(o.out).wrote).map((w: { kind: string }) => w.kind)).toEqual(["run.blocked"]);
    expect(inLedger(e, () => eventsOfTicket(ticket.id)).map((ev) => ev.kind)).toEqual(["run.blocked"]);
  });

  test("usage: unknown flags and arguments are refused", () => {
    const e = setupE2E();
    expect(stripAnsi(e.run(["watch", "--forever"]).stderr)).toContain("Unknown flag: --forever");
    expect(stripAnsi(e.run(["watch", "now"]).stderr)).toContain("Unexpected argument: now");
    expect(stripAnsi(e.run(["watch", "--help"]).stdout)).toContain("Usage: devhq watch [--once] [--json]");
  });
});

describe("devhq watch, in the foreground", () => {
  test("follows hc and prints each event as it writes it, until SIGTERM, then exits 0", async () => {
    const e = setupE2E();
    const standins = makeStandins();
    const { run, address } = await trackedRun(e, standins);
    const watcher = Bun.spawn(["bun", "run", ENTRY, "watch", "--json"], {
      env: { ...process.env, ...standins.env, HOME: e.home, DEVHQ_HOME: e.home },
      stdout: "pipe",
      stderr: "pipe",
    });
    children.push(watcher);
    let out = "";
    let err = "";
    const drain = async (stream: ReadableStream<Uint8Array>, into: (s: string) => void) => {
      const decoder = new TextDecoder();
      for await (const chunk of stream) into(decoder.decode(chunk, { stream: true }));
    };
    const reading = Promise.all([drain(watcher.stdout, (s) => (out += s)), drain(watcher.stderr, (s) => (err += s))]);
    expect(await eventually(() => err.includes("Following Herdr's events stream"), 15_000)).toBe(true);

    standins.setHcStatus(address, BLOCKED);
    expect(await eventually(() => out.includes("run.blocked"), 15_000)).toBe(true);
    const [line] = out.split("\n").filter((l) => l !== "");
    expect(JSON.parse(line)).toMatchObject({ kind: "run.blocked", actor: "daemon", run_id: run.id, data: { blockedKind: "permission" } });
    expect(existsSync(join(e.home, ".devhq", "cursors.json"))).toBe(true);

    watcher.kill("SIGTERM");
    expect(await watcher.exited).toBe(0);
    await reading;
    expect(stripAnsi(err)).toContain("Stopped watching.");
  }, 30_000);
});

describe("one watcher per data folder", () => {
  test("a second devhq watch exits 1 naming the first's pid; --once waits briefly, then skips; a killed watcher leaves no lock", async () => {
    const e = setupE2E();
    const standins = makeStandins();
    const first = Bun.spawn(["bun", "run", ENTRY, "watch"], {
      env: { ...process.env, ...standins.env, HOME: e.home, DEVHQ_HOME: e.home },
      stdout: "pipe",
      stderr: "pipe",
    });
    children.push(first);
    let out = "";
    void (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of first.stdout) out += decoder.decode(chunk, { stream: true });
    })();
    expect(await eventually(() => out.includes("Following Herdr's events stream"), 15_000)).toBe(true);

    const second = e.run(["watch"], { env: standins.env });
    expect(second.status).toBe(1);
    expect(stripAnsi(second.stdout + second.stderr)).toContain(`Another watcher is running (pid ${first.pid})`);

    const once = e.run(["watch", "--once", "--json"], { env: standins.env });
    expect(once.status).toBe(0);
    expect(jsonLine(once)).toEqual({ ok: true, wrote: [], unchecked: [], skipped: `another watcher is running (pid ${first.pid})` });
    expect(stripAnsi(e.run(["watch", "--once"], { env: standins.env }).stdout)).toContain(`Another watcher is running (pid ${first.pid})`);

    first.kill("SIGKILL");
    await first.exited;
    expect(jsonLine(e.run(["watch", "--once", "--json"], { env: standins.env }))).toEqual({ ok: true, wrote: [], unchecked: [] });
  }, 60_000);
});

describe("nothing he types needs the watcher", () => {
  test("no command but watch, serve and the unit's own reaches into src/daemon", () => {
    const src = join(ROOT, "src");
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? files(join(dir, n)) : n.endsWith(".ts") ? [join(dir, n)] : []));
    // serve runs the supervisor; web/service.ts reads its cursor and unit file, as watch status does, and runs nothing.
    const allowed = new Set(["commands/watch.ts", "commands/watch-unit.ts", "commands/serve.ts", "web/service.ts"]);
    const reaching = files(src)
      .map((f) => relative(src, f))
      .filter((f) => !f.startsWith("daemon/") && !allowed.has(f))
      .filter((f) => /from ["'][./]*daemon\//.test(readFileSync(join(src, f), "utf8")));
    expect(reaching).toEqual([]);
  });

  test("every v2 command works with no watcher running, and none starts one or follows hc", () => {
    const e = setupE2E();
    const standins = makeStandins();
    const trap = systemctlTrap();
    const env = { ...standins.env, PATH: `${trap.env.PATH.split(":")[0]}:${standins.env.PATH}` };
    const ok = (args: string[]) => {
      const r = e.run(args, { env });
      if (r.status !== 0) throw new Error(`devhq ${args.join(" ")} exited ${r.status}: ${r.stdout}${r.stderr}`);
      return r;
    };
    const slug = inLedger(e, () => createTicket({ project: "app", title: "Something" }).slug);
    for (const args of [
      ["ticket", "edit", slug, "--field", "title", "--value", "Sea chart", "--json"],
      ["view", "save", "Sea chart", "--query", "kind=board&group=status", "--json"],
      ["view", "move", "Sea chart", "1", "--json"],
      ["view", "rm", "Sea chart", "--json"],
      ["db", "backup", "--json"],
      ["db", "rehearse", "--json"],
      ["pair", "--list"],
      ["watch", "install", "--json"],
      ["watch", "status", "--json"],
      ["watch", "uninstall", "--json"],
      ["watch", "--once", "--json"],
    ]) {
      ok(args);
    }
    // doctor may fail a check about this temp machine; it still runs to its verdict without a watcher.
    const doctor = e.run(["doctor", "--json"], { env: { ...env, SHELL: "/bin/sh" } });
    expect(JSON.parse(doctor.stdout).checks.length).toBeGreaterThan(0);

    // No watcher ever followed hc's stream under this home, and systemctl was never run.
    expect(readCursors(join(e.home, ".devhq", "cursors.json"))).toEqual({});
    expect(standins.calls("hc").filter((c) => c.argv[0] === "events")).toEqual([]);
    expect(trap.ran()).toBe(false);
  }, 60_000);
});

describe("devhq watch install, status, uninstall", () => {
  test("install writes the user unit under HOME and prints the systemctl line; status and uninstall read and remove it", () => {
    const e = setupE2E();
    const trap = systemctlTrap();
    const unit = join(e.home, ".config", "systemd", "user", "devhq.service");

    const installed = e.run(["watch", "install", "--json"], { env: trap.env });
    expect(installed.status).toBe(0);
    expect(jsonLine(installed)).toMatchObject({ ok: true, path: unit, change: "written", hcFound: true, run: ENABLE_LINE });
    const text = readFileSync(unit, "utf8");
    expect(text).toContain(`ExecStart="${join(ROOT, "bin", "devhq")}" serve\n`);
    expect(text).toContain("Restart=on-failure\n");
    expect(text).toContain(`Environment="DEVHQ_HOME=${e.home}"\n`);
    expect(text).toContain("WantedBy=default.target\n");
    expect(text).not.toContain("{{");
    // bun's folder and the folder hc was found in (the stand-in's, here), then the system's.
    const path = text.match(/Environment="PATH=([^"]*)"/)![1].split(":");
    expect(path).toEqual(expect.arrayContaining([dirname(process.execPath), join(ROOT, "tests", "standins", "bin"), "/usr/bin", "/bin"]));

    const human = stripAnsi(e.run(["watch", "install"], { env: trap.env }).stdout);
    expect(human).toContain(`Already current: ${unit}`);
    expect(human).toContain(ENABLE_LINE);

    expect(jsonLine(e.run(["watch", "status", "--json"]))).toEqual({
      ok: true,
      unit: { path: unit, installed: true, current: true, enabled: false },
      cursor: null,
    });
    writeFileSync(unit, text.replace("RestartSec=10", "RestartSec=1"));
    expect(stripAnsi(e.run(["watch", "status"]).stdout)).toContain("It differs from what devhq watch install writes now");
    expect(jsonLine(e.run(["watch", "install", "--json"])).change).toBe("updated");

    // Enabled, it isn't removed: systemctl couldn't disable it after.
    const wants = join(dirname(unit), "default.target.wants");
    mkdirSync(wants, { recursive: true });
    symlinkSync(unit, join(wants, "devhq.service"));
    expect(jsonLine(e.run(["watch", "status", "--json"])).unit.enabled).toBe(true);
    // Updating an enabled unit: systemd is running the old file, so the line is a restart.
    writeFileSync(unit, text.replace("RestartSec=10", "RestartSec=1"));
    expect(jsonLine(e.run(["watch", "install", "--json"]))).toMatchObject({ change: "updated", run: RESTART_LINE });
    const refused = e.run(["watch", "uninstall"], { env: trap.env });
    expect(refused.status).not.toBe(0);
    expect(stripAnsi(refused.stdout + refused.stderr)).toContain(DISABLE_LINE);
    expect(existsSync(unit)).toBe(true);
    rmSync(join(wants, "devhq.service"));

    expect(jsonLine(e.run(["watch", "uninstall", "--json"]))).toEqual({ ok: true, path: unit, removed: true });
    expect(existsSync(unit)).toBe(false);
    expect(stripAnsi(e.run(["watch", "uninstall"]).stdout)).toContain("nothing to remove");
    expect(trap.ran()).toBe(false);
  });

  test("svc is workspace services only: the unit's subcommands aren't there", () => {
    const e = setupE2E();
    for (const sub of ["install", "uninstall", "status"]) {
      const r = e.run(["svc", sub]);
      expect(r.status).not.toBe(0);
      expect(stripAnsi(r.stdout + r.stderr)).toContain(`Unknown subcommand: ${sub}`);
    }
    expect(existsSync(join(e.home, ".config", "systemd"))).toBe(false);
    // No such subcommand listed (svc's help may name a service's own install step).
    expect(stripAnsi(e.run(["service", "--help"]).stdout)).not.toMatch(/^\s+(install|uninstall|status)\b/m);
    expect(stripAnsi(e.run(["--help"]).stdout)).toContain("watch install");
  });

  test("status says when a watcher under this home last heard from hc", () => {
    const e = setupE2E();
    mkdirSync(join(e.home, ".devhq"), { recursive: true });
    writeFileSync(join(e.home, ".devhq", "cursors.json"), JSON.stringify({ home: { seq: 1234, at: Date.now() - 5_000 } }));
    expect(jsonLine(e.run(["watch", "status", "--json"])).cursor).toEqual({ seq: 1234, at: expect.any(Number) });
    expect(stripAnsi(e.run(["watch", "status"]).stdout)).toContain("A watcher last heard from Herdr just now (seq 1234).");
  });

  test("the unit refuses a value systemd would read as something else", () => {
    const values = { devhq: "/opt/devhq/bin/devhq", path: "/usr/bin:/bin", home: "/home/dev" };
    expect(renderUnit('ExecStart="{{devhq}}" watch', values)).toBe('ExecStart="/opt/devhq/bin/devhq" watch');
    expect(renderUnit("ExecStart={{devhq}}", { ...values, devhq: "/My Apps/devhq" })).toBe("ExecStart=/My Apps/devhq");
    for (const bad of ['/a"b', "/a\\b", "/a$HOME", "/a%h", "/a\nb"]) {
      expect(() => renderUnit("{{home}}", { ...values, home: bad })).toThrow("Can't write home");
    }
    expect(() => renderUnit("{{nope}}", values)).toThrow("doesn't fill");
  });
});
