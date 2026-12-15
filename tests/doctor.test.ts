import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "fs";
import { createHash } from "crypto";
import { join } from "path";
import { cleanupTmpDirs, freePort, PORT_SERVER, tmpDir, writeAndDie } from "./helpers";
import { setupE2E } from "./e2e-helpers";
import { buildV1Database, V1_SCHEMA } from "./fixtures";
import { makeStandins, STANDIN_BIN } from "./standins";
import { getDb, loadMigrations, resetDbPath, setDbPath } from "../src/core/db";
import { registerWorkspace } from "../src/core/registry";
import { resetCaddyPaths, setCaddyPaths, type WorkspaceRoute } from "../src/core/caddy";
import {
  HARNESSES,
  checkBackups,
  checkCaddy,
  checkCaddyfile,
  checkDatabase,
  checkHarness,
  checkGh,
  checkHc,
  checkHcMachines,
  checkHostnames,
  checkMemory,
  checkPairing,
  checkPortAllocations,
  checkPortsInUse,
  runChecks,
  type CaddyFacts,
  type DataFacts,
  type DoctorFacts,
  type Fact,
  type HarnessFacts,
  type HcFacts,
  type Listener,
  type ListenerProcess,
  type ProjectFacts,
  type WorkspaceFacts,
  fixParts,
} from "../src/core/doctor";
import {
  gatherFacts,
  parseMachines,
  parseLsof,
  parseSs,
  parseSshHosts,
  readData,
  readDatabase,
  readGh,
  readHc,
  readListeners,
  readLogin,
  readMemory,
} from "../src/core/doctor-facts";
import type { PairingMode } from "../src/server/guard";
import { formatChecks } from "../src/commands/doctor";
import { stripAnsi } from "../src/ui";

/** How many shipped migrations a v1 database (the fixture) doesn't have yet. */
const PENDING_ON_V1 = loadMigrations().filter((m) => m.version > V1_SCHEMA).length;

afterEach(() => {
  resetDbPath();
  resetCaddyPaths();
  cleanupTmpDirs();
});

// ── Fabricated facts ────────────────────────────────────────────────────────

const NOW = Date.parse("2026-11-25T12:00:00Z");
const HOUR = 3_600_000;
const ok = <T>(value: T): Fact<T> => ({ ok: true, value });
const no = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

function project(name: string, extra: Partial<ProjectFacts> = {}): ProjectFacts {
  return { name, repo: `/r/${name}`, archived: false, workspacesDir: `/w/${name}`, services: ["web"], ...extra };
}

function workspace(project: string, branch: string, extra: Partial<WorkspaceFacts> = {}): WorkspaceFacts {
  const dir = `/w/${project}/${branch}`;
  return {
    uid: `${project}-${branch}`,
    dir,
    layout: "worktree",
    machine: null,
    removed_at: null,
    project,
    branch,
    index: 0,
    created_at: "2026-11-01T00:00:00Z",
    ticket_id: null,
    slug: branch,
    ports: null,
    projects: [project],
    marker: dir,
    ...extra,
  };
}

function route(project: string, branch: string, service: string, port: number, slug = branch): WorkspaceRoute {
  return { project, branch, workspace: `uid-${project}-${branch}`, workspaceSlug: slug, serviceName: service, hostname: service, port };
}

function data(extra: Partial<DataFacts> = {}): Fact<DataFacts> {
  return ok({ projects: [], workspaces: [], devices: [], routes: [], previews: null, domain: "dev.localhost", caddyfile: "", ...extra });
}

function proc(pid: number, extra: Partial<ListenerProcess> = {}): ListenerProcess {
  return { pid, name: "bun", argv: null, cwd: null, env: null, ...extra };
}

const listen = (port: number, processes: ListenerProcess[] = [], address = "127.0.0.1"): Listener => ({ address, port, processes });

function caddy(extra: Partial<CaddyFacts> = {}): Fact<CaddyFacts> {
  return ok({
    binary: { path: "/usr/bin/caddy", version: "v2.11.2" },
    pid: null,
    caddyfile: { path: "/h/.devhq/Caddyfile", content: ok(null) },
    ...extra,
  });
}

function hc(extra: Partial<HcFacts> = {}): Fact<HcFacts> {
  return ok({ bin: "/bin/hc", version: ok("hc 0.1.21"), machines: ok([]), sshHosts: [], ...extra });
}

// ── Database ────────────────────────────────────────────────────────────────

describe("database", () => {
  const shipped = [1, 2, 3, 10, 11, 12];

  test("no file yet passes: the first command creates it", () => {
    const r = checkDatabase(ok({ path: "/h/devhq.db", exists: false, applied: [], shipped }));
    expect(r.state).toBe("passed");
    expect(r.detail).toContain("No database yet at /h/devhq.db");
  });

  test("up to date names the schema", () => {
    const r = checkDatabase(ok({ path: "/h/devhq.db", exists: true, applied: shipped, shipped }));
    expect(r).toEqual({ name: "database", state: "passed", detail: "Schema 0012, up to date: /h/devhq.db." });
  });

  test("pending migrations fail: every command refuses until the three steps have run", () => {
    const r = checkDatabase(ok({ path: "/h/devhq.db", exists: true, applied: [1, 2, 3], shipped }));
    expect(r.state).toBe("failed");
    expect(r.detail).toContain("Schema 0003, with 3 migrations pending (0010, 0011, 0012)");
    expect(r.detail).toContain("No command applies them by itself");
    expect(r.fix).toBe("Back it up, rehearse the migrations on a copy, then apply them (migrate backs /h/devhq.db up into /h/backups first):\ndevhq db backup\ndevhq db rehearse\ndevhq db migrate");
  });

  test("migrations this devhq doesn't ship are named", () => {
    const r = checkDatabase(ok({ path: "/h/devhq.db", exists: true, applied: [...shipped, 13], shipped }));
    expect(r.detail).toContain("0013 applied, which this devhq doesn't ship");
  });

  test("an unreadable database is unknown, never passed", () => {
    expect(checkDatabase(no("needs recovery")).state).toBe("unknown");
  });
});

