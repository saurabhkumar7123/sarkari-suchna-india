"use strict";

/**
 * Combined Update Draft (recruitment update workspace).
 *
 * One recruitment = one canonical public page. A new stage (Admit Card, Answer Key, Result …) is
 * prepared in ONE temporary workspace that links:
 *   recruitment  → the permanent identity record
 *   pending event → the stage, created `pending`; it becomes `active` (and an older event of the
 *                   same type `superseded`) only inside the Manual Publish transaction
 *   draft        → THE recruitment's generator_drafts row (one recruitment = one draft), bound to
 *                   the recruitment + the new event, holding the full page (existing published
 *                   content + the new stage) for editing and preview
 * The first stage creates the recruitment's draft; every later stage reopens that same draft (the
 * earlier stages stay as history: their workspaces, page versions and `payload.stageHistory`).
 * At most one open workspace exists per recruitment (UNIQUE key in MySQL). Starting the same stage
 * again resumes it; another stage is refused with a conflict that names the open workspace.
 *
 * Every start runs in one DB transaction (event + draft + association audit + workspace). If any
 * step fails nothing is written: the live page and the current active stage stay as they were.
 * Never publishes. Never deletes drafts.
 */

const logger = require("../utils/logger");
const workspaceRepo = require("../repositories/recruitmentUpdateWorkspace.repository");
const generatorDraftRepository = require("../repositories/generatorDraft.repository");
const recruitmentRepository = require("../repositories/recruitment.repository");
const recruitmentEventRepository = require("../repositories/recruitmentEvent.repository");
const pageRepository = require("../repositories/page.repository");
const associationAudit = require("./associationAudit.service");
const { MAX_GENERATOR_DRAFTS } = require("../config/generatorDrafts");
const stage = require("../lib/recruitment/stageCompatibility");
const { buildCombinedStageDraftText, contentSha256 } = require("../lib/recruitment/combinedUpdateDraft");
const { normalizeEventType, isAnnouncementEvent } = require("../lib/recruitment/lifecycleSafety");

const SOURCES = Object.freeze([
  "recruitment_detail",
  "manual_update",
  "manual_workbench",
  "template_builder",
  "draft_templates",
  "generator",
  "review_center"
]);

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

function parseStageType(value) {
  const type = normalizeEventType(value);
  if (!stage.isStageEventType(type))
    throw httpError(400, "invalid_event_type", `Choose a stage: ${stage.STAGE_EVENT_TYPES.map(stage.eventTypeLabel).join(", ")}`);
  return type;
}

function requireActor(audit) {
  if (!audit || !audit.actor)
    throw httpError(500, "association_audit_actor_missing", "Starting a recruitment update needs an authenticated actor");
  return audit;
}

async function assertStoreReady() {
  if (!(await workspaceRepo.tableExists()))
    throw httpError(
      503,
      "update_workspace_store_unavailable",
      "Combined Update Drafts need db/migrations/2026-11-04-recruitment-unified-publish.sql (not applied). Nothing was created."
    );
}

function normalizeSource(source) {
  return SOURCES.includes(source) ? source : "recruitment_detail";
}

function hrefsFor(ws) {
  return {
    generatorHref: ws.draftId ? `/generator?draftId=${encodeURIComponent(ws.draftId)}` : null,
    recruitmentHref: `/admin/recruitments?recruitment_id=${encodeURIComponent(ws.recruitmentId)}`
  };
}

function describe(ws) {
  if (!ws) return null;
  return { ...ws, eventLabel: stage.eventTypeLabel(ws.eventType), ...hrefsFor(ws) };
}

function pendingUpdateConflict(open) {
  return httpError(
    409,
    "pending_update_exists",
    `Recruitment #${open.recruitmentId} already has a pending ${stage.eventTypeLabel(open.eventType)} update (#${open.id}, ${open.status.replace(/_/g, " ")}). Continue it, or discard it before starting another stage. Nothing was created.`,
    { pendingUpdate: describe(open) }
  );
}

/** Generator form values of the existing page, so Manual Publish keeps its placement and fields. */
function pageFormFields(page, status) {
  if (!page) return {};
  let badges = [];
  try {
    const parsed = typeof page.badges === "string" ? JSON.parse(page.badges) : page.badges;
    if (Array.isArray(parsed)) badges = parsed;
  } catch {
    badges = [];
  }
  const pad = (n) => String(n).padStart(2, "0");
  const localDate = (d) => {
    const date = d instanceof Date ? d : new Date(d);
    return Number.isNaN(date.getTime()) ? "" : `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  };
  const localDateTime = (d) => {
    const date = d instanceof Date ? d : new Date(d);
    return Number.isNaN(date.getTime()) ? "" : `${localDate(date)}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  };
  return {
    post_name: page.post_name || "",
    total_posts: page.total_posts || "",
    advertisement_no: page.advertisement_no || "",
    category: page.category || "",
    structuredQualification: page.qualification || "",
    structuredState: page.state || "",
    structuredDepartment: page.department || "",
    breaking: Number(page.breaking) === 1,
    breakingOrder: page.breaking_order != null ? Number(page.breaking_order) : 0,
    eventTime: page.event_time ? localDateTime(page.event_time) : "",
    smallBoxSlot: page.small_box_slot != null ? Number(page.small_box_slot) : "",
    badges,
    ...(status === "latest job" && page.last_date ? { lastDate: localDate(page.last_date) } : {})
  };
}

