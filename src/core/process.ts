import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
  unlinkSync,
} from "fs";
import { randomUUID } from "crypto";
import { constants } from "os";
import { basename, join } from "path";
import { stateDir } from "./layout";

// ── PID/session file management ─────────────────────────────────────────────

export interface ServiceProcess {
  pid: number;
  sid: number;
  port: number;
  /**
   * When the process started, in clock ticks since boot (/proc/<pid>/stat),
   * recorded with the pid so a later look can tell the service from another
   * process given its pid since. Missing outside Linux, and in pid files
   * written before devhq recorded it.
   */
  start?: number;
  /** When it was started (epoch ms): how long it has had to become healthy. Missing in older pid files. */
  started_at?: number;
}

/** Where a workspace's pid files are, made if missing: for writers. */
export function pidsDir(wsDir: string): string {
  const dir = pidsPath(wsDir);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Where a workspace's pid files are, made or not: reads leave the workspace as they found it. */
function pidsPath(wsDir: string): string {
  return join(stateDir(wsDir), "pids");
}

export function logsDir(wsDir: string): string {
  const dir = join(stateDir(wsDir), "logs");
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * A service's name as its files' name: an added repo's service is
 * `<project>/<service>` (workspace-services.ts), and its pid file, log and
 * lock are files beside the others', not in a folder of their own. `/` is
 * written `%2F`, and `%` itself `%25`, so the name reads back exactly and
 * no two names share a file: `/` as `~` once made `api/web` and `api~web`
 * one service. A name with neither, as every name was before added repos,
 * is its own file name, so the files of workspaces made then still read.
 */
export const serviceFileStem = (service: string): string => service.replace(/%/g, "%25").replace(/\//g, "%2F");

/** The service a file stem names, or null for a stem no name is written as. */
function serviceOfStem(stem: string): string | null {
  const service = stem.replace(/%2F|%25/g, (code) => (code === "%2F" ? "/" : "%"));
  return serviceFileStem(service) === stem ? service : null;
}

/** Where a service's output goes; `svc logs` reads it back. */
export function serviceLogPath(wsDir: string, service: string): string {
  return join(logsDir(wsDir), `${serviceFileStem(service)}.log`);
}

export function writeServiceProcess(wsDir: string, service: string, proc: ServiceProcess): void {
  writeFileSync(join(pidsDir(wsDir), `${serviceFileStem(service)}.json`), JSON.stringify(proc));
}

export function readServiceProcess(wsDir: string, service: string): ServiceProcess | null {
  const jsonPath = join(pidsPath(wsDir), `${serviceFileStem(service)}.json`);
  if (existsSync(jsonPath)) {
    try {
      return JSON.parse(readFileSync(jsonPath, "utf8")) as ServiceProcess;
    } catch {
      return null;
    }
  }
  return null;
}

export function removeServiceProcess(wsDir: string, service: string): void {
  const jsonPath = join(pidsPath(wsDir), `${serviceFileStem(service)}.json`);
  if (existsSync(jsonPath)) unlinkSync(jsonPath);
}

export function readAllServiceProcesses(wsDir: string): Record<string, ServiceProcess> {
  const dir = pidsPath(wsDir);
  const procs: Record<string, ServiceProcess> = {};
  if (!existsSync(dir)) return procs;

  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".json")) continue;
    const service = serviceOfStem(file.slice(0, -".json".length));
    if (service === null) continue;
    const proc = readServiceProcess(wsDir, service);
    if (proc) procs[service] = proc;
  }
  return procs;
}

// ── Process lifecycle ────────────────────────────────────────────────────────

export function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Wrap a simple command with `exec` so bash replaces itself,
 * giving us the real process PID instead of bash's PID.
 * Skip compound commands (&&, ||, ;, |, newlines), leading `KEY=VAL`
 * environment assignments (where `exec KEY=VAL ...` would search PATH for
 * `KEY=VAL` and exit 127), and commands that already start with `exec` or a
 * shell keyword/builtin/subshell.
 */
