-- Persisted deduplication keys for built-in wrap-up watchdog nudges so restarts never re-nudge.

CREATE TABLE IF NOT EXISTS ding_watchdog_nudges (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  nudge_key TEXT NOT NULL,
  nudged_at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, nudge_key)
) STRICT;
