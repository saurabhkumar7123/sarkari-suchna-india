"use strict";

/**
 * Field-level view of a Template Builder draft's publish gate, shared by the draft editor and
 * the Generator. Built only from the gate result Manual Publish recomputes and the draft's stored
 * field states: it is display data and never resolves, hides or downgrades a block.
 */

const { RESOLVED_STATES, hasReviewerProvenance } = require("./fieldValidation");

const MAX_ALTERNATIVES = 5;
const MAX_LIST_ROWS = 6;

function displayValue(f) {
  if (!f || f.value == null) return null;
  if (Array.isArray(f.value))
    return f.value
      .slice(0, MAX_LIST_ROWS)
      .map((r) => (r && r.label ? `${r.label}: ${r.value}` : String(r && r.value != null ? r.value : r)))
      .join("; ");
  return String(f.value);
}

function fieldItem(f) {
  return {
    key: f.key,
    label: f.label || f.key,
    state: f.state,
    requirement: f.requirement || null,
    value: displayValue(f),
    page: f.page != null ? f.page : null,
    evidence: f.evidence || null,
    alternatives: (Array.isArray(f.alternatives) ? f.alternatives : []).slice(0, MAX_ALTERNATIVES).map((a) => ({
      value: a && a.value != null ? String(a.value) : null,
      page: a && a.page != null ? a.page : null,
      evidence: (a && a.evidence) || null
    })),
    // Values the PDF states for an ambiguous field; not choosable — resolved by a correction.
    conflictValues: (Array.isArray(f.conflictValues) ? f.conflictValues : []).slice(0, MAX_ALTERNATIVES).map(String),
    typeErrors: Array.isArray(f.typeErrors) ? f.typeErrors : [],
    resolvedBy:
      f.correction && f.correction.by ? { action: f.correction.action, by: f.correction.by, at: f.correction.at || null } : null
  };
}

function settled(f) {
  return Boolean(f && RESOLVED_STATES.has(f.state) && hasReviewerProvenance(f));
}

/** The pipeline's finding without the generic "verify or correct … before publishing" tail. */
function checkText(message) {
  return String(message || "")
    .replace(/\s+—\s+(verify or correct|a person must decide)[\s\S]*$/, "")
    .trim();
}

/**
 * @param {{ fields: object[], gate: { applies?: boolean, allowed?: boolean, blocks?: object[] },
 *   extraction?: object, acknowledgement?: object|null, matching?: object, recruitmentId?: number|null }} input
 */
function buildPublishChecklist(input = {}) {
  const fields = (Array.isArray(input.fields) ? input.fields : []).filter((f) => f && f.enabled !== false);
  const byKey = new Map(fields.map((f) => [f.key, f]));
  const gate = input.gate || {};
  const blocks = Array.isArray(gate.blocks) ? gate.blocks : [];
  const ack = input.acknowledgement && input.acknowledgement.by ? input.acknowledgement : null;
  const groups = { extraction: [], required: [], conflicts: [], checks: [], association: [], other: [] };

  const conflictKeys = new Set(blocks.filter((b) => b.code === "FIELD_CONFLICT" && b.field).map((b) => b.field));
  const membersOf = (b) => {
    const anchor = byKey.get(b.field);
    const group = b.group || (anchor && (anchor.requiredGroup || anchor.key));
    const keys = fields.filter((f) => f.requirement === "required" && (f.requiredGroup || f.key) === group).map((f) => f.key);
    return keys.length ? keys : b.field ? [b.field] : [];
  };

  for (const b of blocks) {
    switch (b.code) {
      case "EXTRACTION_UNRELIABLE": {
        const ex = input.extraction || {};
        groups.extraction.push({
          kind: "extraction",
          reasons: Array.isArray(ex.reasons) ? ex.reasons : [],
          ocrPages: Array.isArray(ex.ocrPages) ? ex.ocrPages : [],
          acknowledgement: ack ? { by: ack.by, at: ack.at || null, note: ack.note || null } : null
        });
        break;
      }
      case "REQUIRED_FIELD_UNRESOLVED": {
        const members = membersOf(b);
        // Choosing the conflicting member's value resolves the group; it is listed under conflicts.
        if (members.some((k) => conflictKeys.has(k))) break;
        const keys = members;
        if (!keys.length) break;
        groups.required.push({ kind: "required", group: b.group || keys[0], fields: keys.filter((k) => byKey.has(k)).map((k) => fieldItem(byKey.get(k))) });
        break;
      }
      case "FIELD_CONFLICT":
        if (byKey.has(b.field)) groups.conflicts.push({ kind: "conflict", fields: [fieldItem(byKey.get(b.field))] });
        break;
      case "FIELD_TYPE_ERROR":
        // Shown on the field's own required item (typeErrors); a separate entry would repeat it.
        if (!groups.required.some((it) => it.fields.some((f) => f.key === b.field)) && byKey.has(b.field))
          groups.required.push({ kind: "required", group: b.field, fields: [fieldItem(byKey.get(b.field))] });
        break;
      case "CRITICAL_CHECK_UNRESOLVED": {
        const keys = (Array.isArray(b.fields) && b.fields.length ? b.fields : b.field ? [b.field] : []).filter((k) => byKey.has(k));
        if (keys.length) groups.checks.push({ kind: "check", check: b.check || null, text: checkText(b.message), fields: keys.map((k) => fieldItem(byKey.get(k))) });
        else groups.association.push({ kind: "association_check", check: b.check || null, text: checkText(b.message) });
        break;
      }
      case "RECRUITMENT_MATCH_UNRESOLVED":
        groups.association.push({ kind: "association", status: (input.matching && input.matching.status) || null, text: b.message || null });
        break;
      default:
        groups.other.push({ kind: "other", code: b.code, text: b.message || b.code });
    }
  }

  const passed = [];
  // Unreadable or missing stored state: nothing can be reported as passed.
  const structural = blocks.some((b) => /^(TEMPLATE_STATE_|DRAFT_)/.test(String(b.code || "")));
  const openRequired = new Set(groups.required.flatMap((it) => it.fields.map((f) => f.key)));
  if (!structural) for (const f of fields)
    if (f.requirement === "required" && settled(f) && !openRequired.has(f.key) && !conflictKeys.has(f.key)) passed.push({ kind: "field", ...fieldItem(f) });
  if (!structural && gate.applies !== false && !groups.association.length)
    passed.push({ kind: "association", recruitmentId: input.recruitmentId != null ? Number(input.recruitmentId) : null, status: (input.matching && input.matching.status) || null });
  if (!structural && input.extraction && input.extraction.reliable === false && !groups.extraction.length && ack)
    passed.push({ kind: "extraction", acknowledgement: { by: ack.by, at: ack.at || null } });

  const order = ["extraction", "required", "conflicts", "checks", "association", "other"];
  const list = order.filter((id) => groups[id].length).map((id) => ({ id, items: groups[id] }));
  return {
    allowed: gate.allowed === true,
    open: list.reduce((n, g) => n + g.items.length, 0),
    groups: list,
    passed
  };
}

module.exports = { buildPublishChecklist };
