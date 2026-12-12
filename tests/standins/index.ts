/**
 * Test-side helpers for the stand-in executables (see lib.ts).
 *
 * tests/setup.ts puts STANDIN_BIN first on PATH for the whole run, so no test
 * reaches the real claude, codex, pi, agy, hc, gh, tmux or trufflehog even by accident. A test that
 * scripts a stand-in or reads its calls makes its own set with makeStandins()
 * and passes `env` to the devhq it runs.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { tmpDir } from "../helpers";
import { isAlive, readState, updateState, type StandinCall, type StandinTool } from "./lib";
import type { TmuxState } from "./tmux";
import { applyStatus, finish, initialState, moveForeground, remove, type HcFixture, type HcState, type HcStatus } from "./hc";
import { log as hcLog } from "./hc";

export type { StandinCall, StandinTool } from "./lib";

/** The folder holding the stand-in executables. */
export const STANDIN_BIN = join(import.meta.dir, "bin");

/**
 * PATH with the stand-ins first, then bun's own folder (the stand-ins are
 * `#!/usr/bin/env bun` scripts), then `rest`.
 */
export function standinPath(rest = process.env.PATH ?? ""): string {
  return [STANDIN_BIN, dirname(process.execPath), rest].filter(Boolean).join(":");
}

export interface Standins {
  /** DEVHQ_STANDIN_DIR: fixtures, state and calls.jsonl. */
  dir: string;
  /** What a child process needs to use this set: PATH and DEVHQ_STANDIN_DIR. */
  env: Record<string, string>;
  /** Write `tool`'s fixture (replacing any earlier one). */
  script(tool: StandinTool, fixture: unknown): void;
  /** Every call so far, oldest first, optionally only `tool`'s. */
  calls(tool?: StandinTool): StandinCall[];
  /** The tmux stand-in's sessions and windows. */
  tmux(): TmuxState;
  /** The hc stand-in's terminals. */
  hc(): HcState;
  /**
   * Make an hc terminal report `status` from now on, as the program would
   * (a status leaving "working" ends a turn, as hc counts them). A running
   * `hc events` reports the change.
   */
  setHcStatus(address: string, status: HcStatus | null): void;
  /** End an hc terminal's program as hc would report it: exited with a code, killed, or lost (`holder_lost`, …). */
  endHcTerminal(address: string, end: { reason: string; exitCode?: number | null; signal?: number | null }): void;
  /** Make hc forget a terminal, as `hc rm` or a core that lost it would: it reads as not found. */
  removeHcTerminal(address: string): void;
  /** Have an hc terminal print `text`, as its program would: every viewer attached to it gets it. */
  hcOutput(address: string, text: string): void;
  /** A kept terminal's program is lost (killed by a signal): its viewers' streams close with no finish time, and `lost` goes out. */
  loseHcTerminal(address: string): void;
  /** Its new shell is up: `restarted` goes out, and it can be attached again, showing `screen`. */
  restartHcTerminal(address: string, screen?: string): void;
  /** The core restarts: every `hc connect` ends, and the terminals keep running. */
  restartHcCore(): void;
  /** Its foreground program now works in `cwd`, a folder other than the one it started in, which hc keeps as `cwd`. */
  moveHcForeground(address: string, cwd: string): void;
  /** The pids of the `hc connect` stand-ins still running: every connection devhq opened and hasn't closed. */
  liveConnects(): number[];
  /** Hang up every pane the tmux stand-in started. Call it after each test. */
  shutdown(): void;
}

/** hc's state before its first call. */
const NO_HC: HcState = { next: 1, seq: 1000, terminals: [], screens: {}, log: [] };

function hcTerminal(state: HcState, address: string) {
  const t = state.terminals.find((x) => x.address === address);
  if (!t) throw new Error(`no hc terminal ${address}`);
  return t;
}

export function makeStandins(fixtures: Partial<Record<StandinTool, unknown>> = {}): Standins {
  const dir = tmpDir();
  // Before hc's first call, a change starts from the state that call would: the fixture's terminals.
  const fixtureOf = (tool: StandinTool): unknown => {
    const path = join(dir, `${tool}.json`);
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  };
  const changeHc = (change: (state: HcState) => void) => updateState<HcState>("hc", initialState(fixtureOf("hc") as HcFixture), change, dir);
  const set: Standins = {
    dir,
    env: { PATH: standinPath(), DEVHQ_STANDIN_DIR: dir },
    script(tool, fixture) {
      // Renamed into place: hc's connect reads its fixture afresh for each call, while the test may be changing it.
      const path = join(dir, `${tool}.json`);
      writeFileSync(`${path}.tmp`, JSON.stringify(fixture, null, 2));
      renameSync(`${path}.tmp`, path);
    },
    calls(tool) {
      const path = join(dir, "calls.jsonl");
      if (!existsSync(path)) return [];
      const all = readFileSync(path, "utf8")
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => JSON.parse(l) as StandinCall);
      return tool ? all.filter((c) => c.tool === tool) : all;
    },
    tmux() {
      return readState<TmuxState>("tmux", { server: null, sessions: {} }, dir);
    },
    hc() {
      return readState<HcState>("hc", structuredClone(NO_HC), dir);
    },
    // Each change to hc's state is made under its lock, renamed into place: a running `hc events` or `hc connect` reads
    // the file as it changes, and a connect changes it too (its viewers).
    setHcStatus(address, status) {
      changeHc((state) => applyStatus(state, address, status));
    },
    endHcTerminal(address, end) {
      changeHc((state) => finish(state, hcTerminal(state, address), end.reason, end.exitCode ?? null, end.signal ?? null));
    },
    removeHcTerminal(address) {
      changeHc((state) => remove(state, address));
    },
    hcOutput(address, text) {
      changeHc((state) => void (state.outputs = [...(state.outputs ?? []), { terminal: address, text }]));
    },
    loseHcTerminal(address) {
      changeHc((state) => {
        hcTerminal(state, address).lost = true;
        hcLog(state, "lost", address, { exit_code: null, finished_ms: null, reason: "signaled", signal: 9 });
      });
    },
    restartHcTerminal(address, screen) {
      changeHc((state) => {
        hcTerminal(state, address).lost = false;
        if (screen !== undefined) state.screens[address] = screen;
        hcLog(state, "restarted", address, {});
      });
    },
    restartHcCore() {
      changeHc((state) => void (state.core = (state.core ?? 0) + 1));
    },
    moveHcForeground(address, cwd) {
      changeHc((state) => moveForeground(state, address, cwd));
    },
    liveConnects() {
      return set.calls("hc").flatMap((c) => (c.argv[0] === "connect" && typeof c.pid === "number" && isAlive(c.pid) ? [c.pid] : []));
    },
    shutdown() {
      for (const s of Object.values(set.tmux().sessions)) {
        for (const w of s.windows) {
          if (!isAlive(w.pid)) continue;
          try {
            process.kill(-w.pid!, "SIGKILL");
          } catch {
            // Already gone.
          }
        }
      }
    },
  };
  for (const [tool, fixture] of Object.entries(fixtures)) set.script(tool as StandinTool, fixture);
  return set;
}

/** Poll `check` until it holds or `timeoutMs` passes; returns whether it held. */
export async function eventually(check: () => boolean, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (check()) return true;
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
}
