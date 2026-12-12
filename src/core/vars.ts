import { resolve } from "path";
import { loadDotEnv, type ServiceConfig } from "./config";
import { getRepoRoot } from "./registry";
import { getWorkspaceByDir } from "./workspaces";
import { readMeta } from "./workspace";
import type { WorkspaceService } from "./workspace-services";

/**
 * A workspace's `vars`: the values devhq substitutes into a
 * project's devhq.yaml for one workspace. Today that is each service's port
 * and the `{{$VAR}}` values.
 *
 * Everything that needs a service's port takes it from here: starting and
 * stopping services, the env files, `{{port}}` and `{{svc.port}}`, the
 * PORT / port_env variable, Caddy and every printed URL. Before this, only
 * Caddy and the URL printers used the workspace's allocated port, while the
 * service itself was started on devhq.yaml's port, so two workspaces of one
 * project collided and Caddy proxied to a port nothing listened on.
 */

export interface Vars {
  /** Each service's port in this workspace (see resolvePorts). */
  ports: Record<string, number>;
  /**
   * Each service's `{{$VAR}}` values, from its own repo alone (repoDotEnv):
   * an added repo's service never reads the workspace's secrets, nor the
   * workspace's services the added repo's.
   */
  dotEnvs: Record<string, Record<string, string>>;
  /**
   * The phone preview each routed port is reached at, as devhq's Caddyfile
   * serves it (caddy.ts caddyfilePreviews): what a service's browser_env
   * URLs are pointed at. Empty while previews are off.
   */
  previews: ReadonlyMap<number, string>;
}

/** Where a port can come from, highest precedence first. */
export interface PortLayers {
  /** The workspace's own allocation (`workspaces.ports_json`). */
  allocated: Record<string, number>;
  /** A port set in the service's .env, under its port variable. */
  env: Record<string, number>;
  /** The port in devhq.yaml. */
  declared: Record<string, number>;
}

/**
 * The one place that decides a service's port: allocated, then env, then
 * declared. An allocation is a fact about the workspace, so nothing
 * machine-wide may drag two workspaces onto one port; a port written in the
 * service's .env beats devhq.yaml so it can be changed per checkout.
 * Every declared service gets a port; allocations for services devhq.yaml no
 * longer declares are ignored.
 */
export function resolvePorts(layers: PortLayers): Record<string, number> {
  return Object.fromEntries(
    Object.entries(layers.declared).map(([name, declared]) => [
      name,
      layers.allocated[name] ?? layers.env[name] ?? declared,
    ]),
  );
}

/** The variable a service reads its bind port from. */
export function portEnvName(svc: Pick<ServiceConfig, "port_env">): string {
  return svc.port_env || "PORT";
}

/** Each service's port as devhq.yaml declares it. */
export function declaredPorts(services: Record<string, ServiceConfig>): Record<string, number> {
  return Object.fromEntries(Object.entries(services).map(([name, svc]) => [name, svc.port]));
}

/**
 * Ports set in each service's own .env (`<checkout>/<path>/.env`) under its
 * port variable. A value that isn't a TCP port is ignored.
 */
export function envPorts(
  checkout: string,
  services: Record<string, ServiceConfig>,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [name, svc] of Object.entries(services)) {
    const raw = loadDotEnv(resolve(checkout, svc.path))[portEnvName(svc)];
    const port = raw !== undefined && /^\d+$/.test(raw.trim()) ? Number(raw) : NaN;
    if (port >= 1 && port <= 65535) out[name] = port;
  }
  return out;
}

/**
 * The ports of the workspace at `wsDir`, whose checkout is `checkout`. A
 * folder with no workspace row (a project's main checkout) has no
 * allocation.
 */
export function loadPorts(
  wsDir: string,
  checkout: string,
  services: Record<string, ServiceConfig>,
): Record<string, number> {
  return resolvePorts({
    allocated: getWorkspaceByDir(wsDir)?.ports ?? {},
    env: envPorts(checkout, services),
    declared: declaredPorts(services),
  });
}

export function loadVars(
  wsDir: string,
  checkout: string,
  services: Record<string, WorkspaceService>,
): Vars {
  const own = repoDotEnv(getRepoRoot(wsDir) ?? readMeta(wsDir)?.repo_root, checkout);
  // An added repo's services share their repo's values: read once per checkout.
  const added = new Map<string, Record<string, string>>();
  const valuesOf = (svc: WorkspaceService): Record<string, string> => {
    if (svc.checkout === undefined) return own;
    if (!added.has(svc.checkout)) added.set(svc.checkout, repoDotEnv(svc.repo, svc.checkout));
    return added.get(svc.checkout)!;
  };
  return {
    ports: loadPorts(wsDir, checkout, services),
    dotEnvs: Object.fromEntries(Object.entries(services).map(([name, svc]) => [name, valuesOf(svc)])),
    previews: new Map(),
  };
}

/**
 * A repo's `{{$VAR}}` values in one checkout of it: that checkout's root .env
 * over its main checkout's (`repoRoot`), which is where secrets usually
 * live, one variable at a time. The fallback was once for the whole file,
 * but `workspace create` seeds a root service's port into the checkout's
 * root .env (`PORT=<allocated>` for `path: .`), and a .env holding only
 * that hid every secret in the main repo's.
 */
function repoDotEnv(repoRoot: string | null | undefined, checkout: string): Record<string, string> {
  return { ...(repoRoot ? loadDotEnv(repoRoot) : {}), ...loadDotEnv(checkout) };
}
