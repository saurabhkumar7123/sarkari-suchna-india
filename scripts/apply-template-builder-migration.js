"use strict";

/**
 * LOCAL-ONLY: apply db/migrations/2026-10-18-template-builder.sql,
 * 2026-10-26-template-builder-archive.sql and 2026-10-28-template-builder-run-archive.sql,
 * in that order (CREATE TABLE IF NOT EXISTS only).
 *
 *   npm run migrate:template-builder:local
 *
 * Refuses NODE_ENV=production and any DB_HOST that is not localhost. Never drops or alters
 * an existing table. Re-running is a no-op.
 */

require("dotenv").config();
const fs = require("fs");
const path = require("path");

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const SQL_FILES = [
  "2026-10-18-template-builder.sql",
  "2026-10-26-template-builder-archive.sql",
  "2026-10-28-template-builder-run-archive.sql"
].map((name) => path.join(__dirname, "../db/migrations", name));

function statements(sql) {
  return sql
    .split("\n")
    .filter((line) => !/^\s*--/.test(line))
    .join("\n")
    .split(/;\s*(?:\n|$)/)
    .map((s) => s.trim())
    .filter(Boolean);
}

async function main() {
  const host = String(process.env.DB_HOST || "127.0.0.1")
    .replace(/\s+#.*$/, "")
    .trim()
    .toLowerCase();
  if (String(process.env.NODE_ENV || "").toLowerCase() === "production")
    throw new Error("Refusing: NODE_ENV=production (local-only migration)");
  if (!LOCAL_HOSTS.has(host))
    throw new Error(`Refusing: DB_HOST=${host} is not localhost (local-only migration)`);
  const list = SQL_FILES.flatMap((file) => statements(fs.readFileSync(file, "utf8")));
  for (const s of list) {
    if (
      /\b(?:DROP\s+(?:TABLE|DATABASE|INDEX|COLUMN)|TRUNCATE\s+TABLE|DELETE\s+FROM|ALTER\s+TABLE|UPDATE\s+`?\w+`?\s+SET)\b/i.test(
        s
      )
    )
      throw new Error(`Refusing non-additive statement: ${s.slice(0, 80)}`);
    if (!/^CREATE TABLE IF NOT EXISTS/i.test(s))
      throw new Error(`Unexpected statement: ${s.slice(0, 80)}`);
  }
  const db = require("../server/config/db");
  try {
    const [[{ dbName }]] = await db.query("SELECT DATABASE() AS dbName");
    for (const s of list) {
      const name = (s.match(/CREATE TABLE IF NOT EXISTS `([^`]+)`/i) || [])[1];
      const [exists] = await db.query(
        "SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ? LIMIT 1",
        [name]
      );
      if (exists.length) {
        console.log(`[template-builder] ${dbName}.${name} already exists — unchanged`);
        continue;
      }
      await db.query(s);
      console.log(`[template-builder] ${dbName}.${name} created`);
    }
  } finally {
    await db.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error(`[template-builder] migration failed: ${err.message}`);
  process.exit(1);
});
