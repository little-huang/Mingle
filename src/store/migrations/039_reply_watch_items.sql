-- Multi-task-line items tracked inside a single reply watch (1 watch per person/chat -> N concurrent items).

ALTER TABLE reply_watches ADD COLUMN items_json TEXT NOT NULL DEFAULT '[]';
