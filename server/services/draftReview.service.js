"use strict";

/**
 * Draft Review — the review record of one Generator draft
 * (/generator?draftId=<id>&recruitmentId=<id>&review=draft), for every draft whatever created it.
 *
 * getDraftReview reads, for the SAVED draft: content, creation origin, source PDF / evidence,
 * Manual Publish checks (dates, links, stage fields), the publish readiness checks, preliminary
 * results for the parts only Manual Publish checks, and the review sign-off. It never writes.
 *
 * completeReview / reopenReview record a person's sign-off in payload.draftReview (server-owned).
 * The sign-off is a record, not a permission: it is refused while a check fails, it reads
 * "changed after review" as soon as the content changes, and Manual Publish re-runs every server
 * check regardless of it.
 */

const crypto = require("crypto");
const { generatorDraftReviewHref } = require("../lib/recruitment/generatorDraftReviewHref");

const DISPLAY_STATE = Object.freeze({
  pass: "passed",
  blocked: "failed",
  needs_human: "needs_review",
  not_checked: "not_checked",
  not_applicable: "not_applicable"
});

const REVIEW_STATUS = Object.freeze({
  NOT_REVIEWED: "not_reviewed",
  IN_REVIEW: "in_review",
  COMPLETE: "complete",
  CHANGED_AFTER_REVIEW: "changed_after_review"
});

const REVIEW_STATUS_LABELS = Object.freeze({
  not_reviewed: "Not reviewed",
  in_review: "In review (reopened)",
  complete: "Review complete",
  changed_after_review: "Changed after review — review again"
});

const NOTE_MAX = 500;
const REOPEN_REASON_MIN = 10;
const REVIEW_HISTORY_KEPT = 10;
const OUTLINE_MAX = 80;

function httpError(statusCode, code, message, extra = {}) {
  return Object.assign(new Error(message), { statusCode, code, ...extra });
}

