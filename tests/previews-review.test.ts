/**
 * The S4-I review's findings (impl/review-s4i-gemini.txt), each reproduced
 * here before it was fixed, and decision #39 (devhq's Caddy never needs
 * port 80). Static fixtures and temp homes; Caddy itself is only asked to
 * `adapt` or `validate`, never run.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import {
  caddyfileNow,
  caddyfilePreviews,
  collectPreviews,
  renderCaddyfile,
  resetCaddyPaths,
  routesForWorkspace,
  setCaddyPaths,
  writeCaddyfile,
  type ServiceRoute,
  type WorkspaceRoute,
} from "../src/core/caddy";
import { resetDbPath, setDbPath } from "../src/core/db";
import { checkCaddy, checkHostnames, checkPreviews, type CaddyFacts, type DataFacts, type Fact, type PreviewFacts } from "../src/core/doctor";
import { parseGetent, readPreviews } from "../src/core/doctor-facts";
import { caddyEnvPath, cloudflareTokenProblem, parseCaddyEnv, previewLabel, previewRoutesOf, previewSetupOf, RESERVED_PORTS, resetLanAddress, setLanAddress, toPreviewUrls, type PreviewCandidate, type PreviewsOn } from "../src/core/previews";
import { CADDY_ADMIN_PORT } from "../src/core/ports";
import { registerProject, registerWorkspace } from "../src/core/registry";
import { createTicket } from "../src/core/tickets";
import { loadUserConfig, resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { getWorkspaceByDir } from "../src/core/workspaces";
import type { VerbContext } from "../src/core/verbs";
import { callVerb } from "./verb-call";
import { createWorkspace } from "../src/core/workspace-create";
import { DevhqError } from "../src/ui";
import { isServedHost, type ServedHosts } from "../src/server/guard";
import { setupE2E } from "./e2e-helpers";
import { setupWorld, teardownWorld, type World } from "./workspace-fixtures";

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
const candidate = (uid: string, ticket: string, ports: Record<string, number>, created_at = "2026-11-30T10:00:00Z", index = 1): PreviewCandidate =>
  ({ uid, ticket, created_at, index, ports }) as PreviewCandidate;

/** `caddy adapt` under a temp HOME: it translates and starts nothing. Its servers, or the error. */
function adapt(text: string): { servers: Record<string, { listen: string[]; routes: unknown[]; automatic_https?: { disable_redirects?: boolean } }> } | { error: string } {
  const home = tmpDir();
  const file = join(home, "Caddyfile");
  writeFileSync(file, text);
  const r = spawnSync("caddy", ["adapt", "--config", file, "--adapter", "caddyfile"], {
    encoding: "utf8",
    cwd: home,
    env: { PATH: process.env.PATH, HOME: home, XDG_DATA_HOME: join(home, "data"), XDG_CONFIG_HOME: join(home, "config") },
  });
  if (r.status !== 0) return { error: r.stderr };
  return { servers: JSON.parse(r.stdout).apps?.http?.servers ?? {} };
}
const hasCaddy = Bun.which("caddy") !== null;

afterEach(() => cleanupTmpDirs());

// ── the doctor fixtures the tests above use ──

const ok = <T>(value: T): Fact<T> => ({ ok: true, value });

function previewFacts(setup: PreviewsOn, over: Partial<PreviewFacts> = {}): Fact<PreviewFacts> {
  return ok({
    setup,
    token: { path: "/h/.devhq/caddy.env", mode: 0o600, problem: null },
    probeHost: `devhq-doctor.${setup.domain}`,
    dns: ok([LAN]),
    probe: ok({ status: 404, body: "devhq has no preview at this address." }),
    ...over,
  } as PreviewFacts);
}

const dataWith = (setup: PreviewsOn): Fact<DataFacts> =>
  ok({ projects: [], workspaces: [], devices: [], routes: [], previews: { setup, served: [], unserved: [], held: null }, domain: "dev.localhost", caddyfile: "" } as unknown as DataFacts);

const caddyFacts = (): Fact<CaddyFacts> => ok({ binary: { path: "/usr/bin/caddy", version: "v2.11.2" }, pid: 4242, caddyfile: { path: "/h/.devhq/Caddyfile", content: ok(null) } });

// ── A ledger in a temp home: the registry, devhq.yaml and the Caddyfile on disk ──

function ledgerHome() {
  const home = tmpDir();
  setDbPath(join(home, "devhq.db"));
  setCaddyPaths({ caddyfile: join(home, "Caddyfile"), pid: join(home, "caddy.pid"), log: join(home, "caddy.log") });
  setLanAddress(LAN);
  const config = (text: string) => {
    const path = join(home, "config.yaml");
    writeFileSync(path, text);
    setUserConfigPath(path);
  };
  /** A project whose devhq.yaml has one addressable service, `service`, with `hostname`. */
  const project = (name: string, service: string, hostname?: string): string => {
    const repo = join(home, name);
    mkdirSync(repo, { recursive: true });
    writeFileSync(
      join(repo, "devhq.yaml"),
      `project:\n  name: ${name}\n  workspaces_dir: ./ws\nservices:\n  ${service}:\n    path: .\n    port: 5173\n    start: "true"\n    addressable: true\n${hostname ? `    hostname: ${hostname}\n` : ""}`,
    );
    registerProject(name, repo);
    return repo;
  };
  const workspace = (projectName: string, repo: string, branch: string, ticket: number, at: string, ports: Record<string, number>) => {
    registerWorkspace(projectName, repo, { dir: join(repo, "ws", branch), branch, index: 1, created_at: at, ticket_id: ticket, slug: branch, ports });
    return getWorkspaceByDir(join(repo, "ws", branch))!;
  };
  return { home, config, project, workspace };
}

