/**
 * The memory gate (devloop §17): before devhq starts services, or an agent
 * (task S2-B calls memoryGate itself), it refuses when the machine's free
 * memory is below `min_free_memory_mb` from ~/.devhq/config.yaml (default
 * 1024; 0 turns it off), saying how much is free and what is using it, and
 * that `--force-low-memory` starts anyway.
 *
 * Free is the kernel's MemAvailable, not MemFree: page cache is reclaimable,
 * and a machine with 1 GB free and 40 GB of cache has room. On a machine
 * other than this one the answer is unknown: hc doesn't report memory, and
 * an `hc exec` per start isn't cheap. Unknown, and a reading that fails,
 * never refuse: a measurement devhq can't make is no reason to stop him.
 */
import { readdirSync, readFileSync } from "fs";
import { hostname, totalmem } from "os";
import { basename, join } from "path";
import { DEFAULT_MIN_FREE_MEMORY_MB, loadUserConfig } from "./user-config";
import { DevhqError } from "../ui";

export { DEFAULT_MIN_FREE_MEMORY_MB };

/** A process holding memory, and the devhq service it is, when it carries one's markers. */
export interface MemoryUser {
  pid: number;
  name: string;
  rssMb: number;
  /** DEVHQ_WORKSPACE and DEVHQ_SERVICE from its environment; null for anything devhq didn't start (or another user's). */
  service: { workspace: string; service: string } | null;
}

export interface MemoryGate {
  /** ok: enough free. low: below the threshold. off: the threshold is 0. unknown: devhq can't tell here. */
  state: "ok" | "low" | "off" | "unknown";
  /** null is this machine. */
  machine: string | null;
  freeMb: number | null;
  totalMb: number | null;
  thresholdMb: number;
  /** When low: the processes holding the most memory, biggest first. */
  top: MemoryUser[];
  /** When low: devhq's services holding memory, summed per workspace and service, biggest first. */
  services: { workspace: string; service: string; rssMb: number }[];
  /** One plain sentence. */
  why: string;
}

/** MemAvailable and MemTotal from /proc/meminfo text, in MB; null when either is missing. */
export function parseMeminfo(text: string): { freeMb: number; totalMb: number } | null {
  const kb = (field: string) => {
    const m = new RegExp(`^${field}:\\s+(\\d+)\\s*kB$`, "m").exec(text);
    return m ? Math.floor(Number(m[1]) / 1024) : null;
  };
  const [freeMb, totalMb] = [kb("MemAvailable"), kb("MemTotal")];
  return freeMb === null || totalMb === null ? null : { freeMb, totalMb };
}

/** Available and total memory from macOS `vm_stat` output + total bytes, in MB; null when unparseable. */
export function parseVmStat(text: string, totalBytes: number): { freeMb: number; totalMb: number } | null {
  const pageMatch = /page size of (\d+) bytes/.exec(text);
  if (!pageMatch) return null;
  const pageSize = Number(pageMatch[1]);
  const pages = (label: string) => {
    const m = new RegExp(`^${label}:\\s+(\\d+)\\.?$`, "m").exec(text);
    return m ? Number(m[1]) : 0;
  };
  const free = pages("Pages free");
  const inactive = pages("Pages inactive");
  const speculative = pages("Pages speculative");
  if (free === 0 && inactive === 0 && speculative === 0) return null;
  const totalMb = Math.floor(totalBytes / (1024 * 1024));
  const freeMb = Math.min(totalMb, Math.floor(((free + inactive + speculative) * pageSize) / (1024 * 1024)));
  return { freeMb, totalMb };
}

function readDarwinMemory(): { freeMb: number; totalMb: number } | null {
  const r = Bun.spawnSync(["vm_stat"]);
  if (r.exitCode !== 0) return null;
  return parseVmStat(r.stdout.toString(), totalmem());
}

function readDarwinMemoryUsers(): MemoryUser[] {
  const r = Bun.spawnSync(["ps", "-w", "-w", "-a", "-x", "-o", "pid=,rss=,ucomm="]);
  if (r.exitCode !== 0) return [];
  const users: MemoryUser[] = [];
  for (const line of r.stdout.toString().split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!m) continue;
    const rssKb = Number(m[2]);
    if (rssKb <= 0) continue;
    users.push({ pid: Number(m[1]), name: basename(m[3].trim()), rssMb: Math.round(rssKb / 1024), service: null });
  }
  return users;
}

/** Every process's resident memory from /proc (or `ps` on macOS), with the devhq service it is; [] if unreadable. */
export function readMemoryUsers(procDir = "/proc"): MemoryUser[] {
  if (procDir === "/proc" && process.platform === "darwin") return readDarwinMemoryUsers();
  let entries: string[];
  try {
    entries = readdirSync(procDir).filter((e) => /^\d+$/.test(e));
  } catch {
    return [];
  }
  return entries.flatMap((e): MemoryUser[] => {
    let status: string;
    try {
      status = readFileSync(join(procDir, e, "status"), "utf8");
    } catch {
      return []; // Gone since the listing.
    }
    // Kernel threads have no VmRSS.
    const rss = /^VmRSS:\s+(\d+)\s*kB$/m.exec(status);
    if (!rss) return [];
    const name = /^Name:\s*(.*)$/m.exec(status)?.[1] ?? "?";
    return [{ pid: Number(e), name, rssMb: Math.round(Number(rss[1]) / 1024), service: serviceOf(join(procDir, e)) }];
  });
}

