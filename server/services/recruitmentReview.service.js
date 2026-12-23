"use strict";

/**
 * Phase 27 — Recruitment review persistence service.
 * Phase 28 — Admin review queue list/detail/actions (no runtime wiring).
 * Validation + thin repository wrapper. No runtime wiring.
 */

const recruitmentReviewRepository = require("../repositories/recruitmentReview.repository");
const {
  REVIEW_STATUS,
  REVIEW_DECISIONS,
  REVIEW_STATUS_VALUES,
  resolveStatusForDecision,
  validateReviewItem,
  createReviewItem
} = require("../lib/recruitment/reviewQueue");

function assertTable() {
  return recruitmentReviewRepository.tableExists().then((ok) => {
    if (!ok) {
      const err = new Error(
        "recruitment_review_queue table is missing. Run Phase 7 + Phase 27 migrations."
      );
      err.statusCode = 503;
      throw err;
    }
  });
}

function collapseWhitespace(value) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

function buildReviewItemFromSaveInput(input = {}) {
  const reviewItem = input.reviewItem && typeof input.reviewItem === "object"
    ? input.reviewItem
    : input;

  return createReviewItem({
    recruitmentId: reviewItem.recruitmentId ?? reviewItem.recruitment_id ?? null,
    eventType: reviewItem.eventType ?? reviewItem.event_type,
    matchResult: reviewItem.matchResult ?? reviewItem.match_result ?? null,
    confidence: reviewItem.confidence ?? null,
    sourceUrl: reviewItem.sourceUrl ?? reviewItem.source_url ?? null,
    title: reviewItem.title,
    createdAt: reviewItem.createdAt ?? reviewItem.created_at,
    notes: reviewItem.notes ?? null
  });
}

/**
 * Persist a review item produced by the testing dashboard.
 * @param {Object} input
 */
async function saveReviewItem(input = {}) {
  await assertTable();

  const reviewItem = buildReviewItemFromSaveInput(input);
  const validation = validateReviewItem(reviewItem);
  if (!validation.valid) {
    const err = new Error(validation.errors.join("; ") || "Validation failed");
    err.statusCode = 400;
    err.errors = validation.errors;
    throw err;
  }

  const row = {
    recruitment_id: reviewItem.recruitmentId,
    // Prefer camelCase; snake_case retained for API backward compatibility.
    update_id: input.updateId ?? input.update_id ?? null,
    recruitment_event_id: input.recruitmentEventId ?? input.recruitment_event_id ?? null,
    event_type: reviewItem.eventType,
    // Needs Matching may persist an extended lifecycle match payload (candidates,
    // matchLevel, recommendedAction) that is broader than Phase-22 ReviewMatchResult.
    match_result:
      input.matchResult ??
      input.match_result ??
      reviewItem.matchResult ??
      reviewItem.match_result ??
      null,
    confidence: reviewItem.confidence,
    source_url: reviewItem.sourceUrl,
    title: reviewItem.title,
    raw_notice: input.rawNotice ?? input.raw_notice ?? null,
    normalized_notice: input.normalizedNotice ?? input.normalized_notice ?? null,
    processor_output: input.processorOutput ?? input.processor_output ?? null,
    status: input.status || input.reviewStatus || reviewItem.status || REVIEW_STATUS.PENDING,
    decision: reviewItem.decision || REVIEW_DECISIONS.NONE,
    notes: reviewItem.notes,
    payload: {
      reviewItem,
      finalStatus: input.finalStatus ?? input.final_status ?? null,
      warnings: input.warnings ?? null,
      needsMatching: input.needsMatching || null,
      lifecycle: input.lifecycle || null
    }
  };

  const initialRecruitmentId = strictPositiveId(row.recruitment_id);
  if (!input.audit || !initialRecruitmentId) return recruitmentReviewRepository.create(row);

  // Created already bound: the row and its audit entry commit together.
  const associationAudit = require("./associationAudit.service");
  const next = {
    recruitmentId: initialRecruitmentId,
    recruitmentEventId: strictPositiveId(row.recruitment_event_id)
  };
  return associationAudit.runAuditedAssociationChange(
    { entityType: "recruitment_review", entityId: null, action: "review_item.recruitment.create_bound", context: input.audit, requested: next },
    async (conn) => {
      const created = await recruitmentReviewRepository.create(row, conn);
      await associationAudit.recordAssociationChange(conn, {
        entityType: "recruitment_review",
        entityId: created && created.id,
        action: "review_item.recruitment.create_bound",
        previous: { recruitmentId: null, recruitmentEventId: null },
        next,
        reason: associationAudit.normalizeReason(input.audit.reason),
        context: input.audit
      });
      return created;
    }
  );
}

async function withOperatorStatus(rowOrRows) {
  try {
    return await require("./updates/updateDisposition.service").annotateIgnoredReviews(rowOrRows);
  } catch {
    return rowOrRows;
  }
}

async function getReviewItemByUpdateId(updateId) {
  await assertTable();
  const id = parseInt(String(updateId), 10);
  if (!Number.isInteger(id) || id <= 0) {
    return null;
  }
  if (typeof recruitmentReviewRepository.findByUpdateId !== "function") {
    return null;
  }
  return withOperatorStatus(await recruitmentReviewRepository.findByUpdateId(id));
}

async function getReviewItemById(id) {
  await assertTable();
  const reviewId = parseInt(String(id), 10);
  if (!Number.isInteger(reviewId) || reviewId <= 0) {
    const err = new Error("Invalid review id");
    err.statusCode = 400;
    throw err;
  }
  return withOperatorStatus(await recruitmentReviewRepository.findById(reviewId));
}

async function listPendingReviewItems(opts = {}) {
  await assertTable();
  return recruitmentReviewRepository.findPending(opts);
}

