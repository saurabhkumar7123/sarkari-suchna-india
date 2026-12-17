"use strict";

const crypto = require("crypto");
const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const db = require("../config/db");
const { isAutoPublishBlocked } = require("../config/automationFlags");
const { privateSourceDocumentsRoot, uploadsRoot } = require("../config/storagePaths");
const repo = require("../repositories/sourceDocument.repository");
const fileLib = require("../lib/recruitment/sourceDocumentFile");

const GEMINI_API_DENIED_MESSAGE =
  "Gemini API processing was not authorized for this update. You can still use Gemini App/Web or Manual Generator Entry.";

const PROCESSING_LOCK_MS = 20 * 60 * 1000;

function httpError(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function positiveOrNull(value) {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function cleanStage(value) {
  if (value == null || String(value).trim() === "") return null;
  return String(value).trim().toLowerCase().slice(0, 64);
}

function cleanUrl(value) {
  if (value == null || String(value).trim() === "") return null;
  return String(value).trim().slice(0, 2000);
}

function toPublic(row) {
  if (!row) return null;
  const id = Number(row.id);
  return {
    id,
    recruitmentId: row.recruitment_id == null ? null : Number(row.recruitment_id),
    updateId: row.update_id == null ? null : Number(row.update_id),
    reviewId: row.review_id == null ? null : Number(row.review_id),
    recruitmentEventId: row.recruitment_event_id == null ? null : Number(row.recruitment_event_id),
    stage: row.stage || null,
    originalFilename: row.original_filename,
    mimeType: row.mime_type,
    fileSize: Number(row.file_size),
    checksum: row.checksum,
    sourceUrl: row.source_url || null,
    uploadedBy: row.uploaded_by || null,
    processingStatus: row.processing_status,
    createdAt: row.created_at,
    deletedAt: row.deleted_at || null,
    downloadUrl: `/api/admin/source-documents/${id}/file`,
    viewUrl: `/api/admin/source-documents/${id}/file?disposition=inline`
  };
}

function createSourceDocumentService(deps = {}) {
  const repository = deps.repository || repo;
  const database = deps.db || db;
  const root = deps.root || privateSourceDocumentsRoot;
  const publicUploads = deps.uploadsRoot || uploadsRoot;
  const geminiApi = deps.geminiApi || null;
  const reviews = deps.reviews || null;
  const reviewRepository = deps.reviewRepository || null;
  const now = deps.now || (() => new Date());

  function rootDir() {
    return fileLib.assertPrivateRoot(root, publicUploads);
  }

  async function requireTable() {
    if (!(await repository.tableExists())) {
      throw httpError(
        503,
        "source_documents_not_ready",
        "Recruitment source documents are not available on this database yet. Apply db/migrations/2026-12-16-recruitment-source-documents.sql locally. Nothing was stored."
      );
    }
  }

  async function storeUpload(input = {}) {
    await requireTable();
    const buffer = input.buffer;
    const inspected = fileLib.inspectUpload(buffer, input.declaredMime || input.mimeType);
    const checksum = crypto.createHash("sha256").update(buffer).digest("hex");
    const recruitmentId = positiveOrNull(input.recruitmentId);
    const stage = cleanStage(input.stage);
    const filename = fileLib.originalFilename(input.originalFilename);
    const base = rootDir();
    const conn = await database.getConnection();
    let id = null;
    try {
      await conn.beginTransaction();
      const lockName = `srcdoc_${checksum.slice(0, 16)}_${recruitmentId || 0}_${stage || "none"}`.slice(0, 64);
      const [lockRows] = await conn.query("SELECT GET_LOCK(?, 8) AS locked", [lockName]);
      if (!lockRows || !lockRows[0] || Number(lockRows[0].locked) !== 1) {
        throw httpError(409, "source_document_busy", "Another upload of this file is in progress. Nothing was stored.");
      }
      try {
        const duplicate = await repository.findActiveDuplicate(conn, { checksum, recruitmentId, stage });
        if (duplicate) {
          await conn.commit();
          return { document: toPublic(duplicate), duplicate: true };
        }
        const pendingKey = `pending/${crypto.randomBytes(8).toString("hex")}`;
        id = await repository.insertDocument(conn, {
          recruitmentId,
          updateId: positiveOrNull(input.updateId),
          reviewId: positiveOrNull(input.reviewId),
          recruitmentEventId: positiveOrNull(input.recruitmentEventId),
          stage,
          originalFilename: filename,
          storageKey: pendingKey,
          mimeType: inspected.mimeType,
          fileSize: inspected.size,
          checksum,
          sourceUrl: cleanUrl(input.sourceUrl),
          uploadedBy: input.uploadedBy ? String(input.uploadedBy).slice(0, 128) : null
        });
        await conn.commit();
      } finally {
        await conn.query("SELECT RELEASE_LOCK(?)", [lockName]).catch(() => {});
      }
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }

    const relative = fileLib.storedRelativeKey(id, checksum, inspected.ext);
    const full = fileLib.resolveInsideRoot(base, relative);
    try {
      await fsp.mkdir(path.dirname(full), { recursive: true });
      await fsp.writeFile(full, buffer, { flag: "wx" });
      await repository.setStorageKey(id, relative);
    } catch (err) {
      await fsp.unlink(full).catch(() => {});
      await repository.removeFailedInsert(id).catch(() => {});
      if (err && err.code === "EEXIST") {
        throw httpError(409, "source_document_exists", "A source document file with this id already exists. Nothing was overwritten.");
      }
      throw httpError(500, "source_document_store_failed", "The file could not be stored. Nothing was left published.");
    }
    const saved = await repository.getById(id);
    return { document: toPublic(saved), duplicate: false };
  }

  async function listForRecruitment(recruitmentId) {
    const id = positiveOrNull(recruitmentId);
    if (!id) throw httpError(400, "invalid_recruitment_id", "Invalid recruitment id.");
    if (!(await repository.tableExists())) return [];
    const rows = await repository.listActive({ recruitmentId: id });
    return rows.map(toPublic);
  }

  async function listForReview(reviewId) {
    const id = positiveOrNull(reviewId);
    if (!id) throw httpError(400, "invalid_review_id", "Invalid review id.");
    if (!(await repository.tableExists())) return [];
    const rows = await repository.listActive({ reviewId: id });
    return rows.map(toPublic);
  }

  async function readFile(id, { inline = false } = {}) {
    await requireTable();
    const row = await repository.getById(positiveOrNull(id));
    if (!row || row.deleted_at || row.processing_status === "deleted") {
      throw httpError(404, "source_document_not_found", "That source document was not found.");
    }
    if (String(row.storage_key || "").startsWith("pending/")) {
      throw httpError(404, "source_document_not_ready", "That source document is not stored yet.");
    }
    const full = fileLib.resolveInsideRoot(rootDir(), row.storage_key);
    try {
      await fsp.access(full, fs.constants.R_OK);
    } catch {
      throw httpError(404, "source_document_missing", "The source file is not on disk.");
    }
    return {
      full,
      mimeType: row.mime_type,
      filename: fileLib.originalFilename(row.original_filename),
      inline: inline === true,
      document: toPublic(row)
    };
  }

  function processingIsActive(row, at) {
    if (!row || row.processing_status !== "processing") return false;
    const started = row.processing_started_at ? new Date(row.processing_started_at).getTime() : 0;
    if (!Number.isFinite(started) || started <= 0) return true;
    return at.getTime() - started < PROCESSING_LOCK_MS;
  }

  async function deleteDocument(id, { confirm, actor } = {}) {
    if (confirm !== true) {
      throw httpError(400, "source_document_confirm_required", "Confirm deletion before this source document is removed. Nothing was deleted.");
    }
    await requireTable();
    const docId = positiveOrNull(id);
    if (!docId) throw httpError(400, "invalid_source_document_id", "Invalid source document id.");
    const conn = await database.getConnection();
    let storageKey = null;
    try {
      await conn.beginTransaction();
      const row = await repository.getByIdForUpdate(conn, docId);
      if (!row || row.deleted_at) {
        throw httpError(404, "source_document_not_found", "That source document was not found. Nothing was deleted.");
      }
      if (processingIsActive(row, now())) {
        throw httpError(
          409,
          "source_document_processing",
          `Source document #${docId} is being processed. Deletion is blocked until that finishes. Nothing was deleted.`
        );
      }
      storageKey = row.storage_key;
      const ok = await repository.markDeleted(conn, docId, actor ? String(actor).slice(0, 128) : null);
      if (!ok) throw httpError(409, "source_document_delete_failed", "The source document could not be updated. Nothing was deleted.");
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
    let fileRemoved = false;
    if (storageKey && !String(storageKey).startsWith("pending/")) {
      try {
        const full = fileLib.resolveInsideRoot(rootDir(), storageKey);
        await fsp.unlink(full);
        fileRemoved = true;
      } catch (err) {
        if (!err || err.code !== "ENOENT") fileRemoved = false;
        else fileRemoved = true;
      }
    }
    return { id: docId, deleted: true, fileRemoved };
  }

  async function associateWithStage({ id, recruitmentId, stage, recruitmentEventId } = {}) {
    await requireTable();
    const docId = positiveOrNull(id);
    const rid = positiveOrNull(recruitmentId);
    const nextStage = cleanStage(stage);
    const eventId = positiveOrNull(recruitmentEventId);
    if (!docId || !rid || !nextStage) {
      throw httpError(400, "source_document_stage_invalid", "Choose a source document and a stage. Nothing was changed.");
    }
    const conn = await database.getConnection();
    try {
      await conn.beginTransaction();
      const row = await repository.getByIdForUpdate(conn, docId);
      if (!row || row.deleted_at) {
        throw httpError(404, "source_document_not_found", "That source document was not found. Nothing was changed.");
      }
      if (Number(row.recruitment_id) !== rid) {
        throw httpError(
          409,
          "source_document_recruitment_mismatch",
          "That source document is not attached to this recruitment. Nothing was changed."
        );
      }
      const updated = await repository.associateStage(conn, {
        id: docId,
        recruitmentId: rid,
        stage: nextStage,
        recruitmentEventId: eventId
      });
      await conn.commit();
      const saved = await repository.getById(docId);
      return {
        id: docId,
        updated: Boolean(updated),
        stage: saved.stage || null,
        recruitmentEventId: saved.recruitment_event_id == null ? null : Number(saved.recruitment_event_id),
        fileChanged: false
      };
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
  }

  async function bindReviewDocuments({ reviewId, recruitmentId, recruitmentEventId, stage } = {}) {
    const review = positiveOrNull(reviewId);
    const recruitment = positiveOrNull(recruitmentId);
    if (!review || !recruitment) return { updated: 0 };
    if (!(await repository.tableExists())) return { updated: 0, skipped: true };
    const conn = await database.getConnection();
    try {
      await conn.beginTransaction();
      const updated = await repository.bindReview(conn, {
        reviewId: review,
        recruitmentId: recruitment,
        recruitmentEventId: positiveOrNull(recruitmentEventId),
        stage: cleanStage(stage)
      });
      await conn.commit();
      return { updated };
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
  }

  function decisionOf(review) {
    const processor =
      review && review.processor_output && typeof review.processor_output === "object" && !Array.isArray(review.processor_output)
        ? review.processor_output
        : {};
    return processor.geminiApiDecision === "yes" || processor.geminiApiDecision === "no" ? processor.geminiApiDecision : "";
  }

  async function loadReviewDecision(reviewId) {
    const reader =
      (reviews && reviews.getReviewItemById) ||
      require("./recruitmentReview.service").getReviewItemById;
    return reader(reviewId);
  }

  async function loadReviewByUpdate(updateId) {
    const reader =
      (reviews && reviews.getReviewItemByUpdateId) ||
      require("./recruitmentReview.service").getReviewItemByUpdateId;
    return reader(updateId);
  }

  async function readGeminiStatus() {
    if (typeof deps.geminiStatus === "function") return deps.geminiStatus();
    const api = geminiApi || require("./gemini/geminiApi.service");
    if (typeof api.publicConfig !== "function") return { apiEnabled: false, keyConfigured: false };
    const status = api.publicConfig();
    return { apiEnabled: status.apiEnabled === true, keyConfigured: status.keyConfigured === true };
  }

  async function readOpenAiAvailable() {
    if (typeof deps.openAiStatus === "function") return deps.openAiStatus() === true;
    try {
      const status = require("./openai/openAiDraftProcessing.service").publicStatus();
      return status.effectiveProcessing === true;
    } catch {
      return false;
    }
  }

  /**
   * The selected source document's own review decides. A review id on the document
   * wins over any other review that shares its update. No stored YES is invented.
   */
  async function resolveOriginatingReview(row) {
    const reviewId = positiveOrNull(row.review_id);
    if (reviewId) {
      const review = await loadReviewDecision(reviewId);
      return { review: review || null, reviewId, recordMissing: !review };
    }
    const updateId = positiveOrNull(row.update_id);
    if (updateId) {
      const review = await loadReviewByUpdate(updateId);
      if (review) return { review, reviewId: positiveOrNull(review.id), recordMissing: false };
      return { review: null, reviewId: null, recordMissing: false };
    }
    return { review: null, reviewId: null, recordMissing: false };
  }

  function permissionFromReview(origin, row, recruitmentId) {
    const requested = positiveOrNull(recruitmentId);
    const owner = positiveOrNull(row.recruitment_id);
    if (!requested || !owner || owner !== requested) {
      return {
        permissionCase: "document_mismatch",
        decision: null,
        reviewId: null,
        allowed: false,
        requiresExplicitAuthorization: false,
        message: "That source document is not attached to this recruitment. Nothing was sent."
      };
    }
    if (origin.recordMissing) {
      return {
        permissionCase: "review_unset",
        decision: null,
        reviewId: origin.reviewId,
        allowed: false,
        requiresExplicitAuthorization: false,
        message: GEMINI_API_DENIED_MESSAGE
      };
    }
    if (origin.review) {
      const reviewRecruitment = positiveOrNull(origin.review.recruitment_id);
      if (reviewRecruitment && reviewRecruitment !== owner) {
        return {
          permissionCase: "document_mismatch",
          decision: null,
          reviewId: origin.reviewId,
          allowed: false,
          requiresExplicitAuthorization: false,
          message: "That source document is not attached to this recruitment. Nothing was sent."
        };
      }
      const decision = decisionOf(origin.review);
      if (decision === "yes") {
        return {
          permissionCase: "review_yes",
          decision: "yes",
          reviewId: origin.reviewId,
          allowed: true,
          requiresExplicitAuthorization: false,
          message: null
        };
      }
      return {
        permissionCase: decision === "no" ? "review_no" : "review_unset",
        decision: decision === "no" ? "no" : null,
        reviewId: origin.reviewId,
        allowed: false,
        requiresExplicitAuthorization: false,
        message: GEMINI_API_DENIED_MESSAGE
      };
    }
    return {
      permissionCase: "manual",
      decision: null,
      reviewId: null,
      allowed: true,
      requiresExplicitAuthorization: true,
      message: null
    };
  }

  async function stageProcessingPermission({ recruitmentId, sourceDocumentId } = {}) {
    const rid = positiveOrNull(recruitmentId);
    if (!rid) throw httpError(400, "recruitment_required", "Choose a recruitment. Nothing was changed.");
    if (sourceDocumentId != null && sourceDocumentId !== "" && !positiveOrNull(sourceDocumentId)) {
      throw httpError(400, "invalid_source_document_id", "Invalid source document id.");
    }
    const gemini = await readGeminiStatus();
    const openaiAvailable = await readOpenAiAvailable();
    const globallyEnabled = gemini.apiEnabled === true;
    const base = {
      recruitmentId: rid,
      sourceDocumentId: null,
      reviewId: null,
      updateId: null,
      permissionCase: "manual",
      decision: null,
      geminiApiGloballyEnabled: globallyEnabled,
      geminiApiConfigured: globallyEnabled && gemini.keyConfigured === true,
      geminiApiOffered: globallyEnabled,
      openaiAvailable,
      requiresExplicitAuthorization: true,
      requiresExistingSourceDocument: false,
      message: null,
      autoPublishLocked: isAutoPublishBlocked() === true
    };
    const docId = positiveOrNull(sourceDocumentId);
    if (!docId) return base;
    await requireTable();
    const row = await repository.getById(docId);
    if (!row || row.deleted_at) {
      return {
        ...base,
        sourceDocumentId: docId,
        permissionCase: row && row.deleted_at ? "deleted" : "document_mismatch",
        decision: null,
        geminiApiOffered: false,
        requiresExplicitAuthorization: false,
        message: row && row.deleted_at
          ? "That source document was deleted. Nothing was sent."
          : "That source document was not found. Nothing was sent."
      };
    }
    const origin = await resolveOriginatingReview(row);
    const permission = permissionFromReview(origin, row, rid);
    const reviewYesOffline = permission.permissionCase === "review_yes" && !globallyEnabled;
    return {
      ...base,
      sourceDocumentId: docId,
      reviewId: permission.reviewId,
      updateId: positiveOrNull(row.update_id),
      permissionCase: permission.permissionCase,
      decision: permission.decision,
      geminiApiOffered: permission.allowed === true && globallyEnabled,
      requiresExplicitAuthorization: permission.requiresExplicitAuthorization === true,
      requiresExistingSourceDocument: permission.permissionCase === "review_yes",
      message: reviewYesOffline
        ? "Gemini API is off. Gemini App/Web and Manual Generator Entry stay available."
        : permission.message
    };
  }

  function rejectGeminiPermission(permission) {
    if (permission.permissionCase === "document_mismatch") {
      throw httpError(409, "source_document_recruitment_mismatch", permission.message);
    }
    if (permission.permissionCase === "review_no") {
      throw httpError(409, "gemini_api_declined", GEMINI_API_DENIED_MESSAGE);
    }
    if (permission.permissionCase === "review_unset") {
      throw httpError(
        409,
        "gemini_api_decision_required",
        "Choose Gemini API Draft YES or NO before this file is sent. Nothing was sent."
      );
    }
    if (permission.allowed !== true) {
      throw httpError(409, "gemini_api_decision_required", GEMINI_API_DENIED_MESSAGE);
    }
  }

  async function processWithGemini(id, { confirm, authorize, recruitmentId, actor } = {}) {
    if (confirm !== true) {
      throw httpError(409, "gemini_api_not_confirmed", "Confirm the Gemini API send before this file is processed. Nothing was sent.");
    }
    const api = geminiApi || require("./gemini/geminiApi.service");
    await requireTable();
    const docId = positiveOrNull(id);
    const row = await repository.getById(docId);
    if (!row || row.deleted_at) throw httpError(404, "source_document_not_found", "That source document was not found. Nothing was sent.");
    const origin = await resolveOriginatingReview(row);
    const permission = permissionFromReview(origin, row, recruitmentId);
    rejectGeminiPermission(permission);
    if (permission.requiresExplicitAuthorization && authorize !== true) {
      throw httpError(
        409,
        "gemini_api_not_authorized",
        "Authorize Gemini API processing for this manual stage update. Nothing was sent."
      );
    }
    const gemini = await readGeminiStatus();
    if (gemini.apiEnabled !== true) {
      throw httpError(409, "gemini_api_disabled", "Gemini API is OFF. No request was sent.");
    }
    if (gemini.keyConfigured !== true) {
      throw httpError(409, "gemini_api_key_missing", "Gemini API has no key. No request was sent.");
    }
    if (processingIsActive(row, now())) {
      throw httpError(409, "source_document_processing", "This source document is already being processed. Nothing else was sent.");
    }
    const opened = await readFile(docId);
    const buffer = await fsp.readFile(opened.full);
    const kind = opened.mimeType === "application/pdf" ? "pdf" : "image";
    const conn = await database.getConnection();
    try {
      await conn.beginTransaction();
      const locked = await repository.getByIdForUpdate(conn, docId);
      if (!locked || locked.deleted_at) throw httpError(404, "source_document_not_found", "That source document was not found. Nothing was sent.");
      const lockedPermission = permissionFromReview(await resolveOriginatingReview(locked), locked, recruitmentId);
      rejectGeminiPermission(lockedPermission);
      if (lockedPermission.requiresExplicitAuthorization && authorize !== true) {
        throw httpError(
          409,
          "gemini_api_not_authorized",
          "Authorize Gemini API processing for this manual stage update. Nothing was sent."
        );
      }
      if (processingIsActive(locked, now())) {
        throw httpError(409, "source_document_processing", "This source document is already being processed. Nothing else was sent.");
      }
      await repository.setProcessing(conn, docId, "processing", now());
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
    try {
      const extracted = await api.extractDocument(null, {
        kind,
        mimeType: opened.mimeType,
        buffer,
        fileName: opened.filename
      });
      const done = await database.getConnection();
      try {
        await done.beginTransaction();
        await repository.setProcessing(done, docId, "processed", null);
        await done.commit();
      } finally {
        done.release();
      }
      return { documentId: docId, text: extracted && extracted.text ? extracted.text : "", actor: actor || null };
    } catch (err) {
      const fail = await database.getConnection();
      try {
        await fail.beginTransaction();
        await repository.setProcessing(fail, docId, "failed", null);
        await fail.commit();
      } catch {
        /* the original API error is the one the admin needs */
      } finally {
        fail.release();
      }
      throw err;
    }
  }

  function decisionHistory(processor) {
    let stored = processor && processor.geminiApiDecisionHistory;
    if (typeof stored === "string") {
      try {
        stored = JSON.parse(stored);
      } catch {
        stored = [];
      }
    }
    if (!Array.isArray(stored)) return [];
    return stored
      .filter((row) => row && typeof row === "object" && !Array.isArray(row))
      .map((row) => ({ ...row }));
  }

  async function rememberDecisionAudit(entry) {
    if (typeof deps.recordDecisionAudit === "function") {
      await deps.recordDecisionAudit(entry);
      return;
    }
    try {
      const auditRepo = require("../repositories/enterprise/auditEnterprise.repository");
      await auditRepo.recordEvent(entry);
    } catch (err) {
      const logger = require("../utils/logger");
      logger.warn("gemini-api-decision: audit row was not written", {
        message: err && err.message ? err.message : String(err)
      });
    }
  }

  async function setReviewGeminiDecision({ reviewId, decision, actor, confirmChange } = {}) {
    const choice = decision === "yes" || decision === "no" ? decision : "";
    if (!choice) {
      throw httpError(400, "gemini_api_decision_invalid", "Choose Gemini API Draft YES or NO. Nothing was changed.");
    }
    const reviewRepo = reviewRepository || require("../repositories/recruitmentReview.repository");
    const id = positiveOrNull(reviewId);
    if (!id) throw httpError(400, "invalid_review_id", "Invalid review id.");
    const existing = await reviewRepo.findById(id);
    if (!existing) throw httpError(404, "review_not_found", "Review item not found. Nothing was changed.");
    if (!positiveOrNull(existing.recruitment_id)) {
      throw httpError(
        409,
        "recruitment_required",
        "Link this update to a recruitment before choosing Gemini API Draft. Nothing was changed."
      );
    }
    const processor = existing.processor_output && typeof existing.processor_output === "object" ? { ...existing.processor_output } : {};
    const previous = decisionOf(existing);
    if (previous && confirmChange !== true) {
      throw httpError(
        409,
        "gemini_api_decision_locked",
        "This Gemini API decision is locked. Unlock it and save a new choice. The saved decision was not changed."
      );
    }
    const history = decisionHistory(processor);
    if (previous === choice) {
      return {
        reviewId: id,
        recruitmentId: Number(existing.recruitment_id),
        decision: choice,
        locked: true,
        unchanged: true,
        previous: previous || null,
        history,
        draftCreated: false
      };
    }
    const at = now().toISOString();
    const by = actor ? String(actor).slice(0, 128) : null;
    const nextHistory = history.slice();
    const tail = nextHistory.length ? nextHistory[nextHistory.length - 1].decision : null;
    if (previous && tail !== previous) {
      nextHistory.push({
        previous: tail === "yes" || tail === "no" ? tail : null,
        decision: previous,
        at: processor.geminiApiDecisionAt || null,
        by: processor.geminiApiDecisionBy || null
      });
    }
    nextHistory.push({ previous: previous || null, decision: choice, at, by });
    const historyToStore = nextHistory.slice(-50);
    processor.geminiApiDecision = choice;
    processor.geminiApiDecisionLocked = true;
    processor.geminiApiDecisionAt = at;
    processor.geminiApiDecisionBy = by;
    processor.geminiApiDecisionHistory = historyToStore;
    const updated = await reviewRepo.updateProcessorOutput(id, processor);
    if (!updated) throw httpError(409, "gemini_api_decision_failed", "The Gemini API choice could not be saved. Nothing was changed.");
    try {
      await rememberDecisionAudit({
        category: "review",
        eventType: "gemini_api_decision",
        entityType: "recruitment_review",
        entityId: id,
        action: "gemini_api_decision.save",
        actor: by || "unknown",
        status: "success",
        detail: { previous: previous || null, decision: choice, at }
      });
    } catch {
      /* the review row already holds the decision and its history */
    }
    return {
      reviewId: id,
      recruitmentId: Number(existing.recruitment_id),
      decision: choice,
      locked: true,
      unchanged: false,
      previous: previous || null,
      history: historyToStore,
      draftCreated: false
    };
  }

  async function setStatus(id, status) {
    await requireTable();
    const docId = positiveOrNull(id);
    if (!docId) return;
    const conn = await database.getConnection();
    try {
      await conn.beginTransaction();
      await repository.setProcessing(conn, docId, status, status === "processing" ? now() : null);
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
  }

  return {
    storeUpload,
    listForRecruitment,
    listForReview,
    readFile,
    deleteDocument,
    bindReviewDocuments,
    associateWithStage,
    stageProcessingPermission,
    processWithGemini,
    setReviewGeminiDecision,
    markProcessing: (id) => setStatus(id, "processing"),
    markProcessed: (id) => setStatus(id, "processed"),
    markFailed: (id) => setStatus(id, "failed"),
    toPublic
  };
}

let singleton = null;
function service() {
  if (!singleton) singleton = createSourceDocumentService();
  return singleton;
}

module.exports = {
  createSourceDocumentService,
  GEMINI_API_DENIED_MESSAGE,
  PROCESSING_LOCK_MS,
  storeUpload: (...args) => service().storeUpload(...args),
  listForRecruitment: (...args) => service().listForRecruitment(...args),
  listForReview: (...args) => service().listForReview(...args),
  readFile: (...args) => service().readFile(...args),
  deleteDocument: (...args) => service().deleteDocument(...args),
  bindReviewDocuments: (...args) => service().bindReviewDocuments(...args),
  associateWithStage: (...args) => service().associateWithStage(...args),
  stageProcessingPermission: (...args) => service().stageProcessingPermission(...args),
  processWithGemini: (...args) => service().processWithGemini(...args),
  setReviewGeminiDecision: (...args) => service().setReviewGeminiDecision(...args),
  markProcessing: (...args) => service().markProcessing(...args),
  markProcessed: (...args) => service().markProcessed(...args),
  markFailed: (...args) => service().markFailed(...args)
};
