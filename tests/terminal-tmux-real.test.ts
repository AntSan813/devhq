/**
 * The tmux backend against the real tmux, never the person's own server:
 * each test gets a private one whose socket is in a temp folder, with an
 * interactive bash in its panes (a person's shell, not `sh -c`), and stops
 * it afterwards. Skipped where tmux isn't installed. The stand-in
 * (tests/standins/tmux.ts) models what these show; this keeps it honest.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { chmodSync, mkdirSync, writeFileSync } from "fs";
import { createServer } from "net";
import { join } from "path";
import { tmuxTerminal } from "../src/core/agents/terminal-tmux";
import type { TmuxRunner } from "../src/core/tmux";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { STANDIN_BIN } from "./standins";
import { contractSuite, until, type Rig } from "./terminal-contract";

/** PATH without the stand-ins tests/setup.ts put first. */
const REAL_PATH = (process.env.PATH ?? "").split(":").filter((d) => d !== STANDIN_BIN).join(":");
const TMUX = Bun.which("tmux", { PATH: REAL_PATH });

interface PrivateTmux {
  runner: TmuxRunner;
  /** Stop its server, if one started. */
  stop(): void;
}

/** tmux on its own socket at `socket`; its server, once started, runs an interactive /bin/bash with a scratch HOME in every pane, and `conf` too. */
function privateTmux(socket = join(tmpDir(), "sock"), conf = ""): PrivateTmux {
  const home = tmpDir();
  const confFile = join(home, "tmux.conf");
  writeFileSync(confFile, `set -g default-shell /bin/bash\n${conf}`);
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: REAL_PATH, HOME: home, SHELL: "/bin/bash" };
  for (const k of ["DEVHQ_HOME", "TMUX", "TMUX_PANE"]) delete env[k];
  const runner: TmuxRunner = (args) => spawnSync(TMUX!, ["-S", socket, "-f", confFile, ...args], { encoding: "utf8", env });
  return { runner, stop: () => void runner(["kill-server"]) };
}

let servers: PrivateTmux[] = [];
const server = (socket?: string, conf?: string) => {
  const s = privateTmux(socket, conf);
  servers.push(s);
  return s;
};

afterEach(() => {
  for (const s of servers) s.stop();
  servers = [];
  cleanupTmpDirs();
});

/** The contract's rig: a private server per test; breaking it aims every call at a socket that can't be opened. */
function realRig(): Rig {
  const tmux = privateTmux();
  const broken = privateTmux("/dev/null/sock");
  let up = true;
  return {
    terminal: tmuxTerminal({ runner: (args) => (up ? tmux : broken).runner(args), killGraceMs: 200 }),
    breakTool: () => void (up = false),
    cleanup: () => tmux.stop(),
    runs: true,
  };
}

if (TMUX) contractSuite("tmux, real (a private server, interactive bash panes)", tmuxTerminal().can, realRig);

describe.skipIf(!TMUX)("tmux backend on a real, private tmux server", () => {
  test("a program that can't be started ends its run with exit 127: an interactive shell survives a failed exec", async () => {
    const t = tmuxTerminal({ runner: server().runner });
    const ref = await t.run({ machine: null, argv: ["devhq-no-such-program"], cwd: tmpDir(), labels: {} });
    expect(await until(async () => (await t.get(ref))?.state === "finished", 5_000)).toBe(true);
    expect(await t.get(ref)).toMatchObject({ state: "finished", exitCode: 127 });
  }, 15_000);

  test("no server on the socket, or no socket at all, is no runs", async () => {
    const none = tmuxTerminal({ runner: server().runner });
    expect(await none.list({})).toEqual([]);
    expect(await none.get({ machine: null, id: "r1" })).toBeNull();

    // A socket file nothing listens on any more, as a server that died leaves it: closing a listener keeps its file.
    const stale = join(tmpDir(), "stale");
    const listener = createServer().listen(stale);
    await new Promise((r) => listener.once("listening", r));
    await new Promise((r) => listener.close(r));
    expect(await tmuxTerminal({ runner: server(stale).runner }).list({})).toEqual([]);
  });

  test("a server whose last session has ended is no runs, though it still answers (\"no current target\")", async () => {
    // Killing the last session leaves the server up for a moment before it exits; with exit-empty off it stays, so that moment holds still.
    const tmux = server(undefined, "set -g exit-empty off\n");
    const t = tmuxTerminal({ runner: tmux.runner, killGraceMs: 200 });
    const ref = await t.run({ machine: null, argv: ["sleep", "300"], cwd: tmpDir(), labels: {} });
    await t.kill(ref);
    const asked = tmux.runner(["list-windows", "-a"]);
    expect([asked.status, asked.stderr.trim()]).toEqual([1, "no current target"]);
    expect(await t.get(ref)).toBeNull();
    expect(await t.list({})).toEqual([]);
    expect(tmux.runner(["list-sessions"]).status).toBe(0);
  }, 15_000);

  test.skipIf(process.getuid?.() === 0)("a socket it may not open throws: that's no answer, not no runs", async () => {
    const locked = join(tmpDir(), "locked");
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    try {
      const t = tmuxTerminal({ runner: server(join(locked, "sock")).runner });
      await expect(t.list({})).rejects.toMatchObject({ code: "TMUX_LIST_FAILED" });
      await expect(t.get({ machine: null, id: "r1" })).rejects.toMatchObject({ code: "TMUX_LIST_FAILED" });
    } finally {
      chmodSync(locked, 0o700);
    }
  });
});
