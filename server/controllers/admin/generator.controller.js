const db = require("../../config/db");
const pageRepository = require("../../repositories/page.repository");
const { invalidatePageCaches } = require("../../services/cache.services");
const { requestSitemapRefresh } = require("../../services/sitemapRefresh.service");
const { logGeneratorActivity, formatPageTarget } = require("../../lib/generatorActivity");
const { embedRelatedJobsInJobHtml } = require("../../lib/relatedJobsEmbed");
const { getRelatedPagesForSlug } = require("../../services/relatedPages.service");
const logger = require("../../utils/logger");
const { auditInvalidBoardDepartment } = require("../../lib/structuredFields");
const pipeline = require("../../../generator/pipeline/generatePage");
const { analyzeJobContent } = require("../../../generator/analysis/contentAnalysis");
const { isRecruitmentEditorialAttachmentEnabled } = require("../../config/recruitmentLifecycle");
const generatorDraftService = require("../../services/generatorDraft.service");
const recruitmentPageLinkService = require("../../services/recruitmentPageLink.service");
const { runPostPublishRecruitmentLink } = require("../../lib/postPublishRecruitmentLink");
const recruitmentLifecycleService = require("../../services/recruitmentLifecycle.service");
const { hasHighIdentity, evaluateRecruitmentCreation } = require("../../lib/recruitment/lifecycleSafety");
const { extractRecruitmentAttributes } = require("../../lib/recruitment/recruitmentMatcher");
const { evaluateLifecycleMatch } = require("../../lib/recruitment/lifecycleMatching");
const {
  evaluateSamePagePublishGuard
} = require("../../lib/recruitment/canonicalPublicPage");
const { resolveCombinedPublishContent } = require("../../lib/recruitment/combinedPublishContent");
const { gateRefusalCode: dateConflictRefusalCode } = require("../../lib/recruitment/dateConflicts");
const {
  finalizeLifecyclePublish,
  isLifecycleUpdateEvent
} = require("../../lib/recruitment/lifecycleAtomicPublish");
const { normalizeEventType } = require("../../lib/recruitment/lifecycleSafety");
const recruitmentEventService = require("../../services/recruitmentEvent.service");
const recruitmentEventRepository = require("../../repositories/recruitmentEvent.repository");
const {
  evaluateDraftForPublish,
  evaluateDirectPublishRequest,
  evaluateDraftTargetPage,
  parseRequestedId,
  INVALID_ID
} = require("../../lib/recruitment/publishDraftGuard");
const { evaluateDraftReviewState, evaluatePageReviewState } = require("../../lib/recruitment/publishReviewGuard");
const rejectedContentGate = require("../../services/rejectedContentGate.service");
const { resolvePublishLifecycle } = require("../../lib/recruitment/publishLifecycleGuard");
const { EXCLUDED_EVENT_STATUSES } = require("../../lib/recruitment/authoritativeRecruitmentStage");
const { auditContextFromRequest, associationOf } = require("../../services/associationAudit.service");
const recruitmentPublishTransaction = require("../../services/recruitmentPublishTransaction.service");
const pageOwnershipService = require("../../services/pageOwnership.service");
const {
  evaluateDraftStageCompatibility,
  evaluatePageStatusForStage,
  eventTypeLabel,
  EVENT_PAGE_STATUS
} = require("../../lib/recruitment/stageCompatibility");
const { evaluateStageContent } = require("../../lib/recruitment/stageContentValidation");

const TITLE_CHANGE_REASON_MIN = 10;

/** Line i of the normalized text unless raw line i is already on the live page (kept as published). */
function preserveUntouchedLines(rawText, normalizedText, baseText) {
  const raw = String(rawText || "").split("\n");
  const norm = String(normalizedText || "").split("\n");
  if (raw.length !== norm.length) return normalizedText;
  const base = new Set(String(baseText || "").replace(/\r\n?/g, "\n").split("\n").map((l) => l.trim()).filter(Boolean));
  return norm.map((line, i) => (base.has(raw[i].trim()) ? raw[i] : line)).join("\n");
}

/** Canonical DB values for the predefined dropdown (lowercase). */
const CANONICAL_STATUSES = new Set([
  "latest job",
  "admit card",
  "result",
  "answer key",
  "document",
  "admission",
  "syllabus"
]);

const LEGACY_STATUS_ALIASES = {
  "new form": "latest job",
  new: "latest job",
  form: "latest job",
  admit: "admit card",
  answer: "answer key"
};

/**
 * Remove zero-width / BOM-style characters (expand if clients send more junk).
 */
function stripInvisible(s) {
  return String(s).replace(/[\u200B-\u200D\uFEFF]/g, "");
}

/** First key in list with a non-nullish value (exact property names). */
function readField(body, keys) {
  if (!body || typeof body !== "object") return null;
  for (const k of keys) {
    if (Object.prototype.hasOwnProperty.call(body, k) && body[k] != null) return body[k];
  }
  return null;
}

/** Exact keys first, then case-insensitive key match (proxies / older clients). */
function readBodyFieldWithAliases(body, keys) {
  const direct = readField(body, keys);
  if (direct != null) return direct;
  if (!body || typeof body !== "object") return null;
  const lowerToOrig = new Map(Object.keys(body).map((k) => [String(k).toLowerCase(), k]));
  for (const k of keys) {
    const orig = lowerToOrig.get(String(k).toLowerCase());
    if (orig != null && body[orig] != null) return body[orig];
  }
  return null;
}

/**
 * Canonical status string for DB: invisible chars stripped, NBSP → space,
 * lowercase, trim, internal whitespace collapsed to single space.
 */
function normalizeStatus(input) {
  let s = stripInvisible(String(input ?? ""))
    .replace(/\u00A0/g, " ")
    .toLowerCase()
    .trim()
    .replace(/\s+/g, " ");
  if (!s) return "other";

  if (CANONICAL_STATUSES.has(s)) return s;
  if (Object.prototype.hasOwnProperty.call(LEGACY_STATUS_ALIASES, s)) {
    return LEGACY_STATUS_ALIASES[s];
  }

  s = s.slice(0, 64).trim();
  if (!s) return "other";
  return s;
}

/** Empty / whitespace-only → null; otherwise lowercase trimmed string. */
function normalizeOptionalStructuredField(input) {
  if (input == null) return null;
  const normalized = stripInvisible(String(input)).trim().toLowerCase();
  return normalized || null;
}

/**
 * Normalize user/admin input to YYYY-MM-DD for MySQL DATE.
 * Accepts:
 * - DD/MM/YYYY or D/M/YYYY (flexible digit counts, optional spaces)
 * - YYYY-MM-DD
 * Unicode slash variants (e.g. fullwidth) are normalized to /.
 */
function parseLastDateInputToIso(value) {
  let raw = stripInvisible(String(value ?? "")).trim();
  if (!raw) return null;
  raw = raw.replace(/[\u2044\u2215\uff0f／]/g, "/");
  raw = raw.replace(/\./g, "/");
  raw = raw.replace(/\s+/g, "");

  let m = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) {
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    const d = new Date(Date.UTC(year, month - 1, day));
    if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
      return null;
    }
    return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  }

  const parts = raw.split("/");
  if (parts.length !== 3) return null;
  const day = Number(parts[0]);
  const month = Number(parts[1]);
  const year = Number(parts[2]);
  if (
    !Number.isInteger(day) ||
    !Number.isInteger(month) ||
    !Number.isInteger(year) ||
    year < 1000 ||
    year > 9999 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    return null;
  }
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    return null;
  }
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Empty value -> null, valid DD/MM/YYYY -> YYYY-MM-DD, invalid -> null. */
function normalizeOptionalDateField(input) {
  if (input == null) return null;
  const raw = stripInvisible(String(input)).trim();
  if (!raw) return null;
  return parseLastDateInputToIso(raw);
}

function hasNonEmptyLastDateInput(input) {
  return stripInvisible(String(input ?? "")).trim().length > 0;
}

/** Refused association / lifecycle input on a publish request (ids and codes only, never content). */
function logAssociationRejection(req, code, extra = {}) {
  logger.warn("generator: publish association check rejected", {
    code,
    actor: req && req.user && req.user.username ? req.user.username : null,
    requestId: req && req.id ? String(req.id) : null,
    ...extra
  });
}

const ASSOCIATION_REJECTION_FIELDS = Object.freeze([
  "draftRecruitmentId",
  "requestedRecruitmentId",
  "draftRecruitmentEventId",
  "requestedRecruitmentEventId",
  "contentRecruitmentId",
  "contentRecruitmentEventId",
  "requestedEventType",
  "boundEventType",
  "currentEventId",
  "eventRecruitmentId",
  "pageId",
  "expectedPageId",
  "pageRecruitmentId"
]);

function sendDraftCheckFailure(res, check, draftId, req = null) {
  if (check.httpStatus >= 500) {
    logger.error("generator: draft publish checks failed internally — publish refused", {
      draftId,
      code: check.code,
      message: check.cause && check.cause.message ? check.cause.message : null
    });
  } else if (!["template_validation_blocks_publish", "stage_update_date_conflict", "draft_template_placeholders"].includes(check.code)) {
    const ids = {};
    for (const key of ASSOCIATION_REJECTION_FIELDS) if (check[key] !== undefined) ids[key] = check[key];
    logAssociationRejection(req, check.code, { draftId: draftId || null, ...ids });
  }
  const body = { status: "error", code: check.code, message: check.message };
  for (const key of [
    "blocks",
    "templateBuilderHref",
    "recruitmentDetailHref",
    "pendingUpdate",
    "placeholders",
    "templateStage",
    "family",
    "allowed",
    "declaredBy",
    "eventType",
    "requestedStatus",
    "existingStatus",
    "draftRecruitmentId",
    "requestedRecruitmentId",
    "draftRecruitmentEventId",
    "requestedRecruitmentEventId",
    "contentRecruitmentId",
    "contentRecruitmentEventId",
    "requestedEventType",
    "boundEventType",
    "currentEventId",
    "currentEventType",
    "eventRecruitmentId",
    "pageId",
    "expectedPageId",
    "pageRecruitmentId"
  ]) {
    if (check[key] !== undefined) body[key] = check[key];
  }
  return res.status(check.httpStatus).json(body);
}

