import { describe, expect, setDefaultTimeout, test, beforeEach, afterEach } from "bun:test";

setDefaultTimeout(20_000);
import { mkdirSync, writeFileSync, readFileSync, existsSync, realpathSync } from "fs";
import { basename, join } from "path";
import {
  tmpDir,
  cleanupTmpDirs,
  captureOutput,
  askPortServer,
  freePort,
  pidsRunning,
  PORT_SERVER,
  uniqueSleep,
  waitForPortServer,
} from "./helpers";
import { resetConfigCache } from "../src/core/config";
import { getDb, resetDbPath, setDbPath } from "../src/core/db";
import { registerWorkspace } from "../src/core/registry";
import {
  startServices,
  stopServices,
  restartServices,
  getStatus,
  printStatus,
  serviceContext,
  serviceStatus,
  setupServices,
  SILENT,
  waitForService,
  type ServiceStatus,
} from "../src/core/services";
import { lockHolder } from "../src/core/file-lock";
import { workspaceLockFile } from "../src/core/workspace-lock-file";
import { isRunning, markedProcesses, ownPortHolders, processStartTicks, readServiceProcess, serviceMarker, writeServiceProcess } from "../src/core/process";
import { DevhqError, stripAnsi } from "../src/ui";

// ── Constants ───────────────────────────────────────────────────────────────

// Session kill waits up to 3s, so tests need headroom
const SVC_TIMEOUT = 15_000;

// ── Workspace fixture ───────────────────────────────────────────────────────

function createTestWorkspace(): string {
  const dir = tmpDir();

  writeFileSync(
    join(dir, "devhq.yaml"),
    `
project:
  name: test-project
  workspaces_dir: ${dir}/workspaces
  base_branch: main
services:
  alpha:
    path: ./svc-alpha
    port: 19000
    start: "sleep 300"
  beta:
    path: ./svc-beta
    port: 19001
    start: "sleep 300"
    depends_on:
      - alpha
`,
  );

  mkdirSync(join(dir, "svc-alpha"), { recursive: true });
  mkdirSync(join(dir, "svc-beta"), { recursive: true });

  // Workspace metadata. The index is purely ordering metadata now —
  // ports come straight from devhq.yaml regardless of index.
  mkdirSync(join(dir, ".devhq"), { recursive: true });
  writeFileSync(
    join(dir, ".devhq", "workspace.json"),
    JSON.stringify({
      branch: "test-branch",
      index: 1,
      created_at: new Date().toISOString(),
      project: "test-project",
      repo_root: dir,
    }),
  );

  return dir;
}

function createTestWorkspaceWithEnv(): string {
  const dir = tmpDir();

  writeFileSync(
    join(dir, "devhq.yaml"),
    `
project:
  name: test-project
  workspaces_dir: ${dir}/workspaces
  base_branch: main
services:
  api:
    path: ./svc-api
    port: 19000
    start: "sleep 300"
    env:
      PORT: "{{port}}"
      DB_URL: "postgres://localhost:5432/mydb"
      SECRET: "{{$MY_SECRET}}"
`,
  );

  // .env file with secrets
  writeFileSync(join(dir, ".env"), "MY_SECRET=supersecret\n");

  mkdirSync(join(dir, "svc-api"), { recursive: true });

  return dir;
}

function createTestWorkspaceWithHooks(): string {
  const dir = tmpDir();

  mkdirSync(join(dir, "svc-hooked"), { recursive: true });

  writeFileSync(
    join(dir, "devhq.yaml"),
    `
project:
  name: test-project
  workspaces_dir: ${dir}/workspaces
  base_branch: main
services:
  hooked:
    path: ./svc-hooked
    port: 19000
    pre_start: "echo pre-start-ran > ${dir}/svc-hooked/hook.log"
    start: "sleep 300"
    post_start: "echo post-start-ran >> ${dir}/svc-hooked/hook.log"
`,
  );

  return dir;
}

beforeEach(() => {
  resetConfigCache();
  setDbPath(join(tmpDir(), "test.db"));
});

afterEach(() => {
  resetDbPath();
  cleanupTmpDirs();
});

// ── startServices ───────────────────────────────────────────────────────────