function objectOf(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function sha256(text) {
  return crypto.createHash("sha256").update(String(text == null ? "" : text), "utf8").digest("hex");
}

function parseDraftId(value) {
  const raw = String(value == null ? "" : value).trim();
  const id = parseInt(raw, 10);
  if (!Number.isInteger(id) || id <= 0 || String(id) !== raw) throw httpError(400, "invalid_draft_id", "Invalid draft id");
  return id;
}

function iso(value) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function safeHttpUrl(value) {
  try {
    const u = new URL(String(value));
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

function defaultDeps() {
  const generatorDraftService = require("./generatorDraft.service");
  const repo = require("../repositories/generatorDraft.repository");
  return {
    getDraftById: (id) => generatorDraftService.getDraftById(id),
    payloadRevision: generatorDraftService.payloadRevision,
    editableFields: generatorDraftService.REVIEW_EDITABLE_FIELDS,
    buildPublishPreview: (id) => require("./dateConflictResolution.service").buildPublishPreview(id),
    evaluatePublishReadiness: (id, deps) => require("./publishReadiness.service").evaluatePublishReadiness(id, deps),
    notCheckedAtReadiness: require("./publishReadiness.service").NOT_CHECKED_AT_READINESS,
    getRecruitmentTitle: async (id) => {
      const r = await require("../repositories/recruitment.repository").getRecruitmentById(id);
      return r && r.title ? r.title : null;
    },
    getEventLabel: async (id) => {
      const e = await require("../repositories/recruitmentEvent.repository").getRecruitmentEventById(id);
      return e ? String(e.event_type || "event").replace(/_/g, " ") : null;
    },
    findUpdateWorkspace: (id) => require("./recruitmentUpdateWorkspace.service").findForDraft(id),
    selectPageStates: (q) => require("../repositories/page.repository").selectPageStates(q),
    createSlug: (title) => require("../../generator/pipeline/generatePage").createSlug(title),
    isTemplateBuilderDraftPayload: (p) => require("../lib/recruitment/templateBuilder/publishGate").isTemplateBuilderDraftPayload(p),
    classifyDraftCreation: (p) => require("../lib/recruitment/draftCreation").classifyDraftCreation(p),
    reviewNotesStatusFor: (p) => require("../lib/recruitment/reviewNotesFreshness").reviewNotesStatusFor(p),
    withLockedDraft: (id, fn) => repo.withLockedDraft(id, fn),
    writePayload: (conn, locked, payload) =>
      repo.updateDraft(Number(locked.id), { title: locked.title, slugHint: locked.slug_hint, payload, conn }),
    now: () => new Date()
  };
}

/* ------------------------------- content -------------------------------- */

function bodyOf(payload) {
  return String(payload.data ?? payload.content ?? payload.text ?? "");
}

function reviewContentSha(payload, fields) {
  const p = objectOf(payload);
  return sha256(JSON.stringify(fields.map((k) => [k, k === "data" ? bodyOf(p) : p[k] == null ? null : String(p[k])])));
}

/** `[Section: …]` headings with their line, and the lines that look like table rows. */
function outlineOf(body) {
  const lines = String(body).split(/\r?\n/);
  const sections = [];
  let tableRows = 0;
  lines.forEach((line, index) => {
    const m = line.match(/^\s*\[Section:\s*([^\]]{1,200})\]\s*$/i);
    if (m && sections.length < OUTLINE_MAX) sections.push({ title: m[1].trim(), line: index + 1 });
    if (/\|/.test(line) && line.split("|").length >= 3) tableRows += 1;
  });
  return { sections, lineCount: lines.length, tableRows };
}

function contentOf(payload, fields) {
  const out = {};
  for (const k of fields) out[k] = k === "data" ? bodyOf(payload) : payload[k] == null ? "" : String(payload[k]);
  out.section = sectionOf(payload);
  out.outline = outlineOf(out.data);
  return out;
}

function sectionOf(payload) {
  const status = String(payload.status || "").trim();
  const raw = status === "__custom__" ? payload.customStatus : status || payload.customStatus;
  return String(raw || "")
    .replace(/\u00A0/g, " ")
    .toLowerCase()
    .trim()
    .replace(/\s+/g, " ");
}

/* -------------------------------- source -------------------------------- */

function conversionReviewOf(payload) {
  const c = objectOf(payload.conversionReview);
  if (!Object.keys(c).length) return null;
  return {
    status: c.status || null,
    currentState: c.currentState || null,
    verified: c.verified === true,
    humanReviewRequired: c.humanReviewRequired !== false,
    message: c.message ? String(c.message).slice(0, 1000) : null
  };
}

function sourceOf(payload) {
  const te = objectOf(payload.templateExtraction);
  const runId = Number(te.runId);
  const hasRun = Number.isInteger(runId) && runId > 0;
  return {
    officialUrl: safeHttpUrl(payload.sourceUrl || payload.source_url || objectOf(te.source).url),
    templateSource: Object.keys(objectOf(te.source)).length ? te.source : null,
    pdf: hasRun
      ? {
          runId,
          sampleSha256: te.sampleSha256 || null,
          runHref: `/admin/template-builder#run=${runId}`,
          pdfHref: `/api/admin/template-builder/runs/${runId}/sample.pdf`
        }
      : null,
    extractionQuality: Object.keys(objectOf(payload.extractionQuality)).length ? payload.extractionQuality : null,
    extraction: Object.keys(objectOf(te.extraction)).length ? te.extraction : null,
    classification: Object.keys(objectOf(payload.classification)).length ? payload.classification : te.classification || null,
    factsSource: te.factsSource || null,
    conversionReview: conversionReviewOf(payload)
  };
}

function aiReviewFlagsOf(payload) {
  const runs = Array.isArray(payload.aiConversions) ? payload.aiConversions.filter((x) => x && typeof x === "object") : [];
  const last = runs[runs.length - 1];
  return last && Array.isArray(last.reviewFlags) ? { issuedAt: last.issuedAt || null, flags: last.reviewFlags } : null;
}

/* ------------------------------ publish checks --------------------------- */

/** The Manual Publish checks panel data (same shape the shared date-conflict renderer reads). */
function publishChecksOf(preview, previewError, reviewNotesStatus) {
  if (previewError) return { available: false, error: previewError.message || "Date and link conflicts could not be analysed.", reviewNotesStatus };
  if (!preview) return null;
  if (preview.applies !== true) return { applies: false, reason: preview.reason || null, reviewNotesStatus, stageContent: preview.stageContent || null };
  return {
    applies: true,
    available: true,
    recruitmentId: preview.recruitmentId,
    page: preview.page,
    conflicts: preview.conflicts,
    equivalents: preview.equivalents,
    labelUpdates: preview.labelUpdates,
    gate: preview.gate,
    changeProposal: preview.changeProposal,
    linkGate: preview.linkGate,
    sectionDiff: preview.sectionDiff || null,
    editorMatchesSavedDraft: true,
    reviewNotesStatus,
    stageContent: preview.stageContent || null
  };
}

function lastDateProblem(value) {
  const raw = String(value == null ? "" : value).trim();
  if (!raw) return null;
  const s = raw.replace(/[\u2044\u2215\uff0f／]/g, "/").replace(/\./g, "/").replace(/\s+/g, "");
  let y;
  let m;
  let d;
  const isoMatch = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (isoMatch) [y, m, d] = [Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3])];
  else {
    const parts = s.split("/");
    if (parts.length !== 3) return "Last Date must be a valid date (DD/MM/YYYY or YYYY-MM-DD).";
    [d, m, y] = parts.map(Number);
  }
  const date = new Date(Date.UTC(y, m - 1, d));
  if (!Number.isInteger(y) || y < 1000 || y > 9999 || date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d)
    return "Last Date must be a valid date (DD/MM/YYYY or YYYY-MM-DD).";
  return null;
}

