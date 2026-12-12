/**
 * The hook devhq gives a session, as `devhq agent hook <kind> …` runs it,
 * with the caller's payload on stdin:
 *
 *   session-start <harness>                 its SessionStart: the harness's own
 *                                           session id into runs.harness_session_id
 *
 * The run is found by the launch id in the hook's environment
 * (DEVHQ_LAUNCH_ID, set by sessionArgv). A hook never prints to stdout:
 * Claude adds a SessionStart hook's stdout to the conversation.
 *
 * It fails open: an identity that can't be recorded leaves the run without
 * one.
 */
import { readFileSync } from "fs";
import { DevhqError } from "../../ui";
import { HARNESSES, type HarnessId } from "../harness-id";
import { recordHarnessSession, runByLaunchId, runRef, type Run } from "../ledger/runs";
import { LAUNCH_ID_VAR } from "./harness/shared";
import type { TerminalFacts } from "./terminal";
import { hcTerminal } from "./terminal-hc";
import { tmuxTerminal } from "./terminal-tmux";

export const HOOK_KINDS_USAGE = "devhq agent hook session-start <harness>";

/** The identity hook's arguments for a harness. */
export function identityHookArgs(harness: HarnessId): string[] {
  return ["session-start", harness];
}

const asRecord = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

function payloadOf(stdin: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(stdin));
  } catch {
    return null;
  }
}

/** Claude's sources for its process moving to another conversation of its own. */
const SWITCHES = new Set(["resume", "clear", "fork"]);

/** What the identity hook asks of the machine to tell whose hook it is. */
export interface IdentityProbe {
  /** The process that ran this hook, past the shells between (the harness); null when that can't be told. */
  harnessPid(): number | null;
  /** The run's terminal as its backend reports it now; null when it is gone or has none yet. */
  terminal(run: Run): Promise<TerminalFacts | null>;
}

/** A shell a harness runs its hooks through (`sh -c`): never the harness itself. */
const HOOK_SHELLS = new Set(["sh", "bash", "dash", "zsh", "ksh", "mksh", "ash"]);

/** A process's name and parent, from /proc; null where there is none (macOS) or the process is gone. */
function procOf(pid: number): { name: string; ppid: number } | null {
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const name = /^Name:\t(.*)$/m.exec(status)?.[1];
    const ppid = /^PPid:\t(\d+)$/m.exec(status)?.[1];
    return name === undefined || ppid === undefined ? null : { name, ppid: Number(ppid) };
  } catch {
    return null;
  }
}

/** The nearest process above `pid` that isn't a shell: what ran a hook through `sh -c`. Null when the table can't say. */
export function harnessAbove(pid: number, read: (pid: number) => { name: string; ppid: number } | null = procOf): number | null {
  let at = read(pid)?.ppid;
  for (let hops = 0; at !== undefined && at > 1 && hops < 8; hops++) {
    const p = read(at);
    if (!p) return null;
    if (!HOOK_SHELLS.has(p.name)) return at;
    at = p.ppid;
  }
  return null;
}

const LOCAL_PROBE: IdentityProbe = {
  harnessPid: () => harnessAbove(process.pid),
  async terminal(run) {
    const ref = runRef(run);
    if (!ref) return null;
    // A hook holds its session up: a core that doesn't answer soon is one that can't say.
    return (run.terminal_backend === "hc" ? hcTerminal({ timeoutMs: 5_000 }) : tmuxTerminal()).get(ref);
  },
};

/** Whether the run's terminal runs, now, the process that ran this hook. Anything it can't tell is no. */
async function ranByItsTerminal(run: Run, probe: IdentityProbe): Promise<boolean> {
  const pid = probe.harnessPid();
  if (pid === null) return false;
  try {
    const t = await probe.terminal(run);
    return t !== null && t.state === "live" && (t.pid === pid || t.foregroundPid === pid);
  } catch {
    return false;
  }
}

/**
 * The run's first harness session id is recorded as it comes. A later one
 * replaces it only when it is the run's own process moving to another
 * conversation of its own (/resume, /clear): its source says so, and the
 * process that ran the hook is the one the run's terminal runs. Its source
 * alone isn't enough: a session the agent starts inherits the launch id,
 * may load the workspace's own settings, and may resume another
 * conversation. When it can't be told whose hook it is, the first id stays.
 */
export async function sessionStarted(
  harness: HarnessId,
  stdin: string,
  env: Record<string, string | undefined>,
  probe: IdentityProbe = LOCAL_PROBE,
): Promise<void> {
  const launchId = env[LAUNCH_ID_VAR];
  const payload = payloadOf(stdin);
  const sessionId = payload?.session_id;
  if (!launchId || typeof sessionId !== "string" || sessionId === "") return;
  if (recordHarnessSession(launchId, harness, sessionId, { switched: false })) return;
  if (!SWITCHES.has(String(payload?.source ?? ""))) return;
  const run = runByLaunchId(launchId);
  if (run && (await ranByItsTerminal(run, probe))) recordHarnessSession(launchId, harness, sessionId, { switched: true });
}

const isHarness = (s: string | undefined): s is HarnessId => (HARNESSES as readonly string[]).includes(s ?? "");

/** `devhq agent hook <kind> …` for the hooks `wire` writes. Throws a USAGE error for a call it can't read. */
export async function runAgentHook(args: readonly string[], stdin: string, env: Record<string, string | undefined>): Promise<void> {
  const [kind, ...rest] = args;
  if (kind === "session-start" && rest.length === 1 && isHarness(rest[0])) return sessionStarted(rest[0], stdin, env);
  throw new DevhqError(`Usage:\n${HOOK_KINDS_USAGE}`, "USAGE");
}
