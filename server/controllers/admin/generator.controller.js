const db = require("../../config/db");
const pageRepository = require("../../repositories/page.repository");
const { invalidatePageCaches } = require("../../services/cache.services");
const { writeSitemapFile } = require("../../lib/sitemapGenerator");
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
const { snapshotPublishedPage } = require("../../lib/recruitment/pageSnapshot");
const recruitmentLifecycleService = require("../../services/recruitmentLifecycle.service");
const { hasHighIdentity } = require("../../lib/recruitment/lifecycleSafety");
const { extractRecruitmentAttributes } = require("../../lib/recruitment/recruitmentMatcher");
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
  parseRequestedId,
  INVALID_ID
} = require("../../lib/recruitment/publishDraftGuard");
const { resolvePublishLifecycle } = require("../../lib/recruitment/publishLifecycleGuard");
const { EXCLUDED_EVENT_STATUSES } = require("../../lib/recruitment/authoritativeRecruitmentStage");
const { auditContextFromRequest } = require("../../services/associationAudit.service");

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
  "eventRecruitmentId"
]);

function sendDraftCheckFailure(res, check, draftId, req = null) {
  if (check.httpStatus >= 500) {
    logger.error("generator: draft publish checks failed internally — publish refused", {
      draftId,
      code: check.code,
      message: check.cause && check.cause.message ? check.cause.message : null
    });
  } else if (check.code !== "template_validation_blocks_publish") {
    const ids = {};
    for (const key of ASSOCIATION_REJECTION_FIELDS) if (check[key] !== undefined) ids[key] = check[key];
    logAssociationRejection(req, check.code, { draftId: draftId || null, ...ids });
  }
  const body = { status: "error", code: check.code, message: check.message };
  for (const key of [
    "blocks",
    "templateBuilderHref",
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
    "eventRecruitmentId"
  ]) {
    if (check[key] !== undefined) body[key] = check[key];
  }
  return res.status(check.httpStatus).json(body);
}

