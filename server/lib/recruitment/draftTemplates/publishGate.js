"use strict";

/**
 * Manual Publish gate for drafts that received a stage update (payload.draftTemplateStageUpdates,
 * written only by the draft template service). A stage merge keeps both values when the update
 * disagrees with an existing date; publishing waits until a person keeps one. Evaluated from the
 * stored body and the text being published, never from a request flag.
 */

const { internalDateConflicts, unfilledPlaceholders } = require("./layout");
const { stageOfLabel, stageContentRule } = require("../stageContentValidation");

const PIN_KEYS = Object.freeze(["ref", "templateId", "versionId", "versionNo", "builtinVersion", "sha", "stage", "name", "appliedAt", "mode"]);
const PIN_REF_RE = /^(?:builtin:[A-Z_]{3,32}|\d{1,12})$/;

function draftBody(payload) {
  const p = payload && typeof payload === "object" ? payload : {};
  return String(p.data ?? p.content ?? p.text ?? "");
}

function stageUpdatesOf(payload) {
  const list = payload && Array.isArray(payload.draftTemplateStageUpdates) ? payload.draftTemplateStageUpdates : [];
  return list.filter((e) => e && typeof e === "object");
}

/**
 * @returns {{ applies: boolean, allowed: boolean, blocks: Array<{ code: string, fact: string, message: string }> }}
 */
function evaluateStageMergeGate(draftRow, publishText = null) {
  const payload = draftRow && draftRow.payload;
  if (!stageUpdatesOf(payload).length) return { applies: false, allowed: true, blocks: [] };
  const seen = new Set();
  const blocks = [];
  for (const text of [draftBody(payload), publishText]) {
    if (text == null) continue;
    for (const c of internalDateConflicts(String(text))) {
      const key = `${c.fact}|${c.rows.map((r) => `${r.label}=${r.value}`).join(";")}`;
      if (seen.has(key)) continue;
      seen.add(key);
      blocks.push({
        code: "STAGE_UPDATE_DATE_CONFLICT",
        fact: c.fact,
        message: `${c.title}: ${c.rows.map((r) => `"${r.label} : ${r.value}"`).join(" vs ")}. Keep the row the official notice supports, remove the other and save the draft.`
      });
    }
  }
  return { applies: true, allowed: blocks.length === 0, blocks };
}

/**
 * A draft laid out with a draft template (payload.draftTemplate) is published only after its
 * empty template placeholders are filled or deleted: an empty "Label :" row or a link without a
 * URL would otherwise reach the public page as bare text. An empty optional stage date or link
 * does not count. Drafts without a pin are unaffected.
 * @returns {{ applies: boolean, allowed: boolean, blocks: Array<{ code: string, message: string }> }}
 */
function evaluatePlaceholderGate(draftRow, publishText = null) {
  const payload = draftRow && draftRow.payload;
  if (!payload || !payload.draftTemplate || typeof payload.draftTemplate !== "object") return { applies: false, allowed: true, blocks: [] };
  const text = publishText != null && String(publishText).trim() ? String(publishText) : draftBody(payload);
  const found = unfilledPlaceholders(text).filter((p) => {
    const owner = stageOfLabel(p.label);
    if (!owner) return true;
    const rule = stageContentRule(owner);
    return (p.kind === "link" ? rule.link : rule.date) === "required";
  });
  if (!found.length) return { applies: true, allowed: true, blocks: [] };
  const bySection = new Map();
  for (const p of found) {
    if (!bySection.has(p.title)) bySection.set(p.title, []);
    bySection.get(p.title).push(p.kind === "link" ? `${p.label} (link without URL)` : p.label);
  }
  return {
    applies: true,
    allowed: false,
    blocks: [...bySection].map(([title, labels]) => ({
      code: "TEMPLATE_PLACEHOLDER_EMPTY",
      message: `${title}: ${labels.slice(0, 8).join(", ")}${labels.length > 8 ? " …" : ""} — fill from the official notice or delete the row`
    }))
  };
}

/** Client-sent pin → plain, bounded object (null when unusable). */
function sanitizePin(pin) {
  if (!pin || typeof pin !== "object" || Array.isArray(pin)) return null;
  const ref = typeof pin.ref === "string" ? pin.ref.trim() : "";
  if (!PIN_REF_RE.test(ref)) return null;
  const out = {};
  for (const key of PIN_KEYS) {
    const v = pin[key];
    if (v === undefined || v === null) continue;
    if (typeof v === "number" && Number.isFinite(v)) out[key] = v;
    else if (typeof v === "string") out[key] = v.slice(0, key === "name" ? 120 : 80);
  }
  out.ref = ref;
  if (out.sha && !/^[a-f0-9]{64}$/.test(out.sha)) delete out.sha;
  return out;
}

module.exports = {
  evaluateStageMergeGate,
  evaluatePlaceholderGate,
  sanitizePin,
  stageUpdatesOf
};
