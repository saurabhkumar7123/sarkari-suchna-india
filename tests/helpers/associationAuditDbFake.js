"use strict";

/**
 * In-memory stand-in for MySQL as seen by server/services/associationAudit.service.js:
 * `db.getConnection()` returns a fake transaction connection that records the audit INSERT and
 * only publishes it on commit (rollback discards it), and `schemaGuard.tableExists` reports the
 * audit table. No network, no real database.
 *
 * Use from a test file:
 *   jest.mock("../server/config/db", () => require("./helpers/associationAuditDbFake").db);
 *   jest.mock("../server/lib/enterprise/base/schemaGuard", () => require("./helpers/associationAuditDbFake").schemaGuard);
 *   const auditDb = require("./helpers/associationAuditDbFake");
 */

const AUDIT_COLUMNS = ["actor", "entity_type", "entity_id", "action", "detail_json", "ip", "user_agent", "request_id"];

const state = {
  audits: [],
  transactions: [],
  auditTableExists: true,
  failAuditInsert: null,
  onQuery: null
};

function makeConnection() {
  const pending = [];
  const tx = { committed: false, rolledBack: false, released: false, queries: [] };
  state.transactions.push(tx);
  return {
    beginTransaction: jest.fn(async () => {}),
    commit: jest.fn(async () => {
      tx.committed = true;
      state.audits.push(...pending);
    }),
    rollback: jest.fn(async () => {
      tx.rolledBack = true;
      pending.length = 0;
    }),
    release: jest.fn(() => {
      tx.released = true;
    }),
    query: jest.fn(async (sql, params = []) => {
      tx.queries.push(String(sql));
      if (/INSERT INTO automation_audit_log/.test(sql)) {
        if (state.failAuditInsert) throw state.failAuditInsert;
        const row = Object.fromEntries(AUDIT_COLUMNS.map((c, i) => [c, params[i]]));
        row.detail = JSON.parse(row.detail_json);
        pending.push(row);
        return [{ insertId: state.audits.length + pending.length, affectedRows: 1 }];
      }
      if (typeof state.onQuery === "function") return state.onQuery(sql, params);
      return [[]];
    })
  };
}

const db = {
  getConnection: jest.fn(async () => makeConnection()),
  query: jest.fn(async () => [[]])
};

const schemaGuard = {
  tableExists: jest.fn(async (name) => (name === "automation_audit_log" ? state.auditTableExists : false)),
  getColumns: jest.fn(async () => new Set()),
  columnExists: jest.fn(async () => false),
  invalidateSchemaCache: jest.fn()
};

function reset() {
  state.audits.length = 0;
  state.transactions.length = 0;
  state.auditTableExists = true;
  state.failAuditInsert = null;
  state.onQuery = null;
}

module.exports = { db, schemaGuard, state, reset };
