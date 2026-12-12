import { spawnSync, type SpawnSyncReturns } from "child_process";
import { DevhqError } from "../ui";

/**
 * Thin, pure wrapper over tmux. Every function takes a `runner` so tests can
 * inject a fake exec — no real `tmux` calls in the test suite.
 *
 * Naming convention used by devhq (DESIGN.md §5 — per-ticket sessions):
 *   session  = `devhq-<ticket-slug>`               (one per TAR)
 *   window   = `<ticket-slug>`                     (the agent's window)
 *
 * Window names stay short (just the ticket slug) so the tmux status bar
 * doesn't truncate.
 */

export interface TmuxRunner {
  /** Run an argv against /usr/bin/tmux (or whatever's on PATH). */
  (args: string[]): SpawnSyncReturns<string>;
}

// env: process.env so a PATH set at runtime is honoured (the test suite puts
// its stand-in tmux there, tests/setup.ts): bun otherwise gives a child the
// environment this process started with.
export const defaultRunner: TmuxRunner = (args) =>
  spawnSync("tmux", args, { encoding: "utf8", env: process.env });

export function isTmuxInstalled(runner: TmuxRunner = defaultRunner): boolean {
  try {
    const r = runner(["-V"]);
    return r.status === 0;
  } catch {
    return false;
  }
}

export function ticketSession(ticketSlug: string): string {
  // tmux disallows ":", ".", whitespace in session names; we strip aggressively.
  const safe = ticketSlug.replace(/[^a-zA-Z0-9_-]/g, "-");
  return `devhq-${safe}`;
}

export function sessionExists(
  session: string,
  runner: TmuxRunner = defaultRunner,
): boolean {
  const r = runner(["has-session", "-t", `=${session}`]);
  return r.status === 0;
}

/**
 * Create a detached session if it doesn't exist. The first window is named
 * `_devhq` and is a placeholder shell so the session has somewhere to live
 * even after every agent window is closed.
 */
export function ensureSession(
  session: string,
  runner: TmuxRunner = defaultRunner,
): void {
  if (sessionExists(session, runner)) return;
  const r = runner([
    "new-session",
    "-d",
    "-s",
    session,
    "-n",
    "_devhq",
  ]);
  if (r.status !== 0) {
    throw new DevhqError(
      `Failed to create tmux session "${session}": ${stderrOrUnknown(r)}`,
      "TMUX_NEW_SESSION_FAILED",
    );
  }
}

/** Every session and window on the tmux server, read in one call. */
export interface TmuxSnapshot {
  sessions: ReadonlySet<string>;
  /** windowKey(session, window) for each window. */
  windows: ReadonlySet<string>;
}

/** Session names can't hold ":", so this pair is unambiguous. */
export function windowKey(session: string, windowName: string): string {
  return `${session}:${windowName}`;
}

/**
 * Whether tmux's complaint says positively that there is nothing to find:
 * no server behind its socket ("no server running on …", tmux 3.6a's word
 * for a stale socket), no socket at all ("error connecting to … (No such
 * file or directory)"), no such session, or a server with no session at all
 * ("no current target": every command says it then, since tmux finds its
 * current session before its target, and there is none). That last is the
 * moment between a server's last session ending and the server exiting, or
 * a server kept with none (`exit-empty off`). Any other failure, a socket it
 * may not open or a tmux that couldn't be started included, is no answer.
 */
export function saysNothingThere(stderr: string | undefined): boolean {
  return /^(no server running on |error connecting to .* \(No such file or directory\)$|can't find session|no current target$)/m.test(stderr ?? "");
}

/** How many times allWindows asks again a server that went while it answered, and how long it waits before each. */
const ASK_GONE_AGAIN = { times: 5, waitMs: 10 };

/** tmux's words when its server goes while answering: as it exits once its last session has ended, or as it dies. */
const wentWhileAnswering = (r: SpawnSyncReturns<string>): boolean =>
  !r.error && r.status !== 0 && /^server exited unexpectedly$/m.test(r.stderr ?? "");

/**
 * Every window on the tmux server, each as the values of `fields` (tmux
 * formats such as `#{window_name}`); the last field takes the rest of its
 * line. Only tmux saying nothing is there (saysNothingThere) means no
 * windows; any other failure throws, since "couldn't tell" is not "gone".
 * A server asked as it exits (its last session just ended) may go while
 * it answers, which says nothing either way, so it is asked again, and the
 * answer that comes once it has gone decides.
 */
export function allWindows(fields: string[], runner: TmuxRunner = defaultRunner): string[][] {
  const args = ["list-windows", "-a", "-F", fields.join("\t")];
  let r = runner(args);
  for (let again = 0; again < ASK_GONE_AGAIN.times && wentWhileAnswering(r); again++) {
    Bun.sleepSync(ASK_GONE_AGAIN.waitMs);
    r = runner(args);
  }
  if (r.error || r.status !== 0) {
    if (!r.error && saysNothingThere(r.stderr)) return [];
    throw new DevhqError(`tmux list-windows failed: ${r.error?.message ?? stderrOrUnknown(r)}`, "TMUX_LIST_FAILED");
  }
  return r.stdout
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const parts = line.split("\t");
      return [...parts.slice(0, fields.length - 1), parts.slice(fields.length - 1).join("\t")];
    });
}

/** What exists on the tmux server right now (see allWindows for when that's nothing). */
export function tmuxSnapshot(runner: TmuxRunner = defaultRunner): TmuxSnapshot {
  const sessions = new Set<string>();
  const windows = new Set<string>();
  for (const [session, window] of allWindows(["#{session_name}", "#{window_name}"], runner)) {
    sessions.add(session);
    windows.add(windowKey(session, window));
  }
  return { sessions, windows };
}