describe("backups", () => {
  const dir = "/h/backups";

  test("names the newest backup and its age", () => {
    const r = checkBackups(
      ok({ dir, files: [{ name: "old.db", at: NOW - 50 * HOUR }, { name: "new.db", at: NOW - 3 * HOUR }], wal: null }),
      NOW,
    );
    expect(r).toEqual({ name: "backups", state: "passed", detail: "Newest: /h/backups/new.db, 3h ago (2 backups in /h/backups)." });
  });

  test("none yet still passes", () => {
    expect(checkBackups(ok({ dir, files: [], wal: null }), NOW).detail).toContain("None yet in /h/backups");
  });

  test("warns that a -wal with commits makes a plain copy incomplete", () => {
    const r = checkBackups(ok({ dir, files: [], wal: { path: "/h/devhq.db-wal", bytes: 4_120_000 } }), NOW);
    expect(r.state).toBe("passed");
    expect(r.detail).toContain("/h/devhq.db-wal holds 3.9 MB of commits");
    expect(r.detail).toContain("never by copying it");
    expect(checkBackups(ok({ dir, files: [], wal: { path: "/h/devhq.db-wal", bytes: 0 } }), NOW).detail).not.toContain("-wal");
  });
});

// ── Ports ───────────────────────────────────────────────────────────────────

describe("port allocations", () => {
  test("ports each allocated once pass", () => {
    const r = checkPortAllocations(
      data({ workspaces: [workspace("a", "x", { ports: { web: 30001 } }), workspace("b", "y", { ports: { web: 30002 } })] }),
    );
    expect(r).toEqual({ name: "port allocations", state: "passed", detail: "2 ports allocated, each to one workspace." });
  });

  test("a port allocated twice fails, and the fix recreates only the newer workspace", () => {
    const r = checkPortAllocations(
      data({
        workspaces: [
          workspace("blog", "main", { ports: { web: 30001 }, created_at: "2026-10-02T00:00:00Z" }),
          workspace("shop", "main", { ports: { web: 30001 }, created_at: "2026-10-01T00:00:00Z" }),
        ],
      }),
    );
    expect(r.state).toBe("failed");
    expect(r.detail).toBe("Port 30001 is allocated to blog/main (web) and shop/main (web).");
    expect(r.fix).toContain("devhq workspace cleanup main --project blog\ndevhq workspace create main --project blog");
    expect(r.fix).not.toContain("--project shop");
  });
});

describe("ports in use", () => {
  const app = workspace("app", "feat", { ports: { web: 30001 } });
  const projects = [project("app")];

  test("a port held by its own workspace's service passes", () => {
    const own = proc(10, { env: { DEVHQ_WORKSPACE: app.marker, DEVHQ_SERVICE: "web" } });
    const r = checkPortsInUse(data({ projects, workspaces: [app] }), ok([listen(30001, [own])]));
    expect(r.state).toBe("passed");
    expect(r.detail).toBe("1 of 1 allocated port held by their own workspace's service; nothing holds the rest.");
  });

  test("a port held by something else fails and names it", () => {
    const other = proc(77, { name: "node", cwd: "/tmp/x", env: { DEVHQ_WORKSPACE: "/w/app/other" } });
    const r = checkPortsInUse(data({ projects, workspaces: [app] }), ok([listen(30001, [other])]));
    expect(r.state).toBe("failed");
    expect(r.detail).toBe("app/feat's web port 30001 is held by pid 77 (node, in /tmp/x), not its own service, so svc start can't bind it.");
    expect(r.fix).toContain("ss -ltnp 'sport = :30001'");
  });

  test("a holder ss can't name is unknown, not failed", () => {
    const r = checkPortsInUse(data({ projects, workspaces: [app] }), ok([listen(30001, [])]));
    expect(r.state).toBe("unknown");
    expect(r.detail).toContain("a process ss can't name");
  });

  test("ignores archived projects, other machines and services devhq.yaml no longer declares", () => {
    const held = ok([listen(30001, [proc(77)]), listen(30002, [proc(78)]), listen(30003, [proc(79)])]);
    const r = checkPortsInUse(
      data({
        projects: [project("app", { services: ["web"] }), project("old", { archived: true })],
        workspaces: [
          workspace("old", "x", { ports: { web: 30001 } }),
          workspace("app", "remote", { ports: { web: 30002 }, machine: "thinkpad" }),
          workspace("app", "y", { ports: { gone: 30003 } }),
        ],
      }),
      held,
    );
    expect(r).toEqual({ name: "ports in use", state: "passed", detail: "No workspace on this machine has an allocated port." });
  });

  test("without ss it's unknown", () => {
    expect(checkPortsInUse(data({ projects, workspaces: [app] }), no("ss isn't installed")).state).toBe("unknown");
  });
});

// ── Hostnames and Caddy ─────────────────────────────────────────────────────