export function wrapWithExec(command: string): string {
  if (/[&|;\n]/.test(command)) return command;
  if (/^\s*[A-Za-z_][A-Za-z0-9_]*=/.test(command)) return command;
  if (/^\s*(?:exec|if|for|while|until|case|select|export|cd|source|\.)(?:\s|$)/.test(command)) return command;
  if (/^\s*[({!]/.test(command)) return command;
  return `exec ${command}`;
}

/**
 * The files beside a service's log, which its wrapper writes:
 *   .times  when each line came: `<epoch s> <index of the first line written that second>`
 *   .exit   how its last run ended by itself: `<exit code> <epoch ms>`; none after a stop
 */
export function runFiles(logFile: string): { times: string; exit: string } {
  const base = logFile.replace(/\.log$/, "");
  return { times: `${base}.times`, exit: `${base}.exit` };
}

/**
 * Where one start's wrapper hands over its program's pid and its session's:
 * a file of that start's own, so two starts at once can't take each other's.
 */
const handoverPath = (logFile: string): string => `${logFile.replace(/\.log$/, "")}.${randomUUID()}.child`;

/**
 * What writes a service's output to its log: `perl -e LOG_WRITER <log>
 * <times>`, reading the output's pipe. It writes each chunk to the log as it
 * arrives, so a line is there as soon as it is printed, and a line without
 * its newline yet is there too (a SIGKILL at the end of a stop loses
 * nothing already printed); and, at the first chunk of each second, which
 * line that chunk falls in, to the times file, which `svc logs --since`
 * reads. It ignores TERM, INT and HUP, so what a service prints while it
 * shuts down on svc stop's SIGTERM still lands, and it reads to the end
 * whatever becomes of its files, so a write never fails for want of a
 * reader. At the end it ends a last line that had no newline.
 *
 * awk did this before, but mawk (Pop!_OS's awk) reads a pipe in blocks, so
 * a line waited there until a block filled or the service ended, and awk
 * keeps a line until its newline. perl reads what has arrived, is on every
 * Debian-family system and on macOS, and holds a few MB where a bun process
 * would hold 37.
 */
const LOG_WRITER = String.raw`
$SIG{$_} = "IGNORE" for qw(TERM INT HUP);
my ($log, $times) = @ARGV;
open(my $out, ">>", $log);
open(my $marks, ">>", $times);
my ($lines, $second, $last) = (0, -1, "\n");
for (;;) {
  my $n = sysread(STDIN, my $chunk, 65536);
  next if !defined($n) && $!{EINTR};
  last if !$n;
  my $now = time;
  if ($now != $second) { syswrite($marks, "$now $lines\n") if $marks; $second = $now; }
  syswrite($out, $chunk) if $out;
  $lines += ($chunk =~ tr/\n//);
  $last = substr($chunk, -1);
}
syswrite($out, "\n") if $out && $last ne "\n";
`;

/**
 * What a service runs under: `bash -c SERVICE_WRAPPER devhq-service
 * <log> <times> <exit> <handover> <command> <writer>` spawned with
 * `detached: true` (so the OS calls setsid(2) without needing a `setsid`
 * CLI binary, which macOS does not ship). bash leads the session, so one
 * group kill reaches everything the service starts (svc stop), and:
 *
 *   - Output goes through the log writer (LOG_WRITER); a SIGKILL of the
 *     group ends it with the rest.
 *   - The command runs in a child `"$BASH" -c` (`exec`ed when simple, so
 *     its `$$` is the program's own pid — portable to macOS's bash 3.2
 *     which has no `$BASHPID`), handed over with the session's `$$` in a
 *     file of this start's own (handoverPath).
 *   - The outer bash waits for it and writes its exit code and timestamp
 *     (using `$EPOCHREALTIME` on bash 5+, else perl Time::HiRes on bash
 *     3.2), so `svc why` can say how it ended. A group kill takes bash
 *     first, so a stop leaves no exit record: what ended it is the stop.
 */
const SERVICE_WRAPPER = [
  `log=$1 times=$2 exitf=$3 childf=$4 cmd=$5 writer=$6`,
  `exec > >(exec perl -e "$writer" -- "$log" "$times" 2>/dev/null) 2>&1`,
  `"$BASH" -c 'printf "%s %s\\n" "$$" "$1" > "$2"; eval "$3"' devhq-cmd "$$" "$childf" "$cmd"`,
  `code=$?`,
  'if [ -n "${EPOCHREALTIME:-}" ]; then us=${EPOCHREALTIME/[.,]/}; ms=$((us / 1000)); else ms=$(perl -MTime::HiRes=time -e \'printf "%d\\n", time()*1000\' 2>/dev/null || printf \'%s000\' "$(date +%s)"); fi',
  `printf '%s %s\\n' "$code" "$ms" > "$exitf"`,
  `exit "$code"`,
].join("\n");

/** How long a service's wrapper has to hand over its program's pid. */
const HANDOVER_MS = 5_000;

/**
 * Start a service in a session of its own (SERVICE_WRAPPER), its output in
 * `logFile`, and return its program's pid, the session's, and when it
 * started. The log and its times are new files, not the last run's emptied:
 * a follow can tell a restart by the inode however fast it came
 * (followLog), and what is left of an old run still writing writes into
 * the old ones. There is no exit record until the run ends.
 */
export async function spawnService(
  command: string,
  cwd: string,
  logFile: string,
  env: Record<string, string>,
): Promise<ServiceProcess> {
  // Without it the service would write into a pipe nothing reads, and die of SIGPIPE.
  if (!Bun.which("perl", { PATH: env.PATH ?? process.env.PATH ?? "" })) throw new Error("perl isn't on PATH, and it writes the service's log");
  const files = runFiles(logFile);
  for (const path of [logFile, files.times]) {
    rmSync(path, { force: true });
    writeFileSync(path, "");
  }
  rmSync(files.exit, { force: true });
  const handoverFile = handoverPath(logFile);

  // What bash says before its output reaches the log writer (a bad command line, say) still lands in the log.
  const fd = openSync(logFile, "a");
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(
      ["bash", "-c", SERVICE_WRAPPER, "devhq-service", logFile, files.times, files.exit, handoverFile, wrapWithExec(command), LOG_WRITER],
      { cwd, stdin: "ignore", stdout: fd, stderr: fd, env: { ...process.env, ...env }, detached: true },
    );
  } finally {
    closeSync(fd);
  }
  // Detach so the process survives the CLI exiting
  proc.unref();

  const startedAt = Date.now();
  const handover = await readHandover(handoverFile, HANDOVER_MS);
  rmSync(handoverFile, { force: true });
  // Not left running where nothing tracks it.
  const refuse = (why: string): never => {
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {
      // Already gone.
    }
    throw new Error(why);
  };
  if (!handover) return refuse(`its wrapper didn't start (bash must be on PATH): ${readFileSync(logFile, "utf8").trim().slice(0, 200) || "no output"}`);
  // The session handed over is the one this start made, led by the wrapper
  // it spawned, and the program is that wrapper's child (unless it has
  // already ended). Its parent, not its session: a program may leave the
  // session at once (`setsid server` as the command).
  const stat = processStat(handover.pid);
  if (handover.sid !== proc.pid || (stat !== null && stat.ppid !== proc.pid)) {
    return refuse(`its wrapper (pid ${proc.pid}) handed over pid ${handover.pid} in session ${handover.sid}, not its own program and session`);
  }
  // Its start time is set when it is forked and kept through the exec.
  const start = stat?.start ?? null;
  return { pid: handover.pid, sid: handover.sid, port: 0, started_at: startedAt, ...(start === null ? {} : { start }) };
}

/** The pids a wrapper hands over in `path`, once it has written them whole (to the newline); null after `timeoutMs`. */
async function readHandover(path: string, timeoutMs: number): Promise<{ pid: number; sid: number } | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const text = readFileSync(path, "utf8");
      const [pid, sid] = text.trim().split(" ").map(Number);
      if (text.endsWith("\n") && pid > 0 && sid > 0) return { pid, sid };
    } catch {
      // Not written yet.
    }
    if (Date.now() > deadline) return null;
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** How a service's last run ended by itself. */
export interface ExitRecord {
  code: number;
  /** The signal that killed it, when the code says one did (128 + its number). */
  signal: string | null;
  at: number;
}

