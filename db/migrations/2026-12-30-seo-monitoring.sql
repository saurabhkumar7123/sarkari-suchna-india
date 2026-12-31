-- =====================================================================
-- Migration: SEO publishing, Search Console and indexing monitoring
-- Date: 2026-12-30
-- Purpose: Store sitemap generation state, public URL change events,
--          Search Console inspection results, and Google API logs.
--
-- Safety:
--   * Additive only — creates new tables.
--   * Does not alter pages, recruitments, or existing SEO diagnostics data.
--   * Does not store Google credentials, private keys, or access tokens.
--
-- Rollback (safe while unused):
--   DROP TABLE IF EXISTS seo_google_api_log;
--   DROP TABLE IF EXISTS seo_url_monitor;
--   DROP TABLE IF EXISTS seo_url_events;
--   DROP TABLE IF EXISTS seo_runtime_state;
-- =====================================================================

CREATE TABLE IF NOT EXISTS `seo_runtime_state` (
  `state_key` VARCHAR(64) NOT NULL,
  `state_value` JSON NULL,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`state_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `seo_url_events` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `event_type` VARCHAR(32) NOT NULL,
  `slug` VARCHAR(255) NULL DEFAULT NULL,
  `url` VARCHAR(768) NULL DEFAULT NULL,
  `page_kind` VARCHAR(32) NULL DEFAULT NULL,
  `reason` VARCHAR(255) NULL DEFAULT NULL,
  `meaningful` TINYINT(1) NOT NULL DEFAULT 1,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_seo_url_events_created` (`created_at` DESC),
  KEY `idx_seo_url_events_type` (`event_type`, `created_at` DESC)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `seo_url_monitor` (
  `url` VARCHAR(768) NOT NULL,
  `slug` VARCHAR(255) NULL DEFAULT NULL,
  `page_kind` VARCHAR(32) NULL DEFAULT NULL,
  `in_sitemap` TINYINT(1) NOT NULL DEFAULT 0,
  `sitemap_lastmod` DATE NULL DEFAULT NULL,
  `indexing_api_type` VARCHAR(32) NULL DEFAULT NULL,
  `indexing_api_status` VARCHAR(32) NULL DEFAULT NULL,
  `indexing_api_at` DATETIME NULL DEFAULT NULL,
  `inspection_status` VARCHAR(64) NULL DEFAULT NULL,
  `inspection_category` VARCHAR(64) NOT NULL DEFAULT 'unknown_not_inspected',
  `inspection_coverage` VARCHAR(255) NULL DEFAULT NULL,
  `inspection_verdict` VARCHAR(64) NULL DEFAULT NULL,
  `inspection_last_crawl` DATETIME NULL DEFAULT NULL,
  `inspection_reason` VARCHAR(512) NULL DEFAULT NULL,
  `inspection_at` DATETIME NULL DEFAULT NULL,
  `google_indexed` TINYINT(1) NULL DEFAULT NULL,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`url`),
  KEY `idx_seo_url_monitor_category` (`inspection_category`),
  KEY `idx_seo_url_monitor_slug` (`slug`),
  KEY `idx_seo_url_monitor_sitemap` (`in_sitemap`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `seo_google_api_log` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `api_name` VARCHAR(64) NOT NULL,
  `operation` VARCHAR(64) NOT NULL,
  `url` VARCHAR(768) NULL DEFAULT NULL,
  `http_status` INT NULL DEFAULT NULL,
  `ok` TINYINT(1) NOT NULL DEFAULT 0,
  `error_message` VARCHAR(512) NULL DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_seo_google_api_log_created` (`created_at` DESC),
  KEY `idx_seo_google_api_log_api` (`api_name`, `created_at` DESC)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
