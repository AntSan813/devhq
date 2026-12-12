-- Saved views of the Chart, and the order he drags tickets into (devhq v2).
--
-- views: one row per view he saved, and the six devhq ships (02-reply §2.3).
-- The first in his list is the one the Chart opens on (ui-spec C7): Open work,
-- every ticket not done, by voyage. A database made before round 9 keeps the
-- views it was seeded with; only a new one is seeded in this order.
-- A view is the Chart with filters, a grouping, a sort, its columns and how
-- it is drawn; core/views.ts reads and checks every field, and says what
-- each value means.
--   name       Unique, ignoring ASCII case, as voyages' names are.
--   kind       'table' or 'board'.
--   filters    A JSON object: each key a filter as the view's address writes
--              it ("status", "not-status", ...), each value a list of values.
--   group_by   'voyage', 'status', 'project' or 'none'.
--   sort       'rank', 'activity' or 'created'.
--   columns    A JSON array of the table's columns, in order.
--   position   Where it sits in the list of views, 0 first.
--   created_at Epoch ms.
-- The values are checked by devhq, not by the table, so a later devhq can
-- add a grouping or a sort without rebuilding it.
--
-- tickets.rank: where he dragged a ticket, as a number between its
-- neighbours'. NULL for one never moved, which sorts by when it was made:
-- core/ticket-verbs.ts places a ticket among the others by `rank`, else
-- its id.
--
-- Additive only, so v1 can still open a migrated file: v1 never reads
-- either, and a ticket v1 creates after a rollback takes NULL.

CREATE TABLE views (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  kind       TEXT    NOT NULL,
  filters    TEXT    NOT NULL,
  group_by   TEXT    NOT NULL,
  sort       TEXT    NOT NULL,
  columns    TEXT    NOT NULL,
  position   INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

INSERT INTO views (name, kind, filters, group_by, sort, columns, position, created_at) VALUES
  ('Open work',       'board', '{"not-status":["done"]}',                                  'voyage',  'activity',  '["slug","title","status","agent","where","pr","activity"]', 0, CAST(strftime('%s', 'now') AS INTEGER) * 1000),
  ('All work',        'table', '{}',                                                       'none',    'activity',  '["slug","title","status","agent","where","pr","activity"]', 1, CAST(strftime('%s', 'now') AS INTEGER) * 1000),
  ('Ready to start',  'table', '{"status":["refined"],"agent":["none"],"waits":["no"]}',   'voyage',  'rank',      '["slug","title","status","agent","where","pr","activity"]', 2, CAST(strftime('%s', 'now') AS INTEGER) * 1000),
  ('In review',       'table', '{"status":["in_review"]}',                                 'voyage',  'activity',  '["slug","title","status","agent","where","pr","activity"]', 3, CAST(strftime('%s', 'now') AS INTEGER) * 1000),
  ('Blocked',         'table', '{"status":["blocked"]}',                                   'voyage',  'activity',  '["slug","title","status","agent","where","pr","activity"]', 4, CAST(strftime('%s', 'now') AS INTEGER) * 1000),
  ('Filed by agents', 'table', '{"not-status":["done"],"filed":["agent"]}',                'none',    'created',   '["slug","title","status","agent","where","pr","activity"]', 5, CAST(strftime('%s', 'now') AS INTEGER) * 1000);

ALTER TABLE tickets ADD COLUMN rank REAL;
