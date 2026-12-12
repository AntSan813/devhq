import { describe, expect, test, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "path";
import { tmpDir, cleanupTmpDirs } from "./helpers";
import { buildV1Database, type V1Fixture } from "./fixtures";
import { runMigrations } from "../src/core/db";

afterEach(() => cleanupTmpDirs());

/** The v1 fixture, migrated the way devhq does, with the time the migration ran. */
function migratedV1(): { db: Database; fixture: V1Fixture; from: number; to: number } {
  const dir = tmpDir();
  const fixture = buildV1Database(join(dir, "devhq.db"));
  const db = new Database(fixture.path);
  db.exec("PRAGMA foreign_keys = ON");
  const quiet = console.error;
  console.error = () => {};
  const from = Date.now();
  try {
    runMigrations(db, dir);
  } finally {
    console.error = quiet;
  }
  return { db, fixture, from, to: Date.now() };
}

interface RunRow {
  id: number;
  ticket_id: number;
  workspace_uid: string | null;
  project: string;
  folder: string;
  harness: string;
  machine: string | null;
  terminal_backend: string;
  terminal_id: string | null;
  launch_id: string | null;
  harness_session_id: string | null;
  trust: string;
  started_by: string;
  started_at: number;
  ended_at: number | null;
  end_reason: string | null;
}

describe("migration 0013: voyages", () => {
  test("adds empty voyages and puts every ticket in none", () => {
    const { db, fixture } = migratedV1();
    expect((db.query("SELECT COUNT(*) AS n FROM voyages").get() as { n: number }).n).toBe(0);
    expect((db.query("SELECT COUNT(*) AS n FROM voyage_folders").get() as { n: number }).n).toBe(0);
    expect(db.query("SELECT COUNT(*) AS n FROM tickets WHERE voyage_id IS NULL").get()).toEqual({
      n: fixture.counts.tickets,
    });
  });

  test("a name is unique ignoring case, and a folder is filed under one voyage", () => {
    const { db } = migratedV1();
    db.run("INSERT INTO voyages (name, created_at) VALUES ('Sea chart', 1)");
    expect(() => db.run("INSERT INTO voyages (name, created_at) VALUES ('sea CHART', 1)")).toThrow("UNIQUE");
    db.run("INSERT INTO voyages (name, created_at) VALUES ('Runs', 1)");
    db.run("INSERT INTO voyage_folders (voyage_id, folder) VALUES (1, '/w/a')");
    expect(() => db.run("INSERT INTO voyage_folders (voyage_id, folder) VALUES (2, '/w/a')")).toThrow("UNIQUE");
    expect(db.query("SELECT name FROM voyages WHERE name = 'SEA chart'").get()).toEqual({ name: "Sea chart" });
  });
});

describe("migration 0014: runs", () => {
  test("copies every v1 agent in as an ended run with its id, mapped as the migration says", () => {
    const { db, fixture, from, to } = migratedV1();
    const runs = db.query("SELECT * FROM runs ORDER BY id").all() as RunRow[];
    const agents = db.query("SELECT * FROM agents ORDER BY id").all() as Record<string, unknown>[];
    expect(runs.map((r) => r.id)).toEqual(agents.map((a) => a.id as number));
    expect(runs).toHaveLength(fixture.counts.agents);

    const uidOf = (dir: string) =>
      (db.query("SELECT uid FROM workspaces WHERE dir = ?").get(dir) as { uid: string } | null)?.uid ?? null;
    for (const [run, agent] of runs.map((r, i) => [r, agents[i]] as const)) {
      expect(run).toMatchObject({
        ticket_id: agent.ticket_id,
        project: agent.project,
        folder: agent.workspace_dir,
        workspace_uid: uidOf(agent.workspace_dir as string),
        harness: agent.runner,
        machine: null,
        terminal_backend: "tmux",
        terminal_id: `${agent.tmux_session}:${agent.tmux_window}`,
        launch_id: null,
        harness_session_id: agent.runner === "claude" ? agent.claude_session : null,
        trust: "auto",
        started_by: "you",
        started_at: agent.started_at,
      });
    }

    // How each v1 status ends. A needs_attention agent v1 gave an ended_at
    // (agent 7) was still up, so it ends at the migration like the others.
    const ends = runs.map((r, i) => ({
      status: agents[i].status,
      reason: r.end_reason,
      at: r.end_reason === "migrated" ? (r.ended_at! >= from && r.ended_at! <= to ? "now" : r.ended_at) : r.ended_at === agents[i].ended_at ? "its ended_at" : r.ended_at,
    }));
    expect(ends).toEqual([
      { status: "completed", reason: "exited", at: "its ended_at" },
      { status: "running", reason: "migrated", at: "now" },
      { status: "needs_attention", reason: "migrated", at: "now" },
      { status: "running", reason: "migrated", at: "now" },
      { status: "stopped", reason: "stopped", at: "its ended_at" },
      { status: "failed", reason: "failed", at: "its ended_at" },
      { status: "needs_attention", reason: "migrated", at: "now" },
    ]);
    // The agent whose workspace was cleaned up has no workspace to point at.
    expect(runs.filter((r) => r.workspace_uid === null).map((r) => r.folder)).toEqual([
      join(fixture.root, "workspaces", "hearth", "push-notifs"),
    ]);
  });

  test("one live run per ticket and per workspace; ended runs hold neither", () => {
    const { db } = migratedV1();
    const insert = (ticket: number, uid: string | null, ended: boolean) =>
      db.run(
        `INSERT INTO runs (ticket_id, workspace_uid, project, folder, harness, terminal_backend, trust, started_by,
           started_at, ended_at, end_reason)
         VALUES (?, ?, 'devhq', '/w', 'claude', 'hc', 'ask', 'you', 1, ?, ?)`,
        [ticket, uid, ended ? 2 : null, ended ? "stopped" : null],
      );
    const uid = (db.query("SELECT uid FROM workspaces WHERE ticket_id = 1").get() as { uid: string }).uid;
    // Ticket 1 already has an ended run from the migration.
    insert(1, uid, false);
    expect(() => insert(1, null, false)).toThrow("UNIQUE");
    expect(() => insert(2, uid, false)).toThrow("UNIQUE");
    insert(2, null, false);
    insert(1, uid, true);
    // A new run's id comes after every agent's.
    const max = (db.query("SELECT MAX(id) AS n FROM agents").get() as { n: number }).n;
    expect((db.query("SELECT MIN(id) AS n FROM runs WHERE id > ?").get(max) as { n: number }).n).toBe(max + 1);
  });

  test("ended_at and end_reason are set together", () => {
    const { db } = migratedV1();
    const insert = (endedAt: number | null, reason: string | null) =>
      db.run(
        `INSERT INTO runs (ticket_id, project, folder, harness, terminal_backend, trust, started_by, started_at, ended_at, end_reason)
         VALUES (4, 'devhq', '/w', 'claude', 'hc', 'ask', 'you', 1, ?, ?)`,
        [endedAt, reason],
      );
    expect(() => insert(5, null)).toThrow("CHECK");
    expect(() => insert(null, "stopped")).toThrow("CHECK");
  });

  test("deleting a ticket deletes its runs; deleting a workspace leaves its runs without one", () => {
    const { db } = migratedV1();
    db.run("DELETE FROM tickets WHERE id = 1");
    expect(db.query("SELECT COUNT(*) AS n FROM runs WHERE ticket_id = 1").get()).toEqual({ n: 0 });
    const dir = (db.query("SELECT folder FROM runs WHERE id = 2").get() as { folder: string }).folder;
    db.run("DELETE FROM workspaces WHERE dir = ?", [dir]);
    expect(db.query("SELECT workspace_uid, folder FROM runs WHERE id = 2").get()).toEqual({ workspace_uid: null, folder: dir });
  });
});

describe("migration 0015: wider events", () => {
  test("v1's events keep their columns and get an empty data object and no actor", () => {
    const { db, fixture } = migratedV1();
    expect(db.query("SELECT COUNT(*) AS n FROM events WHERE data = '{}' AND actor IS NULL AND undo IS NULL").get()).toEqual({
      n: fixture.counts.events,
    });
    expect(db.query("SELECT COUNT(*) AS n FROM events WHERE kind = 'workspace_created' AND ref IS NOT NULL").get()).toEqual({
      n: fixture.counts.workspaces + 1,
    });
  });

  test("an event written the way v1 writes them still goes in", () => {
    const { db } = migratedV1();
    db.run("INSERT INTO events (kind, at, project, ref) VALUES ('workspace_created', 5, 'devhq', '/w/x')");
    expect(db.query("SELECT kind, actor, data, ticket_id FROM events ORDER BY id DESC LIMIT 1").get()).toEqual({
      kind: "workspace_created",
      actor: null,
      data: "{}",
      ticket_id: null,
    });
  });
});

describe("migration 0016: a removed workspace v1 makes again", () => {
  // v1's registration, word for word (c0ad0dd src/core/registry.ts).
  const V1_REGISTER = `INSERT INTO workspaces (dir, project, branch, idx, created_at, ticket_id, slug, ports_json)
       VALUES ($dir, $project, $branch, $idx, $created_at, $ticket_id, $slug, $ports_json)
     ON CONFLICT(dir) DO UPDATE SET
       project = excluded.project,
       branch = excluded.branch,
       idx = excluded.idx,
       created_at = excluded.created_at,
       ticket_id = excluded.ticket_id,
       slug = excluded.slug,
       ports_json = excluded.ports_json`;

  /** A folder workspace v2 made on another machine and removed: its row a tombstone. */
  function removedFolderWorkspace(db: Database): void {
    db.run("INSERT INTO projects (name, repo, created_at) VALUES ('zz-app', '/repos/zz-app', 1)");
    db.run(
      `INSERT INTO workspaces (uid, dir, layout, machine, removed_at, project, branch, idx, created_at, slug, ports_json)
       VALUES ('u-zz', '/ws/zz-app/feat', 'folder', 'box', 99, 'zz-app', 'feat', 3, '2026-11-01T00:00:00.000Z', 'feat', '{"web":30001}')`,
    );
    db.run(
      `INSERT INTO workspace_repos (workspace_uid, project, repo_path, branch, base_branch, worktree_dir)
       VALUES ('u-zz', 'zz-app', '/repos/zz-app', 'feat', NULL, '/ws/zz-app/feat/zz-app')`,
    );
  }
  const rowOf = (db: Database) =>
    db.query("SELECT uid, layout, machine, removed_at, created_at, idx, ports_json FROM workspaces WHERE dir = '/ws/zz-app/feat'").get();
  const reposOf = (db: Database) =>
    db.query("SELECT project, repo_path, branch, worktree_dir FROM workspace_repos WHERE workspace_uid = 'u-zz' ORDER BY rowid").all();

  test("v1 making it again in the same folder brings it back, a lone worktree here with one repo row at its folder", () => {
    const { db } = migratedV1();
    removedFolderWorkspace(db);
    db.query(V1_REGISTER).run({
      $dir: "/ws/zz-app/feat",
      $project: "zz-app",
      $branch: "feat",
      $idx: 4,
      $created_at: "2026-11-28T07:00:00.000Z",
      $ticket_id: null,
      $slug: "feat",
      $ports_json: '{"web":30002}',
    });
    expect(rowOf(db)).toEqual({
      uid: "u-zz",
      layout: "worktree",
      machine: null,
      removed_at: null,
      created_at: "2026-11-28T07:00:00.000Z",
      idx: 4,
      ports_json: '{"web":30002}',
    });
    expect(reposOf(db)).toEqual([{ project: "zz-app", repo_path: "/repos/zz-app", branch: "feat", worktree_dir: "/ws/zz-app/feat" }]);
  });

  test("v2's own writes to a removed row leave it removed", () => {
    const { db } = migratedV1();
    removedFolderWorkspace(db);
    const before = { row: rowOf(db), repos: reposOf(db) };
    // A failed create's undo puts every column back as it was, created_at included.
    db.run(
      `UPDATE workspaces SET layout = 'folder', machine = 'box', removed_at = 99, created_at = '2026-11-01T00:00:00.000Z', idx = 3
       WHERE dir = '/ws/zz-app/feat'`,
    );
    db.run(`UPDATE workspaces SET ports_json = '{"web":30001}' WHERE uid = 'u-zz'`);
    expect({ row: rowOf(db), repos: reposOf(db) }).toEqual(before);
  });
});

describe("migration 0017: tickets filed by agents", () => {
  test("every existing ticket is his, with no reason; v1's insert, which names no filing column, files as him too", () => {
    const { db, fixture } = migratedV1();
    const rows = db.query("SELECT filed_by, filed_reason FROM tickets").all() as { filed_by: string; filed_reason: string | null }[];
    expect(rows.length).toBe(fixture.counts.tickets);
    expect(rows.every((r) => r.filed_by === "you" && r.filed_reason === null)).toBe(true);
    // v1's ticket insert, as it names its columns (c0ad0dd src/core/tickets.ts).
    db.run(
      `INSERT INTO tickets (project, title, description, technical_details, requirements, story, assignee, is_epic, status, created_at, updated_at)
       VALUES ('alpha', 'made by v1', '', '', '', '', NULL, 0, 'inbox', 1, 1)`,
    );
    expect(db.query("SELECT filed_by, filed_reason FROM tickets WHERE title = 'made by v1'").get()).toEqual({ filed_by: "you", filed_reason: null });
  });
});
