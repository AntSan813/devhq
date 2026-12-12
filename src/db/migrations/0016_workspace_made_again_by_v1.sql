-- A removed workspace that v1 makes again (devhq v2).
--
-- v2 keeps a removed workspace's row, with removed_at set (a tombstone), so
-- its runs and history still resolve. v1 doesn't know removed_at. After a
-- rollback, v1 making a workspace again in a removed one's folder
-- re-registers that row: its INSERT … ON CONFLICT(dir) DO UPDATE sets the
-- project, branch, index, created_at, ticket, slug and ports, and leaves
-- removed_at set, so back on v2 the workspace v1 made would be invisible:
-- no lookup or port allocation would see it.
--
-- A re-registration is a removed row's created_at changing while removed_at
-- stays: v1 stamps every registration with the time it ran. v2 never does
-- that to a removed row (its own registration clears removed_at, and a
-- failed create's undo puts created_at back as it was), so its writes
-- don't set this off. The workspace exists again, as v1 makes them: a lone
-- worktree on this machine, with one repo row at its folder, so a removed
-- folder workspace's repo rows give way.
--
-- Additive only, like every migration, so v1 can still open the file; the
-- trigger fires whoever writes.

CREATE TRIGGER workspaces_made_again_by_legacy_writers
AFTER UPDATE OF created_at ON workspaces
WHEN OLD.removed_at IS NOT NULL
 AND NEW.removed_at IS NOT NULL
 AND NEW.created_at IS NOT OLD.created_at
BEGIN
  UPDATE workspaces SET removed_at = NULL, layout = 'worktree', machine = NULL WHERE dir = NEW.dir;
  DELETE FROM workspace_repos WHERE workspace_uid = NEW.uid;
  INSERT INTO workspace_repos (workspace_uid, project, repo_path, branch, base_branch, worktree_dir)
  SELECT w.uid, w.project, p.repo, w.branch, NULL, w.dir
    FROM workspaces w
    JOIN projects p ON p.name = w.project
   WHERE w.dir = NEW.dir;
END;
