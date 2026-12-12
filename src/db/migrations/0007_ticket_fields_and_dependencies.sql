-- M1 foundation: split ticket content into structured fields, add assignee +
-- epic flag, and introduce a ticket dependency graph.
--
-- All ALTERs are additive with defaults so existing rows upgrade cleanly. The
-- pre-existing `description` column is kept as a short overview/summary; the
-- three new content fields hold the structured detail the new model wants. The
-- unused `epic_id` column is left orphaned in place (a destructive drop is
-- deferred to a later cleanup migration); epics are now expressed via the
-- dependency graph plus the `is_epic` presentation flag.

ALTER TABLE tickets ADD COLUMN technical_details TEXT NOT NULL DEFAULT '';
ALTER TABLE tickets ADD COLUMN requirements      TEXT NOT NULL DEFAULT '';
ALTER TABLE tickets ADD COLUMN story             TEXT NOT NULL DEFAULT '';
ALTER TABLE tickets ADD COLUMN assignee          TEXT;
ALTER TABLE tickets ADD COLUMN is_epic           INTEGER NOT NULL DEFAULT 0;

-- Dependency edges: `ticket_id` depends on `depends_on_id`.
-- "A is a dependency of B" is stored as the row (ticket_id=B, depends_on_id=A).
-- Cycles and self-edges are rejected in application code (core/dependencies.ts);
-- SQLite can't express that constraint declaratively.
CREATE TABLE ticket_dependencies (
  ticket_id     INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  depends_on_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (ticket_id, depends_on_id)
);

CREATE INDEX idx_ticketdeps_depends_on ON ticket_dependencies(depends_on_id);
