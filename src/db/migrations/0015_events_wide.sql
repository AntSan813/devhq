-- Wider events (devhq v2).
--
-- An event records that something happened at a time, and who made it
-- happen. It is never a status. v2's events say:
--
--   actor          you | agent | rule | schedule | daemon. NULL on events
--                  written before devhq recorded who acted: every v1 event,
--                  including ones v1 writes after a rollback.
--   actor_ref      Which one: a device id, run id, or rule or schedule name.
--   ticket_id      The ticket, workspace and run it concerns, when it
--   workspace_uid  concerns one. Plain ids, not foreign keys: the log keeps
--   run_id         its rows when what they name is deleted, and ticket ids
--                  are never reused (AUTOINCREMENT).
--   data           A small JSON object with the event's own facts. '{}' for
--                  v1's events, whose one fact stays in ref.
--   undo           The verb call that reverses it, as JSON
--                  {"verb": …, "args": {…}}, when one exists.
--
-- Additive only: v1 still writes its events as (kind, at, project, ref).

ALTER TABLE events ADD COLUMN actor TEXT;
ALTER TABLE events ADD COLUMN actor_ref TEXT;
ALTER TABLE events ADD COLUMN ticket_id INTEGER;
ALTER TABLE events ADD COLUMN workspace_uid TEXT;
ALTER TABLE events ADD COLUMN run_id INTEGER;
ALTER TABLE events ADD COLUMN data TEXT NOT NULL DEFAULT '{}';
ALTER TABLE events ADD COLUMN undo TEXT;

CREATE INDEX idx_events_at ON events(at);
CREATE INDEX idx_events_ticket ON events(ticket_id, at);
