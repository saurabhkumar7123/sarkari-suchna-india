"use strict";

/**
 * Dynamic Draft Templates: configurable section layout of Generator drafts per recruitment
 * stage. Separate from PDF Extraction Templates (../templateBuilder).
 */

const definition = require("./definition");
const presets = require("./presets");
const layout = require("./layout");
const publishGate = require("./publishGate");

/** Presentation-model layout (order, titles, fact sources) for a resolved template. */
function presentationLayout(resolved) {
  if (!resolved || !resolved.definition) return null;
  return {
    ref: resolved.ref || null,
    name: resolved.name || null,
    versionNo: resolved.versionNo ?? null,
    sha: resolved.sha || null,
    stage: resolved.definition.stage,
    sections: resolved.definition.sections.map((s) => ({
      id: s.id,
      title: s.title,
      binding: s.binding || null,
      enabled: s.enabled !== false,
      optional: Boolean(s.optional)
    }))
  };
}

/** Pin stored on a draft: which immutable template version structured it. */
function templatePin(resolved, extra = {}) {
  if (!resolved) return null;
  return {
    ref: resolved.ref,
    templateId: resolved.id ?? null,
    versionId: resolved.versionId ?? null,
    versionNo: resolved.versionNo ?? null,
    builtinVersion: resolved.builtinVersion || null,
    sha: resolved.sha,
    stage: resolved.stage,
    name: resolved.name,
    ...extra
  };
}

module.exports = {
  ...definition,
  ...presets,
  ...layout,
  ...publishGate,
  presentationLayout,
  templatePin
};
