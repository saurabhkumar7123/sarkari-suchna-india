"use strict";

/**
 * Post-page-write lifecycle finalize boundary.
 *
 * Called only after the Generator page create/update DB+HTML write succeeded.
 * Marks draft published, links page↔recruitment, activates event, projects stage.
 *
 * Never publishes pages by itself. Never auto-publishes from automation.
 */

const logger = require("../../utils/logger");
const generatorDraftService = require("../../services/generatorDraft.service");
const recruitmentPageLinkService = require("../../services/recruitmentPageLink.service");
const recruitmentEventService = require("../../services/recruitmentEvent.service");
const recruitmentRepository = require("../../repositories/recruitment.repository");
const {
  mapEventStageToRecruitmentLifecycleState
} = require("./productionRuntime/mapEventStageToLifecycleState");
const { isDownstreamEvent, isAnnouncementEvent, normalizeEventType } = require("./lifecycleSafety");
const {
  getAuthoritativeRecruitmentStage,
  deriveAuthoritativeStageFromEvents,
  selectAuthoritativeEvent
} = require("./authoritativeRecruitmentStage");

function parsePositiveId(value) {
  if (value === undefined || value === null || value === "") return null;
  const id = parseInt(String(value), 10);
  if (!Number.isInteger(id) || id <= 0) return null;
  return id;
}

/**
 * Project Event authority onto compatibility caches:
 * - recruitments.lifecycle_state (ENUM projection)
 * - recruitment_extended.current_stage (event-type projection, best-effort)
 *
 * Event remains authoritative. These writes are caches only.
 */
async function projectRecruitmentStageFromEvent({ recruitmentId, eventType }) {
  const rid = parsePositiveId(recruitmentId);
  const type = normalizeEventType(eventType);
  if (!rid || !type || type === "unknown") {
    return { skipped: true, reason: "missing_ids_or_type" };
  }
  let lifecycleState;
  try {
    lifecycleState = mapEventStageToRecruitmentLifecycleState(type);
  } catch {
    return { skipped: true, reason: "unmapped_stage" };
  }
  try {
    const updated = await recruitmentRepository.patchRecruitment(rid, {
      lifecycle_state: lifecycleState
    });

    let enterpriseProjection = { skipped: true, reason: "not_attempted" };
    try {
      const enterpriseRepo = require("../../repositories/enterprise/recruitmentEnterprise.repository");
      const existing = await enterpriseRepo.getByRecruitmentId(rid, { includeDeleted: true });
      const previous =
        existing && existing.current_stage != null ? String(existing.current_stage) : null;
      await enterpriseRepo.upsertExtended(
        rid,
        {
          previous_stage: previous,
          current_stage: type,
          metadata: {
            ...((existing && existing.metadata) || {}),
            stageProjection: {
              source: "authoritative_event",
              eventType: type,
              lifecycle_state: lifecycleState,
              projectedAt: new Date().toISOString()
            }
          }
        },
        {
          author: "lifecycle_stage_projection",
          changeSummary: "Project authoritative event stage onto enterprise cache"
        }
      );
      enterpriseProjection = {
        skipped: false,
        current_stage: type,
        previous_stage: previous
      };
    } catch (enterpriseErr) {
      enterpriseProjection = {
        skipped: true,
        reason: enterpriseErr && enterpriseErr.message ? enterpriseErr.message : "enterprise_failed"
      };
      logger.warn("atomic-publish: enterprise stage projection skipped", {
        recruitmentId: rid,
        message: enterpriseProjection.reason
      });
    }

    return {
      skipped: false,
      lifecycle_state: lifecycleState,
      current_stage: type,
      authority: "event",
      enterpriseProjection,
      recruitment: updated
    };
  } catch (err) {
    logger.warn("atomic-publish: stage projection failed", {
      recruitmentId: rid,
      message: err && err.message ? err.message : String(err)
    });
    return { skipped: true, reason: err && err.message ? err.message : "stage_failed" };
  }
}

