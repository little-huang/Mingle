-- The other messages one send became: the text, then each file as a message of its own (Feishu).
-- A reply to any of them quotes the stored message; `messages.platform_id` keeps the text's.
CREATE TABLE message_platform_ids (
  message_id  TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  platform_id TEXT NOT NULL,
  PRIMARY KEY (message_id, platform_id)
) STRICT;
CREATE INDEX message_platform_ids_platform ON message_platform_ids(platform_id);
