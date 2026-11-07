"use strict";

/**
 * Who manages a page: Recruitment Manager → Recruitment Details (recruitment-bound pages) or
 * Recruitment Manager → Standalone Pages. Every standalone page API (Trash, restore, permanent
 * delete, regenerate, direct Generator edit) asks this service on the server, so hiding a button is
 * never the only protection.
 *
 * Classification (never inferred from title / slug text, never written automatically):
 *   recruitment          pages.recruitment_id points to an existing recruitment
 *   recruitment_orphan   pages.recruitment_id points to a recruitment that no longer exists
 *   standalone           unbound and confirmed Standalone by a person (page_management_classifications)
 *   former_recruitment   unbound, but recruitment history is recorded for the page
 *   legacy_unclassified  unbound, no recruitment history, no decision yet
 *   unresolved           the history could not be read — treated as locked
 * Only `standalone` and `legacy_unclassified` pages accept standalone actions.
 */

const ownershipRepo = require("../repositories/pageOwnership.repository");
const associationAudit = require("./associationAudit.service");

const CLASSIFICATION = Object.freeze({
  RECRUITMENT: "recruitment",
  RECRUITMENT_ORPHAN: "recruitment_orphan",
  STANDALONE: "standalone",
  FORMER_RECRUITMENT: "former_recruitment",
  LEGACY: "legacy_unclassified",
  UNRESOLVED: "unresolved"
});

const LABELS = Object.freeze({
  recruitment: "Recruitment page",
  recruitment_orphan: "Recruitment missing",
  standalone: "Standalone",
  former_recruitment: "Former recruitment — review",
  legacy_unclassified: "Legacy (unclassified)",
  unresolved: "Ownership unresolved"
});

const STANDALONE_MUTABLE = new Set([CLASSIFICATION.STANDALONE, CLASSIFICATION.LEGACY]);
const REASON_MIN = associationAudit.REASON_MIN_LENGTH;

