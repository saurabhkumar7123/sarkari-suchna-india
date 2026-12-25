const Joi = require("joi");
const { sanitizeBadgeCodesForStorage, ALLOWED_BADGE_CODES, HOMEPAGE_BADGE_MAX } = require("../lib/homepageBadges");
const { LIFECYCLE_STATES } = require("../services/recruitment.service");
const { EVENT_TYPES, EVENT_STATUSES } = require("../services/recruitmentEvent.service");
const {
  REVIEW_STATUS_VALUES,
  VALID_EVENT_TYPES
} = require("../lib/recruitment/reviewQueue");
const { ORIGIN_FILTER_VALUES } = require("../lib/recruitment/contentOrigin");

/** Operators only open or close a recruitment; its stage follows the Event Timeline. */
const RECRUITMENT_OPEN_CLOSE_STATES = Object.freeze(["open", "closed"]);

/** Slug segment: non-empty only; empty is validated separately on pageUrl/oldSlug. */
const SLUG_SEGMENT = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Manual badge codes admin can attach to a page (homepage row tags only).
 * Canonical list lives in server/lib/homepageBadges.js
 */
const MAX_BADGES_PER_PAGE = HOMEPAGE_BADGE_MAX;

const adminPagePayloadSchema = Joi.object({
  title: Joi.string().trim().max(500).required(),
  slug: Joi.string()
    .trim()
    .lowercase()
    .allow("")
    .optional()
    .custom((val, helpers) => {
      if (val == null || val === "") return "";
      if (!SLUG_SEGMENT.test(val)) {
        return helpers.error("any.invalid", { message: "slug must be a URL-safe slug" });
      }
      return val;
    }),
  pageUrl: Joi.string()
    .trim()
    .lowercase()
    .max(255)
    .allow("", null)
    .optional()
    .custom((val, helpers) => {
      if (val == null || val === "") return "";
      if (!SLUG_SEGMENT.test(val)) {
        return helpers.error("any.invalid", { message: "pageUrl must be a URL-safe slug" });
      }
      return val;
    }),
  content: Joi.string().trim().min(1).required(),
  text: Joi.string().trim().allow(null, "").optional(),
  category: Joi.string().trim().max(100).allow("", null).optional(),
  links: Joi.array().items(Joi.string().uri({ scheme: ["http", "https"] })).default([]),
  status: Joi.string().trim().max(64).allow("", null).optional(),
  oldSlug: Joi.string().trim().max(255).allow("", null).optional(),
  /* Empty string = new page; number = existing id */
  id: Joi.alternatives(
    Joi.string().trim().max(20).allow(""),
    Joi.number().integer().positive()
  ).optional(),
  qualification: Joi.string().trim().max(120).allow("", null).optional(),
  state: Joi.string().trim().max(120).allow("", null).optional(),
  department: Joi.string().trim().max(120).allow("", null).optional(),
  structuredQualification: Joi.string().trim().max(120).allow("", null).optional(),
  structuredState: Joi.string().trim().max(120).allow("", null).optional(),
  structuredDepartment: Joi.string().trim().max(120).allow("", null).optional(),
  post_name: Joi.string().trim().max(512).allow("", null).optional(),
  postName: Joi.string().trim().max(512).allow("", null).optional(),
  total_posts: Joi.string().trim().max(64).allow("", null).optional(),
  totalPosts: Joi.string().trim().max(64).allow("", null).optional(),
  advertisement_no: Joi.string().trim().max(128).allow("", null).optional(),
  advertisementNo: Joi.string().trim().max(128).allow("", null).optional(),
  lastDate: Joi.alternatives(Joi.date(), Joi.string().trim().allow(""), Joi.valid(null))
    .optional()
    .custom((v) => {
      if (v === "" || v == null) return null;
      if (v instanceof Date) return v.toISOString().slice(0, 10);
      return String(v).trim();
    }, "lastDate"),
  position: Joi.string().trim().max(20).allow("", null).optional(),
  smallBoxSlot: Joi.alternatives()
    .try(
      Joi.number().integer().min(1).max(8),
      Joi.string().trim().valid("1", "2", "3", "4", "5", "6", "7", "8", ""),
      Joi.valid(null)
    )
    .optional()
    .custom((v, helpers) => {
      if (v === undefined || v === null || v === "") return null;
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1 || n > 8) {
        return helpers.error("any.invalid", {
          message: "smallBoxSlot must be 1–8 or empty"
        });
      }
      return n;
    }, "smallBoxSlot"),
  breaking: Joi.boolean().optional(),
  breakingOrder: Joi.alternatives()
    .try(Joi.number(), Joi.string().allow(""))
    .optional()
    .custom((v, helpers) => {
      if (v === undefined || v === null || v === "") return 0;
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) {
        return helpers.error("any.invalid", { message: "breakingOrder must be a non-negative integer" });
      }
      return n;
    }, "breakingOrder"),
  eventTime: Joi.string().trim().allow("", null).optional(),
  /**
   * Optional manual badges. Backward compatible: missing / null / "" / [] all
   * resolve to no badges. Server stores as JSON array of uppercase codes.
   * Items outside the whitelist are silently dropped to keep old admin clients
   * sending unknown codes from breaking the save flow.
   */
  badges: Joi.alternatives()
    .try(
      Joi.array().items(Joi.string().trim().uppercase().max(32)),
      Joi.string().trim().allow(""),
      Joi.valid(null)
    )
    .optional()
    .custom((value) => sanitizeBadgeCodesForStorage(value), "badges"),
  generatorDraftId: Joi.alternatives()
    .try(Joi.number().integer().positive(), Joi.string().trim().allow(""))
    .optional(),
  recruitment_id: Joi.alternatives()
    .try(Joi.number().integer().positive(), Joi.string().trim().allow(""), Joi.valid(null))
    .optional(),
  recruitment_event_id: Joi.alternatives()
    .try(Joi.number().integer().positive(), Joi.string().trim().allow(""), Joi.valid(null))
    .optional(),
  // Publishing content that matches a rejected review item anyway (checked and audited server-side).
  rejectedContentOverrideReason: Joi.string().trim().max(500).allow("", null).optional(),
  // Compared with the draft's update workspace on the server; never used to select it.
  updateWorkspaceId: Joi.alternatives()
    .try(Joi.number().integer().positive(), Joi.string().trim().allow(""), Joi.valid(null))
    .optional(),
  // Renaming a recruitment's canonical page in a stage update (explicit, with a reason).
  confirmTitleChange: Joi.boolean().optional(),
  titleChangeReason: Joi.string().trim().max(500).allow("", null).optional()
})
  .required()
  .custom((value) => value)
  .messages({
    "any.invalid": "{{#message}}"
  })
  .unknown(false);

