"use strict";

/**
 * Correct a recruitment that was published under the wrong stage.
 *
 * Uses the existing event lifecycle: a new event of the correct type becomes active,
 * the wrongly published event is superseded (never deleted), the canonical page is
 * relinked, the homepage section follows the corrected stage, and the previous page
 * is kept as a version. Cache is invalidated after commit so homepage sections refresh.
 */

const db = require("../config/db");
const logger = require("../utils/logger");
const recruitmentRepository = require("../repositories/recruitment.repository");
const recruitmentEventRepository = require("../repositories/recruitmentEvent.repository");
const recruitmentPageLinkRepository = require("../repositories/recruitmentPageLink.repository");
const pageVersionRepo = require("../repositories/pageVersion.repository");
const workspaceRepo = require("../repositories/recruitmentUpdateWorkspace.repository");
const associationAudit = require("./associationAudit.service");
const recruitmentPageLinkService = require("./recruitmentPageLink.service");
const pageRepository = require("../repositories/page.repository");
const { invalidatePageCaches } = require("./cache.services");
const stage = require("../lib/recruitment/stageCompatibility");
const { contentSha256 } = require("../lib/recruitment/combinedUpdateDraft");
const { compareEventsNewestFirst } = require("../lib/recruitment/authoritativeRecruitmentStage");
const { mapEventStageToRecruitmentLifecycleState } = require("../lib/recruitment/productionRuntime/mapEventStageToLifecycleState");
const { normalizeEventType } = require("../lib/recruitment/lifecycleSafety");
const pipeline = require("../../generator/pipeline/generatePage");
const { embedRelatedJobsInJobHtml } = require("../lib/relatedJobsEmbed");
const { getRelatedPagesForSlug } = require("./relatedPages.service");