function httpError(statusCode, code, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function positiveId(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function recruitmentDetailHref(recruitmentId) {
  const rid = positiveId(recruitmentId);
  return rid ? `/admin/recruitments?recruitment_id=${encodeURIComponent(rid)}#canonicalPageLifecycle` : "/admin/recruitments";
}

function summarizeEvidence(items) {
  const bySource = {};
  const recruitmentIds = new Set();
  for (const e of items || []) {
    bySource[e.source] = (bySource[e.source] || 0) + (Number(e.count) || 1);
    recruitmentIds.add(e.recruitmentId);
  }
  return { sources: bySource, recruitmentIds: [...recruitmentIds].sort((a, b) => a - b) };
}

/**
 * A Standalone decision covers only the recruitment history that existed when it was taken (its
 * watermark: rows per history source). Any later bind / unbind / publish adds history rows, so the
 * decision no longer describes the page and a person has to decide again.
 */
function decisionSuperseded(decision, sources) {
  if (!decision) return false;
  const mark = decision.historyWatermark && typeof decision.historyWatermark === "object" ? decision.historyWatermark : {};
  return Object.entries(sources || {}).some(([source, n]) => Number(n) > (Number(mark[source]) || 0));
}

/**
 * Unreadable history is unresolved even when a Standalone decision exists (the decision may have
 * been superseded). `strict` (the locked write path): an unbound row that still carries a stage
 * event is unresolved as well.
 */
function describe(row, { recruitment, evidence, evidenceUnavailable, decision, decisionUnavailable, strict = false }) {
  const pageId = positiveId(row && row.id);
  const boundId = positiveId(row && row.recruitment_id);
  const history = summarizeEvidence(evidence);
  const standaloneDecision = decision && decision.classification === "standalone" ? decision : null;
  const superseded = Boolean(standaloneDecision && !evidenceUnavailable && decisionSuperseded(standaloneDecision, history.sources));
  let classification;
  if (boundId) classification = recruitment ? CLASSIFICATION.RECRUITMENT : CLASSIFICATION.RECRUITMENT_ORPHAN;
  else if (decisionUnavailable || evidenceUnavailable) classification = CLASSIFICATION.UNRESOLVED;
  else if (strict && positiveId(row && row.recruitment_event_id)) classification = CLASSIFICATION.UNRESOLVED;
  else if (standaloneDecision && !superseded) classification = CLASSIFICATION.STANDALONE;
  else if (history.recruitmentIds.length) classification = CLASSIFICATION.FORMER_RECRUITMENT;
  else classification = CLASSIFICATION.LEGACY;

  const managedIn =
    classification === CLASSIFICATION.RECRUITMENT || classification === CLASSIFICATION.RECRUITMENT_ORPHAN
      ? "recruitment"
      : STANDALONE_MUTABLE.has(classification)
        ? "standalone"
        : "review";
  return {
    pageId,
    slug: row && row.slug != null ? String(row.slug) : null,
    classification,
    label: LABELS[classification],
    managedIn,
    standaloneMutable: STANDALONE_MUTABLE.has(classification),
    recruitmentId: boundId,
    recruitmentTitle: recruitment ? recruitment.title : null,
    recruitmentEventId: positiveId(row && row.recruitment_event_id),
    formerRecruitmentIds: boundId ? [] : history.recruitmentIds,
    historySources: history.sources,
    standaloneDecision: decision ? { ...decision, superseded } : null,
    standaloneDecisionSuperseded: superseded,
    recruitmentDetailHref: boundId ? recruitmentDetailHref(boundId) : null
  };
}

/** Map(pageId → ownership) for page rows ({ id, slug, recruitment_id, recruitment_event_id }). */
async function classifyPages(rows) {
  const list = (rows || []).filter((r) => r && positiveId(r.id));
  const out = new Map();
  if (!list.length) return out;
  const boundIds = list.map((r) => positiveId(r.recruitment_id)).filter(Boolean);
  const unboundIds = list.filter((r) => !positiveId(r.recruitment_id)).map((r) => Number(r.id));

  let recruitments = new Map();
  let recruitmentsUnavailable = false;
  if (boundIds.length) {
    try {
      recruitments = await ownershipRepo.findRecruitmentsByIds(boundIds);
    } catch {
      recruitmentsUnavailable = true;
    }
  }
  let evidence = { byPage: new Map(), unavailable: [] };
  let decisions = { ready: false, byPage: new Map() };
  let decisionUnavailable = false;
  if (unboundIds.length) {
    evidence = await ownershipRepo.findRecruitmentHistoryEvidence(unboundIds);
    try {
      decisions = await ownershipRepo.findStandaloneDecisions(unboundIds);
    } catch {
      decisionUnavailable = true;
    }
  }
  for (const row of list) {
    const pid = Number(row.id);
    const rid = positiveId(row.recruitment_id);
    out.set(
      pid,
      describe(row, {
        // An unreadable recruitments table keeps the page recruitment-managed (never standalone).
        recruitment: rid ? recruitments.get(rid) || (recruitmentsUnavailable ? { id: rid, title: null } : null) : null,
        evidence: evidence.byPage.get(pid) || [],
        evidenceUnavailable: evidence.unavailable.length > 0,
        decision: decisions.byPage.get(pid) || null,
        decisionUnavailable
      })
    );
  }
  return out;
}

async function classifyPageRow(row) {
  if (!row || !positiveId(row.id)) return null;
  const map = await classifyPages([row]);
  return map.get(Number(row.id)) || null;
}

const ACTION_TEXT = Object.freeze({
  trash: "moved to Trash",
  restore: "restored",
  permanent_delete: "deleted permanently",
  regenerate: "regenerated",
  edit: "edited",
  classify: "classified"
});

/** The refusal a standalone API returns for this page, or null when the action is allowed. */
function standaloneRefusal(ownership, action) {
  if (!ownership) return httpError(404, "page_not_found", "Page not found");
  if (ownership.standaloneMutable) return null;
  const what = ACTION_TEXT[action] || "changed";
  const slug = ownership.slug ? `/${ownership.slug}` : `Page #${ownership.pageId}`;
  if (ownership.managedIn === "recruitment") {
    return httpError(
      409,
      "recruitment_page_managed_in_recruitment",
      `${slug} is the canonical page of recruitment #${ownership.recruitmentId}. It is not ${what} from Standalone Pages: Trash, Restore, Take Offline, HTML recovery and stage updates happen only in Recruitment Manager → Recruitment Details. Nothing was changed.`,
      { recruitmentId: ownership.recruitmentId, recruitmentDetailHref: recruitmentDetailHref(ownership.recruitmentId), ownership }
    );
  }
  if (ownership.classification === CLASSIFICATION.UNRESOLVED) {
    return httpError(
      503,
      "page_ownership_unavailable",
      `The recruitment history of ${slug} could not be read, so it is not ${what}. Retry; nothing was changed.`,
      { ownership }
    );
  }
  const superseded = ownership.standaloneDecisionSuperseded
    ? " Its earlier Standalone confirmation was superseded by a later recruitment bind / unbind."
    : "";
  return httpError(
    409,
    "page_classification_review_required",
    `${slug} is not bound to a recruitment but has recruitment history (recruitment #${(ownership.formerRecruitmentIds || []).join(", #")}).${superseded} It is not ${what} as a standalone page until a person re-binds it in Recruitment Details or confirms it as Standalone. Nothing was changed.`,
    { formerRecruitmentIds: ownership.formerRecruitmentIds, ownership }
  );
}

/** Throws the refusal (409 / 503) unless the page accepts standalone `action`; returns the ownership. */
async function assertStandaloneMutable(row, action) {
  let ownership;
  try {
    ownership = await classifyPageRow(row);
  } catch {
    throw httpError(503, "page_ownership_unavailable", "Page ownership could not be verified. Nothing was changed.");
  }
  const refusal = standaloneRefusal(ownership, action);
  if (refusal) throw refusal;
  return ownership;
}

/**
 * The authoritative check for a standalone write, inside the caller's transaction on `conn`. Lock
 * order: the page row (FOR UPDATE — the lock every bind / unbind / stage update takes first), then
 * the recruitment history and the Standalone decision as locking reads. Until the caller commits or
 * rolls back, the page cannot be bound and no history or decision row for it can be committed, so
 * the classification stays true for the write that follows. Unreadable or missing history, a lock
 * error, or an inconsistent row fails closed. Returns { row, ownership }; throws the refusal.
 */
async function lockStandaloneMutable(conn, pageId, action) {
  const { row, ownership } = await lockOwnership(conn, pageId);
  const refusal = standaloneRefusal(ownership, action);
  if (refusal) throw refusal;
  return { row, ownership };
}

/** The locked, strict classification of lockStandaloneMutable without the refusal (callers decide). */
async function lockOwnership(conn, pageId) {
  const id = positiveId(pageId);
  if (!conn || typeof conn.query !== "function" || !id) throw httpError(503, "page_ownership_unavailable", "Page ownership could not be verified. Nothing was changed.");
  const row = await ownershipRepo.lockPageById(conn, id);
  if (!row) throw httpError(404, "page_not_found", "Page not found");
  const boundId = positiveId(row.recruitment_id);
  let ownership;
  if (boundId) {
    let recruitment;
    try {
      recruitment = (await ownershipRepo.findRecruitmentsByIds([boundId], conn)).get(boundId) || null;
    } catch {
      recruitment = { id: boundId, title: null };
    }
    ownership = describe(row, { recruitment, evidence: [], evidenceUnavailable: false, decision: null, decisionUnavailable: false, strict: true });
  } else {
    let evidence;
    try {
      evidence = await ownershipRepo.findRecruitmentHistoryEvidence([id], conn, { forWrite: true });
    } catch {
      evidence = { byPage: new Map(), unavailable: ["recruitment_history"] };
    }
    let decision = null;
    let decisionUnavailable = false;
    try {
      decision = (await ownershipRepo.findStandaloneDecisions([id], conn, { forWrite: true })).byPage.get(id) || null;
    } catch {
      decisionUnavailable = true;
    }
    ownership = describe(row, {
      recruitment: null,
      evidence: evidence.byPage.get(id) || [],
      evidenceUnavailable: evidence.unavailable.length > 0,
      decision,
      decisionUnavailable,
      strict: true
    });
  }
  return { row, ownership };
}

/**
 * A person confirms an unbound page as Standalone (with a reason). Under the page row lock the page
 * is classified again (strict, locking reads); the decision records the recruitment history it
 * covers (its watermark), and decision and audit row commit together. A recruitment-bound page, one
 * bound meanwhile, or one whose history cannot be read is refused. A decision superseded by a later
 * bind / unbind is replaced; the superseded one is kept in the new audit row.
 */
async function confirmStandalone({ slug, reason, confirm, audit } = {}) {
  if (confirm !== true) throw httpError(400, "confirmation_required", "Explicit confirmation is required (confirm: true).");
  const text = associationAudit.normalizeReason(reason, { required: true });
  if (!text || text.length < REASON_MIN) throw httpError(409, "association_reason_required", `A reason of at least ${REASON_MIN} characters is required.`);
  if (!(await ownershipRepo.classificationStoreReady()))
    throw httpError(
      503,
      "page_classification_store_unavailable",
      "Confirming a page as Standalone needs db/migrations/2026-11-05-page-management-classifications.sql (not applied — operator approval required). Nothing was changed."
    );
  const pageRepository = require("../repositories/page.repository");
  const row = await pageRepository.findRowBySlug(String(slug || "").trim());
  if (!row) throw httpError(404, "page_not_found", "Page not found");
  const before = await classifyPageRow(row);
  if (before && before.managedIn === "recruitment") throw standaloneRefusal(before, "classify");
  if (before && before.classification === CLASSIFICATION.STANDALONE)
    throw httpError(409, "page_already_standalone", `/${row.slug} is already confirmed as Standalone.`);
  if (before && before.classification === CLASSIFICATION.UNRESOLVED) throw standaloneRefusal(before, "classify");

  const context = { ...(audit || {}), workflow: "recruitment_manager.confirm_standalone" };
  if (!context.actor) throw httpError(401, "actor_required", "An authenticated admin is required.");
  await associationAudit.runAuditedAssociationChange(
    { entityType: "page", entityId: row.id, action: "page.management.confirm_standalone", context },
    async (conn) => {
      const { row: locked, ownership: now } = await lockOwnership(conn, row.id);
      if (positiveId(locked.recruitment_id))
        throw httpError(409, "recruitment_page_managed_in_recruitment", `/${locked.slug} was bound to recruitment #${locked.recruitment_id} meanwhile. Nothing was changed.`);
      if (now.classification === CLASSIFICATION.STANDALONE) throw httpError(409, "page_already_standalone", `/${locked.slug} is already confirmed as Standalone.`);
      if (now.classification === CLASSIFICATION.UNRESOLVED) throw standaloneRefusal(now, "classify");
      const superseded = now.standaloneDecision && now.standaloneDecisionSuperseded ? now.standaloneDecision : null;
      const evidence = {
        previousClassification: now.classification,
        formerRecruitmentIds: now.formerRecruitmentIds,
        historySources: now.historySources,
        ...(superseded ? { supersededDecision: { reason: superseded.reason, decidedBy: superseded.decidedBy, decidedAt: superseded.decidedAt, historyWatermark: superseded.historyWatermark } } : {})
      };
      const decision = { pageId: Number(locked.id), slug: locked.slug, reason: text, evidence, actor: context.actor };
      try {
        const written = superseded ? await ownershipRepo.replaceStandaloneDecision(conn, decision) : await ownershipRepo.insertStandaloneDecision(conn, decision);
        if (!written) throw httpError(409, "page_state_changed", `The Standalone decision of /${locked.slug} changed meanwhile. Reload; nothing was changed.`);
      } catch (err) {
        if (err && err.code === "ER_DUP_ENTRY") throw httpError(409, "page_already_standalone", `/${locked.slug} is already confirmed as Standalone.`);
        throw err;
      }
      await associationAudit.recordAssociationChange(conn, {
        entityType: "page",
        entityId: Number(locked.id),
        action: "page.management.confirm_standalone",
        previous: { recruitmentId: null, recruitmentEventId: null },
        next: { recruitmentId: null, recruitmentEventId: null },
        reason: text,
        context,
        extra: { slug: locked.slug, ...evidence }
      });
    }
  );
  return classifyPageRow(await pageRepository.findRowBySlug(row.slug));
}

module.exports = {
  CLASSIFICATION,
  LABELS,
  recruitmentDetailHref,
  classifyPages,
  classifyPageRow,
  standaloneRefusal,
  assertStandaloneMutable,
  lockOwnership,
  lockStandaloneMutable,
  decisionSuperseded,
  confirmStandalone
};
