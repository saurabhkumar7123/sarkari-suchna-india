-- Recruitment Manager: explicit, human-confirmed classification of pages that are not bound to a
-- recruitment ("Standalone Pages").
-- Prerequisites: none (no foreign keys — the decision must survive page / recruitment deletion).
-- Run once (after operator approval): mysql ... < db/migrations/2026-11-05-page-management-classifications.sql
-- Rollback: db/migrations/2026-11-05-page-management-classifications.rollback.sql
--
-- Safety:
--   * Additive only — creates one new table. No existing table, column, index or row is altered.
--   * No page is classified by this migration. A row is written only when an admin confirms a page
--     as Standalone (with a reason) in Recruitment Manager → Standalone Pages; the confirmation and
--     its audit row commit together.
--   * pages.recruitment_id stays the only ownership link: a page bound to a recruitment is managed
--     by that recruitment whatever this table says.
--   * Until applied, unbound pages without any recruitment history keep working as "Legacy
--     (unclassified)" standalone pages; pages with recruitment history ("Former recruitment") stay
--     locked against standalone edit / Trash / restore / regenerate until they are re-bound or
--     confirmed here.

CREATE TABLE IF NOT EXISTS `page_management_classifications` (
  `page_id` BIGINT UNSIGNED NOT NULL,
  `classification` ENUM('standalone') NOT NULL,
  `slug_at_decision` VARCHAR(255) NOT NULL,
  `reason` VARCHAR(500) NOT NULL,
  `evidence_json` LONGTEXT NULL,
  `decided_by` VARCHAR(128) NOT NULL,
  `decided_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`page_id`),
  KEY `idx_page_mgmt_class_decided_at` (`decided_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
