/**
 * The hc backend of the Terminal contract (design §5.1). Each call is one
 * `hc … --json` command, run as argv and never through a shell; the shapes
 * it parses are the real hc 0.1.21's (impl/verified-facts.md,
 * inputs/hc-schema.json).
 */
import { randomBytes } from "crypto";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { extname, join } from "path";
import { DevhqError } from "../../ui";
import { hcAttach } from "./hc-attach";
import { HcConnection } from "./hc-wire";
import {
  carriesLabels,
  HOST_AUTH_ROLE,
  onMachine,
  promptKeys,
  promptText,
  requireProgram,
  ROLE_LABEL,
  terminalGone,
  type DaemonStatus,
  type MachineDetail,
  type MachineInfo,
  type RunSpec,
  type ShellRunSpec,
  type Terminal,
  type TerminalEvent,
  type TerminalFacts,
  type TerminalPutFileResult,
  type TerminalRef,
} from "./terminal";

export interface HcTerminalOptions {
  /** The hc to run (default: `hc` on PATH). */
  bin?: string;
  /** Its environment (default: this process's at each call, so a PATH set at runtime counts). */
  env?: NodeJS.ProcessEnv;
  /** How long one call may take before it counts as failed (default 30 s). */
  timeoutMs?: number;
  /** How long a held terminal waits before each try at a core that went away (default hc-attach.ts BACKOFF_MS). */
  backoffMs?: readonly number[];
}

/** The part of hc's status record (OSC 7501 root record) devhq reads. */
export interface HcStatusJson {
  state: string;
  app?: string;
  msg?: string;
  kind?: string | null;
}

/** The part of hc's Terminal record (`hc get`, `run`, `kill`, the events snapshot) devhq reads. */
export interface HcTerminalJson {
  address: string;
  cwd: string;
  state: string;
  status: HcStatusJson | null;
  status_ms: number | null;
  turn: number;
  pid: number | null;
  /** When hc started the terminal. */
  created_ms?: number | null;
  /** Left out by hc at times (e.g. a fresh `sleep`), so it may be missing. Its `cwd` is where it works now; the record's `cwd` is where the terminal started. */
  foreground?: { pid: number; name?: string; argv?: string[]; cwd?: string } | null;
  labels: Record<string, string>;
  /** Explicit terminal name (`hc run --name`), when set. */
  name?: string | null;
  /** Live terminal title (OSC title), when set. */
  title?: string | null;
  exit_code: number | null;
  /** Why its program ended (exited, killed, holder_lost, …), or null. */
  reason?: string | null;
  signal?: number | null;
  finished_ms?: number | null;
}

export interface HcServerStatusJson {
  core?: { id?: string | null; name?: string | null } | null;
  version?: string | null;
  pid?: number | null;
  uptime_ms?: number | null;
  live?: number | null;
  finished?: number | null;
  running?: boolean;
}

export interface HcMachineJson {
  name: string;
  state?: string;
  host?: string | null;
  target?: string | null;
  version?: string | null;
  home?: boolean;
}

interface HcError {
  kind: string;
  message: string;
  hint: string | null;
}

type HcResult = { ok: true; stdout: string } | { ok: false; error: HcError; stderr: string };

const DEFAULT_TIMEOUT_MS = 30_000;
const HOST_MUTATION_TIMEOUT_MS = 60_000;
/** A call its caller's signal ended: what it started is killed, as for a timeout. */
const ABORTED = { kind: "aborted", message: "its caller stopped waiting", hint: null } as const;
// `hc send` waits up to 60 s for a person's unfinished draft before it types.
const SEND_TIMEOUT_MS = 90_000;

const STATUS_WORDS = ["working", "idle", "done", "blocked", "error"] as const;
const BLOCKED_KINDS = ["question", "permission", "auth"] as const;
const LINE_STATES = ["connected", "connecting", "needs_login", "unreachable"] as const;

const isOneOf = <T extends string>(words: readonly T[], s: unknown): s is T => words.includes(s as T);

// ── Pure: refs, argv, and what hc's JSON means ──────────────────────────────

/** hc's address for a ref: `t7` on home, `workstation/t7` elsewhere. */
export function hcAddress(ref: TerminalRef): string {
  return ref.machine ? `${ref.machine}/${ref.id}` : ref.id;
}

export function parseAddress(address: string): TerminalRef {
  const slash = address.indexOf("/");
  return slash === -1 ? { machine: null, id: address } : { machine: address.slice(0, slash), id: address.slice(slash + 1) };
}

export function labelFlags(labels: Record<string, string> = {}): string[] {
  return Object.entries(labels).flatMap(([k, v]) => ["--label", `${k}=${v}`]);
}

/**
 * The program hc starts, as argv: always through `env -u N… --`, which
 * unsets and sets an environment and then runs the program itself. The
 * unsets matter because the program inherits hc's own environment, which
 * may hold an API key that would bill the API, or a parent session's
 * markers. hc can't be handed the program directly, for three reasons:
 * - hc takes a first word that names one of its templates for the template
 *   (hc's schema, terminal.run), so a template called `claude` would start
 *   in place of the claude binary;
 * - hc's CLI has no way to pass an environment (only its API does);
 * - hc runs a lone word with spaces or shell signs as a shell line, even
 *   after `--`.
 * After `--`, env reads no option, so a name like "-S sh -c …" is the
 * program, not GNU env's -S splitting it into one; requireProgram refuses a
 * name holding "=", the one thing env would still read as a variable.
 * Every machine devhq starts agents on is Unix, which has env; a Windows
 * machine has none, so no run can go to one yet.
 */
