import { basename, dirname, join } from "path";
import { hostOf, NO_PREVIEW, routeIsWritable, splitRepeatedHosts, type PreviewSites, type WorkspaceRoute } from "./caddy";
import { formatVersion } from "./db";
import { CADDY_ADMIN_PORT } from "./ports";
import { entryLine, memoryEntry } from "./memory-map";
import type { Device } from "./devices";
import { CLOUDFLARE_TOKEN_VAR, isPrivateIPv4, previewOrigin, type PreviewSetup } from "./previews";
import { shellQuote } from "./shell-line";
import type { SkillLink } from "./skills-link";
import type { Workspace } from "./workspaces";
import { isLoopbackAddress, requirePairingHint, type PairingMode } from "../server/guard";
import { DEFAULT_PORT } from "../server/network";
import { timeSince } from "../ui";

/**
 * devhq doctor's checks. Facts are read once, at the edge (doctor-facts.ts),
 * and each check is a pure function from facts to one result, so every
 * judgement is tested without the machine. A result is passed, failed (with
 * the fix to run) or unknown: doctor couldn't tell, which is never shown as
 * passed. Doctor prints fixes and never applies them.
 */

export type CheckState = "passed" | "failed" | "unknown";

export interface CheckResult {
  name: string;
  state: CheckState;
  /** What doctor found; may span lines. */
  detail: string;
  /**
   * For a failed check: what to do. Prose first; when there is something to
   * run or paste, the prose's last line ends with a colon and the command
   * follows, one per line (fixParts). A fix with no such line is prose.
   */
  fix?: string;
}

/** A fix split as CheckResult.fix lays it out: the sentence, and the command after its last line ending in a colon. */
export function fixParts(fix: string): { say: string; run: string | null } {
  const lines = fix.split("\n");
  const at = lines.findLastIndex((l) => l.trimEnd().endsWith(":"));
  if (at === -1 || at === lines.length - 1) return { say: fix, run: null };
  return { say: lines.slice(0, at + 1).join(" "), run: lines.slice(at + 1).join("\n") };
}

/** Something doctor read, or why it couldn't. */
export type Fact<T> = { ok: true; value: T } | { ok: false; reason: string };

// ── Facts ───────────────────────────────────────────────────────────────────

export interface DatabaseFacts {
  path: string;
  exists: boolean;
  /** Migration versions the file has applied. */
  applied: number[];
  /** Migration versions this devhq ships. */
  shipped: number[];
}

export interface BackupFacts {
  dir: string;
  /** Each `*.db` in the backups folder, with its modification time (epoch ms). */
  files: { name: string; at: number }[];
  /** The database's `-wal` file, when there is one. */
  wal: { path: string; bytes: number } | null;
}

export interface ProjectFacts {
  name: string;
  repo: string;
  archived: boolean;
  /** From devhq.yaml; null when it can't be read. */
  workspacesDir: string | null;
  /** The services devhq.yaml declares; null when it can't be read. */
  services: string[] | null;
}

export interface WorkspaceFacts extends Workspace {
  /** The folder as its services' DEVHQ_WORKSPACE marker names it. */
  marker: string;
}

/** What the database holds, read at the current schema. */
export interface DataFacts {
  /** Every project, archived ones included. */
  projects: ProjectFacts[];
  /** Every workspace row. */
  workspaces: WorkspaceFacts[];
  devices: Device[];
  /** What Caddy would serve, oldest workspace first (caddy.collectRoutes). */
  routes: WorkspaceRoute[];
  /** The phone previews' site devhq would write; null while previews are off. */
  previews: PreviewSites | null;
  domain: string;
  /** The Caddyfile devhq would write now. */
  caddyfile: string;
}

export interface ListenerProcess {
  pid: number;
  name: string;
  /** From /proc; null when unreadable. */
  argv: string[] | null;
  cwd: string | null;
  /** HOME, DEVHQ_HOME, DEVHQ_WORKSPACE and DEVHQ_SERVICE, when set. */
  env: Record<string, string> | null;
}

/** A listening TCP socket, as `ss -ltnp` reports it. */
export interface Listener {
  /** As ss prints it: `127.0.0.1`, `0.0.0.0`, `*`, `[::]`. */
  address: string;
  port: number;
  /** Empty when ss can't name them (another user's processes). */
  processes: ListenerProcess[];
}

export interface CaddyFacts {
  /** Null when Caddy isn't installed. */
  binary: { path: string; version: string | null } | null;
  /** devhq's Caddy (`devhq daemon start`), from its pid file, when it's alive. */
  pid: number | null;
  caddyfile: { path: string; content: Fact<string | null> };
}

export const HARNESSES = ["claude", "codex", "agy", "pi"] as const;
export type HarnessName = (typeof HARNESSES)[number];

export interface HarnessFacts {
  name: HarnessName;
  /** Where a clean login shell finds it, or null. */
  onLoginPath: string | null;
  /** Where the PATH doctor runs with finds it, or null. */
  onOwnPath: string | null;
  /** `--version`'s first line; null when it isn't on the login PATH. */
  version: Fact<string> | null;
}

export interface LoginFacts {
  shell: string;
  harnesses: HarnessFacts[];
}

export interface HcFacts {
  /** Null when hc isn't on the PATH. */
  bin: string | null;
  /** Optional fallback tmux binary when hc isn't installed. */
  tmuxBin?: string | null;
  version: Fact<string>;
  machines: Fact<{ name: string; state: string }[]>;
  /** Host aliases from ~/.ssh/config, for the `hc machine add` lines. */
  sshHosts: string[];
}

export interface GhFacts {
  /** Null when gh isn't on the PATH. */
  bin: string | null;
  version: Fact<string>;
}

export interface MemoryFacts {
  path: string;
  /** The home `~` stands for in it. */
  home: string;
  /** projects.json: a project name → the folders it covers. */
  projects: Record<string, string[]>;
}

/** The tools devhq's skills run beside the harness, each with what it is for there. */
export const SKILL_TOOLS = {
  uv: { for: "pr-media's GIFs and pairs", missing: "pr-media can't build GIFs or before/after pairs: its script runs with uv, which fetches Pillow on first use", install: "curl -LsSf https://astral.sh/uv/install.sh | sh" },
  jq: { for: "self-review's bases", missing: "self-review can't read devhq's answer, and reviews each repo against no base (saying so)", install: "sudo apt install jq" },
} as const;

