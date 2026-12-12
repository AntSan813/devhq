-- Autonomous Claude Code agents spawned to work on tickets from the dashboard.
--
-- One row per spawn attempt. Each agent maps 1:1 to:
--   * a ticket (the work it's doing)
--   * a workspace (the worktree it runs in)
--   * a tmux window inside the project's tmux session (where claude lives)
--   * a Claude Code session UUID (so we can --resume it later)
--
-- The hook scripts append JSONL events to ~/.devhq/agent-events/<agent-id>.jsonl;
-- last_event_* columns cache the most recent line so the dashboard can render
-- status badges without reading every event file.

CREATE TABLE agents (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id       INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  workspace_dir   TEXT    NOT NULL,
  project         TEXT    NOT NULL REFERENCES projects(name) ON DELETE CASCADE,
  tmux_session    TEXT    NOT NULL,
  tmux_window     TEXT    NOT NULL,
  claude_session  TEXT    NOT NULL,
  status          TEXT    NOT NULL DEFAULT 'running',
  started_at      INTEGER NOT NULL,
  ended_at        INTEGER,
  last_event_at   INTEGER,
  last_event_kind TEXT,
  last_event_text TEXT
);

CREATE INDEX idx_agents_ticket ON agents(ticket_id);
CREATE INDEX idx_agents_project ON agents(project);
CREATE INDEX idx_agents_status ON agents(status);
CREATE UNIQUE INDEX idx_agents_active_per_ticket
  ON agents(ticket_id) WHERE status = 'running';
