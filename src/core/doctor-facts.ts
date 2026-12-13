import { Database } from "bun:sqlite";
import { spawnSync, type SpawnSyncReturns } from "child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync } from "fs";
import { homedir, tmpdir, userInfo } from "os";
import { dirname, join } from "path";
import { baseDomain, caddyfileNow, caddyfilePath, caddyStatus, collectPreviews, readCaddyfile, renderCaddyfile } from "./caddy";
import { loadProjectConfig, type DevhqConfig } from "./config";
import {
  appliedVersionsOf,
  applyMigration,
  closing,
  configureConnection,
  dbPath,
  loadMigrations,
  pendingMigrations,
  readUntouched,
  withConnection,
} from "./db";
import { listDevices } from "./devices";
import {
  HARNESSES,
  type BackupFacts,
  type CaddyFacts,
  type DatabaseFacts,
  type DataFacts,
  type DoctorFacts,
  type Fact,
  type GhFacts,
  type HcFacts,
  type Listener,
  type ListenerProcess,
  type LoginFacts,
  type MemoryFacts,
  type PreviewFacts,
  type ProbeAnswer,
  type SkillsFacts,
  SKILL_TOOLS,
  type SkillTool,
} from "./doctor";
import { projectsJsonOf } from "./memory-map";
import { homeDir } from "./paths";
import { caddyEnvPath, cloudflareTokenProblem, previewOrigin, readCaddyEnvFile, readPreviewSetup, type PreviewsOn } from "./previews";
import { markerDir } from "./process";
import { listProjects } from "./registry";
import { skillLinks, skillsFolderInTheWay } from "./skills-link";
import { retiredSettings } from "./user-config";
import { listWorkspaces } from "./workspaces";
import { currentPairingMode } from "../server/guard";
import { DevhqError } from "../ui";

/**
 * Reading what devhq doctor judges (the checks are in doctor.ts). Everything
 * here only reads:
 *
 * - The database is opened read-only. When migrations are pending, the data
 *   is read from a copy in a temp folder with them applied, so the checks
 *   see it as the next devhq command will leave it.
 * - Machine facts that live in the home folder (the login shell's dotfiles,
 *   ~/.agents, ~/.ssh/config) come from $HOME, as the harnesses and
 *   ~/.agents/bin/memory-path read them, not from DEVHQ_HOME, which only
 *   pins devhq's own data.
 * - A harness's `--version` runs with an empty temp HOME, since some write
 *   on every start (codex creates ~/.codex/tmp/).
 *
 * Each reader that fails becomes a Fact with the reason, never an exception.
 */

export interface GatherOptions {
  /** The database file (default: the one getDb() opens). */
  dbPath: string;
  /** devhq's home, whose dashboard counts (default: DEVHQ_HOME, else HOME). */
  home: string;
  /** Where the login dotfiles, ~/.agents and ~/.ssh live (default: HOME). */
  userHome: string;
  /** The login shell (default: $SHELL, else /bin/sh). */
  shell: string;
  /** The environment hc, ss and the harness lookups run with (default: this process's). */
  env: NodeJS.ProcessEnv;
  procDir: string;
  now: number;
}

export function gatherFacts(opts: Partial<GatherOptions> = {}): DoctorFacts {
  const path = opts.dbPath ?? dbPath();
  const userHome = opts.userHome ?? homedir();
  const env = opts.env ?? process.env;
  const database = attempt(() => readDatabase(path));
  return {
    now: opts.now ?? Date.now(),
    home: opts.home ?? homeDir(),
    database,
    backups: attempt(() => readBackups(path)),
    data: database.ok ? attempt(() => readData(database.value)) : database,
    listeners: attempt(() => readListeners(env, opts.procDir)),
    caddy: attempt(readCaddy),
    login: attempt(() => readLogin({ home: userHome, shell: opts.shell ?? (env.SHELL || "/bin/sh"), ownPath: env.PATH ?? "" })),
    hc: attempt(() => readHc(userHome, env)),
    gh: attempt(() => readGh(env)),
    memory: attempt(() => readMemory(userHome)),
    skills: attempt(() => readSkills(userHome, env)),
    previews: attempt(() => readPreviews(env)),
    pairing: currentPairingMode(),
    retired: retiredSettings(),
  };
}