/**
 * Preliminary results for the parts of the Manual Publish gate chain that depend on the publish
 * request (publishReadiness NOT_CHECKED_AT_READINESS). Computed from the saved draft with the same
 * rules Manual Publish applies; Manual Publish still decides on what is submitted.
 */
async function evaluateManualPublishOnly({ row, payload, readiness, d }) {
  const items = [];
  const canonical = readiness && Array.isArray(readiness.checks) ? readiness.checks.find((c) => c.id === "canonical_page") : null;
  for (const base of d.notCheckedAtReadiness) {
    const issues = [];
    let state = "not_checked";
    let summary = base.detail;
    if (base.id === "editor_content") {
      summary = "Draft Review checks the saved draft. Manual Publish checks the text and fields the Generator submits — save the Generator draft before you publish from it.";
    } else if (base.id === "target_page") {
      if (canonical && canonical.state === "blocked") {
        state = "blocked";
        issues.push({ severity: "problem", message: canonical.message });
      } else if (row.recruitment_id != null && (!canonical || canonical.state === "not_checked")) {
        summary = "Not checked — the recruitment's page linkage is read once the recruitment stage passes.";
      } else if (canonical && canonical.canonicalSlug) {
        state = "pass";
        summary = `UPDATE: Manual Publish writes to the recruitment's canonical page /${String(canonical.canonicalSlug).replace(/^\/+/, "")}. Slug and page ownership are re-checked at publish.`;
      } else {
        const explicit = String(payload.pageUrl || "")
          .trim()
          .replace(/^\/+|\.html$/gi, "");
        let slug = explicit;
        if (!slug) {
          try {
            slug = String(d.createSlug(String(payload.title || row.title || "")) || "");
          } catch {
            slug = "";
          }
        }
        if (!slug) {
          state = "blocked";
          issues.push({ severity: "problem", message: "No page URL and no title to build one from." });
        } else {
          state = "pass";
          summary = `CREATE: new page at /${slug}${explicit ? "" : " (from the title)"}. Manual Publish re-checks the slug inside its transaction.`;
          try {
            const holders = await d.selectPageStates({ slugs: [slug] });
            const holder = (holders || []).find((p) => p.slug === slug);
            if (holder && holder.deleted && explicit) {
              state = "blocked";
              issues.push({ severity: "problem", message: `The URL /${slug} belongs to a page in Trash (page #${holder.id}). Restore or permanently delete it, or choose another URL — Manual Publish refuses this URL.` });
            } else if (holder) {
              state = "needs_human";
              issues.push({ severity: "warning", message: `/${slug} is already used by page #${holder.id}${holder.deleted ? " (in Trash)" : ""}. Manual Publish will create the page under a numbered URL (/${slug}-1 …) unless you change Page URL in the Generator.` });
            }
          } catch {
            state = "not_checked";
            issues.push({ severity: "warning", message: "Existing pages could not be checked for this URL." });
          }
        }
      }
    } else if (base.id === "page_build") {
      const title = String(payload.title || "").trim();
      const body = bodyOf(payload).trim();
      if (title.length < 5) issues.push({ severity: "problem", message: "Title needs at least 5 characters (Manual Publish refuses: Invalid title)." });
      if (body.length < 20) issues.push({ severity: "problem", message: "Content needs at least 20 characters (Manual Publish refuses: Content too short)." });
      const dateProblem = lastDateProblem(payload.lastDate);
      if (dateProblem) issues.push({ severity: "problem", message: dateProblem });
      else if (String(payload.lastDate || "").trim() && !["latest job", "new form"].includes(sectionOf(payload)))
        issues.push({ severity: "warning", message: "Last Date is set but Section is not Latest Jobs; the Generator does not send it with Manual Publish." });
      state = issues.some((i) => i.severity === "problem") ? "blocked" : "pass";
      summary = state === "pass" ? "Title, content length and Last Date pass the Manual Publish input rules (saved draft). The page itself is built at publish." : "The saved draft would be refused by Manual Publish input validation.";
    }
    items.push({ id: base.id, label: base.label, detail: base.detail, state, displayState: DISPLAY_STATE[state], summary, issues, checkedAtPublish: true });
  }
  return items;
}

