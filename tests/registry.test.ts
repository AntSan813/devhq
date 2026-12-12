import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { existsSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpDir, cleanupTmpDirs } from "./helpers";
import { setDbPath, resetDbPath, getDb } from "../src/core/db";
import {
  importJsonRegistryFile,
  loadRegistry,
  registerProject,
  registerWorkspace,
  archiveProject,
  unarchiveProject,
  markWorkspaceRemoved,
  snapshotRegistration,
  restoreRegistration,
  setWorkspaceLayout,
  addWorkspaceRepo,
  dropWorkspaceRepo,
  findWorkspaceByBranch,
  findProject,
  listProjects,
  getRepoRoot,
} from "../src/core/registry";

let testDir: string;

beforeEach(() => {
  testDir = tmpDir();
  setDbPath(join(testDir, "test.db"));
});

afterEach(() => {
  resetDbPath();
  cleanupTmpDirs();
});

// ── loadRegistry ────────────────────────────────────────────────────────────

describe("loadRegistry", () => {
  test("returns empty registry on a fresh database", () => {
    const registry = loadRegistry();
    expect(registry.projects).toEqual({});
  });
});

// ── registerProject ─────────────────────────────────────────────────────────

describe("registerProject", () => {
  test("creates new project entry", () => {
    registerProject("myapp", "/home/user/myapp");
    const registry = loadRegistry();
    expect(registry.projects.myapp).toBeDefined();
    expect(registry.projects.myapp.repo).toBe("/home/user/myapp");
    expect(registry.projects.myapp.workspaces).toEqual({});
  });

  test("updates repo path for existing project", () => {
    registerProject("myapp", "/old/path");
    registerProject("myapp", "/new/path");
    const registry = loadRegistry();
    expect(registry.projects.myapp.repo).toBe("/new/path");
  });
});

// ── registerWorkspace ───────────────────────────────────────────────────────

describe("registerWorkspace", () => {
  test("registers a workspace under a project", () => {
    registerWorkspace("myapp", "/home/user/myapp", {
      dir: "/home/user/workspaces/myapp/feature-foo",
      branch: "feature/foo",
      index: 1,
      created_at: "2025-01-01T00:00:00Z",
    });

    const registry = loadRegistry();
    const ws = registry.projects.myapp.workspaces["feature/foo"];
    expect(ws).toBeDefined();
    expect(ws.dir).toBe("/home/user/workspaces/myapp/feature-foo");
    expect(ws.index).toBe(1);
  });

  test("creates project if not exists", () => {
    registerWorkspace("newproject", "/home/user/newproject", {
      dir: "/tmp/ws/branch-a",
      branch: "branch-a",
      index: 1,
      created_at: "2025-01-01T00:00:00Z",
    });

    const project = findProject("newproject");
    expect(project).not.toBeNull();
    expect(project!.repo).toBe("/home/user/newproject");
  });

  test("adds multiple workspaces to same project", () => {
    registerWorkspace("myapp", "/repo", {
      dir: "/ws/a", branch: "a", index: 1, created_at: "2025-01-01T00:00:00Z",
    });
    registerWorkspace("myapp", "/repo", {
      dir: "/ws/b", branch: "b", index: 2, created_at: "2025-01-02T00:00:00Z",
    });

    const registry = loadRegistry();
    expect(Object.keys(registry.projects.myapp.workspaces)).toHaveLength(2);
  });
});

// ── markWorkspaceRemoved ────────────────────────────────────────────────────