export type SkillTool = keyof typeof SKILL_TOOLS;

export interface SkillsFacts {
  /** `~/.agents/skills`, where every harness's skills come from. */
  dir: string;
  /** Whether this account has `~/.agents` at all. */
  agents: boolean;
  /** What makes `~/.agents/skills` no folder devhq links into (a link, a file), in words; null when nothing does. */
  inTheWay: string | null;
  /** What is at each shipped skill's name there. */
  links: SkillLink[];
  /** Where doctor's PATH finds each tool a skill runs, or null. */
  tools: Record<SkillTool, string | null>;
}

/** What answered a request doctor sent for a preview host no service has, or why nothing did. */
export type ProbeAnswer = { status: number; body: string } | { failed: string; tls: boolean };

/** The phone previews' machine facts (the routes are DataFacts.previews). */
export interface PreviewFacts {
  setup: PreviewSetup;
  /** devhq's ~/.devhq/caddy.env: its mode bits (null with no file), and why Caddy can't use the token it gives (previews.ts cloudflareTokenProblem), never the token. */
  token: { path: string; mode: number | null; problem: string | null };
  /** The host doctor asks about: one under the preview domain that no service has. Null while previews are off. */
  probeHost: string | null;
  /** The addresses, IPv4 and IPv6, it resolves to here. Null while previews are off. */
  dns: Fact<string[]> | null;
  /** What answered it, asked at the LAN address on the previews' port (DNS aside). Null while previews are off. */
  probe: Fact<ProbeAnswer> | null;
}

export interface DoctorFacts {
  now: number;
  /** devhq's home (DEVHQ_HOME, else HOME): the one whose dashboard counts. */
  home: string;
  database: Fact<DatabaseFacts>;
  backups: Fact<BackupFacts>;
  data: Fact<DataFacts>;
  listeners: Fact<Listener[]>;
  caddy: Fact<CaddyFacts>;
  login: Fact<LoginFacts>;
  hc: Fact<HcFacts>;
  gh: Fact<GhFacts>;
  memory: Fact<MemoryFacts>;
  skills: Fact<SkillsFacts>;
  previews: Fact<PreviewFacts>;
  /** require_pairing from config.yaml. */
  pairing: PairingMode;
  /** The keys config.yaml still has that devhq no longer reads (user-config.ts retiredSettings). */
  retired: string[];
}

// ── Checks ──────────────────────────────────────────────────────────────────

export function runChecks(f: DoctorFacts): CheckResult[] {
  return [
    checkDatabase(f.database),
    checkBackups(f.backups, f.now),
    checkPortAllocations(f.data),
    checkPortsInUse(f.data, f.listeners),
    checkHostnames(f.data),
    checkCaddy(f.caddy, f.data, f.listeners),
    checkCaddyfile(f.caddy, f.data),
    ...HARNESSES.map((name) => checkHarness(name, f.login)),
    checkHc(f.hc),
    checkHcMachines(f.hc),
    checkGh(f.gh),
    checkMemory(f.memory, f.data),
    checkPairing(f.data, f.listeners, f.home, f.pairing),
    checkSkills(f.skills),
    checkPreviews(f.previews, f.data, f.caddy, f.listeners),
    ...checkRetiredSettings(f.retired),
  ];
}

/** config.yaml's keys devhq no longer reads, said once, while the file has any: they do nothing, and can go. */
function checkRetiredSettings(keys: readonly string[]): CheckResult[] {
  if (keys.length === 0) return [];
  const named = keys.map((k) => `${k}:`).join(" and ");
  const them = keys.length === 1 ? "it" : "them";
  return [passed("config.yaml", `${named} in ~/.devhq/config.yaml ${keys.length === 1 ? "is" : "are"} no longer used: devhq ignores ${them}, and you can delete ${them}.`)];
}

export function checkDatabase(db: Fact<DatabaseFacts>): CheckResult {
  const name = "database";
  if (!db.ok) return unknown(name, `Couldn't read the database: ${db.reason}`);
  const { path, exists, applied, shipped } = db.value;
  if (!exists) return passed(name, `No database yet at ${path}. The first devhq command that needs one creates it.`);
  if (applied.length === 0) {
    return passed(
      name,
      `${path} has no migrations applied. The next devhq command applies all ${shipped.length}, ` +
        "without a backup since it holds no devhq data.",
    );
  }
  const schema = `Schema ${formatVersion(Math.max(...applied))}`;
  const pending = shipped.filter((v) => !applied.includes(v));
  const foreign = applied.filter((v) => !shipped.includes(v));
  const lines = [
    pending.length === 0
      ? `${schema}, up to date: ${path}.`
      : `${schema}, with ${count(pending.length, "migration")} pending (${pending.map(formatVersion).join(", ")}). ` +
        "No command applies them by itself, and every command but devhq db and doctor refuses until devhq db migrate has.",
  ];
  if (foreign.length > 0) {
    lines.push(
      `It also has ${foreign.map(formatVersion).join(", ")} applied, which this devhq doesn't ship: a newer devhq opened it.`,
    );
  }
  if (pending.length === 0) return passed(name, lines.join("\n"));
  return failed(
    name,
    lines.join("\n"),
    `Back it up, rehearse the migrations on a copy, then apply them (migrate backs ${path} up into ${join(dirname(path), "backups")} first):\n` +
      "devhq db backup\ndevhq db rehearse\ndevhq db migrate",
  );
}

export function checkBackups(backups: Fact<BackupFacts>, now: number): CheckResult {
  const name = "backups";
  if (!backups.ok) return unknown(name, `Couldn't list the backups: ${backups.reason}`);
  const { dir, files, wal } = backups.value;
  const newest = [...files].sort((a, b) => b.at - a.at)[0];
  const lines = [
    newest
      ? `Newest: ${join(dir, newest.name)}, ${timeSince(newest.at, now)} (${count(files.length, "backup")} in ${dir}).`
      : `None yet in ${dir}. devhq db backup takes one; the next migration takes its own.`,
  ];
  if (wal && wal.bytes > 0) {
    lines.push(
      `${wal.path} holds ${formatBytes(wal.bytes)} of commits that aren't in the database file yet, so a plain ` +
        "copy of the file would miss them: back up with devhq db backup, never by copying it.",
    );
  }
  return passed(name, lines.join("\n"));
}

