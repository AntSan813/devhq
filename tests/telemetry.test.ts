import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "path";
import { tmpDir, cleanupTmpDirs } from "./helpers";
import { setDbPath, resetDbPath, getDb, migrateDatabase } from "../src/core/db";
import { applyMigrations } from "./db-test-helpers";
import {
  recordStatusTransition,
  recordEvent,
} from "../src/core/telemetry";

let dbPath: string;

beforeEach(() => {
  const dir = tmpDir();
  dbPath = join(dir, "test.db");
});

afterEach(() => {
  resetDbPath();
  cleanupTmpDirs();
});

describe("migration 0005 — schema", () => {
  test("creates ticket_status_transitions and events tables", () => {
    setDbPath(dbPath);
    const db = getDb();

    const tables = db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type='table' AND name IN
           ('ticket_status_transitions', 'events')`,
      )
      .all() as { name: string }[];

    expect(tables.map((t) => t.name).sort()).toEqual([
      "events",
      "ticket_status_transitions",
    ]);
  });

  test("adds created_at column to projects", () => {
    setDbPath(dbPath);
    const db = getDb();

    const cols = db.prepare("PRAGMA table_info(projects)").all() as {
      name: string;
    }[];

    expect(cols.some((c) => c.name === "created_at")).toBe(true);
  });
});

describe("migration 0005 — backfill", () => {
  test("synthesizes one transition per existing ticket", () => {
    applyMigrations(dbPath, 4);

    const seed = new Database(dbPath);
    seed.exec(
      `INSERT INTO projects (name, repo) VALUES ('myapp', '/tmp/myapp')`,
    );
    const insertTicket = seed.prepare(
      `INSERT INTO tickets (slug, project, title, status, created_at, updated_at)
       VALUES (?, 'myapp', ?, ?, ?, ?)`,
    );
    insertTicket.run("myapp-1", "Ticket 1", "in_progress", 1_700_000_000_000, 1_700_000_500_000);
    insertTicket.run("myapp-2", "Ticket 2", "done", 1_700_001_000_000, 1_700_002_000_000);
    seed.close();

    migrateDatabase(dbPath);
    setDbPath(dbPath);
    const db = getDb();

    const rows = db
      .prepare(
        `SELECT ticket_id, from_status, to_status, at FROM ticket_status_transitions
         ORDER BY ticket_id`,
      )
      .all() as {
      ticket_id: number;
      from_status: string | null;
      to_status: string;
      at: number;
    }[];

    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({
      ticket_id: 1,
      from_status: null,
      to_status: "in_progress",
      at: 1_700_000_000_000,
    });
    expect(rows[1]).toEqual({
      ticket_id: 2,
      from_status: null,
      to_status: "done",
      at: 1_700_001_000_000,
    });
  });

  test("synthesizes workspace_created event per existing workspace", () => {
    applyMigrations(dbPath, 4);

    const seed = new Database(dbPath);
    seed.exec(
      `INSERT INTO projects (name, repo) VALUES ('myapp', '/tmp/myapp')`,
    );
    seed
      .prepare(
        `INSERT INTO workspaces (dir, project, branch, idx, created_at)
         VALUES (?, 'myapp', ?, ?, ?)`,
      )
      .run("/tmp/ws/myapp/feat", "feat", 1, "2024-01-15T10:00:00.000Z");
    seed.close();

    migrateDatabase(dbPath);
    setDbPath(dbPath);
    const db = getDb();

    const events = db
      .prepare(`SELECT kind, project, ref, at FROM events`)
      .all() as { kind: string; project: string; ref: string; at: number }[];

    const wsCreated = events.filter((e) => e.kind === "workspace_created");
    expect(wsCreated).toHaveLength(1);
    expect(wsCreated[0].project).toBe("myapp");
    expect(wsCreated[0].ref).toBe("/tmp/ws/myapp/feat");
    expect(wsCreated[0].at).toBe(1_705_312_800_000);
  });

  test("backfills projects.created_at + emits project_added event", () => {
    applyMigrations(dbPath, 4);

    const seed = new Database(dbPath);
    seed.exec(
      `INSERT INTO projects (name, repo) VALUES
         ('myapp', '/tmp/myapp'),
         ('lonely', '/tmp/lonely')`,
    );
    seed
      .prepare(
        `INSERT INTO workspaces (dir, project, branch, idx, created_at)
         VALUES ('/tmp/ws/myapp/x', 'myapp', 'x', 1, '2024-01-15T10:00:00.000Z')`,
      )
      .run();
    seed.close();

    const before = Date.now();
    migrateDatabase(dbPath);
    setDbPath(dbPath);
    const db = getDb();
    const after = Date.now();

    const rows = db
      .prepare(`SELECT name, created_at FROM projects ORDER BY name`)
      .all() as { name: string; created_at: number }[];

    expect(rows[0].name).toBe("lonely");
    // strftime('%s','now') is second-precision so the backfilled value can
    // trail Date.now() by up to ~1s. One-shot migration; ms precision doesn't matter.
    expect(rows[0].created_at).toBeGreaterThanOrEqual(before - 1000);
    expect(rows[0].created_at).toBeLessThanOrEqual(after);
    expect(rows[1]).toEqual({ name: "myapp", created_at: 1_705_312_800_000 });

    const events = db
      .prepare(`SELECT kind, project FROM events WHERE kind = 'project_added' ORDER BY project`)
      .all() as { kind: string; project: string }[];
    expect(events).toEqual([
      { kind: "project_added", project: "lonely" },
      { kind: "project_added", project: "myapp" },
    ]);
  });
});

describe("recordStatusTransition", () => {
  test("inserts a row with the given fields", () => {
    setDbPath(dbPath);
    const db = getDb();
    db.exec(`INSERT INTO projects (name, repo, created_at) VALUES ('x', '/x', 0)`);
    db.exec(
      `INSERT INTO tickets (slug, project, title, status, created_at, updated_at)
       VALUES ('x-1', 'x', 'T', 'inbox', 0, 0)`,
    );

    recordStatusTransition(1, "inbox", "in_progress", 1_700_000_000_000);

    const rows = db
      .prepare("SELECT * FROM ticket_status_transitions")
      .all() as {
      ticket_id: number;
      from_status: string | null;
      to_status: string;
      at: number;
    }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      ticket_id: 1,
      from_status: "inbox",
      to_status: "in_progress",
      at: 1_700_000_000_000,
    });
  });

  test("accepts NULL from_status for the synthetic creation row", () => {
    setDbPath(dbPath);
    const db = getDb();
    db.exec(`INSERT INTO projects (name, repo, created_at) VALUES ('x', '/x', 0)`);
    db.exec(
      `INSERT INTO tickets (slug, project, title, status, created_at, updated_at)
       VALUES ('x-1', 'x', 'T', 'inbox', 0, 0)`,
    );

    recordStatusTransition(1, null, "inbox", 1_700_000_000_000);

    const row = db
      .prepare("SELECT from_status, to_status FROM ticket_status_transitions")
      .get() as { from_status: string | null; to_status: string };
    expect(row.from_status).toBeNull();
    expect(row.to_status).toBe("inbox");
  });
});

describe("recordEvent", () => {
  test("inserts a row with the given fields", () => {
    setDbPath(dbPath);
    const db = getDb();

    recordEvent("project_added", "myapp", null, 1_700_000_000_000);
    recordEvent("workspace_created", "myapp", "/tmp/ws/myapp/x", 1_700_000_500_000);

    const rows = db
      .prepare("SELECT kind, at, project, ref FROM events ORDER BY at")
      .all();
    expect(rows).toEqual([
      { kind: "project_added", at: 1_700_000_000_000, project: "myapp", ref: null },
      { kind: "workspace_created", at: 1_700_000_500_000, project: "myapp", ref: "/tmp/ws/myapp/x" },
    ]);
  });
});

// ── Slice 2 ─────────────────────────────────────────────────────────────────

import { createTicket, updateTicket } from "../src/core/tickets";
import { setUserConfigPath, resetUserConfigPath } from "../src/core/user-config";

describe("createTicket records transition", () => {
  beforeEach(() => {
    const dir = tmpDir();
    setUserConfigPath(join(dir, "user-config.yaml"));
  });
  afterEach(() => {
    resetUserConfigPath();
  });

  test("inserts (NULL → status, created_at) on creation", () => {
    setDbPath(dbPath);
    const db = getDb();
    db.exec(`INSERT INTO projects (name, repo, created_at) VALUES ('myapp', '/x', 0)`);

    const before = Date.now();
    const t = createTicket({ project: "myapp", title: "T" });
    const after = Date.now();

    const rows = db
      .prepare(
        `SELECT ticket_id, from_status, to_status, at FROM ticket_status_transitions
         WHERE ticket_id = ?`,
      )
      .all(t.id) as { ticket_id: number; from_status: string | null; to_status: string; at: number }[];

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      ticket_id: t.id,
      from_status: null,
      to_status: "inbox",
    });
    expect(rows[0].at).toBeGreaterThanOrEqual(before);
    expect(rows[0].at).toBeLessThanOrEqual(after);
    expect(rows[0].at).toBe(t.created_at);
  });

  test("uses provided non-default status in the synthetic transition", () => {
    setDbPath(dbPath);
    const db = getDb();
    db.exec(`INSERT INTO projects (name, repo, created_at) VALUES ('myapp', '/x', 0)`);

    const t = createTicket({ project: "myapp", title: "T", status: "in_progress" });

    const row = db
      .prepare(`SELECT to_status FROM ticket_status_transitions WHERE ticket_id = ?`)
      .get(t.id) as { to_status: string };
    expect(row.to_status).toBe("in_progress");
  });
});

describe("updateTicket records transition", () => {
  beforeEach(() => {
    const dir = tmpDir();
    setUserConfigPath(join(dir, "user-config.yaml"));
  });
  afterEach(() => {
    resetUserConfigPath();
  });

  test("inserts (old → new, now) when status changes", () => {
    setDbPath(dbPath);
    const db = getDb();
    db.exec(`INSERT INTO projects (name, repo, created_at) VALUES ('myapp', '/x', 0)`);
    const t = createTicket({ project: "myapp", title: "T" });

    const before = Date.now();
    updateTicket(t.slug, { status: "in_progress" });
    const after = Date.now();

    const rows = db
      .prepare(
        `SELECT from_status, to_status, at FROM ticket_status_transitions
         WHERE ticket_id = ? ORDER BY id`,
      )
      .all(t.id) as { from_status: string | null; to_status: string; at: number }[];
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({
      from_status: "inbox",
      to_status: "in_progress",
    });
    expect(rows[1].at).toBeGreaterThanOrEqual(before);
    expect(rows[1].at).toBeLessThanOrEqual(after);
  });

  test("does not insert a row when status is unchanged", () => {
    setDbPath(dbPath);
    const db = getDb();
    db.exec(`INSERT INTO projects (name, repo, created_at) VALUES ('myapp', '/x', 0)`);
    const t = createTicket({ project: "myapp", title: "T" });

    updateTicket(t.slug, { title: "T2" });
    updateTicket(t.slug, { description: "D" });

    const rows = db
      .prepare(`SELECT * FROM ticket_status_transitions WHERE ticket_id = ?`)
      .all(t.id);
    expect(rows).toHaveLength(1);
  });
});

// ── Slice 3 ─────────────────────────────────────────────────────────────────

import {
  registerProject,
  archiveProject,
  unarchiveProject,
  registerWorkspace,
  markWorkspaceRemoved,
} from "../src/core/registry";

describe("registerProject records event", () => {
  test("emits project_added on first insert and sets created_at", () => {
    setDbPath(dbPath);
    const db = getDb();

    const before = Date.now();
    registerProject("myapp", "/tmp/myapp");
    const after = Date.now();

    const proj = db
      .prepare(`SELECT name, created_at FROM projects WHERE name = ?`)
      .get("myapp") as { name: string; created_at: number };
    expect(proj.created_at).toBeGreaterThanOrEqual(before);
    expect(proj.created_at).toBeLessThanOrEqual(after);

    const events = db
      .prepare(`SELECT kind, project FROM events WHERE kind = 'project_added'`)
      .all();
    expect(events).toEqual([{ kind: "project_added", project: "myapp" }]);
  });

  test("does NOT emit project_added on repo-update conflict path", () => {
    setDbPath(dbPath);
    const db = getDb();
    registerProject("myapp", "/tmp/myapp");
    registerProject("myapp", "/tmp/myapp-moved");

    const events = db
      .prepare(`SELECT * FROM events WHERE kind = 'project_added' AND project = 'myapp'`)
      .all();
    expect(events).toHaveLength(1);
  });
});

describe("archiveProject records event", () => {
  test("emits project_archived", () => {
    setDbPath(dbPath);
    const db = getDb();
    registerProject("myapp", "/tmp/myapp");

    archiveProject("myapp");

    const events = db
      .prepare(`SELECT kind, project FROM events WHERE kind = 'project_archived'`)
      .all();
    expect(events).toEqual([{ kind: "project_archived", project: "myapp" }]);
  });

  test("does not emit if project did not exist", () => {
    setDbPath(dbPath);
    const db = getDb();

    archiveProject("ghost");

    const events = db
      .prepare(`SELECT * FROM events WHERE kind = 'project_archived'`)
      .all();
    expect(events).toHaveLength(0);
  });

  test("re-archive on already-archived project does not emit duplicate", () => {
    setDbPath(dbPath);
    const db = getDb();
    registerProject("myapp", "/tmp/myapp");
    archiveProject("myapp");
    archiveProject("myapp");

    const events = db
      .prepare(`SELECT * FROM events WHERE kind = 'project_archived'`)
      .all();
    expect(events).toHaveLength(1);
  });
});

describe("unarchiveProject records event", () => {
  test("emits project_unarchived", () => {
    setDbPath(dbPath);
    const db = getDb();
    registerProject("myapp", "/tmp/myapp");
    archiveProject("myapp");

    unarchiveProject("myapp");

    const events = db
      .prepare(`SELECT kind, project FROM events WHERE kind = 'project_unarchived'`)
      .all();
    expect(events).toEqual([{ kind: "project_unarchived", project: "myapp" }]);
  });

  test("re-adding an archived project emits project_unarchived", () => {
    setDbPath(dbPath);
    const db = getDb();
    registerProject("myapp", "/tmp/old-path");
    archiveProject("myapp");
    registerProject("myapp", "/tmp/new-path");

    const events = db
      .prepare(`SELECT kind, project FROM events ORDER BY id`)
      .all();
    expect(events).toEqual([
      { kind: "project_added", project: "myapp" },
      { kind: "project_archived", project: "myapp" },
      { kind: "project_unarchived", project: "myapp" },
    ]);
  });
});

describe("registerWorkspace records event", () => {
  test("emits workspace_created (but not project_added) for existing project", () => {
    setDbPath(dbPath);
    const db = getDb();
    registerProject("myapp", "/tmp/myapp");

    registerWorkspace("myapp", "/tmp/myapp", {
      dir: "/tmp/ws/myapp/feat",
      branch: "feat",
      index: 1,
      created_at: new Date().toISOString(),
    });

    const events = db
      .prepare(`SELECT kind, project, ref FROM events ORDER BY id`)
      .all();
    expect(events).toEqual([
      { kind: "project_added", project: "myapp", ref: null },
      { kind: "workspace_created", project: "myapp", ref: "/tmp/ws/myapp/feat" },
    ]);
  });
});

describe("markWorkspaceRemoved records event", () => {
  test("emits workspace_cleaned but never touches the parent project", () => {
    // Regression: removing a workspace used to DELETE the project row when
    // its last workspace was cleaned up (and emit project_removed). That
    // silently destroyed explicit registrations. The project row now stays
    // put — only an explicit archiveProject() removes it from the active
    // list.
    setDbPath(dbPath);
    const db = getDb();
    registerProject("myapp", "/tmp/myapp");
    registerWorkspace("myapp", "/tmp/myapp", {
      dir: "/tmp/ws/myapp/feat",
      branch: "feat",
      index: 1,
      created_at: new Date().toISOString(),
    });

    markWorkspaceRemoved("myapp", "feat");

    const events = db
      .prepare(`SELECT kind, project, ref FROM events ORDER BY id`)
      .all();
    expect(events).toEqual([
      { kind: "project_added",     project: "myapp", ref: null },
      { kind: "workspace_created", project: "myapp", ref: "/tmp/ws/myapp/feat" },
      { kind: "workspace_cleaned", project: "myapp", ref: "/tmp/ws/myapp/feat" },
    ]);

    // Project row still in the table — verify directly so we catch any
    // future re-introduction of the cascade.
    const proj = db.prepare(`SELECT name FROM projects WHERE name = ?`).get("myapp");
    expect(proj).toEqual({ name: "myapp" });
  });

  test("does not emit project_archived when other workspaces remain", () => {
    setDbPath(dbPath);
    const db = getDb();
    registerProject("myapp", "/tmp/myapp");
    registerWorkspace("myapp", "/tmp/myapp", {
      dir: "/tmp/ws/myapp/a", branch: "a", index: 1, created_at: new Date().toISOString(),
    });
    registerWorkspace("myapp", "/tmp/myapp", {
      dir: "/tmp/ws/myapp/b", branch: "b", index: 2, created_at: new Date().toISOString(),
    });

    markWorkspaceRemoved("myapp", "a");

    const archiveEvents = db
      .prepare(`SELECT * FROM events WHERE kind = 'project_archived'`)
      .all();
    expect(archiveEvents).toHaveLength(0);
  });
});