describe("hostnames", () => {
  test("distinct hosts pass", () => {
    const r = checkHostnames(data({ routes: [route("a", "x", "web", 30001), route("a", "y", "web", 30002)] }));
    expect(r).toEqual({ name: "hostnames", state: "passed", detail: "2 hostnames, each for one workspace's service." });
  });

  test("two workspaces sharing a host from before unique slugs: names both, recreates the newer", () => {
    // collectRoutes lists the oldest workspace first.
    const r = checkHostnames(
      data({ routes: [route("shop", "main", "web", 30001), route("blog", "main", "web", 30002)] }),
    );
    expect(r.state).toBe("failed");
    expect(r.detail).toBe(
      "web.main.dev.localhost is served for shop/main, the older workspace, so blog/main's web URL reaches shop/main instead.",
    );
    expect(r.fix).toContain("devhq workspace cleanup main --project blog\ndevhq workspace create main --project blog");
    expect(r.fix).not.toContain("--project shop");
  });

  test("two services of one workspace sharing a hostname: rename one in devhq.yaml", () => {
    const r = checkHostnames(
      data({
        projects: [project("shop")],
        routes: [route("shop", "main", "web", 30001), { ...route("shop", "main", "admin", 30002), hostname: "web" }],
      }),
    );
    expect(r.state).toBe("failed");
    expect(r.detail).toContain("shop/main's services web and admin share it");
    expect(r.fix).toBe("Give admin its own hostname: set services.admin.hostname in /r/shop/devhq.yaml.");
  });
});

describe("caddy", () => {
  const routes = [route("a", "x", "web", 30001)];

  test("not installed and not needed passes", () => {
    expect(checkCaddy(caddy({ binary: null }), data(), ok([])).state).toBe("passed");
  });

  test("not installed while a workspace has an addressable service fails with the install line", () => {
    const r = checkCaddy(caddy({ binary: null }), data({ routes }), ok([]));
    expect(r.state).toBe("failed");
    expect(r.fix).toContain("sudo apt install caddy");
  });

  test("running passes", () => {
    const r = checkCaddy(caddy({ pid: 4242 }), data({ routes }), ok([]));
    expect(r).toEqual({ name: "caddy", state: "passed", detail: "devhq's Caddy is running (pid 4242): Caddy v2.11.2 at /usr/bin/caddy." });
  });

  test("not running while needed fails, naming what holds Caddy's ports, never port 80 (decision #39)", () => {
    const r = checkCaddy(caddy(), data({ routes }), ok([listen(443, [], "*"), listen(80, [], "*"), listen(8080, [proc(5)])]));
    expect(r.state).toBe("failed");
    expect(r.detail).toContain("Port 443 is held by a process ss can't name (another user's), and Caddy needs it.");
    expect(r.detail).not.toContain("Port 80 ");
    expect(r.detail).not.toContain("8080");
    expect(r.fix).toBe("Free port 443 (see who holds it above), then:\ndevhq daemon start");
  });

  test("whether Caddy is needed is unknown when the data is", () => {
    expect(checkCaddy(caddy(), no("locked"), ok([])).state).toBe("unknown");
  });
});

describe("caddyfile", () => {
  const generated = "{\n}\n\nhttps://web.x.dev.localhost {\n\treverse_proxy 127.0.0.1:30001\n}\n";

  test("matching what devhq would write passes", () => {
    const r = checkCaddyfile(caddy({ caddyfile: { path: "/h/Caddyfile", content: ok(generated) } }), data({ caddyfile: generated }));
    expect(r).toEqual({ name: "caddyfile", state: "passed", detail: "/h/Caddyfile matches what devhq would write now (1 site)." });
  });

  test("a missing Caddyfile with sites to serve fails with devhq daemon reload", () => {
    const r = checkCaddyfile(caddy(), data({ caddyfile: generated }));
    expect(r.state).toBe("failed");
    expect(r.fix).toBe("Rewrite it and reload Caddy:\ndevhq daemon reload");
  });

  test("a stale Caddyfile names the sites that differ", () => {
    const stale = "{\n}\n\nhttps://web.old.dev.localhost {\n\treverse_proxy 127.0.0.1:30009\n}\n";
    const r = checkCaddyfile(caddy({ caddyfile: { path: "/h/Caddyfile", content: ok(stale) } }), data({ caddyfile: generated }));
    expect(r.state).toBe("failed");
    expect(r.detail).toContain("Not in it: https://web.x.dev.localhost");
    expect(r.detail).toContain("No longer served: https://web.old.dev.localhost");
  });
});

// ── Harnesses, hc, memory, pairing ──────────────────────────────────────────