/* ----------------------------- check summary ---------------------------- */

function recruitmentHref(rid) {
  return rid ? `/admin/recruitments?recruitment_id=${encodeURIComponent(rid)}#recruitmentUpdatesPanel` : null;
}

function fixFor(check, ctx) {
  const rid = ctx.recruitmentId;
  switch (check.id) {
    case "draft":
      if (check.code === "template_validation_blocks_publish" && ctx.templateBuilder) return { target: "template_checks", label: "Fix in Template Builder checks (below)" };
      return { target: "content", label: "Fix in Draft content (below)" };
    case "review": {
      const rv = (check.reviewIds || [])[0];
      return rv ? { href: `/admin/recruitment-review-queue?id=${encodeURIComponent(rv)}`, label: `Open Review Center item #${rv}` } : { label: "Decide in the Review Center", href: "/admin/recruitment-review-queue" };
    }
    case "lifecycle":
    case "update_workspace":
    case "stage_event":
    case "canonical_page":
      return rid ? { href: recruitmentHref(rid), label: "Fix in Recruitment Detail" } : ctx.templateBuilder ? { target: "template_checks", label: "Choose the recruitment (Template Builder checks)" } : { label: "Choose the recruitment in the Generator", href: ctx.generatorHref };
    case "dates_links":
      return { target: "publish_checks", label: "Decide in Manual Publish checks (below)" };
    case "stage_content":
      return { target: "content", label: "Fill the rows in Draft content (below)" };
    case "rejected_content": {
      const rv = (check.reviewIds || [])[0];
      return rv ? { href: `/admin/recruitment-review-queue?id=${encodeURIComponent(rv)}`, label: `Compare with rejected item #${rv}` } : { target: "content", label: "Change the content (below)" };
    }
    case "editor_content":
      return { href: ctx.generatorHref, label: "Save the Generator draft before publishing" };
    case "target_page":
      return rid ? { href: recruitmentHref(rid), label: "Check the canonical page in Recruitment Detail" } : { href: ctx.generatorHref, label: "Set Page URL in the Generator" };
    case "page_build":
      return { target: "content", label: "Fix title / content / Last Date (below)" };
    default:
      return null;
  }
}

