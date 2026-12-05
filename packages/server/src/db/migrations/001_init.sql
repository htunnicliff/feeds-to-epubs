-- App metadata (key/value). Later migrations add the feature tables.
-- All app tables are STRICT; times are Unix epoch milliseconds.
CREATE TABLE app_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