export function checkPortAllocations(data: Fact<DataFacts>): CheckResult {
  const name = "port allocations";
  if (!data.ok) return unknown(name, `Couldn't read the workspaces: ${data.reason}`);
  const holders = new Map<number, { ws: WorkspaceFacts; service: string }[]>();
  for (const ws of data.value.workspaces) {
    for (const [service, port] of Object.entries(ws.ports ?? {})) {
      holders.set(port, [...(holders.get(port) ?? []), { ws, service }]);
    }
  }
  const total = [...holders.values()].reduce((n, h) => n + h.length, 0);
  const shared = [...holders].filter(([, h]) => h.length > 1).sort(([a], [b]) => a - b);
  if (shared.length === 0) {
    return passed(name, total === 0 ? "No ports allocated yet." : `${count(total, "port")} allocated, each to one workspace.`);
  }
  const detail = shared.map(
    ([port, h]) => `Port ${port} is allocated to ${h.map(({ ws, service }) => `${label(ws)} (${service})`).join(" and ")}.`,
  );
  const newer = shared.flatMap(([, h]) => oldestFirst(h.map(({ ws }) => ws)).slice(1));
  return failed(
    name,
    detail.join("\n"),
    "Run only one of them at a time, or give the newer one ports of its own by recreating it " +
      "(commit or push its work first: cleanup discards uncommitted changes):\n" +
      recreateLines(newer),
  );
}

export function checkPortsInUse(data: Fact<DataFacts>, listeners: Fact<Listener[]>): CheckResult {
  const name = "ports in use";
  if (!data.ok) return unknown(name, `Couldn't read the workspaces: ${data.reason}`);
  if (!listeners.ok) return unknown(name, `Couldn't list listening ports: ${listeners.reason}`);
  const active = new Map(data.value.projects.filter((p) => !p.archived).map((p) => [p.name, p]));
  // A port allocated to a service devhq.yaml no longer declares isn't used.
  const allocations = data.value.workspaces
    .filter((ws) => ws.machine === null && active.has(ws.project))
    .flatMap((ws) => {
      const declared = active.get(ws.project)!.services;
      return Object.entries(ws.ports ?? {})
        .filter(([service]) => declared === null || declared.includes(service))
        .map(([service, port]) => ({ ws, service, port }));
    });

  let ownHeld = 0;
  const taken: string[] = [];
  const unnamed: string[] = [];
  const takenPorts: number[] = [];
  for (const a of allocations) {
    const processes = listeners.value.filter((l) => l.port === a.port).flatMap((l) => l.processes);
    const held = listeners.value.some((l) => l.port === a.port);
    if (!held) continue;
    if (processes.some((p) => p.env?.DEVHQ_WORKSPACE === a.ws.marker)) {
      ownHeld++;
      continue;
    }
    const what = `${label(a.ws)}'s ${a.service} port ${a.port}`;
    if (processes.length === 0) {
      unnamed.push(
        `${what} is held by a process ss can't name (another user's, such as docker-proxy), so doctor can't tell whose it is.`,
      );
    } else {
      taken.push(`${what} is held by ${processes.map(describeProcess).join(", ")}, not its own service, so svc start can't bind it.`);
      takenPorts.push(a.port);
    }
  }
  if (taken.length > 0) {
    return failed(
      name,
      [...taken, ...unnamed].join("\n"),
      "Stop what holds it if it isn't needed. To see what it is first:\n" +
        takenPorts.map((p) => `ss -ltnp 'sport = :${p}'`).join("\n"),
    );
  }
  if (unnamed.length > 0) return unknown(name, unnamed.join("\n"));
  return passed(
    name,
    allocations.length === 0
      ? "No workspace on this machine has an allocated port."
      : `${ownHeld} of ${count(allocations.length, "allocated port")} held by their own workspace's service; nothing holds the rest.`,
  );
}

export function checkHostnames(data: Fact<DataFacts>): CheckResult {
  const name = "hostnames";
  if (!data.ok) return unknown(name, `Couldn't read the workspaces: ${data.reason}`);
  const { routes, domain, projects } = data.value;
  const unwritable = routes.filter((r) => !routeIsWritable(r, domain));
  const { served, repeated } = splitRepeatedHosts(routes.filter((r) => routeIsWritable(r, domain)), domain);
  const devhqYaml = (r: WorkspaceRoute) => {
    const repo = projects.find((p) => p.name === r.project)?.repo;
    return repo ? join(repo, "devhq.yaml") : `${r.project}'s devhq.yaml`;
  };
  if (unwritable.length > 0) {
    // JSON, so a name with a line break in it shows as one.
    return failed(
      name,
      unwritable.map((r) => `${label(r)}'s service ${JSON.stringify(r.serviceName)}: its host ${JSON.stringify(hostOf(r, domain))} or port ${JSON.stringify(r.port)} can't be written into a Caddyfile, so it isn't served.`).join("\n"),
      [...new Set(unwritable.map((r) => `Give ${JSON.stringify(r.serviceName)} in ${devhqYaml(r)} a hostname of letters, digits and dashes, and a port that is a number.`))].join("\n"),
    );
  }
  if (repeated.length === 0) {
    return passed(
      name,
      served.length === 0
        ? "No addressable services, so no hostnames."
        : `${count(served.length, "hostname")}, each for one workspace's service.`,
    );
  }
  const lines: string[] = [];
  const renames: string[] = [];
  const recreate: WorkspaceRoute[] = [];
  for (const r of repeated) {
    const host = hostOf(r, domain);
    const owner = served.find((s) => hostOf(s, domain) === host)!;
    if (owner.project === r.project && owner.branch === r.branch) {
      lines.push(`${host}: ${label(r)}'s services ${owner.serviceName} and ${r.serviceName} share it, and only ${owner.serviceName} is served.`);
      renames.push(`Give ${r.serviceName} its own hostname: set services.${r.serviceName}.hostname in ${devhqYaml(r)}.`);
    } else {
      lines.push(`${host} is served for ${label(owner)}, the older workspace, so ${label(r)}'s ${r.serviceName} URL reaches ${label(owner)} instead.`);
      recreate.push(r);
    }
  }
  const fix = [...renames];
  if (recreate.length > 0) {
    fix.push(
      "Recreate each newer workspace so it gets a hostname of its own " +
        "(commit or push its work first: cleanup discards uncommitted changes):",
      recreateLines(recreate),
    );
  }
  return failed(name, lines.join("\n"), fix.join("\n"));
}

