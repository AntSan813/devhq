import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { join } from "path";
import { tmpDir, cleanupTmpDirs } from "./helpers";
import { setDbPath, resetDbPath, getDb } from "../src/core/db";
import { buildStats } from "../src/core/stats";

let dbPath: string;

beforeEach(() => {
  const dir = tmpDir();
  dbPath = join(dir, "test.db");
  setDbPath(dbPath);
});

afterEach(() => {
  resetDbPath();
  cleanupTmpDirs();
});

const D = (iso: string) => Date.parse(iso);

function seed() {
  const db = getDb();
  db.exec(`INSERT INTO projects (name, repo, created_at) VALUES
             ('alpha', '/a', ${D("2026-04-01T00:00:00Z")}),
             ('beta',  '/b', ${D("2026-05-01T00:00:00Z")})`);
  db.exec(`INSERT INTO tickets (slug, project, title, status, created_at, updated_at) VALUES
             ('a-1', 'alpha', 'T1', 'done', ${D("2026-05-01T00:00:00Z")}, ${D("2026-05-04T00:00:00Z")})`);
  db.exec(`INSERT INTO ticket_status_transitions (ticket_id, from_status, to_status, at) VALUES
             (1, NULL,          'inbox',       ${D("2026-05-01T00:00:00Z")}),
             (1, 'inbox',       'in_progress', ${D("2026-05-02T00:00:00Z")}),
             (1, 'in_progress', 'done',        ${D("2026-05-04T00:00:00Z")})`);
  db.exec(`INSERT INTO tickets (slug, project, title, status, created_at, updated_at) VALUES
             ('b-1', 'beta', 'T2', 'inbox', ${D("2026-05-06T12:00:00Z")}, ${D("2026-05-06T12:00:00Z")})`);
  db.exec(`INSERT INTO ticket_status_transitions (ticket_id, from_status, to_status, at) VALUES
             (2, NULL, 'inbox', ${D("2026-05-06T12:00:00Z")})`);
  db.exec(`INSERT INTO events (kind, at, project, ref) VALUES
             ('project_added',     ${D("2026-04-01T00:00:00Z")}, 'alpha', NULL),
             ('project_added',     ${D("2026-05-01T00:00:00Z")}, 'beta',  NULL),
             ('workspace_created', ${D("2026-05-01T00:00:00Z")}, 'alpha', '/ws/a/feat'),
             ('workspace_cleaned', ${D("2026-05-03T00:00:00Z")}, 'alpha', '/ws/a/feat')`);
}

describe("buildStats — totals", () => {
  test("counts tickets/workspaces/projects in the date range", () => {
    seed();
    const out = buildStats({ range: "all", now: D("2026-05-06T13:00:00Z") });
    expect(out.totals).toEqual({
      tickets_created: 2,
      tickets_done: 1,
      workspaces_created: 1,
      workspaces_cleaned: 1,
      projects_added: 2,
    });
  });

  test("respects 7d range", () => {
    seed();
    const out = buildStats({ range: "7d", now: D("2026-05-06T13:00:00Z") });
    expect(out.totals.tickets_created).toBe(2);
    expect(out.totals.tickets_done).toBe(1);
    expect(out.totals.projects_added).toBe(1);
  });

  test("scopes to a single project", () => {
    seed();
    const out = buildStats({ range: "all", project: "beta", now: D("2026-05-06T13:00:00Z") });
    expect(out.totals).toEqual({
      tickets_created: 1,
      tickets_done: 0,
      workspaces_created: 0,
      workspaces_cleaned: 0,
      projects_added: 1,
    });
  });
});

describe("buildStats — time_in_state", () => {
  test("p50 = duration of the single transition for inbox", () => {
    seed();
    const out = buildStats({ range: "all", now: D("2026-05-06T13:00:00Z") });
    const inbox = out.time_in_state.find((r) => r.status === "inbox");
    // Ticket 1: inbox 5/1 → 5/2 = 86_400_000 ms.
    // Ticket 2: inbox 5/6T12 → still in inbox at 5/6T13 = 3_600_000 ms.
    expect(inbox?.count).toBe(2);
    expect(inbox?.p50_ms).toBe(86_400_000);
  });

  test("excludes done and archived statuses", () => {
    seed();
    const out = buildStats({ range: "all", now: D("2026-05-06T13:00:00Z") });
    const statuses = out.time_in_state.map((r) => r.status);
    expect(statuses).not.toContain("done");
    expect(statuses).not.toContain("archived");
  });
});

describe("buildStats — current_status_mix", () => {
  test("snapshot from tickets table, ignoring date range", () => {
    seed();
    const out = buildStats({ range: "7d", now: D("2026-05-06T13:00:00Z") });
    const mix = Object.fromEntries(
      out.current_status_mix.map((r) => [r.status, r.count]),
    );
    expect(mix.done).toBe(1);
    expect(mix.inbox).toBe(1);
  });
});
