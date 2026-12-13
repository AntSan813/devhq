import { existsSync } from "fs";
import { join, resolve } from "path";
import {
  interpolate,
  readConfig,
  resolveServiceEnv,
  topoSort,
  type DevhqConfig,
  type ServiceConfig,
} from "./config";
import { caddyfilePreviews, routesForWorkspace } from "./caddy";
import { waitForLock } from "./file-lock";
import { healthOf, portOf, probe, type HealthTarget, type Probe, type ServiceState } from "./health";
import { mergeServiceEnv } from "./workspace";
import { pathsOf, primaryCheckout, type WorkspaceLocation } from "./layout";
import { previewEnv } from "./previews";
import { locateWorkspace, type Workspace } from "./workspaces";
import { workspaceServices, type WorkspaceService } from "./workspace-services";
import { loadVars, portEnvName, type Vars } from "./vars";
import {
  serviceFileStem,
  spawnService,
  stopServiceProcess,
  isRunning,
  markedProcesses,
  serviceLiveness,
  serviceRunning,
  readServiceProcess,
  readAllServiceProcesses,
  writeServiceProcess,
  removeServiceProcess,
  serviceLogPath,
  serviceMarker,
  runCommand,
  clearExitRecord,
  readExitRecord,
  type ExitRecord,
  type ServiceProcess,
} from "./process";
import type { Actor } from "./ledger/events";
import { recordServiceSighting, recordServiceStop, serviceFolderOf, startedUnder } from "./service-events";
import { logTail, plainLine, readLog, type LogRead } from "./service-logs";
import { mb, memoryGate, memoryRefusal, type MemoryGate } from "./memory-gate";
import {
  installHash,
  installInputs,
  installStale,
  readSetupRecords,
  recordStep,
  runStep,
  setupLogPath,
  setupPending,
  type SetupRecord,
} from "./service-setup";
import { formatSeconds, parseSince } from "./when";
import { withWorkspaceLock } from "./workspace-lock";
import { step, success, info, warn, dim, green, red, yellow, bold, table, nextSteps, timeSince, icons, DevhqError } from "../ui";

// ── Types ────────────────────────────────────────────────────────────────────

/** A service now: whether it runs, and whether it serves. */
export interface ServiceStatus {
  name: string;
  /** healthy, starting, unhealthy or unknown while it runs; stopped, or exited when it ended by itself. */
  state: ServiceState;
  /** Its process is up, or can't be told from it (serviceRunning): what to act on, never a claim that it serves. */
  running: boolean;
  pid: number | null;
  port: number;
  logFile: string;
  /** Whether devhq.yaml gives it a health check. */
  hasCheck: boolean;
  /** Its check's answer now, while it runs. */
  check: Probe | null;
  /** When devhq started it; null when not running, or started before devhq kept the time. */
  startedAt: number | null;
  /** How its last run ended by itself, while it isn't running. */
  exit: ExitRecord | null;
}

export interface StartResult {
  started: { name: string; port: number; pid: number }[];
  alreadyRunning: { name: string; port: number; pid: number }[];
  /** Each that didn't start, why, and its log's last lines when it ran at all. */
  failed: { name: string; reason: string; logTail?: string[] }[];
  /** With `wait`: whether each started or running service became healthy. */
  waited: WaitResult[];
  /** Each install and setup that ran, or was due and couldn't. */
  steps: SetupStep[];
  /** Running services whose install ran under them: they have the old dependencies until restarted. */
  restartNeeded: string[];
  /** The memory gate's last answer, when there was something to start: it is read before the batch and again before each start. */
  memory: MemoryGate | null;
}

/** An install or setup that ran, or was due and couldn't (`reason`). */
export interface SetupStep {
  name: string;
  step: keyof SetupRecord;
  ok: boolean;
  /** Its exit code; null when it didn't run or was killed. */
  code: number | null;
  /** Why it didn't run. */
  reason?: string;
  /** Its output's last lines, when it failed. */
  logTail?: string[];
}

/** What `svc setup` did. */
export interface SetupResult {
  steps: SetupStep[];
  /** Services with nothing it could do, and why: none declared, or not running for setup. */
  skipped: { name: string; reason: string }[];
  restartNeeded: string[];
}

export interface StopResult {
  stopped: string[];
  failed: { name: string; reason: string }[];
}

/** Whether a service became healthy while devhq waited. */
export interface WaitResult {
  name: string;
  /** Healthy; or running with no check to wait on, which `note` says. */
  ok: boolean;
  state: ServiceState;
  /** Its check's last answer, or how it ended. */
  detail: string;
  waitedMs: number;
  /** Said when ok isn't healthy: it declares no check, so devhq can't wait on it. */
  note?: string;
  /** Its log's last lines, when it isn't healthy. */
  logTail?: string[];
}

/** How long `--wait` and `svc wait` wait unless told: dev servers that compile on start can take a minute. */
export const DEFAULT_WAIT_MS = 120_000;

// ── Saying what happens ─────────────────────────────────────────────────────

/** Where a service command's progress goes: the terminal, stderr under --json, or nowhere (an agent tool). */
export interface Narrator {
  info(msg: string): void;
  warn(msg: string): void;
  step(msg: string): { done(result?: string): void; fail(reason?: string): void };
}

export const TERMINAL: Narrator = { info, warn, step };

/** Each line to stderr, finished steps only: stdout is --json's one line. */
export const STDERR: Narrator = {
  info: (msg) => console.error(`${icons.arrow} ${msg}`),
  warn: (msg) => console.error(`${icons.warn} ${yellow(msg)}`),
  step: (msg) => ({
    done: (result) => console.error(`${icons.check} ${msg}${result ? ` ${dim(result)}` : ""}`),
    fail: (reason) => console.error(`${icons.cross} ${msg}${reason ? ` ${red(reason)}` : ""}`),
  }),
};

export const SILENT: Narrator = { info() {}, warn() {}, step: () => ({ done() {}, fail() {} }) };

