-- Older parts and writers use empty defaults. No materialization or backfill.
ALTER TABLE events
  ADD COLUMN IF NOT EXISTS client_browser LowCardinality(String),
  ADD COLUMN IF NOT EXISTS client_browser_version String,
  ADD COLUMN IF NOT EXISTS client_os LowCardinality(String),
  ADD COLUMN IF NOT EXISTS client_os_version String,
  ADD COLUMN IF NOT EXISTS client_device LowCardinality(String),
  ADD COLUMN IF NOT EXISTS geo_country LowCardinality(String),
  ADD COLUMN IF NOT EXISTS geo_region LowCardinality(String),
  ADD COLUMN IF NOT EXISTS geo_city String;