describe("harnesses", () => {
  const harness = (name: HarnessFacts["name"], extra: Partial<HarnessFacts> = {}): HarnessFacts => ({
    name,
    onLoginPath: null,
    onOwnPath: null,
    version: null,
    ...extra,
  });
  const login = (...harnesses: HarnessFacts[]) => ok({ shell: "/usr/bin/zsh", harnesses });

  test("on the login PATH with a version passes", () => {
    const r = checkHarness("claude", login(harness("claude", { onLoginPath: "/u/bin/claude", version: ok("2.1.331 (Claude Code)") })));
    expect(r).toEqual({ name: "claude", state: "passed", detail: "2.1.331 (Claude Code), at /u/bin/claude." });
  });

  test("only on doctor's own PATH: the fix adds its folder to the login profile", () => {
    const r = checkHarness("pi", login(harness("pi", { onOwnPath: "/u/pi-node/bin/pi" })));
    expect(r.state).toBe("failed");
    expect(r.detail).toBe("pi isn't on the login PATH: a clean `zsh -l` doesn't find it.");
    expect(r.fix).toBe('Add its folder in ~/.zprofile:\nexport PATH="/u/pi-node/bin:$PATH"');
  });

  test("S9: every fix lays out as a sentence, then the command after its last line ending in a colon", () => {
    expect(fixParts('Add its folder in ~/.zprofile:\nexport PATH="/u/bin:$PATH"')).toEqual({ say: "Add its folder in ~/.zprofile:", run: 'export PATH="/u/bin:$PATH"' });
    expect(fixParts("See why with hc machine ls. If it asks you to log in again:\nhc machine login a\nhc machine login b")).toEqual({
      say: "See why with hc machine ls. If it asks you to log in again:",
      run: "hc machine login a\nhc machine login b",
    });
    expect(fixParts("Install hc on this machine and put it on the PATH.")).toEqual({ say: "Install hc on this machine and put it on the PATH.", run: null });
    expect(fixParts("Give admin its own hostname: set services.admin.hostname in /r/devhq.yaml.")).toMatchObject({ run: null });
  });

  test("nowhere with no other harness installed: fails with install hint", () => {
    const r = checkHarness("agy", login());
    expect(r.state).toBe("failed");
    expect(r.fix).toContain("Install agy");
    expect(r.fix).toContain("/usr/bin/zsh -lc 'command -v agy'");
  });

  test("optional uninstalled harness passes when at least one other harness is installed on login PATH", () => {
    const claudeOk = harness("claude", { onLoginPath: "/u/bin/claude", version: ok("2.1.331 (Claude Code)") });
    expect(checkHarness("claude", login(claudeOk)).state).toBe("passed");
    const codexOpt = checkHarness("codex", login(claudeOk, harness("codex")));
    expect(codexOpt.state).toBe("passed");
    expect(codexOpt.detail).toContain("Not installed (optional — claude available)");
    // Still fails if a harness IS installed on ownPath (misconfigured login PATH) or broken.
    expect(checkHarness("pi", login(claudeOk, harness("pi", { onOwnPath: "/opt/pi/bin/pi" }))).state).toBe("failed");
  });

  test("a --version that fails is a failure", () => {
    const r = checkHarness("codex", login(harness("codex", { onLoginPath: "/u/bin/codex", version: no("exit 1") })));
    expect(r.state).toBe("failed");
    expect(r.detail).toContain("`/u/bin/codex --version` failed: exit 1");
  });

  test("no login shell makes every harness unknown", () => {
    for (const name of HARNESSES) expect(checkHarness(name, no("timed out")).state).toBe("unknown");
  });
});

describe("gh", () => {
  test("there and running passes; missing passes as optional; a broken binary fails", () => {
    expect(checkGh(ok({ bin: "/usr/bin/gh", version: ok("gh version 2.86.0 (2026-01-21)") }))).toEqual({ name: "gh", state: "passed", detail: "gh version 2.86.0 (2026-01-21) at /usr/bin/gh." });
    const missing = checkGh(ok({ bin: null, version: no("gh isn't on the PATH") }));
    expect(missing).toMatchObject({ name: "gh", state: "passed" });
    expect(missing.detail).toContain("Not installed (optional)");
    expect(missing.detail).toContain("gh auth login");
    expect(checkGh(ok({ bin: "/usr/bin/gh", version: no("exit 1") })).state).toBe("failed");
    expect(checkGh(ok({ bin: "/usr/bin/gh", version: no("exit 1") })).detail).toContain("`gh --version` failed: exit 1");
    expect(checkGh(no("x")).state).toBe("unknown");
  });

  test("read from the PATH, and only its version asked: the stand-in gh answers, a PATH without it is missing", () => {
    const s = makeStandins({ gh: { answers: [{ args: ["--version"], stdout: "gh version 2.86.0 (stand-in)\n" }] } });
    expect(readGh({ ...process.env, ...s.env })).toEqual({ bin: join(STANDIN_BIN, "gh"), version: { ok: true, value: "gh version 2.86.0 (stand-in)" } });
    expect(s.calls("gh").map((c) => c.argv)).toEqual([["--version"]]);
    expect(readGh({ PATH: "/nonexistent" })).toEqual({ bin: null, version: { ok: false, reason: "gh isn't on the PATH" } });
  });
});

describe("hc", () => {
  test("reachable passes", () => {
    expect(checkHc(hc())).toEqual({ name: "Herdr", state: "passed", detail: "Herdr 0.1.21 at /bin/hc; its core answers." });
  });

  test("missing without tmux fails; missing with tmux passes with fallback note; unreachable core fails", () => {
    expect(checkHc(hc({ bin: null, tmuxBin: null })).state).toBe("failed");
    const fallback = checkHc(hc({ bin: null, tmuxBin: "/usr/bin/tmux" }));
    expect(fallback.state).toBe("passed");
    expect(fallback.detail).toContain("tmux");
    const r = checkHc(hc({ machines: no("no core") }));
    expect(r.state).toBe("failed");
    expect(r.fix).toContain("hc server status");
  });

  test("no remote machines passes cleanly in single-machine mode", () => {
    const r = checkHcMachines(hc({ sshHosts: ["win-desk", "thinkpad"] }));
    expect(r.state).toBe("passed");
    expect(r.detail).toContain("Single-machine mode");
    expect(checkHcMachines(hc()).state).toBe("passed");
  });

  test("machines all connected pass; one that isn't fails", () => {
    const two = [{ name: "thinkpad", state: "connected" }, { name: "wsl", state: "connected" }];
    expect(checkHcMachines(hc({ machines: ok(two) }))).toEqual({
      name: "Herdr's machines",
      state: "passed",
      detail: "2 machines: thinkpad (connected), wsl (connected).",
    });
    const r = checkHcMachines(hc({ machines: ok([{ name: "wsl", state: "needs_login" }]) }));
    expect(r.state).toBe("failed");
    expect(r.fix).toContain("hc machine login wsl");
    // Y9: each command introduced as Herdr's, in its box beneath the sentence.
    expect(fixParts(r.fix!)).toEqual({ say: "See why, and log in again if it asks you to, with Herdr's commands:", run: "hc machine ls\nhc machine login wsl" });
  });

  test("machines are unknown when hc isn't reachable and tmux is absent; passes with tmux fallback", () => {
    expect(checkHcMachines(hc({ bin: null, tmuxBin: null })).state).toBe("unknown");
    expect(checkHcMachines(hc({ bin: null, tmuxBin: "/usr/bin/tmux" })).state).toBe("passed");
  });
});

