-- The images transform (embed remote pictures) arrived after the first
-- editions were made. Turn it on for existing editions, as new ones get it
-- by default; it's a checkbox on the edition page if unwanted.
UPDATE edition
SET transforms = json_insert(transforms, '$[#]', 'images')
WHERE NOT EXISTS (SELECT 1 FROM json_each(edition.transforms) WHERE value = 'images');