function slugOf(value) {
  return String(value || "")
    .trim()
    .replace(/^\/+|\.html$/gi, "");
}

function canonicalPageInTrash(recruitmentId, trashed) {
  return httpError(
    409,
    "canonical_page_in_trash",
    `The canonical page of recruitment #${recruitmentId} (/${trashed[0].slug}) is in Trash. Restore it in Recruitment Details → Canonical Page first; a second page is never created for the recruitment. Nothing was created.`
  );
}

/** Under the recruitment row lock: a page-less start is refused while the canonical page is in Trash. */
async function assertNoTrashedCanonicalPage(conn, recruitmentId) {
  const recruitmentPageLinkService = require("./recruitmentPageLink.service");
  const trashed = await recruitmentPageLinkService.findTrashedRecruitmentPages(recruitmentId, conn);
  if (trashed.length) throw canonicalPageInTrash(recruitmentId, trashed);
}

/** Canonical page of the recruitment for a stage start; refuses ambiguous / missing / trashed pages. */
async function loadCanonicalPage(recruitmentId, eventType) {
  const recruitmentPageLinkService = require("./recruitmentPageLink.service");
  const resolution = await recruitmentPageLinkService.resolveCanonicalPublicPage(recruitmentId);
  if (resolution.status === "ambiguous")
    throw httpError(409, "ambiguous_pages", resolution.message || "This recruitment has more than one linked page. Resolve page linkage first.");
  if (resolution.status === "none") {
    const trashed = await recruitmentPageLinkService.findTrashedRecruitmentPages(recruitmentId);
    if (trashed.length) throw canonicalPageInTrash(recruitmentId, trashed);
    if (!isAnnouncementEvent(eventType))
      throw httpError(
        409,
        "missing_canonical_page",
        `A ${stage.eventTypeLabel(eventType)} update needs the recruitment's published page. Publish the first Notification from this recruitment's draft (Generator → Manual Publish) before adding stages.`
      );
    return { resolution, page: null };
  }
  const page = await pageRepository.findAdminPageBySlug(resolution.page.slug);
  if (!page || Number(page.id) !== Number(resolution.page.id))
    throw httpError(409, "canonical_page_unavailable", "The recruitment's canonical page could not be read. Reload and try again.");
  return { resolution, page };
}

function draftTitleFor({ page, recruitment, title, eventType }) {
  if (page && page.title) return String(page.title);
  const { buildEventDraftTitle } = require("../lib/recruitment/preparationPipeline/updateMergeContext");
  return String(title || buildEventDraftTitle(recruitment.title, eventType) || recruitment.title || "Recruitment update").slice(0, 500);
}

function buildPayload({ recruitment, page, resolution, eventType, eventId, title, combinedText, extraPayload }) {
  const { buildUpdateMergeContext } = require("../lib/recruitment/preparationPipeline/updateMergeContext");
  const status = stage.EVENT_PAGE_STATUS[eventType] || (page && page.status ? String(page.status) : isAnnouncementEvent(eventType) ? "latest job" : "");
  const extras = extraPayload && typeof extraPayload === "object" ? { ...extraPayload } : {};
  for (const key of ["mergeContext", "mergeApplied", "generatorMode", "origin", "updateId", "update_id", "draftSource", "templateExtraction", "creationOrigin", "aiConversions", "draftReview", "recruitment_id", "recruitmentId", "recruitment_event_id", "recruitmentEventId", "event_type", "eventType"])
    delete extras[key];
  return {
    ...extras,
    title: draftTitleFor({ page, recruitment, title, eventType }),
    data: combinedText,
    status,
    pageUrl: page ? `/${slugOf(page.slug)}` : extras.pageUrl || "",
    ...pageFormFields(page, status),
    origin: "manual_update",
    creationOrigin: require("../lib/recruitment/draftCreation").buildCreationOrigin({ method: "manual", channel: "manual_update", evidence: "combined_update.start" }),
    generatorMode: page ? "UPDATE" : "CREATE",
    mergeApplied: Boolean(page),
    mergeContext: buildUpdateMergeContext({
      recruitment: { id: Number(recruitment.id), title: recruitment.title || null },
      eventType,
      event: { id: eventId, event_type: eventType },
      linkedPages: resolution.pages || (resolution.page ? [resolution.page] : []),
      existingPageContent: page ? page.raw_text : null,
      existingPageVersion: page ? contentSha256(page.raw_text || "") : null
    })
  };
}

