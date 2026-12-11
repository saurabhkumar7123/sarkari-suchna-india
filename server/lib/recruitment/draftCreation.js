"use strict";

/**
 * How a Generator draft was created — AI Generated, Manual or Automated — read only from
 * persisted evidence, never inferred from the content. Presentation metadata: it never decides a
 * review, a binding or a publish.
 *
 * payload.creationOrigin (server-owned, written once by the workflow that inserts the draft):
 *   { method, channel, evidence, recordedAt }
 * payload.aiConversions (server-owned, legacy): runs of the retired Generator AI Conversion that
 *   older drafts recorded. Kept and reported as stored; nothing writes new entries.
 *
 * Drafts saved before creationOrigin existed are classified from provenance they already store:
 *   templateExtraction.factsSource "ai" / "deterministic"  → AI Generated / Manual · Template Builder
 *   origin "manual_update"                                 → Manual · Manual Update
 *   draftSource structured_verified                        → AI Generated · Monitoring
 *   draftSource deterministic fallback / sparse seed       → Automated · Monitoring
 *   draftSource unverified_legacy_convert                  → AI Generated · Generator
 *   updateId only                                          → Automated · Monitoring (AI use not recorded)
 *   nothing recorded                                       → Unknown / Legacy
 */

const { DRAFT_SOURCES } = require("./documentIntelligence/draftSources");

const CREATION_METHODS = Object.freeze({
  AI_GENERATED: "ai_generated",
  MANUAL: "manual",
  AUTOMATED: "automated",
  UNKNOWN: "unknown"
});

const CREATION_CHANNELS = Object.freeze({
  GENERATOR: "generator",
  TEMPLATE_BUILDER: "template_builder",
  MANUAL_UPDATE: "manual_update",
  MONITORING: "monitoring",
  GEMINI_API: "gemini_api",
  GEMINI_APP: "gemini_app"
});

const METHOD_LABELS = Object.freeze({
  ai_generated: "AI Generated",
  manual: "Manual",
  automated: "Automated",
  unknown: "Unknown / Legacy"
});

const CHANNEL_LABELS = Object.freeze({
  generator: "Generator",
  template_builder: "Template Builder (PDF)",
  manual_update: "Manual Update",
  monitoring: "Monitoring",
  gemini_api: "Gemini API",
  gemini_app: "Gemini App / External"
});

const METHOD_SET = new Set(Object.values(CREATION_METHODS));
const CHANNEL_SET = new Set(Object.values(CREATION_CHANNELS));