/** Ports Caddy binds with devhq's Caddyfile: the sites' and its admin API's. Never port 80: it makes no http-to-https redirects (decision #39). */
const CADDY_PORTS = [443, CADDY_ADMIN_PORT];

export function checkCaddy(caddy: Fact<CaddyFacts>, data: Fact<DataFacts>, listeners: Fact<Listener[]>): CheckResult {
  const name = "caddy";
  if (!caddy.ok) return unknown(name, `Couldn't check Caddy: ${caddy.reason}`);
  const { binary, pid } = caddy.value;
  const needed = data.ok ? data.value.routes.length > 0 : null;
  const neededUnknown = data.ok ? "" : `Whether any workspace needs it is unknown: ${data.reason}`;
  if (binary === null) {
    if (needed === false) return passed(name, "Not installed, and not needed: no workspace has an addressable service.");
    if (needed === null) return unknown(name, `Caddy isn't installed. ${neededUnknown}`);
    return failed(
      name,
      "Caddy isn't installed, so no workspace URL answers.",
      "Install Caddy (Linux: sudo apt install caddy, macOS: brew install caddy, others: https://caddyserver.com/docs/install), then:\n" +
        "devhq daemon start",
    );
  }
  const at = `Caddy ${binary.version ?? "(version unknown)"} at ${binary.path}`;
  if (pid !== null) return passed(name, `devhq's Caddy is running (pid ${pid}): ${at}.`);
  if (needed === false) return passed(name, `devhq's Caddy isn't running, and no workspace has an addressable service to need it. ${at}.`);
  if (needed === null) return unknown(name, `devhq's Caddy isn't running. ${neededUnknown}`);
  const blocked = listeners.ok
    ? CADDY_PORTS.flatMap((port) => {
        const held = listeners.value.filter((l) => l.port === port);
        return held.length > 0 ? [{ port, who: describeHolders(held) }] : [];
      })
    : [];
  const lines = [`devhq's Caddy isn't running, so the workspace URLs don't answer. ${at}.`];
  for (const b of blocked) lines.push(`Port ${b.port} is held by ${b.who}, and Caddy needs it.`);
  const start = "devhq daemon start";
  return failed(
    name,
    lines.join("\n"),
    blocked.length > 0 ? `Free port ${blocked.map((b) => b.port).join(", ")} (see who holds it above), then:\n${start}` : `Start it:\n${start}`,
  );
}

export function checkCaddyfile(caddy: Fact<CaddyFacts>, data: Fact<DataFacts>): CheckResult {
  const name = "caddyfile";
  if (!caddy.ok) return unknown(name, `Couldn't check Caddy: ${caddy.reason}`);
  if (!data.ok) return unknown(name, `Couldn't work out what devhq would write: ${data.reason}`);
  const { path, content } = caddy.value.caddyfile;
  if (!content.ok) return unknown(name, `Couldn't read ${path}: ${content.reason}`);
  const want = data.value.caddyfile;
  const have = content.value;
  const wanted = sitesIn(want);
  const reload = caddy.value.binary ? "Rewrite it and reload Caddy:\ndevhq daemon reload" : "Install Caddy (see the caddy check), then:\ndevhq daemon reload";
  if (have === want) return passed(name, `${path} matches what devhq would write now (${count(wanted.length, "site")}).`);
  if (have === null) {
    return wanted.length === 0
      ? passed(name, `No Caddyfile yet at ${path}, and nothing to serve.`)
      : failed(name, `No Caddyfile at ${path}; devhq would serve ${count(wanted.length, "site")}.`, reload);
  }
  const had = sitesIn(have);
  const missing = wanted.filter((s) => !had.includes(s));
  const gone = had.filter((s) => !wanted.includes(s));
  const lines = [`${path} differs from what devhq would write now (devhq daemon reload rewrites it and reloads a running Caddy).`];
  if (missing.length > 0) lines.push(`Not in it: ${sample(missing)}`);
  if (gone.length > 0) lines.push(`No longer served: ${sample(gone)}`);
  if (missing.length === 0 && gone.length === 0) lines.push("It has the same sites, with other ports or settings.");
  return failed(name, lines.join("\n"), reload);
}

export function checkHarness(name: HarnessName, login: Fact<LoginFacts>): CheckResult {
  if (!login.ok) return unknown(name, `Couldn't run a login shell to look for ${name}: ${login.reason}`);
  const { shell, harnesses } = login.value;
  const h = harnesses.find((x) => x.name === name);
  if (!h?.onLoginPath) {
    if (h?.onOwnPath) {
      return failed(
        name,
        `${name} isn't on the login PATH: a clean \`${basename(shell)} -l\` doesn't find it.`,
        `Add its folder in ${profileOf(shell)}:\nexport PATH="${dirname(h.onOwnPath)}:$PATH"`,
      );
    }
    const installedOthers = harnesses
      .filter((x) => x.name !== name && x.onLoginPath !== null)
      .map((x) => x.name);
    if (installedOthers.length > 0) {
      return passed(
        name,
        `Not installed (optional — ${installedOthers.join(", ")} available). Install ${name} if you want to run \`--harness ${name}\`.`,
      );
    }
    return failed(
      name,
      `${name} isn't on the login PATH: a clean \`${basename(shell)} -l\` doesn't find it (no coding-agent harness found).`,
      `Install ${name} (or another supported harness: ${HARNESSES.join(", ")}), then check that a login shell finds it:\n${shell} -lc 'command -v ${name}'`,
    );
  }
  if (!h.version?.ok) {
    const why = h.version ? h.version.reason : "it wasn't run";
    return failed(
      name,
      `${name} is at ${h.onLoginPath}, but \`${h.onLoginPath} --version\` failed: ${why}`,
      `Run ${h.onLoginPath} --version to see why, and reinstall ${name} if it's broken.`,
    );
  }
  return passed(name, `${h.version.value}, at ${h.onLoginPath}.`);
}

