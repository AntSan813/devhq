import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { cleanupTmpDirs, tmpDir } from "./helpers";
import { getDb, resetDbPath, setDbPath } from "../src/core/db";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { createTicket } from "../src/core/tickets";
import { registerProject, registerWorkspace } from "../src/core/registry";
import { homeDir } from "../src/core/paths";
import { createRun, endRun, type NewRun } from "../src/core/ledger/runs";
import { eventsSince } from "../src/core/ledger/events";
import { processStartTicks, readServiceProcess, removeServiceProcess, serviceLiveness, serviceMarker, writeServiceProcess, type Liveness } from "../src/core/process";
import { getStatus, startServices, stopServices } from "../src/core/services";
import { resetConfigCache } from "../src/core/config";
import { eventually } from "./standins";
import { checkServices, watchServices } from "../src/daemon/services";
import { decideService as decide, recordServiceStop, serviceFolders, type ServicePast } from "../src/core/service-events";
import type { Clock } from "../src/daemon/supervisor";

const procs: ReturnType<typeof Bun.spawn>[] = [];

beforeEach(() => {
  const dir = tmpDir();
  setDbPath(join(dir, "devhq.db"));
  setUserConfigPath(join(dir, "config.yaml"));
});

afterEach(async () => {
  for (const p of procs.splice(0)) {
    p.kill("SIGKILL");
    await p.exited;
  }
  resetDbPath();
  resetUserConfigPath();
  cleanupTmpDirs();
});

/** A real process standing in for a service, and its pid file in `dir`, as `svc start` writes it: started now, unless `startedAt` says. */
function serve(dir: string, service = "api", port = 30001, startedAt = Date.now()) {
  const proc = Bun.spawn(["sleep", "60"], { stdout: "ignore", stderr: "ignore" });
  procs.push(proc);
  writeServiceProcess(dir, service, { pid: proc.pid, sid: proc.pid, port, start: processStartTicks(proc.pid) ?? undefined, started_at: startedAt });
  return {
    pid: proc.pid,
    async die() {
      proc.kill("SIGKILL");
      await proc.exited;
    },
  };
}

/** A workspace with a live run in it, on this machine unless `machine` says otherwise. */
function workspaceWithRun(over: Partial<NewRun> = {}) {
  const dir = tmpDir();
  const ticket = createTicket({ project: "app", title: `In ${dir}` });
  registerWorkspace("app", "/repo/app", { dir, branch: `b-${ticket.id}`, index: ticket.id, created_at: "2026-11-25", ticket_id: ticket.id });
  const uid = (getDb().query("SELECT uid FROM workspaces WHERE dir = ?").get(dir) as { uid: string }).uid;
  const run = createRun({
    ticket_id: ticket.id, workspace_uid: uid, project: "app", folder: dir, harness: "claude",
    terminal_backend: "hc", trust: "ask", started_by: "you", ...over,
  });
  return { dir, uid, run, ticket };
}

/** A workspace with a live run whose devhq.yaml declares `api`, for svc start, stop and ps to act on. */
function serviceWorkspace() {
  const w = workspaceWithRun();
  writeFileSync(
    join(w.dir, "devhq.yaml"),
    `project:\n  name: app\n  workspaces_dir: ${w.dir}/ws\n  base_branch: main\nservices:\n  api:\n    path: .\n    port: 30001\n    start: "sleep 60"\n`,
  );
  resetConfigCache();
  return w;
}

/** Kill a service svc start started, as a crash would, and wait until it reads dead. */
async function crash(dir: string, service = "api") {
  const proc = readServiceProcess(dir, service)!;
  process.kill(-proc.sid, "SIGKILL");
  if (!(await eventually(() => serviceLiveness(proc, serviceMarker(dir, service)) === "dead", 5_000))) throw new Error("it didn't die");
  return proc;
}

const facts = (events: { kind: string; data: string }[]) => events.map((e) => [e.kind, JSON.parse(e.data)]);
/** The service events in the ledger (registering a workspace writes v1's own events too). */
const serviceEvents = () => eventsSince(0).filter((e) => e.kind.startsWith("service."));

