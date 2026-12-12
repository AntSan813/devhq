/**
 * Stand-in `tmux`: a stateful server with sessions, windows and panes that
 * really run what devhq types into them.
 *
 * The part that matters is the pane's environment. A real pane gets the tmux
 * *server's* environment, captured when the server started, not that of the
 * client that created the window. So against an already-running server, a
 * devhq under a scratch HOME types into a pane whose HOME is the real one.
 * The fixture's `server.env` models that server; without one, the first
 * `new-session` starts a server with the client's environment, as tmux does.
 *
 * The pane's shell behaves as a person's interactive one does, which is
 * what devhq types into. The first `send-keys <line> Enter` starts it in the
 * window's folder, detached, its output going to the pane's log (what
 * `capture-pane` prints): a bash that runs the line and then waits at its
 * prompt. A line that execs replaces the shell, so the pane ends when the
 * program does; one that exits ends it then. But, as in an interactive
 * shell, a failed `exec` (no such program) leaves the shell at its prompt
 * and the pane live: bash runs with execfail, which non-interactive shells
 * lack. Keys typed once the shell is going are recorded as typed into it.
 *
 * When the pane's shell has ended (it exited, or a signal ended it), the
 * pane is dead: with the window's `remain-on-exit` on, the window stays
 * (`#{pane_dead}` 1, `#{pane_dead_status}` the exit status, empty after a
 * signal that left none); otherwise the window closes, and a session left
 * with no window ends.
 *
 * `set-option -w` keeps window options, user ones (`@name`, read back as
 * `#{@name}`) included.
 *
 * Errors are tmux's own words, bare on stderr ("can't find session: x",
 * "no server running on <socket>"), since devhq tells absence from failure
 * by them (core/tmux.ts saysNothingThere).
 *
 * Fixture (tmux.json): { installed?: boolean, server?: { env: Record<string,string> },
 *   fail?: string }   fail: every call but -V fails, printing it, as a server that can't answer
 */
import { spawn } from "child_process";
import { appendFileSync, mkdirSync, openSync, readFileSync, existsSync, rmSync } from "fs";
import { join } from "path";
import { die, fixture, isAlive, readState, record, standinDir, writeState } from "./lib";

export interface TmuxFixture {
  installed?: boolean;
  server?: { env: Record<string, string> };
  fail?: string;
}

export interface TmuxWindow {
  index: number;
  name: string;
  cwd: string;
  /** The pane's process, leading its process group, once a typed line has started its shell. */
  pid: number | null;
  log: string;
  /** Where the pane's process writes the shell's exit status as it ends. */
  exitFile: string;
  options: Record<string, string>;
}

export interface TmuxState {
  server: { env: Record<string, string> } | null;
  sessions: Record<string, { windows: TmuxWindow[] }>;
}

const EMPTY: TmuxState = { server: null, sessions: {} };

/** What a server started by this client would carry over from it. */
function serverEnvFrom(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && /^(HOME|PATH|USER|LOGNAME|SHELL|LANG|LC_\w+|TMPDIR|DEVHQ_\w+)$/.test(k)) out[k] = v;
  }
  return out;
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
}

const unEq = (s: string) => (s.startsWith("=") ? s.slice(1) : s);