describe("startServices", () => {
  test(
    "starts services and returns result",
    async () => {
      const wsDir = createTestWorkspace();
      const result = await startServices(wsDir);

      expect(result.started).toHaveLength(2);
      expect(result.alreadyRunning).toHaveLength(0);
      expect(result.failed).toHaveLength(0);

      // alpha before beta (topo sort)
      expect(result.started[0].name).toBe("alpha");
      expect(result.started[1].name).toBe("beta");

      // Ports come straight from devhq.yaml (no offset).
      expect(result.started[0].port).toBe(19000);
      expect(result.started[1].port).toBe(19001);

      // PIDs are running
      for (const svc of result.started) {
        expect(isRunning(svc.pid)).toBe(true);
      }

      await stopServices(wsDir);
    },
    SVC_TIMEOUT,
  );

  test(
    "reports already running services",
    async () => {
      const wsDir = createTestWorkspace();

      await startServices(wsDir);
      resetConfigCache();
      const result = await startServices(wsDir);

      expect(result.started).toHaveLength(0);
      expect(result.alreadyRunning).toHaveLength(2);

      await stopServices(wsDir);
    },
    SVC_TIMEOUT,
  );

  test(
    "starts only specified services",
    async () => {
      const wsDir = createTestWorkspace();

      const result = await startServices(wsDir, ["alpha"]);
      expect(result.started).toHaveLength(1);
      expect(result.started[0].name).toBe("alpha");

      await stopServices(wsDir);
    },
    SVC_TIMEOUT,
  );

  test("reports failure for missing service directory", async () => {
    const dir = tmpDir();
    writeFileSync(
      join(dir, "devhq.yaml"),
      `
project:
  name: test
  workspaces_dir: ${dir}/workspaces
services:
  ghost:
    path: ./nonexistent
    port: 19000
    start: "sleep 300"
`,
    );

    const result = await startServices(dir);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0].name).toBe("ghost");
    expect(result.failed[0].reason).toContain("directory not found");
  });

  test("throws for unknown service name", async () => {
    const wsDir = createTestWorkspace();
    await expect(startServices(wsDir, ["nonexistent"])).rejects.toThrow(
      /Unknown service/,
    );
  });

  test(
    "creates a service .env from devhq.yaml env when none exists",
    async () => {
      const wsDir = createTestWorkspaceWithEnv();
      await startServices(wsDir);

      const envFile = join(wsDir, "svc-api", ".env");
      expect(existsSync(envFile)).toBe(true);

      const content = readFileSync(envFile, "utf8");
      // PORT comes straight from devhq.yaml's port: 19000 (no offset).
      expect(content).toContain("PORT=19000");
      expect(content).toContain("DB_URL=postgres://localhost:5432/mydb");
      expect(content).toContain("SECRET=supersecret");

      await stopServices(wsDir);
    },
    SVC_TIMEOUT,
  );

  test(
    "overlays devhq.yaml env onto an existing service .env without clobbering hand-edited keys",
    async () => {
      const wsDir = createTestWorkspaceWithEnv();
      // Pre-existing service .env: hand-edited values + a comment block we
      // want to survive across a `devhq start`.
      writeFileSync(
        join(wsDir, "svc-api", ".env"),
        "# user-managed values below\n" +
          "FEATURE_FLAG=on\n" +
          "DB_URL=postgres://hand-edited/db\n" +
          "USER_TOKEN=keep-me\n",
      );

      await startServices(wsDir);

      const content = readFileSync(join(wsDir, "svc-api", ".env"), "utf8");
      // devhq.yaml override wins where the keys collide.
      expect(content).toContain("DB_URL=postgres://localhost:5432/mydb");
      // Hand-edited keys NOT in devhq.yaml survive untouched.
      expect(content).toContain("FEATURE_FLAG=on");
      expect(content).toContain("USER_TOKEN=keep-me");
      // Comments are preserved.
      expect(content).toContain("# user-managed values below");
      // devhq.yaml keys missing from the existing file are appended.
      expect(content).toContain("PORT=19000");
      expect(content).toContain("SECRET=supersecret");

      await stopServices(wsDir);
    },
    SVC_TIMEOUT,
  );

  test(
    "skips overlay when a service path resolves to the workspace root",
    async () => {
      const dir = tmpDir();
      // Service with `path: .` — its .env file IS the workspace root .env,
      // which holds {{$VAR}} secrets and must not be touched.
      writeFileSync(
        join(dir, "devhq.yaml"),
        `
project:
  name: root-service
  workspaces_dir: ${dir}/workspaces
services:
  app:
    path: .
    port: 19000
    start: "sleep 300"
    env:
      MANAGED: "should-not-appear"
`,
      );
      writeFileSync(
        join(dir, ".env"),
        "USER_SECRET=keep-me-untouched\n",
      );

      await startServices(dir);

      // Workspace root .env is exactly what the user wrote — no MANAGED key.
      const content = readFileSync(join(dir, ".env"), "utf8");
      expect(content).toBe("USER_SECRET=keep-me-untouched\n");

      await stopServices(dir);
    },
    SVC_TIMEOUT,
  );

  test(
    "runs pre_start and post_start hooks",
    async () => {
      const wsDir = createTestWorkspaceWithHooks();
      const result = await startServices(wsDir);

      expect(result.started).toHaveLength(1);

      // Check hook ran
      const hookLog = join(wsDir, "svc-hooked", "hook.log");
      // Wait for post_start
      await new Promise((r) => setTimeout(r, 500));

      expect(existsSync(hookLog)).toBe(true);
      const content = readFileSync(hookLog, "utf8");
      expect(content).toContain("pre-start-ran");
      expect(content).toContain("post-start-ran");

      await stopServices(wsDir);
    },
    SVC_TIMEOUT,
  );

  test(
    "aborts service start if pre_start fails",
    async () => {
      const dir = tmpDir();
      mkdirSync(join(dir, "svc"), { recursive: true });

      writeFileSync(
        join(dir, "devhq.yaml"),
        `
project:
  name: test
  workspaces_dir: ${dir}/workspaces
services:
  failing:
    path: ./svc
    port: 19000
    pre_start: "exit 1"
    start: "sleep 300"
`,
      );

      const result = await startServices(dir);
      expect(result.failed).toHaveLength(1);
      expect(result.failed[0].name).toBe("failing");
      expect(result.failed[0].reason).toContain("pre_start failed");
    },
    SVC_TIMEOUT,
  );
});