function leaveLedgerHome(): void {
  resetDbPath();
  resetCaddyPaths();
  resetUserConfigPath();
  resetLanAddress();
}

const verbCtx = { actor: "you", actorRef: null, cwd: null, interactive: null, now: () => 1_800_000_000_000 } as unknown as VerbContext;

/** A home whose ledger has a ticket with a workspace serving `web`, previews on, and its Caddyfile written, for a devhq run at the command line. */
function seededE2E() {
  const e = setupE2E({ lan: LAN });
  const dir = join(e.home, ".devhq");
  mkdirSync(dir, { recursive: true });
  setDbPath(join(dir, "devhq.db"));
  setUserConfigPath(join(dir, "config.yaml"));
  setCaddyPaths({ caddyfile: join(dir, "Caddyfile"), pid: join(dir, "caddy.pid"), log: join(dir, "caddy.log") });
  setLanAddress(LAN);
  writeFileSync(join(dir, "config.yaml"), "previews: true\n");
  const repo = join(e.home, "cafe");
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "devhq.yaml"), `project:\n  name: cafe\n  workspaces_dir: ./ws\nservices:\n  web:\n    path: .\n    port: 5173\n    start: "true"\n    addressable: true\n`);
  registerProject("cafe", repo);
  const t = createTicket({ title: "Badge", project: "cafe" });
  registerWorkspace("cafe", repo, { dir: join(repo, "ws", "badge"), branch: "badge", index: 1, created_at: "2026-11-30T09:00:00Z", ticket_id: t.id, slug: "badge", ports: { web: 30001 } });
  writeCaddyfile(caddyfileNow().text);
  // Its preview's host matcher, whatever the label's separator.
  const host = `\t@${t.slug}-`;
  expect(readFileSync(join(dir, "Caddyfile"), "utf8")).toContain(host);
  return { e, dir, t, host };
}

/** A stand-in caddy, first on PATH: it records its arguments and environment and exits. */
function standinCaddy(home: string): { path: string; args: string; env: string } {
  const bin = join(home, "standin-bin");
  mkdirSync(bin, { recursive: true });
  const args = join(home, "caddy-args");
  const env = join(home, "caddy-env");
  writeFileSync(
    join(bin, "caddy"),
    `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(args + ".tmp")} && mv ${JSON.stringify(args + ".tmp")} ${JSON.stringify(args)}\nenv > ${JSON.stringify(env + ".tmp")} && mv ${JSON.stringify(env + ".tmp")} ${JSON.stringify(env)}\nexit 0\n`,
    { mode: 0o755 },
  );
  return { path: `${bin}:${process.env.PATH}`, args, env };
}

// ── #1 (critical): nothing devhq writes into the Caddyfile can break out of its place ──