export function windowExists(
  session: string,
  windowName: string,
  runner: TmuxRunner = defaultRunner,
): boolean {
  if (!sessionExists(session, runner)) return false;
  const r = runner([
    "list-windows",
    "-t",
    `=${session}`,
    "-F",
    "#W",
  ]);
  if (r.status !== 0) return false;
  return r.stdout
    .split("\n")
    .map((l) => l.trim())
    .includes(windowName);
}

/**
 * Create a new window in `session` named `windowName`, with cwd=`cwd`. The
 * window starts with the user's default shell and `command` is sent as a
 * separate `send-keys` so we get the user's full shell environment.
 *
 * If a window with the same name already exists this throws — caller decides
 * whether to kill-and-recreate or pick a different name.
 */
export function newWindow(
  opts: { session: string; windowName: string; cwd: string },
  runner: TmuxRunner = defaultRunner,
): void {
  if (windowExists(opts.session, opts.windowName, runner)) {
    throw new DevhqError(
      `tmux window "${opts.windowName}" already exists in session "${opts.session}"`,
      "TMUX_WINDOW_EXISTS",
    );
  }
  const r = runner([
    "new-window",
    "-t",
    `=${opts.session}`,
    "-n",
    opts.windowName,
    "-c",
    opts.cwd,
  ]);
  if (r.status !== 0) {
    throw new DevhqError(
      `Failed to create tmux window "${opts.windowName}": ${stderrOrUnknown(r)}`,
      "TMUX_NEW_WINDOW_FAILED",
    );
  }
}

/**
 * Send a literal command line + Enter to the named window. Used to launch
 * `claude` inside a freshly-created window. The string is passed as one
 * argument to tmux send-keys, which handles escaping internally.
 */
export function sendKeys(
  opts: { session: string; windowName: string; line: string },
  runner: TmuxRunner = defaultRunner,
): void {
  const r = runner([
    "send-keys",
    "-t",
    `=${opts.session}:=${opts.windowName}`,
    opts.line,
    "Enter",
  ]);
  if (r.status !== 0) {
    throw new DevhqError(
      `tmux send-keys to ${opts.session}:${opts.windowName} failed: ${stderrOrUnknown(r)}`,
      "TMUX_SEND_KEYS_FAILED",
    );
  }
}

/** Set an option on one window: one of tmux's own, or a user option (`@name`) holding any string. */
export function setWindowOption(
  opts: { session: string; windowName: string; option: string; value: string },
  runner: TmuxRunner = defaultRunner,
): void {
  const r = runner(["set-option", "-w", "-t", `=${opts.session}:=${opts.windowName}`, opts.option, opts.value]);
  if (r.status !== 0) {
    throw new DevhqError(
      `tmux set-option ${opts.option} on ${opts.session}:${opts.windowName} failed: ${stderrOrUnknown(r)}`,
      "TMUX_SET_OPTION_FAILED",
    );
  }
}

export function killWindow(
  session: string,
  windowName: string,
  runner: TmuxRunner = defaultRunner,
): boolean {
  if (!windowExists(session, windowName, runner)) return false;
  const r = runner([
    "kill-window",
    "-t",
    `=${session}:=${windowName}`,
  ]);
  return r.status === 0;
}

/**
 * Kill an entire session. Used on `agent stop` now that each TAR owns its
 * session — killing just the agent window would leave the `_devhq`
 * placeholder session behind.
 */
export function killSession(
  session: string,
  runner: TmuxRunner = defaultRunner,
): boolean {
  if (!sessionExists(session, runner)) return false;
  const r = runner(["kill-session", "-t", `=${session}`]);
  return r.status === 0;
}

/**
 * Capture the current visible buffer of a window. Used for `devhq agent
 * logs <slug>` to give the user a quick peek without attaching. Returns
 * empty string if the window is gone.
 */
export function capturePane(
  session: string,
  windowName: string,
  runner: TmuxRunner = defaultRunner,
): string {
  if (!windowExists(session, windowName, runner)) return "";
  try {
    return captureWindow({ session, windowName }, runner);
  } catch {
    return "";
  }
}

/**
 * A window's screen as text, wrapped lines joined, with `lines` of history
 * above it. Throws when tmux can't answer, rather than reading as empty.
 */
export function captureWindow(
  opts: { session: string; windowName: string; lines?: number },
  runner: TmuxRunner = defaultRunner,
): string {
  const history = opts.lines ? ["-S", `-${opts.lines}`] : [];
  const r = runner(["capture-pane", "-t", `=${opts.session}:=${opts.windowName}`, "-p", "-J", ...history]);
  if (r.status !== 0) {
    throw new DevhqError(
      `tmux capture-pane of ${opts.session}:${opts.windowName} failed: ${stderrOrUnknown(r)}`,
      "TMUX_CAPTURE_FAILED",
    );
  }
  return r.stdout;
}

export function listWindows(
  session: string,
  runner: TmuxRunner = defaultRunner,
): string[] {
  if (!sessionExists(session, runner)) return [];
  const r = runner([
    "list-windows",
    "-t",
    `=${session}`,
    "-F",
    "#W",
  ]);
  if (r.status !== 0) return [];
  return r.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

function stderrOrUnknown(r: SpawnSyncReturns<string>): string {
  return (r.stderr || "").trim() || `(exit ${r.status})`;
}