const SIGNAL_NAMES = new Map(Object.entries(constants.signals).map(([name, n]) => [n, name]));

/** The exit record beside `logFile`; null when its last run hasn't ended by itself (running, stopped, or started before devhq kept one). */
export function readExitRecord(logFile: string): ExitRecord | null {
  try {
    const [code, at] = readFileSync(runFiles(logFile).exit, "utf8").trim().split(" ").map(Number);
    if (!Number.isInteger(code) || !Number.isInteger(at)) return null;
    return { code, signal: code > 128 ? (SIGNAL_NAMES.get(code - 128) ?? null) : null, at };
  } catch {
    return null;
  }
}

/** Forget how the last run ended: a stop ends it, not an exit. */
export function clearExitRecord(logFile: string): void {
  rmSync(runFiles(logFile).exit, { force: true });
}

// ── Whether a pid file's process is still its service ───────────────────────

/** Parse macOS `ps -o cputime=` (`M:SS.cc`, `HH:MM:SS`, `D-HH:MM:SS`) into centisecond ticks. */
function parseDarwinCpuTicks(text: string): number {
  let days = 0;
  let rest = text;
  const dash = rest.indexOf("-");
  if (dash !== -1) {
    days = Number(rest.slice(0, dash)) || 0;
    rest = rest.slice(dash + 1);
  }
  const parts = rest.split(":");
  let seconds = days * 86400;
  if (parts.length === 2) seconds += (Number(parts[0]) || 0) * 60 + (Number(parts[1]) || 0);
  else if (parts.length === 3) seconds += (Number(parts[0]) || 0) * 3600 + (Number(parts[1]) || 0) * 60 + (Number(parts[2]) || 0);
  return Math.round(seconds * 100);
}

