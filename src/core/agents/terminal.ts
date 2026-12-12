/**
 * The terminal layer (design §5.1): where an agent's program runs, how devhq
 * finds it again, and what its machine reports about it. Two backends
 * implement it, hc (terminal-hc.ts) and a reduced tmux (terminal-tmux.ts) for
 * a machine without hc, and both pass one contract suite
 * (tests/terminal-contract.ts).
 *
 * Where this differs from the design's text, the real hc forced it:
 * - `BlockedKind` includes "auth": hc's schema lists permission, question or
 *   auth for a blocked status.
 * - `machines()` reports hc's four line states, not two: a machine that is
 *   connecting or needs a login again isn't unreachable.
 * - Events carry hc's `seq`, which only rises across the whole core, and the
 *   stream also yields the snapshot hc opens it with and its heartbeats, so
 *   a supervisor can hold a cursor and see a stream that went quiet.
 * - The stream carries hc's turn count as it rises, so a supervisor knows
 *   which turn a done finished without asking hc again afterwards, when the
 *   agent may have moved on.
 * - A finished terminal, and its exit event, carry hc's word for why it
 *   ended and the signal, so a supervisor can tell a kill from an exit and
 *   both from a terminal its machine lost.
 */
import { DevhqError } from "../../ui";
import type { AttachAsk, Attachment, AttachSink } from "./hc-attach";

export type Machine = string | null;                  // null = home; else an hc machine name
export interface TerminalRef { machine: Machine; id: string }
export type TerminalStatus = "working" | "idle" | "done" | "blocked" | "error" | "unknown";
export type BlockedKind = "question" | "permission" | "auth";

export interface TerminalFacts {
  ref: TerminalRef;
  state: "live" | "finished";
  status: TerminalStatus;                             // "unknown" when the program reports nothing
  blockedKind: BlockedKind | null;                    // hc's status.kind, when it reports one
  message: string | null;                             // hc's status.msg, verbatim
  statusAt: number | null;                            // epoch ms
  app: string | null;                                 // "claude-code", "antigravity", …
  turn: number;
  pid: number | null;
  foregroundPid: number | null;
  // The program in its foreground, as the OS names it, and its argv; null when the backend can't say
  foreground: { name: string; argv: string[] } | null;
  startedAt: number | null;                           // epoch ms; null when the backend can't say
  // Where its program works now: its foreground program's folder when the backend says (hc's foreground.cwd), else the
  // folder it started in. Every session's and adopted run's folder comes from it, so a terminal opened in ~ that runs an
  // agent in a project is that project's: its workspace, ticket and transcripts are found by it.
  cwd: string;
  labels: Record<string, string>;
  /** Explicit terminal name (`hc run --name`), when set. */
  name?: string;
  /** Live terminal OSC title reported by hc, when set. */
  title?: string;
  exitCode: number | null;
  // Why it ended, in hc's words: exited, killed, signaled, holder_lost, server_stop, …
  // null while live, or when the backend can't say.
  exitReason: string | null;
  exitSignal: number | null;
  finishedAt: number | null;                          // epoch ms; null while live, or when the backend can't say
}

export interface RunSpec {
  machine: Machine;
  argv: string[];                                     // never a shell string
  cwd: string;
  env?: Record<string, string>;
  unset?: string[];                                   // gone from its environment, whatever the backend's has
  labels: Record<string, string>;                     // devhq.run, devhq.ws, devhq.ticket, where
  name?: string;                                      // "devbox-claude-devhq-42"
}

export type TerminalEvent =
  | { kind: "status"; ref: TerminalRef; seq: number; status: TerminalStatus; blockedKind: TerminalFacts["blockedKind"]; message: string | null; at: number }
  | { kind: "exit"; ref: TerminalRef; seq: number; exitCode: number | null; exitReason: string | null; exitSignal: number | null; at: number }
  // Its turn count rose to `turn`: the status just left working (hc counts a turn each time it does).
  | { kind: "turn"; ref: TerminalRef; seq: number; turn: number }
  // What matches, when the stream opens and again in place of events dropped while the consumer fell behind. It
  // replaces all the consumer held: a terminal it held that isn't here has left (ended, removed or stopped matching).
  // Later events have a higher seq.
  | { kind: "snapshot"; seq: number; terminals: TerminalFacts[] }
  | { kind: "heartbeat"; seq: number };

export type TerminalBackendId = "hc" | "herdr" | "tmux";

