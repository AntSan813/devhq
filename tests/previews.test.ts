/**
 * Phone previews (decision #38): the setup in both domain modes, this
 * machine's LAN address, which services have a preview and where, the
 * Caddyfile's preview site (golden files, and how Caddy itself reads it),
 * the env pointed at the previews, and that a preview is never devhq's
 * origin.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import {
  caddyfileNow,
  caddyfilePreviews,
  collectPreviews,
  livePreviews,
  modulesIn,
  readCaddyfile,
  renderCaddyfile,
  resetCaddyPaths,
  routesForWorkspace,
  servedPreviews,
  setCaddyPaths,
  writeCaddyfile,
  writeCaddyPid,
  type WorkspaceRoute,
} from "../src/core/caddy";
import { readConfig, type DevhqConfig, type ServiceConfig } from "../src/core/config";
import { resetDbPath, setDbPath } from "../src/core/db";
import {
  defaultRouteInterface,
  isPrivateIPv4,
  lanAddressOf,
  previewCandidates,
  previewEnv,
  previewRoutesOf,
  previewSetupOf,
  resetLanAddress,
  setLanAddress,
  toPreviewUrls,
  type PreviewCandidate,
  type PreviewsOn,
} from "../src/core/previews";
import { registerWorkspace } from "../src/core/registry";
import { createTicket } from "../src/core/tickets";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { getWorkspaceByDir } from "../src/core/workspaces";
import { envOverlays } from "../src/core/services";
import { isServedHost, type ServedHosts } from "../src/server/guard";
import { DEFAULT_PORT } from "../src/server/network";

const LAN = "192.168.0.10";
const off = { previews: false, preview_domain: "", preview_port: null, base_domain: "dev.localhost" };
const sslip = previewSetupOf({ ...off, previews: true }, LAN) as PreviewsOn;
const domain = previewSetupOf({ ...off, previews: true, preview_domain: "dev.example.com" }, LAN) as PreviewsOn;

const route = (workspace: string, serviceName: string, port: number, hostname = serviceName): WorkspaceRoute => ({
  project: "cafe",
  branch: "badge",
  workspace,
  workspaceSlug: "badge",
  serviceName,
  hostname,
  port,
});
/** A ticket's workspace, with the ports devhq allocated its services. */
const candidate = (uid: string, ticket: string, ports: Record<string, number>, created_at = "2026-11-30T10:00:00Z", index = 1): PreviewCandidate => ({ uid, ticket, created_at, index, ports });

const ROUTES = [route("w1", "web", 30001), route("w1", "api", 30002)];
const CANDIDATES = [candidate("w1", "devhq-12", { web: 30001, api: 30002 })];
const golden = (name: string) => readFileSync(join(import.meta.dir, "golden", name), "utf8");

