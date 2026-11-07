"use strict";

/**
 * Date Conflict — Human Review Required, for the Manual Publish of a recruitment-bound draft onto
 * its canonical page (see lib/recruitment/dateConflicts.js).
 *
 * Reviewer decisions are server-owned draft metadata (payload.dateConflictResolutions), written
 * under the draft row lock together with an automation_audit_log row. The reviewer is the
 * authenticated session user; the conflict, its values and the accepted value are recomputed on
 * the server from the saved draft and the current canonical page, never taken from the request.
 */

const db = require("../config/db");
const logger = require("../utils/logger");
const generatorDraftRepository = require("../repositories/generatorDraft.repository");
const dc = require("../lib/recruitment/dateConflicts");
const lc = require("../lib/recruitment/linkConflicts");
const { diffPublisherSections } = require("../lib/recruitment/preparationPipeline/updateMergeContext");
const { resolveDraftRecruitmentId, combineForUpdate } = require("../lib/recruitment/combinedPublishContent");
const { normalizeEventType } = require("../lib/recruitment/lifecycleSafety");
const { reviewNotesStatusFor, bodyFingerprint } = require("../lib/recruitment/reviewNotesFreshness");
const { AUDIT_TABLE, assertAuditReady } = require("./associationAudit.service");

const REASON_MIN_LENGTH = 10;
const REASON_MAX_LENGTH = 500;
const HISTORY_MAX = 20;
const EDITOR_TEXT_MAX = 500000;
const IDENTITY_KEYS = Object.freeze([
  "by",
  "actor",
  "actorId",
  "reviewer",
  "reviewerId",
  "reviewer_id",
  "user",
  "userId",
  "user_id",
  "username",
  "approvedBy",
  "resolvedBy"
]);

