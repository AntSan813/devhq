/**
 * Stand-in `hc` (herdr-core's CLI), for S1's Terminal contract suite: a
 * stateful core whose terminals are records, not processes. What a terminal
 * reports comes from the fixture, or from a test changing the state between
 * calls (tests/standins/index.ts setHcStatus); nothing really runs.
 *
 * Output shapes follow the real hc 0.1.21 (inputs/hc-get-sample.json,
 * hc-ls-sample.json, hc-schema.json, impl/verified-facts.md): JSON on stdout,
 * and `read` as text unless --json; errors as {"error":{kind,message,hint}}
 * on stderr with hc's exit codes (3 not_found, 4 machine_unknown, 9 blocked,
 * 10 status_mismatch, 11 finished). A killed terminal reads state
 * "finished", reason "killed", exit_code 129, status null; killing it again
 * prints the record and exits 0, as hc does. A terminal's `cwd` is the
 * folder it started in; where its program works now is `foreground.cwd`,
 * the same until a test moves it (moveForeground, as a shell's `cd` then
 * `claude` would). (The real hc also leaves `foreground` out of a terminal
 * it has only just started; the stand-in always has it.)
 *
 * `events` prints what the real stream does (captured 2026-11-25): a
 * snapshot line {channel:null, seq, terminals} of the matching live
 * terminals, then JSON-RPC notifications, {"jsonrpc":"2.0","method":"event",
 * "params":{type, terminal, seq, data}} for each change and
 * {"method":"heartbeat","params":{seq}} between them. Every change the core
 * makes (run, kill, a program ending, setHcStatus) is logged with the next
 * seq, and the stream follows that log until it is killed. Between
 * fallBehind and catchUp a subscriber lags: hc drops the events it would
 * have got and then sends {"method":"missed","params":{seq, terminals}}, a
 * fresh snapshot (upstream schema/README.md, "Events").
 *
 *   run --bg [--json] [--name N] [--cwd D] [--label k=v]… [--on M] [--keep] [--rm]
 *            [--no-notify] [--outlive-parent] [--] <program> [args…]
 *   get [--json] <t>          ls [--json] [--all] [--label k=v]…
 *   send [--json] [--force] [--if idle|working] [--] <t> <text>
 *   keys [--json] <t> <keys...>   recorded as {pressed, to}; changes nothing (a test sets what follows)
 *   kill [--json] <t>         read [--json] [--lines N] <t>
 *   interrupt [--json] <t>
 *   events [--json] [--terminal <t>] [--label k=v]…
 *   machine ls [--json]       --version
 *   connect                   hc's framed protocol on stdin and stdout, for Peek's terminal (connect() below)
 *   exec [--json] [--on M] [--cwd D] [--env K=V]… [--timeout S] [--] <program> [args…]
 *            runs it here for real, as hc runs it on M: in the environment the
 *            fixture gives M, and answers {code, signal, ms, stdout, stderr
 *            (base64), truncated, timed_out}, hc's ExecResult (hc-schema.json)
 *
 * Fixture (hc.json):
 *   machines?:  [{ name, state }]                  other machines, for --on and ls
 *   terminals?: [Partial<terminal>]                there before the first call
 *   screens?:   { <address>: text }                what `read` prints for those terminals
 *   run?:       { <program basename, past env -- K=V…>: { status?, screen?, exitCode? } }
 *               what a new one reports; with exitCode it ends on its own just after starting
 *   events?:    [any]                              extra lines `events` prints after its snapshot
 *   eventsThen?: "follow" | "exit"                 keep following changes (default), or end there
 *   heartbeatMs?: number                           between heartbeats (default 15000, as hc)
 *   exec?:      { <machine>: { env? } }            what `exec --on <machine>` runs with, over this process's environment
 *   fail?:      { kind, message }                  every call fails so, like a core that can't answer
 */
import { spawnSync } from "child_process";
import { statSync } from "fs";
import { basename } from "path";
import { die, fixture, readState, record, updateState, writeState } from "./lib";

export interface HcStatus {
  state: "idle" | "working" | "done" | "blocked" | "error";
  app?: string;
  kind?: "permission" | "question" | "auth" | null;
  msg?: string;
  title?: string;
}

/** terminal.get's Terminal, minus the fields devhq has no use for. */
export interface HcTerminal {
  address: string;
  argv: string[];
  cols: number;
  rows: number;
  created_ms: number;
  cwd: string;
  die_with_parent: boolean;
  exit_code: number | null;
  finished_ms: number | null;
  foreground: { argv: string[]; cwd: string; name: string; pid: number } | null;
  identity: string;
  keep: boolean;
  labels: Record<string, string>;
  name: string | null;
  notify: boolean;
  parent: string | null;
  pid: number | null;
  reason: string | null;
  reported: boolean;
  rm: boolean;
  screen: string;
  signal: number | null;
  state: "live" | "finished";
  status: HcStatus | null;
  status_ms: number | null;
  template: string | null;
  title: string;
  turn: number;
  /** A kept terminal whose program was lost, waiting for its new shell (loseHcTerminal): attach is refused as unavailable. */
  lost?: boolean;
}

export interface HcMachineFixture {
  name: string;
  state: string;
  host?: string | null;
  target?: string | null;
  version?: string | null;
  home?: boolean;
}