function httpError(statusCode, code, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function positiveId(value, field) {
  const n = Number(String(value ?? "").trim());
  if (!Number.isInteger(n) || n <= 0) throw httpError(400, `invalid_${field}`, `${field} must be a positive integer`);
  return n;
}

function requireActor(audit) {
  if (!audit || !audit.actor) throw httpError(500, "association_audit_actor_missing", "Correcting a stage needs an authenticated actor");
  return audit;
}

function currentActiveEvent(events) {
  return (Array.isArray(events) ? events : [])
    .filter((e) => e && String(e.status || "").toLowerCase() === "active")
    .sort(compareEventsNewestFirst)[0] || null;
}

async function loadEvents(rid) {
  const listed = await recruitmentEventRepository.listRecruitmentEventsByRecruitmentId({ recruitment_id: rid, page: 1, limit: 100 });
  return listed && Array.isArray(listed.data) ? listed.data : [];
}

async function previewStageCorrection(recruitmentId) {
  const rid = positiveId(recruitmentId, "recruitment_id");
  const recruitment = await recruitmentRepository.getRecruitmentById(rid);
  if (!recruitment) throw httpError(404, "recruitment_not_found", "Recruitment not found");
  const resolution = await recruitmentPageLinkService.resolveCanonicalPublicPage(rid);
  const page = resolution && resolution.status === "unique" ? resolution.page : null;
  const events = await loadEvents(rid);
  const current = currentActiveEvent(events);
  const open = (await workspaceRepo.tableExists()) ? await workspaceRepo.findOpenByRecruitmentId(rid) : null;
  return {
    recruitment: { id: rid, title: recruitment.title || null },
    page: page
      ? { id: Number(page.id), slug: page.slug || null, title: page.title || null, status: page.status || null }
      : null,
    currentStage: current
      ? {
          eventId: Number(current.id),
          eventType: normalizeEventType(current.event_type),
          label: stage.eventTypeLabel(current.event_type),
          homepageSection: stage.homepageSectionForStage(current.event_type),
          homepageSectionLabel: stage.homepageSectionLabel(stage.homepageSectionForStage(current.event_type))
        }
      : null,
    openUpdate: open ? { id: open.id, eventType: open.eventType, status: open.status } : null,
    canCorrect: Boolean(page && current && !open)
  };
}

async function listStageCorrections(recruitmentId) {
  const rid = positiveId(recruitmentId, "recruitment_id");
  try {
    const [rows] = await db.query(
      `SELECT actor, created_at, detail_json
       FROM automation_audit_log
       WHERE entity_type = 'recruitment' AND entity_id = ? AND action = 'recruitment.stage.correct' AND status = 'success'
       ORDER BY id DESC
       LIMIT 30`,
      [rid]
    );
    return (rows || []).map((row) => {
      let detail = {};
      try {
        detail = row.detail_json ? JSON.parse(row.detail_json) : {};
      } catch {
        detail = {};
      }
      return {
        actor: row.actor || null,
        at: row.created_at || detail.at || null,
        reason: detail.reason || null,
        oldStage: detail.previous && detail.previous.eventType ? detail.previous.eventType : null,
        oldStageLabel: detail.previous && detail.previous.eventType ? stage.eventTypeLabel(detail.previous.eventType) : null,
        newStage: detail.next && detail.next.eventType ? detail.next.eventType : null,
        newStageLabel: detail.next && detail.next.eventType ? stage.eventTypeLabel(detail.next.eventType) : null,
        contentTitle: detail.contentTitle || null,
        homepageSection: detail.next && detail.next.homepageSection ? detail.next.homepageSection : null
      };
    });
  } catch (err) {
    if (err && (err.code === "ER_NO_SUCH_TABLE" || err.errno === 1146)) return [];
    throw err;
  }
}

async function rebuildPageHtml(page, status) {
  let html = await pipeline.buildJobHtml({
    title: page.title || "",
    text: page.raw_text || "",
    slug: page.slug,
    category: page.category || "",
    normalizedStatus: String(status || page.status || "latest job").toLowerCase(),
    postName: page.post_name != null ? String(page.post_name) : null,
    totalPosts: page.total_posts != null ? String(page.total_posts) : null,
    advertisementNo: page.advertisement_no != null ? String(page.advertisement_no) : null,
    department: page.department != null ? String(page.department) : null,
    state: page.state != null ? String(page.state) : null,
    qualification: page.qualification != null ? String(page.qualification) : null
  });
  try {
    const relatedItems = await getRelatedPagesForSlug(page.slug, 6);
    html = embedRelatedJobsInJobHtml(html, page.slug, relatedItems);
  } catch {
    /* related jobs are optional */
  }
  return html;
}

async function correctPublishedStage({ recruitmentId, eventType, reason, confirm, audit } = {}) {
  const rid = positiveId(recruitmentId, "recruitment_id");
  const type = normalizeEventType(eventType);
  if (!stage.isStageEventType(type))
    throw httpError(400, "invalid_event_type", `Choose a stage: ${stage.STAGE_EVENT_TYPES.map(stage.eventTypeLabel).join(", ")}`);
  if (confirm !== true) throw httpError(400, "correction_confirm_required", "Confirm the stage correction before it is applied. Nothing was changed.");
  const text = associationAudit.normalizeReason(reason, { required: true });
  const context = requireActor(audit);
  const recruitment = await recruitmentRepository.getRecruitmentById(rid);
  if (!recruitment) throw httpError(404, "recruitment_not_found", "Recruitment not found");

  const open = (await workspaceRepo.tableExists()) ? await workspaceRepo.findOpenByRecruitmentId(rid) : null;
  if (open)
    throw httpError(
      409,
      "pending_update_exists",
      `Recruitment #${rid} has pending update #${open.id}. Discard or publish it before correcting the stage. Nothing was changed.`
    );

  const resolution = await recruitmentPageLinkService.resolveCanonicalPublicPage(rid);
  if (!resolution || resolution.status !== "unique" || !resolution.page)
    throw httpError(409, "canonical_page_required", "Correct Stage needs this recruitment's published canonical page. Nothing was changed.");

  const pagePreview = await pageRepository.findAdminPageBySlug(resolution.page.slug);
  if (!pagePreview || Number(pagePreview.id) !== Number(resolution.page.id) || Number(pagePreview.recruitment_id) !== rid)
    throw httpError(409, "canonical_page_unavailable", "The recruitment's canonical page could not be read. Reload and try again. Nothing was changed.");
  const nextStatus = stage.homepageSectionForStage(type);
  const html = await rebuildPageHtml(pagePreview, nextStatus);
  const previewSha = contentSha256(pagePreview.raw_text || "");

  const workflowContext = { ...context, workflow: "recruitment.stage.correct", reason: text };
  const result = await associationAudit.runAuditedAssociationChange(
    {
      entityType: "recruitment",
      entityId: rid,
      action: "recruitment.stage.correct",
      context: workflowContext,
      requested: { eventType: type }
    },
    async (conn) => {
      if (!(await recruitmentRepository.findRecruitmentByIdForUpdate(conn, rid))) throw httpError(404, "recruitment_not_found", "Recruitment not found");
      const openNow = (await workspaceRepo.tableExists()) ? await workspaceRepo.findOpenByRecruitmentId(rid, { executor: conn, forUpdate: true }) : null;
      if (openNow)
        throw httpError(409, "pending_update_exists", `Recruitment #${rid} has pending update #${openNow.id}. Nothing was changed.`);

      const [pageRows] = await conn.query("SELECT * FROM pages WHERE id = ? AND deleted = 0 LIMIT 1 FOR UPDATE", [pagePreview.id]);
      const page = Array.isArray(pageRows) ? pageRows[0] : null;
      if (!page || Number(page.recruitment_id) !== rid || contentSha256(page.raw_text || "") !== previewSha)
        throw httpError(409, "canonical_page_changed", "The recruitment's page changed. Reload and try again. Nothing was changed.");

      const [eventRows] = await conn.query(
        "SELECT id, recruitment_id, event_type, sequence_order, status FROM recruitment_events WHERE recruitment_id = ? FOR UPDATE",
        [rid]
      );
      const events = Array.isArray(eventRows) ? eventRows : [];
      const current = currentActiveEvent(events);
      if (!current) throw httpError(409, "published_stage_required", "This recruitment has no published stage to correct. Nothing was changed.");
      const oldType = normalizeEventType(current.event_type);
      if (oldType === type)
        throw httpError(409, "stage_already_correct", `The published stage is already ${stage.eventTypeLabel(type)}. Nothing was changed.`);

      if (await pageVersionRepo.tableExists(conn)) {
        await pageVersionRepo.insertSnapshot(conn, {
          pageId: Number(page.id),
          recruitmentId: rid,
          reason: "stage_correction",
          slug: page.slug,
          title: page.title,
          pageStatus: page.status,
          rawText: page.raw_text,
          html: page.content,
          fields: { status: page.status, recruitment_event_id: page.recruitment_event_id },
          contentSha256: contentSha256(page.raw_text || ""),
          previousEventId: Number(current.id),
          previousEventType: oldType,
          replacedByEventType: type,
          contentPublishedAt: page.content_updated_at || page.updated_at || page.created_at || null,
          actor: context.actor,
          changeSummary: `Stage correction: ${stage.eventTypeLabel(oldType)} → ${stage.eventTypeLabel(type)}`
        });
      }

      const [inserted] = await conn.query(
        "INSERT INTO recruitment_events (recruitment_id, event_type, sequence_order, status) VALUES (?, ?, ?, 'pending')",
        [rid, type, stage.EVENT_SEQUENCE[type] || 0]
      );
      const newEventId = inserted && inserted.insertId != null ? Number(inserted.insertId) : 0;
      if (!newEventId) throw httpError(500, "stage_event_create_failed", "The corrected stage event could not be created. Nothing was changed.");

      await conn.query("UPDATE recruitment_events SET status = 'active' WHERE id = ? AND status = 'pending'", [newEventId]);

      const supersededIds = events
        .filter((e) => String(e.status || "").toLowerCase() === "active")
        .filter((e) => Number(e.id) !== newEventId)
        .filter((e) => {
          const sameType = normalizeEventType(e.event_type) === type;
          const wouldOutrank = compareEventsNewestFirst({ ...e, sequence_order: e.sequence_order }, { id: newEventId, sequence_order: stage.EVENT_SEQUENCE[type] || 0 }) < 0;
          return sameType || wouldOutrank || Number(e.id) === Number(current.id);
        })
        .map((e) => Number(e.id));
      if (supersededIds.length) {
        await conn.query(
          `UPDATE recruitment_events SET status = 'superseded' WHERE status = 'active' AND id IN (${supersededIds.map(() => "?").join(", ")})`,
          supersededIds
        );
      }

      const previous = { recruitmentId: rid, recruitmentEventId: page.recruitment_event_id != null ? Number(page.recruitment_event_id) : null };
      const next = { recruitmentId: rid, recruitmentEventId: newEventId };
      const n = await recruitmentPageLinkRepository.setPageLinkageGuarded(conn, Number(page.id), next, rid);
      if (n !== null && n !== 1) throw httpError(409, "page_linkage_failed", "The page could not be linked to the corrected stage. Nothing was changed.");

      await conn.query("UPDATE pages SET status = ?, content = ?, content_updated_at = NOW() WHERE id = ? AND deleted = 0", [
        nextStatus,
        html,
        page.id
      ]);

      let lifecycleState = null;
      try {
        lifecycleState = mapEventStageToRecruitmentLifecycleState(type);
      } catch {
        lifecycleState = null;
      }
      if (lifecycleState) await conn.query("UPDATE recruitments SET lifecycle_state = ? WHERE id = ?", [lifecycleState, rid]);

      await associationAudit.recordAssociationChange(conn, {
        entityType: "recruitment",
        entityId: rid,
        action: "recruitment.stage.correct",
        previous: {
          eventId: Number(current.id),
          eventType: oldType,
          homepageSection: page.status || null
        },
        next: {
          eventId: newEventId,
          eventType: type,
          homepageSection: nextStatus
        },
        reason: text,
        context: workflowContext,
        extra: {
          contentTitle: page.title || null,
          contentSlug: page.slug || null,
          supersededEventIds: supersededIds,
          pageId: Number(page.id)
        }
      });

      return {
        recruitmentId: rid,
        pageId: Number(page.id),
        slug: page.slug,
        title: page.title || null,
        oldStage: { eventId: Number(current.id), eventType: oldType, label: stage.eventTypeLabel(oldType) },
        newStage: { eventId: newEventId, eventType: type, label: stage.eventTypeLabel(type) },
        homepageSection: nextStatus,
        homepageSectionLabel: stage.homepageSectionLabel(nextStatus),
        supersededEventIds: supersededIds,
        lifecycleState
      };
    }
  );

  try {
    await pipeline.writeJobHtmlFileAtomic(result.slug, html);
  } catch (err) {
    logger.error("stage-correction: page committed but HTML file not replaced", {
      slug: result.slug,
      message: err && err.message ? err.message : String(err)
    });
    result.htmlWriteFailed = true;
  }
  await invalidatePageCaches([result.slug]).catch(() => {});
  require("./sitemapRefresh.service").requestSitemapRefresh("stage_correction", {
    eventType: "updated",
    slug: result.slug,
    pageKind: "recruitment",
    notifyGoogle: true
  });
  return result;
}

module.exports = {
  previewStageCorrection,
  listStageCorrections,
  correctPublishedStage
};