/** Process metadata on macOS via `ps` (used when `procDir` is the default `/proc`). */
function darwinProcessStat(pid: number): { name: string; state: string; ppid: number; start: number; cpuTicks: number } | null {
  const r = Bun.spawnSync(["ps", "-w", "-w", "-p", String(pid), "-o", "ppid=,state=,lstart=,cputime=,ucomm="], {
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
  });
  if (r.exitCode !== 0) return null;
  const line = r.stdout.toString().trim();
  if (!line) return null;
  const m = /^(\d+)\s+(\S+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(\S+)\s+(.+)$/.exec(line);
  if (!m) return null;
  const ppid = Number(m[1]);
  const state = m[2][0];
  const startMs = Date.parse(`${m[3]} UTC`);
  if (!Number.isFinite(startMs) || startMs <= 0) return null;
  return { name: basename(m[5].trim()), state, ppid, start: Math.floor(startMs / 1000), cpuTicks: parseDarwinCpuTicks(m[4]) };
}

/**
 * A process's name, state letter, parent, start time and CPU time, from
 * /proc/<pid>/stat on Linux or `ps` on macOS; null when it can't be read.
 * `procDir` `/proc/<pid>/task` reads one thread of it (or a test fixture).
 */
export function processStat(pid: number, procDir = "/proc"): { name: string; state: string; ppid: number; start: number; cpuTicks: number } | null {
  if (procDir === "/proc" && process.platform === "darwin") return darwinProcessStat(pid);
  let text: string;
  try {
    text = readFileSync(join(procDir, String(pid), "stat"), "utf8");
  } catch {
    return null;
  }
  // Its name, in parentheses, may hold spaces and parentheses: the fields after the last ")" are fixed.
  // They begin at field 3, the state; the parent is field 4, user and system time fields 14 and 15, the start time field 22.
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
  const start = Number(fields[19]);
  if (!Number.isInteger(start)) return null;
  const name = text.slice(text.indexOf("(") + 1, text.lastIndexOf(")"));
  return { name, state: fields[0], ppid: Number(fields[1]), start, cpuTicks: Number(fields[11]) + Number(fields[12]) };
}

/** When process `pid` started (clock ticks since boot on Linux, epoch seconds on macOS); null once it has gone. */
export function processStartTicks(pid: number, procDir = "/proc"): number | null {
  return processStat(pid, procDir)?.start ?? null;
}

/** Whether a pid file's process is still the service it names. */
export type Liveness = "running" | "dead" | "unknown";

/**
 * Whether the process a service's pid file names is still that service. A
 * pid outlives its process: once the service has died the kernel may give
 * the number to anything else, which isRunning alone would take for the
 * service. So:
 *   - no process by that number, or a zombie: dead;
 *   - with the start time recorded with the pid (spawnService): the same
 *     process only if it started then, so another start time is dead;
 *   - without one (a pid file from before devhq recorded it, v1's too): the
 *     DEVHQ_WORKSPACE and DEVHQ_SERVICE markers it was started with
 *     (serviceMarker) are this service's, so running; another service's,
 *     so dead; or not there at all, as for a service devhq started before
 *     it marked them, which can't be told from anything else: unknown;
 *   - unreadable process table: unknown.
 * Unknown is never a death and never a return: what must act on a service
 * (stop, start) treats it as running, as devhq always has, and the watcher
 * claims nothing.
 */
export function serviceLiveness(proc: ServiceProcess, marker: Record<string, string>, procDir = "/proc"): Liveness {
  if (!isRunning(proc.pid)) return "dead";
  const stat = processStat(proc.pid, procDir);
  if (!stat) return "unknown";
  if (stat.state === "Z") return "dead";
  if (proc.start !== undefined) return stat.start === proc.start ? "running" : "dead";
  if (procDir === "/proc" && process.platform === "darwin") return darwinMarkerLiveness(proc.pid, marker);
  const env = environOf(join(procDir, String(proc.pid)));
  if (!env) return "unknown";
  if (carriesMarker(env, marker)) return "running";
  const marked = [...env].some((v) => Object.keys(marker).some((k) => v.startsWith(`${k}=`)));
  return marked ? "dead" : "unknown";
}

/**
 * Whether to show a service as running: its pid file names a process not
 * known dead to be it (serviceLiveness), so a pid another process has taken
 * since isn't, and unknown is, as wherever devhq acts on a service.
 */
export function serviceRunning(proc: ServiceProcess | null, wsDir: string, service: string): proc is ServiceProcess {
  return proc !== null && serviceLiveness(proc, serviceMarker(wsDir, service)) !== "dead";
}

/** Whether any process is left in process group `pgid`. */
function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Kill a session group: SIGTERM, up to 3 s for every process in it to end,
 * then SIGKILL. It waits on the whole group, not its leader: a service's
 * wrapper dies at the first signal while the program it runs is still
 * shutting down.
 */
export async function killSession(sid: number): Promise<boolean> {
  if (!groupAlive(sid)) return true;

  try {
    process.kill(-sid, "SIGTERM");
  } catch {
    // Process group may already be dead
    return true;
  }

  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if (!groupAlive(sid)) return true;
  }

  try {
    process.kill(-sid, "SIGKILL");
  } catch {
    // Already dead
  }

  await new Promise((r) => setTimeout(r, 200));
  return !groupAlive(sid);
}