describe("markWorkspaceRemoved", () => {
  test("drops the workspace from every lookup of what exists, and keeps its row", () => {
    registerWorkspace("myapp", "/repo", {
      dir: "/ws/a", branch: "a", index: 1, created_at: "2025-01-01T00:00:00Z",
    });
    registerWorkspace("myapp", "/repo", {
      dir: "/ws/b", branch: "b", index: 2, created_at: "2025-01-02T00:00:00Z",
    });

    expect(markWorkspaceRemoved("myapp", "a", 1234)).toBe(true);
    const registry = loadRegistry();
    expect(registry.projects.myapp.workspaces["a"]).toBeUndefined();
    expect(registry.projects.myapp.workspaces["b"]).toBeDefined();
    expect(findWorkspaceByBranch("a")).toBeNull();
    expect(getRepoRoot("/ws/a")).toBeNull();
    // The tombstone: the row and its repo row stay, so runs still resolve.
    expect(getDb().prepare("SELECT removed_at FROM workspaces WHERE dir = '/ws/a'").get()).toEqual({ removed_at: 1234 });
    expect(getDb().prepare("SELECT worktree_dir FROM workspace_repos WHERE worktree_dir = '/ws/a'").all()).toHaveLength(1);
  });

  test("preserves project when its last workspace is removed", () => {
    // Regression: removing a workspace used to silently DELETE the project row
    // when its last workspace was cleaned up (legacy JSON-registry shape).
    // That orphaned every ticket scoped to the project and forced users to
    // re-add explicitly registered projects. Removal is now an explicit
    // action via archiveProject.
    registerWorkspace("myapp", "/repo", {
      dir: "/ws/a", branch: "a", index: 1, created_at: "2025-01-01T00:00:00Z",
    });

    markWorkspaceRemoved("myapp", "a");
    const registry = loadRegistry();
    expect(registry.projects.myapp).toBeDefined();
    expect(registry.projects.myapp.repo).toBe("/repo");
    expect(Object.keys(registry.projects.myapp.workspaces)).toHaveLength(0);
  });

  test("says false for a workspace that doesn't exist, or is already removed", () => {
    expect(markWorkspaceRemoved("nonexistent", "branch")).toBe(false);
    registerWorkspace("myapp", "/repo", { dir: "/ws/a", branch: "a", index: 1, created_at: "2025-01-01T00:00:00Z" });
    expect(markWorkspaceRemoved("myapp", "a")).toBe(true);
    expect(markWorkspaceRemoved("myapp", "a")).toBe(false);
  });

  test("a workspace made again in a removed one's folder takes over its row and uid", () => {
    registerWorkspace("myapp", "/repo", { dir: "/ws/a", branch: "a", index: 1, created_at: "2025-01-01T00:00:00Z" });
    const uid = findWorkspaceByBranch("a")!.workspace.uid;
    markWorkspaceRemoved("myapp", "a");
    registerWorkspace("myapp", "/repo", { dir: "/ws/a", branch: "a", index: 2, created_at: "2025-02-01T00:00:00Z" });
    const again = findWorkspaceByBranch("a")!.workspace;
    expect(again.uid).toBe(uid);
    expect(again.index).toBe(2);
    expect(getDb().prepare("SELECT removed_at FROM workspaces WHERE dir = '/ws/a'").get()).toEqual({ removed_at: null });
  });
});

// ── Undoing a registration, and changing what a workspace holds ─────────────

describe("snapshotRegistration / restoreRegistration", () => {
  const all = () => ({
    projects: getDb().prepare("SELECT * FROM projects ORDER BY name").all(),
    workspaces: getDb().prepare("SELECT * FROM workspaces ORDER BY dir").all(),
    repos: getDb().prepare("SELECT * FROM workspace_repos ORDER BY rowid").all(),
    events: getDb().prepare("SELECT kind, ref FROM events ORDER BY id").all(),
  });

  test("with no row before, the row, its repo rows and its event go", () => {
    registerProject("myapp", "/repo");
    const before = all();
    const snap = snapshotRegistration("myapp", "/ws/a");
    expect(snap.workspace).toBeNull();
    restoreRegistration(snap, registerWorkspace("myapp", "/repo", { dir: "/ws/a", branch: "a", index: 1, created_at: "x" }));
    expect(all()).toEqual(before);
  });

  test("a project the registration added goes, with its event; one it unarchived or moved is put back", () => {
    const before = all();
    const snap = snapshotRegistration("myapp", "/ws/a");
    expect(snap.projectRow).toBeNull();
    restoreRegistration(snap, registerWorkspace("myapp", "/repo", { dir: "/ws/a", branch: "a", index: 1, created_at: "x" }));
    expect(all()).toEqual(before);

    registerProject("myapp", "/repo");
    archiveProject("myapp");
    const archived = all();
    const again = snapshotRegistration("myapp", "/ws/a");
    restoreRegistration(again, registerWorkspace("myapp", "/moved", { dir: "/ws/a", branch: "a", index: 1, created_at: "x" }));
    expect(all()).toEqual(archived);
  });

  test("a removed workspace a registration took over is put back as it was, uid and all", () => {
    registerWorkspace("myapp", "/repo", { dir: "/ws/a", branch: "a", index: 1, created_at: "x", ports: { ui: 30001 } });
    markWorkspaceRemoved("myapp", "a", 99);
    const before = all();
    const snap = snapshotRegistration("myapp", "/ws/a");
    const done = registerWorkspace("myapp", "/repo", {
      dir: "/ws/a", branch: "a", index: 7, created_at: "y", layout: "folder", ports: { ui: 30002 },
    });
    expect(all()).not.toEqual(before);
    restoreRegistration(snap, done);
    expect(all()).toEqual(before);
  });
});