function recruitmentDetailHref(recruitmentId) {
  return recruitmentId != null ? `/admin/recruitments?recruitment_id=${encodeURIComponent(recruitmentId)}` : "/admin/recruitments";
}

/** A live page owned by a recruitment changes only through a draft bound to that recruitment + stage. */
function directEditBlocked(pageRow) {
  const rid = Number(pageRow.recruitment_id);
  return {
    ok: false,
    httpStatus: 409,
    code: "recruitment_page_direct_edit_blocked",
    message: `/${pageRow.slug} is the public page of recruitment #${rid}. It is updated only through a Combined Update Draft bound to that recruitment and its stage (Recruitment Detail → Add Stage / Update Existing Stage), so the stage history and the page version history stay complete. Nothing was published.`,
    pageId: Number(pageRow.id),
    pageRecruitmentId: rid,
    recruitmentDetailHref: recruitmentDetailHref(rid)
  };
}

/** Audit actor for association changes made by a publish (same fallback as the publish author). */
function publishAuditContext(req, workflow) {
  const ctx = auditContextFromRequest(req, { workflow });
  return ctx.actor ? ctx : { ...ctx, actor: "generator" };
}

/**
 * "Confirm recruitment identity" on a new page creates a Recruitment only through the same match and
 * creation gate as the automation path: an existing, similar or ambiguous Recruitment is never duplicated.
 */
async function evaluateConfirmedRecruitmentCreate(notice, identity) {
  const lookup = require("../../services/recruitmentCandidateLookup.service");
  const candidates = await lookup.lookupRecruitmentCandidatesByIdentity({
    organization: identity.organization || null,
    exam_name: identity.examName || null,
    post_name: identity.postName || null,
    advertisement_no: identity.advertisementNo || null,
    recruitment_year: identity.recruitmentYear || null
  });
  const match = evaluateLifecycleMatch({ notice: { ...notice, ...identity }, recruitmentCandidates: candidates });
  const decision = evaluateRecruitmentCreation({ eventType: "notification", matchLevel: match.matchLevel, identity });
  return {
    allowed: decision.allowed === true,
    reason: decision.reason,
    matchLevel: match.matchLevel,
    candidates: match.candidates
      .filter((c) => c.recruitmentId != null && c.level !== "NO_MATCH" && c.level !== "HARD_NEGATIVE")
      .slice(0, 5)
      .map((c) => ({ recruitmentId: Number(c.recruitmentId), title: c.title, level: c.level }))
  };
}

const PUBLISH_RECORD_FIELDS_MAX = 80;

/** Stored on the published draft (history): what this Manual Publish applied, from which source, by whom. */
function buildPublishRecord({ req, draftRow, combinedPublish, eventType, recruitmentId, recruitmentEventId, slug, pageId, pageExisted }) {
  const payload = draftRow && draftRow.payload && typeof draftRow.payload === "object" ? draftRow.payload : {};
  const te = payload.templateExtraction && typeof payload.templateExtraction === "object" ? payload.templateExtraction : null;
  const sourceUrl =
    (te && te.source && te.source.url) || payload.sourceUrl || payload.source_url || (payload.rawSource && payload.rawSource.url) || null;
  const proposal = combinedPublish && combinedPublish.applied ? combinedPublish.changeProposal : null;
  return {
    version: 1,
    action: "manual_publish",
    at: new Date().toISOString(),
    by: auditContextFromRequest(req, { workflow: "manual_publish" }).actor || null,
    mode: proposal ? "update_existing_page" : pageExisted ? "page_update" : "page_create",
    eventType: eventType || null,
    recruitmentId: recruitmentId != null ? Number(recruitmentId) : null,
    recruitmentEventId: recruitmentEventId != null ? Number(recruitmentEventId) : null,
    page: { id: pageId != null ? Number(pageId) : null, slug: slug || null },
    source: { url: typeof sourceUrl === "string" ? sourceUrl.slice(0, 500) : null, documentHash: (payload.rawSource && payload.rawSource.documentHash) || null },
    changes: proposal
      ? {
          mode: proposal.mode,
          sectionsAdded: combinedPublish.sectionDiff.added,
          sectionsModified: combinedPublish.sectionDiff.modified,
          sections: proposal.sections,
          fields: proposal.fields.slice(0, PUBLISH_RECORD_FIELDS_MAX),
          fieldsTruncated: proposal.fields.length > PUBLISH_RECORD_FIELDS_MAX,
          linkDecisions: ((combinedPublish.linkGate && combinedPublish.linkGate.conflicts) || [])
            .filter((c) => c.status === "resolved" && c.resolution)
            .map((c) => ({
              conflictId: c.conflictId,
              label: c.label,
              currentUrl: c.current,
              proposedUrl: c.proposed,
              decision: c.resolution.decision,
              keptUrl: c.resolution.keptUrl,
              removedUrl: c.resolution.removedUrl,
              by: c.resolution.by,
              at: c.resolution.at,
              revision: c.resolution.revision
            }))
        }
      : null
  };
}

/** Accept canonical keys or legacy structured* aliases from older clients. */
function pickStructuredFieldsFromBody(body) {
  const b = body && typeof body === "object" ? body : {};

  const pickNonEmpty = (primary, fallback) => {
    const p = stripInvisible(String(primary ?? "")).trim();
    if (p) return p;
    const f = stripInvisible(String(fallback ?? "")).trim();
    return f || null;
  };

  const qualification = pickNonEmpty(
    b.qualification ?? b.Qualification,
    b.structuredQualification ?? b.StructuredQualification
  );
  const state = pickNonEmpty(b.state ?? b.State, b.structuredState ?? b.StructuredState);
  const department = pickNonEmpty(
    b.department ?? b.Department,
    b.structuredDepartment ?? b.StructuredDepartment
  );
  return { qualification, state, department };
}