function attempt<T>(read: () => T): Fact<T> {
  try {
    return { ok: true, value: read() };
  } catch (err) {
    return { ok: false, reason: reasonOf(err) };
  }
}

function reasonOf(err: unknown): string {
  if (err instanceof DevhqError) return [err.message, err.detail?.hint].filter(Boolean).join(" ");
  return err instanceof Error ? err.message : String(err);
}

// ── The database ────────────────────────────────────────────────────────────

export function readDatabase(path: string): DatabaseFacts {
  const shipped = loadMigrations().map((m) => m.version);
  if (!existsSync(path)) return { path, exists: false, applied: [], shipped };
  return readUntouched(path, (db) => ({ path, exists: true, applied: appliedVersionsOf(db), shipped }));
}

export function readBackups(path: string): BackupFacts {
  const dir = join(dirname(path), "backups");
  const files = existsSync(dir)
    ? readdirSync(dir)
        .filter((name) => name.endsWith(".db"))
        .map((name) => ({ name, at: statSync(join(dir, name)).mtimeMs }))
    : [];
  const wal = `${path}-wal`;
  return { dir, files, wal: existsSync(wal) ? { path: wal, bytes: statSync(wal).size } : null };
}

/** What the database holds. A missing or never-migrated file holds nothing yet. */
export function readData(database: DatabaseFacts): DataFacts {
  if (!database.exists || database.applied.length === 0) {
    const previews = collectPreviews([], { candidates: [] });
    return { projects: [], workspaces: [], devices: [], routes: [], previews, domain: baseDomain(), caddyfile: renderCaddyfile([], previews) };
  }
  return withCurrentSchema(database, (db) => withConnection(db, collectData));
}

/**
 * A read-only connection to the database at this devhq's schema, the file
 * left untouched (readUntouched): the file as it is when nothing is
 * pending, else a copy migrated in a temp folder (VACUUM INTO, as `db
 * rehearse` copies). A read-only connection makes any write fail.
 */
