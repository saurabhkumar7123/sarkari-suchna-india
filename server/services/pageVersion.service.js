"use strict";

/**
 * Read-only access to published page version snapshots (page_versions) and a safe comparison
 * between a snapshot and the current page (or another snapshot). Nothing here writes: there is
 * no restore — re-publishing old content must go through a new Combined Update Draft, so it is a
 * new audited publish and a new version, never an overwrite of history.
 */

const pageVersionRepo = require("../repositories/pageVersion.repository");
const recruitmentPageLinkService = require("./recruitmentPageLink.service");
const pageRepository = require("../repositories/page.repository");
const { diffPublisherSections } = require("../lib/recruitment/preparationPipeline/updateMergeContext");
const { contentSha256 } = require("../lib/recruitment/combinedUpdateDraft");

const MAX_DIFF_LINES = 4000;

function httpError(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function positiveId(value, field) {
  const n = Number(String(value ?? "").trim());
  if (!Number.isInteger(n) || n <= 0) throw httpError(400, `invalid_${field}`, `${field} must be a positive integer`);
  return n;
}

async function assertReady() {
  if (!(await pageVersionRepo.tableExists()))
    throw httpError(503, "page_version_store_unavailable", "Page version history needs db/migrations/2026-11-04-recruitment-unified-publish.sql (not applied).");
}

/** Versions of the recruitment's canonical page plus any snapshot recorded for the recruitment. */
async function listForRecruitment(recruitmentId, { limit } = {}) {
  const rid = positiveId(recruitmentId, "recruitment_id");
  if (!(await pageVersionRepo.tableExists())) return { storeReady: false, canonicalPage: null, versions: [] };
  const resolution = await recruitmentPageLinkService.resolveCanonicalPublicPage(rid);
  const byId = new Map();
  for (const v of await pageVersionRepo.listByRecruitmentId(rid, { limit })) byId.set(v.id, v);
  if (resolution.status === "unique" && resolution.page) {
    for (const v of await pageVersionRepo.listByPageId(resolution.page.id, { limit })) byId.set(v.id, v);
  }
  const versions = [...byId.values()].sort((a, b) => (a.pageId === b.pageId ? b.versionNo - a.versionNo : b.id - a.id));
  return { storeReady: true, canonicalPage: resolution.status === "unique" ? resolution.page : null, versions };
}

async function listForPage(pageId, { limit } = {}) {
  await assertReady();
  return pageVersionRepo.listByPageId(positiveId(pageId, "page_id"), { limit });
}

async function getVersion(id) {
  await assertReady();
  const v = await pageVersionRepo.getById(positiveId(id, "version_id"));
  if (!v) throw httpError(404, "page_version_not_found", "Page version not found");
  return v;
}

/** Line-level LCS diff (bounded); returns null when the texts are too long to diff here. */
function lineDiff(beforeText, afterText) {
  const a = String(beforeText || "").replace(/\r\n?/g, "\n").split("\n");
  const b = String(afterText || "").replace(/\r\n?/g, "\n").split("\n");
  if (a.length > MAX_DIFF_LINES || b.length > MAX_DIFF_LINES) return null;
  const n = a.length;
  const m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  }
  const out = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ op: "same", text: a[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ op: "removed", text: a[i] });
      i += 1;
    } else {
      out.push({ op: "added", text: b[j] });
      j += 1;
    }
  }
  while (i < n) out.push({ op: "removed", text: a[i++] });
  while (j < m) out.push({ op: "added", text: b[j++] });
  return out;
}

/**
 * Compare a snapshot with the current page (`against: "current"`) or with another snapshot id.
 * Read-only; content is returned as text for display (the UI escapes it).
 */
async function compareVersion(id, { against = "current" } = {}) {
  const base = await getVersion(id);
  let target;
  if (String(against) === "current") {
    const page = await pageRepository.findAdminPageBySlug(base.slug);
    const live = page && Number(page.id) === base.pageId ? page : null;
    if (!live) throw httpError(404, "page_not_found", `The page of version #${base.id} (page #${base.pageId}) is no longer live under /${base.slug}.`);
    target = { kind: "current", label: `Current live page /${live.slug}`, rawText: String(live.raw_text || ""), contentSha256: contentSha256(live.raw_text || "") };
  } else {
    const other = await getVersion(against);
    if (other.pageId !== base.pageId) throw httpError(409, "page_version_other_page", "Both versions must belong to the same page.");
    target = { kind: "version", label: `Version ${other.versionNo}`, rawText: other.rawText, contentSha256: other.contentSha256, id: other.id };
  }
  const lines = lineDiff(base.rawText, target.rawText);
  return {
    base: { id: base.id, versionNo: base.versionNo, label: `Version ${base.versionNo}`, contentSha256: base.contentSha256, createdAt: base.createdAt },
    target: { kind: target.kind, id: target.id || null, label: target.label, contentSha256: target.contentSha256 },
    identical: base.contentSha256 === target.contentSha256,
    sections: diffPublisherSections(base.rawText, target.rawText),
    lines,
    linesTruncated: lines === null
  };
}

module.exports = {
  listForRecruitment,
  listForPage,
  getVersion,
  compareVersion,
  lineDiff
};