describe("the setup, in both domain modes", () => {
  test("off unless config.yaml says previews: true", () => {
    expect(previewSetupOf(off, LAN)).toEqual({ on: false, why: null, cause: null, lan: LAN });
  });

  test("with a domain: https under it, port 443, however he writes it", () => {
    expect(domain).toEqual({ on: true, mode: "domain", domain: "dev.example.com", scheme: "https", port: 443, lan: LAN });
    const written = previewSetupOf({ ...off, previews: true, preview_domain: " *.Dev.Example.com. " }, LAN);
    expect(written).toMatchObject({ on: true, mode: "domain", domain: "dev.example.com", lan: LAN });
  });

  test("without one: an sslip.io name made of the LAN address, over plain http on a port of their own, never 80 (decision #39)", () => {
    expect(sslip).toEqual({ on: true, mode: "sslip", domain: "192-168-0-10.sslip.io", scheme: "http", port: 8580, lan: LAN });
  });

  test("preview_port moves them, in either mode; one that isn't a port previews can have is said, never quietly swapped", () => {
    expect(previewSetupOf({ ...off, previews: true, preview_port: 9443 }, LAN)).toMatchObject({ on: true, mode: "sslip", port: 9443 });
    expect(previewSetupOf({ ...off, previews: true, preview_domain: "dev.example.com", preview_port: 8443 }, LAN)).toMatchObject({ on: true, mode: "domain", port: 8443 });
    for (const bad of [0, 70000, 1.5, Number.NaN, 2019, 8558, 30000, 30999]) {
      const s = previewSetupOf({ ...off, previews: true, preview_port: bad }, LAN);
      expect([bad, s.on, s.on === false && s.cause]).toEqual([bad, false, "preview_port"]);
    }
  });

  test("a domain that isn't one is said, never quietly swapped for sslip.io names", () => {
    const s = previewSetupOf({ ...off, previews: true, preview_domain: "not a domain" }, LAN);
    expect(s).toMatchObject({ on: false });
    expect(s.on === false && s.why).toContain('preview_domain in config.yaml, "not a domain", isn\'t a domain name');
  });

  test("a domain under devhq's own base_domain is refused: its names are the dashboard's", () => {
    for (const d of ["dev.localhost", "phone.dev.localhost"]) {
      const s = previewSetupOf({ ...off, previews: true, preview_domain: d }, LAN);
      expect(s.on).toBe(false);
      expect(s.on === false && s.why).toContain("is under base_domain (dev.localhost)");
    }
  });

  test("either mode needs a LAN address, and a private one, since previews are served on it alone: home only", () => {
    for (const preview_domain of ["", "dev.example.com"]) {
      const none = previewSetupOf({ ...off, previews: true, preview_domain }, null);
      expect(none.on === false && none.why).toContain("can't tell this machine's address on the home network");
      const outside = previewSetupOf({ ...off, previews: true, preview_domain }, "203.0.113.9");
      expect(outside.on === false && outside.why).toContain("203.0.113.9, isn't a home network's private one");
      expect(outside.on === false && outside.cause).toBe("lan");
    }
  });

  test("private addresses: 10/8, 172.16/12, 192.168/16 and nothing else", () => {
    expect(["10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.0.10"].every(isPrivateIPv4)).toBe(true);
    expect(["172.32.0.1", "192.169.0.1", "8.8.8.8", "100.64.0.1", "127.0.0.1", "192.168.1", "x"].some(isPrivateIPv4)).toBe(false);
  });
});

describe("this machine's LAN address: the one its default route leaves from", () => {
  // devbox's table: Docker's bridges carry 192.168 addresses too, so only the route tells.
  const header = "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT";
  const table = [
    header,
    "br-2692f6c8b7fb\t0020A8C0\t00000000\t0001\t0\t0\t0\t00F0FFFF\t0\t0\t0",
    "wg0\t00000000\t00000000\t0001\t0\t0\t600\t00000000\t0\t0\t0",
    "enp6s18\t00000000\tFE01A8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0",
    "docker0\t000011AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0",
  ].join("\n");
  const ifaces = {
    lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
    "br-2692f6c8b7fb": [{ address: "192.168.32.1", family: "IPv4", internal: false }],
    docker0: [{ address: "172.17.0.1", family: "IPv4", internal: false }],
    enp6s18: [
      { address: "fe80::1", family: "IPv6", internal: false },
      { address: LAN, family: "IPv4", internal: false },
    ],
  } as unknown as Parameters<typeof lanAddressOf>[1];

  test("the up default route with the lowest metric, and its interface's IPv4 address", () => {
    expect(defaultRouteInterface(table)).toBe("enp6s18");
    expect(lanAddressOf(table, ifaces)).toBe(LAN);
  });

  test("no default route, or a down one, is no address", () => {
    expect(lanAddressOf([header, "docker0\t000011AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0"].join("\n"), ifaces)).toBeNull();
    // Flags 0002: a gateway route that isn't up.
    expect(defaultRouteInterface([header, "eth0\t00000000\t0101A8C0\t0002\t0\t0\t0\t00000000\t0\t0\t0"].join("\n"))).toBeNull();
  });
});