const adminLoginSchema = Joi.object({
  username: Joi.string().trim().min(1).max(80).required(),
  password: Joi.string().min(6).max(128).required()
}).required().unknown(false);

const analyzeContentBodySchema = Joi.object({
  text: Joi.string().allow("").max(500000).default(""),
  content: Joi.string().allow("").max(500000).default("")
}).default({});

const emptyBodySchema = Joi.object({}).required().unknown(false);
const adminLogoutSchema = Joi.object({
  logoutAll: Joi.boolean().optional()
}).optional().default({}).unknown(false);

const homepageBreakingPatchSchema = Joi.object({
  breaking: Joi.boolean().required(),
  breakingOrder: Joi.alternatives()
    .try(Joi.number(), Joi.string().allow(""))
    .optional()
    .custom((v) => {
      if (v === undefined || v === null || v === "") return 0;
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) {
        throw new Error("breakingOrder must be a non-negative integer");
      }
      return Math.floor(n);
    }, "breakingOrder")
})
  .required()
  .unknown(false);

const homepageBadgesPatchSchema = Joi.object({
  badges: Joi.alternatives()
    .try(
      Joi.array().items(Joi.string().trim().uppercase().max(32)),
      Joi.string().trim().allow(""),
      Joi.valid(null)
    )
    .optional()
    .custom((value) => sanitizeBadgeCodesForStorage(value), "badges")
})
  .required()
  .unknown(false);

