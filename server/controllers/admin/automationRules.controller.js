"use strict";

/**
 * /api/admin/automation-rules — Recruitment Identity Rules and Stage Detection Rules.
 * Previews are read-only: they never change records, never fetch a source and never call AI.
 */

const logger = require("../../utils/logger");
const { recordActivity } = require("../../services/adminActivity.service");
const ruleStore = require("../../lib/recruitment/automationRules/ruleStore");
const identityRules = require("../../lib/recruitment/automationRules/identityRules");
const stageRules = require("../../lib/recruitment/automationRules/stageRules");
const { IDENTITY_SAMPLES, STAGE_SAMPLES } = require("../../lib/recruitment/automationRules/previewSamples");
const { automationSafetyStatus } = require("../../lib/recruitment/automationRules/safetyStatus");

function send(res, data, status = 200) {
  return res.status(status).json({ success: true, data });
}

function fail(res, err) {
  const status = err && err.statusCode ? err.statusCode : 500;
  if (status >= 500) logger.error("automation-rules: request failed", { message: err && err.message, code: err && err.code });
  const body = { success: false, message: status >= 500 ? "Automation rules request failed" : err.message, code: err.code || null };
  if (err.errors) body.errors = err.errors;
  if (err.currentRowVersion != null) body.currentRowVersion = err.currentRowVersion;
  return res.status(status).json(body);
}

function wrap(fn) {
  return async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      fail(res, err);
    }
  };
}

function actorOf(req) {
  return req.user && req.user.username ? String(req.user.username) : null;
}

function activity(req, action, target) {
  return recordActivity({
    admin: actorOf(req) || "admin",
    action,
    target: String(target),
    status: "success",
    ip: req.ip,
    userAgent: String(req.headers["user-agent"] || ""),
    requestId: req.id || ""
  }).catch(() => {});
}

function kindOf(req) {
  const kind = String(req.params.kind || "");
  if (!["identity", "stage"].includes(kind)) {
    const err = new Error("Unknown rule set");
    err.statusCode = 404;
    throw err;
  }
  return kind;
}

/** Edited-but-unsaved rules are validated before a preview uses them. */
function previewDefinition(kind, definition) {
  if (!definition) return ruleStore.getRuleSet(kind).definition;
  const check = kind === "identity" ? identityRules.validateIdentityRules(definition) : stageRules.validateStageRules(definition);
  if (!check.ok) {
    const err = new Error("The edited rules have problems; fix them to preview");
    err.statusCode = 400;
    err.code = "rules_invalid";
    err.errors = check.errors;
    throw err;
  }
  return check.value;
}

function meta() {
  return {
    identity: {
      signals: identityRules.SIGNALS.map((s) => ({ key: s, ...identityRules.SIGNAL_INFO[s] })),
      modes: [
        { key: "required", label: "Required", help: "Must be stated on both sides and agree; otherwise it is not a match." },
        { key: "weighted", label: "Weighted", help: "Adds its weight to the score when both sides agree. Missing on one side is neutral." },
        { key: "optional", label: "Optional", help: "Compared and shown to the reviewer, but not scored." },
        { key: "ignored", label: "Ignored", help: "Not compared." }
      ],
      decisions: [
        { key: "existing", label: "Existing recruitment" },
        { key: "new", label: "New recruitment" },
        { key: "duplicate", label: "Duplicate" },
        { key: "uncertain", label: "Uncertain — Needs Review" }
      ],
      samples: IDENTITY_SAMPLES.map((s) => ({ id: s.id, label: s.label, incoming: s.incoming, candidates: s.candidates })),
      defaults: ruleStore.defaultsFor("identity")
    },
    stage: {
      stages: Object.entries(stageRules.STAGES).map(([key, s]) => ({ key, ...s })),
      fieldKeys: stageRules.FIELD_KEYS,
      weights: stageRules.WEIGHTS,
      samples: STAGE_SAMPLES,
      defaults: ruleStore.defaultsFor("stage")
    }
  };
}

module.exports = {
  overview: wrap(async (req, res) =>
    send(res, {
      identity: ruleStore.getRuleSet("identity"),
      stage: ruleStore.getRuleSet("stage"),
      history: ruleStore.listHistory(null, 20),
      meta: meta(),
      safety: automationSafetyStatus()
    })
  ),
  history: wrap(async (req, res) => send(res, ruleStore.listHistory(req.query.kind || null, req.query.limit))),
  save: wrap(async (req, res) => {
    const kind = kindOf(req);
    const data = await ruleStore.saveRuleSet(kind, req.body.definition, {
      expectedRowVersion: req.body.expectedRowVersion,
      actor: actorOf(req),
      reason: req.body.reason || null
    });
    await activity(req, `automation_rules_${kind}_saved`, `v${data.rowVersion}`);
    return send(res, data);
  }),
  reset: wrap(async (req, res) => {
    const kind = kindOf(req);
    const data = await ruleStore.resetRuleSet(kind, {
      expectedRowVersion: req.body.expectedRowVersion,
      actor: actorOf(req),
      reason: req.body.reason || null
    });
    await activity(req, `automation_rules_${kind}_reset`, `v${data.rowVersion}`);
    return send(res, data);
  }),
  previewIdentity: wrap(async (req, res) => {
    const rules = previewDefinition("identity", req.body.definition);
    const sample = req.body.sampleId ? IDENTITY_SAMPLES.find((s) => s.id === req.body.sampleId) : null;
    const incoming = sample ? sample.incoming : req.body.incoming || {};
    let candidates = sample ? sample.candidates : req.body.candidates || [];
    let lookedUp = false;
    if (!sample && req.body.useExistingRecruitments) {
      // Read-only lookup of canonical recruitments (same lookup the document pipeline uses).
      const { lookupRecruitmentCandidatesByIdentity } = require("../../services/recruitmentCandidateLookup.service");
      const found = await lookupRecruitmentCandidatesByIdentity({
        organization: incoming.organization || null,
        department: incoming.organization || null,
        exam_name: incoming.exam_name || null,
        post_name: incoming.post_name || null,
        advertisement_no: incoming.advertisement_no || null,
        recruitment_year: incoming.recruitment_year || null,
        cycle_year: incoming.recruitment_year || null
      });
      candidates = [...candidates, ...(found || [])];
      lookedUp = true;
    }
    const result = identityRules.evaluateIdentityRules({ rules, incoming, candidates });
    return send(res, { ...result, lookedUp, preview: true, recordsChanged: 0 });
  }),
  previewStage: wrap(async (req, res) => {
    const rules = previewDefinition("stage", req.body.definition);
    const sample = req.body.sampleId ? STAGE_SAMPLES.find((s) => s.id === req.body.sampleId) : null;
    const input = sample || req.body;
    const result = stageRules.evaluateStageRules({
      rules,
      title: input.title || "",
      url: input.url || "",
      text: input.text || "",
      fields: input.fields || {}
    });
    const comparison = input.classifierEventType
      ? stageRules.compareWithClassifier(result, input.classifierEventType, input.classifierConfidence || "medium")
      : null;
    const decision = comparison ? (comparison.needsReview ? "needs_review" : "auto_allowed") : result.needsReview ? "needs_review" : "auto_allowed";
    return send(res, { ...result, comparison, decision, preview: true, recordsChanged: 0 });
  })
};
