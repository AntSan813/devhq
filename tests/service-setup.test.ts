import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { resetConfigCache } from "../src/core/config";
import { resetDbPath, setDbPath } from "../src/core/db";
import { readServiceProcess, serviceLogPath } from "../src/core/process";
import {
  DEFAULT_INSTALL_INPUTS,
  installHash,
  installInputs,
  installStale,
  parseInstall,
  readSetupRecords,
  recordStep,
  runStep,
  setupLogPath,
  setupPending,
} from "../src/core/service-setup";
import { setupServices, startServices, stopServices } from "../src/core/services";
import { cleanupTmpDirs, freePort, PORT_SERVER, tmpDir } from "./helpers";

const SVC_TIMEOUT = 30_000;

beforeEach(() => {
  resetConfigCache();
  setDbPath(join(tmpDir(), "test.db"));
});

afterEach(() => {
  resetDbPath();
  cleanupTmpDirs();
});

describe("parseInstall", () => {
  const parse = (raw: unknown) => parseInstall(raw, "web", "/x/devhq.yaml");
  test("a command, or run with its inputs", () => {
    expect(parse("bun install")).toEqual({ run: "bun install", inputs: null });
    expect(parse({ run: "pip install -r requirements.txt", inputs: ["requirements.txt"] })).toEqual({
      run: "pip install -r requirements.txt",
      inputs: ["requirements.txt"],
    });
    expect(parse({ run: "make deps" })).toEqual({ run: "make deps", inputs: null });
  });

  test("refuses what isn't, naming the service", () => {
    expect(() => parse("")).toThrow("services.web.install is empty.");
    expect(() => parse(["bun install"])).toThrow("must be a command or a mapping with run.");
    expect(() => parse({ inputs: ["bun.lock"] })).toThrow("needs run: the command.");
    expect(() => parse({ run: "x", inputs: "bun.lock" })).toThrow("inputs must be a list of file paths.");
    expect(() => parse({ run: "x", when: "always" })).toThrow("unknown key: when");
  });
});

describe("what an install ran against", () => {
  test("the inputs: those declared, else the known lockfiles and manifests there", () => {
    const dir = tmpDir();
    writeFileSync(join(dir, "package.json"), "{}");
    writeFileSync(join(dir, "bun.lock"), "lock");
    expect(installInputs(dir, { run: "bun install", inputs: null })).toEqual(["package.json", "bun.lock"]);
    expect(installInputs(dir, { run: "x", inputs: ["deps.txt"] })).toEqual(["deps.txt"]);
    expect(DEFAULT_INSTALL_INPUTS).toContain("requirements.txt");
  });

  test("the hash changes with an input's content, its coming or going, and the command", () => {
    const dir = tmpDir();
    writeFileSync(join(dir, "bun.lock"), "one");
    const first = installHash(dir, "bun install", ["bun.lock", "package.json"]);
    expect(installHash(dir, "bun install", ["package.json", "bun.lock"])).toBe(first);
    writeFileSync(join(dir, "bun.lock"), "two");
    const changed = installHash(dir, "bun install", ["bun.lock", "package.json"]);
    expect(changed).not.toBe(first);
    writeFileSync(join(dir, "package.json"), "{}");
    expect(installHash(dir, "bun install", ["bun.lock", "package.json"])).not.toBe(changed);
    expect(installHash(dir, "bun install --frozen-lockfile", ["bun.lock", "package.json"])).not.toBe(installHash(dir, "bun install", ["bun.lock", "package.json"]));
  });

  test("the record: kept per service and step, written whole; stale until one succeeded on these inputs; setup pending until one succeeded", () => {
    const state = join(tmpDir(), ".devhq");
    expect(readSetupRecords(state)).toEqual({});
    expect(installStale(undefined, "h")).toBe(true);
    expect(setupPending(undefined)).toBe(true);

    recordStep(state, "web", "install", { at: 1, ok: false, code: 1, hash: "h" });
    expect(installStale(readSetupRecords(state).web, "h")).toBe(true);
    recordStep(state, "web", "install", { at: 2, ok: true, code: 0, hash: "h" });
    recordStep(state, "web", "setup", { at: 3, ok: true, code: 0 });
    recordStep(state, "api", "setup", { at: 4, ok: false, code: 2 });
    const records = readSetupRecords(state);
    expect(records).toEqual({
      web: { install: { at: 2, ok: true, code: 0, hash: "h" }, setup: { at: 3, ok: true, code: 0 } },
      api: { setup: { at: 4, ok: false, code: 2 } },
    });
    expect([installStale(records.web, "h"), installStale(records.web, "other")]).toEqual([false, true]);
    expect([setupPending(records.web), setupPending(records.api)]).toEqual([false, true]);

    writeFileSync(join(state, "setup.json"), "{ not json");
    expect(readSetupRecords(state)).toEqual({});
  });

  test("runStep: its exit code, and its output interleaved under a heading in the setup log", () => {
    const dir = tmpDir();
    const log = join(dir, "web.setup.log");
    expect(runStep("install", "echo out; echo err >&2; echo $WHO", dir, { WHO: "web" }, log, 0)).toBe(0);
    expect(runStep("setup", "exit 4", dir, {}, log, 0)).toBe(4);
    expect(readFileSync(log, "utf8")).toBe(
      "── install: echo out; echo err >&2; echo $WHO (1970-01-01T00:00:00.000Z) ──\nout\nerr\nweb\n" +
        "── setup: exit 4 (1970-01-01T00:00:00.000Z) ──\n",
    );
    expect(setupLogPath("/w/.devhq/logs/web.log")).toBe("/w/.devhq/logs/web.setup.log");
  });
});

