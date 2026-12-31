"use strict";

/**
 * LOCAL-ONLY helpers for one-command development bootstrap.
 * Never connect to remote/production hosts. Never DROP/TRUNCATE.
 */

const fs = require("fs");
const net = require("net");
const path = require("path");
const { spawn, execFileSync, execSync } = require("child_process");
const mysql = require("mysql2/promise");
const { startWatchedServer } = require("./devServerWatch");

const ROOT = path.resolve(__dirname, "..", "..");
const LOCAL_MYSQL_DIR = path.join(ROOT, ".local-mysql");
const DATA_DIR = path.join(LOCAL_MYSQL_DIR, "data");
const LOG_DIR = path.join(LOCAL_MYSQL_DIR, "logs");
const PID_FILE = path.join(LOCAL_MYSQL_DIR, "mysqld.pid");
const ERR_LOG = path.join(LOG_DIR, "error.log");
const SPAWN_META = path.join(LOCAL_MYSQL_DIR, "mysqld.spawn.json");
const MIGRATION_ORDER_FILE = path.join(ROOT, "db", "migrations", "MIGRATION_ORDER.txt");
const LEDGER_TABLE = "local_schema_migrations";

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

function log(message) {
  console.log(`[LOCAL] ${message}`);
}

function fail(reason, action) {
  const err = new Error(action ? `${reason}\n[LOCAL] Fix: ${action}` : reason);
  err.code = "LOCAL_DEV_BOOTSTRAP_FAILED";
  throw err;
}

function cleanEnvValue(value) {
  return String(value || "")
    .replace(/\s+#.*$/, "")
    .trim();
}

function loadDotEnv() {
  require("dotenv").config({ path: path.join(ROOT, ".env") });
}

function getDbConfig() {
  return {
    host: cleanEnvValue(process.env.DB_HOST) || "127.0.0.1",
    port: parseInt(cleanEnvValue(process.env.DB_PORT) || "3306", 10),
    user: cleanEnvValue(process.env.DB_USER) || "root",
    password: String(cleanEnvValue(process.env.DB_PASSWORD || process.env.DB_PASS) || ""),
    database: cleanEnvValue(process.env.DB_NAME) || "jobportal"
  };
}

function assertLocalSafeEnv(cfg = getDbConfig()) {
  const nodeEnv = cleanEnvValue(process.env.NODE_ENV) || "development";
  if (nodeEnv === "production") {
    fail(
      "Refusing local bootstrap: NODE_ENV=production.",
      "Use NODE_ENV=development for local startup (npm run dev)."
    );
  }

  const host = String(cfg.host || "").toLowerCase();
  if (!LOCAL_HOSTS.has(host)) {
    fail(
      `Refusing local bootstrap: DB_HOST=${cfg.host} is not localhost.`,
      "Set DB_HOST=127.0.0.1 in local .env. Production/VPS must not be used."
    );
  }

  if (String(cfg.database || "").toLowerCase() !== "jobportal") {
    fail(
      `Refusing local bootstrap: DB_NAME=${cfg.database} (expected jobportal).`,
      "Set DB_NAME=jobportal in local .env."
    );
  }

  if (cfg.port !== 3306) {
    fail(
      `Refusing local bootstrap: DB_PORT=${cfg.port} (expected 3306 for .local-mysql).`,
      "Set DB_PORT=3306 for the project local MySQL instance."
    );
  }

  // Hard abort on obvious remote/VPS markers in env (never print secrets).
  const siteUrl = cleanEnvValue(process.env.SITE_URL).toLowerCase();
  if (
    siteUrl &&
    !/localhost|127\.0\.0\.1|example\.com/.test(siteUrl) &&
    /sarkarisuchna|production|vps|\.in\b|\.com\b/.test(siteUrl) &&
    process.env.LOCAL_DEV_ALLOW_REMOTE_SITE_URL !== "1"
  ) {
    // SITE_URL alone is not a DB target; warn but do not block local DB work.
    log(`Note: SITE_URL looks non-local (${siteUrl}). DB target remains ${cfg.host}/${cfg.database}.`);
  }
}

function pathExists(p) {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

function resolveMysqlBinDir() {
  const candidates = [];
  const envDir = cleanEnvValue(process.env.MYSQL_BIN_DIR || process.env.MYSQL_HOME);
  if (envDir) {
    candidates.push(envDir);
    candidates.push(path.join(envDir, "bin"));
  }

  candidates.push(
    "C:\\Program Files\\MySQL\\MySQL Server 8.4\\bin",
    "C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin",
    "C:\\Program Files\\MySQL\\MySQL Server 9.0\\bin",
    "C:\\Program Files\\MySQL\\MySQL Server 5.7\\bin",
    "/usr/sbin",
    "/usr/bin",
    "/usr/local/mysql/bin"
  );

  try {
    const which = process.platform === "win32" ? "where mysqld" : "command -v mysqld";
    const out = execSync(which, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)[0];
    if (out) candidates.unshift(path.dirname(out));
  } catch {
    /* ignore */
  }

  for (const dir of candidates) {
    if (!dir) continue;
    const mysqld = path.join(dir, process.platform === "win32" ? "mysqld.exe" : "mysqld");
    const mysql = path.join(dir, process.platform === "win32" ? "mysql.exe" : "mysql");
    if (pathExists(mysqld) && pathExists(mysql)) {
      return dir;
    }
  }

  fail(
    "MySQL executable not found (mysqld/mysql).",
    "Install MySQL Server locally, or set MYSQL_BIN_DIR to the bin folder (e.g. C:\\Program Files\\MySQL\\MySQL Server 8.4\\bin)."
  );
}

function mysqlCli(binDir) {
  return path.join(binDir, process.platform === "win32" ? "mysql.exe" : "mysql");
}

function mysqldCli(binDir) {
  return path.join(binDir, process.platform === "win32" ? "mysqld.exe" : "mysqld");
}

function sleepSync(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    /* busy wait — local bootstrap only */
  }
}

function tryMysqlPing(binDir, cfg) {
  const args = [
    "-h",
    cfg.host,
    "-P",
    String(cfg.port),
    "-u",
    cfg.user,
    "--protocol=TCP",
    "-e",
    "SELECT 1 AS ok;"
  ];
  if (cfg.password) {
    args.splice(6, 0, `-p${cfg.password}`);
  }
  execFileSync(mysqlCli(binDir), args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, MYSQL_PWD: cfg.password || "" }
  });
}

