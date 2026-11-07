-- Rollback of 2026-11-05-page-management-classifications.sql.
-- Run only with operator approval, after exporting the table if it holds decisions that must be kept:
--   mysqldump ... page_management_classifications > page_management_classifications.backup.sql
-- Effect: every "Confirmed Standalone" decision is removed. Pages, slugs, HTML, page_versions and the
-- audit rows of the decisions (automation_audit_log) are not touched; affected pages fall back to
-- "Legacy (unclassified)" or "Former recruitment" in Recruitment Manager → Standalone Pages.

DROP TABLE IF EXISTS `page_management_classifications`;
