/**
 * Fleet's edge and its verb (design §7 `fleet`, ui-spec 2.3): everything
 * the harbour shows, read once per ask, handed to the pure model
 * (fleet.ts). It reads Facts as a page does (no Tidy), the memory gate on
 * each machine (home's from /proc, unknown elsewhere), the services running
 * in home's workspaces (their pid files, as `workspace list` reads them),
 * whether each harness can run on home, and the ready queue. It writes
 * nothing but what readFacts records.
 */
import { HARNESS, type Harness } from "./agents/harness";
import { livePreviews, urlFor, workspaceRoutes } from "./caddy";
import { loadProjectConfig } from "./config";
import { readFacts, type Facts, type WorkspaceFact } from "./facts";
import { fleetMachines, fleetOf, type Fleet, type HarnessAvailability, type ReadyTicket, type RunningService } from "./fleet";
import { HARNESSES, type HarnessId } from "./harness-id";
import { readyTickets } from "./ledger/ready";
import { logWarn, toErrorPayload } from "./logger";
import { memoryGate, type MemoryGate } from "./memory-gate";
import { deck as deckOf, type Deck } from "./needs";
import { readServiceProcess, serviceRunning } from "./process";
import { listProjects } from "./registry";
import { sessionsOf, type Session } from "./sessions";
import { loadUserConfig } from "./user-config";
import type { Args, VerbContext, VerbResult } from "./verbs";
import { getWorkspaceByUid } from "./workspaces";
import { workspaceServices } from "./workspace-services";
import type { Machine } from "./agents/terminal";

/**
 * Whether each harness can run on `machine`, asked of them all at once. One
 * whose check couldn't run (it threw, timed out, or Herdr didn't answer) is
 * unchecked: no answer, so Launch never refuses it for one.
 */
export function readAvailability(machine: Machine = null, harness: Readonly<Record<HarnessId, Harness>> = HARNESS): Promise<HarnessAvailability[]> {
  return Promise.all(
    HARNESSES.map(async (id) => {
      const answer = await harness[id].available(machine).catch(() => null);
      return { harness: id, answer: answer?.unchecked ? null : answer };
    }),
  );
}

/** A service a workspace on home declares, running or not: what the Ticket page offers to start, stop and open. */
export interface ServiceState extends RunningService {
  /** Its pid file names a process not known dead. */
  running: boolean;
  /** devhq.yaml marks it addressable: a page a browser opens. */
  addressable: boolean;
}

/**
 * Every service home's live workspaces declare in their devhq.yaml (and an
 * added repo's), in its order, each running when its pid file names a
 * process not known dead, with the URL Caddy serves an addressable one at,
 * its port (the one it runs on, else its allocation) and its phone preview
 * while that is up. A workspace whose config can't be read shows none, and
 * says why in the log.
 */
export function serviceStates(workspaces: readonly WorkspaceFact[]): ServiceState[] {
  // An archived project keeps its workspaces, and what runs in them.
  const projects = listProjects({ includeArchived: true });
  return workspaces
    .filter((w) => w.machine === null && w.present !== false)
    .flatMap((w): ServiceState[] => {
      try {
        const ws = getWorkspaceByUid(w.uid);
        const repo = projects[w.project]?.repo;
        const config = repo ? loadProjectConfig(repo) : null;
        if (!ws || !config) return [];
        const routes = workspaceRoutes(ws, config.services);
        const declared = Object.entries(workspaceServices(ws, config.services)).map(([name, svc]) => {
          const proc = readServiceProcess(ws.dir, name);
          return { name, proc, addressable: svc.addressable === true, running: serviceRunning(proc, ws.dir, name) };
        });
        // Asked only of a workspace with something running: a preview is up while its service is.
        const previews = declared.some((s) => s.running) ? livePreviews(ws, routes) : [];
        return declared.map(({ name, proc, addressable, running }) => {
          const route = routes.find((r) => r.serviceName === name);
          return {
            workspace: w.uid,
            name,
            url: route ? urlFor(route) : null,
            port: route?.port ?? (running ? proc?.port : undefined) ?? ws.ports?.[name] ?? null,
            preview: running ? (previews.find((p) => p.service === name)?.url ?? null) : null,
            running,
            addressable,
          };
        });
      } catch (err) {
        logWarn("core", "fleet_services_unread", { workspace: w.dir, ...toErrorPayload(err) });
        return [];
      }
    });
}

/** The services running in home's live workspaces (serviceStates), as Fleet lists them. */
export function runningServices(workspaces: readonly WorkspaceFact[]): RunningService[] {
  return serviceStates(workspaces).flatMap(({ running, addressable: _addressable, ...s }) => (running ? [s] : []));
}

/** The ready queue, as Launch lists it: oldest first. */
const readyOf = (): ReadyTicket[] => readyTickets().map((t) => ({ slug: t.slug, title: t.title, project: t.project }));

export type FleetContext = Pick<VerbContext, "backends" | "transcripts" | "fuel" | "availability" | "now">;

export interface FleetRead {
  facts: Facts;
  sessions: Session[];
  /** The Deck from the same facts: the boats, and a page frame's count. */
  deck: Deck;
  fleet: Fleet;
}

/**
 * Read the harbour now: from `facts` when the caller read them for other
 * pages a moment ago (the live hub), else afresh. `memory` stands in for
 * the memory gate (default: memoryGate, with config.yaml's threshold).
 */
export async function readFleet(ctx: FleetContext, o: { memory?: (machine: Machine) => MemoryGate; facts?: Promise<Facts> } = {}): Promise<FleetRead> {
  const [facts, availability] = await Promise.all([
    o.facts ?? readFacts({ terminals: ctx.backends, transcripts: ctx.transcripts, fuel: ctx.fuel, now: ctx.now() }),
    (ctx.availability ?? (() => readAvailability()))(),
  ]);
  const sessions = sessionsOf(facts);
  const deck = deckOf(facts, sessions);
  const cfg = loadUserConfig();
  const gate = o.memory ?? ((machine: Machine) => memoryGate(machine, { thresholdMb: cfg.min_free_memory_mb }));
  // Room for more is home's alone: devhq starts agents nowhere else.
  const memory = new Map(fleetMachines(facts, deck).flatMap((m) => (m.home ? [[m.name, gate(m.machine)] as const] : [])));
  const fleet = fleetOf({
    facts,
    deck,
    memory,
    services: runningServices(facts.workspaces),
    availability,
    ready: readyOf(),
  });
  return { facts, sessions, deck, fleet };
}

/** `devhq fleet`, `GET /api/fleet`: the harbour. */
export async function fleetVerb(_args: Args, ctx: VerbContext): Promise<VerbResult> {
  return { ...(await readFleet(ctx)).fleet };
}