function isMysqlAccepting(binDir, cfg) {
  try {
    tryMysqlPing(binDir, cfg);
    return true;
  } catch {
    return false;
  }
}

function ensureDirs() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(LOG_DIR, { recursive: true });
}

function datadirInitialized() {
  return pathExists(path.join(DATA_DIR, "mysql"));
}

function initializeDatadirIfNeeded(binDir) {
  if (datadirInitialized()) {
    return false;
  }
  ensureDirs();
  log("Initializing local MySQL datadir (.local-mysql/data) — first-time only...");
  execFileSync(
    mysqldCli(binDir),
    [
      `--datadir=${DATA_DIR}`,
      "--initialize-insecure",
      `--log-error=${ERR_LOG}`,
      "--console"
    ],
    { stdio: "inherit" }
  );
  return true;
}

function startMysqld(binDir) {
  ensureDirs();
  const basedir = path.dirname(binDir);
  const child = spawn(
    mysqldCli(binDir),
    [
      `--datadir=${DATA_DIR}`,
      `--basedir=${basedir}`,
      "--port=3306",
      "--bind-address=127.0.0.1",
      `--log-error=${ERR_LOG}`,
      `--pid-file=${PID_FILE}`,
      "--mysqlx=0"
    ],
    {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      cwd: ROOT
    }
  );
  child.unref();
  fs.writeFileSync(
    SPAWN_META,
    JSON.stringify(
      {
        pid: child.pid,
        startedAt: new Date().toISOString(),
        binDir,
        dataDir: DATA_DIR
      },
      null,
      2
    )
  );
  return child.pid;
}

function waitForMysql(binDir, cfg, timeoutMs = 90000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (isMysqlAccepting(binDir, cfg)) {
      return true;
    }
    sleepSync(1000);
  }
  let tail = "";
  try {
    if (pathExists(ERR_LOG)) {
      const lines = fs.readFileSync(ERR_LOG, "utf8").split(/\r?\n/);
      tail = lines.slice(-20).join("\n");
    }
  } catch {
    /* ignore */
  }
  fail(
    `MySQL did not become ready on ${cfg.host}:${cfg.port} within ${timeoutMs}ms.${
      tail ? `\n[LOCAL] error.log tail:\n${tail}` : ""
    }`,
    "Check .local-mysql/logs/error.log. Ensure port 3306 is free and MYSQL_BIN_DIR points at a valid MySQL install."
  );
}

async function ensureLocalMysqlRunning(options = {}) {
  const cfg = options.cfg || getDbConfig();
  assertLocalSafeEnv(cfg);
  const binDir = resolveMysqlBinDir();
  log(`MySQL binaries: ${binDir}`);

  if (!pathExists(LOCAL_MYSQL_DIR)) {
    fail(
      "Project local MySQL datadir folder .local-mysql/ is missing.",
      "Create it by running: node scripts/local-only-bootstrap-jobportal-mysql.js (first-time only), or let this bootstrap initialize an empty datadir."
    );
  }

  initializeDatadirIfNeeded(binDir);

  if (isMysqlAccepting(binDir, cfg)) {
    log(`MySQL ready on ${cfg.host}:${cfg.port}`);
    return { binDir, cfg, started: false };
  }

  log("Starting MySQL...");
  const pid = startMysqld(binDir);
  log(`MySQL process starting (pid ${pid})...`);
  waitForMysql(binDir, cfg, options.timeoutMs || 90000);
  log(`MySQL ready on ${cfg.host}:${cfg.port}`);
  return { binDir, cfg, started: true, pid };
}

async function openConnection(cfg, { withDatabase = true } = {}) {
  return mysql.createConnection({
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    password: cfg.password,
    database: withDatabase ? cfg.database : undefined,
    multipleStatements: true,
    charset: "utf8mb4",
    connectTimeout: 10000
  });
}

async function tableExists(conn, tableName, schema = null) {
  const [rows] = await conn.query(
    `SELECT 1 AS ok FROM information_schema.tables
     WHERE table_schema = COALESCE(?, DATABASE()) AND table_name = ? LIMIT 1`,
    [schema, tableName]
  );
  return Array.isArray(rows) && rows.length > 0;
}

async function columnExists(conn, tableName, columnName) {
  const [rows] = await conn.query(
    `SELECT 1 AS ok FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ? LIMIT 1`,
    [tableName, columnName]
  );
  return Array.isArray(rows) && rows.length > 0;
}

