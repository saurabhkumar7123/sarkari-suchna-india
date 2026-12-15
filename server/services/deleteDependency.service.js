"use strict";

/**
 * History-preserving delete dependency checker.
 *
 * Every admin delete API asks this module whether a row or file may be removed.
 * The answer lists the records that still depend on it. Audit logs, page versions
 * and review decisions are never a delete target.
 */

const PRESERVES = Object.freeze([
  "automation_audit_log",
  "soft_delete_log",
  "page_versions",
  "recruitment_backfill_actions",
  "entity_versions",
  "page_management_classifications"
]);

const OPEN_REVIEW_STATUSES = new Set([
  "pending",
  "under_review",
  "approved",
  "frozen",
  "needs_matching",
  "new_recruitment_required"
]);

function blocker(code, label, reason, ids = []) {
  const list = [...new Set((ids || []).map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0))];
  return { code, label, reason, ids: list, count: list.length || Number(ids && ids.length) || 0 };
}

function plan({ entityType, entityId, allowed, recommendedAction, blockers, message, preserves }) {
  const list = blockers || [];
  return {
    policy: "history_preserving",
    entityType,
    entityId: entityId == null ? null : entityId,
    allowed: Boolean(allowed) && list.length === 0,
    recommendedAction,
    blockers: list,
    preserves: preserves || PRESERVES,
    message
  };
}

function idsOf(rows) {
  return (rows || []).map((row) => Number(row.id)).filter((id) => Number.isInteger(id) && id > 0);
}

function missingRelation(err) {
  return Boolean(err) && (err.code === "ER_NO_SUCH_TABLE" || err.errno === 1146 || err.code === "ER_BAD_FIELD_ERROR" || err.errno === 1054);
}

async function selectRows(executor, sql, params) {
  try {
    const [rows] = await executor.query(sql, params);
    return rows || [];
  } catch (err) {
    if (missingRelation(err)) return [];
    throw err;
  }
}

async function selectIds(executor, sql, params) {
  return idsOf(await selectRows(executor, sql, params));
}

function positive(value) {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : 0;
}

/** Draft payload keys that still name an update. reviewLinkage is server-owned and counts. */
const UPDATE_PAYLOAD_ID_PATHS = Object.freeze(["$.updateId", "$.update_id", "$.reviewLinkage.updateId"]);

/** Draft payload keys that still name a review. */
const REVIEW_PAYLOAD_ID_PATHS = Object.freeze(["$.reviewId", "$.review_id", "$.reviewLinkage.reviewId"]);

function payloadIdMatchSql(payloadExpr, idSql, paths) {
  return paths
    .map((jsonPath) => `JSON_UNQUOTE(JSON_EXTRACT(CAST(${payloadExpr} AS JSON), '${jsonPath}')) = ${idSql}`)
    .join("\n        OR ");
}

function updatePayloadReferenceSql(payloadExpr, idSql) {
  return payloadIdMatchSql(payloadExpr, idSql, UPDATE_PAYLOAD_ID_PATHS);
}

function reviewPayloadReferenceSql(payloadExpr, idSql) {
  return payloadIdMatchSql(payloadExpr, idSql, REVIEW_PAYLOAD_ID_PATHS);
}

function sameBlocker(left, right) {
  const ids = (item) => (item && item.ids ? item.ids : []).join(",");
  return Boolean(left && right) && left.code === right.code && ids(left) === ids(right);
}

function addBlockers(target, extra) {
  for (const item of extra || []) {
    if (!target.some((existing) => sameBlocker(existing, item))) target.push(item);
  }
}

/** A review whose only relationship is the detected update it names. */
function reviewIsExclusivePair(row, updateId) {
  if (!row) return false;
  if (positive(row.recruitment_id) || positive(row.recruitment_event_id)) return false;
  const named = positive(row.update_id);
  return named === 0 || named === Number(updateId);
}

async function columnExists(executor, tableName, columnName) {
  if (!/^[a-z_]+$/.test(tableName)) return false;
  try {
    const [rows] = await executor.query(
      `SELECT 1 AS ok FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = '${tableName}' AND column_name = ? LIMIT 1`,
      [columnName]
    );
    return Array.isArray(rows) && rows.length > 0;
  } catch (err) {
    if (missingRelation(err)) return false;
    throw err;
  }
}