export interface HcFixture {
  machines?: HcMachineFixture[];
  server?: { name?: string; version?: string; pid?: number; running?: boolean; fail?: { kind: string; message: string } };
  machineAddFail?: { kind: string; message: string; hint?: string; stderr?: string };
  machineUpdateFail?: { kind: string; message: string; stderr?: string };
  terminals?: Partial<HcTerminal>[];
  screens?: Record<string, string>;
  run?: Record<string, { status?: HcStatus | null; screen?: string; exitCode?: number }>;
  events?: unknown[];
  exec?: Record<string, { env?: Record<string, string> }>;
  eventsThen?: "follow" | "exit";
  heartbeatMs?: number;
  fail?: { kind: string; message: string };
  /**
   * How `connect`'s terminal.attach misbehaves, read afresh for each call, so a test can change it while a connection is open:
   * refused with `fail`'s kind; never answered (`hang`); answered only after `delayMs`, as things are then; for a lost
   * terminal, refused as hc restarts it, the refusal and the `restarted` event in one read (`restartAsRefused`); answered,
   * then in the same read its program lost and restarted, CLOSE with no finish time on the new stream and `restarted` on
   * each subscription (`thenLose`); answered, then the connection ends, as a core going away just after (`thenHangUp`).
   * One named by `once` happens once across every connection, then is spent.
   */
  attach?: { fail?: { kind: string; message: string }; hang?: boolean; delayMs?: number; restartAsRefused?: boolean; thenLose?: boolean; thenHangUp?: boolean; once?: string };
  /** How `connect`'s events.subscribe misbehaves, as `attach` does: answered after `delayMs`; for a lost terminal, restarted as it is subscribed to, the reply and `restarted` in one read (`restartAsSubscribed`). */
  subscribe?: { delayMs?: number; restartAsSubscribed?: boolean; once?: string };
  /** Each attach's first paint names its viewer (`[viewer <pid>:<channel>]`), so a test can tell which stream a key reached. */
  tagViewers?: boolean;
}

/** One change the core made, as `events` reports it; or, as type "missed", where a lagging subscriber caught up. */
export interface HcLogged {
  seq: number;
  type: string;
  terminal: string;
  data: unknown;
  /** Made while subscribers lagged, so none hears of it but through the next missed snapshot. */
  dropped?: boolean;
}

export interface HcState {
  next: number;
  /** The last seq used: hc's is shared by the whole core and only rises. */
  seq: number;
  machines?: HcMachineFixture[];
  terminals: HcTerminal[];
  /** The screen `read` prints, by address: the fixture's, then what was sent. */
  screens: Record<string, string>;
  log: HcLogged[];
  /** Subscribers are behind (fallBehind): what changes now, they miss. */
  behind?: boolean;
  /** Every `hc connect` viewer attached now, in whichever process it is. */
  viewers?: HcViewer[];
  /** What the test side had a terminal print (hcOutput), for the viewers attached to it. */
  outputs?: { terminal: string; text: string }[];
  /** Bumped when the test side restarts the core (restartHcCore): every connection ends. */
  core?: number;
  /** The fixture's `once` misbehaviours that have happened. */
  spent?: string[];
}

const EXIT = { not_found: 3, machine_unknown: 4, needs_target: 7, blocked: 9, status_mismatch: 10, finished: 11 } as const;

function fail(kind: string, message: string, hint?: string): never {
  process.stderr.write(JSON.stringify({ error: { kind, message, hint: hint ?? null } }) + "\n");
  process.exit((EXIT as Record<string, number>)[kind] ?? 1);
}

function out(value: unknown): void {
  process.stdout.write(JSON.stringify(value) + "\n");
}

/**
 * The program an argv runs once `env -u N… -- K=V…` has exec'd it, as the
 * process the OS then names: devhq starts every program through env(1).
 */
export function programOf(argv: readonly string[]): string[] {
  if (argv[0] !== "env") return [...argv];
  let i = 1;
  while (argv[i] === "-u") i += 2;
  const rest = argv[i] === "--" ? argv.slice(i + 1) : argv.slice(i);
  const first = rest.findIndex((word) => !word.includes("="));
  return first === -1 ? [] : rest.slice(first);
}

export function blankTerminal(address: string, argv: string[], cwd: string, now: number, pid: number): HcTerminal {
  const program = programOf(argv);
  return {
    address,
    argv,
    cols: 200,
    rows: 120,
    created_ms: now,
    cwd,
    die_with_parent: false,
    exit_code: null,
    finished_ms: null,
    foreground: { argv: program, cwd, name: basename(program[0] ?? "sh"), pid },
    identity: "ghostty",
    keep: false,
    labels: {},
    name: null,
    notify: true,
    parent: null,
    pid,
    reason: null,
    reported: false,
    rm: false,
    screen: "exact",
    signal: null,
    state: "live",
    status: null,
    status_ms: null,
    template: null,
    title: "",
    turn: 0,
  };
}

export function log(state: HcState, type: string, terminal: string, data: unknown): void {
  state.log.push({ seq: ++state.seq, type, terminal, data, ...(state.behind ? { dropped: true } : {}) });
}

/** Test side: running `hc events` streams fall behind, and hc drops what changes until catchUp. */
export function fallBehind(state: HcState): void {
  state.behind = true;
}

/** Test side: hc sends lagging streams `missed`, a snapshot of every terminal as it is now, and they follow on from it. */
export function catchUp(state: HcState): void {
  state.behind = false;
  state.log.push({ seq: state.seq, type: "missed", terminal: "", data: structuredClone(state.terminals) });
}

/**
 * Make `address` report `status` from now on, as its program would: hc counts
 * a turn each time a status leaves "working". The test side's setHcStatus.
 */
export function applyStatus(state: HcState, address: string, status: HcStatus | null): void {
  const t = state.terminals.find((x) => x.address === address);
  if (!t) throw new Error(`no hc terminal ${address}`);
  const turnEnds = t.status?.state === "working" && status?.state !== "working";
  if (turnEnds) t.turn++;
  Object.assign(t, { status, status_ms: status ? Date.now() : t.status_ms, reported: t.reported || !!status });
  log(state, "status", address, { records: {}, reported: t.reported, status });
  if (turnEnds) log(state, "turn", address, { state: t.state, turn: t.turn });
}

/**
 * Its program ended: on its own ("exited"), by `kill` ("killed", as hc
 * reports a killed agent), or for a reason of hc's own (holder_lost,
 * server_stop, …). The test side's endHcTerminal.
 */
export function finish(state: HcState, t: HcTerminal, reason: string, exitCode: number | null, signal: number | null = null): void {
  Object.assign(t, { state: "finished", reason, exit_code: exitCode, signal, status: null, finished_ms: Date.now(), foreground: null });
  log(state, "finished", t.address, { exit_code: exitCode, finished_ms: t.finished_ms, reason, signal });
}

