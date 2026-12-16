-- Mingle Ding configurable listening rules, outbound safety policies, draft approval queue, and reply watches.

CREATE TABLE IF NOT EXISTS agent_ding_config (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  config_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS chat_outbound_policy (
  chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK (mode IN ('auto', 'draft', 'nosend', 'exclude')),
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS blocked_send_contacts (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  platform_id TEXT,
  name TEXT NOT NULL,
  aliases_json TEXT NOT NULL DEFAULT '[]',
  reason TEXT,
  created_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_blocked_send_agent ON blocked_send_contacts(agent_id);

CREATE TABLE IF NOT EXISTS outbound_drafts (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  reply_to TEXT,
  body TEXT NOT NULL,
  files_json TEXT NOT NULL DEFAULT '[]',
  line_task_id TEXT,
  in_thread_json TEXT,
  in_chat INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'discarded')),
  sent_message_id TEXT,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
) STRICT;

CREATE INDEX IF NOT EXISTS idx_outbound_drafts_agent_status ON outbound_drafts(agent_id, status, created_at);

CREATE TABLE IF NOT EXISTS reply_watches (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  target_platform_id TEXT,
  target_name TEXT,
  sent_message_id TEXT,
  summary TEXT NOT NULL,
  urgency TEXT NOT NULL CHECK (urgency IN ('off', 'urgent', 'normal', 'low')),
  ack_completes INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('watching', 'replied', 'chased_max', 'completed', 'cancelled')),
  chase_count INTEGER NOT NULL DEFAULT 0,
  max_chases INTEGER NOT NULL DEFAULT 2,
  last_activity_at INTEGER NOT NULL,
  next_check_at INTEGER NOT NULL,
  backoff_index INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_reply_watches_agent_status ON reply_watches(agent_id, status, next_check_at);
