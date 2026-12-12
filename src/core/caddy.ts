import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync, unlinkSync } from "fs";
import { dirname, join } from "path";
import { spawnSync } from "child_process";
import { loadProjectConfig, type DevhqConfig, type ServiceConfig } from "./config";
import { primaryCheckout, type WorkspaceLocation } from "./layout";
import { commentLine, isCaddyHost, isIPv4, isPort } from "./caddy-values";
import {
  CLOUDFLARE_MODULE,
  CLOUDFLARE_TOKEN_VAR,
  currentTokenProblem,
  isPreviewLabel,
  previewCandidates,
  previewRoutesOf,
  readPreviewSetup,
  type PreviewCandidate,
  type PreviewRoute,
  type PreviewSetup,
  type PreviewsOn,
  type UnservedPreview,
} from "./previews";
import { listProjects } from "./registry";
import { loadUserConfig } from "./user-config";
import { devhqDir } from "./paths";
import { CADDY_ADMIN_PORT } from "./ports";
import { loadPorts } from "./vars";
import type { Workspace } from "./workspaces";
import { hostLabelOf, workspaceServices } from "./workspace-services";

// ── Paths ────────────────────────────────────────────────────────────────────

const DEVHQ_DIR = devhqDir();
const CADDYFILE = join(DEVHQ_DIR, "Caddyfile");
const CADDY_PID = join(DEVHQ_DIR, "caddy.pid");
const CADDY_LOG = join(DEVHQ_DIR, "caddy.log");

let _caddyfilePath = CADDYFILE;
let _pidPath = CADDY_PID;
let _logPath = CADDY_LOG;

export function setCaddyPaths(paths: {
  caddyfile: string;
  pid: string;
  log: string;
}): void {
  _caddyfilePath = paths.caddyfile;
  _pidPath = paths.pid;
  _logPath = paths.log;
}

export function resetCaddyPaths(): void {
  _caddyfilePath = CADDYFILE;
  _pidPath = CADDY_PID;
  _logPath = CADDY_LOG;
}

export function caddyfilePath(): string {
  return _caddyfilePath;
}

/**
 * Suffix used in `<hostname>.<workspace-slug>.<base-domain>`. Defaults to
 * `dev.localhost` (RFC 6761-reserved, single-machine only) and is overridable
 * via `~/.devhq/config.yaml` so devs on a shared LAN can route from other
 * devices using a real domain (e.g. dev.example.com) or `.test`.
 */
export function baseDomain(): string {
  return loadUserConfig().base_domain;
}

// ── Caddyfile generation ────────────────────────────────────────────────────

export interface ServiceRoute {
  workspaceSlug: string;
  serviceName: string;
  hostname: string;
  port: number;
}

/** A route with the registered workspace it belongs to, as collectRoutes returns them. */
export interface WorkspaceRoute extends ServiceRoute {
  project: string;
  branch: string;
  /** The workspace's uid. */
  workspace: string;
}

/**
 * Walk the registry and return the set of routes Caddy should serve: every
 * addressable service of every workspace with a slug, on the port the
 * workspace runs it on.
 *
 * `loadConfigForRepo` is a seam for tests; by default each project's
 * devhq.yaml is read fresh.
 */
export function collectRoutes(
  loadConfigForRepo: (repo: string) => DevhqConfig | null = loadProjectConfig,
): WorkspaceRoute[] {
  const workspaces = Object.entries(listProjects()).flatMap(([project, registered]) => {
    const config = loadConfigForRepo(registered.repo);
    return config
      ? Object.values(registered.workspaces).map((ws) => ({ project, ws: { ...ws, project }, services: config.services }))
      : [];
  });
  // Oldest workspace first, so it keeps a host that a newer one repeats
  // (see renderCaddyfile).
  workspaces.sort(
    (a, b) => a.ws.created_at.localeCompare(b.ws.created_at) || a.ws.dir.localeCompare(b.ws.dir),
  );
  return workspaces.flatMap(({ project, ws, services }) =>
    workspaceRoutes(ws, services).map((route) => ({ ...route, project, branch: ws.branch, workspace: ws.uid })),
  );
}

/** A registered workspace's routes, its added repos' services' among them (workspace-services.ts), on the ports its vars resolve to. */
export function workspaceRoutes(
  ws: WorkspaceLocation & { slug?: string | null; uid?: string; project?: string },
  own: Record<string, ServiceConfig>,
): ServiceRoute[] {
  const services = workspaceServices(ws, own);
  return routesForWorkspace(ws, services, loadPorts(ws.dir, primaryCheckout(ws), services));
}