export interface TerminalCapabilities {
  status: boolean;
  machines: boolean;
  events: boolean;
  attach: boolean;
  manageHosts: boolean;
  daemonControl: boolean;
}

export interface MachineInfo {
  name: string;
  state: "connected" | "connecting" | "needs_login" | "unreachable";
}

export interface DaemonStatus {
  running: boolean;
  version: string | null;
  homeHost: string | null;
  detail?: string | null;
}

export interface MachineDetail extends MachineInfo {
  host?: string | null;
  target?: string | null;
  version?: string | null;
  home?: boolean;
}

export interface ShellRunSpec {
  machine: Machine;
  cwd?: string;
  name?: string;
  labels?: Record<string, string>;
}

export interface TerminalPutFileSpec {
  filename: string;
  bytes: Uint8Array;
}

export interface TerminalPutFileResult {
  path: string;
  bytes?: number;
}

export interface TerminalHostControl {
  daemonStatus?(signal?: AbortSignal): Promise<DaemonStatus>;
  machineDetails?(signal?: AbortSignal): Promise<MachineDetail[]>;
  daemonAction?(action: "start" | "restart", signal?: AbortSignal): Promise<{ ok: boolean; detail?: string; error?: string }>;
  addMachine?(
    spec: { target: string; name?: string },
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; machine?: MachineDetail; needsInteractiveAuth?: boolean; hint?: string; error?: string }>;
  updateMachine?(name: string, signal?: AbortSignal): Promise<{ ok: boolean; detail?: string; error?: string }>;
  renameMachine?(name: string, nextName: string, signal?: AbortSignal): Promise<{ ok: boolean; error?: string }>;
  removeMachine?(name: string, signal?: AbortSignal): Promise<{ ok: boolean; error?: string }>;
  launchInteractiveHostCommand?(args: { kind: "login" | "add"; targetOrName: string; name?: string }): Promise<TerminalRef>;
}

export interface Terminal {
  readonly id: TerminalBackendId;
  readonly label: string;
  readonly can: TerminalCapabilities;
  run(spec: RunSpec): Promise<TerminalRef>;           // always started to outlive its parent
  /** Optional plain-shell launcher (uses the target machine's own shell & home when cwd is omitted). */
  runShell?(spec: ShellRunSpec): Promise<TerminalRef>;
  /** Optional file transfer beside a live terminal on its machine (e.g. `hc put` for pasted images). */
  putFile?(ref: TerminalRef, file: TerminalPutFileSpec, signal?: AbortSignal): Promise<TerminalPutFileResult>;
  /**
   * Optional: set one label on a live terminal, or remove it with null (hc: `hc label <t> key=value`). A backend that
   * keeps no labels it can change after a run (tmux) leaves it out, so a caller asks for it before offering the change.
   */
  setLabel?(ref: TerminalRef, key: string, value: string | null): Promise<void>;
  // get, list and machines take a signal: when it aborts, a call under way ends at once, with what it
  // started, and throws (hc: HC_ABORTED). tmux answers at once and needs none.
  get(ref: TerminalRef, signal?: AbortSignal): Promise<TerminalFacts | null>;      // null = gone. A failed read throws: no answer is not "gone"
  // The live terminals; machine omitted = every machine, like "*". A finished one may be left out
  // (hc's listing is live only), so get tells a finished terminal from a gone one.
  list(q: { machine?: Machine | "*"; labels?: Record<string, string> }, signal?: AbortSignal): Promise<TerminalFacts[]>;
  read(ref: TerminalRef, o?: { lines?: number }): Promise<{ text: string; complete: boolean }>;
  kill(ref: TerminalRef): Promise<void>;              // the whole tree; idempotent
  attachArgv(ref: TerminalRef): string[];             // what a person runs: ["hc","attach","workstation/t3"]
  events?(q: { labels?: Record<string, string> }, signal: AbortSignal): AsyncIterable<TerminalEvent>;
  machines?(signal?: AbortSignal): Promise<MachineInfo[]>;
  // Peek's terminal (ui-spec 2.6.1): a viewer of the terminal that carries his keys while he holds it. hc can;
  // tmux can't, so a session in tmux has no Type here (T8). Along with Chrome Canvas's explicit Send (#48),
  // its passKeys is the only user-driven input devhq sends to a live terminal.
  attach?(ref: TerminalRef, ask: AttachAsk, sink: AttachSink): Promise<Attachment>;
  /** Optional read-only (Phase 1) and mutating (Phase 2) host/daemon controls advertised via `can.daemonControl` / `can.manageHosts`. */
  hostControl?: TerminalHostControl;
  // send: called only by the localhost Chrome Canvas bridge on explicit user Send click (#48);
  // interrupt: kept for v2.x, with no caller in v2.0 (#23).
  send(ref: TerminalRef, text: string): Promise<"sent" | "blocked" | "gone">;
  // The answer to a blocked agent's prompt, only on his explicit click (blocked-respond.ts): named keys pressed
  // (`hc keys`), or text typed past the prompt (`hc send --force`). send above never forces (#48); these exist so
  // that a blocked prompt is answered on purpose, never as a side effect of a send. A backend whose programs never
  // report `blocked` (tmux) has neither.
  pressKeys?(ref: TerminalRef, keys: readonly string[]): Promise<"sent" | "gone">;
  sendForce?(ref: TerminalRef, text: string): Promise<"sent" | "gone">;
  interrupt(ref: TerminalRef): Promise<void>;
}