function serviceOf(pidDir: string): MemoryUser["service"] {
  let environ: string;
  try {
    environ = readFileSync(join(pidDir, "environ"), "utf8");
  } catch {
    return null;
  }
  const vars = new Map(environ.split("\0").map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]));
  const [workspace, service] = [vars.get("DEVHQ_WORKSPACE"), vars.get("DEVHQ_SERVICE")];
  return workspace && service ? { workspace, service } : null;
}

const TOP = 5;

/** The gate's answer from what was read. Pure. */
export function decideMemoryGate(o: {
  machine: string | null;
  reading: { freeMb: number; totalMb: number } | null;
  thresholdMb: number;
  users: readonly MemoryUser[];
  /** Why there's no reading, when there isn't. */
  unreadable?: string;
}): MemoryGate {
  const base = { machine: o.machine, thresholdMb: o.thresholdMb, top: [], services: [] };
  if (!(o.thresholdMb > 0)) {
    return { ...base, state: "off", freeMb: o.reading?.freeMb ?? null, totalMb: o.reading?.totalMb ?? null, why: "The memory gate is off (min_free_memory_mb is 0)." };
  }
  if (!o.reading) {
    return { ...base, state: "unknown", freeMb: null, totalMb: null, why: o.unreadable ?? "devhq couldn't read free memory here." };
  }
  const { freeMb, totalMb } = o.reading;
  if (freeMb >= o.thresholdMb) {
    return { ...base, state: "ok", freeMb, totalMb, why: `${mb(freeMb)} free of ${mb(totalMb)}, above the ${mb(o.thresholdMb)} devhq keeps free.` };
  }
  const byService = new Map<string, { workspace: string; service: string; rssMb: number }>();
  for (const u of o.users) {
    if (!u.service) continue;
    const key = `${u.service.workspace}\0${u.service.service}`;
    const sum = byService.get(key) ?? { ...u.service, rssMb: 0 };
    sum.rssMb += u.rssMb;
    byService.set(key, sum);
  }
  return {
    ...base,
    state: "low",
    freeMb,
    totalMb,
    top: [...o.users].sort((a, b) => b.rssMb - a.rssMb).slice(0, TOP),
    services: [...byService.values()].sort((a, b) => b.rssMb - a.rssMb).slice(0, TOP),
    why: `Only ${mb(freeMb)} free of ${mb(totalMb)}, below the ${mb(o.thresholdMb)} devhq keeps free (min_free_memory_mb).`,
  };
}

/** "812 MB", "1.5 GB". */
export function mb(n: number): string {
  return n >= 1024 ? `${(n / 1024).toFixed(1)} GB` : `${n} MB`;
}

/**
 * Whether there is room to start something on `machine` (null, or this
 * machine's own name, is here). Reads /proc; the threshold comes from
 * ~/.devhq/config.yaml unless given.
 */
export function memoryGate(machine: string | null = null, o: { procDir?: string; thresholdMb?: number } = {}): MemoryGate {
  const thresholdMb = o.thresholdMb ?? loadUserConfig().min_free_memory_mb;
  const here = machine === null || machine === hostname();
  if (!here) {
    return decideMemoryGate({
      machine,
      reading: null,
      thresholdMb,
      users: [],
      unreadable: `devhq reads free memory on this machine only; ${machine}'s would need Herdr, which doesn't report it.`,
    });
  }
  const procDir = o.procDir ?? "/proc";
  let reading: { freeMb: number; totalMb: number } | null = null;
  let unreadable: string | undefined;
  if (o.procDir === undefined && process.platform === "darwin") {
    reading = readDarwinMemory();
    if (!reading) unreadable = "devhq couldn't read free memory from vm_stat.";
  } else {
    try {
      reading = parseMeminfo(readFileSync(join(procDir, "meminfo"), "utf8"));
      if (!reading) unreadable = `${join(procDir, "meminfo")} has no MemAvailable.`;
    } catch {
      unreadable = `devhq couldn't read ${join(procDir, "meminfo")}${process.platform === "linux" ? "" : " (it reads Linux's)"}.`;
    }
  }
  // Only a refusal says what is using memory, so the processes are read only then.
  const low = reading !== null && thresholdMb > 0 && reading.freeMb < thresholdMb;
  return decideMemoryGate({ machine: null, reading, thresholdMb, users: low ? readMemoryUsers(procDir) : [], unreadable });
}

/** What uses the memory, as lines for a refusal. */
export function memoryUsersLines(gate: MemoryGate): string[] {
  const lines: string[] = [];
  if (gate.services.length > 0) {
    lines.push("devhq services holding memory:");
    for (const s of gate.services) lines.push(`  ${mb(s.rssMb).padStart(8)}  ${s.service} in ${s.workspace}`);
  }
  if (gate.top.length > 0) {
    lines.push("The processes holding the most:");
    for (const p of gate.top) lines.push(`  ${mb(p.rssMb).padStart(8)}  ${p.name} (pid ${p.pid})${p.service ? `, ${p.service.service} in ${p.service.workspace}` : ""}`);
  }
  return lines;
}

/**
 * The refusal of a start the gate says is low: how much is free and what is
 * using it (in the message, since a why is wrapped as one paragraph), and
 * the way past it.
 */
export function memoryRefusal(gate: MemoryGate, what: string): DevhqError {
  return new DevhqError([`Not starting ${what}: ${gate.why}`, ...memoryUsersLines(gate).map((l) => `  ${l}`)].join("\n"), "MEMORY_LOW", {
    why: "devhq keeps that much memory free so that a start doesn't push the machine into swap or the kernel's out-of-memory killer.",
    hint:
      "Stop what you aren't using (devhq svc stop -w <branch>), or start anyway with --force-low-memory. " +
      "min_free_memory_mb in ~/.devhq/config.yaml sets the threshold; 0 turns the gate off.",
  });
}