function checkSummary({ readiness, readinessError, manualPublishOnly, ctx }) {
  const out = [];
  if (!readiness) {
    out.push({
      id: "readiness",
      group: "readiness",
      label: "Publish readiness",
      state: "not_checked",
      message: readinessError ? readinessError.message : "Readiness was not checked.",
      fix: null
    });
  } else {
    for (const c of readiness.checks) {
      const item = { id: c.id, group: "readiness", label: c.label, state: DISPLAY_STATE[c.state] || "not_checked", message: c.message || "", code: c.code || null };
      if (Array.isArray(c.blocks)) item.blocks = c.blocks;
      item.fix =
        item.state === "passed" || item.state === "not_applicable"
          ? null
          : c.state === "not_checked" && /fix the draft checks first/i.test(String(c.message || ""))
            ? { target: ctx.templateBuilder ? "template_checks" : "content", label: "Fix the Draft checks first" }
            : fixFor(c, ctx);
      out.push(item);
    }
  }
  for (const m of manualPublishOnly) {
    out.push({
      id: `manual_publish_${m.id}`,
      group: "manual_publish_only",
      label: m.label,
      state: m.displayState,
      message: m.summary,
      issues: m.issues,
      fix: m.displayState === "passed" || m.id === "locked_recheck" ? null : fixFor({ id: m.id }, ctx)
    });
  }
  return out;
}

function counts(checks) {
  const c = { passed: 0, needs_review: 0, failed: 0, not_checked: 0, not_applicable: 0 };
  for (const x of checks) c[x.state] = (c[x.state] || 0) + 1;
  return c;
}

/* ------------------------------ review status --------------------------- */

function reviewStatusOf(record, contentSha) {
  const r = objectOf(record);
  const history = Array.isArray(r.history) ? r.history.slice(-REVIEW_HISTORY_KEPT) : [];
  if (r.status === "complete") {
    const status = r.contentSha === contentSha ? REVIEW_STATUS.COMPLETE : REVIEW_STATUS.CHANGED_AFTER_REVIEW;
    return { status, label: REVIEW_STATUS_LABELS[status], by: r.by || null, at: r.at || null, note: r.note || null, readinessAtCompletion: r.readinessOverall || null, history };
  }
  if (r.status === "reopened") return { status: REVIEW_STATUS.IN_REVIEW, label: REVIEW_STATUS_LABELS.in_review, by: r.by || null, at: r.at || null, note: r.note || null, history };
  return { status: REVIEW_STATUS.NOT_REVIEWED, label: REVIEW_STATUS_LABELS.not_reviewed, by: null, at: null, note: null, history };
}

/** Review status for list rows: from the stored record and the stored content only. */
function listReviewStatus(payload) {
  const fields = require("./generatorDraft.service").REVIEW_EDITABLE_FIELDS;
  const s = reviewStatusOf(objectOf(payload).draftReview, reviewContentSha(payload, fields));
  return { status: s.status, label: s.label, by: s.by, at: s.at };
}

function completionOf({ open, readiness, manualPublishOnly, review }) {
  const reasons = [];
  if (!open) reasons.push("The draft is published history.");
  if (open && !readiness) reasons.push("Publish readiness could not be checked.");
  if (readiness && readiness.overall !== "ready_by_checked_gates") {
    for (const c of readiness.checks) if (c.state !== "pass" && c.state !== "not_applicable") reasons.push(`${c.label}: ${c.message}`);
  }
  for (const m of manualPublishOnly) if (m.state === "blocked") reasons.push(`${m.label}: ${(m.issues[0] && m.issues[0].message) || m.summary}`);
  if (review.status === REVIEW_STATUS.COMPLETE) reasons.push("The review is already complete for this content.");
  return { allowed: reasons.length === 0, reasons };
}

/* --------------------------------- read --------------------------------- */

