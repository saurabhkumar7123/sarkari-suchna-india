"use strict";

/**
 * LOCAL-ONLY: apply db/migrations/2026-11-04-recruitment-unified-publish.sql
 * (CREATE TABLE IF NOT EXISTS only: recruitment_update_workspaces, page_versions,
 * recruitment_backfill_actions).
 *
 *   npm run migrate:recruitment-unified-publish:local
 *
 * Refuses NODE_ENV=production and any DB_HOST that is not localhost. Never drops or alters
 * an existing table. Re-running is a no-op. The optional immutability triggers file is not
 * applied here (it needs the mysql CLI and operator approval).
 */

require("dotenv").config();
const fs = require("fs");
const path = require("path");

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const SQL_FILE = path.join(__dirname, "../db/migrations/2026-11-04-recruitment-unified-publish.sql");

function statements(sql) {
  return sql
    .split("\n")
    .filter((line) => !/^\s*--/.test(line))
    .join("\n")
    .split(/;\s*(?:\n|$)/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function checkStatements(list) {
  for (const s of list) {
    if (/\b(?:DROP\s+(?:TABLE|DATABASE|INDEX|COLUMN)|TRUNCATE\s+TABLE|DELETE\s+FROM|ALTER\s+TABLE|UPDATE\s+`?\w+`?\s+SET)\b/i.test(s))
      throw new Error(`Refusing non-additive statement: ${s.slice(0, 80)}`);
    if (!/^CREATE TABLE IF NOT EXISTS/i.test(s)) throw new Error(`Unexpected statement: ${s.slice(0, 80)}`);
  }
  return list;
}

async function applyTo(db, log = console.log) {
  const list = checkStatements(statements(fs.readFileSync(SQL_FILE, "utf8")));
  const [[{ dbName }]] = await db.query("SELECT DATABASE() AS dbName");
  const out = [];
  for (const s of list) {
    const name = (s.match(/CREATE TABLE IF NOT EXISTS `([^`]+)`/i) || [])[1];
    const [exists] = await db.query(
      "SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ? LIMIT 1",
      [name]
    );
    if (exists.length) {
      log(`[recruitment-unified-publish] ${dbName}.${name} already exists — unchanged`);
      out.push({ table: name, created: false });
      continue;
    }
    await db.query(s);
    log(`[recruitment-unified-publish] ${dbName}.${name} created`);
    out.push({ table: name, created: true });
  }
  return out;
}

async function main() {
  const host = String(process.env.DB_HOST || "127.0.0.1")
    .replace(/\s+#.*$/, "")
    .trim()
    .toLowerCase();
  if (String(process.env.NODE_ENV || "").toLowerCase() === "production")
    throw new Error("Refusing: NODE_ENV=production (local-only migration)");
  if (!LOCAL_HOSTS.has(host)) throw new Error(`Refusing: DB_HOST=${host} is not localhost (local-only migration)`);
  const db = require("../server/config/db");
  try {
    await applyTo(db);
  } finally {
    await db.end().catch(() => {});
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[recruitment-unified-publish] migration failed: ${err.message}`);
    process.exit(1);
  });
}

module.exports = { statements, checkStatements, applyTo, SQL_FILE };
