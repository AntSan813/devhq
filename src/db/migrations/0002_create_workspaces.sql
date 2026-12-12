-- Workspaces & projects, migrated from the legacy ~/.devhq/projects.json
-- registry. SQLite-backed lets us cross-query with tickets via FK.
--
-- `idx` (not `index`) since INDEX is a SQL reserved word.

CREATE TABLE projects (
  name TEXT PRIMARY KEY,
  repo TEXT NOT NULL
);

CREATE TABLE workspaces (
  dir TEXT PRIMARY KEY,
  project TEXT NOT NULL REFERENCES projects(name) ON DELETE CASCADE,
  branch TEXT NOT NULL,
  idx INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  ticket_id INTEGER REFERENCES tickets(id) ON DELETE SET NULL,
  UNIQUE(project, branch)
);

CREATE INDEX idx_workspaces_project ON workspaces(project);
CREATE INDEX idx_workspaces_branch ON workspaces(branch);
CREATE INDEX idx_workspaces_ticket_id ON workspaces(ticket_id);
