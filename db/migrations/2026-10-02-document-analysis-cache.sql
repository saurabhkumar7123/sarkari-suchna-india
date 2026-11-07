-- Durable document-intelligence AI analysis cache.
-- One row per (document SHA-256, prompt version, analysis version, model).
--
-- Safety:
--   * Additive only — creates one new table; no existing table is touched.
--   * Stores structured AI output only (no API keys, headers or PDF bytes).
--   * Until applied, the application uses a host-local JSON file store instead
--     (server/data/enterprise/document-analysis-cache.json).
--   * DO NOT execute automatically — operator authorization required.
--
-- Rollback:
--   DROP TABLE IF EXISTS document_analysis_cache;

CREATE TABLE IF NOT EXISTS `document_analysis_cache` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `cache_key` CHAR(64) NOT NULL,
  `document_hash` CHAR(64) NOT NULL,
  `prompt_version` VARCHAR(64) NOT NULL,
  `analysis_version` VARCHAR(64) NOT NULL,
  `model` VARCHAR(128) NOT NULL,
  `status` VARCHAR(32) NOT NULL,
  `call1_json` JSON NULL,
  `call2_json` JSON NULL,
  `grounding_json` JSON NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `idx_document_analysis_cache_key` (`cache_key`),
  KEY `idx_document_analysis_cache_hash` (`document_hash`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