// ── With real services ──────────────────────────────────────────────────────

/** A workspace whose `web` (the port-server, with an http check) has an install and a setup that count their runs. */
function setupWorkspace(o: { install?: string; setup?: string; health?: boolean } = {}): string {
  const dir = realpathSync(tmpDir());
  mkdirSync(join(dir, "web"));
  writeFileSync(join(dir, "web", "bun.lock"), "v1");
  writeFileSync(
    join(dir, "devhq.yaml"),
    `project:
  name: setups
  workspaces_dir: ${dir}/..
services:
  web:
    path: ./web
    port: ${freePort()}
    start: "${process.execPath} ${PORT_SERVER} {{port}}"
    install: ${JSON.stringify(o.install ?? "echo install >> installs.txt")}
    setup: ${JSON.stringify(o.setup ?? "curl -sf http://127.0.0.1:{{port}}/ > /dev/null && echo setup >> setups.txt")}
${o.health === false ? "" : "    health:\n      http: /\n      interval: 100ms\n"}`,
  );
  return dir;
}

const runs = (ws: string, file: string) => (existsSync(join(ws, "web", file)) ? readFileSync(join(ws, "web", file), "utf8").trim().split("\n").length : 0);

describe("install and setup on svc start", () => {
  test(
    "install runs when its inputs changed and setup on the first start, once it is healthy; both are recorded",
    async () => {
      const ws = setupWorkspace();
      try {
        const first = await startServices(ws);
        expect(first.failed).toEqual([]);
        expect(first.steps.map((s) => [s.step, s.ok])).toEqual([["install", true], ["setup", true]]);
        // setup reached the server: it ran once it was healthy.
        expect([runs(ws, "installs.txt"), runs(ws, "setups.txt")]).toEqual([1, 1]);
        expect(readSetupRecords(join(ws, ".devhq")).web).toMatchObject({
          install: { ok: true, code: 0, hash: expect.any(String) },
          setup: { ok: true, code: 0 },
        });

        // Restarted with nothing changed: neither runs.
        resetConfigCache();
        await stopServices(ws);
        resetConfigCache();
        expect((await startServices(ws)).steps).toEqual([]);
        expect([runs(ws, "installs.txt"), runs(ws, "setups.txt")]).toEqual([1, 1]);

        // Its lockfile changes while it runs: the setup pass installs, and says it needs a restart.
        writeFileSync(join(ws, "web", "bun.lock"), "v2");
        resetConfigCache();
        const pass = await startServices(ws);
        expect(pass.alreadyRunning.map((r) => r.name)).toEqual(["web"]);
        expect(pass.steps.map((s) => s.step)).toEqual(["install"]);
        expect(pass.restartNeeded).toEqual(["web"]);
        expect(runs(ws, "installs.txt")).toBe(2);

        // svc setup runs setup again; install only when asked to.
        resetConfigCache();
        const again = await setupServices(ws);
        expect(again).toEqual({ steps: [expect.objectContaining({ name: "web", step: "setup", ok: true })], skipped: [], restartNeeded: [] });
        resetConfigCache();
        const reinstalled = await setupServices(ws, ["web"], { reinstall: true });
        expect(reinstalled.steps.map((s) => s.step)).toEqual(["install", "setup"]);
        expect(reinstalled.restartNeeded).toEqual(["web"]);
        expect([runs(ws, "installs.txt"), runs(ws, "setups.txt")]).toEqual([3, 3]);
      } finally {
        resetConfigCache();
        await stopServices(ws);
      }
    },
    SVC_TIMEOUT,
  );

  test(
    "a failed install keeps the service from starting and runs again next time; a failed setup leaves it running and pending",
    async () => {
      const ws = setupWorkspace({ install: "echo resolving; echo no registry >&2; exit 1" });
      try {
        const failed = await startServices(ws);
        expect(failed.started).toEqual([]);
        expect(failed.failed).toEqual([{ name: "web", reason: "install failed (exit 1)", logTail: ["resolving", "no registry"] }]);
        expect(readServiceProcess(ws, "web")).toBeNull();
        expect(readSetupRecords(join(ws, ".devhq")).web.install).toMatchObject({ ok: false, code: 1 });
      } finally {
        resetConfigCache();
        await stopServices(ws);
      }

      const broken = setupWorkspace({ setup: "echo migrating; exit 2" });
      try {
        resetConfigCache();
        const result = await startServices(broken);
        expect(result.started.map((r) => r.name)).toEqual(["web"]);
        expect(result.failed).toEqual([
          { name: "web", reason: "setup failed (exit 2); it runs: fix it, then devhq svc setup web", logTail: ["migrating"] },
        ]);
        expect(readServiceProcess(broken, "web")).not.toBeNull();
        expect(setupPending(readSetupRecords(join(broken, ".devhq")).web)).toBe(true);
        expect(readFileSync(setupLogPath(serviceLogPath(broken, "web")), "utf8")).toContain("migrating");
      } finally {
        resetConfigCache();
        await stopServices(broken);
      }
    },
    SVC_TIMEOUT,
  );

  test(
    "svc setup of a stopped service installs if due, and leaves setup for its start, saying so",
    async () => {
      const ws = setupWorkspace();
      const result = await setupServices(ws, ["web"]);
      expect(result.steps.map((s) => [s.step, s.ok])).toEqual([["install", true]]);
      expect(result.skipped).toEqual([{ name: "web", reason: "setup runs against a running service: devhq svc start web runs it on its first start" }]);
      expect(result.restartNeeded).toEqual([]);
      await expect(setupServices(ws, ["nope"])).rejects.toThrow(/Unknown service: nope/);
    },
    SVC_TIMEOUT,
  );

  test(
    "after a failed install setup isn't run, and stays pending, on svc start and svc setup alike",
    async () => {
      // A file in its folder makes each step fail.
      const ws = setupWorkspace({
        install: "test ! -f fail-install || exit 2; echo install >> installs.txt",
        setup: "test ! -f fail-setup || exit 3; echo setup >> setups.txt",
      });
      const web = (file: string) => join(ws, "web", file);
      try {
        // Its first setup fails, so it runs, pending.
        writeFileSync(web("fail-setup"), "");
        expect((await startServices(ws)).steps.map((s) => [s.step, s.ok])).toEqual([["install", true], ["setup", false]]);

        // Its inputs change and the install fails: setup, which would pass now, isn't run.
        rmSync(web("fail-setup"));
        writeFileSync(web("fail-install"), "");
        writeFileSync(web("bun.lock"), "v2");
        resetConfigCache();
        const pass = await startServices(ws);
        expect(pass.steps.map((s) => [s.step, s.ok])).toEqual([["install", false]]);
        expect(pass.failed).toEqual([
          { name: "web", reason: "install failed (exit 2); it still runs on what it had, and its setup waits for an install that succeeds", logTail: [] },
        ]);
        expect(runs(ws, "setups.txt")).toBe(0);
        expect(setupPending(readSetupRecords(join(ws, ".devhq")).web)).toBe(true);

        resetConfigCache();
        const again = await setupServices(ws, ["web"], { reinstall: true });
        expect(again.steps.map((s) => [s.step, s.ok])).toEqual([["install", false]]);
        expect(again.skipped).toEqual([{ name: "web", reason: "setup not run: its install failed (exit 2); fix it, then devhq svc setup web" }]);
        expect(runs(ws, "setups.txt")).toBe(0);
        expect(setupPending(readSetupRecords(join(ws, ".devhq")).web)).toBe(true);
      } finally {
        resetConfigCache();
        await stopServices(ws);
      }
    },
    SVC_TIMEOUT,
  );

  /** A workspace whose `web` lives in ./app, which doesn't exist, with the lines given. */
  const appWorkspace = (lines: string): string => {
    const dir = realpathSync(tmpDir());
    writeFileSync(
      join(dir, "devhq.yaml"),
      `project:\n  name: apps\n  workspaces_dir: ${dir}/..\nservices:\n  web:\n    path: ./app\n    port: ${freePort()}\n    start: sleep 300\n${lines}`,
    );
    return dir;
  };

  test(
    "a pre_start that makes the service's folder runs before its install, which runs in that folder",
    async () => {
      const ws = appWorkspace(`    pre_start: "mkdir -p app && touch app/manifest"\n    install: "test -f manifest && touch installed"\n`);
      try {
        const result = await startServices(ws);
        expect(result.failed).toEqual([]);
        expect(result.steps.map((s) => [s.step, s.ok])).toEqual([["install", true]]);
        expect(existsSync(join(ws, "app", "installed"))).toBe(true);
      } finally {
        resetConfigCache();
        await stopServices(ws);
      }
    },
    SVC_TIMEOUT,
  );

  test(
    "with no folder for the service, install runs nowhere, never in the checkout instead",
    async () => {
      const ws = appWorkspace(`    install: "touch installed"\n`);
      const failed = await startServices(ws);
      expect(failed.failed).toEqual([{ name: "web", reason: "directory not found: ./app" }]);
      expect(failed.steps).toEqual([]);
      resetConfigCache();
      expect((await setupServices(ws, ["web"])).steps).toEqual([
        { name: "web", step: "install", ok: false, code: null, reason: "its folder ./app doesn't exist" },
      ]);
      expect(existsSync(join(ws, "installed"))).toBe(false);
      expect(readServiceProcess(ws, "web")).toBeNull();
    },
    SVC_TIMEOUT,
  );
});