function withCurrentSchema<T>(database: DatabaseFacts, read: (db: Database) => T): T {
  const pending = pendingMigrations(database.applied);
  if (pending.length === 0) return readUntouched(database.path, read);
  const dir = mkdtempSync(join(tmpdir(), "devhq-doctor-"));
  try {
    const copy = join(dir, "devhq.db");
    readUntouched(database.path, (source) => source.run("VACUUM INTO ?", [copy]));
    closing(new Database(copy), (db) => {
      configureConnection(db);
      for (const migration of pending) applyMigration(db, migration);
    });
    return closing(new Database(copy, { readonly: true }), read);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Read through getDb(), which withConnection points at the read-only connection. */
function collectData(): DataFacts {
  const configs = new Map<string, DevhqConfig | null>();
  const configOf = (repo: string): DevhqConfig | null => {
    if (!configs.has(repo)) configs.set(repo, loadProjectConfig(repo));
    return configs.get(repo)!;
  };
  const active = new Set(Object.keys(listProjects()));
  const projects = Object.entries(listProjects({ includeArchived: true })).map(([name, p]) => {
    const config = configOf(p.repo);
    return {
      name,
      repo: p.repo,
      archived: !active.has(name),
      workspacesDir: config?.project.workspaces_dir ?? null,
      services: config ? Object.keys(config.services) : null,
    };
  });
  const { routes, previews, text } = caddyfileNow(configOf);
  return {
    projects,
    workspaces: listWorkspaces().map((ws) => ({ ...ws, marker: markerDir(ws.dir) })),
    devices: listDevices(),
    routes,
    previews,
    domain: baseDomain(),
    caddyfile: text,
  };
}

// ── Listening ports ─────────────────────────────────────────────────────────

/** The variables of a listener's process that the checks read: whose data, whose service. */
const PROCESS_VARS = new Set(["HOME", "DEVHQ_HOME", "DEVHQ_WORKSPACE", "DEVHQ_SERVICE"]);

export function readListeners(env: NodeJS.ProcessEnv = process.env, procDir = "/proc"): Listener[] {
  if (process.platform === "darwin" && procDir === "/proc") return readDarwinListeners(env);
  const out = run("ss", ["-ltnp"], env, 5_000);
  return parseSs(out).map((l) => ({
    ...l,
    processes: l.processes.map((p) => ({ ...p, ...readProcess(p.pid, procDir) })),
  }));
}

/** `lsof -nP -iTCP -sTCP:LISTEN -F pcn` output → listening sockets with the processes lsof names. */
export function parseLsof(text: string): { address: string; port: number; processes: { pid: number; name: string }[] }[] {
  const byEndpoint = new Map<string, { address: string; port: number; processes: Map<number, string> }>();
  let curPid: number | null = null;
  let curName = "";
  for (const line of text.split("\n")) {
    if (!line) continue;
    const tag = line[0];
    const val = line.slice(1);
    if (tag === "p") {
      const pid = Number(val);
      curPid = Number.isInteger(pid) && pid > 0 ? pid : null;
      curName = "";
    } else if (tag === "c") {
      curName = val;
    } else if (tag === "n" && curPid !== null) {
      const colon = val.lastIndexOf(":");
      const port = Number(val.slice(colon + 1));
      if (colon < 0 || !Number.isInteger(port) || port <= 0) continue;
      const address = val.slice(0, colon);
      const key = `${address}\0${port}`;
      let entry = byEndpoint.get(key);
      if (!entry) {
        entry = { address, port, processes: new Map() };
        byEndpoint.set(key, entry);
      }
      if (!entry.processes.has(curPid)) entry.processes.set(curPid, curName);
    }
  }
  return [...byEndpoint.values()].map((e) => ({
    address: e.address,
    port: e.port,
    processes: [...e.processes.entries()].map(([pid, name]) => ({ pid, name })),
  }));
}

function readDarwinListeners(env: NodeJS.ProcessEnv): Listener[] {
  const r = spawnSync("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pcn"], { encoding: "utf8", env, timeout: 5_000 });
  if (r.error) throw new Error((r.error as NodeJS.ErrnoException).code === "ENOENT" ? "lsof isn't installed" : r.error.message);
  // lsof exits 1 with empty stdout when nothing listens on TCP.
  if (r.status !== 0 && r.stdout.trim() === "") {
    const err = firstLine(r.stderr);
    if (err) throw new Error(`lsof exited ${r.status}: ${err}`);
    return [];
  }
  const parsed = parseLsof(r.stdout);
  const pids = [...new Set(parsed.flatMap((l) => l.processes.map((p) => p.pid)))];
  if (pids.length === 0) return parsed.map((l) => ({ ...l, processes: [] }));
  const cwds = readDarwinCwds(pids, env);
  const argvs = readDarwinArgvs(pids, env);
  const envs = readDarwinEnvs(pids, env);
  return parsed.map((l) => ({
    ...l,
    processes: l.processes.map((p) => ({
      ...p,
      argv: argvs.get(p.pid) ?? null,
      cwd: cwds.get(p.pid) ?? null,
      env: envs.get(p.pid) ?? null,
    })),
  }));
}

function readDarwinCwds(pids: number[], env: NodeJS.ProcessEnv): Map<number, string> {
  const out = new Map<number, string>();
  const r = spawnSync("lsof", ["-a", "-p", pids.join(","), "-d", "cwd", "-Fn"], { encoding: "utf8", env, timeout: 5_000 });
  if (r.error) return out;
  let curPid: number | null = null;
  for (const line of r.stdout.split("\n")) {
    if (line.startsWith("p")) {
      const pid = Number(line.slice(1));
      curPid = Number.isInteger(pid) && pid > 0 ? pid : null;
    } else if (line.startsWith("n") && curPid !== null) {
      out.set(curPid, line.slice(1));
    }
  }
  return out;
}

function readDarwinArgvs(pids: number[], env: NodeJS.ProcessEnv): Map<number, string[]> {
  const out = new Map<number, string[]>();
  const r = spawnSync("ps", ["-w", "-w", "-p", pids.join(","), "-o", "pid=,args="], { encoding: "utf8", env, timeout: 5_000 });
  if (r.error || r.status !== 0) return out;
  for (const line of r.stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(.+)$/.exec(line);
    if (m) out.set(Number(m[1]), m[2].trim().split(/\s+/));
  }
  return out;
}

const DARWIN_ENV_RE = /(?:^|\s)(HOME|DEVHQ_HOME|DEVHQ_WORKSPACE|DEVHQ_SERVICE)=(.*?)(?=\s+[A-Za-z_][A-Za-z0-9_]*=|$)/g;

function readDarwinEnvs(pids: number[], env: NodeJS.ProcessEnv): Map<number, Record<string, string>> {
  const out = new Map<number, Record<string, string>>();
  const r = spawnSync("ps", ["-E", "-w", "-w", "-p", pids.join(","), "-o", "pid=,command="], { encoding: "utf8", env, timeout: 5_000 });
  if (r.error || r.status !== 0) return out;
  for (const line of r.stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const vars: Record<string, string> = {};
    for (const hit of m[2].matchAll(DARWIN_ENV_RE)) {
      if (PROCESS_VARS.has(hit[1])) vars[hit[1]] = hit[2];
    }
    out.set(Number(m[1]), vars);
  }
  return out;
}

/** `ss -ltnp` output → listening sockets with the processes ss names. */
export function parseSs(text: string): { address: string; port: number; processes: { pid: number; name: string }[] }[] {
  return text.split("\n").flatMap((line) => {
    const cols = line.trim().split(/\s+/);
    if (cols[0] !== "LISTEN" || cols.length < 5) return [];
    const local = cols[3];
    const colon = local.lastIndexOf(":");
    const port = Number(local.slice(colon + 1));
    if (colon < 0 || !Number.isInteger(port) || port <= 0) return [];
    const users = cols.slice(5).join(" ");
    const processes = [...users.matchAll(/\("((?:[^"\\]|\\.)*)",pid=(\d+)/g)].map((m) => ({ name: m[1], pid: Number(m[2]) }));
    return [{ address: local.slice(0, colon), port, processes }];
  });
}

function readProcess(pid: number, procDir: string): Pick<ListenerProcess, "argv" | "cwd" | "env"> {
  const dir = join(procDir, String(pid));
  const read = (file: string) => {
    try {
      return readFileSync(join(dir, file), "utf8");
    } catch {
      return null;
    }
  };
  let cwd: string | null = null;
  try {
    cwd = readlinkSync(join(dir, "cwd"));
  } catch {
    // Gone, or not ours to read.
  }
  const cmdline = read("cmdline");
  const environ = read("environ");
  return {
    argv: cmdline === null ? null : cmdline.split("\0").filter((a) => a !== ""),
    cwd,
    env:
      environ === null
        ? null
        : Object.fromEntries(
            environ
              .split("\0")
              .filter((kv) => kv.includes("="))
              .map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)])
              .filter(([key]) => PROCESS_VARS.has(key)),
          ),
  };
}

