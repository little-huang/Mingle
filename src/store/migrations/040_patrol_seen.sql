-- Persisted deduplication set for read-only DingTalk AI Minutes and Todo patrols.

CREATE TABLE IF NOT EXISTS ding_patrol_seen (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source IN ('minutes', 'todo')),
  item_id TEXT NOT NULL,
  seen_at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, source, item_id)
) STRICT;
