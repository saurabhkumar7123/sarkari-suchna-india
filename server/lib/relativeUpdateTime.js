"use strict";

/**
 * Homepage section-link freshness.
 * Public timestamp is pages.content_updated_at, falling back to created_at.
 */

function toValidDate(value) {
  if (value == null || value === "") return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  const raw = String(value).trim();
  if (!raw) return null;
  const normalized = raw.includes("T") ? raw : raw.replace(" ", "T");
  const date = new Date(normalized);
  if (!Number.isNaN(date.getTime())) return date;
  const fallback = new Date(raw);
  return Number.isNaN(fallback.getTime()) ? null : fallback;
}

/**
 * @param {Record<string, unknown> | null | undefined} row
 * @returns {Date | null}
 */
function pagePublicUpdatedAt(row) {
  if (!row || typeof row !== "object") return null;
  const contentUpdated = toValidDate(row.contentUpdatedAt || row.content_updated_at);
  if (contentUpdated) return contentUpdated;
  return toValidDate(row.createdAt || row.created_at || row.date);
}

/**
 * @param {Record<string, unknown> | null | undefined} row
 * @returns {string | null}
 */
function pagePublicUpdatedAtIso(row) {
  const date = pagePublicUpdatedAt(row);
  return date ? date.toISOString() : null;
}

function unitLabel(count, singular, plural) {
  return count === 1 ? `1 ${singular} ago` : `${count} ${plural} ago`;
}

/**
 * @param {unknown} value
 * @param {number} [nowMs]
 * @returns {string}
 */
function formatRelativeUpdatedLabel(value, nowMs = Date.now()) {
  const date = toValidDate(value);
  if (!date) return "";
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const diffMs = Math.max(0, now - date.getTime());
  const seconds = Math.floor(diffMs / 1000);
  if (seconds < 60) return "Updated just now";

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `Updated ${unitLabel(minutes, "min", "mins")}`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `Updated ${unitLabel(hours, "hr", "hrs")}`;

  const days = Math.floor(hours / 24);
  if (days < 7) return `Updated ${unitLabel(days, "day", "days")}`;

  if (days < 30) {
    const weeks = Math.max(1, Math.floor(days / 7));
    return `Updated ${unitLabel(weeks, "week", "weeks")}`;
  }

  if (days < 365) {
    const months = Math.max(1, Math.floor(days / 30));
    return `Updated ${unitLabel(months, "month", "months")}`;
  }

  const years = Math.max(1, Math.floor(days / 365));
  return `Updated ${unitLabel(years, "year", "years")}`;
}

/**
 * @param {Record<string, unknown> | null | undefined} item
 * @param {(value: unknown) => string} escapeHtml
 * @param {number} [nowMs]
 * @returns {string}
 */
function renderHomeSectionUpdatedHtml(item, escapeHtml, nowMs = Date.now()) {
  const date = pagePublicUpdatedAt(item);
  if (!date) return "";
  const iso = date.toISOString();
  const label = formatRelativeUpdatedLabel(date, nowMs);
  if (!label) return "";
  const escape = typeof escapeHtml === "function" ? escapeHtml : (value) => String(value ?? "");
  return `<time class="home-section-link__updated" datetime="${escape(iso)}" data-home-section-updated>${escape(label)}</time>`;
}

module.exports = {
  toValidDate,
  pagePublicUpdatedAt,
  pagePublicUpdatedAtIso,
  formatRelativeUpdatedLabel,
  renderHomeSectionUpdatedHtml
};