export const narratorFor = (json: boolean): Narrator => (json ? STDERR : TERMINAL);

// ── The workspace being acted on ────────────────────────────────────────────

export interface ServiceContext {
  wsDir: string;
  checkout: string;
  /** devhq's own files for the workspace (pathsOf): its pids, logs and setup record. */
  state: string;
  config: DevhqConfig;
  vars: Vars;
}

/**
 * The checkout, config and vars of the workspace at `wsDir`: its services
 * its own project's and its added repos' (workspace-services.ts), and the
 * phone previews Caddy serves them at, for their browser_env.
 */
export function serviceContext(wsDir: string): ServiceContext {
  const ws: WorkspaceLocation & Partial<Omit<Workspace, "projects">> = locateWorkspace(wsDir);
  const checkout = primaryCheckout(ws);
  const { config: own } = readConfig(checkout);
  const config = { ...own, services: workspaceServices(ws, own.services) };
  const vars = loadVars(wsDir, checkout, config.services);
  const previews = caddyfilePreviews(ws, routesForWorkspace(ws, config.services, vars.ports));
  return { wsDir, checkout, state: pathsOf(ws).state, config, vars: { ...vars, previews: new Map(previews.map((p) => [p.port, p.url])) } };
}

/**
 * What `wsDir`'s services run by, or null when its checkout declares none:
 * it has no devhq.yaml, or one with no services (a branch that took them
 * out, a project that never had any). Then there is nothing to stop and no
 * .env to write, so a cleanup or a convert goes on; a running service is
 * still found by its pid file (workspace-remove.ts refuseWorkInIt).
 */
export function declaredServices(wsDir: string): ServiceContext | null {
  try {
    return serviceContext(wsDir);
  } catch (err) {
    if (err instanceof DevhqError && (err.code === "CONFIG_NOT_FOUND" || err.code === "CONFIG_NO_SERVICES")) return null;
    throw err;
  }
}

/**
 * The workspace's ports with `name` on `port`: a running service is on the
 * port it started on, even if its allocation or .env has changed since, so
 * what is filled in for it ({{port}} and {{<name>.port}}) must be that one.
 */
const portsWith = (vars: Vars, name: string, port: number): Record<string, number> => ({ ...vars.ports, [name]: port });

/**
 * A service's devhq.yaml `env` block, resolved for `port` and `ports`, its
 * browser_env pointed at the phone previews (previews.ts previewEnv).
 */
const resolvedEnv = (name: string, svc: ServiceConfig, vars: Vars, port: number, ports: Record<string, number>): Record<string, string> =>
  previewEnv(resolveServiceEnv(svc.env ?? {}, port, ports, vars.dotEnvs[name]), svc.browser_env, vars.previews);

/**
 * What a service's commands and hooks get in their environment: its port
 * (by default its allocation; a running service's is the one it started
 * on) as PORT and as its port_env variable, then its devhq.yaml `env`
 * block, which may override either.
 */
function serviceEnv(name: string, svc: ServiceConfig, vars: Vars, port = vars.ports[name]): Record<string, string> {
  return {
    PORT: String(port),
    [portEnvName(svc)]: String(port),
    ...resolvedEnv(name, svc, vars, port, portsWith(vars, name, port)),
  };
}

/**
 * Run `act`, which is doing `what` (e.g. "svc stop"), holding `name`'s lock
 * in this workspace, waiting for whoever holds it (another devhq, or another
 * call in this one) to let go: a stop beside a start would miss what the
 * start was spawning, and two starts at once would both spawn it. Starts and
 * setups share the workspace's lock, side by side, and a stop takes none (a
 * cleanup stops services while it holds that one), so this lock is what
 * takes their turns. A holder that dies lets go with it.
 */
