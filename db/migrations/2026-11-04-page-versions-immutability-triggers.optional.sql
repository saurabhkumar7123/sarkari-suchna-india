-- OPTIONAL (operator approval required): database-level immutability for published history.
-- Prerequisite: 2026-11-04-recruitment-unified-publish.sql
--
-- The application never UPDATEs or DELETEs page_versions rows and never rewrites a published
-- generator_drafts row (every repository write is guarded with `status = 'draft'`). These triggers
-- repeat that rule inside MySQL so no other client or script can change the history either.
--
-- Separate from the main migration because CREATE TRIGGER needs the TRIGGER privilege (and SUPER
-- or log_bin_trust_function_creators=1 when binary logging is enabled), which a restricted
-- application account may not have.
--
-- Note: local-only seed scripts that delete published drafts (scripts/local-only-seed-*.js,
-- scripts/_staging_*.js) stop working once the generator_drafts trigger exists.
--
-- Rollback:
--   DROP TRIGGER IF EXISTS `trg_page_versions_no_update`;
--   DROP TRIGGER IF EXISTS `trg_page_versions_no_delete`;
--   DROP TRIGGER IF EXISTS `trg_generator_drafts_published_no_update`;
--   DROP TRIGGER IF EXISTS `trg_generator_drafts_published_no_delete`;

DROP TRIGGER IF EXISTS `trg_page_versions_no_update`;
CREATE TRIGGER `trg_page_versions_no_update` BEFORE UPDATE ON `page_versions`
  FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'page_versions rows are immutable published history';

DROP TRIGGER IF EXISTS `trg_page_versions_no_delete`;
CREATE TRIGGER `trg_page_versions_no_delete` BEFORE DELETE ON `page_versions`
  FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'page_versions rows are immutable published history';

DROP TRIGGER IF EXISTS `trg_generator_drafts_published_no_update`;
DROP TRIGGER IF EXISTS `trg_generator_drafts_published_no_delete`;

DELIMITER $$
CREATE TRIGGER `trg_generator_drafts_published_no_update` BEFORE UPDATE ON `generator_drafts`
  FOR EACH ROW BEGIN
    IF OLD.`status` = 'published' THEN
      SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'published generator drafts are immutable history';
    END IF;
  END$$

CREATE TRIGGER `trg_generator_drafts_published_no_delete` BEFORE DELETE ON `generator_drafts`
  FOR EACH ROW BEGIN
    IF OLD.`status` = 'published' THEN
      SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'published generator drafts are immutable history';
    END IF;
  END$$
DELIMITER ;
