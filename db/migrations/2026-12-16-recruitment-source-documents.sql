-- Private recruitment source documents (PDF/image metadata).
-- File bytes live on disk under storage/private/source-documents, never in this table
-- and never under storage/uploads (public /pdf and /image).
--
-- Local only. Additive. Does not change Media Manager files or public /pdf URLs.
--
-- Rollback (only when this table is unused):
--   DROP TABLE IF EXISTS `recruitment_source_documents`;

CREATE TABLE IF NOT EXISTS `recruitment_source_documents` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `recruitment_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `update_id` INT NULL DEFAULT NULL,
  `review_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `recruitment_event_id` BIGINT UNSIGNED NULL DEFAULT NULL,
  `stage` VARCHAR(64) NULL DEFAULT NULL,
  `original_filename` VARCHAR(255) NOT NULL,
  `storage_key` VARCHAR(255) NOT NULL,
  `mime_type` VARCHAR(128) NOT NULL,
  `file_size` BIGINT UNSIGNED NOT NULL,
  `checksum` CHAR(64) NOT NULL,
  `source_url` VARCHAR(2000) NULL DEFAULT NULL,
  `uploaded_by` VARCHAR(128) NULL DEFAULT NULL,
  `processing_status` ENUM('stored', 'processing', 'processed', 'failed', 'deleted') NOT NULL DEFAULT 'stored',
  `processing_started_at` DATETIME NULL DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `deleted_at` DATETIME NULL DEFAULT NULL,
  `deleted_by` VARCHAR(128) NULL DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_recruitment_source_documents_storage_key` (`storage_key`),
  KEY `idx_recruitment_source_documents_recruitment` (`recruitment_id`, `deleted_at`),
  KEY `idx_recruitment_source_documents_review` (`review_id`),
  KEY `idx_recruitment_source_documents_update` (`update_id`),
  KEY `idx_recruitment_source_documents_checksum` (`checksum`),
  CONSTRAINT `fk_source_doc_recruitment`
    FOREIGN KEY (`recruitment_id`) REFERENCES `recruitments` (`id`)
    ON DELETE SET NULL
    ON UPDATE CASCADE,
  CONSTRAINT `fk_source_doc_update`
    FOREIGN KEY (`update_id`) REFERENCES `updates` (`id`)
    ON DELETE SET NULL
    ON UPDATE CASCADE,
  CONSTRAINT `fk_source_doc_review`
    FOREIGN KEY (`review_id`) REFERENCES `recruitment_review_queue` (`id`)
    ON DELETE SET NULL
    ON UPDATE CASCADE,
  CONSTRAINT `fk_source_doc_event`
    FOREIGN KEY (`recruitment_event_id`) REFERENCES `recruitment_events` (`id`)
    ON DELETE SET NULL
    ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
