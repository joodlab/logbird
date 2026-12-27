-- The record and commit evidence a producer states for one change (docs/concepts.md). Empty arrays when the event states
-- none, and on older rows and writers. Otherwise each array has one entry per indexed change, '' (or 'unstated') where
-- that change states nothing. No mutation or backfill.
ALTER TABLE events
  ADD COLUMN IF NOT EXISTS changes_record_type Array(LowCardinality(String)) AFTER changes_after_kind,
  ADD COLUMN IF NOT EXISTS changes_record_id Array(String) AFTER changes_record_type,
  ADD COLUMN IF NOT EXISTS changes_record_version Array(String) AFTER changes_record_id,
  ADD COLUMN IF NOT EXISTS changes_commit_state Array(Enum8('unstated' = 0, 'committed' = 1, 'rolled_back' = 2, 'unknown' = 3)) AFTER changes_record_version,
  ADD COLUMN IF NOT EXISTS changes_commit_id Array(String) AFTER changes_commit_state;
