-- One recruitment = one generator draft: every stage update (Admit Card, Answer Key, Result …) of a
-- recruitment reuses the recruitment's existing draft instead of creating a new draft row.
-- Prerequisites: 2026-11-04-recruitment-unified-publish.sql
-- Run once (after operator approval): mysql ... < db/migrations/2026-11-07-recruitment-single-draft.sql
-- Rollback: db/migrations/2026-11-07-recruitment-single-draft.rollback.sql
--
-- Why: the same draft now belongs to one update workspace per stage (one open, the rest history) and
-- is published once per stage onto the same canonical page. Two unique keys of 2026-11-04 assumed a
-- new draft per stage and refuse that:
--   * recruitment_update_workspaces.uq_rec_update_ws_draft (draft_id)
--       → replaced by a plain index. "At most one open update per recruitment" stays enforced by
--         uq_rec_update_ws_open_recruitment.
--   * page_versions.uq_page_versions_page_draft (page_id, replaced_by_draft_id)
--       → replaced by uq_page_versions_page_workspace (page_id, replaced_by_workspace_id): one
--         immutable snapshot per page and stage update, plus a plain (page_id, replaced_by_draft_id)
--         index for the lookups by draft.
-- Until applied, starting a stage on a recruitment whose draft already has update history answers 503
-- (nothing is created); the first stage of a recruitment works as before.
--
-- Safety:
--   * Indexes only. No column, constraint or row is changed; existing drafts, workspaces and page
--     versions stay exactly as they are.
--   * Online: ALGORITHM=INPLACE, LOCK=NONE.
--   * Idempotent: each step runs only when its table exists and the index is in the old state.
--   * The new unique key is added before the old one is dropped, so a failure leaves the old keys.

SET @ssi_idx_sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'page_versions') = 1
      AND (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'page_versions' AND index_name = 'uq_page_versions_page_workspace') = 0,
    'ALTER TABLE `page_versions` ADD UNIQUE KEY `uq_page_versions_page_workspace` (`page_id`, `replaced_by_workspace_id`), ALGORITHM=INPLACE, LOCK=NONE',
    'DO 0'
  )
);
PREPARE ssi_idx_stmt FROM @ssi_idx_sql;
EXECUTE ssi_idx_stmt;
DEALLOCATE PREPARE ssi_idx_stmt;

SET @ssi_idx_sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'page_versions') = 1
      AND (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'page_versions' AND index_name = 'idx_page_versions_page_draft') = 0,
    'ALTER TABLE `page_versions` ADD KEY `idx_page_versions_page_draft` (`page_id`, `replaced_by_draft_id`), ALGORITHM=INPLACE, LOCK=NONE',
    'DO 0'
  )
);
PREPARE ssi_idx_stmt FROM @ssi_idx_sql;
EXECUTE ssi_idx_stmt;
DEALLOCATE PREPARE ssi_idx_stmt;

SET @ssi_idx_sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'page_versions' AND index_name = 'uq_page_versions_page_draft') > 0
      AND (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'page_versions' AND index_name = 'uq_page_versions_page_workspace') > 0,
    'ALTER TABLE `page_versions` DROP KEY `uq_page_versions_page_draft`, ALGORITHM=INPLACE, LOCK=NONE',
    'DO 0'
  )
);
PREPARE ssi_idx_stmt FROM @ssi_idx_sql;
EXECUTE ssi_idx_stmt;
DEALLOCATE PREPARE ssi_idx_stmt;

SET @ssi_idx_sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'recruitment_update_workspaces') = 1
      AND (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'recruitment_update_workspaces' AND index_name = 'idx_rec_update_ws_draft') = 0,
    'ALTER TABLE `recruitment_update_workspaces` ADD KEY `idx_rec_update_ws_draft` (`draft_id`), ALGORITHM=INPLACE, LOCK=NONE',
    'DO 0'
  )
);
PREPARE ssi_idx_stmt FROM @ssi_idx_sql;
EXECUTE ssi_idx_stmt;
DEALLOCATE PREPARE ssi_idx_stmt;

SET @ssi_idx_sql := (
  SELECT IF(
    (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'recruitment_update_workspaces' AND index_name = 'uq_rec_update_ws_draft') > 0
      AND (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'recruitment_update_workspaces' AND index_name = 'idx_rec_update_ws_draft') > 0,
    'ALTER TABLE `recruitment_update_workspaces` DROP KEY `uq_rec_update_ws_draft`, ALGORITHM=INPLACE, LOCK=NONE',
    'DO 0'
  )
);
PREPARE ssi_idx_stmt FROM @ssi_idx_sql;
EXECUTE ssi_idx_stmt;
DEALLOCATE PREPARE ssi_idx_stmt;

SET @ssi_idx_sql := NULL;
