/**
 * A workspace's services: its own project's, by their own names, and each
 * service of a repo `workspace add-repo` added, as `<project>/<service>`
 * (ports.addedRepoPortKey, the key its allocated port has), so `svc` runs
 * them, and Caddy routes them, as it does the workspace's own.
 *
 * An added repo's service is rewritten to stand beside the workspace's own:
 * its path from the workspace's own checkout; its depends_on, and the
 * `{{<service>.port}}`s in its commands and env, naming its own repo's
 * services; and its hostname `<hostname>-<project>`, so it shares no host
 * with the workspace's own. Its `{{$VAR}}`s are left for vars.ts to fill
 * from its own repo's .env, which `checkout` and `repo` name: never from the
 * workspace's, whose secrets aren't its. `checkout`'s root .env is never
 * written.
 */
import { relative, resolve } from "path";
import { loadProjectConfig, type DevhqConfig, type ServiceConfig } from "./config";
import { primaryCheckout, type WorkspaceLocation } from "./layout";
import { addedRepoPortKey } from "./ports";
import { workspaceRepos, type Workspace } from "./workspaces";

/** A service as the workspace runs it: an added repo's carries the checkout it is of, and that repo's main checkout. */
export type WorkspaceService = ServiceConfig & { checkout?: string; repo?: string };

/** What the rewrite leaves alone: no template is in them, or they are rewritten on their own. */
const AS_IS = new Set(["path", "port", "depends_on", "addressable", "hostname", "port_env", "browser_env"]);

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Every string in `v`, at any depth, through `f`. */
function mapStrings(v: unknown, f: (s: string) => string): unknown {
  if (typeof v === "string") return f(v);
  if (Array.isArray(v)) return v.map((x) => mapStrings(x, f));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mapStrings(x, f)]));
  return v;
}

/**
 * `services` of the repo checked out at `checkout`, project `project`, whose
 * main checkout is `repo`, as services of a workspace whose own checkout is
 * `own`. Pure.
 */
export function addedServices(
  project: string,
  services: Record<string, ServiceConfig>,
  o: { own: string; checkout: string; repo: string },
): Record<string, WorkspaceService> {
  const names = Object.keys(services);
  const rewrite = (s: string) =>
    names.reduce((t, n) => t.replace(new RegExp(`\\{\\{${escape(n)}\\.port\\}\\}`, "g"), `{{${addedRepoPortKey(project, n)}.port}}`), s);
  return Object.fromEntries(
    Object.entries(services).map(([name, svc]) => {
      const rest = Object.fromEntries(Object.entries(svc).map(([k, v]) => [k, AS_IS.has(k) ? v : mapStrings(v, rewrite)])) as unknown as ServiceConfig;
      const service: WorkspaceService = {
        ...rest,
        path: relative(o.own, resolve(o.checkout, svc.path)) || ".",
        ...(svc.depends_on ? { depends_on: svc.depends_on.map((d) => addedRepoPortKey(project, d)) } : {}),
        hostname: `${svc.hostname ?? name}-${project}`,
        checkout: o.checkout,
        repo: o.repo,
      };
      return [addedRepoPortKey(project, name), service];
    }),
  );
}

/** The label a routed service is served at, before the workspace's slug and the domain: its hostname, else its name. */
export const hostLabelOf = (name: string, svc: Pick<ServiceConfig, "hostname">): string => svc.hostname || name;

/** Two services that would be served at one host. */
export interface HostCollision {
  /** The workspace's service already served there. */
  existing: string;
  /** The service of the repo being added that would be too. */
  adding: string;
  hostname: string;
}

/**
 * Each addressable service of `adding` whose host an addressable one of
 * `existing` already has, case aside, as hosts have no case. Caddy serves a host
 * once, so the newer would never be reached and both its URLs would reach
 * the older: a workspace's `web-api` and an added repo `api`'s `web` once
 * were. `<hostname>-<project>` can't rule it out, as any of them may be
 * named anything, so add-repo refuses one.
 */
export function hostCollisions(existing: Record<string, ServiceConfig>, adding: Record<string, ServiceConfig>): HostCollision[] {
  const routed = (services: Record<string, ServiceConfig>) =>
    Object.entries(services)
      .filter(([, svc]) => svc.addressable)
      .map(([name, svc]) => ({ name, hostname: hostLabelOf(name, svc) }));
  const taken = new Map(routed(existing).map((r) => [r.hostname.toLowerCase(), r.name]));
  return routed(adding).flatMap(({ name, hostname }) => {
    const there = taken.get(hostname.toLowerCase());
    return there === undefined ? [] : [{ existing: there, adding: name, hostname }];
  });
}

/**
 * The workspace's services: `own` (its own project's devhq.yaml's), then
 * each added repo's, read from its devhq.yaml in the workspace. A repo whose
 * devhq.yaml can't be read adds none.
 */
export function workspaceServices(
  ws: WorkspaceLocation & Partial<Pick<Workspace, "uid" | "project">>,
  own: Record<string, ServiceConfig>,
  readConfig: (checkout: string) => DevhqConfig | null = loadProjectConfig,
): Record<string, WorkspaceService> {
  // A folder the ledger doesn't hold as a workspace (a main checkout) holds no added repo.
  if (ws.uid === undefined || ws.project === undefined) return { ...own };
  const primary = primaryCheckout(ws);
  const added = workspaceRepos({ uid: ws.uid, project: ws.project }).filter((r) => r.project !== ws.project);
  return Object.assign(
    { ...own },
    ...added.map((r) => {
      const config = readConfig(r.worktree_dir);
      return config
        ? addedServices(r.project, config.services, { own: primary, checkout: r.worktree_dir, repo: r.repo_path })
        : {};
    }),
  );
}