/**
 * Its foreground program now works in `cwd`, as after a `cd` and `claude`
 * in a terminal started elsewhere: hc keeps `cwd` as the folder it started
 * in and reports the move as a `foreground` event. The test side's
 * moveHcForeground.
 */
export function moveForeground(state: HcState, address: string, cwd: string): void {
  const t = state.terminals.find((x) => x.address === address);
  if (!t?.foreground) throw new Error(`no live hc terminal ${address} with a foreground program`);
  t.foreground = { ...t.foreground, cwd };
  log(state, "foreground", address, { ...t.foreground });
}

/** hc forgets it (`hc rm`, or a core that lost it): it no longer reads at all. The test side's removeHcTerminal. */
export function remove(state: HcState, address: string): void {
  state.terminals = state.terminals.filter((t) => t.address !== address);
  log(state, "removed", address, {});
}

/** Leading `--flag [value]` words, up to the first other word (or `--`). */
function takeFlags(args: string[], valued: string[] = []): { flags: Record<string, string[]>; rest: string[] } {
  const flags: Record<string, string[]> = {};
  let i = 0;
  for (; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      i++;
      break;
    }
    if (!a.startsWith("--")) break;
    const v = valued.includes(a) ? args[++i] : "";
    if (v === undefined) fail("invalid_params", `${a} needs a value`);
    (flags[a] ??= []).push(v);
  }
  return { flags, rest: args.slice(i) };
}

function labelsOf(values: string[] = []): Record<string, string> {
  return Object.fromEntries(
    values.map((kv) => {
      const eq = kv.indexOf("=");
      if (eq < 1) fail("invalid_params", `labels are key=value, not ${kv}`);
      return [kv.slice(0, eq), kv.slice(eq + 1)];
    }),
  );
}

const carries = (labels: Record<string, string>, want: Record<string, string>) =>
  Object.entries(want).every(([k, v]) => labels[k] === v);

/** `ls`'s summary of a terminal, as hc-ls-sample.json shows it. */
function summary(t: HcTerminal): Record<string, unknown> {
  return {
    address: t.address,
    agent: t.status?.app ?? t.foreground?.name ?? basename(programOf(t.argv)[0] ?? "sh"),
    cwd: t.cwd,
    ...(t.name ? { name: t.name } : {}),
    state: t.state,
    ...(t.status ? { status: t.status.state } : {}),
    turn: t.turn,
    ...(t.labels.where ? { where: t.labels.where } : {}),
  };
}

/** The state before the first call: the fixture's terminals and screens. */
export function initialState(fx: HcFixture): HcState {
  const now = Date.now();
  const terminals = (fx.terminals ?? []).map((partial, i) => ({
    ...blankTerminal(partial.address ?? `t${(i + 1).toString(36)}`, partial.argv ?? ["sh"], partial.cwd ?? "/", now, 20000 + i),
    ...partial,
  }));
  // A core that has been up a while: its seq isn't near zero.
  return { next: terminals.length + 1, seq: 1000, terminals, screens: { ...fx.screens }, log: [] };
}