export function routesForWorkspace(
  ws: { slug?: string | null },
  services: Record<string, ServiceConfig>,
  ports: Record<string, number>,
): ServiceRoute[] {
  const slug = ws.slug;
  if (!slug) return [];
  return Object.entries(services)
    .filter(([name, svc]) => svc.addressable && ports[name])
    .map(([name, svc]) => ({
      workspaceSlug: slug,
      serviceName: name,
      hostname: hostLabelOf(name, svc),
      port: ports[name],
    }));
}

/**
 * Routes with no host repeated: the first route for a host keeps it. Caddy
 * refuses a whole Caddyfile that has two site blocks for one host. New
 * workspaces get unique slugs (slug.uniqueSlug), so a repeat comes from
 * workspaces created before that, or from two services in one devhq.yaml
 * sharing a hostname.
 */
export function splitRepeatedHosts<R extends ServiceRoute>(routes: R[], domain: string): {
  served: R[];
  repeated: R[];
} {
  const hosts = new Set<string>();
  const served: R[] = [];
  const repeated: R[] = [];
  for (const r of routes) {
    const host = hostOf(r, domain);
    (hosts.has(host) ? repeated : served).push(r);
    hosts.add(host);
  }
  return { served, repeated };
}

/** The route's hostname: `<service-hostname>.<workspace-slug>.<base-domain>`. */
export function hostOf(route: ServiceRoute, domain = baseDomain()): string {
  return `${route.hostname}.${route.workspaceSlug}.${domain}`;
}

/**
 * Whether a route's host and port may be written into a Caddyfile
 * (caddy-values.ts): one that may not is left out, never written. Pure.
 */
export const routeIsWritable = (route: ServiceRoute, domain = baseDomain()): boolean => isCaddyHost(hostOf(route, domain)) && isPort(route.port);

/**
 * Render a complete Caddyfile from the routes, and the phone previews' site
 * when previews are on. Sorted by host so output is deterministic —
 * diff-friendly + stable for testing. A route whose host an earlier route
 * already has is left out with a comment (splitRepeatedHosts), and so is
 * one whose host or port can't be written (routeIsWritable), its comment
 * naming none of it.
 */
export function renderCaddyfile(routes: ServiceRoute[], previews: PreviewSites | null = null): string {
  const lines: string[] = [];

  lines.push("# devhq-managed — regenerated on every workspace/service change.");
  lines.push("# Edit devhq.yaml or workspace state, then run `devhq daemon reload`.");
  lines.push("");
  lines.push("{");
  lines.push("\tlocal_certs");
  // No http-to-https redirects, so no listener on port 80, which another server may hold (decision #39).
  lines.push("\tauto_https disable_redirects");
  lines.push(`\tadmin localhost:${CADDY_ADMIN_PORT}`);
  lines.push("}");
  lines.push("");

  if (routes.length === 0) {
    lines.push("# (no addressable services in any workspace)");
    if (previews) lines.push("", ...renderPreviewSite(previews));
    return lines.join("\n") + "\n";
  }

  const domain = baseDomain();
  const writable = routes.filter((r) => routeIsWritable(r, domain));
  const unwritable = routes.length - writable.length;
  const { served, repeated } = splitRepeatedHosts(writable, domain);
  const sorted = [...served].sort((a, b) => hostOf(a, domain).localeCompare(hostOf(b, domain)));

  for (const r of sorted) {
    // The site address is the URL itself, so Caddy serves exactly the
    // scheme every printed URL uses.
    lines.push(`${urlFor(r, domain)} {`);
    lines.push(`\ttls internal`);
    lines.push(`\treverse_proxy 127.0.0.1:${r.port}`);
    lines.push("}");
    lines.push("");
  }

  for (const r of repeated) {
    lines.push(
      commentLine(
        `not served: ${hostOf(r, domain)} → 127.0.0.1:${r.port} (service ${r.serviceName}; a route above already has this host)`,
        "not served: a route whose host a route above already has",
      ),
    );
  }
  if (unwritable > 0) {
    lines.push(`# not served: ${unwritable} route${unwritable === 1 ? "" : "s"} whose host or port can't be written into a Caddyfile (devhq doctor names them).`);
  }
  if (repeated.length > 0 || unwritable > 0) lines.push("");

  if (previews) lines.push(...renderPreviewSite(previews), "");

  return lines.join("\n");
}