/** Refuse as tmux does: its bare message on stderr, exit 1. */
function refuse(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

/** `=S` or `=S:=W` → names. */
function parseTarget(target: string | undefined): { session: string; window?: string } {
  if (!target) die("tmux", "no target given");
  const [s, w] = target.split(":");
  return { session: unEq(s), window: w === undefined ? undefined : unEq(w) };
}

function findWindow(state: TmuxState, target: string | undefined): { session: string; window: TmuxWindow } {
  const t = parseTarget(target);
  const session = state.sessions[t.session];
  if (!session) refuse(`can't find session: ${t.session}`);
  const matches = session.windows.filter((w) => w.name === t.window);
  if (matches.length === 0) refuse(`can't find window: ${t.window}`);
  if (matches.length > 1) refuse(`more than one window: ${t.window}`);
  return { session: t.session, window: matches[0] };
}

/** The pane's exit status once its shell (or what it exec'd) has ended, "" if a signal ended it first; null while it runs. */
function deadStatus(w: TmuxWindow): string | null {
  if (existsSync(w.exitFile)) return readFileSync(w.exitFile, "utf8").trim();
  return w.pid !== null && !isAlive(w.pid) ? "" : null;
}

function format(fmt: string, session: string, w: TmuxWindow): string {
  const dead = deadStatus(w);
  return fmt
    .replaceAll("#{session_name}", session)
    .replaceAll("#{window_name}", w.name)
    .replaceAll("#{window_index}", String(w.index))
    .replaceAll("#{pane_pid}", String(w.pid ?? ""))
    .replaceAll("#{pane_dead}", dead === null ? "0" : "1")
    .replaceAll("#{pane_dead_status}", dead ?? "")
    .replaceAll("#S", session)
    .replaceAll("#W", w.name)
    .replaceAll("#I", String(w.index))
    // Last, so nothing above rewrites the text an option holds: tmux prints it as it is.
    .replace(/#\{(@[^}]+)\}/g, (_, name: string) => w.options[name] ?? "");
}

function newWindow(session: string, windows: TmuxWindow[], name: string, cwd: string): TmuxWindow {
  const dir = join(standinDir(), "tmux-panes");
  mkdirSync(dir, { recursive: true });
  const index = windows.reduce((max, w) => Math.max(max, w.index + 1), 0);
  const base = join(dir, `${session}--${index}`);
  return { index, name, cwd, pid: null, log: `${base}.log`, exitFile: `${base}.exit`, options: {} };
}

/** Close the windows whose pane is dead without remain-on-exit, and the sessions they leave empty. */
function closeDeadPanes(state: TmuxState): boolean {
  let changed = false;
  for (const [name, s] of Object.entries(state.sessions)) {
    const open = s.windows.filter((w) => deadStatus(w) === null || w.options["remain-on-exit"] === "on");
    if (open.length === s.windows.length) continue;
    changed = true;
    s.windows = open;
    if (open.length === 0) delete state.sessions[name];
  }
  return changed;
}

/** Hang up the pane's process group, as closing a window does. */
function hangUp(w: TmuxWindow): void {
  if (!isAlive(w.pid)) return;
  try {
    process.kill(-w.pid!, "SIGHUP");
  } catch {
    // Already gone.
  }
}

export function main(args: string[]): void {
  record("tmux", args);
  const fx = fixture<TmuxFixture>("tmux", {});
  if (fx.fail && args[0] !== "-V") refuse(fx.fail);
  const state = readState<TmuxState>("tmux", EMPTY);
  if (!state.server && fx.server) state.server = fx.server;
  const verb = args[0];
  const save = () => writeState("tmux", state);
  if (closeDeadPanes(state)) save();

  switch (verb) {
    case "-V":
      if (fx.installed === false) die("tmux", "not installed (stand-in)", 127);
      console.log("tmux 3.4 (stand-in)");
      return;

    case "has-session": {
      const { session } = parseTarget(flag(args, "-t"));
      process.exit(state.sessions[session] ? 0 : 1);
    }

    case "new-session": {
      const name = flag(args, "-s");
      if (!name) die("tmux", "new-session needs -s in the stand-in");
      if (state.sessions[name]) refuse(`duplicate session: ${name}`);
      if (!state.server) state.server = { env: serverEnvFrom(process.env) };
      state.sessions[name] = { windows: [] };
      state.sessions[name].windows.push(newWindow(name, [], flag(args, "-n") ?? "0", flag(args, "-c") ?? process.cwd()));
      save();
      return;
    }

    case "new-window": {
      const { session } = parseTarget(flag(args, "-t"));
      const s = state.sessions[session];
      if (!s) refuse(`can't find session: ${session}`);
      // tmux allows two windows with one name; targeting one by name then fails.
      s.windows.push(newWindow(session, s.windows, flag(args, "-n") ?? String(s.windows.length), flag(args, "-c") ?? process.cwd()));
      save();
      return;
    }

    case "list-windows": {
      const fmt = flag(args, "-F") ?? "#I: #W";
      const sessions = args.includes("-a")
        ? Object.keys(state.sessions)
        : [parseTarget(flag(args, "-t")).session];
      if (!args.includes("-a") && !state.sessions[sessions[0]]) refuse(`can't find session: ${sessions[0]}`);
      if (args.includes("-a") && Object.keys(state.sessions).length === 0) refuse(`no server running on ${join(standinDir(), "tmux-default")}`);
      for (const s of sessions) for (const w of state.sessions[s].windows) console.log(format(fmt, s, w));
      return;
    }

    case "send-keys": {
      const target = flag(args, "-t");
      const { window } = findWindow(state, target);
      const keys = args.slice(args.indexOf("-t") + 2);
      const enter = keys.at(-1) === "Enter";
      const text = (enter ? keys.slice(0, -1) : keys).join("");
      if (deadStatus(window) !== null) {
        // A dead pane takes no input.
        record("tmux", args, { typed: text, into: target, dead: true });
        return;
      }
      if (window.pid !== null || !enter) {
        record("tmux", args, { typed: text, into: target });
        appendFileSync(window.log, `[typed] ${text}\n`);
        return;
      }
      const out = openSync(window.log, "a");
      const env = {
        ...state.server!.env,
        PATH: state.server!.env.PATH ?? process.env.PATH ?? "",
        DEVHQ_STANDIN_DIR: standinDir(),
        TMUX: "stand-in",
      };
      // The outer sh stands for the pane: it records how its shell ended, as tmux does for a dead pane. The
      // shell runs the line, then sits at its prompt; execfail keeps it there after an exec that failed.
      rmSync(window.exitFile, { force: true });
      const pane = 'bash --noprofile --norc -O execfail -c "$1"; echo $? > "$2"';
      const atPrompt = "while :; do sleep 3600; done";
      const child = spawn("sh", ["-c", pane, "pane", `${text}\n${atPrompt}`, window.exitFile], {
        cwd: window.cwd,
        env,
        detached: true,
        stdio: ["ignore", out, out],
      });
      child.unref();
      window.pid = child.pid ?? null;
      save();
      return;
    }

    case "set-option": {
      if (!args.includes("-w")) die("tmux", "the stand-in sets only window options (-w)");
      const { window } = findWindow(state, flag(args, "-t"));
      const [name, value] = args.slice(args.indexOf("-t") + 2);
      if (name === undefined || value === undefined) die("tmux", "set-option needs an option and a value");
      window.options[name] = value;
      save();
      return;
    }

    case "kill-window": {
      const { session, window } = findWindow(state, flag(args, "-t"));
      hangUp(window);
      const s = state.sessions[session];
      s.windows = s.windows.filter((w) => w !== window);
      // The last window closing ends its session.
      if (s.windows.length === 0) delete state.sessions[session];
      save();
      return;
    }

    case "kill-session": {
      const { session } = parseTarget(flag(args, "-t"));
      const s = state.sessions[session];
      if (!s) refuse(`can't find session: ${session}`);
      for (const w of s.windows) hangUp(w);
      delete state.sessions[session];
      save();
      return;
    }

    case "capture-pane": {
      const { window } = findWindow(state, flag(args, "-t"));
      if (existsSync(window.log)) process.stdout.write(readFileSync(window.log, "utf8"));
      return;
    }

    case "attach-session":
      // A person's terminal; nothing to impersonate beyond the record.
      return;

    default:
      die("tmux", `unknown command: ${verb} (stand-in)`);
  }
}
