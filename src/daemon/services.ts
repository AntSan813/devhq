/**
 * Services under live runs (design §11, the Died card): every 10 s the
 * watcher reads the pid files of each workspace with a live run on this
 * machine and writes, by core/service-events.ts's rule,
 *
 *   service.died       { service, dir, pid, port }   once, when one ended with no stop recorded
 *   service.restarted  { service, dir, pid, port }   when it is running again
 *
 * with actor `daemon`, naming the run, ticket, project and workspace.
 *
 * Ended means its pid file names a process that is dead, or no longer the
 * service (core/process.ts serviceLiveness), or that its pid file is gone
 * since the last look. Either is a death unless `svc stop` recorded a stop
 * for that pid first, which it does before it kills, and only of a service
 * that lived under the run: the run started it (its pid file's start time),
 * or a look of this watcher's saw it running while the run was live. A pid
 * file from before the run whose process was already gone is none. Only
 * pid files are read, so a service's exit code isn't known: the watcher
 * isn't its parent.
 * What it compares with is the ledger, so nothing is written twice, by it
 * or by the commands that record what they see.
 */
import type { EventRow } from "../core/ledger/events";
import { readAllServiceProcesses, serviceLiveness, serviceMarker, type Liveness } from "../core/process";
import { recordServiceSighting, serviceFolders, startedUnder, type ServiceSeen } from "../core/service-events";
import { realClock, type Clock } from "./supervisor";

export const SERVICE_CHECK_MS = 10_000;

/** One service's pid file, read now. */
export interface ServiceSighting extends ServiceSeen {
  liveness: Liveness;
  /** It lived under the run: the run started it, or this look or one before it saw it running under the run. */
  lived: boolean;
}

/** The folders watched now, and every pid file in them, each knowing whether `previous` saw that pid live under its run. */
function look(previous: readonly ServiceSighting[]): { folders: Set<string>; seen: ServiceSighting[] } {
  const folders = serviceFolders();
  const seen = folders.flatMap(({ run, dir }) =>
    Object.entries(readAllServiceProcesses(dir)).map(([service, p]): ServiceSighting => {
      const liveness = serviceLiveness(p, serviceMarker(dir, service));
      const livedBefore = previous.some((q) => q.lived && q.run.id === run.id && q.dir === dir && q.service === service && q.pid === p.pid);
      return { run, dir, service, pid: p.pid, port: p.port, liveness, lived: liveness === "running" || livedBefore || startedUnder(p, run) };
    }),
  );
  return { folders: new Set(folders.map((f) => f.dir)), seen };
}

const key = (s: Pick<ServiceSighting, "dir" | "service">) => `${s.dir}\0${s.service}`;

/**
 * One look at every service under a live run, and what it wrote. Given the
 * look before it (`previous`), a pid file gone since, from a folder still
 * watched, is the death of the pid it named, unless a stop or a death is
 * recorded for it. `watch --once` has no look before it.
 */
export function checkServices(o: { previous?: readonly ServiceSighting[]; now?: number } = {}): {
  wrote: EventRow[];
  seen: ServiceSighting[];
} {
  const { folders, seen } = look(o.previous ?? []);
  const at = o.now ?? Date.now();
  const here = new Set(seen.map(key));
  const vanished = (o.previous ?? [])
    .filter((p) => p.liveness !== "dead" && !here.has(key(p)) && folders.has(p.dir))
    .map((p): ServiceSighting => ({ ...p, liveness: "dead" }));
  const wrote = [...seen, ...vanished].flatMap((s) => recordServiceSighting(s, "daemon", at) ?? []);
  return { wrote, seen };
}

/** Check every SERVICE_CHECK_MS until `signal` aborts, each look knowing the one before. */
export async function watchServices(o: {
  signal: AbortSignal;
  clock?: Clock;
  everyMs?: number;
  onWrite?(event: EventRow): void;
  onNote?(line: string): void;
}): Promise<void> {
  const clock = o.clock ?? realClock;
  let previous: ServiceSighting[] = [];
  while (!o.signal.aborted) {
    try {
      const checked = checkServices({ previous, now: clock.now() });
      previous = checked.seen;
      for (const e of checked.wrote) o.onWrite?.(e);
    } catch (err) {
      o.onNote?.(`A check of the services under live runs failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    await clock.sleep(o.everyMs ?? SERVICE_CHECK_MS, o.signal);
  }
}