// ── stopServices ────────────────────────────────────────────────────────────

describe("stopServices", () => {
  test(
    "stops running services and returns result",
    async () => {
      const wsDir = createTestWorkspace();
      const startResult = await startServices(wsDir);
      const pids = startResult.started.map((s) => s.pid);

      resetConfigCache();
      const stopResult = await stopServices(wsDir);

      expect(stopResult.stopped).toHaveLength(2);
      expect(stopResult.failed).toHaveLength(0);

      // Give processes a moment to fully terminate
      await new Promise((r) => setTimeout(r, 500));

      for (const pid of pids) {
        expect(isRunning(pid)).toBe(false);
      }
    },
    SVC_TIMEOUT,
  );

  test("returns empty result when nothing is running", async () => {
    const wsDir = createTestWorkspace();
    const result = await stopServices(wsDir);
    expect(result.stopped).toHaveLength(0);
    expect(result.failed).toHaveLength(0);
  });

  test(
    "stops only specified services",
    async () => {
      const wsDir = createTestWorkspace();
      await startServices(wsDir);
      resetConfigCache();

      const result = await stopServices(wsDir, ["alpha"]);
      expect(result.stopped).toHaveLength(1);
      expect(result.stopped[0]).toBe("alpha");

      // Beta should still be running
      resetConfigCache();
      const status = await getStatus(wsDir);
      const beta = status.find((s) => s.name === "beta");
      expect(beta?.running).toBe(true);

      await stopServices(wsDir);
    },
    SVC_TIMEOUT,
  );
});

describe.skipIf(process.platform !== "linux")("a pid another process has taken since its service died", () => {
  test(
    "isn't the service: svc ps shows it stopped, svc stop kills nothing, svc start starts it",
    async () => {
      const wsDir = createTestWorkspace();
      const other = Bun.spawn(["sleep", "60"], { stdout: "ignore", stderr: "ignore" });
      try {
        writeServiceProcess(wsDir, "alpha", { pid: other.pid, sid: other.pid, port: 19000, start: processStartTicks(other.pid)! - 1 });
        expect((await getStatus(wsDir)).find((st) => st.name === "alpha")?.running).toBe(false);
        writeServiceProcess(wsDir, "alpha", { pid: other.pid, sid: other.pid, port: 19000, start: processStartTicks(other.pid)! - 1 });
        resetConfigCache();
        expect((await stopServices(wsDir, ["alpha"])).stopped).toEqual([]);
        expect(isRunning(other.pid)).toBe(true);
        expect(readServiceProcess(wsDir, "alpha")).toBeNull();

        writeServiceProcess(wsDir, "alpha", { pid: other.pid, sid: other.pid, port: 19000, start: processStartTicks(other.pid)! - 1 });
        resetConfigCache();
        const started = await startServices(wsDir, ["alpha"]);
        expect(started.started.map((st) => st.name)).toEqual(["alpha"]);
        expect(isRunning(other.pid)).toBe(true);
        resetConfigCache();
        await stopServices(wsDir);
      } finally {
        other.kill("SIGKILL");
        await other.exited;
      }
    },
    SVC_TIMEOUT,
  );
});

// ── restartServices ─────────────────────────────────────────────────────────

describe("restartServices", () => {
  test(
    "stops and restarts services with new PIDs",
    async () => {
      const wsDir = createTestWorkspace();
      const first = await startServices(wsDir);
      const oldPids = first.started.map((s) => s.pid);

      resetConfigCache();
      const result = await restartServices(wsDir);

      expect(result.started).toHaveLength(2);
      const newPids = result.started.map((s) => s.pid);
      expect(newPids[0]).not.toBe(oldPids[0]);

      await stopServices(wsDir);
    },
    SVC_TIMEOUT,
  );
});

// ── getStatus ───────────────────────────────────────────────────────────────

describe("getStatus", () => {
  test("returns status for all services", async () => {
    const wsDir = createTestWorkspace();
    const statuses = await getStatus(wsDir);

    expect(statuses).toHaveLength(2);
    expect(statuses[0].name).toBe("alpha");
    expect(statuses[1].name).toBe("beta");
    expect(statuses[0].running).toBe(false);
    expect(statuses[1].running).toBe(false);
  });

  test(
    "reflects running state after start",
    async () => {
      const wsDir = createTestWorkspace();
      await startServices(wsDir);
      resetConfigCache();

      const statuses = await getStatus(wsDir);
      expect(statuses[0].running).toBe(true);
      expect(statuses[1].running).toBe(true);
      expect(statuses[0].pid).not.toBeNull();
      // Running with no health check is unknown, never healthy.
      expect(statuses.map((st) => [st.state, st.hasCheck, st.check])).toEqual([
        ["unknown", false, null],
        ["unknown", false, null],
      ]);

      await stopServices(wsDir);
    },
    SVC_TIMEOUT,
  );
});

// ── printStatus ─────────────────────────────────────────────────────────────

