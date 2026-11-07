-- Template Builder: archive (hide from history) for extraction runs — template tests and
-- Process-page PDF previews.
-- Prerequisites: 2026-10-18-template-builder.sql (extraction_template_runs must exist).
--
-- LOCAL apply (refuses non-localhost DB_HOST and NODE_ENV=production):
--   npm run migrate:template-builder:local
--
-- Safety:
--   * Additive only: CREATE TABLE IF NOT EXISTS. No existing table is altered.
--   * A row here hides a run from the active Test history / Recent previews lists. The run,
--     its result, its sample PDF, any draft or Review Center item it created and its audit
--     history are kept; removing the row (Restore) shows the run again.
--   * An archived open preview is read-only until restored.
--   * Until applied, archiving a run answers 503 and every run stays in the active lists.
--   * Not applied to production by this change.
--
-- Rollback (local, only while the table is unused):
--   DROP TABLE IF EXISTS extraction_template_run_archive;

CREATE TABLE IF NOT EXISTS `extraction_template_run_archive` (
  `run_id` BIGINT UNSIGNED NOT NULL,
  `archived_by` VARCHAR(120) NULL DEFAULT NULL,
  `note` VARCHAR(1000) NULL DEFAULT NULL,
  `archived_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`run_id`),
  CONSTRAINT `fk_extraction_template_run_archive_run`
    FOREIGN KEY (`run_id`) REFERENCES `extraction_template_runs` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