describe("which services have a preview, and where", () => {
  test("each addressable service of a ticket's workspace, at <ticket>--<hostname>.<domain>, sorted by host", () => {
    const { served, unserved } = previewRoutesOf(ROUTES, CANDIDATES, sslip);
    expect(unserved).toEqual([]);
    expect(served).toEqual([
      { label: "devhq-12--api", host: "devhq-12--api.192-168-0-10.sslip.io", url: "http://devhq-12--api.192-168-0-10.sslip.io:8580", port: 30002, workspace: "w1", service: "api", ticket: "devhq-12" },
      { label: "devhq-12--web", host: "devhq-12--web.192-168-0-10.sslip.io", url: "http://devhq-12--web.192-168-0-10.sslip.io:8580", port: 30001, workspace: "w1", service: "web", ticket: "devhq-12" },
    ]);
    expect(previewRoutesOf(ROUTES, CANDIDATES, domain).served.map((p) => p.url)).toEqual(["https://devhq-12--api.dev.example.com", "https://devhq-12--web.dev.example.com"]);
  });

  test("a ticket's newest workspace has its previews; an older one's say why; a workspace with no ticket has none", () => {
    const routes = [route("old", "web", 30001), route("new", "web", 30005), route("loose", "web", 30009)];
    const { served, unserved } = previewRoutesOf(routes, [candidate("new", "devhq-12", { web: 30005 }, "2026-11-30T12:00:00Z"), candidate("old", "devhq-12", { web: 30001 }, "2026-11-30T09:00:00Z")], sslip);
    expect(served.map((p) => [p.workspace, p.port])).toEqual([["new", 30005]]);
    expect(unserved).toEqual([{ label: "devhq-12--web", service: "web", workspace: "old", ticket: "devhq-12", why: "devhq-12 has a newer workspace, whose services have its previews." }]);
  });

  test("a label that can't be a hostname, a second service with one label, and devhq's own port have none, each saying why", () => {
    const routes = [
      route("w1", "web", 30001),
      route("w1", "web2", 30003, "web"),
      route("w1", "under_score", 30004),
      route("w1", "x".repeat(60), 30006),
      route("w1", "dash", DEFAULT_PORT),
    ];
    const allocated = [candidate("w1", "devhq-12", Object.fromEntries(routes.map((r) => [r.serviceName, r.port])))];
    const { served, unserved } = previewRoutesOf(routes, allocated, sslip);
    expect(served.map((p) => p.service)).toEqual(["web"]);
    expect(unserved.map((u) => [u.service, u.why.split(":")[0]])).toEqual([
      ["web2", "another service already has devhq-12--web."],
      ["under_score", "its ticket's slug and its hostname don't make a preview's label"],
      ["x".repeat(60), "its ticket's slug and its hostname don't make a preview's label"],
      ["dash", `its port, ${DEFAULT_PORT}, is devhq's own.`],
    ]);
  });
});

