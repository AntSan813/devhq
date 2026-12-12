import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { join } from "path";
import { tmpDir, cleanupTmpDirs } from "./helpers";
import { getDb, resetDbPath, setDbPath } from "../src/core/db";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { createTicket } from "../src/core/tickets";
import { registerWorkspace } from "../src/core/registry";
import {
  createRun,
  endRun,
  getRun,
  isStarting,
  LAUNCH_GRACE_MS,
  liveRunOfTicket,
  liveRunOfWorkspace,
  liveRuns,
  placeRun,
  recordRunTerminal,
  runByLaunchId,
  runRef,
  type NewRun,
} from "../src/core/ledger/runs";
import { DevhqError } from "../src/ui";

beforeEach(() => {
  const dir = tmpDir();
  setDbPath(join(dir, "test.db"));
  setUserConfigPath(join(dir, "user-config.yaml"));
});

afterEach(() => {
  resetDbPath();
  resetUserConfigPath();
  cleanupTmpDirs();
});

/** Two tickets, and a workspace for the first. */
function seed() {
  const a = createTicket({ project: "app", title: "A" });
  const b = createTicket({ project: "app", title: "B" });
  registerWorkspace("app", "/repo/app", { dir: "/ws/app/a", branch: "a", index: 1, created_at: "2026-11-01", ticket_id: a.id });
  const uid = (getDb().query("SELECT uid FROM workspaces WHERE dir = '/ws/app/a'").get() as { uid: string }).uid;
  return { a, b, uid };
}

const start = (over: Partial<NewRun> & { ticket_id: number }): NewRun => ({
  project: "app",
  folder: "/ws/app/a",
  harness: "claude",
  terminal_backend: "hc",
  trust: "ask",
  started_by: "you",
  ...over,
});

function thrown(fn: () => unknown): DevhqError {
  try {
    fn();
  } catch (err) {
    return err as DevhqError;
  }
  throw new Error("expected it to throw");
}

describe("where a run's terminal is: machine, and the bare id on it", () => {
  test("runRef builds {machine, id} from the two columns; an hc address found there names its machine", () => {
    expect(runRef({ machine: "thinkpad", terminal_id: "t3" })).toEqual({ machine: "thinkpad", id: "t3" });
    expect(runRef({ machine: null, terminal_id: "t3" })).toEqual({ machine: null, id: "t3" });
    expect(runRef({ machine: null, terminal_id: null })).toBeNull();
    // A row written before the rule: the address is read, split.
    expect(runRef({ machine: "thinkpad", terminal_id: "thinkpad/t3" })).toEqual({ machine: "thinkpad", id: "t3" });
    expect(runRef({ machine: null, terminal_id: "192.168.0.10/t1b" })).toEqual({ machine: "192.168.0.10", id: "t1b" });
  });

  test("createRun stores an address of the run's own machine split, and refuses one of another", () => {
    const { a, b } = seed();
    expect(createRun(start({ ticket_id: a.id, machine: "thinkpad", terminal_id: "thinkpad/t3" }))).toMatchObject({
      machine: "thinkpad",
      terminal_id: "t3",
    });
    for (const machine of [null, "wsl"]) {
      const e = thrown(() => createRun(start({ ticket_id: b.id, machine, terminal_id: "thinkpad/t4" })));
      expect(e).toMatchObject({ code: "INVALID_RUN" });
      expect(e.message).toContain("is on thinkpad");
    }
    expect(liveRunOfTicket(b.id)).toBeNull();
  });
});

describe("createRun", () => {
  test("records a start with its launch id, and an adoption with its terminal", () => {
    const { a, b, uid } = seed();
    const started = createRun(start({ ticket_id: a.id, workspace_uid: uid, launch_id: "L1", started_at: 1000 }));
    expect(started).toMatchObject({
      ticket_id: a.id,
      workspace_uid: uid,
      harness: "claude",
      machine: null,
      terminal_id: null,
      launch_id: "L1",
      trust: "ask",
      started_by: "you",
      started_at: 1000,
      ended_at: null,
      end_reason: null,
    });
    const adopted = createRun(
      start({ ticket_id: b.id, folder: "/elsewhere", machine: "thinkpad", terminal_id: "t3", harness: "codex" }),
    );
    expect(adopted).toMatchObject({ machine: "thinkpad", terminal_id: "t3", launch_id: null, workspace_uid: null });
    expect(liveRuns().map((r) => r.id)).toEqual([started.id, adopted.id]);
  });

  test("a ticket or a workspace with a live run refuses a second, naming the run that holds it", () => {
    const { a, b, uid } = seed();
    const first = createRun(start({ ticket_id: a.id, workspace_uid: uid }));

    const sameTicket = thrown(() => createRun(start({ ticket_id: a.id })));
    expect(sameTicket.code).toBe("RUN_CLAIMED");
    expect(sameTicket.message).toContain(`This ticket already has a live run: #${first.id}, claude on this machine`);

    const sameWorkspace = thrown(() => createRun(start({ ticket_id: b.id, workspace_uid: uid })));
    expect(sameWorkspace.code).toBe("RUN_CLAIMED");
    expect(sameWorkspace.message).toContain(`This workspace already has a live run: #${first.id}`);

    endRun(first.id, "stopped");
    expect(createRun(start({ ticket_id: a.id, workspace_uid: uid })).ended_at).toBeNull();
  });

  test("a launch id is used once", () => {
    const { a, b } = seed();
    createRun(start({ ticket_id: a.id, launch_id: "L1" }));
    expect(thrown(() => createRun(start({ ticket_id: b.id, launch_id: "L1" }))).code).toBe("RUN_CONFLICT");
  });

  test("refuses a harness, backend, trust or actor it doesn't know", () => {
    const { a } = seed();
    for (const bad of [
      { harness: "gpt" },
      { terminal_backend: "screen" },
      { trust: "yolo" },
      { started_by: "someone" },
    ] as unknown as Partial<NewRun>[]) {
      expect(thrown(() => createRun(start({ ticket_id: a.id, ...bad }))).code).toBe("INVALID_RUN");
    }
    expect(liveRuns()).toEqual([]);
  });
});

