import { describe, expect, test, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { readdirSync } from "fs";
import { join } from "path";
import { tmpDir, cleanupTmpDirs } from "./helpers";
import { buildV1Database, V1_SCHEMA } from "./fixtures";
import { appliedVersionsOf, loadMigrations, migrateDatabase, resetDbPath, runMigrations } from "../src/core/db";

afterEach(() => {
  resetDbPath();
  cleanupTmpDirs();
});

/** Open `path` and apply every pending migration, as devhq db migrate does. */
function migrate(path: string): Database {
  const db = new Database(path);
  db.exec("PRAGMA foreign_keys = ON");
  runMigrations(db, join(path, ".."));
  return db;
}

function countOf(db: Database, table: string): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

interface RepoRow {
  workspace_uid: string;
  project: string;
  repo_path: string;
  branch: string;
  base_branch: string | null;
  worktree_dir: string;
}

describe("migration 0010: workspace identity", () => {
  test("backfills a uid and one repo row for every v1 workspace, and changes nothing else", () => {
    const dir = tmpDir();
    const fixture = buildV1Database(join(dir, "devhq.db"));
    const db = migrate(fixture.path);

    expect(appliedVersionsOf(db).at(-1)).toBe(loadMigrations().at(-1)!.version);
    for (const [table, n] of Object.entries(fixture.counts)) {
      expect({ table, n: countOf(db, table) }).toEqual({ table, n });
    }

    const rows = db
      .prepare("SELECT dir, project, branch, uid, machine, layout, removed_at FROM workspaces ORDER BY dir")
      .all() as { dir: string; project: string; branch: string; uid: string; machine: null; layout: string; removed_at: null }[];
    expect(rows).toHaveLength(fixture.workspaces.length);
    for (const w of rows) {
      expect(w.uid).toMatch(/^[0-9a-f]{16}$/);
      expect(w.machine).toBeNull();
      expect(w.layout).toBe("worktree");
      expect(w.removed_at).toBeNull();
    }
    expect(new Set(rows.map((w) => w.uid)).size).toBe(rows.length);

    const repos = db.prepare("SELECT * FROM workspace_repos").all() as RepoRow[];
    expect(repos).toHaveLength(rows.length);
    for (const w of fixture.workspaces) {
      const uid = rows.find((r) => r.dir === w.dir)!.uid;
      expect(repos.filter((r) => r.workspace_uid === uid)).toEqual([
        {
          workspace_uid: uid,
          project: w.project,
          repo_path: w.repo,
          branch: w.branch,
          base_branch: null,
          worktree_dir: w.dir,
        },
      ]);
    }

    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  });

  test("db migrate backs the v1 database up before migrating it", () => {
    const dir = tmpDir();
    const fixture = buildV1Database(join(dir, "devhq.db"));
    migrateDatabase(fixture.path);

    const backups = readdirSync(join(dir, "backups"));
    expect(backups).toHaveLength(1);
    expect(backups[0]).toMatch(/^devhq-pre-0010-\d{8}-\d{6}\.db$/);
    const backup = new Database(join(dir, "backups", backups[0]), { readonly: true });
    expect(appliedVersionsOf(backup).at(-1)).toBe(V1_SCHEMA);
    expect(countOf(backup, "tickets")).toBe(fixture.counts.tickets);
    backup.close();
  });

  describe("writers that predate identity (v1 after a rollback)", () => {
    function migratedFixture() {
      const dir = tmpDir();
      const fixture = buildV1Database(join(dir, "devhq.db"));
      return { fixture, db: migrate(fixture.path) };
    }
    const v1Insert = (db: Database, dir: string) =>
      db.run(
        `INSERT INTO workspaces (dir, project, branch, idx, created_at, ticket_id, slug, ports_json)
         VALUES (?, 'hearth', 'v1-made', 9, '2026-11-01T00:00:00.000Z', NULL, 'v1-made', NULL)`,
        [dir],
      );

    test("an insert without a uid gets one, plus its repo row", () => {
      const { db } = migratedFixture();
      v1Insert(db, "/fixture/workspaces/hearth/v1-made");

      const ws = db.prepare("SELECT uid FROM workspaces WHERE dir = '/fixture/workspaces/hearth/v1-made'").get() as {
        uid: string;
      };
      expect(ws.uid).toMatch(/^[0-9a-f]{16}$/);
      expect(db.prepare("SELECT * FROM workspace_repos WHERE workspace_uid = ?").all(ws.uid)).toEqual([
        {
          workspace_uid: ws.uid,
          project: "hearth",
          repo_path: "/fixture/projects/hearth",
          branch: "v1-made",
          base_branch: null,
          worktree_dir: "/fixture/workspaces/hearth/v1-made",
        },
      ]);
    });

    test("v1's upsert of an existing workspace keeps its uid and single repo row", () => {
      const { fixture, db } = migratedFixture();
      const w = fixture.workspaces[0];
      const before = db.prepare("SELECT uid FROM workspaces WHERE dir = ?").get(w.dir) as { uid: string };

      // registry.ts registerWorkspace as v1 ships it.
      db.run(
        `INSERT INTO workspaces (dir, project, branch, idx, created_at, ticket_id, slug, ports_json)
           VALUES (?, ?, ?, 1, '2026-11-01T00:00:00.000Z', NULL, ?, NULL)
         ON CONFLICT(dir) DO UPDATE SET project = excluded.project, branch = excluded.branch,
           idx = excluded.idx, created_at = excluded.created_at, ticket_id = excluded.ticket_id,
           slug = excluded.slug, ports_json = excluded.ports_json`,
        [w.dir, w.project, w.branch, w.branch],
      );

      expect(db.prepare("SELECT uid FROM workspaces WHERE dir = ?").get(w.dir)).toEqual(before);
      expect(countOf(db, "workspace_repos")).toBe(fixture.workspaces.length);
    });

    test("v1's upsert that changes an existing folder's branch and project moves its repo row too", () => {
      const { fixture, db } = migratedFixture();
      const w = fixture.workspaces[0];
      const { uid } = db.prepare("SELECT uid FROM workspaces WHERE dir = ?").get(w.dir) as { uid: string };
      db.run(
        `INSERT INTO workspaces (dir, project, branch, idx, created_at, ticket_id, slug, ports_json)
           VALUES (?, 'storefront', 'renamed', 1, '2026-11-01T00:00:00.000Z', NULL, 'renamed', NULL)
         ON CONFLICT(dir) DO UPDATE SET project = excluded.project, branch = excluded.branch`,
        [w.dir],
      );
      expect(db.prepare("SELECT project, repo_path, branch, worktree_dir FROM workspace_repos WHERE workspace_uid = ?").all(uid)).toEqual([
        { project: "storefront", repo_path: "/fixture/projects/storefront", branch: "renamed", worktree_dir: w.dir },
      ]);
    });

    test("v1's INSERT OR REPLACE (legacy registry import) leaves exactly one repo row", () => {
      const { fixture, db } = migratedFixture();
      const w = fixture.workspaces[0];
      db.run(
        `INSERT OR REPLACE INTO workspaces (dir, project, branch, idx, created_at, ticket_id)
         VALUES (?, ?, ?, 1, '2026-11-01T00:00:00.000Z', NULL)`,
        [w.dir, w.project, w.branch],
      );
      const ws = db.prepare("SELECT uid FROM workspaces WHERE dir = ?").get(w.dir) as { uid: string };
      expect(ws.uid).toMatch(/^[0-9a-f]{16}$/);
      expect(countOf(db, "workspace_repos")).toBe(fixture.workspaces.length);
      expect(db.prepare("SELECT COUNT(*) AS n FROM workspace_repos WHERE workspace_uid = ?").get(ws.uid)).toEqual({
        n: 1,
      });
    });
  });

  test("moving a project's repo (any writer) moves its repo rows' repo_path", () => {
    const dir = tmpDir();
    const fixture = buildV1Database(join(dir, "devhq.db"));
    const db = migrate(fixture.path);
    db.run("UPDATE projects SET repo = '/moved/hearth' WHERE name = 'hearth'");
    const paths = db
      .prepare("SELECT project, repo_path FROM workspace_repos ORDER BY project")
      .all() as { project: string; repo_path: string }[];
    for (const r of paths) {
      expect(r.repo_path).toBe(r.project === "hearth" ? "/moved/hearth" : `/fixture/projects/${r.project}`);
    }
    expect(paths.filter((r) => r.project === "hearth")).toHaveLength(2);
  });

  test("deleting a workspace deletes its repo rows", () => {
    const dir = tmpDir();
    const fixture = buildV1Database(join(dir, "devhq.db"));
    const db = migrate(fixture.path);
    const w = fixture.workspaces[2];

    db.run("DELETE FROM workspaces WHERE project = ? AND branch = ?", [w.project, w.branch]);

    expect(countOf(db, "workspace_repos")).toBe(fixture.workspaces.length - 1);
    expect(db.prepare("SELECT COUNT(*) AS n FROM workspace_repos WHERE worktree_dir = ?").get(w.dir)).toEqual({ n: 0 });
  });

  test("layout accepts only worktree and folder", () => {
    const dir = tmpDir();
    const fixture = buildV1Database(join(dir, "devhq.db"));
    const db = migrate(fixture.path);
    const w = fixture.workspaces[0];
    db.run("UPDATE workspaces SET layout = 'folder' WHERE dir = ?", [w.dir]);
    expect(() => db.run("UPDATE workspaces SET layout = 'nested' WHERE dir = ?", [w.dir])).toThrow(/CHECK/);
  });

  test("a workspace whose project row is gone migrates without a repo row", () => {
    const dir = tmpDir();
    const fixture = buildV1Database(join(dir, "devhq.db"));
    // Only reachable with foreign keys off, which devhq never does; the
    // migration must still not fail on it.
    const raw = new Database(fixture.path);
    raw.run("INSERT INTO workspaces (dir, project, branch, idx, created_at) VALUES ('/gone/ws', 'gone', 'x', 1, '2026-11-01')");
    raw.close();

    const db = migrate(fixture.path);
    const ws = db.prepare("SELECT uid FROM workspaces WHERE dir = '/gone/ws'").get() as { uid: string };
    expect(ws.uid).toMatch(/^[0-9a-f]{16}$/);
    expect(db.prepare("SELECT COUNT(*) AS n FROM workspace_repos WHERE workspace_uid = ?").get(ws.uid)).toEqual({ n: 0 });
  });
});
