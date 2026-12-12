import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync } from "fs";
import { join } from "path";
import { resetDbPath, setDbPath } from "../src/core/db";
import { takeFileLock, type HeldLock } from "../src/core/file-lock";
import { NOTES_TEMPLATE } from "../src/core/layout";
import { readServiceProcess, serviceRunning } from "../src/core/process";
import { registerProject, registerWorkspace } from "../src/core/registry";
import { restartServices, setupServices, SILENT, startServices, stopServices } from "../src/core/services";
import { createTicket } from "../src/core/tickets";
import { resetUserConfigPath, setUserConfigPath } from "../src/core/user-config";
import { convertWorkspace } from "../src/core/workspace-convert";
import { createWorkspace } from "../src/core/workspace-create";
import { workspaceLockFile } from "../src/core/workspace-lock-file";
import { removeWorkspace } from "../src/core/workspace-remove";
import { getWorkspaceByDir } from "../src/core/workspaces";
import { DevhqError } from "../src/ui";
import { setupE2E, type E2E } from "./e2e-helpers";
import { cleanupTmpDirs } from "./helpers";
import { makeStandins } from "./standins";
import { blankTerminal, type HcState } from "./standins/hc";
import { writeState } from "./standins/lib";
import { git, setupWorld, teardownWorld } from "./workspace-fixtures";

const thrown = async (p: Promise<unknown>): Promise<DevhqError> => {
  try {
    await p;
  } catch (err) {
    return err as DevhqError;
  }
  throw new Error("expected it to throw");
};

/** Hold the lock of the workspace at `dir` as a cleanup would, for as long as the test needs. */
const holdAsCleanup = (dir: string): HeldLock => {
  const got = takeFileLock(workspaceLockFile(dir), { what: "workspace cleanup" });
  if (!("held" in got)) throw new Error("the lock is taken");
  return got.held;
};

/** Hold it as a long `svc start` does, shared. */
const holdAsStart = (dir: string): HeldLock => {
  const got = takeFileLock(workspaceLockFile(dir), { mode: "shared", what: "svc start" });
  if (!("held" in got)) throw new Error("the lock is taken");
  return got.held;
};

