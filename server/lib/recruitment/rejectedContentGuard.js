"use strict";

/**
 * Manual Publish guard against republishing content the Review Center already rejected.
 *
 * A rejected review item keeps its evidence: the monitored update it came from, its source URL and
 * (through its linked draft) the content that was rejected. A draft or live-page edit that carries
 * the same update, the same specific source URL, or the same substantive content is held until a
 * person reviews it again (an approved review item of its own) or overrides with a written reason.
 *
 * Evidence strength:
 *   - definitive: same monitored update id, or the same specific (non-generic) source URL
 *   - possible:   same normalized content fingerprint of substantive content
 * Generic evidence never matches: a site root / index URL, or short / boilerplate content.
 * Content that is already the target page's live content is not treated as a bypass.
 */

const crypto = require("crypto");

const MIN_FINGERPRINT_WORDS = 40;
const MIN_FINGERPRINT_DISTINCT_WORDS = 20;
const MAX_REPORTED_MATCHES = 20;
const TRACKING_PARAM = /^(utm_[a-z]+|fbclid|gclid|ref)$/i;
const GENERIC_PATH = /^\/(?:(?:index|default|home)(?:\.[a-z0-9]+)?)?$/i;

const STRENGTH = Object.freeze({ DEFINITIVE: "definitive", POSSIBLE: "possible" });
const KIND = Object.freeze({
  UPDATE: "same_monitored_update",
  SOURCE_URL: "same_source_url",
  CONTENT: "same_content_fingerprint"
});