function httpError(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function payloadOf(row) {
  return row && row.payload && typeof row.payload === "object" ? row.payload : {};
}

function draftBodyText(payload) {
  return String(payload.data ?? payload.content ?? payload.text ?? "");
}

function isoOrNull(value) {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function hostOf(url) {
  try {
    return new URL(String(url)).host || null;
  } catch {
    return null;
  }
}

async function loadCanonicalPage(recruitmentId) {
  const recruitmentPageLinkService = require("./recruitmentPageLink.service");
  const resolution = await recruitmentPageLinkService.resolveCanonicalPublicPage(recruitmentId);
  if (!resolution || resolution.status !== "unique" || !resolution.page || !resolution.page.slug) return null;
  const pageRepository = require("../repositories/page.repository");
  const page = await pageRepository.findAdminPageBySlug(resolution.page.slug);
  return page && Number(page.id) === Number(resolution.page.id) ? page : null;
}

/**
 * Type of the draft's bound recruitment event — the value Manual Publish merges with (it publishes
 * only when that event belongs to the draft's recruitment). Null when no event is bound. An
 * unreadable event is reported (`unavailable`); Manual Publish re-reads it and refuses on failure.
 */
async function loadBoundEventType(draftRow, recruitmentId) {
  const eid = Number(draftRow && draftRow.recruitment_event_id);
  if (!Number.isInteger(eid) || eid <= 0) return { type: null, unavailable: false };
  try {
    // Same read as Manual Publish (resolvePublishLifecycle).
    const event = await require("./recruitmentEvent.service").getRecruitmentEvent(eid);
    if (!event || Number(event.recruitment_id) !== Number(recruitmentId)) return { type: null, unavailable: false };
    const type = normalizeEventType(event.event_type);
    return { type: type === "unknown" ? null : type, unavailable: false };
  } catch (err) {
    if (err && err.statusCode === 404) return { type: null, unavailable: false };
    logger.warn("date-conflicts: bound event unavailable for the merge preview", { draftId: draftRow.id, eventId: eid, message: err && err.message ? err.message : String(err) });
    return { type: null, unavailable: true };
  }
}

/** Stored canonical facts of the recruitment (evidence for the published value); null when unavailable. */
async function loadStoredFacts(recruitmentId) {
  try {
    const repo = require("../repositories/enterprise/recruitmentEnterprise.repository");
    const ext = await repo.getByRecruitmentId(recruitmentId);
    return ext && ext.metadata && ext.metadata.verifiedFacts && typeof ext.metadata.verifiedFacts === "object" ? ext.metadata.verifiedFacts : null;
  } catch (err) {
    logger.warn("date-conflicts: stored facts unavailable", { recruitmentId, message: err && err.message ? err.message : String(err) });
    return null;
  }
}

function evidenceContext({ draftRow, page, storedFacts }) {
  const payload = payloadOf(draftRow);
  const te = payload.templateExtraction && typeof payload.templateExtraction === "object" ? payload.templateExtraction : null;
  const src = te && te.source && typeof te.source === "object" ? te.source : null;
  const url = (src && src.url) || payload.sourceUrl || payload.source_url || (payload.rawSource && payload.rawSource.url) || null;
  const name =
    (src && (src.siteName || src.host)) || hostOf(url) || (te ? "Uploaded PDF (no official URL recorded)" : "Draft update (no source recorded)");
  const di = payload.documentIntelligence && typeof payload.documentIntelligence === "object" ? payload.documentIntelligence : null;
  return {
    existingSource: {
      name: `Published page /${page.slug}${page.title ? ` — ${page.title}` : ""}`,
      url:
        page.recruitment_id != null
          ? `/admin/recruitments?recruitment_id=${encodeURIComponent(page.recruitment_id)}#canonicalPageLifecycle`
          : `/admin/recruitments?section=standalone&q=${encodeURIComponent(page.slug)}`,
      note: page.status ? `Page section: ${page.status}` : null,
      recordedAt: isoOrNull(page.content_updated_at || page.updated_at || page.created_at)
    },
    proposedSource: {
      name: `Draft #${draftRow.id} source: ${name}`,
      url,
      note: src ? (src.authorized ? "Configured official source" : "Not a configured official source") : null,
      recordedAt: isoOrNull(draftRow.updated_at || draftRow.created_at)
    },
    existingFacts: storedFacts,
    proposedEvidence: di && di.reviewEvidence && typeof di.reviewEvidence === "object" ? di.reviewEvidence : null
  };
}

function sourceView(source) {
  return source ? { name: source.name || null, url: dc.safeLinkUrl(source.url), note: source.note || null, recordedAt: source.recordedAt || null } : null;
}

function withLinkSources(conflict, evidence) {
  return { ...conflict, currentSource: sourceView(evidence.existingSource), proposedSource: sourceView(evidence.proposedSource) };
}

/**
 * Date conflicts for this draft's content merged onto its canonical page.
 * @param {{ draftRow: object, text?: string|null, page?: object|null }} input `text` defaults to the saved body
 */
async function analyzeDraftDates({ draftRow, text = null, page = undefined, formDates = undefined }) {
  const payload = payloadOf(draftRow);
  const savedText = draftBodyText(payload);
  const editorText = text == null ? savedText : String(text);
  const recruitmentId = resolveDraftRecruitmentId(draftRow);
  if (recruitmentId == null) return { applies: false, reason: "update_only_draft" };
  const canonical = page === undefined ? await loadCanonicalPage(recruitmentId) : page;
  if (!canonical) return { applies: false, reason: "no_unique_canonical_page" };
  const existingText = canonical.raw_text != null ? String(canonical.raw_text) : "";
  if (!existingText.trim()) return { applies: false, reason: "existing_page_empty" };

  const boundEvent = await loadBoundEventType(draftRow, recruitmentId);
  const eventType = boundEvent.type;
  const combined = combineForUpdate({ existingText, updateText: editorText, mergeApplied: payload.mergeApplied === true, eventType });
  const scope = { recruitmentId, pageId: Number(canonical.id) };
  const analysis = dc.analyzeCombinedDates({
    existingText,
    combinedText: combined.text,
    updateText: editorText,
    resolutions: payload.dateConflictResolutions,
    invalidations: payload.dateConflictInvalidations,
    formDates: formDates === undefined ? { lastDate: payload.lastDate } : formDates,
    scope
  });
  const links = lc.analyzeLinkConflicts({
    text: analysis.text,
    changeProposal: combined.changeProposal,
    existingText,
    updateText: editorText,
    resolutions: payload.linkConflictResolutions,
    scope
  });
  const storedFacts = await loadStoredFacts(recruitmentId);
  const evidence = evidenceContext({ draftRow, page: canonical, storedFacts });
  const linkGate = { ...links.gate, conflicts: links.gate.conflicts.map((c) => withLinkSources(c, evidence)) };
  return {
    applies: true,
    recruitmentId,
    eventType,
    page: { id: Number(canonical.id), slug: String(canonical.slug) },
    existingText,
    combinedText: links.text,
    sectionDiff: diffPublisherSections(existingText, links.text),
    changeProposal: {
      ...combined.changeProposal,
      linkGate,
      recruitmentId,
      recruitmentEventId: draftRow.recruitment_event_id != null ? Number(draftRow.recruitment_event_id) : null,
      ...(boundEvent.unavailable ? { eventTypeUnavailable: true } : {}),
      page: { id: Number(canonical.id), slug: String(canonical.slug) },
      source: { name: evidence.proposedSource.name, url: evidence.proposedSource.url, note: evidence.proposedSource.note }
    },
    linkGate,
    conflicts: dc.attachEvidence(analysis.conflicts, evidence),
    equivalents: analysis.equivalents,
    labelUpdates: analysis.labelUpdates,
    gate: analysis.gate,
    refusalCode: dc.gateRefusalCode(analysis.gate),
    editorMatchesSavedDraft: bodyFingerprint(editorText) === bodyFingerprint(savedText)
  };
}

/**
 * Manual Publish preview for the Generator: same merge, decisions and consistency checks as the
 * publish itself. `lastDate` is the editor's form value (defaults to the saved draft's).
 */
async function buildPublishPreview(draftId, { text, lastDate } = {}) {
  const id = parseInt(String(draftId), 10);
  if (!Number.isInteger(id) || id <= 0) throw httpError(400, "invalid_draft_id", "Invalid draft id");
  if (text != null && typeof text !== "string") throw httpError(400, "invalid_text", "text must be a string");
  if (text != null && text.length > EDITOR_TEXT_MAX) throw httpError(413, "text_too_large", "Draft text is too large to preview");
  if (lastDate != null && (typeof lastDate !== "string" || lastDate.length > 40)) throw httpError(400, "invalid_last_date", "lastDate must be a short string");
  const row = await generatorDraftRepository.findById(id);
  if (!row) throw httpError(404, "draft_not_found", "Draft not found");
  if (String(row.status) !== "draft") throw httpError(409, "draft_not_open", "This draft is already published history.");
  const dates = await analyzeDraftDates({ draftRow: row, text, formDates: lastDate != null ? { lastDate } : undefined });
  // Same stage-field validation as Manual Publish (editor text, then the combined page).
  let stageContent = null;
  if (row.recruitment_id != null) {
    const { evaluateStageContent } = require("../lib/recruitment/stageContentValidation");
    const editorText = text != null ? String(text) : draftBodyText(payloadOf(row));
    const eventType = dates.applies ? dates.eventType : null;
    const onEditor = evaluateStageContent({ eventType, texts: [{ source: "editor", text: editorText }], stageRequired: !dates.applies });
    const onPage = dates.applies && dates.combinedText ? evaluateStageContent({ eventType, texts: [{ source: "combined_page", text: dates.combinedText }] }) : null;
    const failed = !onEditor.ok ? onEditor : onPage && !onPage.ok ? onPage : null;
    stageContent = failed
      ? { ok: false, code: failed.code, message: failed.message, blocks: failed.blocks.map((b) => ({ code: b.code, message: b.message, foundIn: b.foundIn })) }
      : { ok: true, blocks: [] };
  }
  return { draftId: id, ...dates, stageContent, reviewNotesStatus: reviewNotesStatusFor(row.payload) };
}

function validateResolutionBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw httpError(400, "invalid_body", "Invalid request body");
  const forged = IDENTITY_KEYS.filter((k) => Object.prototype.hasOwnProperty.call(body, k));
  if (forged.length)
    throw httpError(400, "reviewer_identity_not_accepted", "The reviewer is the signed-in admin. Remove reviewer / actor fields from the request.");
  const conflictId = typeof body.conflictId === "string" ? body.conflictId : "";
  if (!dc.CONFLICT_ID_RE.test(conflictId)) throw httpError(400, "invalid_conflict_id", "Invalid conflict id");
  const decision = body.decision;
  if (!Object.values(dc.DECISIONS).includes(decision)) throw httpError(400, "invalid_decision", "decision must be accept_existing, accept_proposed or unable_to_verify");
  let candidateId = null;
  if (body.candidateId !== undefined && body.candidateId !== null) {
    if (typeof body.candidateId !== "string" || !dc.CANDIDATE_ID_RE.test(body.candidateId)) throw httpError(400, "invalid_candidate_id", "Invalid candidate id");
    if (decision === dc.DECISIONS.UNABLE_TO_VERIFY) throw httpError(400, "invalid_candidate_id", "unable_to_verify does not accept a value");
    candidateId = body.candidateId;
  }
  if (typeof body.reason !== "string") throw httpError(400, "reason_required", `Explain the decision (${REASON_MIN_LENGTH}+ characters).`);
  const reason = body.reason.replace(/\p{Cc}+/gu, " ").trim();
  if (reason.length < REASON_MIN_LENGTH) throw httpError(400, "reason_required", `Explain the decision (${REASON_MIN_LENGTH}+ characters).`);
  if (reason.length > REASON_MAX_LENGTH) throw httpError(400, "reason_invalid", `The reason must be at most ${REASON_MAX_LENGTH} characters.`);
  const expectedRevision = body.expectedRevision;
  if (!Number.isInteger(expectedRevision) || expectedRevision < 0)
    throw httpError(400, "invalid_expected_revision", "expectedRevision must be the decision revision shown in the preview (0 when none).");
  return { conflictId, decision, candidateId, reason, expectedRevision, recruitmentId: recruitmentIdOf(body, false) };
}

/** Recruitment the reviewer saw in the preview; a decision is refused when the draft now targets another. */
function recruitmentIdOf(body, required) {
  if (body.recruitmentId === undefined || body.recruitmentId === null) {
    if (required) throw httpError(400, "invalid_recruitment_id", "recruitmentId must be the Recruitment shown in the preview.");
    return null;
  }
  if (!Number.isInteger(body.recruitmentId) || body.recruitmentId <= 0) throw httpError(400, "invalid_recruitment_id", "recruitmentId must be the Recruitment shown in the preview.");
  return body.recruitmentId;
}

function assertSameRecruitment(input, ctx) {
  if (input.recruitmentId != null && input.recruitmentId !== ctx.recruitmentId)
    throw httpError(409, "decision_wrong_recruitment", `This draft now updates Recruitment #${ctx.recruitmentId}, not #${input.recruitmentId}. Reload the preview and review it again.`);
}

function candidateSummary(c) {
  return {
    candidateId: c.candidateId,
    origin: c.origin,
    value: c.value,
    labels: c.rows.map((r) => r.label),
    sources: c.sources || [],
    evidence: (c.evidence || []).map((e) => ({ origin: e.origin, kind: e.kind, page: e.page, excerpt: e.excerpt })),
    evidenceStatus: c.evidenceStatus || "unavailable"
  };
}

const AUDIT_EVENT_TYPES = Object.freeze({ date: "date_conflict_resolution", link: "link_conflict_resolution" });

async function insertAudit(conn, { draftId, action, detail, context, kind = "date" }) {
  const eventType = AUDIT_EVENT_TYPES[kind];
  if (!eventType) throw new Error(`Unknown conflict audit kind: ${kind}`);
  await conn.query(
    `INSERT INTO ${AUDIT_TABLE}
     (event_type, category, actor, entity_type, entity_id, action, status, detail_json, ip, user_agent, request_id, created_at)
     VALUES ('${eventType}', 'workflow', ?, 'generator_draft', ?, ?, 'success', ?, ?, ?, ?, NOW())`,
    [
      String(context.actor).slice(0, 128),
      draftId,
      String(action).slice(0, 128),
      JSON.stringify(detail),
      context.ip ? String(context.ip).slice(0, 64) : null,
      context.userAgent ? String(context.userAgent).slice(0, 512) : null,
      context.requestId ? String(context.requestId).slice(0, 128) : null
    ]
  );
}

async function recordRejected({ draftId, context, code, conflictId, kind = "date" }) {
  try {
    const auditRepo = require("../repositories/enterprise/auditEnterprise.repository");
    await auditRepo.recordEvent({
      category: "workflow",
      eventType: `${kind}_conflict_resolution_rejected`,
      entityType: "generator_draft",
      entityId: Number.isInteger(draftId) && draftId > 0 ? draftId : null,
      action: `${kind}_conflict.resolve`,
      actor: context.actor || "unknown",
      status: "rejected",
      detail: { code: code || null, conflictId: conflictId || null, workflow: context.workflow || null },
      ip: context.ip || null,
      userAgent: context.userAgent || null,
      requestId: context.requestId || null
    });
  } catch (err) {
    logger.warn("date-conflicts: rejected decision not recorded", { draftId, code, message: err && err.message ? err.message : String(err) });
  }
}

/**
 * Record a reviewer decision for one conflict of the saved draft.
 * Repeating the current decision is a no-op (no new revision, no audit row). A decision based on
 * an older revision than the stored one is refused (409 date_conflict_stale).
 */
async function resolveDateConflict(draftId, body, context = {}) {
  const id = parseInt(String(draftId), 10);
  if (!context || !context.actor) throw httpError(401, "reviewer_identity_missing", "Sign in to record a date-conflict decision.");
  let input;
  try {
    if (!Number.isInteger(id) || id <= 0) throw httpError(400, "invalid_draft_id", "Invalid draft id");
    input = validateResolutionBody(body);
  } catch (err) {
    await recordRejected({ draftId: id, context, code: err.code, conflictId: body && typeof body.conflictId === "string" ? body.conflictId.slice(0, 40) : null });
    throw err;
  }
  await assertAuditReady();

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const locked = await generatorDraftRepository.findByIdForUpdate(conn, id);
    if (!locked) throw httpError(404, "draft_not_found", "Draft not found");
    if (locked.payloadInvalid) throw httpError(409, "draft_payload_invalid", "The stored draft content is unreadable.");
    if (String(locked.status) !== "draft") throw httpError(409, "draft_not_open", "This draft is already published history.");

    const ctx = await analyzeDraftDates({ draftRow: locked });
    if (!ctx.applies) throw httpError(409, "date_conflicts_not_applicable", "This draft does not update a canonical public page, so it has no date conflicts.");
    assertSameRecruitment(input, ctx);
    const conflict = ctx.conflicts.find((c) => c.conflictId === input.conflictId);
    if (!conflict)
      throw httpError(404, "conflict_not_found", "This date conflict is not present in the saved draft and the current published page. Save the draft and reload the preview.");

    let chosen = null;
    if (input.decision !== dc.DECISIONS.UNABLE_TO_VERIFY) {
      const origin = input.decision === dc.DECISIONS.ACCEPT_EXISTING ? "existing" : "proposed";
      const options = conflict.candidates.filter((c) => c.origin === origin);
      if (!options.length) throw httpError(409, "decision_not_applicable", `This conflict has no ${origin} value to accept.`);
      chosen = input.candidateId ? options.find((c) => c.candidateId === input.candidateId) || null : options.length === 1 ? options[0] : null;
      if (!chosen)
        throw httpError(400, input.candidateId ? "invalid_candidate_id" : "candidate_required", `Choose which ${origin} value is accepted.`);
    }

    const payload = payloadOf(locked);
    const store = payload.dateConflictResolutions && typeof payload.dateConflictResolutions === "object" && !Array.isArray(payload.dateConflictResolutions) ? payload.dateConflictResolutions : {};
    const current = Object.prototype.hasOwnProperty.call(store, conflict.conflictId) && store[conflict.conflictId] && typeof store[conflict.conflictId] === "object" ? store[conflict.conflictId] : null;
    const currentRevision = current ? Number(current.revision) || 0 : 0;
    const chosenId = chosen ? chosen.candidateId : null;
    // A stale decision is history: repeating it records a fresh decision for the current rows.
    if (current && !conflict.staleResolution && current.decision === input.decision && (current.chosenCandidateId || null) === chosenId) {
      await conn.rollback();
      return { unchanged: true, conflictId: conflict.conflictId, status: conflict.status, revision: currentRevision };
    }
    if (input.expectedRevision !== currentRevision)
      throw httpError(409, "date_conflict_stale", "Another decision was recorded for this conflict meanwhile. Reload the preview and review it again.");

    const at = new Date().toISOString();
    const status = chosen ? dc.CONFLICT_STATUS.RESOLVED : dc.CONFLICT_STATUS.UNABLE_TO_VERIFY;
    const previous = current
      ? {
          decision: current.decision,
          chosenCandidateId: current.chosenCandidateId || null,
          chosenValue: current.chosen ? current.chosen.value : null,
          by: current.by || null,
          at: current.at || null,
          revision: currentRevision,
          reason: current.reason || null,
          ...(conflict.staleResolution ? { staleReason: conflict.staleResolution.reason } : {})
        }
      : null;
    const record = {
      conflictId: conflict.conflictId,
      fact: conflict.fact,
      basis: conflict.basis,
      decision: input.decision,
      status,
      chosenCandidateId: chosenId,
      chosen: chosen ? candidateSummary(chosen) : null,
      rejected: conflict.candidates.filter((c) => c.candidateId !== chosenId).map(candidateSummary),
      reason: input.reason,
      by: String(context.actor).slice(0, 128),
      byId: context.actorId != null ? String(context.actorId) : null,
      at,
      revision: currentRevision + 1,
      pageId: ctx.page.id,
      pageSlug: ctx.page.slug,
      recruitmentId: ctx.recruitmentId,
      history: [...(current && Array.isArray(current.history) ? current.history : []), ...(previous ? [previous] : [])].slice(-HISTORY_MAX)
    };
    const nextPayload = { ...payload, dateConflictResolutions: { ...store, [conflict.conflictId]: record } };
    const ok = await generatorDraftRepository.updateDraft(id, { title: locked.title, slugHint: locked.slug_hint, payload: nextPayload, conn });
    if (!ok) throw httpError(409, "draft_not_open", "The draft is no longer an open draft.");
    await insertAudit(conn, {
      draftId: id,
      action: `date_conflict.${input.decision}`,
      context,
      detail: {
        workflow: context.workflow || null,
        conflictId: conflict.conflictId,
        fact: conflict.fact,
        kind: conflict.kind,
        basis: conflict.basis,
        previousStatus: conflict.staleResolution ? "stale" : conflict.status,
        status,
        previous,
        chosen: record.chosen,
        rejected: record.rejected,
        reason: input.reason,
        revision: record.revision,
        recruitmentId: ctx.recruitmentId,
        pageId: ctx.page.id,
        pageSlug: ctx.page.slug,
        actorId: record.byId,
        at
      }
    });
    await conn.commit();
    return { unchanged: false, conflictId: conflict.conflictId, status, revision: record.revision, decision: input.decision, chosenValue: chosen ? chosen.value : null };
  } catch (err) {
    try {
      await conn.rollback();
    } catch {
      /* connection already unusable; the original error is what matters */
    }
    if (err && err.statusCode >= 400 && err.statusCode < 500) await recordRejected({ draftId: id, context, code: err.code, conflictId: input && input.conflictId });
    throw err;
  } finally {
    conn.release();
  }
}

function validateLinkResolutionBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw httpError(400, "invalid_body", "Invalid request body");
  const forged = IDENTITY_KEYS.filter((k) => Object.prototype.hasOwnProperty.call(body, k));
  if (forged.length)
    throw httpError(400, "reviewer_identity_not_accepted", "The reviewer is the signed-in admin. Remove reviewer / actor fields from the request.");
  const conflictId = typeof body.conflictId === "string" ? body.conflictId : "";
  if (!lc.CONFLICT_ID_RE.test(conflictId)) throw httpError(400, "invalid_conflict_id", "Invalid link conflict id");
  const decision = body.decision;
  if (!Object.values(lc.DECISIONS).includes(decision))
    throw httpError(400, "invalid_decision", "decision must be accept_replacement, keep_existing or keep_for_review");
  if (typeof body.reason !== "string") throw httpError(400, "reason_required", `Explain the decision (${REASON_MIN_LENGTH}+ characters).`);
  const reason = body.reason.replace(/\p{Cc}+/gu, " ").trim();
  if (reason.length < REASON_MIN_LENGTH) throw httpError(400, "reason_required", `Explain the decision (${REASON_MIN_LENGTH}+ characters).`);
  if (reason.length > REASON_MAX_LENGTH) throw httpError(400, "reason_invalid", `The reason must be at most ${REASON_MAX_LENGTH} characters.`);
  const expectedRevision = body.expectedRevision;
  if (!Number.isInteger(expectedRevision) || expectedRevision < 0)
    throw httpError(400, "invalid_expected_revision", "expectedRevision must be the decision revision shown in the preview (0 when none).");
  return { conflictId, decision, reason, expectedRevision, recruitmentId: recruitmentIdOf(body, true) };
}