/**
 * Finalize lifecycle side-effects after a successful page write.
 * Failures are returned (not thrown) so the page remains published; callers
 * may surface warnings. Draft mark-published failure is critical for atomicity
 * of draft state — caller should treat result.ok === false as incomplete finalize.
 */
async function finalizeLifecyclePublish({
  savedPageId,
  publishedSlug,
  generatorDraftId = null,
  draftMarkedInTransaction = false,
  recruitmentId = null,
  recruitmentEventId = null,
  eventType = null,
  projectStage = true,
  author = "generator",
  audit = null
} = {}) {
  const result = {
    ok: true,
    draft: null,
    review: null,
    linkage: null,
    event: null,
    stage: null,
    errors: []
  };

  const pageId = parsePositiveId(savedPageId);
  const draftId = parsePositiveId(generatorDraftId);
  const rid = parsePositiveId(recruitmentId);
  let eid = parsePositiveId(recruitmentEventId);
  const slug = String(publishedSlug || "")
    .trim()
    .replace(/^\/+|\.html$/gi, "");

  if (draftId && draftMarkedInTransaction) {
    // The Manual Publish transaction already committed status=published with the page write.
    try {
      const marked = await generatorDraftService.getDraftById(draftId);
      result.draft = { skipped: false, markedInTransaction: true, draft: marked };
    } catch (err) {
      result.ok = false;
      result.errors.push({ step: "draft_reload_after_publish", message: err.message });
      logger.error("atomic-publish: published draft reload failed", {
        draftId,
        message: err && err.message ? err.message : String(err)
      });
    }
  } else if (draftId) {
    try {
      const existing = await generatorDraftService.getDraftById(draftId);
      if (existing && String(existing.status) === "published") {
        result.draft = { skipped: true, reason: "already_published", draft: existing };
      } else {
        const marked = await generatorDraftService.markDraftPublished(draftId, {
          publishedSlug: slug || existing?.slug_hint || null,
          publishedPageId: pageId
        });
        result.draft = { skipped: false, draft: marked };
        if (!rid && marked && marked.recruitment_id) {
          // prefer draft linkage when body omitted recruitment
        }
      }
    } catch (err) {
      result.ok = false;
      result.errors.push({ step: "draft_mark_published", message: err.message });
      logger.error("atomic-publish: draft mark-published failed", {
        draftId,
        message: err && err.message ? err.message : String(err)
      });
    }
  }

  if (draftId && result.draft && result.draft.draft) {
    const publishedDraft = result.draft.draft;
    try {
      const recruitmentReviewService = require("../../services/recruitmentReview.service");
      const synced = await recruitmentReviewService.markReviewItemsPublishedForDraft(draftId, {
        publishedSlug: publishedDraft.published_slug || slug || null,
        publishedPageId:
          publishedDraft.published_page_id != null ? publishedDraft.published_page_id : pageId,
        publishedAt: publishedDraft.published_at
          ? new Date(publishedDraft.published_at).toISOString()
          : null
      });
      result.review = {
        skipped: false,
        matched: synced.matched,
        updatedIds: synced.updated.map((row) => row.id)
      };
    } catch (err) {
      // Non-critical: the Review Queue also derives "published" from the linked draft status.
      result.review = { skipped: true, reason: "review_sync_failed", message: err.message };
      logger.warn("atomic-publish: review queue published transition failed", {
        draftId,
        message: err && err.message ? err.message : String(err)
      });
    }
  } else {
    result.review = { skipped: true, reason: "no_draft" };
  }

  let effectiveRecruitmentId = rid;
  if (!effectiveRecruitmentId && result.draft && result.draft.draft) {
    effectiveRecruitmentId = parsePositiveId(result.draft.draft.recruitment_id);
  }
  if (!eid && result.draft && result.draft.draft) {
    eid = parsePositiveId(result.draft.draft.recruitment_event_id);
  }

  if (pageId && effectiveRecruitmentId) {
    try {
      // Never moves a page that another recruitment owns; the audit actor is the publishing admin.
      const linked = await recruitmentPageLinkService.linkPage(
        {
          page_id: pageId,
          recruitment_id: effectiveRecruitmentId,
          recruitment_event_id: eid
        },
        {
          ...(audit || {}),
          actor: (audit && audit.actor) || author || "generator",
          workflow: "manual_publish.finalize",
          allowRebind: false
        }
      );
      result.linkage = { skipped: false, linked };
    } catch (err) {
      result.ok = false;
      result.errors.push({ step: "page_linkage", message: err.message });
      logger.warn("atomic-publish: page linkage failed", {
        pageId,
        recruitmentId: effectiveRecruitmentId,
        message: err && err.message ? err.message : String(err)
      });
    }
  } else {
    result.linkage = { skipped: true, reason: "no_recruitment_or_page" };
  }

  if (eid) {
    try {
      const event = await recruitmentEventService.getRecruitmentEvent(eid);
      if (event && String(event.status || "").toLowerCase() === "pending") {
        const updated = await recruitmentEventService.updateRecruitmentEvent(eid, {
          status: "active"
        });
        result.event = { skipped: false, activated: true, event: updated };
      } else if (event) {
        result.event = { skipped: false, activated: false, event };
      } else {
        result.event = { skipped: true, reason: "event_not_found" };
      }
    } catch (err) {
      result.ok = false;
      result.errors.push({ step: "event_activate", message: err.message });
      logger.warn("atomic-publish: event activate failed", {
        eventId: eid,
        message: err && err.message ? err.message : String(err)
      });
    }
  } else {
    result.event = { skipped: true, reason: "no_event" };
  }

  let stageType = eventType;
  if (!stageType && result.event && result.event.event) {
    stageType = result.event.event.event_type;
  }
  if (effectiveRecruitmentId && stageType && projectStage === false) {
    // A later stage is already authoritative (validated before publish); keep it.
    result.stage = { skipped: true, reason: "later_stage_active", eventType: normalizeEventType(stageType) };
  } else if (effectiveRecruitmentId && stageType) {
    result.stage = await projectRecruitmentStageFromEvent({
      recruitmentId: effectiveRecruitmentId,
      eventType: stageType
    });
    if (result.stage && result.stage.skipped === true && result.stage.reason !== "unmapped_stage") {
      // non-fatal for unmapped; other failures already logged
    }
  } else {
    result.stage = { skipped: true, reason: "no_stage_context" };
  }

  if (author) {
    /* author reserved for future audit enrichment */
  }

  result.repairNeeded = result.ok !== true;
  result.incomplete = result.ok !== true;
  if (result.repairNeeded) {
    result.repairHint =
      "Page write succeeded but lifecycle finalize is incomplete. Verify draft published status, page↔recruitment link, event activation, and stage projection. Do not re-publish blindly.";
    logger.warn("atomic-publish: repair needed after incomplete finalize", {
      pageId,
      draftId,
      recruitmentId: effectiveRecruitmentId,
      eventId: eid,
      errors: result.errors
    });
  }

  return result;
}

function isLifecycleUpdateEvent(eventType) {
  const type = normalizeEventType(eventType);
  return isDownstreamEvent(type) || type === "correction" || type === "exam_date";
}

function isAnnouncementCreateEvent(eventType) {
  return isAnnouncementEvent(eventType);
}

module.exports = {
  parsePositiveId,
  projectRecruitmentStageFromEvent,
  finalizeLifecyclePublish,
  isLifecycleUpdateEvent,
  isAnnouncementCreateEvent,
  getAuthoritativeRecruitmentStage,
  deriveAuthoritativeStageFromEvents,
  selectAuthoritativeEvent
};
