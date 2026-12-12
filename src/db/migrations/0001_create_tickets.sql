-- Tickets table — local persistent ticketing for devhq.
--
-- slug is nullable initially because we generate it from the autoincrement id
-- inside the same transaction as the INSERT. UNIQUE on a nullable column in
-- SQLite allows multiple NULLs but rejects duplicate non-NULLs, which is the
-- behavior we want.

CREATE TABLE tickets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT UNIQUE,
  project TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'inbox',
  epic_id INTEGER,
  external_ref TEXT,
  blocked_reason TEXT,
  archived_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX idx_tickets_project ON tickets(project);
CREATE INDEX idx_tickets_status ON tickets(status);
