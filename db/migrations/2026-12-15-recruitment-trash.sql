-- Recruitment trash marker.
-- Close and Take Offline stay on recruitments.lifecycle_state and pages.deleted.
-- This table is the only "in trash" flag. Restore deletes the marker and does not
-- rewrite the recruitment id, slug, canonical page, or page versions.
--
-- Local apply: npm run db:local:migrate
-- Not applied to production by this change.
--
-- Rollback (only while operators are not using Move to Trash):
--   DROP TABLE IF EXISTS `recruitment_trash`;

CREATE TABLE IF NOT EXISTS `recruitment_trash` (
  `recruitment_id` BIGINT UNSIGNED NOT NULL,
  `trashed_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `trashed_by` VARCHAR(128) NULL DEFAULT NULL,
  PRIMARY KEY (`recruitment_id`),
  CONSTRAINT `fk_recruitment_trash_recruitment`
    FOREIGN KEY (`recruitment_id`) REFERENCES `recruitments` (`id`)
    ON DELETE CASCADE
    ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