describe("memory", () => {
  const home = "/home/me";
  const memory = (projects: Record<string, string[]>) => ok({ path: `${home}/.agents/memory/projects.json`, home, projects });
  const devhq = project("devhq", { repo: "/home/me/projects/devhq", workspacesDir: "/home/me/workspaces/devhq" });

  test("a project covered by its nearest listed ancestor passes, under whatever name maps it", () => {
    const r = checkMemory(memory({ tools: ["~/projects", "~/workspaces"] }), data({ projects: [devhq] }));
    expect(r.state).toBe("passed");
    expect(r.detail).toContain("devhq (as tools)");
  });

  test("an unmapped project fails with the entry it needs, in ~ form, and the command that adds it", () => {
    const r = checkMemory(memory({ ledger: ["~/ledger"] }), data({ projects: [devhq] }));
    expect(r.state).toBe("failed");
    expect(r.detail).toContain("doesn't map devhq");
    expect(r.detail).toContain('It needs "devhq": ["~/projects/devhq", "~/workspaces/devhq"]');
    expect(r.fix).toContain("devhq never writes there on its own");
    expect(fixParts(r.fix!).run).toBe("devhq project link-memory devhq");
  });

  test("a partly mapped project extends the entry it already has", () => {
    const r = checkMemory(memory({ devhq: ["~/projects/devhq"] }), data({ projects: [devhq] }));
    expect(r.detail).toContain('"devhq": ["~/projects/devhq", "~/workspaces/devhq"]');
  });

  test("a workspace outside the project's folders must be covered too", () => {
    const stray = workspace("devhq", "odd", { dir: "/srv/odd" });
    const r = checkMemory(
      memory({ devhq: ["~/projects/devhq", "~/workspaces/devhq"] }),
      data({ projects: [devhq], workspaces: [stray] }),
    );
    expect(r.detail).toContain('"devhq": ["~/projects/devhq", "~/workspaces/devhq", "/srv/odd"]');
  });

  test("no projects passes; missing optional projects.json passes; corrupt JSON is unknown", () => {
    expect(checkMemory(no("no file"), data()).state).toBe("passed");
    expect(checkMemory(no("There's no ~/.agents/memory/projects.json, so this account has no shared memory in ~/.agents to map projects into."), data({ projects: [devhq] })).state).toBe("passed");
    expect(checkMemory(no("bad JSON"), data({ projects: [devhq] })).state).toBe("unknown");
    expect(checkMemory(memory({}), data({ projects: [{ ...devhq, archived: true }] })).state).toBe("passed");
  });
});

describe("pairing", () => {
  const home = "/home/me";
  const ui = (address: string, env: Record<string, string>) =>
    listen(18558, [proc(9, { argv: ["/u/bun", "run", "/repo/src/index.ts", "ui", "--port", "18558"], env })], address);
  const device = (revoked: number | null) => ({ id: 1, name: "phone", paired_at: 1, last_seen_at: null, revoked_at: revoked });
  const ON: PairingMode = { required: true, config: "/home/me/.devhq/config.yaml" };
  const OFF: PairingMode = { ...ON, required: false };
  const onNetwork = ok([ui("0.0.0.0", { HOME: "/x", DEVHQ_HOME: home })]);

  describe("with require_pairing on", () => {
    test("this home's dashboard on loopback, with its devices", () => {
      const r = checkPairing(data({ devices: [device(null), device(5)] }), ok([ui("127.0.0.1", { HOME: home })]), home, ON);
      expect(r.state).toBe("passed");
      expect(r.detail).toBe(
        "The dashboard is on 127.0.0.1:18558: this machine only.\n" +
          "Pairing is on: a change from another device needs a paired one (require_pairing in /home/me/.devhq/config.yaml).\n" +
          "1 device paired (1 revoked).",
      );
    });

    test("on the network with nothing paired suggests devhq pair", () => {
      const r = checkPairing(data(), onNetwork, home, ON);
      expect(r.detail).toContain("0.0.0.0:18558: the home network, where any device can read it and paired ones can make changes.");
      expect(r.detail).toContain("Pair a phone with devhq pair");
    });

    test("another home's dashboard isn't this one", () => {
      const r = checkPairing(data(), ok([ui("127.0.0.1", { HOME: "/other" })]), home, ON);
      expect(r.detail).toContain("The dashboard isn't running. devhq serve (or devhq ui) runs it");
    });

    test("devhq serve, which the devhq unit runs, is the dashboard too; devhq watch isn't", () => {
      const as = (command: string) =>
        checkPairing(data(), ok([listen(8558, [proc(9, { argv: ["/u/bun", "/repo/src/index.ts", command], env: { HOME: home } })], "0.0.0.0")]), home, ON);
      expect(as("serve").detail).toStartWith("The dashboard is on 0.0.0.0:8558: the home network");
      expect(as("watch").detail).toStartWith("The dashboard isn't running");
    });

    test("unknown when the ports or devices can't be read", () => {
      expect(checkPairing(data(), no("no ss"), home, ON).state).toBe("unknown");
      expect(checkPairing(no("locked"), ok([]), home, ON).state).toBe("unknown");
    });
  });

  describe("with pairing off, the default", () => {
    test("on the network with nothing paired is fine: it says any device can make changes and how to require pairing", () => {
      const r = checkPairing(data(), onNetwork, home, OFF);
      expect(r.state).toBe("passed");
      expect(r.detail).toBe(
        "The dashboard is on 0.0.0.0:18558: the home network, where any device can read it and make changes.\n" +
          "Pairing is off: any device on the network can make changes, paired or not. " +
          "To require pairing, set require_pairing: true in /home/me/.devhq/config.yaml and restart the dashboard.",
      );
    });

    test("devices paired before are counted, as unused", () => {
      const r = checkPairing(data({ devices: [device(null), device(5)] }), onNetwork, home, OFF);
      expect(r.detail).toEndWith("\n1 device paired (1 revoked), unused while pairing is off.");
    });

    test("devices it can't read don't matter; ports it can't read still do", () => {
      const r = checkPairing(no("locked"), onNetwork, home, OFF);
      expect(r.state).toBe("passed");
      expect(r.detail).not.toContain("locked");
      expect(checkPairing(data(), no("no ss"), home, OFF).state).toBe("unknown");
    });
  });
});