export function main(args: string[]): void {
  // A connect names its process, so a test can count the ones still running (Standins.liveConnects).
  record("hc", args, args[0] === "connect" ? { pid: process.pid } : {});
  const fx = fixture<HcFixture>("hc", {});
  if (fx.fail) fail(fx.fail.kind, fx.fail.message);
  const state = readState<HcState>("hc", initialState(fx));
  const save = () => writeState("hc", state);
  // Read fx.machines fresh unless a mutating `hc machine add/update/rename/rm` wrote state.machines,
  // so tests that rewrite hc.json via standins.script() (e.g. machine going unreachable) take effect immediately.
  const machines = state.machines ?? (fx.machines ?? []);
  const mutableMachines = (): HcMachineFixture[] => (state.machines ??= structuredClone(fx.machines ?? []));
  const find = (ref: string | undefined): HcTerminal => {
    if (!ref) fail("needs_target", "which terminal?");
    const t = state.terminals.find((x) => x.address === ref || (x.name === ref && x.state === "live"));
    if (!t) {
      const machine = ref.includes("/") ? ref.slice(0, ref.indexOf("/")) : null;
      if (machine && !machines.some((m) => m.name === machine)) fail("machine_unknown", `unknown machine "${machine}"`);
      fail("not_found", `no terminal "${ref}"`, "see `hc ls --all`");
    }
    return t;
  };
  const [verb, ...rest] = args;

  switch (verb) {
    case "run": {
      const { flags, rest: rawArgv } = takeFlags(rest, ["--name", "--cwd", "--label", "--on", "--timeout"]);
      if (!flags["--bg"]) die("hc", "the stand-in runs only with --bg", 2);
      const on = flags["--on"]?.[0];
      if (on && !machines.some((m) => m.name === on)) fail("machine_unknown", `unknown machine "${on}"`, "hc machine ls");
      // Empty argv starts the target machine's own shell (as real `hc run` does).
      const argv = rawArgv.length > 0 ? rawArgv : [on ? "/bin/bash" : "/bin/zsh"];
      const name = flags["--name"]?.[0] ?? null;
      if (name && state.terminals.some((t) => t.name === name && t.state === "live")) {
        fail("name_taken", `a live terminal is already named ${name}`);
      }
      const id = `t${(state.next++).toString(36)}`;
      const scripted = fx.run?.[basename(programOf(argv)[0] ?? "")] ?? {};
      const now = Date.now();
      const defaultCwd = on ? "/root" : process.cwd();
      const t: HcTerminal = {
        ...blankTerminal(on ? `${on}/${id}` : id, argv, flags["--cwd"]?.[0] ?? defaultCwd, now, 10000 + state.next),
        name,
        labels: labelsOf(flags["--label"]),
        keep: Boolean(flags["--keep"]),
        rm: Boolean(flags["--rm"]),
        notify: !flags["--no-notify"],
        status: scripted.status ?? null,
        status_ms: scripted.status ? now : null,
        reported: Boolean(scripted.status),
      };
      state.terminals.push(t);
      log(state, "created", t.address, { ...t });
      if (scripted.screen) state.screens[t.address] = scripted.screen;
      out(t);
      // --bg comes back while it runs; a program that ends at once has ended by the next call.
      if (scripted.exitCode !== undefined) finish(state, t, "exited", scripted.exitCode);
      save();
      return;
    }

    case "get":
      out(find(takeFlags(rest).rest[0]));
      return;

    case "ls": {
      const { flags } = takeFlags(rest, ["--label"]);
      const want = labelsOf(flags["--label"]);
      const matching = state.terminals.filter((t) => carries(t.labels, want));
      const shown = flags["--all"] ? matching : matching.filter((t) => t.state === "live");
      // The real ls leaves `machines` out when none are added (devbox, 2026-11-25).
      out({
        hidden_finished: matching.length - shown.length,
        ...(machines.length ? { machines } : {}),
        terminals: shown.map(summary),
      });
      return;
    }

    case "send": {
      const { flags, rest: words } = takeFlags(rest, ["--if", "--timeout"]);
      const [ref, text] = words;
      if (text === undefined) fail("invalid_params", "send <t> <text>");
      const t = find(ref);
      if (t.state === "finished") fail("finished", `${t.address} has finished`);
      // Which of these real hc checks first is unverified; the caller's own --if goes first here.
      const want = flags["--if"]?.[0];
      if (want && t.status?.state !== want) fail("status_mismatch", `${t.address} is ${t.status?.state ?? "silent"}, not ${want}`);
      if (t.status?.state === "blocked" && !flags["--force"]) {
        fail("blocked", `${t.address} is blocked (${t.status.kind ?? "?"}): ${t.status.msg ?? ""}`, "answer it, or --force");
      }
      state.screens[t.address] = (state.screens[t.address] ?? "") + text + "\n";
      save();
      record("hc", args, { sent: text, to: t.address });
      out({ started: t.status ? true : null, status: t.status?.state ?? null, turn: t.turn });
      return;
    }

    case "keys": {
      // Real hc names keys loosely (enter, esc, up, ctrl+c, alt+x, f5, a…); the stand-in takes any word and records them.
      const { rest: words } = takeFlags(rest);
      const [ref, ...keys] = words;
      if (keys.length === 0) fail("usage", "keys <t> <keys...>");
      const t = find(ref);
      if (t.state === "finished") fail("finished", `${t.address} has finished`);
      record("hc", args, { pressed: keys, to: t.address });
      out({ keys, status: t.status?.state ?? null });
      return;
    }

    case "interrupt": {
      const t = find(takeFlags(rest, ["--timeout"]).rest[0]);
      if (t.state === "finished") fail("finished", `${t.address} has finished`);
      record("hc", args, { interrupted: t.address });
      out(t.reported ? { key: "esc", outcome: "stopped" } : { key: "ctrl+c", outcome: "unknown" });
      return;
    }

    case "kill": {
      const t = find(takeFlags(rest).rest[0]);
      if (t.state === "live") {
        finish(state, t, "killed", 129);
        save();
      }
      out(t);
      return;
    }

    case "read": {
      const { flags, rest: words } = takeFlags(rest, ["--lines"]);
      const t = find(words[0]);
      const text = state.screens[t.address] ?? "";
      if (!flags["--json"]) {
        process.stdout.write(text);
        return;
      }
      // hc reads only the screen of a program that is busy or waiting, and says so.
      const busy = ["working", "blocked", "error"].includes(t.status?.state ?? "");
      const history = Number(flags["--lines"]?.[0] ?? 0) > 0;
      out(
        busy && history
          ? { complete: false, how: "screen", text, why: t.status!.state }
          : { complete: true, how: history ? "history" : "screen", text, why: null },
      );
      return;
    }

    case "label": {
      const { rest: words } = takeFlags(rest);
      const [target, ...pairs] = words;
      if (!target || pairs.length === 0) fail("usage", "the following required arguments were not provided: <K=V>...");
      const t = find(target);
      for (const pair of pairs) {
        const eq = pair.indexOf("=");
        if (eq <= 0) fail("usage", `invalid label "${pair}": expected key=value`);
        const [key, value] = [pair.slice(0, eq), pair.slice(eq + 1)];
        if (value === "") delete t.labels[key];
        else t.labels[key] = value;
      }
      save();
      out(t);
      return;
    }

    case "put": {
      const { flags, rest: words } = takeFlags(rest);
      const [target, localPath] = words;
      if (!target || !localPath) fail("invalid_params", "put needs <terminal> and <file>");
      const t = find(target);
      if (t.state === "finished") fail("finished", `${t.address} has finished`);
      let size: number;
      try {
        size = statSync(localPath).size;
      } catch {
        fail("invalid_params", `file not found: ${localPath}`);
      }
      if (size > 8 << 20) fail("invalid_params", "file exceeds 8 MB limit");
      const slash = t.address.indexOf("/");
      const machine = slash === -1 ? null : t.address.slice(0, slash);
      const id = slash === -1 ? t.address : t.address.slice(slash + 1);
      const homeRoot = machine ? `/home/${machine}` : "/home/devhq";
      const landed = `${homeRoot}/.local/state/herdr-core/default/files/${id}/${basename(localPath)}`;
      if (!flags["--json"]) {
        process.stdout.write(`${landed}\n`);
        return;
      }
      out({ bytes: size, path: landed });
      return;
    }

    case "--version":
    case "-V":
      process.stdout.write("hc 0.1.21\n");
      return;

    case "exec": {
      const { flags, rest: argv } = takeFlags(rest, ["--on", "--cwd", "--env", "--timeout"]);
      const on = flags["--on"]?.[0];
      if (on !== undefined) {
        const m = machines.find((x) => x.name === on);
        if (!m) fail("machine_unknown", `unknown machine "${on}"`, "see `hc machine ls`");
        if (m.state !== "connected") fail("unreachable", `${on} is ${m.state}`);
      }
      if (argv.length === 0) fail("invalid_params", "exec needs a program");
      const env = { ...process.env, ...(on === undefined ? {} : fx.exec?.[on]?.env), ...labelsOf(flags["--env"]) };
      const started = Date.now();
      const r = spawnSync(argv[0], argv.slice(1), { cwd: flags["--cwd"]?.[0] ?? (on === undefined ? process.cwd() : env.HOME), env });
      out({
        code: r.status,
        signal: null,
        ms: Date.now() - started,
        stdout: (r.stdout ?? Buffer.alloc(0)).toString("base64"),
        stderr: (r.stderr ?? Buffer.alloc(0)).toString("base64"),
        truncated: false,
        timed_out: false,
      });
      return;
    }

    case "machine": {
      const [sub, ...subRest] = rest;
      if (sub === "ls") {
        out({ machines });
        return;
      }
      if (sub === "add") {
        const { flags, rest: words } = takeFlags(subRest, ["--name", "--session", "--via"]);
        const target = words[0];
        if (!target) fail("invalid_params", "machine add needs a target");
        if (fx.machineAddFail) {
          if (fx.machineAddFail.stderr) process.stderr.write(`${fx.machineAddFail.stderr}\n`);
          fail(fx.machineAddFail.kind, fx.machineAddFail.message, fx.machineAddFail.hint);
        }
        const hostPart = target.includes("@") ? target.slice(target.indexOf("@") + 1) : target;
        const cleanHost = hostPart.replace(/:\d+$/, "");
        const name = flags["--name"]?.[0] ?? cleanHost;
        const list = mutableMachines();
        if (list.some((m) => m.name === name)) fail("name_taken", `machine "${name}" already exists`);
        const added: HcMachineFixture = {
          name,
          state: "connected",
          host: cleanHost,
          target,
          version: fx.server?.version ?? "0.1.21",
        };
        list.push(added);
        save();
        out({ id: `m-${name}`, name: added.name, host: added.host, target: added.target, version: added.version });
        return;
      }
      if (sub === "update") {
        const { rest: words } = takeFlags(subRest);
        const name = words[0];
        const list = mutableMachines();
        const m = list.find((x) => x.name === name);
        if (!m) fail("machine_unknown", `unknown machine "${name ?? ""}"`, "see `hc machine ls`");
        if (fx.machineUpdateFail) {
          if (fx.machineUpdateFail.stderr) process.stderr.write(`${fx.machineUpdateFail.stderr}\n`);
          fail(fx.machineUpdateFail.kind, fx.machineUpdateFail.message);
        }
        m.version = fx.server?.version ?? "0.1.21";
        save();
        out({ name: m.name, version: m.version, updated: true });
        return;
      }
      if (sub === "rename") {
        const { rest: words } = takeFlags(subRest);
        const [oldName, newName] = words;
        const list = mutableMachines();
        const m = list.find((x) => x.name === oldName);
        if (!m) fail("machine_unknown", `unknown machine "${oldName ?? ""}"`);
        if (!newName) fail("invalid_params", "rename needs a new name");
        if (list.some((x) => x.name === newName)) fail("name_taken", `machine "${newName}" already exists`);
        m.name = newName;
        for (const t of state.terminals) {
          if (t.address.startsWith(`${oldName}/`)) {
            const nextAddr = `${newName}/${t.address.slice(oldName.length + 1)}`;
            if (state.screens[t.address] !== undefined) {
              state.screens[nextAddr] = state.screens[t.address];
              delete state.screens[t.address];
            }
            t.address = nextAddr;
          }
        }
        save();
        out({ id: `m-${m.name}`, name: m.name, host: m.host ?? m.name, target: m.target ?? m.name, version: m.version ?? "0.1.21" });
        return;
      }
      if (sub === "rm") {
        const { rest: words } = takeFlags(subRest);
        const name = words[0];
        const list = mutableMachines();
        const idx = list.findIndex((x) => x.name === name);
        if (idx === -1) fail("machine_unknown", `unknown machine "${name ?? ""}"`);
        list.splice(idx, 1);
        save();
        out({ removed: true });
        return;
      }
      die("hc", `the stand-in has no machine ${sub}`, 2);
    }

    case "server": {
      const sub = rest[0];
      if (sub !== "status" && sub !== "start" && sub !== "restart") {
        die("hc", `the stand-in has no server ${sub}`, 2);
      }
      if (fx.server?.fail) fail(fx.server.fail.kind, fx.server.fail.message);
      if (sub === "restart") {
        state.core = (state.core ?? 0) + 1;
        save();
      }
      out({
        core: { id: "standin-core", name: fx.server?.name ?? "devbox" },
        version: fx.server?.version ?? "0.1.21",
        pid: (fx.server?.pid ?? 12345) + (state.core ?? 0),
        uptime_ms: sub === "restart" ? 12 : 60_000,
        live: state.terminals.filter((t) => t.state === "live").length,
        finished: state.terminals.filter((t) => t.state === "finished").length,
        ...(fx.server?.running !== undefined && sub === "status" ? { running: fx.server.running } : {}),
      });
      return;
    }

    case "events":
      return events(rest, fx, state);

    case "connect":
      void connect(state);
      return;

    default:
      die("hc", `unknown command: ${verb} (stand-in)`, 2);
  }
}

