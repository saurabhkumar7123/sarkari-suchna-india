"use strict";

/**
 * Source Monitoring Rules — what kind of official source a monitored site is and how a change is
 * detected. Pure: no network, no storage.
 *
 *   Source types:       html_listing (page with a list of notices) · notice_page (one notice page)
 *                        · pdf_document (a PDF at a fixed URL) · image_document (an image notice)
 *   Detection methods:   listing_title_link — newest listing item's title + link (existing checker)
 *                        page_content_hash  — SHA-256 of the page's visible text (selector region)
 *                        file_hash          — SHA-256 of the downloaded file bytes
 *   Supporting check:    response metadata (ETag / Last-Modified / Content-Length / Content-Type)
 *                        when the server sends it; never a change on its own.
 *
 * The evaluator says exactly what was compared: a title/link change is never reported as a
 * content change, and content comparison is "unavailable" when it was not performed.
 */

const crypto = require("crypto");

const SOURCE_TYPES = Object.freeze({
  html_listing: { label: "Web page with a list of notices", help: "e.g. a “Latest notifications” page; the newest item is watched." },
  notice_page: { label: "Single notice web page", help: "One page whose text changes when the notice is updated." },
  pdf_document: { label: "PDF file at a fixed link", help: "The same PDF link is re-published with new content." },
  image_document: { label: "Image notice (JPG/PNG)", help: "A notice published as an image at a fixed link." }
});

const DETECTION_METHODS = Object.freeze({
  listing_title_link: { label: "Newest listing item (title + link)", compares: "listing title and link", contentCompared: false },
  page_content_hash: { label: "Page text fingerprint", compares: "visible page text (SHA-256)", contentCompared: true },
  file_hash: { label: "File fingerprint (SHA-256)", compares: "file bytes (SHA-256)", contentCompared: true }
});

const METHODS_BY_TYPE = Object.freeze({
  html_listing: ["listing_title_link"],
  notice_page: ["page_content_hash", "listing_title_link"],
  pdf_document: ["file_hash"],
  image_document: ["file_hash"]
});

/** Hard ceilings; a rule may only lower them. */
const LIMITS = Object.freeze({
  maxResponseKbCeiling: 20 * 1024,
  maxResponseKbDefault: 2048,
  timeoutSecondsCeiling: 25,
  timeoutSecondsDefault: 25
});

const DEFAULT_RULE = Object.freeze({
  sourceType: "html_listing",
  detectionMethod: "listing_title_link",
  maxResponseKb: null,
  timeoutSeconds: null
});

const METADATA_HEADERS = Object.freeze(["etag", "last-modified", "content-length", "content-type"]);

function intOrNull(v) {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isInteger(n) ? n : NaN;
}

/** @returns {{ ok: boolean, value?: object, errors?: string[] }} */
function validateMonitoringRule(input = {}) {
  const errors = [];
  const sourceType = String(input.sourceType || DEFAULT_RULE.sourceType);
  if (!SOURCE_TYPES[sourceType]) errors.push("Choose a supported source type");
  const allowed = METHODS_BY_TYPE[sourceType] || [];
  const detectionMethod = String(input.detectionMethod || allowed[0] || "");
  if (SOURCE_TYPES[sourceType] && !allowed.includes(detectionMethod)) {
    errors.push(`“${(DETECTION_METHODS[detectionMethod] || {}).label || detectionMethod}” cannot be used for “${SOURCE_TYPES[sourceType].label}”`);
  }
  const maxResponseKb = intOrNull(input.maxResponseKb);
  if (Number.isNaN(maxResponseKb) || (maxResponseKb != null && (maxResponseKb < 16 || maxResponseKb > LIMITS.maxResponseKbCeiling))) {
    errors.push(`Maximum download size must be between 16 and ${LIMITS.maxResponseKbCeiling} KB`);
  }
  const timeoutSeconds = intOrNull(input.timeoutSeconds);
  if (Number.isNaN(timeoutSeconds) || (timeoutSeconds != null && (timeoutSeconds < 3 || timeoutSeconds > LIMITS.timeoutSecondsCeiling))) {
    errors.push(`Time limit must be between 3 and ${LIMITS.timeoutSecondsCeiling} seconds`);
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, value: { sourceType, detectionMethod, maxResponseKb, timeoutSeconds } };
}

