/**
 * What becomes of a service under a live run, as the ledger keeps it (design
 * §11, the Died card), and the one rule its observers write it by: the
 * watcher every 10 s, and the commands that act on services.
 *
 *   service.stopped    { service, dir, pid, port }   svc stop, before it kills: what follows is no death
 *   service.died       { service, dir, pid, port }   once a pid, when it ended with no stop recorded for it
 *   service.restarted  { service, dir, pid, port }   when one that died runs again
 *
 * Each names the folder's live run, its ticket, project and workspace. A
 * dead pid seen by anyone is a death, if the service lived under that run
 * (decideService): svc ps, start and stop record it before they drop its pid
 * file, since nothing can see it after. A pid file older than the run whose
 * process was gone before the run began (v1's, left in a checkout a session
 * is adopted in) is no death of the run's.
 */
import { homedir } from "os";
import { resolve } from "path";
import { getDb } from "./db";
import { appendEvent, latestEvent, type Actor, type EventRow } from "./ledger/events";
import { liveRuns, type Run } from "./ledger/runs";
import { ancestors, homeDir } from "./paths";
import { markerDir, type Liveness, type ServiceProcess } from "./process";
import { listProjects } from "./registry";
import { getWorkspaceByUid } from "./workspaces";

export type ServiceKind = "service.stopped" | "service.died" | "service.restarted";
const SERVICE_KINDS: readonly ServiceKind[] = ["service.stopped", "service.died", "service.restarted"];

/** One service, in the folder of a live run. */
export interface ServiceSeen {
  run: Run;
  /** The folder as the run's workspace row has it: the same string in every event about it. */
  dir: string;
  service: string;
  pid: number;
  port: number;
}

/** What the ledger says last about a service, and for which pid. */
export type ServicePast = { kind: ServiceKind; pid: number | null } | null;

/**
 * Whether its pid file says the run started it: written by a start (svc
 * start records when) once the run had begun. One with no start time was
 * written before devhq recorded it (v1's), so before the run.
 */
export const startedUnder = (proc: Pick<ServiceProcess, "started_at">, run: Pick<Run, "started_at">): boolean =>
  proc.started_at !== undefined && proc.started_at >= run.started_at;

/**
 * The event a sighting adds: a death not yet recorded for this pid (by a
 * death or a stop) of a service that lived under the run (`lived`: the run
 * started it, or devhq saw it running while the run was live), or a return
 * after a death. A process that can't be told from the service (no /proc,
 * or a pid file with nothing to tell it by) is neither.
 */
export function decideService(s: { liveness: Liveness; pid: number; lived: boolean }, past: ServicePast): ServiceKind | null {
  if (s.liveness === "unknown") return null;
  if (s.liveness === "dead") return !s.lived || (past && past.kind !== "service.restarted" && past.pid === s.pid) ? null : "service.died";
  return past?.kind === "service.died" ? "service.restarted" : null;
}

/** A home folder's `.devhq` is devhq's own data folder (or another home's), never a checkout's: no pid file there is a service's. */
const isHome = (dir: string): boolean => [homeDir(), homedir()].some((home) => resolve(home) === resolve(dir));

/**
 * The folder of each live run's workspace on this machine, once each: the
 * oldest run's when two share one. A run outside a workspace (one adopted
 * in a project's own checkout) has its services in the registered project
 * checkout its folder is in, and one in no checkout (his home folder, say)
 * has none: only a workspace or a checkout keeps service pid files.
 */
export function serviceFolders(): { run: Run; dir: string }[] {
  const seen = new Map<string, Run>();
  let checkouts: Set<string> | null = null;
  const checkoutHolding = (folder: string): string | null => {
    checkouts ??= new Set(Object.values(listProjects({ includeArchived: true })).map((p) => resolve(p.repo)));
    return ancestors(folder).find((dir) => checkouts!.has(dir)) ?? null;
  };
  for (const run of liveRuns()) {
    if (run.machine !== null) continue;
    const ws = run.workspace_uid ? getWorkspaceByUid(run.workspace_uid) : null;
    if (ws?.machine) continue;
    const dir = ws ? ws.dir : checkoutHolding(run.folder);
    if (dir !== null && !isHome(dir) && !seen.has(dir)) seen.set(dir, run);
  }
  return [...seen].map(([dir, run]) => ({ run, dir }));
}

/** The live run whose services are in `wsDir`, and the folder as it names it; null for a folder with none. */
export function serviceFolderOf(wsDir: string): { run: Run; dir: string } | null {
  const real = markerDir(wsDir);
  return serviceFolders().find((f) => f.dir === wsDir || markerDir(f.dir) === real) ?? null;
}

function pastOf(s: ServiceSeen): ServicePast {
  const e = latestEvent({ ticket_id: s.run.ticket_id, kinds: SERVICE_KINDS, data: { dir: s.dir, service: s.service } });
  return e ? { kind: e.kind as ServiceKind, pid: (JSON.parse(e.data).pid as number | undefined) ?? null } : null;
}

function append(kind: ServiceKind, s: ServiceSeen, actor: Actor, at: number): EventRow {
  return appendEvent({
    kind,
    actor,
    project: s.run.project,
    ticket_id: s.run.ticket_id,
    workspace_uid: s.run.workspace_uid,
    run_id: s.run.id,
    at,
    data: { service: s.service, dir: s.dir, pid: s.pid, port: s.port },
  });
}

/** Write what a sighting adds, once, rereading the ledger in the same transaction. */
export function recordServiceSighting(s: ServiceSeen & { liveness: Liveness; lived: boolean }, actor: Actor, at = Date.now()): EventRow | null {
  return getDb()
    .transaction(() => {
      const kind = decideService(s, pastOf(s));
      return kind ? append(kind, s, actor, at) : null;
    })
    .immediate();
}

/** svc stop's record, written before it kills, so the death that follows is the stop's. */
export function recordServiceStop(s: ServiceSeen, actor: Actor, at = Date.now()): EventRow {
  return append("service.stopped", s, actor, at);
}
