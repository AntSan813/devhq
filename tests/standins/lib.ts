/**
 * Shared by the stand-in executables in ./bin: small programs that
 * impersonate `claude`, `codex`, `pi`, `agy`, `hc`, `gh` and `tmux` on a test-only PATH
 * ("Stand-in executables, real hooks under test").
 *
 * Every stand-in keeps its files in $DEVHQ_STANDIN_DIR:
 *   calls.jsonl     one line per call, from every stand-in (argv, cwd, env)
 *   <tool>.json     the scripted fixture a test wrote for that tool
 *   <tool>.state.json   state a stateful stand-in (tmux, hc) keeps between calls
 */
import { spawnSync } from "child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { join } from "path";

export type StandinTool = "claude" | "codex" | "pi" | "agy" | "hc" | "gh" | "tmux";

export interface StandinCall {
  tool: StandinTool;
  argv: string[];
  cwd: string;
  /** HOME and every DEVHQ_* variable: what the tests check, and never a secret. */
  env: Record<string, string>;
  at: number;
  /** Anything else the stand-in reports about the call (a hook it ran, keys typed). */
  [extra: string]: unknown;
}

export function standinDir(): string {
  const dir = process.env.DEVHQ_STANDIN_DIR;
  if (!dir) {
    process.stderr.write("stand-in: DEVHQ_STANDIN_DIR is not set; run it through tests/standins\n");
    process.exit(127);
  }
  return dir;
}

/** The part of the environment a call records. */
export function recordedEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && (k === "HOME" || k.startsWith("DEVHQ_"))) out[k] = v;
  }
  return out;
}

/** Append one line to calls.jsonl. */
export function record(tool: StandinTool, argv: string[], extra: Record<string, unknown> = {}): void {
  const call: StandinCall = { tool, argv, cwd: process.cwd(), env: recordedEnv(), at: Date.now(), ...extra };
  appendFileSync(join(standinDir(), "calls.jsonl"), JSON.stringify(call) + "\n");
}

/** The fixture the test wrote for `tool`, or `fallback` when there is none. */
export function fixture<T>(tool: StandinTool, fallback: T): T {
  const path = join(standinDir(), `${tool}.json`);
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : fallback;
}

/** `dir` defaults to this stand-in's; the test side passes its own set's. */
export function readState<T>(tool: StandinTool, fallback: T, dir = standinDir()): T {
  const path = join(dir, `${tool}.state.json`);
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : fallback;
}

/** Written whole and renamed into place, so a concurrent reader never sees half. */
export function writeState(tool: StandinTool, state: unknown, dir = standinDir()): void {
  const path = join(dir, `${tool}.state.json`);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, path);
}

/**
 * Read `tool`'s state, `change` it and write it back as one step, holding its lock: the test and a stand-in's
 * processes changing it at once never write over each other's change. A lock its holder died with is broken after
 * a while.
 */
export function updateState<T>(tool: StandinTool, fallback: T, change: (state: T) => void, dir = standinDir()): void {
  const lock = join(dir, `${tool}.state.lock`);
  const since = Date.now();
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      if (Date.now() - since > 2_000) rmSync(lock, { recursive: true, force: true });
      else Bun.sleepSync(1);
    }
  }
  try {
    const state = readState(tool, fallback, dir);
    change(state);
    writeState(tool, state, dir);
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

/** Exit with a message on stderr, the way a real CLI refuses. */
export function die(tool: StandinTool, message: string, code = 1): never {
  process.stderr.write(`${tool}: ${message}\n`);
  process.exit(code);
}

/** True while a process with this pid exists. */
export function isAlive(pid: number | null | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** An agent at its prompt: alive until its pane is closed, exiting as a hung-up program does. */
export function hang(): void {
  for (const [sig, n] of [["SIGHUP", 1], ["SIGINT", 2], ["SIGTERM", 15]] as const) {
    process.on(sig, () => process.exit(128 + n));
  }
  setInterval(() => {}, 1 << 30);
}

/** What a scripted agent does, in order: an event name ("Stop"), or one with its envelope's fields. */
export type ScriptedEvent = string | ({ event: string } & Record<string, unknown>);

/** One hook group, as Claude Code and Codex both shape them. */
export interface HookEntry {
  hooks: { type: string; command: string }[];
}

/**
 * Run the hook commands an agent was given for each scripted event, as the
 * harness would: each through `sh -c`, the event's JSON envelope on stdin,
 * in this process's environment (so DEVHQ_LAUNCH_ID reaches them). Each run
 * is recorded as { hook, command, exit, stdout, stderr }.
 */
export function runHooks(
  tool: StandinTool,
  args: string[],
  hooks: Record<string, HookEntry[]>,
  events: readonly ScriptedEvent[],
  envelope: (event: string) => Record<string, unknown>,
): void {
  for (const scripted of events) {
    const { event, ...extra } = typeof scripted === "string" ? { event: scripted } : scripted;
    const env = { ...envelope(event), ...extra };
    for (const entry of hooks[event] ?? []) {
      for (const h of entry.hooks) {
        const r = spawnSync("sh", ["-c", h.command], { input: JSON.stringify(env), encoding: "utf8" });
        record(tool, args, { hook: event, command: h.command, exit: r.status, stdout: r.stdout, stderr: r.stderr });
      }
    }
  }
}

/** The fixture every agent stand-in takes beside its hooks: stay running or exit, and with what code. */
export interface AgentFixture {
  events?: ScriptedEvent[];
  then?: "exit" | "hang";
  exitCode?: number;
  /** A file to wait for (up to 10 s) before the events: a test that needs the stand-in's pid first writes it then. */
  startWhen?: string;
}

/** Hold until the fixture's startWhen file exists, or 10 s pass. */
export function startWhen(fx: AgentFixture): void {
  const until = Date.now() + 10_000;
  while (fx.startWhen && !existsSync(fx.startWhen) && Date.now() < until) Bun.sleepSync(20);
}

/** Exit as the fixture says, or idle at its prompt until hung up. */
export function finishAgent(fx: AgentFixture): void {
  if (fx.then === "hang") return hang();
  process.exit(fx.exitCode ?? 0);
}
