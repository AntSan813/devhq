/**
 * `devhq svc why <name>`: why a service isn't running or healthy, for an
 * agent first. It reads the facts (whatFacts), then a pure diagnosis
 * (diagnose) puts the most likely cause first with its fix, and every fact
 * after it:
 *
 *   process        running, exited (its code, or the signal), stopped, never started here
 *   health         its check's answer, or that it declares none
 *   port           free, held by the service itself, or by whom (ss -ltnp, then /proc)
 *   env            every {{$VAR}} it uses set, or which aren't
 *   dependencies   each one's state
 *   install/setup  how they last went
 *   memory         how much is free, when it was killed by SIGKILL
 */
import { existsSync } from "fs";
import { relative } from "path";
import type { ServiceConfig } from "./config";
import type { Listener, ListenerProcess } from "./doctor";
import { readListeners } from "./doctor-facts";
import type { ServiceState } from "./health";
import { mb, memoryGate, type MemoryGate } from "./memory-gate";
import { markerDir, serviceLogPath } from "./process";
import { logTail } from "./service-logs";
import { readSetupRecords, setupLogPath, type SetupRecord, type StepRecord } from "./service-setup";
import { exitPhrase, knownService, serviceContext, serviceStatus, type ServiceContext, type ServiceStatus } from "./services";
import { formatDuration } from "./when";

// ── The facts ───────────────────────────────────────────────────────────────

/** A process listening on the service's port, and whose it is. */
export interface PortHolder {
  pid: number;
  name: string;
  cwd: string | null;
  /** As ss prints it: 127.0.0.1, 0.0.0.0, *, [::], [::1]. */
  address: string;
  /** The service's own process, or one of its children: it carries the service's markers. */
  own: boolean;
  /** Another devhq service it is, by its markers. */
  service: { workspace: string; service: string } | null;
}

export type PortFacts =
  | { ok: true; holders: PortHolder[]; /** Addresses held by a process ss can't name (another user's). */ unnamed: string[] }
  | { ok: false; reason: string };

export interface EnvRef {
  name: string;
  /** Where devhq.yaml uses it: start, env.DB_URL, health, … */
  in: string[];
}

export interface WhyFacts {
  name: string;
  status: ServiceStatus;
  startPeriodMs: number | null;
  /** The check aims at the service's own port (an http path, or tcp on {{port}}). */
  checksOwnPort: boolean;
  port: PortFacts;
  env: { missing: EnvRef[]; empty: EnvRef[]; used: number };
  deps: { name: string; state: ServiceState; detail: string }[];
  declares: { install: boolean; setup: boolean };
  record: SetupRecord | undefined;
  /** Read only when it was killed by SIGKILL, the out-of-memory killer's signal. */
  memory: MemoryGate | null;
  /** Its log exists: it has been started here. */
  hasLog: boolean;
  logTail: string[];
  /** Where its install and setup output goes, relative to the workspace. */
  setupLog: string;
}

/** Each `{{$VAR}}` a service's devhq.yaml entry uses, with where. */
export function envRefs(svc: ServiceConfig): EnvRef[] {
  const fields: [string, string | undefined][] = [
    ["start", svc.start],
    ["pre_start", svc.pre_start],
    ["post_start", svc.post_start],
    ["install", svc.install?.run],
    ["setup", svc.setup],
    ...Object.entries(svc.env ?? {}).map(([k, v]): [string, string] => [`env.${k}`, v]),
    ["health", svc.health ? ("http" in svc.health ? svc.health.http : "tcp" in svc.health ? svc.health.tcp : svc.health.command) : undefined],
  ];
  const refs = new Map<string, string[]>();
  for (const [where, text] of fields) {
    for (const m of (text ?? "").matchAll(/\{\{\$(\w+)\}\}/g)) refs.set(m[1], [...new Set([...(refs.get(m[1]) ?? []), where])]);
  }
  return [...refs].map(([name, where]) => ({ name, in: where }));
}