async function lockPageRow(conn, pageId) {
  const [rows] = await conn.query("SELECT id, slug, raw_text, recruitment_id, deleted FROM pages WHERE id = ? LIMIT 1 FOR UPDATE", [pageId]);
  return Array.isArray(rows) ? rows[0] || null : null;
}

async function insertPendingEvent(conn, recruitmentId, eventType) {
  const [result] = await conn.query(
    "INSERT INTO recruitment_events (recruitment_id, event_type, sequence_order, status) VALUES (?, ?, ?, 'pending')",
    [recruitmentId, eventType, stage.EVENT_SEQUENCE[eventType] || 0]
  );
  const id = result && result.insertId != null ? Number(result.insertId) : null;
  if (!id) throw httpError(500, "stage_event_create_failed", "The stage event could not be created. Nothing was created.");
  return id;
}

const STAGE_HISTORY_LIMIT = 50;

function singleDraftSchemaMissing(draftId) {
  return httpError(
    503,
    "single_draft_schema_missing",
    `Draft #${draftId} is this recruitment's draft and already holds an earlier stage. Adding the next stage to the same draft needs db/migrations/2026-11-07-recruitment-single-draft.sql (not applied). A second draft is never created. Nothing was created.`
  );
}

function unregisteredRecruitmentDraft(rid, draftId) {
  return httpError(
    409,
    "recruitment_draft_unregistered",
    `Draft #${draftId} is recruitment #${rid}'s draft and holds unpublished work that is not a recruitment update yet. Open it in the Generator and use “Register as recruitment update” (or publish / detach it) before adding another stage. Its content was not changed and no second draft was created.`,
    { recruitmentDraftId: draftId, generatorHref: `/generator?draftId=${encodeURIComponent(draftId)}` }
  );
}

/**
 * Under the recruitment row lock: lock the recruitment's draft for the next stage. It can take a
 * new stage when it is published, or when its latest update was closed (discarded). An open draft
 * that never was an update is someone's unpublished work and is not overwritten (`unregistered`).
 */
async function lockRecruitmentDraftForStage(conn, rid, draftId) {
  const draft = await generatorDraftRepository.findByIdForUpdate(conn, draftId);
  if (!draft || Number(draft.recruitment_id) !== rid)
    throw httpError(409, "recruitment_draft_changed", `Recruitment #${rid}'s draft changed meanwhile. Reload and try again. Nothing was created.`);
  const latest = await workspaceRepo.findByDraftId(draftId, { executor: conn, forUpdate: true });
  if (latest && latest.open) throw pendingUpdateConflict(latest);
  const published = String(draft.status) === "published";
  if (!published && !latest) return { draft, latest: null, unregistered: true };
  if (!(await workspaceRepo.singleDraftSchemaReady(conn))) throw singleDraftSchemaMissing(draftId);
  return { draft, latest, unregistered: false };
}

/** The stage the draft held until now, appended to `payload.stageHistory` before it is replaced. */
function withStageHistory(nextPayload, { draft, latest }) {
  const prev = draft && draft.payload && typeof draft.payload === "object" ? draft.payload : {};
  const history = Array.isArray(prev.stageHistory) ? prev.stageHistory.slice(-(STAGE_HISTORY_LIMIT - 1)) : [];
  const record = prev.publishRecord && typeof prev.publishRecord === "object" ? prev.publishRecord : null;
  const published = String(draft.status) === "published";
  history.push({
    recruitmentEventId: draft.recruitment_event_id != null ? Number(draft.recruitment_event_id) : null,
    eventType: latest ? latest.eventType : record && record.eventType ? record.eventType : null,
    workspaceId: latest ? latest.id : null,
    outcome: published ? "published" : latest ? latest.status : "draft",
    publishedAt: published ? draft.published_at || null : null,
    publishedSlug: published ? draft.published_slug || null : null,
    publishedPageId: published && draft.published_page_id != null ? Number(draft.published_page_id) : null,
    publishedPageVersionId: latest && latest.publishedPageVersionId ? latest.publishedPageVersionId : null,
    title: draft.title || null,
    contentSha256: contentSha256(String(prev.data ?? prev.content ?? prev.text ?? "")),
    publishRecord: record,
    closedAt: new Date().toISOString()
  });
  return { ...nextPayload, stageHistory: history };
}

async function loadResumable(open) {
  const draft = open.draftId ? await generatorDraftRepository.findById(open.draftId) : null;
  return { resumed: true, workspace: describe(open), draft, recruitmentEventId: open.recruitmentEventId };
}

/**
 * Start (or resume) the Combined Update Draft of a stage.
 * @param {{ recruitmentId, eventType, title?, updateText?, extraPayload?, source?, audit, resume? }} input
 */
