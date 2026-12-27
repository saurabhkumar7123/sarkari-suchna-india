"use strict";

const {
  assertLocalSafeEnv,
  assertSqlIsNonDestructive,
  stripSqlComments,
  buildMigrationPlan,
  parseMigrationOrderFile,
  REQUIRED_SCHEMA,
  fail
} = require("../scripts/lib/localDevBootstrap");

describe("localDevBootstrap (local-only safety + plan)", () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  test("assertLocalSafeEnv allows localhost jobportal development", () => {
    process.env.NODE_ENV = "development";
    expect(() =>
      assertLocalSafeEnv({
        host: "127.0.0.1",
        port: 3306,
        database: "jobportal",
        user: "root",
        password: ""
      })
    ).not.toThrow();
  });

  test("assertLocalSafeEnv rejects production NODE_ENV", () => {
    process.env.NODE_ENV = "production";
    expect(() =>
      assertLocalSafeEnv({
        host: "127.0.0.1",
        port: 3306,
        database: "jobportal"
      })
    ).toThrow(/NODE_ENV=production/);
  });

  test("assertLocalSafeEnv rejects remote DB_HOST", () => {
    process.env.NODE_ENV = "development";
    expect(() =>
      assertLocalSafeEnv({
        host: "10.0.0.5",
        port: 3306,
        database: "jobportal"
      })
    ).toThrow(/not localhost/);
  });

  test("assertLocalSafeEnv rejects non-jobportal DB_NAME", () => {
    process.env.NODE_ENV = "development";
    expect(() =>
      assertLocalSafeEnv({
        host: "127.0.0.1",
        port: 3306,
        database: "production_db"
      })
    ).toThrow(/DB_NAME/);
  });

  test("assertSqlIsNonDestructive blocks DROP TABLE statements", () => {
    expect(() => assertSqlIsNonDestructive("DROP TABLE pages;", "x.sql")).toThrow(/destructive/i);
  });

  test("assertSqlIsNonDestructive allows DROP only inside comments", () => {
    const sql = "-- Rollback: DROP TABLE IF EXISTS x;\nCREATE TABLE IF NOT EXISTS t (id INT);";
    expect(() => assertSqlIsNonDestructive(sql, "x.sql")).not.toThrow();
    expect(stripSqlComments(sql)).not.toMatch(/DROP TABLE/i);
  });

  test("MIGRATION_ORDER.txt parses to ordered sql filenames", () => {
    const names = parseMigrationOrderFile();
    expect(names[0]).toBe("2026-05-09-add-pages-badges.sql");
    expect(names).toContain("2026-06-27-generator-drafts.sql");
    expect(names).toContain("2026-07-13-recruitment-review-queue.sql");
    expect(names.indexOf("2026-06-27-generator-drafts.sql")).toBeLessThan(
      names.indexOf("2026-07-13-add-generator-drafts-recruitment-linkage.sql")
    );
  });

  test("local migration plan includes generator_drafts + RRQ + lifecycle safety", () => {
    const plan = buildMigrationPlan();
    const ids = plan.map((p) => p.id);
    expect(ids).toContain("2026-06-27-generator-drafts.sql");
    expect(ids).toContain("2026-07-13-recruitment-review-queue.sql");
    expect(ids).toContain("2026-07-14-recruitment-review-queue-persistence.sql");
    expect(ids).toContain("2026-08-25-recruitment-lifecycle-safety.sql");
    expect(ids).toContain("2026-12-27-dv-medical-joining-result-section.sql");
    expect(ids.indexOf("2026-07-13-recruitments.sql")).toBeLessThan(
      ids.indexOf("2026-07-13-recruitment-review-queue.sql")
    );
  });

  test("REQUIRED_SCHEMA covers admin pages that were failing", () => {
    const tables = new Set(REQUIRED_SCHEMA.map((r) => r.table));
    expect(tables.has("generator_drafts")).toBe(true);
    expect(tables.has("recruitment_review_queue")).toBe(true);
    expect(tables.has("updates")).toBe(true);
    expect(tables.has("monitored_sites")).toBe(true);
    expect(tables.has("pages")).toBe(true);
    expect(tables.has("recruitments")).toBe(true);
    expect(
      REQUIRED_SCHEMA.some((r) => r.table === "recruitment_review_queue" && r.enumValue === "needs_matching")
    ).toBe(true);
  });

  test("fail helper attaches LOCAL_DEV_BOOTSTRAP_FAILED code", () => {
    try {
      fail("boom", "do this");
      throw new Error("expected throw");
    } catch (err) {
      expect(err.code).toBe("LOCAL_DEV_BOOTSTRAP_FAILED");
      expect(err.message).toMatch(/Fix:/);
    }
  });

  test("package.json wires npm run dev to local-dev-bootstrap", () => {
    const pkg = require("../package.json");
    expect(pkg.scripts.dev).toMatch(/local-dev-bootstrap\.js/);
    expect(pkg.scripts["dev:server"]).toMatch(/server\/server\.js/);
    expect(pkg.scripts["db:local:verify"]).toMatch(/--verify-only/);
    expect(pkg.scripts["db:local:seed:rrq"]).toMatch(/local-only-seed-rrq-decision-tree/);
  });
});