function obj(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function positiveId(value) {
  if (value === undefined || value === null || value === "") return null;
  const s = String(value).trim();
  if (!/^\d{1,12}$/.test(s)) return null;
  const n = Number(s);
  return n > 0 ? n : null;
}

/** Lowercased words of the visible text: markup, section markers, punctuation and spacing removed. */
function normalizeContentText(text) {
  return String(text ?? "")
    .normalize("NFKC")
    .replace(/<[^>]*>/g, " ")
    .replace(/\[section:[^\]]*\]/gi, " ")
    .replace(/&[a-z]+;|&#\d+;/gi, " ")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** { hash, words, distinctWords, generic } — generic content is never used as evidence. */
function contentFingerprint(text) {
  const normalized = normalizeContentText(text);
  const words = normalized ? normalized.split(" ") : [];
  const distinct = new Set(words).size;
  const generic = words.length < MIN_FINGERPRINT_WORDS || distinct < MIN_FINGERPRINT_DISTINCT_WORDS;
  return {
    hash: normalized ? crypto.createHash("sha256").update(normalized).digest("hex") : null,
    words: words.length,
    distinctWords: distinct,
    generic
  };
}

/** Scheme-, www-, fragment-, tracking-parameter- and trailing-slash-insensitive URL key. */
function normalizeSourceUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  let u;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  const port = u.port && u.port !== "80" && u.port !== "443" ? `:${u.port}` : "";
  let pathname = u.pathname.replace(/\/{2,}/g, "/");
  if (pathname.length > 1) pathname = pathname.replace(/\/+$/, "");
  const params = [...u.searchParams.entries()].filter(([k]) => !TRACKING_PARAM.test(k)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const search = params.length ? `?${new URLSearchParams(params).toString()}` : "";
  return { key: `//${host}${port}${pathname}${search}`, generic: GENERIC_PATH.test(pathname || "/") && !search };
}

/** Source URLs a Generator draft payload carries (Template Builder source, saved source URL, raw source). */
function draftSourceUrls(payload) {
  const p = obj(payload);
  const te = obj(p.templateExtraction);
  return [obj(te.source).url, p.sourceUrl, p.source_url, obj(p.rawSource).url].filter((u) => typeof u === "string" && u.trim());
}

function draftUpdateIds(payload) {
  const p = obj(payload);
  return [p.updateId, p.update_id].map(positiveId).filter(Boolean);
}

function draftText(payload) {
  const p = obj(payload);
  const text = p.data ?? p.content ?? p.text;
  return typeof text === "string" ? text : "";
}

function linkedDraftId(row) {
  return positiveId(obj(row && row.processor_output).draftId);
}

function isApprovedReviewRow(row) {
  if (!row) return false;
  const logical = obj(row.payload).logical_status;
  if (row.status === "published" || logical === "published") return false;
  return row.status === "approved" || (row.status === "resolved" && row.decision === "approve");
}

/**
 * Evidence of the content being published.
 * @param {{ draftRow?: object|null, draftId?: number|null, publishText?: string, ownReviewRows?: object[] }} input
 */
function candidateEvidence({ draftRow = null, draftId = null, publishText = "", ownReviewRows = [] } = {}) {
  const payload = draftRow ? obj(draftRow.payload) : {};
  const updateIds = new Set(draftUpdateIds(payload));
  const urls = draftSourceUrls(payload);
  for (const row of ownReviewRows || []) {
    const id = positiveId(row && row.update_id);
    if (id) updateIds.add(id);
    if (row && typeof row.source_url === "string") urls.push(row.source_url);
  }
  const fingerprints = [contentFingerprint(publishText)];
  const stored = draftText(payload);
  if (stored && stored !== publishText) fingerprints.push(contentFingerprint(stored));
  return {
    draftId: positiveId(draftId),
    updateIds: [...updateIds],
    sourceUrls: urls.map(normalizeSourceUrl).filter(Boolean),
    fingerprints: fingerprints.filter((f) => f.hash)
  };
}

/**
 * Evidence a rejected review item keeps: its update, its source URLs and its linked draft's content.
 * `row.draft_payload` is the linked draft's payload (null when the draft no longer exists).
 */
function rejectedEvidence(row) {
  const processor = obj(row && row.processor_output);
  const raw = obj(row && row.raw_notice);
  const draftPayload = row && row.draft_payload && typeof row.draft_payload === "object" ? row.draft_payload : null;
  const updateIds = [row && row.update_id, processor.updateId, raw.updateId].map(positiveId).filter(Boolean);
  const urls = [row && row.source_url, raw.link, ...(draftPayload ? draftSourceUrls(draftPayload) : [])].filter((u) => typeof u === "string" && u.trim());
  if (draftPayload) updateIds.push(...draftUpdateIds(draftPayload));
  const text = draftPayload ? draftText(draftPayload) : "";
  return {
    reviewId: positiveId(row && row.id),
    draftId: linkedDraftId(row),
    updateIds: [...new Set(updateIds)],
    sourceUrls: urls.map(normalizeSourceUrl).filter(Boolean),
    fingerprint: text ? contentFingerprint(text) : null,
    contentAvailable: Boolean(text)
  };
}

/**
 * Pure decision. Rejected items linked to the draft being published are left to the Review Center
 * state guard (they already refuse the publish). An approved review item of the draft's own means a
 * person reviewed this content again; the matches are reported but do not block.
 * @param {{ candidate: object, rejectedRows: object[], ownReviewRows?: object[], existingPageText?: string|null }} input
 */
function evaluateRejectedContent({ candidate, rejectedRows = [], ownReviewRows = [], existingPageText = null }) {
  const livePrint = existingPageText ? contentFingerprint(existingPageText) : null;
  const matches = [];
  const ignored = [];
  const missingEvidence = [];
  const candidateUrls = new Map(candidate.sourceUrls.map((u) => [u.key, u]));

  for (const row of rejectedRows || []) {
    const ev = rejectedEvidence(row);
    if (!ev.reviewId) continue;
    if (candidate.draftId && ev.draftId === candidate.draftId) continue;
    const evidence = [];
    for (const id of ev.updateIds) {
      if (candidate.updateIds.includes(id)) evidence.push({ kind: KIND.UPDATE, strength: STRENGTH.DEFINITIVE, updateId: id });
    }
    for (const url of ev.sourceUrls) {
      const hit = candidateUrls.get(url.key);
      if (!hit) continue;
      if (url.generic || hit.generic) ignored.push({ reviewId: ev.reviewId, kind: "generic_source_url" });
      else evidence.push({ kind: KIND.SOURCE_URL, strength: STRENGTH.DEFINITIVE, sourceUrl: url.key });
    }
    if (!ev.contentAvailable) {
      missingEvidence.push(ev.reviewId);
    } else if (candidate.fingerprints.some((f) => f.hash === ev.fingerprint.hash)) {
      if (ev.fingerprint.generic) ignored.push({ reviewId: ev.reviewId, kind: "generic_content" });
      else if (livePrint && livePrint.hash === ev.fingerprint.hash) ignored.push({ reviewId: ev.reviewId, kind: "already_live_on_target_page" });
      else evidence.push({ kind: KIND.CONTENT, strength: STRENGTH.POSSIBLE, words: ev.fingerprint.words });
    }
    if (evidence.length) {
      const strength = evidence.some((e) => e.strength === STRENGTH.DEFINITIVE) ? STRENGTH.DEFINITIVE : STRENGTH.POSSIBLE;
      matches.push({ reviewId: ev.reviewId, draftId: ev.draftId, strength, evidence });
    }
  }

  const reviewedBy = (ownReviewRows || []).filter(isApprovedReviewRow).map((r) => positiveId(r.id)).filter(Boolean);
  const reported = matches.slice(0, MAX_REPORTED_MATCHES);
  if (!matches.length || reviewedBy.length) {
    return { ok: true, matches: reported, reviewedBy, ignored, missingEvidence };
  }
  const definitive = matches.some((m) => m.strength === STRENGTH.DEFINITIVE);
  const ids = matches.map((m) => m.reviewId);
  return {
    ok: false,
    statusCode: 409,
    code: "rejected_content_review_required",
    strength: definitive ? STRENGTH.DEFINITIVE : STRENGTH.POSSIBLE,
    message:
      `${definitive ? "This content comes from" : "This content matches"} review item${ids.length > 1 ? "s" : ""} #${ids.slice(0, 5).join(", #")}${ids.length > 5 ? "…" : ""}, which the Review Center rejected. ` +
      "It needs a new review before it is published: approve a review item for this draft in the Review Center, " +
      "or publish with an override reason (recorded in the audit log). Nothing was published.",
    matches: reported,
    matchCount: matches.length,
    reviewedBy,
    ignored,
    missingEvidence
  };
}

module.exports = {
  STRENGTH,
  KIND,
  MIN_FINGERPRINT_WORDS,
  normalizeContentText,
  contentFingerprint,
  normalizeSourceUrl,
  candidateEvidence,
  rejectedEvidence,
  evaluateRejectedContent
};