describe("printStatus", () => {
  const NOW = 1_800_000_000_000;
  const status = (over: Partial<ServiceStatus> & Pick<ServiceStatus, "name" | "state">): ServiceStatus => ({
    running: ["healthy", "starting", "unhealthy", "unknown"].includes(over.state),
    pid: null,
    port: 3000,
    logFile: "",
    hasCheck: true,
    check: null,
    startedAt: null,
    exit: null,
    ...over,
  });

  test("each service's health, never just running, with what explains it", () => {
    const statuses = [
      status({ name: "api", state: "healthy", pid: 123, check: { ok: true, detail: "GET /health → 200" } }),
      status({ name: "web", state: "unknown", pid: 124, hasCheck: false }),
      status({ name: "db", state: "starting", pid: 125, check: { ok: false, detail: "nothing listens on :5432" } }),
      status({ name: "jobs", state: "exited", exit: { code: 1, signal: null, at: NOW - 120_000 } }),
      status({ name: "mail", state: "stopped" }),
    ];

    const plain = stripAnsi(captureOutput(() => printStatus(statuses, NOW)));

    expect(plain).toMatch(/api\s+healthy\s+:3000\s+pid 123\s+GET \/health → 200/);
    expect(plain).toMatch(/web\s+unknown\s+:3000\s+pid 124\s+no health check/);
    expect(plain).toMatch(/db\s+starting .*nothing listens on :5432/);
    expect(plain).toMatch(/jobs\s+exited .*exited 1, 2m ago/);
    expect(plain).toMatch(/mail\s+stopped/);
    expect(plain).not.toContain("running");
    expect(plain).toContain("1/5 healthy · 1 starting · 1 unknown · 1 exited");
    expect(plain).toContain("devhq svc why jobs");
    expect(plain).toContain("devhq svc logs");
  });

  test("shows start hint when all stopped", () => {
    const plain = stripAnsi(captureOutput(() => printStatus([status({ name: "api", state: "stopped" })], NOW)));
    expect(plain).toContain("0/1 healthy");
    expect(plain).toContain("devhq svc start");
  });

  test("handles empty services", () => {
    const output = captureOutput(() => printStatus([]));
    expect(stripAnsi(output)).toContain("No services configured");
  });

  test("shows all-green when everything is healthy", () => {
    const statuses = [status({ name: "a", state: "healthy", pid: 1 }), status({ name: "b", state: "healthy", pid: 2 })];
    expect(stripAnsi(captureOutput(() => printStatus(statuses, NOW)))).toContain("2/2 healthy");
  });
});

// ── Health checks, on real processes ────────────────────────────────────────

/** A workspace whose one service, `web`, runs `start` on `port` with `health` (YAML lines) as its check. */
function healthWorkspace(o: { port: number; start?: string; health?: string }): string {
  const dir = realpathSync(tmpDir());
  mkdirSync(join(dir, "web"));
  writeFileSync(
    join(dir, "devhq.yaml"),
    `
project:
  name: healthy
  workspaces_dir: ${dir}/..
services:
  web:
    path: ./web
    port: ${o.port}
    start: "${o.start ?? `${process.execPath} ${PORT_SERVER} {{port}}`}"
${o.health ? `    health:\n${o.health.trim().split("\n").map((l) => `      ${l.trim()}`).join("\n")}` : ""}
`,
  );
  return dir;
}