const homepageSmallBoxPatchSchema = Joi.object({
  smallBoxSlot: Joi.alternatives()
    .try(
      Joi.number().integer().min(1).max(8),
      Joi.string().trim().valid("1", "2", "3", "4", "5", "6", "7", "8", "", "normal"),
      Joi.valid(null)
    )
    .required()
})
  .required()
  .unknown(false);

const homepageFeaturedPatchSchema = Joi.object({
  featured: Joi.boolean().required()
})
  .required()
  .unknown(false);

const homepageFeaturedOrderSchema = Joi.object({
  slugs: Joi.array()
    .items(Joi.string().trim().pattern(/^[a-z0-9][a-z0-9._-]*$/i))
    .min(1)
    .required()
})
  .required()
  .unknown(false);

const homepageSmallBoxSlotPatchSchema = Joi.object({
  slug: Joi.alternatives()
    .try(
      Joi.string().trim().pattern(/^[a-z0-9][a-z0-9._-]*$/i),
      Joi.string().trim().valid(""),
      Joi.valid(null)
    )
    .required()
})
  .required()
  .unknown(false);

const recruitmentCreateSchema = Joi.object({
  title: Joi.string().trim().min(1).max(500).required(),
  slug: Joi.string().trim().min(1).max(255).required(),
  department: Joi.string().trim().max(128).allow("", null).optional(),
  post_name: Joi.string().trim().max(512).allow("", null).optional(),
  advertisement_no: Joi.string().trim().max(128).allow("", null).optional(),
  cycle_year: Joi.alternatives()
    .try(Joi.number().integer().min(1900).max(9999), Joi.string().trim().allow(""), Joi.valid(null))
    .optional(),
  lifecycle_state: Joi.string()
    .trim()
    .lowercase()
    .valid(...RECRUITMENT_OPEN_CLOSE_STATES)
    .optional()
})
  .required()
  .unknown(false);

const recruitmentUpdateSchema = Joi.object({
  title: Joi.string().trim().min(1).max(500).optional(),
  slug: Joi.string().trim().min(1).max(255).optional(),
  department: Joi.string().trim().max(128).allow("", null).optional(),
  post_name: Joi.string().trim().max(512).allow("", null).optional(),
  advertisement_no: Joi.string().trim().max(128).allow("", null).optional(),
  cycle_year: Joi.alternatives()
    .try(Joi.number().integer().min(1900).max(9999), Joi.string().trim().allow(""), Joi.valid(null))
    .optional(),
  lifecycle_state: Joi.string()
    .trim()
    .lowercase()
    .valid(...RECRUITMENT_OPEN_CLOSE_STATES)
    .optional()
})
  .min(1)
  .required()
  .unknown(false);

const recruitmentListQuerySchema = Joi.object({
  page: Joi.alternatives().try(Joi.number().integer().min(1), Joi.string().trim()).optional(),
  limit: Joi.alternatives().try(Joi.number().integer().min(1).max(50), Joi.string().trim()).optional(),
  search: Joi.string().trim().max(200).allow("").optional(),
  cycle_year: Joi.alternatives()
    .try(Joi.number().integer().min(1900).max(9999), Joi.string().trim().allow(""))
    .optional(),
  lifecycle_state: Joi.string()
    .trim()
    .lowercase()
    .valid(...LIFECYCLE_STATES)
    .optional(),
  in_trash: Joi.alternatives()
    .try(Joi.boolean(), Joi.number().valid(0, 1), Joi.string().trim().valid("0", "1", "true", "false", ""))
    .optional()
})
  .optional()
  .default({})
  .unknown(false);

