import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "fs";
import { join } from "path";
import { resetConfigCache, type ServiceConfig } from "../src/core/config";
import { resetDbPath, setDbPath } from "../src/core/db";
import type { Listener } from "../src/core/doctor";
import { checkEnv, diagnose, envRefs, portHolders, whatFacts, whyService, type WhyFacts } from "../src/core/service-why";
import { startServices, stopServices, type ServiceStatus } from "../src/core/services";
import { cleanupTmpDirs, freePort, PORT_SERVER, tmpDir, waitForPortServer } from "./helpers";

beforeEach(() => {
  resetConfigCache();
  setDbPath(join(tmpDir(), "test.db"));
});

afterEach(() => {
  resetDbPath();
  cleanupTmpDirs();
});

const NOW = 1_800_000_000_000;

const status = (over: Partial<ServiceStatus> = {}): ServiceStatus => ({
  name: "web",
  state: "stopped",
  running: false,
  pid: null,
  port: 30012,
  logFile: "/w/.devhq/logs/web.log",
  hasCheck: true,
  check: null,
  startedAt: null,
  exit: null,
  ...over,
});

const facts = (over: Partial<WhyFacts> = {}): WhyFacts => ({
  name: "web",
  status: status(),
  startPeriodMs: 60_000,
  checksOwnPort: true,
  port: { ok: true, holders: [], unnamed: [] },
  env: { missing: [], empty: [], used: 0 },
  deps: [],
  declares: { install: false, setup: false },
  record: undefined,
  memory: null,
  hasLog: true,
  logTail: [],
  setupLog: ".devhq/logs/web.setup.log",
  ...over,
});

const running = (over: Partial<ServiceStatus> = {}) => status({ state: "unhealthy", running: true, pid: 42, startedAt: NOW - 120_000, ...over });
const foreign = { pid: 4411, name: "node", cwd: "/home/x/other", address: "127.0.0.1", own: false, service: null };
const ownHolder = (address = "127.0.0.1") => ({ pid: 42, name: "node", cwd: "/w", address, own: true, service: { workspace: "/w", service: "web" } });