describe("runChecks and the report", () => {
  const facts: DoctorFacts = {
    now: NOW,
    home: "/h",
    database: no("x"),
    backups: no("x"),
    data: no("x"),
    listeners: no("x"),
    caddy: no("x"),
    login: no("x"),
    hc: no("x"),
    gh: no("x"),
    memory: no("x"),
    skills: no("x"),
    previews: no("x"),
    pairing: { required: false, config: "/h/.devhq/config.yaml" },
    retired: [],
  };

  test("every check runs, once, in order, and a fact it can't read makes it unknown", () => {
    const checks = runChecks(facts);
    expect(checks.map((c) => c.name)).toEqual([
      "database", "backups", "port allocations", "ports in use", "hostnames", "caddy", "caddyfile",
      "claude", "codex", "agy", "pi", "Herdr", "Herdr's machines", "gh", "memory", "pairing", "skills", "phone previews",
    ]);
    expect(checks.every((c) => c.state === "unknown")).toBe(true);
  });

  test("rules: and schedules: an older devhq read, still in config.yaml, are said once, last, and fail nothing", () => {
    const checks = runChecks({ ...facts, retired: ["rules", "schedules"] });
    expect(checks.filter((c) => c.name === "config.yaml")).toEqual([
      { name: "config.yaml", state: "passed", detail: "rules: and schedules: in ~/.devhq/config.yaml are no longer used: devhq ignores them, and you can delete them." },
    ]);
    expect(checks.at(-1)!.name).toBe("config.yaml");
    expect(runChecks({ ...facts, retired: ["schedules"] }).at(-1)!.detail).toBe("schedules: in ~/.devhq/config.yaml is no longer used: devhq ignores it, and you can delete it.");
  });

  test("the text report puts each fix under its check and counts the states", () => {
    const text = stripAnsi(
      formatChecks([
        { name: "a", state: "passed", detail: "fine" },
        { name: "longer", state: "failed", detail: "broken", fix: "first step:\ndevhq do it" },
        { name: "c", state: "unknown", detail: "can't tell" },
      ]).join("\n"),
    );
    expect(text).toBe(
      [
        "devhq doctor",
        "",
        "✓ a       fine",
        "✗ longer  broken",
        "          → first step:",
        "            devhq do it",
        "? c       can't tell",
        "",
        "1 passed, 1 failed, 1 unknown",
      ].join("\n"),
    );
  });
});

// ── Reading the machine ─────────────────────────────────────────────────────

describe("parsers", () => {
  test("ss -ltnp: address, port and every process, header and unnamed holders included", () => {
    const out = [
      "State  Recv-Q Send-Q Local Address:Port  Peer Address:Port Process",
      'LISTEN 0      512          0.0.0.0:8787       0.0.0.0:*    users:(("bun",pid=3820788,fd=14))',
      "LISTEN 0      4096               *:80               *:*",
      'LISTEN 0      511          [::1]:5199            [::]:*    users:(("node",pid=1,fd=20),("node",pid=2,fd=20))',
      "LISTEN 0      4096   127.0.0.53%lo:53         0.0.0.0:*",
    ].join("\n");
    expect(parseSs(out)).toEqual([
      { address: "0.0.0.0", port: 8787, processes: [{ name: "bun", pid: 3820788 }] },
      { address: "*", port: 80, processes: [] },
      { address: "[::1]", port: 5199, processes: [{ name: "node", pid: 1 }, { name: "node", pid: 2 }] },
      { address: "127.0.0.53%lo", port: 53, processes: [] },
    ]);
    const lsofOut = ["p1234", "cbun", "f12", "n127.0.0.1:8558", "f13", "n127.0.0.1:8558", "p44", "ccaddy", "f9", "n*:80", "f10", "n[::1]:443"].join("\n");
    expect(parseLsof(lsofOut)).toEqual([
      { address: "127.0.0.1", port: 8558, processes: [{ name: "bun", pid: 1234 }] },
      { address: "*", port: 80, processes: [{ name: "caddy", pid: 44 }] },
      { address: "[::1]", port: 443, processes: [{ name: "caddy", pid: 44 }] },
    ]);
  });

  test("ssh config hosts, without wildcard patterns", () => {
    expect(parseSshHosts("Host win-desk-win\n  HostName 1.2.3.4\nhost win-desk thinkpad\nHost *\nHost *.lan !x\n")).toEqual([
      "win-desk-win",
      "win-desk",
      "thinkpad",
    ]);
  });

  test("hc machine ls --json", () => {
    const sample = '{"machines":[{"host":"pop-os","name":"thinkpad","state":"connected","target":"thinkpad"},{"name":"wsl"}]}';
    expect(parseMachines(sample)).toEqual([
      { name: "thinkpad", state: "connected" },
      { name: "wsl", state: "unknown" },
    ]);
    expect(() => parseMachines("{}")).toThrow("no machines list");
  });
});