async function holdingServiceLock<T>(ctx: ServiceContext, name: string, what: string, say: Narrator, act: () => Promise<T>): Promise<T> {
  const lock = await waitForLock(join(ctx.state, "locks", `${serviceFileStem(name)}.lock`), {
    what: `${what} ${name}`,
    onWait: (by) => say.info(`${bold(name)} is busy${by ? ` with \`${by.what ?? "devhq"}\` (pid ${by.pid})` : ""}: waiting for it to finish`),
  });
  try {
    return await act();
  } finally {
    lock.release();
  }
}

// ── Env files ───────────────────────────────────────────────────────────────

export type EnvOverlay =
  | { service: string; dir: string; values: Record<string, string> }
  | { service: string; skipped: "workspace-root" };

/**
 * Each service's devhq.yaml `env` block, resolved, with the folder whose
 * .env it goes into. A service whose path is the checkout root is skipped:
 * that .env is the user's secrets store (the source for `{{$VAR}}`), and
 * editing it would be both surprising and self-referential.
 */
export function envOverlays(checkout: string, config: DevhqConfig, vars: Vars): EnvOverlay[] {
  return Object.entries(config.services as Record<string, WorkspaceService>)
    .filter(([, svc]) => svc.env && Object.keys(svc.env).length > 0)
    .map(([name, svc]): EnvOverlay => {
      const dir = resolve(checkout, svc.path);
      // An added repo's service's root is its own checkout's (workspace-services.ts).
      if (dir === resolve(svc.checkout ?? checkout)) return { service: name, skipped: "workspace-root" };
      return {
        service: name,
        dir,
        values: resolvedEnv(name, svc, vars, vars.ports[name], vars.ports),
      };
    });
}

/** The warning for an overlay envOverlays skipped. */
export function skippedOverlayWarning(service: string): string {
  return (
    `Skipping env overlay for ${bold(service)}: service path resolves to ` +
    `the workspace root, which holds secrets used for {{$VAR}} ` +
    `interpolation. Move the service into a subdirectory if you want ` +
    `devhq to manage its .env.`
  );
}

/** Overlay each service's devhq.yaml `env` block onto its existing `.env` file. */
function writeEnvFiles(ctx: ServiceContext, say: Narrator): void {
  for (const overlay of envOverlays(ctx.checkout, ctx.config, ctx.vars)) {
    if ("skipped" in overlay) say.warn(skippedOverlayWarning(overlay.service));
    else mergeServiceEnv(overlay.dir, overlay.values);
  }
}

// ── What the ledger keeps of a service under a live run ─────────────────────
//
// A dead pid seen by anyone is a death (core/service-events.ts), of a
// service the run started: whatever drops a dead service's pid file records
// its death first, since the watcher can't see it after. One older than the
// run is left to the watcher, which knows whether it saw it running under
// the run. And svc stop records its stop before it kills, so the death that
// follows isn't counted as one. Outside a live run's folder nothing is
// recorded.

function recordDeath(wsDir: string, service: string, proc: ServiceProcess, actor: Actor = "you"): void {
  const folder = serviceFolderOf(wsDir);
  if (folder) recordServiceSighting({ ...folder, service, pid: proc.pid, port: proc.port, liveness: "dead", lived: startedUnder(proc, folder.run) }, actor);
}

/**
 * Before anything can end it, since the watcher may look between its death
 * and its pid file going. A stop isn't held up by the ledger: if the record
 * can't be written, it says so and stops the service anyway.
 */
function recordStop(wsDir: string, service: string, proc: ServiceProcess, say: Narrator): void {
  try {
    const folder = serviceFolderOf(wsDir);
    if (folder) recordServiceStop({ ...folder, service, pid: proc.pid, port: proc.port }, "you");
  } catch (err) {
    say.warn(`Couldn't record the stop of ${service} (${err instanceof Error ? err.message : String(err)}): the watcher may count it as a death.`);
  }
}

/** Drop the pid files of `wsDir`'s dead services (or ones whose pid another process has since), each death recorded first, as seen by `actor`. */
function dropDeadServices(wsDir: string, actor: Actor = "you"): void {
  for (const [service, proc] of Object.entries(readAllServiceProcesses(wsDir))) {
    if (serviceLiveness(proc, serviceMarker(wsDir, service)) !== "dead") continue;
    recordDeath(wsDir, service, proc, actor);
    removeServiceProcess(wsDir, service);
  }
}

// ── Lifecycle hooks ─────────────────────────────────────────────────────────

function runHook(
  hookName: string,
  command: string,
  cwd: string,
  env: Record<string, string>,
  serviceName: string,
  say: Narrator,
): boolean {
  const s = say.step(`${hookName} ${dim(`(${serviceName})`)}`);
  const result = runCommand(command, cwd, env);
  if (result.ok) {
    s.done();
    return true;
  } else {
    s.fail(result.output.slice(0, 200) || "failed");
    return false;
  }
}

// ── Start ────────────────────────────────────────────────────────────────────

export interface StartOptions {
  /** Wait until every service asked for is healthy (`--wait`). */
  wait?: boolean;
  /** How long a wait for health may take, for dependencies and with `wait` (default DEFAULT_WAIT_MS). */
  timeoutMs?: number;
  /** Start even when the memory gate says free memory is low. */
  forceLowMemory?: boolean;
  /** How the gate reads free memory: memoryGate on this machine, unless a test gives its own. */
  readMemoryGate?: () => MemoryGate;
  say?: Narrator;
}

/**
 * Start services holding the workspace's lock shared (core/workspace-lock.ts),
 * so none starts in a folder a convert is moving or a cleanup is removing,
 * and inside it each service's own (holdingServiceLock). `wait`'s wait for
 * health comes once the workspace's lock is let go: it starts nothing, and
 * may take minutes.
 */
export async function startServices(wsDir: string, serviceNames?: string[], o: StartOptions = {}): Promise<StartResult> {
  const started = await withWorkspaceLock(wsDir, "svc start", () => startServicesLocked(wsDir, serviceNames, o), { mode: "shared" });
  return o.wait ? waitForStarted(started, o) : started.result;
}

/** The start itself, under the workspace's lock: what it did, and the workspace as it was then, for `wait`'s wait after. */
async function startServicesLocked(wsDir: string, serviceNames: string[] | undefined, o: StartOptions): Promise<Started> {
  const say = o.say ?? TERMINAL;
  const ctx = serviceContext(wsDir);
  const { checkout, config, vars } = ctx;

  dropDeadServices(wsDir);

  // Generate env files for all services
  writeEnvFiles(ctx, say);

  // Determine which services to start in dependency order
  const sorted = topoSort(config.services);
  const toStart = serviceNames
    ? sorted.filter((name) => serviceNames.includes(name))
    : sorted;

  for (const name of serviceNames ?? []) knownService(ctx, name);

  // The gate looks only when something would start: a setup pass on running services adds nothing.
  const readGate = o.readMemoryGate ?? (() => memoryGate(null));
  let warned = false;
  const forcedPast = (gate: MemoryGate) => {
    if (!warned) say.warn(`Starting with ${mb(gate.freeMb!)} free, below the ${mb(gate.thresholdMb)} devhq keeps (--force-low-memory).`);
    warned = true;
  };
  const toSpawn = toStart.filter((name) => !serviceRunning(readServiceProcess(wsDir, name), wsDir, name));
  const memory = toSpawn.length > 0 ? readGate() : null;
  if (memory?.state === "low") {
    if (!o.forceLowMemory) throw memoryRefusal(memory, toSpawn.join(", "));
    forcedPast(memory);
  }

  const result: StartResult = { started: [], alreadyRunning: [], failed: [], waited: [], steps: [], restartNeeded: [], memory };
  const took = (step: SetupStep | null): SetupStep | null => {
    if (step) result.steps.push(step);
    return step;
  };
  const timeoutMs = o.timeoutMs ?? DEFAULT_WAIT_MS;

  // One start or stop of a service at a time (holdingServiceLock): its look
  // at whether the service runs, its install, its spawn and its setup are one step.
  const startOne = async (name: string): Promise<void> => {
    const svc = config.services[name];
    const port = vars.ports[name];
    const fill = (template: string) => interpolate(template, port, vars.ports, vars.dotEnvs[name]);

    // Skip if already running: its pid file's process, still the service (a pid reused since isn't)
    const existing = readServiceProcess(wsDir, name);
    if (existing && serviceLiveness(existing, serviceMarker(wsDir, name)) !== "dead") {
      say.info(`${bold(name)} already running ${dim(`(pid ${existing.pid}, :${existing.port})`)}`);
      result.alreadyRunning.push({ name, port: existing.port, pid: existing.pid });
      // The setup pass: what changed under a running service, and a setup it has never had.
      const installed = took(installIfStale(ctx, name, say));
      if (installed?.ok) {
        result.restartNeeded.push(name);
        say.info(`${bold(name)} runs on what it had before this install: devhq svc restart ${name}`);
      } else if (installed) {
        // Setup runs on what install provides: after a failed one it waits, pending, for one that succeeds.
        const waits = setupDue(ctx, name) ? ", and its setup waits for an install that succeeds" : "";
        result.failed.push({ name, reason: `install failed (${stepExit(installed)}); it still runs on what it had${waits}`, logTail: installed.logTail });
        return;
      }
      const setup = took(await setupIfDue(ctx, name, timeoutMs, say));
      if (setup && !setup.ok) result.failed.push(setupFailure(setup));
      return;
    }

    // A dependency with a check is waited on, since what depends on it usually fails without it.
    const unready = await firstUnreadyDependency(ctx, name, timeoutMs);
    if (unready) {
      say.step(`Starting ${bold(name)}`).fail(unready);
      result.failed.push({ name, reason: unready });
      return;
    }

    // Free memory is read again before each start: what started before it, and the waits, may have used it.
    const gate = readGate();
    result.memory = gate;
    if (gate.state === "low" && !o.forceLowMemory) {
      const reason = `not started: ${gate.why} --force-low-memory starts it anyway.`;
      say.step(`Starting ${bold(name)}`).fail(reason);
      result.failed.push({ name, reason });
      return;
    }
    if (gate.state === "low") forcedPast(gate);

    const svcDir = resolve(checkout, svc.path);
    const hookEnv = serviceEnv(name, svc, vars);

    // pre_start may be what makes the service's folder: until it exists,
    // pre_start runs first, in the checkout, and install after it. Otherwise
    // install comes first, so a pre_start can use what it installs.
    const preStartFirst = svc.pre_start !== undefined && !existsSync(svcDir);
    if (preStartFirst && !runHook("pre_start", fill(svc.pre_start!), checkout, hookEnv, name, say)) {
      result.failed.push({ name, reason: "pre_start failed" });
      return;
    }
    if (!existsSync(svcDir)) {
      say.step(`Starting ${bold(name)}`).fail(`directory not found: ${svc.path}`);
      result.failed.push({ name, reason: `directory not found: ${svc.path}` });
      return;
    }

    // ── install, when its inputs changed ──
    const installed = took(installIfStale(ctx, name, say));
    if (installed && !installed.ok) {
      result.failed.push({ name, reason: `install failed (${stepExit(installed)})`, logTail: installed.logTail });
      return;
    }

    // ── pre_start ──
    if (svc.pre_start && !preStartFirst && !runHook("pre_start", fill(svc.pre_start), svcDir, hookEnv, name, say)) {
      result.failed.push({ name, reason: "pre_start failed" });
      return;
    }

    // ── start ──
    const s = say.step(`Starting ${bold(name)}`);
    const logFile = serviceLogPath(wsDir, name);

    try {
      const proc = await spawnService(fill(svc.start), svcDir, logFile, {
        ...hookEnv,
        ...serviceMarker(wsDir, name),
      });
      proc.port = port;
      writeServiceProcess(wsDir, name, proc);

      // Brief wait to catch immediate crashes
      await new Promise((r) => setTimeout(r, 500));

      if (isRunning(proc.pid)) {
        s.done(dim(`:${port}`) + `  pid ${proc.pid}`);
        result.started.push({ name, port, pid: proc.pid });

        // ── post_start ── (non-blocking, failure is reported but doesn't fail the service)
        if (svc.post_start) {
          runHook("post_start", fill(svc.post_start), svcDir, hookEnv, name, say);
        }

        // ── setup, on its first start here ──
        const setup = took(await setupIfDue(ctx, name, timeoutMs, say));
        if (setup && !setup.ok) result.failed.push(setupFailure(setup));
      } else {
        recordDeath(wsDir, name, proc);
        removeServiceProcess(wsDir, name);
        const exit = await exitRecordOf(logFile);
        const reason = `${exit ? exitPhrase(exit) : "exited"} at once`;
        s.fail(`${reason}: devhq svc why ${name}`);
        result.failed.push({ name, reason, logTail: logTail(logFile) });
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      s.fail(reason);
      result.failed.push({ name, reason });
    }
  };
  for (const name of toStart) await holdingServiceLock(ctx, name, "svc start", say, () => startOne(name));

  return { ctx, result };
}

interface Started {
  ctx: ServiceContext;
  result: StartResult;
}

/** `wait`: until each service a start started or found running is healthy, saying how each went. */
async function waitForStarted({ ctx, result }: Started, o: StartOptions): Promise<StartResult> {
  const say = o.say ?? TERMINAL;
  const timeoutMs = o.timeoutMs ?? DEFAULT_WAIT_MS;
  const up = [...result.started, ...result.alreadyRunning].map((r) => r.name);
  const waited = await Promise.all(up.map((name) => waitForHealth(ctx, name, timeoutMs)));
  for (const w of waited) {
    if (!w.ok) say.step(`Waiting for ${bold(w.name)}`).fail(`${w.state} after ${formatSeconds(w.waitedMs)}: ${w.detail}`);
    else if (w.note) say.info(`${bold(w.name)}: ${w.note}`);
    else say.step(`Waiting for ${bold(w.name)}`).done(`healthy in ${formatSeconds(w.waitedMs)}: ${w.detail}`);
  }
  return { ...result, waited };
}

/** The exit record of a run that just ended: its wrapper writes it a moment after the program goes. */
async function exitRecordOf(logFile: string): Promise<ExitRecord | null> {
  for (let i = 0; i < 25; i++) {
    const exit = readExitRecord(logFile);
    if (exit) return exit;
    await new Promise((r) => setTimeout(r, 20));
  }
  return null;
}

/**
 * Why `name` can't start yet: the first of its dependencies that declares a
 * check and doesn't become healthy within `waitMs`, or null when none.
 */
async function firstUnreadyDependency(ctx: ServiceContext, name: string, waitMs: number): Promise<string | null> {
  for (const dep of ctx.config.services[name].depends_on ?? []) {
    if (!ctx.config.services[dep].health) continue;
    const w = await waitForHealth(ctx, dep, waitMs);
    if (w.ok) continue;
    const which = w.state === "exited" ? w.detail : w.state === "stopped" ? "is stopped" : `is ${w.state} (${w.detail})`;
    const down = w.state === "stopped" || w.state === "exited";
    return `depends on ${dep}, which ${which}: devhq svc ${down ? "start" : "why"} ${dep}`;
  }
  return null;
}

// ── Install and setup ───────────────────────────────────────────────────────

/**
 * Run `name`'s install when the files it reads changed since the last one
 * that succeeded here (or always, with `force`): null when it declares none
 * or nothing changed.
 */
function installIfStale(ctx: ServiceContext, name: string, say: Narrator, force = false): SetupStep | null {
  const svc = ctx.config.services[name];
  if (!svc.install) return null;
  const svcDir = resolve(ctx.checkout, svc.path);
  const command = interpolate(svc.install.run, ctx.vars.ports[name], ctx.vars.ports, ctx.vars.dotEnvs[name]);
  const hash = installHash(svcDir, command, installInputs(svcDir, svc.install));
  if (!force && !installStale(readSetupRecords(ctx.state)[name], hash)) return null;
  return runRecorded(ctx, name, "install", command, say, { hash });
}

/**
 * Run `name`'s setup once it is up (healthy, if it declares a check): when
 * none has succeeded here yet, or always with `force`. Null when it declares
 * none or one has succeeded.
 */
async function setupIfDue(ctx: ServiceContext, name: string, timeoutMs: number, say: Narrator, force = false): Promise<SetupStep | null> {
  const svc = ctx.config.services[name];
  if (!svc.setup || (!force && !setupDue(ctx, name))) return null;
  const up = await waitForHealth(ctx, name, timeoutMs);
  if (!up.ok) {
    say.step(`setup ${dim(`(${name})`)}`).fail(`not run: ${name} is ${up.state}`);
    return { name, step: "setup", ok: false, code: null, reason: `${name} is ${up.state}${up.detail ? ` (${up.detail})` : ""}`, logTail: up.logTail };
  }
  // It runs, so on the port it started on.
  const port = readServiceProcess(ctx.wsDir, name)?.port ?? ctx.vars.ports[name];
  return runRecorded(ctx, name, "setup", interpolate(svc.setup, port, portsWith(ctx.vars, name, port), ctx.vars.dotEnvs[name]), say, { port });
}

/** Whether `name` declares a setup that hasn't succeeded here yet. */
const setupDue = (ctx: ServiceContext, name: string): boolean =>
  ctx.config.services[name].setup !== undefined && setupPending(readSetupRecords(ctx.state)[name]);

/** Run a step in the service's folder with its env (at `port`, by default its allocation), record how it went, and say so. */
function runRecorded(
  ctx: ServiceContext,
  name: string,
  step: keyof SetupRecord,
  command: string,
  say: Narrator,
  o: { hash?: string; port?: number } = {},
): SetupStep {
  const svc = ctx.config.services[name];
  const svcDir = resolve(ctx.checkout, svc.path);
  const s = say.step(`${step} ${dim(`(${name})`)}`);
  // Never in another folder in its stead: an install in the checkout would install into the wrong project.
  if (!existsSync(svcDir)) {
    const reason = `its folder ${svc.path} doesn't exist`;
    s.fail(`not run: ${reason}`);
    return { name, step, ok: false, code: null, reason };
  }
  const log = setupLogPath(serviceLogPath(ctx.wsDir, name));
  const at = Date.now();
  const { hash } = o;
  const code = runStep(step, command, svcDir, serviceEnv(name, svc, ctx.vars, o.port), log, at);
  const ok = code === 0;
  recordStep(ctx.state, name, step, { at, ok, code, ...(hash ? { hash } : {}) });
  if (ok) s.done();
  else s.fail(`${code === null ? "killed" : `exited ${code}`}: ${log}`);
  return { name, step, ok, code, ...(ok ? {} : { logTail: lastRunOf(logTail(log, 20)) }) };
}

/** Of a setup log's last lines, those of its last run: after its last heading. */
function lastRunOf(lines: string[]): string[] {
  const heading = lines.findLastIndex((l) => l.startsWith("── "));
  return heading === -1 ? lines : lines.slice(heading + 1);
}

const stepExit = (step: SetupStep): string => step.reason ?? (step.code === null ? "killed" : `exit ${step.code}`);

/** A setup that didn't succeed, as a start's failure: the service is running all the same. */
const setupFailure = (step: SetupStep) => ({
  name: step.name,
  reason: step.code === null && step.reason
    ? `setup not run: ${step.reason}`
    : `setup failed (${stepExit(step)}); it runs: fix it, then devhq svc setup ${step.name}`,
  logTail: step.logTail,
});

export interface SetupOptions {
  /** Run install whatever its hash says (`--reinstall`). */
  reinstall?: boolean;
  /** How long a setup waits for its service to be up (default DEFAULT_WAIT_MS). */
  timeoutMs?: number;
  say?: Narrator;
}

/**
 * The setup pass on demand (`svc setup`): for each service asked for (every
 * one that declares install or setup, by default), its install when its
 * inputs changed (always with `reinstall`), then, if it runs, its setup.
 * Both run in the workspace's folder, so the pass holds the workspace's lock
 * as a start does.
 */
export async function setupServices(wsDir: string, serviceNames?: string[], o: SetupOptions = {}): Promise<SetupResult> {
  return withWorkspaceLock(wsDir, "svc setup", () => setupServicesLocked(wsDir, serviceNames, o), { mode: "shared" });
}

async function setupServicesLocked(wsDir: string, serviceNames: string[] | undefined, o: SetupOptions): Promise<SetupResult> {
  const say = o.say ?? TERMINAL;
  const ctx = serviceContext(wsDir);
  for (const name of serviceNames ?? []) knownService(ctx, name);
  dropDeadServices(wsDir);
  const result: SetupResult = { steps: [], skipped: [], restartNeeded: [] };
  // Not beside a start or stop of the same service (holdingServiceLock): two installs at once would collide.
  const setupOne = async (name: string): Promise<void> => {
    const svc = ctx.config.services[name];
    if (!svc.install && !svc.setup) {
      if (serviceNames) result.skipped.push({ name, reason: "declares no install or setup" });
      return;
    }
    const running = serviceRunning(readServiceProcess(wsDir, name), wsDir, name);
    const installed = installIfStale(ctx, name, say, o.reinstall === true);
    if (installed) result.steps.push(installed);
    else if (svc.install) say.info(`${bold(name)}: install skipped, its inputs haven't changed (--reinstall runs it anyway)`);
    if (installed?.ok && running) result.restartNeeded.push(name);
    if (!svc.setup) return;
    if (installed && !installed.ok) {
      result.skipped.push({ name, reason: `setup not run: its install failed (${stepExit(installed)}); fix it, then devhq svc setup ${name}` });
      return;
    }
    if (!running) {
      result.skipped.push({ name, reason: `setup runs against a running service: devhq svc start ${name} runs it on its first start` });
      return;
    }
    result.steps.push((await setupIfDue(ctx, name, o.timeoutMs ?? DEFAULT_WAIT_MS, say, true))!);
  };
  const names = topoSort(ctx.config.services).filter((n) => (serviceNames ? serviceNames.includes(n) : true));
  for (const name of names) await holdingServiceLock(ctx, name, "svc setup", say, () => setupOne(name));
  for (const name of result.restartNeeded) say.info(`${bold(name)} runs on what it had before this install: devhq svc restart ${name}`);
  return result;
}

// ── Waiting ─────────────────────────────────────────────────────────────────

/**
 * Wait until `name` is healthy, it ends, or `timeoutMs` passes, probing its
 * check every interval. One that isn't running fails at once, as does one
 * that ends while waited on. One with no check is "ok" at once, with a note:
 * devhq has nothing to wait on. Each probe gets only what is left of the
 * wait, so none carries it past its deadline, and a pass that comes after
 * the deadline all the same is no success: the wait is over.
 */
export async function waitForHealth(ctx: ServiceContext, name: string, timeoutMs: number): Promise<WaitResult> {
  const started = Date.now();
  const deadline = started + timeoutMs;
  const interval = ctx.config.services[name].health?.interval_ms ?? 0;
  for (;;) {
    const st = await serviceStatus(ctx, name, { probeWithinMs: deadline - Date.now() });
    const now = Date.now();
    const base = { name, state: st.state, waitedMs: now - started };
    if (st.state === "healthy" && now <= deadline) return { ...base, ok: true, detail: st.check!.detail };
    if (st.state === "unknown") {
      return { ...base, ok: true, detail: "running", note: "it runs, but declares no health check, so devhq can't wait for it to serve: add health: to devhq.yaml" };
    }
    if (!st.running) {
      // The wrapper writes `.exit` a moment after the service process exits (just as in startServices).
      const exit = st.exit ?? (readServiceProcess(ctx.wsDir, name) ? await exitRecordOf(st.logFile) : null);
      return {
        ...base,
        state: exit ? "exited" : base.state,
        ok: false,
        detail: exit ? `${exitPhrase(exit)}` : "isn't running",
        logTail: logTail(st.logFile),
      };
    }
    if (now < deadline) {
      await new Promise((r) => setTimeout(r, Math.min(interval, deadline - now)));
      if (Date.now() < deadline) continue;
    }
    const late = st.state === "healthy" ? `, but only once the ${formatSeconds(timeoutMs)} wait was over` : "";
    return { ...base, waitedMs: Date.now() - started, ok: false, detail: `${st.check?.detail ?? ""}${late}`, logTail: logTail(st.logFile) };
  }
}

/** Wait for one service of the workspace at `wsDir` (`svc wait`). */
export async function waitForService(wsDir: string, name: string, timeoutMs = DEFAULT_WAIT_MS): Promise<WaitResult> {
  const ctx = serviceContext(wsDir);
  knownService(ctx, name);
  return waitForHealth(ctx, name, timeoutMs);
}

/** SERVICE_NOT_FOUND unless devhq.yaml declares `name`. */
export function knownService(ctx: ServiceContext, name: string): void {
  if (ctx.config.services[name]) return;
  throw new DevhqError(`Unknown service: ${name}.`, "SERVICE_NOT_FOUND", {
    why: `Services are defined in devhq.yaml under \`services\`. "${name}" isn't there: ${Object.keys(ctx.config.services).join(", ")} are.`,
    hint: "Run 'devhq svc ps' to see the configured services for this workspace.",
  });
}

// ── Logs ────────────────────────────────────────────────────────────────────

/** How many lines `svc logs` shows: a tail, or, of a since window, more, since one asked for a stretch of it. */
export const DEFAULT_LOG_LINES = 50;
export const DEFAULT_SINCE_LINES = 200;

/** The moment a `--since` (or a tool's `since`) names; USAGE for anything else. */
export function sinceOf(text: string, now: number): number {
  const at = parseSince(text, now);
  if (at === null) {
    throw new DevhqError(`--since takes a duration (10m, 2h), a time today (14:05) or a date and time (2026-11-25 14:05), not "${text}".`, "USAGE");
  }
  return at;
}

/** A service's log read back: its file, and its last lines (of those since `sinceMs`, when given). */
export function readServiceLog(wsDir: string, name: string, o: { sinceMs: number | null; lines?: number }): { logFile: string; read: LogRead } {
  knownService(serviceContext(wsDir), name);
  const logFile = serviceLogPath(wsDir, name);
  const lines = o.lines ?? (o.sinceMs === null ? DEFAULT_LOG_LINES : DEFAULT_SINCE_LINES);
  const read = readLog(logFile, { sinceMs: o.sinceMs, lines });
  if (!read) {
    throw new DevhqError(`No log yet for ${name}: it hasn't been started in this workspace.`, "NO_LOGS", {
      hint: `devhq svc start ${name}`,
    });
  }
  return { logFile, read };
}

/** What `svc logs --json` and the service_logs tool answer: the lines as plain text. */
export interface ServiceLogs {
  ok: true;
  name: string;
  logFile: string;
  /** The moment asked for, epoch ms; null for a tail. */
  since: number | null;
  lines: string[];
  truncated: boolean;
  omitted: number | null;
  sinceUnknown: boolean;
}

export function serviceLogs(wsDir: string, name: string, o: { since?: string; lines?: number } = {}, now = Date.now()): ServiceLogs {
  const since = o.since === undefined ? null : sinceOf(o.since, now);
  const { logFile, read } = readServiceLog(wsDir, name, { sinceMs: since, lines: o.lines });
  return {
    ok: true,
    name,
    logFile,
    since,
    lines: read.lines.map(plainLine),
    truncated: read.truncated,
    omitted: read.omitted,
    sinceUnknown: read.sinceUnknown,
  };
}

// ── Stop ─────────────────────────────────────────────────────────────────────

export async function stopServices(wsDir: string, serviceNames?: string[], o: { say?: Narrator } = {}): Promise<StopResult> {
  const say = o.say ?? TERMINAL;
  // All of them, of a checkout that declares none, is none; one named must be declared.
  const ctx = serviceNames && serviceNames.length > 0 ? serviceContext(wsDir) : declaredServices(wsDir);
  if (!ctx) return { stopped: [], failed: [] };
  const { checkout, config, vars } = ctx;
  for (const name of serviceNames ?? []) knownService(ctx, name);

  // Stop in reverse dependency order
  const sorted = topoSort(config.services).reverse();
  const toStop = serviceNames
    ? sorted.filter((name) => serviceNames.includes(name))
    : sorted;

  const result: StopResult = { stopped: [], failed: [] };

  // One start or stop of a service at a time (holdingServiceLock): a stop
  // while a start is under way waits for it, and stops what it started.
  const stopOne = async (name: string): Promise<void> => {
    const svc = config.services[name];
    const marker = serviceMarker(wsDir, name);
    const recorded = readServiceProcess(wsDir, name);
    // Its pid file's process, if still the service.
    const proc = recorded && serviceLiveness(recorded, marker) !== "dead" ? recorded : null;
    if (recorded && !proc) {
      // Dead, or its pid another process's now: it died before this stop.
      recordDeath(wsDir, name, recorded);
      removeServiceProcess(wsDir, name);
    }
    // Its program's end isn't all of it: what it started may live on (a
    // server that daemonizes leaves its own process, and that process its
    // log writer), and that is stopped as the service is, hooks and all.
    const leftover = proc ? [] : markedProcesses(marker);
    if (!proc && leftover.length === 0) return;

    // Its hooks act on it where it runs: the port it started on.
    const port = recorded?.port || vars.ports[name];
    const fill = (template: string) => interpolate(template, port, portsWith(vars, name, port), vars.dotEnvs[name]);
    const svcDir = resolve(checkout, svc.path);
    const hookEnv = serviceEnv(name, svc, vars, port);

    const s = say.step(`Stopping ${bold(name)}`);

    try {
      if (proc) recordStop(wsDir, name, proc, say);

      // ── pre_stop ──
      if (svc.pre_stop) {
        runHook("pre_stop", fill(svc.pre_stop), svcDir, hookEnv, name, say);
      }

      // ── custom stop command ──
      if (svc.stop) {
        const stopResult = runCommand(fill(svc.stop), svcDir, hookEnv);
        if (!stopResult.ok) {
          say.warn(`Custom stop command failed for ${name}, falling back to session kill`);
        }
        // Wait briefly for custom stop to take effect
        await new Promise((r) => setTimeout(r, 1000));
      }

      // ── Session group kill, then whatever of it is left ──
      await stopServiceProcess(proc, marker);

      removeServiceProcess(wsDir, name);
      clearExitRecord(serviceLogPath(wsDir, name));
      s.done(proc ? undefined : `what its program left running: pid ${leftover.join(", ")}`);
      result.stopped.push(name);

      // ── post_stop ──
      if (svc.post_stop) {
        runHook("post_stop", fill(svc.post_stop), svcDir, hookEnv, name, say);
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      s.fail(reason);
      result.failed.push({ name, reason });
    }
  };
  for (const name of toStop) await holdingServiceLock(ctx, name, "svc stop", say, () => stopOne(name));

  return result;
}

// ── Restart ──────────────────────────────────────────────────────────────────

/**
 * Stop, then start, under one hold of the workspace's lock, so a restart a
 * change would refuse is refused before anything stops.
 */
export async function restartServices(wsDir: string, serviceNames?: string[], o: StartOptions = {}): Promise<StartResult> {
  const started = await withWorkspaceLock(wsDir, "svc restart", async () => {
    await stopServices(wsDir, serviceNames, o);
    return startServicesLocked(wsDir, serviceNames, o);
  }, { mode: "shared" });
  return o.wait ? waitForStarted(started, o) : started.result;
}

// ── Health and status ───────────────────────────────────────────────────────

/**
 * A service's check with this workspace's values filled in, at `port` (a
 * running service's is the one it started on); null when it declares none.
 */
export function healthTarget(ctx: ServiceContext, name: string, port = ctx.vars.ports[name]): HealthTarget | null {
  const svc = ctx.config.services[name];
  const health = svc?.health;
  if (!health) return null;
  const fill = (template: string) => interpolate(template, port, portsWith(ctx.vars, name, port), ctx.vars.dotEnvs[name]);
  if ("http" in health) {
    const label = fill(health.http);
    return { kind: "http", url: label.startsWith("/") ? `http://127.0.0.1:${port}${label}` : label, label };
  }
  if ("tcp" in health) {
    const label = fill(health.tcp);
    return { kind: "tcp", port: portOf(label) ?? NaN, label };
  }
  return { kind: "command", command: fill(health.command), cwd: resolve(ctx.checkout, svc.path), env: serviceEnv(name, svc, ctx.vars, port) };
}

/** Probe a service's check once, at `port`, within its timeout or `withinMs` if less; null when it declares none. */
export async function checkHealth(ctx: ServiceContext, name: string, port?: number, withinMs = Infinity): Promise<Probe | null> {
  const target = healthTarget(ctx, name, port);
  return target ? probe(target, Math.max(0, Math.min(ctx.config.services[name].health!.timeout_ms, withinMs))) : null;
}

/** One service now, its check probed if it runs, within `probeWithinMs` if given. */
export async function serviceStatus(
  ctx: ServiceContext,
  name: string,
  o: { now?: number; probeWithinMs?: number } = {},
): Promise<ServiceStatus> {
  const now = o.now ?? Date.now();
  const svc = ctx.config.services[name];
  const proc = readServiceProcess(ctx.wsDir, name);
  const logFile = serviceLogPath(ctx.wsDir, name);
  const probed = serviceRunning(proc, ctx.wsDir, name) ? await checkHealth(ctx, name, proc.port, o.probeWithinMs) : null;
  // Looked at again once its check has answered: one that ended while the
  // check ran isn't running, whatever answered on its port.
  const running = serviceRunning(proc, ctx.wsDir, name);
  const check = running ? probed : null;
  const startedAt = running ? (proc.started_at ?? null) : null;
  const exit = running ? null : readExitRecord(logFile);
  const state: ServiceState = running
    ? healthOf({ probe: check, startedAt, startPeriodMs: svc.health?.start_period_ms ?? 0, now })
    : exit
      ? "exited"
      : "stopped";
  return {
    name,
    state,
    running,
    pid: running ? proc.pid : null,
    // A running service is on the port it started with, even if its
    // allocation or .env has changed since.
    port: running ? proc.port : ctx.vars.ports[name],
    logFile,
    hasCheck: svc.health !== undefined,
    check,
    startedAt,
    exit,
  };
}

/**
 * Every service of the workspace at `wsDir`, in devhq.yaml's order, their
 * checks probed at once. A death it finds is recorded as seen by `actor`:
 * you at the command line, an agent through its tools.
 */
export async function getStatus(wsDir: string, o: { actor?: Actor } = {}): Promise<ServiceStatus[]> {
  const ctx = serviceContext(wsDir);
  dropDeadServices(wsDir, o.actor);
  const now = Date.now();
  return Promise.all(Object.keys(ctx.config.services).map((name) => serviceStatus(ctx, name, { now })));
}

/** How a state reads in a status: its word, coloured, and its dot. */
const STATE_LOOK: Record<ServiceState, { dot: string; word: (s: string) => string }> = {
  healthy: { dot: green("●"), word: green },
  starting: { dot: yellow("◐"), word: yellow },
  unhealthy: { dot: red("●"), word: red },
  unknown: { dot: yellow("●"), word: yellow },
  exited: { dot: red("○"), word: red },
  stopped: { dot: dim("○"), word: dim },
};

/** What explains a state, in a few words: the check's answer, why unknown, how it exited. */
export function stateDetail(s: ServiceStatus, now = Date.now()): string {
  if (s.state === "stopped") return "";
  if (s.state === "exited" && s.exit) return `${exitPhrase(s.exit)}, ${timeSince(s.exit.at, now)}`;
  if (!s.hasCheck) return "no health check";
  return s.check?.detail ?? "";
}

/** "exited 1", "killed by SIGKILL". */
export function exitPhrase(exit: ExitRecord): string {
  return exit.signal ? `killed by ${exit.signal}` : `exited ${exit.code}`;
}

export function printStatus(statuses: ServiceStatus[], now = Date.now()): void {
  if (statuses.length === 0) {
    info("No services configured");
    return;
  }

  const rows = statuses.map((s) => [
    STATE_LOOK[s.state].dot,
    bold(s.name),
    STATE_LOOK[s.state].word(s.state),
    dim(":") + String(s.port),
    s.pid ? dim("pid ") + String(s.pid) : dim("—"),
    dim(stateDetail(s, now)),
  ]);

  table(rows, ["", "Service", "Health", "Port", "PID", ""]);

  const total = statuses.length;
  const count = (state: ServiceState) => statuses.filter((s) => s.state === state).length;
  const healthy = count("healthy");
  const others = (["starting", "unhealthy", "unknown", "exited"] as const)
    .filter((state) => count(state) > 0)
    .map((state) => `${count(state)} ${state}`);
  const summary = [`${healthy}/${total} healthy`, ...others].join(dim(" · "));
  console.log();

  if (healthy === total) success(summary);
  else info(summary);

  const hints: [string, string][] = [];
  const troubled = statuses.find((s) => s.state === "unhealthy" || s.state === "exited");
  if (troubled) hints.push([`devhq svc why ${troubled.name}`, "why it isn't healthy"]);
  if (statuses.some((s) => s.running)) {
    hints.push(["devhq svc logs <service> -f", "follow logs"]);
    hints.push(["devhq svc restart <service>", "restart a service"]);
  } else {
    hints.push(["devhq svc start", "start all services"]);
  }
  nextSteps(hints);
}
