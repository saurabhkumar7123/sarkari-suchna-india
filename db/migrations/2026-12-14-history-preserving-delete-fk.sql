-- History-preserving delete.
-- A recruitment row and a detected update cannot disappear while a child still
-- names them. ON DELETE RESTRICT makes that refusal happen inside the same
-- transaction, so the parent delete rolls back instead of nulling the child.
--
-- recruitment_event_id stays ON DELETE SET NULL. Deleting one pending, unused
-- event still detaches unpublished drafts and review items from that event only.
-- Page versions have no foreign key and are not deleted by this migration.
--
-- Local apply: npm run db:local:migrate
-- Not applied to production by this change.
--
-- Rollback (restores the previous detach-on-parent-delete behavior):
--   ALTER TABLE `pages` DROP FOREIGN KEY `fk_pages_recruitment`;
--   ALTER TABLE `pages` ADD CONSTRAINT `fk_pages_recruitment`
--     FOREIGN KEY (`recruitment_id`) REFERENCES `recruitments` (`id`)
--     ON DELETE SET NULL ON UPDATE CASCADE;
--   ALTER TABLE `generator_drafts` DROP FOREIGN KEY `fk_generator_drafts_recruitment`;
--   ALTER TABLE `generator_drafts` ADD CONSTRAINT `fk_generator_drafts_recruitment`
--     FOREIGN KEY (`recruitment_id`) REFERENCES `recruitments` (`id`)
--     ON DELETE SET NULL ON UPDATE CASCADE;
--   ALTER TABLE `updates` DROP FOREIGN KEY `fk_updates_recruitment`;
--   ALTER TABLE `updates` ADD CONSTRAINT `fk_updates_recruitment`
--     FOREIGN KEY (`recruitment_id`) REFERENCES `recruitments` (`id`)
--     ON DELETE SET NULL ON UPDATE CASCADE;
--   ALTER TABLE `recruitment_review_queue` DROP FOREIGN KEY `fk_recruitment_review_queue_recruitment`;
--   ALTER TABLE `recruitment_review_queue` ADD CONSTRAINT `fk_recruitment_review_queue_recruitment`
--     FOREIGN KEY (`recruitment_id`) REFERENCES `recruitments` (`id`)
--     ON DELETE SET NULL ON UPDATE CASCADE;
--   ALTER TABLE `recruitment_review_queue` DROP FOREIGN KEY `fk_recruitment_review_queue_update`;
--   ALTER TABLE `recruitment_review_queue` ADD CONSTRAINT `fk_recruitment_review_queue_update`
--     FOREIGN KEY (`update_id`) REFERENCES `updates` (`id`)
--     ON DELETE SET NULL ON UPDATE CASCADE;

-- The local bootstrap applies this by constraint name lookup (see
-- scripts/lib/localDevBootstrap.js applyHistoryPreservingForeignKeys).
-- The statements below match the names created by the July 2026 linkage migrations.
-- They are the manual form of the same change.

ALTER TABLE `pages` DROP FOREIGN KEY `fk_pages_recruitment`;
ALTER TABLE `pages`
  ADD CONSTRAINT `fk_pages_recruitment`
  FOREIGN KEY (`recruitment_id`) REFERENCES `recruitments` (`id`)
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE `generator_drafts` DROP FOREIGN KEY `fk_generator_drafts_recruitment`;
ALTER TABLE `generator_drafts`
  ADD CONSTRAINT `fk_generator_drafts_recruitment`
  FOREIGN KEY (`recruitment_id`) REFERENCES `recruitments` (`id`)
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE `updates` DROP FOREIGN KEY `fk_updates_recruitment`;
ALTER TABLE `updates`
  ADD CONSTRAINT `fk_updates_recruitment`
  FOREIGN KEY (`recruitment_id`) REFERENCES `recruitments` (`id`)
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE `recruitment_review_queue` DROP FOREIGN KEY `fk_recruitment_review_queue_recruitment`;
ALTER TABLE `recruitment_review_queue`
  ADD CONSTRAINT `fk_recruitment_review_queue_recruitment`
  FOREIGN KEY (`recruitment_id`) REFERENCES `recruitments` (`id`)
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE `recruitment_review_queue` DROP FOREIGN KEY `fk_recruitment_review_queue_update`;
ALTER TABLE `recruitment_review_queue`
  ADD CONSTRAINT `fk_recruitment_review_queue_update`
  FOREIGN KEY (`update_id`) REFERENCES `updates` (`id`)
  ON DELETE RESTRICT ON UPDATE CASCADE;
