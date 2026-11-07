-- OPTIONAL (operator approval required) — only where 2026-11-04-page-versions-immutability-triggers.optional.sql
-- is installed. Prerequisites: that file and 2026-11-07-recruitment-single-draft.sql.
-- Run with the mysql CLI (the file uses DELIMITER); needs the TRIGGER privilege.
--
-- One recruitment = one draft: the next stage of a recruitment reopens its published draft
-- (status published → draft) instead of creating a new draft row. The 2026-11-04 trigger refuses
-- every UPDATE of a published row, so where it is installed the next stage answers 503
-- (published_draft_trigger_blocks_reuse) and nothing is created.
--
-- This replaces only trg_generator_drafts_published_no_update. A published row still cannot be
-- changed in any other way; the single allowed change is the reopen for the next stage, which
-- keeps the recruitment and the record of the last publication (published_slug, published_page_id,
-- published_at, created_at). The content published by every stage stays in page_versions (whose
-- triggers are unchanged) and on the live page; trg_generator_drafts_published_no_delete is unchanged.
--
-- Rollback (restores the 2026-11-04 behaviour):
--   DROP TRIGGER IF EXISTS `trg_generator_drafts_published_no_update`;
--   then re-run the trg_generator_drafts_published_no_update block of
--   2026-11-04-page-versions-immutability-triggers.optional.sql

DROP TRIGGER IF EXISTS `trg_generator_drafts_published_no_update`;

DELIMITER $$
CREATE TRIGGER `trg_generator_drafts_published_no_update` BEFORE UPDATE ON `generator_drafts`
  FOR EACH ROW BEGIN
    IF OLD.`status` = 'published' AND NOT (
      NEW.`status` = 'draft'
      AND OLD.`recruitment_id` IS NOT NULL
      AND NEW.`recruitment_id` <=> OLD.`recruitment_id`
      AND NEW.`published_slug` <=> OLD.`published_slug`
      AND NEW.`published_page_id` <=> OLD.`published_page_id`
      AND NEW.`published_at` <=> OLD.`published_at`
      AND NEW.`created_at` <=> OLD.`created_at`
    ) THEN
      SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'published generator drafts are immutable history';
    END IF;
  END$$
DELIMITER ;