/**
 * Detected update. Permanent delete is allowed when the update is not linked to a
 * recruitment, draft, publish page, or standalone page. A review linked only to this
 * update is deleted in the same transaction. Any other dependency blocks the delete.
 * Review status and operator_status never grant or refuse this delete on their own.
 */
async function inspectUpdate(executor, updateId, row) {
  const id = Number(updateId);
  const blockers = [];
  const pairedReviews = [];
  const recruitmentId = row && row.recruitment_id != null ? Number(row.recruitment_id) : 0;
  const eventId = row && row.recruitment_event_id != null ? Number(row.recruitment_event_id) : 0;
  if (recruitmentId > 0) {
    blockers.push(
      blocker(
        "linked_recruitment",
        "recruitment",
        `Update ${id} is linked to recruitment ${recruitmentId}. Unlink it from that recruitment before it can be permanently deleted.`,
        [recruitmentId]
      )
    );
  }
  if (eventId > 0) {
    blockers.push(
      blocker(
        "linked_recruitment_event",
        "recruitment event",
        `Update ${id} is linked to recruitment event ${eventId}. Unlink it from that recruitment before it can be permanently deleted.`,
        [eventId]
      )
    );
  }
  const reviewRows = await selectRows(
    executor,
    `SELECT id, update_id, recruitment_id, recruitment_event_id
     FROM recruitment_review_queue WHERE update_id = ? ORDER BY id ASC LIMIT 20`,
    [id]
  );
  for (const review of reviewRows) {
    if (reviewIsExclusivePair(review, id)) pairedReviews.push(review);
    else {
      blockers.push(
        blocker(
          "linked_review",
          "review",
          `Review ${review.id} names update ${id} and is also linked to a recruitment. That review stays until the recruitment link is removed.`,
          [Number(review.id)]
        )
      );
    }
  }
  if (await columnExists(executor, "recruitment_review_queue", "duplicate_of_update_id")) {
    const duplicateRows = await selectRows(
      executor,
      `SELECT id, update_id, recruitment_id, recruitment_event_id
       FROM recruitment_review_queue WHERE duplicate_of_update_id = ? ORDER BY id ASC LIMIT 20`,
      [id]
    );
    for (const review of duplicateRows) {
      if (pairedReviews.some((item) => Number(item.id) === Number(review.id))) continue;
      if (reviewIsExclusivePair(review, id) && positive(review.update_id) === id) {
        pairedReviews.push(review);
        continue;
      }
      blockers.push(
        blocker(
          "duplicate_original",
          "duplicate original",
          `Update ${id} is the duplicate original for review ${review.id}. The update stays while that review points at a different record.`,
          [Number(review.id)]
        )
      );
    }
  }
  const draftIds = await selectIds(
    executor,
    `SELECT id FROM generator_drafts
     WHERE ${updatePayloadReferenceSql("payload", "?")}
     ORDER BY id ASC LIMIT 20`,
    UPDATE_PAYLOAD_ID_PATHS.map(() => String(id))
  );
  if (draftIds.length) {
    blockers.push(
      blocker(
        "linked_draft",
        "draft",
        `Update ${id} is stored on draft ${draftIds.join(", ")}. The update stays while that draft exists.`,
        draftIds
      )
    );
  }
  const pageRows = await selectRows(
    executor,
    `SELECT p.id, p.recruitment_id
     FROM pages p
     INNER JOIN generator_drafts gd ON gd.published_page_id = p.id
     WHERE ${updatePayloadReferenceSql("gd.payload", "?")}
     ORDER BY p.id ASC LIMIT 20`,
    UPDATE_PAYLOAD_ID_PATHS.map(() => String(id))
  );
  const publishPages = pageRows.filter((page) => positive(page.recruitment_id));
  const standalonePages = pageRows.filter((page) => !positive(page.recruitment_id));
  if (publishPages.length) {
    blockers.push(
      blocker(
        "linked_publish_page",
        "publish page",
        `Update ${id} is published on page ${idsOf(publishPages).join(", ")}. The update stays while that page exists.`,
        idsOf(publishPages)
      )
    );
  }
  if (standalonePages.length) {
    blockers.push(
      blocker(
        "linked_standalone_page",
        "standalone page",
        `Update ${id} is published on standalone page ${idsOf(standalonePages).join(", ")}. The update stays while that page exists.`,
        idsOf(standalonePages)
      )
    );
  }
  if (await columnExists(executor, "updates", "supersedes_update_id")) {
    const successorIds = await selectIds(
      executor,
      "SELECT id FROM updates WHERE supersedes_update_id = ? ORDER BY id ASC LIMIT 20",
      [id]
    );
    if (successorIds.length) {
      blockers.push(
        blocker(
          "superseded_by",
          "newer update",
          `Update ${id} is the previous revision of update ${successorIds.join(", ")}. The revision chain stays. Use Ignore instead of deleting it.`,
          successorIds
        )
      );
    }
  }
  const allowed = blockers.length === 0;
  const pairedReviewIds = [...new Set(pairedReviews.map((review) => Number(review.id)).filter((reviewId) => reviewId > 0))];
  const result = plan({
    entityType: "update",
    entityId: id,
    allowed,
    recommendedAction: allowed ? "permanent_delete" : "ignore",
    blockers,
    message: allowed
      ? pairedReviewIds.length
        ? `Update ${id} is linked only to review ${pairedReviewIds.join(", ")}. Permanent delete removes that update and those reviews together. The audit log stays.`
        : `Update ${id} has no recruitment, draft, or page link. Permanent delete removes only that row. The audit log stays.`
      : `Update ${id} was not deleted because ${blockers.map((item) => item.reason).join(" ")}`
  });
  result.pairedReviewIds = pairedReviewIds;
  return result;
}

