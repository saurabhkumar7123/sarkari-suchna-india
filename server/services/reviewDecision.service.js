"use strict";

/**
 * Review Center — Matching & Decision.
 *
 * View (read-only): the proposed decision (Existing / New / Duplicate / Uncertain) from the admin
 * Identity Rules, every candidate recruitment with matched / conflicting / missing signals, the
 * stage evidence, and old-vs-new facts side by side (changed / added / not in new / conflict).
 *
 * Actions reuse the existing flows — resolveNeedsMatching (attach / create_parent) and
 * updateReviewDecision (reject / under review) — and add:
 *   - a state token: a decision made on a screen that is no longer current is refused (409);
 *   - confirmation for every consequential action;
 *   - "approve new" only after a fresh duplicate check, never for an unresolved strong / possible /
 *     ambiguous candidate without an explicit acknowledgement and reason, never if the check failed;
 *   - idempotent retries (an action already reflected in the stored state returns that state and
 *     never creates a second recruitment);
 *   - decision history on the review item + an enterprise audit event with actor and reason.
 * Rejected, frozen and published items accept no decision.
 */

const crypto = require("crypto");
const logger = require("../utils/logger");
const { evaluateIdentityRules } = require("../lib/recruitment/automationRules/identityRules");
const { evaluateStageRules, STAGE_BY_EVENT_TYPE, STAGES } = require("../lib/recruitment/automationRules/stageRules");
const ruleStore = require("../lib/recruitment/automationRules/ruleStore");
const { diffVerifiedFacts } = require("../lib/recruitment/documentIntelligence/factDiff");
const { resolveNeedsMatchingCandidates, pickRecruitmentId } = require("../lib/recruitment/normalizeNeedsMatchingCandidates");
const { factTitle, DATE_FACTS } = require("../lib/recruitment/dateFactLabels");

const ACTIONS = Object.freeze(["accept_match", "choose_match", "approve_new", "mark_duplicate", "reject", "needs_review", "no_material_change"]);
const TERMINAL = new Set(["rejected", "frozen", "published"]);
const DOWNSTREAM_EVENT_TYPES = new Set(["correction", "exam_date", "city_intimation", "admit_card", "answer_key", "objection", "result", "final_result", "dv", "medical", "joining"]);
const IDENTITY_KEYS = Object.freeze(["organization", "exam_name", "post_name", "advertisement_no", "notification_no", "recruitment_year"]);
const RESOLVED_FIELD_STATES = new Set(["verified", "manually_corrected"]);
const CRITICAL_PROBLEM_CODES = new Set([
  "VACANCY_TOTAL_MISMATCH",
  "FACT_CONFLICT",
  "DIFF_CONFLICT",
  "GROUNDING_FAILED",
  "OCR_TEXT_UNVERIFIED",
  "STAGE_DISAGREEMENT",
  "EXAM_IDENTITY_AMBIGUOUS",
  "EXISTING_FACTS_UNAVAILABLE",
  "IDENTITY_RULES_REVIEW",
  "STAGE_RULES_REVIEW"
]);
const DOC_TYPE_BY_EVENT = Object.freeze({
  notification: "NEW_RECRUITMENT",
  short_notification: "NEW_RECRUITMENT",
  correction: "CORRIGENDUM",
  exam_date: "EXAM_NOTICE",
  admit_card: "ADMIT_CARD",
  answer_key: "ANSWER_KEY",
  result: "RESULT",
  final_result: "FINAL_RESULT"
});

