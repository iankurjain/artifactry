-- ---------------------------------------------------------------------------
-- 0014 — Links (URL artifacts)
-- ---------------------------------------------------------------------------
--
-- A link is an ordinary artifact (extension 'url') so it inherits identity,
-- versions, RBAC, sharing, tags, collections, search and audit. Its first
-- version stores an internet-shortcut file, so Download gives a file that
-- opens the link. This table holds what only a link has: the address, the
-- user's notes, what was fetched from the page and the link's health.
--
--   fetch_status   PENDING | OK | FAILED | SKIPPED (not a web link)
--   health_status  UNKNOWN | HEALTHY | REDIRECTED | BROKEN
--   title_source / description_source
--                  FETCHED  the artifact's value came from the page and is
--                           replaced when the page is fetched again
--                  USER     a person (or AI) set it; a fetch never touches it
CREATE TABLE IF NOT EXISTS url_artifacts (
  artifact_id          TEXT PRIMARY KEY,
  workspace_id         TEXT NOT NULL,
  url                  TEXT NOT NULL,
  normalized_url       TEXT NOT NULL,
  scheme               TEXT NOT NULL,
  host                 TEXT,
  notes                TEXT,

  title_source         TEXT NOT NULL DEFAULT 'FETCHED',
  description_source   TEXT NOT NULL DEFAULT 'FETCHED',
  fetched_title        TEXT,
  fetched_description  TEXT,
  site_name            TEXT,
  favicon_key          TEXT,
  favicon_type         TEXT,
  og_image_key         TEXT,
  og_image_type        TEXT,
  fetch_status         TEXT NOT NULL DEFAULT 'PENDING',
  fetch_detail         TEXT,
  fetch_attempted_at   TEXT,
  fetched_at           TEXT,

  health_status        TEXT NOT NULL DEFAULT 'UNKNOWN',
  health_http_status   INTEGER,
  health_final_url     TEXT,
  health_detail        TEXT,
  health_checked_at    TEXT,

  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL,
  deleted_at           TEXT,
  FOREIGN KEY (artifact_id) REFERENCES artifacts(id) ON DELETE CASCADE
);

-- The same address (normalized) once per workspace. Deleted links free it.
CREATE UNIQUE INDEX IF NOT EXISTS uq_url_artifacts_workspace_url
  ON url_artifacts(workspace_id, normalized_url) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_url_artifacts_health ON url_artifacts(workspace_id, health_status);
CREATE INDEX IF NOT EXISTS idx_url_artifacts_checked ON url_artifacts(health_checked_at);

-- A link can sit in any number of collections (migration 0012 limited every
-- artifact to one). The rule for other artifact types is kept in code
-- (lib/collections.ts), so this only lifts the database-wide limit.
DROP INDEX IF EXISTS uq_collection_artifacts_artifact;