describe("health in svc ps", () => {
  test(
    "a passing check is healthy, a failing one is starting and then unhealthy, and a run that ended says how",
    async () => {
      const port = freePort();
      const ws = healthWorkspace({ port, health: "http: /" });
      try {
        await startServices(ws);
        await waitForPortServer(port);
        resetConfigCache();
        expect((await getStatus(ws))[0]).toMatchObject({
          state: "healthy",
          running: true,
          hasCheck: true,
          check: { ok: true, detail: "GET / → 200" },
          startedAt: expect.any(Number),
          exit: null,
        });

        // The same server, checked where it answers 503: starting within the start period, then unhealthy.
        writeFileSync(join(ws, "devhq.yaml"), readFileSync(join(ws, "devhq.yaml"), "utf8").replace("http: /", "http: /status/503\n      start_period: 1h"));
        resetConfigCache();
        expect((await getStatus(ws))[0]).toMatchObject({ state: "starting", check: { ok: false, detail: "GET /status/503 → 503" } });
        writeFileSync(join(ws, "devhq.yaml"), readFileSync(join(ws, "devhq.yaml"), "utf8").replace("start_period: 1h", "start_period: 1ms"));
        resetConfigCache();
        expect((await getStatus(ws))[0].state).toBe("unhealthy");

        // Killed by hand: it exited, by that signal, and its pid file is dropped.
        const pid = readServiceProcess(ws, "web")!.pid;
        process.kill(pid, "SIGTERM");
        await new Promise((r) => setTimeout(r, 400));
        resetConfigCache();
        expect((await getStatus(ws))[0]).toMatchObject({ state: "exited", running: false, check: null, exit: { code: 143, signal: "SIGTERM" } });
        expect(readServiceProcess(ws, "web")).toBeNull();

        // A stop is no exit.
        resetConfigCache();
        await startServices(ws);
        resetConfigCache();
        await stopServices(ws);
        resetConfigCache();
        expect((await getStatus(ws))[0]).toMatchObject({ state: "stopped", exit: null });
      } finally {
        resetConfigCache();
        await stopServices(ws);
      }
    },
    SVC_TIMEOUT,
  );

  test(
    "a running service is checked on the port it started on, even after its allocation moved",
    async () => {
      const [first, moved] = [freePort(), freePort()];
      const ws = duoWorkspace({ allocated: first, declared: freePort() });
      writeFileSync(join(ws, "devhq.yaml"), readFileSync(join(ws, "devhq.yaml"), "utf8") + "    health:\n      http: /\n");
      try {
        resetConfigCache();
        await startServices(ws);
        await waitForPortServer(first);
        getDb().run("UPDATE workspaces SET ports_json = ? WHERE dir = ?", [JSON.stringify({ web: moved }), ws]);
        resetConfigCache();
        expect((await getStatus(ws))[0]).toMatchObject({ state: "healthy", port: first, check: { ok: true } });
      } finally {
        resetConfigCache();
        await stopServices(ws);
      }
    },
    SVC_TIMEOUT,
  );

  test(
    "what acts on a running service gets the port it started on, in its command and its env alike, after its allocation moved: its check, its setup, its stop hooks",
    async () => {
      const [first, moved] = [freePort(), freePort()];
      const ws = duoWorkspace({ allocated: first, declared: freePort(), start: "sleep 300" });
      const check = `test "$PORT" = {{port}} && test "$WEB_PORT" = {{web.port}} && test "$GREETING" = hello-{{port}}-{{port}} && test {{port}} = ${first}`;
      const record = (file: string) => JSON.stringify(`echo {{port}} {{web.port}} $PORT $WEB_PORT > ${join(ws, file)}`);
      writeFileSync(
        join(ws, "devhq.yaml"),
        readFileSync(join(ws, "devhq.yaml"), "utf8") +
          `    health:\n      command: ${JSON.stringify(check)}\n    setup: ${record("setup-port.txt")}\n    pre_stop: ${record("stop-port.txt")}\n`,
      );
      const recorded = (file: string) => readFileSync(join(ws, file), "utf8").trim();
      try {
        resetConfigCache();
        await startServices(ws);
        getDb().run("UPDATE workspaces SET ports_json = ? WHERE dir = ?", [JSON.stringify({ web: moved }), ws]);
        resetConfigCache();
        expect((await getStatus(ws))[0]).toMatchObject({ state: "healthy", port: first, check: { ok: true } });

        resetConfigCache();
        expect((await setupServices(ws, ["web"])).steps).toEqual([expect.objectContaining({ step: "setup", ok: true })]);
        expect(recorded("setup-port.txt")).toBe(`${first} ${first} ${first} ${first}`);
        resetConfigCache();
        await stopServices(ws);
        expect(recorded("stop-port.txt")).toBe(`${first} ${first} ${first} ${first}`);
      } finally {
        resetConfigCache();
        await stopServices(ws);
      }
    },
    SVC_TIMEOUT,
  );

  test(
    "a tcp check on a service that never listens is starting, then unhealthy",
    async () => {
      const port = freePort();
      const ws = healthWorkspace({ port, start: "sleep 300", health: "tcp: true\nstart_period: 1500ms" });
      try {
        await startServices(ws);
        resetConfigCache();
        expect((await getStatus(ws))[0]).toMatchObject({ state: "starting", check: { ok: false, detail: `nothing listens on :${port}` } });
        await new Promise((r) => setTimeout(r, 1500));
        expect((await getStatus(ws))[0].state).toBe("unhealthy");
      } finally {
        resetConfigCache();
        await stopServices(ws);
      }
    },
    SVC_TIMEOUT,
  );

  test(
    "a tcp check whose template fills to no port fails its probe; the status still answers",
    async () => {
      const ws = healthWorkspace({ port: freePort(), start: "sleep 300", health: 'tcp: "{{$DEVHQ_TEST_NO_SUCH_PORT}}"' });
      try {
        await startServices(ws);
        resetConfigCache();
        expect((await getStatus(ws))[0]).toMatchObject({ state: "starting", check: { ok: false, detail: 'health tcp fills to "", not a port' } });
      } finally {
        resetConfigCache();
        await stopServices(ws);
      }
    },
    SVC_TIMEOUT,
  );
});

// ── Waiting for health ──────────────────────────────────────────────────────

/** A workspace of the services given, each `{ start, health?, depends_on? }`, every one in ./svc. */
function waitWorkspace(services: Record<string, { start: string; port?: number; health?: string; depends_on?: string[] }>): string {
  const dir = realpathSync(tmpDir());
  mkdirSync(join(dir, "svc"));
  const blocks = Object.entries(services).map(([name, svc]) =>
    [
      `  ${name}:`,
      `    path: ./svc`,
      `    port: ${svc.port ?? freePort()}`,
      `    start: ${JSON.stringify(svc.start)}`,
      ...(svc.depends_on ? [`    depends_on: [${svc.depends_on.join(", ")}]`] : []),
      ...(svc.health ? ["    health:", ...svc.health.split("\n").map((l) => `      ${l.trim()}`)] : []),
    ].join("\n"),
  );
  writeFileSync(join(dir, "devhq.yaml"), `project:\n  name: waits\n  workspaces_dir: ${dir}/..\nservices:\n${blocks.join("\n")}\n`);
  return dir;
}

