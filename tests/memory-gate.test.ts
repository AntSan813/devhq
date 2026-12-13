import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "fs";
import { hostname } from "os";
import { join } from "path";
import { resetConfigCache } from "../src/core/config";
import { resetDbPath, setDbPath } from "../src/core/db";
import { decideMemoryGate, memoryGate, memoryRefusal, parseMeminfo, parseVmStat, readMemoryUsers, type MemoryUser } from "../src/core/memory-gate";
import { readServiceProcess } from "../src/core/process";
import { startServices, stopServices } from "../src/core/services";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { cleanupTmpDirs, freePort, tmpDir } from "./helpers";

beforeEach(() => {
  resetConfigCache();
  setDbPath(join(tmpDir(), "test.db"));
});

afterEach(() => {
  resetUserConfigPath();
  resetDbPath();
  cleanupTmpDirs();
});

const MEMINFO = (availableKb: number) => `MemTotal:       16384000 kB\nMemFree:          200000 kB\nMemAvailable:   ${availableKb} kB\nBuffers:           10000 kB\n`;

/** A /proc of `procs`, each `{ name, rssKb, env }`, and meminfo with `availableKb`. */
function fakeProc(availableKb: number, procs: { pid: number; name: string; rssKb?: number; env?: string[] }[]): string {
  const dir = tmpDir();
  writeFileSync(join(dir, "meminfo"), MEMINFO(availableKb));
  for (const p of procs) {
    mkdirSync(join(dir, String(p.pid)));
    writeFileSync(join(dir, String(p.pid), "status"), `Name:\t${p.name}\nState:\tS (sleeping)\n${p.rssKb === undefined ? "" : `VmRSS:\t   ${p.rssKb} kB\n`}`);
    if (p.env) writeFileSync(join(dir, String(p.pid), "environ"), p.env.join("\0") + "\0");
  }
  return dir;
}

describe("parseMeminfo", () => {
  test("MemAvailable and MemTotal in MB; null without them", () => {
    expect(parseMeminfo(MEMINFO(1_048_576))).toEqual({ freeMb: 1024, totalMb: 16000 });
    expect(parseMeminfo("MemTotal: 100 kB\nMemFree: 50 kB\n")).toBeNull();
  });

  test("parseVmStat reads macOS vm_stat page size and reclaimable pages", () => {
    const sample = [
      "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
      "Pages free:                 32768.",
      "Pages active:               100000.",
      "Pages inactive:             65536.",
      "Pages speculative:          16384.",
    ].join("\n");
    expect(parseVmStat(sample, 16 * 1024 * 1024 * 1024)).toEqual({ freeMb: 1792, totalMb: 16384 });
    expect(parseVmStat("unrelated output", 16 * 1024 * 1024 * 1024)).toBeNull();
  });
});

describe("readMemoryUsers", () => {
  test("each process's resident memory and the devhq service it is; kernel threads and gone ones left out", () => {
    const proc = fakeProc(0, [
      { pid: 10, name: "node", rssKb: 512_000, env: ["PATH=/bin", "DEVHQ_WORKSPACE=/w/a", "DEVHQ_SERVICE=web"] },
      { pid: 11, name: "postgres", rssKb: 204_800 },
      { pid: 2, name: "kthreadd" },
    ]);
    expect(readMemoryUsers(proc).sort((a, b) => a.pid - b.pid)).toEqual([
      { pid: 10, name: "node", rssMb: 500, service: { workspace: "/w/a", service: "web" } },
      { pid: 11, name: "postgres", rssMb: 200, service: null },
    ]);
    expect(readMemoryUsers(join(tmpDir(), "none"))).toEqual([]);
  });
});

describe("decideMemoryGate", () => {
  const users: MemoryUser[] = [
    { pid: 1, name: "node", rssMb: 900, service: { workspace: "/w/a", service: "web" } },
    { pid: 2, name: "node", rssMb: 300, service: { workspace: "/w/a", service: "web" } },
    { pid: 3, name: "chrome", rssMb: 2000, service: null },
    { pid: 4, name: "bun", rssMb: 100, service: { workspace: "/w/b", service: "api" } },
  ];
  const reading = (freeMb: number) => ({ freeMb, totalMb: 16_000 });

  test("ok at or above the threshold; low below it, with the biggest processes and devhq's services summed", () => {
    expect(decideMemoryGate({ machine: null, reading: reading(1024), thresholdMb: 1024, users })).toMatchObject({ state: "ok", top: [], services: [] });
    const low = decideMemoryGate({ machine: null, reading: reading(600), thresholdMb: 1024, users });
    expect(low).toMatchObject({ state: "low", freeMb: 600, totalMb: 16_000, thresholdMb: 1024 });
    expect(low.why).toBe("Only 600 MB free of 15.6 GB, below the 1.0 GB devhq keeps free (min_free_memory_mb).");
    expect(low.top.map((u) => u.pid)).toEqual([3, 1, 2, 4]);
    expect(low.services).toEqual([
      { workspace: "/w/a", service: "web", rssMb: 1200 },
      { workspace: "/w/b", service: "api", rssMb: 100 },
    ]);
  });

  test("off at 0; unknown without a reading, which never refuses", () => {
    expect(decideMemoryGate({ machine: null, reading: reading(10), thresholdMb: 0, users }).state).toBe("off");
    expect(decideMemoryGate({ machine: "thinkpad", reading: null, thresholdMb: 1024, users: [], unreadable: "no hc" })).toMatchObject({ state: "unknown", why: "no hc", machine: "thinkpad" });
  });

  test("the refusal says how much is free, what holds memory, and --force-low-memory", () => {
    const err = memoryRefusal(decideMemoryGate({ machine: null, reading: reading(600), thresholdMb: 1024, users }), "web");
    expect(err.code).toBe("MEMORY_LOW");
    expect(err.message).toContain("Not starting web: Only 600 MB free of 15.6 GB");
    expect(err.message).toContain("devhq services holding memory:\n      1.2 GB  web in /w/a");
    expect(err.message).toContain("  2.0 GB  chrome (pid 3)");
    expect(err.detail?.hint).toContain("--force-low-memory");
  });
});

