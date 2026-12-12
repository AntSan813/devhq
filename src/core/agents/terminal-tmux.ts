/**
 * The reduced tmux backend of the Terminal contract (design §5.1), for a
 * machine without hc. It is v1's topology over v1's helpers (core/tmux.ts):
 * each run owns the session `devhq-<id>` and runs in its window `<id>`.
 *
 * What it can't do: report status (it's always "unknown"; under tmux, status
 * comes from harness hooks), reach another machine, or stream events.
 *
 * The program is typed into the window's shell as `exec env -u <name>… --
 * <argv> || exit`, so it gets the person's own shell environment (as v1
 * launched agents), less what the launch unsets, and then *is* the pane's
 * process. Each word is quoted, and env
 * runs the first as the program after `--`, where neither env nor the
 * shell's exec can read it as an option (bash's exec would take `-c`). A
 * program env can't find ends the pane with 127; and since an interactive
 * shell outlives an exec that failed, `|| exit` ends it with exec's status
 * rather than leave a live shell no program runs in. With remain-on-exit
 * on, the pane outlives the program, dead and holding its exit status and
 * screen, which is how a run reads finished. The run's labels and launch
 * folder live in the window's `@devhq` option.
 */
import { randomUUID } from "crypto";
import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { DevhqError } from "../../ui";
import { envAssignments, shellQuote } from "../shell-line";
import {
  allWindows,
  captureWindow,
  defaultRunner,
  ensureSession,
  isTmuxInstalled,
  killSession,
  newWindow,
  sendKeys,
  sessionExists,
  setWindowOption,
  ticketSession,
  type TmuxRunner,
} from "../tmux";
import { carriesLabels, onMachine, requireProgram, terminalGone, type Machine, type RunSpec, type Terminal, type TerminalFacts, type TerminalRef } from "./terminal";

export interface TmuxTerminalOptions {
  /** Runs tmux (default: `tmux` on PATH). */
  runner?: TmuxRunner;
  /** How long kill waits after its SIGHUP, and again after its SIGTERM, before a stronger signal (default 2 s). */
  killGraceMs?: number;
}

/** What devhq keeps on a run's window. */
interface RunMeta {
  cwd: string;
  labels: Record<string, string>;
}

const META_OPTION = "@devhq";

const KILL_GRACE_MS = 2_000;
// After SIGKILL, only the kernel is left to finish: a process past this is stuck, not slow.
const KILLED_WAIT_MS = 2_000;
const POLL_MS = 25;

const FIELDS = ["#{session_name}", "#{window_name}", "#{pane_pid}", "#{pane_dead}", "#{pane_dead_status}", `#{${META_OPTION}}`];

// ── Pure ────────────────────────────────────────────────────────────────────

/** A run's id: its name (or a fresh one) in the characters a tmux target can hold. */
export function runId(name: string | undefined): string {
  return (name ?? `run-${randomUUID().slice(0, 8)}`).replace(/[^a-zA-Z0-9_-]/g, "-");
}

/** The line typed into the run's window: its program replaces the shell, with its environment; if it can't, the shell ends. */
export function execLine(spec: Pick<RunSpec, "argv" | "env" | "unset">): string {
  const unset = (spec.unset ?? []).map((name) => `-u ${shellQuote(name)} `).join("");
  const env = spec.env && Object.keys(spec.env).length ? `${envAssignments(spec.env)} ` : "";
  return `exec env ${unset}-- ${env}${spec.argv.map(shellQuote).join(" ")} || exit`;
}

