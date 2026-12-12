-- Voyages (devhq v2).
--
-- A voyage is a line of work the developer names. It can cross projects, and it
-- replaces epics: tickets.is_epic and tickets.epic_id stay in the file and
-- are no longer read by v2.
--
-- voyages: one row per voyage.
--   name         Unique, ignoring ASCII case, so "Sea chart" and "sea chart"
--                can't both exist and either finds it.
--   created_at   Epoch ms.
--   archived_at  Epoch ms it was archived; NULL while it is in use. A voyage
--                is never deleted, so its tickets always have one to point at.
--
-- voyage_folders: the folders he filed under a voyage. A folder is filed under
-- at most one voyage. A session in a filed folder, or below it, belongs to the
-- voyage of the nearest one (unless its folder is a ticket's workspace: then
-- it is the ticket's). Paths are absolute, as path.resolve leaves them, and
-- apply on every machine.
--
-- tickets.voyage_id: the one voyage a ticket is in. Every existing ticket
-- starts in none, since there are no voyages yet; only he moves a ticket.
--
-- Additive only, so v1 can still open a migrated file. v1 never reads or
-- writes these, and a ticket v1 creates after a rollback is in no voyage.

CREATE TABLE voyages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  created_at  INTEGER NOT NULL,
  archived_at INTEGER
);

CREATE TABLE voyage_folders (
  voyage_id INTEGER NOT NULL REFERENCES voyages(id) ON DELETE CASCADE,
  folder    TEXT    NOT NULL UNIQUE
);

CREATE INDEX idx_voyage_folders_voyage ON voyage_folders(voyage_id);

ALTER TABLE tickets ADD COLUMN voyage_id INTEGER REFERENCES voyages(id) ON DELETE SET NULL;

CREATE INDEX idx_tickets_voyage ON tickets(voyage_id);
