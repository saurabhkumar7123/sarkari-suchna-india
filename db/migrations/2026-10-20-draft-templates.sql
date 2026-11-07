-- Dynamic Draft Templates: reader-facing section layout of Generator drafts per recruitment stage.
-- Separate from the PDF Extraction Templates (extraction_template_* tables, 2026-10-18).
-- Prerequisites: none (new tables only). Drafts reference a version through their JSON payload
-- (payload.draftTemplate), not through a foreign key, so generator_drafts is not altered.
--
-- LOCAL apply (refuses non-localhost DB_HOST and NODE_ENV=production):
--   npm run migrate:draft-templates:local
--
-- Safety:
--   * Additive only: CREATE TABLE IF NOT EXISTS. No existing table is altered.
--   * Versions are immutable rows: editing a template adds a version; saved drafts keep the
--     version they were built with and their text is never rewritten by a template edit.
--   * Until applied, the built-in templates are used read-only and saving answers 503.
--   * Not applied to production by this change.
--
-- Rollback (local, only while the tables are unused):
--   DROP TABLE IF EXISTS draft_template_audit, draft_template_versions, draft_templates;

CREATE TABLE IF NOT EXISTS `draft_templates` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `template_key` VARCHAR(100) NOT NULL,
  `name` VARCHAR(120) NOT NULL,
  `description` VARCHAR(500) NULL DEFAULT NULL,
  `stage` VARCHAR(32) NOT NULL,
  `status` ENUM('available', 'archived') NOT NULL DEFAULT 'available',
  `current_version_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  -- Equals `stage` while this template is the default for its stage (NULL otherwise).
  `default_stage_key` VARCHAR(32) NULL DEFAULT NULL,
  `based_on` VARCHAR(120) NULL DEFAULT NULL,
  `row_version` INT UNSIGNED NOT NULL DEFAULT 1,
  `created_by` VARCHAR(120) NULL DEFAULT NULL,
  `updated_by` VARCHAR(120) NULL DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_draft_templates_key` (`template_key`),
  -- At most one default template per stage.
  UNIQUE KEY `uq_draft_templates_default_stage` (`default_stage_key`),
  KEY `idx_draft_templates_stage_status` (`stage`, `status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `draft_template_versions` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `template_id` BIGINT UNSIGNED NOT NULL,
  `version_no` INT UNSIGNED NOT NULL,
  `definition_json` LONGTEXT NOT NULL,
  `definition_sha` CHAR(64) NOT NULL,
  `change_note` VARCHAR(500) NULL DEFAULT NULL,
  `created_by` VARCHAR(120) NULL DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_draft_template_versions_no` (`template_id`, `version_no`),
  CONSTRAINT `fk_draft_template_versions_template`
    FOREIGN KEY (`template_id`) REFERENCES `draft_templates` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `draft_template_audit` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `template_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `version_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `draft_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `action` VARCHAR(64) NOT NULL,
  `actor` VARCHAR(120) NULL DEFAULT NULL,
  `details_json` TEXT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_draft_template_audit_template` (`template_id`, `created_at`),
  KEY `idx_draft_template_audit_draft` (`draft_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