/**
 * Review queue item. Permanent delete is allowed when the review is not linked to a
 * recruitment, draft, publish page, or standalone page, and its linked update has no
 * such dependency either. Review status never grants or refuses this delete on its own.
 * When the only link is an update that is itself deletable and paired only with this
 * review, that update is removed in the same transaction.
 */
async function inspectReview(executor, reviewId, row) {
  const id = reviewId == null ? null : Number(reviewId);
  if (!executor || typeof executor.query !== "function") {
    const item = blocker(
      "review_dependency_unchecked",
      "review record",
      "Review delete was refused because its dependencies were not checked.",
      id > 0 ? [id] : []
    );
    return plan({
      entityType: "review",
      entityId: id,
      allowed: false,
      recommendedAction: "refuse",
      blockers: [item],
      message: item.reason
    });
  }
  const blockers = [];
  const recruitmentId = positive(row && row.recruitment_id);
  const eventId = positive(row && row.recruitment_event_id);
  if (recruitmentId) {
    blockers.push(
      blocker(
        "linked_recruitment",
        "recruitment",
        `Review ${id} is linked to recruitment ${recruitmentId}. Unlink it before it can be permanently deleted.`,
        [recruitmentId]
      )
    );
  }
  if (eventId) {
    blockers.push(
      blocker(
        "linked_recruitment_event",
        "recruitment event",
        `Review ${id} is linked to recruitment event ${eventId}. Unlink it before it can be permanently deleted.`,
        [eventId]
      )
    );
  }
  const draftIds = await selectIds(
    executor,
    `SELECT id FROM generator_drafts
     WHERE ${reviewPayloadReferenceSql("payload", "?")}
     ORDER BY id ASC LIMIT 20`,
    REVIEW_PAYLOAD_ID_PATHS.map(() => String(id))
  );
  if (draftIds.length) {
    blockers.push(
      blocker(
        "linked_draft",
        "draft",
        `Review ${id} is stored on draft ${draftIds.join(", ")}. The review stays while that draft exists.`,
        draftIds
      )
    );
  }
  const pageRows = await selectRows(
    executor,
    `SELECT p.id, p.recruitment_id
     FROM pages p
     INNER JOIN generator_drafts gd ON gd.published_page_id = p.id
     WHERE ${reviewPayloadReferenceSql("gd.payload", "?")}
     ORDER BY p.id ASC LIMIT 20`,
    REVIEW_PAYLOAD_ID_PATHS.map(() => String(id))
  );
  const publishPages = pageRows.filter((page) => positive(page.recruitment_id));
  const standalonePages = pageRows.filter((page) => !positive(page.recruitment_id));
  if (publishPages.length) {
    blockers.push(
      blocker("linked_publish_page", "publish page", `Review ${id} is published on page ${idsOf(publishPages).join(", ")}.`, idsOf(publishPages))
    );
  }
  if (standalonePages.length) {
    blockers.push(
      blocker(
        "linked_standalone_page",
        "standalone page",
        `Review ${id} is published on standalone page ${idsOf(standalonePages).join(", ")}.`,
        idsOf(standalonePages)
      )
    );
  }
  let pairedUpdateId = null;
  const updateId = positive(row && row.update_id);
  if (updateId) {
    const updateRows = await selectRows(
      executor,
      "SELECT id, recruitment_id, recruitment_event_id FROM updates WHERE id = ? LIMIT 1",
      [updateId]
    );
    const update = updateRows[0] || null;
    if (update) {
      const updateDecision = await inspectUpdate(executor, updateId, update);
      addBlockers(blockers, updateDecision.blockers);
      const paired = updateDecision.pairedReviewIds || [];
      const exclusive = paired.length === 1 && Number(paired[0]) === id;
      if (updateDecision.allowed && exclusive && blockers.length === 0) pairedUpdateId = updateId;
    }
  }
  const allowed = blockers.length === 0;
  const result = plan({
    entityType: "review",
    entityId: id,
    allowed,
    recommendedAction: allowed ? "permanent_delete" : "refuse",
    blockers,
    message: allowed
      ? pairedUpdateId
        ? `Review ${id} is linked only to update ${pairedUpdateId}. Permanent delete removes both. The audit log stays.`
        : `Review ${id} has no recruitment, draft, or page link. Permanent delete removes only that row. The audit log stays.`
      : `Review ${id} was not deleted because ${blockers.map((item) => item.reason).join(" ")}`
  });
  result.pairedUpdateId = pairedUpdateId;
  return result;
}

