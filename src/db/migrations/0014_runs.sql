-- Runs (devhq v2).
--
-- A run is one agent session on a ticket that devhq started or adopted. It
-- says the session exists and what it serves, never how it is doing: whether
-- it is working, idle or blocked is the terminal's to say, asked live. There
-- is no status column.
--
--   ticket_id           The ticket it serves.
--   workspace_uid       The workspace it runs in; NULL once that row is gone.
--   project, folder     The project, and the folder the session runs in.
--   harness             claude | codex | pi | agy.
--   machine             NULL = the home machine; else an hc machine name.
--   terminal_backend    hc | tmux. terminal_id is that backend's id for it.
--   launch_id           Random, given to the session at launch so its hooks
--                       can say which run they are. NULL for adopted runs.
--   harness_session_id  The harness's own session id, once known.
--   trust               ask | auto.
--   started_by          you | agent | rule | schedule | daemon.
--   started_at          Epoch ms. ended_at and end_reason are set together,
--                       once, when the run ends; NULL while it is live.
--
-- While a run is live (ended_at IS NULL) it holds its ticket and its
-- workspace: the two partial unique indexes allow one live run per ticket
-- and one per workspace, whoever writes.
--
-- v1's agents table stays as it is and v2 no longer writes it. Each of its
-- rows is copied in as an ended run, keeping its id:
--
--   ticket_id, project, started_at   as they are
--   folder                           workspace_dir
--   workspace_uid                    the uid of the workspace at that folder
--   harness                          runner
--   machine                          NULL: v1 ran agents only on this machine
--   terminal_backend, terminal_id    'tmux', '<tmux_session>:<tmux_window>'
--   launch_id                        NULL: v1 had none
--   harness_session_id               claude_session for Claude. For Codex it
--                                    was devhq's own id, not Codex's: NULL
--   trust                            'auto': v1 skipped every permission prompt
--   started_by                       'you': only he spawned v1 agents
--   ended_at, end_reason             stopped → 'stopped', completed → 'exited',
--                                    failed → 'failed', at ended_at. An agent
--                                    v1 hadn't ended (running, needs_attention,
--                                    or an end with no time) ends now, as
--                                    'migrated': its tmux session may still be
--                                    running, and v2 shows it as a session
--                                    devhq did not start, to adopt.
--
-- An agents row whose ticket row is missing (possible only with foreign keys
-- off) can't become a run; `devhq db rehearse` names it rather than the
-- migration failing.
--
-- No trigger copies the agents rows v1 writes after a rollback: their
-- sessions show in v2 as ones devhq did not start, to adopt, and their rows
-- stay in agents.

CREATE TABLE runs (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id          INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  workspace_uid      TEXT REFERENCES workspaces(uid) ON DELETE SET NULL,
  project            TEXT    NOT NULL,
  folder             TEXT    NOT NULL,
  harness            TEXT    NOT NULL,
  machine            TEXT,
  terminal_backend   TEXT    NOT NULL,
  terminal_id        TEXT,
  launch_id          TEXT UNIQUE,
  harness_session_id TEXT,
  trust              TEXT    NOT NULL,
  started_by         TEXT    NOT NULL,
  started_at         INTEGER NOT NULL,
  ended_at           INTEGER,
  end_reason         TEXT,
  CHECK ((ended_at IS NULL) = (end_reason IS NULL))
);

CREATE UNIQUE INDEX idx_runs_live_per_ticket ON runs(ticket_id) WHERE ended_at IS NULL;
CREATE UNIQUE INDEX idx_runs_live_per_workspace ON runs(workspace_uid) WHERE ended_at IS NULL;
CREATE INDEX idx_runs_ticket ON runs(ticket_id, started_at);

INSERT INTO runs (id, ticket_id, workspace_uid, project, folder, harness, machine,
                  terminal_backend, terminal_id, launch_id, harness_session_id,
                  trust, started_by, started_at, ended_at, end_reason)
SELECT a.id, a.ticket_id, w.uid, a.project, a.workspace_dir, a.runner, NULL,
       'tmux', a.tmux_session || ':' || a.tmux_window, NULL,
       CASE WHEN a.runner = 'claude' THEN a.claude_session END,
       'auto', 'you', a.started_at,
       CASE WHEN a.status IN ('stopped', 'completed', 'failed') AND a.ended_at IS NOT NULL
            THEN a.ended_at
            ELSE CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) END,
       CASE WHEN a.status = 'stopped' AND a.ended_at IS NOT NULL THEN 'stopped'
            WHEN a.status = 'completed' AND a.ended_at IS NOT NULL THEN 'exited'
            WHEN a.status = 'failed' AND a.ended_at IS NOT NULL THEN 'failed'
            ELSE 'migrated' END
  FROM agents a
  JOIN tickets t ON t.id = a.ticket_id
  LEFT JOIN workspaces w ON w.dir = a.workspace_dir;