/** Stored rule (or default) → normalized rule; an invalid stored rule falls back to the listing default. */
function resolveMonitoringRule(stored) {
  if (!stored || typeof stored !== "object") return { ...DEFAULT_RULE, configured: false };
  const check = validateMonitoringRule(stored);
  return check.ok ? { ...check.value, configured: true } : { ...DEFAULT_RULE, configured: false, invalidStored: check.errors };
}

/** Effective fetch limits (never above the global ceilings). */
function effectiveLimits(rule, globalMaxBytes, options = {}) {
  const ceilingBytes = Math.min(Number(globalMaxBytes) || LIMITS.maxResponseKbDefault * 1024, LIMITS.maxResponseKbCeiling * 1024);
  const maxBytes = rule && rule.maxResponseKb ? Math.min(rule.maxResponseKb * 1024, ceilingBytes) : ceilingBytes;
  const defaultMs = Number.isInteger(options.timeoutDefaultMs)
    ? options.timeoutDefaultMs
    : LIMITS.timeoutSecondsDefault * 1000;
  const timeoutMs = rule && rule.timeoutSeconds
    ? Math.min(rule.timeoutSeconds, LIMITS.timeoutSecondsCeiling) * 1000
    : defaultMs;
  return { maxBytes, timeoutMs };
}

/** What each check can and cannot do for a rule — shown to the admin before any check runs. */
function capabilities(rule) {
  const r = rule || DEFAULT_RULE;
  const method = DETECTION_METHODS[r.detectionMethod] || DETECTION_METHODS.listing_title_link;
  const isFile = r.sourceType === "pdf_document" || r.sourceType === "image_document";
  return [
    { check: "listing_title_link", label: "Listing title / link", status: r.detectionMethod === "listing_title_link" ? "used" : "not_used", note: r.detectionMethod === "listing_title_link" ? "A new or changed newest item is a change." : null },
    { check: "page_content_hash", label: "Page text comparison", status: r.detectionMethod === "page_content_hash" ? "used" : "unavailable", note: r.detectionMethod === "page_content_hash" ? "Any change in the page's visible text is a change." : "Not compared for this source; a title/link change does not mean the content changed." },
    { check: "file_hash", label: "File fingerprint (SHA-256)", status: r.detectionMethod === "file_hash" ? "used" : "unavailable", note: isFile ? "Computed before any text extraction or OCR." : "Only for PDF / image sources." },
    { check: "metadata", label: "Server metadata (ETag, Last-Modified, size)", status: "supporting", note: "Shown when the server sends it; never a change on its own." },
    { check: "pdf_text", label: "PDF text / OCR comparison", status: "unavailable", note: "Not done during monitoring. Text is read later, only for a new file fingerprint." },
    { check: "compares", label: "This rule compares", status: "info", note: method.compares }
  ];
}

function sha256(input) {
  return crypto.createHash("sha256").update(input).digest("hex");
}

function normalizeText(text) {
  return String(text || "").replace(/\s+/g, " ").trim();
}

function pickMetadata(headers) {
  const out = {};
  for (const h of METADATA_HEADERS) {
    const v = headers && (headers[h] != null ? headers[h] : headers[h.toUpperCase()]);
    if (v != null && String(v).trim()) out[h] = String(v).trim().slice(0, 200);
  }
  return out;
}

function metadataDiff(prev, cur) {
  const p = prev || {};
  const c = cur || {};
  const keys = METADATA_HEADERS.filter((k) => p[k] != null || c[k] != null);
  const comparable = keys.filter((k) => p[k] != null && c[k] != null);
  return {
    available: comparable.length > 0,
    changed: comparable.filter((k) => p[k] !== c[k])
  };
}

/** Stored baseline for document / page-hash methods. */
function documentBaseline(current) {
  return `doc:v1:${current.contentHash}`;
}

function parseDocumentBaseline(lastContent) {
  const m = /^doc:v1:([a-f0-9]{64})$/.exec(String(lastContent || "").trim());
  return m ? m[1] : null;
}