/**
 * Record a reviewer decision for one Important Links conflict (one label, published URL vs the
 * update's URL) of the saved draft. Same rules as date decisions: the conflict is recomputed from
 * the locked draft and the current canonical page, repeating the current decision is a no-op, and
 * a decision on an older revision or for another Recruitment is refused.
 */
async function resolveLinkConflict(draftId, body, context = {}) {
  const id = parseInt(String(draftId), 10);
  if (!context || !context.actor) throw httpError(401, "reviewer_identity_missing", "Sign in to record a link decision.");
  let input;
  try {
    if (!Number.isInteger(id) || id <= 0) throw httpError(400, "invalid_draft_id", "Invalid draft id");
    input = validateLinkResolutionBody(body);
  } catch (err) {
    await recordRejected({ draftId: id, context, code: err.code, conflictId: body && typeof body.conflictId === "string" ? body.conflictId.slice(0, 40) : null, kind: "link" });
    throw err;
  }
  await assertAuditReady();

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const locked = await generatorDraftRepository.findByIdForUpdate(conn, id);
    if (!locked) throw httpError(404, "draft_not_found", "Draft not found");
    if (locked.payloadInvalid) throw httpError(409, "draft_payload_invalid", "The stored draft content is unreadable.");
    if (String(locked.status) !== "draft") throw httpError(409, "draft_not_open", "This draft is already published history.");

    const ctx = await analyzeDraftDates({ draftRow: locked });
    if (!ctx.applies) throw httpError(409, "link_conflicts_not_applicable", "This draft does not update a canonical public page, so it has no link conflicts.");
    assertSameRecruitment(input, ctx);
    const conflict = ctx.linkGate.conflicts.find((c) => c.conflictId === input.conflictId);
    if (!conflict)
      throw httpError(404, "conflict_not_found", "This link conflict is not present in the saved draft and the current published page. Save the draft and reload the preview.");

    const payload = payloadOf(locked);
    const store =
      payload.linkConflictResolutions && typeof payload.linkConflictResolutions === "object" && !Array.isArray(payload.linkConflictResolutions) ? payload.linkConflictResolutions : {};
    const current = Object.prototype.hasOwnProperty.call(store, conflict.conflictId) && store[conflict.conflictId] && typeof store[conflict.conflictId] === "object" ? store[conflict.conflictId] : null;
    const currentRevision = current ? Number(current.revision) || 0 : 0;
    if (current && !conflict.staleResolution && current.decision === input.decision) {
      await conn.rollback();
      return { unchanged: true, conflictId: conflict.conflictId, status: conflict.status, revision: currentRevision };
    }
    if (input.expectedRevision !== currentRevision)
      throw httpError(409, "link_conflict_stale", "Another decision was recorded for this link meanwhile. Reload the preview and review it again.");

    const at = new Date().toISOString();
    const status = input.decision === lc.DECISIONS.KEEP_FOR_REVIEW ? lc.LINK_CONFLICT_STATUS.KEEP_FOR_REVIEW : lc.LINK_CONFLICT_STATUS.RESOLVED;
    const keptUrl = input.decision === lc.DECISIONS.ACCEPT_REPLACEMENT ? conflict.proposed : input.decision === lc.DECISIONS.KEEP_EXISTING ? conflict.current : null;
    const removedUrl = input.decision === lc.DECISIONS.ACCEPT_REPLACEMENT ? conflict.current : input.decision === lc.DECISIONS.KEEP_EXISTING ? conflict.proposed : null;
    const previous = current
      ? {
          decision: current.decision,
          keptUrl: current.keptUrl || null,
          removedUrl: current.removedUrl || null,
          by: current.by || null,
          at: current.at || null,
          revision: currentRevision,
          reason: current.reason || null,
          ...(conflict.staleResolution ? { staleReason: conflict.staleResolution.reason } : {})
        }
      : null;
    const record = {
      conflictId: conflict.conflictId,
      label: conflict.label,
      section: conflict.section || null,
      currentUrl: conflict.current,
      proposedUrl: conflict.proposed,
      basis: conflict.basis,
      decision: input.decision,
      status,
      keptUrl,
      removedUrl,
      reason: input.reason,
      by: String(context.actor).slice(0, 128),
      byId: context.actorId != null ? String(context.actorId) : null,
      at,
      revision: currentRevision + 1,
      pageId: ctx.page.id,
      pageSlug: ctx.page.slug,
      recruitmentId: ctx.recruitmentId,
      history: [...(current && Array.isArray(current.history) ? current.history : []), ...(previous ? [previous] : [])].slice(-HISTORY_MAX)
    };
    const nextPayload = { ...payload, linkConflictResolutions: { ...store, [conflict.conflictId]: record } };
    const ok = await generatorDraftRepository.updateDraft(id, { title: locked.title, slugHint: locked.slug_hint, payload: nextPayload, conn });
    if (!ok) throw httpError(409, "draft_not_open", "The draft is no longer an open draft.");
    await insertAudit(conn, {
      draftId: id,
      kind: "link",
      action: `link_conflict.${input.decision}`,
      context,
      detail: {
        workflow: context.workflow || null,
        conflictId: conflict.conflictId,
        label: conflict.label,
        currentUrl: conflict.current,
        proposedUrl: conflict.proposed,
        basis: conflict.basis,
        previousStatus: conflict.staleResolution ? "stale" : conflict.status,
        status,
        previous,
        keptUrl,
        removedUrl,
        reason: input.reason,
        revision: record.revision,
        recruitmentId: ctx.recruitmentId,
        pageId: ctx.page.id,
        pageSlug: ctx.page.slug,
        actorId: record.byId,
        at
      }
    });
    await conn.commit();
    return { unchanged: false, conflictId: conflict.conflictId, status, revision: record.revision, decision: input.decision, keptUrl, removedUrl };
  } catch (err) {
    try {
      await conn.rollback();
    } catch {
      /* connection already unusable; the original error is what matters */
    }
    if (err && err.statusCode >= 400 && err.statusCode < 500)
      await recordRejected({ draftId: id, context, code: err.code, conflictId: input && input.conflictId, kind: "link" });
    throw err;
  } finally {
    conn.release();
  }
}

module.exports = {
  analyzeDraftDates,
  buildPublishPreview,
  resolveDateConflict,
  resolveLinkConflict,
  REASON_MIN_LENGTH
};
