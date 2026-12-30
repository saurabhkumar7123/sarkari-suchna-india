"use strict";

/**
 * Package 4E — Bulk page regenerate (admin stub closure).
 *
 * Synchronous, operator-triggered regenerate for selected slugs.
 * No workers, schedulers, or background queues.
 */

const db = require("../config/db");
const pageRepository = require("../repositories/page.repository");
const pageOwnership = require("./pageOwnership.service");
const publishTransaction = require("./recruitmentPublishTransaction.service");
const pipeline = require("../../generator/pipeline/generatePage");
const { invalidatePageCaches } = require("./cache.services");
const { embedRelatedJobsInJobHtml } = require("../lib/relatedJobsEmbed");
const { getRelatedPagesForSlug } = require("./relatedPages.service");
const { isValidFilesystemSlug } = require("../lib/safeFilesystemPath");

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

const MAX_SLUGS = 40;

function normalizeStatus(input) {
  const raw = String(input ?? "").trim();
  if (!raw) return "other";
  const lower = raw.toLowerCase();
  if (CANONICAL_STATUSES.has(lower)) return lower;
  if (Object.prototype.hasOwnProperty.call(LEGACY_STATUS_ALIASES, lower)) {
    return LEGACY_STATUS_ALIASES[lower];
  }
  const cleaned = raw.replace(/\s+/g, " ").slice(0, 64).trim();
  return cleaned ? cleaned.toLowerCase() : "other";
}