const server = `${process.execPath} ${PORT_SERVER} {{port}}`;

describe("waiting for health", () => {
  test(
    "--wait returns once every service is healthy; one with no check is waited on not at all, and says so",
    async () => {
      const ws = waitWorkspace({
        web: { start: `sleep 2; exec ${server}`, health: "http: /\ninterval: 100ms" },
        worker: { start: "sleep 300" },
      });
      try {
        const result = await startServices(ws, undefined, { wait: true, timeoutMs: 10_000 });
        expect(result.failed).toEqual([]);
        const byName = Object.fromEntries(result.waited.map((w) => [w.name, w]));
        expect(byName.web).toMatchObject({ ok: true, state: "healthy", detail: "GET / → 200" });
        expect(byName.web.waitedMs).toBeGreaterThan(200);
        expect(byName.worker).toMatchObject({ ok: true, state: "unknown", note: expect.stringContaining("declares no health check") });
      } finally {
        resetConfigCache();
        await stopServices(ws);
      }
    },
    SVC_TIMEOUT,
  );

  test(
    "a service that ends while waited on fails at once, with how it ended and its log's last lines",
    async () => {
      const ws = waitWorkspace({ web: { start: "echo starting up; sleep 1; echo cannot bind >&2; exit 2", health: "tcp: true\ninterval: 100ms" } });
      try {
        const began = Date.now();
        const result = await startServices(ws, undefined, { wait: true, timeoutMs: 20_000 });
        expect(Date.now() - began).toBeLessThan(5_000);
        expect(result.waited).toEqual([
          { name: "web", ok: false, state: "exited", detail: "exited 2", waitedMs: expect.any(Number), logTail: ["starting up", "cannot bind"] },
        ]);
      } finally {
        resetConfigCache();
        await stopServices(ws);
      }
    },
    SVC_TIMEOUT,
  );

  test(
    "one that never becomes healthy fails when the timeout passes, with its check's last answer",
    async () => {
      const port = freePort();
      const ws = waitWorkspace({ web: { start: "echo waiting; sleep 300", port, health: "tcp: true\ninterval: 100ms" } });
      try {
        const result = await startServices(ws, undefined, { wait: true, timeoutMs: 800 });
        expect(result.waited).toEqual([
          { name: "web", ok: false, state: "starting", detail: `nothing listens on :${port}`, waitedMs: expect.any(Number), logTail: ["waiting"] },
        ]);
        expect(result.waited[0].waitedMs).toBeGreaterThanOrEqual(800);
        resetConfigCache();
        expect(await waitForService(ws, "web", 200)).toMatchObject({ ok: false, state: "starting" });
        await expect(waitForService(ws, "nope", 200)).rejects.toThrow(/Unknown service: nope/);
      } finally {
        resetConfigCache();
        await stopServices(ws);
      }
    },
    SVC_TIMEOUT,
  );

  test(
    "a dependency with a check is waited on first; one that doesn't become healthy fails what depends on it",
    async () => {
      const ws = waitWorkspace({
        db: { start: `sleep 0.8; exec ${server}`, health: "http: /\ninterval: 100ms" },
        api: { start: "sleep 300", depends_on: ["db"] },
      });
      try {
        const result = await startServices(ws);
        expect(result.started.map((r) => r.name)).toEqual(["db", "api"]);
        // api started only once db answered.
        const dbAnswered = (await serviceStatus(serviceContext(ws), "db")).startedAt!;
        expect(readServiceProcess(ws, "api")!.started_at! - dbAnswered).toBeGreaterThan(700);
      } finally {
        resetConfigCache();
        await stopServices(ws);
      }

      const port = freePort();
      const stuck = waitWorkspace({
        db: { start: "sleep 300", port, health: "tcp: true\ninterval: 100ms" },
        api: { start: "sleep 300", depends_on: ["db"] },
      });
      try {
        resetConfigCache();
        const result = await startServices(stuck, undefined, { timeoutMs: 500 });
        expect(result.started.map((r) => r.name)).toEqual(["db"]);
        expect(result.failed).toEqual([
          { name: "api", reason: `depends on db, which is starting (nothing listens on :${port}): devhq svc why db` },
        ]);
      } finally {
        resetConfigCache();
        await stopServices(stuck);
      }
    },
    SVC_TIMEOUT,
  );

  test(
    "a service that exits at once says how, with its log",
    async () => {
      const ws = waitWorkspace({ web: { start: "echo boom; exit 3" } });
      const result = await startServices(ws);
      expect(result.failed).toEqual([{ name: "web", reason: "exited 3 at once", logTail: ["boom"] }]);
    },
    SVC_TIMEOUT,
  );

  test(
    "a wait ends at its deadline: a probe gets only what is left of it, and a pass after it isn't a success",
    async () => {
      // Its check passes, but takes 0.4s of its 2s probe timeout.
      const ws = waitWorkspace({ web: { start: "sleep 300", health: "command: sleep 0.4" } });
      try {
        await startServices(ws);
        resetConfigCache();
        const began = Date.now();
        const w = await waitForService(ws, "web", 50);
        expect(Date.now() - began).toBeLessThan(300);
        expect(w).toMatchObject({ ok: false, state: "starting", detail: expect.stringContaining("didn't finish") });
      } finally {
        resetConfigCache();
        await stopServices(ws);
      }
    },
    SVC_TIMEOUT,
  );

  test(
    "a service that ends while its check runs isn't healthy, though the check passed",
    async () => {
      // It ends about a second after its start; its check, begun before that, passes after it.
      const ws = waitWorkspace({ web: { start: "sleep 1", health: "command: sleep 1.2\ntimeout: 3s" } });
      try {
        expect((await startServices(ws)).started.map((r) => r.name)).toEqual(["web"]);
        resetConfigCache();
        expect(await waitForService(ws, "web", 5_000)).toMatchObject({ ok: false, state: "exited", detail: "exited 0" });
        resetConfigCache();
        expect((await getStatus(ws))[0]).toMatchObject({ state: "exited", running: false, check: null });
      } finally {
        resetConfigCache();
        await stopServices(ws);
      }
    },
    SVC_TIMEOUT,
  );
});

