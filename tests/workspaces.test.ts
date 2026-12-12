import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { join } from "path";
import { tmpDir, cleanupTmpDirs } from "./helpers";
import { setDbPath, resetDbPath } from "../src/core/db";
import { setUserConfigPath, resetUserConfigPath } from "../src/core/user-config";
import { addWorkspaceRepo, markWorkspaceRemoved, registerProject, registerWorkspace } from "../src/core/registry";
import { pathsOf } from "../src/core/layout";
import { allocatePorts } from "../src/core/ports";
import { createTicket } from "../src/core/tickets";
import {
  getRepoRoot,
  getWorkspaceByBranch,
  getWorkspaceByDir,
  getWorkspaceByTicketId,
  getWorkspaceByUid,
  listWorkspaces,
  locateWorkspace,
  withRepo,
  workspaceHoldingCheckout,
  workspaceRepos,
} from "../src/core/workspaces";

let ticketId: number;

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

function seed() {
  registerProject("app", "/repo/app");
  ticketId = createTicket({ project: "app", title: "Linked ticket" }).id;
  registerWorkspace("app", "/repo/app", {
    dir: "/ws/feature-a",
    branch: "feature-a",
    index: 0,
    created_at: "2026-01-01T00:00:00.000Z",
    slug: "feature-a",
    ports: { ui: 30001 },
  });
  registerWorkspace("app", "/repo/app", {
    dir: "/ws/feature-b",
    branch: "feature-b",
    index: 1,
    created_at: "2026-01-02T00:00:00.000Z",
    ticket_id: ticketId,
  });
}

describe("workspaces model", () => {
  test("listWorkspaces returns typed rows with parsed ports", () => {
    seed();
    const all = listWorkspaces();
    expect(all).toHaveLength(2);
    const a = all.find((w) => w.branch === "feature-a")!;
    expect(a.dir).toBe("/ws/feature-a");
    expect(a.index).toBe(0);
    expect(a.ports).toEqual({ ui: 30001 });
    expect(a.ticket_id).toBeNull();
  });

  test("listWorkspaces filters by project", () => {
    seed();
    registerProject("other", "/repo/other");
    expect(listWorkspaces({ project: "app" })).toHaveLength(2);
    expect(listWorkspaces({ project: "other" })).toHaveLength(0);
  });

  test("getWorkspaceByBranch / ByDir", () => {
    seed();
    expect(getWorkspaceByBranch("app", "feature-b")?.ticket_id).toBe(ticketId);
    expect(getWorkspaceByDir("/ws/feature-a")?.branch).toBe("feature-a");
    expect(getWorkspaceByBranch("app", "nope")).toBeNull();
  });

  test("getWorkspaceByBranch only looks in the given project", () => {
    seed();
    registerWorkspace("other", "/repo/other", {
      dir: "/ws/other-feature-a",
      branch: "feature-a",
      index: 0,
      created_at: "2026-01-03T00:00:00.000Z",
    });
    expect(getWorkspaceByBranch("app", "feature-a")?.dir).toBe("/ws/feature-a");
    expect(getWorkspaceByBranch("other", "feature-a")?.dir).toBe("/ws/other-feature-a");
    expect(getWorkspaceByBranch("other", "feature-b")).toBeNull();
    expect(listWorkspaces({ branch: "feature-a" }).map((w) => w.project)).toEqual(["app", "other"]);
    expect(listWorkspaces({ branch: "feature-a", project: "other" })).toHaveLength(1);
  });

  test("getWorkspaceByUid finds the row a run's workspace_uid names", () => {
    seed();
    const a = getWorkspaceByDir("/ws/feature-a")!;
    expect(getWorkspaceByUid(a.uid)).toEqual(a);
    expect(getWorkspaceByUid("0000000000000000")).toBeNull();
  });

  test("getWorkspaceByTicketId returns the linked workspace", () => {
    seed();
    expect(getWorkspaceByTicketId(ticketId)?.branch).toBe("feature-b");
    expect(getWorkspaceByTicketId(999)).toBeNull();
  });

  test("getRepoRoot and withRepo resolve the project repo", () => {
    seed();
    expect(getRepoRoot("/ws/feature-a")).toBe("/repo/app");
    expect(getRepoRoot("/ws/missing")).toBeNull();
    const ws = getWorkspaceByBranch("app", "feature-a")!;
    expect(withRepo(ws)?.repo).toBe("/repo/app");
  });

  test("rows carry their identity and layout", () => {
    seed();
    const a = getWorkspaceByDir("/ws/feature-a")!;
    expect(a.uid).toMatch(/^[0-9a-f]{16}$/);
    expect(a.layout).toBe("worktree");
    expect(a.machine).toBeNull();
    expect(a.removed_at).toBeNull();
  });

  test("locateWorkspace reads a registered folder's layout and treats any other folder as a lone worktree", () => {
    seed();
    expect(locateWorkspace("/ws/feature-a")).toMatchObject({ dir: "/ws/feature-a", layout: "worktree" });
    expect(locateWorkspace("/repo/app")).toEqual({ dir: "/repo/app", layout: "worktree" });
  });
});

