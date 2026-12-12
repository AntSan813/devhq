/**
 * What the four adapters share: the two launch lines (design §10), the
 * environment a fresh session must not inherit, how a session calls back
 * into devhq, and writing a file into a workspace without touching
 * anything outside it.
 *
 * It imports nothing from ../harness, which imports the adapters: types
 * only, so the adapters can use these values without an import cycle.
 */
import { randomBytes } from "crypto";
import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "path";
import { DevhqError } from "../../../ui";
import { homeDir } from "../../paths";
import { envAssignments, shellQuote } from "../../shell-line";
import type { SessionOptions, WorkspaceInfo } from "../harness";

/**
 * The only two things devhq ever types into a session, and only as its
 * first message when it starts or resumes one (design §10).
 */
export const LAUNCH_LINES = {
  kickoff: "devhq: follow your workspace instructions.",
  resume: "devhq: carry on where you left off.",
} as const;

/** The line a launch opens with: none when it opens idle (--no-kickoff), the resume line for a resume. */
export function launchLine(o: Pick<SessionOptions, "kickoff" | "resume">): string | null {
  if (!o.kickoff) return null;
  return o.resume ? LAUNCH_LINES.resume : LAUNCH_LINES.kickoff;
}

/**
 * Environment variables that coding-agent harnesses set for child processes.
 * A session devhq starts is independent, even when `devhq start` itself ran
 * inside a Claude, Codex, pi, or Antigravity chat, so each launch unsets all
 * of them.
 */
export const PARENT_SESSION_VARS = [
  "CLAUDECODE",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_BRIDGE_SESSION_ID",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_SSE_PORT",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_PID",
  "CODEX_THREAD_ID",
  "CODEX_SANDBOX",
  "CODEX_SANDBOX_NETWORK_DISABLED",
  "PI_SESSION_ID",
  "PI_SESSION_FILE",
  "ANTIGRAVITY_CONVERSATION_ID",
] as const;

/** The variable a session's hooks find their run by: devhq hands each launch its own. */
export const LAUNCH_ID_VAR = "DEVHQ_LAUNCH_ID";

/** What every launch sets and unsets, with a harness's own extra unsets (API keys it must not bill). */
export function launchEnv(o: Pick<SessionOptions, "launchId">, unsetToo: readonly string[] = []) {
  return { env: { [LAUNCH_ID_VAR]: o.launchId }, unset: [...PARENT_SESSION_VARS, ...unsetToo] };
}

/** This devhq's entry point, found from this file rather than from how the process was started. */
const SOURCE_ENTRY = join(import.meta.dir, "..", "..", "..", "index.ts");

/**
 * How a hook or an MCP config calls back into this devhq, as argv: the bun
 * running now and this checkout's entry point. Never `devhq` from PATH
 * while devhq runs from source, since that may be another devhq (a scratch
 * v2 beside the live v1), and never process.argv[1], which under `bun test`
 * is the test file. Only a build with no source (a compiled binary) falls
 * back to `devhq` on PATH.
 */
export function devhqArgv(): string[] {
  return existsSync(SOURCE_ENTRY) ? [process.execPath, "run", SOURCE_ENTRY] : ["devhq"];
}

/** What keeps a hook or a tool on this devhq's ledger, whatever HOME its session's terminal gives it (paths.ts homeDir says why). */
const homePin = (): Record<string, string> => ({ DEVHQ_HOME: homeDir() });

/** The shell line a hook runs to reach this devhq: `devhq agent hook <args…>`, its home pinned. */
export function hookCommand(args: readonly string[]): string {
  return [envAssignments(homePin()), ...[...devhqArgv(), "agent", "hook", ...args].map(shellQuote)].join(" ");
}

/** The devhq tools' MCP server for a workspace (design §8): `devhq mcp <workspace folder>` over stdio. */
export function mcpServer(ws: Pick<WorkspaceInfo, "root">): { command: string; args: string[]; env: Record<string, string> } {
  const [command, ...args] = devhqArgv();
  return { command, args: [...args, "mcp", ws.root], env: homePin() };
}

/** The MCP server's name, and so the prefix of its tools in a harness's permission rules. */
export const MCP_SERVER_NAME = "devhq";

/**
 * Where `wire` keeps a harness's files for a workspace: devhq's own state
 * folder in it (`<root>/.devhq`, the same in every layout, and ignored by
 * git), never a harness's own folder in the workspace or in home.
 */
export function wiredPath(ws: Pick<WorkspaceInfo, "root">, name: string): string {
  return join(ws.root, ".devhq", name);
}

/** Why a path can't be written as part of the workspace, or null when it can. */
function outsideWhy(root: string, file: string): string | null {
  const rel = relative(root, file);
  if (!isAbsolute(root) || rel === "" || rel.startsWith("..") || isAbsolute(rel)) return "it is not inside the workspace folder";
  // Each folder below the root, and the file itself, must be what it says: a link could lead out of the workspace.
  const parts = rel.split(sep);
  for (let i = 1; i <= parts.length; i++) {
    const at = join(root, ...parts.slice(0, i));
    let st;
    try {
      st = lstatSync(at);
    } catch {
      return null; // Missing from here down: created below, inside the root.
    }
    if (st.isSymbolicLink()) return `${at} is a link, which could lead out of the workspace`;
    if (i < parts.length && !st.isDirectory()) return `${at} is not a folder`;
    if (i === parts.length && !st.isFile()) return `${at} is not a file`;
  }
  return null;
}

export interface Wiring {
  /** Files written now. */
  wrote: string[];
  /** Files left as they were, each with why: "<path>: <why>". */
  skipped: string[];
}

/**
 * Write a JSON file into the workspace, merged into what is there: `merge`
 * gets the file's current value (null when there is none) and returns the
 * new one, keeping everything it didn't put there itself. Written whole and
 * renamed into place. A file that isn't JSON, or a path that leads out of
 * the workspace, is skipped and left as found.
 */
export function mergeJsonInto(
  ws: Pick<WorkspaceInfo, "root" | "machine">,
  file: string,
  merge: (current: Record<string, unknown> | null) => Record<string, unknown>,
  into: Wiring,
): void {
  if (ws.machine !== null) {
    throw new DevhqError(`Can't wire a workspace on ${ws.machine} yet: devhq writes a workspace's agent settings only on this machine.`, "WIRE_REMOTE", {
      why: "Its hooks and tools call back into the devhq on this machine, which a session on another machine can't reach.",
    });
  }
  const why = outsideWhy(ws.root, file);
  if (why) {
    into.skipped.push(`${file}: ${why}`);
    return;
  }
  let current: Record<string, unknown> | null = null;
  let before: string | null = null;
  try {
    before = readFileSync(file, "utf8");
  } catch {
    // None yet.
  }
  if (before !== null) {
    try {
      const parsed = JSON.parse(before) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      current = parsed as Record<string, unknown>;
    } catch {
      into.skipped.push(`${file}: it isn't a JSON object, so it is left as it is`);
      return;
    }
  }
  const text = JSON.stringify(merge(current), null, 2) + "\n";
  if (text === before) return;
  mkdirSync(dirname(file), { recursive: true });
  // Beside the file, so the rename stays in its folder; a name nobody could have planted a link at.
  const tmp = join(dirname(file), `.${basename(file)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeNewFile(tmp, text);
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
  into.wrote.push(file);
}

/**
 * Write a file that must not exist yet: created exclusively and never
 * through a link (O_EXCL, O_NOFOLLOW), so whatever is already at `path`,
 * a link to somewhere outside the workspace included, is left alone and
 * the write throws.
 */
export function writeNewFile(path: string, text: string): void {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
}