// ── Which processes are a service's own ──────────────────────────────────────

/**
 * Environment variables that mark a process as one of a workspace's
 * services. Every child inherits them, including one that leaves the
 * service's session (a self-daemonizing server), so stop can still find it.
 * The folder is resolved so a symlinked path marks the same way.
 */
export function serviceMarker(wsDir: string, service: string): Record<string, string> {
  return { DEVHQ_WORKSPACE: markerDir(wsDir), DEVHQ_SERVICE: service };
}

/** The workspace folder as its services' DEVHQ_WORKSPACE names it. */
export function markerDir(wsDir: string): string {
  try {
    return realpathSync(wsDir);
  } catch {
    return wsDir; // Missing folder: mark with the path as given.
  }
}

/** Socket inodes listening on a TCP port (IPv4 and IPv6), from /proc/net. */
function listeningSocketInodes(port: number, procDir: string): Set<string> {
  const inodes = new Set<string>();
  for (const table of ["net/tcp", "net/tcp6"]) {
    let text: string;
    try {
      text = readFileSync(join(procDir, table), "utf8");
    } catch {
      continue;
    }
    // Columns: sl local_address rem_address st tx:rx tr:when retrnsmt uid timeout inode
    for (const line of text.split("\n").slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 10 || cols[3] !== "0A") continue; // 0A = LISTEN
      if (parseInt(cols[1].split(":")[1], 16) === port) inodes.add(cols[9]);
    }
  }
  return inodes;
}

