"use strict";

/**
 * One Generator draft for a Monitoring review, created only after the admin
 * chooses Gemini App/Web, Gemini API, or Direct Generator.
 * Recruitment, update and review ids are taken from the stored review row.
 * A second draft is not created, and a draft that belongs to another review
 * is not remapped.
 */

const {
  METHODS,
  METHOD_SET,
  detectedDraftFiles,
  assertApiSelection,
  httpError
} = require("../lib/recruitment/draftCreationMethods");
const { buildCreationOrigin, CREATION_METHODS, CREATION_CHANNELS } = require("../lib/recruitment/draftCreation");

const OPEN_STATUSES = new Set(["needs_matching", "pending", "under_review", "approved"]);

function positiveId(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function sameOptionalId(left, right) {
  return positiveId(left) === positiveId(right);
}

function generatorHref(draftId, recruitmentId, reviewId) {
  const params = new URLSearchParams();
  params.set("draftId", String(draftId));
  if (positiveId(recruitmentId)) params.set("recruitmentId", String(positiveId(recruitmentId)));
  if (positiveId(reviewId)) params.set("reviewId", String(positiveId(reviewId)));
  params.set("preview", "combined");
  return `/generator?${params.toString()}`;
}

function resultOf(draft, review, method) {
  const draftId = Number(draft.id);
  const recruitmentId = positiveId(review.recruitment_id);
  const updateId = positiveId(review.update_id);
  return {
    draftId,
    reviewId: Number(review.id),
    updateId,
    recruitmentId,
    method,
    created: false,
    generatorHref: generatorHref(draftId, recruitmentId, review.id)
  };
}

function createReviewDraftCreationService(deps = {}) {
  const reviews = deps.reviewService || require("./recruitmentReview.service");
  const drafts = deps.generatorDraftService || require("./generatorDraft.service");
  const geminiApi = deps.geminiApi || require("./gemini/geminiApi.service");
  const associationAudit = deps.associationAudit || require("./associationAudit.service");
  const reviewRepo = deps.reviewRepository || require("../repositories/recruitmentReview.repository");
  const recruitmentJson = deps.recruitmentJson || require("./gemini/recruitmentJson");

  function assertSeenIds(review, seen) {
    const body = seen && typeof seen === "object" ? seen : {};
    if (body.reviewId != null && body.reviewId !== "" && positiveId(body.reviewId) !== Number(review.id)) {
      throw httpError(409, "review_id_mismatch", "This page is for a different review. Reload it. Nothing was created.");
    }
    if (body.recruitmentId != null && body.recruitmentId !== "" && !sameOptionalId(body.recruitmentId, review.recruitment_id)) {
      throw httpError(409, "review_recruitment_mismatch", `This review is linked to Recruitment #${review.recruitment_id}. The draft was not mapped to a different recruitment.`);
    }
    if (Object.prototype.hasOwnProperty.call(body, "updateId") && body.updateId != null && body.updateId !== "" && !sameOptionalId(body.updateId, review.update_id)) {
      throw httpError(409, "review_update_mismatch", "This review belongs to a different update. Nothing was created.");
    }
  }

  async function loadOpenReview(reviewId) {
    const id = positiveId(reviewId);
    if (!id) throw httpError(400, "invalid_review_id", "Invalid review id.");
    const review = await reviews.getReviewItemById(id);
    if (!review) throw httpError(404, "review_not_found", "Review item not found.");
    const status = String(review.status || "").toLowerCase();
    if (status === "published") {
      throw httpError(409, "review_already_published", "This review is published. A new draft was not created.");
    }
    if (status === "rejected" || status === "frozen" || !OPEN_STATUSES.has(status)) {
      throw httpError(409, "review_not_linkable", `This review is ${status || "closed"}. A draft was not created.`);
    }
    if (!positiveId(review.recruitment_id)) {
      throw httpError(409, "recruitment_required", "Confirm YES — Existing Recruitment or New Recruitment before creating a draft. Nothing was created.");
    }
    return review;
  }

  async function liveDraft(draftId) {
    if (!positiveId(draftId)) return null;
    try {
      const row = await drafts.getDraftById(draftId);
      if (!row) return { missing: true, id: Number(draftId) };
      return row;
    } catch (err) {
      if (err && err.statusCode === 404) return { missing: true, id: Number(draftId) };
      throw httpError(503, "draft_unavailable", "The linked draft could not be loaded. Nothing was created.");
    }
  }

  function linkageMatches(draft, review) {
    const payload = draft && draft.payload && typeof draft.payload === "object" ? draft.payload : {};
    const link = payload.reviewLinkage && typeof payload.reviewLinkage === "object" ? payload.reviewLinkage : {};
    if (positiveId(link.reviewId) && positiveId(link.reviewId) !== Number(review.id)) return false;
    const draftUpdate = positiveId(payload.updateId != null ? payload.updateId : payload.update_id);
    const reviewUpdate = positiveId(review.update_id);
    if (reviewUpdate && draftUpdate && draftUpdate !== reviewUpdate) return false;
    const draftRecruitment = positiveId(draft.recruitment_id != null ? draft.recruitment_id : draft.recruitmentId);
    const reviewRecruitment = positiveId(review.recruitment_id);
    if (!draftRecruitment || draftRecruitment !== reviewRecruitment) return false;
    return true;
  }

  async function existingDraftFor(review) {
    const processor = review.processor_output && typeof review.processor_output === "object" ? review.processor_output : {};
    const linked = await liveDraft(processor.draftId);
    if (linked && !linked.missing) {
      if (String(linked.status) === "published") {
        throw httpError(409, "review_draft_published", `Draft #${linked.id} is already published. A second draft was not created.`, {
          draftId: Number(linked.id),
          generatorHref: generatorHref(linked.id, review.recruitment_id, review.id)
        });
      }
      if (!linkageMatches(linked, review)) {
        throw httpError(409, "review_draft_mismatch", `Draft #${linked.id} is not mapped to this review. A new draft was not created.`, {
          draftId: Number(linked.id)
        });
      }
      return linked;
    }
    const updateId = positiveId(review.update_id);
    if (updateId && typeof drafts.findUnpublishedDraftByUpdateId === "function") {
      const owned = await drafts.findUnpublishedDraftByUpdateId(updateId);
      if (owned && owned.id) {
        if (!linkageMatches(owned, review)) {
          throw httpError(409, "update_draft_exists", `Update #${updateId} already has unpublished Draft #${owned.id}. It was not remapped and a second draft was not created.`, {
            draftId: Number(owned.id),
            generatorHref: generatorHref(owned.id, review.recruitment_id, review.id)
          });
        }
        return owned;
      }
    }
    return null;
  }

  async function contentFor(review, method, input, selection) {
    const title = String((input && input.title) || review.title || "Recruitment draft").trim().slice(0, 300);
    if (method === METHODS.DIRECT) {
      const data = String((input && input.content) || "").trim();
      if (title.length < 3 && data.length < 20) {
        throw httpError(400, "draft_content_required", "Enter a title (3+ characters) or the recruitment text (20+ characters). Nothing was created.");
      }
      return {
        title: title || "Recruitment draft",
        data,
        pageUrl: review.source_url || null
      };
    }
    if (method === METHODS.GEMINI_APP) {
      const text = String((input && input.content) || "");
      const structured = recruitmentJson.parsePastedRecruitment(text, "gemini_web");
      const validation = recruitmentJson.validateRecruitmentDocument(structured);
      if (!validation.ok) {
        throw httpError(400, "gemini_validation_failed", "The pasted Gemini output is not ready for a draft. Nothing was created.", {
          errors: validation.errors || []
        });
      }
      return recruitmentJson.toGeneratorPayload(structured, `review-${review.id}`);
    }
    const file = input && input.file;
    const kind = selection && (selection.kind === "pdf" || selection.kind === "image") ? selection.kind : "";
    if (!file || !file.buffer || (kind !== "pdf" && kind !== "image")) {
      throw httpError(400, "gemini_file_not_selected", "Select one detected PDF or image. Nothing was sent.");
    }
    const extracted = await geminiApi.extractDocument(null, {
      kind,
      mimeType: file.mimetype,
      buffer: file.buffer,
      fileName: selection.fileName || file.originalname
    });
    const structured = recruitmentJson.parsePastedRecruitment(extracted.text, "gemini_api");
    const validation = recruitmentJson.validateRecruitmentDocument(structured);
    if (!validation.ok) {
      throw httpError(400, "gemini_validation_failed", "Gemini output is not ready for a draft. Nothing was created.", {
        errors: validation.errors || []
      });
    }
    return recruitmentJson.toGeneratorPayload(structured, `review-${review.id}`);
  }

  async function linkDraft(review, draft, audit) {
    const draftId = Number(draft.id);
    return associationAudit.runAuditedAssociationChange(
      {
        entityType: "recruitment_review",
        entityId: Number(review.id),
        action: "review_item.draft.link",
        context: audit,
        requested: { draftId }
      },
      async (conn) => {
        const locked = await reviewRepo.findByIdForUpdate(conn, review.id);
        if (!locked) throw httpError(404, "review_not_found", "Review item not found.");
        const processor = locked.processor_output && typeof locked.processor_output === "object" ? locked.processor_output : {};
        const previousId = positiveId(processor.draftId);
        if (previousId && previousId !== draftId) {
          const previous = await drafts.lockDraftForUpdate(conn, previousId);
          if (previous && String(previous.status) !== "missing") {
            throw httpError(409, "review_draft_exists", `Draft #${previous.id} is already linked to this review. A second draft was not linked.`, {
              draftId: Number(previous.id),
              generatorHref: generatorHref(previous.id, locked.recruitment_id, locked.id)
            });
          }
        }
        const history = Array.isArray(processor.draftHistory) ? processor.draftHistory : [];
        const nextProcessor = {
          ...processor,
          draftId,
          draftMissing: false,
          draftHistory: [...history, {
            at: new Date().toISOString(),
            event: previousId && previousId !== draftId ? "draft_replaced_missing" : "draft_created",
            draftId,
            previousDraftId: previousId && previousId !== draftId ? previousId : null
          }].slice(-20)
        };
        const updated = await reviewRepo.updateProcessorOutput(locked.id, nextProcessor, { conn });
        if (!updated) throw httpError(409, "review_link_failed", "The review could not be linked to the draft.");
        if (previousId !== draftId) {
          await associationAudit.recordAssociationChange(conn, {
            entityType: "recruitment_review",
            entityId: Number(locked.id),
            action: "review_item.draft.link",
            previous: { draftId: previousId },
            next: { draftId },
            context: audit,
            extra: { updateId: positiveId(locked.update_id), recruitmentId: positiveId(locked.recruitment_id) }
          });
        }
        return updated;
      }
    );
  }

  /**
   * The draft was committed before the review link. If that link does not commit, remove the
   * draft through the audited delete. A cleanup failure stays on the error so the draft id is
   * not dropped. An existing draft that this call did not create is left alone.
   */
  async function removeUnlinkedTemporaryDraft(drafts, saved, audit, cause) {
    const draftId = positiveId(saved && saved.id);
    if (!draftId || typeof drafts.deleteDraftById !== "function") {
      if (cause && draftId) cause.orphanDraftId = draftId;
      return;
    }
    try {
      await drafts.deleteDraftById(draftId, audit || null);
    } catch (cleanupErr) {
      const cleanupCode = cleanupErr && cleanupErr.code ? cleanupErr.code : "draft_cleanup_failed";
      cause.orphanDraftId = draftId;
      cause.cleanupError = cleanupCode;
      const base = cause.message || "The review could not be linked to the draft.";
      if (!String(base).includes(`Draft #${draftId}`)) {
        cause.message = `${base} Temporary draft #${draftId} is still saved (${cleanupCode}). Nothing else was linked.`;
      }
    }
  }

  async function createReviewDraft(input) {
    const body = input && typeof input === "object" ? input : {};
    const method = String(body.method || "");
    if (!METHOD_SET.has(method)) {
      throw httpError(400, "draft_method_invalid", "Choose Gemini App/Web, Gemini API, or Direct Generator. Nothing was created.");
    }
    if (body.files || body.documents || (Array.isArray(body.file) && body.file.length > 1)) {
      throw httpError(400, "gemini_bulk_refused", "Only one PDF or image can be sent. Nothing was sent.");
    }
    const review = await loadOpenReview(body.reviewId);
    assertSeenIds(review, {
      reviewId: body.seenReviewId,
      recruitmentId: body.seenRecruitmentId,
      updateId: body.seenUpdateId
    });
    const existing = await existingDraftFor(review);
    if (existing) {
      await linkDraft(review, existing, body.audit);
      return { ...resultOf(existing, review, method), created: false };
    }

    let selectedFile = null;
    if (method === METHODS.GEMINI_API) {
      selectedFile = assertApiSelection({
        confirmApi: body.confirmApi === true,
        file: body.file,
        selectedFileId: body.selectedFileId,
        detected: detectedDraftFiles(review)
      });
      const processor = review.processor_output && typeof review.processor_output === "object" ? review.processor_output : {};
      const geminiDecision = processor.geminiApiDecision === "yes" || processor.geminiApiDecision === "no" ? processor.geminiApiDecision : "";
      if (geminiDecision !== "yes") {
        throw httpError(
          409,
          geminiDecision === "no" ? "gemini_api_declined" : "gemini_api_decision_required",
          geminiDecision === "no"
            ? "Gemini API Draft is NO for this update. The API was not called. Nothing was created."
            : "Choose Gemini API Draft YES before this file is sent. Nothing was created."
        );
      }
      const fresh = await loadOpenReview(review.id);
      const freshProcessor = fresh.processor_output && typeof fresh.processor_output === "object" ? fresh.processor_output : {};
      const freshDecision = freshProcessor.geminiApiDecision === "yes" || freshProcessor.geminiApiDecision === "no" ? freshProcessor.geminiApiDecision : "";
      if (freshDecision !== "yes") {
        throw httpError(
          409,
          freshDecision === "no" ? "gemini_api_declined" : "gemini_api_decision_required",
          freshDecision === "no"
            ? "Gemini API Draft is NO for this update. The API was not called. Nothing was created."
            : "Choose Gemini API Draft YES before this file is sent. Nothing was created."
        );
      }
      if (typeof geminiApi.publicConfig === "function") {
        const status = geminiApi.publicConfig();
        if (!status || status.apiEnabled !== true) {
          throw httpError(409, "gemini_api_disabled", "Gemini API is OFF. No request was sent.");
        }
        if (status.keyConfigured !== true) {
          throw httpError(409, "gemini_api_key_missing", "Gemini API has no key. No request was sent.");
        }
      }
    }

    let storedSource = null;
    const sourceDocuments = deps.sourceDocuments || null;
    if (method === METHODS.GEMINI_API && sourceDocuments && body.file && body.file.buffer) {
      const actor = body.audit && body.audit.actor ? body.audit.actor : null;
      const stored = await sourceDocuments.storeUpload({
        buffer: body.file.buffer,
        originalFilename: body.file.originalname,
        declaredMime: body.file.mimetype,
        recruitmentId: review.recruitment_id,
        updateId: review.update_id,
        reviewId: review.id,
        recruitmentEventId: review.recruitment_event_id,
        stage: review.event_type || null,
        sourceUrl: review.source_url,
        uploadedBy: actor
      });
      storedSource = stored && stored.document ? stored.document : null;
    }

    let content;
    try {
      if (storedSource && sourceDocuments.markProcessing) await sourceDocuments.markProcessing(storedSource.id);
      content = await contentFor(review, method, body, selectedFile);
      if (storedSource && sourceDocuments.markProcessed) await sourceDocuments.markProcessed(storedSource.id);
    } catch (err) {
      if (storedSource && sourceDocuments.markFailed) await sourceDocuments.markFailed(storedSource.id);
      throw err;
    }
    const updateId = positiveId(review.update_id);
    const recruitmentId = positiveId(review.recruitment_id);
    const channel = method === METHODS.GEMINI_API
      ? CREATION_CHANNELS.GEMINI_API
      : method === METHODS.GEMINI_APP
        ? CREATION_CHANNELS.GEMINI_APP
        : CREATION_CHANNELS.GENERATOR;
    const creationMethod = method === METHODS.DIRECT ? CREATION_METHODS.MANUAL : CREATION_METHODS.AI_GENERATED;
    const reviewLinkage = {
      reviewId: Number(review.id),
      updateId,
      recruitmentId,
      method,
      selectedFileId: selectedFile ? selectedFile.selectedFileId : null,
      sourceDocumentId: storedSource ? storedSource.id : null,
      recordedAt: new Date().toISOString()
    };
    const saved = await drafts.saveDraft({
      id: null,
      payload: {
        ...content,
        ...(updateId ? { updateId } : {})
      },
      recruitmentId,
      recruitmentEventId: positiveId(review.recruitment_event_id),
      explicitRecruitmentBinding: true,
      rejectRecruitmentRebind: false,
      audit: body.audit,
      serverOwnedMeta: {
        creationOrigin: buildCreationOrigin({
          method: creationMethod,
          channel,
          evidence: method
        }),
        reviewLinkage
      }
    });
    if (!saved || !positiveId(saved.id)) {
      throw httpError(500, "draft_save_failed", "The Generator did not return a draft id. Nothing was linked.");
    }
    try {
      await linkDraft(review, saved, body.audit);
    } catch (err) {
      await removeUnlinkedTemporaryDraft(drafts, saved, body.audit, err);
      throw err;
    }
    return { ...resultOf(saved, review, method), created: true };
  }

  return { createReviewDraft, detectedDraftFiles };
}

let defaultService = null;
function getReviewDraftCreationService() {
  if (!defaultService) {
    defaultService = createReviewDraftCreationService({
      sourceDocuments: require("./sourceDocument.service")
    });
  }
  return defaultService;
}

module.exports = {
  createReviewDraftCreationService,
  getReviewDraftCreationService
};
