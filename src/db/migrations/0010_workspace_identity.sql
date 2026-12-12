-- Workspace identity (devhq v2).
--
-- A workspace used to be known only by its folder (`dir`, the primary key).
-- v2 lets one workspace hold several repos, live on another machine, and
-- change layout without moving, so it gets an identity of its own:
--
--   uid         Random and unique. What other tables point at.
--   machine     The machine it lives on. NULL = the home machine.
--   layout      'worktree': the folder is the repo's worktree (every v1
--               workspace). 'folder': the folder holds one worktree per repo.
--   removed_at  Epoch ms when it was removed. NULL while it exists.
--
-- workspace_repos has one row per repo checked out in a workspace:
--
--   project       The repo's project.
--   repo_path     The project's main checkout (projects.repo), which the
--                 worktree's git metadata lives in. Follows projects.repo.
--   branch        The worktree's branch.
--   base_branch   NULL = the project's base_branch from its devhq.yaml, which
--                 lives in the repo, not here. Set only to override it.
--   worktree_dir  The worktree's folder.
--
-- Additive only, so v1 can still open a migrated file. v1 does not know about
-- identity: after a rollback, a workspace it inserts would have no uid and no
-- repo row, a workspace it re-registers in place with another branch or
-- project would leave its repo row behind, and a project it moves would
-- leave repo_path behind. The triggers at the end cover all three, whoever
-- writes.

ALTER TABLE workspaces ADD COLUMN uid TEXT;
ALTER TABLE workspaces ADD COLUMN machine TEXT;
ALTER TABLE workspaces ADD COLUMN layout TEXT NOT NULL DEFAULT 'worktree'
  CHECK (layout IN ('worktree', 'folder'));
ALTER TABLE workspaces ADD COLUMN removed_at INTEGER;

UPDATE workspaces SET uid = lower(hex(randomblob(8))) WHERE uid IS NULL;

-- Also the parent key that workspace_repos' foreign key needs.
CREATE UNIQUE INDEX idx_workspaces_uid ON workspaces(uid);

CREATE TABLE workspace_repos (
  workspace_uid TEXT NOT NULL REFERENCES workspaces(uid) ON DELETE CASCADE,
  project       TEXT NOT NULL REFERENCES projects(name) ON DELETE CASCADE,
  repo_path     TEXT NOT NULL,
  branch        TEXT NOT NULL,
  base_branch   TEXT,
  worktree_dir  TEXT NOT NULL,
  UNIQUE (workspace_uid, worktree_dir)
);

CREATE INDEX idx_workspace_repos_project ON workspace_repos(project);
CREATE INDEX idx_workspace_repos_worktree_dir ON workspace_repos(worktree_dir);

-- Every existing workspace is a lone worktree: one repo row, at its own folder.
-- A workspace whose project row is missing gets none, and `devhq db rehearse`
-- reports it rather than the migration failing.
INSERT INTO workspace_repos (workspace_uid, project, repo_path, branch, base_branch, worktree_dir)
SELECT w.uid, w.project, p.repo, w.branch, NULL, w.dir
  FROM workspaces w
  JOIN projects p ON p.name = w.project;

CREATE TRIGGER workspaces_identity_for_legacy_writers
AFTER INSERT ON workspaces
WHEN NEW.uid IS NULL
BEGIN
  UPDATE workspaces SET uid = lower(hex(randomblob(8))) WHERE dir = NEW.dir;
  INSERT INTO workspace_repos (workspace_uid, project, repo_path, branch, base_branch, worktree_dir)
  SELECT w.uid, w.project, p.repo, w.branch, NULL, w.dir
    FROM workspaces w
    JOIN projects p ON p.name = w.project
   WHERE w.dir = NEW.dir;
END;

CREATE TRIGGER workspace_repos_follow_project_repo
AFTER UPDATE OF repo ON projects
WHEN NEW.repo IS NOT OLD.repo
BEGIN
  UPDATE workspace_repos SET repo_path = NEW.repo WHERE project = NEW.name;
END;

-- A lone worktree's repo row is the workspace itself.
CREATE TRIGGER workspace_repos_follow_worktree
AFTER UPDATE OF branch, project ON workspaces
WHEN NEW.layout = 'worktree'
BEGIN
  UPDATE workspace_repos
     SET branch = NEW.branch,
         project = NEW.project,
         repo_path = COALESCE((SELECT repo FROM projects WHERE name = NEW.project), repo_path)
   WHERE workspace_uid = NEW.uid;
END;