/** `hc events`: the snapshot, the fixture's extra lines, then every logged change as it is made. */
function events(rest: string[], fx: HcFixture, opened: HcState): void {
  const { flags } = takeFlags(rest, ["--terminal", "--label", "--children-of", "--doc"]);
  const named = flags["--terminal"]?.[0];
  const only = named ? (opened.terminals.find((t) => t.address === named || t.name === named)?.address ?? named) : null;
  const want = labelsOf(flags["--label"]);
  // The filter is on the labels given at run, which are the only ones the stand-in has.
  const matches = (state: HcState, address: string | undefined) =>
    (!only || address === only) && carries(state.terminals.find((t) => t.address === address)?.labels ?? {}, want);
  // What a snapshot shows: the matching live terminals, as they were when it was taken.
  const shown = (terminals: HcTerminal[]) =>
    terminals.filter((t) => t.state === "live" && (!only || t.address === only) && carries(t.labels, want));

  out({ channel: null, seq: opened.seq, terminals: shown(opened.terminals) });
  for (const line of fx.events ?? []) {
    const address = (line as { params?: { terminal?: string } }).params?.terminal;
    if (address === undefined || matches(opened, address)) out(line);
  }
  if (fx.eventsThen === "exit") return;

  // By place in the log, not by seq: a missed snapshot has the seq of the last change it holds.
  let next = opened.log.length;
  let state = opened;
  setInterval(() => {
    state = readState<HcState>("hc", state);
    for (; next < state.log.length; next++) {
      const { seq, type, terminal, data, dropped } = state.log[next];
      if (type === "missed") out({ jsonrpc: "2.0", method: "missed", params: { seq, terminals: shown(data as HcTerminal[]) } });
      else if (!dropped && matches(state, terminal)) out({ jsonrpc: "2.0", method: "event", params: { type, terminal, seq, data } });
    }
  }, 50);
  setInterval(() => out({ jsonrpc: "2.0", method: "heartbeat", params: { seq: state.seq } }), fx.heartbeatMs ?? 15_000);
}

