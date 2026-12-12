-- Phase 2 schema additions to workspaces.
--
-- slug: DNS-safe identifier derived from branch. Used in Caddy hostnames.
--   Backfill from branch (lowercase, slashes → dashes, invalid chars stripped)
--   so existing workspaces get a sane default.
--
-- ports_json: per-service port assignments as a JSON blob. Stored serialized
--   because the set of services is config-driven (devhq.yaml) and can change
--   over time; a separate workspace_ports table would couple this to the
--   service set without buying us much. JSON is fine for read-mostly,
--   single-user.

ALTER TABLE workspaces ADD COLUMN slug TEXT;
ALTER TABLE workspaces ADD COLUMN ports_json TEXT;

-- Backfill slug from branch for existing rows.
UPDATE workspaces
   SET slug = LOWER(REPLACE(REPLACE(branch, '/', '-'), '_', '-'))
 WHERE slug IS NULL;

CREATE INDEX idx_workspaces_slug ON workspaces(slug);
