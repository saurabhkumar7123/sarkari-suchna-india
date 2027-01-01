"use strict";

const { ALLOWED_JOB_QUALIFICATIONS, ALLOWED_JOB_STATES, normalizeStateSlug } = require("./structuredFields");
const {
  getQualificationCategory,
  getStateCategory,
  resolveQualificationFromPathSlug,
  resolveStateFromPathSlug
} = require("./jobCategories");

function toTaxonomyPathSlug(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-");
}

function normalizePathSegment(segment) {
  return decodeURIComponent(String(segment || ""))
    .trim()
    .toLowerCase()
    .replace(/-/g, " ")
    .replace(/\s+/g, " ");
}

function resolveQualificationFromPath(pathSlug) {
  const fromRegistry = resolveQualificationFromPathSlug(pathSlug);
  if (fromRegistry && ALLOWED_JOB_QUALIFICATIONS.has(fromRegistry)) return fromRegistry;
  const normalized = normalizePathSegment(pathSlug);
  if (!normalized || !ALLOWED_JOB_QUALIFICATIONS.has(normalized)) return null;
  return normalized;
}

function resolveStateFromPath(pathSlug) {
  const fromRegistry = resolveStateFromPathSlug(pathSlug);
  if (fromRegistry && ALLOWED_JOB_STATES.has(fromRegistry)) return fromRegistry;
  const normalized = normalizePathSegment(pathSlug);
  const slug = normalizeStateSlug(normalized);
  if (!slug || !ALLOWED_JOB_STATES.has(slug)) return null;
  return slug;
}

function buildDepartmentPath(slug) {
  const value = String(slug || "").trim().toLowerCase();
  return value ? `/department/${encodeURIComponent(value)}` : "/department";
}

/** @deprecated Legacy alias — canonical URLs use buildDepartmentPath */
function buildBoardPath(slug) {
  return buildDepartmentPath(slug);
}

function buildQualificationPath(slug) {
  const entry = getQualificationCategory(slug);
  const value = entry ? entry.pathSlug : toTaxonomyPathSlug(slug);
  return value ? `/qualification/${encodeURIComponent(value)}` : "/qualification";
}

function buildStatePath(slug) {
  const canonical = normalizeStateSlug(slug) || slug;
  const entry = getStateCategory(canonical);
  const value = entry ? entry.pathSlug : toTaxonomyPathSlug(canonical);
  return value ? `/state/${encodeURIComponent(value)}` : "/state";
}

module.exports = {
  toTaxonomyPathSlug,
  normalizePathSegment,
  resolveQualificationFromPath,
  resolveStateFromPath,
  buildDepartmentPath,
  buildBoardPath,
  buildQualificationPath,
  buildStatePath
};
