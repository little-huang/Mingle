-- What a task's line is waiting for (docs/spec.md 4.13 "等回复与已暂停"): set with `task wait`
-- when it asked someone something and must have their answer to go on; cleared when the line is
-- handed its next input or the task is done or closed. A line resting with none set has paused.
ALTER TABLE tasks ADD COLUMN waiting_for TEXT;