/**
 * The keys a blocked prompt's answer may press: hc's names for menu moves and
 * confirmations, and one letter or digit (a `[y/n]` answer). Nothing that
 * types a line or a control sequence beyond ctrl+c.
 */
export const PROMPT_KEY_NAMES = ["enter", "esc", "tab", "up", "down", "left", "right", "space", "backspace", "ctrl+c"] as const;
export const MAX_PROMPT_KEYS = 16;
export const MAX_PROMPT_TEXT = 4_000;

const isPromptKey = (k: string): boolean => (PROMPT_KEY_NAMES as readonly string[]).includes(k) || /^[a-zA-Z0-9]$/.test(k);

/** `keys` as a blocked prompt's answer may press them, or a USAGE refusal naming the first that can't be. */
export function promptKeys(keys: readonly unknown[]): string[] {
  if (keys.length === 0) throw new DevhqError("Say which keys to press.", "USAGE", { field: "keys" });
  if (keys.length > MAX_PROMPT_KEYS) throw new DevhqError(`At most ${MAX_PROMPT_KEYS} keys at once, not ${keys.length}.`, "USAGE", { field: "keys" });
  const bad = keys.find((k) => typeof k !== "string" || !isPromptKey(k));
  if (bad !== undefined) {
    throw new DevhqError(`${JSON.stringify(bad)} isn't a key a prompt's answer presses: ${PROMPT_KEY_NAMES.join(", ")}, or one letter or digit.`, "USAGE", { field: "keys" });
  }
  return keys as string[];
}

/** Text typed past a blocked prompt, or a USAGE refusal: never empty, never longer than MAX_PROMPT_TEXT. */
export function promptText(text: unknown): string {
  const t = typeof text === "string" ? text.trim() : "";
  if (t === "") throw new DevhqError("Write the answer before sending it.", "USAGE", { field: "text" });
  if (t.length > MAX_PROMPT_TEXT) throw new DevhqError(`An answer is at most ${MAX_PROMPT_TEXT} characters, not ${t.length}.`, "USAGE", { field: "text" });
  return t;
}

/** The label that ties a terminal to its run: the durable key, since ids across a core restart are untested. */
export const RUN_LABEL = "devhq.run";

/** Labels identifying special devhq-launched terminals (orchestrators, interactive host auth). */
export const ROLE_LABEL = "devhq.role";
export const PROJECT_LABEL = "devhq.project";
export const ORCHESTRATOR_ROLE = "orchestrator";
export const HOST_AUTH_ROLE = "host-auth";

/** Whether a terminal carries devhq's per-project orchestrator role label. */
export const isOrchestratorTerminal = (t: Pick<TerminalFacts, "labels"> | null | undefined): boolean =>
  t?.labels[ROLE_LABEL] === ORCHESTRATOR_ROLE;

/** Whether a terminal carries devhq's interactive host-auth role label (`hc machine login` / `add`). */
export const isHostAuthTerminal = (t: Pick<TerminalFacts, "labels"> | null | undefined): boolean =>
  t?.labels[ROLE_LABEL] === HOST_AUTH_ROLE;

/** The project a terminal's `devhq.project` label maps it to, whoever set it (an orchestrator's launch, or a chat mapped by hand), or null. */
export const projectLabelOf = (t: Pick<TerminalFacts, "labels"> | null | undefined): string | null => t?.labels[PROJECT_LABEL]?.trim() || null;

