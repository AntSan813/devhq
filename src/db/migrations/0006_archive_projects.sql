-- Project archiving: soft-delete via archived_at instead of DELETE FROM projects.
--
-- Why: 'devhq workspace cleanup' used to silently DELETE the project row
-- when its last workspace was cleaned up (registry.ts deregisterWorkspace).
-- That orphaned every ticket scoped to that project and forced users to
-- re-register projects they had explicitly added. Worse, 'devhq projects rm'
-- was a hard delete with no recovery path.
--
-- Fix: projects gain an archived_at INTEGER column. Removal is now archive
-- (UPDATE), and loadRegistry filters archived rows by default. Workspaces +
-- tickets survive archiving (no cascade fires) so unarchive restores them.

ALTER TABLE projects ADD COLUMN archived_at INTEGER;

CREATE INDEX idx_projects_archived_at ON projects(archived_at);
