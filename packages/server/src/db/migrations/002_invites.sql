-- Invites gate every account: signup (new user) or recover (add a passkey to an existing user).
-- Only the SHA-256 of the token is stored. Times are Unix epoch milliseconds.
CREATE TABLE invite (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  purpose TEXT NOT NULL CHECK (purpose IN ('signup', 'recover')),
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  email TEXT,
  user_id TEXT REFERENCES "user" (id) ON DELETE CASCADE,
  created_by TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  used_by TEXT REFERENCES "user" (id) ON DELETE SET NULL,
  revoked_at INTEGER,
  CHECK (purpose = 'signup' OR user_id IS NOT NULL)
) STRICT;
CREATE INDEX invite_live ON invite (purpose, role) WHERE used_at IS NULL AND revoked_at IS NULL;