/** The project a per-project orchestrator terminal serves, or null. */
export const orchestratorProjectOf = (t: Pick<TerminalFacts, "labels"> | null | undefined): string | null =>
  isOrchestratorTerminal(t) ? projectLabelOf(t) : null;

/** Whether `labels` carries every one of `want`. */
export function carriesLabels(labels: Record<string, string>, want: Record<string, string> = {}): boolean {
  return Object.entries(want).every(([k, v]) => labels[k] === v);
}

/** Whether a terminal on `machine` is among those `q` asks for. */
export function onMachine(machine: Machine, q: Machine | "*" | undefined): boolean {
  return q === undefined || q === "*" || q === machine;
}

/**
 * A run needs a program: with an empty argv, hc and tmux alike would start
 * a shell. Both backends may start it through `env -u N… -- K=V… argv…`,
 * which reads no option after `--` but takes any word holding "=" for a
 * variable, so a program named so is refused, as is a name to set or unset
 * that isn't a variable's (it would set another variable, or be typed into
 * a shell as code).
 */
export function requireProgram(spec: RunSpec): void {
  if (spec.argv.length === 0 || spec.argv[0] === "") {
    throw new DevhqError("A run needs a program to start, and this one's argv is empty.", "RUN_NO_PROGRAM");
  }
  if (spec.argv[0].includes("=")) {
    throw new DevhqError(`A program's name can't hold "=": env(1) would take ${JSON.stringify(spec.argv[0])} for a variable.`, "RUN_BAD_PROGRAM");
  }
  const bad = [...Object.keys(spec.env ?? {}), ...(spec.unset ?? [])].find((name) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name));
  if (bad !== undefined) {
    throw new DevhqError(`${JSON.stringify(bad)} isn't an environment variable's name: letters, digits and _, not starting with a digit.`, "RUN_BAD_ENV");
  }
}

/** Thrown by an action on a terminal that no longer exists (a read, say), where "gone" has no other answer. */
export function terminalGone(ref: TerminalRef, backend: Terminal["id"]): DevhqError {
  const where = ref.machine ? ` on ${ref.machine}` : "";
  const label = backend === "hc" || backend === "herdr" ? "Herdr" : backend;
  return new DevhqError(`Terminal ${ref.id}${where} is gone.`, "TERMINAL_GONE", {
    why: `${label} has no terminal by that id any more: it was removed, or the id belongs to a core that restarted.`,
  });
}

/** Whether two refs name the same terminal. */
export function sameRef(a: TerminalRef, b: TerminalRef): boolean {
  return a.id === b.id && a.machine === b.machine;
}

/**
 * Which of `terminals` is a run's: the one carrying its `devhq.run` label
 * (the live one, if a relaunch reused it), else the one at its recorded ref.
 * Ids may not survive a core restart, so a terminal at the ref that carries
 * another run's label is someone else's, not this run's. One at the ref with
 * no run label at all is accepted: that's a session devhq adopted rather
 * than started. An adopted run has no label of its own (`id` null), so it
 * is found by its ref alone.
 */
export function matchRun(
  terminals: readonly TerminalFacts[],
  run: { id: string | null; ref: TerminalRef | null },
): TerminalFacts | null {
  const labelled = run.id === null ? [] : terminals.filter((t) => t.labels[RUN_LABEL] === run.id);
  if (labelled.length > 0) return labelled.find((t) => t.state === "live") ?? labelled[0];
  const ref = run.ref;
  const byId = ref ? terminals.find((t) => sameRef(t.ref, ref)) : undefined;
  const owner = byId?.labels[RUN_LABEL];
  return byId && (owner === undefined || owner === run.id) ? byId : null;
}

/**
 * A run's terminal, asked of its backend: by label first, then at its ref
 * (see matchRun). Once `signal` aborts, the call under way ends and it asks
 * nothing more, and throws.
 */
export async function findRun(
  terminal: Terminal,
  run: { id: string | null; ref: TerminalRef | null },
  signal?: AbortSignal,
): Promise<TerminalFacts | null> {
  if (run.id !== null) {
    const labelled = await terminal.list({ machine: run.ref?.machine ?? "*", labels: { [RUN_LABEL]: run.id } }, signal);
    const found = matchRun(labelled, run);
    if (found) return found;
  }
  if (!run.ref) return null;
  signal?.throwIfAborted();
  const byId = await terminal.get(run.ref, signal);
  return byId ? matchRun([byId], run) : null;
}