async function startStageUpdate({ recruitmentId, eventType, title = null, updateText = null, extraPayload = null, source, audit, resume = true } = {}) {
  await assertStoreReady();
  const rid = positiveId(recruitmentId, "recruitment_id");
  const type = parseStageType(eventType);
  const context = requireActor(audit);
  const recruitment = await recruitmentRepository.getRecruitmentById(rid);
  if (!recruitment) throw httpError(404, "recruitment_not_found", "Recruitment not found");

  const open = await workspaceRepo.findOpenByRecruitmentId(rid);
  if (open) {
    if (resume && open.eventType === type) return loadResumable(open);
    throw pendingUpdateConflict(open);
  }

  const { resolution, page } = await loadCanonicalPage(rid, type);
  const existingText = page ? String(page.raw_text || "") : "";
  const combined = buildCombinedStageDraftText({ existingText, eventType: type, updateText });
  if (!combined.text.trim() && !page)
    throw httpError(400, "update_content_required", "A first Notification without a published page needs the notification content.");
  if (page && combined.mergedUpdate && combined.text === buildCombinedStageDraftText({ existingText, eventType: type }).text)
    throw httpError(
      400,
      "update_content_not_merged",
      "The content added nothing to the live page. Send it as [Section: Name] blocks (for example [Section: Important Dates] with “Label : value” rows) so it can be merged. Nothing was created."
    );

  if ((await generatorDraftRepository.countByStatus("draft", { excludeDiscardedUpdates: true })) >= MAX_GENERATOR_DRAFTS)
    throw httpError(409, "draft_limit_reached", `Draft limit reached (${MAX_GENERATOR_DRAFTS}). Publish or delete an old draft first. Nothing was created.`);

  const workflowContext = { ...context, workflow: "combined_update.start", reason: undefined };
  const created = await associationAudit.runAuditedAssociationChange(
    { entityType: "generator_draft", entityId: null, action: "draft.recruitment.create_bound", context: workflowContext, requested: { recruitmentId: rid } },
    async (conn) => {
      const lockedRecruitment = await recruitmentRepository.findRecruitmentByIdForUpdate(conn, rid);
      if (!lockedRecruitment) throw httpError(404, "recruitment_not_found", "Recruitment not found");
      const openNow = await workspaceRepo.findOpenByRecruitmentId(rid, { executor: conn, forUpdate: true });
      if (openNow) throw pendingUpdateConflict(openNow);
      if (page) {
        const lockedPage = await lockPageRow(conn, page.id);
        if (
          !lockedPage ||
          Number(lockedPage.deleted) === 1 ||
          Number(lockedPage.recruitment_id) !== rid ||
          contentSha256(lockedPage.raw_text || "") !== combined.baseContentSha256
        )
          throw httpError(409, "canonical_page_changed", "The recruitment's page changed while the update was being prepared. Try again. Nothing was created.");
      } else {
        await assertNoTrashedCanonicalPage(conn, rid);
      }
      // One recruitment = one draft: a later stage reopens the recruitment's draft, never a new row.
      const reuseDraftId = await generatorDraftRepository.findRecruitmentDraftId(rid, { executor: conn, forUpdate: true });
      const reuse = reuseDraftId ? await lockRecruitmentDraftForStage(conn, rid, reuseDraftId) : null;
      if (reuse && reuse.unregistered) throw unregisteredRecruitmentDraft(rid, reuseDraftId);
      const eventId = await insertPendingEvent(conn, rid, type);
      const payload = buildPayload({ recruitment, page, resolution, eventType: type, eventId, title, combinedText: combined.text, extraPayload });
      let draftId;
      if (reuse) {
        draftId = reuseDraftId;
        const reopened = await generatorDraftRepository.reopenDraftForStage(conn, draftId, {
          title: payload.title,
          slugHint: page ? slugOf(page.slug) : reuse.draft.slug_hint || null,
          payload: withStageHistory(payload, reuse),
          recruitmentId: rid,
          recruitmentEventId: eventId
        });
        if (!reopened) throw httpError(409, "recruitment_draft_changed", `Recruitment #${rid}'s draft #${draftId} changed meanwhile. Reload and try again. Nothing was created.`);
      } else {
        draftId = await generatorDraftRepository.insertDraft({
          title: payload.title,
          slugHint: page ? slugOf(page.slug) : null,
          payload,
          recruitmentId: rid,
          recruitmentEventId: eventId,
          withRecruitmentLinkage: true,
          quota: MAX_GENERATOR_DRAFTS,
          conn
        });
        if (!draftId) throw httpError(500, "draft_create_failed", "The update draft could not be created. Nothing was created.");
      }
      const workspaceId = await workspaceRepo.insertWorkspace(conn, {
        recruitmentId: rid,
        recruitmentEventId: eventId,
        draftId,
        eventType: type,
        mode: "combined",
        source: normalizeSource(source),
        basePageId: page ? Number(page.id) : null,
        basePageSlug: page ? slugOf(page.slug) : null,
        baseContentSha256: page ? combined.baseContentSha256 : null,
        actor: context.actor
      });
      if (reuse) await generatorDraftRepository.assertDraftQuotaInTransaction(conn, MAX_GENERATOR_DRAFTS);
      await associationAudit.recordAssociationChange(conn, {
        entityType: "generator_draft",
        entityId: draftId,
        action: reuse ? "draft.recruitment.stage_reuse" : "draft.recruitment.create_bound",
        previous: reuse ? associationAudit.associationOf(reuse.draft) : { recruitmentId: null, recruitmentEventId: null },
        next: { recruitmentId: rid, recruitmentEventId: eventId },
        reason: null,
        context: workflowContext,
        extra: {
          workspaceId,
          eventType: type,
          eventStatus: "pending",
          source: normalizeSource(source),
          basePageId: page ? Number(page.id) : null,
          ...(reuse ? { reusedDraft: true, previousDraftStatus: reuse.draft.status, previousWorkspaceId: reuse.latest ? reuse.latest.id : null } : {})
        }
      });
      return { workspaceId, draftId, eventId, reusedDraft: Boolean(reuse) };
    }
  );

  const workspace = await workspaceRepo.findById(created.workspaceId);
  const draft = await generatorDraftRepository.findById(created.draftId);
  logger.info("combined-update: workspace started", {
    recruitmentId: rid,
    workspaceId: created.workspaceId,
    draftId: created.draftId,
    eventId: created.eventId,
    eventType: type,
    reusedDraft: created.reusedDraft,
    addedRows: combined.addedRows.length
  });
  return {
    resumed: false,
    reusedDraft: created.reusedDraft,
    workspace: describe(workspace),
    draft,
    recruitmentEventId: created.eventId,
    addedRows: combined.addedRows,
    mergedUpdate: combined.mergedUpdate
  };
}