describe("setWorkspaceLayout, addWorkspaceRepo, dropWorkspaceRepo", () => {
  test("layout and repo folders change together, and a repo comes and goes with its ports", () => {
    registerWorkspace("app", "/repo/app", { dir: "/ws/feat", branch: "feat", index: 1, created_at: "x", ports: { ui: 30001 } });
    const uid = findWorkspaceByBranch("feat")!.workspace.uid;

    setWorkspaceLayout(uid, "folder", { app: "/ws/feat/app" });
    expect(findWorkspaceByBranch("feat")!.workspace).toMatchObject({ layout: "folder", projects: ["app"] });
    expect(getDb().prepare("SELECT worktree_dir FROM workspace_repos").all()).toEqual([{ worktree_dir: "/ws/feat/app" }]);

    registerProject("api", "/repo/api");
    addWorkspaceRepo(uid, { project: "api", repo_path: "/repo/api", branch: "feat", worktree_dir: "/ws/feat/api" }, {
      ui: 30001,
      "api/web": 30002,
    });
    expect(findWorkspaceByBranch("feat")!.workspace).toMatchObject({
      projects: ["app", "api"],
      ports: { ui: 30001, "api/web": 30002 },
    });

    dropWorkspaceRepo(uid, "api", { ui: 30001 });
    expect(findWorkspaceByBranch("feat")!.workspace).toMatchObject({ projects: ["app"], ports: { ui: 30001 } });
  });
});

// ── archiveProject / unarchiveProject ───────────────────────────────────────

describe("archiveProject", () => {
  test("hides the project from loadRegistry by default", () => {
    registerProject("myapp", "/repo");
    archiveProject("myapp");
    expect(loadRegistry().projects.myapp).toBeUndefined();
  });

  test("preserves workspaces and ticket linkage (no cascade)", () => {
    registerWorkspace("myapp", "/repo", {
      dir: "/ws/a", branch: "a", index: 1, created_at: "2025-01-01T00:00:00Z",
    });
    registerWorkspace("myapp", "/repo", {
      dir: "/ws/b", branch: "b", index: 2, created_at: "2025-01-02T00:00:00Z",
    });

    archiveProject("myapp");
    // findWorkspaceByBranch reads the workspaces table directly, no JOIN with
    // projects, so the workspace rows are still there to be re-surfaced when
    // we unarchive.
    expect(findWorkspaceByBranch("a")).not.toBeNull();
    expect(findWorkspaceByBranch("b")).not.toBeNull();
  });

  test("loadRegistry({ includeArchived: true }) surfaces archived projects + their workspaces", () => {
    registerWorkspace("myapp", "/repo", {
      dir: "/ws/a", branch: "a", index: 1, created_at: "2025-01-01T00:00:00Z",
    });
    archiveProject("myapp");

    const all = loadRegistry({ includeArchived: true });
    expect(all.projects.myapp).toBeDefined();
    expect(all.projects.myapp.workspaces.a).toBeDefined();
  });

  test("is a no-op for non-existent project", () => {
    archiveProject("ghost");
    // Should not throw
  });

  test("re-archive on already-archived project is a no-op", () => {
    registerProject("myapp", "/repo");
    archiveProject("myapp");
    archiveProject("myapp");
    expect(loadRegistry().projects.myapp).toBeUndefined();
  });
});

describe("unarchiveProject", () => {
  test("restores an archived project to the active list", () => {
    registerProject("myapp", "/repo");
    archiveProject("myapp");
    unarchiveProject("myapp");
    expect(loadRegistry().projects.myapp).toBeDefined();
  });

  test("is a no-op for an already-active project", () => {
    registerProject("myapp", "/repo");
    unarchiveProject("myapp");
    expect(loadRegistry().projects.myapp).toBeDefined();
  });

  test("is a no-op for non-existent project", () => {
    unarchiveProject("ghost");
    // Should not throw
  });
});