export function programArgv(spec: Pick<RunSpec, "argv" | "env" | "unset">): string[] {
  const env = Object.entries(spec.env ?? {}).map(([k, v]) => `${k}=${v}`);
  return ["env", ...(spec.unset ?? []).flatMap((name) => ["-u", name]), "--", ...env, ...spec.argv];
}

const MACHINE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MACHINE_TARGET_RE = /^(?:[A-Za-z0-9_][A-Za-z0-9._-]*@)?(?:\[[0-9A-Fa-f:]+\]|[A-Za-z0-9][A-Za-z0-9._-]*)(?::(\d{1,5}))?$/;

/** Validate an hc machine name: letters, digits, `.`, `_`, `-`; never empty, never starting with `-`, never holding `/` or `..`. */
export function validateMachineName(raw: string): string {
  const clean = raw.trim();
  if (!clean || clean.startsWith("-") || clean.includes("..") || !MACHINE_NAME_RE.test(clean)) {
    throw new DevhqError(
      `Invalid machine name ${JSON.stringify(raw)}: use 1–64 letters, digits, ".", "_", or "-" starting with a letter or digit.`,
      "HC_INVALID_MACHINE_NAME",
    );
  }
  return clean;
}

/** Validate an SSH target for `hc machine add` (`vps`, `user@10.0.0.7`, `user@host:2222`, `root@[fd00::1]:2222`): rejects flags, whitespace, and shell metacharacters. */
export function validateMachineTarget(raw: string): string {
  const clean = raw.trim();
  if (!clean || clean.length > 255 || clean.startsWith("-")) {
    throw new DevhqError(
      `Invalid host target ${JSON.stringify(raw)}: expected an SSH host like "vps", "user@192.168.0.10", or "user@host:2222".`,
      "HC_INVALID_MACHINE_TARGET",
    );
  }
  const m = MACHINE_TARGET_RE.exec(clean);
  if (!m) {
    throw new DevhqError(
      `Invalid host target ${JSON.stringify(raw)}: expected an SSH host like "vps", "user@192.168.0.10", or "user@host:2222".`,
      "HC_INVALID_MACHINE_TARGET",
    );
  }
  if (m[1] !== undefined) {
    const port = Number(m[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new DevhqError(`Invalid SSH port in target ${JSON.stringify(raw)}: port must be 1–65535.`, "HC_INVALID_MACHINE_TARGET");
    }
  }
  return clean;
}

/** Normalize a string into a valid `hc run --name` identifier (1–32 chars of `a-z`, `0-9`, `-`, `_`). */
export function sanitizeTerminalName(raw: string, fallback = "term"): string {
  const clean = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 32)
    .replace(/[-_]+$/g, "");
  return clean || fallback;
}

/** `hc run`'s argv: started in the background to outlive its parent, without notes typed into that parent. */
export function runArgs(spec: RunSpec): string[] {
  return [
    "run", "--bg", "--json", "--outlive-parent", "--no-notify",
    ...(spec.name ? ["--name", spec.name] : []),
    ...labelFlags(spec.labels),
    ...(spec.cwd ? ["--cwd", spec.cwd] : []),
    ...(spec.machine ? ["--on", spec.machine] : []),
    "--",
    ...programArgv(spec),
  ];
}

/** `hc run`'s argv for launching a plain login shell (no argv -> target machine's own shell & home when cwd omitted). */
export function shellRunArgs(spec: ShellRunSpec): string[] {
  const machine = spec.machine ? validateMachineName(spec.machine) : null;
  return [
    "run", "--bg", "--json", "--outlive-parent", "--no-notify",
    ...(spec.name ? ["--name", sanitizeTerminalName(spec.name, "shell")] : []),
    ...labelFlags(spec.labels),
    ...(spec.cwd ? ["--cwd", spec.cwd] : []),
    ...(machine ? ["--on", machine] : []),
  ];
}

/** `hc server <start|restart> --json` argv. */
export function daemonActionArgs(action: "start" | "restart"): string[] {
  if (action !== "start" && action !== "restart") {
    throw new DevhqError(`Unsupported daemon action ${JSON.stringify(action)}.`, "USAGE");
  }
  return ["server", action, "--json"];
}

/** `hc machine add` argv with strict validation and `--` separator before target. */
export function machineAddArgs(spec: { target: string; name?: string; json?: boolean; install?: boolean }): string[] {
  const target = validateMachineTarget(spec.target);
  const name = spec.name?.trim() ? validateMachineName(spec.name) : null;
  return [
    "machine",
    "add",
    ...(spec.json !== false ? ["--json"] : []),
    ...(spec.install ? ["--install"] : []),
    ...(name ? ["--name", name] : []),
    "--",
    target,
  ];
}

/** `hc machine login` argv (interactive PTY command, no `--json`). */
export function machineLoginArgs(name: string): string[] {
  return ["machine", "login", "--", validateMachineName(name)];
}

/** `hc machine update --json` argv. */
export function machineUpdateArgs(name: string): string[] {
  return ["machine", "update", "--json", "--", validateMachineName(name)];
}

/** `hc machine rename --json` argv. */
export function machineRenameArgs(name: string, nextName: string): string[] {
  return ["machine", "rename", "--json", "--", validateMachineName(name), validateMachineName(nextName)];
}

/** `hc machine rm --json` argv. */
export function machineRemoveArgs(name: string): string[] {
  return ["machine", "rm", "--json", "--", validateMachineName(name)];
}