/** Every file under `dir`, with what would show a write: a database's -wal and -shm as much as any. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else out[p.slice(dir.length)] = `${st.size} ${st.mtimeMs} ${createHash("sha1").update(readFileSync(p)).digest("hex")}`;
    }
  };
  walk(dir);
  return out;
}

describe("reading the database", () => {
  test("a missing database is reported, not created", () => {
    const path = join(tmpDir(), "devhq.db");
    expect(readDatabase(path)).toMatchObject({ path, exists: false, applied: [] });
    expect(readData(readDatabase(path)).projects).toEqual([]);
    expect(existsSync(path)).toBe(false);
  });

  test("with migrations pending, reads a migrated copy and leaves the file as it was", () => {
    const dir = tmpDir();
    const fixture = buildV1Database(join(dir, "devhq.db"));
    const before = snapshot(dir);

    const database = readDatabase(fixture.path);
    expect(database.applied.at(-1)).toBe(V1_SCHEMA);
    const read = readData(database);
    expect(read.projects.map((p) => [p.name, p.archived]).sort()).toEqual([
      ["devhq", false], ["hearth", false], ["old-blog", true], ["quant-lab", false], ["storefront", false],
    ]);
    expect(read.workspaces).toHaveLength(fixture.workspaces.length);
    // Migration 0010's columns and 0012's table come from the migrated copy.
    expect(read.workspaces.every((w) => /^[0-9a-f]{16}$/.test(w.uid))).toBe(true);
    expect(read.devices).toEqual([]);

    expect(snapshot(dir)).toEqual(before);
    expect(readDatabase(fixture.path).applied.at(-1)).toBe(V1_SCHEMA);
  });

  test("an up-to-date database is read as it is, and left as it was", () => {
    const dir = tmpDir();
    const path = join(dir, "devhq.db");
    setDbPath(path);
    getDb();
    registerWorkspace("app", "/r/app", { dir: "/w/app/feat", branch: "feat", index: 1, created_at: "x", slug: "feat", ports: { web: 30001 } });
    resetDbPath();
    const before = snapshot(dir);

    const read = readData(readDatabase(path));
    expect(read.workspaces.map((w) => [w.project, w.branch, w.ports, w.marker])).toEqual([
      ["app", "feat", { web: 30001 }, "/w/app/feat"],
    ]);
    expect(snapshot(dir)).toEqual(before);
    expect(readDatabase(path).applied.at(-1)).toBe(loadMigrations().at(-1)!.version);
  });
});

describe("reading the login shell", () => {
  /** A home whose login profile puts `bin` on the PATH, with fake harnesses in it. */
  function loginHome(): { home: string; bin: string; seen: string } {
    const home = tmpDir();
    const bin = join(home, "bin");
    const seen = join(home, "seen-home");
    mkdirSync(bin);
    writeFileSync(join(home, ".profile"), `PATH="${bin}:$PATH"; export PATH\necho "a chatty profile"\n`);
    const fake = (name: string, body: string) => {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    };
    fake("claude", `echo "$HOME" > ${seen}; echo "9.9.9 (Fake Code)"`);
    fake("codex", 'echo "broken" >&2; exit 3');
    return { home, bin, seen };
  }

  test("finds what a clean login shell finds, with versions, and runs them with a throwaway HOME", () => {
    const { home, bin, seen } = loginHome();
    const elsewhere = tmpDir();
    writeFileSync(join(elsewhere, "pi"), "#!/bin/sh\necho 1\n");
    chmodSync(join(elsewhere, "pi"), 0o755);

    const login = readLogin({ home, shell: "/bin/sh", ownPath: elsewhere });
    const by = Object.fromEntries(login.harnesses.map((h) => [h.name, h]));
    expect(by.claude).toEqual({ name: "claude", onLoginPath: join(bin, "claude"), onOwnPath: null, version: ok("9.9.9 (Fake Code)") });
    expect(by.codex.version).toEqual(no("exit 3: broken"));
    expect(by.agy).toEqual({ name: "agy", onLoginPath: null, onOwnPath: null, version: null });
    expect(by.pi).toEqual({ name: "pi", onLoginPath: null, onOwnPath: join(elsewhere, "pi"), version: null });

    const versionHome = readFileSync(seen, "utf8").trim();
    expect(versionHome).not.toBe(home);
    expect(existsSync(versionHome)).toBe(false);
  });

  test("a shell that doesn't run throws, so the harnesses are unknown", () => {
    expect(() => readLogin({ home: tmpDir(), shell: "/nonexistent/shell", ownPath: "" })).toThrow("didn't run");
  });
});