async function getDraftReview(draftId, deps = {}) {
  const d = { ...defaultDeps(), ...deps };
  const id = parseDraftId(draftId);
  let row;
  try {
    row = await d.getDraftById(id);
  } catch (err) {
    if (err && err.statusCode === 404) throw httpError(404, "draft_not_found", "Draft not found");
    throw err;
  }
  if (!row) throw httpError(404, "draft_not_found", "Draft not found");
  const payload = objectOf(row.payload);
  const open = String(row.status) === "draft";
  const recruitmentId = row.recruitment_id != null ? Number(row.recruitment_id) : null;
  const recruitmentEventId = row.recruitment_event_id != null ? Number(row.recruitment_event_id) : null;
  const reviewLink = payload.reviewLinkage && typeof payload.reviewLinkage === "object" ? payload.reviewLinkage : {};
  const reviewNum = Number(reviewLink.reviewId);
  const linkedReviewId = Number.isInteger(reviewNum) && reviewNum > 0 ? reviewNum : null;
  const generatorHref = linkedReviewId
    ? `/generator?draftId=${id}&reviewId=${encodeURIComponent(linkedReviewId)}`
    : `/generator?draftId=${id}`;
  const templateBuilder = Boolean(d.isTemplateBuilderDraftPayload(payload));

  let preview = null;
  let previewError = null;
  let readiness = null;
  let readinessError = null;
  if (open) {
    try {
      preview = await d.buildPublishPreview(id);
    } catch (err) {
      previewError = { message: err && err.statusCode && err.statusCode < 500 ? err.message : "Date and link conflicts could not be analysed.", code: (err && err.code) || null };
    }
    try {
      readiness = await d.evaluatePublishReadiness(id, {
        buildPublishPreview: async () => {
          if (previewError) throw new Error(previewError.message);
          return preview;
        }
      });
    } catch (err) {
      readinessError = { message: err && err.statusCode && err.statusCode < 500 ? err.message : "Publish readiness could not be checked.", code: (err && err.code) || null };
    }
  }

  const [recruitmentTitle, eventLabel, updateWorkspace] = await Promise.all([
    recruitmentId ? d.getRecruitmentTitle(recruitmentId).catch(() => null) : null,
    recruitmentEventId ? d.getEventLabel(recruitmentEventId).catch(() => null) : null,
    Promise.resolve()
      .then(() => d.findUpdateWorkspace(id))
      .catch(() => null)
  ]);

  const manualPublishOnly = open ? await evaluateManualPublishOnly({ row, payload, readiness, d }) : [];
  const contentSha = reviewContentSha(payload, d.editableFields);
  const review = reviewStatusOf(payload.draftReview, contentSha);
  const ctx = { recruitmentId, generatorHref, templateBuilder };
  const checks = open ? checkSummary({ readiness, readinessError, manualPublishOnly, ctx }) : [];
  const reviewNotesStatus = d.reviewNotesStatusFor(payload);

  return {
    draftId: id,
    status: row.status,
    title: row.title || payload.title || "",
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    publishedAt: iso(row.published_at),
    publishedSlug: row.published_slug || null,
    revision: d.payloadRevision(payload),
    payloadInvalid: Boolean(row.payloadInvalid),
    creation: d.classifyDraftCreation(payload),
    recruitment: { id: recruitmentId, title: recruitmentTitle, eventId: recruitmentEventId, eventLabel, href: recruitmentHref(recruitmentId) },
    updateWorkspace: updateWorkspace || null,
    hrefs: { review: generatorDraftReviewHref(id, recruitmentId, linkedReviewId), generator: generatorHref, recruitment: recruitmentHref(recruitmentId) },
    templateBuilder: { applies: templateBuilder, hasState: Boolean(payload.templateExtraction && typeof payload.templateExtraction === "object") },
    content: { ...contentOf(payload, d.editableFields), sha256: contentSha, editable: open && !row.payloadInvalid },
    source: sourceOf(payload),
    evidence: objectOf(payload.documentIntelligence).reviewEvidence || null,
    aiReviewFlags: aiReviewFlagsOf(payload),
    publishChecks: open ? publishChecksOf(preview, previewError, reviewNotesStatus) : null,
    readiness,
    readinessError,
    manualPublishOnly,
    checks,
    checkCounts: counts(checks),
    review,
    completion: completionOf({ open, readiness, manualPublishOnly, review }),
    authoritative: false,
    publishAuthorization: false
  };
}

/* -------------------------------- write --------------------------------- */