/** Audit and deletion logs outlive the record they describe. */
function inspectAuditHistory(entityId) {
  const item = blocker(
    "audit_history",
    "audit history",
    "Audit logs, deletion history and page versions are not deleted with a record. A log purge is a separate retention job.",
    []
  );
  return plan({
    entityType: "audit",
    entityId: entityId == null ? null : entityId,
    allowed: false,
    recommendedAction: "refuse",
    blockers: [item],
    message: item.reason
  });
}

function planFromDraftEligibility(eligibility, draftId) {
  if (eligibility && eligibility.canDelete) {
    return plan({
      entityType: "draft",
      entityId: draftId == null ? null : Number(draftId),
      allowed: true,
      recommendedAction: "permanent_delete",
      blockers: [],
      message: "This unpublished draft has no open or discarded update and was never published. The delete is audited. Published pages are not changed."
    });
  }
  const code = (eligibility && eligibility.deleteBlockedCode) || "draft_not_deletable";
  const reason = (eligibility && eligibility.deleteBlockedReason) || "This draft cannot be deleted.";
  return plan({
    entityType: "draft",
    entityId: draftId == null ? null : Number(draftId),
    allowed: false,
    recommendedAction: code === "draft_already_published" || code === "draft_stage_history" ? "keep" : "refuse",
    blockers: [blocker(code, "draft", reason, draftId ? [draftId] : [])],
    message: reason
  });
}

function eventBlockers(eventId, row, lifecycle) {
  const id = Number(eventId);
  const status = row && row.status ? String(row.status) : "unknown";
  const blockers = [];
  if (lifecycle && lifecycle.stagePublished) {
    blockers.push(
      blocker(
        "event_published_stage",
        "published stage",
        `Event #${id} is ${status}. A published or superseded stage is kept. Publish a newer stage instead of deleting this one.`,
        [id]
      )
    );
  }
  if (lifecycle && lifecycle.pages) {
    blockers.push(
      blocker(
        "event_pages",
        "page",
        `Event #${id} is named by ${lifecycle.pages} page(s). The event stays so those pages keep their stage.`,
        []
      )
    );
  }
  if (lifecycle && lifecycle.publishedDrafts) {
    blockers.push(
      blocker(
        "event_published_drafts",
        "published draft",
        `Event #${id} is named by ${lifecycle.publishedDrafts} published draft(s). Published draft history is kept.`,
        []
      )
    );
  }
  if (lifecycle && lifecycle.updates) {
    blockers.push(
      blocker(
        "event_workspace",
        "update workspace",
        `Event #${id} belongs to ${lifecycle.updates} recruitment update workspace(s). Discard an open update instead of deleting the event.`,
        []
      )
    );
  }
  if (lifecycle && lifecycle.pageVersions) {
    blockers.push(
      blocker(
        "event_page_versions",
        "page version",
        `Event #${id} is named by ${lifecycle.pageVersions} page version(s). Page versions are kept.`,
        []
      )
    );
  }
  return blockers;
}