describe("endRun", () => {
  test("ends a run once, with its reason and time; ending it again changes nothing", () => {
    const { a } = seed();
    const run = createRun(start({ ticket_id: a.id }));
    expect(endRun(run.id, "failed", 5000)).toMatchObject({ ended_at: 5000, end_reason: "failed" });
    expect(endRun(run.id, "stopped", 9000)).toMatchObject({ ended_at: 5000, end_reason: "failed" });
    expect(liveRunOfTicket(a.id)).toBeNull();
  });

  test("refuses an unknown reason and an unknown run", () => {
    const { a } = seed();
    const run = createRun(start({ ticket_id: a.id }));
    expect(thrown(() => endRun(run.id, "bored" as never)).code).toBe("INVALID_RUN");
    expect(thrown(() => endRun(999, "stopped")).code).toBe("RUN_NOT_FOUND");
    expect(getRun(run.id)?.ended_at).toBeNull();
  });
});

describe("finding runs", () => {
  test("the live run of a ticket or a workspace, and a run by its launch id, ended or not", () => {
    const { a, b, uid } = seed();
    const old = createRun(start({ ticket_id: a.id, workspace_uid: uid, launch_id: "OLD" }));
    endRun(old.id, "exited");
    const live = createRun(start({ ticket_id: a.id, workspace_uid: uid, launch_id: "NEW" }));

    expect(liveRunOfTicket(a.id)?.id).toBe(live.id);
    expect(liveRunOfWorkspace(uid)?.id).toBe(live.id);
    expect(liveRunOfTicket(b.id)).toBeNull();
    expect(liveRunOfWorkspace("nope")).toBeNull();
    expect(runByLaunchId("OLD")?.id).toBe(old.id);
    expect(runByLaunchId("NEW")?.id).toBe(live.id);
    expect(runByLaunchId("NONE")).toBeNull();
    expect(getRun(999)).toBeNull();
  });
});

describe("a start's run: claimed first, then placed, then given its terminal", () => {
  test("isStarting: live, no terminal yet, within the launch grace", () => {
    const now = 1_000_000;
    const run = { ended_at: null, terminal_id: null, started_at: now - 1000 };
    expect(isStarting(run, now)).toBe(true);
    expect(isStarting({ ...run, started_at: now - LAUNCH_GRACE_MS }, now)).toBe(false);
    expect(isStarting({ ...run, terminal_id: "t1" }, now)).toBe(false);
    expect(isStarting({ ...run, ended_at: now }, now)).toBe(false);
  });

  test("placeRun puts a live run in its workspace; one another live run holds is refused naming that run; an ended run isn't placed", () => {
    const { a, b, uid } = seed();
    const claimed = createRun(start({ ticket_id: b.id, folder: "/ws/app/planned", launch_id: "L-B" }));
    const placed = placeRun(claimed.id, { uid, folder: "/ws/app/a" })!;
    expect(placed).toMatchObject({ workspace_uid: uid, folder: "/ws/app/a" });

    const other = createRun(start({ ticket_id: a.id, launch_id: "L-A" }));
    const err = thrown(() => placeRun(other.id, { uid, folder: "/ws/app/a" }));
    expect(err.code).toBe("RUN_CLAIMED");
    expect(err.message).toContain(`This workspace already has a live run: #${claimed.id}`);
    expect(getRun(other.id)!.workspace_uid).toBeNull();

    endRun(other.id, "failed");
    expect(placeRun(other.id, { uid: "elsewhere", folder: "/x" })).toBeNull();
  });

  test("recordRunTerminal records the bare id once, only while the run is live and on the machine it names", () => {
    const { a, b } = seed();
    const run = createRun(start({ ticket_id: a.id, launch_id: "L-1" }));
    expect(recordRunTerminal(run.id, { machine: "thinkpad", id: "t4" })).toBe(false);
    expect(recordRunTerminal(run.id, { machine: null, id: "t4" })).toBe(true);
    expect(recordRunTerminal(run.id, { machine: null, id: "t5" })).toBe(false);
    expect(getRun(run.id)!.terminal_id).toBe("t4");

    const stopped = createRun(start({ ticket_id: b.id, launch_id: "L-2" }));
    endRun(stopped.id, "stopped");
    expect(recordRunTerminal(stopped.id, { machine: null, id: "t6" })).toBe(false);
    expect(getRun(stopped.id)!.terminal_id).toBeNull();
  });
});