const recruitmentEventCreateSchema = Joi.object({
  event_type: Joi.string()
    .trim()
    .lowercase()
    .valid(...EVENT_TYPES)
    .required(),
  sequence_order: Joi.alternatives()
    .try(Joi.number().integer().min(0).max(65535), Joi.string().trim())
    .optional(),
  reason: Joi.string().trim().max(500).allow("", null).optional()
})
  .required()
  .unknown(false);

const recruitmentEventUpdateSchema = Joi.object({
  event_type: Joi.string()
    .trim()
    .lowercase()
    .valid(...EVENT_TYPES)
    .optional(),
  sequence_order: Joi.alternatives()
    .try(Joi.number().integer().min(0).max(65535), Joi.string().trim())
    .optional(),
  reason: Joi.string().trim().max(500).allow("", null).optional()
})
  .min(1)
  .required()
  .unknown(false);

const recruitmentEventListQuerySchema = Joi.object({
  page: Joi.alternatives().try(Joi.number().integer().min(1), Joi.string().trim()).optional(),
  limit: Joi.alternatives().try(Joi.number().integer().min(1).max(50), Joi.string().trim()).optional(),
  status: Joi.string()
    .trim()
    .lowercase()
    .valid(...EVENT_STATUSES)
    .optional()
})
  .optional()
  .default({})
  .unknown(false);

const recruitmentReviewQueueListQuerySchema = Joi.object({
  page: Joi.alternatives().try(Joi.number().integer().min(1), Joi.string().trim()).optional(),
  limit: Joi.alternatives().try(Joi.number().integer().min(1).max(50), Joi.string().trim()).optional(),
  status: Joi.string()
    .trim()
    .lowercase()
    .valid(...REVIEW_STATUS_VALUES, "ignored", "link_existing")
    .optional(),
  event_type: Joi.string()
    .trim()
    .lowercase()
    .valid(...VALID_EVENT_TYPES)
    .optional(),
  recruitment_id: Joi.alternatives()
    .try(Joi.number().integer().positive(), Joi.string().trim().allow(""))
    .optional(),
  update_id: Joi.alternatives()
    .try(Joi.number().integer().positive(), Joi.string().trim().allow(""))
    .optional(),
  origin: Joi.string()
    .trim()
    .lowercase()
    .valid(...ORIGIN_FILTER_VALUES)
    .optional(),
  search: Joi.string().trim().max(500).allow("").optional()
})
  .optional()
  .default({})
  .unknown(false);

const recruitmentReviewQueueEnsureFromUpdateSchema = Joi.object({
  update_id: Joi.alternatives()
    .try(Joi.number().integer().positive(), Joi.string().trim())
    .required(),
  // Set only by the Review Center "Create review" button: opening a link never creates a row.
  create: Joi.boolean().valid(true).required().messages({
    "any.required": "Creating a review item needs an explicit Create review action (create: true).",
    "any.only": "Creating a review item needs an explicit Create review action (create: true)."
  })
})
  .required()
  .unknown(false);

const recruitmentReviewQueueActionSchema = Joi.object({
  notes: Joi.string().trim().max(5000).allow("", null).optional()
})
  .optional()
  .default({})
  .unknown(false);

const recruitmentReviewQueueNotesSchema = Joi.object({
  notes: Joi.string().trim().max(5000).allow("", null).required()
})
  .required()
  .unknown(false);

const recruitmentReviewQueueResolveSchema = Joi.object({
  action: Joi.string().trim().lowercase().valid("attach", "create_parent", "create_linked", "standalone", "reject").required(),
  recruitment_id: Joi.alternatives()
    .try(Joi.number().integer().positive(), Joi.string().trim().allow(""), Joi.valid(null))
    .optional(),
  event_type: Joi.string()
    .trim()
    .lowercase()
    .valid(...VALID_EVENT_TYPES)
    .optional(),
  notes: Joi.string().trim().max(5000).allow("", null).optional()
})
  .required()
  .unknown(false);

