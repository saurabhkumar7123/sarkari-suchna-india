-- Review Center decision statuses.
-- Prerequisites:
--   * recruitment_review_queue (2026-07-13 and 2026-07-14 persistence)
--   * 2026-08-25-recruitment-lifecycle-safety.sql (needs_matching on review_status)
--   * updates.id (duplicate_of_update_id references it)
--   * 2026-12-12-updates-operator-status.sql is separate and is not altered here
--
-- Safety:
--   * Additive only.
--   * Does not UPDATE, delete, or relabel existing review rows.
--   * Does not backfill skip / under_review / frozen history.
--
-- Rollback (only while no row uses the new statuses or the new columns):
--   ALTER TABLE recruitment_review_queue DROP FOREIGN KEY fk_rrq_duplicate_of_update;
--   ALTER TABLE recruitment_review_queue DROP INDEX idx_rrq_duplicate_of_update_id;
--   ALTER TABLE recruitment_review_queue
--     DROP COLUMN frozen_from_decision,
--     DROP COLUMN frozen_from_status,
--     DROP COLUMN duplicate_of_update_id;
--   Then shrink review_status only after every new_recruitment_required / duplicate row is gone.

ALTER TABLE `recruitment_review_queue`
  MODIFY COLUMN `review_status` ENUM(
    'pending',
    'resolved',
    'dismissed',
    'under_review',
    'approved',
    'rejected',
    'frozen',
    'needs_matching',
    'new_recruitment_required',
    'duplicate'
  ) NOT NULL DEFAULT 'pending';

ALTER TABLE `recruitment_review_queue`
  ADD COLUMN `duplicate_of_update_id` INT NULL DEFAULT NULL AFTER `update_id`,
  ADD COLUMN `frozen_from_status` VARCHAR(32) NULL DEFAULT NULL AFTER `decision`,
  ADD COLUMN `frozen_from_decision` VARCHAR(32) NULL DEFAULT NULL AFTER `frozen_from_status`,
  ADD KEY `idx_rrq_duplicate_of_update_id` (`duplicate_of_update_id`),
  ADD CONSTRAINT `fk_rrq_duplicate_of_update`
    FOREIGN KEY (`duplicate_of_update_id`) REFERENCES `updates` (`id`)
    ON UPDATE CASCADE
    ON DELETE RESTRICT;
