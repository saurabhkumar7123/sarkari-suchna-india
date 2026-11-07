-- Recruitment Manager: indexes for the page-ownership history lookups.
-- Prerequisites: 2026-06-27-generator-drafts.sql, 2026-11-04-recruitment-unified-publish.sql
-- Run once (after operator approval): mysql ... < db/migrations/2026-11-05-page-ownership-lookup-indexes.sql
-- Rollback: db/migrations/2026-11-05-page-ownership-lookup-indexes.rollback.sql
--
-- Why: every Standalone write (Regenerate, Trash, Restore, Delete permanently, Generator direct
-- edit, Confirm as Standalone) classifies the page under its row lock with locking reads of the
-- recruitment history (pageOwnership.repository → findRecruitmentHistoryEvidence forWrite). Without
-- these indexes the reads of generator_drafts.published_page_id and
-- recruitment_update_workspaces.base_page_id / published_page_id scan the whole table, so InnoDB
-- share-locks every row of it until the write commits: unrelated Generator draft saves and stage
-- updates wait, and lock waits / deadlocks between concurrent writes become likely. With the indexes
-- only the rows (and gaps) of the page being written are locked.
--
-- Safety:
--   * Additive only — adds three secondary indexes. No column, constraint or row is changed.
--   * Online: ALGORITHM=INPLACE, LOCK=NONE (reads and writes continue while the index is built); if
--     the server cannot build an index online the statement fails instead of locking the table.
--   * Idempotent: each index is added only when its table exists and the index does not.
--   * Without this migration everything keeps working (fail-closed reads, just with wider locks).

SET @ssi_idx_sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'generator_drafts') = 1
      AND (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'generator_drafts' AND index_name = 'idx_generator_drafts_published_page_id') = 0,
    'ALTER TABLE `generator_drafts` ADD KEY `idx_generator_drafts_published_page_id` (`published_page_id`), ALGORITHM=INPLACE, LOCK=NONE',
    'DO 0'
  )
);
PREPARE ssi_idx_stmt FROM @ssi_idx_sql;
EXECUTE ssi_idx_stmt;
DEALLOCATE PREPARE ssi_idx_stmt;

SET @ssi_idx_sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'recruitment_update_workspaces') = 1
      AND (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'recruitment_update_workspaces' AND index_name = 'idx_rec_update_ws_base_page') = 0,
    'ALTER TABLE `recruitment_update_workspaces` ADD KEY `idx_rec_update_ws_base_page` (`base_page_id`), ALGORITHM=INPLACE, LOCK=NONE',
    'DO 0'
  )
);
PREPARE ssi_idx_stmt FROM @ssi_idx_sql;
EXECUTE ssi_idx_stmt;
DEALLOCATE PREPARE ssi_idx_stmt;

SET @ssi_idx_sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'recruitment_update_workspaces') = 1
      AND (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'recruitment_update_workspaces' AND index_name = 'idx_rec_update_ws_published_page') = 0,
    'ALTER TABLE `recruitment_update_workspaces` ADD KEY `idx_rec_update_ws_published_page` (`published_page_id`), ALGORITHM=INPLACE, LOCK=NONE',
    'DO 0'
  )
);
PREPARE ssi_idx_stmt FROM @ssi_idx_sql;
EXECUTE ssi_idx_stmt;
DEALLOCATE PREPARE ssi_idx_stmt;

SET @ssi_idx_sql := NULL;
