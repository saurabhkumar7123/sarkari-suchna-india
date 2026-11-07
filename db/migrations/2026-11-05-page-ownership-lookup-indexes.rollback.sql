-- Rollback of 2026-11-05-page-ownership-lookup-indexes.sql.
-- Run only with operator approval. Drops the three secondary indexes again (online, idempotent).
-- Effect: no data is changed; the page-ownership history reads go back to scanning (and, inside a
-- Standalone write, share-locking) the whole generator_drafts / recruitment_update_workspaces tables.

SET @ssi_idx_sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'generator_drafts' AND index_name = 'idx_generator_drafts_published_page_id') > 0,
    'ALTER TABLE `generator_drafts` DROP KEY `idx_generator_drafts_published_page_id`, ALGORITHM=INPLACE, LOCK=NONE',
    'DO 0'
  )
);
PREPARE ssi_idx_stmt FROM @ssi_idx_sql;
EXECUTE ssi_idx_stmt;
DEALLOCATE PREPARE ssi_idx_stmt;

SET @ssi_idx_sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'recruitment_update_workspaces' AND index_name = 'idx_rec_update_ws_base_page') > 0,
    'ALTER TABLE `recruitment_update_workspaces` DROP KEY `idx_rec_update_ws_base_page`, ALGORITHM=INPLACE, LOCK=NONE',
    'DO 0'
  )
);
PREPARE ssi_idx_stmt FROM @ssi_idx_sql;
EXECUTE ssi_idx_stmt;
DEALLOCATE PREPARE ssi_idx_stmt;

SET @ssi_idx_sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'recruitment_update_workspaces' AND index_name = 'idx_rec_update_ws_published_page') > 0,
    'ALTER TABLE `recruitment_update_workspaces` DROP KEY `idx_rec_update_ws_published_page`, ALGORITHM=INPLACE, LOCK=NONE',
    'DO 0'
  )
);
PREPARE ssi_idx_stmt FROM @ssi_idx_sql;
EXECUTE ssi_idx_stmt;
DEALLOCATE PREPARE ssi_idx_stmt;

SET @ssi_idx_sql := NULL;