/**
 * Compare previous vs current observation of one source.
 *
 * @param {{ method: string, previous?: object|null, current: object }} input
 *   listing: { title, link }        document/page: { contentHash, metadata? }
 * @returns {{ status: "baseline"|"changed"|"no_change", changeKind: string|null, reason: string,
 *   contentCompared: boolean, checks: object[], dedupeKey: string|null }}
 */
function evaluateSourceChange(input = {}) {
  const method = input.method;
  const prev = input.previous || null;
  const cur = input.current || {};
  const checks = [];
  if (method === "listing_title_link") {
    const curKey = `${normalizeText(cur.title).toLowerCase()}|${String(cur.link || "").trim()}`;
    checks.push({ check: "listing_title_link", status: "compared" });
    checks.push({ check: "content", status: "unavailable", note: "Only the listing title and link were compared" });
    if (!prev || (!prev.title && !prev.link)) {
      return { status: "baseline", changeKind: null, reason: "First check: the newest item was recorded as the starting point.", contentCompared: false, checks, dedupeKey: null };
    }
    const titleChanged = normalizeText(prev.title).toLowerCase() !== normalizeText(cur.title).toLowerCase();
    const linkChanged = String(prev.link || "").trim() !== String(cur.link || "").trim();
    if (!titleChanged && !linkChanged) {
      return { status: "no_change", changeKind: null, reason: "The newest item has the same title and link.", contentCompared: false, checks, dedupeKey: null };
    }
    const changeKind = titleChanged && linkChanged ? "new_listing_item" : titleChanged ? "listing_title_changed" : "listing_link_changed";
    const reason =
      changeKind === "new_listing_item"
        ? "A new item is at the top of the listing (title and link both differ). The document content was not compared."
        : changeKind === "listing_title_changed"
          ? "The newest item's title changed but its link is the same. The document content was not compared."
          : "The newest item's link changed but its title is the same. The document content was not compared.";
    return { status: "changed", changeKind, reason, contentCompared: false, checks, dedupeKey: `listing:${sha256(curKey).slice(0, 32)}` };
  }

  const hashCheck = method === "page_content_hash" ? "page_content_hash" : "file_hash";
  const meta = metadataDiff(prev && prev.metadata, cur.metadata);
  checks.push({ check: hashCheck, status: cur.contentHash ? "compared" : "unavailable" });
  checks.push({ check: "metadata", status: meta.available ? "compared" : "unavailable", changed: meta.changed });
  if (!cur.contentHash) {
    return { status: "no_change", changeKind: null, reason: "No content fingerprint could be computed.", contentCompared: false, checks, dedupeKey: null };
  }
  if (!prev || !prev.contentHash) {
    return { status: "baseline", changeKind: null, reason: "First check: the fingerprint was recorded as the starting point.", contentCompared: true, checks, dedupeKey: null };
  }
  if (prev.contentHash === cur.contentHash) {
    return {
      status: "no_change",
      changeKind: meta.changed.length ? "metadata_changed_only" : null,
      reason: meta.changed.length
        ? `Server metadata changed (${meta.changed.join(", ")}) but the ${method === "file_hash" ? "file" : "page text"} is identical — not a change.`
        : `The ${method === "file_hash" ? "file" : "page text"} fingerprint is unchanged.`,
      contentCompared: true,
      checks,
      dedupeKey: null
    };
  }
  return {
    status: "changed",
    changeKind: method === "file_hash" ? "file_content_changed" : "page_content_changed",
    reason: `The ${method === "file_hash" ? "file" : "page text"} fingerprint changed${meta.changed.length ? ` (metadata also changed: ${meta.changed.join(", ")})` : ""}.`,
    contentCompared: true,
    checks,
    dedupeKey: `${hashCheck}:${cur.contentHash.slice(0, 32)}`
  };
}

module.exports = {
  SOURCE_TYPES,
  DETECTION_METHODS,
  METHODS_BY_TYPE,
  LIMITS,
  DEFAULT_RULE,
  validateMonitoringRule,
  resolveMonitoringRule,
  effectiveLimits,
  capabilities,
  evaluateSourceChange,
  pickMetadata,
  documentBaseline,
  parseDocumentBaseline,
  normalizeText,
  sha256
};
