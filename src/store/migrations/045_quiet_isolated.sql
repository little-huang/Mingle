-- Quiet hours of an agent (docs/spec.md 4.6 "免打扰时段"): "HH:MM-HH:MM" in local time, or NULL.
-- Non-urgent reminders and plain heard stretches wait until the window ends.
ALTER TABLE agents ADD COLUMN quiet_hours TEXT;
-- A check fires only when its changed output matches this regular expression (`--match`).
ALTER TABLE reminders ADD COLUMN check_match TEXT;
-- Fires in a one-off session of its own, never in the main conversation (`--isolated`).
ALTER TABLE reminders ADD COLUMN isolated INTEGER NOT NULL DEFAULT 0;
-- Fires on time even during quiet hours (`--urgent`).
ALTER TABLE reminders ADD COLUMN urgent INTEGER NOT NULL DEFAULT 0;