describe("memoryGate", () => {
  test("this machine reads /proc, the processes only when low; another machine is unknown", () => {
    const proc = fakeProc(512 * 1024, [{ pid: 7, name: "java", rssKb: 3_000_000 }]);
    expect(memoryGate(null, { procDir: proc, thresholdMb: 256 })).toMatchObject({ state: "ok", freeMb: 512, top: [] });
    expect(memoryGate(hostname(), { procDir: proc, thresholdMb: 1024 })).toMatchObject({ state: "low", freeMb: 512, top: [{ pid: 7, name: "java" }] });
    expect(memoryGate("thinkpad", { procDir: proc, thresholdMb: 1024 })).toMatchObject({
      state: "unknown",
      why: "devhq reads free memory on this machine only; thinkpad's would need Herdr, which doesn't report it.",
    });
    expect(memoryGate(null, { procDir: join(tmpDir(), "none"), thresholdMb: 1024 }).state).toBe("unknown");
  });

  test("its threshold is min_free_memory_mb from ~/.devhq/config.yaml", () => {
    const config = join(tmpDir(), "config.yaml");
    writeFileSync(config, "min_free_memory_mb: 0\n");
    setUserConfigPath(config);
    expect(memoryGate(null).state).toBe("off");
  });
});

describe("svc start and the gate", () => {
  test(
    "refuses to start when free memory is below the threshold, unless forced; a pass over running services isn't gated",
    async () => {
      const ws = realpathSync(tmpDir());
      mkdirSync(join(ws, "svc"));
      writeFileSync(join(ws, "devhq.yaml"), `project:\n  name: gated\n  workspaces_dir: ${ws}/..\nservices:\n  web:\n    path: ./svc\n    port: ${freePort()}\n    start: sleep 300\n`);
      // No machine has this much free.
      const config = join(tmpDir(), "config.yaml");
      writeFileSync(config, "min_free_memory_mb: 100000000\n");
      setUserConfigPath(config);
      try {
        await expect(startServices(ws)).rejects.toThrow(/Not starting web: Only .* free of .*, below the 97656\.3 GB devhq keeps free/);
        expect(readServiceProcess(ws, "web")).toBeNull();

        resetConfigCache();
        const forced = await startServices(ws, undefined, { forceLowMemory: true });
        expect(forced.started.map((r) => r.name)).toEqual(["web"]);
        expect(forced.memory).toMatchObject({ state: "low" });

        resetConfigCache();
        const pass = await startServices(ws);
        expect(pass.alreadyRunning.map((r) => r.name)).toEqual(["web"]);
        expect(pass.memory).toBeNull();
      } finally {
        resetConfigCache();
        await stopServices(ws);
      }
    },
    30_000,
  );

  test(
    "it is read again before each start: memory that runs low partway through a batch stops the starts after it, each saying why",
    async () => {
      const ws = realpathSync(tmpDir());
      mkdirSync(join(ws, "svc"));
      const service = (name: string) => `  ${name}:\n    path: ./svc\n    port: ${freePort()}\n    start: sleep 300\n`;
      writeFileSync(join(ws, "devhq.yaml"), `project:\n  name: gated\n  workspaces_dir: ${ws}/..\nservices:\n${service("alpha")}${service("beta")}`);
      const gate = (freeMb: number) => decideMemoryGate({ machine: null, reading: { freeMb, totalMb: 16_000 }, thresholdMb: 1024, users: [] });
      // Free memory runs low once alpha is up.
      const readMemoryGate = () => gate(readServiceProcess(ws, "alpha") ? 500 : 8_000);
      try {
        const result = await startServices(ws, undefined, { readMemoryGate });
        expect(result.started.map((r) => r.name)).toEqual(["alpha"]);
        expect(result.failed).toEqual([
          { name: "beta", reason: "not started: Only 500 MB free of 15.6 GB, below the 1.0 GB devhq keeps free (min_free_memory_mb). --force-low-memory starts it anyway." },
        ]);
        expect(result.memory).toMatchObject({ state: "low", freeMb: 500 });
        expect(readServiceProcess(ws, "beta")).toBeNull();

        resetConfigCache();
        const forced = await startServices(ws, undefined, { readMemoryGate, forceLowMemory: true });
        expect(forced.started.map((r) => r.name)).toEqual(["beta"]);
      } finally {
        resetConfigCache();
        await stopServices(ws);
      }
    },
    30_000,
  );
});