describe("review #1: no Caddyfile injection", () => {
  const EVIL_SERVICE = 'api\nhttp://evil.local:8080 {\n\trespond "{env.CLOUDFLARE_API_TOKEN}" 200\n}\n#';
  const EVIL_TICKET = "devhq-12\nhttp://evil.local:8081 {\n\trespond hi\n}\n#";
  const EVIL_PORT = '30002\n\t\trespond "{env.CLOUDFLARE_API_TOKEN}" 200\n#';
  /** Lines that open a site devhq never writes: a breakout. */
  const injected = (text: string) => text.split("\n").filter((l) => /evil\.local|respond "\{env\./.test(l) && !l.startsWith("#"));

  test("a service name with newlines, sent to the unserved comments, writes nothing but a comment", () => {
    const routes = [route("w1", "web", 30001), route("w1", EVIL_SERVICE, 30002, "web")];
    const text = renderCaddyfile(routes, collectPreviews(routes, { setup: sslip, candidates: [candidate("w1", "devhq-12", { web: 30001, [EVIL_SERVICE]: 30002 })] }));
    expect(injected(text)).toEqual([]);
  });

  test("a ticket slug with newlines writes nothing but a comment", () => {
    const routes = [route("w1", "web", 30001)];
    const text = renderCaddyfile(routes, collectPreviews(routes, { setup: sslip, candidates: [candidate("w1", EVIL_TICKET, { web: 30001 })] }));
    expect(injected(text)).toEqual([]);
  });

  test("a port that is a string, in a preview or a workspace route, is never written", () => {
    const routes = [route("w1", "web", EVIL_PORT as unknown as number)];
    const text = renderCaddyfile(routes, collectPreviews(routes, { setup: sslip, candidates: [candidate("w1", "devhq-12", { web: EVIL_PORT as unknown as number })] }));
    expect(injected(text)).toEqual([]);
  });

  test("a hostname with newlines in a workspace route is never written", () => {
    const evil: ServiceRoute = { workspaceSlug: "badge", serviceName: "web", hostname: 'web {\n\trespond "{env.CLOUDFLARE_API_TOKEN}" 200\n}\nhttp://evil.local:8082 {\n\trespond hi\n}\nhttps://x', port: 30001 };
    expect(injected(renderCaddyfile([evil]))).toEqual([]);
    const repeated: ServiceRoute = { ...evil, hostname: "web", serviceName: EVIL_SERVICE };
    expect(injected(renderCaddyfile([{ ...evil, hostname: "web" }, repeated]))).toEqual([]);
  });

  test("doctor names a route left out of the Caddyfile, its values as JSON so a line break shows", () => {
    const evil = route("w1", "web", 30001, "web\nhttp://evil.local {");
    const r = checkHostnames(ok({ projects: [{ name: "cafe", repo: "/r/cafe" }], workspaces: [], devices: [], routes: [evil, route("w1", "api", 30002)], previews: null, domain: "dev.localhost", caddyfile: "" } as unknown as DataFacts));
    expect(r.state).toBe("failed");
    expect(r.detail).toBe(`cafe/badge's service "web": its host "web\\nhttp://evil.local {.badge.dev.localhost" or port 30001 can't be written into a Caddyfile, so it isn't served.`);
    expect(r.fix).toContain('Give "web" in /r/cafe/devhq.yaml a hostname of letters, digits and dashes, and a port that is a number.');
    expect(renderCaddyfile([evil])).toContain("# not served: 1 route whose host or port can't be written into a Caddyfile (devhq doctor names them).");
  });

  test.skipIf(!hasCaddy)("Caddy reads the file written for the review's devhq.yaml with no site but devhq's", () => {
    const routes = [route("w1", "web", 30001), route("w1", EVIL_SERVICE, 30002, "web")];
    const text = renderCaddyfile(routes, collectPreviews(routes, { setup: sslip, candidates: [candidate("w1", "devhq-12", { web: 30001, [EVIL_SERVICE]: 30002 })] }));
    const read = adapt(text);
    expect("servers" in read).toBe(true);
    expect(JSON.stringify(read)).not.toContain("evil.local");
  });
});

// ── #2: a preview reaches only its service's allocated port ──

describe("review #2: a preview proxies only to the port devhq allocated that service", () => {
  test("Caddy's admin API, and devhq's port given as a string, are never a preview's", () => {
    const admin = previewRoutesOf([route("w1", "web", 2019)], [candidate("w1", "devhq-12", { web: 2019 })], sslip);
    expect(admin.served).toEqual([]);
    const dash = previewRoutesOf([route("w1", "web", "8558" as unknown as number)], [candidate("w1", "devhq-12", { web: 30001 })], sslip);
    expect(dash.served).toEqual([]);
  });

  test("a port the workspace's allocation doesn't give that service (devhq.yaml's, or its .env's) has no preview", () => {
    const { served, unserved } = previewRoutesOf([route("w1", "web", 30001), route("w1", "api", 3000)], [candidate("w1", "devhq-12", { web: 30001 })], sslip);
    expect(served.map((p) => p.service)).toEqual(["web"]);
    expect(unserved.map((u) => u.service)).toEqual(["api"]);
  });

  test("a port devhq's own (its dashboard's, Caddy's admin API's) has none, even when allocated", () => {
    for (const port of [8558, 2019]) {
      const { served, unserved } = previewRoutesOf([route("w1", "web", port)], [candidate("w1", "devhq-12", { web: port })], sslip);
      expect([served, unserved.map((u) => u.why)]).toEqual([[], [`its port, ${port}, is devhq's own.`]]);
    }
  });

  test("the Caddyfile's admin API and the reserved ports are one number", () => {
    expect(renderCaddyfile([])).toContain(`\tadmin localhost:${CADDY_ADMIN_PORT}\n`);
    expect(RESERVED_PORTS.has(CADDY_ADMIN_PORT)).toBe(true);
  });

  describe("registered workspaces", () => {
    let l: ReturnType<typeof ledgerHome>;
    beforeEach(() => {
      l = ledgerHome();
    });
    afterEach(() => leaveLedgerHome());

    test("a service made addressable after its workspace was, so with no allocation, has no preview at devhq.yaml's port", () => {
      l.config("previews: true\n");
      const repo = l.project("cafe", "web");
      const t = createTicket({ title: "Badge", project: "cafe" });
      // The workspace was made before web was addressable: nothing allocated.
      l.workspace("cafe", repo, "a", t.id, "2026-11-30T09:00:00Z", {});
      const now = caddyfileNow();
      expect(now.routes.map((r) => r.port)).toEqual([5173]);
      expect(now.previews?.served).toEqual([]);
      expect(now.text).not.toContain("127.0.0.1:5173 {\n\t\t\theader_up");
    });
  });
});

// ── #3: home only ──

describe("review #3: previews are bound to the LAN address, and only a private one", () => {
  test("the preview site binds the LAN address alone", () => {
    const text = renderCaddyfile([], collectPreviews([], { setup: sslip, candidates: [] }));
    expect(text).toContain(`\tbind ${LAN}\n`);
  });

  test.skipIf(!hasCaddy)("Caddy listens for previews on the LAN address only, never every interface", () => {
    const read = adapt(renderCaddyfile([], collectPreviews([], { setup: sslip, candidates: [] })));
    expect("servers" in read && Object.values(read.servers).flatMap((s) => s.listen)).toEqual([`${LAN}:8580`]);
  });

  test("with a domain too, the LAN address must be known and private", () => {
    expect(previewSetupOf({ ...off, previews: true, preview_domain: "dev.example.com" }, "203.0.113.10").on).toBe(false);
    expect(previewSetupOf({ ...off, previews: true, preview_domain: "dev.example.com" }, null).on).toBe(false);
  });

  test("doctor fails a preview host that also resolves to another address, a public one above all, and says where they are served", () => {
    const r = checkPreviews(previewFacts(domain, { dns: ok([LAN, "203.0.113.9", "2001:db8::1"]) }), dataWith(domain), caddyFacts(), ok([]));
    expect(r.state).toBe("failed");
    expect(r.detail).toContain(`Served on this machine's address on the home network alone: ${LAN}:443.`);
    expect(r.detail).toContain(`devhq-doctor.dev.example.com resolves to ${LAN}, 203.0.113.9, 2001:db8::1 here: to ${LAN}, and to 203.0.113.9, 2001:db8::1 besides, so a phone may go there instead, and 203.0.113.9, 2001:db8::1 are outside the house.`);
    expect(r.fix).toContain(`leave *.dev.example.com one DNS record, type A, content ${LAN}, DNS only (not proxied), and remove every other A or AAAA record for it`);
    expect(checkPreviews(previewFacts(domain), dataWith(domain), caddyFacts(), ok([])).state).toBe("passed");
  });

  test("doctor's resolver answer keeps IPv6 addresses", () => {
    expect(parseGetent("2001:db8::1    STREAM devhq-doctor.dev.example.com\n192.168.0.10    STREAM \n")).toEqual(["2001:db8::1", "192.168.0.10"]);
  });
});

// ── #39: port 80 stays ntfy's ──

describe("decision #39: devhq's Caddy never needs port 80", () => {
  test("no http-to-https redirects, so no listener on port 80", () => {
    expect(renderCaddyfile([route("w1", "web", 30001)])).toContain("\tauto_https disable_redirects\n");
  });

  test.skipIf(!hasCaddy)("Caddy reads every server devhq writes with its redirects off, and none on port 80", () => {
    const routes = [route("w1", "web", 30001)];
    const read = adapt(renderCaddyfile(routes, collectPreviews(routes, { setup: sslip, candidates: [candidate("w1", "devhq-12", { web: 30001 })] })));
    expect("servers" in read).toBe(true);
    if (!("servers" in read)) return;
    for (const s of Object.values(read.servers)) {
      expect(s.listen.some((l) => l.endsWith(":80"))).toBe(false);
      expect(s.automatic_https?.disable_redirects).toBe(true);
    }
  });

  test("sslip.io previews have a port of their own, which their URL carries", () => {
    expect(sslip.port).not.toBe(80);
    const [p] = previewRoutesOf([route("w1", "web", 30001)], [candidate("w1", "devhq-12", { web: 30001 })], sslip).served;
    expect(p!.url).toEndWith(`:${sslip.port}`);
  });

  test("devhq daemon start writes the Caddyfile devhq would write now over one an older devhq left, which asked for port 80", () => {
    const e = setupE2E();
    const caddy = standinCaddy(e.home);
    mkdirSync(join(e.home, ".devhq"), { recursive: true });
    const older = "{\n\tlocal_certs\n}\n\nhttps://web.badge.dev.localhost {\n\ttls internal\n\treverse_proxy 127.0.0.1:30001\n}\n";
    writeFileSync(join(e.home, ".devhq", "Caddyfile"), older);
    const r = e.run(["daemon", "start"], { env: { PATH: caddy.path } });
    expect(r.status).toBe(0);
    expect(readFileSync(join(e.home, ".devhq", "Caddyfile"), "utf8")).toContain("\tauto_https disable_redirects\n");
  });

  test("preview_port in config.yaml: absent is the mode's own, a number is kept, anything else is refused, never read as another", () => {
    const home = tmpDir();
    const read = (text: string) => {
      writeFileSync(join(home, "config.yaml"), text);
      setUserConfigPath(join(home, "config.yaml"));
      return loadUserConfig().preview_port;
    };
    try {
      expect(read("previews: true\n")).toBeNull();
      expect(read("preview_port: 9443\n")).toBe(9443);
      expect(read('preview_port: "9443"\n')).toBeNaN();
      const s = previewSetupOf({ ...off, previews: true, preview_port: Number.NaN }, LAN);
      expect(s.on === false && s.why).toStartWith("preview_port in config.yaml isn't a port previews can have");
    } finally {
      resetUserConfigPath();
    }
  });

  test("doctor no longer asks for port 80 to be freed", () => {
    const facts: Fact<CaddyFacts> = ok({ binary: { path: "/usr/bin/caddy", version: "v2.11.2" }, pid: null, caddyfile: { path: "/h/Caddyfile", content: ok(null) } });
    const data = ok({ projects: [], workspaces: [], devices: [], routes: [route("w1", "web", 30001)], previews: null, domain: "dev.localhost", caddyfile: "" } as unknown as DataFacts);
    const r = checkCaddy(facts, data, ok([{ address: "*", port: 80, processes: [] }]));
    expect(r.detail).not.toContain("Port 80");
  });
});

// ── #4: one reading of a label ──

describe("review #4: a preview's label reads one way", () => {
  test("a ticket whose org has a dash and a service whose name starts with a number don't share a label", () => {
    expect(previewLabel("devhq-1", "2-api")).not.toBe(previewLabel("devhq-1-2", "api"));
    expect([previewLabel("devhq-1", "2-api"), previewLabel("devhq-1-2", "api")]).toEqual(["devhq-1--2-api", "devhq-1-2--api"]);
  });

  test("a slug or a hostname with two dashes in a row, which would read two ways, has no preview", () => {
    for (const [ticket, hostname] of [["my--org-1", "web"], ["devhq-1", "web--api"], ["devhq-1", "-web"], ["devhq-1", "web-"]]) {
      const { served, unserved } = previewRoutesOf([route("w1", "web", 30001, hostname)], [candidate("w1", ticket, { web: 30001 })], sslip);
      expect([ticket, hostname, served.length, unserved.length]).toEqual([ticket, hostname, 0, 1]);
    }
  });

  describe("registered workspaces", () => {
    let l: ReturnType<typeof ledgerHome>;
    beforeEach(() => {
      l = ledgerHome();
    });
    afterEach(() => leaveLedgerHome());

    test("A: two tickets whose labels read alike: each workspace's env reaches its own service, never the other's", () => {
      l.config("previews: true\norg: x\n");
      const one = l.project("one", "web", "2-api");
      const two = l.project("two", "api");
      const first = createTicket({ title: "First", project: "one" });
      l.config("previews: true\norg: x-1\n");
      const second = createTicket({ title: "Second", project: "two" });
      expect([first.slug, second.slug]).toEqual(["x-1", "x-1-2"]);
      const ws1 = l.workspace("one", one, "a", first.id, "2026-11-30T09:00:00Z", { web: 30001 });
      const ws2 = l.workspace("two", two, "b", second.id, "2026-11-30T10:00:00Z", { api: 30002 });
      writeCaddyfile(caddyfileNow().text);
      const svc = { path: ".", port: 5173, start: "true", addressable: true };
      const mine = caddyfilePreviews(ws2, routesForWorkspace(ws2, { api: svc }, { api: 30002 }));
      // Whatever ws2's preview is, it is its own port's.
      expect(mine.every((p) => p.port === 30002)).toBe(true);
      const text = readFileSync(join(l.home, "Caddyfile"), "utf8");
      for (const p of mine) expect(text).toContain(`host ${p.host}\n\thandle @${p.label} {\n\t\treverse_proxy 127.0.0.1:30002`);
      expect(caddyfilePreviews(ws1, routesForWorkspace(ws1, { web: { ...svc, hostname: "2-api" } }, { web: 30001 })).map((p) => p.port)).toEqual([30001]);
    });

    test("B: a host the Caddyfile on disk sends to another port isn't this workspace's preview", () => {
      l.config("previews: true\n");
      const repo = l.project("cafe", "api");
      const t = createTicket({ title: "Badge", project: "cafe" });
      const ws = l.workspace("cafe", repo, "a", t.id, "2026-11-30T09:00:00Z", { api: 30001 });
      writeCaddyfile(caddyfileNow().text);
      const svc = { path: ".", port: 5173, start: "true", addressable: true };
      expect(caddyfilePreviews(ws, routesForWorkspace(ws, { api: svc }, { api: 30001 })).map((p) => p.port)).toEqual([30001]);
      // The Caddyfile on disk sends its host to another port (written before the port changed, and not yet rewritten).
      writeCaddyfile(caddyfileNow().text.replace("reverse_proxy 127.0.0.1:30001 {", "reverse_proxy 127.0.0.1:30009 {"));
      expect(caddyfilePreviews(ws, routesForWorkspace(ws, { api: svc }, { api: 30001 }))).toEqual([]);
    });
  });
});

// ── #5: never one of devhq's own names ──

describe("review #5: a preview is never a name devhq's dashboard answers to", () => {
  test("sslip.io names under base_domain are refused too", () => {
    for (const base of ["192-168-0-10.sslip.io", "sslip.io", "io"]) {
      const s = previewSetupOf({ ...off, previews: true, base_domain: base }, LAN);
      expect([base, s.on, s.on === false && s.cause]).toEqual([base, false, "base_domain"]);
    }
  });

  test("a trailing dot or capitals on base_domain don't hide that the preview domain is under it", () => {
    for (const base of ["dev.example.com.", "Example.COM", "example.com."]) {
      const s = previewSetupOf({ ...off, previews: true, preview_domain: "dev.example.com", base_domain: base }, LAN);
      expect([base, s.on, s.on === false && s.cause]).toEqual([base, false, "preview_domain"]);
    }
    // A domain beside base_domain, or above it, is no name the dashboard answers to.
    expect(previewSetupOf({ ...off, previews: true, preview_domain: "example.com", base_domain: "dev.example.com" }, LAN).on).toBe(true);
  });

  test("doctor says which setting to change", () => {
    const s = previewSetupOf({ ...off, previews: true, base_domain: "sslip.io" }, LAN);
    const r = checkPreviews(ok({ setup: s, token: { path: "/h/.devhq/caddy.env", mode: null, problem: null }, probeHost: null, dns: null, probe: null } as unknown as PreviewFacts), ok({} as DataFacts), caddyFacts(), ok([]));
    expect(r.state).toBe("failed");
    expect(r.detail).toBe("On in config.yaml, but not served: Their sslip.io name, 192-168-0-10.sslip.io, is under base_domain (sslip.io), whose names devhq's own dashboard answers to: a preview must never be one of them.");
    expect(r.fix).toStartWith("Set base_domain in ~/.devhq/config.yaml to a domain the previews aren't under");
  });

  test("no preview host is a name the dashboard's guard serves, whatever base_domain says", () => {
    for (const base of ["dev.localhost", "example.com", "dev.example.com.", "sslip.io"]) {
      for (const preview_domain of ["", "dev.example.com"]) {
        const s = previewSetupOf({ ...off, previews: true, preview_domain, base_domain: base }, LAN);
        if (!s.on) continue;
        const [p] = previewRoutesOf([route("w1", "web", 30001)], [candidate("w1", "devhq-12", { web: 30001 })], s).served;
        const served: ServedHosts = { names: new Set(["localhost", "127.0.0.1", LAN]), domain: base.toLowerCase(), machine: "devbox" };
        expect([base, preview_domain, isServedHost(p!.host, served), isServedHost(`${p!.host}.`, served)]).toEqual([base, preview_domain, false, false]);
      }
    }
  });

  describe("a later config set --base_domain", () => {
    let world: World;
    beforeEach(() => {
      world = setupWorld();
      setLanAddress(LAN);
    });
    afterEach(() => {
      resetLanAddress();
      teardownWorld();
    });

    test("base_domain can't be set to one the previews are under; one beside them can", async () => {
      writeFileSync(join(world.dir, "user-config.yaml"), "previews: true\npreview_domain: dev.example.com\n");
      for (const base of ["example.com", "dev.example.com"]) {
        const err = await callVerb({ verb: "config.set", args: { base_domain: base } }, verbCtx).then(() => null, (e: unknown) => e);
        expect(err).toBeInstanceOf(DevhqError);
        expect([(err as DevhqError).code, (err as DevhqError).detail?.field]).toEqual(["SETTING_INVALID", "base_domain"]);
      }
      expect(readFileSync(join(world.dir, "user-config.yaml"), "utf8")).not.toContain("base_domain");
      await callVerb({ verb: "config.set", args: { base_domain: "other.example.com" } }, verbCtx);
      expect(readFileSync(join(world.dir, "user-config.yaml"), "utf8")).toContain("base_domain: other.example.com");
    });

    test("without a domain, base_domain can't take in the sslip.io name", async () => {
      writeFileSync(join(world.dir, "user-config.yaml"), "previews: true\n");
      const err = await callVerb({ verb: "config.set", args: { base_domain: "sslip.io" } }, verbCtx).then(() => null, (e: unknown) => e);
      expect((err as DevhqError).code).toBe("SETTING_INVALID");
    });
  });
});

// ── #6: no stale routes ──

describe("review #6: no stale preview routes", () => {
  describe("in the ledger", () => {
    let world: World;
    beforeEach(() => {
      world = setupWorld();
      setLanAddress(LAN);
    });
    afterEach(() => {
      resetLanAddress();
      teardownWorld();
    });

    test("archiving a project takes its previews out of the Caddyfile; unarchiving brings them back", async () => {
      writeFileSync(join(world.dir, "user-config.yaml"), "previews: true\n");
      const { repo, config } = world.project("hearth");
      const made = await createWorkspace({ projectRoot: repo, config, branch: "feat", layout: "folder", newTicketTitle: "Badge" });
      // Its preview's host matcher, whatever the label's separator.
      const host = `\t@${made.ticket!.slug}-`;
      expect(readFileSync(world.caddyfile, "utf8")).toContain(host);
      await callVerb({ verb: "project.archive", args: { name: "hearth" } }, verbCtx);
      expect(readFileSync(world.caddyfile, "utf8")).not.toContain(host);
      await callVerb({ verb: "project.unarchive", args: { name: "hearth" } }, verbCtx);
      expect(readFileSync(world.caddyfile, "utf8")).toContain(host);
    });

    test("a new base_domain rewrites the Caddyfile, every route's host with it", async () => {
      const { repo, config } = world.project("hearth");
      await createWorkspace({ projectRoot: repo, config, branch: "feat", layout: "folder" });
      expect(readFileSync(world.caddyfile, "utf8")).toContain(".dev.localhost {");
      await callVerb({ verb: "config.set", args: { base_domain: "box.test" } }, verbCtx);
      const text = readFileSync(world.caddyfile, "utf8");
      expect(text).toContain(".box.test {");
      expect(text).not.toContain(".dev.localhost {");
    });

    test("a ticket's newer workspace with no addressable service takes the older one's previews away", async () => {
      writeFileSync(join(world.dir, "user-config.yaml"), "previews: true\n");
      const web = world.project("hearth");
      const made = await createWorkspace({ projectRoot: web.repo, config: web.config, branch: "feat", layout: "folder", newTicketTitle: "Badge" });
      // Its preview's host matcher, whatever the label's separator.
      const host = `\t@${made.ticket!.slug}-`;
      expect(readFileSync(world.caddyfile, "utf8")).toContain(host);
      const quiet = world.project("quiet", { services: "  job:\n    path: .\n    start: bun start\n    port: 4000\n" });
      await createWorkspace({ projectRoot: quiet.repo, config: quiet.config, branch: "feat2", layout: "folder", ticketId: made.ticket!.id });
      expect(readFileSync(world.caddyfile, "utf8")).not.toContain(host);
    });
  });

  describe("at the command line", () => {
    afterEach(() => leaveLedgerHome());

    test("deleting a ticket takes its previews out of the Caddyfile", () => {
      const { e, dir, t, host } = seededE2E();
      const r = e.run(["ticket", "rm", t.slug, "-y"]);
      expect(r.status).toBe(0);
      expect(readFileSync(join(dir, "Caddyfile"), "utf8")).not.toContain(host);
    });

    test("devhq projects rm (archive) takes its previews out of the Caddyfile", () => {
      const { e, dir, host } = seededE2E();
      const r = e.run(["projects", "rm", "cafe"], { input: "y\n" });
      expect(r.status).toBe(0);
      expect(readFileSync(join(dir, "Caddyfile"), "utf8")).not.toContain(host);
    });
  });
});

// ── #7: WebSocket URLs ──

describe("review #7: browser_env's WebSocket and other loopback spellings are pointed at the previews", () => {
  const byPort = new Map([[30002, "https://devhq-12--api.dev.example.com"]]);
  test("ws:// becomes wss:// on an https preview; HTTP://LOCALHOST and [::1] are loopback too", () => {
    expect(toPreviewUrls("ws://localhost:30002/ws", byPort)).toBe("wss://devhq-12--api.dev.example.com/ws");
    expect(toPreviewUrls("wss://127.0.0.1:30002/ws", byPort)).toBe("wss://devhq-12--api.dev.example.com/ws");
    expect(toPreviewUrls("HTTP://LOCALHOST:30002/x", byPort)).toBe("https://devhq-12--api.dev.example.com/x");
    expect(toPreviewUrls("http://[::1]:30002", byPort)).toBe("https://devhq-12--api.dev.example.com");
  });

  test("on an http preview with a port of its own, ws:// stays ws:// and keeps the port", () => {
    const sslipByPort = new Map(previewRoutesOf([route("w1", "api", 30002)], [candidate("w1", "devhq-12", { api: 30002 })], sslip).served.map((p) => [p.port, p.url]));
    expect(toPreviewUrls("ws://localhost:30002/hmr", sslipByPort)).toBe("ws://devhq-12--api.192-168-0-10.sslip.io:8580/hmr");
    // A port with no preview, a longer port, or another host is left as it was.
    expect(toPreviewUrls("ws://localhost:5432 ws://localhost:300021 ws://example.com:30002", sslipByPort)).toBe("ws://localhost:5432 ws://localhost:300021 ws://example.com:30002");
  });
});

// ── #8: caddy.env read as Caddy reads it ──

/** What `caddy adapt --envfile` makes of `text`: the token's value, or that Caddy refused the file. */
function caddyReads(text: string): { value: string } | { refused: true } {
  const home = tmpDir();
  writeFileSync(join(home, "caddy.env"), text);
  writeFileSync(join(home, "Caddyfile"), ":1 {\n\trespond `{$CLOUDFLARE_API_TOKEN}` 200\n}\n");
  const r = spawnSync("caddy", ["adapt", "--config", join(home, "Caddyfile"), "--adapter", "caddyfile", "--envfile", join(home, "caddy.env")], {
    encoding: "utf8",
    cwd: home,
    env: { PATH: process.env.PATH, HOME: home, XDG_DATA_HOME: join(home, "data"), XDG_CONFIG_HOME: join(home, "config") },
  });
  if (r.status !== 0) return { refused: true };
  const body = /"body":("(?:[^"\\]|\\.)*")/.exec(r.stdout);
  return { value: body ? (JSON.parse(body[1]!) as string) : "" };
}