/** Which of `refs` resolve to nothing: unset in the checkout's .env, the main repo's, and the environment; or set empty. */
export function checkEnv(refs: EnvRef[], dotEnv: Record<string, string>, env: NodeJS.ProcessEnv = process.env): WhyFacts["env"] {
  const valueOf = (name: string) => (name in dotEnv ? dotEnv[name] : env[name]);
  return {
    missing: refs.filter((r) => valueOf(r.name) === undefined),
    empty: refs.filter((r) => valueOf(r.name) === ""),
    used: refs.length,
  };
}

/** Who holds `port`, from ss's listeners, each process told apart by the service's markers. */
export function portHolders(listeners: Listener[], port: number, wsDir: string, name: string): { holders: PortHolder[]; unnamed: string[] } {
  const ws = markerDir(wsDir);
  const on = listeners.filter((l) => l.port === port);
  const holderOf = (l: Listener, p: ListenerProcess): PortHolder => {
    const service = p.env?.DEVHQ_WORKSPACE && p.env.DEVHQ_SERVICE ? { workspace: p.env.DEVHQ_WORKSPACE, service: p.env.DEVHQ_SERVICE } : null;
    return { pid: p.pid, name: p.name, cwd: p.cwd, address: l.address, own: service?.workspace === ws && service.service === name, service };
  };
  return {
    holders: on.flatMap((l) => l.processes.map((p) => holderOf(l, p))),
    unnamed: on.filter((l) => l.processes.length === 0).map((l) => l.address),
  };
}