// ── Phone previews (decision #38, core/previews.ts) ─────────────────────────

/** The previews Caddy serves, or why it serves none while they are on (`held`): a Caddy without the Cloudflare module, or a token it can't use. */
export interface PreviewSites {
  setup: PreviewsOn;
  served: PreviewRoute[];
  unserved: UnservedPreview[];
  /** Why the site is left out though previews are on: a Caddy that couldn't load it. Null when it is served. */
  held: { cause: "module" | "token"; why: string } | null;
}

/** What Caddy answers for a host under the preview domain that no ticket's service has. */
export const NO_PREVIEW = "devhq has no preview at this address.";

/** What Caddy answers when a preview's service doesn't (it isn't running). */
export const PREVIEW_DOWN = "devhq's preview here isn't answering: its service isn't running.";

/**
 * The previews' one site: every host under the preview domain, each
 * `<ticket>--<service>` routed to its service on this machine and anything
 * else a 404, so only a ticket's services are ever reachable. Its own
 * hosts, so never devhq's origin. Served on the previews' port at this
 * machine's LAN address alone (`bind`). In domain mode it has a wildcard
 * certificate through Cloudflare's DNS, the token read from Caddy's
 * environment (caddyEnvPath), never written here; in sslip mode it is
 * plain http. A service is reached as `localhost:<port>`, so a dev server
 * that answers only local hosts (such as Vite) serves it; Caddy passes the
 * preview host on as X-Forwarded-Host, and upgrades WebSockets (HMR) and
 * holds quiet streams by itself.
 */
export function renderPreviewSite(p: PreviewSites): string[] {
  const { setup } = p;
  // previewSetupOf and previewRoutesOf check these already; what is written is checked where it is written.
  if (!isCaddyHost(setup.domain) || !isPort(setup.port) || !isIPv4(setup.lan)) return ["# Phone previews: not served, as their setup can't be written into a Caddyfile."];
  const lines = [
    `# Phone previews: each ticket's running services at <ticket>--<service>.${setup.domain},`,
    "# from the home network only. Any other host under it answers 404.",
  ];
  if (p.held !== null) return [...lines, commentLine(`Not served: ${p.held.why}`, "Not served: devhq can't serve them yet."), "# devhq doctor says what it takes."];
  // The LAN address alone, never every interface: a VPN's, a container bridge's or a public IPv6 one would reach them too.
  lines.push(`${setup.scheme}://*.${setup.domain}:${setup.port} {`, `\tbind ${setup.lan}`);
  if (setup.mode === "domain") lines.push("\ttls {", `\t\tdns cloudflare {env.${CLOUDFLARE_TOKEN_VAR}}`, "\t}");
  const writable = p.served.filter((r) => isPreviewLabel(r.label) && isCaddyHost(r.host) && isPort(r.port));
  for (const r of writable) {
    lines.push(
      `\t@${r.label} host ${r.host}`,
      `\thandle @${r.label} {`,
      `\t\treverse_proxy 127.0.0.1:${r.port} {`,
      `\t\t\theader_up Host localhost:${r.port}`,
      "\t\t}",
      "\t}",
    );
  }
  lines.push(
    "\thandle {",
    `\t\trespond "${NO_PREVIEW}" 404`,
    "\t}",
    "\thandle_errors {",
    `\t\trespond "${PREVIEW_DOWN}" 502`,
    "\t}",
    "}",
  );
  for (const u of p.unserved) {
    lines.push(commentLine(`no preview: ${u.label}.${setup.domain} (service ${u.service}): ${u.why}`, "no preview: a service whose name can't be written here (devhq doctor names it)."));
  }
  return lines;
}

