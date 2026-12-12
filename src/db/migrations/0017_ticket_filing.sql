-- Tickets filed by agents (devhq v2).
--
-- An agent that finds something worth doing that isn't its ticket files it
-- (the ticket_file tool, or `devhq ticket file`) instead of doing it. It
-- lands in his inbox, and Tidy says how many agents filed (ui-spec W16).
--
--   filed_by      Who filed it: 'you', or 'agent:<run id>' for the run that
--                 filed it ('agent' when no run is known). Every existing
--                 ticket, and every ticket v1 creates after a rollback, is
--                 his: the default.
--   filed_reason  Why the agent filed it, in its words. NULL for his.
--
-- Additive only, so v1 can still open a migrated file: v1's INSERT names
-- its columns, and these take their defaults.

ALTER TABLE tickets ADD COLUMN filed_by TEXT NOT NULL DEFAULT 'you';
ALTER TABLE tickets ADD COLUMN filed_reason TEXT;