// ── `hc connect`: the framed protocol, for Peek's terminal ─────────────────

/**
 * What a viewer is, in the state every connect process shares: so two
 * viewers of one terminal, in two processes, agree on who owns its size.
 * `activeAt` is when it last attached without `resumed`, typed, resized or
 * took focus; the most recent sets the size, and with none the terminal
 * runs at its headless 200x120 (viewers.rs apply_size, verified-facts).
 */
export interface HcViewer {
  id: string;
  terminal: string;
  cols: number;
  rows: number;
  activeAt: number;
}

const KIND = { DATA: 0, CREDIT: 1, CLOSE: 2, RESIZE: 3, FOCUS: 4, FACTS: 5, AUTOMATIC_INPUT: 6 } as const;
const WINDOW = 256 << 10;
const HEADLESS = { cols: 200, rows: 120 };

function frame(channel: number, kind: number, payload: Uint8Array = new Uint8Array()): Uint8Array {
  const out = new Uint8Array(9 + payload.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, channel, true);
  v.setUint8(4, kind);
  v.setUint32(5, payload.length, true);
  out.set(payload, 9);
  return out;
}

/** The size the core gives `address` now: its most recently active viewer's, else headless. */
function applySize(state: HcState, address: string): void {
  const t = state.terminals.find((x) => x.address === address);
  if (!t) return;
  const owner = (state.viewers ?? []).filter((v) => v.terminal === address).sort((a, b) => b.activeAt - a.activeAt)[0];
  const size = owner ? { cols: owner.cols, rows: owner.rows } : HEADLESS;
  if (t.cols === size.cols && t.rows === size.rows) return;
  Object.assign(t, size);
  log(state, "size", address, size);
}

/**
 * `hc connect`: plain mode until a hello with framed: true, then frames.
 * It answers events.subscribe (JSON lines on a channel of their own, from
 * the change log, as `events` prints them) and terminal.attach (a first
 * paint of CAN, a mode reset and the screen, then what is typed echoed back
 * and what the test side has a terminal print, within a 256 KiB credit
 * window), records each key typed as {typed, to} on calls.jsonl, follows
 * viewers' sizes as hc does, and sends CLOSE with hc's reason when the
 * program ends ({reason, exit_code, signal, finished_ms}) or is lost (no
 * finish time). When the test side restarts the core (restartHcCore) it
 * exits, as a core going away ends every connection. Each viewer's attach
 * and detach is recorded as {attached, viewer} and {detached, viewer}, and
 * each key as {typed, to, viewer}; the fixture's `attach` and `subscribe`
 * make the calls misbehave as the HcFixture says.
 */