describe("registerProject restores archived projects", () => {
  test("re-adding an archived project clears archived_at", () => {
    registerProject("myapp", "/old");
    archiveProject("myapp");
    expect(loadRegistry().projects.myapp).toBeUndefined();

    registerProject("myapp", "/new");
    const registry = loadRegistry();
    expect(registry.projects.myapp).toBeDefined();
    expect(registry.projects.myapp.repo).toBe("/new");
  });
});

// ── findWorkspaceByBranch ───────────────────────────────────────────────────

describe("findWorkspaceByBranch", () => {
  test("finds workspace across projects", () => {
    registerWorkspace("app1", "/repo1", {
      dir: "/ws/feature-x", branch: "feature/x", index: 1, created_at: "2025-01-01T00:00:00Z",
    });
    registerWorkspace("app2", "/repo2", {
      dir: "/ws/feature-y", branch: "feature/y", index: 1, created_at: "2025-01-01T00:00:00Z",
    });

    const result = findWorkspaceByBranch("feature/y");
    expect(result).not.toBeNull();
    expect(result!.project).toBe("app2");
    expect(result!.workspace.dir).toBe("/ws/feature-y");
  });

  test("returns null for unknown branch", () => {
    expect(findWorkspaceByBranch("nonexistent")).toBeNull();
  });

  test("refuses to pick when several projects have the branch, until told which", () => {
    registerWorkspace("app1", "/repo1", {
      dir: "/ws1/feat", branch: "feat", index: 1, created_at: "2025-01-01T00:00:00Z",
    });
    registerWorkspace("app2", "/repo2", {
      dir: "/ws2/feat", branch: "feat", index: 1, created_at: "2025-01-01T00:00:00Z",
    });
    expect(() => findWorkspaceByBranch("feat")).toThrow(
      expect.objectContaining({ code: "WORKSPACE_AMBIGUOUS", message: expect.stringContaining("app1, app2") }),
    );
    expect(findWorkspaceByBranch("feat", "app2")).toMatchObject({
      project: "app2",
      repo: "/repo2",
      workspace: { dir: "/ws2/feat" },
    });
    expect(findWorkspaceByBranch("feat", "app3")).toBeNull();
  });
});

// ── findProject ─────────────────────────────────────────────────────────────

describe("findProject", () => {
  test("finds registered project", () => {
    registerProject("myapp", "/repo");
    expect(findProject("myapp")).not.toBeNull();
    expect(findProject("myapp")!.repo).toBe("/repo");
  });

  test("returns null for unknown project", () => {
    expect(findProject("unknown")).toBeNull();
  });
});

// ── listProjects ────────────────────────────────────────────────────────────

describe("listProjects", () => {
  test("returns all registered projects", () => {
    registerProject("a", "/repo-a");
    registerProject("b", "/repo-b");

    const projects = listProjects();
    expect(Object.keys(projects)).toHaveLength(2);
    expect(projects.a.repo).toBe("/repo-a");
    expect(projects.b.repo).toBe("/repo-b");
  });

  test("returns empty when nothing registered", () => {
    expect(Object.keys(listProjects())).toHaveLength(0);
  });

  test("hides archived projects by default", () => {
    registerProject("a", "/repo-a");
    registerProject("b", "/repo-b");
    archiveProject("b");

    expect(Object.keys(listProjects()).sort()).toEqual(["a"]);
  });

  test("includes archived when asked", () => {
    registerProject("a", "/repo-a");
    registerProject("b", "/repo-b");
    archiveProject("b");

    expect(Object.keys(listProjects({ includeArchived: true })).sort()).toEqual([
      "a",
      "b",
    ]);
  });
});

// ── getRepoRoot ─────────────────────────────────────────────────────────────

describe("getRepoRoot", () => {
  test("finds repo root for registered workspace", () => {
    registerWorkspace("myapp", "/home/user/myapp", {
      dir: "/workspaces/feature-a",
      branch: "feature/a",
      index: 1,
      created_at: "2025-01-01T00:00:00Z",
    });

    expect(getRepoRoot("/workspaces/feature-a")).toBe("/home/user/myapp");
  });

  test("returns null for unregistered directory", () => {
    expect(getRepoRoot("/some/random/dir")).toBeNull();
  });
});