describe("the Caddyfile's preview site (golden files)", () => {
  const sites = (setup: PreviewsOn, modules: string[] | null = ["dns.providers.cloudflare", "http.handlers.reverse_proxy"]) =>
    // A token Caddy takes: the token's own holds are previews-review.test.ts's.
    collectPreviews(ROUTES, { setup, candidates: CANDIDATES, modules: () => modules, token: () => null });

  test("without a domain: one plain-http site for every host under the sslip.io name", () => {
    expect(renderCaddyfile(ROUTES, sites(sslip))).toBe(golden("previews-sslip.Caddyfile"));
  });

  test("with one: https, its wildcard certificate through Cloudflare's DNS, the token named and never written", () => {
    const text = renderCaddyfile(ROUTES, sites(domain));
    expect(text).toBe(golden("previews-domain.Caddyfile"));
    expect(text).toContain("dns cloudflare {env.CLOUDFLARE_API_TOKEN}");
  });

  test("with a domain and a Caddy without the Cloudflare module, the site is held: Caddy would refuse the whole file", () => {
    const held = sites(domain, ["http.handlers.reverse_proxy"]);
    expect(held?.held).toEqual({ cause: "module", why: "this Caddy has no Cloudflare DNS module, which the wildcard certificate needs." });
    expect(renderCaddyfile(ROUTES, held)).toBe(golden("previews-held.Caddyfile"));
    expect(sites(domain, null)?.held?.why).toContain("can't ask Caddy whether it has the Cloudflare DNS module");
  });

  test("sslip.io names need no module or token, so neither Caddy nor caddy.env is asked", () => {
    expect(collectPreviews(ROUTES, { setup: sslip, candidates: CANDIDATES, modules: () => { throw new Error("asked"); }, token: () => { throw new Error("asked"); } })?.held).toBeNull();
  });

  test("off: no preview site at all, and the routes as they were", () => {
    expect(collectPreviews(ROUTES, { setup: previewSetupOf(off, LAN), candidates: CANDIDATES })).toBeNull();
    const text = renderCaddyfile(ROUTES, null);
    expect(text).not.toContain("Phone previews");
    expect(text).not.toContain("sslip.io");
    expect(servedPreviews(text).size).toBe(0);
  });

  test("on with no routes yet, the site still answers 404 for every host under the domain", () => {
    const text = renderCaddyfile([], collectPreviews([], { setup: sslip, candidates: [] }));
    expect(text).toContain("# (no addressable services in any workspace)");
    expect(text).toContain("http://*.192-168-0-10.sslip.io:8580 {\n\tbind 192.168.0.10\n");
    expect(text).toContain('respond "devhq has no preview at this address." 404');
  });

  test("the hosts a written Caddyfile serves are read back from it", () => {
    expect([...servedPreviews(golden("previews-domain.Caddyfile"))]).toEqual([["devhq-12--api.dev.example.com", 30002], ["devhq-12--web.dev.example.com", 30001]]);
    expect(servedPreviews(golden("previews-held.Caddyfile")).size).toBe(0);
  });

  test("`caddy list-modules` is read as its module ids", () => {
    expect(modulesIn("admin.api.load\ndns.providers.cloudflare\n\n  Standard modules: 129\n\nhttp.handlers.reverse_proxy\n")).toEqual(["admin.api.load", "dns.providers.cloudflare", "http.handlers.reverse_proxy"]);
  });
});

/**
 * Host routing, as the preview site routes: the handle whose host matcher
 * is the request's, else the site's 404; a host the site doesn't cover is
 * no preview's at all. Read off the rendered text, the way Caddy's
 * Caddyfile adapter reads `@name host` and `handle @name` (checked against
 * Caddy itself below).
 */
