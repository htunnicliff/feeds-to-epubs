-- Encrypted plugin secrets (AES-256-GCM). The AAD binds each record to its
-- owner, instance and name; key_id names the master key that encrypted it.
CREATE TABLE plugin_secret (
  owner_id TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  instance_id TEXT NOT NULL,
  name TEXT NOT NULL,
  key_id TEXT NOT NULL,
  iv BLOB NOT NULL,
  tag BLOB NOT NULL,
  ciphertext BLOB NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (owner_id, instance_id, name)
) STRICT;

-- Small key/value store, scoped to one plugin instance.
CREATE TABLE plugin_kv (
  scope TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope, key)
) STRICT;