describe("one lock per folder, whatever path names it", () => {
  afterEach(() => teardownWorld());

  test("a folder reached through a symlink has the same lock, made or not yet", () => {
    const world = setupWorld();
    const real = join(world.dir, "real");
    mkdirSync(join(real, "made"), { recursive: true });
    symlinkSync(real, join(world.dir, "alias"));
    for (const name of ["made", "not-yet", join("not-yet", "deeper")]) {
      expect(workspaceLockFile(join(world.dir, "alias", name))).toBe(workspaceLockFile(join(real, name)));
    }
    expect(workspaceLockFile(join(real, "made"))).not.toBe(workspaceLockFile(join(real, "not-yet")));
  });

  test("a create through a symlinked workspaces folder waits for one through the real path", async () => {
    const world = setupWorld();
    const { repo, config } = world.project("app");
    mkdirSync(config.project.workspaces_dir, { recursive: true });
    const alias = join(world.dir, "alias");
    symlinkSync(config.project.workspaces_dir, alias);
    const viaAlias = { ...config, project: { ...config.project, workspaces_dir: alias } };
    // The second starts after the first looked for the folder and before it made it.
    let second: unknown = null;
    const first = await createWorkspace(
      { projectRoot: repo, config, branch: "feat" },
      {
        onStep: async (n) => {
          if (n === "make the workspace folder") {
            second = await createWorkspace({ projectRoot: repo, config: viaAlias, branch: "feat" }).catch((e) => e);
          }
        },
      },
    );
    expect((second as DevhqError).code).toBe("WORKSPACE_BUSY");
    expect(first.workspace.dir).toBe(join(config.project.workspaces_dir, "feat"));
    expect(readFileSync(join(first.workspace.dir, "NOTES.md"), "utf8")).toBe(NOTES_TEMPLATE);
    expect(git(join(first.workspace.dir, "app"), "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("feat");
  });
});

describe("what works in a workspace waits for a change to it", () => {
  afterEach(() => teardownWorld());

  test("svc start is refused while a change holds the workspace's lock", async () => {
    const world = setupWorld();
    const { repo, config } = world.project("app", { services: "  web:\n    path: .\n    start: sleep 30\n    port: 3000\n" });
    const { workspace } = await createWorkspace({ projectRoot: repo, config, branch: "feat" });
    const held = holdAsCleanup(workspace.dir);
    try {
      const err = await thrown(startServices(workspace.dir));
      expect(err.code).toBe("WORKSPACE_BUSY");
      expect(err.message).toBe(`Another change to the workspace at ${workspace.dir} is under way: \`workspace cleanup\` (pid ${process.pid}).`);
    } finally {
      held.release();
    }
  });

  test("svc restart is refused before it stops anything, and svc setup is refused too", async () => {
    const world = setupWorld();
    const { repo, config } = world.project("app", {
      services: "  web:\n    path: .\n    start: sleep 30\n    port: 3000\n    install: \"true\"\n",
    });
    const { workspace } = await createWorkspace({ projectRoot: repo, config, branch: "feat" });
    const dir = workspace.dir;
    expect((await startServices(dir, undefined, { say: SILENT })).started.map((r) => r.name)).toEqual(["web"]);
    const running = readServiceProcess(dir, "web")!;
    try {
      const held = holdAsCleanup(dir);
      try {
        for (const busy of [restartServices(dir, undefined, { say: SILENT }), setupServices(dir, undefined, { say: SILENT })]) {
          const err = await thrown(busy);
          expect(err.code).toBe("WORKSPACE_BUSY");
          expect(err.message).toBe(`Another change to the workspace at ${dir} is under way: \`workspace cleanup\` (pid ${process.pid}).`);
        }
        expect(readServiceProcess(dir, "web")).toEqual(running);
        expect(serviceRunning(running, dir, "web")).toBe(true);
      } finally {
        held.release();
      }
    } finally {
      await stopServices(dir, undefined, { say: SILENT });
    }
  });
});

describe("work begun in a workspace goes on beside other work, never during a change", () => {
  afterEach(() => teardownWorld());

  test("while a svc start holds it, another start and a setup go ahead; cleanup and convert are refused, naming it", async () => {
    const world = setupWorld();
    const { repo, config } = world.project("app", { services: "  web:\n    path: .\n    start: sleep 30\n    port: 3000\n" });
    const { workspace } = await createWorkspace({ projectRoot: repo, config, branch: "feat" });
    const dir = workspace.dir;
    const held = holdAsStart(dir);
    try {
      expect((await startServices(dir, undefined, { say: SILENT })).started.map((r) => r.name)).toEqual(["web"]);
      expect((await setupServices(dir, undefined, { say: SILENT })).steps).toEqual([]);
      for (const change of [
        removeWorkspace(workspace, { force: true }),
        convertWorkspace(workspace, { back: true }),
      ]) {
        const err = await thrown(change);
        expect(err.code).toBe("WORKSPACE_BUSY");
        expect(err.message).toBe(`Work is under way in the workspace at ${dir}: \`svc start\` (pid ${process.pid}).`);
      }
      expect(getWorkspaceByDir(dir)?.removed_at).toBeNull();
    } finally {
      held.release();
      await stopServices(dir, undefined, { say: SILENT });
    }
  });
});

describe("devhq adopt waits for a change to the workspace its terminal is in", () => {
  afterEach(() => {
    resetDbPath();
    resetUserConfigPath();
    cleanupTmpDirs();
  });

  function inLedger<T>(e: E2E, fn: () => T): T {
    setDbPath(join(e.home, ".devhq", "devhq.db"));
    setUserConfigPath(join(e.home, ".devhq", "config.yaml"));
    try {
      return fn();
    } finally {
      resetDbPath();
      resetUserConfigPath();
    }
  }

  test("refused while the workspace's lock is held, adopted into it once it is let go", () => {
    const e = setupE2E();
    const dir = "/ws/app/docs-site";
    const ticket = inLedger(e, () => {
      registerProject("app", "/repos/app");
      registerWorkspace("app", "/repos/app", { dir, branch: "docs-site", index: 1, created_at: "2026-11-01" });
      return createTicket({ project: "app", title: "DocsSite alt text" });
    });
    const standins = makeStandins({ hc: {} });
    const now = Date.now();
    const state: HcState = {
      next: 2,
      seq: 1000,
      terminals: [{ ...blankTerminal("t1", ["claude"], join(dir, "app"), now, 20001), status: { state: "working", app: "claude-code" } }],
      screens: {},
      log: [],
    };
    writeState("hc", state, standins.dir);
    const adopt = () => {
      const r = e.run(["adopt", "t1", ticket.slug, "--json"], { env: standins.env });
      return JSON.parse(r.stdout.trim().split("\n").at(-1)!);
    };

    const held = inLedger(e, () => holdAsCleanup(dir));
    try {
      expect(adopt()).toMatchObject({ ok: false, error: { code: "WORKSPACE_BUSY" } });
    } finally {
      held.release();
    }
    const uid = inLedger(e, () => getWorkspaceByDir(dir)!.uid);
    // A long svc start holds it shared: the adopt goes ahead beside it.
    const starting = inLedger(e, () => holdAsStart(dir));
    try {
      expect(adopt()).toMatchObject({ ok: true, run: { workspace_uid: uid } });
    } finally {
      starting.release();
    }
  });
});