function eventDeletePlan(eventId, row, lifecycle) {
  const blockers = eventBlockers(eventId, row, lifecycle);
  const allowed = blockers.length === 0 && String(row && row.status || "").toLowerCase() === "pending";
  const statusBlock =
    !allowed && blockers.length === 0
      ? [
          blocker(
            "event_not_pending",
            "event status",
            `Event #${eventId} is ${row && row.status ? row.status : "not pending"}. Only a pending event with no page, published draft, workspace or page version can be deleted.`,
            [Number(eventId)]
          )
        ]
      : blockers;
  return plan({
    entityType: "recruitment_event",
    entityId: Number(eventId),
    allowed: allowed && statusBlock.length === 0,
    recommendedAction: allowed && statusBlock.length === 0 ? "permanent_delete" : "keep",
    blockers: statusBlock,
    message:
      allowed && statusBlock.length === 0
        ? `Event #${eventId} is pending and unused. Deleting it keeps the recruitment and clears monitored-update links. Unpublished draft and review links to this event are listed in the audit and then cleared. The recruitment link on those rows stays.`
        : `Event #${eventId} was not deleted. ${statusBlock.map((item) => item.reason).join(" ")}`
  });
}

/**
 * Recruitment permanent delete follows Close → Take Offline → Move to Trash.
 * Owned pages, drafts, events and workspaces are removed with the recruitment.
 * Updates and reviews are unlinked, not deleted. A live page still blocks.
 */
function recruitmentBlockersFromRows(rows, context = {}) {
  const source = rows || {};
  const recruitment = context || {};
  const pages = source.pages || [];
  const livePages = pages.filter((page) => Number(page.deleted) !== 1);
  const blockers = [];
  const lifecycle = recruitment.lifecycleState != null ? recruitment.lifecycleState : recruitment.lifecycle_state;
  if (String(lifecycle || "") !== "closed") {
    blockers.push(
      blocker(
        "recruitment_not_closed",
        "open recruitment",
        "Close the recruitment before it can be taken offline, moved to trash, or permanently deleted.",
        []
      )
    );
  }
  if (livePages.length) {
    blockers.push(
      blocker(
        "live_page",
        "live page",
        `Live page ${idsOf(livePages).map((id) => `#${id}`).join(", ")} is still public. Take it offline in Recruitment Details. Its id, slug and versions stay.`,
        idsOf(livePages)
      )
    );
  }
  const trashed = recruitment.trashed === true || recruitment.trashed_at != null || recruitment.inTrash === true;
  if (!trashed) {
    blockers.push(
      blocker(
        "recruitment_not_in_trash",
        "not in trash",
        "Move the recruitment to Trash after it is closed and its canonical page is offline. Permanent delete is only available from Trash.",
        []
      )
    );
  }
  if (Number(recruitment.shared) > 0 || (source.shared || []).length) {
    const sharedIds = idsOf(source.shared || []);
    blockers.push(
      blocker(
        "shared_record",
        "shared record",
        "A linked record also belongs to another recruitment or a standalone page. Those rows are not deleted.",
        sharedIds
      )
    );
  }
  return blockers;
}

function recruitmentRecommendedAction(blockers) {
  const codes = new Set((blockers || []).map((item) => item.code));
  if (codes.has("recruitment_not_closed")) return "close";
  if (codes.has("live_page")) return "take_offline";
  if (codes.has("recruitment_not_in_trash")) return "move_to_trash";
  if (codes.has("shared_record")) return "refuse";
  return "permanent_delete";
}

function decisionFromRecruitmentImpact(recruitmentId, impact) {
  const counts = impact || {};
  const blockers = recruitmentBlockersFromRows(
    { pages: Number(counts.pagesLive) > 0 ? [{ id: 0, deleted: 0 }] : [] },
    {
      lifecycleState: counts.lifecycleState,
      trashed: counts.trashed === true,
      shared: counts.shared
    }
  );
  if (Number(counts.pagesLive) > 0) {
    const live = blockers.find((item) => item.code === "live_page");
    if (live) {
      live.count = Number(counts.pagesLive);
      live.reason = `${counts.pagesLive} live page(s) are still public. Take the canonical page offline in Recruitment Details. Its id, slug and versions stay.`;
    }
  }
  const allowed = blockers.length === 0;
  return plan({
    entityType: "recruitment",
    entityId: Number(recruitmentId),
    allowed,
    recommendedAction: recruitmentRecommendedAction(blockers),
    blockers,
    message: allowed
      ? `Recruitment #${recruitmentId} is closed and in Trash. Permanent delete removes its canonical page, drafts and other records that belong only to it. Updates and reviews are unlinked, not deleted. Page versions and audit logs stay.`
      : `Recruitment #${recruitmentId} was not deleted. ${blockers.map((item) => item.reason).join(" ")}`
  });
}

