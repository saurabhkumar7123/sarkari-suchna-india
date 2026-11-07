"use strict";

/**
 * Fail-closed checks for recruitment associations written by repositories (drafts, review items).
 *
 * Services validate bindings before writing; these checks repeat the invariant at the write itself
 * so no caller — current or future — can store an event that belongs to a different recruitment,
 * or an event without its recruitment. The event check is part of the same INSERT / UPDATE
 * statement, so a concurrent change cannot slip between a read and the write.
 */

function bindingError(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function optionalId(value, code, label) {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw bindingError(400, code, `${label} must be a positive integer`);
  return n;
}

/**
 * @returns {{ recruitmentId: number|null, recruitmentEventId: number|null }}
 */
function normalizeBinding(recruitmentId, recruitmentEventId) {
  const rid = optionalId(recruitmentId, "invalid_recruitment_id", "recruitment_id");
  const eid = optionalId(recruitmentEventId, "invalid_recruitment_event_id", "recruitment_event_id");
  if (eid !== null && rid === null)
    throw bindingError(409, "recruitment_event_binding_conflict", "A recruitment event cannot be stored without its recruitment.");
  return { recruitmentId: rid, recruitmentEventId: eid };
}

/** SQL condition (and its params) that holds when the event is absent or belongs to the recruitment. */
function eventBelongsCondition(binding) {
  return {
    sql: "(? IS NULL OR EXISTS (SELECT 1 FROM recruitment_events rbg_e WHERE rbg_e.id = ? AND rbg_e.recruitment_id = ?))",
    params: [binding.recruitmentEventId, binding.recruitmentEventId, binding.recruitmentId]
  };
}

/** After a guarded write matched no row: throw the binding conflict if that was the reason. */
async function assertEventBelongs(executor, binding) {
  if (binding.recruitmentEventId == null) return;
  const [rows] = await executor.query("SELECT recruitment_id FROM recruitment_events WHERE id = ? LIMIT 1", [binding.recruitmentEventId]);
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row || Number(row.recruitment_id) !== binding.recruitmentId)
    throw bindingError(409, "recruitment_event_binding_conflict", "recruitment_event_id does not belong to recruitment_id. Nothing was changed.");
}

module.exports = {
  normalizeBinding,
  eventBelongsCondition,
  assertEventBelongs
};