/**
 * Admin list with filters + pagination.
 * @param {{
 *   page?: number|string,
 *   limit?: number|string,
 *   status?: string,
 *   event_type?: string,
 *   recruitment_id?: number|string,
 *   update_id?: number|string,
 *   search?: string
 * }} opts
 */
async function listReviewItems(opts = {}) {
  await assertTable();

  const requested = opts.status ? collapseWhitespace(opts.status).toLowerCase() : "";
  let next = { ...opts };
  if (requested === "ignored") {
    delete next.status;
    next.operatorStatus = "ignored";
  } else if (requested === "link_existing") {
    delete next.status;
    next.decision = "link_existing";
  } else if (requested) {
    if (!REVIEW_STATUS_VALUES.includes(requested)) {
      const err = new Error("Invalid status filter");
      err.statusCode = 400;
      throw err;
    }
    next = { ...next, status: requested };
  }

  let columnReady = false;
  try {
    columnReady = await require("./updates/updateDisposition.service").operatorStatusColumnExists();
  } catch {
    columnReady = false;
  }
  if (requested === "ignored" && !columnReady) {
    const page = Math.max(1, parseInt(String(opts.page || 1), 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(String(opts.limit || 20), 10) || 20));
    return { data: [], pagination: { page, limit, total: 0 } };
  }
  if (requested !== "ignored" && columnReady) {
    next.excludeIgnored = true;
  }

  const result = await recruitmentReviewRepository.list(next);
  if (result && Array.isArray(result.data)) {
    result.data = await withOperatorStatus(result.data);
  }
  return result;
}

const UPDATE_REVIEW_LOCK_WAIT_SECONDS = 10;

/**
 * Serialize "find or create the review item of this update" across requests and app processes with
 * a MySQL named lock (update_id has no unique index, and locking the updates row would block the
 * review insert on its foreign key). The lock is held until the created row has committed.
 */
async function withUpdateReviewLock(updateId, work) {
  const db = require("../config/db");
  const conn = await db.getConnection();
  const name = `ssi:review_from_update:${updateId}`;
  let held = false;
  try {
    const [rows] = await conn.query("SELECT GET_LOCK(?, ?) AS got", [name, UPDATE_REVIEW_LOCK_WAIT_SECONDS]);
    held = Boolean(rows && rows[0] && Number(rows[0].got) === 1);
    if (!held) {
      throw reviewStateError(
        "review_create_busy",
        `A review item for update ID: ${updateId} is being created in another window. Reload to open it.`
      );
    }
    return await work();
  } finally {
    if (held) {
      try {
        await conn.query("SELECT RELEASE_LOCK(?) AS released", [name]);
      } catch {
        /* the lock ends with the session when the connection is released or closed */
      }
    }
    conn.release();
  }
}

/**
 * Open Review from a monitoring update: reuse existing review row or create a
 * pending / needs_matching row so Automation OFF still has a manual path.
 * Never publishes. Never creates a recruitment or draft by itself.
 * Creating is an explicit person's action (Review Center "Create review"); opening the page only reads.
 * @param {number|string} updateId
 * @returns {Promise<{ item: object, created: boolean }>}
 */
async function ensureReviewFromUpdate(updateId, audit = null) {
  await assertTable();
  const id = parseInt(String(updateId), 10);
  if (!Number.isInteger(id) || id <= 0) {
    const err = new Error("Invalid update id");
    err.statusCode = 400;
    throw err;
  }

  const existing = await getReviewItemByUpdateId(id);
  if (existing && existing.id) {
    return { item: existing, created: false };
  }

  return withUpdateReviewLock(id, async () => {
    const current = await getReviewItemByUpdateId(id);
    if (current && current.id) return { item: current, created: false };
    return createReviewFromUpdate(id, audit);
  });
}

async function createReviewFromUpdate(id, audit) {
  const db = require("../config/db");
  const { linkageColumnsExist } = require("./updates/updates.repository");
  const hasLinkage = await linkageColumnsExist();
  const [rows] = await db.query(
    hasLinkage
      ? `SELECT u.id, u.site_id, u.title, u.link, u.created_at,
                u.recruitment_id, u.recruitment_event_id,
                s.name AS site_name, s.url AS site_url,
                re.event_type AS recruitment_event_type
         FROM updates u
         JOIN monitored_sites s ON s.id = u.site_id
         LEFT JOIN recruitment_events re ON re.id = u.recruitment_event_id
         WHERE u.id = ?
         LIMIT 1`
      : `SELECT u.id, u.site_id, u.title, u.link, u.created_at,
                NULL AS recruitment_id, NULL AS recruitment_event_id,
                s.name AS site_name, s.url AS site_url,
                NULL AS recruitment_event_type
         FROM updates u
         JOIN monitored_sites s ON s.id = u.site_id
         WHERE u.id = ?
         LIMIT 1`,
    [id]
  );
  const update = Array.isArray(rows) ? rows[0] : null;
  if (!update) {
    const err = new Error("Detected update not found");
    err.statusCode = 404;
    throw err;
  }

  const recruitmentId =
    update.recruitment_id != null ? Number(update.recruitment_id) : null;
  const eventTypeRaw = collapseWhitespace(update.recruitment_event_type).toLowerCase();
  const allowedEventTypes = [
    "notification",
    "short_notification",
    "correction",
    "exam_date",
    "city_intimation",
    "admit_card",
    "answer_key",
    "objection",
    "result",
    "final_result",
    "dv",
    "medical",
    "joining",
    "unknown"
  ];
  const safeEventType = allowedEventTypes.includes(eventTypeRaw) ? eventTypeRaw : "unknown";

  const saved = await saveReviewItem({
    ...(audit ? { audit: { ...audit, reason: undefined } } : {}),
    updateId: id,
    recruitmentId: Number.isFinite(recruitmentId) && recruitmentId > 0 ? recruitmentId : null,
    recruitmentEventId:
      update.recruitment_event_id != null ? Number(update.recruitment_event_id) : null,
    reviewItem: {
      recruitmentId: Number.isFinite(recruitmentId) && recruitmentId > 0 ? recruitmentId : null,
      eventType: safeEventType,
      confidence: "none",
      sourceUrl: update.link || update.site_url || null,
      title: update.title || `Detected update #${id}`,
      createdAt: update.created_at
        ? new Date(update.created_at).toISOString()
        : new Date().toISOString(),
      notes: null
    },
    rawNotice: {
      updateId: id,
      siteId: update.site_id,
      siteName: update.site_name || null,
      title: update.title,
      link: update.link,
      detectedAt: update.created_at
    },
    processorOutput: {
      origin: "manual_open_review",
      publishPolicy: "human_publish_required",
      siteName: update.site_name || null
    },
    status:
      Number.isFinite(recruitmentId) && recruitmentId > 0
        ? REVIEW_STATUS.PENDING
        : REVIEW_STATUS.NEEDS_MATCHING,
    needsMatching:
      Number.isFinite(recruitmentId) && recruitmentId > 0
        ? null
        : {
            reason:
              "Opened from Monitoring for manual review — choose existing recruitment or create new."
          }
  });

  return { item: saved, created: true };
}