describe("diagnose: the likely cause first, and its fix", () => {
  test("healthy: nothing wrong, the check's answer", () => {
    const why = diagnose(facts({ status: running({ state: "healthy", check: { ok: true, detail: "GET /health → 200" } }), port: { ok: true, holders: [ownHolder()], unnamed: [] } }), NOW);
    expect(why).toMatchObject({ ok: true, state: "healthy", answer: "web is healthy: GET /health → 200 on :30012.", cause: null, fix: null });
    expect(why.facts.map((f) => [f.name, f.ok])).toEqual([["process", true], ["health", true], ["port", true], ["env", true], ["dependencies", true]]);
  });

  test("not running, its port held by another process: that, and how to free it", () => {
    const why = diagnose(facts({ status: status({ state: "exited", exit: { code: 1, signal: null, at: NOW - 60_000 } }), port: { ok: true, holders: [foreign], unnamed: [] } }), NOW);
    expect(why.answer).toBe("web isn't running: port 30012 is held by pid 4411 (node, in /home/x/other).");
    expect(why.fix).toBe("stop it if it isn't needed: kill 4411, then devhq svc start web");
    expect(why.facts[0]).toEqual({ name: "port", ok: false, text: "30012 is held by pid 4411 (node, in /home/x/other), not web" });
    expect(why.facts[1]).toEqual({ name: "process", ok: false, text: "exited 1, 1 min ago" });
  });

  test("held by another devhq service: stop it in its own workspace", () => {
    const other = { ...foreign, service: { workspace: "/w/feat-b", service: "web" } };
    expect(diagnose(facts({ port: { ok: true, holders: [other], unnamed: [] } }), NOW).fix).toBe(
      "stop it there: cd /w/feat-b && devhq svc stop web, then devhq svc start web",
    );
  });

  test("a leftover of its last run on its port", () => {
    const why = diagnose(facts({ port: { ok: true, holders: [ownHolder()], unnamed: [] } }), NOW);
    expect(why.cause).toBe("pid 42 (node, in /w; web of /w), left over from its last run, still holds port 30012");
    expect(why.fix).toBe("kill 42, then devhq svc start web");
  });

  test("a dependency that isn't up comes before what the log says", () => {
    const why = diagnose(facts({ status: status({ state: "exited", exit: { code: 1, signal: null, at: NOW } }), deps: [{ name: "db", state: "exited", detail: "exited 2" }] }), NOW);
    expect(why).toMatchObject({ cause: "it depends on db, which exited 2", fix: "devhq svc start db" });
    expect(why.facts[0]).toEqual({ name: "dependencies", ok: false, text: "db exited 2" });
    const unhealthy = diagnose(facts({ status: running(), deps: [{ name: "db", state: "unhealthy", detail: "GET / → 503" }] }), NOW);
    expect(unhealthy).toMatchObject({ cause: "it depends on db, which is unhealthy (GET / → 503)", fix: "devhq svc why db" });
  });

  test("a {{$VAR}} that resolves to nothing, and where it is used", () => {
    const why = diagnose(facts({ env: { missing: [{ name: "DB_URL", in: ["env.DB_URL", "start"] }], empty: [], used: 2 } }), NOW);
    expect(why.cause).toBe("DB_URL isn't set (env.DB_URL, start)");
    expect(why.fix).toBe("set DB_URL in the checkout's .env (or the main repo's), then devhq svc start web");
    expect(why.facts[0]).toEqual({ name: "env", ok: false, text: "{{$DB_URL}} (in env.DB_URL, start) isn't set" });
  });

  test("a failed install; a kill by SIGKILL, the out-of-memory killer when memory is low; an exit code with the log", () => {
    const install = diagnose(facts({ declares: { install: true, setup: false }, record: { install: { at: NOW - 3_600_000, ok: false, code: 1 } } }), NOW);
    expect(install).toMatchObject({ cause: "its install failed 1 h ago", fix: "read .devhq/logs/web.setup.log, fix it, then devhq svc start web" });

    const killed = status({ state: "exited", exit: { code: 137, signal: "SIGKILL", at: NOW - 120_000 } });
    const lowMemory = { state: "low" as const, machine: null, freeMb: 300, totalMb: 16_000, thresholdMb: 1024, top: [], services: [], why: "" };
    const oom = diagnose(facts({ status: killed, memory: lowMemory }), NOW);
    expect(oom.cause).toBe("it was killed by SIGKILL 2 min ago, and memory is low now: most likely the out-of-memory killer");
    expect(oom.facts[0]).toEqual({ name: "memory", ok: false, text: "300 MB free of 15.6 GB now" });
    expect(diagnose(facts({ status: killed }), NOW).cause).toBe("it was killed by SIGKILL 2 min ago, by hand or by the out-of-memory killer");

    const exited = diagnose(facts({ status: status({ state: "exited", exit: { code: 3, signal: null, at: NOW - 30_000 } }), logTail: ["Error: boom"] }), NOW);
    expect(exited).toMatchObject({ cause: "it exited 3 just now", fix: "its log's last lines below say why; fix that, then devhq svc start web", logTail: ["Error: boom"] });
  });

  test("stopped, or never started here", () => {
    expect(diagnose(facts(), NOW)).toMatchObject({ answer: "web isn't running: it was stopped.", fix: "devhq svc start web" });
    expect(diagnose(facts({ hasLog: false }), NOW).answer).toBe("web isn't running: it hasn't been started in this workspace.");
  });

  test("running: still starting, nothing of its own on its port, only on ::1, or a check that fails", () => {
    const starting = diagnose(facts({ status: running({ state: "starting", startedAt: NOW - 120_000, check: { ok: false, detail: "nothing listens on :30012" } }), startPeriodMs: 300_000 }), NOW);
    expect(starting).toMatchObject({ cause: "it is still starting, 2 min into its 5 min start period (nothing listens on :30012)", fix: "devhq svc wait web" });

    const elsewhere = diagnose(facts({ status: running({ check: { ok: false, detail: "GET / → connection refused" } }) }), NOW);
    expect(elsewhere.cause).toBe("none of its processes listens on 30012: it may bind another port, or not read PORT");

    const blocked = diagnose(facts({ status: running(), port: { ok: true, holders: [foreign], unnamed: [] } }), NOW);
    expect(blocked.cause).toBe("port 30012 is held by pid 4411 (node, in /home/x/other), so it couldn't bind it");

    const v6 = diagnose(facts({ status: running({ check: { ok: false, detail: "GET /: connection refused" } }), port: { ok: true, holders: [ownHolder("[::1]")], unnamed: [] } }), NOW);
    expect(v6.cause).toBe("it listens on [::1] only, and its check (and Caddy) reach 127.0.0.1");

    const failing = diagnose(facts({ status: running({ check: { ok: false, detail: "GET /health → 500" } }), port: { ok: true, holders: [ownHolder()], unnamed: [] } }), NOW);
    expect(failing).toMatchObject({ ok: false, cause: "its health check fails: GET /health → 500", fix: "its log may say why: devhq svc logs web --since 10m" });
  });

  test("running with no check: nothing devhq can call wrong, and the way to let it tell", () => {
    const listening = diagnose(facts({ status: running({ state: "unknown", hasCheck: false }), checksOwnPort: false, port: { ok: true, holders: [ownHolder()], unnamed: [] } }), NOW);
    expect(listening).toMatchObject({ ok: true, answer: "web is running and listens on 30012, but declares no health check, so devhq can't say it serves." });
    const quiet = diagnose(facts({ status: running({ state: "unknown", hasCheck: false }), checksOwnPort: false }), NOW);
    expect(quiet.ok).toBe(true);
    expect(quiet.answer).toContain("(fine if it serves none)");
  });

  test("ports that can't be listed are unknown, never free", () => {
    const why = diagnose(facts({ port: { ok: false, reason: "ss isn't installed" } }), NOW);
    expect(why.facts.find((f) => f.name === "port")).toEqual({ name: "port", ok: null, text: "couldn't list listening ports: ss isn't installed" });
  });
});

