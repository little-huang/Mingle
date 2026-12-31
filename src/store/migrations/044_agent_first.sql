-- How many lines one agent may run at the same time (docs/spec.md 4.13); more wait their turn.
ALTER TABLE agents ADD COLUMN max_lines INTEGER NOT NULL DEFAULT 32;
-- The agent's note on one chat (docs/spec.md 5.1 "chat note"): house rules of a group, what stays
-- private in a direct chat. At most 2 KB; shown with the first message from that chat in a session.
ALTER TABLE chats ADD COLUMN note TEXT;