/** `hc --version`'s "hc 0.1.21" as a sentence says it: "Herdr 0.1.21" (Y9: hc is only ever a command). */
export const herdrVersion = (printed: string): string => printed.replace(/^hc\b/, "Herdr");

export function checkHc(hc: Fact<HcFacts>): CheckResult {
  const name = "Herdr";
  if (!hc.ok) return unknown(name, `Couldn't check Herdr: ${hc.reason}`);
  const { bin, tmuxBin, version, machines } = hc.value;
  if (bin === null) {
    if (tmuxBin) {
      return passed(
        name,
        `Herdr's \`hc\` isn't on PATH; \`devhq start\` falls back to local tmux (${tmuxBin}). Install Herdr Core for multi-machine agents and live browser xterm streaming.`,
      );
    }
    return failed(
      name,
      "Neither Herdr's `hc` nor `tmux` is on PATH. `devhq start` needs tmux (or Herdr Core) to launch agent terminals.",
      "Install tmux (e.g. `brew install tmux` or `sudo apt install tmux`), or install Herdr Core so `hc` is on PATH.",
    );
  }
  if (!version.ok) return failed(name, `Herdr's command is at ${bin}, but \`hc --version\` failed: ${version.reason}`, `Run ${bin} --version to see why.`);
  if (!machines.ok) {
    return failed(
      name,
      `${herdrVersion(version.value)} at ${bin}, but its core didn't answer Herdr's command \`hc machine ls\`: ${machines.reason}`,
      "See whether its core is up, with Herdr's command:\nhc server status",
    );
  }
  return passed(name, `${herdrVersion(version.value)} at ${bin}; its core answers.`);
}

/**
 * gh, GitHub's command line, which the watcher asks about pull requests,
 * their reviews and failed checks. Only whether it is there and runs: a
 * gh logged out, or GitHub not answering, is the pages' banner once the
 * watcher has met it twice (ui-spec 1.4), and doctor asks GitHub nothing.
 */
export function checkGh(gh: Fact<GhFacts>): CheckResult {
  const name = "gh";
  if (!gh.ok) return unknown(name, `Couldn't check gh: ${gh.reason}`);
  const { bin, version } = gh.value;
  if (bin === null) {
    return passed(
      name,
      "Not installed (optional). Install GitHub CLI (https://cli.github.com) and run `gh auth login` to track PRs, reviews, and CI checks on the Deck.",
    );
  }
  if (!version.ok) return failed(name, `gh is at ${bin}, but \`gh --version\` failed: ${version.reason}`, `Run ${bin} --version to see why, and reinstall gh if it's broken.`);
  return passed(name, `${version.value} at ${bin}.`);
}

export function checkHcMachines(hc: Fact<HcFacts>): CheckResult {
  const name = "Herdr's machines";
  if (!hc.ok) return unknown(name, `Couldn't check Herdr: ${hc.reason}`);
  const { bin, tmuxBin, machines } = hc.value;
  if (bin === null) {
    if (tmuxBin) return passed(name, "Single-machine mode (using local tmux fallback; remote SSH machines require Herdr Core).");
    return unknown(name, "Herdr isn't reachable (see the Herdr check), so its machines are unknown.");
  }
  if (!machines.ok) return unknown(name, "Herdr isn't reachable (see the Herdr check), so its machines are unknown.");
  const list = machines.value;
  if (list.length === 0) {
    return passed(
      name,
      "Single-machine mode (0 remote machines configured). Optional: add remote hosts with `hc machine add <ssh host>`.",
    );
  }
  const shown = `${count(list.length, "machine")}: ${list.map((m) => `${m.name} (${m.state})`).join(", ")}.`;
  const down = list.filter((m) => m.state !== "connected");
  if (down.length === 0) return passed(name, shown);
  return failed(
    name,
    shown,
    `See why, and log in again if it asks you to, with Herdr's commands:\nhc machine ls\n${down.map((m) => `hc machine login ${shellQuote(m.name)}`).join("\n")}`,
  );
}

export function checkMemory(memory: Fact<MemoryFacts>, data: Fact<DataFacts>): CheckResult {
  const name = "memory";
  if (!data.ok) return unknown(name, `Couldn't read the projects: ${data.reason}`);
  const projects = data.value.projects.filter((p) => !p.archived);
  if (projects.length === 0) return passed(name, "No projects yet, so nothing to map.");
  if (!memory.ok) {
    if (memory.reason.includes("no shared memory in ~/.agents")) {
      return passed(name, "Optional ~/.agents/memory/projects.json not configured.");
    }
    return unknown(name, memory.reason);
  }
  const { path, home, projects: mapping } = memory.value;

  const mapped: string[] = [];
  const unmapped: { project: string; entry: string }[] = [];
  for (const p of projects) {
    // The plan link-memory writes, so the two always agree.
    const e = memoryEntry(p, data.value.workspaces, mapping, home);
    if (e.dirs === null) mapped.push(e.mappedAs.length === 1 && e.mappedAs[0] === p.name ? p.name : `${p.name} (as ${e.mappedAs.join(", ")})`);
    else unmapped.push({ project: p.name, entry: entryLine(e.key, e.dirs) });
  }
  if (unmapped.length === 0) return passed(name, `${path} maps every project's folders: ${mapped.join(", ")}.`);
  const names = unmapped.map((u) => u.project);
  const lines = [
    `${path} doesn't map ${names.join(", ")}, so agents in ${names.length === 1 ? "its" : "their"} folders get no shared memory.`,
    ...unmapped.map((u) => `It needs ${u.entry}`),
  ];
  if (mapped.length > 0) lines.push(`Mapped: ${mapped.join(", ")}.`);
  return failed(
    name,
    lines.join("\n"),
    `devhq never writes there on its own. To add ${names.length === 1 ? "it" : "them"}, showing the change first (--dry-run writes nothing):\n` +
      names.map((n) => `devhq project link-memory ${shellQuote(n)}`).join("\n"),
  );
}