async function enumIncludes(conn, tableName, columnName, value) {
  const [rows] = await conn.query(
    `SELECT COLUMN_TYPE AS columnType
     FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?
     LIMIT 1`,
    [tableName, columnName]
  );
  const type = rows && rows[0] && (rows[0].columnType || rows[0].COLUMN_TYPE);
  return String(type || "").includes(`'${value}'`);
}

function softenSql(sql) {
  return String(sql || "")
    .replace(/utf8mb4_uca1400_ai_ci/gi, "utf8mb4_unicode_ci")
    .replace(/utf8mb4_uca1400_as_ci/gi, "utf8mb4_unicode_ci");
}

function stripSqlComments(sql) {
  return String(sql || "")
    .replace(/\/\*[\s\S]*?\*\//g, "\n")
    .replace(/--[^\n]*/g, "\n");
}

function assertSqlIsNonDestructive(sql, fileLabel) {
  const body = stripSqlComments(sql);
  const dangerous =
    /\bDROP\s+DATABASE\b/i.test(body) ||
    /\bDROP\s+TABLE\b/i.test(body) ||
    /\bTRUNCATE\b/i.test(body) ||
    /\bDROP\s+SCHEMA\b/i.test(body);
  if (dangerous) {
    fail(
      `Refusing to run destructive SQL from ${fileLabel}.`,
      "Local bootstrap only applies additive migrations. Remove DROP/TRUNCATE statements or use a safe CREATE IF NOT EXISTS path."
    );
  }
}

async function runSqlFile(conn, relativePath) {
  const full = path.join(ROOT, relativePath);
  if (!pathExists(full)) {
    fail(`Migration file missing: ${relativePath}`, `Restore ${relativePath} from the repo.`);
  }
  const raw = fs.readFileSync(full, "utf8");
  assertSqlIsNonDestructive(raw, relativePath);
  const sql = softenSql(raw);
  try {
    await conn.query(sql);
  } catch (err) {
    const msg = String(err && err.message ? err.message : err);
    const code = err && err.code;
    if (
      code === "ER_TABLE_EXISTS_ERROR" ||
      code === "ER_DUP_FIELDNAME" ||
      code === "ER_DUP_KEYNAME" ||
      code === "ER_FK_DUP_NAME" ||
      /already exists|Duplicate column|Duplicate key|Duplicate foreign key/i.test(msg)
    ) {
      return { skippedDuplicate: true };
    }
    throw err;
  }
  return { skippedDuplicate: false };
}

async function ensureLedger(conn) {
  await conn.query(
    `CREATE TABLE IF NOT EXISTS \`${LEDGER_TABLE}\` (
      \`id\` VARCHAR(255) NOT NULL,
      \`applied_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      \`source\` VARCHAR(64) NOT NULL DEFAULT 'local-dev-bootstrap',
      PRIMARY KEY (\`id\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
  );
}

async function ledgerHas(conn, id) {
  const [rows] = await conn.query(`SELECT 1 AS ok FROM \`${LEDGER_TABLE}\` WHERE id = ? LIMIT 1`, [id]);
  return Array.isArray(rows) && rows.length > 0;
}

async function ledgerMark(conn, id) {
  await conn.query(
    `INSERT IGNORE INTO \`${LEDGER_TABLE}\` (id, source) VALUES (?, 'local-dev-bootstrap')`,
    [id]
  );
}

async function ensureJobportalDatabase(cfg) {
  const conn = await openConnection(cfg, { withDatabase: false });
  try {
    const [rows] = await conn.query(
      `SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?`,
      [cfg.database]
    );
    if (!rows.length) {
      log(`Database ${cfg.database} missing — creating (local-only)...`);
      await conn.query(
        `CREATE DATABASE IF NOT EXISTS \`${cfg.database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
      );
      log(`Database ${cfg.database} created`);
      return { created: true };
    }
    log(`Database ${cfg.database} ready`);
    return { created: false };
  } finally {
    await conn.end();
  }
}

async function ensureMonitoringBaseTables(conn) {
  await conn.query(`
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
  purpose VARCHAR(64) NULL,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

  await conn.query(`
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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
}

async function ensurePagesBaseTable(conn) {
  if (await tableExists(conn, "pages")) {
    return { created: false };
  }
  // Additive CREATE only — never DROP. Mirrors db/local-only/restore-pages-generator-parity.sql shape
  // without its destructive DROP TABLE.
  await conn.query(`
CREATE TABLE IF NOT EXISTS \`pages\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`title\` varchar(500) NOT NULL DEFAULT '',
  \`slug\` varchar(255) NOT NULL,
  \`status\` varchar(64) DEFAULT NULL,
  \`badges\` json DEFAULT NULL,
  \`category\` varchar(255) DEFAULT NULL,
  \`qualification\` varchar(128) DEFAULT NULL,
  \`state\` varchar(128) DEFAULT NULL,
  \`department\` varchar(128) DEFAULT NULL,
  \`post_name\` varchar(512) DEFAULT NULL,
  \`total_posts\` varchar(64) DEFAULT NULL,
  \`advertisement_no\` varchar(128) DEFAULT NULL,
  \`last_date\` date DEFAULT NULL,
  \`content\` longtext DEFAULT NULL,
  \`raw_text\` longtext DEFAULT NULL,
  \`position\` varchar(32) DEFAULT 'normal',
  \`small_box_slot\` tinyint unsigned DEFAULT NULL,
  \`breaking\` tinyint(1) NOT NULL DEFAULT 0,
  \`breaking_order\` int NOT NULL DEFAULT 0,
  \`featured\` tinyint(1) NOT NULL DEFAULT 0,
  \`featured_order\` int NOT NULL DEFAULT 0,
  \`event_time\` datetime DEFAULT NULL,
  \`views\` int unsigned NOT NULL DEFAULT 0,
  \`deleted\` tinyint(1) NOT NULL DEFAULT 0,
  \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`updated_at\` datetime DEFAULT NULL,
  \`content_updated_at\` datetime DEFAULT NULL,
  \`recruitment_id\` bigint unsigned DEFAULT NULL,
  \`recruitment_event_id\` bigint unsigned DEFAULT NULL,
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`idx_pages_slug\` (\`slug\`),
  KEY \`idx_pages_deleted\` (\`deleted\`),
  KEY \`idx_pages_small_box_slot\` (\`deleted\`, \`small_box_slot\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  return { created: true };
}

function buildMigrationPlan() {
  // Dependency-aware ordered list (MIGRATION_ORDER.txt + required local follow-ups).
  return [
    {
      id: "2026-05-09-add-pages-badges.sql",
      file: "db/migrations/2026-05-09-add-pages-badges.sql",
      isApplied: (c) => columnExists(c, "pages", "badges")
    },
    {
      id: "2026-05-16-content-imports.sql",
      file: "db/migrations/2026-05-16-content-imports.sql",
      isApplied: (c) => tableExists(c, "content_imports")
    },
    {
      id: "2026-06-06-add-pages-updated-at.sql",
      file: "db/migrations/2026-06-06-add-pages-updated-at.sql",
      isApplied: (c) => columnExists(c, "pages", "updated_at")
    },
    {
      id: "2026-06-08-add-pages-small-box-slot.sql",
      file: "db/migrations/2026-06-08-add-pages-small-box-slot.sql",
      isApplied: (c) => columnExists(c, "pages", "small_box_slot")
    },
    {
      id: "2026-06-14-add-pages-content-updated-at.sql",
      file: "db/migrations/2026-06-14-add-pages-content-updated-at.sql",
      isApplied: (c) => columnExists(c, "pages", "content_updated_at")
    },
    {
      id: "2026-06-21-small-box-slots-1-8.sql",
      file: "db/migrations/2026-06-21-small-box-slots-1-8.sql",
      // Comment/check-only style migration — treat as applied when small_box_slot exists.
      isApplied: (c) => columnExists(c, "pages", "small_box_slot"),
      optionalRun: true
    },
    {
      id: "2026-06-26-add-pages-advertisement-no.sql",
      file: "db/migrations/2026-06-26-add-pages-advertisement-no.sql",
      isApplied: (c) => columnExists(c, "pages", "advertisement_no")
    },
    {
      id: "2026-06-27-generator-drafts.sql",
      file: "db/migrations/2026-06-27-generator-drafts.sql",
      isApplied: (c) => tableExists(c, "generator_drafts")
    },
    {
      id: "2026-07-13-recruitments.sql",
      file: "db/migrations/2026-07-13-recruitments.sql",
      isApplied: (c) => tableExists(c, "recruitments")
    },
    {
      id: "2026-07-13-recruitment-events.sql",
      file: "db/migrations/2026-07-13-recruitment-events.sql",
      isApplied: (c) => tableExists(c, "recruitment_events")
    },
    {
      id: "2026-07-13-recruitment-review-queue.sql",
      file: "db/migrations/2026-07-13-recruitment-review-queue.sql",
      isApplied: (c) => tableExists(c, "recruitment_review_queue"),
      before: async (c) => {
        await ensureMonitoringBaseTables(c);
      }
    },
    {
      id: "2026-07-13-add-pages-recruitment-linkage.sql",
      file: "db/migrations/2026-07-13-add-pages-recruitment-linkage.sql",
      isApplied: async (c) =>
        (await columnExists(c, "pages", "recruitment_id")) &&
        (await columnExists(c, "pages", "recruitment_event_id")),
      apply: async (c) => addNullableLinkageColumns(c, "pages")
    },
    {
      id: "2026-07-13-add-updates-recruitment-linkage.sql",
      file: "db/migrations/2026-07-13-add-updates-recruitment-linkage.sql",
      isApplied: async (c) =>
        (await columnExists(c, "updates", "recruitment_id")) &&
        (await columnExists(c, "updates", "recruitment_event_id")),
      apply: async (c) => addNullableLinkageColumns(c, "updates")
    },
    {
      id: "2026-07-13-add-generator-drafts-recruitment-linkage.sql",
      file: "db/migrations/2026-07-13-add-generator-drafts-recruitment-linkage.sql",
      isApplied: async (c) =>
        (await columnExists(c, "generator_drafts", "recruitment_id")) &&
        (await columnExists(c, "generator_drafts", "recruitment_event_id")),
      apply: async (c) => addNullableLinkageColumns(c, "generator_drafts")
    },
    {
      id: "2026-07-14-recruitment-review-queue-persistence.sql",
      file: "db/migrations/2026-07-14-recruitment-review-queue-persistence.sql",
      isApplied: async (c) =>
        (await columnExists(c, "recruitment_review_queue", "event_type")) &&
        (await columnExists(c, "recruitment_review_queue", "decision")) &&
        (await columnExists(c, "recruitment_review_queue", "notes")),
      apply: applyReviewQueuePersistence
    },
    {
      id: "2026-07-20-amp4a2-enterprise-persistence.sql",
      file: "db/migrations/2026-07-20-amp4a2-enterprise-persistence.sql",
      isApplied: (c) => tableExists(c, "automation_workflows")
    },
    {
      id: "2026-08-16-pages-title-varchar-500.sql",
      file: "db/migrations/2026-08-16-pages-title-varchar-500.sql",
      isApplied: async (c) => {
        const [rows] = await c.query(
          `SELECT CHARACTER_MAXIMUM_LENGTH AS len
           FROM information_schema.columns
           WHERE table_schema = DATABASE() AND table_name = 'pages' AND column_name = 'title'
           LIMIT 1`
        );
        return rows.length > 0 && Number(rows[0].len) >= 500;
      }
    },
    {
      id: "2026-08-25-recruitment-lifecycle-safety.sql",
      file: "db/migrations/2026-08-25-recruitment-lifecycle-safety.sql",
      isApplied: async (c) =>
        (await columnExists(c, "updates", "document_hash")) &&
        (await columnExists(c, "updates", "supersedes_update_id")) &&
        (await enumIncludes(c, "recruitment_review_queue", "review_status", "needs_matching")),
      apply: applyLifecycleSafety
    },
    {
      id: "2026-12-14-history-preserving-delete-fk.sql",
      file: "db/migrations/2026-12-14-history-preserving-delete-fk.sql",
      isApplied: (c) => historyPreservingForeignKeysApplied(c),
      apply: applyHistoryPreservingForeignKeys
    },
    {
      id: "2026-12-15-recruitment-trash.sql",
      file: "db/migrations/2026-12-15-recruitment-trash.sql",
      isApplied: (c) => tableExists(c, "recruitment_trash")
    },
    {
      id: "2026-12-16-recruitment-source-documents.sql",
      file: "db/migrations/2026-12-16-recruitment-source-documents.sql",
      isApplied: (c) => tableExists(c, "recruitment_source_documents")
    },
    {
      id: "2026-12-25-add-pages-featured.sql",
      file: "db/migrations/2026-12-25-add-pages-featured.sql",
      isApplied: async (c) =>
        (await columnExists(c, "pages", "featured")) &&
        (await columnExists(c, "pages", "featured_order"))
    },
    {
      id: "2026-12-27-dv-medical-joining-result-section.sql",
      file: "db/migrations/2026-12-27-dv-medical-joining-result-section.sql",
      isApplied: async (c) => {
        if (!(await tableExists(c, "recruitment_events")) || !(await columnExists(c, "pages", "recruitment_id"))) return true;
        const [rows] = await c.query(
          `SELECT 1 AS n
           FROM pages p
           INNER JOIN recruitment_events e
             ON e.recruitment_id = p.recruitment_id AND e.status = 'active'
           WHERE p.deleted = 0
             AND p.recruitment_id IS NOT NULL
             AND LOWER(TRIM(p.status)) = 'document'
             AND LOWER(TRIM(e.event_type)) IN ('dv', 'medical', 'joining')
           LIMIT 1`
        );
        return !rows.length;
      }
    },
    {
      id: "2026-12-30-seo-monitoring.sql",
      file: "db/migrations/2026-12-30-seo-monitoring.sql",
      isApplied: async (c) =>
        (await tableExists(c, "seo_runtime_state")) &&
        (await tableExists(c, "seo_url_events")) &&
        (await tableExists(c, "seo_url_monitor")) &&
        (await tableExists(c, "seo_google_api_log"))
    },
    {
      id: "2026-12-30-gsc-oauth.sql",
      file: "db/migrations/2026-12-30-gsc-oauth.sql",
      isApplied: async (c) => (await tableExists(c, "seo_gsc_oauth")) && (await tableExists(c, "seo_gsc_oauth_state"))
    }
  ];
}

const HISTORY_PRESERVING_FOREIGN_KEYS = [
  { table: "pages", column: "recruitment_id", referencedTable: "recruitments", name: "fk_pages_recruitment" },
  { table: "generator_drafts", column: "recruitment_id", referencedTable: "recruitments", name: "fk_generator_drafts_recruitment" },
  { table: "updates", column: "recruitment_id", referencedTable: "recruitments", name: "fk_updates_recruitment" },
  { table: "recruitment_review_queue", column: "recruitment_id", referencedTable: "recruitments", name: "fk_recruitment_review_queue_recruitment" },
  { table: "recruitment_review_queue", column: "update_id", referencedTable: "updates", name: "fk_recruitment_review_queue_update" }
];

async function foreignKeyDeleteRule(conn, tableName, columnName, referencedTable) {
  const [rows] = await conn.query(
    `SELECT k.CONSTRAINT_NAME AS name, r.DELETE_RULE AS deleteRule
     FROM information_schema.KEY_COLUMN_USAGE k
     JOIN information_schema.REFERENTIAL_CONSTRAINTS r
       ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA
      AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
      AND r.TABLE_NAME = k.TABLE_NAME
     WHERE k.TABLE_SCHEMA = DATABASE()
       AND k.TABLE_NAME = ?
       AND k.COLUMN_NAME = ?
       AND k.REFERENCED_TABLE_NAME = ?`,
    [tableName, columnName, referencedTable]
  );
  return rows || [];
}

async function historyPreservingForeignKeysApplied(conn) {
  for (const spec of HISTORY_PRESERVING_FOREIGN_KEYS) {
    if (!(await tableExists(conn, spec.table)) || !(await columnExists(conn, spec.table, spec.column))) continue;
    const rules = await foreignKeyDeleteRule(conn, spec.table, spec.column, spec.referencedTable);
    if (!rules.length || rules.some((row) => String(row.deleteRule || "").toUpperCase() !== "RESTRICT")) return false;
  }
  return true;
}

/** Parent delete must fail while a child still names it. Event links stay ON DELETE SET NULL. */
async function applyHistoryPreservingForeignKeys(conn) {
  for (const spec of HISTORY_PRESERVING_FOREIGN_KEYS) {
    if (!(await tableExists(conn, spec.table)) || !(await columnExists(conn, spec.table, spec.column))) continue;
    if (!(await tableExists(conn, spec.referencedTable))) continue;
    const rules = await foreignKeyDeleteRule(conn, spec.table, spec.column, spec.referencedTable);
    const pending = rules.filter((row) => String(row.deleteRule || "").toUpperCase() !== "RESTRICT");
    for (const row of pending) {
      await conn.query(`ALTER TABLE \`${spec.table}\` DROP FOREIGN KEY \`${row.name}\``);
    }
    const after = await foreignKeyDeleteRule(conn, spec.table, spec.column, spec.referencedTable);
    if (after.some((row) => String(row.deleteRule || "").toUpperCase() === "RESTRICT")) continue;
    await conn.query(
      `ALTER TABLE \`${spec.table}\`
       ADD CONSTRAINT \`${spec.name}\`
       FOREIGN KEY (\`${spec.column}\`) REFERENCES \`${spec.referencedTable}\` (\`id\`)
       ON DELETE RESTRICT ON UPDATE CASCADE`
    );
  }
}

async function addNullableLinkageColumns(conn, tableName) {
  if (!(await columnExists(conn, tableName, "recruitment_id"))) {
    await conn.query(
      `ALTER TABLE \`${tableName}\` ADD COLUMN \`recruitment_id\` BIGINT UNSIGNED NULL DEFAULT NULL`
    );
  }
  if (!(await columnExists(conn, tableName, "recruitment_event_id"))) {
    await conn.query(
      `ALTER TABLE \`${tableName}\` ADD COLUMN \`recruitment_event_id\` BIGINT UNSIGNED NULL DEFAULT NULL`
    );
  }
  // Indexes / FKs are best-effort additive; duplicates are ignored.
  const indexAttempts = [
    `CREATE INDEX \`idx_${tableName}_recruitment_id\` ON \`${tableName}\` (\`recruitment_id\`)`,
    `CREATE INDEX \`idx_${tableName}_recruitment_event_id\` ON \`${tableName}\` (\`recruitment_event_id\`)`
  ];
  for (const sql of indexAttempts) {
    try {
      await conn.query(sql);
    } catch (err) {
      if (err.code !== "ER_DUP_KEYNAME") throw err;
    }
  }
  if (await tableExists(conn, "recruitments")) {
    try {
      await conn.query(
        `ALTER TABLE \`${tableName}\`
         ADD CONSTRAINT \`fk_${tableName}_recruitment\`
         FOREIGN KEY (\`recruitment_id\`) REFERENCES \`recruitments\` (\`id\`)
         ON DELETE RESTRICT ON UPDATE CASCADE`
      );
    } catch (err) {
      if (err.code !== "ER_FK_DUP_NAME" && err.code !== "ER_DUP_KEYNAME") {
        // Constraint may already exist under another name — ignore duplicate FK errors.
        if (!/Duplicate|already exists/i.test(String(err.message || ""))) throw err;
      }
    }
  }
  if (await tableExists(conn, "recruitment_events")) {
    try {
      await conn.query(
        `ALTER TABLE \`${tableName}\`
         ADD CONSTRAINT \`fk_${tableName}_recruitment_event\`
         FOREIGN KEY (\`recruitment_event_id\`) REFERENCES \`recruitment_events\` (\`id\`)
         ON DELETE SET NULL ON UPDATE CASCADE`
      );
    } catch (err) {
      if (err.code !== "ER_FK_DUP_NAME" && err.code !== "ER_DUP_KEYNAME") {
        if (!/Duplicate|already exists/i.test(String(err.message || ""))) throw err;
      }
    }
  }
}

async function applyReviewQueuePersistence(conn) {
  if (!(await tableExists(conn, "recruitment_review_queue"))) {
    fail(
      "Cannot apply Phase 27 persistence: recruitment_review_queue missing.",
      "Apply db/migrations/2026-07-13-recruitment-review-queue.sql first."
    );
  }

  // Expand enum (idempotent MODIFY).
  await conn.query(
    `ALTER TABLE recruitment_review_queue
     MODIFY COLUMN review_status ENUM(
       'pending','resolved','dismissed','under_review','approved','rejected','frozen'
     ) NOT NULL DEFAULT 'pending'`
  );

  const statements = [
    ["event_type", "ADD COLUMN event_type VARCHAR(64) NULL DEFAULT NULL AFTER recruitment_event_id"],
    ["match_result_json", "ADD COLUMN match_result_json JSON NULL DEFAULT NULL AFTER event_type"],
    ["confidence", "ADD COLUMN confidence VARCHAR(16) NULL DEFAULT NULL AFTER match_result_json"],
    ["source_url", "ADD COLUMN source_url VARCHAR(2000) NULL DEFAULT NULL AFTER confidence"],
    ["title", "ADD COLUMN title VARCHAR(500) NULL DEFAULT NULL AFTER source_url"],
    ["raw_notice_json", "ADD COLUMN raw_notice_json JSON NULL DEFAULT NULL AFTER title"],
    [
      "normalized_notice_json",
      "ADD COLUMN normalized_notice_json JSON NULL DEFAULT NULL AFTER raw_notice_json"
    ],
    [
      "processor_output_json",
      "ADD COLUMN processor_output_json JSON NULL DEFAULT NULL AFTER normalized_notice_json"
    ],
    ["decision", "ADD COLUMN decision VARCHAR(32) NULL DEFAULT 'none' AFTER review_status"],
    ["notes", "ADD COLUMN notes TEXT NULL DEFAULT NULL AFTER decision"]
  ];

  for (const [column, fragment] of statements) {
    if (await columnExists(conn, "recruitment_review_queue", column)) continue;
    await conn.query(`ALTER TABLE recruitment_review_queue ${fragment}`);
  }
}

async function applyLifecycleSafety(conn) {
  if (await tableExists(conn, "recruitment_review_queue")) {
    if (!(await enumIncludes(conn, "recruitment_review_queue", "review_status", "needs_matching"))) {
      await conn.query(
        `ALTER TABLE recruitment_review_queue
         MODIFY COLUMN review_status ENUM(
           'pending','resolved','dismissed','under_review','approved','rejected','frozen','needs_matching'
         ) NOT NULL DEFAULT 'pending'`
      );
    }
  }
  if (await tableExists(conn, "updates")) {
    if (!(await columnExists(conn, "updates", "document_hash"))) {
      await conn.query(
        "ALTER TABLE updates ADD COLUMN document_hash VARCHAR(64) NULL DEFAULT NULL AFTER link"
      );
    }
    if (!(await columnExists(conn, "updates", "supersedes_update_id"))) {
      await conn.query(
        "ALTER TABLE updates ADD COLUMN supersedes_update_id INT NULL DEFAULT NULL AFTER document_hash"
      );
    }
  }
}

async function applyMissingMigrations(cfg) {
  const conn = await openConnection(cfg, { withDatabase: true });
  const applied = [];
  const already = [];
  try {
    log("Checking migrations...");
    await ensureLedger(conn);

    const pagesResult = await ensurePagesBaseTable(conn);
    if (pagesResult.created) {
      log("Applied: base pages table (CREATE IF NOT EXISTS)");
      applied.push("base:pages");
    }
    await ensureMonitoringBaseTables(conn);

    const plan = buildMigrationPlan();
    for (const step of plan) {
      const satisfied = await step.isApplied(conn);
      if (satisfied) {
        if (!(await ledgerHas(conn, step.id))) {
          await ledgerMark(conn, step.id);
        }
        already.push(step.id);
        log(`Already applied: ${step.id}`);
        continue;
      }

      if (typeof step.before === "function") {
        await step.before(conn);
      }

      try {
        if (typeof step.apply === "function") {
          await step.apply(conn);
        } else if (step.optionalRun) {
          await runSqlFile(conn, step.file).catch(() => ({ skippedDuplicate: true }));
        } else {
          await runSqlFile(conn, step.file);
        }
      } catch (err) {
        fail(
          `Migration failed: ${step.id} — ${err.message}`,
          `Inspect ${step.file} and apply manually with the matching scripts/apply-*-migration.js helper if needed.`
        );
      }

      const okAfter = await step.isApplied(conn);
      if (!okAfter && !step.optionalRun) {
        fail(
          `Migration ${step.id} ran but satisfaction check still failed.`,
          `Check schema manually: ${step.file}`
        );
      }
      await ledgerMark(conn, step.id);
      applied.push(step.id);
      log(`Applied: ${step.id}`);
    }

    return { applied, already };
  } finally {
    await conn.end();
  }
}

const REQUIRED_SCHEMA = [
  { table: "pages" },
  { table: "monitored_sites" },
  { table: "updates" },
  { table: "content_imports" },
  { table: "generator_drafts" },
  { table: "recruitments" },
  { table: "recruitment_events" },
  { table: "recruitment_review_queue" },
  { table: "generator_drafts", column: "recruitment_id" },
  { table: "generator_drafts", column: "recruitment_event_id" },
  { table: "pages", column: "recruitment_id" },
  { table: "pages", column: "recruitment_event_id" },
  { table: "updates", column: "recruitment_id" },
  { table: "updates", column: "document_hash" },
  { table: "recruitment_review_queue", column: "event_type" },
  { table: "recruitment_review_queue", column: "decision" },
  {
    table: "recruitment_review_queue",
    column: "review_status",
    enumValue: "needs_matching"
  }
];

async function verifyLocalSchema(cfg) {
  const conn = await openConnection(cfg, { withDatabase: true });
  const missing = [];
  try {
    for (const req of REQUIRED_SCHEMA) {
      if (!(await tableExists(conn, req.table))) {
        missing.push(`table:${req.table}`);
        continue;
      }
      if (req.column && !(await columnExists(conn, req.table, req.column))) {
        missing.push(`column:${req.table}.${req.column}`);
        continue;
      }
      if (req.enumValue && !(await enumIncludes(conn, req.table, req.column, req.enumValue))) {
        missing.push(`enum:${req.table}.${req.column} missing '${req.enumValue}'`);
      }
    }

    if (missing.length) {
      fail(
        `Schema verification: FAIL\n[LOCAL] Missing: ${missing.join(", ")}`,
        "Re-run npm run db:local:migrate after inspecting db/migrations/MIGRATION_ORDER.txt."
      );
    }

    log("Schema verification: PASS");
    return { ok: true, checked: REQUIRED_SCHEMA.length };
  } finally {
    await conn.end();
  }
}

async function snapshotKeyCounts(cfg) {
  const conn = await openConnection(cfg, { withDatabase: true });
  try {
    const tables = [
      "pages",
      "updates",
      "monitored_sites",
      "recruitments",
      "generator_drafts",
      "recruitment_review_queue"
    ];
    const out = {};
    for (const t of tables) {
      if (!(await tableExists(conn, t))) {
        out[t] = null;
        continue;
      }
      const [[row]] = await conn.query(`SELECT COUNT(*) AS c FROM \`${t}\``);
      out[t] = Number(row.c);
    }
    return out;
  } finally {
    await conn.end();
  }
}

function isPortAccepting(port, host = "127.0.0.1", timeoutMs = 700) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const done = (result) => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

async function waitForPort(port, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await isPortAccepting(port)) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

async function startDevServer() {
  const port = parseInt(cleanEnvValue(process.env.PORT) || "3000", 10);
  const previewPort = parseInt(cleanEnvValue(process.env.PREVIEW_PORT) || "3999", 10);
  const withPreview = cleanEnvValue(process.env.LOCAL_DEV_NO_PREVIEW) !== "1";

  if (await isPortAccepting(port)) {
    fail(
      `Port ${port} is already in use (another server is still running).`,
      `Stop it first (Ctrl+C in its terminal). To find it: netstat -ano | findstr :${port}  then: taskkill /PID <pid> /F`
    );
  }
  const previewPortBusy = withPreview && (await isPortAccepting(previewPort));
  if (previewPortBusy) {
    log(`Port ${previewPort} already in use — UI preview not started (existing process keeps serving it).`);
  }

  log("Starting Sarkari Suchna...");
  const children = [];
  const child = startWatchedServer({
    cwd: ROOT,
    script: "server/server.js",
    env: {
      ...process.env,
      NODE_ENV: "development"
    },
    log
  });
  children.push(child);

  if (withPreview && !previewPortBusy) {
    children.push(
      spawn(process.execPath, ["scripts/local-ui-preview-server.js"], {
        cwd: ROOT,
        env: { ...process.env, PREVIEW_PORT: String(previewPort) },
        stdio: "inherit",
        windowsHide: false
      })
    );
  }

  const shutdown = (signal) => {
    for (const c of children) {
      if (c && !c.killed) {
        try {
          c.kill(signal);
        } catch {
          /* ignore */
        }
      }
    }
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  child.on("exit", (code, signal) => {
    shutdown("SIGTERM");
    if (signal) {
      process.exit(0);
    }
    process.exit(code == null ? 1 : code);
  });

  const ready = await waitForPort(port, 60000);
  if (ready) {
    log(`READY  App:        http://localhost:${port}/`);
    if (withPreview && !previewPortBusy && (await waitForPort(previewPort, 5000))) {
      log(`READY  UI preview: http://localhost:${previewPort}/  (sample data, no DB)`);
    }
    log("Press Ctrl+C to stop.");
  } else {
    log(`WARNING: server did not start listening on port ${port} within 60s — check the errors above.`);
  }

  return child;
}

async function runLocalDevBootstrap(options = {}) {
  loadDotEnv();
  const cfg = getDbConfig();
  assertLocalSafeEnv(cfg);

  const mode = options.mode || "full"; // full | migrate | verify | bootstrap
  await ensureLocalMysqlRunning({ cfg });

  if (mode === "verify") {
    await verifyLocalSchema(cfg);
    return { cfg, mode };
  }

  const beforeCounts = mode === "full" || mode === "migrate" || mode === "bootstrap" ? await snapshotKeyCounts(cfg).catch(() => null) : null;

  await ensureJobportalDatabase(cfg);
  const mig = await applyMissingMigrations(cfg);
  await verifyLocalSchema(cfg);

  if (beforeCounts) {
    const afterCounts = await snapshotKeyCounts(cfg);
    for (const [table, before] of Object.entries(beforeCounts)) {
      if (before == null) continue;
      const after = afterCounts[table];
      if (typeof after === "number" && after < before) {
        fail(
          `Data loss detected on ${table}: count ${before} → ${after}.`,
          "Aborting. Local bootstrap must never delete rows. Restore from backup if needed."
        );
      }
    }
  }

  if (mode === "full") {
    await startDevServer();
  }

  return { cfg, mode, mig, beforeCounts };
}

module.exports = {
  ROOT,
  LOCAL_MYSQL_DIR,
  LEDGER_TABLE,
  REQUIRED_SCHEMA,
  log,
  fail,
  loadDotEnv,
  getDbConfig,
  assertLocalSafeEnv,
  resolveMysqlBinDir,
  ensureLocalMysqlRunning,
  ensureJobportalDatabase,
  applyMissingMigrations,
  verifyLocalSchema,
  snapshotKeyCounts,
  buildMigrationPlan,
  assertSqlIsNonDestructive,
  stripSqlComments,
  startDevServer,
  runLocalDevBootstrap,
  parseMigrationOrderFile
};

function parseMigrationOrderFile(filePath = MIGRATION_ORDER_FILE) {
  const text = fs.readFileSync(filePath, "utf8");
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^\d+\.\s+\S+\.sql$/.test(line))
    .map((line) => line.replace(/^\d+\.\s+/, ""));
}
