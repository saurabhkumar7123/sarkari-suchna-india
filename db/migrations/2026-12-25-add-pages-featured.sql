-- =====================================================================
-- Migration: add homepage featured placement to `pages`
-- Date: 2026-12-25
-- Purpose: Admin-managed Featured Vacancies. Featured published pages
--          (recruitment and general) appear at the top of their homepage
--          section, in featured_order. Remaining links keep latest-first.
--
-- Safety:
--   * Columns are NOT NULL with defaults, so existing rows stay unfeatured.
--   * INSERT/UPDATE statements that omit these columns keep working.
--   * Does not change recruitment_id, status, content, or deleted.
--
-- Rollback:
--   ALTER TABLE `pages` DROP COLUMN `featured_order`;
--   ALTER TABLE `pages` DROP COLUMN `featured`;
--   DROP INDEX idx_pages_featured ON pages;
-- =====================================================================

ALTER TABLE `pages`
  ADD COLUMN `featured` TINYINT(1) NOT NULL DEFAULT 0
  COMMENT 'Homepage featured vacancy: 1 = pinned at top of matching section'
  AFTER `breaking_order`;

ALTER TABLE `pages`
  ADD COLUMN `featured_order` INT NOT NULL DEFAULT 0
  COMMENT 'Display order among featured homepage links; lower first'
  AFTER `featured`;

CREATE INDEX `idx_pages_featured` ON `pages` (`deleted`, `featured`, `featured_order`);
