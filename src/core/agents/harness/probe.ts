/**
 * Whether a harness can run on a machine (Harness.available): is its
 * binary on that machine's login PATH, and is it logged in where a file
 * says so cheaply.
 *
 * The login PATH, not this process's: hc gives a terminal its core's
 * environment, which is the login session's once the core starts fresh
 * (after a reboot, say), whatever shell it happened to be started from
 * today. So the probe asks the account's login shell, started with a clean
 * environment, for its PATH, and looks the binary up on that. For example, pi
 * is put on PATH by ~/.zshrc, which only an interactive shell reads: the
 * login PATH has no pi, and neither would a terminal after a reboot.
 *
 * Home is probed here; any other machine through `hc exec --on`, which runs
 * the same script there with that machine's environment.
 */
import { hostname } from "os";
import { DevhqError } from "../../../ui";
import { parseHcError } from "../terminal-hc";
import type { Availability } from "../harness";
import type { Machine } from "../terminal";

/**
 * Prints `path=<login PATH>`, `bin=<where $1 is on it, or nothing>`,
 * `os=<uname -s>` and `has=<file>` for each later argument that exists
 * under $HOME. The binary and the files are arguments, never part of the
 * script's text. The login shell is $SHELL, else the account's, else sh;
 * what its profile prints before the PATH is cut off at the marker.
 */
export const PROBE_SCRIPT = [
  'login=${SHELL:-}',
  '[ -n "$login" ] || login=$(getent passwd "$(id -un)" 2>/dev/null | cut -d: -f7)',
  '[ -n "$login" ] || login=/bin/sh',
  `path=$(env -i HOME="$HOME" USER="$USER" LOGNAME="$LOGNAME" SHELL="$login" "$login" -lc 'printf "@devhq-path@%s" "$PATH"' 2>/dev/null </dev/null)`,
  'case "$path" in *@devhq-path@*) path=${path##*@devhq-path@} ;; *) path= ;; esac',
  'bin=$(PATH=$path; command -v "$1" 2>/dev/null) || bin=',
  'printf "path=%s\\nbin=%s\\nos=%s\\n" "$path" "$bin" "$(uname -s)"',
  "shift",
  'for f in "$@"; do [ -e "$HOME/$f" ] && printf "has=%s\\n" "$f"; done',
  "exit 0",
].join("\n");

export function probeArgv(binary: string, loginFiles: readonly string[]): string[] {
  return ["sh", "-c", PROBE_SCRIPT, "devhq-probe", binary, ...loginFiles];
}

export interface ProbeFacts {
  /** The login PATH; "" when the login shell gave none. */
  path: string;
  /** Where the binary is on it, or null. */
  bin: string | null;
  /** uname -s: Linux, Darwin, … */
  os: string;
  /** The login files (relative to home) that exist. */
  has: string[];
}

export function readProbe(stdout: string): ProbeFacts {
  const facts: ProbeFacts = { path: "", bin: null, os: "", has: [] };
  for (const line of stdout.split("\n")) {
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const [key, value] = [line.slice(0, eq), line.slice(eq + 1)];
    if (key === "path") facts.path = value;
    else if (key === "bin") facts.bin = value === "" ? null : value;
    else if (key === "os") facts.os = value;
    else if (key === "has") facts.has.push(value);
  }
  return facts;
}

/** What a harness asks of a machine. */
export interface ProbeSpec {
  binary: string;
  /**
   * Files under the account's home whose absence means it isn't logged
   * in, and the systems where that holds (Claude Code keeps its login in
   * the Keychain on macOS, where no file says).
   */
  login?: { files: readonly string[]; on: readonly string[] };
}

/** The verdict on what a probe printed. */
export function availability(spec: ProbeSpec, where: string, facts: ProbeFacts): Availability {
  if (facts.path === "") return { ok: false, why: `couldn't read the login PATH on ${where}` };
  if (facts.bin === null) return { ok: false, why: `${spec.binary} isn't on the login PATH on ${where}` };
  const login = spec.login;
  if (login && login.on.includes(facts.os) && !login.files.some((f) => facts.has.includes(f))) {
    return { ok: false, why: `${spec.binary} isn't logged in on ${where} (no ~/${login.files.join(" or ~/")})` };
  }
  return { ok: true };
}

export interface ProbeOptions {
  /** The environment the probe runs in on home (default: this process's). */
  env?: NodeJS.ProcessEnv;
  /** The hc for another machine (default: `hc` on PATH). */
  hcBin?: string;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 20_000;

function spawn(argv: string[], env: NodeJS.ProcessEnv) {
  try {
    // Its own process group: a login shell that hangs leaves children a kill of the shell alone wouldn't end.
    return Bun.spawn(argv, { env, stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true });
  } catch (err) {
    throw new DevhqError(`Couldn't run ${argv[0]}: ${(err as Error).message}`, "PROBE_FAILED");
  }
}

/** Run argv to its end, or until the time runs out, when it and all it started are killed. */
async function run(argv: string[], env: NodeJS.ProcessEnv, timeoutMs: number) {
  const proc = spawn(argv, env);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }, timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { stdout, stderr, code, timedOut };
  } finally {
    clearTimeout(timer);
  }
}

/** What the probe printed on `machine`, or why it couldn't run there. */
async function probeOn(machine: Machine, argv: string[], o: ProbeOptions): Promise<{ stdout: string } | { why: string }> {
  const env = o.env ?? process.env;
  const timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (machine === null) {
    const r = await run(argv, env, timeoutMs);
    if (r.timedOut) return { why: `its login shell didn't answer within ${timeoutMs / 1000} s` };
    return r.code === 0 ? { stdout: r.stdout } : { why: `the check failed: ${r.stderr.trim() || `exit ${r.code}`}` };
  }
  const seconds = String(Math.ceil(timeoutMs / 1000));
  const hc = [o.hcBin ?? "hc", "exec", "--json", "--on", machine, "--timeout", seconds, "--", ...argv];
  const r = await run(hc, env, timeoutMs + 10_000);
  if (r.timedOut) return { why: `Herdr didn't answer within ${timeoutMs / 1000 + 10} s` };
  if (r.code !== 0) return { why: parseHcError(r.stderr, r.code).message };
  try {
    const result = JSON.parse(r.stdout) as { code: number | null; stdout: string; stderr: string; timed_out?: boolean };
    if (result.timed_out) return { why: `its login shell didn't answer within ${seconds} s` };
    const stdout = Buffer.from(result.stdout, "base64").toString("utf8");
    if (result.code !== 0) return { why: `the check failed there: ${Buffer.from(result.stderr, "base64").toString("utf8").trim() || `exit ${result.code}`}` };
    return { stdout };
  } catch {
    return { why: "Herdr's hc exec answered in a shape devhq doesn't read" };
  }
}

/** Harness.available for a harness that asks `spec` of each machine. */
export async function checkAvailable(spec: ProbeSpec, machine: Machine, o: ProbeOptions = {}): Promise<Availability> {
  const where = machine ?? hostname();
  try {
    const probed = await probeOn(machine, probeArgv(spec.binary, spec.login?.files ?? []), o);
    if ("why" in probed) return { ok: false, unchecked: true, why: `couldn't check ${where}: ${probed.why}` };
    return availability(spec, where, readProbe(probed.stdout));
  } catch (err) {
    return { ok: false, unchecked: true, why: `couldn't check ${where}: ${(err as Error).message}` };
  }
}
