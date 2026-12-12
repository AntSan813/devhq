-- The connection ledger (devhq v2, S5): historical /steer, /walkthrough and
-- /check records.
--
-- briefs: one row per brief he gave with /steer.
--   harness     The session's harness (claude, codex, pi, agy); NULL when
--               devhq couldn't tell which session ran the command.
--   session_id  The harness's own id for that session; NULL likewise.
--   folder      The session's folder, or where the command ran when no
--               session is known. Imported briefs whose folder was never
--               confirmed keep the encoded slug
--               (`-home-me-work`), which no path matches.
--   ticket_id   The ticket the session serves, when one does.
--   voyage_id   Its voyage: the ticket's, else the one that lists the
--               folder. NULL in none.
--   at          Epoch ms.
--   done        What done looks like, in his words, exactly.
--   check_how   How he'd check it, in his words; NULL when he gave none.
--
-- walkthroughs: one row each time he was walked through work with
-- /walkthrough, on the same keys (its voyage is its ticket's or its
-- folder's, worked out when read).
--
-- checks: one row per voyage in a /check.
--   voyage_id   The voyage checked. NULL for an imported check of a voyage devhq
--               has no voyage by that name for.
--   voyage_name The voyage's name when he checked it, kept so a rename or a
--               voyage devhq doesn't have doesn't lose what he checked.
--   verdict     right, partly or missed.
--   said        What he said, exactly; NULL for a voyage he skipped.
--
-- His words are never rebuilt from anything, so a ticket or voyage removed
-- leaves them in place, on no ticket or voyage: ON DELETE SET NULL. There
-- is no status column: "steered" and "the last check" are worked out when
-- read (core/connection.ts).
--
-- Additive only, so v1 can still open a migrated file: it never reads these
-- tables, and its ticket rm leaves a ticket's briefs on no ticket.

CREATE TABLE briefs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  harness    TEXT,
  session_id TEXT,
  folder     TEXT    NOT NULL,
  ticket_id  INTEGER REFERENCES tickets(id) ON DELETE SET NULL,
  voyage_id  INTEGER REFERENCES voyages(id) ON DELETE SET NULL,
  at         INTEGER NOT NULL,
  done       TEXT    NOT NULL,
  check_how  TEXT
);

CREATE INDEX idx_briefs_ticket ON briefs(ticket_id);
CREATE INDEX idx_briefs_voyage ON briefs(voyage_id);
CREATE INDEX idx_briefs_session ON briefs(session_id);

CREATE TABLE walkthroughs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  harness    TEXT,
  session_id TEXT,
  folder     TEXT    NOT NULL,
  ticket_id  INTEGER REFERENCES tickets(id) ON DELETE SET NULL,
  at         INTEGER NOT NULL
);

CREATE INDEX idx_walkthroughs_ticket ON walkthroughs(ticket_id);

CREATE TABLE checks (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          INTEGER NOT NULL,
  voyage_id   INTEGER REFERENCES voyages(id) ON DELETE SET NULL,
  voyage_name TEXT    NOT NULL,
  verdict     TEXT    NOT NULL,
  said        TEXT
);

CREATE INDEX idx_checks_voyage ON checks(voyage_id);