function previewRoute(caddyfile: string, host: string): number | 404 | "not a preview host" {
  const site = /^(https?):\/\/\*\.(\S+):\d+ \{$/m.exec(caddyfile);
  if (!site || !host.endsWith(`.${site[2]}`) || host.slice(0, -site[2]!.length - 1).includes(".")) return "not a preview host";
  const named = new RegExp(`^\\t@(\\S+) host ${host.replace(/[.]/g, "\\.")}$`, "m").exec(caddyfile);
  if (!named) return 404;
  const proxy = new RegExp(`^\\thandle @${named[1]} \\{\\n\\t\\treverse_proxy 127\\.0\\.0\\.1:(\\d+)`, "m").exec(caddyfile);
  return Number(proxy![1]);
}

describe("host routing", () => {
  const text = renderCaddyfile(ROUTES, collectPreviews(ROUTES, { setup: sslip, candidates: CANDIDATES }));

  test("a known label reaches its service's port; an unknown one is a 404", () => {
    expect(previewRoute(text, "devhq-12--web.192-168-0-10.sslip.io")).toBe(30001);
    expect(previewRoute(text, "devhq-12--api.192-168-0-10.sslip.io")).toBe(30002);
    expect(previewRoute(text, "devhq-13--web.192-168-0-10.sslip.io")).toBe(404);
    expect(previewRoute(text, "devhq-doctor.192-168-0-10.sslip.io")).toBe(404);
  });

  test("devhq's own hosts are never under the preview site, and nothing reaches devhq's port", () => {
    for (const host of ["localhost", "127.0.0.1", LAN, "dev-server", "web.badge.dev.localhost", "192-168-0-10.sslip.io", "a.b.192-168-0-10.sslip.io"]) {
      expect([host, previewRoute(text, host)]).toEqual([host, "not a preview host"]);
    }
    expect(text).not.toContain(`127.0.0.1:${DEFAULT_PORT}`);
  });

  test("each preview reaches its service as localhost, so a dev server that answers only local hosts (Vite) serves it", () => {
    expect(text).toContain("\t\treverse_proxy 127.0.0.1:30001 {\n\t\t\theader_up Host localhost:30001\n\t\t}");
  });

  // `caddy adapt` only translates: it starts nothing and changes nothing, here under a temp HOME.
  test.skipIf(!Bun.which("caddy"))("Caddy itself reads the site so: host-matched proxies to each port, the Host rewritten, a 404 for the rest; WebSockets pass a plain reverse_proxy", () => {
    const home = tmpDir();
    const file = join(home, "Caddyfile");
    writeFileSync(file, text);
    const r = spawnSync("caddy", ["adapt", "--config", file, "--adapter", "caddyfile"], { encoding: "utf8", cwd: home, env: { PATH: process.env.PATH, HOME: home, XDG_DATA_HOME: join(home, "data"), XDG_CONFIG_HOME: join(home, "config") } });
    expect(r.status).toBe(0);
    const servers = JSON.parse(r.stdout).apps.http.servers as Record<string, { listen: string[]; routes: { match?: { host: string[] }[]; handle: { routes: unknown[] }[] }[] }>;
    const http = Object.values(servers).find((s) => s.listen.includes(`${LAN}:8580`))!;
    const site = http.routes.find((x) => x.match?.[0]?.host.includes("*.192-168-0-10.sslip.io"))!;
    const inner = site.handle[0]!.routes as { match?: { host: string[] }[]; handle: unknown[] }[];
    const said = inner.map((x) => {
      const json = JSON.stringify(x.handle);
      return [x.match?.[0]?.host[0] ?? "*", /"dial":"([^"]+)"/.exec(json)?.[1] ?? /"status_code":(\d+)/.exec(json)?.[1], /"Host":\["([^"]+)"\]/.exec(json)?.[1] ?? null];
    });
    expect(said).toEqual([
      ["devhq-12--api.192-168-0-10.sslip.io", "127.0.0.1:30002", "localhost:30002"],
      ["devhq-12--web.192-168-0-10.sslip.io", "127.0.0.1:30001", "localhost:30001"],
      ["*", "404", null],
    ]);
    // Nothing that would stop an upgrade: no transport of its own, no header taken off.
    expect(JSON.stringify(inner)).not.toContain('"transport"');
    expect(JSON.stringify(inner)).not.toContain('"delete"');
  });
});

describe("a preview is never devhq's origin", () => {
  const served: ServedHosts = { names: new Set(["localhost", "127.0.0.1", "[::1]", "dev-server", LAN]), domain: "dev.localhost", machine: "dev-server" };

  test("no preview host is a name devhq's dashboard answers to, in either mode", () => {
    for (const setup of [sslip, domain]) {
      for (const p of previewRoutesOf(ROUTES, CANDIDATES, setup).served) {
        expect([p.host, isServedHost(p.host, served)]).toEqual([p.host, false]);
        // Its own origin: its own host on the previews' port, never devhq's host and port.
        expect(new URL(p.url).origin).toBe(setup.mode === "sslip" ? `http://${p.host}:8580` : `https://${p.host}`);
      }
    }
  });

  test("devhq's own port is never a preview's, and a domain under base_domain isn't served", () => {
    expect(previewRoutesOf([route("w1", "ui", DEFAULT_PORT)], CANDIDATES, sslip).served).toEqual([]);
    expect(previewSetupOf({ ...off, previews: true, preview_domain: "x.dev.localhost" }, LAN).on).toBe(false);
  });
});

