-- Telemetry: structured ticket lifecycle + project/workspace lifecycle events.
--
-- Powers the Settings → Stats tab. Two tables because the workhorse query is
-- "time spent in each ticket status," which wants a typed transitions table
-- rather than JSON-extracts on a single generic events table.
--
-- Backfill at the bottom synthesizes baseline rows from existing data so the
-- charts show something on first open instead of an empty period.

CREATE TABLE ticket_status_transitions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  from_status TEXT,
  to_status TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX idx_tst_ticket ON ticket_status_transitions(ticket_id);
CREATE INDEX idx_tst_at ON ticket_status_transitions(at);

CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  at INTEGER NOT NULL,
  project TEXT,
  ref TEXT
);
CREATE INDEX idx_events_kind_at ON events(kind, at);
CREATE INDEX idx_events_project ON events(project);

ALTER TABLE projects ADD COLUMN created_at INTEGER;

-- ── Backfill ────────────────────────────────────────────────────────────────

-- One synthetic transition per existing ticket: (NULL → current_status, created_at).
INSERT INTO ticket_status_transitions (ticket_id, from_status, to_status, at)
SELECT id, NULL, status, created_at FROM tickets;

-- One workspace_created event per existing workspace, converting the ISO 8601
-- created_at TEXT to epoch ms.
INSERT INTO events (kind, at, project, ref)
SELECT
  'workspace_created',
  CAST(strftime('%s', created_at) AS INTEGER) * 1000,
  project,
  dir
FROM workspaces;

-- projects.created_at: oldest workspace's created_at if any, else strftime('now').
UPDATE projects
SET created_at = (
  SELECT CAST(strftime('%s', MIN(w.created_at)) AS INTEGER) * 1000
    FROM workspaces w
   WHERE w.project = projects.name
);
UPDATE projects
SET created_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE created_at IS NULL;

-- One project_added event per existing project, at its (just-backfilled) created_at.
INSERT INTO events (kind, at, project, ref)
SELECT 'project_added', created_at, name, NULL FROM projects;