/** One `list-windows` row (FIELDS) as a run's facts, or null for a window devhq didn't start. */
export function factsFromWindow([session, window, pid, dead, deadStatus, meta]: string[]): TerminalFacts | null {
  if (session !== ticketSession(window) || !meta) return null;
  let run: RunMeta;
  try {
    run = JSON.parse(meta) as RunMeta;
  } catch {
    return null;
  }
  const finished = dead === "1";
  return {
    ref: { machine: null, id: window },
    state: finished ? "finished" : "live",
    status: "unknown",
    blockedKind: null,
    message: null,
    statusAt: null,
    app: null,
    turn: 0,
    pid: !finished && pid ? Number(pid) : null,
    foregroundPid: null,
    foreground: null,
    startedAt: null,
    cwd: run.cwd,
    labels: run.labels,
    // Empty when a signal ended it.
    exitCode: finished && deadStatus !== "" ? Number(deadStatus) : null,
    // tmux keeps an exit status but not why, nor which signal, nor when.
    exitReason: null,
    exitSignal: null,
    finishedAt: null,
  };
}

/** A /proc/<pid>/stat line's state, process group and session. Its command name, in parentheses, may hold anything, so it is read past the last ")". */
export function statFields(stat: string): { state: string; pgid: number; sid: number } | null {
  const close = stat.lastIndexOf(")");
  if (close === -1) return null;
  // state ppid pgrp session …
  const [state, , pgrp, session] = stat.slice(close + 2).split(" ");
  return state && pgrp && session ? { state, pgid: Number(pgrp), sid: Number(session) } : null;
}

// ── Ending a pane's tree (edges: /proc and signals) ─────────────────────────

/**
 * The process groups with a member still running in session `sid`, from
 * /proc; null where there is no /proc to read (not Linux).
 */
function sessionGroups(sid: number): number[] | null {
  let pids: string[];
  try {
    pids = readdirSync("/proc").filter((e) => /^\d+$/.test(e));
  } catch {
    return null;
  }
  const groups = new Set<number>();
  for (const pid of pids) {
    let stat: string;
    try {
      stat = readFileSync(join("/proc", pid, "stat"), "utf8");
    } catch {
      continue; // It ended while we looked.
    }
    const f = statFields(stat);
    // A zombie has ended; it waits only for its parent to reap it.
    if (f && f.sid === sid && f.state !== "Z" && f.state !== "X") groups.add(f.pgid);
  }
  return [...groups];
}

function groupExists(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

function signalGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch {
    // It ended first.
  }
}

async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (check()) return true;
    if (Date.now() >= deadline) return false;
    await Bun.sleep(POLL_MS);
  }
}

/**
 * End the tree of a live pane whose process is `leader`. tmux starts each
 * pane's process as a session leader, so the tree is that session: the
 * program, what it started, and jobs a shell put in groups of their own,
 * which closing the pane doesn't reach (a hangup goes to the foreground
 * group only). Each group gets SIGHUP, then SIGTERM, then SIGKILL, each once
 * and a grace apart, until none is left; true once the tree is gone.
 * Without /proc, only the leader's own group can be seen. A process that
 * left the session (setsid, a daemon) is out of reach, as under hc.
 */
async function endTree(leader: number, graceMs: number): Promise<boolean> {
  const left = () => sessionGroups(leader) ?? (groupExists(leader) ? [leader] : []);
  for (const [signal, waitMs] of [["SIGHUP", graceMs], ["SIGTERM", graceMs], ["SIGKILL", KILLED_WAIT_MS]] as const) {
    const sent = new Set<number>();
    const gone = await waitFor(() => {
      const groups = left();
      for (const g of groups.filter((g) => !sent.has(g))) {
        sent.add(g);
        signalGroup(g, signal);
      }
      return groups.length === 0;
    }, waitMs);
    if (gone) return true;
  }
  return false;
}

function requireHome(machine: Machine): void {
  if (machine !== null) {
    throw new DevhqError(`tmux can't reach ${machine}: it runs agents only on this machine.`, "TERMINAL_NO_MACHINES", {
      hint: "Install Herdr to run agents on other machines.",
    });
  }
}

// ── The backend ─────────────────────────────────────────────────────────────