/**
 * Bind an existing unpublished draft (Manual Workbench / Template Builder) to a recruitment and a
 * NEW pending stage event, and register it as the recruitment's open update (delta mode: the draft
 * holds the update; Combined Preview and Manual Publish merge it onto the live page).
 * One recruitment = one draft: when the recruitment already has its draft and this draft is not
 * bound yet, the content is moved into the recruitment's draft (reopened for the stage) and this
 * draft stays unbound and unchanged (`transferredFromDraftId`).
 */
async function attachDraftToStage({ draftId, recruitmentId, eventType, source = "manual_workbench", audit, reason = null } = {}) {
  await assertStoreReady();
  const did = positiveId(draftId, "draft_id");
  const rid = positiveId(recruitmentId, "recruitment_id");
  const type = parseStageType(eventType);
  const context = requireActor(audit);
  const draft = await generatorDraftRepository.findById(did);
  if (!draft) throw httpError(404, "draft_not_found", "Draft not found");
  if (String(draft.status) !== "draft") throw httpError(409, "draft_already_published", "Published drafts are history and cannot be bound to a stage.");
  const compat = stage.evaluateDraftStageCompatibility(draft.payload, type);
  if (!compat.ok) throw httpError(409, compat.code, compat.message.replace(/ Nothing was published\.$/, " Nothing was changed."));

  const open = await workspaceRepo.findOpenByRecruitmentId(rid);
  if (open && open.draftId === did && open.eventType === type) return { resumed: true, workspace: describe(open), draft };
  if (open) throw pendingUpdateConflict(open);

  const { page } = await loadCanonicalPage(rid, type);
  const workflowContext = { ...context, workflow: `combined_update.attach.${normalizeSource(source)}`, reason: reason || undefined };
  const created = await associationAudit.runAuditedAssociationChange(
    { entityType: "generator_draft", entityId: did, action: "draft.recruitment.stage_bind", context: workflowContext, requested: { recruitmentId: rid } },
    async (conn) => {
      if (!(await recruitmentRepository.findRecruitmentByIdForUpdate(conn, rid))) throw httpError(404, "recruitment_not_found", "Recruitment not found");
      const openNow = await workspaceRepo.findOpenByRecruitmentId(rid, { executor: conn, forUpdate: true });
      if (openNow) throw pendingUpdateConflict(openNow);
      const lockedDraft = await generatorDraftRepository.findByIdForUpdate(conn, did);
      if (!lockedDraft || String(lockedDraft.status) !== "draft") throw httpError(409, "draft_not_open", "The draft is no longer an open draft. Nothing was changed.");
      const previous = associationAudit.associationOf(lockedDraft);
      if (previous.recruitmentId != null && previous.recruitmentId !== rid)
        throw httpError(409, "draft_recruitment_rebind_not_allowed", `Draft #${did} is bound to recruitment #${previous.recruitmentId}. A draft keeps its recruitment (one recruitment keeps one draft). Nothing was changed.`);
      const recruitmentDraftId =
        previous.recruitmentId == null ? await generatorDraftRepository.findRecruitmentDraftId(rid, { executor: conn, excludeDraftId: did, forUpdate: true }) : null;
      if (recruitmentDraftId) return transferIntoRecruitmentDraft(conn, { rid, type, page, source, context, workflowContext, reason, sourceDraft: lockedDraft, recruitmentDraftId });
      const existingWs = await workspaceRepo.findByDraftId(did, { executor: conn, forUpdate: true });
      if (existingWs) throw httpError(409, "draft_has_update_workspace", `Draft #${did} already belongs to update #${existingWs.id} (${existingWs.status}). Nothing was changed.`);
      // A draft already bound to a stage event (Needs Matching / earlier binding) becomes an update only
      // when that event is this recruitment's pending, unclaimed event of the chosen stage.
      let adoptedEventId = null;
      if (previous.recruitmentEventId != null) {
        const ev = await recruitmentEventRepository.findRecruitmentEventByIdForUpdate(conn, previous.recruitmentEventId);
        const claimed = ev ? await workspaceRepo.findByEventId(Number(ev.id), { executor: conn, forUpdate: true }) : null;
        if (!ev || Number(ev.recruitment_id) !== rid || String(ev.status) !== "pending" || normalizeEventType(ev.event_type) !== type || claimed)
          throw httpError(
            409,
            "draft_already_bound_to_event",
            `Draft #${did} is bound to stage event #${previous.recruitmentEventId}${ev ? ` (${stage.eventTypeLabel(ev.event_type)}, ${ev.status}${claimed ? `, update #${claimed.id}` : ""})` : ""}, which cannot become this ${stage.eventTypeLabel(type)} update. Clear the stage event in the Generator (Recruitment event → None, keep the recruitment) and save, then bind the stage again. Nothing was changed.`
          );
        adoptedEventId = Number(ev.id);
      }
      let baseSha = null;
      if (page) {
        const lockedPage = await lockPageRow(conn, page.id);
        if (!lockedPage || Number(lockedPage.deleted) === 1 || Number(lockedPage.recruitment_id) !== rid)
          throw httpError(409, "canonical_page_changed", "The recruitment's page changed. Try again. Nothing was changed.");
        baseSha = contentSha256(lockedPage.raw_text || "");
      } else {
        await assertNoTrashedCanonicalPage(conn, rid);
      }
      const eventId = adoptedEventId || (await insertPendingEvent(conn, rid, type));
      const next = { recruitmentId: rid, recruitmentEventId: eventId };
      if (!adoptedEventId && !(await generatorDraftRepository.updateDraftLinkage(did, next, conn)))
        throw httpError(409, "draft_not_open", "The draft is no longer an open draft. Nothing was changed.");
      const workspaceId = await workspaceRepo.insertWorkspace(conn, {
        recruitmentId: rid,
        recruitmentEventId: eventId,
        draftId: did,
        eventType: type,
        mode: "delta",
        source: normalizeSource(source),
        basePageId: page ? Number(page.id) : null,
        basePageSlug: page ? slugOf(page.slug) : null,
        baseContentSha256: baseSha,
        actor: context.actor
      });
      await associationAudit.recordAssociationChange(conn, {
        entityType: "generator_draft",
        entityId: did,
        action: previous.recruitmentId == null ? "draft.recruitment.stage_bind" : "draft.recruitment.event_bind",
        previous,
        next,
        reason: associationAudit.normalizeReason(reason || undefined),
        context: workflowContext,
        extra: { workspaceId, eventType: type, eventStatus: "pending", source: normalizeSource(source), adoptedExistingEvent: Boolean(adoptedEventId) }
      });
      return { workspaceId, eventId, draftId: did, transferredFromDraftId: null };
    }
  );
  return {
    resumed: false,
    workspace: describe(await workspaceRepo.findById(created.workspaceId)),
    draft: await generatorDraftRepository.findById(created.draftId),
    recruitmentEventId: created.eventId,
    transferredFromDraftId: created.transferredFromDraftId
  };
}