function normalizeNote(value, { min = 0, label = "note" } = {}) {
  if (value == null || value === "") {
    if (min) throw httpError(400, "reason_required", `Explain the ${label} (${min}+ characters).`);
    return null;
  }
  if (typeof value !== "string") throw httpError(400, "invalid_note", `The ${label} must be text.`);
  const note = value.replace(/\p{Cc}+/gu, " ").trim();
  if (note.length < min) throw httpError(400, "reason_required", `Explain the ${label} (${min}+ characters).`);
  if (note.length > NOTE_MAX) throw httpError(400, "invalid_note", `The ${label} must be at most ${NOTE_MAX} characters.`);
  return note || null;
}

function requireActor(actor) {
  const name = String(actor || "").trim();
  if (!name) throw httpError(500, "review_actor_missing", "The review has no authenticated reviewer.");
  return name.slice(0, 120);
}

function assertRevision(revision) {
  if (typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision)) throw httpError(400, "invalid_revision", "revision must be the draft revision shown in Draft Review");
}

async function writeReviewRecord(id, revision, build, d) {
  return d.withLockedDraft(id, async (conn, locked) => {
    if (!locked) throw httpError(404, "draft_not_found", "Draft not found");
    if (String(locked.status) !== "draft") throw httpError(409, "draft_not_open", "This draft is already published history.");
    if (d.payloadRevision(locked.payload) !== revision)
      throw httpError(409, "STALE_DRAFT_REVISION", `Draft #${id} changed after Draft Review loaded it. Reload; nothing was recorded.`);
    const prev = objectOf(locked.payload.draftReview);
    const history = [...(Array.isArray(prev.history) ? prev.history : []), ...(prev.status ? [{ status: prev.status, by: prev.by || null, at: prev.at || null, note: prev.note || null }] : [])].slice(-REVIEW_HISTORY_KEPT);
    const record = { ...build(locked), history };
    const ok = await d.writePayload(conn, locked, { ...locked.payload, draftReview: record });
    if (!ok) throw httpError(409, "draft_not_open", "The draft could not be updated (it is no longer an open draft).");
    return record;
  });
}

/** Record that a person reviewed the current content and every check that ran passed. */
async function completeReview(draftId, { note, revision } = {}, actor, deps = {}) {
  const d = { ...defaultDeps(), ...deps };
  const id = parseDraftId(draftId);
  assertRevision(revision);
  const by = requireActor(actor);
  const cleanNote = normalizeNote(note);
  const current = await getDraftReview(id, d);
  if (current.status !== "draft") throw httpError(409, "draft_not_open", "This draft is already published history.");
  if (current.revision !== revision) throw httpError(409, "STALE_DRAFT_REVISION", `Draft #${id} changed after Draft Review loaded it. Reload; nothing was recorded.`);
  if (!current.completion.allowed)
    throw httpError(409, "review_checks_open", "Review cannot be completed while checks are open. Nothing was recorded.", { reasons: current.completion.reasons });
  const at = d.now().toISOString();
  await writeReviewRecord(
    id,
    revision,
    (locked) => ({
      status: "complete",
      by,
      at,
      note: cleanNote,
      contentSha: reviewContentSha(locked.payload, d.editableFields),
      readinessOverall: current.readiness ? current.readiness.overall : null,
      checkedAt: current.readiness ? current.readiness.evaluatedAt : null
    }),
    d
  );
  return getDraftReview(id, d);
}

/** Withdraw a recorded sign-off (the draft goes back to "in review"). */
async function reopenReview(draftId, { reason, revision } = {}, actor, deps = {}) {
  const d = { ...defaultDeps(), ...deps };
  const id = parseDraftId(draftId);
  assertRevision(revision);
  const by = requireActor(actor);
  const cleanReason = normalizeNote(reason, { min: REOPEN_REASON_MIN, label: "reason for reopening" });
  await writeReviewRecord(id, revision, () => ({ status: "reopened", by, at: d.now().toISOString(), note: cleanReason }), d);
  return getDraftReview(id, d);
}

module.exports = {
  DISPLAY_STATE,
  REVIEW_STATUS,
  REVIEW_STATUS_LABELS,
  getDraftReview,
  completeReview,
  reopenReview,
  listReviewStatus,
  reviewContentSha,
  outlineOf
};
