-- PostgreSQL / Supabase schema for manual session pool provisioning.
-- Matches the existing `workey` / `worse` `session_versions` table.
--
-- On Supabase, keep Row Level Security enabled (or grant SELECT only to the
-- dedicated reader role) so session cookies are never publicly readable.
--
-- Example manual insert:
--   INSERT INTO session_versions (session_id, payload)
--   VALUES (
--     'acct-1',
--     '{"id":"acct-1","li_at":"<li_at>","jsessionid":"<jsessionid>"}'::jsonb
--   );

CREATE TABLE IF NOT EXISTS session_versions (
  version_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  session_id TEXT NOT NULL,
  payload JSONB,
  valid BOOLEAN NOT NULL DEFAULT TRUE,
  imported_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  invalidated_at TIMESTAMPTZ,
  CONSTRAINT session_versions_valid_payload CHECK (NOT valid OR payload IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS session_versions_one_valid
  ON session_versions(session_id) WHERE valid;

CREATE INDEX IF NOT EXISTS session_versions_order
  ON session_versions(session_id, version_id DESC);

CREATE INDEX IF NOT EXISTS session_versions_list_order
  ON session_versions(valid, imported_at DESC, version_id DESC);

CREATE INDEX IF NOT EXISTS idx_session_versions_valid_version
  ON session_versions (valid, version_id ASC);

ALTER TABLE session_versions ENABLE ROW LEVEL SECURITY;
