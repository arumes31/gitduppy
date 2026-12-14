-- 0004 rekey_zero_uuid_tags
--
-- Before Tag.BeforeCreate existed, FirstOrCreate in the sync worker could insert
-- a tag with the zero UUID. Saving such a tag through an association later runs
-- BeforeCreate, which swaps in a fresh UUID; the tag insert is then skipped on
-- the name conflict while the join row points at the new ID, so every topic
-- sync touching that tag failed with fk_repository_tags_tag. Give the row a
-- real ID, moving any join rows along with it. Idempotent: no-op once fixed.

-- +goose Up
-- +goose StatementBegin
DO $$
DECLARE
	zero uuid := '00000000-0000-0000-0000-000000000000';
	nid  uuid := gen_random_uuid();
BEGIN
	IF EXISTS (SELECT 1 FROM tags WHERE id = zero) THEN
		CREATE TEMP TABLE zero_tag_links ON COMMIT DROP AS
			SELECT repository_id, created_at FROM repository_tags WHERE tag_id = zero;
		DELETE FROM repository_tags WHERE tag_id = zero;
		UPDATE tags SET id = nid WHERE id = zero;
		INSERT INTO repository_tags (id, repository_id, tag_id, created_at)
			SELECT gen_random_uuid(), repository_id, nid, created_at FROM zero_tag_links;
	END IF;
END $$;
-- +goose StatementEnd

-- +goose Down
SELECT 1;