// ── Caddy ───────────────────────────────────────────────────────────────────

export function readCaddy(): CaddyFacts {
  const status = caddyStatus();
  const binary =
    status.installed && status.binaryPath
      ? { path: status.binaryPath, version: versionWord(spawnSync(status.binaryPath, ["version"], { encoding: "utf8", timeout: 5_000 })) }
      : null;
  return {
    binary,
    pid: status.running ? status.pid : null,
    caddyfile: { path: caddyfilePath(), content: attempt(readCaddyfile) },
  };
}

/** `v2.11.2` from `caddy version`'s `v2.11.2 h1:…`. */
function versionWord(r: SpawnSyncReturns<string>): string | null {
  return r.status === 0 ? (r.stdout.trim().split(/\s+/)[0] || null) : null;
}

// ── The harnesses on the login PATH ─────────────────────────────────────────

/** Printed by the login shell, one marked line per harness and one for PATH, so a chatty profile can't confuse it. */
const LOGIN_PROBE =
  `for n in ${HARNESSES.join(" ")}; do printf 'devhq-doctor %s %s\\n' "$n" "$(command -v "$n" 2>/dev/null)"; done; ` +
  `printf 'devhq-doctor PATH %s\\n' "$PATH"`;

/**
 * Where a clean login shell (`<shell> -l`, with only HOME, USER, LOGNAME,
 * SHELL and TERM set) finds each harness, and its version. `ownPath` is
 * the PATH doctor runs with, for the fix when only it has a harness.
 */
