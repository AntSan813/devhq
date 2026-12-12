/**
 * Service health (design §7, `svc ps`/`wait`/`why`): whether a service that
 * runs is also serving. A service may declare one check in devhq.yaml:
 *
 *   health:
 *     http: /healthz          # GET on its own port (or a full URL): 2xx or 3xx is healthy
 *     # tcp: true             # a connection to its own port (or `tcp: 5432`, `tcp: "{{db.port}}"`)
 *     # command: pg_isready -p {{port}}   # exit 0 is healthy
 *     timeout: 2s             # each probe's limit
 *     interval: 1s            # between probes while waiting
 *     start_period: 60s       # a failing check this soon after start is "starting", not "unhealthy"
 *
 * A running service with no check is "unknown": its process being up says
 * nothing about whether it serves, so devhq never shows that as healthy.
 */
import { connect } from "net";
import { formatSeconds, parseDuration } from "./when";
import { DevhqError } from "../ui";

export type HealthCheck = { http: string } | { tcp: string } | { command: string };

export type HealthSpec = HealthCheck & {
  timeout_ms: number;
  interval_ms: number;
  start_period_ms: number;
};

export const HEALTH_DEFAULTS = { timeout_ms: 2_000, interval_ms: 1_000, start_period_ms: 60_000 } as const;

/** What a service's state is, from its process and its check. */
export type Health = "healthy" | "starting" | "unhealthy" | "unknown";
export type ServiceState = Health | "stopped" | "exited";

/** One probe's answer. `detail` is a short phrase: "GET /healthz → 200", "nothing answers on :30012". */
export interface Probe {
  ok: boolean;
  detail: string;
}

/** A check with the workspace's values filled in, ready to probe. */
export type HealthTarget =
  | { kind: "http"; url: string; label: string }
  | { kind: "tcp"; port: number; label: string }
  | { kind: "command"; command: string; cwd: string; env: Record<string, string> };

// ── Reading devhq.yaml ──────────────────────────────────────────────────────

/** A service's `health:` block, validated; CONFIG_INVALID naming what's wrong. */
export function parseHealth(raw: unknown, service: string, configPath: string): HealthSpec {
  const refuse = (what: string): never => {
    throw new DevhqError(`services.${service}.health ${what}`, "CONFIG_INVALID", {
      why:
        "A health check is one of `http: <path>`, `tcp: true` (or a port) or `command: <cmd>`, " +
        "with optional `timeout`, `interval` and `start_period` durations such as 2s or 500ms.",
      hint: `Edit ${configPath}: services.${service}.health.`,
    });
  };
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) refuse("must be a mapping, such as `http: /healthz`.");
  const block = raw as Record<string, unknown>;
  const known = new Set(["http", "tcp", "command", "timeout", "interval", "start_period"]);
  for (const key of Object.keys(block)) if (!known.has(key)) refuse(`has an unknown key: ${key}.`);

  const kinds = (["http", "tcp", "command"] as const).filter((k) => block[k] !== undefined && block[k] !== false);
  if (kinds.length !== 1) refuse(kinds.length === 0 ? "names no check: give http, tcp or command." : `names ${kinds.join(" and ")}: give one.`);
  const durationOf = (key: "timeout" | "interval" | "start_period", fallback: number): number => {
    if (block[key] === undefined) return fallback;
    const ms = typeof block[key] === "string" || typeof block[key] === "number" ? parseDuration(block[key] as string | number) : null;
    return ms !== null && ms > 0 ? ms : refuse(`${key} must be a duration such as 2s or 500ms, not ${JSON.stringify(block[key])}.`);
  };
  const timing = {
    timeout_ms: durationOf("timeout", HEALTH_DEFAULTS.timeout_ms),
    interval_ms: durationOf("interval", HEALTH_DEFAULTS.interval_ms),
    start_period_ms: durationOf("start_period", HEALTH_DEFAULTS.start_period_ms),
  };

  const value = block[kinds[0]];
  switch (kinds[0]) {
    case "http":
      if (typeof value !== "string" || !(value.startsWith("/") || /^https?:\/\//.test(value))) {
        refuse("http must be a path on the service's port (/healthz) or a URL.");
      }
      return { http: value as string, ...timing };
    case "tcp": {
      // `true` is its own port; a number or a template names another.
      if (value === true) return { tcp: "{{port}}", ...timing };
      if (typeof value !== "number" && typeof value !== "string") return refuse("tcp must be true (the service's port) or a port.");
      const text = String(value).trim();
      // A template is filled per workspace, so only its probe can tell.
      if (text.includes("{{") || portOf(text) !== null) return { tcp: text, ...timing };
      return refuse(`tcp must be true (the service's port), a port from 1 to 65535, or a template such as "{{db.port}}", not ${JSON.stringify(value)}.`);
    }
    case "command":
      if (typeof value !== "string" || !value.trim()) refuse("command must be a shell command.");
      return { command: value as string, ...timing };
  }
}

// ── Probing ─────────────────────────────────────────────────────────────────

/** Ask once, within `timeoutMs`. Never throws: a failure is a probe that isn't ok. */
export async function probe(target: HealthTarget, timeoutMs: number): Promise<Probe> {
  switch (target.kind) {
    case "http":
      return probeHttp(target, timeoutMs);
    case "tcp":
      return probeTcp(target, timeoutMs);
    case "command":
      return probeCommand(target, timeoutMs);
  }
}

