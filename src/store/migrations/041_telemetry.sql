-- The anonymous daily usage ping (docs/spec.md 9.6). Single row: the local random secret the
-- monthly anonymous id is hashed from, the owner's on/off choice, and the last UTC day a ping
-- went through. Nothing here identifies the machine or the person.

CREATE TABLE telemetry (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  secret     TEXT NOT NULL,              -- 64 hex characters from crypto.randomBytes(32)
  enabled    INTEGER NOT NULL DEFAULT 1,
  last_day   TEXT,                       -- YYYY-MM-DD (UTC) of the last accepted ping
  updated_at INTEGER NOT NULL
) STRICT;