export function checkPairing(data: Fact<DataFacts>, listeners: Fact<Listener[]>, home: string, pairing: PairingMode): CheckResult {
  const name = "pairing";
  const lines: string[] = [];
  let onNetwork = false;
  if (!listeners.ok) {
    lines.push(`Couldn't tell whether the dashboard is running: ${listeners.reason}`);
  } else {
    const dashboards = listeners.value.filter((l) => l.processes.some((p) => isDashboardOf(p, home)));
    if (dashboards.length === 0) {
      lines.push(
        `The dashboard isn't running. devhq serve (or devhq ui) runs it on 127.0.0.1:${DEFAULT_PORT}, this machine only; --host 0.0.0.0 puts it on the home network.`,
      );
    }
    for (const d of dashboards) {
      const local = isLoopbackAddress(d.address.replace(/^\[|\]$/g, ""));
      onNetwork ||= !local;
      const who = pairing.required ? "any device can read it and paired ones can make changes" : "any device can read it and make changes";
      lines.push(`The dashboard is on ${d.address}:${d.port}: ${local ? "this machine only." : `the home network, where ${who}.`}`);
    }
  }
  if (!pairing.required) {
    // Off, devices decide nothing: none paired is fine, and an unreadable list doesn't make this unknown.
    lines.push(`Pairing is off: any device on the network can make changes, paired or not. ${requirePairingHint(pairing)}`);
    const devices = data.ok ? data.value.devices : [];
    if (devices.length > 0) lines.push(`${pairedCount(devices)}, unused while pairing is off.`);
    const detail = lines.join("\n");
    return listeners.ok ? passed(name, detail) : unknown(name, detail);
  }
  lines.push(`Pairing is on: a change from another device needs a paired one (require_pairing in ${pairing.config}).`);
  if (!data.ok) {
    lines.push(`Paired devices are unknown: ${data.reason}`);
  } else {
    const nonePaired = data.value.devices.every((d) => d.revoked_at !== null);
    lines.push(`${pairedCount(data.value.devices)}.` + (nonePaired && onNetwork ? " Pair a phone with devhq pair to make changes from it." : ""));
  }
  const detail = lines.join("\n");
  return listeners.ok && data.ok ? passed(name, detail) : unknown(name, detail);
}

/** "2 devices paired (1 revoked)": the unrevoked ones, then how many were revoked. */
function pairedCount(devices: readonly Device[]): string {
  const paired = devices.filter((d) => d.revoked_at === null).length;
  const revoked = devices.length - paired;
  return `${count(paired, "device")} paired${revoked > 0 ? ` (${revoked} revoked)` : ""}`;
}

/**
 * devhq's skills (ruling 9): each linked in ~/.agents/skills, which devhq
 * does only when he runs `devhq skills link` (#19), and the tools they run
 * on the PATH. It names each skill missing, anything else holding one's
 * name, and each tool missing.
 */
export function checkSkills(skills: Fact<SkillsFacts>): CheckResult {
  const name = "skills";
  if (!skills.ok) return unknown(name, `Couldn't read ~/.agents/skills: ${skills.reason}`);
  const { dir, agents, inTheWay, links, tools } = skills.value;
  if (!agents) return passed(name, "No ~/.agents folder found (optional). Link devhq's skills anytime with `devhq skills link` if you use ~/.agents/skills.");
  if (inTheWay !== null) return failed(name, `${inTheWay}, so devhq links none of its skills there: it writes only into a real folder.`, "Make it a folder of its own, then: devhq skills link");
  const and = (items: string[]) => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);
  const linked = links.filter((l) => l.state === "linked");
  const missing = links.filter((l) => l.state === "missing").map((l) => l.name);
  const foreign = links.flatMap((l) => (l.state === "foreign" ? [l] : []));
  const toolsMissing = (Object.keys(SKILL_TOOLS) as SkillTool[]).filter((t) => tools[t] === null);
  // Merely having ~/.agents (e.g., from another agent tool) does not opt into devhq's bundled skills.
  if (linked.length === 0 && foreign.length === 0) {
    const toolsNote = toolsMissing.length > 0 ? ` (optional skill helpers not on PATH: ${toolsMissing.join(", ")})` : "";
    return passed(name, `No devhq skills linked in ${dir} (optional). Run \`devhq skills link\` to install them${toolsNote}.`);
  }
  if (missing.length === 0 && foreign.length === 0 && toolsMissing.length === 0) {
    const found = (Object.keys(SKILL_TOOLS) as SkillTool[]).map((t) => `${t} (${SKILL_TOOLS[t].for}) at ${tools[t]}`);
    return passed(name, `${dir} links devhq's ${count(links.length, "skill")}: ${links.map((l) => l.name).join(", ")}. What they run is on the PATH: ${and(found)}.`);
  }
  const lines = [
    ...(missing.length > 0 ? [`${dir} doesn't link devhq's ${and(missing)}, so no harness offers ${missing.length === 1 ? "it" : "them"}.`] : []),
    ...foreign.map((l) => `${l.path} is ${l.what}, so devhq's ${l.name} isn't linked.`),
    ...toolsMissing.map((t) => `${t} isn't on the PATH, so ${SKILL_TOOLS[t].missing}.`),
  ];
  const link = missing.length > 0 || foreign.length > 0;
  const say = [
    ...(foreign.length > 0 ? [`Move ${and(foreign.map((l) => l.path))} aside first.`] : []),
    link ? `devhq links its skills only when you run it${toolsMissing.length > 0 ? ", and what they run is yours to install" : ""}:` : "Install what they run:",
  ].join(" ");
  return failed(name, lines.join("\n"), [say, ...(link ? ["devhq skills link"] : []), ...toolsMissing.map((t) => SKILL_TOOLS[t].install)].join("\n"));
}

/** How to give Caddy the previews' port back: free it, or move them. */
const freePort = (port: number): string => `Free port ${port} (see who holds it above), or move the previews to another: preview_port in ~/.devhq/config.yaml`;

/** The package `caddy add-package` adds for the Cloudflare DNS module. */
const CLOUDFLARE_PACKAGE = "github.com/caddy-dns/cloudflare";

/**
 * Phone previews (decision #38, core/previews.ts): off, or on with what
 * serving them takes, judged in the order it is set up, each failure with
 * its fix: the setup itself; in domain mode Caddy's Cloudflare DNS module
 * and the token; DNS answering the LAN address, and nothing else, for a
 * preview host; and devhq's Caddy answering for one on the LAN address, on
 * the previews' port (never 80, decision #39), with its 404 for a
 * host no service has, over a certificate this machine trusts in domain
 * mode. A port held by something else is named.
 */