/** A process's environment as it started, `K=V` each; null for another user's process, or one gone. */
function environOf(pidDir: string): Set<string> | null {
  try {
    return new Set(readFileSync(join(pidDir, "environ"), "utf8").split("\0"));
  } catch {
    return null;
  }
}

const carriesMarker = (env: Set<string>, marker: Record<string, string>) =>
  Object.entries(marker).every(([k, v]) => env.has(`${k}=${v}`));

function hasMarker(pidDir: string, marker: Record<string, string>): boolean {
  const env = environOf(pidDir);
  return env !== null && carriesMarker(env, marker);
}

function holdsSocket(pidDir: string, inodes: Set<string>): boolean {
  let fds: string[];
  try {
    fds = readdirSync(join(pidDir, "fd"));
  } catch {
    return false;
  }
  return fds.some((fd) => {
    try {
      const target = readlinkSync(join(pidDir, "fd", fd));
      return target.startsWith("socket:[") && inodes.has(target.slice(8, -1));
    } catch {
      return false;
    }
  });
}

/** Whether a whitespace-delimited `k=v` entry appears in `ps -E` command+env output. */
function psLineHasEnv(line: string, k: string, v: string): boolean {
  const token = `${k}=${v}`;
  let idx = line.indexOf(token);
  while (idx !== -1) {
    const beforeOk = idx === 0 || line[idx - 1] === " " || line[idx - 1] === "\t";
    const after = idx + token.length;
    const afterOk = after === line.length || line[after] === " " || line[after] === "\t";
    if (beforeOk && afterOk) return true;
    idx = line.indexOf(token, idx + 1);
  }
  return false;
}

const psLineHasMarker = (line: string, marker: Record<string, string>): boolean =>
  Object.entries(marker).every(([k, v]) => psLineHasEnv(line, k, v));

function darwinMarkerLiveness(pid: number, marker: Record<string, string>): Liveness {
  const r = Bun.spawnSync(["ps", "-E", "-w", "-w", "-p", String(pid), "-o", "command="]);
  if (r.exitCode !== 0) return "unknown";
  const line = r.stdout.toString().trim();
  if (!line) return "unknown";
  if (psLineHasMarker(line, marker)) return "running";
  const hasAnyKey = Object.keys(marker).some((k) => new RegExp(`(?:^|\\s)${k}=`).test(line));
  return hasAnyKey ? "dead" : "unknown";
}

function darwinMarkedInPids(pids: number[] | null, marker: Record<string, string>): number[] {
  const argv =
    pids === null
      ? ["ps", "-E", "-w", "-w", "-a", "-x", "-o", "pid=,command="]
      : ["ps", "-E", "-w", "-w", "-p", pids.join(","), "-o", "pid=,command="];
  const r = Bun.spawnSync(argv);
  if (r.exitCode !== 0) return [];
  const found: number[] = [];
  for (const raw of r.stdout.toString().split("\n")) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(raw);
    if (!m) continue;
    const pid = Number(m[1]);
    if (pid === process.pid) continue;
    if (psLineHasMarker(m[2], marker)) found.push(pid);
  }
  return found;
}