async function probeHttp(target: { url: string; label: string }, timeoutMs: number): Promise<Probe> {
  try {
    // A redirect (to a login page, say) is an answer: the server is up.
    const r = await fetch(target.url, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    await r.body?.cancel();
    return { ok: r.status >= 200 && r.status < 400, detail: `GET ${target.label} → ${r.status}` };
  } catch (err) {
    return { ok: false, detail: `GET ${target.label}: ${fetchFailure(err, timeoutMs)}` };
  }
}

function fetchFailure(err: unknown, timeoutMs: number): string {
  const e = err as { name?: string; code?: string; message?: string };
  if (e?.name === "TimeoutError" || e?.name === "AbortError") return `no answer in ${formatSeconds(timeoutMs)}`;
  if (e?.code === "ConnectionRefused" || e?.code === "ECONNREFUSED") return "connection refused";
  return e?.message ?? String(err);
}

/** A TCP port from its text: a whole number from 1 to 65535, or null. */
export function portOf(text: string): number | null {
  const port = /^\d+$/.test(text.trim()) ? Number(text) : NaN;
  return port >= 1 && port <= 65535 ? port : null;
}

function probeTcp({ port, label }: { port: number; label: string }, timeoutMs: number): Promise<Probe> {
  const notAPort: Probe = { ok: false, detail: `health tcp fills to ${JSON.stringify(label)}, not a port` };
  if (portOf(String(port)) === null) return Promise.resolve(notAPort);
  return new Promise((resolve) => {
    let socket: ReturnType<typeof connect>;
    try {
      socket = connect({ host: "127.0.0.1", port });
    } catch (err) {
      resolve({ ok: false, detail: `:${port}: ${err instanceof Error ? err.message : String(err)}` });
      return;
    }
    const done = (p: Probe) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(p);
    };
    const timer = setTimeout(() => done({ ok: false, detail: `no connection to :${port} in ${formatSeconds(timeoutMs)}` }), timeoutMs);
    socket.once("connect", () => done({ ok: true, detail: `:${port} accepts connections` }));
    socket.once("error", (err: NodeJS.ErrnoException) =>
      done({ ok: false, detail: err.code === "ECONNREFUSED" ? `nothing listens on :${port}` : `:${port}: ${err.message}` }),
    );
  });
}

/** How long, once a check's shell has ended, its output may stay open (held by something that left its group) before devhq stops reading. */
const DRAIN_MS = 100;
/** How much of a check's output is kept: a detail shows its first line. */
const OUTPUT_CAP = 64 * 1024;

/**
 * A check's command runs in a session, and so a process group, of its own:
 * when it ends, or at its timeout, the whole group is killed, so nothing it
 * started outlives the probe or holds the probe up by keeping its output
 * open. Something that left the group (its own setsid) can't be reached
 * that way, so its output is read for at most DRAIN_MS after the shell ends.
 */
async function probeCommand(target: { command: string; cwd: string; env: Record<string, string> }, timeoutMs: number): Promise<Probe> {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(["bash", "-c", target.command], {
      cwd: target.cwd,
      env: { ...process.env, ...target.env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
  } catch (err) {
    return { ok: false, detail: `\`${target.command}\` couldn't run: ${err instanceof Error ? err.message : String(err)}` };
  }
  const killGroup = () => {
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {
      // Nothing left in it.
    }
  };
  const [out, errOut] = [readCapped(proc.stdout as ReadableStream<Uint8Array>), readCapped(proc.stderr as ReadableStream<Uint8Array>)];
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killGroup();
  }, timeoutMs);
  const code = await proc.exited;
  clearTimeout(timer);
  killGroup();
  const [outText, errText] = await Promise.all([out.text(DRAIN_MS), errOut.text(DRAIN_MS)]);
  if (timedOut) return { ok: false, detail: `\`${target.command}\` didn't finish in ${formatSeconds(timeoutMs)}` };
  if (code === 0) return { ok: true, detail: `\`${target.command}\` exited 0` };
  const first = (errText.trim() || outText.trim()).split("\n")[0];
  return { ok: false, detail: `\`${target.command}\` exited ${code}${first ? `: ${first.slice(0, 200)}` : ""}` };
}

/**
 * Read a stream as it comes, keeping its first OUTPUT_CAP bytes (the rest is
 * read and dropped, so a writer never blocks on a full pipe). `text(ms)`:
 * what came, once the stream ends or `ms` passes, whichever is first.
 */
function readCapped(stream: ReadableStream<Uint8Array>): { text(ms: number): Promise<string> } {
  const reader = stream.getReader();
  const kept: Uint8Array[] = [];
  let size = 0;
  const ended = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        if (size < OUTPUT_CAP) {
          kept.push(value);
          size += value.length;
        }
      }
    } catch {
      // Cancelled, or the pipe broke: what came is what there is.
    }
  })();
  return {
    async text(ms) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([ended, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
      clearTimeout(timer);
      reader.cancel().catch(() => {});
      return Buffer.concat(kept).subarray(0, OUTPUT_CAP).toString("utf8");
    },
  };
}

// ── State ───────────────────────────────────────────────────────────────────

/**
 * A running service's health from its last probe: healthy when the check
 * passed; failing within its start period of starting, "starting", and after
 * it, "unhealthy". With no check (`probe` null), "unknown". When it started
 * isn't known (a pid file from before devhq recorded it), a failing check is
 * "unhealthy": it has had time.
 */
export function healthOf(o: { probe: Probe | null; startedAt: number | null; startPeriodMs: number; now: number }): Health {
  if (!o.probe) return "unknown";
  if (o.probe.ok) return "healthy";
  return o.startedAt !== null && o.now - o.startedAt < o.startPeriodMs ? "starting" : "unhealthy";
}