// ── importJsonRegistryFile (legacy JSON → SQLite) ───────────────────────────

describe("importJsonRegistryFile", () => {
  test("returns false when JSON file does not exist", () => {
    const res = importJsonRegistryFile(
      join(testDir, "nope.json"),
      join(testDir, "nope.migrated.json"),
    );
    expect(res).toBe(false);
  });

  test("imports projects + workspaces from JSON, then renames the file", async () => {
    // Seed a ticket so the workspace's ticket_id link survives the import.
    // (Mirrors production: tickets exist in the same SQLite db.)
    const { createTicket } = await import("../src/core/tickets");
    const ticket = createTicket({ project: "myapp", title: "x" });

    const jsonPath = join(testDir, "projects.json");
    const migratedPath = join(testDir, "projects.json.migrated");
    writeFileSync(
      jsonPath,
      JSON.stringify({
        projects: {
          myapp: {
            repo: "/home/user/myapp",
            workspaces: {
              "feature/a": {
                dir: "/workspaces/feature-a",
                branch: "feature/a",
                index: 1,
                created_at: "2025-01-01",
                ticket_id: ticket.id,
              },
              "feature/b": {
                dir: "/workspaces/feature-b",
                branch: "feature/b",
                index: 2,
                created_at: "2025-01-02",
              },
            },
          },
        },
      }),
    );

    // The seed ticket lives in the projects table indirectly (myapp gets
    // created when registerProject runs). For import to actually run, we
    // need projects to be empty; createTicket doesn't insert into projects.
    const res = importJsonRegistryFile(jsonPath, migratedPath);
    expect(res).toBe(true);
    expect(existsSync(jsonPath)).toBe(false);
    expect(existsSync(migratedPath)).toBe(true);

    const reg = loadRegistry();
    expect(Object.keys(reg.projects)).toEqual(["myapp"]);
    expect(reg.projects.myapp.repo).toBe("/home/user/myapp");
    expect(Object.keys(reg.projects.myapp.workspaces).sort()).toEqual([
      "feature/a",
      "feature/b",
    ]);
    expect(reg.projects.myapp.workspaces["feature/a"].ticket_id).toBe(ticket.id);
    expect(reg.projects.myapp.workspaces["feature/b"].ticket_id).toBeUndefined();
  });

  test("drops orphan ticket_id when referenced ticket no longer exists", () => {
    // No ticket with id 999 in fresh DB
    const jsonPath = join(testDir, "projects.json");
    writeFileSync(
      jsonPath,
      JSON.stringify({
        projects: {
          myapp: {
            repo: "/r",
            workspaces: {
              "x": {
                dir: "/ws/x",
                branch: "x",
                index: 1,
                created_at: "2025-01-01",
                ticket_id: 999,
              },
            },
          },
        },
      }),
    );
    const res = importJsonRegistryFile(jsonPath, jsonPath + ".migrated");
    expect(res).toBe(true);
    const reg = loadRegistry();
    // Workspace imported, ticket_id silently dropped to NULL
    expect(reg.projects.myapp.workspaces.x.ticket_id).toBeUndefined();
  });

  test("skips import if SQLite already has projects (no double-import)", () => {
    registerProject("existing", "/r");
    const jsonPath = join(testDir, "projects.json");
    writeFileSync(
      jsonPath,
      JSON.stringify({ projects: { other: { repo: "/x", workspaces: {} } } }),
    );

    const res = importJsonRegistryFile(jsonPath, jsonPath + ".migrated");
    expect(res).toBe(false);
    expect(existsSync(jsonPath)).toBe(true); // not renamed
    expect(loadRegistry().projects.other).toBeUndefined();
  });

  test("returns false for unparseable JSON, leaves file alone", () => {
    const jsonPath = join(testDir, "bad.json");
    writeFileSync(jsonPath, "not valid json");
    const res = importJsonRegistryFile(jsonPath, jsonPath + ".migrated");
    expect(res).toBe(false);
    expect(existsSync(jsonPath)).toBe(true);
  });
});

// ── Workspace identity on every write path ──────────────────────────────────