export const ALLOWED_PUT_IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);

/**
 * Sanitize a filename for `hc put`: basename only, safe characters, allowed
 * image extension (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`), never empty and
 * never starting with `-` or `.`. Falls back to `pasted-<ts><ext>`.
 */
export function sanitizePutFilename(raw: string, fallbackExt = ".png", now = Date.now()): string {
  const safeFallbackExt = ALLOWED_PUT_IMAGE_EXTENSIONS.has(fallbackExt.toLowerCase())
    ? fallbackExt.toLowerCase()
    : ".png";
  // Strip any Unix or Windows directory segments and control characters first.
  const stripped = raw.replace(/[\u0000-\u001f\u007f]/g, "");
  const base = stripped.split(/[\\/]/).pop() ?? "";
  const rawExt = extname(base).toLowerCase();
  const hasAllowedExt = ALLOWED_PUT_IMAGE_EXTENSIONS.has(rawExt);
  const ext = hasAllowedExt ? rawExt : safeFallbackExt;
  const rawStem = hasAllowedExt ? base.slice(0, -rawExt.length) : rawExt ? base.slice(0, -rawExt.length) : base;
  const cleanStem = rawStem
    .replace(/\.{2,}/g, "-")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[-_.]+|[-_.]+$/g, "")
    .slice(0, 64)
    .replace(/[-_.]+$/g, "");
  return `${cleanStem || `pasted-${now}`}${ext}`;
}

/** `hc put --json -- <address> <localPath>` argv (strict `--` separator, never via a shell). */
export function putFileArgs(ref: TerminalRef, localPath: string): string[] {
  return ["put", "--json", "--", hcAddress(ref), localPath];
}

/** `hc label --json <address> key=value` argv: `key=` removes the label. */
export const labelArgs = (ref: TerminalRef, key: string, value: string | null): string[] => ["label", "--json", hcAddress(ref), `${key}=${value ?? ""}`];

/** Parse `hc put --json` output (`{"bytes":N,"path":"..."}`), falling back to a trimmed plain path line. */
export function parsePutResult(stdout: string): TerminalPutFileResult {
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new DevhqError("Herdr's hc put returned an empty response.", "HC_PUT_SHAPE");
  }
  try {
    const parsed = JSON.parse(trimmed) as { path?: unknown; bytes?: unknown };
    if (parsed && typeof parsed === "object" && typeof parsed.path === "string" && parsed.path.trim()) {
      return {
        path: parsed.path.trim(),
        ...(typeof parsed.bytes === "number" && Number.isFinite(parsed.bytes) ? { bytes: parsed.bytes } : {}),
      };
    }
  } catch {
    // Non-JSON fallback: accept a single-line plain path if hc printed plain text.
    const firstLine = trimmed
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.length > 0);
    if (firstLine && !firstLine.startsWith("{")) {
      return { path: firstLine };
    }
  }
  throw new DevhqError(`Herdr's hc put returned an unexpected response: ${trimmed.slice(0, 200)}`, "HC_PUT_SHAPE");
}

/** What a status record says, in the contract's words. hc's own words pass through; it translates nothing. */
export function statusFacts(s: HcStatusJson | null | undefined): Pick<TerminalFacts, "status" | "blockedKind" | "message" | "app"> {
  const status = s && isOneOf(STATUS_WORDS, s.state) ? s.state : "unknown";
  const kind = s?.kind;
  return {
    status,
    blockedKind: status === "blocked" && isOneOf(BLOCKED_KINDS, kind) ? kind : null,
    message: s?.msg ?? null,
    app: s?.app ?? null,
  };
}

/** A terminal record as facts. `ref` is the one asked about, when there was one. */
export function factsFromHc(t: HcTerminalJson, ref: TerminalRef = parseAddress(t.address)): TerminalFacts {
  return {
    ref,
    state: t.state === "finished" ? "finished" : "live",
    ...statusFacts(t.status),
    statusAt: t.status_ms ?? null,
    turn: t.turn ?? 0,
    pid: t.pid ?? null,
    foregroundPid: t.foreground?.pid ?? null,
    foreground: typeof t.foreground?.name === "string" ? { name: t.foreground.name, argv: t.foreground.argv ?? [] } : null,
    startedAt: t.created_ms ?? null,
    // Where the agent works, not where its terminal started: a shell opened in ~ that ran claude in a project is the project's.
    cwd: typeof t.foreground?.cwd === "string" && t.foreground.cwd !== "" ? t.foreground.cwd : t.cwd,
    labels: t.labels ?? {},
    ...(typeof t.name === "string" && t.name.trim() ? { name: t.name.trim() } : {}),
    ...(typeof t.title === "string" && t.title.trim() ? { title: t.title.trim() } : {}),
    exitCode: t.exit_code ?? null,
    // hc also gives a reason while live (spawn_pending); only an end's reason is an exit's.
    exitReason: t.state === "finished" ? (t.reason ?? null) : null,
    exitSignal: t.signal ?? null,
    finishedAt: t.finished_ms ?? null,
  };
}

export function machineState(state: string): MachineInfo["state"] {
  // A line state this code doesn't know yet is no line to run on.
  return isOneOf(LINE_STATES, state) ? state : "unreachable";
}

/** Parse `hc --version` output (e.g. `hc 0.1.21`) into a bare version string. */
export function parseHcVersion(stdout: string): string | null {
  const firstLine = stdout.split("\n").map((l) => l.trim()).find((l) => l.length > 0);
  if (!firstLine) return null;
  const cleaned = firstLine.replace(/^(?:hc|herdr-core)\s+/i, "").trim();
  return cleaned || null;
}

