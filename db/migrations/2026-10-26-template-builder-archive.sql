-- Template Builder: archive (soft delete) for admin-created extraction templates.
-- Prerequisites: 2026-10-18-template-builder.sql (extraction_templates must exist).
--
-- LOCAL apply (refuses non-localhost DB_HOST and NODE_ENV=production):
--   npm run migrate:template-builder:local
--
-- Safety:
--   * Additive only: CREATE TABLE IF NOT EXISTS. No existing table is altered.
--   * A row here hides a draft or disabled template from the list and blocks edits, tests and
--     activation. The template, its versions, runs and audit history are kept.
--   * Until applied, archiving answers 503 and the list shows every template as before.
--   * Not applied to production by this change.
--
-- Rollback (local, only while the table is unused):
--   DROP TABLE IF EXISTS extraction_template_archive;

CREATE TABLE IF NOT EXISTS `extraction_template_archive` (
  `template_id` BIGINT UNSIGNED NOT NULL,
  `archived_by` VARCHAR(120) NULL DEFAULT NULL,
  `note` VARCHAR(1000) NULL DEFAULT NULL,
  `archived_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`template_id`),
  CONSTRAINT `fk_extraction_template_archive_template`
    FOREIGN KEY (`template_id`) REFERENCES `extraction_templates` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