export function readLogin(opts: { home: string; shell: string; ownPath: string }): LoginFacts {
  const user = userInfo().username;
  const r = spawnSync(opts.shell, ["-l", "-c", LOGIN_PROBE], {
    cwd: "/",
    encoding: "utf8",
    timeout: 10_000,
    env: { HOME: opts.home, USER: user, LOGNAME: user, SHELL: opts.shell, TERM: "dumb" },
  });
  if (r.error) throw new Error(`${opts.shell} -l didn't run: ${r.error.message}`);
  const found = new Map<string, string>();
  for (const line of r.stdout.split("\n")) {
    const m = line.match(/^devhq-doctor (\S+) ?(.*)$/);
    if (m) found.set(m[1], m[2]);
  }
  if (!found.has("PATH")) {
    throw new Error(`${opts.shell} -l -c exited ${r.status} without printing its PATH: ${firstLine(r.stderr) ?? "no error output"}`);
  }
  const loginPath = found.get("PATH")!;
  const scratchHome = mkdtempSync(join(tmpdir(), "devhq-doctor-home-"));
  try {
    return {
      shell: opts.shell,
      harnesses: HARNESSES.map((name) => {
        const at = found.get(name) ?? "";
        // `command -v` names an alias or function without a slash.
        const onLoginPath = at.startsWith("/") ? at : null;
        return {
          name,
          onLoginPath,
          onOwnPath: Bun.which(name, { PATH: opts.ownPath }),
          version: onLoginPath ? attempt(() => versionOf(onLoginPath, loginPath, scratchHome)) : null,
        };
      }),
    };
  } finally {
    rmSync(scratchHome, { recursive: true, force: true });
  }
}

function versionOf(bin: string, path: string, home: string): string {
  const r = spawnSync(bin, ["--version"], { cwd: home, encoding: "utf8", timeout: 10_000, env: { PATH: path, HOME: home } });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`exit ${r.status}${r.stderr.trim() ? `: ${firstLine(r.stderr)}` : ""}`);
  const line = firstLine(r.stdout) ?? firstLine(r.stderr);
  if (!line) throw new Error("it printed nothing");
  return line;
}

// ── hc ──────────────────────────────────────────────────────────────────────

export function readHc(home: string, env: NodeJS.ProcessEnv = process.env): HcFacts {
  const bin = Bun.which("hc", { PATH: env.PATH ?? "" });
  const tmuxBin = Bun.which("tmux", { PATH: env.PATH ?? "" });
  const absent: Fact<never> = { ok: false, reason: "Herdr's command hc isn't on the PATH" };
  return {
    bin,
    tmuxBin,
    version: bin ? attempt(() => firstLine(run(bin, ["--version"], env)) ?? "hc (it printed no version)") : absent,
    machines: bin ? attempt(() => parseMachines(run(bin, ["machine", "ls", "--json"], env))) : absent,
    sshHosts: existsSync(join(home, ".ssh", "config")) ? parseSshHosts(readFileSync(join(home, ".ssh", "config"), "utf8")) : [],
  };
}

// ── gh ──────────────────────────────────────────────────────────────────────

