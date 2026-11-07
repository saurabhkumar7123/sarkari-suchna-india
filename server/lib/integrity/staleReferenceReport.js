"use strict";

/**
 * Stale-reference report over rows read by scripts/integrity-report-readonly.js. Pure: no I/O,
 * never proposes an automatic fix. Every reference is classified as
 *   exists        — the row is there
 *   archived      — the row is there with an archive marker (Template Builder run archive)
 *   trash         — soft-deleted (page in Trash, restorable)
 *   deleted       — the row is gone and its deletion is recorded (audit / activity log)
 *   missing       — the row is gone and no deletion record was found
 */

const STATES = Object.freeze({
  EXISTS: "exists",
  ARCHIVED: "archived",
  TRASH: "trash",
  DELETED: "deleted",
  MISSING: "missing"
});

const CLOSED_REVIEW_STATUSES = new Set(["rejected", "published", "resolved"]);

function positiveId(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function idSet(list) {
  return new Set((list || []).map(positiveId).filter(Boolean));
}

function toTime(value) {
  if (value == null) return NaN;
  const t = new Date(value).getTime();
  return Number.isFinite(t) ? t : NaN;
}

function asObject(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function stateOf(id, { rows, archived, deletedEvidence }) {
  if (rows.has(id)) return archived && archived.has(id) ? STATES.ARCHIVED : STATES.EXISTS;
  return deletedEvidence && deletedEvidence.has(id) ? STATES.DELETED : STATES.MISSING;
}

/**
 * @param {{
 *   runs?: object[], archivedRunIds?: number[], reviews?: object[], drafts?: object[], pages?: object[],
 *   softDeletes?: object[], recruitments?: object[], pagesAutoIncrement?: number|null,
 *   evidence?: { deletedRunIds?: number[], deletedDraftIds?: number[], permanentlyDeletedPageSlugs?: string[] },
 *   retention?: object|null, now?: Date
 * }} input
 */
function buildStaleReferenceReport(input = {}) {
  const runs = input.runs || [];
  const reviews = input.reviews || [];
  const drafts = input.drafts || [];
  const pages = input.pages || [];
  const evidence = input.evidence || {};

  const runRows = new Map(runs.map((r) => [positiveId(r.id), r]));
  const draftRows = new Map(drafts.map((d) => [positiveId(d.id), d]));
  const reviewRows = new Map(reviews.map((r) => [positiveId(r.id), r]));
  const pageRows = new Map(pages.map((p) => [positiveId(p.id), p]));
  const recruitmentRows = new Map((input.recruitments || []).map((r) => [positiveId(r.id), r]));
  const runCtx = { rows: runRows, archived: idSet(input.archivedRunIds), deletedEvidence: idSet(evidence.deletedRunIds) };
  const draftCtx = { rows: draftRows, deletedEvidence: idSet(evidence.deletedDraftIds) };
  const reviewCtx = { rows: reviewRows };
  const deletedPageSlugs = new Set((evidence.permanentlyDeletedPageSlugs || []).map(String));

  const findings = [];
  const add = (f) => findings.push({ severity: "info", ...f });

  for (const review of reviews) {
    const id = positiveId(review.id);
    const processor = asObject(review.processor_output);
    const status = String(review.status || "").toLowerCase();
    const open = !CLOSED_REVIEW_STATUSES.has(status);
    const draftId = positiveId(processor.draftId);
    if (draftId) {
      const state = stateOf(draftId, draftCtx);
      if (state !== STATES.EXISTS) {
        add({
          kind: "review_draft_reference",
          entity: "review_item",
          id,
          status,
          ref: { entity: "generator_draft", id: draftId, state },
          severity: open ? "action_required" : "info",
          note: open
            ? "Open Review Center item without its draft: nothing can be published from it. A person decides (Reject with a reason); it is not changed automatically."
            : "Closed item keeps a link to a draft that no longer exists (history only)."
        });
      }
    }
    const runId = positiveId(processor.templateRunId);
    if (runId) {
      const state = stateOf(runId, runCtx);
      if (state !== STATES.EXISTS) {
        add({
          kind: "review_run_reference",
          entity: "review_item",
          id,
          status,
          ref: { entity: "template_run", id: runId, state },
          note: "Link only: the review item keeps its own copy of the evidence."
        });
      }
    }
  }

  for (const run of runs) {
    const id = positiveId(run.id);
    const draftId = positiveId(run.draft_id);
    if (draftId) {
      const state = stateOf(draftId, draftCtx);
      if (state !== STATES.EXISTS)
        add({
          kind: "run_draft_reference",
          entity: "template_run",
          id,
          archived: runCtx.archived.has(id),
          ref: { entity: "generator_draft", id: draftId, state },
          note: "Stale link: does not block deleting the run."
        });
    }
    const reviewId = positiveId(run.review_id);
    if (reviewId && !reviewCtx.rows.has(reviewId))
      add({ kind: "run_review_reference", entity: "template_run", id, ref: { entity: "review_item", id: reviewId, state: STATES.MISSING } });
  }

  let maxPublishedPageId = 0;
  for (const draft of drafts) {
    const id = positiveId(draft.id);
    const payload = asObject(draft.payload);
    const te = asObject(payload.templateExtraction);
    const runId = positiveId(te.runId);
    if (String(draft.status) === "draft" && runId) {
      const state = stateOf(runId, runCtx);
      if (state === STATES.DELETED || state === STATES.MISSING)
        add({
          kind: "open_draft_run_reference",
          entity: "generator_draft",
          id,
          ref: { entity: "template_run", id: runId, state },
          severity: "action_required",
          note: "Template Builder corrections of this open draft read its run; recreate the draft from a new run."
        });
    }
    if (String(draft.status) !== "published") continue;
    const pageId = positiveId(draft.published_page_id);
    const slug = draft.published_slug ? String(draft.published_slug).replace(/^\/+/, "") : null;
    if (pageId) maxPublishedPageId = Math.max(maxPublishedPageId, pageId);
    const page = pageId ? pageRows.get(pageId) : pages.find((p) => String(p.slug) === slug);
    let state;
    let severity = "info";
    let note = "Published history keeps its page reference.";
    if (!page) {
      state = slug && deletedPageSlugs.has(slug) ? STATES.DELETED : STATES.MISSING;
    } else if ((slug && String(page.slug) !== slug) || toTime(page.created_at) > toTime(draft.published_at) + 5000) {
      state = STATES.MISSING;
      severity = "warning";
      note = `A different page (#${page.id} /${page.slug}) now holds this ${pageId ? "id" : "slug"}; it is not this draft's page.`;
    } else {
      state = Number(page.deleted) === 1 ? STATES.TRASH : STATES.EXISTS;
    }
    if (state !== STATES.EXISTS)
      add({ kind: "published_draft_page_reference", entity: "generator_draft", id, ref: { entity: "page", id: pageId, slug, state }, severity, note });
  }

  const autoIncrement = positiveId(input.pagesAutoIncrement);
  if (autoIncrement && maxPublishedPageId && autoIncrement <= maxPublishedPageId)
    add({
      kind: "page_id_reuse_risk",
      entity: "pages",
      id: null,
      severity: "warning",
      note: `pages AUTO_INCREMENT (${autoIncrement}) is not above the highest page id published drafts reference (${maxPublishedPageId}); a new page could reuse an old id.`
    });

  for (const entry of input.softDeletes || []) {
    if (String(entry.entity_type) !== "recruitment" || entry.restored_at || entry.permanent_deleted_at) continue;
    const rid = positiveId(entry.entity_id);
    if (rid && recruitmentRows.has(rid))
      add({
        kind: "soft_delete_not_applied",
        entity: "recruitment",
        id: rid,
        severity: "warning",
        note: "soft_delete_log says deleted, but the recruitment row is unchanged and still listed."
      });
  }

  const counts = {};
  for (const f of findings) counts[f.severity] = (counts[f.severity] || 0) + 1;
  return {
    generatedAt: (input.now || new Date()).toISOString(),
    readOnly: true,
    totals: {
      templateRuns: runs.length,
      archivedRuns: runCtx.archived.size,
      reviewItems: reviews.length,
      openReviewItems: reviews.filter((r) => !CLOSED_REVIEW_STATUSES.has(String(r.status || "").toLowerCase())).length,
      generatorDrafts: drafts.length,
      publishedDrafts: drafts.filter((d) => String(d.status) === "published").length,
      livePages: pages.filter((p) => Number(p.deleted) !== 1).length,
      trashedPages: pages.filter((p) => Number(p.deleted) === 1).length
    },
    findingsBySeverity: counts,
    findings,
    retention: input.retention || null
  };
}

module.exports = { STATES, buildStaleReferenceReport };