describe("the env, pointed at the previews", () => {
  const byPort = (setup: PreviewsOn) => new Map(previewRoutesOf(ROUTES, CANDIDATES, setup).served.map((p) => [p.port, p.url]));

  test("a loopback URL on a previewed port becomes its preview, path kept, in both modes", () => {
    expect(toPreviewUrls("http://localhost:30002/api/v1", byPort(sslip))).toBe("http://devhq-12--api.192-168-0-10.sslip.io:8580/api/v1");
    expect(toPreviewUrls("http://127.0.0.1:30002", byPort(domain))).toBe("https://devhq-12--api.dev.example.com");
    // A port with no preview, or one that only starts like it, stays on this machine.
    expect(toPreviewUrls("http://localhost:5432 http://localhost:300021", byPort(domain))).toBe("http://localhost:5432 http://localhost:300021");
  });

  test("only the keys browser_env names change, inside a value too (a list of allowed origins)", () => {
    const env = {
      VITE_API_URL: "http://localhost:30002",
      VITE_API_TARGET: "http://localhost:30002",
      CORS_ORIGINS: '["http://localhost:30001","https://meal-plan.example.com"]',
    };
    expect(previewEnv(env, ["VITE_API_URL", "CORS_ORIGINS"], byPort(domain))).toEqual({
      VITE_API_URL: "https://devhq-12--api.dev.example.com",
      VITE_API_TARGET: "http://localhost:30002",
      CORS_ORIGINS: '["https://devhq-12--web.dev.example.com","https://meal-plan.example.com"]',
    });
  });

  test("with previews off (no preview by port) or no browser_env, the env is as resolved", () => {
    const env = { VITE_API_URL: "http://localhost:30002" };
    expect(previewEnv(env, ["VITE_API_URL"], new Map())).toBe(env);
    expect(previewEnv(env, undefined, byPort(sslip))).toBe(env);
  });

  test("a service's env file gets its browser_env pointed at the previews; another service's URLs stay", () => {
    const svc = (over: Partial<ServiceConfig>): ServiceConfig => ({ path: "./web", port: 5173, start: "true", ...over });
    const config: DevhqConfig = {
      project: { name: "cafe", workspaces_dir: "/ws", base_branch: "main", max_workspaces: 3 },
      services: {
        web: svc({ env: { VITE_API_URL: "http://localhost:{{api.port}}", VITE_API_TARGET: "http://localhost:{{api.port}}" }, browser_env: ["VITE_API_URL"] }),
        api: svc({ path: "./api", env: { SELF: "http://localhost:{{port}}" } }),
      },
    };
    const vars = { ports: { web: 30001, api: 30002 }, dotEnvs: { web: {}, api: {} }, previews: byPort(sslip) };
    const values = Object.fromEntries(envOverlays("/checkout", config, vars).flatMap((o) => ("values" in o ? [[o.service, o.values]] : [])));
    expect(values).toEqual({
      web: { VITE_API_URL: "http://devhq-12--api.192-168-0-10.sslip.io:8580", VITE_API_TARGET: "http://localhost:30002" },
      api: { SELF: "http://localhost:30002" },
    });
  });
});

describe("browser_env in devhq.yaml", () => {
  const read = (browserEnv: string) => {
    const repo = tmpDir();
    writeFileSync(
      join(repo, "devhq.yaml"),
      `project:\n  name: cafe\n  workspaces_dir: ./ws\nservices:\n  web:\n    path: ./web\n    port: 5173\n    start: "true"\n    env:\n      VITE_API_URL: "http://localhost:{{api.port}}"\n    browser_env: ${browserEnv}\n  api:\n    path: ./api\n    port: 8000\n    start: "true"\n`,
    );
    return () => readConfig(repo).config.services.web!.browser_env;
  };

  test("lists keys of the service's own env", () => {
    expect(read("[VITE_API_URL]")()).toEqual(["VITE_API_URL"]);
  });

  test("a key its env doesn't set, or a value that isn't a list, is refused, naming the service", () => {
    expect(read("[API_URL]")).toThrow("services.web.browser_env must list keys of its own env.");
    expect(read("VITE_API_URL")).toThrow("services.web.browser_env must list keys of its own env.");
  });
});