/** gh on the PATH the watcher's poller finds it on, this process's, and its version: never a call to GitHub. */
export function readGh(env: NodeJS.ProcessEnv = process.env): GhFacts {
  const bin = Bun.which("gh", { PATH: env.PATH ?? "" });
  return {
    bin,
    version: bin ? attempt(() => firstLine(run(bin, ["--version"], env)) ?? "gh (no version printed)") : { ok: false, reason: "gh isn't on the PATH" },
  };
}

/** `hc machine ls --json`: `{"machines":[{name, state, …}]}`. */
export function parseMachines(text: string): { name: string; state: string }[] {
  const parsed = JSON.parse(text) as { machines?: unknown };
  if (!Array.isArray(parsed.machines)) throw new Error("Herdr's hc machine ls --json printed no machines list");
  return parsed.machines.map((m: { name?: unknown; state?: unknown }) => ({
    name: String(m.name),
    state: typeof m.state === "string" ? m.state : "unknown",
  }));
}

/** Host aliases in an ssh config, without wildcard patterns. */
export function parseSshHosts(config: string): string[] {
  const hosts = config
    .split("\n")
    .flatMap((line) => line.match(/^\s*Host\s+(.+?)\s*$/i)?.[1].split(/\s+/) ?? [])
    .filter((h) => !/[*?!]/.test(h));
  return [...new Set(hosts)];
}

// ── ~/.agents memory ────────────────────────────────────────────────────────

/** Why `home` has no memory map to read: there is no projects.json. */
export const noMemoryMap = (path: string): Error => new Error(`There's no ${path}, so this account has no shared memory in ~/.agents to map projects into.`);

export function readMemory(home: string): MemoryFacts {
  const path = projectsJsonOf(home);
  if (!existsSync(path)) throw noMemoryMap(path);
  return memoryFactsOf(path, home, readFileSync(path, "utf8"));
}

/** projects.json's text (`text`, read from `path`) as the memory map; an Error saying what is wrong with it. */
export function memoryFactsOf(path: string, home: string, text: string): MemoryFacts {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`${path} isn't valid JSON: ${reasonOf(err)}`);
  }
  const valid =
    typeof parsed === "object" &&
    parsed !== null &&
    !Array.isArray(parsed) &&
    Object.values(parsed).every((dirs) => Array.isArray(dirs) && dirs.every((d) => typeof d === "string"));
  if (!valid) throw new Error(`${path} isn't a map of project names to folder lists.`);
  return { path, home, projects: parsed as Record<string, string[]> };
}

// ── devhq's skills ──────────────────────────────────────────────────────────

/** What is linked at each of devhq's skills' names in `home`'s ~/.agents/skills, and where `env`'s PATH finds the tools they run. */
export function readSkills(home: string, env: NodeJS.ProcessEnv = process.env): SkillsFacts {
  const agents = existsSync(join(home, ".agents"));
  const tools = Object.fromEntries((Object.keys(SKILL_TOOLS) as SkillTool[]).map((t) => [t, Bun.which(t, { PATH: env.PATH ?? "" })])) as Record<SkillTool, string | null>;
  const inTheWay = skillsFolderInTheWay(home);
  return { dir: join(home, ".agents", "skills"), agents, inTheWay, links: inTheWay === null ? skillLinks(home) : [], tools };
}

// ── Phone previews ──────────────────────────────────────────────────────────

/** The label doctor asks about under the preview domain: no service's, since a preview's label has two dashes in a row (previews.ts previewLabel). */
export const PROBE_LABEL = "devhq-doctor";

/** curl's exits for a TLS handshake or certificate it didn't accept. */
const TLS_EXITS = new Set([35, 51, 53, 54, 58, 59, 60, 64, 66, 77, 80, 82, 83, 90, 91]);

/**
 * The previews' setup and what the machine says of it: the token file
 * (whether it sets the token, never its value), and, while they are on,
 * what a host under the preview domain resolves to and what answers it at
 * the LAN address. `env` is what getent and curl run with.
 */