/**
 * attachDraftToStage for a recruitment that already has its draft (inside the same transaction,
 * recruitment + source draft locked): the recruitment's draft takes the source draft's content as
 * this stage's update. The source draft is not modified.
 */
async function transferIntoRecruitmentDraft(conn, { rid, type, page, source, context, workflowContext, reason, sourceDraft, recruitmentDraftId }) {
  const target = await lockRecruitmentDraftForStage(conn, rid, recruitmentDraftId);
  if (target.unregistered) throw unregisteredRecruitmentDraft(rid, recruitmentDraftId);
  let baseSha = null;
  if (page) {
    const lockedPage = await lockPageRow(conn, page.id);
    if (!lockedPage || Number(lockedPage.deleted) === 1 || Number(lockedPage.recruitment_id) !== rid)
      throw httpError(409, "canonical_page_changed", "The recruitment's page changed. Try again. Nothing was changed.");
    baseSha = contentSha256(lockedPage.raw_text || "");
  } else {
    await assertNoTrashedCanonicalPage(conn, rid);
  }
  const eventId = await insertPendingEvent(conn, rid, type);
  const sourcePayload = sourceDraft.payload && typeof sourceDraft.payload === "object" ? sourceDraft.payload : {};
  const reopened = await generatorDraftRepository.reopenDraftForStage(conn, recruitmentDraftId, {
    title: sourceDraft.title,
    slugHint: sourceDraft.slug_hint || target.draft.slug_hint || null,
    payload: withStageHistory({ ...sourcePayload }, target),
    recruitmentId: rid,
    recruitmentEventId: eventId
  });
  if (!reopened) throw httpError(409, "recruitment_draft_changed", `Recruitment #${rid}'s draft #${recruitmentDraftId} changed meanwhile. Reload and try again. Nothing was changed.`);
  const workspaceId = await workspaceRepo.insertWorkspace(conn, {
    recruitmentId: rid,
    recruitmentEventId: eventId,
    draftId: recruitmentDraftId,
    eventType: type,
    mode: "delta",
    source: normalizeSource(source),
    basePageId: page ? Number(page.id) : null,
    basePageSlug: page ? slugOf(page.slug) : null,
    baseContentSha256: baseSha,
    actor: context.actor
  });
  await generatorDraftRepository.assertDraftQuotaInTransaction(conn, MAX_GENERATOR_DRAFTS);
  await associationAudit.recordAssociationChange(conn, {
    entityType: "generator_draft",
    entityId: recruitmentDraftId,
    action: "draft.recruitment.stage_transfer",
    previous: associationAudit.associationOf(target.draft),
    next: { recruitmentId: rid, recruitmentEventId: eventId },
    reason: associationAudit.normalizeReason(reason || undefined),
    context: workflowContext,
    extra: {
      workspaceId,
      eventType: type,
      eventStatus: "pending",
      source: normalizeSource(source),
      transferredFromDraftId: Number(sourceDraft.id),
      previousDraftStatus: target.draft.status,
      previousWorkspaceId: target.latest ? target.latest.id : null
    }
  });
  return { workspaceId, eventId, draftId: recruitmentDraftId, transferredFromDraftId: Number(sourceDraft.id) };
}

