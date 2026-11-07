"use strict";

/**
 * AUTOMATION_SOURCE_MUTATIONS_ENABLED (default true) gates every write that adds, edits,
 * re-activates or deletes an official monitoring source, or changes its monitoring rule.
 * Disabling a source is always allowed: it only reduces monitoring.
 *
 * The check runs inside the write functions themselves (updates.repository, source deletion,
 * monitoring-rule writer) and again at the start of each route handler, so no route — Official
 * Source Manager or legacy /api/admin/sites — can skip it, and a locked request is refused before
 * any robots.txt / verification fetch.
 */

const { FLAG_DEFAULTS, parseBooleanFlag } = require("../../config/automationFlags");

const LOCKED_CODE = "source_mutations_locked";
const FLAG = "AUTOMATION_SOURCE_MUTATIONS_ENABLED";

/** Same value automationFlags.getFlag reports for this flag (env, default true). */
function sourceMutationsEnabled() {
  const fallback = !FLAG_DEFAULTS || FLAG_DEFAULTS[FLAG] !== false;
  if (typeof parseBooleanFlag !== "function") {
    const raw = process.env[FLAG];
    return raw === undefined ? fallback : ["1", "true", "yes", "on"].includes(String(raw).trim().toLowerCase());
  }
  return parseBooleanFlag(process.env[FLAG], fallback) === true;
}

/** @param {string} operation short description for the refusal message */
function assertSourceMutationsEnabled(operation) {
  if (sourceMutationsEnabled()) return;
  const err = new Error(
    `Official source changes are locked (AUTOMATION_SOURCE_MUTATIONS_ENABLED=false), so "${operation}" was refused. Disabling a source is still allowed. Nothing was changed.`
  );
  err.statusCode = 403;
  err.code = LOCKED_CODE;
  throw err;
}

module.exports = {
  LOCKED_CODE,
  sourceMutationsEnabled,
  assertSourceMutationsEnabled
};
