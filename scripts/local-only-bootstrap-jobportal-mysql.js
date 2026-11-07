"use strict";

/**
 * LOCAL ONLY — bootstrap disposable MySQL datadir + jobportal schema for E2E.
 * Does NOT touch production. Do not run against remote hosts.
 */

const fs = require("fs");
const path = require("path");
const { spawn, execFileSync } = require("child_process");

const MYSQL_BIN = "C:\\Program Files\\MySQL\\MySQL Server 8.4\\bin";
const DATA_DIR = path.join("D:\\sarkari-suchna-india", ".local-mysql", "data");
const LOG_DIR = path.join("D:\\sarkari-suchna-india", ".local-mysql", "logs");
const PID_FILE = path.join("D:\\sarkari-suchna-india", ".local-mysql", "mysqld.pid");
const ERR_LOG = path.join(LOG_DIR, "error.log");
const ROOT = "D:\\sarkari-suchna-india";

function runMysql(sql, args = []) {
  const out = execFileSync(
    path.join(MYSQL_BIN, "mysql.exe"),
    ["-h", "127.0.0.1", "-P", "3306", "-u", "root", "--protocol=TCP", ...args, "-e", sql],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  );
  return out;
}

function runMysqlFile(filePath, database) {
  const sql = fs.readFileSync(filePath, "utf8");
  // Soften MariaDB-only collations for MySQL 8.4
  const patched = sql
    .replace(/utf8mb4_uca1400_ai_ci/gi, "utf8mb4_unicode_ci")
    .replace(/utf8mb4_uca1400_as_ci/gi, "utf8mb4_unicode_ci");
  execFileSync(
    path.join(MYSQL_BIN, "mysql.exe"),
    ["-h", "127.0.0.1", "-P", "3306", "-u", "root", "--protocol=TCP", database],
    {
      encoding: "utf8",
      input: patched,
      stdio: ["pipe", "pipe", "pipe"],
      maxBuffer: 20 * 1024 * 1024
    }
  );
}

function sleep(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    /* busy wait — local bootstrap only */
  }
}

function waitForMysql(timeoutMs = 60000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      runMysql("SELECT 1 AS ok;");
      return true;
    } catch {
      sleep(1000);
    }
  }
  throw new Error("MySQL did not become ready");
}

function ensureDirs() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(LOG_DIR, { recursive: true });
}

function initializeIfNeeded() {
  const marker = path.join(DATA_DIR, "mysql");
  if (fs.existsSync(marker)) {
    console.log("datadir already initialized");
    return;
  }
  console.log("initializing datadir (insecure root for local .env parity)...");
  execFileSync(
    path.join(MYSQL_BIN, "mysqld.exe"),
    [
      `--datadir=${DATA_DIR}`,
      "--initialize-insecure",
      `--log-error=${ERR_LOG}`,
      "--console"
    ],
    { stdio: "inherit" }
  );
}

function startMysqld() {
  try {
    runMysql("SELECT 1;");
    console.log("MySQL already accepting connections on 3306");
    return null;
  } catch {
    /* start */
  }
  console.log("starting mysqld...");
  const child = spawn(
    path.join(MYSQL_BIN, "mysqld.exe"),
    [
      `--datadir=${DATA_DIR}`,
      `--basedir=${path.dirname(MYSQL_BIN)}`,
      "--port=3306",
      "--bind-address=127.0.0.1",
      `--log-error=${ERR_LOG}`,
      `--pid-file=${PID_FILE}`,
      "--mysqlx=0"
    ],
    {
      detached: true,
      stdio: "ignore",
      windowsHide: true
    }
  );
  child.unref();
  fs.writeFileSync(
    path.join("D:\\sarkari-suchna-india", ".local-mysql", "mysqld.spawn.json"),
    JSON.stringify({ pid: child.pid, startedAt: new Date().toISOString() }, null, 2)
  );
  waitForMysql();
  console.log("MySQL ready");
  return child.pid;
}