export function readPreviews(env: NodeJS.ProcessEnv = process.env): PreviewFacts {
  const setup = readPreviewSetup();
  const path = caddyEnvPath();
  const file = readCaddyEnvFile(path);
  const token = { path, mode: file?.mode ?? null, problem: cloudflareTokenProblem(file, path) };
  if (!setup.on) return { setup, token, probeHost: null, dns: null, probe: null };
  const probeHost = `${PROBE_LABEL}.${setup.domain}`;
  return {
    setup,
    token,
    probeHost,
    dns: attempt(() => resolveHost(probeHost, env)),
    probe: attempt(() => askPreview(setup, probeHost, env)),
  };
}

/** The addresses, IPv4 and IPv6, this machine's resolver gives `host`, as getent asks it: none when it doesn't resolve. */
function resolveHost(host: string, env: NodeJS.ProcessEnv): string[] {
  const r = spawnSync("getent", ["ahosts", host], { encoding: "utf8", env, timeout: 10_000 });
  if (r.error) throw new Error((r.error as NodeJS.ErrnoException).code === "ENOENT" ? "getent isn't installed" : r.error.message);
  // 2: not found.
  if (r.status === 2) return [];
  if (r.status !== 0) throw new Error(`getent ahosts ${host} exited ${r.status}`);
  return parseGetent(r.stdout);
}

/** `getent ahosts` output → its addresses, IPv4 and IPv6, each once. */
export function parseGetent(text: string): string[] {
  return [...new Set(text.split("\n").map((l) => l.trim().split(/\s+/)[0] ?? "").filter((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a) || /^[0-9a-f:]*:[0-9a-f:.]*$/i.test(a)))];
}

/** Ask the LAN address on the previews' port for `host`, with curl, as a phone would (its certificate checked), DNS aside. */
function askPreview(setup: PreviewsOn, host: string, env: NodeJS.ProcessEnv): ProbeAnswer {
  const r = spawnSync(
    "curl",
    ["-sS", "--noproxy", "*", "--max-time", "5", "--resolve", `${host}:${setup.port}:${setup.lan}`, "-o", "-", "-w", "\n%{http_code}", `${previewOrigin(setup, host)}/`],
    { encoding: "utf8", env, timeout: 15_000 },
  );
  if (r.error) throw new Error((r.error as NodeJS.ErrnoException).code === "ENOENT" ? "curl isn't installed" : r.error.message);
  return probeAnswerOf(r.status, r.stdout, r.stderr);
}

/** curl's exit, output (the body, then the status on its own line) and errors → what answered. */
export function probeAnswerOf(status: number | null, stdout: string, stderr: string): ProbeAnswer {
  if (status !== 0) return { failed: firstLine(stderr) ?? `curl exited ${status}`, tls: status !== null && TLS_EXITS.has(status) };
  const at = stdout.lastIndexOf("\n");
  return { status: Number(stdout.slice(at + 1)), body: stdout.slice(0, Math.max(at, 0)) };
}

// ── Running tools ───────────────────────────────────────────────────────────

/** Run a tool that only reports; its stdout, or an Error with what it said. */
function run(bin: string, args: string[], env: NodeJS.ProcessEnv, timeout = 10_000): string {
  const r = spawnSync(bin, args, { encoding: "utf8", env, timeout });
  if (r.error) {
    throw new Error((r.error as NodeJS.ErrnoException).code === "ENOENT" ? `${bin} isn't installed` : r.error.message);
  }
  if (r.status !== 0) throw new Error(`${bin} ${args.join(" ")} exited ${r.status}: ${toolError(r.stderr)}`);
  return r.stdout;
}

/** hc reports errors as `{"error":{message,hint}}`; anything else, its first line. */
function toolError(stderr: string): string {
  try {
    const { error } = JSON.parse(stderr) as { error?: { message?: string; hint?: string } };
    if (error?.message) return [error.message, error.hint].filter(Boolean).join(" ");
  } catch {
    // Not JSON.
  }
  return firstLine(stderr) ?? "no error output";
}

function firstLine(text: string): string | null {
  return text.split("\n").map((l) => l.trim()).find((l) => l !== "") ?? null;
}
