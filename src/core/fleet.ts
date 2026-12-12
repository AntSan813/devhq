/**
 * Fleet, the harbour (ui-spec 2.3, S4 plan ruling 13): what is running
 * where, and is there room for more. Pure: Facts and the Deck worked out
 * from them, and what the edge measured (fleet-read.ts), in; the page's
 * model and the `fleet` verb's answer out.
 *
 * - Fuel: every harness that keeps a usage store, both windows (F9: one
 *   that keeps none is absent).
 * - Room for more: the spawn check's own answer for the one machine devhq
 *   starts agents on, home (launch.ts spawnCheck, refuseElsewhere), never a
 *   count of berths, since nothing knows a machine's capacity: the memory
 *   gate. A machine devhq can't start on has no row (F9).
 * - A pier per machine: whether it is home and in reach, a berth per live
 *   session (its boat is the Deck's), and on home its workspaces' running
 *   services. Every other machine can run agents, not workspaces: a start
 *   makes and wires its workspace on home (launch.ts refuseElsewhere).
 * - Launch: the ready queue, each harness with its fuel and whether it can
 *   start (an unavailable one is kept, with available()'s sentence, never
 *   hidden), and each machine with whether a start can go there.
 */
import type { Availability } from "./agents/harness";
import type { Machine } from "./agents/terminal";
import type { Facts, Reach, Unanswered } from "./facts";
import { gaugeOf, gaugesFor, type FuelGauge } from "./fuel";
import { DEFAULT_HARNESS, HARNESSES, type HarnessId } from "./harness-id";
import { DEFAULT_TRUST, type Trust } from "./ledger/runs";
import type { MemoryGate } from "./memory-gate";
import type { Boat, Deck } from "./needs";
import type { StateWord } from "./state-words";

// ── What the edge measured ──────────────────────────────────────────────────

/** A service running in a workspace on home, as its pid file and devhq.yaml say. */
export interface RunningService {
  /** Its workspace's uid. */
  workspace: string;
  name: string;
  /** Where Caddy serves it, for an addressable one; null otherwise. */
  url: string | null;
  port: number | null;
  /** Where his phone opens it (core/previews.ts), while its preview is up; null otherwise. */
  preview: string | null;
}

/** Whether a harness can run on home (Harness.available); null while devhq hasn't checked yet. */
export interface HarnessAvailability {
  harness: HarnessId;
  answer: Availability | null;
}

/** A ticket in the ready queue (ledger/ready.ts), as Launch lists it. */
export interface ReadyTicket {
  slug: string;
  title: string;
  project: string;
}

export interface FleetInputs {
  facts: Facts;
  deck: Deck;
  /** The memory gate's answer for each machine, by its name (fleetMachines). */
  memory: ReadonlyMap<string, MemoryGate>;
  services: readonly RunningService[];
  availability: readonly HarnessAvailability[];
  ready: readonly ReadyTicket[];
}

// ── The harbour ─────────────────────────────────────────────────────────────

export interface FleetMachine {
  /** Its name, home's too. */
  name: string;
  /** As a verb's --on takes it: null is home. */
  machine: Machine;
  home: boolean;
  reach: Reach;
  /** Why it is out of reach, as Herdr or the backend said; null in reach. */
  why: string | null;
}

export interface Berth {
  /** The session as the Deck draws it: its state word, letter and move. */
  boat: Boat;
  /** devhq didn't start it, and no run holds it. */
  byHand: boolean;
  /** It is on no ticket: Peek's Track it fold puts it on one (P9). */
  track: boolean;
}

export interface ServiceGroup {
  workspace: { uid: string; branch: string; project: string; ticket: string | null };
  services: { name: string; url: string | null; port: number | null }[];
}

export interface Pier {
  machine: FleetMachine;
  berths: Berth[];
  /** Its workspaces' running services; null on a machine devhq makes no workspaces on. */
  services: ServiceGroup[] | null;
}

export interface MachineRoom {
  machine: FleetMachine;
  memory: MemoryGate;
}

export interface Room {
  /** The machine devhq starts agents on, home, with what its memory gate says; none until the gate has answered. */
  machines: MachineRoom[];
}

export interface HarnessChoice {
  harness: HarnessId;
  /** Its fuel; null for a harness that keeps no store (F9). */
  gauge: FuelGauge | null;
  /** Whether it can run on home; null while unchecked. */
  available: Availability | null;
  /** Why a start with it would be refused now, the harness not running here; null when it may be chosen. */
  refused: string | null;
}

export interface MachineChoice {
  machine: FleetMachine;
  /** Why a start can't go there; null when it can. */
  refused: string | null;
}

export interface LaunchChoices {
  tickets: ReadyTicket[];
  harnesses: HarnessChoice[];
  machines: MachineChoice[];
  /**
   * What the form starts with chosen: the first ready ticket, the default
   * harness unless it is refused (else the first that isn't), and home
   * unless it can't take a start. None (null) when none can be chosen:
   * nothing is chosen for him that couldn't start.
   */
  chosen: { ticket: string | null; harness: HarnessId | null; machine: string | null };
  trust: Trust;
}

export interface Fleet {
  at: number;
  home: string;
  fuel: FuelGauge[];
  room: Room;
  piers: Pier[];
  launch: LaunchChoices;
  /** What else couldn't answer: machines Herdr couldn't list are unknown, not absent (1.4). */
  unanswered: Unanswered[];
}

/** The memory gate's answer as one word, for a machine's room (memory-gate.ts). */
export const MEMORY_WORD: Readonly<Record<MemoryGate["state"], string>> = { ok: "room", low: "low memory", off: "gate off", unknown: "unknown" };

