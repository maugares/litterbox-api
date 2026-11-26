-- Raw Tuya report-log events. Source of truth: visits and cleanings are
-- derived from these, so they can be re-derived after tuning thresholds.
CREATE TABLE events (
  code       TEXT    NOT NULL,
  event_time INTEGER NOT NULL, -- ms since epoch (Tuya "eventTime")
  value      TEXT    NOT NULL, -- as reported, e.g. "3960", "true"
  PRIMARY KEY (code, event_time)
) STRICT, WITHOUT ROWID;

CREATE INDEX events_by_time ON events (event_time);

-- One row per litter box visit. Visits separated by only a few seconds are
-- merged into one row (parts > 1); duration_s sums the time spent inside and
-- excludes the gaps between parts.
CREATE TABLE visits (
  started_at INTEGER PRIMARY KEY, -- ms, cat entered (first part)
  ended_at   INTEGER NOT NULL,    -- ms, cat left (last part)
  weight_g   INTEGER NOT NULL,
  duration_s INTEGER NOT NULL,
  parts      INTEGER NOT NULL DEFAULT 1,
  flag       TEXT                 -- NULL = valid; else 'low_weight', 'cleaning' or both, comma-separated
) STRICT;

-- Cleaning cycles: Clean=true .. Clean=false. ended_at is NULL while running.
CREATE TABLE cleanings (
  started_at INTEGER PRIMARY KEY,
  ended_at   INTEGER
) STRICT;

-- Small key/value store: ingest cursor, cached Tuya token.
CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;