const generatePage = async (req, res) => {
  let conn;
  let stagedHtml = null;
  let committed = false;

  try {
    if (req.body == null || typeof req.body !== "object" || Array.isArray(req.body)) {
      return res.status(400).json({
        status: "error",
        message: "Invalid or missing JSON body — use Content-Type: application/json and a JSON object"
      });
    }

    const ct = String(req.headers["content-type"] || "").toLowerCase();
    if (!ct.includes("application/json")) {
      logger.warn("generator unexpected content-type", { contentType: ct || "(empty)" });
    }

    const {
      status = "new",
      category: categoryInput = "",
      text: bodyText,
      content,
      pageUrl,
      oldSlug
    } = req.body;
    let title = req.body.title;
    let category = categoryInput;
    let text = bodyText || content || "";
    // As submitted, before normalizeGeneratorBody (null when the route has no normalizer).
    const rawBody = req.generatorRawBody || null;
    const rawSubmittedText = rawBody ? String(rawBody.text || rawBody.content || "").trim() || null : null;
    const rawSubmittedTitle = rawBody && rawBody.title != null ? String(rawBody.title).trim() : null;
    const gateText = rawSubmittedText || bodyText || content || "";
    let contentAnalysis = analyzeJobContent(text);
    let parserWarnings = contentAnalysis.legacyWarnings;

    const rawStructured = {
      qualification: req.body?.qualification,
      state: req.body?.state,
      department: req.body?.department,
      structuredQualification: req.body?.structuredQualification,
      structuredState: req.body?.structuredState,
      structuredDepartment: req.body?.structuredDepartment
    };

    const { qualification, state, department } = pickStructuredFieldsFromBody(req.body);

    const postNameRaw = readBodyFieldWithAliases(req.body, ["post_name", "postName", "POST_NAME"]);
    const totalPostsRaw = readBodyFieldWithAliases(req.body, ["total_posts", "totalPosts", "TOTAL_POSTS"]);
    const advertisementNoRaw = readBodyFieldWithAliases(req.body, [
      "advertisement_no",
      "advertisementNo",
      "ADVERTISEMENT_NO"
    ]);
    let normalizedPostName = postNameRaw ? String(postNameRaw).trim().slice(0, 512) : "";
    let normalizedTotalPosts = totalPostsRaw ? String(totalPostsRaw).trim().slice(0, 64) : "";
    let normalizedAdvertisementNo = advertisementNoRaw ? String(advertisementNoRaw).trim().slice(0, 128) : "";
    const smallBoxService = require("../../services/smallBox.service");
    const { positionFromSlot } = require("../../lib/smallBoxSlots");
    const slotParsed = smallBoxService.parseSmallBoxSlot(req.body.smallBoxSlot);
    if (!slotParsed.ok) {
      return res.status(400).json({
        status: "error",
        message: slotParsed.error
      });
    }
    const smallBoxSlot = slotParsed.value;
    const normalizedPosition = positionFromSlot(smallBoxSlot);
    logger.warn("SMALL BOX SLOT [controller]", {
      incomingSmallBoxSlot: req.body.smallBoxSlot,
      smallBoxSlot,
      normalizedPosition
    });

    let normalizedStatus = normalizeStatus(status);
    logger.warn("STATUS FLOW [controller]", {
      incomingStatus: req.body && req.body.status,
      normalizedStatus
    });

    let normalizedQualification = normalizeOptionalStructuredField(qualification);
    let normalizedState = normalizeOptionalStructuredField(state);
    let normalizedDepartment = normalizeOptionalStructuredField(department);
    auditInvalidBoardDepartment(normalizedDepartment, { context: "generator.publish" });
    const rawLastDate =
      req.body?.lastDate ?? req.body?.last_date ?? req.body?.LastDate ?? req.body?.LAST_DATE;
    const normalizedLastDate = normalizeOptionalDateField(rawLastDate);
    if (hasNonEmptyLastDateInput(rawLastDate) && !normalizedLastDate) {
      return res.status(400).json({
        status: "error",
        message: "Last Date must be a valid date (DD/MM/YYYY or YYYY-MM-DD)"
      });
    }
    if (hasNonEmptyLastDateInput(rawLastDate) && normalizedLastDate && normalizedStatus !== "latest job") {
      return res.status(400).json({
        status: "error",
        message: "Last Date can only be saved when Section is Latest Jobs."
      });
    }
    let finalLastDate = normalizedStatus === "latest job" ? normalizedLastDate : null;
    logger.info("generator lastDate pipeline", {
      rawLastDate: rawLastDate == null ? null : String(rawLastDate),
      parsedIso: normalizedLastDate,
      normalizedStatus,
      finalLastDate
    });

    logger.info("structured fields pipeline [1 incoming → 2 picked → 3 normalized]", {
      stage1_rawBody: rawStructured,
      stage2_picked: { qualification, state, department },
      stage3_normalized: {
        qualification: normalizedQualification,
        state: normalizedState,
        department: normalizedDepartment,
        post_name: normalizedPostName,
        total_posts: normalizedTotalPosts,
        advertisement_no: normalizedAdvertisementNo,
        lastDate: finalLastDate
      },
      stage3_typeof: {
        qualification: typeof normalizedQualification,
        state: typeof normalizedState,
        department: typeof normalizedDepartment
      },
      titleLen: title ? String(title).length : 0,
      textLen: text ? String(text).length : 0,
      hasOldSlug: Boolean(oldSlug)
    });
    if (parserWarnings.length) {
      logger.warn("generator parser warnings", {
        count: parserWarnings.length,
        warnings: parserWarnings
      });
    }

    if (!title || title.length < 5) {
      return res.status(400).json({
        status: "error",
        message: "Invalid title"
      });
    }

    if (!text || text.length < 20) {
      return res.status(400).json({
        status: "error",
        message: "Content too short"
      });
    }

    // Same-page guard: recruitment-bound updates must not create a second public page.
    // Association: the draft's stored linkage, or (no draft) the existing page's own linkage /
    // the editorial attachment workflow. Lifecycle stage: decided from the bound event only.
    let publishRecruitmentId = null;
    let publishRecruitmentEventId = null;
    let publishEventType = null;
    let publishLifecycle = null;
    let publishGeneratorDraftId = null;
    let publishDraftRow = null;
    let publishDraftEventTypeHint = null;
    let publishCanonicalResolution = null;
    const requestEventType = req.body.event_type;

    // A supplied draft must load and validate before any side effect; failures never fall through.
    const draftIdSupplied =
      req.body && req.body.generatorDraftId != null && String(req.body.generatorDraftId).trim() !== "";
    if (draftIdSupplied) {
      const draftIdRaw = parseRequestedId(req.body.generatorDraftId);
      if (draftIdRaw === undefined || draftIdRaw === INVALID_ID) {
        return res.status(400).json({
          status: "error",
          code: "invalid_draft_id",
          message: "generatorDraftId must be a positive integer"
        });
      }
      publishGeneratorDraftId = draftIdRaw;
      let draftRow;
      try {
        draftRow = await generatorDraftService.getDraftById(draftIdRaw);
      } catch (loadErr) {
        const code = loadErr && loadErr.statusCode;
        if (code === 404) draftRow = null;
        else {
          logger.error("generator: draft load for publish failed — publish refused", {
            draftId: draftIdRaw,
            message: loadErr && loadErr.message ? loadErr.message : String(loadErr)
          });
          return res.status(code === 503 ? 503 : 500).json({
            status: "error",
            code: "draft_load_failed",
            message: `Draft #${draftIdRaw} could not be loaded. Nothing was published.`
          });
        }
      }
      if (draftRow && String(draftRow.status) === "published") {
        return res.status(409).json({
          status: "error",
          code: "draft_already_published",
          message:
            "This draft is already published history. Open the live page or create a new draft for further updates."
        });
      }
      const draftCheck = evaluateDraftForPublish({
        draftRow,
        draftId: draftIdRaw,
        requestRecruitmentId: req.body.recruitment_id,
        requestRecruitmentEventId: req.body.recruitment_event_id,
        publishText: gateText
      });
      if (!draftCheck.ok) return sendDraftCheckFailure(res, draftCheck, draftIdRaw, req);
      const reviewCheck = await evaluateDraftReviewState(draftIdRaw);
      if (!reviewCheck.ok) {
        logger.warn("generator: publish refused by review state", { draftId: draftIdRaw, code: reviewCheck.code, cause: reviewCheck.cause || null });
        return res.status(reviewCheck.statusCode).json({
          status: "error",
          code: reviewCheck.code,
          message: reviewCheck.message,
          ...(reviewCheck.reviewIds ? { reviewIds: reviewCheck.reviewIds } : {})
        });
      }
      publishDraftRow = draftRow;
      publishRecruitmentId = draftCheck.recruitmentId;
      publishRecruitmentEventId = draftCheck.recruitmentEventId;
      publishDraftEventTypeHint = draftCheck.eventTypeHint || null;
      if (publishRecruitmentId != null && publishRecruitmentEventId == null) {
        return sendDraftCheckFailure(
          res,
          {
            ok: false,
            httpStatus: 409,
            code: "recruitment_event_required",
            message: `Draft #${draftIdRaw} is bound to recruitment #${publishRecruitmentId} but to no stage event. Every recruitment update (Notification, Admit Card, Answer Key, Result, Final Result, Corrigendum) is published from a draft bound to its stage: attach a stage event in the Generator (Linked recruitment update → Attach stage event) or in Recruitment Detail → Stage Update. Nothing was published.`,
            draftRecruitmentId: publishRecruitmentId,
            recruitmentDetailHref: recruitmentDetailHref(publishRecruitmentId)
          },
          draftIdRaw,
          req
        );
      }
    } else {
      const reqRid = parseRequestedId(req.body.recruitment_id);
      const reqEid = parseRequestedId(req.body.recruitment_event_id);
      if (reqRid === INVALID_ID || reqEid === INVALID_ID) {
        logAssociationRejection(req, "invalid_recruitment_id");
        return res.status(400).json({
          status: "error",
          code: "invalid_recruitment_id",
          message: "recruitment_id / recruitment_event_id must be positive integers"
        });
      }
      if (reqEid !== undefined && reqRid === undefined) {
        logAssociationRejection(req, "recruitment_event_binding_conflict", { requestedRecruitmentEventId: reqEid });
        return res.status(409).json({
          status: "error",
          code: "recruitment_event_binding_conflict",
          message: "recruitment_event_id was sent without recruitment_id. Nothing was published."
        });
      }
      if (reqRid !== undefined) {
        // A recruitment changes only through a draft bound to it and to its stage event.
        logAssociationRejection(req, "recruitment_update_requires_linked_draft", { requestedRecruitmentId: reqRid });
        return res.status(409).json({
          status: "error",
          code: "recruitment_update_requires_linked_draft",
          message:
            "A publish without a draft cannot attach or update a recruitment. Recruitment updates are published from a draft bound to the recruitment and its stage (Recruitment Detail → Add Stage); a page is linked to a recruitment only by publishing that recruitment's draft. Nothing was published.",
          recruitmentDetailHref: recruitmentDetailHref(reqRid)
        });
      }
      // Without a draft only one flow is accepted: a direct edit of a live page the editor loaded,
      // named by both slug and page id. New pages always come from a saved draft, so the draft,
      // Review Center and template gates run; there is no client flag that skips them.
      const directEdit = evaluateDirectPublishRequest({ oldSlug, pageId: req.body.id });
      if (!directEdit.ok) {
        logAssociationRejection(req, directEdit.code);
        return res.status(directEdit.httpStatus).json({ status: "error", code: directEdit.code, message: directEdit.message });
      }
      const livePage = await pageRepository.findPublicRowBySlug(String(oldSlug).trim().replace(/^\/+|\.html$/gi, ""));
      if (livePage && livePage.recruitment_id != null) {
        const blocked = directEditBlocked(livePage);
        logAssociationRejection(req, blocked.code, { pageId: blocked.pageId, pageRecruitmentId: blocked.pageRecruitmentId });
        return sendDraftCheckFailure(res, blocked, null, req);
      }
      const pageReview = await evaluatePageReviewState({
        pageId: livePage && livePage.id,
        slug: oldSlug
      });
      if (!pageReview.ok) {
        logger.warn("generator: standalone publish refused by review state", {
          pageId: livePage && livePage.id,
          code: pageReview.code,
          cause: pageReview.cause || null
        });
        return res.status(pageReview.statusCode).json({
          status: "error",
          code: pageReview.code,
          message: pageReview.message,
          ...(pageReview.reviewIds ? { reviewIds: pageReview.reviewIds } : {})
        });
      }
    }

    // Combined Update Draft (workspace) of this draft, and the one-open-update-per-recruitment rule.
    let publishWorkspace = null;
    let workspaceStoreReady = false;
    if (publishGeneratorDraftId != null) {
      let wsCheck;
      try {
        wsCheck = await recruitmentPublishTransaction.evaluateWorkspaceForPublish({
          draftId: publishGeneratorDraftId,
          recruitmentId: publishRecruitmentId,
          recruitmentEventId: publishRecruitmentEventId,
          requestedWorkspaceId: req.body.updateWorkspaceId
        });
      } catch (wsErr) {
        logger.error("generator: pending-update state could not be read — publish refused", {
          draftId: publishGeneratorDraftId,
          message: wsErr && wsErr.message ? wsErr.message : String(wsErr)
        });
        return res.status(503).json({
          status: "error",
          code: "update_workspace_state_unavailable",
          message: "The recruitment's pending-update state could not be verified. Nothing was published."
        });
      }
      if (!wsCheck.ok) return sendDraftCheckFailure(res, wsCheck, publishGeneratorDraftId, req);
      publishWorkspace = wsCheck.workspace;
      workspaceStoreReady = wsCheck.storeReady === true;
    }
    if (publishRecruitmentId != null && !publishWorkspace) {
      // Binding ids alone never authorize a recruitment publish (Draft Binding, Needs Matching, raw ids).
      return sendDraftCheckFailure(
        res,
        {
          ok: false,
          httpStatus: workspaceStoreReady ? 409 : 503,
          code: workspaceStoreReady ? "update_workspace_required" : "update_workspace_store_unavailable",
          message: `Draft #${publishGeneratorDraftId} is bound to recruitment #${publishRecruitmentId} but is not a recruitment update (no update workspace). Start the stage from Recruitment Detail → Add Stage, or use “Bind stage” / “Register as recruitment update” in the Generator. Nothing was published.`,
          recruitmentDetailHref: recruitmentDetailHref(publishRecruitmentId)
        },
        publishGeneratorDraftId,
        req
      );
    }

    try {
      publishLifecycle = await resolvePublishLifecycle(
        {
          recruitmentId: publishRecruitmentId,
          recruitmentEventId: publishRecruitmentEventId,
          requestEventType,
          draftEventTypeHint: publishDraftEventTypeHint
        },
        {
          getRecruitmentEvent: (id) => recruitmentEventService.getRecruitmentEvent(id),
          listRecruitmentEvents: (query) => recruitmentEventService.listRecruitmentEvents(query)
        }
      );
    } catch (lifecycleErr) {
      logger.error("generator: lifecycle state could not be read — publish refused", {
        recruitmentId: publishRecruitmentId,
        recruitmentEventId: publishRecruitmentEventId,
        message: lifecycleErr && lifecycleErr.message ? lifecycleErr.message : String(lifecycleErr)
      });
      return res.status(503).json({
        status: "error",
        code: "lifecycle_state_unavailable",
        message: "The recruitment's lifecycle state could not be verified. Nothing was published."
      });
    }
    if (!publishLifecycle.ok) return sendDraftCheckFailure(res, publishLifecycle, publishGeneratorDraftId, req);
    publishEventType = publishLifecycle.eventType;

    // A template / extraction stage is layout only; it may not contradict the bound stage event.
    if (publishDraftRow && publishRecruitmentEventId != null) {
      const stageCheck = evaluateDraftStageCompatibility(publishDraftRow.payload, publishEventType);
      if (!stageCheck.ok) return sendDraftCheckFailure(res, stageCheck, publishGeneratorDraftId, req);
    }

    if (publishRecruitmentId != null) {
      try {
        const resolution =
          await recruitmentPageLinkService.resolveCanonicalPublicPage(publishRecruitmentId);
        publishCanonicalResolution = resolution || null;
        const guard = evaluateSamePagePublishGuard({
          oldSlug: oldSlug || null,
          resolution,
          isLifecycleUpdate: isLifecycleUpdateEvent(publishEventType),
          eventType: publishEventType,
          recruitmentId: publishRecruitmentId
        });
        if (!guard.allowed) {
          return res.status(409).json({
            status: "error",
            code: guard.code,
            message: guard.message,
            existingSlug: guard.existingSlug || null,
            generatorHref: guard.generatorHref || null,
            recruitmentDetailHref: recruitmentDetailHref(publishRecruitmentId),
            linkedPublicPage: resolution
          });
        }
        if (resolution && resolution.status === "none") {
          // A recruitment whose canonical page is in Trash never gets a second page.
          let trashed;
          try {
            trashed = await recruitmentPageLinkService.findTrashedRecruitmentPages(publishRecruitmentId);
          } catch (trashErr) {
            logger.error("generator: trashed canonical page check failed — publish refused", {
              recruitmentId: publishRecruitmentId,
              message: trashErr && trashErr.message ? trashErr.message : String(trashErr)
            });
            return res.status(503).json({
              status: "error",
              code: "canonical_page_state_unavailable",
              message: "Whether this recruitment's canonical page is in Trash could not be verified. Nothing was published.",
              recruitmentDetailHref: recruitmentDetailHref(publishRecruitmentId)
            });
          }
          if (trashed.length) {
            return res.status(409).json({
              status: "error",
              code: "canonical_page_in_trash",
              message: `The canonical page of recruitment #${publishRecruitmentId} (/${trashed[0].slug}) is in Trash. Restore it in Recruitment Details → Canonical Page; a second page is never created for a recruitment. Nothing was published.`,
              trashedPageId: trashed[0].id,
              existingSlug: trashed[0].slug,
              recruitmentDetailHref: recruitmentDetailHref(publishRecruitmentId)
            });
          }
        }
        if (resolution && resolution.status === "ambiguous") {
          logger.warn("generator: recruitment has multiple linked pages", {
            recruitmentId: publishRecruitmentId,
            pageCount: Array.isArray(resolution.pages) ? resolution.pages.length : 0
          });
        }
      } catch (guardErr) {
        // Fail closed for lifecycle updates: never silently skip canonical-page safety.
        if (isLifecycleUpdateEvent(publishEventType)) {
          logger.error("generator: same-page publish guard failed closed for lifecycle update", {
            recruitmentId: publishRecruitmentId,
            eventType: publishEventType,
            message: guardErr && guardErr.message ? guardErr.message : String(guardErr)
          });
          return res.status(409).json({
            status: "error",
            code: "canonical_page_guard_unavailable",
            message:
              "Could not verify the one-canonical-page rule for this lifecycle update. Resolve Recruitment ↔ Page linkage before publishing."
          });
        }
        if (guardErr && guardErr.statusCode === 409) throw guardErr;
        logger.warn("generator: same-page publish guard skipped for non-lifecycle publish", {
          message: guardErr && guardErr.message ? guardErr.message : String(guardErr)
        });
      }
    } else if (isLifecycleUpdateEvent(publishEventType)) {
      // Downstream update without Recruitment context must not create a second page.
      return res.status(409).json({
        status: "error",
        code: "recruitment_required_for_lifecycle_update",
        message:
          "Admit Card / Answer Key / Result / Correction updates require a bound Recruitment so the existing canonical page can be updated. Bind Recruitment first — do not create a dedicated status page."
      });
    }

    if (publishWorkspace) {
      // The submitted text and its normalized form are both checked; a combined draft is the whole
      // page, so its stage fields are checked here too (a delta draft's after the merge, below).
      const stageContent = evaluateStageContent({
        eventType: publishEventType,
        texts: [
          { source: "submitted", text: rawSubmittedText },
          { source: "normalized", text: bodyText || content || "" }
        ],
        stageRequired: publishWorkspace.mode === "combined"
      });
      if (!stageContent.ok) return sendDraftCheckFailure(res, stageContent, publishGeneratorDraftId, req);
      // A recruitment update publishes the text the editor and the Combined Preview showed.
      if (rawSubmittedText && rawSubmittedText.length >= 20) {
        text = rawSubmittedText;
        contentAnalysis = analyzeJobContent(text);
        parserWarnings = contentAnalysis.legacyWarnings;
      }
    }

    conn = await db.getConnection();
    await conn.beginTransaction();

    if (publishGeneratorDraftId != null) {
      // Re-check the locked row: a correction or rebind committed since the first check wins.
      const lockedDraft = await generatorDraftService.lockDraftForUpdate(conn, publishGeneratorDraftId);
      const lockedCheck = evaluateDraftForPublish({
        draftRow: lockedDraft,
        draftId: publishGeneratorDraftId,
        requestRecruitmentId: req.body.recruitment_id,
        requestRecruitmentEventId: req.body.recruitment_event_id,
        publishText: gateText
      });
      const bindingChanged =
        lockedCheck.ok &&
        (lockedCheck.recruitmentId !== publishRecruitmentId ||
          lockedCheck.recruitmentEventId !== publishRecruitmentEventId);
      if (!lockedCheck.ok || bindingChanged) {
        await conn.rollback();
        if (bindingChanged) {
          return res.status(409).json({
            status: "error",
            code: "draft_changed_during_publish",
            message: "The draft's recruitment binding changed while publishing. Reload the draft. Nothing was published."
          });
        }
        return sendDraftCheckFailure(res, lockedCheck, publishGeneratorDraftId, req);
      }
      // A Reject / Freeze / Needs Matching recorded after the first check must still stop this publish.
      const lockedReview = await evaluateDraftReviewState(publishGeneratorDraftId);
      if (!lockedReview.ok) {
        await conn.rollback();
        logger.warn("generator: publish refused by review state (re-checked under the draft lock)", {
          draftId: publishGeneratorDraftId,
          code: lockedReview.code,
          cause: lockedReview.cause || null
        });
        return res.status(lockedReview.statusCode).json({
          status: "error",
          code: lockedReview.code,
          message: lockedReview.message,
          ...(lockedReview.reviewIds ? { reviewIds: lockedReview.reviewIds } : {})
        });
      }
      publishDraftRow = lockedDraft;
    }

    let lockedEventRow = null;
    if (publishRecruitmentEventId != null) {
      // The event checked above must still be the same, current event of this recruitment.
      const lockedEvent = await recruitmentEventRepository.findRecruitmentEventByIdForUpdate(conn, publishRecruitmentEventId);
      lockedEventRow = lockedEvent;
      const eventChanged =
        !lockedEvent ||
        Number(lockedEvent.recruitment_id) !== Number(publishRecruitmentId) ||
        normalizeEventType(lockedEvent.event_type) !== publishEventType ||
        EXCLUDED_EVENT_STATUSES.has(String(lockedEvent.status || "").trim().toLowerCase());
      if (eventChanged) {
        await conn.rollback();
        logAssociationRejection(req, "lifecycle_changed_during_publish", {
          draftId: publishGeneratorDraftId,
          recruitmentEventId: publishRecruitmentEventId
        });
        return res.status(409).json({
          status: "error",
          code: "lifecycle_changed_during_publish",
          message: "The recruitment event changed while publishing (replaced, cancelled or moved). Reload. Nothing was published."
        });
      }
    }

    let slug;
    let previousRow = null;
    let oldSlugNormalized = "";

    if (oldSlug) {
      const os = String(oldSlug).trim().replace(/^\/+|\.html$/gi, "");
      oldSlugNormalized = os;
      const existing = await pageRepository.findActiveIdBySlug(os, conn);
      if (!existing) {
        await conn.rollback();
        return res.status(404).json({ status: "error", message: "Page not found" });
      }
      if (req.body.id && String(existing.id) !== String(req.body.id).trim()) {
        await conn.rollback();
        logAssociationRejection(req, "page_identity_mismatch", { pageId: Number(existing.id) });
        return res.status(400).json({
          status: "error",
          code: "page_identity_mismatch",
          message: "Invalid page id for this slug: the page at this URL is not the page that was opened (it was replaced or deleted). Reload it. Nothing was published."
        });
      }
      previousRow = await pageRepository.findPublicRowBySlug(os, conn, { forUpdate: true });
      if (publishGeneratorDraftId == null && previousRow && previousRow.recruitment_id != null) {
        // Linked after the pre-check: the locked row decides.
        await conn.rollback();
        return sendDraftCheckFailure(res, directEditBlocked(previousRow), null, req);
      }
      if (publishGeneratorDraftId == null && previousRow) {
        const lockedPageReview = await evaluatePageReviewState({
          pageId: previousRow.id,
          slug: oldSlugNormalized
        });
        if (!lockedPageReview.ok) {
          await conn.rollback();
          logger.warn("generator: standalone publish refused by review state (re-checked under the page lock)", {
            pageId: previousRow.id,
            code: lockedPageReview.code,
            cause: lockedPageReview.cause || null
          });
          return res.status(lockedPageReview.statusCode).json({
            status: "error",
            code: lockedPageReview.code,
            message: lockedPageReview.message,
            ...(lockedPageReview.reviewIds ? { reviewIds: lockedPageReview.reviewIds } : {})
          });
        }
      }
      if (publishRecruitmentId == null && previousRow && previousRow.recruitment_id == null) {
        // An unbound page with recruitment history stays locked until a person re-binds or confirms it.
        // Classified on this transaction under the row lock (locking reads of the history and the
        // Standalone decision), so history committed meanwhile is seen and later history waits.
        let refusal = null;
        try {
          await pageOwnershipService.lockStandaloneMutable(conn, previousRow.id, "edit");
        } catch (err) {
          refusal =
            err && Number.isInteger(err.statusCode) && err.statusCode !== 404
              ? err
              : { statusCode: 503, code: "page_ownership_unavailable", message: "Page ownership could not be verified. Nothing was published." };
        }
        if (refusal) {
          await conn.rollback();
          logAssociationRejection(req, refusal.code, { pageId: Number(previousRow.id) });
          return res.status(refusal.statusCode || 409).json({
            status: "error",
            code: refusal.code,
            message: refusal.message,
            pageId: Number(previousRow.id),
            ...(refusal.formerRecruitmentIds ? { formerRecruitmentIds: refusal.formerRecruitmentIds } : {}),
            standalonePagesHref: `/admin/published-pages?q=${encodeURIComponent(String(previousRow.slug || ""))}`
          });
        }
      }
      if (publishDraftRow) {
        const target = evaluateDraftTargetPage({
          draftRow: publishDraftRow,
          draftId: publishGeneratorDraftId,
          draftRecruitmentId: publishRecruitmentId,
          pageRow: previousRow || { id: existing.id, slug: os }
        });
        if (!target.ok) {
          await conn.rollback();
          return sendDraftCheckFailure(res, target, publishGeneratorDraftId, req);
        }
      }
      // The slug column matches case-insensitively; file names and the row keep the stored slug.
      slug = previousRow && previousRow.slug ? String(previousRow.slug) : os;
      if (
        previousRow &&
        previousRow.recruitment_id != null &&
        publishRecruitmentId != null &&
        Number(previousRow.recruitment_id) !== Number(publishRecruitmentId)
      ) {
        await conn.rollback();
        return res.status(409).json({
          status: "error",
          code: "page_owned_by_other_recruitment",
          message:
            "This public page belongs to a different Recruitment. Open that Recruitment's page and publish from its draft; a publish never moves a page to another Recruitment.",
          existingSlug: os,
          generatorHref: "/admin/recruitments"
        });
      }
    } else {
      const baseSlug = pageUrl
        ? String(pageUrl)
            .trim()
            .replace(/^\/+|\.html$/gi, "")
        : pipeline.createSlug(title);

      try {
        slug = await pageRepository.getUniqueSlug(baseSlug, conn, { explicit: Boolean(pageUrl) });
      } catch (slugErr) {
        if (!slugErr || slugErr.code !== "slug_in_trash") throw slugErr;
        await conn.rollback();
        logAssociationRejection(req, "slug_in_trash", { pageId: slugErr.trashedPageId || null });
        return res.status(409).json({
          status: "error",
          code: "slug_in_trash",
          message: slugErr.message,
          trashedPageId: slugErr.trashedPageId || null
        });
      }
    }

    // Workspace lock + unchanged-page check (throws a publishStep error → rollback below).
    let lockedWorkspace = null;
    if (publishGeneratorDraftId != null) {
      const wsLock = await recruitmentPublishTransaction.lockWorkspaceForPublish(conn, {
        workspace: publishWorkspace,
        storeReady: workspaceStoreReady,
        draftId: publishGeneratorDraftId,
        recruitmentId: publishRecruitmentId,
        recruitmentEventId: publishRecruitmentEventId,
        pageRow: previousRow,
        lockedEvent: publishRecruitmentEventId != null ? lockedEventRow : undefined
      });
      lockedWorkspace = wsLock && wsLock.workspace ? wsLock.workspace : null;
    }
    if (publishRecruitmentId != null && !lockedWorkspace) {
      await conn.rollback();
      return sendDraftCheckFailure(
        res,
        { ok: false, httpStatus: 409, code: "update_workspace_required", message: `Recruitment #${publishRecruitmentId} is updated only through its Combined Update Draft. Nothing was published.` },
        publishGeneratorDraftId,
        req
      );
    }

    // The canonical page keeps its title: a recruitment update changes it only with an explicit,
    // reasoned title change; an untouched title or line of a live page is kept as published.
    let canonicalTitle = null;
    if (previousRow) {
      const liveTitle = String(previousRow.title || "");
      const requestedTitle = rawSubmittedTitle != null ? rawSubmittedTitle : String(title || "").trim();
      if (lockedWorkspace) {
        const reason = typeof req.body.titleChangeReason === "string" ? req.body.titleChangeReason.trim() : "";
        const authorized = req.body.confirmTitleChange === true && reason.length >= TITLE_CHANGE_REASON_MIN;
        if (requestedTitle && requestedTitle !== liveTitle.trim() && authorized) {
          title = requestedTitle;
          canonicalTitle = { changed: true, previous: liveTitle, title, reason };
        } else {
          canonicalTitle = { changed: false, preserved: requestedTitle !== liveTitle.trim(), title: liveTitle, requested: requestedTitle || null };
          title = liveTitle;
        }
      } else if (rawSubmittedTitle != null && rawSubmittedTitle === liveTitle.trim()) {
        title = liveTitle;
      }
      if (!lockedWorkspace && rawSubmittedText) {
        text = preserveUntouchedLines(rawSubmittedText, text, previousRow.raw_text);
        contentAnalysis = analyzeJobContent(text);
        parserWarnings = contentAnalysis.legacyWarnings;
      }
    }
    if (publishRecruitmentId != null) {
      const statusCheck = evaluatePageStatusForStage({
        requestedStatus: normalizedStatus,
        existingStatus: previousRow ? previousRow.status : null,
        eventType: publishEventType
      });
      if (!statusCheck.ok) {
        await conn.rollback();
        return sendDraftCheckFailure(res, statusCheck, publishGeneratorDraftId, req);
      }
      // Bound stages that announce a homepage section write that section, even if the form still
      // has the previous page status (for example Document on a Document Verification update).
      const mappedStatus = EVENT_PAGE_STATUS[normalizeEventType(publishEventType)];
      if (mappedStatus) {
        normalizedStatus = mappedStatus;
        finalLastDate = mappedStatus === "latest job" ? normalizedLastDate : null;
      }
    }

    // Content the Review Center rejected (same update, same source URL or same substantive text)
    // needs a new review or a written override; the draft row is locked, so its content is fixed.
    const rejectedCheck = await rejectedContentGate.evaluateRejectedContentForPublish({
      draftRow: publishDraftRow,
      draftId: publishGeneratorDraftId,
      publishText: text,
      existingPageText: previousRow ? previousRow.raw_text || null : null
    });
    if (!rejectedCheck.ok) {
      const override =
        rejectedCheck.code === "rejected_content_review_required"
          ? rejectedContentGate.readOverrideReason(req.body.rejectedContentOverrideReason)
          : { provided: false, valid: false };
      if (!override.valid) {
        await conn.rollback();
        logger.warn("generator: Manual Publish refused — previously rejected content", {
          draftId: publishGeneratorDraftId,
          slug,
          code: rejectedCheck.code,
          strength: rejectedCheck.strength || null,
          reviewIds: (rejectedCheck.matches || []).map((m) => m.reviewId),
          cause: rejectedCheck.cause || null
        });
        if (rejectedCheck.code === "rejected_content_review_required") {
          await rejectedContentGate.recordRejectedContentRefusal({ req, draftId: publishGeneratorDraftId, evaluation: rejectedCheck, code: rejectedCheck.code });
        }
        const invalidOverride = override.provided;
        return res.status(invalidOverride ? 400 : rejectedCheck.statusCode).json({
          status: "error",
          code: invalidOverride ? "rejected_content_override_reason_invalid" : rejectedCheck.code,
          message: invalidOverride ? override.message : rejectedCheck.message,
          ...(rejectedCheck.matches
            ? {
                rejectedContent: {
                  strength: rejectedCheck.strength,
                  matches: rejectedCheck.matches,
                  missingEvidence: rejectedCheck.missingEvidence || [],
                  overrideReasonMinLength: rejectedContentGate.OVERRIDE_REASON_MIN_LENGTH
                }
              }
            : {})
        });
      }
      try {
        await rejectedContentGate.recordRejectedContentOverride(conn, {
          req,
          draftId: publishGeneratorDraftId,
          pageSlug: slug,
          evaluation: rejectedCheck,
          reason: override.reason
        });
      } catch (auditErr) {
        await conn.rollback();
        const own = Boolean(auditErr && Number.isInteger(auditErr.statusCode) && /^publish_override_/.test(String(auditErr.code || "")));
        logger.error("generator: rejected-content override not recorded — publish refused", {
          draftId: publishGeneratorDraftId,
          message: auditErr && auditErr.message ? auditErr.message : String(auditErr)
        });
        return res.status(own ? auditErr.statusCode : 500).json({
          status: "error",
          code: own ? auditErr.code : "publish_override_audit_failed",
          message: own ? auditErr.message : "The rejected-content override could not be recorded in the audit log, so nothing was published."
        });
      }
      logger.warn("generator: Manual Publish of previously rejected content — override recorded", {
        draftId: publishGeneratorDraftId,
        slug,
        strength: rejectedCheck.strength,
        reviewIds: rejectedCheck.matches.map((m) => m.reviewId)
      });
    }

    // Recruitment-bound draft → existing canonical page: publish the Combined Preview content.
    const combinedPublish = resolveCombinedPublishContent({
      draftRow: publishDraftRow,
      recruitmentId: publishRecruitmentId,
      eventType: publishEventType,
      resolution: publishCanonicalResolution,
      oldSlug: oldSlugNormalized,
      existingPage: previousRow,
      text,
      formDates: { lastDate: finalLastDate },
      fields: {
        postName: normalizedPostName,
        totalPosts: normalizedTotalPosts,
        advertisementNo: normalizedAdvertisementNo,
        category,
        qualification: normalizedQualification,
        state: normalizedState,
        department: normalizedDepartment
      }
    });
    if (combinedPublish.applied && combinedPublish.dateConflictGate && !combinedPublish.dateConflictGate.allowed) {
      await conn.rollback();
      const gate = combinedPublish.dateConflictGate;
      const code = dateConflictRefusalCode(gate);
      logger.warn("generator: Manual Publish refused — Important Dates need a reviewer decision", {
        slug,
        code,
        generatorDraftId: publishGeneratorDraftId,
        recruitmentId: publishRecruitmentId,
        unresolved: gate.unresolved,
        unableToVerify: gate.unableToVerify,
        stale: gate.stale,
        applyFailures: gate.applyFailures.length,
        fieldMismatches: gate.fieldMismatches.length,
        rejectedMentions: gate.rejectedMentions.length,
        reviewRequired: gate.reviewRequired.length
      });
      const open = gate.unresolved + gate.unableToVerify;
      const message = gate.applyFailures.length
        ? "A recorded date-conflict decision could not be applied to the content being published. Reload the draft and check Draft Review → Manual Publish checks. Nothing was published."
        : code === "date_conflict_unresolved"
          ? `Date Conflict — Human Review Required: ${open} Important Dates value(s) disagree with the published page and have no accepted value. Accept the existing or the proposed value in Draft Review → Manual Publish checks, or edit the draft. Nothing was published.`
          : code === "date_conflict_stale"
            ? `Date Conflict — decision out of date: the draft's dates changed after ${gate.stale} decision(s) were recorded. Review the conflict again in Draft Review → Manual Publish checks. Nothing was published.`
            : code === "date_conflict_field_mismatch"
              ? `Date Conflict — form field disagrees: ${gate.fieldMismatches.map((m) => `${m.field} is ${m.formValue} but the accepted ${m.factLabel} is ${m.acceptedValue}`).join("; ")}. In Draft Review → Manual Publish checks, set Last Date to the accepted date (or clear it), or record a new decision. Nothing was published.`
              : code === "date_conflict_rejected_value_in_content"
                ? `Date Conflict — a rejected date is still in the content: ${gate.rejectedMentions.map((m) => `${m.rejectedValue} (${m.factLabel}) in ${m.section || "the text"}`).join("; ")}. Edit those lines in the draft. Nothing was published.`
                : `Important Dates — Human Review Required: ${gate.reviewRequired.length} row(s) whose date cannot be attached to an event automatically. Rewrite them as “Label : date” rows in the draft. Nothing was published.`;
      return res.status(409).json({
        status: "error",
        code,
        message,
        dateConflicts: combinedPublish.dateConflicts.map((c) => ({
          conflictId: c.conflictId,
          fact: c.fact,
          factLabel: c.factLabel,
          status: c.status,
          ...(c.staleResolution ? { stale: { reason: c.staleResolution.reason, revision: c.revision } } : {}),
          values: c.candidates.map((cand) => ({ origin: cand.origin, value: cand.value, labels: cand.rows.map((r) => r.label) }))
        })),
        fieldMismatches: gate.fieldMismatches,
        rejectedMentions: gate.rejectedMentions,
        reviewRequired: gate.reviewRequired.map((r) => ({ reviewId: r.reviewId, kind: r.kind, message: r.message, line: r.line || null, rows: r.rows || null }))
      });
    }
    if (combinedPublish.applied && combinedPublish.linkGate && !combinedPublish.linkGate.allowed) {
      await conn.rollback();
      const linkGate = combinedPublish.linkGate;
      const conflicts = linkGate.conflicts.filter((c) => c.status !== "resolved");
      logger.warn("generator: Manual Publish refused — Important Links need a reviewer decision", {
        slug,
        generatorDraftId: publishGeneratorDraftId,
        recruitmentId: publishRecruitmentId,
        conflicts: linkGate.conflicts.length,
        unresolved: linkGate.unresolved,
        keepForReview: linkGate.keepForReview,
        stale: linkGate.stale,
        applyFailures: (linkGate.applyFailures || []).length
      });
      return res.status(409).json({
        status: "error",
        code: "link_conflict_review_required",
        message: (linkGate.applyFailures || []).length
          ? "A recorded link decision could not be applied to the content being published. Reload the draft and check Important Links in Draft Review → Manual Publish checks. Nothing was published."
          : `Important Links — Human Review Required: ${conflicts
              .map((c) => `“${c.label}” is ${c.current} on the published page but ${c.proposed} in this update${c.staleResolution ? " (earlier decision no longer applies)" : c.status === "keep_for_review" ? " (kept for review)" : ""}`)
              .join("; ")}. The published link is never replaced automatically. In Draft Review → Manual Publish checks choose Accept Replacement or Keep Existing, or give the new link its own label in the draft. Nothing was published.`,
        linkConflicts: linkGate.conflicts.map((c) => ({
          conflictId: c.conflictId,
          section: c.section,
          label: c.label,
          current: c.current,
          proposed: c.proposed,
          reason: c.reason,
          status: c.status,
          ...(c.staleResolution ? { stale: { reason: c.staleResolution.reason, revision: c.revision } } : {})
        })),
        linkApplyFailures: linkGate.applyFailures || []
      });
    }
    if (combinedPublish.applied) {
      text = combinedPublish.text;
      contentAnalysis = analyzeJobContent(text);
      parserWarnings = contentAnalysis.legacyWarnings;
      normalizedPostName = combinedPublish.fields.postName;
      normalizedTotalPosts = combinedPublish.fields.totalPosts;
      normalizedAdvertisementNo = combinedPublish.fields.advertisementNo;
      category = combinedPublish.fields.category;
      normalizedQualification = combinedPublish.fields.qualification;
      normalizedState = combinedPublish.fields.state;
      normalizedDepartment = combinedPublish.fields.department;
      logger.info("generator: combined publish (existing canonical page + draft update)", {
        slug,
        pageId: combinedPublish.canonicalPageId,
        recruitmentId: publishRecruitmentId,
        generatorDraftId: publishGeneratorDraftId,
        added: combinedPublish.sectionDiff.added,
        modified: combinedPublish.sectionDiff.modified,
        preservedFields: combinedPublish.preservedFields
      });
    }

    // Authoritative re-check on the exact page text this transaction writes (after any merge).
    if (lockedWorkspace) {
      const finalContent = evaluateStageContent({ eventType: publishEventType, texts: [{ source: "final_page", text }] });
      if (!finalContent.ok) {
        await conn.rollback();
        return sendDraftCheckFailure(res, finalContent, publishGeneratorDraftId, req);
      }
    }

    let finalHTML;
    try {
      finalHTML = await pipeline.buildJobHtml({
        title,
        text,
        slug,
        category,
        normalizedStatus,
        postName: normalizedPostName,
        totalPosts: normalizedTotalPosts,
        advertisementNo: normalizedAdvertisementNo,
        department: normalizedDepartment,
        state: normalizedState,
        qualification: normalizedQualification
      });
    } catch (buildErr) {
      await conn.rollback();
      await logGeneratorActivity(req, {
        action: "page_template_generate",
        target: formatPageTarget(slug, title),
        status: "fail"
      });
      return res.status(500).json({ status: "error", message: "Failed to build page HTML" });
    }

    try {
      const relatedItems = await getRelatedPagesForSlug(slug, 6);
      finalHTML = embedRelatedJobsInJobHtml(finalHTML, slug, relatedItems);
    } catch (embedErr) {
      logger.warn("generator: related embed skipped", {
        slug,
        message: embedErr && embedErr.message ? embedErr.message : String(embedErr)
      });
    }

    let savedPageId;

    const sanitizedBadges = Array.isArray(req.body.badges) ? req.body.badges : [];
    const publishActor = publishAuditContext(req, "manual_publish.transaction");
    let replacedVersion = null;

    if (oldSlug) {
      // Immutable copy of the content being replaced; mandatory for a recruitment-bound publish.
      replacedVersion = await recruitmentPublishTransaction.snapshotPageBeforeUpdate(conn, {
        previousRow,
        required: publishRecruitmentId != null,
        recruitmentId: publishRecruitmentId,
        draftId: publishGeneratorDraftId,
        workspaceId: lockedWorkspace ? lockedWorkspace.id : null,
        eventId: publishRecruitmentEventId,
        eventType: publishEventType,
        actor: publishActor.actor,
        changeSummary: [
          publishEventType ? `${eventTypeLabel(publishEventType)} update` : "Page update",
          publishGeneratorDraftId != null ? `draft #${publishGeneratorDraftId}` : "direct edit",
          canonicalTitle && canonicalTitle.changed ? `title changed (${canonicalTitle.reason.slice(0, 200)})` : null,
          combinedPublish.applied && combinedPublish.sectionDiff
            ? `sections added: ${combinedPublish.sectionDiff.added.join(", ") || "none"}; changed: ${combinedPublish.sectionDiff.modified.join(", ") || "none"}`
            : null
        ]
          .filter(Boolean)
          .join(" · ")
      });
      const result = await pageRepository.updatePageBySlug(
        {
          title,
          slug,
          finalHTML,
          text,
          normalizedStatus,
          category,
          qualification: normalizedQualification,
          state: normalizedState,
          department: normalizedDepartment,
          postName: normalizedPostName,
          totalPosts: normalizedTotalPosts,
          advertisementNo: normalizedAdvertisementNo,
          lastDate: finalLastDate,
          position: normalizedPosition,
          breaking: req.body.breaking,
          breakingOrder: req.body.breakingOrder || 0,
          eventTime: req.body.eventTime || null,
          badges: sanitizedBadges
        },
        conn
      );

      if (!result.affectedRows) {
        throw new Error("Page not found for update");
      }
      savedPageId = await pageRepository.selectIdBySlug(slug, conn);
    } else {
      savedPageId = await pageRepository.insertPage(
        {
          title,
          slug,
          finalHTML,
          text,
          normalizedStatus,
          category,
          qualification: normalizedQualification,
          state: normalizedState,
          department: normalizedDepartment,
          postName: normalizedPostName,
          totalPosts: normalizedTotalPosts,
          advertisementNo: normalizedAdvertisementNo,
          lastDate: finalLastDate,
          position: normalizedPosition,
          breaking: req.body.breaking,
          breakingOrder: req.body.breakingOrder || 0,
          eventTime: req.body.eventTime || null,
          badges: sanitizedBadges
        },
        conn
      );
    }

    if (!savedPageId) {
      await conn.rollback();
      return res.status(500).json({ status: "error", message: "Failed to resolve saved page id" });
    }

    await smallBoxService.assignSmallBoxSlot({
      pageId: savedPageId,
      slot: smallBoxSlot,
      conn
    });

    if (publishGeneratorDraftId != null) {
      const marked = await generatorDraftService.markDraftPublishedInTransaction(
        conn,
        publishGeneratorDraftId,
        {
          publishedSlug: slug,
          publishedPageId: savedPageId,
          lockedPayload: publishDraftRow && publishDraftRow.payload,
          publishRecord: buildPublishRecord({
            req,
            draftRow: publishDraftRow,
            combinedPublish,
            eventType: publishEventType,
            recruitmentId: publishRecruitmentId,
            recruitmentEventId: publishRecruitmentEventId,
            slug,
            pageId: savedPageId,
            pageExisted: Boolean(oldSlugNormalized)
          })
        }
      );
      if (!marked) {
        await conn.rollback();
        return res.status(409).json({
          status: "error",
          code: "draft_changed_during_publish",
          message: "The draft is no longer an open draft. Nothing was published."
        });
      }
    }

    // Stage event, page linkage, lifecycle projection and the update workspace commit with the page.
    let lifecycleInTransaction = null;
    if (publishRecruitmentId != null && publishRecruitmentEventId != null) {
      lifecycleInTransaction = await recruitmentPublishTransaction.applyLifecycleInTransaction(conn, {
        recruitmentId: publishRecruitmentId,
        recruitmentEventId: publishRecruitmentEventId,
        eventType: publishEventType,
        lockedEvent: lockedEventRow,
        projectStage: publishLifecycle ? publishLifecycle.projectStage !== false : true,
        pageId: savedPageId,
        previousLinkage: previousRow ? associationOf(previousRow) : { recruitmentId: null, recruitmentEventId: null },
        workspace: lockedWorkspace,
        pageVersionId: replacedVersion && replacedVersion.versionId ? replacedVersion.versionId : null,
        audit: publishActor
      });
    }

    // The file system is not part of the transaction: stage the HTML (a failure rolls back and leaves
    // the live file untouched), commit, then atomically replace the live file. A failed replace after
    // commit is reported as recovery-required, never as success.
    try {
      stagedHtml = await pipeline.stageJobHtmlFile(slug, finalHTML);
    } catch (e) {
      await conn.rollback();
      await logGeneratorActivity(req, {
        action: "page_template_generate",
        target: formatPageTarget(slug, title),
        status: "fail"
      });
      logger.error("generator: staging job HTML failed — transaction rolled back, live file untouched", {
        slug,
        message: e && e.message ? e.message : String(e)
      });
      return res.status(500).json({
        status: "error",
        code: "page_html_stage_failed",
        message: "Failed to write HTML file. Nothing was published."
      });
    }

    await conn.commit();
    committed = true;
    logger.info("generator: transaction committed", { slug, savedPageId });

    let htmlWriteFailure = null;
    try {
      await pipeline.commitStagedJobHtmlFile(stagedHtml);
    } catch (e) {
      htmlWriteFailure = e;
      await pipeline.discardStagedJobHtmlFile(stagedHtml);
      logger.error("generator: page committed but HTML file not replaced — recovery required", {
        slug,
        pageId: savedPageId,
        message: e && e.message ? e.message : String(e)
      });
    }
    if (!htmlWriteFailure) {
      await pipeline.removeOldJobFile(previousRow && previousRow.slug ? String(previousRow.slug) : oldSlugNormalized, slug);
    }

    const cacheSlugs = [];
    if (oldSlug) cacheSlugs.push(String(oldSlug).trim().replace(/^\/+|\.html$/gi, ""));
    cacheSlugs.push(slug);
    await invalidatePageCaches(cacheSlugs);

    const linkResult = await runPostPublishRecruitmentLink({
      savedPageId,
      body:
        publishGeneratorDraftId != null
          ? {
              generatorDraftId: publishGeneratorDraftId,
              recruitment_id: publishRecruitmentId,
              recruitment_event_id: publishRecruitmentEventId
            }
          : req.body || {},
      getDraftById:
        publishGeneratorDraftId != null
          ? async () => publishDraftRow
          : (id) => generatorDraftService.getDraftById(id),
      linkPage: recruitmentPageLinkService.linkPage,
      isEnabled: isRecruitmentEditorialAttachmentEnabled(),
      audit: { ...publishAuditContext(req, "manual_publish.post_publish_link"), allowRebind: false }
    });
    if (linkResult.linked === false && linkResult.error) {
      logger.warn("generator: post-publish recruitment link failed", {
        slug,
        pageId: savedPageId,
        message:
          linkResult.error && linkResult.error.message
            ? linkResult.error.message
            : String(linkResult.error)
      });
    } else if (linkResult.linked) {
      logger.info("generator: post-publish recruitment link applied", {
        slug,
        pageId: savedPageId,
        recruitmentId: linkResult.recruitment_id
      });
    }

    const confirmIdentity =
      req.body &&
      (req.body.confirmRecruitmentIdentity === true ||
        String(req.body.confirmRecruitmentIdentity || "").toLowerCase() === "true");
    // Never a fallback for a stage update: only a plain announcement may create a recruitment.
    const stageUpdateIntent =
      (publishLifecycle && publishLifecycle.lifecycleUpdate) ||
      Boolean(publishDraftEventTypeHint && publishDraftEventTypeHint !== "notification" && publishDraftEventTypeHint !== "short_notification");
    let recruitmentCreateNote = null;
    if (
      confirmIdentity &&
      !stageUpdateIntent &&
      !oldSlugNormalized &&
      !(linkResult && linkResult.recruitment_id) &&
      !(publishRecruitmentId != null) &&
      isRecruitmentEditorialAttachmentEnabled()
    ) {
      try {
        const notice = {
          title,
          content: text,
          organization: normalizedDepartment || null,
          advertisementNo: normalizedAdvertisementNo || null,
          postName: normalizedPostName || null
        };
        const identity = extractRecruitmentAttributes(notice);
        const createCheck = hasHighIdentity(identity) ? await evaluateConfirmedRecruitmentCreate(notice, identity) : null;
        if (createCheck && !createCheck.allowed) {
          recruitmentCreateNote = `No new Recruitment was created (${createCheck.reason}${
            createCheck.candidates.length ? `; existing candidate(s): ${createCheck.candidates.map((c) => `#${c.recruitmentId} ${c.level}`).join(", ")}` : ""
          }). To attach this page to the existing Recruitment, choose that Recruitment for the draft in the Generator or in Draft Review and publish again, or resolve the match in Review Center.`;
          logger.warn("generator: confirmRecruitmentIdentity create refused", {
            slug,
            pageId: savedPageId,
            reason: createCheck.reason,
            matchLevel: createCheck.matchLevel,
            candidates: createCheck.candidates
          });
        } else if (createCheck) {
          const created = await recruitmentLifecycleService.createHumanApprovedRecruitment({
            notice: {
              ...notice,
              advertisementNo: identity.advertisementNo || normalizedAdvertisementNo,
              organization: identity.organization || normalizedDepartment,
              examName: identity.examName || normalizedPostName,
              recruitmentYear: identity.recruitmentYear
            },
            eventType: "notification"
          });
          if (created && created.recruitment && created.recruitment.id) {
            publishRecruitmentId = created.recruitment.id;
            logger.info("generator: human-confirmed recruitment created", {
              slug,
              pageId: savedPageId,
              recruitmentId: created.recruitment.id
            });
          }
        }
      } catch (createErr) {
        recruitmentCreateNote =
          "No new Recruitment was created: existing recruitments could not be checked for the same identity. Create or link it in Recruitments.";
        logger.warn("generator: confirmRecruitmentIdentity create skipped", {
          message: createErr && createErr.message ? createErr.message : String(createErr)
        });
      }
    }

    // Atomic finalize: draft mark-published + linkage + event activate + stage projection.
    // Runs only after the page transaction committed (also when the HTML replace then failed, so
    // recovery only has to rewrite the file, never repeat the publish).
    let lifecycleNote = null;
    let atomicFinalize = null;
    try {
      atomicFinalize = await finalizeLifecyclePublish({
        savedPageId,
        publishedSlug: slug,
        generatorDraftId: publishGeneratorDraftId,
        draftMarkedInTransaction: publishGeneratorDraftId != null,
        recruitmentId: publishRecruitmentId || (linkResult && linkResult.recruitment_id) || null,
        recruitmentEventId: publishRecruitmentEventId,
        eventType: publishEventType,
        projectStage: publishLifecycle ? publishLifecycle.projectStage !== false : true,
        author: req.user && req.user.username ? req.user.username : "generator",
        audit: publishAuditContext(req, "manual_publish.finalize"),
        publishedContent: {
          text,
          fields: {
            totalPosts: normalizedTotalPosts,
            lastDate: finalLastDate,
            advertisementNo: normalizedAdvertisementNo,
            postName: normalizedPostName
          },
          dateConflicts: combinedPublish.applied ? combinedPublish.dateConflicts : []
        },
        lifecycleAppliedInTransaction: Boolean(lifecycleInTransaction && lifecycleInTransaction.applied)
      });
      if (atomicFinalize && atomicFinalize.ok) {
        lifecycleNote = "Lifecycle finalize complete (draft/history, linkage, event, stage).";
      } else if (atomicFinalize && atomicFinalize.errors && atomicFinalize.errors.length) {
        lifecycleNote = `Page published. Lifecycle finalize incomplete (repair needed): ${atomicFinalize.errors
          .map((e) => e.step)
          .join(", ")}. ${atomicFinalize.repairHint || ""}`.trim();
        logger.warn("generator: atomic finalize incomplete — repair needed", {
          slug,
          repairNeeded: true,
          errors: atomicFinalize.errors
        });
      }
      if (publishLifecycle && publishLifecycle.stageNote) {
        lifecycleNote = `${lifecycleNote ? `${lifecycleNote} ` : ""}${publishLifecycle.stageNote}`;
      }
    } catch (finalizeErr) {
      lifecycleNote =
        "Page published. Lifecycle finalize failed — verify draft/event/page linkage manually.";
      logger.warn("generator: atomic finalize threw", {
        message: finalizeErr && finalizeErr.message ? finalizeErr.message : String(finalizeErr)
      });
    }
    if (recruitmentCreateNote) {
      lifecycleNote = `${lifecycleNote ? `${lifecycleNote} ` : ""}${recruitmentCreateNote}`;
    }

    const pageTarget = formatPageTarget(slug, title);
    if (!oldSlugNormalized) {
      await logGeneratorActivity(req, {
        action: "page_create",
        target: pageTarget,
        status: "success"
      });
    } else {
      await logGeneratorActivity(req, {
        action: "page_update",
        target: pageTarget,
        status: "success"
      });
      const prevStatus = previousRow ? normalizeStatus(previousRow.status) : "";
      if (prevStatus && prevStatus !== normalizedStatus) {
        await logGeneratorActivity(req, {
          action: "page_status_change",
          target: `${slug} (${prevStatus} → ${normalizedStatus})`,
          status: "success"
        });
      }
      if (oldSlugNormalized && oldSlugNormalized !== slug) {
        await logGeneratorActivity(req, {
          action: "page_slug_change",
          target: `${oldSlugNormalized} → ${slug}`,
          status: "success"
        });
      }
    }
    await logGeneratorActivity(req, {
      action: "page_publish",
      target: pageTarget,
      status: htmlWriteFailure ? "fail" : "success"
    });

    requestSitemapRefresh(oldSlugNormalized ? "page_update" : "page_publish", {
      eventType: oldSlugNormalized ? "updated" : "published",
      slug,
      pageKind: publishRecruitmentId != null ? "recruitment" : "general",
      notifyGoogle: true,
      meaningful: true
    });

    const url = `/${slug}`;
    if (htmlWriteFailure) {
      await logGeneratorActivity(req, {
        action: "page_html_write_failed_after_commit",
        target: pageTarget,
        status: "fail"
      });
      const recoveryBase = `/api/admin/pages/${encodeURIComponent(slug)}`;
      return res.status(500).json({
        success: false,
        status: "error",
        code: "page_html_write_failed_after_commit",
        committed: true,
        recoveryRequired: true,
        message: `The page was saved (page #${savedPageId}, ${url}) but its HTML file could not be written, so the public page is missing or out of date. Do not publish again — run HTML recovery for this page.`,
        data: {
          url,
          id: savedPageId,
          slug,
          expectedContentSha256: stagedHtml.sha256,
          recovery: {
            statusUrl: `${recoveryBase}/html-status`,
            recoverUrl: `${recoveryBase}/html-recovery`
          },
          lifecycleNote,
          draftMarkedPublished: publishGeneratorDraftId != null,
          atomicFinalize: atomicFinalize
            ? {
                ok: atomicFinalize.ok,
                repairNeeded: atomicFinalize.repairNeeded === true,
                repairHint: atomicFinalize.repairHint || null,
                errors: atomicFinalize.errors || []
              }
            : null
        }
      });
    }
    return res.json({
      success: true,
      status: "success",
      data: {
        url,
        id: savedPageId,
        title: String(title || ""),
        content: String(text || ""),
        post_name: normalizedPostName,
        category: String(category || ""),
        warnings: parserWarnings,
        contentAnalysis,
        lifecycleNote,
        canonicalTitle,
        combinedPublish: combinedPublish.applied
          ? {
              applied: true,
              recruitmentId: publishRecruitmentId,
              pageId: combinedPublish.canonicalPageId,
              slug: combinedPublish.canonicalSlug,
              added: combinedPublish.sectionDiff.added,
              modified: combinedPublish.sectionDiff.modified,
              preservedFields: combinedPublish.preservedFields,
              eventType: publishEventType,
              changeProposal: combinedPublish.changeProposal
            }
          : { applied: false, reason: combinedPublish.reason },
        pageVersion:
          replacedVersion && replacedVersion.versionId
            ? { id: replacedVersion.versionId, versionNo: replacedVersion.versionNo, preserved: "previous published content" }
            : null,
        lifecycleTransaction: lifecycleInTransaction,
        draftMarkedPublished: Boolean(
          atomicFinalize && atomicFinalize.draft && atomicFinalize.draft.skipped === false
        ),
        atomicFinalize: atomicFinalize
          ? {
              ok: atomicFinalize.ok,
              repairNeeded: atomicFinalize.repairNeeded === true,
              incomplete: atomicFinalize.incomplete === true,
              repairHint: atomicFinalize.repairHint || null,
              errors: atomicFinalize.errors || []
            }
          : null,
        repairNeeded: Boolean(atomicFinalize && atomicFinalize.repairNeeded)
      },
      url,
      id: savedPageId,
      title: String(title || ""),
      content: String(text || ""),
      post_name: normalizedPostName,
      category: String(category || ""),
      warnings: parserWarnings,
      contentAnalysis,
      lifecycleNote,
      repairNeeded: Boolean(atomicFinalize && atomicFinalize.repairNeeded)
    });
  } catch (err) {
    if (committed) {
      logger.error("generator: error after the page transaction committed", {
        message: err && err.message ? err.message : String(err)
      });
      return res.status(500).json({
        status: "error",
        code: "publish_post_commit_error",
        committed: true,
        message:
          "The page was saved, but a later publish step failed. Check the page's HTML status and lifecycle before doing anything else; do not publish again."
      });
    }
    if (conn) {
      await conn.rollback();
      logger.error("generator: transaction rolled back (no DB commit — any insert/update in this request discarded)", {
        message: err && err.message ? err.message : String(err)
      });
    }
    if (stagedHtml) await pipeline.discardStagedJobHtmlFile(stagedHtml);

    if (err && err.publishStep === true && Number.isInteger(err.statusCode)) {
      logAssociationRejection(req, err.code, { draftId: req.body && req.body.generatorDraftId ? String(req.body.generatorDraftId) : null });
      return res.status(err.statusCode).json({
        status: "error",
        code: err.code,
        message: err.message,
        ...(err.pendingUpdate ? { pendingUpdate: err.pendingUpdate } : {})
      });
    }

    logger.error("generator route failed", {
      route: "/api/admin/pages",
      status: 500,
      message: err && err.message ? err.message : "Internal Server Error"
    });

    return res.status(500).json({
      status: "error",
      message: "Internal Server Error"
    });
  } finally {
    if (conn) conn.release();
  }
};

async function analyzePageContent(req, res) {
  const text = String(req.body?.text || req.body?.content || "").trim();
  const analysis = analyzeJobContent(text);
  return res.json({
    success: true,
    data: analysis
  });
}

module.exports = { generatePage, analyzePageContent };
