-- Extractor capture runs: queue work from the CRM, let the installed extension
-- claim and execute it, and stream progress back to the panel.
--
-- Why a server-side queue: the capture itself has to happen in a real Chrome
-- tab (Google Maps / Justdial block server-side scraping), but the operator
-- should never have to leave the CRM to type searches into the side panel.
--
-- Also applied idempotently on every boot by
-- backend/src/bootstrap/ensureExtractorSchema.js.

CREATE TABLE IF NOT EXISTS extractor_capture_runs (
  id                TEXT PRIMARY KEY,
  workspace_id      TEXT NOT NULL DEFAULT 'default',
  requested_by      TEXT,
  requested_by_name TEXT,
  status            TEXT NOT NULL DEFAULT 'queued',
  raw               TEXT NOT NULL DEFAULT '',
  site              TEXT NOT NULL DEFAULT 'google_maps',
  region            TEXT NOT NULL DEFAULT '',
  settings          JSONB NOT NULL DEFAULT '{}'::jsonb,
  device_id         TEXT,
  claimed_at        TIMESTAMPTZ,
  heartbeat_at      TIMESTAMPTZ,
  cancel_requested  BOOLEAN NOT NULL DEFAULT FALSE,
  total_jobs        INTEGER NOT NULL DEFAULT 0,
  done_jobs         INTEGER NOT NULL DEFAULT 0,
  rows_captured     INTEGER NOT NULL DEFAULT 0,
  phones_captured   INTEGER NOT NULL DEFAULT 0,
  message           TEXT,
  error             TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at        TIMESTAMPTZ,
  finished_at       TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS extractor_capture_run_jobs (
  run_id       TEXT NOT NULL REFERENCES extractor_capture_runs(id) ON DELETE CASCADE,
  position     INTEGER NOT NULL,
  site         TEXT NOT NULL DEFAULT 'google_maps',
  label        TEXT NOT NULL DEFAULT '',
  url          TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT 'pending',
  rows         INTEGER NOT NULL DEFAULT 0,
  phones       INTEGER NOT NULL DEFAULT 0,
  duplicates   INTEGER NOT NULL DEFAULT 0,
  batch_ids    TEXT[] NOT NULL DEFAULT '{}',
  error        TEXT,
  started_at   TIMESTAMPTZ,
  finished_at  TIMESTAMPTZ,
  PRIMARY KEY (run_id, position)
);

-- One row per installed extension copy. The panel uses last_seen_at to show
-- whether capture can start right now or Chrome must be opened first.
CREATE TABLE IF NOT EXISTS extractor_extension_devices (
  device_id     TEXT PRIMARY KEY,
  user_id       TEXT,
  user_agent    TEXT,
  last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Cached geocodes / Overpass responses for the free OSM discovery tab, so a
-- repeat search does not hammer the public endpoints.
CREATE TABLE IF NOT EXISTS extractor_discover_cache (
  cache_key   TEXT PRIMARY KEY,
  payload     JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS extractor_capture_runs_status_idx
  ON extractor_capture_runs (status, created_at);
CREATE INDEX IF NOT EXISTS extractor_capture_runs_heartbeat_idx
  ON extractor_capture_runs (heartbeat_at);
CREATE INDEX IF NOT EXISTS extractor_capture_runs_created_idx
  ON extractor_capture_runs (created_at DESC);
