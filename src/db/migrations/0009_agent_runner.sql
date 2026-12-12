-- M3: record which agent runner (claude | codex) drives each TAR. Existing
-- rows were all Claude Code sessions, so the default backfills them correctly.

ALTER TABLE agents ADD COLUMN runner TEXT NOT NULL DEFAULT 'claude';
