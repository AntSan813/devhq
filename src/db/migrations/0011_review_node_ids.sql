-- GitHub review ids as text (devhq v2).
--
-- `gh pr view --json reviews` gives each review's GraphQL node id, a string
-- such as "PRR_kwDODKw3uc8AAAABaH3wYw" (checked against cli/cli#15152 with
-- gh 2.86). 0008 typed gh_review_id INTEGER, so the code compared it as a
-- number: `pr ack --review <id>` ran Number() on the id and never matched,
-- and a review with no id was stored as 0, so every id-less review on a PR
-- collapsed into one row. SQLite kept the strings as TEXT, so the stored
-- values are the real ids.
--
-- gh_node_id is the id as text, unique per PR, and what devhq matches and
-- dedupes on from now on. Additive only: gh_review_id stays and v2 keeps
-- writing the node id there too, so v1 still reads and dedupes a migrated
-- file.

ALTER TABLE pr_reviews ADD COLUMN gh_node_id TEXT;

-- A 0 was v1's stand-in for a missing id, not an id, so that row gets none.
UPDATE pr_reviews SET gh_node_id = CAST(gh_review_id AS TEXT) WHERE gh_review_id <> 0;

CREATE UNIQUE INDEX idx_prreviews_node ON pr_reviews(pull_request_id, gh_node_id);

-- v1 running on this file after a rollback inserts reviews without a node
-- id. Give them one, or a later v2 sync would insert the same review again
-- and break 0008's UNIQUE(pull_request_id, gh_review_id).
CREATE TRIGGER pr_reviews_node_id_for_legacy_writers
AFTER INSERT ON pr_reviews
WHEN NEW.gh_node_id IS NULL AND NEW.gh_review_id <> 0
BEGIN
  UPDATE pr_reviews SET gh_node_id = CAST(NEW.gh_review_id AS TEXT) WHERE id = NEW.id;
END;
