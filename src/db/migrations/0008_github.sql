-- M2: persist GitHub pull requests and their reviews so the dashboard can show
-- a workspace's PR at a glance and surface new reviews that need attention.
--
-- PRs are discovered via the `gh` CLI (core/pr.ts) and linked to a ticket by
-- matching the PR head branch to a workspace's branch and following
-- workspaces.ticket_id. The link is best-effort and nullable.

CREATE TABLE pull_requests (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  project        TEXT NOT NULL REFERENCES projects(name) ON DELETE CASCADE,
  number         INTEGER NOT NULL,
  head_branch    TEXT NOT NULL,
  title          TEXT NOT NULL,
  state          TEXT NOT NULL,            -- OPEN | MERGED | CLOSED
  is_draft       INTEGER NOT NULL DEFAULT 0,
  url            TEXT NOT NULL,
  ticket_id      INTEGER REFERENCES tickets(id) ON DELETE SET NULL,
  last_synced_at INTEGER NOT NULL,
  UNIQUE(project, number)
);

CREATE INDEX idx_pr_ticket ON pull_requests(ticket_id);
CREATE INDEX idx_pr_head ON pull_requests(head_branch);

CREATE TABLE pr_reviews (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  pull_request_id INTEGER NOT NULL REFERENCES pull_requests(id) ON DELETE CASCADE,
  gh_review_id    INTEGER NOT NULL,        -- GitHub's review id, for dedupe
  author          TEXT NOT NULL,
  state           TEXT NOT NULL,           -- APPROVED | CHANGES_REQUESTED | COMMENTED | DISMISSED
  body            TEXT NOT NULL DEFAULT '',
  submitted_at    INTEGER NOT NULL,
  acknowledged_at INTEGER,                 -- set when the review is dispatched to the TAR
  UNIQUE(pull_request_id, gh_review_id)
);

CREATE INDEX idx_prreviews_pr ON pr_reviews(pull_request_id);