function httpError(statusCode, code, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function obj(v) {
  return v && typeof v === "object" && !Array.isArray(v) ? v : {};
}

function str(v) {
  if (v == null) return null;
  const s = String(v).replace(/\s+/g, " ").trim();
  return s || null;
}

function positiveId(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function humanize(field) {
  const base = String(field || "").replace(/^important_dates:/, "");
  if (DATE_FACTS[base]) return factTitle(base);
  return base.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Identity of the new document: Template Builder fields > document analysis > detected notice. */
function incomingIdentity(row, te) {
  const out = {};
  const sources = {};
  const notice = { ...obj(row.raw_notice), ...obj(row.normalized_notice) };
  const noticeKeys = {
    organization: ["organization", "department", "board"],
    exam_name: ["exam_name", "examName"],
    post_name: ["post_name", "postName"],
    advertisement_no: ["advertisement_no", "advertisementNo"],
    recruitment_year: ["recruitment_year", "cycle_year", "recruitmentYear"]
  };
  for (const [k, keys] of Object.entries(noticeKeys)) {
    const v = keys.map((x) => str(notice[x])).find(Boolean);
    if (v) {
      out[k] = v;
      sources[k] = "detected notice";
    }
  }
  const di = obj(obj(row.processor_output).documentIntelligence);
  for (const k of IDENTITY_KEYS) {
    const f = obj(obj(di.identity)[k]);
    if (str(f.value)) {
      out[k] = str(f.value);
      sources[k] = "document analysis";
    }
  }
  for (const f of (te && Array.isArray(te.fields) ? te.fields : [])) {
    if (!IDENTITY_KEYS.includes(f.key) || f.value == null || f.state === "missing" || f.state === "conflicting") continue;
    out[f.key] = str(f.value);
    sources[f.key] = RESOLVED_FIELD_STATES.has(f.state) ? "PDF (verified by a person)" : "PDF (not yet verified)";
  }
  if (!out.advertisement_no && out.notification_no) out.advertisement_no = out.notification_no;
  return { identity: out, sources };
}

/** Facts of the new document, in the verified-facts shape factDiff reads. */
function incomingFacts(row, te) {
  if (te && Array.isArray(te.fields)) {
    const facts = {};
    for (const f of te.fields) {
      if (!f || f.value == null || f.type === "table" || ["missing", "exception", "conflicting", "uncertain"].includes(f.state)) continue;
      if (Array.isArray(f.value)) {
        facts[f.key] = f.value.map((r) => ({ label: r.label, value: r.value != null ? r.value : r.new_value, page: r.page, evidence: r.evidence, field: r.field, old_value: r.old_value, new_value: r.new_value }));
      } else {
        facts[f.key] = { value: String(f.value), page: f.page || null, evidence: f.evidence || null, state: f.state };
      }
    }
    return { facts, basis: "template_builder_fields" };
  }
  const di = obj(obj(row.processor_output).documentIntelligence);
  if (di.facts && typeof di.facts === "object") return { facts: di.facts, basis: "document_analysis" };
  return { facts: {}, basis: "none" };
}

function documentTypeOf(row, te) {
  const di = obj(obj(row.processor_output).documentIntelligence);
  const proposal = obj(obj(row.processor_output).reviewContentProposal);
  return (te && te.classification && te.classification.documentType) || di.documentType || proposal.documentType || DOC_TYPE_BY_EVENT[String(row.event_type || "").toLowerCase()] || null;
}

function comparisonRows(diff) {
  const label = { ADD: "added", UPDATE: "changed", NO_CHANGE: "same", CONFLICT: "conflict" };
  return diff.entries
    .filter((e) => !(e.action === "KEEP" && e.previousValue == null))
    .map((e) => ({
      field: e.field,
      label: e.label || humanize(e.field),
      oldValue: e.previousValue,
      newValue: e.action === "KEEP" ? null : e.newValue,
      status: e.action === "KEEP" ? "not_in_new" : label[e.action] || e.action.toLowerCase(),
      reason: e.reason || null,
      page: e.page,
      evidence: e.evidence,
      requiresHumanApproval: Boolean(e.requiresHumanApproval)
    }));
}

function stateTokenOf(row, draft) {
  const basis = [
    row.id,
    row.status,
    row.recruitment_id == null ? null : Number(row.recruitment_id),
    row.recruitment_event_id == null ? null : Number(row.recruitment_event_id),
    row.decision || null,
    row.updated_at ? new Date(row.updated_at).toISOString() : null,
    draft ? draft.status : null,
    draft && draft.recruitment_id != null ? Number(draft.recruitment_id) : null
  ];
  return crypto.createHash("sha256").update(JSON.stringify(basis)).digest("hex").slice(0, 24);
}

function isNoMaterialChange(comparison) {
  const summary = obj(comparison && comparison.summary);
  return (
    comparison &&
    comparison.available !== false &&
    Number(summary.changed || 0) === 0 &&
    Number(summary.added || 0) === 0 &&
    Number(summary.conflicts || 0) === 0 &&
    Number(summary.same || 0) + Number(summary.notInNew || 0) > 0
  );
}

function createReviewDecisionService(deps = {}) {
  const reviews = deps.reviewService || require("./recruitmentReview.service");
  const reviewRepo = deps.reviewRepository || require("../repositories/recruitmentReview.repository");
  const drafts = deps.generatorDraftService || require("./generatorDraft.service");
  const recruitments = deps.recruitmentRepository || require("../repositories/recruitment.repository");
  const lifecycle = deps.lifecycleService || null;
  const lookupCandidates =
    deps.lookupCandidates || ((notice) => require("./recruitmentCandidateLookup.service").lookupRecruitmentCandidatesByIdentity(notice));
  const loadExistingFacts =
    deps.loadExistingFacts ||
    (async (recruitmentId) => {
      const row = await require("../repositories/enterprise/recruitmentEnterprise.repository").getByRecruitmentId(recruitmentId, { includeDeleted: true });
      if (!row) return null;
      if (row.metadata == null || typeof row.metadata !== "object") throw new Error("stored recruitment metadata is unreadable");
      return obj(row.metadata.verifiedFacts);
    });
  const activeRules = deps.rules || (() => ({ identity: ruleStore.getActiveDefinition("identity"), stage: ruleStore.getActiveDefinition("stage") }));
  const recordAudit =
    deps.recordAudit ||
    (async (event) => {
      try {
        await require("../repositories/enterprise/auditEnterprise.repository").recordEvent(event);
      } catch (err) {
        logger.warn("review-decision: audit record failed", { message: err && err.message });
      }
    });
  const inFlight = new Set();

  function lifecycleService() {
    return lifecycle || require("./recruitmentLifecycle.service");
  }

  async function permanentDraftForRecruitment(recruitmentId) {
    if (typeof drafts.listDraftsByRecruitmentId !== "function") return null;
    const listed = await drafts.listDraftsByRecruitmentId(recruitmentId, { limit: 50 });
    const rows = Array.isArray(listed) ? listed : Array.isArray(listed && listed.data) ? listed.data : [];
    for (const candidate of rows) {
      if (!candidate || candidate.id == null || String(candidate.status) !== "draft") continue;
      const draft = await drafts.getDraftById(candidate.id);
      if (draft && String(draft.status) === "draft" && Number(draft.recruitment_id) === Number(recruitmentId)) {
        return draft;
      }
    }
    return null;
  }

  async function persistProcessorPatch(reviewId, patch) {
    if (!reviewRepo || typeof reviewRepo.updateProcessorOutput !== "function") {
      throw httpError(503, "review_storage_unavailable", "Review decision could not be saved");
    }
    const fresh = await reviews.getReviewItemById(reviewId);
    if (!fresh) throw httpError(404, "review_not_found", "Review item not found");
    const processor = obj(fresh.processor_output);
    const updated = await reviewRepo.updateProcessorOutput(reviewId, { ...processor, ...patch }, {});
    if (!updated) throw httpError(409, "review_update_failed", "Review decision could not be saved");
    return updated;
  }

  async function ensureUpdateProposal(reviewId, recruitmentId) {
    const fresh = await reviews.getReviewItemById(reviewId);
    if (!fresh) throw httpError(404, "review_not_found", "Review item not found");
    const processor = obj(fresh.processor_output);
    const existingProposal = obj(processor.updateProposal);
    if (
      Number(existingProposal.recruitmentId) === Number(recruitmentId) &&
      existingProposal.combinedPreview &&
      existingProposal.permanentDraftId
    ) {
      return existingProposal;
    }
    const content = obj(processor.reviewContentProposal);
    const updateText = typeof content.text === "string" ? content.text.trim() : "";
    if (!updateText) {
      throw httpError(409, "update_proposal_content_missing", "AI-reviewed update content is unavailable; no Draft was created.");
    }
    const draft = await permanentDraftForRecruitment(recruitmentId);
    if (!draft) {
      throw httpError(409, "permanent_recruitment_draft_missing", `Recruitment #${recruitmentId} has no existing permanent Draft. No new Draft was created.`);
    }
    const draftPayload = obj(draft.payload);
    const oldText =
      typeof draftPayload.data === "string"
        ? draftPayload.data.trim()
        : typeof draftPayload.content === "string"
          ? draftPayload.content.trim()
          : "";
    if (!oldText) {
      throw httpError(409, "permanent_recruitment_draft_content_missing", `The existing Draft for Recruitment #${recruitmentId} has no previewable content.`);
    }
    const comparisonView = await buildDecisionView(reviewId, { compareWith: recruitmentId });
    if (!comparisonView.facts.available) {
      throw httpError(409, "update_comparison_unavailable", comparisonView.facts.reason || "The update could not be compared with the existing Recruitment.");
    }
    const classifications = [];
    const { mergePublisherSectionText } = require("../lib/recruitment/preparationPipeline/updateMergeContext");
    const combinedText = mergePublisherSectionText(oldText, updateText, {
      eventType: fresh.event_type,
      collectClassifications: classifications
    });
    const proposal = {
      id: `review-${reviewId}-recruitment-${recruitmentId}`,
      status: "pending",
      recruitmentId: Number(recruitmentId),
      permanentDraftId: Number(draft.id),
      documentType: content.documentType || documentTypeOf(fresh, null),
      documentHash: content.documentHash || null,
      createdAt: new Date().toISOString(),
      comparison: comparisonView.facts,
      combinedPreview: {
        text: combinedText,
        classifications,
        baseDraftId: Number(draft.id)
      }
    };
    await persistProcessorPatch(reviewId, {
      updateProposal: proposal,
      reviewOutcome: "existing_recruitment_update"
    });
    return proposal;
  }

  async function ensureNewRecruitmentDraft(reviewId, recruitmentId, audit) {
    const fresh = await reviews.getReviewItemById(reviewId);
    if (!fresh) throw httpError(404, "review_not_found", "Review item not found");
    const processor = obj(fresh.processor_output);
    const linked = await permanentDraftForRecruitment(recruitmentId);
    if (linked) {
      await persistProcessorPatch(reviewId, {
        draftId: Number(linked.id),
        reviewOutcome: "new_recruitment_approved"
      });
      return linked;
    }
    const content = obj(processor.reviewContentProposal);
    const text = str(content.text);
    if (!text || content.documentType !== "NEW_RECRUITMENT") {
      throw httpError(409, "new_recruitment_draft_content_missing", "A verified new-recruitment Draft proposal is unavailable. No Draft was created.");
    }
    const draft = await drafts.saveDraft({
      payload: {
        title: str(content.title) || fresh.title || "New recruitment",
        data: text,
        pageUrl: fresh.source_url || null,
        updateId: fresh.update_id || null,
        documentType: content.documentType,
        documentHash: content.documentHash || null
      },
      recruitmentId,
      recruitmentEventId: fresh.recruitment_event_id || null,
      explicitRecruitmentBinding: true,
      audit
    });
    if (!draft || !positiveId(draft.id)) {
      throw httpError(500, "new_recruitment_draft_save_failed", "The Recruitment was confirmed, but its Draft could not be saved. Retry this decision to resume safely.");
    }
    await persistProcessorPatch(reviewId, {
      draftId: Number(draft.id),
      reviewOutcome: "new_recruitment_approved"
    });
    return draft;
  }

  async function loadContext(reviewId) {
    const row = await reviews.getReviewItemById(reviewId);
    if (!row) throw httpError(404, "review_not_found", "Review item not found");
    const draftId = positiveId(obj(row.processor_output).draftId);
    let draft = null;
    if (draftId) {
      try {
        draft = await drafts.getDraftById(draftId);
      } catch {
        draft = null;
      }
    }
    const te = draft && draft.payload && draft.payload.templateExtraction ? draft.payload.templateExtraction : null;
    let status = row.status;
    if (draft && String(draft.status) === "published") status = "published";
    return { row: { ...row, status }, draft, te };
  }

  async function candidateRows(row, te, incoming) {
    const ids = new Set();
    for (const c of resolveNeedsMatchingCandidates(row)) {
      const id = pickRecruitmentId(c);
      if (id) ids.add(id);
    }
    const processor = obj(row.processor_output);
    const selected = positiveId(obj(processor.selectedRecruitment).id || processor.recruitmentId);
    if (selected) ids.add(selected);
    if (positiveId(row.recruitment_id)) ids.add(Number(row.recruitment_id));
    for (const c of (te && te.matching && te.matching.candidates) || []) {
      const id = positiveId(c.recruitmentId || c.id);
      if (id) ids.add(id);
    }
    const rows = [];
    for (const id of ids) {
      try {
        const r = await recruitments.getRecruitmentById(id);
        if (r) rows.push(r);
      } catch {
        /* a missing recruitment is simply not a candidate */
      }
    }
    // Fresh, read-only duplicate check against canonical recruitments.
    let lookupOk = true;
    let lookupError = null;
    const notice = {
      organization: incoming.organization || null,
      department: incoming.organization || null,
      exam_name: incoming.exam_name || null,
      post_name: incoming.post_name || null,
      advertisement_no: incoming.advertisement_no || null,
      recruitment_year: incoming.recruitment_year || null,
      cycle_year: incoming.recruitment_year || null
    };
    if (Object.values(notice).some(Boolean)) {
      try {
        for (const r of (await lookupCandidates(notice)) || []) {
          if (r && r.id != null && !rows.some((x) => Number(x.id) === Number(r.id))) rows.push(r);
        }
      } catch (err) {
        lookupOk = false;
        lookupError = err && err.message ? err.message : String(err);
      }
    } else {
      lookupOk = false;
      lookupError = "the new document states no identity to look up";
    }
    return { rows, lookupOk, lookupError };
  }

  async function factComparison(row, te, recruitmentId) {
    if (!recruitmentId) return { available: false, reason: "No recruitment selected to compare with", rows: [] };
    let existing;
    try {
      existing = await loadExistingFacts(recruitmentId);
    } catch (err) {
      return { available: false, recruitmentId, reason: `Stored facts could not be read (${err.message}); compare by hand`, rows: [], critical: true };
    }
    const { facts, basis } = incomingFacts(row, te);
    const documentType = documentTypeOf(row, te);
    const diff = diffVerifiedFacts({ existing: existing || {}, incoming: facts, documentType });
    const rows = comparisonRows(diff);
    return {
      available: true,
      recruitmentId,
      documentType,
      basis,
      storedFactsFound: Boolean(existing && Object.keys(existing).length),
      rows,
      summary: {
        changed: rows.filter((r) => r.status === "changed").length,
        added: rows.filter((r) => r.status === "added").length,
        notInNew: rows.filter((r) => r.status === "not_in_new").length,
        conflicts: rows.filter((r) => r.status === "conflict").length,
        same: rows.filter((r) => r.status === "same").length
      }
    };
  }

  function criticalChecks(row, te, draft) {
    const out = [];
    const gate = draft ? safeGate(draft) : null;
    const open = new Set(((gate && gate.blocks) || []).filter((b) => b.code === "CRITICAL_CHECK_UNRESOLVED").map((b) => `${b.check}|${b.field || ""}`));
    for (const c of (te && te.criticalChecks) || []) {
      const resolved = ![...open].some((k) => k.startsWith(`${c.code}|`));
      out.push({ code: c.code, message: c.message, fields: c.fields || [], resolved });
    }
    const di = obj(obj(row.processor_output).documentIntelligence);
    for (const p of (di.validation && di.validation.problems) || []) {
      if (CRITICAL_PROBLEM_CODES.has(p.code) && !out.some((x) => x.code === p.code)) out.push({ code: p.code, message: p.message, fields: p.field ? [p.field] : [], resolved: false });
    }
    return out;
  }

  function safeGate(draft) {
    try {
      return require("../lib/recruitment/templateBuilder/publishGate").evaluateTemplateDraftPublishGate(draft);
    } catch {
      return null;
    }
  }

  function stageView(row, te) {
    const di = obj(obj(row.processor_output).documentIntelligence);
    if (di.stageRules) return { ...di.stageRules, source: "document analysis" };
    const rules = activeRules().stage;
    const { facts } = incomingFacts(row, te);
    const r = evaluateStageRules({ rules, title: row.title || "", url: row.source_url || "", text: "", fields: facts });
    const reviewStage = STAGE_BY_EVENT_TYPE[String(row.event_type || "").toLowerCase()] || null;
    return {
      ...r,
      source: "title and fields only (no document text stored)",
      reviewEventType: row.event_type || null,
      reviewStageLabel: reviewStage ? STAGES[reviewStage].label : null
    };
  }

  function duplicateInfo(row, te) {
    const processor = obj(row.processor_output);
    if (te && te.duplicate && te.duplicate.isDuplicate) {
      return { isDuplicate: true, reason: `The same PDF already produced draft #${te.duplicate.draftId || "?"}`, confirmedBy: te.duplicate.confirmedBy || null };
    }
    if (processor.duplicateOf) return { isDuplicate: true, reason: `Duplicate of ${JSON.stringify(processor.duplicateOf).slice(0, 120)}`, confirmedBy: null };
    return { isDuplicate: false };
  }

  function allowedActions(row, view) {
    if (TERMINAL.has(row.status)) {
      return { actions: [], blockedReason: `This review item is ${row.status}; no matching decision can be made here.` };
    }
    if (obj(row.processor_output).reviewOutcome === "no_material_change") {
      return { actions: [], blockedReason: "No material change was confirmed for this document." };
    }
    const actions = [];
    const ev = view.identity;
    if (ev.proposedDecision === "existing" && ev.proposedRecruitmentId) actions.push({ action: "accept_match", recruitmentId: ev.proposedRecruitmentId, label: `Accept match with #${ev.proposedRecruitmentId}` });
    actions.push({ action: "choose_match", label: "Choose / correct the recruitment" });
    const risky = ev.candidates.filter((c) => ["strong", "possible", "ambiguous", "insufficient"].includes(c.outcome));
    const newGuard = [];
    if (!view.duplicateCheck.ok) newGuard.push(`Duplicate check could not run (${view.duplicateCheck.error}); approving a new recruitment is blocked`);
    if (risky.length) newGuard.push(`${risky.length} existing recruitment(s) may be the same — acknowledge and give a reason to create a new one`);
    if (DOWNSTREAM_EVENT_TYPES.has(String(row.event_type || "").toLowerCase())) newGuard.push("This is a later-stage document; it normally belongs to an existing recruitment");
    if (positiveId(row.recruitment_id)) newGuard.push(`Already linked to recruitment #${row.recruitment_id}`);
    const processor = obj(row.processor_output);
    const proposal = obj(processor.reviewContentProposal);
    const hasDraftContent = Boolean(str(proposal.text) || positiveId(processor.draftId));
    const newRecruitmentDocument = documentTypeOf(row, null) === "NEW_RECRUITMENT";
    if (!newRecruitmentDocument) newGuard.push("Only an AI-classified new recruitment notification can create a Recruitment draft");
    if (!hasDraftContent) newGuard.push("No verified document content is available to create a Draft after confirmation");
    actions.push({
      action: "approve_new",
      label: "Approve as a new recruitment",
      blocked:
        !view.duplicateCheck.ok ||
        positiveId(row.recruitment_id) != null ||
        !newRecruitmentDocument ||
        !hasDraftContent,
      warnings: newGuard
    });
    actions.push({ action: "mark_duplicate", label: "Mark as duplicate" });
    actions.push({ action: "reject", label: "Reject" });
    actions.push({ action: "needs_review", label: "Keep in Needs Review" });
    if (view.updateProposal && isNoMaterialChange(view.updateProposal.comparison)) {
      actions.push({ action: "no_material_change", label: "Confirm No Material Change" });
    }
    return { actions, blockedReason: null };
  }

  async function buildDecisionView(reviewId, opts = {}) {
    const { row, draft, te } = await loadContext(reviewId);
    const processor = obj(row.processor_output);
    const { identity: incoming, sources } = incomingIdentity(row, te);
    const cands = await candidateRows(row, te, incoming);
    const dup = duplicateInfo(row, te);
    const identity = evaluateIdentityRules({ rules: activeRules().identity, incoming, candidates: cands.rows, duplicateOf: dup.isDuplicate ? dup : null });
    const compareWith =
      positiveId(opts.compareWith) ||
      positiveId(row.recruitment_id) ||
      (draft && positiveId(draft.recruitment_id)) ||
      identity.proposedRecruitmentId ||
      (identity.candidates[0] && identity.candidates[0].recruitmentId) ||
      null;
    const facts = await factComparison(row, te, compareWith);
    const view = {
      reviewId: Number(row.id),
      status: row.status,
      eventType: row.event_type || null,
      documentType: documentTypeOf(row, te),
      boundRecruitmentId: positiveId(row.recruitment_id),
      draftId: draft ? Number(draft.id) : null,
      updateProposal: processor.updateProposal || null,
      reviewOutcome: processor.reviewOutcome || null,
      incoming: { values: incoming, sources },
      identity,
      duplicate: dup,
      duplicateCheck: { ok: cands.lookupOk, error: cands.lookupError },
      stage: stageView(row, te),
      facts,
      criticalChecks: criticalChecks(row, te, draft),
      history: Array.isArray(obj(row.processor_output).decisionHistory) ? obj(row.processor_output).decisionHistory.slice(-20).reverse() : [],
      stateToken: stateTokenOf(row, draft),
      publishes: false
    };
    view.allowed = allowedActions(row, view);
    return view;
  }

  /** Action already reflected in the stored state (retry after success) → no second change. */
  function alreadyApplied(row, action, recruitmentId) {
    const bound = positiveId(row.recruitment_id);
    if ((action === "accept_match" || action === "choose_match") && bound && bound === recruitmentId && row.status !== "needs_matching") return true;
    if (action === "approve_new" && bound && row.status !== "needs_matching") return true;
    if ((action === "reject" || action === "mark_duplicate") && row.status === "rejected") return true;
    if (action === "no_material_change" && obj(row.processor_output).reviewOutcome === "no_material_change") return true;
    return false;
  }

  function requireReason(reason, min, what) {
    const r = str(reason);
    if (!r || r.length < min) throw httpError(400, "decision_reason_required", `${what}: give a reason of at least ${min} characters`);
    return r.slice(0, 500);
  }

  async function recordDecision(row, entry, auditCtx) {
    try {
      const fresh = (await reviews.getReviewItemById(row.id)) || row;
      const processor = obj(fresh.processor_output);
      const history = Array.isArray(processor.decisionHistory) ? processor.decisionHistory : [];
      await reviewRepo.updateProcessorOutput(
        fresh.id,
        {
          ...processor,
          ...(entry.outcome ? { reviewOutcome: entry.outcome } : {}),
          decisionHistory: [...history, entry].slice(-50)
        },
        {}
      );
    } catch (err) {
      logger.warn("review-decision: decision history not stored", { reviewId: row.id, message: err && err.message });
    }
    await recordAudit({
      category: "workflow",
      eventType: "review_decision",
      entityType: "recruitment_review",
      entityId: Number(row.id),
      action: entry.action,
      actor: entry.by,
      status: "success",
      detail: entry,
      ip: auditCtx && auditCtx.ip,
      userAgent: auditCtx && auditCtx.userAgent,
      requestId: auditCtx && auditCtx.requestId
    });
  }

  /**
   * @param {{ reviewId: number, action: string, recruitmentId?: number, reason?: string, stateToken: string,
   *           confirm?: boolean, acknowledgeConflicts?: boolean, audit: object }} input
   */
  async function applyDecision(input = {}) {
    const action = String(input.action || "");
    if (!ACTIONS.includes(action)) throw httpError(400, "decision_action_invalid", "Unknown decision");
    const actor = input.audit && input.audit.actor;
    if (!actor) throw httpError(401, "actor_required", "An authenticated admin is required");
    const reviewId = positiveId(input.reviewId);
    if (!reviewId) throw httpError(400, "review_id_invalid", "Invalid review id");
    if (action !== "needs_review" && input.confirm !== true) {
      throw httpError(400, "decision_confirmation_required", "Confirm the decision before it is applied");
    }
    if (inFlight.has(reviewId)) throw httpError(409, "decision_in_progress", "A decision for this review item is already being applied. Reload in a moment.");
    inFlight.add(reviewId);
    try {
      return await applyLocked({ ...input, action, reviewId, actor });
    } finally {
      inFlight.delete(reviewId);
    }
  }

  async function applyLocked(input) {
    const { action, reviewId, actor } = input;
    const view = await buildDecisionView(reviewId);
    const { row } = await loadContext(reviewId);
    let target = positiveId(input.recruitmentId);
    if (action === "accept_match") target = view.identity.proposedRecruitmentId;

    if (alreadyApplied(row, action, target)) {
      if (action === "accept_match" || action === "choose_match") {
        await ensureUpdateProposal(reviewId, target);
      } else if (action === "approve_new") {
        await ensureNewRecruitmentDraft(reviewId, positiveId(row.recruitment_id), input.audit);
      }
      return {
        ok: true,
        idempotent: true,
        action,
        recruitmentId: positiveId(row.recruitment_id),
        view: await buildDecisionView(reviewId)
      };
    }
    if (TERMINAL.has(row.status)) throw httpError(409, `review_${row.status}`, view.allowed.blockedReason);
    if (String(input.stateToken || "") !== view.stateToken) {
      throw httpError(409, "review_state_stale", "This review item changed since the screen was loaded. Reload it and decide again.", { stateToken: view.stateToken });
    }

    const notes = str(input.reason);
    const entry = { action, by: actor, at: new Date().toISOString(), reason: notes, proposedDecision: view.identity.proposedDecision, recruitmentId: null };
    const lc = lifecycleService();
    const resolveAudit = input.audit ? { ...input.audit, workflow: `review_center.decision_${action}` } : null;

    if (action === "accept_match") {
      if (view.identity.proposedDecision !== "existing" || !target) {
        throw httpError(409, "no_proposed_match", "There is no single strong match to accept; choose the recruitment instead");
      }
      if (!str(obj(obj(row.processor_output).reviewContentProposal).text)) {
        throw httpError(409, "update_proposal_content_missing", "AI-reviewed update content is unavailable; the Recruitment was not changed.");
      }
      if (!(await permanentDraftForRecruitment(target))) {
        throw httpError(409, "permanent_recruitment_draft_missing", `Recruitment #${target} has no existing permanent Draft. No new Draft was created.`);
      }
      await lc.resolveNeedsMatching({
        reviewId,
        action: "attach",
        decisionAction: action,
        recruitmentId: target,
        notes: notes || `Accepted proposed match #${target}`,
        audit: resolveAudit
      });
      await ensureUpdateProposal(reviewId, target);
      entry.recruitmentId = target;
    } else if (action === "choose_match") {
      if (!target) throw httpError(400, "recruitment_required", "Choose the recruitment this document belongs to");
      const exists = await recruitments.getRecruitmentById(target).catch(() => null);
      if (!exists) throw httpError(404, "recruitment_not_found", `Recruitment #${target} was not found`);
      if (!str(obj(obj(row.processor_output).reviewContentProposal).text)) {
        throw httpError(409, "update_proposal_content_missing", "AI-reviewed update content is unavailable; the Recruitment was not changed.");
      }
      if (!(await permanentDraftForRecruitment(target))) {
        throw httpError(409, "permanent_recruitment_draft_missing", `Recruitment #${target} has no existing permanent Draft. No new Draft was created.`);
      }
      const cand = view.identity.candidates.find((c) => c.recruitmentId === target);
      if (cand && cand.conflicts.length) {
        if (input.acknowledgeConflicts !== true) {
          throw httpError(409, "identity_conflict_unacknowledged", `Recruitment #${target} conflicts on ${cand.conflicts.join(", ")}. Acknowledge the conflict to link it anyway.`);
        }
        requireReason(notes, 20, "Linking despite an identity conflict");
      }
      await lc.resolveNeedsMatching({
        reviewId,
        action: "attach",
        decisionAction: action,
        recruitmentId: target,
        notes: notes || `Matched to recruitment #${target} by reviewer`,
        audit: resolveAudit
      });
      await ensureUpdateProposal(reviewId, target);
      entry.recruitmentId = target;
    } else if (action === "approve_new") {
      if (view.documentType !== "NEW_RECRUITMENT") {
        throw httpError(409, "new_recruitment_document_required", "Only a confirmed new-recruitment notification can create a Recruitment or Draft.");
      }
      const newDraftProposal = obj(obj(row.processor_output).reviewContentProposal);
      if (!str(newDraftProposal.text) && !positiveId(obj(row.processor_output).draftId)) {
        throw httpError(409, "new_recruitment_draft_content_missing", "A verified new-recruitment Draft proposal is unavailable. No Recruitment was created.");
      }
      if (!view.duplicateCheck.ok) throw httpError(409, "duplicate_check_unavailable", `The duplicate check could not run (${view.duplicateCheck.error}); a new recruitment cannot be approved now`);
      const risky = view.identity.candidates.filter((c) => ["strong", "possible", "ambiguous", "insufficient"].includes(c.outcome));
      const downstream = DOWNSTREAM_EVENT_TYPES.has(String(row.event_type || "").toLowerCase());
      if (risky.length || downstream || view.duplicate.isDuplicate) {
        if (input.acknowledgeConflicts !== true) {
          throw httpError(409, "possible_duplicate_unacknowledged", risky.length ? `Possible existing recruitment(s): ${risky.map((c) => `#${c.recruitmentId}`).join(", ")}. Acknowledge to create a new one.` : view.duplicate.isDuplicate ? "This document looks like a duplicate. Acknowledge to create a new recruitment anyway." : "A later-stage document normally belongs to an existing recruitment. Acknowledge to create a new one.");
        }
        requireReason(notes, 20, "Creating a new recruitment despite possible matches");
      }
      const inc = view.incoming.values;
      const result = await lc.resolveNeedsMatching({
        reviewId,
        action: "create_parent",
        decisionAction: action,
        notice: {
          title: row.title || null,
          organization: inc.organization || null,
          exam_name: inc.exam_name || null,
          post_name: inc.post_name || null,
          advertisement_no: inc.advertisement_no || null,
          recruitment_year: inc.recruitment_year || null
        },
        notes: notes || "Approved as a new recruitment after duplicate check",
        audit: resolveAudit
      });
      entry.recruitmentId = result && result.recruitmentId ? Number(result.recruitmentId) : null;
      if (!entry.recruitmentId) {
        throw httpError(500, "new_recruitment_create_failed", "The new Recruitment could not be confirmed.");
      }
      await ensureNewRecruitmentDraft(reviewId, entry.recruitmentId, resolveAudit);
    } else if (action === "mark_duplicate") {
      const reason = requireReason(notes, 10, "Mark as duplicate");
      await reviews.updateReviewDecision(reviewId, { decision: "reject", notes: `Duplicate${target ? ` of recruitment #${target}` : ""}: ${reason}`, expectedStatus: row.status });
      entry.recruitmentId = target || null;
      entry.outcome = "duplicate";
    } else if (action === "reject") {
      const reason = requireReason(notes, 10, "Reject");
      await reviews.updateReviewDecision(reviewId, { decision: "reject", notes: reason, expectedStatus: row.status });
      entry.outcome = "rejected";
    } else if (action === "needs_review") {
      if (row.status !== "needs_matching") {
        await reviews.updateReviewDecision(reviewId, { decision: "skip", notes: notes || row.notes || "Kept under review", expectedStatus: row.status });
      }
    } else if (action === "no_material_change") {
      const proposal = obj(obj(row.processor_output).updateProposal);
      if (Number(proposal.recruitmentId) !== target || !target) {
        throw httpError(409, "update_proposal_required", "Confirm an existing Recruitment and its Update Proposal first.");
      }
      if (!isNoMaterialChange(proposal.comparison)) {
        throw httpError(409, "material_changes_found", "This document contains material changes and cannot be marked No Material Change.");
      }
      await reviews.updateReviewDecision(reviewId, {
        decision: "skip",
        notes: notes || "Reviewed against the existing Recruitment; no material change found",
        expectedStatus: row.status
      });
      entry.recruitmentId = target;
      entry.outcome = "no_material_change";
    }

    await recordDecision(row, entry, input.audit);
    return { ok: true, idempotent: false, action, recruitmentId: entry.recruitmentId, view: await buildDecisionView(reviewId) };
  }

  return { buildDecisionView, applyDecision, ACTIONS };
}

let defaultService = null;
function getReviewDecisionService() {
  if (!defaultService) defaultService = createReviewDecisionService();
  return defaultService;
}

module.exports = {
  ACTIONS,
  createReviewDecisionService,
  getReviewDecisionService,
  stateTokenOf,
  incomingIdentity,
  incomingFacts
};