function objectOf(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function isoOrNull(value) {
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function aiConversionSummary(list) {
  const runs = Array.isArray(list) ? list.filter((x) => x && typeof x === "object") : [];
  if (!runs.length) return null;
  const last = runs[runs.length - 1];
  return { count: runs.length, lastAt: last.issuedAt || null, recordedAt: last.recordedAt || null };
}

function result(method, channel, evidence, extra = {}) {
  const m = METHOD_SET.has(method) ? method : CREATION_METHODS.UNKNOWN;
  const c = CHANNEL_SET.has(channel) ? channel : null;
  return {
    method: m,
    label: METHOD_LABELS[m],
    channel: c,
    channelLabel: c ? CHANNEL_LABELS[c] : null,
    evidence: evidence || null,
    legacy: false,
    ...extra
  };
}

function legacyCreation(p) {
  const te = objectOf(p.templateExtraction);
  if (p.templateExtraction && typeof p.templateExtraction === "object") {
    if (te.factsSource === "ai") return result(CREATION_METHODS.AI_GENERATED, CREATION_CHANNELS.TEMPLATE_BUILDER, "templateExtraction.factsSource", { legacy: true });
    if (te.factsSource === "deterministic")
      return result(CREATION_METHODS.MANUAL, CREATION_CHANNELS.TEMPLATE_BUILDER, "templateExtraction.factsSource", { legacy: true });
    return result(CREATION_METHODS.UNKNOWN, CREATION_CHANNELS.TEMPLATE_BUILDER, "templateExtraction", { legacy: true });
  }
  if (p.origin === "manual_update") return result(CREATION_METHODS.MANUAL, CREATION_CHANNELS.MANUAL_UPDATE, "origin", { legacy: true });
  if (p.draftSource === DRAFT_SOURCES.STRUCTURED_VERIFIED)
    return result(CREATION_METHODS.AI_GENERATED, CREATION_CHANNELS.MONITORING, "draftSource", { legacy: true });
  if (p.draftSource === DRAFT_SOURCES.DETERMINISTIC_VERIFIED_FALLBACK || p.draftSource === DRAFT_SOURCES.SPARSE_SEED)
    return result(CREATION_METHODS.AUTOMATED, CREATION_CHANNELS.MONITORING, "draftSource", { legacy: true });
  if (p.draftSource === DRAFT_SOURCES.UNVERIFIED_LEGACY_CONVERT)
    return result(CREATION_METHODS.AI_GENERATED, CREATION_CHANNELS.GENERATOR, "draftSource", { legacy: true });
  const updateId = Number(p.updateId != null ? p.updateId : p.update_id);
  if (Number.isInteger(updateId) && updateId > 0)
    return result(CREATION_METHODS.AUTOMATED, CREATION_CHANNELS.MONITORING, "updateId", { legacy: true, aiUse: "not_recorded" });
  return result(CREATION_METHODS.UNKNOWN, null, null, { legacy: true });
}

/**
 * @param {object} payload a draft payload
 * @returns {{ method: string, label: string, channel: string|null, channelLabel: string|null, evidence: string|null,
 *   legacy: boolean, recordedAt?: string|null, aiUse?: string, aiConversionLater?: { count: number, lastAt: string|null } }}
 */
function classifyDraftCreation(payload) {
  const p = objectOf(payload);
  const rec = objectOf(p.creationOrigin);
  const ai = aiConversionSummary(p.aiConversions);
  let out;
  if (METHOD_SET.has(rec.method)) {
    out = result(rec.method, rec.channel, rec.evidence ? `creationOrigin:${rec.evidence}` : "creationOrigin", { recordedAt: rec.recordedAt || null });
  } else {
    out = legacyCreation(p);
  }
  if (ai && out.method !== CREATION_METHODS.AI_GENERATED) out.aiConversionLater = { count: ai.count, lastAt: ai.lastAt };
  return out;
}

/** Record written by a trusted server workflow when it inserts the draft. */
function buildCreationOrigin({ method, channel, evidence, now = new Date() }) {
  if (!METHOD_SET.has(method)) throw new Error(`Unknown draft creation method "${method}"`);
  if (!CHANNEL_SET.has(channel)) throw new Error(`Unknown draft creation channel "${channel}"`);
  return { method, channel, evidence: evidence ? String(evidence).slice(0, 64) : null, recordedAt: isoOrNull(now) };
}

/**
 * Creation record for a NEW draft saved from the Generator. `contentOrigin` is what the editor
 * declares: `{ aiConversions: [] }`. The Generator has no AI Conversion any more, so an editor that
 * still declares conversions (a stale cached script) is "unknown" — its AI output cannot be proven
 * and it is not manual either. An editor that declares nothing gives "unknown", never "manual".
 */
function generatorCreationFromDeclaration(contentOrigin, { now = Date.now() } = {}) {
  const channel = CREATION_CHANNELS.GENERATOR;
  if (!contentOrigin || typeof contentOrigin !== "object" || Array.isArray(contentOrigin)) {
    return { creationOrigin: buildCreationOrigin({ method: CREATION_METHODS.UNKNOWN, channel, evidence: "not_declared", now }) };
  }
  const declared = Array.isArray(contentOrigin.aiConversions) ? contentOrigin.aiConversions.length : 0;
  if (declared) return { creationOrigin: buildCreationOrigin({ method: CREATION_METHODS.UNKNOWN, channel, evidence: "ai_conversion_unverified", now }) };
  return { creationOrigin: buildCreationOrigin({ method: CREATION_METHODS.MANUAL, channel, evidence: "no_ai_conversion", now }) };
}

module.exports = {
  CREATION_METHODS,
  CREATION_CHANNELS,
  METHOD_LABELS,
  CHANNEL_LABELS,
  classifyDraftCreation,
  buildCreationOrigin,
  generatorCreationFromDeclaration
};
