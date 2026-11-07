-- Template Builder storage (templates, versions, extraction runs, profile suggestions, audit).
-- Prerequisites: none (new tables only). Optional soft links to generator_drafts,
-- recruitment_review_queue and monitored_sites are plain columns, not foreign keys,
-- so this migration does not depend on them.
--
-- LOCAL apply (refuses non-localhost DB_HOST and NODE_ENV=production):
--   npm run migrate:template-builder:local
--
-- Safety:
--   * Additive only: CREATE TABLE IF NOT EXISTS. No existing table is altered.
--   * Nothing reads or writes these tables until an administrator uses the Template Builder.
--   * Not applied to production by this change.
--
-- Rollback (local, only while the tables are unused):
--   DROP TABLE IF EXISTS extraction_template_audit, extraction_template_suggestions,
--     extraction_template_runs, extraction_template_versions, extraction_templates;

CREATE TABLE IF NOT EXISTS `extraction_templates` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `template_key` VARCHAR(100) NOT NULL,
  `name` VARCHAR(200) NOT NULL,
  `document_family` VARCHAR(48) NOT NULL,
  `scope` ENUM('universal', 'source_profile') NOT NULL DEFAULT 'universal',
  `source_name` VARCHAR(200) NULL DEFAULT NULL,
  `source_url` VARCHAR(2000) NULL DEFAULT NULL,
  `source_host` VARCHAR(253) NULL DEFAULT NULL,
  `monitored_site_id` INT NULL DEFAULT NULL,
  `status` ENUM('draft', 'active', 'disabled') NOT NULL DEFAULT 'draft',
  `active_version_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `active_scope_key` VARCHAR(320) NULL DEFAULT NULL,
  `duplicated_from` VARCHAR(120) NULL DEFAULT NULL,
  `row_version` INT UNSIGNED NOT NULL DEFAULT 1,
  `created_by` VARCHAR(120) NULL DEFAULT NULL,
  `updated_by` VARCHAR(120) NULL DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_extraction_templates_key` (`template_key`),
  -- At most one ACTIVE template per scope|family|host (NULL when not active).
  UNIQUE KEY `uq_extraction_templates_active_scope` (`active_scope_key`),
  KEY `idx_extraction_templates_family_status` (`document_family`, `status`),
  KEY `idx_extraction_templates_source_host` (`source_host`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `extraction_template_versions` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `template_id` BIGINT UNSIGNED NOT NULL,
  `version_no` INT UNSIGNED NOT NULL,
  `state` ENUM('draft', 'active', 'superseded', 'retired') NOT NULL DEFAULT 'draft',
  `definition_json` LONGTEXT NOT NULL,
  `definition_sha` CHAR(64) NOT NULL,
  `based_on` VARCHAR(120) NULL DEFAULT NULL,
  `change_note` VARCHAR(1000) NULL DEFAULT NULL,
  `last_test_run_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `created_by` VARCHAR(120) NULL DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `activated_at` DATETIME NULL DEFAULT NULL,
  `activated_by` VARCHAR(120) NULL DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_extraction_template_versions_no` (`template_id`, `version_no`),
  KEY `idx_extraction_template_versions_state` (`template_id`, `state`),
  CONSTRAINT `fk_extraction_template_versions_template`
    FOREIGN KEY (`template_id`) REFERENCES `extraction_templates` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `extraction_template_runs` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `purpose` ENUM('template_test', 'generator_preview') NOT NULL,
  `status` ENUM('previewed', 'creating_draft', 'draft_created', 'discarded', 'failed') NOT NULL DEFAULT 'previewed',
  `template_ref` VARCHAR(120) NULL DEFAULT NULL,
  `template_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `version_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `definition_sha` CHAR(64) NULL DEFAULT NULL,
  `selection_level` VARCHAR(32) NULL DEFAULT NULL,
  `source_name` VARCHAR(200) NULL DEFAULT NULL,
  `source_url` VARCHAR(2000) NULL DEFAULT NULL,
  `source_host` VARCHAR(253) NULL DEFAULT NULL,
  `source_authorized` TINYINT(1) NOT NULL DEFAULT 0,
  `monitored_site_id` INT NULL DEFAULT NULL,
  `sample_sha256` CHAR(64) NOT NULL,
  `sample_name` VARCHAR(255) NULL DEFAULT NULL,
  `sample_bytes` INT UNSIGNED NULL DEFAULT NULL,
  `page_count` INT UNSIGNED NULL DEFAULT NULL,
  `document_type` VARCHAR(48) NULL DEFAULT NULL,
  `document_family` VARCHAR(48) NULL DEFAULT NULL,
  `document_type_override` VARCHAR(48) NULL DEFAULT NULL,
  `layout_fingerprint` CHAR(40) NULL DEFAULT NULL,
  `missing_required_count` INT UNSIGNED NOT NULL DEFAULT 0,
  `block_count` INT UNSIGNED NOT NULL DEFAULT 0,
  `evidence_coverage` TINYINT UNSIGNED NULL DEFAULT NULL,
  `activation_eligible` TINYINT(1) NOT NULL DEFAULT 0,
  `extraction_json` LONGTEXT NULL,
  `result_json` LONGTEXT NULL,
  `corrections_json` LONGTEXT NULL,
  `match_resolution_json` TEXT NULL,
  `draft_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `review_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `revision` INT UNSIGNED NOT NULL DEFAULT 1,
  `created_by` VARCHAR(120) NULL DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_extraction_template_runs_template` (`template_id`, `created_at`),
  KEY `idx_extraction_template_runs_sample` (`sample_sha256`),
  KEY `idx_extraction_template_runs_layout` (`source_host`, `document_family`, `layout_fingerprint`),
  KEY `idx_extraction_template_runs_draft` (`draft_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `extraction_template_suggestions` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `source_host` VARCHAR(253) NOT NULL,
  `document_family` VARCHAR(48) NOT NULL,
  `layout_fingerprint` CHAR(40) NOT NULL,
  `status` ENUM('pending', 'accepted', 'rejected') NOT NULL DEFAULT 'pending',
  `evidence_json` LONGTEXT NULL,
  `decided_by` VARCHAR(120) NULL DEFAULT NULL,
  `decided_at` DATETIME NULL DEFAULT NULL,
  `decision_note` VARCHAR(1000) NULL DEFAULT NULL,
  `created_template_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_extraction_template_suggestions_layout` (`source_host`, `document_family`, `layout_fingerprint`),
  KEY `idx_extraction_template_suggestions_status` (`status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `extraction_template_audit` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `entity` ENUM('template', 'version', 'run', 'suggestion', 'draft') NOT NULL,
  `entity_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `template_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `action` VARCHAR(64) NOT NULL,
  `actor` VARCHAR(120) NULL DEFAULT NULL,
  `details_json` TEXT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_extraction_template_audit_entity` (`entity`, `entity_id`),
  KEY `idx_extraction_template_audit_template` (`template_id`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
