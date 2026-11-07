-- Rollback of 2026-11-07-recruitment-single-draft.sql.
-- Run only with operator approval. Restores the 2026-11-04 unique keys (online, idempotent).
-- Possible only while no draft has been reused: once a draft holds two stage updates, re-adding
-- uq_rec_update_ws_draft / uq_page_versions_page_draft fails with a duplicate-key error and that
-- step changes nothing (the history rows are never deleted to make the rollback fit).
-- Effect: no data is changed; reusing a recruitment's draft for another stage answers 503 again.

SET @ssi_idx_sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'recruitment_update_workspaces') = 1
      AND (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'recruitment_update_workspaces' AND index_name = 'uq_rec_update_ws_draft') = 0,
    'ALTER TABLE `recruitment_update_workspaces` ADD UNIQUE KEY `uq_rec_update_ws_draft` (`draft_id`), ALGORITHM=INPLACE, LOCK=NONE',
    'DO 0'
  )
);
PREPARE ssi_idx_stmt FROM @ssi_idx_sql;
EXECUTE ssi_idx_stmt;
DEALLOCATE PREPARE ssi_idx_stmt;

SET @ssi_idx_sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'recruitment_update_workspaces' AND index_name = 'idx_rec_update_ws_draft') > 0
      AND (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'recruitment_update_workspaces' AND index_name = 'uq_rec_update_ws_draft') > 0,
    'ALTER TABLE `recruitment_update_workspaces` DROP KEY `idx_rec_update_ws_draft`, ALGORITHM=INPLACE, LOCK=NONE',
    'DO 0'
  )
);
PREPARE ssi_idx_stmt FROM @ssi_idx_sql;
EXECUTE ssi_idx_stmt;
DEALLOCATE PREPARE ssi_idx_stmt;

SET @ssi_idx_sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'page_versions') = 1
      AND (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'page_versions' AND index_name = 'uq_page_versions_page_draft') = 0,
    'ALTER TABLE `page_versions` ADD UNIQUE KEY `uq_page_versions_page_draft` (`page_id`, `replaced_by_draft_id`), ALGORITHM=INPLACE, LOCK=NONE',
    'DO 0'
  )
);
PREPARE ssi_idx_stmt FROM @ssi_idx_sql;
EXECUTE ssi_idx_stmt;
DEALLOCATE PREPARE ssi_idx_stmt;

SET @ssi_idx_sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'page_versions' AND index_name = 'uq_page_versions_page_draft') > 0
      AND (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'page_versions' AND index_name = 'idx_page_versions_page_draft') > 0,
    'ALTER TABLE `page_versions` DROP KEY `idx_page_versions_page_draft`, ALGORITHM=INPLACE, LOCK=NONE',
    'DO 0'
  )
);
PREPARE ssi_idx_stmt FROM @ssi_idx_sql;
EXECUTE ssi_idx_stmt;
DEALLOCATE PREPARE ssi_idx_stmt;

SET @ssi_idx_sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'page_versions' AND index_name = 'uq_page_versions_page_workspace') > 0
      AND (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'page_versions' AND index_name = 'uq_page_versions_page_draft') > 0,
    'ALTER TABLE `page_versions` DROP KEY `uq_page_versions_page_workspace`, ALGORITHM=INPLACE, LOCK=NONE',
    'DO 0'
  )
);
PREPARE ssi_idx_stmt FROM @ssi_idx_sql;
EXECUTE ssi_idx_stmt;
DEALLOCATE PREPARE ssi_idx_stmt;

SET @ssi_idx_sql := NULL;
