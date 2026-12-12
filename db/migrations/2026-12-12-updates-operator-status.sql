-- Operator disposition for detected updates (Ignore / Restore).
-- Additive only. Existing rows stay active. review_status is not changed.
--
-- Rollback (only while no operator is using Ignore):
--   ALTER TABLE `updates`
--     DROP COLUMN `operator_status_by`,
--     DROP COLUMN `operator_status_at`,
--     DROP COLUMN `operator_status`;

ALTER TABLE `updates`
  ADD COLUMN `operator_status` VARCHAR(16) NOT NULL DEFAULT 'active' AFTER `created_at`,
  ADD COLUMN `operator_status_at` DATETIME NULL DEFAULT NULL AFTER `operator_status`,
  ADD COLUMN `operator_status_by` VARCHAR(128) NULL DEFAULT NULL AFTER `operator_status_at`;