describe("previews of registered workspaces", () => {
  let home: string;
  const yaml = (repo: string) =>
    writeFileSync(
      join(repo, "devhq.yaml"),
      "project:\n  name: cafe\n  workspaces_dir: ./ws\nservices:\n  web:\n    path: .\n    port: 5173\n    start: \"true\"\n    addressable: true\n  db:\n    path: .\n    port: 5432\n    start: \"true\"\n",
    );

  beforeEach(() => {
    home = tmpDir();
    setDbPath(join(home, "devhq.db"));
    setCaddyPaths({ caddyfile: join(home, "Caddyfile"), pid: join(home, "caddy.pid"), log: join(home, "caddy.log") });
    setLanAddress(LAN);
  });

  afterEach(() => {
    resetDbPath();
    resetCaddyPaths();
    resetUserConfigPath();
    resetLanAddress();
    cleanupTmpDirs();
  });

  const previewsOn = (extra = "") => {
    const path = join(home, "config.yaml");
    writeFileSync(path, `previews: true\n${extra}`);
    setUserConfigPath(path);
  };

  /** A ticket and a workspace for it, made at `at`. */
  function workspace(repo: string, branch: string, ticket: number | undefined, at: string, port: number) {
    registerWorkspace("cafe", repo, { dir: join(repo, "ws", branch), branch, index: port - 30000, created_at: at, ticket_id: ticket, slug: branch, ports: { web: port } });
    return getWorkspaceByDir(join(repo, "ws", branch))!;
  }

  test("the Caddyfile serves a ticket's newest workspace's addressable services; the env and the pages read the hosts it serves", () => {
    previewsOn();
    const repo = tmpDir();
    yaml(repo);
    const t = createTicket({ title: "Roast-date badge", project: "cafe" });
    const older = workspace(repo, "badge", t.id, "2026-11-30T09:00:00Z", 30001);
    const newer = workspace(repo, "badge-2", t.id, "2026-11-30T12:00:00Z", 30002);
    workspace(repo, "loose", undefined, "2026-11-30T13:00:00Z", 30003);

    expect(previewCandidates().map((c) => [c.uid, c.ticket])).toEqual([[older.uid, t.slug], [newer.uid, t.slug]]);
    const now = caddyfileNow();
    expect(now.previews?.served.map((p) => [p.host, p.port])).toEqual([[`${t.slug}--web.192-168-0-10.sslip.io`, 30002]]);
    writeCaddyfile(now.text);

    const routesOf = (ws: typeof newer) => routesForWorkspace(ws, { web: { path: ".", port: 5173, start: "true", addressable: true } }, ws.ports ?? {});
    expect(caddyfilePreviews(newer, routesOf(newer)).map((p) => p.url)).toEqual([`http://${t.slug}--web.192-168-0-10.sslip.io:8580`]);
    expect(caddyfilePreviews(older, routesOf(older))).toEqual([]);

    // The pages offer it only while devhq's Caddy runs.
    expect(livePreviews(newer, routesOf(newer))).toEqual([]);
    writeCaddyPid(process.pid);
    expect(livePreviews(newer, routesOf(newer)).map((p) => p.service)).toEqual(["web"]);

    // A host Caddy wasn't given is never offered: the Caddyfile on disk is what counts.
    writeCaddyfile(renderCaddyfile(now.routes, null));
    expect(livePreviews(newer, routesOf(newer))).toEqual([]);
  });

  test("off, or another machine's workspace, has none; the Caddyfile is as before", () => {
    const repo = tmpDir();
    yaml(repo);
    const t = createTicket({ title: "Badge", project: "cafe" });
    const ws = workspace(repo, "badge", t.id, "2026-11-30T09:00:00Z", 30001);
    expect(caddyfileNow().previews).toBeNull();
    expect(caddyfileNow().text).not.toContain("Phone previews");
    previewsOn();
    writeCaddyfile(caddyfileNow().text);
    expect(readCaddyfile()).toContain(`@${t.slug}--web host`);
    const routes = routesForWorkspace(ws, { web: { path: ".", port: 5173, start: "true", addressable: true } }, { web: 30001 });
    expect(caddyfilePreviews({ ...ws, machine: "win-desk" }, routes)).toEqual([]);
    expect(caddyfilePreviews({ ...ws, ticket_id: null }, routes)).toEqual([]);
  });
});
