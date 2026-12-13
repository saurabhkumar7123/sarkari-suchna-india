"use strict";

const fs = require("fs");
const path = require("path");

describe("review center decision-status migration", () => {
  const sql = fs.readFileSync(
    path.join(__dirname, "../db/migrations/2026-12-13-review-center-decision-statuses.sql"),
    "utf8"
  );

  test("adds the two statuses, the duplicate foreign key, and the freeze snapshot columns", () => {
    expect(sql).toMatch(/'new_recruitment_required'/);
    expect(sql).toMatch(/'duplicate'/);
    expect(sql).toMatch(/`duplicate_of_update_id` INT NULL/);
    expect(sql).toMatch(/`frozen_from_status` VARCHAR\(32\) NULL/);
    expect(sql).toMatch(/`frozen_from_decision` VARCHAR\(32\) NULL/);
    expect(sql).toMatch(/idx_rrq_duplicate_of_update_id/);
    expect(sql).toMatch(/fk_rrq_duplicate_of_update/);
    expect(sql).toMatch(/REFERENCES `updates` \(`id`\)/);
    expect(sql).toMatch(/ON UPDATE CASCADE/);
    expect(sql).toMatch(/ON DELETE RESTRICT/);
  });

  test("does not rewrite or delete existing rows", () => {
    const executable = sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(executable).not.toMatch(/(?<!ON )UPDATE\s+/i);
    expect(executable).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(executable).not.toMatch(/DROP TABLE/i);
  });
});
