-- Items keep their full HTML and embedded images only for a while. After
-- that their payload is cut down to a stub (title, link, dates), which still
-- dedupes the item, and compacted_at is set. Compacted items are never sent.
ALTER TABLE item ADD COLUMN compacted_at INTEGER;