/**
 * Unfreeze restores the item to under_review so the administrator can continue.
 * Does not approve, reject, or publish. Does not change recruitment linkage.
 * @param {number|string} id
 * @param {{ notes?: string | null }} [input]
 */
async function unfreezeReviewItem(id, input = {}) {
  await assertTable();
  const reviewId = parseInt(String(id), 10);
  if (!Number.isInteger(reviewId) || reviewId <= 0) {
    const err = new Error("Invalid review id");
    err.statusCode = 400;
    throw err;
  }

  const existing = await recruitmentReviewRepository.findById(reviewId);
  if (!existing) {
    const err = new Error("Review item not found");
    err.statusCode = 404;
    throw err;
  }

  assertUnfreezable(existing);

  const notesFor = (row) =>
    input.notes !== undefined
      ? input.notes === null || input.notes === ""
        ? row.notes
        : collapseWhitespace(input.notes)
      : row.notes;

  return writeReviewDecisionLocked(
    reviewId,
    existing,
    async (locked) => assertUnfreezable(locked),
    (locked) => {
      const restoredStatus = collapseWhitespace(locked.frozen_from_status).toLowerCase();
      const restoredDecision = collapseWhitespace(locked.frozen_from_decision).toLowerCase();
      const hasSnapshot = Boolean(restoredStatus) && Object.values(REVIEW_STATUS).includes(restoredStatus) && restoredStatus !== REVIEW_STATUS.FROZEN;
      const patch = hasSnapshot
        ? {
            decision: Object.values(REVIEW_DECISIONS).includes(restoredDecision) ? restoredDecision : locked.decision || REVIEW_DECISIONS.NONE,
            status: restoredStatus,
            notes: notesFor(locked),
            clearFrozenFrom: true
          }
        : {
            decision: REVIEW_DECISIONS.DEFER,
            status: REVIEW_STATUS.UNDER_REVIEW,
            notes: notesFor(locked),
            clearFrozenFrom: true
          };
      return patch;
    }
  ).then((updated) => {
    if (!updated) return updated;
    const restoredStatus = collapseWhitespace(existing.frozen_from_status).toLowerCase();
    const hadSnapshot =
      Boolean(restoredStatus) &&
      Object.values(REVIEW_STATUS).includes(restoredStatus) &&
      restoredStatus !== REVIEW_STATUS.FROZEN;
    return { ...updated, unfreeze_fallback: !hadSnapshot };
  });
}

function assertUnfreezable(existing) {
  if (existing.status !== REVIEW_STATUS.FROZEN) {
    const err = new Error("Review item is not frozen");
    err.statusCode = 409;
    throw err;
  }
}

const LOCK_CONTENTION_CODES = new Set(["ER_LOCK_WAIT_TIMEOUT", "ER_LOCK_DEADLOCK"]);