const recruitmentManualUpdateSchema = Joi.object({
  event_type: Joi.string()
    .trim()
    .lowercase()
    .valid(...VALID_EVENT_TYPES)
    .required(),
  title: Joi.string().trim().max(500).required(),
  payload: Joi.object().unknown(true).optional(),
  client_request_id: Joi.string()
    .trim()
    .max(80)
    .pattern(/^[A-Za-z0-9_-]+$/)
    .optional()
})
  .required()
  .unknown(false);

const associationReasonField = Joi.string().trim().max(500).allow("", null).optional();

const editorialReviewDecisionSchema = Joi.object({
  decision: Joi.string()
    .trim()
    .lowercase()
    .valid(
      "submit_for_review",
      "start_review",
      "approve",
      "request_changes",
      "reject",
      "return_to_draft",
      "reopen_review"
    )
    .required(),
  comment: Joi.string().trim().max(5000).allow("", null).optional(),
  notes: Joi.string().trim().max(5000).allow("", null).optional()
})
  .required()
  .unknown(false);

const editorialReviewNoteSchema = Joi.object({
  text: Joi.string().trim().max(5000).allow("").optional(),
  notes: Joi.string().trim().max(5000).allow("").optional(),
  comment: Joi.string().trim().max(5000).allow("").optional()
})
  .or("text", "notes", "comment")
  .required()
  .unknown(false);

const sharedPreviewRefreshSchema = Joi.object({
  reason: Joi.string()
    .trim()
    .lowercase()
    .valid(
      "manual",
      "recruitment_update",
      "draft_change",
      "review_decision",
      "page_link_change"
    )
    .allow("", null)
    .optional()
})
  .optional()
  .default({})
  .unknown(false);

const recruitmentPermanentDeleteSchema = Joi.object({
  confirm: Joi.boolean().valid(true).required(),
  confirmRecruitmentId: Joi.alternatives()
    .try(Joi.number().integer().min(1), Joi.string().trim().pattern(/^\d{1,12}$/))
    .required(),
  reason: Joi.string().trim().min(10).max(500).required()
})
  .required()
  .unknown(false);

const recruitmentTrashSchema = Joi.object({
  confirm: Joi.boolean().valid(true).required(),
  reason: Joi.string().trim().min(10).max(500).required()
})
  .required()
  .unknown(false);

const reviewPermanentDeleteSchema = Joi.object({
  confirm: Joi.boolean().valid(true).required(),
  confirmReviewId: Joi.alternatives()
    .try(Joi.number().integer().min(1), Joi.string().trim().pattern(/^\d{1,12}$/))
    .required()
})
  .required()
  .unknown(false);

const recruitmentBulkSchema = Joi.object({
  action: Joi.string()
    .trim()
    .lowercase()
    .valid("archive", "restore", "category_update", "assignment")
    .required(),
  ids: Joi.array()
    .items(Joi.alternatives().try(Joi.number().integer().min(1), Joi.string().trim()))
    .min(1)
    .max(50)
    .required(),
  confirm: Joi.boolean().valid(true).required(),
  lifecycle_state: Joi.string()
    .trim()
    .lowercase()
    .valid(...RECRUITMENT_OPEN_CLOSE_STATES)
    .optional(),
  category: Joi.string().trim().max(128).allow("", null).optional(),
  department: Joi.string().trim().max(128).allow("", null).optional(),
  assignee: Joi.string().trim().max(128).allow("", null).optional(),
  reason: associationReasonField
})
  .required()
  .unknown(false);

const pageBulkRegenerateSchema = Joi.object({
  slugs: Joi.array().items(Joi.string().trim().min(1).max(255)).min(1).max(40).required(),
  confirm: Joi.boolean().valid(true).required()
})
  .required()
  .unknown(false);

