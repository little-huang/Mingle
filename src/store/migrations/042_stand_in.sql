-- Handling mentions of the owner in a group (docs/spec.md 4.2 "替我处理"): the group's choice, and
-- the mentions waiting for the owner to answer them first.
ALTER TABLE chats ADD COLUMN stand_in INTEGER NOT NULL DEFAULT 0;
ALTER TABLE chats ADD COLUMN stand_in_wait_ms INTEGER NOT NULL DEFAULT 15000;
ALTER TABLE chats ADD COLUMN stand_in_mode TEXT NOT NULL DEFAULT 'ask' CHECK (stand_in_mode IN ('ask', 'answer'));

CREATE TABLE stand_ins (
  message_id  TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  agent_id    TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  group_id    TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  chat_id     TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE, -- the group, or the thread it was said in
  asker_id    TEXT NOT NULL,                                       -- platform id of who asked
  wait_ms     INTEGER NOT NULL,                                    -- the wait in force when it was asked
  due_at      INTEGER NOT NULL,
  missed      INTEGER NOT NULL DEFAULT 0,                          -- the owner spoke there since, not to this
  created_at  INTEGER NOT NULL
) STRICT;
CREATE INDEX stand_ins_due ON stand_ins(due_at);
CREATE INDEX stand_ins_group ON stand_ins(group_id);