describe("review #8: caddy.env as Caddy reads it", () => {
  /** caddy.env texts Caddy reads one way or another: devhq must read each the same. */
  const TEXTS = [
    "CLOUDFLARE_API_TOKEN=tok\n",
    "CLOUDFLARE_API_TOKEN = tok\n",
    "CLOUDFLARE_API_TOKEN= tok\n",
    "CLOUDFLARE_API_TOKEN=\ttok\n",
    "CLOUDFLARE_API_TOKEN\t=tok\n",
    "export CLOUDFLARE_API_TOKEN=tok\n",
    "export  CLOUDFLARE_API_TOKEN=tok\n",
    'CLOUDFLARE_API_TOKEN="tok"\n',
    "CLOUDFLARE_API_TOKEN='tok'  \n",
    "CLOUDFLARE_API_TOKEN=tok # a note\n",
    "CLOUDFLARE_API_TOKEN=to#k\n",
    "  # a comment\n\nCLOUDFLARE_API_TOKEN=tok\r\n",
    "CLOUDFLARE_API_TOKEN\n",
    "=tok\n",
    'CLOUDFLARE_API_TOKEN="to\nk"\n',
    'CLOUDFLARE_API_TOKEN="tok" # a note\nOTHER=1\n',
    'CLOUDFLARE_API_TOKEN="to\\"k"\n',
    "CLOUDFLARE_API_TOKEN=a=b\n",
    "CLOUDFLARE_API_TOKEN=one\nCLOUDFLARE_API_TOKEN=two\n",
    "\uFEFFCLOUDFLARE_API_TOKEN=tok\n",
    "CLOUDFLARE_API_TOKEN=tok",
  ];

  test.skipIf(!hasCaddy)("devhq reads caddy.env as Caddy does, refusals and quirks alike (`caddy adapt --envfile` the judge)", () => {
    for (const text of TEXTS) {
      const caddy = caddyReads(text);
      const read = parseCaddyEnv(text);
      const devhq = read.ok ? { value: read.env.CLOUDFLARE_API_TOKEN ?? null } : { refused: true };
      expect([text, devhq]).toEqual([text, "refused" in caddy ? caddy : { value: caddy.value || null }]);
    }
  });

  test("a refusal names the line and why, never the line itself", () => {
    expect(parseCaddyEnv("# t\nCLOUDFLARE_API_TOKEN= secret\n")).toEqual({ ok: false, line: 2, why: "has a space or tab after its =" });
    expect(parseCaddyEnv("CLOUDFLARE_API_TOKEN = secret\n")).toEqual({ ok: false, line: 1, why: "has a space in its name" });
    expect(parseCaddyEnv("secret\n")).toEqual({ ok: false, line: 1, why: "isn't NAME=value" });
  });

  test("the token Caddy's Cloudflare module would refuse (and log whole) is a problem, said without it", () => {
    const at = "/h/.devhq/caddy.env";
    const file = (text: string, mode = 0o600) => ({ mode, env: parseCaddyEnv(text) });
    const legacy = "abcdefghijklmnopqrstuvwxyz0123456789AB";
    expect(cloudflareTokenProblem(file(`CLOUDFLARE_API_TOKEN=${legacy}\n`), at)).toBeNull();
    expect(cloudflareTokenProblem(file(`CLOUDFLARE_API_TOKEN=cfut_${"x".repeat(40)}\n`), at)).toBeNull();
    expect(cloudflareTokenProblem(null, at)).toBe(`${at} doesn't exist`);
    expect(cloudflareTokenProblem(file("OTHER=1\n"), at)).toBe(`${at} doesn't set CLOUDFLARE_API_TOKEN`);
    expect(cloudflareTokenProblem(file(`CLOUDFLARE_API_TOKEN= ${legacy}\n`), at)).toBe(`Caddy can't read ${at}: its line 1 has a space or tab after its =`);
    for (const bad of ['"{' + legacy + '}"', "short", legacy + "!"]) {
      const problem = cloudflareTokenProblem(file(`CLOUDFLARE_API_TOKEN=${bad}\n`), at)!;
      expect(problem).toContain("isn't shaped like a Cloudflare API token");
      expect(problem).not.toContain(legacy);
    }
  });

  test("with a domain, the site is held while the token is one Caddy can't use: Caddy would refuse the whole file", () => {
    const routes = [route("w1", "web", 30001)];
    const sites = (token: string | null) => collectPreviews(routes, { setup: domain, candidates: [candidate("w1", "devhq-12", { web: 30001 })], modules: () => ["dns.providers.cloudflare"], token: () => token });
    expect(sites(null)?.held).toBeNull();
    const held = sites("/h/.devhq/caddy.env doesn't set CLOUDFLARE_API_TOKEN");
    expect(held?.held).toEqual({ cause: "token", why: "/h/.devhq/caddy.env doesn't set CLOUDFLARE_API_TOKEN, so Caddy can't ask Cloudflare for the certificate." });
    const text = renderCaddyfile(routes, held);
    expect(text).toContain("# Not served: /h/.devhq/caddy.env doesn't set CLOUDFLARE_API_TOKEN, so Caddy can't ask Cloudflare for the certificate.\n");
    expect(text).not.toContain("dns cloudflare");
  });

  test("doctor reads the token file as Caddy does", () => {
    const path = caddyEnvPath();
    mkdirSync(dirname(path), { recursive: true });
    try {
      writeFileSync(path, "CLOUDFLARE_API_TOKEN = abcdefghijklmnopqrstuvwxyz0123456789AB\n", { mode: 0o600 });
      expect(readPreviews().token).toEqual({ path, mode: 0o600, problem: `Caddy can't read ${path}: its line 1 has a space in its name` });
    } finally {
      rmSync(path, { force: true });
    }
  });

  test("devhq daemon start keeps Caddy's log to you alone, and Caddy reads the token from caddy.env, not devhq's environment", async () => {
    const e = setupE2E();
    const caddy = standinCaddy(e.home);
    mkdirSync(join(e.home, ".devhq"), { recursive: true });
    writeFileSync(join(e.home, ".devhq", "caddy.env"), "CLOUDFLARE_API_TOKEN=abcdefghijklmnopqrstuvwxyz0123456789AB\n", { mode: 0o600 });
    const r = e.run(["daemon", "start"], { env: { PATH: caddy.path, CLOUDFLARE_API_TOKEN: "from-the-shell" } });
    expect(r.status).toBe(0);
    expect(statSync(join(e.home, ".devhq", "caddy.log")).mode & 0o777).toBe(0o600);
    // The stand-in caddy runs detached; wait briefly until it finishes writing both files atomically.
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline && (!existsSync(caddy.args) || !existsSync(caddy.env))) await Bun.sleep(20);
    expect(readFileSync(caddy.args, "utf8")).toContain("--envfile");
    expect(readFileSync(caddy.env, "utf8")).not.toContain("from-the-shell");
  });

  test("devhq daemon start refuses a caddy.env Caddy can't read, rather than have Caddy print its line into the log", () => {
    const e = setupE2E();
    const caddy = standinCaddy(e.home);
    mkdirSync(join(e.home, ".devhq"), { recursive: true });
    writeFileSync(join(e.home, ".devhq", "caddy.env"), "CLOUDFLARE_API_TOKEN= secret-token-value\n", { mode: 0o600 });
    const r = e.run(["daemon", "start"], { env: { PATH: caddy.path } });
    expect(r.status).not.toBe(0);
    expect(r.stdout + r.stderr).toContain("line 1");
    expect(r.stdout + r.stderr).not.toContain("secret-token-value");
    expect(() => statSync(caddy.args)).toThrow();
  });
});