const automationSourceListQuerySchema = Joi.object({
  page: Joi.alternatives().try(Joi.number().integer().min(1), Joi.string().trim()).optional(),
  limit: Joi.alternatives().try(Joi.number().integer().min(1).max(100), Joi.string().trim()).optional(),
  search: Joi.string().trim().max(200).allow("").optional(),
  q: Joi.string().trim().max(200).allow("").optional(),
  department: Joi.string().trim().max(120).allow("").optional(),
  health: Joi.string().trim().max(40).allow("").optional(),
  enabled: Joi.alternatives().try(Joi.boolean(), Joi.string().trim().allow("")).optional()
})
  .optional()
  .default({})
  .unknown(false);

const automationSourceUpsertSchema = Joi.object({
  name: Joi.string().trim().min(1).max(160).required(),
  monitoringUrl: Joi.string().trim().uri({ scheme: ["http", "https"] }).optional(),
  notificationUrl: Joi.string().trim().uri({ scheme: ["http", "https"] }).optional(),
  url: Joi.string().trim().uri({ scheme: ["http", "https"] }).optional(),
  selector: Joi.string().trim().max(255).allow("", null).optional(),
  purpose: Joi.string()
    .trim()
    .lowercase()
    .valid(
      "recruitment",
      "notice",
      "admit_card",
      "result",
      "answer_key",
      "examination",
      "other",
      ""
    )
    .allow(null)
    .optional(),
  priority: Joi.string().trim().uppercase().valid("P0", "P1", "P2", "P3").optional(),
  enabled: Joi.boolean().optional()
})
  .or("monitoringUrl", "notificationUrl", "url")
  .required()
  .unknown(false);

const automationSourceVerifySchema = Joi.object({
  monitoringUrl: Joi.string().trim().uri({ scheme: ["http", "https"] }).optional(),
  notificationUrl: Joi.string().trim().uri({ scheme: ["http", "https"] }).optional(),
  url: Joi.string().trim().uri({ scheme: ["http", "https"] }).optional(),
  selector: Joi.string().trim().max(255).allow("", null).optional(),
  excludeId: Joi.alternatives()
    .try(Joi.number().integer().positive(), Joi.string().trim())
    .optional(),
  checkDuplicates: Joi.boolean().optional()
})
  .or("monitoringUrl", "notificationUrl", "url")
  .required()
  .unknown(false);

const automationSettingsUpdateSchema = Joi.object({
  confidenceThreshold: Joi.number().integer().min(0).max(100).optional(),
  riskThreshold: Joi.number().integer().min(0).max(100).optional(),
  reviewRules: Joi.string().trim().max(5000).allow("").optional(),
  draftRules: Joi.string().trim().max(5000).allow("").optional(),
  recoveryRules: Joi.string().trim().max(5000).allow("").optional(),
  departmentRules: Joi.string().trim().max(5000).allow("").optional()
})
  .min(1)
  .required()
  .unknown(false);

const automationWorkflowListQuerySchema = Joi.object({
  page: Joi.alternatives().try(Joi.number().integer().min(1), Joi.string().trim()).optional(),
  limit: Joi.alternatives().try(Joi.number().integer().min(1).max(100), Joi.string().trim()).optional(),
  status: Joi.string().trim().max(64).allow("").optional(),
  search: Joi.string().trim().max(200).allow("").optional()
})
  .optional()
  .default({})
  .unknown(false);

const automationAuditListQuerySchema = Joi.object({
  page: Joi.alternatives().try(Joi.number().integer().min(1), Joi.string().trim()).optional(),
  limit: Joi.alternatives().try(Joi.number().integer().min(1).max(100), Joi.string().trim()).optional(),
  search: Joi.string().trim().max(200).allow("").optional()
})
  .optional()
  .default({})
  .unknown(false);