async function connect(opened: HcState): Promise<void> {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const write = (bytes: Uint8Array) => process.stdout.write(bytes);
  const concat = (parts: Uint8Array[]) => new Uint8Array(parts.flatMap((p) => [...p]));
  const core = opened.core ?? 0;
  let next = 1;
  type Attach = { channel: number; address: string; viewer: string; queue: Uint8Array[]; outstanding: number; outputAt: number };
  type Sub = { channel: number; only: string | null; at: number };
  const attaches = new Map<number, Attach>();
  const subs: Sub[] = [];
  let framed = false;
  let buf = new Uint8Array(0);

  const mutate = (fn: (s: HcState) => void) => updateState<HcState>("hc", opened, fn);
  /** The fixture's misbehaviour for `name` now, read afresh: one named `once` happens once across every connection. */
  const misbehaviour = <K extends "attach" | "subscribe">(name: K): HcFixture[K] => {
    const k = fixture<HcFixture>("hc", {})[name];
    const once = k?.once;
    if (!once) return k;
    let fresh = false;
    mutate((s) => {
      if ((s.spent ?? []).includes(once)) return;
      s.spent = [...(s.spent ?? []), once];
      fresh = true;
    });
    return fresh ? k : undefined;
  };
  const replyFrame = (id: unknown, result: unknown) => frame(0, KIND.DATA, enc.encode(JSON.stringify({ jsonrpc: "2.0", id, result })));
  const reply = (id: unknown, result: unknown) => write(replyFrame(id, result));
  const refusal = (id: unknown, kind: string, message: string, hint?: string) =>
    frame(0, KIND.DATA, enc.encode(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message, data: { kind, hint: hint ?? null } } })));
  const refuse = (id: unknown, kind: string, message: string, hint?: string) => write(refusal(id, kind, message, hint));
  /** A logged change as a subscriber's event frame. */
  const eventFrame = (channel: number, e: HcLogged) =>
    frame(channel, KIND.DATA, enc.encode(JSON.stringify({ jsonrpc: "2.0", method: "event", params: { type: e.type, terminal: e.terminal, seq: e.seq, data: e.data } }) + "\n"));
  /** What `sub` hasn't been told of the change log yet, as its event frames: it follows on from after them. */
  const eventsFor = (sub: Sub, changes: HcLogged[]): Uint8Array[] => {
    const out: Uint8Array[] = [];
    for (; sub.at < changes.length; sub.at++) {
      const e = changes[sub.at];
      if (e.type === "missed" || e.dropped || (sub.only && e.terminal !== sub.only)) continue;
      out.push(eventFrame(sub.channel, e));
    }
    return out;
  };
  /** hc restarts `address`'s program now: what each subscription here hasn't been told, `restarted` last, as frames to write in the same read as the answer they go with. */
  const restartNow = (address: string): Uint8Array[] => {
    mutate((s) => {
      s.terminals.find((x) => x.address === address)!.lost = false;
      log(s, "restarted", address, {});
    });
    const changes = readState<HcState>("hc", opened).log;
    return subs.flatMap((sub) => eventsFor(sub, changes));
  };
  /** The frames the window allows now, the rest queued for the viewer's CREDIT. */
  const pump = (a: Attach): Uint8Array[] => {
    const out: Uint8Array[] = [];
    while (a.queue.length > 0 && a.outstanding < WINDOW) {
      const room = WINDOW - a.outstanding;
      const head = a.queue[0];
      const part = head.length <= room ? head : head.slice(0, room);
      if (part === head) a.queue.shift();
      else a.queue[0] = head.slice(room);
      a.outstanding += part.length;
      out.push(frame(a.channel, KIND.DATA, part));
    }
    return out;
  };
  const output = (a: Attach, text: string | Uint8Array) => {
    a.queue.push(typeof text === "string" ? enc.encode(text) : text);
    for (const f of pump(a)) write(f);
  };
  /** The core forgets the viewer: its size goes to whoever is active after it. */
  const dropAttach = (a: Attach) => {
    attaches.delete(a.channel);
    record("hc", ["connect"], { detached: a.viewer, to: a.address });
    mutate((s) => {
      s.viewers = (s.viewers ?? []).filter((v) => v.id !== a.viewer);
      applySize(s, a.address);
    });
  };
  // The core's state first, so whoever reads the CLOSE finds the viewer gone.
  const closeAttach = (a: Attach, why: unknown | null) => {
    dropAttach(a);
    write(frame(a.channel, KIND.CLOSE, why === null ? new Uint8Array() : enc.encode(JSON.stringify(why))));
  };
  const touch = (a: Attach, size?: { cols: number; rows: number }) =>
    mutate((s) => {
      const v = (s.viewers ?? []).find((x) => x.id === a.viewer);
      if (!v) return;
      v.activeAt = Date.now();
      if (size) Object.assign(v, size);
      applySize(s, a.address);
    });

  /** events.subscribe's answer as bytes to write: the reply, and for a lost terminal restarted as it is subscribed to (`restartAsSubscribed`), `restarted` in the same read. */
  function subscribeAnswer(msg: { id?: unknown; params?: Record<string, unknown> }, k: HcFixture["subscribe"]): Uint8Array {
    const state = readState<HcState>("hc", opened);
    const named = typeof msg.params?.terminal === "string" ? msg.params.terminal : null;
    const channel = next++;
    const shown = state.terminals.filter((t) => t.state === "live" && (!named || t.address === named));
    subs.push({ channel, only: named, at: state.log.length });
    const replied = replyFrame(msg.id, { channel, seq: state.seq, terminals: shown });
    const lost = named !== null && state.terminals.some((t) => t.address === named && t.lost);
    return lost && k?.restartAsSubscribed ? concat([replied, ...restartNow(named)]) : replied;
  }

  /** terminal.attach's answer as bytes to write in one go (null: never answered), as things are now and as the fixture's `attach` misbehaves. */
  function attachAnswer(msg: { id?: unknown; params?: Record<string, unknown> }, k: HcFixture["attach"]): Uint8Array | null {
    const p = msg.params ?? {};
    const state = readState<HcState>("hc", opened);
    const address = String(p.terminal ?? "");
    const t = state.terminals.find((x) => x.address === address || (x.name === address && x.state === "live"));
    if (!t) return refusal(msg.id, "not_found", `no terminal "${address}"`);
    if (p.caller === t.address) return refusal(msg.id, "refused", `${t.address} is the terminal you are in: attached to itself, it would show its own output forever`);
    if (t.state === "finished") return refusal(msg.id, "finished", `${t.address} has finished`, `read what it left: hc read ${t.address}`);
    if (k?.fail) return refusal(msg.id, k.fail.kind, k.fail.message);
    if (k?.hang) return null;
    const unavailable = () => refusal(msg.id, "unavailable", `${t.address} is lost, waiting for its new shell`, "retry after the restarted event");
    // hc restarts it as it refuses: the refusal, then `restarted` on each subscription, in one write, so one read.
    if (t.lost && k?.restartAsRefused) return concat([unavailable(), ...restartNow(t.address)]);
    if (t.lost) return unavailable();
    const channel = next++;
    const viewer = `${process.pid}:${channel}`;
    const a: Attach = { channel, address: t.address, viewer, queue: [], outstanding: 0, outputAt: (state.outputs ?? []).length };
    attaches.set(channel, a);
    let grid = { cols: t.cols, rows: t.rows };
    mutate((s) => {
      s.viewers = [...(s.viewers ?? []), { id: viewer, terminal: t.address, cols: Number(p.cols), rows: Number(p.rows), activeAt: p.resumed === true ? 0 : Date.now() }];
      applySize(s, t.address);
      const now = s.terminals.find((x) => x.address === t.address)!;
      grid = { cols: now.cols, rows: now.rows };
    });
    record("hc", ["connect"], { attached: t.address, viewer, cols: p.cols, rows: p.rows, resumed: p.resumed === true, history: p.history ?? 0, caller: p.caller ?? null });
    const screen = (state.screens[t.address] ?? "").replace(/\r?\n/g, "\r\n");
    const tag = fixture<HcFixture>("hc", {}).tagViewers ? `[viewer ${viewer}]` : "";
    a.queue.push(enc.encode(`\x18\x1b[!p\x1b[?1000l\x1b[?1006l\x1b[?2004l\x1b[H\x1b[2J${screen}${tag}`));
    const answered = [replyFrame(msg.id, { channel, terminal: { ...t, ...grid }, resize_notifications: false, automatic_input: true }), ...pump(a)];
    if (!k?.thenLose) return concat(answered);
    // In the same read: its program lost (CLOSE with no finish time, on the new stream), then hc's restart of it.
    const lost = { reason: "signaled", exit_code: null, signal: 9, finished_ms: null };
    dropAttach(a);
    mutate((s) => log(s, "lost", t.address, lost));
    return concat([...answered, frame(channel, KIND.CLOSE, enc.encode(JSON.stringify(lost))), ...restartNow(t.address)]);
  }

  function call(msg: { id?: unknown; method?: string; params?: Record<string, unknown> }): void {
    const p = msg.params ?? {};
    const state = readState<HcState>("hc", opened);
    if (msg.method === "events.subscribe" || msg.method === "terminal.attach") {
      const k = msg.method === "events.subscribe" ? misbehaviour("subscribe") : misbehaviour("attach");
      const answer = () => {
        const bytes = msg.method === "events.subscribe" ? subscribeAnswer(msg, k) : attachAnswer(msg, k);
        if (bytes) write(bytes);
        // The core went away just after it answered.
        if (k && "thenHangUp" in k && k.thenHangUp) hangUp();
      };
      if (k?.delayMs) return void setTimeout(answer, k.delayMs);
      return answer();
    }
    if (msg.method === "terminal.get") {
      const t = state.terminals.find((x) => x.address === p.terminal);
      return void (t ? reply(msg.id, t) : refuse(msg.id, "not_found", `no terminal "${String(p.terminal)}"`));
    }
    refuse(msg.id, "method_not_found", `the stand-in's connect has no ${msg.method}`);
  }

  function onFrame(channel: number, kind: number, payload: Uint8Array): void {
    if (channel === 0) {
      if (kind === KIND.DATA) call(JSON.parse(dec.decode(payload)));
      return;
    }
    const a = attaches.get(channel);
    if (!a) return;
    if (kind === KIND.DATA) {
      const text = dec.decode(payload);
      record("hc", ["connect"], { typed: text, to: a.address, viewer: a.viewer });
      mutate((s) => void (s.screens[a.address] = (s.screens[a.address] ?? "") + text.replace(/\r/g, "\n")));
      touch(a);
      // A cooked terminal echoes what it is given.
      output(a, text.replace(/\r/g, "\r\n"));
    } else if (kind === KIND.CREDIT) {
      a.outstanding = Math.max(0, a.outstanding - new DataView(payload.buffer, payload.byteOffset, 4).getUint32(0, true));
      record("hc", ["connect"], { credited: new DataView(payload.buffer, payload.byteOffset, 4).getUint32(0, true), to: a.address });
      for (const f of pump(a)) write(f);
    } else if (kind === KIND.RESIZE) {
      const v = new DataView(payload.buffer, payload.byteOffset, 4);
      touch(a, { cols: v.getUint16(0, true), rows: v.getUint16(2, true) });
    } else if (kind === KIND.FOCUS) {
      record("hc", ["connect"], { focus: payload[0] === 1, to: a.address });
      if (payload[0] === 1) touch(a);
    } else if (kind === KIND.AUTOMATIC_INPUT) {
      record("hc", ["connect"], { automatic: dec.decode(payload), to: a.address });
    } else if (kind === KIND.CLOSE) {
      closeAttach(a, null);
    }
  }

  /** What changed since the last look: subscribers' events, attached programs' output and ends, a core restart. */
  function follow(): void {
    const state = readState<HcState>("hc", opened);
    if ((state.core ?? 0) !== core) hangUp();
    for (const s of subs) for (const f of eventsFor(s, state.log)) write(f);
    for (const a of [...attaches.values()]) {
      const outputs = state.outputs ?? [];
      for (; a.outputAt < outputs.length; a.outputAt++) if (outputs[a.outputAt].terminal === a.address) output(a, outputs[a.outputAt].text);
      const t = state.terminals.find((x) => x.address === a.address);
      // Its pending output first, then the end (verified-facts, "Exit").
      if (!t) closeAttach(a, { reason: "removed", exit_code: null, signal: null, finished_ms: Date.now() });
      else if (t.state === "finished") closeAttach(a, { reason: t.reason, exit_code: t.exit_code, signal: t.signal, finished_ms: t.finished_ms });
      else if (t.lost) closeAttach(a, { reason: "signaled", exit_code: null, signal: 9, finished_ms: null });
    }
  }
  const watcher = setInterval(follow, 50);
  /** The connection closed, or this process was stopped: the core detaches every viewer on it. */
  function hangUp(): never {
    clearInterval(watcher);
    for (const a of [...attaches.values()]) dropAttach(a);
    process.exit(0);
  }
  process.on("SIGTERM", hangUp);

  for await (const chunk of Bun.stdin.stream()) {
    const joined = new Uint8Array(buf.length + chunk.length);
    joined.set(buf);
    joined.set(chunk, buf.length);
    buf = joined;
    if (!framed) {
      const nl = buf.indexOf(10);
      if (nl < 0) continue;
      const hello = JSON.parse(dec.decode(buf.slice(0, nl))) as { id?: unknown; params?: { framed?: boolean } };
      buf = buf.slice(nl + 1);
      write(enc.encode(JSON.stringify({ jsonrpc: "2.0", id: hello.id ?? 0, result: { framed: hello.params?.framed === true, generation: 1, version: "0.1.21", features: ["framed", "attach", "events"], core: { id: "standin", name: "standin" } } }) + "\n"));
      framed = hello.params?.framed === true;
      if (!framed) return;
    }
    while (buf.length >= 9) {
      const v = new DataView(buf.buffer, buf.byteOffset, 9);
      const len = v.getUint32(5, true);
      if (buf.length < 9 + len) break;
      onFrame(v.getUint32(0, true), v.getUint8(4), buf.slice(9, 9 + len));
      buf = buf.slice(9 + len);
    }
  }
  hangUp();
}