describe("services under live runs", () => {
  test("a service dying is written once; its return is written once", async () => {
    const { dir, uid, run, ticket } = workspaceWithRun();
    const api = serve(dir);
    expect(checkServices().wrote).toEqual([]);

    await api.die();
    const died = checkServices().wrote;
    expect(facts(died)).toEqual([["service.died", { service: "api", dir, pid: api.pid, port: 30001 }]]);
    expect(died[0]).toMatchObject({ actor: "daemon", project: "app", ticket_id: ticket.id, workspace_uid: uid, run_id: run.id });
    // Still dead, still its pid file: nothing more, also from a second watcher's look.
    expect(checkServices().wrote).toEqual([]);
    expect(checkServices().wrote).toEqual([]);

    const back = serve(dir);
    expect(facts(checkServices().wrote)).toEqual([["service.restarted", { service: "api", dir, pid: back.pid, port: 30001 }]]);
    expect(checkServices().wrote).toEqual([]);

    // And again: a second death of the new process is a new event.
    await back.die();
    expect(facts(checkServices().wrote).map(([kind]) => kind)).toEqual(["service.died"]);
    expect(serviceEvents().map((e) => e.kind)).toEqual(["service.died", "service.restarted", "service.died"]);
  });

  test("a service svc stop is stopping isn't a death: its stop is recorded before it is killed", async () => {
    const { dir, run } = workspaceWithRun();
    const api = serve(dir);
    recordServiceStop({ run, dir, service: "api", pid: api.pid, port: 30001 }, "you");
    // stop kills first and removes the pid file after; the watcher looks between the two.
    await api.die();
    expect(checkServices().wrote).toEqual([]);
    expect(serviceEvents().map((e) => e.kind)).toEqual(["service.stopped"]);
  });

  test("only workspaces with a live run on this machine are looked at, and nothing is made in them", async () => {
    const ended = workspaceWithRun();
    endRun(ended.run.id, "exited");
    const away = workspaceWithRun({ machine: "thinkpad" });
    const noRow = tmpDir();
    registerProject("app-checkout", noRow);
    const adopted = createRun({
      ticket_id: createTicket({ project: "app", title: "Adopted in a checkout" }).id, project: "app", folder: noRow,
      harness: "claude", terminal_backend: "hc", trust: "ask", started_by: "you",
    });
    const quiet = workspaceWithRun();
    for (const dir of [ended.dir, away.dir, noRow]) await serve(dir).die();

    // A run in a project's own checkout, with no workspace row, has its services there.
    expect(facts(checkServices().wrote)).toEqual([["service.died", expect.objectContaining({ dir: noRow })]]);
    expect(serviceEvents().map((e) => e.run_id)).toEqual([adopted.id]);
    expect(existsSync(join(quiet.dir, ".devhq"))).toBe(false);
    expect(readServiceProcess(ended.dir, "api")).not.toBeNull();
  });

  test("watchServices checks on its interval until stopped, each look knowing the one before", async () => {
    const { dir } = workspaceWithRun();
    const api = serve(dir);
    const wrote: string[] = [];
    const slept: number[] = [];
    const ac = new AbortController();
    const clock: Clock = {
      now: () => Date.now(),
      sleep: async (ms) => {
        slept.push(ms);
        // After the first look it dies and its pid file goes with no stop recorded; the second look sees that.
        if (slept.length === 1) {
          await api.die();
          removeServiceProcess(dir, "api");
        }
        if (slept.length >= 2) ac.abort();
      },
    };
    await watchServices({ signal: ac.signal, clock, everyMs: 10_000, onWrite: (e) => wrote.push(e.kind) });
    expect(slept).toEqual([10_000, 10_000]);
    expect(wrote).toEqual(["service.died"]);
  });

  test("svc ps after a service died records the death before it drops the pid file, and the watcher adds nothing", async () => {
    const { dir, ticket } = serviceWorkspace();
    await startServices(dir);
    const dead = await crash(dir);

    getStatus(dir);
    expect(readServiceProcess(dir, "api")).toBeNull();
    expect(facts(serviceEvents())).toEqual([["service.died", { service: "api", dir, pid: dead.pid, port: 30001 }]]);
    expect(serviceEvents()[0]).toMatchObject({ actor: "you", ticket_id: ticket.id });
    expect(checkServices().wrote.length).toBe(0);
  }, 15_000);

  test("svc stop records the stop before it kills, so the watcher counts no death", async () => {
    const { dir } = serviceWorkspace();
    await startServices(dir);
    const pid = readServiceProcess(dir, "api")!.pid;
    expect((await stopServices(dir)).stopped).toEqual(["api"]);
    expect(facts(serviceEvents())).toEqual([["service.stopped", { service: "api", dir, pid, port: 30001 }]]);
    expect(serviceEvents()[0].actor).toBe("you");
    expect(checkServices().wrote).toEqual([]);
  }, 15_000);

  test("svc stop of a service that had already died records its death, not a stop", async () => {
    const { dir } = serviceWorkspace();
    await startServices(dir);
    const dead = await crash(dir);
    expect((await stopServices(dir)).stopped).toEqual([]);
    expect(facts(serviceEvents())).toEqual([["service.died", { service: "api", dir, pid: dead.pid, port: 30001 }]]);
  }, 15_000);

  test("a pid file that vanishes with no stop recorded is a death", async () => {
    const { dir } = workspaceWithRun();
    const api = serve(dir);
    const first = checkServices();
    // It dies, and something that records nothing (an older devhq's svc ps, a hand) removes its pid file.
    await api.die();
    removeServiceProcess(dir, "api");
    const second = checkServices({ previous: first.seen });
    expect(facts(second.wrote)).toEqual([["service.died", { service: "api", dir, pid: api.pid, port: 30001 }]]);
    expect(checkServices({ previous: first.seen }).wrote).toEqual([]);
    // With no look before it (watch --once), a missing pid file says nothing.
    expect(checkServices().wrote).toEqual([]);
  });

  test.skipIf(process.platform !== "linux")("a pid another process has taken since is a death, never a return", async () => {
    const { dir } = workspaceWithRun();
    const other = Bun.spawn(["sleep", "60"], { stdout: "ignore", stderr: "ignore" });
    procs.push(other);
    // The service had this pid and started at another time: since it died, the kernel gave the number to `other`.
    writeServiceProcess(dir, "api", { pid: other.pid, sid: other.pid, port: 30001, start: processStartTicks(other.pid)! - 1, started_at: Date.now() });
    expect(facts(checkServices().wrote)).toEqual([["service.died", { service: "api", dir, pid: other.pid, port: 30001 }]]);
    expect(checkServices().wrote).toEqual([]);
    expect(serviceEvents().map((e) => e.kind)).toEqual(["service.died"]);
  });

  test("decideService: a death once per pid, a return after a death, and neither for a process it can't tell", () => {
    const decideService = (s: { liveness: Liveness; pid: number }, past: ServicePast) => decide({ ...s, lived: true }, past);
    expect(decideService({ liveness: "running", pid: 1 }, null)).toBeNull();
    expect(decideService({ liveness: "dead", pid: 1 }, null)).toBe("service.died");
    expect(decideService({ liveness: "dead", pid: 1 }, { kind: "service.died", pid: 1 })).toBeNull();
    expect(decideService({ liveness: "dead", pid: 2 }, { kind: "service.died", pid: 1 })).toBe("service.died");
    expect(decideService({ liveness: "dead", pid: 2 }, { kind: "service.restarted", pid: 2 })).toBe("service.died");
    expect(decideService({ liveness: "running", pid: 2 }, { kind: "service.died", pid: 1 })).toBe("service.restarted");
    expect(decideService({ liveness: "running", pid: 2 }, { kind: "service.restarted", pid: 2 })).toBeNull();
    // A stop recorded for that pid: its death is the stop's.
    expect(decideService({ liveness: "dead", pid: 2 }, { kind: "service.stopped", pid: 2 })).toBeNull();
    expect(decideService({ liveness: "dead", pid: 3 }, { kind: "service.stopped", pid: 2 })).toBe("service.died");
    expect(decideService({ liveness: "running", pid: 3 }, { kind: "service.stopped", pid: 2 })).toBeNull();
    // No /proc, or nothing to tell it by: never "restarted", never "died".
    expect(decideService({ liveness: "unknown", pid: 2 }, { kind: "service.died", pid: 1 })).toBeNull();
    expect(decideService({ liveness: "unknown", pid: 2 }, null)).toBeNull();
    // One that never lived under the run (an older pid file, its process gone before the run began) dies under it never.
    expect(decide({ liveness: "dead", pid: 2, lived: false }, null)).toBeNull();
    expect(decide({ liveness: "dead", pid: 2, lived: false }, { kind: "service.restarted", pid: 2 })).toBeNull();
  });
});