export function tmuxTerminal(o: TmuxTerminalOptions = {}): Terminal {
  const runner = o.runner ?? defaultRunner;
  const graceMs = o.killGraceMs ?? KILL_GRACE_MS;
  const at = (id: string) => ({ session: ticketSession(id), windowName: id });
  const target = (id: string) => `=${ticketSession(id)}:=${id}`;
  const runs = () => allWindows(FIELDS, runner).flatMap((row) => factsFromWindow(row) ?? []);

  async function get(ref: TerminalRef): Promise<TerminalFacts | null> {
    requireHome(ref.machine);
    return runs().find((t) => t.ref.id === ref.id) ?? null;
  }

  return {
    id: "tmux",
    label: "tmux",
    can: { status: false, machines: false, events: false, attach: false, manageHosts: false, daemonControl: false },

    async run(spec) {
      requireProgram(spec);
      requireHome(spec.machine);
      if (!isTmuxInstalled(runner)) {
        throw new DevhqError("tmux isn't on the PATH, and Herdr's command hc isn't either.", "TMUX_NOT_INSTALLED", {
          hint: "Install Herdr (or tmux) to run agents.",
        });
      }
      const id = runId(spec.name);
      const { session, windowName } = at(id);
      // A session devhq didn't just make may hold someone's work, and kill closes the whole session.
      if (sessionExists(session, runner)) {
        throw new DevhqError(`A tmux session ${session} already exists.`, "TMUX_WINDOW_EXISTS", {
          hint: `Look at it with 'tmux attach -t =${session}'; close it yourself if it's finished, or run under another name.`,
        });
      }
      ensureSession(session, runner);
      try {
        newWindow({ session, windowName, cwd: spec.cwd }, runner);
        setWindowOption({ session, windowName, option: "remain-on-exit", value: "on" }, runner);
        const meta: RunMeta = { cwd: spec.cwd, labels: spec.labels };
        setWindowOption({ session, windowName, option: META_OPTION, value: JSON.stringify(meta) }, runner);
        sendKeys({ session, windowName, line: execLine(spec) }, runner);
      } catch (err) {
        killSession(session, runner);
        throw err;
      }
      return { machine: null, id };
    },

    get,

    async list(q) {
      if (q.machine !== undefined && q.machine !== "*") requireHome(q.machine);
      return runs().filter((t) => onMachine(t.ref.machine, q.machine) && carriesLabels(t.labels, q.labels));
    },

    async read(ref, opts = {}) {
      if (!(await get(ref))) throw terminalGone(ref, "tmux");
      return { text: captureWindow({ ...at(ref.id), lines: opts.lines }, runner), complete: true };
    },

    /**
     * Ends the run's tree (endTree), then closes its session. A pane that is
     * already dead is only closed: its process's pid may be another's by now.
     */
    async kill(ref) {
      const facts = await get(ref);
      if (!facts) return;
      const session = ticketSession(ref.id);
      if (facts.pid !== null && !(await endTree(facts.pid, graceMs))) {
        throw new DevhqError(`${session}'s program and what it started are still running after SIGKILL.`, "TMUX_KILL_FAILED", {
          hint: `See what is left with 'ps -s ${facts.pid}'.`,
        });
      }
      killSession(session, runner);
      if (await get(ref)) throw new DevhqError(`tmux didn't close ${session}.`, "TMUX_KILL_FAILED");
    },

    attachArgv(ref) {
      const session = ticketSession(ref.id);
      return ["tmux", "attach-session", "-t", `=${session}`, ";", "select-window", "-t", target(ref.id)];
    },

    /** v2.x only: no caller in v2.0 (decision #23). tmux can't tell a prompt is waiting, so never "blocked". */
    async send(ref, text) {
      const facts = await get(ref);
      if (!facts || facts.state === "finished") return "gone";
      sendKeys({ ...at(ref.id), line: text }, runner);
      return "sent";
    },

    /** v2.x only: no caller in v2.0 (decision #23). */
    async interrupt(ref) {
      const facts = await get(ref);
      if (!facts || facts.state === "finished") return;
      const r = runner(["send-keys", "-t", target(ref.id), "C-c"]);
      if (r.status !== 0) throw new DevhqError(`tmux send-keys C-c to ${target(ref.id)} failed: ${(r.stderr ?? "").trim() || `exit ${r.status}`}`, "TMUX_SEND_KEYS_FAILED");
    },
  };
}