/** Read every fact about `name` in the workspace at `wsDir`. */
export async function whatFacts(wsDir: string, name: string, o: { listeners?: () => Listener[] } = {}): Promise<WhyFacts> {
  const ctx = serviceContext(wsDir);
  knownService(ctx, name);
  const svc = ctx.config.services[name];
  const status = await serviceStatus(ctx, name);
  let port: PortFacts;
  try {
    port = { ok: true, ...portHolders((o.listeners ?? readListeners)(), status.port, wsDir, name) };
  } catch (err) {
    port = { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
  const logFile = serviceLogPath(wsDir, name);
  return {
    name,
    status,
    startPeriodMs: svc.health?.start_period_ms ?? null,
    checksOwnPort: svc.health !== undefined && (("http" in svc.health && svc.health.http.startsWith("/")) || ("tcp" in svc.health && svc.health.tcp === "{{port}}")),
    port,
    env: checkEnv(envRefs(svc), ctx.vars.dotEnvs[name]),
    deps: await Promise.all((svc.depends_on ?? []).map(async (dep) => depState(ctx, dep))),
    declares: { install: svc.install !== undefined, setup: svc.setup !== undefined },
    record: readSetupRecords(ctx.state)[name],
    memory: status.exit?.signal === "SIGKILL" ? memoryGate(null) : null,
    hasLog: existsSync(logFile),
    logTail: logTail(logFile, 15),
    setupLog: relative(wsDir, setupLogPath(logFile)),
  };
}

async function depState(ctx: ServiceContext, dep: string): Promise<WhyFacts["deps"][number]> {
  const st = await serviceStatus(ctx, dep);
  return { name: dep, state: st.state, detail: describeState(st) };
}

// ── The diagnosis ───────────────────────────────────────────────────────────

export interface WhyFact {
  name: "process" | "health" | "port" | "env" | "dependencies" | "install" | "setup" | "memory";
  /** true: fine. false: wrong. null: devhq can't tell, or nothing to judge. */
  ok: boolean | null;
  text: string;
}

export interface Why {
  /** Nothing wrong that devhq can see: healthy, or running with no check to say otherwise. */
  ok: boolean;
  name: string;
  state: ServiceState;
  /** One short plain answer. */
  answer: string;
  /** The most likely cause; null when nothing is wrong. */
  cause: string | null;
  /** What to do about it. */
  fix: string | null;
  /** Every fact, the cause's first. */
  facts: WhyFact[];
  logTail: string[];
}

const ago = (at: number, now: number) => (now - at < 60_000 ? "just now" : `${formatDuration(now - at)} ago`);

/** "healthy (GET /health → 200)", "exited 1", "stopped". */
function describeState(st: ServiceStatus): string {
  if (st.state === "exited" && st.exit) return exitPhrase(st.exit);
  if (!st.running) return st.state;
  return st.check ? st.check.detail : st.hasCheck ? st.state : "running, no health check";
}

/** "db healthy (GET / → 200)", "db stopped", "db exited 1". */
const depPhrase = (d: WhyFacts["deps"][number]) =>
  d.state === "exited" || d.detail === d.state ? `${d.name} ${d.detail}` : `${d.name} ${d.state} (${d.detail})`;

/** "it depends on db, which exited 1", "…, which is unhealthy (GET / → 503)". */
const depCause = (d: WhyFacts["deps"][number]) =>
  `it depends on ${d.name}, which ${d.state === "exited" ? d.detail : `is ${d.state}${d.detail !== d.state ? ` (${d.detail})` : ""}`}`;

const holderPhrase = (h: PortHolder) =>
  `pid ${h.pid} (${h.name}${h.cwd ? `, in ${h.cwd}` : ""}${h.service ? `; ${h.service.service} of ${h.service.workspace}` : ""})`;

/** Can a connection to 127.0.0.1 reach a socket bound here? Only an IPv6 loopback can't. */
const reachableOnV4 = (address: string) => address !== "[::1]";

function stepPhrase(step: "install" | "setup", rec: StepRecord | undefined, now: number): WhyFact {
  if (!rec) return { name: step, ok: null, text: `${step} hasn't run here yet` };
  return rec.ok
    ? { name: step, ok: true, text: `${step} ran ${ago(rec.at, now)}` }
    : { name: step, ok: false, text: `${step} failed ${ago(rec.at, now)} (${rec.code === null ? "killed" : `exit ${rec.code}`})` };
}

/** The diagnosis, from facts. Pure. */
export function diagnose(f: WhyFacts, now = Date.now()): Why {
  const st = f.status;
  const port = st.port;
  const facts = new Map<WhyFact["name"], WhyFact>();
  const fact = (x: WhyFact) => facts.set(x.name, x);

  // process
  if (st.running) fact({ name: "process", ok: true, text: `running${st.startedAt ? ` for ${formatDuration(now - st.startedAt)}` : ""} (pid ${st.pid})` });
  else if (st.exit) fact({ name: "process", ok: false, text: `${exitPhrase(st.exit)}, ${ago(st.exit.at, now)}` });
  else fact({ name: "process", ok: null, text: f.hasLog ? "stopped" : "never started in this workspace" });

  // health
  if (!st.hasCheck) fact({ name: "health", ok: null, text: "declares no health check" });
  else if (!st.running) fact({ name: "health", ok: null, text: "not checked: it isn't running" });
  else fact({ name: "health", ok: st.state === "healthy", text: `${st.state}: ${st.check?.detail ?? ""}` });

  // port
  const others = f.port.ok ? f.port.holders.filter((h) => !h.own) : [];
  const own = f.port.ok ? f.port.holders.filter((h) => h.own) : [];
  if (!f.port.ok) fact({ name: "port", ok: null, text: `couldn't list listening ports: ${f.port.reason}` });
  else if (others.length > 0) fact({ name: "port", ok: false, text: `${port} is held by ${others.map(holderPhrase).join(", ")}, not ${f.name}` });
  else if (f.port.unnamed.length > 0) fact({ name: "port", ok: null, text: `${port} is held by a process ss can't name (another user's)` });
  else if (own.length > 0) fact({ name: "port", ok: true, text: `${port} is held by ${f.name} itself, on ${[...new Set(own.map((h) => h.address))].join(", ")}` });
  else fact({ name: "port", ok: st.running ? null : true, text: st.running ? `none of ${f.name}'s processes listens on ${port}` : `${port} is free` });

  // env
  const missing = [...f.env.missing.map((r) => ({ ...r, how: "isn't set" })), ...f.env.empty.map((r) => ({ ...r, how: "is empty" }))];
  if (f.env.used === 0) fact({ name: "env", ok: true, text: "uses no {{$VAR}}" });
  else if (missing.length === 0) fact({ name: "env", ok: true, text: `every {{$VAR}} it uses is set (${f.env.used})` });
  else fact({ name: "env", ok: false, text: missing.map((r) => `{{$${r.name}}} (in ${r.in.join(", ")}) ${r.how}`).join("; ") });

  // dependencies
  const downDeps = f.deps.filter((d) => d.state !== "healthy" && d.state !== "unknown");
  if (f.deps.length === 0) fact({ name: "dependencies", ok: true, text: "none" });
  else fact({ name: "dependencies", ok: downDeps.length === 0, text: f.deps.map(depPhrase).join(", ") });

  if (f.declares.install) fact(stepPhrase("install", f.record?.install, now));
  if (f.declares.setup) fact(stepPhrase("setup", f.record?.setup, now));
  if (f.memory && f.memory.freeMb !== null) {
    fact({ name: "memory", ok: f.memory.state !== "low", text: `${mb(f.memory.freeMb)} free of ${mb(f.memory.totalMb!)} now` });
  }

  const verdict = (o: { cause: string | null; fix: string | null; first?: WhyFact["name"]; answer?: string; ok?: boolean }): Why => {
    const lead = o.first ? facts.get(o.first) : undefined;
    const ordered = lead ? [lead, ...[...facts.values()].filter((x) => x !== lead)] : [...facts.values()];
    const is = st.running ? `${f.name} is ${st.state === "unknown" ? "running" : st.state}` : `${f.name} isn't running`;
    return {
      ok: o.ok ?? false,
      name: f.name,
      state: st.state,
      answer: o.answer ?? (o.cause ? `${is}: ${o.cause}.` : `${is}.`),
      cause: o.cause,
      fix: o.fix,
      facts: ordered,
      logTail: f.logTail,
    };
  };

  const startDep = (d: WhyFacts["deps"][number]) => (d.state === "stopped" || d.state === "exited" ? `devhq svc start ${d.name}` : `devhq svc why ${d.name}`);
  const stopHolder = (h: PortHolder) =>
    h.service ? `stop it there: cd ${h.service.workspace} && devhq svc stop ${h.service.service}` : `stop it if it isn't needed: kill ${h.pid}`;
  const envFix = `set ${missing.map((r) => r.name).join(", ")} in the checkout's .env (or the main repo's), then devhq svc ${st.running ? "restart" : "start"} ${f.name}`;

  // ── Healthy, or nothing devhq can call wrong.
  if (st.state === "healthy") {
    return verdict({ ok: true, cause: null, fix: null, answer: `${f.name} is healthy: ${st.check!.detail} on :${port}.` });
  }

  // ── Running.
  if (st.running) {
    if (st.state === "starting") {
      const into = st.startedAt ? formatDuration(now - st.startedAt) : "";
      return verdict({
        first: "health",
        cause: `it is still starting${into ? `, ${into} into its ${formatDuration(f.startPeriodMs ?? 0)} start period` : ""} (${st.check?.detail})`,
        fix: `devhq svc wait ${f.name}`,
      });
    }
    if (downDeps.length > 0) {
      return verdict({ first: "dependencies", cause: depCause(downDeps[0]), fix: startDep(downDeps[0]) });
    }
    if (others.length > 0 && own.length === 0) {
      return verdict({ first: "port", cause: `port ${port} is held by ${holderPhrase(others[0])}, so it couldn't bind it`, fix: `${stopHolder(others[0])}, then devhq svc restart ${f.name}` });
    }
    if (own.length > 0 && !own.some((h) => reachableOnV4(h.address)) && f.checksOwnPort) {
      return verdict({
        first: "port",
        cause: `it listens on [::1] only, and its check (and Caddy) reach 127.0.0.1`,
        fix: `bind it to 127.0.0.1 or 0.0.0.0 (a host of "localhost" can resolve to ::1 alone), then devhq svc restart ${f.name}`,
      });
    }
    if (f.port.ok && own.length === 0 && (f.checksOwnPort || st.state === "unknown")) {
      const where = `none of its processes listens on ${port}: it may bind another port, or not read PORT`;
      if (st.state === "unknown") {
        return verdict({
          ok: true,
          first: "port",
          cause: null,
          fix: `if it serves on ${port}, start it with {{port}} or $PORT; add a health: check to devhq.yaml so devhq can tell`,
          answer: `${f.name} is running, but ${where} (fine if it serves none). It declares no health check.`,
        });
      }
      return verdict({ first: "port", cause: where, fix: `start it with {{port}} or $PORT in devhq.yaml, then devhq svc restart ${f.name}` });
    }
    if (missing.length > 0) return verdict({ first: "env", cause: `${missing[0].name} ${missing[0].how} (${missing[0].in.join(", ")})`, fix: envFix });
    if (st.state === "unknown") {
      return verdict({
        ok: true,
        first: "health",
        cause: null,
        fix: `add a health: check to its devhq.yaml entry (http: /health, tcp: true, or command:)`,
        answer: `${f.name} is running${own.length > 0 ? ` and listens on ${port}` : ""}, but declares no health check, so devhq can't say it serves.`,
      });
    }
    return verdict({ first: "health", cause: `its health check fails: ${st.check?.detail}`, fix: `its log may say why: devhq svc logs ${f.name} --since 10m` });
  }

  // ── Not running.
  if (own.length > 0) {
    return verdict({
      first: "port",
      cause: `${holderPhrase(own[0])}, left over from its last run, still holds port ${port}`,
      fix: `kill ${[...new Set(own.map((h) => h.pid))].join(" ")}, then devhq svc start ${f.name}`,
    });
  }
  if (others.length > 0) {
    return verdict({ first: "port", cause: `port ${port} is held by ${holderPhrase(others[0])}`, fix: `${stopHolder(others[0])}, then devhq svc start ${f.name}` });
  }
  if (downDeps.length > 0) {
    return verdict({ first: "dependencies", cause: depCause(downDeps[0]), fix: startDep(downDeps[0]) });
  }
  if (missing.length > 0) return verdict({ first: "env", cause: `${missing[0].name} ${missing[0].how} (${missing[0].in.join(", ")})`, fix: envFix });
  if (f.record?.install && !f.record.install.ok) {
    return verdict({ first: "install", cause: `its install failed ${ago(f.record.install.at, now)}`, fix: `read ${f.setupLog}, fix it, then devhq svc start ${f.name}` });
  }
  if (st.exit?.signal === "SIGKILL") {
    const low = f.memory?.state === "low";
    return verdict({
      first: low ? "memory" : "process",
      cause: `it was killed by SIGKILL ${ago(st.exit.at, now)}${low ? ", and memory is low now: most likely the out-of-memory killer" : ", by hand or by the out-of-memory killer"}`,
      fix: low ? `free memory (devhq svc ps in your other workspaces), then devhq svc start ${f.name}` : `devhq svc start ${f.name}`,
    });
  }
  if (st.exit) {
    return verdict({
      first: "process",
      cause: `it ${exitPhrase(st.exit)} ${ago(st.exit.at, now)}`,
      fix: f.logTail.length > 0 ? `its log's last lines below say why; fix that, then devhq svc start ${f.name}` : `devhq svc start ${f.name}`,
    });
  }
  return verdict({
    first: "process",
    cause: f.hasLog ? "it was stopped" : "it hasn't been started in this workspace",
    fix: `devhq svc start ${f.name}`,
  });
}

/** Why `name` isn't running or healthy, in the workspace at `wsDir`. */
export async function whyService(wsDir: string, name: string): Promise<Why> {
  return diagnose(await whatFacts(wsDir, name));
}
