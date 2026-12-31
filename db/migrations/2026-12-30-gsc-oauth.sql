-- =====================================================================
-- Migration: Google Search Console OAuth 2.0 token storage
-- Date: 2026-12-30
-- Purpose: Persist encrypted Search Console refresh tokens and one-time
--          OAuth state values for the admin Connect flow.
--
-- Safety:
--   * Additive only — creates new tables.
--   * Does not alter pages, recruitments, GA4 data, or seo_* monitoring tables.
--   * Refresh tokens are stored only as authenticated ciphertext.
--   * Access tokens are never stored.
--
-- Rollback (safe while unused):
--   DROP TABLE IF EXISTS seo_gsc_oauth_state;
--   DROP TABLE IF EXISTS seo_gsc_oauth;
-- =====================================================================

CREATE TABLE IF NOT EXISTS `seo_gsc_oauth` (
  `id` TINYINT UNSIGNED NOT NULL,
  `google_account` VARCHAR(255) NULL DEFAULT NULL,
  `refresh_token_encrypted` TEXT NOT NULL,
  `scope` VARCHAR(255) NOT NULL,
  `token_type` VARCHAR(32) NULL DEFAULT NULL,
  `connected_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `last_refresh_at` DATETIME NULL DEFAULT NULL,
  `last_refresh_error` VARCHAR(512) NULL DEFAULT NULL,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `seo_gsc_oauth_state` (
  `state_hash` CHAR(64) NOT NULL,
  `session_id` VARCHAR(128) NOT NULL,
  `code_verifier_encrypted` TEXT NOT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `expires_at` DATETIME NOT NULL,
  PRIMARY KEY (`state_hash`),
  KEY `idx_seo_gsc_oauth_state_expires` (`expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