function inspectCanonicalPage(pageId) {
  const item = blocker(
    "canonical_page_history",
    "canonical page",
    "A canonical page is taken offline or restored in Recruitment Details. It is not permanently deleted from Admin. Content, slug, binding and page versions stay.",
    pageId ? [Number(pageId)] : []
  );
  return plan({
    entityType: "canonical_page",
    entityId: pageId == null ? null : Number(pageId),
    allowed: false,
    recommendedAction: "take_offline",
    blockers: [item],
    message: item.reason
  });
}

function inspectStandalonePage(row) {
  const id = row && row.id != null ? Number(row.id) : null;
  const blockers = [];
  if (row && row.recruitment_id != null && Number(row.recruitment_id) > 0) {
    blockers.push(
      blocker(
        "canonical_page_history",
        "canonical page",
        inspectCanonicalPage(id).message,
        [Number(row.recruitment_id)]
      )
    );
  }
  if (!row || Number(row.deleted) !== 1) {
    blockers.push(
      blocker(
        "page_not_in_trash",
        "live page",
        "This page is live. Move it to Trash first. Only a trashed standalone page can be deleted permanently, after a page-version snapshot and an audit row.",
        id ? [id] : []
      )
    );
  }
  const allowed = blockers.length === 0;
  return plan({
    entityType: "standalone_page",
    entityId: id,
    allowed,
    recommendedAction: allowed ? "permanent_delete" : blockers.some((item) => item.code === "canonical_page_history") ? "take_offline" : "trash_first",
    blockers,
    message: allowed
      ? "This trashed standalone page can be deleted after a page-version snapshot and an audit row. Page versions and audit logs stay."
      : blockers.map((item) => item.reason).join(" ")
  });
}

function inspectMedia(usages, publicUrl) {
  const list = Array.isArray(usages) ? usages : [];
  const blockers = list.map((usage) =>
    blocker(
      "media_in_use",
      usage.kind || "reference",
      `${usage.kind || "record"} #${usage.id}${usage.title ? ` (${usage.title})` : ""} still names this file.`,
      usage.id ? [usage.id] : []
    )
  );
  const allowed = blockers.length === 0;
  return plan({
    entityType: "media",
    entityId: publicUrl || null,
    allowed,
    recommendedAction: allowed ? "permanent_delete" : "refuse",
    blockers,
    message: allowed
      ? "No live page, trashed page, draft, page version, review or detected update names this file."
      : `This file is still referenced (${list.length}). Nothing was deleted. Remove the reference from the record that names it. Force delete is not available.`
  });
}

/** Same reference set the admin update delete and the explicit retention cleanup both honor. */
function updateStillReferencedSql(alias) {
  return `(
    ${alias}.recruitment_id IS NOT NULL
    OR ${alias}.recruitment_event_id IS NOT NULL
    OR EXISTS (
      SELECT 1 FROM recruitment_review_queue q
      WHERE q.update_id = ${alias}.id OR q.duplicate_of_update_id = ${alias}.id
    )
    OR EXISTS (SELECT 1 FROM updates newer WHERE newer.supersedes_update_id = ${alias}.id)
    OR EXISTS (
      SELECT 1 FROM generator_drafts gd
      WHERE ${updatePayloadReferenceSql("gd.payload", `CAST(${alias}.id AS CHAR)`)}
    )
  )`;
}

module.exports = {
  PRESERVES,
  OPEN_REVIEW_STATUSES,
  plan,
  blocker,
  inspectUpdate,
  inspectReview,
  inspectAuditHistory,
  planFromDraftEligibility,
  eventBlockers,
  eventDeletePlan,
  recruitmentBlockersFromRows,
  decisionFromRecruitmentImpact,
  inspectCanonicalPage,
  inspectStandalonePage,
  inspectMedia,
  updateStillReferencedSql,
  updatePayloadReferenceSql,
  reviewPayloadReferenceSql,
  UPDATE_PAYLOAD_ID_PATHS,
  REVIEW_PAYLOAD_ID_PATHS
};