describe("repos and removed workspaces", () => {
  test("a workspace's projects come from its repo rows, its own first, then as they were added", () => {
    registerProject("app", "/repo/app");
    registerProject("api", "/repo/api");
    registerProject("aaa", "/repo/aaa");
    registerWorkspace("app", "/repo/app", { dir: "/ws/f", branch: "f", index: 0, created_at: "x", layout: "folder" });
    const ws = getWorkspaceByDir("/ws/f")!;
    expect(ws.projects).toEqual(["app"]);
    addWorkspaceRepo(ws.uid, { project: "api", repo_path: "/repo/api", branch: "f", worktree_dir: "/ws/f/api" }, {});
    addWorkspaceRepo(ws.uid, { project: "aaa", repo_path: "/repo/aaa", branch: "f", worktree_dir: "/ws/f/aaa" }, {});
    expect(getWorkspaceByDir("/ws/f")!.projects).toEqual(["app", "api", "aaa"]);
    expect(workspaceRepos(ws).map((r) => r.worktree_dir)).toEqual(["/ws/f/app", "/ws/f/api", "/ws/f/aaa"]);
    expect(pathsOf(getWorkspaceByDir("/ws/f")!).repos).toEqual(["/ws/f/app", "/ws/f/api", "/ws/f/aaa"]);
  });

  test("a folder workspace's checkout leads to the workspace; a lone worktree's doesn't", () => {
    seed();
    registerWorkspace("app", "/repo/app", { dir: "/ws/f", branch: "f", index: 2, created_at: "x", layout: "folder" });
    expect(workspaceHoldingCheckout("/ws/f/app")?.dir).toBe("/ws/f");
    expect(workspaceHoldingCheckout("/ws/feature-a")).toBeNull();
    expect(workspaceHoldingCheckout("/repo/app")).toBeNull();
  });

  test("a removed workspace is in no lookup of what exists, but its uid still resolves", () => {
    seed();
    const a = getWorkspaceByDir("/ws/feature-a")!;
    const b = getWorkspaceByDir("/ws/feature-b")!;
    markWorkspaceRemoved("app", "feature-a");
    markWorkspaceRemoved("app", "feature-b");
    expect(listWorkspaces()).toEqual([]);
    expect(listWorkspaces({ includeRemoved: true }).map((w) => w.dir)).toEqual(["/ws/feature-a", "/ws/feature-b"]);
    expect(getWorkspaceByDir("/ws/feature-a")).toBeNull();
    expect(getWorkspaceByBranch("app", "feature-a")).toBeNull();
    expect(getWorkspaceByTicketId(ticketId)).toBeNull();
    expect(getRepoRoot("/ws/feature-a")).toBeNull();
    expect(locateWorkspace("/ws/feature-a")).toEqual({ dir: "/ws/feature-a", layout: "worktree" });
    expect(getWorkspaceByUid(a.uid)).toMatchObject({ dir: "/ws/feature-a", removed_at: expect.any(Number) });
    expect(getWorkspaceByUid(b.uid)?.ticket_id).toBe(ticketId);
  });

  test("a removed workspace's ports are free again", () => {
    seed();
    expect(allocatePorts(1, { from: 30001, to: 30002 })).toEqual([30002]);
    markWorkspaceRemoved("app", "feature-a");
    expect(allocatePorts(1, { from: 30001, to: 30002 })).toEqual([30001]);
  });
});