const automationControlsUpdateSchema = Joi.object({
  productionMonitoringEnabled: Joi.boolean().optional(),
  liveCrawlerEnabled: Joi.boolean().optional(),
  schedulerEnabled: Joi.boolean().optional(),
  autoDraftEnabled: Joi.boolean().optional(),
  recruitmentPipelineEnabled: Joi.boolean().optional(),
  notificationGatewayEnabled: Joi.boolean().optional(),
  telegramEnabled: Joi.boolean().optional(),
  workerEnabled: Joi.boolean().optional(),
  masterEnabled: Joi.boolean().optional(),
  emergencyStop: Joi.boolean().optional(),
  dryRunEnabled: Joi.boolean().optional(),
  promoteToLive: Joi.boolean().optional(),
  mode: Joi.string().valid("DORMANT", "DRY_RUN", "LIVE").optional(),
  updatedBy: Joi.string().max(128).optional()
})
  .or(
    "productionMonitoringEnabled",
    "liveCrawlerEnabled",
    "schedulerEnabled",
    "autoDraftEnabled",
    "recruitmentPipelineEnabled",
    "notificationGatewayEnabled",
    "telegramEnabled",
    "workerEnabled",
    "masterEnabled",
    "emergencyStop",
    "dryRunEnabled",
    "mode"
  )
  .required()
  .unknown(false);

const automationDryRunBatchSchema = Joi.object({
  limit: Joi.number().integer().min(1).max(100).optional(),
  siteIds: Joi.array().items(Joi.number().integer().positive()).max(100).optional()
}).unknown(false);

const advancedSettingsChangeSchema = Joi.object({
  id: Joi.string().trim().max(80).required(),
  value: Joi.alternatives()
    .try(Joi.boolean().strict(), Joi.number().strict(), Joi.string().max(256).strict())
    .required()
}).unknown(false);

const advancedSettingsUpdateSchema = Joi.object({
  confirm: Joi.boolean().strict().required(),
  changes: Joi.array().items(advancedSettingsChangeSchema).min(1).max(30).required()
})
  .required()
  .unknown(false);

module.exports = {
  adminPagePayloadSchema,
  adminLoginSchema,
  analyzeContentBodySchema,
  emptyBodySchema,
  adminLogoutSchema,
  homepageBreakingPatchSchema,
  homepageBadgesPatchSchema,
  homepageSmallBoxPatchSchema,
  homepageSmallBoxSlotPatchSchema,
  homepageFeaturedPatchSchema,
  homepageFeaturedOrderSchema,
  recruitmentCreateSchema,
  recruitmentUpdateSchema,
  recruitmentListQuerySchema,
  recruitmentEventCreateSchema,
  recruitmentEventUpdateSchema,
  recruitmentEventListQuerySchema,
  recruitmentReviewQueueListQuerySchema,
  recruitmentReviewQueueActionSchema,
  recruitmentReviewQueueNotesSchema,
  recruitmentReviewQueueResolveSchema,
  recruitmentReviewQueueEnsureFromUpdateSchema,
  recruitmentManualUpdateSchema,
  editorialReviewDecisionSchema,
  editorialReviewNoteSchema,
  sharedPreviewRefreshSchema,
  recruitmentBulkSchema,
  recruitmentPermanentDeleteSchema,
  recruitmentTrashSchema,
  reviewPermanentDeleteSchema,
  pageBulkRegenerateSchema,
  automationSourceListQuerySchema,
  automationSourceUpsertSchema,
  automationSourceVerifySchema,
  automationSettingsUpdateSchema,
  automationWorkflowListQuerySchema,
  automationAuditListQuerySchema,
  automationControlsUpdateSchema,
  automationDryRunBatchSchema,
  advancedSettingsUpdateSchema,
  ALLOWED_BADGE_CODES,
  MAX_BADGES_PER_PAGE
};
