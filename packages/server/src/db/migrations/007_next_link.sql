-- "Next edition" links. A book can end with a link that, opened (say in the
-- Kindle's browser), builds and sends the edition's next book. The link
-- carries a random per-edition token; rotating it kills the old links.
-- link_wanted_at is set when the link was opened but nothing new was waiting:
-- the scheduler then sends the next book as soon as something arrives.
ALTER TABLE edition ADD COLUMN link_token TEXT;
ALTER TABLE edition ADD COLUMN link_wanted_at INTEGER;
CREATE UNIQUE INDEX edition_link_token ON edition (link_token) WHERE link_token IS NOT NULL;