// ── One service, acted on twice at once ─────────────────────────────────────

describe("two starts of one service at once", () => {
  test(
    "start it once: the second shares the workspace's lock and waits at the service's, finding it running; a stop at the same time waits for the start",
    async () => {
      const marker = uniqueSleep();
      const ws = waitWorkspace({ web: { start: `sleep ${marker}` } });
      try {
        const [a, b] = await Promise.all([startServices(ws, undefined, { say: SILENT }), startServices(ws, undefined, { say: SILENT })]);
        const pid = readServiceProcess(ws, "web")!.pid;
        expect([a.started, a.alreadyRunning]).toEqual([[{ name: "web", port: expect.any(Number), pid }], []]);
        expect([b.started, b.alreadyRunning]).toEqual([[], [{ name: "web", port: expect.any(Number), pid }]]);
        expect(pidsRunning("sleep", marker)).toEqual([pid]);

        // A stop while a start is under way stops what the start started, not nothing.
        resetConfigCache();
        await stopServices(ws);
        const [started, stopped] = await Promise.all([startServices(ws), stopServices(ws)]);
        expect(started.started.map((r) => r.name)).toEqual(["web"]);
        expect(stopped.stopped).toEqual(["web"]);
        expect(pidsRunning("sleep", marker)).toEqual([]);
      } finally {
        resetConfigCache();
        await stopServices(ws);
        for (const pid of pidsRunning("sleep", marker)) process.kill(pid, "SIGKILL");
      }
    },
    SVC_TIMEOUT,
  );

  test(
    "a stop that waits on a start says what holds the service, and whose it is",
    async () => {
      const marker = uniqueSleep();
      const ws = waitWorkspace({ web: { start: `sleep ${marker}` } });
      const said: string[] = [];
      const say = { info: (m: string) => said.push(stripAnsi(m)), warn() {}, step: () => ({ done() {}, fail() {} }) };
      try {
        const starting = startServices(ws, undefined, { say: SILENT });
        const stopped = await stopServices(ws, undefined, { say });
        await starting;
        expect(stopped.stopped).toEqual(["web"]);
        expect(said).toContain(`web is busy with \`svc start web\` (pid ${process.pid}): waiting for it to finish`);
      } finally {
        resetConfigCache();
        await stopServices(ws);
        for (const pid of pidsRunning("sleep", marker)) process.kill(pid, "SIGKILL");
      }
    },
    SVC_TIMEOUT,
  );

  test(
    "--wait's wait for health comes once the workspace's lock is let go: it starts nothing",
    async () => {
      // Its server comes up 3 s after its start, well after the start's 0.5 s look at it.
      const ws = waitWorkspace({ web: { start: `sleep 3; exec ${server}`, health: "http: /\ninterval: 100ms" } });
      try {
        const lock = workspaceLockFile(ws);
        let settled = false;
        const starting = startServices(ws, undefined, { wait: true, timeoutMs: 10_000, say: SILENT }).finally(() => {
          settled = true;
        });
        // Taken as the call begins, before its first await.
        expect(lockHolder(lock)?.heldBy?.what).toBe("svc start");
        for (let i = 0; i < 200 && lockHolder(lock) && !settled; i++) await Bun.sleep(25);
        expect([lockHolder(lock), settled]).toEqual([null, false]);
        const result = await starting;
        expect(result.waited.map((w) => [w.name, w.ok])).toEqual([["web", true]]);
      } finally {
        resetConfigCache();
        await stopServices(ws);
      }
    },
    SVC_TIMEOUT,
  );
});

// ── Two workspaces of one project, side by side ─────────────────────────────

/**
 * A registered workspace of project "duo" whose `web` service is the real
 * port-server, bound to {{port}}, with `web` allocated `allocated`. Its
 * devhq.yaml declares `declared` for web, the port every workspace used to
 * get.
 */