async function getWorkspace(id) {
  await assertStoreReady();
  const ws = await workspaceRepo.findById(positiveId(id, "workspace_id"));
  if (!ws) throw httpError(404, "update_workspace_not_found", "Pending update not found");
  return describe(ws);
}

/** Workspace of a draft, or null (also null when the store is not migrated yet). */
async function findForDraft(draftId) {
  if (!(await workspaceRepo.tableExists())) return null;
  return describe(await workspaceRepo.findByDraftId(positiveId(draftId, "draft_id")));
}

async function getOpenForRecruitment(recruitmentId) {
  if (!(await workspaceRepo.tableExists())) return null;
  return describe(await workspaceRepo.findOpenByRecruitmentId(positiveId(recruitmentId, "recruitment_id")));
}

async function eventNumbersFor(recruitmentId) {
  try {
    return await recruitmentEventRepository.eventNumbersByRecruitmentId(recruitmentId);
  } catch (err) {
    logger.warn("combined-update: event numbers unavailable", { recruitmentId, message: err && err.message });
    return new Map();
  }
}

async function listForRecruitment(recruitmentId, { limit } = {}) {
  if (!(await workspaceRepo.tableExists())) return { storeReady: false, open: null, history: [] };
  const rid = positiveId(recruitmentId, "recruitment_id");
  const [list, eventNumbers] = await Promise.all([workspaceRepo.listByRecruitmentId(rid, { limit }), eventNumbersFor(rid)]);
  const rows = list.map((ws) => ({ ...describe(ws), eventNo: (ws.recruitmentEventId && eventNumbers.get(ws.recruitmentEventId)) || null }));
  return { storeReady: true, open: rows.find((r) => r.open) || null, history: rows };
}

async function changeOpenStatus(id, { from, to, audit }) {
  await assertStoreReady();
  const context = requireActor(audit);
  const wsId = positiveId(id, "workspace_id");
  return associationAudit.withAssociationTransaction(async (conn) => {
    const ws = await workspaceRepo.findById(wsId, { executor: conn, forUpdate: true });
    if (!ws) throw httpError(404, "update_workspace_not_found", "Pending update not found");
    if (!ws.open) throw httpError(409, "update_workspace_closed", `Update #${wsId} is ${ws.status}; it can no longer change.`);
    if (ws.status === to) return describe(ws);
    if (!(await workspaceRepo.updateStatus(conn, wsId, { from, to, actor: context.actor })))
      throw httpError(409, "update_workspace_state_changed", "The pending update changed meanwhile. Reload it.");
    return describe(await workspaceRepo.findById(wsId, { executor: conn }));
  });
}

/** Editing → ready for review. Returns the publish-readiness checks of the draft (read-only). */
async function submitForReview(id, { audit } = {}) {
  const ws = await changeOpenStatus(id, { from: ["editing"], to: "ready_for_review", audit });
  let readiness;
  try {
    readiness = ws.draftId ? await require("./publishReadiness.service").evaluatePublishReadiness(ws.draftId) : null;
  } catch (err) {
    readiness = { available: false, message: err && err.message ? err.message : "readiness unavailable" };
  }
  return { workspace: ws, readiness };
}

