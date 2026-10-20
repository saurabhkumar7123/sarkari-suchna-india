"use strict";

/**
 * Whether a Template Builder draft's stored presentation review notes describe its current state.
 *
 * Notes are generated together with a rendered body. The basis recorded with them fingerprints
 * that body, the field states they were computed from, the Generator form fields (title, Last
 * Date, post name, total posts, advertisement no.) and the date-conflict decisions recorded at
 * that time. Any later body edit, field-state change, form-field edit, re-render without saving
 * the body, or date-conflict decision makes the stored notes "needs_refresh"; they are never
 * reported as current for a draft state they were not generated for. Admin-only; never public.
 */

const crypto = require("crypto");

const REVIEW_NOTES_STATUS = Object.freeze({
  CURRENT: "current",
  NEEDS_REFRESH: "needs_refresh",
  NOT_RECORDED: "not_recorded",
  UNAVAILABLE: "unavailable"
});

const BASIS_VERSION = 2;

/** Generator form fields shown with the draft whose edit makes the notes stale. */
const GENERATOR_FIELDS = Object.freeze(["title", "lastDate", "post_name", "total_posts", "advertisement_no"]);

function fingerprint(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex").slice(0, 24);
}

function normalizeBody(text) {
  return String(text == null ? "" : text)
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""))
    .join("\n")
    .trim();
}

function draftBody(payload) {
  const p = payload && typeof payload === "object" ? payload : {};
  return p.data ?? p.content ?? p.text ?? "";
}

function bodyFingerprint(body) {
  return fingerprint(normalizeBody(body));
}

function fieldsFingerprint(fields) {
  const list = Array.isArray(fields) ? fields : [];
  return fingerprint(
    JSON.stringify(list.map((f) => (f && typeof f === "object" ? [f.key ?? null, f.state ?? null, f.value ?? null, f.page ?? null, f.includeInDraft ?? null] : null)))
  );
}

function generatorFieldsFingerprint(payload) {
  const p = payload && typeof payload === "object" ? payload : {};
  return fingerprint(JSON.stringify(GENERATOR_FIELDS.map((k) => String(p[k] == null ? "" : p[k]).replace(/\s+/g, " ").trim())));
}

function resolutionsFingerprint(resolutions) {
  const store = resolutions && typeof resolutions === "object" && !Array.isArray(resolutions) ? resolutions : {};
  const rows = Object.keys(store)
    .sort()
    .map((id) => {
      const r = store[id] && typeof store[id] === "object" ? store[id] : {};
      return [id, r.decision ?? null, r.chosenCandidateId ?? null, Number(r.revision) || 0];
    });
  return fingerprint(JSON.stringify(rows));
}

/**
 * Basis stored next to freshly generated notes.
 * @param {{ body: string, fields: object[], generatorFields?: object|null, dateConflictResolutions?: object|null, presentationVersion?: string|null, runId?: number|null, runRevision?: number|null, generatedAt?: string }} input
 *   `generatorFields`: the draft payload holding the Generator form fields the notes were generated with
 */
function buildReviewNotesBasis(input = {}) {
  return {
    version: BASIS_VERSION,
    bodyFingerprint: bodyFingerprint(input.body),
    fieldsFingerprint: fieldsFingerprint(input.fields),
    generatorFieldsFingerprint: generatorFieldsFingerprint(input.generatorFields),
    resolutionsFingerprint: resolutionsFingerprint(input.dateConflictResolutions),
    presentationVersion: input.presentationVersion || null,
    runId: input.runId != null ? Number(input.runId) : null,
    runRevision: input.runRevision != null ? Number(input.runRevision) : null,
    generatedAt: input.generatedAt || new Date().toISOString()
  };
}

/**
 * @param {object|null} payload stored generator draft payload
 * @returns {{ status: string, reasons: string[], noteCount: number|null, basis: object|null }}
 */
function reviewNotesStatusFor(payload) {
  const p = payload && typeof payload === "object" ? payload : {};
  const te = p.templateExtraction && typeof p.templateExtraction === "object" ? p.templateExtraction : null;
  if (!te) return { status: REVIEW_NOTES_STATUS.NOT_RECORDED, reasons: ["not_template_builder_draft"], noteCount: null, basis: null };
  const notes = te.draftReviewNotes;
  if (notes === undefined || notes === null)
    return { status: REVIEW_NOTES_STATUS.NOT_RECORDED, reasons: ["notes_not_recorded"], noteCount: null, basis: null };
  if (!Array.isArray(notes)) return { status: REVIEW_NOTES_STATUS.UNAVAILABLE, reasons: ["notes_unreadable"], noteCount: null, basis: null };

  const basis = te.reviewNotesBasis && typeof te.reviewNotesBasis === "object" ? te.reviewNotesBasis : null;
  const basisView = basis
    ? { generatedAt: basis.generatedAt || null, runId: basis.runId ?? null, runRevision: basis.runRevision ?? null, presentationVersion: basis.presentationVersion || null }
    : null;
  if (!basis || typeof basis.bodyFingerprint !== "string")
    return { status: REVIEW_NOTES_STATUS.NEEDS_REFRESH, reasons: ["no_version_recorded"], noteCount: notes.length, basis: basisView };

  const reasons = [];
  if (basis.bodyFingerprint !== bodyFingerprint(draftBody(p))) reasons.push("body_changed");
  if (basis.fieldsFingerprint !== fieldsFingerprint(te.fields)) reasons.push("fields_changed");
  if (typeof basis.generatorFieldsFingerprint !== "string") reasons.push("generator_fields_not_recorded");
  else if (basis.generatorFieldsFingerprint !== generatorFieldsFingerprint(p)) reasons.push("generator_fields_changed");
  if (basis.resolutionsFingerprint !== resolutionsFingerprint(p.dateConflictResolutions)) reasons.push("date_conflict_decision_changed");
  return {
    status: reasons.length ? REVIEW_NOTES_STATUS.NEEDS_REFRESH : REVIEW_NOTES_STATUS.CURRENT,
    reasons,
    noteCount: notes.length,
    basis: basisView
  };
}

module.exports = {
  REVIEW_NOTES_STATUS,
  GENERATOR_FIELDS,
  buildReviewNotesBasis,
  reviewNotesStatusFor,
  bodyFingerprint,
  normalizeBody
};
