-- Sources, editions, items and runs. Every row belongs to one user (#4);
-- the repository scopes every user-facing query by owner_id.

CREATE TABLE source_instance (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  plugin_id TEXT NOT NULL,
  plugin_version INTEGER NOT NULL,
  name TEXT NOT NULL,
  config TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(config)),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  cursor TEXT,
  poll_interval_minutes INTEGER NOT NULL DEFAULT 60 CHECK (poll_interval_minutes >= 5),
  next_poll_at INTEGER,
  last_polled_at INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX source_instance_owner ON source_instance (owner_id);

CREATE TABLE edition (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  -- JSON, see src/core/trigger.ts
  trigger TEXT NOT NULL CHECK (json_valid(trigger)),
  next_run_at INTEGER,
  -- JSON array of transform plugin ids, applied in order
  transforms TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(transforms)),
  delivery_plugin_id TEXT NOT NULL,
  delivery_config TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(delivery_config)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX edition_owner ON edition (owner_id);
CREATE INDEX edition_next_run ON edition (next_run_at) WHERE enabled = 1;

CREATE TABLE edition_source (
  edition_id TEXT NOT NULL REFERENCES edition (id) ON DELETE CASCADE,
  source_instance_id TEXT NOT NULL REFERENCES source_instance (id) ON DELETE CASCADE,
  PRIMARY KEY (edition_id, source_instance_id)
) STRICT;
CREATE INDEX edition_source_source ON edition_source (source_instance_id);

-- An edition may only use its owner's sources, whatever the caller does.
CREATE TRIGGER edition_source_same_owner
BEFORE INSERT ON edition_source
WHEN (SELECT owner_id FROM edition WHERE id = NEW.edition_id)
  IS NOT (SELECT owner_id FROM source_instance WHERE id = NEW.source_instance_id)
BEGIN
  SELECT RAISE(ABORT, 'edition and source belong to different users');
END;

CREATE TABLE item (
  id INTEGER PRIMARY KEY,
  source_instance_id TEXT NOT NULL REFERENCES source_instance (id) ON DELETE CASCADE,
  -- The plugin's stable id: the dedupe key within a source.
  item_id TEXT NOT NULL,
  title TEXT NOT NULL,
  published_at INTEGER NOT NULL,
  payload TEXT NOT NULL CHECK (json_valid(payload)),
  fetched_at INTEGER NOT NULL,
  UNIQUE (source_instance_id, item_id)
) STRICT;
CREATE INDEX item_published ON item (source_instance_id, published_at);

CREATE TABLE run (
  id TEXT PRIMARY KEY,
  edition_id TEXT NOT NULL REFERENCES edition (id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('running', 'success', 'failed', 'skipped')),
  trigger TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  item_count INTEGER NOT NULL DEFAULT 0,
  log TEXT NOT NULL DEFAULT '',
  error TEXT,
  epub_path TEXT
) STRICT;
CREATE INDEX run_edition ON run (edition_id, started_at DESC);
-- At most one running run per edition: the per-edition lock.
CREATE UNIQUE INDEX run_one_running ON run (edition_id) WHERE status = 'running';

-- Which items each edition has delivered. A source can feed several
-- editions, so "sent" is per edition rather than a column on the item.
CREATE TABLE edition_item (
  edition_id TEXT NOT NULL REFERENCES edition (id) ON DELETE CASCADE,
  item_id INTEGER NOT NULL REFERENCES item (id) ON DELETE CASCADE,
  run_id TEXT NOT NULL REFERENCES run (id) ON DELETE CASCADE,
  PRIMARY KEY (edition_id, item_id)
) STRICT;
CREATE INDEX edition_item_run ON edition_item (run_id);