function normalizeSlugs(slugs) {
  const unique = [
    ...new Set(
      (Array.isArray(slugs) ? slugs : [])
        .map((s) => String(s || "").trim())
        .filter(Boolean)
        .map((s) => s.replace(/^\//, "").replace(/\.html$/i, "").slice(0, 255))
    )
  ];
  if (!unique.length) {
    const err = new Error("slugs must include at least one page slug");
    err.statusCode = 400;
    throw err;
  }
  const invalid = unique.filter((s) => !isValidFilesystemSlug(s));
  if (invalid.length) {
    const err = new Error(`Invalid page slug: ${invalid[0].slice(0, 80)}`);
    err.statusCode = 400;
    err.code = "invalid_slug";
    throw err;
  }
  if (unique.length > MAX_SLUGS) {
    const err = new Error(`slugs cannot exceed ${MAX_SLUGS} items`);
    err.statusCode = 400;
    throw err;
  }
  return unique;
}

const OWNERSHIP_REASONS = Object.freeze({
  recruitment_page_managed_in_recruitment: "recruitment_page",
  page_classification_review_required: "classification_review_required",
  page_not_found: "not_found"
});

const LOCK_CONFLICT_CODES = new Set(["ER_LOCK_DEADLOCK", "ER_LOCK_WAIT_TIMEOUT"]);
const MAX_LOCK_ATTEMPTS = 3;

function sameContent(a, b) {
  return (a == null && b == null) || (a != null && b != null && String(a) === String(b));
}

function ownershipFailure(err) {
  return {
    reason: OWNERSHIP_REASONS[err && err.code] || "ownership_unavailable",
    ...(err && err.recruitmentId ? { recruitmentId: err.recruitmentId, recruitmentDetailHref: err.recruitmentDetailHref } : {})
  };
}

/**
 * One transaction under the page row lock: full ownership re-classification (binding, recruitment
 * history, Standalone decision — pageOwnership.lockStandaloneMutable), the replaced HTML kept as a
 * page version (pre_regenerate), compare-and-swap of pages.content, and the atomic file write. The
 * file is written before commit, so a bind or publish waiting for the row lock always lands after it.
 * A page that is not standalone-mutable, was published / renamed meanwhile, or a missing version
 * store leaves row and file untouched. Returns { versionId } or { failure: { reason, ... } }.
 */
async function regenerateUnderOwnershipLock(page, html, { actor, storedSlug }) {
  const conn = await db.getConnection();
  let locked = null;
  let fileWritten = false;
  try {
    await conn.beginTransaction();
    try {
      ({ row: locked } = await pageOwnership.lockStandaloneMutable(conn, page.id, "regenerate"));
    } catch (err) {
      await conn.rollback().catch(() => {});
      if (err && LOCK_CONFLICT_CODES.has(err.code)) return { failure: { reason: "page_busy", retryable: err.code === "ER_LOCK_DEADLOCK" } };
      return { failure: ownershipFailure(err) };
    }
    let refused = null;
    if (Number(locked.deleted) === 1) refused = "not_found";
    else if (String(locked.slug || "") !== storedSlug || !sameContent(locked.content, page.content)) refused = "page_changed";
    if (refused) {
      await conn.rollback();
      return { failure: { reason: refused } };
    }
    let versionId = null;
    if (!sameContent(locked.content, html)) {
      const snapshot = await publishTransaction.snapshotPageBeforeUpdate(conn, {
        previousRow: locked,
        required: true,
        reason: "pre_regenerate",
        actor: actor || null,
        changeSummary: "Standalone Pages → Regenerate HTML (stored source text, current template)"
      });
      const swapped = await pageRepository.replaceStandalonePageContentIfUnchanged(page.id, locked.content, html, conn);
      if (!swapped) {
        await conn.rollback();
        return { failure: { reason: "page_changed" } };
      }
      versionId = snapshot && snapshot.versionId ? snapshot.versionId : null;
    }
    try {
      await pipeline.writeJobHtmlFileAtomic(storedSlug, html);
    } catch {
      await conn.rollback().catch(() => {});
      return { failure: { reason: "html_write_failed", recovery: "html-recovery" } };
    }
    fileWritten = true;
    await conn.commit();
    return { versionId };
  } catch (err) {
    await conn.rollback().catch(() => {});
    if (fileWritten) {
      // The row was not committed: put the file back to the HTML the row still holds.
      await pipeline.writeJobHtmlFileAtomic(storedSlug, String(locked.content == null ? "" : locked.content)).catch(() => {});
      return { failure: { reason: "commit_failed", recovery: "html-recovery" } };
    }
    if (err && err.code === "page_version_store_unavailable") return { failure: { reason: "version_store_unavailable" } };
    if (err && LOCK_CONFLICT_CODES.has(err.code)) return { failure: { reason: "page_busy", retryable: err.code === "ER_LOCK_DEADLOCK" } };
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * Rebuild one standalone page from its committed row (title, raw_text, fields). Not a publish: no
 * draft, review or recruitment is read or changed, and a recruitment, recruitment-orphan,
 * former-recruitment or unresolved page is refused — those change only through Recruitment Details.
 * The first ownership check only avoids building HTML for a refused page; the authoritative one runs
 * again under the row lock right before the write (regenerateUnderOwnershipLock). The replaced HTML
 * is kept as a page version first; the new HTML replaces `pages.content` only if the row still holds
 * the content that was read (a Manual Publish in between wins and this page is reported as changed),
 * and the file is written atomically before the transaction commits.
 */
async function regenerateOne(slug, { actor = null } = {}) {
  const page = await pageRepository.findRowBySlug(slug);
  if (!page || Number(page.deleted) === 1) {
    return { slug, status: "failed", reason: "not_found" };
  }
  const storedSlug = String(page.slug || "");
  if (!isValidFilesystemSlug(storedSlug)) {
    return { slug, status: "failed", reason: "page_slug_unsafe" };
  }
  try {
    await pageOwnership.assertStandaloneMutable(page, "regenerate");
  } catch (err) {
    return { slug: storedSlug, status: "failed", ...ownershipFailure(err) };
  }

  let html = await pipeline.buildJobHtml({
    title: page.title || "",
    text: page.raw_text || "",
    slug: page.slug,
    category: page.category || "",
    normalizedStatus: normalizeStatus(page.status),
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
    /* non-blocking */
  }

  // A deadlock (InnoDB rolled this transaction back, nothing was written) is retried a bounded
  // number of times; a lock wait timeout is reported as page_busy straight away.
  let written;
  for (let attempt = 1; attempt <= MAX_LOCK_ATTEMPTS; attempt += 1) {
    written = await regenerateUnderOwnershipLock(page, html, { actor, storedSlug });
    if (!(written.failure && written.failure.retryable) || attempt === MAX_LOCK_ATTEMPTS) break;
    await new Promise((resolve) => setTimeout(resolve, 15 * attempt + Math.floor(Math.random() * 25)));
  }
  if (written.failure) {
    const failure = { ...written.failure };
    delete failure.retryable;
    return { slug: storedSlug, status: "failed", ...failure };
  }
  await invalidatePageCaches([storedSlug]).catch(() => {});
  require("./sitemapRefresh.service").requestSitemapRefresh("bulk_regenerate", {
    eventType: "updated",
    slug: storedSlug,
    meaningful: true,
    notifyGoogle: false
  });

  return { slug: storedSlug, status: "ok", ...(written.versionId ? { versionId: written.versionId } : {}) };
}

/**
 * @param {{ slugs: string[], confirm: boolean }} input
 * @param {{ actor?: string }} [options] authenticated admin recorded on the page version
 */
async function regeneratePages(input = {}, { actor = null } = {}) {
  if (input.confirm !== true) {
    const err = new Error("Explicit confirmation is required (confirm: true)");
    err.statusCode = 400;
    throw err;
  }
  const slugs = normalizeSlugs(input.slugs);
  const results = [];
  for (const slug of slugs) {
    try {
      results.push(await regenerateOne(slug, { actor }));
    } catch (err) {
      results.push({
        slug,
        status: "failed",
        reason: err && err.message ? err.message : "failed"
      });
    }
  }
  return {
    summary: {
      requested: slugs.length,
      ok: results.filter((r) => r.status === "ok").length,
      failed: results.filter((r) => r.status === "failed").length
    },
    results
  };
}

module.exports = {
  MAX_SLUGS,
  regeneratePages,
  regenerateOne,
  normalizeStatus
};
