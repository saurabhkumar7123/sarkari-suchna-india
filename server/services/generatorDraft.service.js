"use strict";

const generatorDraftRepository = require("../repositories/generatorDraft.repository");
const recruitmentRepository = require("../repositories/recruitment.repository");
const recruitmentEventRepository = require("../repositories/recruitmentEvent.repository");
const { MAX_GENERATOR_DRAFTS } = require("../config/generatorDrafts");
const { isRecruitmentEditorialAttachmentEnabled } = require("../config/recruitmentLifecycle");
const associationAudit = require("./associationAudit.service");

function assertTable() {
  return generatorDraftRepository.tableExists().then((ok) => {
    if (!ok) {
      const err = new Error(
        "generator_drafts table is missing. Run db/migrations/2026-06-27-generator-drafts.sql"
      );
      err.statusCode = 503;
      throw err;
    }
  });
}

function normalizeTitle(payload = {}) {
  const title = String(payload.title || "").trim();
  return title || "Untitled draft";
}

function normalizeSlugHint(payload = {}) {
  const url = String(payload.pageUrl || payload.slug || "").trim();
  if (!url) return null;
  return url.replace(/^\//, "").replace(/\.html$/i, "") || null;
}

/**
 * Lifecycle metadata the Generator form never sends. Re-saving a draft from the
 * form must not drop it (UPDATE mode, merge flags, origin, source update).
 */
const PRESERVED_DRAFT_META_KEYS = Object.freeze([
  "generatorMode",
  "mergeApplied",
  "mergeContext",
  "mergeClassifications",
  "normalization",
  "rawSource",
  "origin",
  "updateId",
  "update_id",
  "sourceUrl",
  "source_url",
  "extractionQuality",
  "validation",
  "classification",
  "conversionRequired",
  "conversionReview",
  "publishPrep",
  "revisesDraftId",
  "documentIntelligence",
  "draftSource",
  "draftTemplate"
]);

/**
 * Server-owned metadata: written only by trusted services (Template Builder field states that
 * gate Manual Publish). A client save can neither supply, replace nor drop it.
 */
const SERVER_OWNED_DRAFT_META_KEYS = Object.freeze(["templateExtraction"]);

/**
 * On a stored Template Builder draft these also carry verification status / validation results
 * (reviewEvidence, validation problems), so a client save cannot rewrite them either.
 */
const TEMPLATE_DRAFT_SERVER_OWNED_KEYS = Object.freeze(["documentIntelligence", "validation"]);

/**
 * Reviewer decisions on Important Dates / Important Links conflicts (written only by
 * dateConflictResolution.service) and the date decisions later draft edits invalidated (written
 * here, on save).
 */
const DATE_CONFLICT_DRAFT_META_KEYS = Object.freeze(["dateConflictResolutions", "dateConflictInvalidations", "linkConflictResolutions"]);

/** Stage updates applied by the draft template service; they decide the stage-merge publish gate. */
const DRAFT_TEMPLATE_SERVER_OWNED_KEYS = Object.freeze(["draftTemplateStageUpdates"]);

/**
 * How the draft was created (written once at insert), the AI Conversion runs proven by a server
 * receipt, and the Draft Review sign-off (draftReview.service). A client save cannot forge,
 * replace or drop them.
 */
const DRAFT_REVIEW_SERVER_OWNED_KEYS = Object.freeze(["creationOrigin", "aiConversions", "draftReview", "reviewLinkage"]);

/** Earlier stages of a recruitment's draft (written when the draft is reopened for the next stage). */
const RECRUITMENT_STAGE_SERVER_OWNED_KEYS = Object.freeze(["stageHistory"]);

/** Draft Review corrections may change only these content fields; everything else is kept as stored. */
const REVIEW_EDITABLE_FIELDS = Object.freeze(["title", "data", "lastDate", "post_name", "total_posts", "advertisement_no"]);

/** Fingerprint of the stored payload: a save based on an older read is refused instead of overwriting. */
function payloadRevision(payload) {
  return require("crypto")
    .createHash("sha256")
    .update(JSON.stringify(payload && typeof payload === "object" ? payload : {}), "utf8")
    .digest("hex");
}

function staleRevisionError(draftId) {
  const err = new Error(`Draft #${draftId} changed after it was opened (another window, the Generator or a check decision). Reload it; nothing was saved.`);
  err.statusCode = 409;
  err.code = "STALE_DRAFT_REVISION";
  return err;
}

/**
 * Provenance recorded by server workflows (manual update, monitoring). A client save (Generator)
 * can neither add, change nor drop it, so a draft cannot be relabelled from the browser.
 */
const CLIENT_LOCKED_PROVENANCE_KEYS = Object.freeze(["origin", "updateId", "update_id", "draftSource"]);

function withLockedProvenance(existingPayload, nextPayload) {
  const prev = existingPayload && typeof existingPayload === "object" ? existingPayload : {};
  const out = { ...nextPayload };
  for (const key of CLIENT_LOCKED_PROVENANCE_KEYS) {
    if (prev[key] !== undefined) out[key] = prev[key];
    else delete out[key];
  }
  return out;
}

/** The template version pin is informational; a client may only send a well-formed one. */
function withSanitizedTemplatePin(payload) {
  if (!payload || payload.draftTemplate === undefined) return payload;
  const { sanitizePin } = require("../lib/recruitment/draftTemplates/publishGate");
  const pin = sanitizePin(payload.draftTemplate);
  const out = { ...payload };
  if (pin) out.draftTemplate = pin;
  else delete out.draftTemplate;
  return out;
}

function draftBody(payload) {
  const p = payload && typeof payload === "object" ? payload : {};
  return String(p.data ?? p.content ?? p.text ?? "");
}

function withServerOwnedMeta(existingPayload, nextPayload, serverOwned) {
  const prev = existingPayload && typeof existingPayload === "object" ? existingPayload : {};
  const out = { ...nextPayload };
  const keys = [
    ...(prev.templateExtraction !== undefined
      ? [...SERVER_OWNED_DRAFT_META_KEYS, ...TEMPLATE_DRAFT_SERVER_OWNED_KEYS]
      : SERVER_OWNED_DRAFT_META_KEYS),
    ...DATE_CONFLICT_DRAFT_META_KEYS,
    ...DRAFT_TEMPLATE_SERVER_OWNED_KEYS,
    ...DRAFT_REVIEW_SERVER_OWNED_KEYS,
    ...RECRUITMENT_STAGE_SERVER_OWNED_KEYS
  ];
  for (const key of keys) {
    if (serverOwned && Object.prototype.hasOwnProperty.call(serverOwned, key)) out[key] = serverOwned[key];
    else if (prev[key] !== undefined) out[key] = prev[key];
    else delete out[key];
  }
  // A body edit that changes a decided date's rows (including a re-render that drops them) makes
  // that decision stale for good; bringing the rows back needs a new reviewer decision.
  const ledger = require("../lib/recruitment/dateConflicts").invalidationsAfterBodyChange({
    previousBody: draftBody(prev),
    nextBody: draftBody(out),
    resolutions: out.dateConflictResolutions,
    invalidations: out.dateConflictInvalidations
  });
  if (ledger) out.dateConflictInvalidations = ledger;
  return out;
}

function isTemplateBuilderDraftRow(row) {
  const { isTemplateBuilderDraftPayload } = require("../lib/recruitment/templateBuilder/publishGate");
  return Boolean(row) && isTemplateBuilderDraftPayload(row.payload);
}

function rebindError(message) {
  const err = new Error(message);
  err.statusCode = 409;
  err.code = "draft_recruitment_rebind_not_allowed";
  return err;
}

/**
 * Generic (client) draft saves may not move an existing draft to another recruitment: the
 * Generator only binds an unbound draft. Template Builder drafts change their association only
 * in Draft Review (or the Review Center attach flow), never here.
 */
function assertNoClientRebind(existing, recruitmentId, recruitmentEventId) {
  const isTemplate = isTemplateBuilderDraftRow(existing);
  const currentRid = existing.recruitment_id != null ? Number(existing.recruitment_id) : null;
  const currentEid = existing.recruitment_event_id != null ? Number(existing.recruitment_event_id) : null;
  if (recruitmentId !== undefined) {
    const requested = parseOptionalPositiveId(recruitmentId, "recruitment_id");
    if (currentRid != null && requested !== currentRid)
      throw rebindError(
        `Draft is bound to recruitment #${currentRid}. A draft save never moves a draft to another recruitment (one recruitment keeps one draft). Nothing was changed.`
      );
    if (currentRid == null && requested != null && isTemplate)
      throw rebindError(
        "Template Builder drafts are associated with a recruitment only through the Template Builder draft checks or the Review Center attach flow."
      );
  }
  if (recruitmentEventId !== undefined && isTemplate) {
    const requested = parseOptionalPositiveId(recruitmentEventId, "recruitment_event_id");
    if (requested !== currentEid)
      throw rebindError("Template Builder drafts cannot change their recruitment event through a draft save.");
  }
}

/** Payload keys a generic save could use to suggest a recruitment / event association. */
const CLIENT_ASSOCIATION_KEYS = Object.freeze([
  "recruitment_id",
  "recruitmentId",
  "recruitment_event_id",
  "recruitmentEventId",
  "event_id",
  "eventId",
  "event_type",
  "eventType"
]);

function mergeContextIds(payload) {
  const mc = payload && payload.mergeContext && typeof payload.mergeContext === "object" ? payload.mergeContext : null;
  if (!mc) return { recruitmentId: null, eventId: null, eventType: null };
  return {
    recruitmentId: mc.recruitment && typeof mc.recruitment === "object" ? mc.recruitment.id ?? null : null,
    eventId: mc.event && typeof mc.event === "object" ? mc.event.id ?? null : null,
    eventType: mc.event && typeof mc.event === "object" ? mc.event.type ?? null : null
  };
}

/**
 * A generic save may not plant association hints in the draft content: the stored linkage columns
 * are the only binding, and Manual Publish refuses drafts whose content disagrees with them.
 * An unchanged stored mergeContext (re-sent by an older client) is accepted.
 */
function assertNoClientAssociationHints(existingPayload, payload) {
  for (const key of CLIENT_ASSOCIATION_KEYS) {
    const value = payload[key];
    if (value !== undefined && value !== null && value !== "")
      throw rebindError(
        `Draft content cannot carry "${key}". The recruitment is chosen only with the Recruitment selector in the Generator or in Draft Review.`
      );
  }
  if (payload.mergeContext === undefined) return;
  const next = mergeContextIds(payload);
  const prev = mergeContextIds(existingPayload);
  if (
    String(next.recruitmentId ?? "") !== String(prev.recruitmentId ?? "") ||
    String(next.eventId ?? "") !== String(prev.eventId ?? "") ||
    String(next.eventType ?? "") !== String(prev.eventType ?? "")
  )
    throw rebindError(
      "Draft content cannot change the recruitment / event recorded in its update context. The recruitment is chosen only in the Generator or in Draft Review."
    );
}

function draftBodyText(payload) {
  return String(payload.data ?? payload.content ?? payload.text ?? "");
}

/**
 * A preserved automated conversionReview stays the record of what extraction produced (`status`),
 * but once a person changes the body it must not read as the current state. The edit is not a
 * verification, so `verified` stays false.
 */
function withHumanEditState(conversionReview, prev, next) {
  if (!conversionReview || typeof conversionReview !== "object") return conversionReview;
  if (draftBodyText(next) === draftBodyText(prev)) return conversionReview;
  return {
    ...conversionReview,
    currentState: "HUMAN_EDITED_UNVERIFIED",
    humanEditedAt: new Date().toISOString(),
    verified: false,
    humanReviewRequired: true,
    autoPublishAllowed: false,
    message: `Automatic conversion result was ${conversionReview.status || "unknown"}. The draft has since been edited by a person; that edit is not a verification. Check every field against the official notification before publishing.`
  };
}

function withPreservedDraftMeta(existingPayload, nextPayload) {
  const prev = existingPayload && typeof existingPayload === "object" ? existingPayload : {};
  const out = { ...nextPayload };
  for (const key of PRESERVED_DRAFT_META_KEYS) {
    if (out[key] === undefined && prev[key] !== undefined) {
      out[key] = key === "conversionReview" ? withHumanEditState(prev[key], prev, out) : prev[key];
    }
  }
  return out;
}

/** A body edit just marked the draft human-edited: refresh linked review snapshots. Never fails the save. */
async function syncHumanEditToReviews(draftId, prevPayload, nextPayload) {
  const before = prevPayload && prevPayload.conversionReview;
  const after = nextPayload && nextPayload.conversionReview;
  if (!after || after.currentState !== "HUMAN_EDITED_UNVERIFIED" || (before && before.humanEditedAt === after.humanEditedAt)) return;
  try {
    const recruitmentReviewService = require("./recruitmentReview.service");
    if (typeof recruitmentReviewService.syncDraftHumanEdit === "function") {
      await recruitmentReviewService.syncDraftHumanEdit(draftId, after);
    }
  } catch (err) {
    require("../utils/logger").warn("generator-draft: review snapshot not refreshed after human edit", {
      draftId,
      message: err && err.message ? err.message : String(err)
    });
  }
}

function hasMeaningfulContent(payload = {}) {
  const title = String(payload.title || "").trim();
  const data = String(payload.data || payload.content || payload.text || "").trim();
  return title.length >= 3 || data.length >= 20;
}

function parseOptionalPositiveId(value, fieldName) {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  const id = parseInt(String(value), 10);
  if (!Number.isInteger(id) || id <= 0) {
    const err = new Error(`Invalid ${fieldName}`);
    err.statusCode = 400;
    throw err;
  }
  return id;
}

async function assertLinkageColumnsReady() {
  const ok = await generatorDraftRepository.linkageColumnsExist();
  if (!ok) {
    const err = new Error(
      "generator_drafts recruitment linkage columns are missing. Run db/migrations/2026-07-13-add-generator-drafts-recruitment-linkage.sql"
    );
    err.statusCode = 503;
    throw err;
  }
}

async function assertRecruitmentExists(recruitmentId) {
  const recruitment = await recruitmentRepository.getRecruitmentById(recruitmentId);
  if (!recruitment) {
    const err = new Error("Recruitment not found");
    err.statusCode = 404;
    throw err;
  }
  return recruitment;
}

async function assertRecruitmentEventExists(recruitmentEventId, recruitmentId) {
  const event = await recruitmentEventRepository.getRecruitmentEventById(recruitmentEventId);
  if (!event) {
    const err = new Error("Recruitment event not found");
    err.statusCode = 404;
    throw err;
  }
  if (Number(event.recruitment_id) !== Number(recruitmentId)) {
    const err = new Error("recruitment_event_id does not belong to recruitment_id");
    err.statusCode = 400;
    throw err;
  }
  return event;
}

/**
 * `explicitBinding`: an authenticated admin chose the recruitment in the Generator. That is a human
 * binding, so it is stored (and audited) even while the Group C flag keeps automatic editorial
 * attachment off; other callers keep the flag gate.
 */
async function resolveRecruitmentContext({ recruitmentId, recruitmentEventId, existing = null, explicitBinding = false }) {
  if (!explicitBinding && !isRecruitmentEditorialAttachmentEnabled()) {
    return { withRecruitmentLinkage: false };
  }

  const hasRecruitmentInput = recruitmentId !== undefined;
  const hasEventInput = recruitmentEventId !== undefined;
  if (!hasRecruitmentInput && !hasEventInput) {
    return { withRecruitmentLinkage: false };
  }

  await assertLinkageColumnsReady();

  let resolvedRecruitmentId = hasRecruitmentInput
    ? parseOptionalPositiveId(recruitmentId, "recruitment_id")
    : existing?.recruitment_id != null
      ? Number(existing.recruitment_id)
      : null;
  let resolvedEventId = hasEventInput
    ? parseOptionalPositiveId(recruitmentEventId, "recruitment_event_id")
    : existing?.recruitment_event_id != null
      ? Number(existing.recruitment_event_id)
      : null;

  if (hasRecruitmentInput && resolvedRecruitmentId == null) {
    resolvedEventId = null;
  }

  if (resolvedEventId != null && resolvedRecruitmentId == null) {
    const err = new Error("recruitment_id is required when recruitment_event_id is set");
    err.statusCode = 400;
    throw err;
  }

  if (resolvedRecruitmentId != null) {
    await assertRecruitmentExists(resolvedRecruitmentId);
  }

  if (resolvedEventId != null) {
    await assertRecruitmentEventExists(resolvedEventId, resolvedRecruitmentId);
  }

  return {
    withRecruitmentLinkage: true,
    recruitmentId: resolvedRecruitmentId,
    recruitmentEventId: resolvedEventId
  };
}

async function saveDraft({
  id,
  payload: rawPayload,
  recruitmentId,
  recruitmentEventId,
  serverOwnedMeta,
  rejectRecruitmentRebind = false,
  explicitRecruitmentBinding = false,
  audit = null,
  expectedRevision = null,
  generatorContentOrigin = undefined
}) {
  await assertTable();
  if (!rawPayload || typeof rawPayload !== "object") {
    const err = new Error("Invalid draft payload");
    err.statusCode = 400;
    throw err;
  }
  const payload = withSanitizedTemplatePin(rawPayload);
  if (!hasMeaningfulContent(payload)) {
    const err = new Error("Add a title (3+ chars) or content (20+ chars) before saving draft.");
    err.statusCode = 400;
    throw err;
  }

  const title = normalizeTitle(payload);
  const slugHint = normalizeSlugHint(payload);
  const draftId = id != null ? parseInt(String(id), 10) : 0;

  if (Number.isInteger(draftId) && draftId > 0) {
    const existing = await generatorDraftRepository.findById(draftId);
    if (!existing) {
      const err = new Error("Draft not found");
      err.statusCode = 404;
      throw err;
    }
    if (existing.status !== "draft") {
      const err = new Error(
        "This draft is already published history and cannot be edited. Create a new Manual Update for further changes."
      );
      err.statusCode = 409;
      err.code = "draft_already_published";
      throw err;
    }
    if (expectedRevision != null && payloadRevision(existing.payload) !== expectedRevision) throw staleRevisionError(draftId);
    if (rejectRecruitmentRebind) {
      assertNoClientRebind(existing, recruitmentId, recruitmentEventId);
      assertNoClientAssociationHints(existing.payload, payload);
    }
    const linkage = await resolveRecruitmentContext({
      recruitmentId,
      recruitmentEventId,
      existing,
      explicitBinding: explicitRecruitmentBinding
    });

    const previousAssociation = associationAudit.associationOf(existing);
    const nextAssociation = { recruitmentId: linkage.recruitmentId ?? null, recruitmentEventId: linkage.recruitmentEventId ?? null };
    const associationChanges =
      linkage.withRecruitmentLinkage && !associationAudit.sameAssociation(previousAssociation, nextAssociation);

    const prevPayload = existing.payload;
    const savedPayload = rejectRecruitmentRebind ? withLockedProvenance(prevPayload, payload) : payload;
    const nextPayload = withServerOwnedMeta(prevPayload, withPreservedDraftMeta(prevPayload, savedPayload), serverOwnedMeta);
    const write = (conn) =>
      generatorDraftRepository.updateDraft(draftId, {
        title,
        slugHint,
        payload: nextPayload,
        recruitmentId: linkage.recruitmentId,
        recruitmentEventId: linkage.recruitmentEventId,
        withRecruitmentLinkage: linkage.withRecruitmentLinkage,
        ...(conn ? { conn } : {})
      });

    let updated;
    if (associationChanges) {
      const context = audit || associationAudit.systemAuditContext("generator_draft.save");
      updated = await associationAudit.runAuditedAssociationChange(
        { entityType: "generator_draft", entityId: draftId, action: "draft.recruitment.save_bind", context, requested: nextAssociation },
        async (conn) => {
          const locked = await generatorDraftRepository.findByIdForUpdate(conn, draftId);
          if (!locked || String(locked.status) !== "draft") throw rebindError("Draft is no longer an open draft.");
          if (expectedRevision != null && payloadRevision(locked.payload) !== expectedRevision) throw staleRevisionError(draftId);
          if (!associationAudit.sameAssociation(associationAudit.associationOf(locked), previousAssociation))
            throw rebindError("The draft's recruitment binding changed meanwhile. Reload the draft.");
          const reason = associationAudit.normalizeReason(context.reason, {
            required:
              previousAssociation.recruitmentId != null &&
              previousAssociation.recruitmentId !== nextAssociation.recruitmentId
          });
          const ok = await write(conn);
          if (!ok) return false;
          await associationAudit.recordAssociationChange(conn, {
            entityType: "generator_draft",
            entityId: draftId,
            action: "draft.recruitment.save_bind",
            previous: previousAssociation,
            next: nextAssociation,
            reason,
            context
          });
          return true;
        }
      );
    } else if (expectedRevision != null) {
      updated = await generatorDraftRepository.withLockedDraft(draftId, async (conn, locked) => {
        if (!locked || String(locked.status) !== "draft") throw rebindError("Draft is no longer an open draft.");
        if (payloadRevision(locked.payload) !== expectedRevision) throw staleRevisionError(draftId);
        return write(conn);
      });
    } else {
      updated = await write(null);
    }
    if (!updated) {
      const err = new Error("Draft could not be updated");
      err.statusCode = 409;
      throw err;
    }
    await syncHumanEditToReviews(draftId, prevPayload, nextPayload);
    return generatorDraftRepository.findById(draftId);
  }

  if (rejectRecruitmentRebind) assertNoClientAssociationHints(null, payload);
  if (generatorContentOrigin !== undefined) {
    const { generatorCreationFromDeclaration } = require("../lib/recruitment/draftCreation");
    const created = generatorCreationFromDeclaration(generatorContentOrigin);
    serverOwnedMeta = { ...(serverOwnedMeta || {}), creationOrigin: created.creationOrigin };
  }

  const count = await generatorDraftRepository.countByStatus("draft", { excludeDiscardedUpdates: true });
  if (count >= MAX_GENERATOR_DRAFTS) {
    const err = new Error(`Draft limit reached (${MAX_GENERATOR_DRAFTS}). Publish or delete an old draft first.`);
    err.statusCode = 409;
    throw err;
  }

  const linkage = await resolveRecruitmentContext({
    recruitmentId,
    recruitmentEventId,
    existing: null,
    explicitBinding: explicitRecruitmentBinding
  });

  const insert = (conn) =>
    generatorDraftRepository.insertDraft({
      title,
      slugHint,
      payload: withServerOwnedMeta(null, rejectRecruitmentRebind ? withLockedProvenance(null, payload) : payload, serverOwnedMeta),
      recruitmentId: linkage.recruitmentId,
      recruitmentEventId: linkage.recruitmentEventId,
      withRecruitmentLinkage: linkage.withRecruitmentLinkage,
      quota: MAX_GENERATOR_DRAFTS,
      ...(conn ? { conn } : {})
    });

  let insertId;
  if (linkage.withRecruitmentLinkage && linkage.recruitmentId != null) {
    const context = audit || associationAudit.systemAuditContext("generator_draft.save");
    const nextAssociation = { recruitmentId: linkage.recruitmentId, recruitmentEventId: linkage.recruitmentEventId ?? null };
    insertId = await associationAudit.runAuditedAssociationChange(
      { entityType: "generator_draft", entityId: null, action: "draft.recruitment.create_bound", context, requested: nextAssociation },
      async (conn) => {
        const id = await insert(conn);
        await associationAudit.recordAssociationChange(conn, {
          entityType: "generator_draft",
          entityId: id,
          action: "draft.recruitment.create_bound",
          previous: { recruitmentId: null, recruitmentEventId: null },
          next: nextAssociation,
          reason: associationAudit.normalizeReason(context.reason),
          context
        });
        return id;
      }
    );
  } else {
    insertId = await insert(null);
  }
  return generatorDraftRepository.findById(insertId);
}

/**
 * The stored payload as the Generator would send it back: server-owned / preserved metadata and
 * association hints removed (saveDraft restores the stored metadata; association never changes here).
 */
function editorPayloadOf(stored) {
  const out = { ...(stored && typeof stored === "object" ? stored : {}) };
  for (const key of [
    ...PRESERVED_DRAFT_META_KEYS,
    ...SERVER_OWNED_DRAFT_META_KEYS,
    ...TEMPLATE_DRAFT_SERVER_OWNED_KEYS,
    ...DATE_CONFLICT_DRAFT_META_KEYS,
    ...DRAFT_TEMPLATE_SERVER_OWNED_KEYS,
    ...DRAFT_REVIEW_SERVER_OWNED_KEYS,
    ...RECRUITMENT_STAGE_SERVER_OWNED_KEYS,
    ...CLIENT_ASSOCIATION_KEYS
  ])
    delete out[key];
  return out;
}

/**
 * Draft Review correction of the content fields of an open draft. Same save path, metadata
 * protection, human-edit marking and date-decision invalidation as a Generator save; refused when
 * the draft changed since `expectedRevision` was read, so it never overwrites newer work.
 */
async function saveDraftContentEdit({ id, fields, expectedRevision, audit = null }) {
  await assertTable();
  const draftId = parseInt(String(id), 10);
  if (!Number.isInteger(draftId) || draftId <= 0) {
    const err = new Error("Invalid draft id");
    err.statusCode = 400;
    throw err;
  }
  if (typeof expectedRevision !== "string" || !/^[a-f0-9]{64}$/.test(expectedRevision)) {
    const err = new Error("revision must be the draft revision shown in Draft Review");
    err.statusCode = 400;
    err.code = "invalid_revision";
    throw err;
  }
  const changes = {};
  const input = fields && typeof fields === "object" ? fields : {};
  for (const key of REVIEW_EDITABLE_FIELDS) if (Object.prototype.hasOwnProperty.call(input, key)) changes[key] = input[key];
  if (!Object.keys(changes).length) {
    const err = new Error("Nothing to save");
    err.statusCode = 400;
    err.code = "no_changes";
    throw err;
  }
  const existing = await generatorDraftRepository.findById(draftId);
  if (!existing) {
    const err = new Error("Draft not found");
    err.statusCode = 404;
    throw err;
  }
  return saveDraft({
    id: draftId,
    payload: { ...editorPayloadOf(existing.payload), ...changes },
    rejectRecruitmentRebind: true,
    expectedRevision,
    audit
  });
}

/**
 * Same rules as `generatorDraft.repository.deleteDraft` + open-workspace guard:
 * only an unpublished draft that was never published and is not in a pending update.
 */
function evaluateDraftDeleteEligibility(row = {}) {
  const status = String(row.status || "").toLowerCase();
  const inOpenWorkspace = Boolean(row.in_open_workspace || row.inOpenWorkspace);
  const latestWorkspaceStatus =
    row.latest_workspace_status != null
      ? String(row.latest_workspace_status)
      : row.latestWorkspaceStatus != null
        ? String(row.latestWorkspaceStatus)
        : null;
  const publishedAt = row.published_at != null ? row.published_at : row.publishedAt;

  if (status === "published") {
    return {
      canDelete: false,
      deleteBlockedCode: "draft_already_published",
      deleteBlockedReason: "Published drafts are immutable history and cannot be deleted.",
      latestWorkspaceStatus,
      inOpenWorkspace
    };
  }
  if (status !== "draft") {
    return {
      canDelete: false,
      deleteBlockedCode: "draft_not_found",
      deleteBlockedReason: "Draft not found.",
      latestWorkspaceStatus,
      inOpenWorkspace
    };
  }
  if (inOpenWorkspace) {
    return {
      canDelete: false,
      deleteBlockedCode: "draft_in_pending_update",
      deleteBlockedReason:
        "This draft belongs to a pending recruitment update. Discard that update in Recruitment Detail instead of deleting the draft.",
      latestWorkspaceStatus,
      inOpenWorkspace
    };
  }
  if (latestWorkspaceStatus === "discarded") {
    return {
      canDelete: false,
      deleteBlockedCode: "draft_discarded_update",
      deleteBlockedReason:
        "This draft belongs to a discarded stage update. It is kept for the recruitment's next stage and is not listed as an active draft.",
      latestWorkspaceStatus,
      inOpenWorkspace
    };
  }
  if (publishedAt != null) {
    return {
      canDelete: false,
      deleteBlockedCode: "draft_stage_history",
      deleteBlockedReason:
        "This draft was published before and was reopened for a later stage. It is kept as stage history and cannot be deleted.",
      latestWorkspaceStatus,
      inOpenWorkspace
    };
  }
  return {
    canDelete: true,
    deleteBlockedCode: null,
    deleteBlockedReason: null,
    latestWorkspaceStatus,
    inOpenWorkspace
  };
}

async function listDrafts(query = {}) {
  await assertTable();
  const draftRows = await generatorDraftRepository.listDrafts({
    status: "draft",
    limit: query.limit,
    excludeDiscardedUpdates: true
  });
  const publishedRows = await generatorDraftRepository.listDrafts({
    status: "published",
    limit: query.limit
  });
  const draftCount = await generatorDraftRepository.countByStatus("draft", { excludeDiscardedUpdates: true });
  const drafts = (await enrichDraftListRows(draftRows)).map((row) => ({
    ...row,
    ...evaluateDraftDeleteEligibility(row)
  }));
  const pageStates = await resolvePublishedPageStates(publishedRows);
  const published = (await enrichDraftListRows(publishedRows)).map((row, i) => ({
    ...row,
    publishedPage: pageStates[i],
    ...evaluateDraftDeleteEligibility({ ...row, status: "published" })
  }));
  return {
    drafts,
    published,
    draftCount,
    maxDrafts: MAX_GENERATOR_DRAFTS
  };
}

/**
 * Whether the page a published draft wrote still exists. A published draft is history and a
 * separate record from the page: deleting the page (Trash, then permanent delete) leaves the
 * draft as it was, so its stored slug / page id can point at nothing.
 *   live    — the page exists and is not in Trash (Edit live page / View public page apply)
 *   trash   — the page is in Page Manager → Trash (restorable there; not public)
 *   missing — the page was permanently deleted (or the slug now belongs to another page)
 *   unknown — the lookup failed; callers must not offer page actions
 */
async function resolvePublishedPageStates(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const refs = list.map((row) => ({
    pageId: row && row.published_page_id != null ? Number(row.published_page_id) : null,
    slug: row && row.published_slug ? String(row.published_slug).replace(/^\/+/, "") : null,
    publishedAt: row && row.published_at ? new Date(row.published_at).getTime() : NaN
  }));
  if (!refs.some((r) => r.pageId || r.slug)) return refs.map(() => null);
  let pages;
  try {
    pages = await require("../repositories/page.repository").selectPageStates({
      ids: refs.map((r) => r.pageId).filter(Boolean),
      slugs: refs.map((r) => r.slug).filter(Boolean)
    });
  } catch (err) {
    require("../utils/logger").warn("generator-draft: published page state unavailable", { message: err && err.message });
    return refs.map((r) => (r.pageId || r.slug ? { state: "unknown", slug: r.slug, pageId: r.pageId } : null));
  }
  return refs.map(({ pageId, slug, publishedAt }) => {
    if (!pageId && !slug) return null;
    const page = pageId ? pages.find((p) => p.id === pageId) : pages.find((p) => p.slug === slug);
    if (!page || (slug && page.slug !== slug) || createdAfterPublish(page, publishedAt)) return { state: "missing", slug, pageId };
    return {
      state: page.deleted ? "trash" : "live",
      slug: page.slug,
      pageId: page.id,
      ...(page.recruitmentId != null ? { recruitmentId: page.recruitmentId } : {})
    };
  });
}

/** Clock skew between the page INSERT and the draft UPDATE of one publish transaction. */
const PAGE_IDENTITY_SKEW_MS = 5000;

/** A page created after the draft was published is a different page that reuses its slug or id. */
function createdAfterPublish(page, publishedAt) {
  const created = page && page.createdAt ? new Date(page.createdAt).getTime() : NaN;
  return Number.isFinite(created) && Number.isFinite(publishedAt) && created > publishedAt + PAGE_IDENTITY_SKEW_MS;
}

/**
 * Attach human-readable Recruitment / Event / Public Page labels for draft lists.
 * Best-effort; never fails the list endpoint.
 */
async function enrichDraftListRows(rows) {
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return list;

  const recruitmentCache = new Map();
  const eventCache = new Map();
  const pageCache = new Map();

  async function recruitmentTitle(id) {
    if (!id) return null;
    if (recruitmentCache.has(id)) return recruitmentCache.get(id);
    try {
      const row = await recruitmentRepository.getRecruitmentById(id);
      const title = row && row.title ? row.title : null;
      recruitmentCache.set(id, title);
      return title;
    } catch {
      recruitmentCache.set(id, null);
      return null;
    }
  }

  async function eventLabel(id) {
    if (!id) return null;
    if (eventCache.has(id)) return eventCache.get(id);
    try {
      const row = await recruitmentEventRepository.getRecruitmentEventById(id);
      const label = row
        ? String(row.event_type || "event").replace(/_/g, " ")
        : null;
      eventCache.set(id, label);
      return label;
    } catch {
      eventCache.set(id, null);
      return null;
    }
  }

  async function publicPageSlug(recruitmentId) {
    if (!recruitmentId) return null;
    if (pageCache.has(recruitmentId)) return pageCache.get(recruitmentId);
    try {
      const recruitmentPageLinkService = require("./recruitmentPageLink.service");
      const resolution = await recruitmentPageLinkService.resolveCanonicalPublicPage(
        recruitmentId
      );
      let slug = null;
      if (resolution && resolution.status === "unique" && resolution.page) {
        slug = resolution.page.slug || null;
      } else if (resolution && resolution.status === "ambiguous") {
        slug = "__ambiguous__";
      }
      pageCache.set(recruitmentId, slug);
      return slug;
    } catch {
      pageCache.set(recruitmentId, null);
      return null;
    }
  }

  const out = [];
  for (const row of list) {
    const recruitmentId =
      row.recruitment_id != null ? Number(row.recruitment_id) : null;
    const eventId =
      row.recruitment_event_id != null ? Number(row.recruitment_event_id) : null;
    const title = await recruitmentTitle(recruitmentId);
    const label = await eventLabel(eventId);
    const slug = await publicPageSlug(recruitmentId);
    out.push({
      ...row,
      recruitmentTitle: title,
      eventLabel: label,
      publicPageSlug: slug && slug !== "__ambiguous__" ? slug : null,
      publicPageAmbiguous: slug === "__ambiguous__"
    });
  }
  return out;
}

async function findUnpublishedDraftByUpdateId(updateId) {
  await assertTable();
  return generatorDraftRepository.findUnpublishedDraftByUpdateId(updateId);
}

async function findUnpublishedDraftForEventOccurrence({
  recruitmentId,
  recruitmentEventId
} = {}) {
  await assertTable();
  return generatorDraftRepository.findUnpublishedDraftForEventOccurrence({
    recruitmentId,
    recruitmentEventId
  });
}

async function listDraftsByRecruitmentId(recruitmentId, query = {}) {
  await assertTable();
  const id = parseInt(String(recruitmentId), 10);
  if (!Number.isInteger(id) || id <= 0) {
    const err = new Error("Invalid recruitment id");
    err.statusCode = 400;
    throw err;
  }
  return generatorDraftRepository.listDraftsByRecruitmentId({
    recruitment_id: id,
    limit: query.limit
  });
}

async function getDraftById(id) {
  await assertTable();
  const row = await generatorDraftRepository.findById(id);
  if (!row) {
    const err = new Error("Draft not found");
    err.statusCode = 404;
    throw err;
  }
  return row;
}

/**
 * Generator load payload: draft + optional linked public page resolution.
 * Does not mark drafts published or invent page content.
 * For UPDATE drafts, attaches existing page text + Combined Preview helpers.
 */
async function getDraftWithPublishContext(id) {
  const row = await getDraftById(id);
  let linkedPublicPage = {
    status: "none",
    page: null,
    suggestedPage: null,
    pages: [],
    ambiguous: false,
    message: null
  };
  let recruitmentTitle = null;
  let eventLabel = null;
  let eventNo = null;
  let boundEventType = null;
  let existingPageContent = null;
  let existingPageMeta = null;
  let combinedPreviewText = null;
  let sectionDiff = null;
  let dateConflictCheck = null;

  const { resolveDraftRecruitmentId } = require("../lib/recruitment/combinedPublishContent");
  const recruitmentId = resolveDraftRecruitmentId(row);
  const eventId = row.recruitment_event_id != null ? Number(row.recruitment_event_id) : null;

  if (recruitmentId != null && Number.isInteger(recruitmentId) && recruitmentId > 0) {
    try {
      const recruitment = await recruitmentRepository.getRecruitmentById(recruitmentId);
      if (recruitment) {
        recruitmentTitle = recruitment.title || null;
      }
    } catch {
      /* ignore title lookup */
    }
    try {
      const recruitmentPageLinkService = require("./recruitmentPageLink.service");
      linkedPublicPage = await recruitmentPageLinkService.resolveCanonicalPublicPage(recruitmentId);
    } catch {
      /* linkage unavailable — treat as none */
    }
  }

  if (eventId != null && Number.isInteger(eventId) && eventId > 0) {
    try {
      const event = await recruitmentEventRepository.getRecruitmentEventById(eventId);
      if (event) {
        eventLabel = String(event.event_type || "event").replace(/_/g, " ");
        eventNo = event.event_no != null ? Number(event.event_no) : null;
        if (Number(event.recruitment_id) === Number(recruitmentId) && event.event_type) {
          boundEventType = String(event.event_type).trim().toLowerCase();
        }
      }
    } catch {
      /* ignore */
    }
  }

  if (
    linkedPublicPage &&
    linkedPublicPage.status === "unique" &&
    linkedPublicPage.page &&
    linkedPublicPage.page.slug
  ) {
    try {
      const pageRepository = require("../repositories/page.repository");
      const page = await pageRepository.findAdminPageBySlug(linkedPublicPage.page.slug);
      if (page) {
        existingPageContent = page.raw_text != null ? String(page.raw_text) : "";
        const { PRESERVED_PAGE_FIELDS } = require("../lib/recruitment/combinedPublishContent");
        existingPageMeta = {};
        for (const [, column] of PRESERVED_PAGE_FIELDS) {
          existingPageMeta[column] = page[column] != null ? String(page[column]) : null;
        }
        existingPageMeta.status = page.status != null ? String(page.status) : null;
        existingPageMeta.title = page.title != null ? String(page.title) : null;
        const payload = row.payload && typeof row.payload === "object" ? row.payload : {};
        const editorText = String(payload.data || payload.content || payload.text || "");
        const {
          resolveCombinedPreviewText,
          diffPublisherSections,
          buildUpdateMergeContext
        } = require("../lib/recruitment/preparationPipeline/updateMergeContext");
        // Same options as resolveCombinedPublishContent so this equals what Manual Publish writes.
        combinedPreviewText = resolveCombinedPreviewText(existingPageContent, editorText, {
          mergeAlreadyApplied: payload.mergeApplied === true,
          eventType: boundEventType
        });
        sectionDiff = diffPublisherSections(existingPageContent, combinedPreviewText);
        try {
          const { analyzeDraftDates } = require("./dateConflictResolution.service");
          const dates = await analyzeDraftDates({ draftRow: row, page });
          if (dates.applies) {
            combinedPreviewText = dates.combinedText;
            sectionDiff = dates.sectionDiff;
            dateConflictCheck = {
              available: true,
              conflicts: dates.conflicts,
              equivalents: dates.equivalents,
              labelUpdates: dates.labelUpdates,
              gate: dates.gate,
              changeProposal: dates.changeProposal,
              linkGate: dates.linkGate
            };
          }
        } catch (err) {
          require("../utils/logger").warn("generator-draft: date conflict check unavailable", {
            draftId: row.id,
            message: err && err.message ? err.message : String(err)
          });
          dateConflictCheck = { available: false };
        }
        if (!payload.mergeContext && !linkedPublicPage.page._mergeContextAttached) {
          // Attach advisory merge context for Generator UI (read-only; does not mutate draft).
          linkedPublicPage = {
            ...linkedPublicPage,
            mergeContextHint: buildUpdateMergeContext({
              recruitment: { id: recruitmentId, title: recruitmentTitle },
              eventType: eventLabel ? String(eventLabel).replace(/\s+/g, "_").toLowerCase() : null,
              linkedPages: linkedPublicPage.pages || [linkedPublicPage.page],
              existingPageContent,
              draft: row
            })
          };
        }
      }
    } catch {
      /* page content optional for draft load */
    }
  }

  return {
    row,
    linkedPublicPage,
    recruitmentTitle,
    eventLabel,
    eventNo,
    existingPageContent,
    existingPageMeta,
    combinedPreviewText,
    sectionDiff,
    dateConflictCheck,
    reviewNotesStatus: require("../lib/recruitment/reviewNotesFreshness").reviewNotesStatusFor(row.payload)
  };
}

async function markDraftPublished(id, { publishedSlug, publishedPageId }) {
  await assertTable();
  const ok = await generatorDraftRepository.markPublished(id, { publishedSlug, publishedPageId });
  if (!ok) {
    const err = new Error("Draft not found or already published");
    err.statusCode = 404;
    throw err;
  }
  return generatorDraftRepository.findById(id);
}

/** Locked read (SELECT … FOR UPDATE) inside the caller's transaction; null when missing. */
async function lockDraftForUpdate(conn, id) {
  await assertTable();
  return generatorDraftRepository.findByIdForUpdate(conn, id);
}

/**
 * Mark the draft published inside the Manual Publish page transaction, so a page write and
 * the draft's published state commit (or roll back) together. False when the draft is no
 * longer an open draft. `publishRecord` (stage, applied changes, source, reviewer) is stored on
 * the published history row; it needs `lockedPayload`, the payload of the row the caller locked.
 */
async function markDraftPublishedInTransaction(conn, id, { publishedSlug, publishedPageId, publishRecord, lockedPayload }) {
  const withRecord = publishRecord && typeof publishRecord === "object" && lockedPayload && typeof lockedPayload === "object";
  return generatorDraftRepository.markPublished(
    id,
    withRecord ? { publishedSlug, publishedPageId, payload: { ...lockedPayload, publishRecord } } : { publishedSlug, publishedPageId },
    conn
  );
}

/**
 * Replace the server-owned Template Builder state of a draft that the caller has locked in its
 * transaction. `recruitmentId` (when given) is an authorized association change; the event is
 * kept only when the recruitment is unchanged.
 */
async function writeTemplateDraftState(conn, lockedDraft, { payload, serverOwnedMeta, recruitmentId }) {
  if (!lockedDraft || String(lockedDraft.status) !== "draft") {
    const err = new Error("Only unpublished drafts can be corrected");
    err.statusCode = 409;
    throw err;
  }
  if (!payload || typeof payload !== "object") {
    const err = new Error("Invalid draft payload");
    err.statusCode = 400;
    throw err;
  }
  const withLinkage = recruitmentId !== undefined;
  const currentRid = lockedDraft.recruitment_id != null ? Number(lockedDraft.recruitment_id) : null;
  let nextRid = currentRid;
  let nextEid = lockedDraft.recruitment_event_id != null ? Number(lockedDraft.recruitment_event_id) : null;
  if (withLinkage) {
    await assertLinkageColumnsReady();
    nextRid = parseOptionalPositiveId(recruitmentId, "recruitment_id");
    if (nextRid != null) await assertRecruitmentExists(nextRid);
    if (nextRid !== currentRid) nextEid = null;
  }
  const nextPayload = withServerOwnedMeta(
    lockedDraft.payload,
    withPreservedDraftMeta(lockedDraft.payload, payload),
    serverOwnedMeta
  );
  const ok = await generatorDraftRepository.updateDraft(Number(lockedDraft.id), {
    title: normalizeTitle(nextPayload),
    slugHint: normalizeSlugHint(nextPayload),
    payload: nextPayload,
    recruitmentId: nextRid,
    recruitmentEventId: nextEid,
    withRecruitmentLinkage: withLinkage,
    conn
  });
  if (!ok) {
    const err = new Error("Draft could not be updated");
    err.statusCode = 409;
    throw err;
  }
  return { previousRecruitmentId: currentRid, recruitmentId: nextRid };
}

function throwDraftDeleteRefusal(eligibility, draftId) {
  const deleteDependency = require("./deleteDependency.service");
  const decision = deleteDependency.planFromDraftEligibility(eligibility, draftId);
  const err = new Error(decision.message || "Draft cannot be deleted");
  err.statusCode = eligibility.deleteBlockedCode === "draft_not_found" ? 404 : 409;
  err.code = eligibility.deleteBlockedCode;
  err.blockers = decision.blockers;
  err.recommendedAction = decision.recommendedAction;
  throw err;
}

async function workspaceFlagsForDraft(draftId) {
  let inOpenWorkspace = false;
  let latestWorkspaceStatus = null;
  try {
    const ws = await require("./recruitmentUpdateWorkspace.service").findForDraft(draftId);
    if (ws) {
      inOpenWorkspace = Boolean(ws.open);
      latestWorkspaceStatus = ws.status || null;
    }
  } catch {
    // Workspace lookup must not block delete eligibility for unbound drafts.
  }
  return { inOpenWorkspace, latestWorkspaceStatus };
}

async function deleteDraftById(id, audit = null) {
  await assertTable();
  const draftId = parseInt(String(id), 10);
  if (!Number.isInteger(draftId) || draftId <= 0) {
    const err = new Error("Invalid draft id");
    err.statusCode = 400;
    throw err;
  }
  const row = await generatorDraftRepository.findById(draftId);
  if (!row) {
    const err = new Error("Draft not found");
    err.statusCode = 404;
    err.code = "draft_not_found";
    throw err;
  }
  const flags = await workspaceFlagsForDraft(draftId);
  const eligibility = evaluateDraftDeleteEligibility({
    ...row,
    in_open_workspace: flags.inOpenWorkspace,
    latest_workspace_status: flags.latestWorkspaceStatus
  });
  if (!eligibility.canDelete) throwDraftDeleteRefusal(eligibility, draftId);

  const context =
    audit && audit.actor
      ? { ...audit, workflow: audit.workflow || "generator_drafts.delete" }
      : associationAudit.systemAuditContext("generator_draft.delete");
  return associationAudit.runAuditedAssociationChange(
    { entityType: "generator_draft", entityId: draftId, action: "draft.delete", context },
    async (conn) => {
      const locked = await generatorDraftRepository.findByIdForUpdate(conn, draftId);
      if (!locked) {
        const err = new Error("Draft not found");
        err.statusCode = 404;
        err.code = "draft_not_found";
        throw err;
      }
      const lockedFlags = await workspaceFlagsForDraft(draftId);
      const lockedEligibility = evaluateDraftDeleteEligibility({
        ...locked,
        in_open_workspace: lockedFlags.inOpenWorkspace,
        latest_workspace_status: lockedFlags.latestWorkspaceStatus
      });
      if (!lockedEligibility.canDelete) throwDraftDeleteRefusal(lockedEligibility, draftId);
      const ok = await generatorDraftRepository.deleteDraft(draftId, conn);
      if (!ok) {
        const err = new Error("Draft not found or already published");
        err.statusCode = 409;
        err.code = "draft_not_deletable";
        throw err;
      }
      await associationAudit.recordAssociationChange(conn, {
        entityType: "generator_draft",
        entityId: draftId,
        action: "draft.delete",
        previous: associationAudit.associationOf(locked),
        next: null,
        reason: associationAudit.normalizeReason(context.reason),
        context,
        extra: { status: locked.status, publishedAt: locked.published_at || null }
      });
      return { deleted: draftId };
    }
  );
}

/**
 * Lifecycle ATTACH / Needs Matching rebind.
 * Writes recruitment linkage even when editorial-attachment feature flag is off.
 * The change and its audit row commit in one transaction; moving a draft that is already bound
 * to another recruitment needs `audit.reason`. Without an `audit` actor it fails closed.
 */
async function bindDraftRecruitmentLinkage(id, { recruitmentId, recruitmentEventId } = {}, audit = null) {
  await assertTable();
  await assertLinkageColumnsReady();
  const draftId = parseInt(String(id), 10);
  if (!Number.isInteger(draftId) || draftId <= 0) {
    const err = new Error("Invalid draft id");
    err.statusCode = 400;
    throw err;
  }
  const rid = parseOptionalPositiveId(recruitmentId, "recruitment_id");
  const eid =
    recruitmentEventId === undefined
      ? null
      : parseOptionalPositiveId(recruitmentEventId, "recruitment_event_id");
  if (rid == null) {
    const err = new Error("recruitment_id is required");
    err.statusCode = 400;
    throw err;
  }
  await assertRecruitmentExists(rid);
  if (eid != null) {
    await assertRecruitmentEventExists(eid, rid);
  }
  if (!audit || !audit.actor) {
    const err = new Error("Draft binding has no authenticated actor or named system workflow");
    err.statusCode = 500;
    err.code = "association_audit_actor_missing";
    throw err;
  }
  const context = audit;
  const next = { recruitmentId: rid, recruitmentEventId: eid };
  await associationAudit.runAuditedAssociationChange(
    { entityType: "generator_draft", entityId: draftId, action: "draft.recruitment.bind", context, requested: next },
    async (conn) => {
      const existing = await generatorDraftRepository.findByIdForUpdate(conn, draftId);
      if (!existing) {
        const err = new Error("Draft not found");
        err.statusCode = 404;
        throw err;
      }
      if (String(existing.status) !== "draft") {
        const err = new Error("Only unpublished drafts can be rebound");
        err.statusCode = 400;
        throw err;
      }
      const previous = associationAudit.associationOf(existing);
      if (associationAudit.sameAssociation(previous, next)) return;
      const rebind = previous.recruitmentId != null && previous.recruitmentId !== rid;
      const reason = associationAudit.normalizeReason(context.reason, { required: rebind });
      const ok = await generatorDraftRepository.updateDraftLinkage(draftId, next, conn);
      if (!ok) {
        const err = new Error("Draft linkage could not be updated");
        err.statusCode = 409;
        throw err;
      }
      await associationAudit.recordAssociationChange(conn, {
        entityType: "generator_draft",
        entityId: draftId,
        action: rebind ? "draft.recruitment.rebind" : "draft.recruitment.bind",
        previous,
        next,
        reason,
        context
      });
    }
  );
  return generatorDraftRepository.findById(draftId);
}

module.exports = {
  saveDraft,
  saveDraftContentEdit,
  payloadRevision,
  listDrafts,
  evaluateDraftDeleteEligibility,
  resolvePublishedPageStates,
  findUnpublishedDraftByUpdateId,
  findUnpublishedDraftForEventOccurrence,
  listDraftsByRecruitmentId,
  getDraftById,
  getDraftWithPublishContext,
  markDraftPublished,
  lockDraftForUpdate,
  markDraftPublishedInTransaction,
  writeTemplateDraftState,
  deleteDraftById,
  bindDraftRecruitmentLinkage,
  SERVER_OWNED_DRAFT_META_KEYS,
  TEMPLATE_DRAFT_SERVER_OWNED_KEYS,
  DATE_CONFLICT_DRAFT_META_KEYS,
  DRAFT_REVIEW_SERVER_OWNED_KEYS,
  REVIEW_EDITABLE_FIELDS,
  CLIENT_LOCKED_PROVENANCE_KEYS,
  MAX_GENERATOR_DRAFTS
};