/** Parse `hc server status --json` into a backend-neutral DaemonStatus snapshot. */
export function daemonStatusFromHc(raw: HcServerStatusJson): DaemonStatus {
  const version = typeof raw.version === "string" && raw.version.trim() ? raw.version.trim() : null;
  const homeHost = typeof raw.core?.name === "string" && raw.core.name.trim() ? raw.core.name.trim() : null;
  const running =
    typeof raw.running === "boolean"
      ? raw.running
      : typeof raw.pid === "number"
        ? raw.pid > 0
        : Boolean(raw.core || version);
  const parts: string[] = [];
  if (typeof raw.pid === "number" && raw.pid > 0) parts.push(`pid ${raw.pid}`);
  if (typeof raw.live === "number" && raw.live >= 0) parts.push(`${raw.live} live`);
  return {
    running,
    version,
    homeHost,
    detail: parts.length > 0 ? parts.join(" · ") : null,
  };
}

/** Parse one entry of `hc machine ls --json` (or `hc machine add --json`) into a backend-neutral MachineDetail. */
export function machineDetailFromHc(m: HcMachineJson): MachineDetail {
  return {
    name: m.name,
    state: machineState(m.state ?? "connected"),
    host: typeof m.host === "string" && m.host.trim() ? m.host.trim() : null,
    target: typeof m.target === "string" && m.target.trim() ? m.target.trim() : null,
    version: typeof m.version === "string" && m.version.trim() ? m.version.trim() : null,
    ...(typeof m.home === "boolean" ? { home: m.home } : {}),
  };
}

/** Extract meaningful non-JSON diagnostic lines (such as ssh stderr printed above hc's JSON error). */
export function extractHcStderrDetail(stderr: string): string | null {
  const lines: string[] = [];
  for (const rawLine of stderr.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed) as { error?: unknown };
        if (parsed && typeof parsed === "object" && "error" in parsed) continue;
      } catch {
        // Keep non-JSON text.
      }
    }
    lines.push(trimmed);
    if (lines.length >= 2) break;
  }
  return lines.length > 0 ? lines.join(" — ") : null;
}

const PURE_NETWORK_FAILURE_RE =
  /connection refused|could not resolve hostname|name or service not known|no route to host|network is unreachable|operation timed out|connection timed out/i;
const INTERACTIVE_AUTH_SIGNAL_RE =
  /permission denied|host key verification failed|authenticity of host|enter passphrase|password:|verification code|keyboard-interactive|publickey|two-factor|2fa|mfa|interactive|tty|yes\/no/i;

/**
 * Inspect an `hc machine add` failure to tell interactive SSH prompts
 * (password, passphrase, unknown host key, 2FA, or remote hc install prompt)
 * apart from plain network/usage errors, while surfacing ssh's raw stderr line.
 */
export function classifyMachineAddFailure(
  error: HcError,
  stderr: string,
): { needsInteractiveAuth: boolean; error: string; hint?: string } {
  const rawDetail = extractHcStderrDetail(stderr);
  const combined = `${error.message}\n${error.hint ?? ""}\n${rawDetail ?? ""}`;
  const hasInteractiveSignal = INTERACTIVE_AUTH_SIGNAL_RE.test(combined);
  const isPureNetworkError = rawDetail !== null && PURE_NETWORK_FAILURE_RE.test(rawDetail) && !hasInteractiveSignal;
  const needsInteractiveAuth =
    hasInteractiveSignal ||
    ((error.kind === "needs_login" || error.kind === "auth" || error.kind === "hc_missing") && !isPureNetworkError);

  const message =
    rawDetail && !error.message.includes(rawDetail)
      ? `${error.message}: ${rawDetail}`
      : error.message;
  const hint = needsInteractiveAuth
    ? "SSH requires interactive authentication (password, passphrase, or host key). Open Terminal to complete login."
    : error.hint && !/above/i.test(error.hint)
      ? error.hint
      : undefined;
  return { needsInteractiveAuth, error: message, ...(hint ? { hint } : {}) };
}

/**
 * One line of `hc events --json` as a TerminalEvent, or null for a change
 * the contract doesn't carry (created, foreground, labels, title, …).
 * The first line is a snapshot {channel, seq, terminals}; every other is a
 * JSON-RPC notification: `event` {type, terminal, seq, data}, `heartbeat`
 * {seq}, or `missed` {seq, terminals}, the fresh snapshot hc sends a
 * subscriber that fell behind instead of the events it dropped (hc's
 * schema/README.md, "Events"). A status event's data has no time of its
 * own, so it is stamped when read. A turn event's data is {state, turn}:
 * only the new count is read, since what its `state` names (the terminal's
 * live/finished, as the stand-in has it, or the status word) isn't verified. Throws on a line that is none of these,
 * a missed without its snapshot included: a stream that changed shape, or
 * lost facts it can't give back, can't be read on, only reopened.
 */
