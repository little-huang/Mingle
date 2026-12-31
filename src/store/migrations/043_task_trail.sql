-- What a task's line did and what the owner added from the console (docs/spec.md 4.13 "任务详情"):
-- the latest structured steps ({at, tool, detail}, at most 30) and the owner's own words, as JSON,
-- so a finished task, or one after a restart, still shows how it went.
ALTER TABLE tasks ADD COLUMN actions TEXT;
ALTER TABLE tasks ADD COLUMN owner_tells TEXT;