describe("the facts", () => {
  test("envRefs: each {{$VAR}} and where devhq.yaml uses it; checkEnv: unset and empty ones", () => {
    const svc = {
      path: ".",
      port: 1,
      start: "run --token {{$TOKEN}}",
      env: { DB_URL: "{{$DB_URL}}", AGAIN: "{{$TOKEN}}" },
      setup: "migrate {{$DB_URL}}",
      health: { command: "check {{$HEALTH_KEY}}", timeout_ms: 1, interval_ms: 1, start_period_ms: 1 },
    } as ServiceConfig;
    const refs = envRefs(svc);
    expect(refs).toEqual([
      { name: "TOKEN", in: ["start", "env.AGAIN"] },
      { name: "DB_URL", in: ["setup", "env.DB_URL"] },
      { name: "HEALTH_KEY", in: ["health"] },
    ]);
    expect(checkEnv(refs, { TOKEN: "t", DB_URL: "" }, { HEALTH_KEY: undefined })).toEqual({
      missing: [{ name: "HEALTH_KEY", in: ["health"] }],
      empty: [{ name: "DB_URL", in: ["setup", "env.DB_URL"] }],
      used: 3,
    });
    expect(checkEnv(refs, {}, { TOKEN: "a", DB_URL: "b", HEALTH_KEY: "c" }).missing).toEqual([]);
  });

  test("portHolders: this service's processes by its markers, another workspace's by theirs, and ones ss can't name", () => {
    const ws = realpathSync(tmpDir());
    const proc = (pid: number, env: Record<string, string> | null) => ({ pid, name: "node", argv: null, cwd: null, env });
    const listeners: Listener[] = [
      { address: "127.0.0.1", port: 30012, processes: [proc(1, { DEVHQ_WORKSPACE: ws, DEVHQ_SERVICE: "web" }), proc(2, { DEVHQ_WORKSPACE: "/w/b", DEVHQ_SERVICE: "web" })] },
      { address: "[::]", port: 30012, processes: [] },
      { address: "0.0.0.0", port: 9999, processes: [proc(3, null)] },
    ];
    const { holders, unnamed } = portHolders(listeners, 30012, ws, "web");
    expect(holders.map((h) => [h.pid, h.own, h.service?.workspace ?? null])).toEqual([[1, true, ws], [2, false, "/w/b"]]);
    expect(unnamed).toEqual(["[::]"]);
  });

  test(
    "for real: a server already on its port makes it exit, and why names that server, its exit and its log",
    async () => {
      const ws = realpathSync(tmpDir());
      const port = freePort();
      mkdirSync(join(ws, "web"));
      writeFileSync(
        join(ws, "devhq.yaml"),
        `project:\n  name: whys\n  workspaces_dir: ${ws}/..\nservices:\n  web:\n    path: ./web\n    port: ${port}\n    start: "${process.execPath} ${PORT_SERVER} {{port}}"\n    env:\n      TOKEN: "{{$S2D_WHY_UNSET}}"\n    health:\n      http: /\n`,
      );
      const squatter = Bun.spawn([process.execPath, PORT_SERVER, String(port)], { stdout: "ignore", stderr: "ignore" });
      try {
        await waitForPortServer(port);
        const started = await startServices(ws);
        expect(started.failed[0]?.reason).toMatch(/^exited 1 at once/);

        resetConfigCache();
        const f = await whatFacts(ws, "web");
        expect(f.port).toMatchObject({ ok: true, holders: [{ pid: squatter.pid, own: false }] });
        expect(f.env.missing).toEqual([{ name: "S2D_WHY_UNSET", in: ["env.TOKEN"] }]);
        expect(f.status).toMatchObject({ state: "exited", exit: { code: 1 } });
        expect(f.logTail.join("\n")).toContain("EADDRINUSE");

        const why = diagnose(f);
        expect(why.cause).toBe(`port ${port} is held by pid ${squatter.pid} (bun${f.port.ok && f.port.holders[0].cwd ? `, in ${f.port.holders[0].cwd}` : ""})`);
        expect(why.fix).toBe(`stop it if it isn't needed: kill ${squatter.pid}, then devhq svc start web`);

        // Once it's gone and web runs, it is healthy, and still says the unset variable.
        squatter.kill();
        await squatter.exited;
        resetConfigCache();
        await startServices(ws);
        resetConfigCache();
        const healthy = await whyService(ws, "web");
        expect(healthy).toMatchObject({ ok: true, state: "healthy" });
        expect(healthy.facts.find((x) => x.name === "port")).toMatchObject({ ok: true, text: `${port} is held by web itself, on 127.0.0.1` });
        expect(healthy.facts.find((x) => x.name === "env")).toMatchObject({ ok: false });
        await expect(whyService(ws, "nope")).rejects.toThrow(/Unknown service: nope/);
      } finally {
        squatter.kill();
        resetConfigCache();
        await stopServices(ws);
      }
    },
    30_000,
  );
});