export function checkPreviews(previews: Fact<PreviewFacts>, data: Fact<DataFacts>, caddy: Fact<CaddyFacts>, listeners: Fact<Listener[]>): CheckResult {
  const name = "phone previews";
  if (!previews.ok) return unknown(name, `Couldn't check the phone previews: ${previews.reason}`);
  const { setup, token, probeHost, dns, probe } = previews.value;
  if (!setup.on) {
    if (setup.why === null) {
      return passed(name, "Off. With previews: true in ~/.devhq/config.yaml, a ticket's running services open on your phone at home, at <ticket>--<service> under your domain (preview_domain) or an sslip.io name.");
    }
    const fix = {
      preview_domain: "Write preview_domain in ~/.devhq/config.yaml as a domain, like dev.example.com, or take it out for sslip.io names, then:\ndevhq daemon reload",
      preview_port: "Set preview_port in ~/.devhq/config.yaml to a free port, or take it out for the default, then:\ndevhq daemon reload",
      base_domain: "Set base_domain in ~/.devhq/config.yaml to a domain the previews aren't under, or serve them under a domain of yours (preview_domain), then:\ndevhq daemon reload",
      lan: "Connect this machine to the home network (its default route): previews are served on its private address there, and nowhere else. Then:\ndevhq daemon reload",
    }[setup.cause ?? "lan"];
    return failed(name, `On in config.yaml, but not served: ${setup.why}`, fix);
  }

  const lan = setup.lan;
  const at = `${lan}:${setup.port}`;
  const pattern = previewOrigin(setup, `<ticket>--<service>.${setup.domain}`);
  const lines = [
    setup.mode === "domain"
      ? `On, under your domain: ${pattern}, with a wildcard certificate through Cloudflare's DNS.`
      : `On, without a domain: ${pattern}, sslip.io names that carry this machine's address.`,
    `Served on this machine's address on the home network alone: ${at}.`,
  ];
  const sites = data.ok ? data.value.previews : null;
  if (!data.ok) lines.push(`Which services have previews is unknown: ${data.reason}`);
  else if (sites) {
    lines.push(
      sites.served.length === 0
        ? "No preview yet: a ticket's workspace with an addressable service gets one."
        : `${count(sites.served.length, "preview")}: ${sample(sites.served.map((p) => `${p.url} → :${p.port}`))}.`,
      ...sites.unserved.map((u) => `No preview for ${u.label}.${setup.domain} (${u.service}): ${u.why}`),
    );
  }
  const reload = "devhq daemon reload";

  // Domain mode: what Caddy needs before it can load the site at all.
  if (setup.mode === "domain") {
    const binary = caddy.ok ? caddy.value.binary : null;
    if (sites?.held?.cause === "module") {
      lines.push(`Not served: ${sites.held.why}`);
      return failed(
        name,
        lines.join("\n"),
        binary
          ? `Add Cloudflare's DNS module to Caddy. This replaces ${binary.path} with a build of it from caddyserver.com that has the module (an apt upgrade of caddy puts the stock one back, and doctor says so again). Caddy loads a new binary only when it starts:\n` +
              `sudo ${binary.path} add-package ${CLOUDFLARE_PACKAGE}\ndevhq daemon stop\n${reload}\ndevhq daemon start`
          : `Install Caddy, then add Cloudflare's DNS module to it (a build from caddyserver.com that has it):\nsudo apt install caddy\nsudo caddy add-package ${CLOUDFLARE_PACKAGE}\n${reload}\ndevhq daemon start`,
      );
    }
    if (token.problem !== null) {
      lines.push(`${token.problem}, so Caddy can't ask Cloudflare for the certificate.`);
      return failed(
        name,
        lines.join("\n"),
        `Make a Cloudflare API token that can edit the DNS of ${setup.domain}'s zone (Zone, DNS, Edit), and put it in ${token.path} with your editor, as the line ${CLOUDFLARE_TOKEN_VAR}=<the token>, with nothing around the = and no quotes. Make the file yours alone, then restart Caddy, which reads it when it starts:\n` +
          `chmod 600 ${token.path}\ndevhq daemon stop\ndevhq daemon start`,
      );
    }
    if (token.mode !== null && (token.mode & 0o077) !== 0) {
      lines.push(`${token.path} holds the Cloudflare token, and others on this machine can read it.`);
      return failed(name, lines.join("\n"), `Make it yours alone:\nchmod 600 ${token.path}`);
    }
    lines.push(`The Cloudflare token is in ${token.path}, readable by you alone.`);
  }

  // DNS: a preview host resolves to this machine's LAN address, and to nothing else (another address, a public one above all, sends a phone elsewhere).
  if (dns && probeHost) {
    const check = `getent ahosts ${probeHost}`;
    const answers = dns.ok ? dns.value : [];
    const said = dns.ok ? (answers.length > 0 ? answers.join(", ") : "nothing") : `nothing (${dns.reason})`;
    const others = answers.filter((a) => a !== lan);
    if (answers.includes(lan) && others.length === 0) {
      lines.push(`DNS: ${probeHost} resolves to ${lan} alone.`);
    } else if (answers.includes(lan)) {
      const outside = others.filter((a) => !isPrivateIPv4(a));
      lines.push(
        `${probeHost} resolves to ${said} here: to ${lan}, and to ${others.join(", ")} besides, so a phone may go there instead${outside.length > 0 ? `, and ${outside.join(", ")} ${outside.length === 1 ? "is" : "are"} outside the house` : ""}.`,
      );
      return failed(
        name,
        lines.join("\n"),
        setup.mode === "domain"
          ? `At Cloudflare, leave *.${setup.domain} one DNS record, type A, content ${lan}, DNS only (not proxied), and remove every other A or AAAA record for it. Then check that it answers ${lan} alone:\n${check}`
          : `This machine's resolver answers more for an sslip.io name than the address it carries (sslip.io gives that alone): look at /etc/hosts and the resolver. Then check:\n${check}`,
      );
    } else {
      lines.push(`${probeHost} resolves to ${said} here, not to ${lan}, so no phone reaches a preview.`);
      return failed(
        name,
        lines.join("\n"),
        setup.mode === "domain"
          ? `Add a DNS record at Cloudflare: *.${setup.domain}, type A, content ${lan}, DNS only (not proxied), and no other A or AAAA record for it. Then check that it answers ${lan} alone:\n${check}`
          : "sslip.io names don't resolve here: this machine can't reach public DNS, or the resolver drops answers that are private addresses (a router's DNS rebinding protection does that, and your phone likely asks the same one). Let sslip.io through it, or serve previews under a domain of yours (preview_domain in ~/.devhq/config.yaml). Then check:\n" +
              check,
      );
    }
  }

  // The listener: devhq's Caddy, answering on the LAN address.
  if (probe === null) return unknown(name, [...lines, "Whether devhq's Caddy answers for previews is unknown."].join("\n"));
  if (!probe.ok) return unknown(name, [...lines, `Couldn't ask what answers on ${at}: ${probe.reason}`].join("\n"));
  const holders = listeners.ok ? listeners.value.filter((l) => l.port === setup.port) : [];
  const caddyPid = caddy.ok ? caddy.value.pid : null;
  const a = probe.value;
  if ("failed" in a) {
    if (a.tls) {
      lines.push(`Something answers on ${at}, but not with a certificate for ${probeHost} that this machine trusts: ${a.failed}`);
      const log = caddy.ok ? join(dirname(caddy.value.caddyfile.path), "caddy.log") : "~/.devhq/caddy.log";
      return failed(
        name,
        lines.join("\n"),
        `Caddy gets the certificate from Let's Encrypt through Cloudflare when it loads the site, which can take a minute. If it doesn't come, its log says why:\ngrep -i -E 'acme|certificate|cloudflare' ${log} | tail -20`,
      );
    }
    const others = holders.filter((l) => !l.processes.some((p) => p.pid === caddyPid));
    if (caddyPid === null) {
      lines.push(`devhq's Caddy isn't running, so nothing answers on ${at}.`);
      if (others.length > 0) lines.push(`Port ${setup.port} is held by ${describeHolders(others)}, and Caddy needs it.`);
      return failed(name, lines.join("\n"), others.length > 0 ? `${freePort(setup.port)}, then:\ndevhq daemon start` : "Start it:\ndevhq daemon start");
    }
    lines.push(`Nothing answers for previews on ${at}: ${a.failed}`);
    if (others.length > 0) lines.push(`Port ${setup.port} is held by ${describeHolders(others)}.`);
    return failed(name, lines.join("\n"), `Rewrite the Caddyfile and reload Caddy:\n${reload}`);
  }
  if (a.status !== 404 || !a.body.includes(NO_PREVIEW)) {
    const held = holders.length > 0 ? ` Port ${setup.port} is held by ${describeHolders(holders)}.` : "";
    if (caddyPid === null) {
      lines.push(`Another server answers on ${at} (status ${a.status}), and devhq's Caddy isn't running: it needs that port for previews.${held}`);
      return failed(name, lines.join("\n"), `${freePort(setup.port)}, then:\ndevhq daemon start`);
    }
    lines.push(`Something answers on ${at} (status ${a.status}), but not devhq's previews: Caddy is serving a Caddyfile with no preview site, or another server has the port.${held}`);
    return failed(name, lines.join("\n"), `Rewrite the Caddyfile and reload Caddy:\n${reload}`);
  }
  lines.push(`devhq's Caddy answers for previews on ${at}${setup.mode === "domain" ? ", with a certificate this machine trusts" : ""}.`);
  return passed(name, lines.join("\n"));
}