/** What a machine other than home is, in a pier's line and in Launch's machine select. */
export const NOT_WORKSPACES = "can run agents, not workspaces";

/**
 * Each machine the fleet names, home first, then by name: every one Herdr
 * answered or was asked about (the Deck's), and any a session sits on.
 */
export function fleetMachines(facts: Pick<Facts, "home">, deck: Pick<Deck, "machines" | "sea">): FleetMachine[] {
  const byName = new Map<string, FleetMachine>();
  for (const m of deck.machines) {
    if (byName.has(m.name)) continue;
    byName.set(m.name, { name: m.name, machine: m.name === facts.home ? null : m.name, home: m.name === facts.home, reach: m.reach, why: m.why });
  }
  for (const b of boatsOf(deck)) {
    const s = b.session;
    if (!byName.has(s.machine)) byName.set(s.machine, { name: s.machine, machine: s.machine === facts.home ? null : s.machine, home: s.machine === facts.home, reach: s.reach, why: null });
  }
  return [...byName.values()].sort((a, b) => Number(b.home) - Number(a.home) || a.name.localeCompare(b.name));
}

/** Every boat on the Deck's sea: each live session is drawn once, on its route or the dotted one. */
export const boatsOf = (deck: Pick<Deck, "sea">): Boat[] =>
  deck.sea.flatMap((r) => [...r.boats, ...(r.rock?.boats ?? []), ...r.stops.flatMap((s) => s.boats)]);

/**
 * Where a state word puts a berth in its pier: one that needs him first,
 * then one at work, then one done that he hasn't looked at, then one idle;
 * one with no report, which says nothing of its state, last.
 */
const WORD_RANK: Readonly<Record<StateWord, number>> = { blocked: 0, error: 0, lost: 0, sailing: 1, quiet: 1, finished: 2, anchored: 3, "no-report": 4 };

/**
 * Berths in the order a pier lists them: by WORD_RANK, so an agent at work
 * is never below one idle for days; within a rank, devhq's runs first, then
 * those started by hand; within each, by ticket or folder.
 */
const berthOrder = (a: Berth, b: Berth): number =>
  WORD_RANK[a.boat.word] - WORD_RANK[b.boat.word] ||
  Number(a.byHand) - Number(b.byHand) ||
  (a.boat.ticket ?? a.boat.session.folder).localeCompare(b.boat.ticket ?? b.boat.session.folder);

function piersOf(i: FleetInputs, machines: readonly FleetMachine[]): Pier[] {
  const berths = boatsOf(i.deck).map((boat): Berth => ({ boat, byHand: boat.session.run === null, track: boat.ticket === null && boat.session.terminal !== null }));
  const groups = servicesOf(i);
  return machines.map((machine) => ({
    machine,
    berths: berths.filter((b) => b.boat.session.machine === machine.name).sort(berthOrder),
    services: machine.home ? groups : null,
  }));
}

/** The running services, by workspace, in the order the workspaces were made. */
function servicesOf(i: FleetInputs): ServiceGroup[] {
  return i.facts.workspaces
    .filter((w) => w.machine === null)
    .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.dir.localeCompare(b.dir))
    .flatMap((w): ServiceGroup[] => {
      const running = i.services.filter((s) => s.workspace === w.uid);
      if (running.length === 0) return [];
      const ticket = w.ticket_id === null ? null : (i.facts.tickets.find((t) => t.id === w.ticket_id)?.slug ?? null);
      return [{ workspace: { uid: w.uid, branch: w.branch, project: w.project, ticket }, services: running.map(({ name, url, port }) => ({ name, url, port })) }];
    });
}

function harnessChoices(i: FleetInputs): HarnessChoice[] {
  return HARNESSES.map((harness): HarnessChoice => {
    const available = i.availability.find((a) => a.harness === harness)?.answer ?? null;
    const refused = available && !available.ok ? (available.why ?? `${harness} can't run on ${i.facts.home}`) : null;
    return { harness, gauge: gaugeOf(i.facts.fuel, harness, i.facts.now), available, refused };
  });
}

const machineChoices = (machines: readonly FleetMachine[]): MachineChoice[] =>
  machines.map((machine) => ({
    machine,
    refused: machine.reach === "out-of-reach" ? "out of reach" : machine.home ? null : NOT_WORKSPACES,
  }));

export function fleetOf(i: FleetInputs): Fleet {
  const machines = fleetMachines(i.facts, i.deck);
  const harnesses = harnessChoices(i);
  const open = harnesses.filter((h) => h.refused === null);
  const harness = open.some((h) => h.harness === DEFAULT_HARNESS) ? DEFAULT_HARNESS : (open[0]?.harness ?? null);
  const places = machineChoices(machines);
  return {
    at: i.facts.now,
    home: i.facts.home,
    fuel: gaugesFor(i.facts.fuel, HARNESSES, i.facts.now),
    room: {
      machines: machines.flatMap((machine) => {
        const memory = machine.home ? i.memory.get(machine.name) : undefined;
        return memory ? [{ machine, memory }] : [];
      }),
    },
    piers: piersOf(i, machines),
    launch: {
      tickets: [...i.ready],
      harnesses,
      machines: places,
      chosen: { ticket: i.ready[0]?.slug ?? null, harness, machine: places.find((m) => m.machine.home && m.refused === null)?.machine.name ?? null },
      trust: DEFAULT_TRUST,
    },
    unanswered: i.facts.unanswered.filter((u) => u.source === "machines"),
  };
}
