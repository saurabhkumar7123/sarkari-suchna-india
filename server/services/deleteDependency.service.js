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

async function selectIds(executor, sql, params) {
  try {
    const [rows] = await executor.query(sql, params);
    return idsOf(rows);
  } catch (err) {
    if (missingRelation(err)) return [];
    throw err;
  }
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
 * Detected update. Permanent delete only when nothing still names this row.
 * Otherwise the operator uses Ignore, which keeps the row restorable.
 */
async function inspectUpdate(executor, updateId, row) {
  const id = Number(updateId);
  const blockers = [];
  const recruitmentId = row && row.recruitment_id != null ? Number(row.recruitment_id) : 0;
  const eventId = row && row.recruitment_event_id != null ? Number(row.recruitment_event_id) : 0;
  if (recruitmentId > 0) {
    blockers.push(
      blocker(
        "linked_recruitment",
        "recruitment",
        `Update ${id} is linked to recruitment ${recruitmentId}. The update stays. Use Ignore to remove it from the active list.`,
        [recruitmentId]
      )
    );
  }
  if (eventId > 0) {
    blockers.push(
      blocker(
        "linked_recruitment_event",
        "recruitment event",
        `Update ${id} is linked to recruitment event ${eventId}. The update stays. Use Ignore to remove it from the active list.`,
        [eventId]
      )
    );
  }
  const reviewIds = await selectIds(
    executor,
    "SELECT id FROM recruitment_review_queue WHERE update_id = ? ORDER BY id ASC LIMIT 20",
    [id]
  );
  if (reviewIds.length) {
    blockers.push(
      blocker(
        "linked_review",
        "review",
        `Update ${id} is named by review ${reviewIds.join(", ")}. Review history is kept. Use Ignore instead of deleting the update.`,
        reviewIds
      )
    );
  }
  if (await columnExists(executor, "recruitment_review_queue", "duplicate_of_update_id")) {
    const duplicateIds = await selectIds(
      executor,
      "SELECT id FROM recruitment_review_queue WHERE duplicate_of_update_id = ? ORDER BY id ASC LIMIT 20",
      [id]
    );
    if (duplicateIds.length) {
      blockers.push(
        blocker(
          "duplicate_original",
          "duplicate original",
          `Update ${id} is the duplicate original for review ${duplicateIds.join(", ")}. The update stays.`,
          duplicateIds
        )
      );
    }
  }
  const draftIds = await selectIds(
    executor,
    `SELECT id FROM generator_drafts
     WHERE JSON_UNQUOTE(JSON_EXTRACT(CAST(payload AS JSON), '$.updateId')) = ?
        OR JSON_UNQUOTE(JSON_EXTRACT(CAST(payload AS JSON), '$.update_id')) = ?
     ORDER BY id ASC LIMIT 20`,
    [String(id), String(id)]
  );
  if (draftIds.length) {
    blockers.push(
      blocker(
        "linked_draft",
        "draft",
        `Update ${id} is stored on draft ${draftIds.join(", ")}. The update stays. Use Ignore instead of deleting it.`,
        draftIds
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
  return plan({
    entityType: "update",
    entityId: id,
    allowed,
    recommendedAction: allowed ? "permanent_delete" : "ignore",
    blockers,
    message: allowed
      ? `Update ${id} has no dependent records. Permanent delete removes only that row. The audit log stays.`
      : `Update ${id} was not deleted because ${blockers.map((item) => item.reason).join(" ")}`
  });
}

/** Review rows are decisions. Normal admin delete is refused. */
function inspectReview(reviewId) {
  const id = reviewId == null ? null : Number(reviewId);
  const item = blocker(
    "review_history",
    "review record",
    "Review records are never permanently deleted from Admin. Close the item with its decision status. The row and its audit history stay.",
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
 * Row-level recruitment blockers. Any remaining child blocks permanent delete.
 * Unpublished drafts and closed reviews are dependencies, not rows to detach.
 */
function recruitmentBlockersFromRows(rows) {
  const source = rows || {};
  const pages = source.pages || [];
  const drafts = source.drafts || [];
  const reviews = source.reviews || [];
  const livePages = pages.filter((page) => Number(page.deleted) !== 1);
  const trashedPages = pages.filter((page) => Number(page.deleted) === 1);
  const publishedDrafts = drafts.filter((draft) => String(draft.status) === "published");
  const unpublishedDrafts = drafts.filter((draft) => String(draft.status) !== "published");
  const publishedReviews = reviews.filter((review) => review.logical_status === "published");
  const openReviews = reviews.filter(
    (review) => review.logical_status !== "published" && OPEN_REVIEW_STATUSES.has(String(review.status))
  );
  const closedReviews = reviews.filter((review) => !publishedReviews.includes(review) && !openReviews.includes(review));
  const blockers = [];
  if (livePages.length) {
    blockers.push(
      blocker(
        "live_page",
        "live page",
        `Live page ${idsOf(livePages).map((id) => `#${id}`).join(", ")} is still linked. Take it offline in Recruitment Details. The page and its versions stay.`,
        idsOf(livePages)
      )
    );
  }
  if (trashedPages.length || publishedDrafts.length || publishedReviews.length) {
    const pagesIds = idsOf(trashedPages);
    const draftIds = idsOf(publishedDrafts);
    const reviewIds = idsOf(publishedReviews);
    blockers.push({
      code: "published_history",
      label: "published history",
      reason: "Published history is kept. Archive the recruitment instead of deleting it.",
      ids: [],
      pages: pagesIds,
      drafts: draftIds,
      reviewItems: reviewIds,
      count: pagesIds.length + draftIds.length + reviewIds.length
    });
  }
  if (openReviews.length) {
    blockers.push(
      blocker(
        "open_review",
        "open review item",
        `Open review ${idsOf(openReviews).map((id) => `#${id}`).join(", ")} is kept. Close it in Review Center. It is not deleted.`,
        idsOf(openReviews)
      )
    );
  }
  if (closedReviews.length) {
    blockers.push(
      blocker(
        "review_history",
        "review item",
        `Review ${idsOf(closedReviews).map((id) => `#${id}`).join(", ")} is history. Review records are never deleted. Archive the recruitment.`,
        idsOf(closedReviews)
      )
    );
  }
  if (unpublishedDrafts.length) {
    blockers.push(
      blocker(
        "linked_draft",
        "unpublished draft",
        `Unpublished draft ${idsOf(unpublishedDrafts).map((id) => `#${id}`).join(", ")} is still linked. Delete that draft on its own only when it has no other dependency, or archive the recruitment.`,
        idsOf(unpublishedDrafts)
      )
    );
  }
  if ((source.events || []).length) {
    blockers.push(
      blocker(
        "linked_events",
        "lifecycle event",
        `Lifecycle event ${idsOf(source.events).map((id) => `#${id}`).join(", ")} still belongs to this recruitment. Only a pending unused event can be deleted on its own.`,
        idsOf(source.events)
      )
    );
  }
  if ((source.updates || []).length) {
    blockers.push(
      blocker(
        "linked_update_history",
        "monitored update",
        `Monitored update ${idsOf(source.updates).map((id) => `#${id}`).join(", ")} is still linked. Ignore or unlink it before an empty recruitment can be deleted. The update is not deleted from here.`,
        idsOf(source.updates)
      )
    );
  }
  if ((source.workspaces || []).length) {
    blockers.push(
      blocker(
        "linked_workspace",
        "update workspace",
        `Update workspace ${idsOf(source.workspaces).map((id) => `#${id}`).join(", ")} still belongs to this recruitment. Discard an open update. Workspace history is kept.`,
        idsOf(source.workspaces)
      )
    );
  }
  if ((source.pageVersions || []).length) {
    blockers.push(
      blocker(
        "page_versions",
        "page version",
        `Page version ${idsOf(source.pageVersions).map((id) => `#${id}`).join(", ")} names this recruitment. Page versions are kept. Archive the recruitment.`,
        idsOf(source.pageVersions)
      )
    );
  }
  return blockers;
}

function decisionFromRecruitmentImpact(recruitmentId, impact) {
  const counts = impact || {};
  const blockers = [];
  const add = (count, code, label, reason) => {
    const n = Number(count) || 0;
    if (n > 0) blockers.push({ code, label, reason, ids: [], count: n });
  };
  add(counts.events, "linked_events", "lifecycle event", `${counts.events} stage event(s) still belong to this recruitment. Delete only a pending unused event, or archive the recruitment.`);
  add(counts.pagesLive, "live_page", "live page", `${counts.pagesLive} live page(s) are still linked. Take the canonical page offline in Recruitment Details. Page versions stay.`);
  add(counts.pagesTrash, "published_history", "page in trash", `${counts.pagesTrash} linked page(s) are in Trash. They stay with this recruitment. Archive the recruitment.`);
  add(counts.drafts, "linked_draft", "draft", `${counts.drafts} draft(s) are still linked. Delete an unpublished draft only when it has no other dependency, or archive the recruitment.`);
  add(counts.reviews, "review_history", "review item", `${counts.reviews} review record(s) name this recruitment. Review records are never deleted. Archive the recruitment.`);
  add(counts.updates, "linked_update_history", "monitored update", `${counts.updates} monitored update(s) are still linked. They are not deleted from here. Archive the recruitment, or Ignore an update that has no other dependency.`);
  add(counts.workspaces, "linked_workspace", "update workspace", `${counts.workspaces} update workspace(s) still belong to this recruitment. Workspace history is kept. Archive the recruitment.`);
  add(counts.pageVersions, "page_versions", "page version", `${counts.pageVersions} page version(s) name this recruitment. Page versions are kept. Archive the recruitment.`);
  const allowed = blockers.length === 0;
  return plan({
    entityType: "recruitment",
    entityId: Number(recruitmentId),
    allowed,
    recommendedAction: allowed ? "permanent_delete" : "archive",
    blockers,
    message: allowed
      ? `Recruitment #${recruitmentId} has no events, pages, drafts, reviews, workspaces, updates or page versions. Permanent delete removes only that row. Audit logs stay.`
      : `Recruitment #${recruitmentId} was not deleted. ${blockers.map((item) => item.reason).join(" ")} Close or Bulk Archive keeps the recruitment and every dependent record.`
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
      WHERE JSON_UNQUOTE(JSON_EXTRACT(CAST(gd.payload AS JSON), '$.updateId')) = CAST(${alias}.id AS CHAR)
         OR JSON_UNQUOTE(JSON_EXTRACT(CAST(gd.payload AS JSON), '$.update_id')) = CAST(${alias}.id AS CHAR)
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
  updateStillReferencedSql
};