// ── Helpers ─────────────────────────────────────────────────────────────────

const passed = (name: string, detail: string): CheckResult => ({ name, state: "passed", detail });
const failed = (name: string, detail: string, fix: string): CheckResult => ({ name, state: "failed", detail, fix });
const unknown = (name: string, detail: string): CheckResult => ({ name, state: "unknown", detail });

const count = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;
const label = (w: { project: string; branch: string }) => `${w.project}/${w.branch}`;
const sample = (items: string[]) => items.slice(0, 5).join(", ") + (items.length > 5 ? `, and ${items.length - 5} more` : "");

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Each workspace once, oldest first (the order Caddy keeps a repeated host in). */
function oldestFirst<W extends { project: string; branch: string; created_at?: string }>(list: W[]): W[] {
  const unique = [...new Map(list.map((w) => [label(w), w])).values()];
  return unique.sort((a, b) => (a.created_at ?? "").localeCompare(b.created_at ?? "") || label(a).localeCompare(label(b)));
}

function recreateLines(list: { project: string; branch: string }[]): string {
  return [...new Map(list.map((w) => [label(w), w])).values()]
    .flatMap((w) => {
      const args = `${shellQuote(w.branch)} --project ${shellQuote(w.project)}`;
      return [`devhq workspace cleanup ${args}`, `devhq workspace create ${args}`];
    })
    .join("\n");
}

function describeProcess(p: ListenerProcess): string {
  return `pid ${p.pid} (${p.name}${p.cwd ? `, in ${p.cwd}` : ""})`;
}

function describeHolders(held: Listener[]): string {
  const processes = held.flatMap((l) => l.processes);
  return processes.length > 0
    ? [...new Map(processes.map((p) => [p.pid, p])).values()].map(describeProcess).join(", ")
    : "a process ss can't name (another user's)";
}

/** The site addresses in a Caddyfile: each `<address> {` line. */
function sitesIn(caddyfile: string): string[] {
  return [...caddyfile.matchAll(/^(\S+) \{$/gm)].map((m) => m[1]);
}

function profileOf(shell: string): string {
  const name = basename(shell);
  if (name === "zsh") return "~/.zprofile";
  if (name === "bash") return "~/.bash_profile (or ~/.profile when there's none)";
  return "~/.profile";
}

/** The commands that serve the dashboard: the devhq service, and the pages alone. */
const DASHBOARD_COMMANDS = new Set(["serve", "ui"]);

/** A listener's process is a devhq dashboard (`devhq serve` or `devhq ui`) serving `home`'s data. */
function isDashboardOf(p: ListenerProcess, home: string): boolean {
  const argv = p.argv ?? [];
  const serves = argv.some((a, i) => (a.endsWith("/src/index.ts") || basename(a) === "devhq") && DASHBOARD_COMMANDS.has(argv[i + 1]));
  return serves && (p.env?.DEVHQ_HOME || p.env?.HOME) === home;
}