function linkedDraftIdOf(row) {
  const processor = row && row.processor_output && typeof row.processor_output === "object" ? row.processor_output : {};
  const id = Number(processor.draftId);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/**
 * Write a review status change serialized with Manual Publish of the linked draft. Lock order is
 * the publish order: the generator_drafts row first, then this review row. Manual Publish keeps
 * the draft row locked from its review re-check until COMMIT, so a decision either commits before
 * that re-check (and stops the publish) or waits and then finds the draft published (and is
 * refused). `assertAllowed(locked, lockedDraft)` repeats the caller's refusals on the locked rows.
 */
async function writeReviewDecisionLocked(reviewId, existing, assertAllowed, buildPatch) {
  const db = require("../config/db");
  const generatorDraftService = require("./generatorDraft.service");
  const draftId = linkedDraftIdOf(existing);
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const lockedDraft = draftId ? await generatorDraftService.lockDraftForUpdate(conn, draftId) : null;
    const locked = await recruitmentReviewRepository.findByIdForUpdate(conn, reviewId);
    if (!locked) {
      const err = new Error("Review item not found");
      err.statusCode = 404;
      throw err;
    }
    if (linkedDraftIdOf(locked) !== draftId) {
      throw reviewStateError(
        "review_state_stale",
        "This review item was linked to a different draft in another window. Reload it before deciding."
      );
    }
    await assertAllowed(locked, lockedDraft);
    const updated = await recruitmentReviewRepository.updateDecision(reviewId, buildPatch(locked), conn);
    await conn.commit();
    return updated;
  } catch (err) {
    try {
      await conn.rollback();
    } catch {
      /* connection already unusable; the original error is what matters */
    }
    if (err && LOCK_CONTENTION_CODES.has(err.code)) {
      throw reviewStateError(
        "review_decision_busy",
        "The draft of this review item is being published or changed right now. Reload it and decide again."
      );
    }
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * @param {number|string} id
 * @param {{ decision: string, notes?: string | null }} input
 */
async function updateReviewDecision(id, input = {}) {
  await assertTable();
  const reviewId = parseInt(String(id), 10);
  if (!Number.isInteger(reviewId) || reviewId <= 0) {
    const err = new Error("Invalid review id");
    err.statusCode = 400;
    throw err;
  }

  const decision = collapseWhitespace(input.decision).toLowerCase();
  if (!Object.values(REVIEW_DECISIONS).includes(decision)) {
    const err = new Error("Invalid decision");
    err.statusCode = 400;
    throw err;
  }

  const existing = await recruitmentReviewRepository.findById(reviewId);
  if (!existing) {
    const err = new Error("Review item not found");
    err.statusCode = 404;
    throw err;
  }

  assertDecisionAllowed(existing, decision, input.expectedStatus);
  await assertNotPublished(existing);

  return writeReviewDecisionLocked(
    reviewId,
    existing,
    async (locked, lockedDraft) => {
      assertDecisionAllowed(locked, decision, input.expectedStatus);
      await assertNotPublished(locked, { lockedDraft });
    },
    (locked) => {
      const patch = {
        decision,
        status: resolveStatusForDecision(decision, locked.status),
        notes: input.notes !== undefined ? input.notes : locked.notes
      };
      if (input.duplicateOfUpdateId !== undefined) patch.duplicateOfUpdateId = input.duplicateOfUpdateId;
      return patch;
    }
  );
}

function assertDecisionAllowed(existing, decision, expectedStatus) {
  if (existing.status === REVIEW_STATUS.FROZEN) {
    const err = new Error("Review item is frozen");
    err.statusCode = 409;
    throw err;
  }
  assertExpectedStatus(existing, expectedStatus);
  // Closed outcomes can repeat the same decision but cannot be reopened as a different one.
  if (existing.status === REVIEW_STATUS.REJECTED && decision !== REVIEW_DECISIONS.REJECT) {
    throw reviewStateError(
      "review_rejected",
      "This review item was rejected and is closed. Create a new review from the update if it must be reconsidered."
    );
  }
  if (existing.status === REVIEW_STATUS.DUPLICATE && decision !== REVIEW_DECISIONS.DUPLICATE) {
    throw reviewStateError(
      "review_duplicate",
      "This review item is marked duplicate and is closed. The original update link stays."
    );
  }
  if (existing.status === REVIEW_STATUS.NEW_RECRUITMENT_REQUIRED && decision !== REVIEW_DECISIONS.NEW_REQUIRED) {
    throw reviewStateError(
      "review_new_recruitment_required",
      "This review item is New Recruitment Required and is closed. No recruitment was created from it."
    );
  }
  if (existing.decision === REVIEW_DECISIONS.NO_MATERIAL_CHANGE && decision !== REVIEW_DECISIONS.NO_MATERIAL_CHANGE) {
    throw reviewStateError(
      "review_no_material_change",
      "No material change was already confirmed for this review item. No recruitment or draft was created."
    );
  }
  if (existing.status === REVIEW_STATUS.NEEDS_MATCHING && decision === REVIEW_DECISIONS.APPROVE) {
    throw reviewStateError(
      "review_needs_matching",
      "Resolve the recruitment match (attach, create, standalone or reject) before approving this item."
    );
  }
}

function reviewStateError(code, message) {
  const err = new Error(message);
  err.statusCode = 409;
  err.code = code;
  return err;
}

/** Optional optimistic check: the screen acted on a status that is no longer current. */
function assertExpectedStatus(existing, expectedStatus) {
  if (expectedStatus == null || expectedStatus === "") return;
  if (String(expectedStatus) !== String(existing.status)) {
    const err = reviewStateError(
      "review_state_stale",
      `This review item changed to "${existing.status}" in another window. Reload it before deciding.`
    );
    err.currentStatus = existing.status;
    throw err;
  }
}

function reviewStoreUnavailable(cause) {
  const err = new Error(
    "recruitment_review_queue could not be verified. Publishing is refused until review state is readable."
  );
  err.statusCode = 503;
  err.code = "review_state_unavailable";
  if (cause) err.cause = cause;
  return err;
}

async function assertReviewStoreReadable() {
  let exists;
  try {
    exists = await recruitmentReviewRepository.tableExists();
  } catch (err) {
    throw reviewStoreUnavailable(err);
  }
  if (!exists) throw reviewStoreUnavailable();
}

/**
 * Review items linked to a Generator draft, for the Manual Publish guard.
 * Missing table or a query failure throws so publishing fails closed.
 */
async function listReviewItemsForDraft(draftId) {
  await assertReviewStoreReadable();
  return recruitmentReviewRepository.findByDraftId(draftId);
}

/**
 * Review items linked to drafts that published (or target) a standalone page.
 * Missing table or a query failure throws so publishing fails closed.
 */
async function listReviewItemsForPage({ pageId, slug } = {}) {
  await assertReviewStoreReadable();
  const generatorDraftRepository = require("../repositories/generatorDraft.repository");
  const draftIds = await generatorDraftRepository.findIdsByPublishedPage({ pageId, slug });
  if (!draftIds.length) return [];
  return recruitmentReviewRepository.findByDraftIds(draftIds);
}

/**
 * Rejected review items with their linked draft's payload, for the Manual Publish rejected-content
 * gate. Missing table or a query failure throws (the gate fails closed).
 */
async function listRejectedReviewEvidence() {
  await assertReviewStoreReadable();
  return recruitmentReviewRepository.findRejectedWithDraftPayload();
}

/**
 * Persist freeze for an existing review item.
 * @param {number|string} id
 */
async function freezeReviewItem(id) {
  await assertTable();
  const reviewId = parseInt(String(id), 10);
  if (!Number.isInteger(reviewId) || reviewId <= 0) {
    const err = new Error("Invalid review id");
    err.statusCode = 400;
    throw err;
  }

  const existing = await recruitmentReviewRepository.findById(reviewId);
  if (!existing) {
    const err = new Error("Review item not found");
    err.statusCode = 404;
    throw err;
  }

  assertFreezable(existing);
  await assertNotPublished(existing);

  return writeReviewDecisionLocked(
    reviewId,
    existing,
    async (locked, lockedDraft) => {
      assertFreezable(locked);
      await assertNotPublished(locked, { lockedDraft });
    },
    (locked) => ({
      decision: locked.decision || REVIEW_DECISIONS.NONE,
      status: REVIEW_STATUS.FROZEN,
      notes: locked.notes,
      frozenFromStatus: locked.status,
      frozenFromDecision: locked.decision || REVIEW_DECISIONS.NONE
    })
  );
}

function assertFreezable(existing) {
  if (existing.status === REVIEW_STATUS.FROZEN) {
    const err = new Error("Review item is already frozen");
    err.statusCode = 409;
    throw err;
  }
  // Freeze → unfreeze would reopen a rejected item as under_review.
  if (existing.status === REVIEW_STATUS.REJECTED) {
    throw reviewStateError("review_rejected", "This review item was rejected and is closed; it cannot be frozen or reopened.");
  }
}

/**
 * Update notes only (blocked when frozen).
 * @param {number|string} id
 * @param {{ notes?: string | null }} input
 */
async function updateReviewNotes(id, input = {}) {
  await assertTable();
  const reviewId = parseInt(String(id), 10);
  if (!Number.isInteger(reviewId) || reviewId <= 0) {
    const err = new Error("Invalid review id");
    err.statusCode = 400;
    throw err;
  }

  if (input.notes === undefined) {
    const err = new Error("notes is required");
    err.statusCode = 400;
    throw err;
  }

  const notes =
    input.notes === null || input.notes === ""
      ? null
      : collapseWhitespace(input.notes);

  const existing = await recruitmentReviewRepository.findById(reviewId);
  if (!existing) {
    const err = new Error("Review item not found");
    err.statusCode = 404;
    throw err;
  }

  if (existing.status === REVIEW_STATUS.FROZEN) {
    const err = new Error("Review item is frozen");
    err.statusCode = 409;
    throw err;
  }

  return recruitmentReviewRepository.updateDecision(reviewId, {
    decision: existing.decision || REVIEW_DECISIONS.NONE,
    status: existing.status,
    notes
  });
}

function strictPositiveId(value) {
  if (typeof value === "number") return Number.isInteger(value) && value > 0 ? value : null;
  if (typeof value === "string" && /^[1-9][0-9]{0,15}$/.test(value.trim())) return Number(value.trim());
  return null;
}

function reviewBindError(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

/**
 * Refusals that apply before any association of this review item is changed (frozen / published).
 * Exposed so multi-step workflows can check them before touching drafts or updates.
 */
async function assertReviewItemBindable(existing) {
  if (existing.status === REVIEW_STATUS.FROZEN)
    throw reviewBindError(409, "review_frozen", "Review item is frozen; unfreeze it before changing its recruitment.");
  await assertNotPublished(existing);
}

/**
 * Bind a review item to a recruitment (+ optional event). The UPDATE and its audit row commit in one
 * transaction; the actor comes only from `audit` (authenticated request or named system workflow) and
 * a missing actor fails closed. Moving an item already bound to another recruitment needs
 * `audit.reason` (10+ characters). The event must belong to the recruitment; when the recruitment
 * changes and no event is given, the old event link is cleared.
 */
async function bindReviewItemRecruitment(id, recruitmentId, recruitmentEventId = undefined, audit = null) {
  await assertTable();
  const reviewId = strictPositiveId(id);
  const rid = strictPositiveId(recruitmentId);
  if (!reviewId) throw reviewBindError(400, "invalid_review_id", "Invalid review id");
  if (!rid) throw reviewBindError(400, "invalid_recruitment_id", "Invalid recruitment id");
  let eventId = undefined;
  if (recruitmentEventId !== undefined) {
    if (recruitmentEventId === null || recruitmentEventId === "") {
      eventId = null;
    } else {
      eventId = strictPositiveId(recruitmentEventId);
      if (!eventId) throw reviewBindError(400, "invalid_recruitment_event_id", "Invalid recruitment event id");
    }
  }

  const associationAudit = require("./associationAudit.service");
  const context = audit && typeof audit === "object" ? audit : {};
  const requested = { recruitmentId: rid, recruitmentEventId: eventId === undefined ? null : eventId };
  const refuse = async (err) => {
    await associationAudit.recordRejectedAssociationChange({
      entityType: "recruitment_review",
      entityId: reviewId,
      action: "review_item.recruitment.bind",
      context,
      code: err.code,
      requested
    });
    throw err;
  };
  if (!context.actor)
    throw reviewBindError(500, "association_audit_actor_missing", "Review item binding has no authenticated actor");

  const recruitmentRepository = require("../repositories/recruitment.repository");
  if (!(await recruitmentRepository.getRecruitmentById(rid)))
    return refuse(reviewBindError(404, "recruitment_not_found", "Recruitment not found"));
  if (eventId) {
    const recruitmentEventRepository = require("../repositories/recruitmentEvent.repository");
    const event = await recruitmentEventRepository.getRecruitmentEventById(eventId);
    if (!event) return refuse(reviewBindError(404, "recruitment_event_not_found", "Recruitment event not found"));
    if (Number(event.recruitment_id) !== rid)
      return refuse(
        reviewBindError(409, "recruitment_event_binding_conflict", "recruitment_event_id does not belong to recruitment_id")
      );
  }

  return associationAudit.runAuditedAssociationChange(
    { entityType: "recruitment_review", entityId: reviewId, action: "review_item.recruitment.bind", context, requested },
    async (conn) => {
      const existing = await recruitmentReviewRepository.findByIdForUpdate(conn, reviewId);
      if (!existing) throw reviewBindError(404, "review_not_found", "Review item not found");
      await assertReviewItemBindable(existing);
      const previous = associationAudit.associationOf(existing);
      const nextEventId =
        eventId !== undefined ? eventId : previous.recruitmentId === rid ? previous.recruitmentEventId : null;
      const next = { recruitmentId: rid, recruitmentEventId: nextEventId };
      if (associationAudit.sameAssociation(previous, next)) return existing;
      const rebind = previous.recruitmentId != null && previous.recruitmentId !== rid;
      const reason = associationAudit.normalizeReason(context.reason, { required: rebind });
      const updated = await recruitmentReviewRepository.bindRecruitmentId(reviewId, rid, nextEventId, conn);
      if (!updated) throw reviewBindError(409, "review_bind_failed", "Review item could not be bound");
      await associationAudit.recordAssociationChange(conn, {
        entityType: "recruitment_review",
        entityId: reviewId,
        action: rebind
          ? "review_item.recruitment.rebind"
          : previous.recruitmentId === rid
            ? "review_item.recruitment.event_change"
            : "review_item.recruitment.bind",
        previous,
        next,
        reason,
        context
      });
      return updated;
    }
  );
}

const DRAFT_LINKABLE_STATUSES = Object.freeze([
  REVIEW_STATUS.PENDING,
  REVIEW_STATUS.NEEDS_MATCHING,
  REVIEW_STATUS.UNDER_REVIEW
]);

function linkConflict(message, code) {
  const err = new Error(message);
  err.statusCode = 409;
  err.code = code;
  return err;
}

/**
 * Automation retry for the same update: link the newly saved draft to the existing review item and
 * replace its draft-related processor metadata. Refuses (409) when the review belongs to another
 * update, already references another draft, is decided/frozen/published, or when the draft is not an
 * unpublished draft of the same update (and, when both are set, the same recruitment).
 * A needs_matching hold that existed only because the draft was missing becomes pending.
 * Never publishes and never changes the review decision.
 * @param {number|string} id
 * @param {{ updateId: number|string, draftId: number|string, processorPatch?: object,
 *   historyEntry?: object, releaseDraftMissingHold?: boolean }} input
 */
async function linkReviewItemDraft(id, input = {}) {
  await assertTable();
  const reviewId = parseInt(String(id), 10);
  const updateId = parseInt(String(input.updateId), 10);
  const draftId = parseInt(String(input.draftId), 10);
  if (![reviewId, updateId, draftId].every((n) => Number.isInteger(n) && n > 0)) {
    const err = new Error("Invalid review, update or draft id");
    err.statusCode = 400;
    throw err;
  }

  const existing = await recruitmentReviewRepository.findById(reviewId);
  if (!existing) {
    const err = new Error("Review item not found");
    err.statusCode = 404;
    throw err;
  }
  if (Number(existing.update_id) !== updateId) {
    throw linkConflict("Review item belongs to a different update", "review_update_mismatch");
  }
  if (!DRAFT_LINKABLE_STATUSES.includes(existing.status)) {
    throw linkConflict(`Review item is ${existing.status || "unknown"}; draft not linked`, "review_not_linkable");
  }
  await assertNotPublished(existing);

  const processor =
    existing.processor_output && typeof existing.processor_output === "object" ? existing.processor_output : {};
  const linkedDraftId = Number(processor.draftId);
  if (Number.isInteger(linkedDraftId) && linkedDraftId > 0 && linkedDraftId !== draftId) {
    throw linkConflict("Review item already references a different draft", "review_linked_to_other_draft");
  }

  const generatorDraftService = require("./generatorDraft.service");
  const draft = await generatorDraftService.getDraftById(draftId);
  const draftPayload = draft && draft.payload && typeof draft.payload === "object" ? draft.payload : {};
  const draftUpdateId = Number(draftPayload.updateId ?? draftPayload.update_id);
  if (!draft || String(draft.status) !== "draft") {
    throw linkConflict("Only an unpublished draft can be linked", "draft_not_linkable");
  }
  if (draftUpdateId !== updateId) {
    throw linkConflict("Draft belongs to a different update", "draft_update_mismatch");
  }
  if (
    existing.recruitment_id != null &&
    draft.recruitment_id != null &&
    Number(existing.recruitment_id) !== Number(draft.recruitment_id)
  ) {
    throw linkConflict("Draft and review item belong to different recruitments", "draft_recruitment_mismatch");
  }

  const patch = input.processorPatch && typeof input.processorPatch === "object" ? input.processorPatch : {};
  const buildUpdate = (row) => {
    const rowProcessor = row.processor_output && typeof row.processor_output === "object" ? row.processor_output : {};
    const history = Array.isArray(rowProcessor.draftHistory) ? rowProcessor.draftHistory : [];
    const payload = row.payload && typeof row.payload === "object" ? row.payload : {};
    const heldOnlyForMissingDraft =
      row.status === REVIEW_STATUS.NEEDS_MATCHING && rowProcessor.draftMissing === true && !payload.needsMatching;
    return {
      nextProcessor: {
        ...rowProcessor,
        ...patch,
        draftId,
        draftHistory: input.historyEntry ? [...history, input.historyEntry] : history
      },
      status: input.releaseDraftMissingHold === true && heldOnlyForMissingDraft ? REVIEW_STATUS.PENDING : undefined,
      lifecycle:
        payload.lifecycle && typeof payload.lifecycle === "object" ? { ...payload.lifecycle, ...patch, draftId } : undefined
    };
  };

  // Refreshing metadata of the draft that is already linked is not an association change.
  if (linkedDraftId === draftId) {
    const { nextProcessor, status, lifecycle } = buildUpdate(existing);
    return recruitmentReviewRepository.updateProcessorOutput(reviewId, nextProcessor, { status, lifecycle });
  }

  // New review → draft link: re-checked on the locked row and audited in the same transaction.
  const context = input.audit && typeof input.audit === "object" ? input.audit : null;
  if (!context || !context.actor) {
    const err = new Error("Review item → draft link has no authenticated actor or named system workflow");
    err.statusCode = 500;
    err.code = "association_audit_actor_missing";
    throw err;
  }
  const associationAudit = require("./associationAudit.service");
  return associationAudit.runAuditedAssociationChange(
    { entityType: "recruitment_review", entityId: reviewId, action: "review_item.draft.link", context, requested: { draftId } },
    async (conn) => {
      // Draft row first (the Manual Publish lock order): a draft published meanwhile is not linked.
      const lockedDraft = await generatorDraftService.lockDraftForUpdate(conn, draftId);
      if (!lockedDraft || String(lockedDraft.status) !== "draft") {
        throw linkConflict("Only an unpublished draft can be linked", "draft_not_linkable");
      }
      const locked = await recruitmentReviewRepository.findByIdForUpdate(conn, reviewId);
      if (!locked) throw reviewBindError(404, "review_not_found", "Review item not found");
      const lockedProcessor =
        locked.processor_output && typeof locked.processor_output === "object" ? locked.processor_output : {};
      const lockedDraftId = Number(lockedProcessor.draftId);
      if (Number.isInteger(lockedDraftId) && lockedDraftId > 0 && lockedDraftId !== draftId)
        throw linkConflict("Review item already references a different draft", "review_linked_to_other_draft");
      if (!DRAFT_LINKABLE_STATUSES.includes(locked.status))
        throw linkConflict(`Review item is ${locked.status || "unknown"}; draft not linked`, "review_not_linkable");
      const { nextProcessor, status, lifecycle } = buildUpdate(locked);
      const updated = await recruitmentReviewRepository.updateProcessorOutput(reviewId, nextProcessor, { status, lifecycle, conn });
      if (!updated) throw reviewBindError(409, "review_link_failed", "Review item could not be linked to the draft");
      if (lockedDraftId !== draftId) {
        await associationAudit.recordAssociationChange(conn, {
          entityType: "recruitment_review",
          entityId: reviewId,
          action: "review_item.draft.link",
          previous: { draftId: null },
          next: { draftId },
          context,
          extra: { updateId }
        });
      }
      return updated;
    }
  );
}

const MAX_DRAFT_HISTORY = 20;

/**
 * Automation retry for the same update that again produced no draft: record the latest failure on
 * the existing review item (reviewer-only processor metadata plus a draftHistory entry). Refuses
 * (409) when the review belongs to another update, is decided/frozen/published, or already
 * references a draft. Never changes the review status, decision or matching fields.
 * @param {number|string} id
 * @param {{ updateId: number|string, processorPatch?: object, historyEntry?: object }} input
 */
async function recordReviewItemDraftFailure(id, input = {}) {
  await assertTable();
  const reviewId = parseInt(String(id), 10);
  const updateId = parseInt(String(input.updateId), 10);
  if (![reviewId, updateId].every((n) => Number.isInteger(n) && n > 0)) {
    const err = new Error("Invalid review or update id");
    err.statusCode = 400;
    throw err;
  }
  const existing = await recruitmentReviewRepository.findById(reviewId);
  if (!existing) {
    const err = new Error("Review item not found");
    err.statusCode = 404;
    throw err;
  }
  if (Number(existing.update_id) !== updateId) {
    throw linkConflict("Review item belongs to a different update", "review_update_mismatch");
  }
  if (!DRAFT_LINKABLE_STATUSES.includes(existing.status)) {
    throw linkConflict(`Review item is ${existing.status || "unknown"}; failure not recorded`, "review_not_linkable");
  }
  await assertNotPublished(existing);
  const processor =
    existing.processor_output && typeof existing.processor_output === "object" ? existing.processor_output : {};
  const linkedDraftId = Number(processor.draftId);
  if (Number.isInteger(linkedDraftId) && linkedDraftId > 0) {
    throw linkConflict("Review item already references a draft", "review_has_draft");
  }

  const patch = input.processorPatch && typeof input.processorPatch === "object" ? { ...input.processorPatch } : {};
  delete patch.draftId;
  const history = Array.isArray(processor.draftHistory) ? processor.draftHistory : [];
  const nextHistory = input.historyEntry ? [...history, input.historyEntry].slice(-MAX_DRAFT_HISTORY) : history;
  const nextProcessor = { ...processor, ...patch, draftMissing: true, draftHistory: nextHistory };
  const payload = existing.payload && typeof existing.payload === "object" ? existing.payload : {};
  const lifecycle =
    payload.lifecycle && typeof payload.lifecycle === "object" ? { ...payload.lifecycle, ...patch, draftMissing: true } : undefined;

  return recruitmentReviewRepository.updateProcessorOutput(reviewId, nextProcessor, { lifecycle });
}

/**
 * Needs Matching → create_parent: remember the recruitment created for this item (or clear it with
 * `null`) so a retry after a partial failure attaches to it instead of creating a second one.
 */
async function recordCreatedParent(id, recruitmentId) {
  await assertTable();
  const reviewId = strictPositiveId(id);
  if (!reviewId) throw reviewBindError(400, "invalid_review_id", "Invalid review id");
  const existing = await recruitmentReviewRepository.findById(reviewId);
  if (!existing) throw reviewBindError(404, "review_not_found", "Review item not found");
  const processor = existing.processor_output && typeof existing.processor_output === "object" ? { ...existing.processor_output } : {};
  const rid = strictPositiveId(recruitmentId);
  if (rid) {
    processor.createdParentRecruitmentId = rid;
    processor.createdParentAt = new Date().toISOString();
  } else {
    delete processor.createdParentRecruitmentId;
    delete processor.createdParentAt;
  }
  return recruitmentReviewRepository.updateProcessorOutput(reviewId, processor, {});
}

/**
 * A person edited a linked Generator draft: mirror the draft's human-edit state onto the reviewer
 * snapshot of every open review item that references that draft. The automated `status` and
 * history stay; `verified` stays false. Decided / frozen / published items are left unchanged.
 * @param {number|string} draftId
 * @param {object} conversionReview the draft's conversionReview after the edit
 */
async function syncDraftHumanEdit(draftId, conversionReview) {
  const id = parseInt(String(draftId), 10);
  if (!Number.isInteger(id) || id <= 0 || !conversionReview || conversionReview.currentState !== "HUMAN_EDITED_UNVERIFIED") {
    return { matched: 0, updated: [] };
  }
  await assertTable();
  const rows = await recruitmentReviewRepository.findByDraftId(id);
  const updated = [];
  for (const row of rows) {
    if (!row || !DRAFT_LINKABLE_STATUSES.includes(row.status)) continue;
    const processor = row.processor_output && typeof row.processor_output === "object" ? row.processor_output : {};
    if (Number(processor.draftId) !== id) continue;
    const previous = processor.conversionReview && typeof processor.conversionReview === "object" ? processor.conversionReview : {};
    const firstEdit = previous.currentState !== "HUMAN_EDITED_UNVERIFIED";
    const history = Array.isArray(processor.draftHistory) ? processor.draftHistory : [];
    const nextProcessor = {
      ...processor,
      conversionReview: {
        ...previous,
        status: previous.status || conversionReview.status || null,
        currentState: "HUMAN_EDITED_UNVERIFIED",
        humanEditedAt: conversionReview.humanEditedAt || new Date().toISOString(),
        message: conversionReview.message || previous.message || null,
        verified: false,
        humanReviewRequired: true,
        autoPublishAllowed: false
      },
      draftHistory: firstEdit
        ? [...history, { at: conversionReview.humanEditedAt || new Date().toISOString(), event: "draft_human_edited", draftId: id }].slice(-MAX_DRAFT_HISTORY)
        : history
    };
    const next = await recruitmentReviewRepository.updateProcessorOutput(row.id, nextProcessor, {});
    if (next) updated.push(next);
  }
  return { matched: rows.length, updated };
}

/** `locked.lockedDraft`: the linked draft row read under the caller's lock (null when deleted). */
async function assertNotPublished(existing, locked = null) {
  let published = Boolean(existing && existing.status === REVIEW_STATUS.PUBLISHED);
  if (!published && existing && locked) {
    published = Boolean(locked.lockedDraft && String(locked.lockedDraft.status) === "published");
  } else if (!published && existing) {
    const processor =
      existing.processor_output && typeof existing.processor_output === "object"
        ? existing.processor_output
        : {};
    const draftId = Number(processor.draftId);
    if (Number.isInteger(draftId) && draftId > 0) {
      try {
        const generatorDraftService = require("./generatorDraft.service");
        const draft = await generatorDraftService.getDraftById(draftId);
        published = Boolean(draft && String(draft.status) === "published");
      } catch {
        /* missing draft does not block review decisions */
      }
    }
  }
  if (published) {
    const err = new Error(
      "Review item is already published. Create a new Manual Update for further changes."
    );
    err.statusCode = 409;
    err.code = "review_already_published";
    throw err;
  }
}

/**
 * After Manual Publish marked a Generator draft published, move every review item
 * that references that draft to the terminal published state. Idempotent.
 * @param {number|string} draftId
 * @param {{ publishedSlug?: string|null, publishedPageId?: number|null, publishedAt?: string|null }} publication
 */
async function markReviewItemsPublishedForDraft(draftId, publication = {}) {
  await assertTable();
  const rows = await recruitmentReviewRepository.findByDraftId(draftId);
  const updated = [];
  for (const row of rows) {
    if (!row || row.status === REVIEW_STATUS.PUBLISHED) continue;
    const next = await recruitmentReviewRepository.markPublished(row.id, {
      ...publication,
      draftId
    });
    if (next) updated.push(next);
  }
  return { matched: rows.length, updated };
}

module.exports = {
  saveReviewItem,
  getReviewItemById,
  getReviewItemByUpdateId,
  listPendingReviewItems,
  listReviewItems,
  ensureReviewFromUpdate,
  updateReviewDecision,
  freezeReviewItem,
  unfreezeReviewItem,
  updateReviewNotes,
  bindReviewItemRecruitment,
  assertReviewItemBindable,
  linkReviewItemDraft,
  recordReviewItemDraftFailure,
  syncDraftHumanEdit,
  recordCreatedParent,
  markReviewItemsPublishedForDraft,
  listReviewItemsForDraft,
  listReviewItemsForPage,
  listRejectedReviewEvidence,
  assertExpectedStatus
};