describe("what dies under a run is only what lived under it (S3-fix3 #2)", () => {
  /** A pid file whose process is gone, as v1 left them in a checkout: no start time, or one before the run. */
  async function goneBefore(dir: string, service: string, port: number, startedAt?: number) {
    const proc = Bun.spawn(["true"]);
    await proc.exited;
    writeServiceProcess(dir, service, { pid: proc.pid, sid: proc.pid, port, ...(startedAt === undefined ? {} : { started_at: startedAt }) });
    return proc.pid;
  }

  test("a pid file older than the run, its process gone before the run began, is no death: not to the watcher, nor to svc ps, which drops it", async () => {
    const { dir, run } = serviceWorkspace();
    await goneBefore(dir, "api", 30001);
    await goneBefore(dir, "web", 30002, run.started_at - 86_400_000);
    const first = checkServices();
    expect(first.wrote).toEqual([]);
    expect(checkServices({ previous: first.seen }).wrote).toEqual([]);
    getStatus(dir);
    expect(readServiceProcess(dir, "api")).toBeNull();
    expect(checkServices({ previous: first.seen }).wrote).toEqual([]);
    expect(serviceEvents()).toEqual([]);
  }, 15_000);

  test("one started before the run that devhq saw running while it was live dies under it, its pid file kept or dropped", async () => {
    const { dir, run } = workspaceWithRun();
    const api = serve(dir, "api", 30001, run.started_at - 60_000);
    const web = serve(dir, "web", 30002, run.started_at - 60_000);
    const first = checkServices();
    expect(first.wrote).toEqual([]);
    await api.die();
    await web.die();
    removeServiceProcess(dir, "web");
    const second = checkServices({ previous: first.seen });
    expect(facts(second.wrote).map(([kind, d]) => [kind, (d as { service: string }).service]).sort()).toEqual([
      ["service.died", "api"],
      ["service.died", "web"],
    ]);
    // Each death once: the next look still knows it lived, and finds it recorded.
    expect(checkServices({ previous: second.seen }).wrote).toEqual([]);
  });

  test("with no look that saw it running, one started before the run that is dead now is no death of the run's", async () => {
    const { dir, run } = workspaceWithRun();
    const api = serve(dir, "api", 30001, run.started_at - 60_000);
    await api.die();
    expect(checkServices().wrote).toEqual([]);
  });

  test("pid files are read only in a registered workspace or project checkout, never in a home folder, whose .devhq is devhq's own", async () => {
    const runIn = (folder: string) =>
      createRun({ ticket_id: createTicket({ project: "app", title: `In ${folder}` }).id, project: "app", folder, harness: "claude", terminal_backend: "hc", trust: "ask", started_by: "you" });
    // A session adopted in his home folder: <home>/.devhq/pids is devhq's data folder, not a checkout's.
    const home = homeDir();
    const homePid = await goneBefore(home, "api", 30001, Date.now() + 60_000);
    try {
      runIn(home);
      // One in a folder no project is checked out in, and one in a project's checkout, below its top.
      const loose = tmpDir();
      runIn(loose);
      const repo = tmpDir();
      registerProject("docs-site", repo);
      mkdirSync(join(repo, "src"));
      runIn(join(repo, "src"));
      await goneBefore(loose, "api", 30001, Date.now() + 60_000);
      await goneBefore(repo, "api", 30001, Date.now() + 60_000);
      expect(serviceFolders().map((f) => f.dir)).toEqual([repo]);
      expect(facts(checkServices().wrote)).toEqual([["service.died", { service: "api", dir: repo, pid: expect.any(Number), port: 30001 }]]);
      expect(readServiceProcess(home, "api")).toMatchObject({ pid: homePid });
    } finally {
      removeServiceProcess(home, "api");
    }
  });
});