function darwinListeningPids(port: number): number[] {
  const r = Bun.spawnSync(["lsof", "-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]);
  if (r.exitCode !== 0) return [];
  const pids = new Set<number>();
  for (const line of r.stdout.toString().split("\n")) {
    const pid = Number(line.trim());
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) pids.add(pid);
  }
  return [...pids];
}

/**
 * Processes carrying `marker` that listen on `port`: what is left of a
 * service after its session is gone and still holds its port. Only marked
 * processes are candidates, so another workspace's service, or anything
 * devhq didn't start, is never picked even when it holds the same port.
 */
export function ownPortHolders(
  port: number,
  marker: Record<string, string>,
  procDir = "/proc",
): number[] {
  if (procDir === "/proc" && process.platform === "darwin") {
    const listeners = darwinListeningPids(port);
    return listeners.length === 0 ? [] : darwinMarkedInPids(listeners, marker);
  }
  const inodes = listeningSocketInodes(port, procDir);
  if (inodes.size === 0) return [];
  return markedProcesses(marker, procDir).filter((pid) => holdsSocket(join(procDir, String(pid)), inodes));
}

/**
 * Processes carrying `marker`, whatever session they are in now: a
 * service's program, what it started and its log writer, and, once its
 * program has ended, whatever of it lives on (a server that daemonized). Only devhq's spawn of the service sets the markers, and
 * every child inherits them, so nothing else is picked.
 */
export function markedProcesses(marker: Record<string, string>, procDir = "/proc"): number[] {
  if (procDir === "/proc" && process.platform === "darwin") return darwinMarkedInPids(null, marker);
  let entries: string[];
  try {
    entries = readdirSync(procDir);
  } catch {
    return [];
  }
  return entries
    .filter((e) => /^\d+$/.test(e) && Number(e) !== process.pid)
    .filter((e) => hasMarker(join(procDir, e), marker))
    .map(Number);
}

/** SIGTERM the processes, wait up to 3 s, then SIGKILL any left. */
async function killProcesses(pids: number[]): Promise<void> {
  const signal = (sig: NodeJS.Signals) => {
    for (const pid of pids) {
      try {
        process.kill(pid, sig);
      } catch {
        // already gone
      }
    }
  };
  signal("SIGTERM");
  for (let i = 0; i < 6 && pids.some(isRunning); i++) {
    await new Promise((r) => setTimeout(r, 500));
  }
  if (pids.some(isRunning)) signal("SIGKILL");
}

/**
 * Stop a service:
 * 1. Kill its session group (SIGTERM, wait, SIGKILL), given `proc`, its pid
 *    file's process, still the service. One whose program has ended isn't
 *    given: its session's number may be another's by now.
 * 2. Kill whatever of it is left, every process still carrying its markers
 *    (markedProcesses): one that left the session (a server that
 *    daemonizes, holding its port or not), and, after its program ended,
 *    all of it. This replaces `fuser -k <port>`, which killed whatever held
 *    the port, another workspace's service included.
 */
export async function stopServiceProcess(proc: ServiceProcess | null, marker: Record<string, string>): Promise<void> {
  if (proc) await killSession(proc.sid);
  const left = markedProcesses(marker);
  if (left.length > 0) await killProcesses(left);
}

/**
 * The most a service's hook (pre_start, post_start, pre_stop, stop) may
 * take: long enough for an install, and a bound all the same, since a
 * cleanup the watcher makes runs them, and one that hangs would hold the
 * watcher up.
 */
export const HOOK_TIMEOUT_MS = 15 * 60_000;

/**
 * Run a command synchronously, returning success/failure, at most
 * HOOK_TIMEOUT_MS: one still running then is killed, and fails.
 */
export function runCommand(
  command: string,
  cwd: string,
  env?: Record<string, string>
): { ok: boolean; output: string } {
  const result = Bun.spawnSync(["bash", "-c", command], {
    cwd,
    env: env ? { ...process.env, ...env } : process.env,
    timeout: HOOK_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  if (result.exitedDueToTimeout) return { ok: false, output: `it didn't finish within ${HOOK_TIMEOUT_MS / 60_000} min, so it was stopped` };
  const output = result.stdout.toString() + result.stderr.toString();
  return { ok: result.exitCode === 0, output: output.trim() };
}
