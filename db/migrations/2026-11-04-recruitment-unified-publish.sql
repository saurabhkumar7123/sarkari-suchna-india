-- Recruitment unified publish workflow: Combined Update Drafts (workspaces), immutable published
-- page version snapshots and the human-approved backfill ledger.
-- Prerequisites: 2026-06-27-generator-drafts.sql, 2026-07-13-recruitments.sql,
--                2026-07-13-recruitment-events.sql, 2026-07-13-add-pages-recruitment-linkage.sql
-- Run once: mysql ... < db/migrations/2026-11-04-recruitment-unified-publish.sql
--
-- Safety:
--   * Additive only — creates three new tables. No existing table, column, index or row is altered.
--   * Existing drafts, pages and events are not read or rewritten by this migration.
--   * Until applied, starting a Combined Update Draft answers 503 and a recruitment-bound publish of
--     an existing page is refused (the previous page content could not be snapshotted).
--
-- Rollback (only while the tables hold no history that must be kept):
--   DROP TABLE IF EXISTS `recruitment_backfill_actions`;
--   DROP TABLE IF EXISTS `page_versions`;
--   DROP TABLE IF EXISTS `recruitment_update_workspaces`;

-- One temporary editing workspace per pending recruitment update. `open_recruitment_id` is set only
-- while the workspace is open, so the UNIQUE key allows at most one open update per recruitment
-- while closed (published / discarded) rows stay as history.
CREATE TABLE IF NOT EXISTS `recruitment_update_workspaces` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `recruitment_id` BIGINT UNSIGNED NOT NULL,
  `recruitment_event_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `draft_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `event_type` VARCHAR(32) NOT NULL,
  `mode` ENUM('combined', 'delta') NOT NULL DEFAULT 'combined',
  `source` VARCHAR(48) NOT NULL DEFAULT 'recruitment_detail',
  `status` ENUM('editing', 'ready_for_review', 'published', 'discarded') NOT NULL DEFAULT 'editing',
  `open_recruitment_id` BIGINT UNSIGNED
    GENERATED ALWAYS AS (IF(`status` IN ('editing', 'ready_for_review'), `recruitment_id`, NULL)) STORED,
  `base_page_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `base_page_slug` VARCHAR(255) NULL DEFAULT NULL,
  `base_content_sha256` CHAR(64) NULL DEFAULT NULL,
  `created_by` VARCHAR(128) NULL DEFAULT NULL,
  `status_changed_by` VARCHAR(128) NULL DEFAULT NULL,
  `published_page_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `published_page_version_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `published_at` DATETIME NULL DEFAULT NULL,
  `discarded_at` DATETIME NULL DEFAULT NULL,
  `discard_reason` VARCHAR(500) NULL DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_rec_update_ws_open_recruitment` (`open_recruitment_id`),
  UNIQUE KEY `uq_rec_update_ws_draft` (`draft_id`),
  KEY `idx_rec_update_ws_recruitment_status` (`recruitment_id`, `status`),
  KEY `idx_rec_update_ws_event` (`recruitment_event_id`),
  CONSTRAINT `fk_rec_update_ws_recruitment`
    FOREIGN KEY (`recruitment_id`) REFERENCES `recruitments` (`id`)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  CONSTRAINT `fk_rec_update_ws_event`
    FOREIGN KEY (`recruitment_event_id`) REFERENCES `recruitment_events` (`id`)
    ON DELETE RESTRICT
    ON UPDATE RESTRICT,
  -- Deleting the draft of a discarded workspace (an explicit admin action) keeps the workspace row;
  -- the application refuses to delete the draft of an open workspace.
  CONSTRAINT `fk_rec_update_ws_draft`
    FOREIGN KEY (`draft_id`) REFERENCES `generator_drafts` (`id`)
    ON DELETE SET NULL
    ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Immutable snapshot of a page's published content, taken in the publish transaction right before
-- the page row is overwritten. No foreign keys: history must survive page / recruitment deletion.
-- The application only INSERTs and SELECTs; the optional triggers file also blocks UPDATE / DELETE.
CREATE TABLE IF NOT EXISTS `page_versions` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `page_id` BIGINT UNSIGNED NOT NULL,
  `version_no` INT UNSIGNED NOT NULL,
  `recruitment_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `snapshot_reason` VARCHAR(48) NOT NULL DEFAULT 'pre_publish_update',
  `slug` VARCHAR(255) NOT NULL,
  `title` VARCHAR(500) NULL DEFAULT NULL,
  `page_status` VARCHAR(64) NULL DEFAULT NULL,
  `raw_text` LONGTEXT NULL,
  `html` LONGTEXT NULL,
  `fields_json` LONGTEXT NULL,
  `content_sha256` CHAR(64) NOT NULL,
  `previous_event_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `previous_event_type` VARCHAR(32) NULL DEFAULT NULL,
  `replaced_by_event_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `replaced_by_event_type` VARCHAR(32) NULL DEFAULT NULL,
  `replaced_by_draft_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `replaced_by_workspace_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `content_published_at` DATETIME NULL DEFAULT NULL,
  `actor` VARCHAR(128) NULL DEFAULT NULL,
  `change_summary` VARCHAR(1000) NULL DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_page_versions_page_version` (`page_id`, `version_no`),
  UNIQUE KEY `uq_page_versions_page_draft` (`page_id`, `replaced_by_draft_id`),
  KEY `idx_page_versions_recruitment` (`recruitment_id`, `id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Human-approved backfill ledger: one row per applied (or rolled back) binding with the exact
-- before / after values. Proposals themselves are computed read-only and never stored.
CREATE TABLE IF NOT EXISTS `recruitment_backfill_actions` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `proposal_key` VARCHAR(160) NOT NULL,
  `action_type` VARCHAR(48) NOT NULL,
  `entity_type` VARCHAR(32) NOT NULL,
  `entity_id` BIGINT UNSIGNED NOT NULL,
  `status` ENUM('applied', 'rolled_back') NOT NULL DEFAULT 'applied',
  `before_json` LONGTEXT NOT NULL,
  `after_json` LONGTEXT NOT NULL,
  `evidence_json` LONGTEXT NULL,
  `reason` VARCHAR(500) NOT NULL,
  `approved_by` VARCHAR(128) NOT NULL,
  `applied_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `rolled_back_by` VARCHAR(128) NULL DEFAULT NULL,
  `rolled_back_at` DATETIME NULL DEFAULT NULL,
  `rollback_reason` VARCHAR(500) NULL DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_backfill_entity` (`entity_type`, `entity_id`),
  KEY `idx_backfill_proposal` (`proposal_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