describe("reading hc, memory and the ports", () => {
  test("hc's version and machines through the stand-in, and hosts from ~/.ssh/config", () => {
    const standins = makeStandins({ hc: { machines: [{ name: "thinkpad", state: "connected" }] } });
    const home = tmpDir();
    mkdirSync(join(home, ".ssh"));
    writeFileSync(join(home, ".ssh", "config"), "Host thinkpad\nHost win-desk\n");
    const facts = readHc(home, { ...process.env, ...standins.env });
    expect(facts).toMatchObject({
      version: ok("hc 0.1.21"),
      machines: ok([{ name: "thinkpad", state: "connected" }]),
      sshHosts: ["thinkpad", "win-desk"],
    });
    expect(standins.calls("hc").map((c) => c.argv)).toEqual([["--version"], ["machine", "ls", "--json"]]);
  });

  test("hc off the PATH", () => {
    expect(readHc(tmpDir(), { PATH: tmpDir() }).bin).toBeNull();
  });

  test("projects.json: missing, malformed and valid", () => {
    const home = tmpDir();
    expect(() => readMemory(home)).toThrow("There's no");
    mkdirSync(join(home, ".agents", "memory"), { recursive: true });
    const file = join(home, ".agents", "memory", "projects.json");
    writeFileSync(file, '{"ledger": "~/ledger"}');
    expect(() => readMemory(home)).toThrow("isn't a map of project names to folder lists");
    writeFileSync(file, '{"ledger": ["~/ledger"]}');
    expect(readMemory(home)).toEqual({ path: file, home, projects: { ledger: ["~/ledger"] } });
  });

  test.skipIf(process.platform === "darwin" ? !Bun.which("lsof") : !Bun.which("ss"))("ss and /proc: a listening service with its workspace marker", async () => {
    const port = freePort();
    const server = Bun.spawn([process.execPath, PORT_SERVER, String(port)], {
      env: { ...process.env, DEVHQ_WORKSPACE: "/w/app/feat", DEVHQ_SERVICE: "web", SECRET: "not read" },
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      let found: Listener | undefined;
      for (let i = 0; i < 50 && !found; i++) {
        await Bun.sleep(100);
        found = readListeners().find((l) => l.port === port);
      }
      const p = found!.processes.find((x) => x.pid === server.pid)!;
      expect(found!.address).toBe("127.0.0.1");
      expect(p.argv).toEqual([process.execPath, PORT_SERVER, String(port)]);
      expect(p.env).toMatchObject({ DEVHQ_WORKSPACE: "/w/app/feat", DEVHQ_SERVICE: "web" });
      expect(Object.keys(p.env!)).not.toContain("SECRET");
    } finally {
      server.kill();
    }
  });
});

describe("doctor changes nothing", () => {
  test("gathering every fact leaves devhq's folder, the database, its -wal and its -shm included, exactly as it was", () => {
    const devhqDir = tmpDir();
    const fixture = buildV1Database(join(devhqDir, "devhq.db"));
    // As a v1 killed, or any v1 on bun 1.3.9, leaves it: commits only in the -wal.
    writeAndDie(fixture.path, "INSERT INTO tickets (project, title, created_at, updated_at) VALUES ('hearth', 'wal only', 1, 1);");
    expect(readdirSync(devhqDir).sort()).toEqual(["devhq.db", "devhq.db-shm", "devhq.db-wal"]);
    writeFileSync(join(devhqDir, "Caddyfile"), "# an old one\n");
    setCaddyPaths({ caddyfile: join(devhqDir, "Caddyfile"), pid: join(devhqDir, "caddy.pid"), log: join(devhqDir, "caddy.log") });
    const before = snapshot(devhqDir);

    const facts = gatherFacts({ dbPath: fixture.path, home: tmpDir(), userHome: tmpDir(), shell: "/bin/sh", now: NOW });
    const checks = runChecks(facts);

    expect(snapshot(devhqDir)).toEqual(before);
    expect(facts.data.ok).toBe(true);
    expect(checks.find((c) => c.name === "database")!.detail).toContain(`${PENDING_ON_V1} migrations pending`);
    expect(checks.find((c) => c.name === "caddyfile")!.state).toBe("failed");
  });

  test("devhq doctor --json prints one JSON line, passes cleanly on single-machine installs, exits 1 on a failed check, and creates no database", () => {
    const e2e = setupE2E();
    const r = e2e.run(["doctor", "--json"], { env: { SHELL: "/bin/sh" } });
    const lines = r.stdout.trim().split("\n");
    expect(lines).toHaveLength(1);
    const report = JSON.parse(lines[0]) as { ok: boolean; checks: { name: string; state: string }[] };
    expect(report.checks).toHaveLength(18);
    expect(report.checks.find((c) => c.name === "database")).toMatchObject({ state: "passed" });
    expect(report.checks.find((c) => c.name === "Herdr's machines")).toMatchObject({ state: "passed" });
    expect(report.checks.find((c) => c.name === "skills")).toMatchObject({ state: "passed" });
    expect(existsSync(join(e2e.home, ".devhq", "devhq.db"))).toBe(false);

    // Trigger a genuine failure (stale Caddyfile) -> ok=false and exit 1
    mkdirSync(join(e2e.home, ".devhq"), { recursive: true });
    writeFileSync(join(e2e.home, ".devhq", "Caddyfile"), "# stale\n");
    const rFail = e2e.run(["doctor", "--json"], { env: { SHELL: "/bin/sh" } });
    const failReport = JSON.parse(rFail.stdout.trim()) as { ok: boolean; checks: { name: string; state: string }[] };
    expect(failReport.ok).toBe(false);
    expect(failReport.checks.find((c) => c.name === "caddyfile")).toMatchObject({ state: "failed" });
    expect(rFail.status).toBe(1);
  });

  test("devhq doctor on a v1 home reports the pending migrations and doesn't apply them", () => {
    const e2e = setupE2E();
    const devhqDir = join(e2e.home, ".devhq");
    mkdirSync(devhqDir);
    buildV1Database(join(devhqDir, "devhq.db"));
    const r = e2e.run(["doctor", "--json"], { env: { SHELL: "/bin/sh" } });
    const report = JSON.parse(r.stdout) as { checks: { name: string; state: string; detail: string }[] };
    expect(report.checks.find((c) => c.name === "database")!.detail).toContain(
      `Schema 0009, with ${PENDING_ON_V1} migrations pending`,
    );
    expect(report.checks.find((c) => c.name === "port allocations")!.state).toBe("passed");
    expect(readDatabase(join(devhqDir, "devhq.db")).applied.at(-1)).toBe(V1_SCHEMA);
    expect(existsSync(join(devhqDir, "backups"))).toBe(false);
  });
});