/** Audit actor for association changes made by a publish (same fallback as the publish author). */
function publishAuditContext(req, workflow) {
  const ctx = auditContextFromRequest(req, { workflow });
  return ctx.actor ? ctx : { ...ctx, actor: "generator" };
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
      title,
      status = "new",
      category: categoryInput = "",
      text: bodyText,
      content,
      pageUrl,
      oldSlug
    } = req.body;
    let category = categoryInput;
    let text = bodyText || content || "";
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

    const normalizedStatus = normalizeStatus(status);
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
    const finalLastDate = normalizedStatus === "latest job" ? normalizedLastDate : null;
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
    let requireExistingPageOwnership = false;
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
        requestRecruitmentEventId: req.body.recruitment_event_id
      });
      if (!draftCheck.ok) return sendDraftCheckFailure(res, draftCheck, draftIdRaw, req);
      publishDraftRow = draftRow;
      publishRecruitmentId = draftCheck.recruitmentId;
      publishRecruitmentEventId = draftCheck.recruitmentEventId;
      publishDraftEventTypeHint = draftCheck.eventTypeHint || null;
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
        publishRecruitmentId = reqRid;
        publishRecruitmentEventId = reqEid === undefined ? null : reqEid;
        if (!isRecruitmentEditorialAttachmentEnabled()) {
          // Without the editorial attachment workflow a publish may only repeat the page's own binding.
          if (!oldSlug) {
            logAssociationRejection(req, "recruitment_binding_requires_workflow", { requestedRecruitmentId: reqRid });
            return res.status(409).json({
              status: "error",
              code: "recruitment_binding_requires_workflow",
              message:
                "A new page cannot be attached to a recruitment from the publish request. Save a draft and bind it in Review Center / Recruitments → Draft binding. Nothing was published."
            });
          }
          requireExistingPageOwnership = true;
        }
      }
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

    if (publishRecruitmentId != null) {
      try {
        const resolution =
          await recruitmentPageLinkService.resolveCanonicalPublicPage(publishRecruitmentId);
        publishCanonicalResolution = resolution || null;
        const guard = evaluateSamePagePublishGuard({
          oldSlug: oldSlug || null,
          resolution,
          isLifecycleUpdate: isLifecycleUpdateEvent(publishEventType),
          eventType: publishEventType
        });
        if (!guard.allowed) {
          return res.status(409).json({
            status: "error",
            code: guard.code,
            message: guard.message,
            existingSlug: guard.existingSlug || null,
            generatorHref: guard.generatorHref || null,
            linkedPublicPage: resolution
          });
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

    conn = await db.getConnection();
    await conn.beginTransaction();

    if (publishGeneratorDraftId != null) {
      // Re-check the locked row: a correction or rebind committed since the first check wins.
      const lockedDraft = await generatorDraftService.lockDraftForUpdate(conn, publishGeneratorDraftId);
      const lockedCheck = evaluateDraftForPublish({
        draftRow: lockedDraft,
        draftId: publishGeneratorDraftId,
        requestRecruitmentId: req.body.recruitment_id,
        requestRecruitmentEventId: req.body.recruitment_event_id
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
      publishDraftRow = lockedDraft;
    }

    if (publishRecruitmentEventId != null) {
      // The event checked above must still be the same, current event of this recruitment.
      const lockedEvent = await recruitmentEventRepository.findRecruitmentEventByIdForUpdate(conn, publishRecruitmentEventId);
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
        return res.status(400).json({ status: "error", message: "Invalid page id for this slug" });
      }
      previousRow = await pageRepository.findPublicRowBySlug(os, conn);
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
            "This public page belongs to a different Recruitment. Open that Recruitment's page, or fix Recruitment ↔ Page linkage before publishing.",
          existingSlug: os,
          generatorHref: "/admin/recruitments"
        });
      }
      if (requireExistingPageOwnership && !(previousRow && Number(previousRow.recruitment_id) === Number(publishRecruitmentId))) {
        await conn.rollback();
        logAssociationRejection(req, "recruitment_binding_requires_workflow", {
          requestedRecruitmentId: publishRecruitmentId,
          pageId: previousRow && previousRow.id != null ? Number(previousRow.id) : null
        });
        return res.status(409).json({
          status: "error",
          code: "recruitment_binding_requires_workflow",
          message:
            "This page is not linked to that recruitment. Link it in Recruitments → Page linkage (audited) instead of through the publish request. Nothing was published."
        });
      }
    } else {
      const baseSlug = pageUrl
        ? String(pageUrl)
            .trim()
            .replace(/^\/+|\.html$/gi, "")
        : pipeline.createSlug(title);

      slug = await pageRepository.getUniqueSlug(baseSlug, conn);
    }

    // Recruitment-bound draft → existing canonical page: publish the Combined Preview content.
    const combinedPublish = resolveCombinedPublishContent({
      draftRow: publishDraftRow,
      recruitmentId: publishRecruitmentId,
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
        ? "A recorded date-conflict decision could not be applied to the content being published. Reload the draft and check the Date Conflict panel. Nothing was published."
        : code === "date_conflict_unresolved"
          ? `Date Conflict — Human Review Required: ${open} Important Dates value(s) disagree with the published page and have no accepted value. Accept the existing or the proposed value in the Date Conflict panel, or edit the draft. Nothing was published.`
          : code === "date_conflict_stale"
            ? `Date Conflict — decision out of date: the draft's dates changed after ${gate.stale} decision(s) were recorded. Review the conflict again in the Date Conflict panel. Nothing was published.`
            : code === "date_conflict_field_mismatch"
              ? `Date Conflict — form field disagrees: ${gate.fieldMismatches.map((m) => `${m.field} is ${m.formValue} but the accepted ${m.factLabel} is ${m.acceptedValue}`).join("; ")}. In Manual Publish checks, set Last Date to the accepted date (or clear it), or record a new decision. Nothing was published.`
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
        advertisementNo: normalizedAdvertisementNo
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

    if (oldSlug) {
      if (previousRow && previousRow.id) {
        try {
          await snapshotPublishedPage(previousRow, {
            author: req.user && req.user.username ? req.user.username : "generator",
            reason: "manual_publish_overwrite",
            connection: conn
          });
        } catch (snapErr) {
          logger.warn("generator: page snapshot failed; continuing overwrite", {
            slug,
            message: snapErr && snapErr.message ? snapErr.message : String(snapErr)
          });
        }
      }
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
        { publishedSlug: slug, publishedPageId: savedPageId }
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
        if (hasHighIdentity(identity)) {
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
        audit: publishAuditContext(req, "manual_publish.finalize")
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

    setImmediate(() => {
      writeSitemapFile(db).catch((e) => logger.warn("sitemap refresh after publish failed", { message: e.message }));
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
        combinedPublish: combinedPublish.applied
          ? {
              applied: true,
              recruitmentId: publishRecruitmentId,
              pageId: combinedPublish.canonicalPageId,
              slug: combinedPublish.canonicalSlug,
              added: combinedPublish.sectionDiff.added,
              modified: combinedPublish.sectionDiff.modified,
              preservedFields: combinedPublish.preservedFields
            }
          : { applied: false, reason: combinedPublish.reason },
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
