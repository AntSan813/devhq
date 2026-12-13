/**
 * `devhq serve`: the pages and the supervisor in one process (S1 brief,
 * item 5), against the hc stand-in. Live pages follow hc while the
 * transcript cache refreshes beside them, which in bun 1.3.9 could stop the
 * events stream dead (transcripts-lines.test.ts holds the reader to that).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { RUN_LABEL } from "../src/core/agents/terminal";
import { hcAddress, hcTerminal } from "../src/core/agents/terminal-hc";
import { resetDbPath, setDbPath } from "../src/core/db";
import { createRun } from "../src/core/ledger/runs";
import { createTicket } from "../src/core/tickets";
import { takeWatcherLock } from "../src/daemon/lock";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { setupE2E, stripAnsi } from "./e2e-helpers";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { eventually, makeStandins } from "./standins";

const ENTRY = resolve(import.meta.dir, "..", "src", "index.ts");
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

describe("devhq serve", () => {
  test("serves the Deck and follows hc in one process: a change reaches the page's stream and the ledger, and SIGTERM stops both", async () => {
    const e = setupE2E();
    const standins = makeStandins();
    const ref = await hcTerminal({ env: { ...process.env, ...standins.env } }).run({ machine: null, argv: ["claude"], cwd: e.home, labels: { [RUN_LABEL]: "launch-1" } });
    setDbPath(join(e.home, ".devhq", "devhq.db"));
    setUserConfigPath(join(e.home, ".devhq", "config.yaml"));
    const ticket = createTicket({ project: "app", title: "Watched" });
    createRun({ ticket_id: ticket.id, project: "app", folder: e.home, harness: "claude", terminal_backend: "hc", terminal_id: ref.id, launch_id: "launch-1", trust: "ask", started_by: "you" });
    resetDbPath();
    resetUserConfigPath();
    // A transcript, so the background refresh reads a file while the stream is open.
    const projects = join(e.home, ".claude", "projects", "-x");
    mkdirSync(projects, { recursive: true });
    writeFileSync(join(projects, "s.jsonl"), JSON.stringify({ type: "user", sessionId: "s", cwd: "/x", timestamp: new Date().toISOString(), message: { role: "user", content: "hi" } }) + "\n");
    // systemctl only leaves a mark: serve must never run it.
    const trap = tmpDir();
    writeFileSync(join(trap, "systemctl"), `#!/bin/sh\ntouch ${join(trap, "ran")}\n`);
    chmodSync(join(trap, "systemctl"), 0o755);

    const port = 20000 + Math.floor(Math.random() * 9000);
    const server = Bun.spawn(["bun", "run", ENTRY, "serve", "--port", String(port)], {
      env: { ...process.env, ...standins.env, PATH: `${trap}:${standins.env.PATH}`, HOME: e.home, DEVHQ_HOME: e.home },
      stdout: "pipe",
      stderr: "pipe",
    });
    children.push(server);
    let out = "";
    const drain = async (stream: ReadableStream<Uint8Array>) => {
      const decoder = new TextDecoder();
      for await (const chunk of stream) out += decoder.decode(chunk, { stream: true });
    };
    const reading = Promise.all([drain(server.stdout), drain(server.stderr)]);
    expect(await eventually(() => out.includes("Following Herdr's events stream"), 15_000)).toBe(true);
    expect(stripAnsi(out)).toContain(`Serving the Deck on http://127.0.0.1:${port}`);

    const page = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    expect(page).toContain("<h1>Deck</h1>");
    expect(page).toContain(`<span class="sr">${ticket.slug}, claude on`);

    // The page's stream: hello, then the regions that change.
    const stream = await fetch(`http://127.0.0.1:${port}/api/events`);
    const reader = stream.body!.getReader();
    let said = "";
    const listening = (async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        said += new TextDecoder().decode(value);
      }
    })();
    expect(await eventually(() => said.includes("event: hello"), 5_000)).toBe(true);
    // The hub's first look since nobody listened: everything may have changed.
    expect(await eventually(() => said.includes("event: region\ndata: *\n"), 10_000)).toBe(true);

    standins.setHcStatus(hcAddress(ref), { state: "blocked", kind: "permission", app: "claude-code", msg: "approve Bash: touch probe.txt" });
    expect(await eventually(() => /event: region\ndata: [^\n]*deck\.waiting/.test(said), 10_000)).toBe(true);
    expect(await eventually(() => out.includes("run.blocked"), 10_000)).toBe(true);
    expect(await (await fetch(`http://127.0.0.1:${port}/region/deck.waiting`)).text()).toContain('aria-label="Blocked: Watched"');
    expect(existsSync(join(e.home, ".devhq", "cursors.json"))).toBe(true);

    await reader.cancel();
    await listening.catch(() => {});
    server.kill("SIGTERM");
    expect(await server.exited).toBe(0);
    await reading;
    expect(stripAnsi(out)).toContain("Stopped.");
    expect(existsSync(join(trap, "ran"))).toBe(false);
  }, 40_000);

  /** devhq serve on a random port with the stand-ins, its output gathered as it comes. */
  function serve(home: string, env: Record<string, string>) {
    const port = 20000 + Math.floor(Math.random() * 9000);
    const server = Bun.spawn(["bun", "run", ENTRY, "serve", "--port", String(port)], { env: { ...process.env, ...env, HOME: home, DEVHQ_HOME: home }, stdout: "pipe", stderr: "pipe" });
    children.push(server);
    const said = { out: "" };
    const drain = async (stream: ReadableStream<Uint8Array>) => {
      const decoder = new TextDecoder();
      for await (const chunk of stream) said.out += decoder.decode(chunk, { stream: true });
    };
    const reading = Promise.all([drain(server.stdout), drain(server.stderr)]);
    return { port, server, said, reading };
  }

  /** A tracked run in hc, on a ticket, in `home`'s ledger. */
  async function trackedRun(home: string, env: Record<string, string>) {
    const ref = await hcTerminal({ env: { ...process.env, ...env } }).run({ machine: null, argv: ["claude"], cwd: home, labels: { [RUN_LABEL]: "launch-1" } });
    setDbPath(join(home, ".devhq", "devhq.db"));
    setUserConfigPath(join(home, ".devhq", "config.yaml"));
    const ticket = createTicket({ project: "app", title: "Watched" });
    createRun({ ticket_id: ticket.id, project: "app", folder: home, harness: "claude", terminal_backend: "hc", terminal_id: ref.id, launch_id: "launch-1", trust: "ask", started_by: "you" });
    resetDbPath();
    resetUserConfigPath();
    return ref;
  }

  test("takes the one-watcher lock for its supervisor, so devhq watch beside it is refused, and lets it go when it stops", async () => {
    const e = setupE2E();
    const standins = makeStandins();
    const s = serve(e.home, standins.env);
    expect(await eventually(() => s.said.out.includes("Following Herdr's events stream"), 15_000)).toBe(true);
    const lockFile = join(e.home, ".devhq", "watcher.lock");
    expect(takeWatcherLock(lockFile)).toEqual({ heldBy: s.server.pid });
    s.server.kill("SIGTERM");
    expect(await s.server.exited).toBe(0);
    await s.reading;
    const after = takeWatcherLock(lockFile);
    expect("held" in after).toBe(true);
    if ("held" in after) after.held.release();
  }, 30_000);

  test("with another watcher holding the lock, serves the pages without a supervisor of its own, says whose it is, and shows no service down", async () => {
    const e = setupE2E();
    const standins = makeStandins();
    const ref = await trackedRun(e.home, standins.env);
    // This test process is the other watcher.
    const held = takeWatcherLock(join(e.home, ".devhq", "watcher.lock"));
    if (!("held" in held)) throw new Error("the lock should be free");
    try {
      const s = serve(e.home, standins.env);
      expect(await eventually(() => stripAnsi(s.said.out).includes(`Another watcher is running (pid ${process.pid})`), 15_000)).toBe(true);
      const page = await (await fetch(`http://127.0.0.1:${s.port}/`)).text();
      expect(page).toContain("<h1>Deck</h1>");
      expect(page).not.toContain("service isn't running");
      // The page still follows hc on its own (the positive control); only the watcher writes, and this serve isn't it.
      const stream = await fetch(`http://127.0.0.1:${s.port}/api/events`);
      const reader = stream.body!.getReader();
      let heard = "";
      const listening = (async () => {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return;
          heard += new TextDecoder().decode(value);
        }
      })();
      expect(await eventually(() => heard.includes("event: region\ndata: *\n"), 10_000)).toBe(true);
      standins.setHcStatus(hcAddress(ref), { state: "blocked", kind: "permission", app: "claude-code", msg: "approve Bash: touch probe.txt" });
      expect(await eventually(() => /event: region\ndata: [^\n]*deck\.waiting/.test(heard), 10_000)).toBe(true);
      expect(s.said.out).not.toContain("run.blocked");
      expect(s.said.out).not.toContain("Following Herdr's events stream");
      await reader.cancel();
      await listening.catch(() => {});
      s.server.kill("SIGTERM");
      expect(await s.server.exited).toBe(0);
      await s.reading;
    } finally {
      held.held.release();
    }
  }, 40_000);

  test("serving the pages alone, it tries for the lock again, and once the other watcher stops it watches, saying so once (Codex F2 finding 2)", async () => {
    const e = setupE2E();
    const standins = makeStandins();
    await trackedRun(e.home, standins.env);
    const lockFile = join(e.home, ".devhq", "watcher.lock");
    const held = takeWatcherLock(lockFile);
    if (!("held" in held)) throw new Error("the lock should be free");
    const s = serve(e.home, standins.env);
    try {
      expect(await eventually(() => stripAnsi(s.said.out).includes(`Another watcher is running (pid ${process.pid})`), 15_000)).toBe(true);
      // Still holding it after a few of serve's tries: serve stays pages-only.
      await Bun.sleep(4_000);
      expect(s.said.out).not.toContain("Following Herdr's events stream");
    } finally {
      held.held.release();
    }
    expect(await eventually(() => s.said.out.includes("Following Herdr's events stream"), 15_000)).toBe(true);
    const said = stripAnsi(s.said.out);
    expect(said.match(/The other watcher stopped: watching Herdr, the services under live runs, and the pull requests now\./g)?.length).toBe(1);
    expect(takeWatcherLock(lockFile)).toEqual({ heldBy: s.server.pid });
    const page = await (await fetch(`http://127.0.0.1:${s.port}/`)).text();
    expect(page).not.toContain("service isn't running");
    s.server.kill("SIGTERM");
    expect(await s.server.exited).toBe(0);
    await s.reading;
    const after = takeWatcherLock(lockFile);
    expect("held" in after).toBe(true);
    if ("held" in after) after.held.release();
  }, 45_000);

  test("refuses a bad port, and says what it is in --help", () => {
    const e = setupE2E();
    const bad = e.run(["serve", "--port", "nope"]);
    expect(bad.status).not.toBe(0);
    expect(stripAnsi(bad.stdout + bad.stderr)).toContain("Invalid port: nope.");
    expect(stripAnsi(e.run(["serve", "--help"]).stdout)).toContain("Usage: devhq serve [--port <n>] [--host <addr>]");
  });

  test("serve install, status, and uninstall manage the user unit without calling systemctl", () => {
    const e = setupE2E();
    const trap = tmpDir();
    writeFileSync(join(trap, "systemctl"), `#!/bin/sh\ntouch ${join(trap, "ran")}\n`);
    chmodSync(join(trap, "systemctl"), 0o755);

    const unitOut = Bun.spawnSync(["bun", "run", ENTRY, "serve", "install", "--json"], {
      env: { ...process.env, HOME: e.home, DEVHQ_HOME: e.home, PATH: `${trap}:${process.env.PATH}` },
    });
    expect(unitOut.exitCode).toBe(0);
    const installed = JSON.parse(unitOut.stdout.toString()) as { ok: boolean; path: string; change: string };
    expect(installed.ok).toBe(true);
    expect(installed.change).toBe("written");
    expect(existsSync(installed.path)).toBe(true);
    expect(existsSync(join(trap, "ran"))).toBe(false);

    const statusOut = Bun.spawnSync(["bun", "run", ENTRY, "serve", "status", "--json"], {
      env: { ...process.env, HOME: e.home, DEVHQ_HOME: e.home, PATH: `${trap}:${process.env.PATH}` },
    });
    expect(statusOut.exitCode).toBe(0);
    expect(JSON.parse(statusOut.stdout.toString())).toMatchObject({ ok: true, unit: { installed: true, current: true } });

    const rmOut = Bun.spawnSync(["bun", "run", ENTRY, "serve", "uninstall", "--json"], {
      env: { ...process.env, HOME: e.home, DEVHQ_HOME: e.home, PATH: `${trap}:${process.env.PATH}` },
    });
    expect(rmOut.exitCode).toBe(0);
    expect(existsSync(installed.path)).toBe(false);
    expect(existsSync(join(trap, "ran"))).toBe(false);
  });

  test("install.sh --yes never overwrites or restarts an existing devhq.service owned by another checkout", () => {
    const e = setupE2E();
    const fakeBin = tmpDir();
    const ctlLog = join(fakeBin, "ctl.log");
    const unitDir = join(e.home, ".config", "systemd", "user");
    const unitFile = join(unitDir, "devhq.service");
    const otherUnit = `[Service]\nExecStart="/other/checkout/bin/devhq" serve\n`;
    mkdirSync(unitDir, { recursive: true });
    writeFileSync(unitFile, otherUnit);

    // Fake uname (Linux so systemd setup branch executes on macOS CI too), caddy (avoid apt-get),
    // bun (avoid slow install/build), and systemctl logging every call.
    writeFileSync(join(fakeBin, "uname"), `#!/bin/sh\necho "Linux"\n`);
    writeFileSync(join(fakeBin, "caddy"), `#!/bin/sh\necho "v2.8.4"\n`);
    writeFileSync(join(fakeBin, "bun"), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.4.5"; fi\nexit 0\n`);
    writeFileSync(
      join(fakeBin, "systemctl"),
      `#!/bin/sh\necho "$*" >> "${ctlLog}"\nif [ "$2" = "show-environment" ]; then exit 0; fi\nif [ "$2" = "show" ]; then\n  case "$*" in\n    *FragmentPath*) echo "${unitFile}" ;;\n    *ExecStart*) echo "{ path=/other/checkout/bin/devhq ; argv[]=/other/checkout/bin/devhq serve ; }" ;;\n  esac\n  exit 0\nfi\nexit 0\n`,
    );
    chmodSync(join(fakeBin, "uname"), 0o755);
    chmodSync(join(fakeBin, "caddy"), 0o755);
    chmodSync(join(fakeBin, "bun"), 0o755);
    chmodSync(join(fakeBin, "systemctl"), 0o755);

    const installScript = resolve(import.meta.dir, "..", "install.sh");
    const res = Bun.spawnSync(["bash", installScript, "--yes"], {
      env: { ...process.env, HOME: e.home, DEVHQ_HOME: e.home, PATH: `${fakeBin}:${process.env.PATH}` },
    });
    expect(res.exitCode).toBe(0);
    // Existing unit file was NOT overwritten and systemctl restart/enable/start was NOT called.
    expect(readFileSync(unitFile, "utf8")).toBe(otherUnit);
    const logged = existsSync(ctlLog) ? readFileSync(ctlLog, "utf8") : "";
    expect(logged).not.toContain("restart");
    expect(logged).not.toContain("enable");
    expect(logged).not.toContain("start");
    expect(stripAnsi(res.stdout.toString())).toContain("another checkout");

    // When DEVHQ_HOME differs from HOME, install.sh skips systemd user service setup completely.
    const scratchDevhq = tmpDir();
    const res2 = Bun.spawnSync(["bash", installScript, "--yes"], {
      env: { ...process.env, HOME: e.home, DEVHQ_HOME: scratchDevhq, PATH: `${fakeBin}:${process.env.PATH}` },
    });
    expect(res2.exitCode).toBe(0);
    expect(stripAnsi(res2.stdout.toString())).toContain("skipping systemd user service setup");
  });
});