export function parseEventLine(line: string, now: number = Date.now()): TerminalEvent | null {
  type Snapshot = { seq?: number; terminals?: HcTerminalJson[] };
  const msg = JSON.parse(line) as Snapshot & {
    jsonrpc?: string;
    method?: string;
    params?: Snapshot & { type?: string; terminal?: string; data?: Record<string, unknown> };
  };
  const p = msg.params ?? {};
  if (msg.jsonrpc === undefined || msg.method === "missed") {
    // The snapshot is in params, as in hc's README, or beside the method, as on the first line.
    const { seq, terminals } = p.terminals ? p : msg;
    if (typeof seq !== "number" || !Array.isArray(terminals)) throw new Error(`Herdr's hc events printed a line it doesn't explain: ${line}`);
    return { kind: "snapshot", seq, terminals: terminals.map((t) => factsFromHc(t)) };
  }
  if (msg.method === "heartbeat") return { kind: "heartbeat", seq: p.seq ?? 0 };
  if (msg.method !== "event" || p.terminal === undefined || p.seq === undefined) return null;
  const ref = parseAddress(p.terminal);
  const data = p.data ?? {};
  if (p.type === "status") {
    const { status, blockedKind, message } = statusFacts(data.status as HcStatusJson | null);
    return { kind: "status", ref, seq: p.seq, status, blockedKind, message, at: now };
  }
  if (p.type === "turn") {
    return typeof data.turn === "number" ? { kind: "turn", ref, seq: p.seq, turn: data.turn } : null;
  }
  if (p.type === "finished") {
    return {
      kind: "exit",
      ref,
      seq: p.seq,
      exitCode: (data.exit_code as number | null) ?? null,
      exitReason: (data.reason as string | null) ?? null,
      exitSignal: (data.signal as number | null) ?? null,
      at: (data.finished_ms as number | null) ?? now,
    };
  }
  return null;
}

/** hc's `{"error":{kind,message,hint}}` on stderr, or what it printed instead. */
export function parseHcError(stderr: string, code: number | null): HcError {
  for (const line of stderr.split("\n")) {
    try {
      const { error } = JSON.parse(line) as { error?: Partial<HcError> };
      if (error?.kind) return { kind: error.kind, message: error.message ?? error.kind, hint: error.hint ?? null };
    } catch {
      // Not JSON.
    }
  }
  const said = stderr.split("\n").map((l) => l.trim()).find((l) => l !== "");
  return { kind: "unknown", message: said ?? `it exited ${code} and printed nothing`, hint: null };
}

function failure(verb: string, e: HcError): DevhqError {
  return new DevhqError(`Herdr's hc ${verb} failed: ${e.message}`, `HC_${e.kind.toUpperCase()}`, e.hint ? { hint: e.hint } : undefined);
}

/** The kinds a failure has when hc gave no answer devhq could read: it gave up waiting (giveUp), or hc printed no error of its own (parseHcError). */
const UNANSWERED = new Set(["HC_TIMEOUT", "HC_ABORTED", "HC_UNKNOWN"]);

/**
 * Whether an `hc run` that threw `err` certainly started nothing: its
 * program was refused before hc was asked (requireProgram), hc couldn't be
 * run, or hc answered with an error of its own. When devhq gave up waiting,
 * or couldn't read hc's answer, what hc did is unknown: the terminal may be
 * there.
 */
export function runStartedNothing(err: unknown): boolean {
  if (!(err instanceof DevhqError)) return false;
  if (["RUN_NO_PROGRAM", "RUN_BAD_PROGRAM", "RUN_BAD_ENV", "HC_NOT_INSTALLED", "TMUX_NOT_INSTALLED", "TMUX_WINDOW_EXISTS"].includes(err.code)) return true;
  return err.code.startsWith("HC_") && !UNANSWERED.has(err.code);
}

/** All of a byte stream as text, with a way to stop reading it and let go of it at once. */
function drain(stream: ReadableStream<Uint8Array>): { text: Promise<string>; cancel(): void } {
  const reader = stream.getReader();
  const text = (async () => {
    const chunks: Uint8Array[] = [];
    for (let r = await reader.read(); !r.done; r = await reader.read()) chunks.push(r.value);
    return Buffer.concat(chunks).toString("utf8");
  })();
  return { text, cancel: () => void reader.cancel().catch(() => {}) };
}

/** Lines of a byte stream as they arrive, with a way to stop reading it and let go of it at once. */
function linesOf(stream: ReadableStream<Uint8Array>): { lines: AsyncGenerator<string>; cancel(): void } {
  const reader = stream.getReader();
  // Streaming, so a character split across two chunks is decoded whole.
  const decoder = new TextDecoder();
  async function* lines() {
    let buffer = "";
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      buffer += decoder.decode(r.value, { stream: true });
      for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line) yield line;
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) yield buffer.trim();
  }
  return { lines: lines(), cancel: () => void reader.cancel().catch(() => {}) };
}

// ── The backend ─────────────────────────────────────────────────────────────