async function reopenForEditing(id, { audit } = {}) {
  return changeOpenStatus(id, { from: ["ready_for_review"], to: "editing", audit });
}

/** A saved edit after "ready for review" puts the workspace back into editing. Never throws. */
async function noteDraftEdited(draftId, audit) {
  try {
    if (!(await workspaceRepo.tableExists())) return null;
    const ws = await workspaceRepo.findByDraftId(Number(draftId));
    if (!ws || ws.status !== "ready_for_review") return null;
    return await reopenForEditing(ws.id, { audit: audit && audit.actor ? audit : associationAudit.systemAuditContext("combined_update.draft_edit") });
  } catch (err) {
    logger.warn("combined-update: status not reset after draft edit", { draftId, message: err && err.message });
    return null;
  }
}

/**
 * Discard an open update. The draft row is kept (its content is not deleted); the pending stage
 * event is cancelled when nothing published refers to it. The live page and the active stage are
 * untouched.
 */
async function discardWorkspace(id, { reason, audit } = {}) {
  await assertStoreReady();
  const context = requireActor(audit);
  const wsId = positiveId(id, "workspace_id");
  const text = associationAudit.normalizeReason(reason, { required: true });
  return associationAudit.withAssociationTransaction(async (conn) => {
    const ws = await workspaceRepo.findById(wsId, { executor: conn, forUpdate: true });
    if (!ws) throw httpError(404, "update_workspace_not_found", "Pending update not found");
    if (!ws.open) throw httpError(409, "update_workspace_closed", `Update #${wsId} is ${ws.status}; only an open update can be discarded.`);
    let eventCancelled = false;
    if (ws.recruitmentEventId) {
      const ev = await recruitmentEventRepository.findRecruitmentEventByIdForUpdate(conn, ws.recruitmentEventId);
      if (ev && String(ev.status) === "pending") {
        const [[refs]] = await conn.query(
          `SELECT
             (SELECT COUNT(*) FROM pages WHERE recruitment_event_id = ?) AS pages,
             (SELECT COUNT(*) FROM generator_drafts WHERE recruitment_event_id = ? AND (status = 'published' OR id <> ?)) AS drafts`,
          [ws.recruitmentEventId, ws.recruitmentEventId, ws.draftId || 0]
        );
        if (refs && Number(refs.pages) === 0 && Number(refs.drafts) === 0) {
          await conn.query("UPDATE recruitment_events SET status = 'cancelled' WHERE id = ? AND status = 'pending'", [ws.recruitmentEventId]);
          eventCancelled = true;
        }
      }
    }
    if (!(await workspaceRepo.updateStatus(conn, wsId, { from: workspaceRepo.OPEN_STATUSES, to: "discarded", actor: context.actor, discardReason: text })))
      throw httpError(409, "update_workspace_state_changed", "The pending update changed meanwhile. Reload it.");
    await associationAudit.recordAssociationChange(conn, {
      entityType: "recruitment_update_workspace",
      entityId: wsId,
      action: "combined_update.discarded",
      previous: { recruitmentId: ws.recruitmentId, recruitmentEventId: ws.recruitmentEventId },
      next: { recruitmentId: ws.recruitmentId, recruitmentEventId: eventCancelled ? null : ws.recruitmentEventId },
      reason: text,
      context: { ...context, workflow: "combined_update.discard" },
      extra: { draftId: ws.draftId, previousStatus: ws.status, eventCancelled }
    });
    return { workspace: describe(await workspaceRepo.findById(wsId, { executor: conn })), eventCancelled, draftKept: ws.draftId };
  });
}

/** Refuse deleting the draft of an open update (Discard the update instead). */
async function assertDraftDeletable(draftId) {
  const ws = await findForDraft(draftId);
  if (ws && ws.open)
    throw httpError(409, "draft_in_pending_update", `Draft #${draftId} belongs to pending update #${ws.id}. Use “Discard pending update” in Recruitment Detail instead of deleting the draft.`, {
      pendingUpdate: ws
    });
}

/** Refuse editing an event of an open update outside the publish workflow. */
async function assertEventNotInOpenUpdate(eventId, executor = null) {
  if (!(await workspaceRepo.tableExists())) return;
  const [rows] = await (executor || require("../config/db")).query(
    "SELECT id FROM recruitment_update_workspaces WHERE recruitment_event_id = ? AND open_recruitment_id IS NOT NULL LIMIT 1",
    [eventId]
  );
  if (Array.isArray(rows) && rows.length)
    throw httpError(409, "recruitment_event_in_pending_update", `This stage event belongs to pending update #${rows[0].id}. It changes only through Manual Publish or Discard.`);
}

module.exports = {
  SOURCES,
  startStageUpdate,
  attachDraftToStage,
  getWorkspace,
  findForDraft,
  getOpenForRecruitment,
  listForRecruitment,
  submitForReview,
  reopenForEditing,
  noteDraftEdited,
  discardWorkspace,
  assertDraftDeletable,
  assertEventNotInOpenUpdate
};