describe("workspace identity", () => {
  const repoRows = () =>
    getDb()
      .prepare("SELECT * FROM workspace_repos ORDER BY worktree_dir")
      .all() as { workspace_uid: string; project: string; repo_path: string; branch: string; base_branch: null; worktree_dir: string }[];
  const uidOf = (dir: string) =>
    (getDb().prepare("SELECT uid FROM workspaces WHERE dir = ?").get(dir) as { uid: string } | undefined)?.uid;
  const ws = (dir: string, branch: string) => ({ dir, branch, index: 1, created_at: "2026-11-24T00:00:00.000Z" });

  test("registerWorkspace writes a uid and one repo row at the workspace folder", () => {
    registerWorkspace("app", "/repo/app", ws("/ws/app/feat", "feat"));

    const uid = uidOf("/ws/app/feat")!;
    expect(uid).toMatch(/^[0-9a-f]{16}$/);
    expect(repoRows()).toEqual([
      {
        workspace_uid: uid,
        project: "app",
        repo_path: "/repo/app",
        branch: "feat",
        base_branch: null,
        worktree_dir: "/ws/app/feat",
      },
    ]);
    expect(findWorkspaceByBranch("feat")!.workspace).toMatchObject({ uid, layout: "worktree" });
  });

  test("each workspace gets its own uid", () => {
    registerWorkspace("app", "/repo/app", ws("/ws/app/a", "a"));
    registerWorkspace("app", "/repo/app", ws("/ws/app/b", "b"));
    expect(uidOf("/ws/app/a")).not.toBe(uidOf("/ws/app/b"));
  });

  test("re-registering a folder keeps its uid and its single repo row", () => {
    registerWorkspace("app", "/repo/app", ws("/ws/app/feat", "feat"));
    const uid = uidOf("/ws/app/feat");
    registerWorkspace("app", "/repo/app", { ...ws("/ws/app/feat", "feat"), slug: "feat" });
    expect(uidOf("/ws/app/feat")).toBe(uid);
    expect(repoRows()).toHaveLength(1);
  });

  test("a folder workspace's repo row is its project's worktree inside it", () => {
    registerWorkspace("app", "/repo/app", { ...ws("/ws/app/feat", "feat"), layout: "folder" });
    expect(repoRows().map((r) => r.worktree_dir)).toEqual(["/ws/app/feat/app"]);
    expect(findWorkspaceByBranch("feat")!.workspace).toMatchObject({ layout: "folder", projects: ["app"] });
  });

  test("identity is written in the same transaction as the row", () => {
    // A project named like one of a folder workspace's own entries can't be
    // placed in one, so writing its repo row throws after the workspace row
    // went in: nothing may be left behind.
    expect(() =>
      registerWorkspace("shots", "/repo/shots", { ...ws("/ws/app/feat", "feat"), layout: "folder" }),
    ).toThrow(/can't hold a repo named "shots"/);
    expect(uidOf("/ws/app/feat")).toBeUndefined();
    expect(repoRows()).toEqual([]);
  });

  test("a removed workspace keeps its repo rows", () => {
    registerWorkspace("app", "/repo/app", ws("/ws/app/a", "a"));
    registerWorkspace("app", "/repo/app", ws("/ws/app/b", "b"));
    markWorkspaceRemoved("app", "a");
    expect(repoRows().map((r) => r.worktree_dir)).toEqual(["/ws/app/a", "/ws/app/b"]);
  });

  test("moving a project's repo moves its repo rows' repo_path", () => {
    registerWorkspace("app", "/repo/app", ws("/ws/app/feat", "feat"));
    registerProject("app", "/moved/app");
    expect(repoRows()[0].repo_path).toBe("/moved/app");
  });

  test("the legacy JSON import writes identity too", () => {
    const jsonPath = join(testDir, "projects.json");
    writeFileSync(
      jsonPath,
      JSON.stringify({
        projects: {
          app: { repo: "/repo/app", workspaces: { a: ws("/ws/app/a", "a"), b: ws("/ws/app/b", "b") } },
        },
      }),
    );
    expect(importJsonRegistryFile(jsonPath, jsonPath + ".migrated")).toBe(true);

    const rows = repoRows();
    expect(rows.map((r) => [r.worktree_dir, r.repo_path, r.branch])).toEqual([
      ["/ws/app/a", "/repo/app", "a"],
      ["/ws/app/b", "/repo/app", "b"],
    ]);
    expect(rows[0].workspace_uid).toBe(uidOf("/ws/app/a")!);
    expect(rows[1].workspace_uid).toBe(uidOf("/ws/app/b")!);
  });
});
