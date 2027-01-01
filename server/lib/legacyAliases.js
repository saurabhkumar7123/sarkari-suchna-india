"use strict";

/** Legacy DB / URL values mapped to canonical state slugs on read. */
const LEGACY_STATE_ALIASES = new Map([
  ["central government", "central"],
  ["other / not specified", "other"],
  ["other state", "other"]
]);

/** Legacy department slugs mapped to canonical board slugs on read. */
const LEGACY_DEPARTMENT_ALIASES = new Map([
  ["defence", "army"],
  ["defense", "army"],
  ["banking", "bank"],
  ["health medical", "health"],
  ["health & medical", "health"],
  ["health-medical", "health"]
]);

module.exports = {
  LEGACY_STATE_ALIASES,
  LEGACY_DEPARTMENT_ALIASES
};