function applySchema() {
  console.log("creating database jobportal...");
  runMysql(
    "CREATE DATABASE IF NOT EXISTS jobportal CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
  );

  // Base tables from migrations (order matters)
  const migrations = [
    "db/migrations/2026-07-13-recruitments.sql",
    "db/migrations/2026-07-13-recruitment-events.sql",
    "db/migrations/2026-06-27-generator-drafts.sql",
    "db/migrations/2026-07-13-add-generator-drafts-recruitment-linkage.sql"
  ];

  for (const rel of migrations) {
    const full = path.join(ROOT, rel);
    console.log("apply", rel);
    try {
      runMysqlFile(full, "jobportal");
    } catch (err) {
      const msg = String(err.stderr || err.message || err);
      if (/already exists|Duplicate/i.test(msg)) {
        console.log("  skip (already applied)");
      } else {
        throw err;
      }
    }
  }

  // monitored_sites + updates (minimal, for review-queue FK)
  console.log("ensure monitored_sites + updates...");
  runMysql(
    `
CREATE TABLE IF NOT EXISTS monitored_sites (
  id INT NOT NULL AUTO_INCREMENT,
  name VARCHAR(255) NOT NULL,
  url TEXT NOT NULL,
  selector VARCHAR(255) NOT NULL DEFAULT 'a',
  base_url TEXT NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  last_content TEXT NULL,
  last_alert_at DATETIME NULL,
  fail_count INT NOT NULL DEFAULT 0,
  broken TINYINT(1) NOT NULL DEFAULT 0,
  priority INT NOT NULL DEFAULT 1,
  next_retry_at DATETIME NULL,
  pre_disable_warned TINYINT(1) NOT NULL DEFAULT 0,
  restored_at DATETIME NULL,
  last_checked_at DATETIME NULL,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS updates (
  id INT NOT NULL AUTO_INCREMENT,
  site_id INT NOT NULL,
  title VARCHAR(500) NULL,
  link VARCHAR(2000) NULL,
  document_hash VARCHAR(64) NULL,
  supersedes_update_id INT NULL,
  recruitment_id BIGINT UNSIGNED NULL,
  recruitment_event_id BIGINT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_updates_site_id (site_id),
  CONSTRAINT fk_updates_site FOREIGN KEY (site_id) REFERENCES monitored_sites (id)
    ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
`,
    ["jobportal"]
  );

  console.log("apply review queue...");
  try {
    runMysqlFile(path.join(ROOT, "db/migrations/2026-07-13-recruitment-review-queue.sql"), "jobportal");
  } catch (err) {
    const msg = String(err.stderr || err.message || err);
    if (!/already exists|Duplicate/i.test(msg)) throw err;
  }
  try {
    runMysqlFile(
      path.join(ROOT, "db/migrations/2026-07-14-recruitment-review-queue-persistence.sql"),
      "jobportal"
    );
  } catch (err) {
    const msg = String(err.stderr || err.message || err);
    if (!/Duplicate|already|Unknown column/i.test(msg)) {
      console.warn("review persistence migration warn:", msg.slice(0, 300));
    }
  }

  // Full pages parity AFTER recruitments/events exist
  console.log("apply pages generator parity (local-only)...");
  runMysqlFile(path.join(ROOT, "db/local-only/restore-pages-generator-parity.sql"), "jobportal");

  // needs_matching enum
  console.log("extend review_status for needs_matching...");
  try {
    runMysql(
      `ALTER TABLE recruitment_review_queue
        MODIFY COLUMN review_status ENUM(
          'pending','resolved','dismissed','under_review','approved','rejected','frozen','needs_matching'
        ) NOT NULL DEFAULT 'pending';`,
      ["jobportal"]
    );
  } catch (err) {
    console.warn("enum alter warn:", String(err.stderr || err.message).slice(0, 200));
  }

  // Smoke
  const tables = runMysql("SHOW TABLES;", ["jobportal"]);
  console.log(tables);
  console.log("bootstrap complete");
}

function main() {
  ensureDirs();
  initializeIfNeeded();
  startMysqld();
  applySchema();
}

main();
