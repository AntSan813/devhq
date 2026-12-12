-- Receipts (devhq v2, S4).
--
-- What a run was seen to do, recorded by devhq from the harness's own
-- transcript and from devhq's own git hook, never from the agent's account
-- (design §2, principle 3). A row is an observation at a time, not a
-- verdict: whether a check passed is worked out when the receipt is read
-- (core/receipts.ts), against the check kinds the project's devhq.yaml
-- names then. There is no status column.
--
--   run_id        The run it belongs to.
--   ticket_id     The run's ticket.
--   at            Epoch ms: when a command started, when an edit took
--                 effect, when a scan ran.
--   kind          command | edit | secret scan.
--   command_head  A command: its line as it was run, cut at 2,000
--                 characters. An edit: the paths it changed, one per line.
--                 A scan: NULL.
--   exit_code     A command's exit code, or a scan's; NULL when it isn't
--                 known (a command run in the background, one stopped
--                 before it ended, a scanner that isn't installed).
--   duration_ms   How long it ran; NULL when unknown.
--   source        Where devhq saw it: transcript | git-hook.
--   detail        Why an exit code is missing (a command), or what the scan
--                 found (a scan); NULL when there is nothing to add.
--   ref           What makes it the same observation when it is seen again:
--                 the tool call's id for a command or an edit, the staged
--                 tree for a scan.
--
-- Unique on (run_id, source, ref), so reading a transcript again (a
-- restart, a rebuilt transcript cache) records each command once.
--
-- Additive only, so v1 can still open a migrated file: it never reads this
-- table, and its ticket rm takes a ticket's receipts with its runs.

CREATE TABLE receipts (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id       INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  ticket_id    INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  at           INTEGER NOT NULL,
  kind         TEXT    NOT NULL,
  command_head TEXT,
  exit_code    INTEGER,
  duration_ms  INTEGER,
  source       TEXT    NOT NULL,
  detail       TEXT,
  ref          TEXT    NOT NULL,
  UNIQUE (run_id, source, ref)
);