export function hcTerminal(o: HcTerminalOptions = {}): Terminal {
  const bin = o.bin ?? "hc";
  const timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const mutationTimeoutMs = o.timeoutMs ?? HOST_MUTATION_TIMEOUT_MS;

  /** One hc command, in a process group (and session) of its own, so killTree can end all it started. */
  function spawn(args: string[]) {
    try {
      return Bun.spawn([bin, ...args], { env: o.env ?? process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true });
    } catch (err) {
      throw new DevhqError(`Couldn't run ${bin}: ${(err as Error).message}`, "HC_NOT_INSTALLED", {
        hint: "Install Herdr, or run devhq where its command hc is on the PATH.",
      });
    }
  }

  /** End an hc command and everything in its group. Only for one devhq gave up on: a finished call's group is left alone. */
  function killTree(proc: { pid: number }): void {
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {
      // It and its group have ended.
    }
  }

  /** What ends a wait on hc early: its time running out, or its caller giving up. */
  function giveUp(limitMs: number, signal: AbortSignal | undefined) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort = () => {};
    const why = new Promise<"late" | "aborted">((resolve) => {
      timer = setTimeout(() => resolve("late"), limitMs);
      onAbort = () => resolve("aborted");
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    const error = (w: "late" | "aborted"): HcError =>
      w === "late" ? { kind: "timeout", message: `no answer within ${limitMs / 1000} s`, hint: null } : ABORTED;
    return { why, error, done: () => (clearTimeout(timer), signal?.removeEventListener("abort", onAbort)) };
  }

  async function call(args: string[], limitMs = timeoutMs, signal?: AbortSignal): Promise<HcResult> {
    if (signal?.aborted) return { ok: false, error: ABORTED, stderr: "" };
    const proc = spawn(args);
    const [out, err] = [drain(proc.stdout), drain(proc.stderr)];
    const answer = Promise.all([out.text, err.text, proc.exited]);
    const stop = giveUp(limitMs, signal);
    const result = await Promise.race([answer, stop.why]);
    stop.done();
    if (result === "late" || result === "aborted") {
      killTree(proc);
      // Something that left its group may still hold the pipes open: let go of our ends rather than wait on it.
      out.cancel();
      err.cancel();
      return { ok: false, error: stop.error(result), stderr: "" };
    }
    const [stdout, stderr, code] = result;
    return code === 0 ? { ok: true, stdout } : { ok: false, error: parseHcError(stderr, code), stderr };
  }

  async function json<T>(args: string[], signal?: AbortSignal): Promise<T> {
    const r = await call(args, timeoutMs, signal);
    if (!r.ok) throw failure(args[0], r.error);
    return JSON.parse(r.stdout) as T;
  }

  const gone = (e: HcError) => e.kind === "not_found" || e.kind === "finished";

  /** The snapshot `hc events` opens with, after which the stream is closed. */
  async function snapshot(signal?: AbortSignal): Promise<TerminalFacts[]> {
    if (signal?.aborted) throw failure("events", ABORTED);
    const proc = spawn(["events", "--json"]);
    const out = linesOf(proc.stdout);
    const err = drain(proc.stderr);
    const stop = giveUp(timeoutMs, signal);
    try {
      const first = out.lines.next();
      first.catch(() => {}); // Left waiting when the timeout or the abort wins.
      const line = await Promise.race([first, stop.why]);
      if (line === "late" || line === "aborted") throw failure("events", stop.error(line));
      if (line.done) {
        // It ended before saying anything: the core couldn't answer.
        const ended = await Promise.race([Promise.all([proc.exited, err.text]), stop.why]);
        if (ended === "late" || ended === "aborted") throw failure("events", stop.error(ended));
        throw failure("events", parseHcError(ended[1], ended[0]));
      }
      const event = parseEventLine(line.value);
      if (event?.kind !== "snapshot") throw new DevhqError(`Herdr's hc events opened with something other than its snapshot: ${line.value}`, "HC_EVENTS_SHAPE");
      return event.terminals;
    } finally {
      stop.done();
      if (proc.exitCode === null && proc.signalCode === null) killTree(proc);
      out.cancel();
      err.cancel();
    }
  }

  const terminal: Terminal = {
    id: "hc",
    label: "Herdr Core",
    can: { status: true, machines: true, events: true, attach: true, manageHosts: true, daemonControl: true },

    async run(spec) {
      requireProgram(spec);
      const started = await json<{ address: string }>(runArgs(spec));
      const ref = parseAddress(started.address);
      return ref.machine ? ref : { machine: spec.machine, id: ref.id };
    },

    async runShell(spec) {
      const started = await json<{ address: string }>(shellRunArgs(spec));
      const ref = parseAddress(started.address);
      return ref.machine ? ref : { machine: spec.machine, id: ref.id };
    },

    async putFile(ref, file, signal) {
      if (signal?.aborted) throw failure("put", ABORTED);
      const filename = sanitizePutFilename(file.filename);
      const dir = mkdtempSync(join(tmpdir(), "devhq-hc-put-"));
      const localPath = join(dir, filename);
      try {
        writeFileSync(localPath, file.bytes);
        const r = await call(putFileArgs(ref, localPath), timeoutMs, signal);
        if (!r.ok) {
          if (gone(r.error)) throw terminalGone(ref, "hc");
          throw failure("put", r.error);
        }
        return parsePutResult(r.stdout);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },

    async setLabel(ref, key, value) {
      if (!/^[\w.-]+$/.test(key)) throw new DevhqError(`"${key}" isn't a label's name: letters, digits, ".", "_" and "-".`, "HC_LABEL_KEY");
      const r = await call(labelArgs(ref, key, value));
      if (r.ok) return;
      if (gone(r.error)) throw terminalGone(ref, "hc");
      throw failure("label", r.error);
    },

    async get(ref, signal) {
      const r = await call(["get", "--json", hcAddress(ref)], timeoutMs, signal);
      if (r.ok) return factsFromHc(JSON.parse(r.stdout) as HcTerminalJson, ref);
      if (r.error.kind === "not_found") return null;
      throw failure("get", r.error);
    },

    /**
     * One call, however many terminals hc holds: the snapshot `hc events`
     * opens with is every live terminal on home and on each connected
     * machine, as full records, where `hc ls` only summarises them (no
     * labels) and would need a `get` each. Labels are matched here, since
     * the stream's own --label filter sees only the labels given at run.
     */
    async list(q, signal) {
      const live = await snapshot(signal);
      return live.filter((f) => onMachine(f.ref.machine, q.machine) && carriesLabels(f.labels, q.labels));
    },

    async read(ref, opts = {}) {
      const lines = opts.lines === undefined ? [] : ["--lines", String(opts.lines)];
      const r = await call(["read", "--json", ...lines, hcAddress(ref)]);
      if (r.ok) {
        const { text, complete } = JSON.parse(r.stdout) as { text: string; complete: boolean };
        return { text, complete };
      }
      if (r.error.kind === "not_found") throw terminalGone(ref, "hc");
      throw failure("read", r.error);
    },

    /** hc hangs up, then terminates, then kills the program and its foreground job, and answers once it has ended. */
    async kill(ref) {
      const r = await call(["kill", "--json", hcAddress(ref)]);
      if (!r.ok) {
        if (gone(r.error)) return;
        throw failure("kill", r.error);
      }
      const after = JSON.parse(r.stdout) as HcTerminalJson;
      if (after.state !== "finished") {
        throw new DevhqError(`Herdr's hc kill ${hcAddress(ref)} answered, but it is still ${after.state}.`, "HC_KILL_INCOMPLETE");
      }
    },

    attachArgv(ref) {
      return ["hc", "attach", hcAddress(ref)];
    },

    /** One `hc connect` of its own per held terminal (hc-attach.ts). */
    attach(ref, ask, sink) {
      return hcAttach(hcAddress(ref), ask, sink, { connect: () => HcConnection.open({ bin, env: o.env ?? process.env }), backoffMs: o.backoffMs });
    },

    /**
     * An abort ends the iteration at once, without what hc had already sent
     * and without waiting on hc: its group is killed and our end of its
     * output let go, so neither a child that ignores SIGTERM nor one holding
     * the pipe can keep a read waiting.
     */
    async *events(q, signal) {
      if (signal.aborted) return;
      const proc = spawn(["events", "--json", ...labelFlags(q.labels)]);
      const out = linesOf(proc.stdout);
      const err = drain(proc.stderr);
      // The consumer stopped early, a line didn't parse, or the signal fired: don't leave the stream running.
      const release = () => {
        if (proc.exitCode === null && proc.signalCode === null) killTree(proc);
        out.cancel();
        err.cancel();
      };
      let onAbort = () => {};
      const aborted = new Promise<"aborted">((resolve) => {
        onAbort = () => {
          release();
          resolve("aborted");
        };
      });
      signal.addEventListener("abort", onAbort, { once: true });
      // A snapshot holds every event up to its seq; hc may still deliver some it queued before (README, "Events").
      let held = -Infinity;
      try {
        while (!signal.aborted) {
          const line = out.lines.next();
          line.catch(() => {}); // Left waiting when the abort wins the race below.
          const next = await Promise.race([line, aborted]);
          if (next === "aborted" || next.done) break;
          const event = parseEventLine(next.value);
          if (!event) continue;
          if (event.kind === "snapshot") held = event.seq;
          else if (event.kind !== "heartbeat" && event.seq <= held) continue;
          if (signal.aborted) return;
          yield event;
        }
        if (signal.aborted) return;
        const code = await proc.exited;
        if (code !== 0) throw failure("events", parseHcError(await err.text, code));
      } finally {
        signal.removeEventListener("abort", onAbort);
        release();
      }
    },

    async machines(signal) {
      const ls = await json<{ machines: HcMachineJson[] }>(["machine", "ls", "--json"], signal);
      return ls.machines.map((m) => ({ name: m.name, state: machineState(m.state ?? "unreachable") }));
    },

    hostControl: {
      async daemonStatus(signal) {
        try {
          const r = await call(["server", "status", "--json"], timeoutMs, signal);
          if (r.ok) {
            const parsed = JSON.parse(r.stdout) as HcServerStatusJson;
            const status = daemonStatusFromHc(parsed);
            if (!status.version) {
              const ver = await call(["--version"], timeoutMs, signal);
              if (ver.ok) status.version = parseHcVersion(ver.stdout);
            }
            return status;
          }
          if (r.error.kind === "aborted") throw failure("server status", r.error);
          let version: string | null = null;
          try {
            const ver = await call(["--version"], timeoutMs, signal);
            if (ver.ok) version = parseHcVersion(ver.stdout);
          } catch {
            // Ignore secondary version probe errors.
          }
          return {
            running: false,
            version,
            homeHost: null,
            detail: r.error.message,
          };
        } catch (err) {
          if (err instanceof DevhqError && err.code === "HC_ABORTED") throw err;
          return {
            running: false,
            version: null,
            homeHost: null,
            detail: err instanceof Error ? err.message : String(err),
          };
        }
      },

      async machineDetails(signal) {
        const ls = await json<{ machines: HcMachineJson[] }>(["machine", "ls", "--json"], signal);
        return ls.machines.map(machineDetailFromHc);
      },

      async daemonAction(action, signal) {
        let args: string[];
        try {
          args = daemonActionArgs(action);
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
        const r = await call(args, mutationTimeoutMs, signal);
        if (!r.ok) {
          if (r.error.kind === "aborted") throw failure(`server ${action}`, r.error);
          return { ok: false, error: r.error.message };
        }
        try {
          const parsed = JSON.parse(r.stdout) as HcServerStatusJson;
          const st = daemonStatusFromHc(parsed);
          const verb = action === "restart" ? "Herdr Core restarted" : "Herdr Core started";
          return { ok: true, detail: st.detail ? `${verb} (${st.detail})` : verb };
        } catch {
          return { ok: true, detail: action === "restart" ? "Herdr Core restarted" : "Herdr Core started" };
        }
      },

      async addMachine(spec, signal) {
        let args: string[];
        try {
          args = machineAddArgs({ target: spec.target, name: spec.name, json: true, install: true });
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
        const r = await call(args, mutationTimeoutMs, signal);
        if (!r.ok) {
          if (r.error.kind === "aborted") throw failure("machine add", r.error);
          const classified = classifyMachineAddFailure(r.error, r.stderr);
          return {
            ok: false,
            needsInteractiveAuth: classified.needsInteractiveAuth,
            ...(classified.hint ? { hint: classified.hint } : {}),
            error: classified.error,
          };
        }
        try {
          const parsed = JSON.parse(r.stdout) as HcMachineJson;
          return { ok: true, machine: machineDetailFromHc(parsed) };
        } catch {
          return { ok: true };
        }
      },

      async updateMachine(name, signal) {
        let args: string[];
        try {
          args = machineUpdateArgs(name);
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
        const r = await call(args, mutationTimeoutMs, signal);
        if (!r.ok) {
          if (r.error.kind === "aborted") throw failure("machine update", r.error);
          const rawDetail = extractHcStderrDetail(r.stderr);
          const message =
            rawDetail && !r.error.message.includes(rawDetail)
              ? `${r.error.message}: ${rawDetail}`
              : r.error.message;
          return { ok: false, error: message };
        }
        let detail = `Updated ${name.trim()}`;
        try {
          const parsed = JSON.parse(r.stdout) as { version?: string; host?: string; name?: string };
          if (typeof parsed.version === "string" && parsed.version.trim()) {
            detail = `Updated ${parsed.name ?? name.trim()} to v${parsed.version.trim().replace(/^v/, "")}`;
          }
        } catch {
          const line = r.stdout.split("\n").map((l) => l.trim()).find(Boolean);
          if (line) detail = line;
        }
        return { ok: true, detail };
      },

      async renameMachine(name, nextName, signal) {
        let args: string[];
        try {
          args = machineRenameArgs(name, nextName);
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
        const r = await call(args, timeoutMs, signal);
        if (!r.ok) {
          if (r.error.kind === "aborted") throw failure("machine rename", r.error);
          return { ok: false, error: r.error.message };
        }
        return { ok: true };
      },

      async removeMachine(name, signal) {
        let args: string[];
        try {
          args = machineRemoveArgs(name);
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
        const r = await call(args, timeoutMs, signal);
        if (!r.ok) {
          if (r.error.kind === "aborted") throw failure("machine rm", r.error);
          return { ok: false, error: r.error.message };
        }
        return { ok: true };
      },

      async launchInteractiveHostCommand(args) {
        if (args.kind !== "login" && args.kind !== "add") {
          throw new DevhqError(`Unsupported interactive host command ${JSON.stringify(args.kind)}.`, "USAGE");
        }
        const suffix = randomBytes(2).toString("hex");
        if (args.kind === "login") {
          const validName = validateMachineName(args.targetOrName);
          const termName = sanitizeTerminalName(`auth-${validName.slice(0, 20)}-${suffix}`, `auth-${suffix}`);
          return terminal.run({
            machine: null,
            argv: [bin, ...machineLoginArgs(validName)],
            cwd: homedir(),
            labels: {
              [ROLE_LABEL]: HOST_AUTH_ROLE,
              where: `Host Auth / Login ${validName}`,
            },
            name: termName,
          });
        }
        const validTarget = validateMachineTarget(args.targetOrName);
        const validName = args.name?.trim() ? validateMachineName(args.name) : undefined;
        const display = validName ?? validTarget;
        const termName = sanitizeTerminalName(`add-${display.slice(0, 21)}-${suffix}`, `add-${suffix}`);
        return terminal.run({
          machine: null,
          argv: [bin, ...machineAddArgs({ target: validTarget, name: validName, json: false, install: false })],
          cwd: homedir(),
          labels: {
            [ROLE_LABEL]: HOST_AUTH_ROLE,
            where: `Host Auth / Add ${display}`,
          },
          name: termName,
        });
      },
    },

    /** Called only by Chrome Canvas on explicit user Send click (#48, amending #23). Never forces past a prompt. */
    async send(ref, text) {
      const r = await call(["send", "--json", "--", hcAddress(ref), text], SEND_TIMEOUT_MS);
      if (r.ok) return "sent";
      if (r.error.kind === "blocked") return "blocked";
      if (gone(r.error)) return "gone";
      throw failure("send", r.error);
    },

    /** A blocked prompt's answer, on his explicit click only (blocked-respond.ts). hc presses them after ~3 s of quiet. */
    async pressKeys(ref, keys) {
      const r = await call(["keys", "--json", hcAddress(ref), ...promptKeys(keys)], SEND_TIMEOUT_MS);
      if (r.ok) return "sent";
      if (gone(r.error)) return "gone";
      throw failure("keys", r.error);
    },

    /** Text typed past a blocked prompt (its "tell it what to change" box), on his explicit click only. send never forces. */
    async sendForce(ref, text) {
      const r = await call(["send", "--force", "--json", "--", hcAddress(ref), promptText(text)], SEND_TIMEOUT_MS);
      if (r.ok) return "sent";
      if (gone(r.error)) return "gone";
      throw failure("send", r.error);
    },

    /** v2.x only: no caller in v2.0 (decision #23). Stops the turn, not the program. */
    async interrupt(ref) {
      const r = await call(["interrupt", "--json", hcAddress(ref)]);
      if (!r.ok && !gone(r.error)) throw failure("interrupt", r.error);
    },
  };
  return terminal;
}
