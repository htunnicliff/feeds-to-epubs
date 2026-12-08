-- "Next edition" links. A book can end with a link that, opened (say in the
-- Kindle's browser), builds and sends the edition's next book. The link is a
-- signed token (see core/nextlink.ts), so nothing about it is stored except
-- link_epoch: replacing an edition's link bumps it, which kills older links.
-- link_wanted_at is set when the link was opened but nothing new was waiting:
-- the scheduler then sends the next book as soon as something arrives.
ALTER TABLE edition ADD COLUMN link_epoch INTEGER NOT NULL DEFAULT 0;
ALTER TABLE edition ADD COLUMN link_wanted_at INTEGER;