function duoWorkspace(opts: { allocated: number; declared: number; start?: string }): string {
  const dir = realpathSync(tmpDir());
  mkdirSync(join(dir, "web"));
  writeFileSync(
    join(dir, "devhq.yaml"),
    `
project:
  name: duo
  workspaces_dir: ${dir}/..
services:
  web:
    path: ./web
    port: ${opts.declared}
    addressable: true
    port_env: WEB_PORT
    start: "${opts.start ?? `${process.execPath} ${PORT_SERVER} {{port}}`}"
    env:
      GREETING: "hello-{{port}}-{{web.port}}"
`,
  );
  // Named by its own folder, not its port: the OS can hand the same free port to two calls in a row.
  registerWorkspace("duo", dir, {
    dir,
    branch: `b-${basename(dir)}`,
    index: 1,
    created_at: "2026-01-01",
    slug: `b-${basename(dir)}`,
    ports: { web: opts.allocated },
  });
  return dir;
}

describe("two workspaces of one project", () => {
  test(
    "each runs on its own allocated port, and stopping one leaves the other serving",
    async () => {
      const declared = freePort();
      const [portA, portB] = [freePort(), freePort()];
      const a = duoWorkspace({ allocated: portA, declared });
      const b = duoWorkspace({ allocated: portB, declared });
      try {
        expect((await startServices(a)).started).toEqual([
          { name: "web", port: portA, pid: expect.any(Number) },
        ]);
        resetConfigCache();
        expect((await startServices(b)).started[0].port).toBe(portB);

        // The process, {{port}}, {{web.port}}, PORT and the env block all got the allocation.
        expect(await waitForPortServer(portA)).toMatchObject({
          port: portA,
          PORT: String(portA),
          greeting: `hello-${portA}-${portA}`,
          workspace: a,
        });
        expect(await waitForPortServer(portB)).toMatchObject({ port: portB, workspace: b });
        expect(await askPortServer(declared)).toBeNull();
        expect(readFileSync(join(a, "web", ".env"), "utf8")).toContain(`GREETING=hello-${portA}-${portA}`);

        resetConfigCache();
        await stopServices(a);
        expect(await askPortServer(portA)).toBeNull();
        expect(await askPortServer(portB)).toMatchObject({ port: portB, workspace: b });
      } finally {
        resetConfigCache();
        await stopServices(a);
        resetConfigCache();
        await stopServices(b);
      }
    },
    SVC_TIMEOUT,
  );

  test(
    "stop kills a process that left the service's session but still holds its port",
    async () => {
      const port = freePort();
      // `POSIX::setsid` puts the server in a session of its own, out of reach of
      // the session-group kill (portable across Linux and macOS); `sleep` keeps the service "running".
      const ws = duoWorkspace({
        allocated: port,
        declared: freePort(),
        start: `perl -MPOSIX=setsid -e 'setsid(), exec @ARGV' -- ${process.execPath} ${PORT_SERVER} {{port}} & sleep 300`,
      });
      try {
        await startServices(ws);
        const server = await waitForPortServer(port);
        expect(server).not.toBeNull();
        expect(ownPortHolders(port, serviceMarker(ws, "web"))).toEqual([server!.pid as number]);

        resetConfigCache();
        await stopServices(ws);
        expect(await askPortServer(port)).toBeNull();
        expect(isRunning(server!.pid as number)).toBe(false);
      } finally {
        resetConfigCache();
        await stopServices(ws);
      }
    },
    SVC_TIMEOUT,
  );

  test(
    "stop ends what a service left running once its program had exited: a server that daemonizes, with or without its pid file",
    async () => {
      // The program puts the server in a session of its own and exits: at once, or a second later.
      for (const exits of ["exit 0", "sleep 1"]) {
        const port = freePort();
        const ws = duoWorkspace({ allocated: port, declared: freePort(), start: `perl -MPOSIX=setsid -e 'setsid(), exec @ARGV' -- ${process.execPath} ${PORT_SERVER} {{port}} & ${exits}` });
        const marker = serviceMarker(ws, "web");
        try {
          resetConfigCache();
          const started = await startServices(ws);
          const server = await waitForPortServer(port);
          expect(server).not.toBeNull();
          if (exits === "exit 0") {
            expect(started.failed).toMatchObject([{ name: "web", reason: "exited 0 at once" }]);
            expect(readServiceProcess(ws, "web")).toBeNull();
          } else {
            expect(started.started.map((r) => r.name)).toEqual(["web"]);
            await new Promise((r) => setTimeout(r, 1200));
            expect(isRunning(readServiceProcess(ws, "web")!.pid)).toBe(false);
          }

          resetConfigCache();
          expect((await stopServices(ws)).stopped).toEqual(["web"]);
          expect(await askPortServer(port)).toBeNull();
          expect(isRunning(server!.pid as number)).toBe(false);
          // Nothing of it is left, its log writer included.
          expect(markedProcesses(marker)).toEqual([]);
          expect(readServiceProcess(ws, "web")).toBeNull();
        } finally {
          for (const pid of markedProcesses(marker)) process.kill(pid, "SIGKILL");
        }
      }
    },
    SVC_TIMEOUT,
  );
});
