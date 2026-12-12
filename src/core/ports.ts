import { listWorkspaces } from "./workspaces";

/** Default port range for per-workspace allocations. Picked to avoid
 *  conflicts with common dev defaults (3000, 5432, 8000, etc.) and to leave
 *  room for many concurrent workspaces. */
export const DEFAULT_PORT_RANGE = { from: 30000, to: 30999 } as const;

/** The port devhq's Caddy's admin API listens on (caddy.ts writes it into the Caddyfile): never a service's, never a preview's. */
export const CADDY_ADMIN_PORT = 2019;

export interface PortRange {
  from: number;
  to: number;
}

let portRange: PortRange = DEFAULT_PORT_RANGE;

/** Allocate from `range` instead, until resetPortRange: a test that starts real services takes ports nothing else holds. */
export function setPortRange(range: PortRange): void {
  portRange = range;
}

export function resetPortRange(): void {
  portRange = DEFAULT_PORT_RANGE;
}

/**
 * Allocate `count` distinct free ports from the range, avoiding any port
 * already assigned to another workspace in the registry. Returns ports in
 * ascending order. Throws if the range can't fit `count` unique ports.
 *
 * Every existing workspace's ports count, archived projects' included:
 * archiving keeps the workspaces so unarchiving restores them, and their
 * ports with them. A removed workspace's don't: its row stays only as
 * history.
 *
 * It only reads, so two allocations race unless each runs in the same
 * transaction as the write that records its ports (BEGIN IMMEDIATE), as
 * workspace create and add-repo do. OS-level port checks aren't done here
 * (services bind on start; if a port is already bound by something else,
 * the service fails to start with EADDRINUSE).
 */
export function allocatePorts(count: number, range: PortRange = portRange): number[] {
  if (count <= 0) return [];

  const used = new Set(listWorkspaces().flatMap((ws) => Object.values(ws.ports ?? {})));

  const free: number[] = [];
  for (let p = range.from; p <= range.to && free.length < count; p++) {
    if (!used.has(p)) free.push(p);
  }
  if (free.length < count) {
    throw new Error(
      `Port range ${range.from}-${range.to} exhausted: needed ${count} free, found ${free.length}.`,
    );
  }
  return free;
}

/**
 * The key a service of a repo `workspace add-repo` brought in has in its
 * workspace's allocation (`workspaces.ports_json`). The workspace's own
 * project's services keep their bare names, as v1 and every reader of its
 * own ports expect; another project's may share a name with one of them.
 */
export function addedRepoPortKey(project: string, service: string): string {
  return `${project}/${service}`;
}