/** The previews a Caddyfile devhq wrote serves: each `@<label> host <host>` of its preview site, with the port its handle proxies to. Pure. */
export function servedPreviews(caddyfile: string): Map<string, number> {
  return new Map([...caddyfile.matchAll(/^\t@(\S+) host (\S+)\n\thandle @\1 \{\n\t\treverse_proxy 127\.0\.0\.1:(\d+) \{$/gm)].map((m) => [m[2]!, Number(m[3])]));
}

/** `caddy list-modules`' module ids. Pure. */
export const modulesIn = (listed: string): string[] => listed.split("\n").map((l) => l.trim()).filter((l) => /^[a-z0-9_]+(\.[a-z0-9_]+)+$/.test(l));

const modulesKept = new Map<string, string[] | null>();

/** The modules of the Caddy on the PATH, asked once per binary; null when it isn't installed or can't say. */
export function caddyModules(): string[] | null {
  const { path } = detectCaddy();
  if (!path) return null;
  let key: string;
  try {
    key = `${path}\0${statSync(path).mtimeMs}`;
  } catch {
    return null;
  }
  if (!modulesKept.has(key)) {
    const r = spawnSync(path, ["list-modules"], { encoding: "utf8", timeout: 10_000 });
    modulesKept.set(key, r.status === 0 ? modulesIn(r.stdout) : null);
  }
  return modulesKept.get(key)!;
}

/**
 * The previews' site for `routes`, or null while previews are off. In
 * domain mode it is held unless this Caddy has the Cloudflare DNS module
 * and caddy.env a token it takes (domainHeld). `o` stands in for the
 * machine in tests.
 */
export function collectPreviews(
  routes: readonly WorkspaceRoute[],
  o: { setup?: PreviewSetup; candidates?: PreviewCandidate[]; modules?: () => string[] | null; token?: () => string | null } = {},
): PreviewSites | null {
  const setup = o.setup ?? readPreviewSetup();
  if (!setup.on) return null;
  const { served, unserved } = previewRoutesOf(routes, o.candidates ?? previewCandidates(), setup);
  return { setup, served, unserved, held: setup.mode === "domain" ? domainHeld(o.modules ?? caddyModules, o.token ?? currentTokenProblem) : null };
}

/**
 * Why the domain mode's site is left out, or null: Caddy refuses a whole
 * Caddyfile that names a module it lacks, or whose Cloudflare module
 * refuses its token (and logs the token whole), so either would stop every
 * workspace's route from loading.
 */
function domainHeld(modules: () => string[] | null, token: () => string | null): PreviewSites["held"] {
  const has = modules();
  if (has === null) return { cause: "module", why: "devhq can't ask Caddy whether it has the Cloudflare DNS module the certificate needs (is Caddy installed?)." };
  if (!has.includes(CLOUDFLARE_MODULE)) return { cause: "module", why: "this Caddy has no Cloudflare DNS module, which the wildcard certificate needs." };
  const problem = token();
  return problem === null ? null : { cause: "token", why: `${problem}, so Caddy can't ask Cloudflare for the certificate.` };
}

/** The Caddyfile devhq would write now: its routes, its previews, and its text. */
export function caddyfileNow(loadConfigForRepo: (repo: string) => DevhqConfig | null = loadProjectConfig): {
  routes: WorkspaceRoute[];
  previews: PreviewSites | null;
  text: string;
} {
  const routes = collectRoutes(loadConfigForRepo);
  const previews = collectPreviews(routes);
  return { routes, previews, text: renderCaddyfile(routes, previews) };
}

/**
 * One workspace's previews that devhq's Caddyfile serves: its ticket's,
 * while it is that ticket's newest workspace on this machine. What a
 * workspace's env is pointed at (services.ts): never a host Caddy wasn't
 * given, nor one Caddy sends to another port than this workspace's (a
 * Caddyfile written before its port changed, and not yet rewritten).
 */
export function caddyfilePreviews(ws: Partial<Pick<Workspace, "uid" | "ticket_id" | "machine">>, routes: readonly ServiceRoute[]): PreviewRoute[] {
  if (!ws.uid || ws.ticket_id == null || ws.machine != null) return [];
  const setup = readPreviewSetup();
  if (!setup.on) return [];
  const uid = ws.uid;
  const { served } = previewRoutesOf(
    routes.map((r) => ({ ...r, workspace: uid })),
    previewCandidates({ ticket: ws.ticket_id }),
    setup,
  );
  const onDisk = servedPreviews(readCaddyfile() ?? "");
  return served.filter((r) => r.workspace === uid && onDisk.get(r.host) === r.port);
}

/** Those previews while devhq's Caddy runs: what the pages offer his phone, so a link they show answers. */
export function livePreviews(ws: Partial<Pick<Workspace, "uid" | "ticket_id" | "machine">>, routes: readonly ServiceRoute[]): PreviewRoute[] {
  const pid = readCaddyPid();
  return pid !== null && isProcessRunning(pid) ? caddyfilePreviews(ws, routes) : [];
}

/**
 * The URL a route is served at. Caddy serves every route over HTTPS with its
 * internal CA (`tls internal`), so this is the one place the scheme is
 * decided: the Caddyfile's site addresses, the CLI's printouts and the
 * dashboard's links all come from here.
 */
export function urlFor(route: ServiceRoute, domain = baseDomain()): string {
  return `https://${hostOf(route, domain)}`;
}

// ── File I/O ────────────────────────────────────────────────────────────────

export function writeCaddyfile(content: string): void {
  mkdirSync(dirname(_caddyfilePath), { recursive: true });
  writeFileSync(_caddyfilePath, content);
}

export function readCaddyfile(): string | null {
  if (!existsSync(_caddyfilePath)) return null;
  return readFileSync(_caddyfilePath, "utf8");
}

// ── Daemon control ──────────────────────────────────────────────────────────

export interface CaddyStatus {
  installed: boolean;
  binaryPath: string | null;
  pid: number | null;
  running: boolean;
  caddyfile: string;
  logPath: string;
}

export function detectCaddy(): { installed: boolean; path: string | null } {
  const result = spawnSync("which", ["caddy"], { encoding: "utf8", timeout: 5_000 });
  if (result.status === 0 && result.stdout.trim()) {
    return { installed: true, path: result.stdout.trim() };
  }
  return { installed: false, path: null };
}

export function readCaddyPid(): number | null {
  if (!existsSync(_pidPath)) return null;
  const content = readFileSync(_pidPath, "utf8").trim();
  const pid = parseInt(content, 10);
  return Number.isFinite(pid) ? pid : null;
}

export function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function caddyStatus(): CaddyStatus {
  const detection = detectCaddy();
  const pid = readCaddyPid();
  const running = pid !== null && isProcessRunning(pid);
  return {
    installed: detection.installed,
    binaryPath: detection.path,
    pid: running ? pid : null,
    running,
    caddyfile: _caddyfilePath,
    logPath: _logPath,
  };
}

/**
 * Write the PID for an externally-spawned Caddy process. Used by the daemon
 * start command (which spawns Caddy via process.ts) to record state.
 */
export function writeCaddyPid(pid: number): void {
  mkdirSync(dirname(_pidPath), { recursive: true });
  writeFileSync(_pidPath, String(pid));
}

export function removeCaddyPid(): void {
  if (!existsSync(_pidPath)) return;
  try {
    unlinkSync(_pidPath);
  } catch {
    // best-effort
  }
}

export function logPath(): string {
  return _logPath;
}

// ── Refresh helper used by create / cleanup / start ─────────────────────────

/** The most a `caddy reload` may take: it asks Caddy's admin API on this machine. */
const CADDY_RELOAD_TIMEOUT_MS = 30_000;

/**
 * Regenerate the Caddyfile from the registry, then ask Caddy to reload if a
 * daemon process is running. Silent no-op when Caddy isn't installed or
 * isn't running — workspace lifecycle commands shouldn't fail because of
 * unrelated Caddy state. Returns whether a reload was attempted.
 */
export function regenerateAndReload(
  loadConfigForRepo: (repo: string) => DevhqConfig | null = loadProjectConfig,
): { reloadAttempted: boolean; reloadOk: boolean; error?: string } {
  writeCaddyfile(caddyfileNow(loadConfigForRepo).text);

  const pid = readCaddyPid();
  if (!pid || !isProcessRunning(pid)) {
    return { reloadAttempted: false, reloadOk: false };
  }

  const detection = detectCaddy();
  if (!detection.installed || !detection.path) {
    return { reloadAttempted: false, reloadOk: false };
  }

  // Bounded: a cleanup or a start the watcher makes reloads it, and a Caddy that doesn't answer must not hold that up.
  const result = spawnSync(
    detection.path,
    ["reload", "--config", _caddyfilePath, "--adapter", "caddyfile"],
    { encoding: "utf8", timeout: CADDY_RELOAD_TIMEOUT_MS, killSignal: "SIGKILL" },
  );
  if (result.status !== 0) {
    return {
      reloadAttempted: true,
      reloadOk: false,
      error: (result.stderr || result.stdout || "").trim(),
    };
  }
  return { reloadAttempted: true, reloadOk: true };
}
