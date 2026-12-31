"use strict";

/**
 * Map Search Console URL Inspection fields to monitoring categories.
 * Unknown stays unknown. Sitemap inclusion is never treated as indexed.
 */

const CATEGORIES = Object.freeze({
  indexed: "indexed",
  discovered_not_indexed: "discovered_not_indexed",
  crawled_not_indexed: "crawled_not_indexed",
  excluded_noindex: "excluded_noindex",
  duplicate_canonical: "duplicate_canonical",
  redirect: "redirect",
  not_found: "not_found",
  unknown_not_inspected: "unknown_not_inspected",
  unavailable: "unavailable"
});

function mapInspectionCategory(inspectionResult) {
  const index = inspectionResult && inspectionResult.indexStatusResult ? inspectionResult.indexStatusResult : null;
  if (!index) return { category: CATEGORIES.unknown_not_inspected, googleIndexed: null, reason: "No inspection result" };

  const coverage = String(index.coverageState || "").trim();
  const verdict = String(index.verdict || "").trim();
  const robots = String(index.robotsTxtState || "").trim();
  const indexingState = String(index.indexingState || "").trim();
  const pageFetch = String(index.pageFetchState || "").trim();
  const googleCanonical = String(index.googleCanonical || "").trim();
  const userCanonical = String(index.userCanonical || "").trim();
  const combined = `${coverage} ${verdict} ${indexingState} ${pageFetch} ${robots}`.toLowerCase();

  if (/noindex|blocked by meta|excluded by.*noindex/i.test(combined) || /NOINDEX/i.test(indexingState)) {
    return { category: CATEGORIES.excluded_noindex, googleIndexed: false, reason: coverage || indexingState };
  }
  if (/not found|404|soft 404/i.test(combined) || /NOT_FOUND/i.test(pageFetch)) {
    return { category: CATEGORIES.not_found, googleIndexed: false, reason: coverage || pageFetch };
  }
  if (/redirect/i.test(combined) || /REDIRECT/i.test(pageFetch)) {
    return { category: CATEGORIES.redirect, googleIndexed: false, reason: coverage || pageFetch };
  }
  if (
    /duplicate|alternate page|google chose different canonical/i.test(combined) ||
    (googleCanonical && userCanonical && googleCanonical !== userCanonical)
  ) {
    return { category: CATEGORIES.duplicate_canonical, googleIndexed: false, reason: coverage || "Canonical mismatch" };
  }
  if (/discovered.*not indexed/i.test(coverage)) {
    return { category: CATEGORIES.discovered_not_indexed, googleIndexed: false, reason: coverage };
  }
  if (/crawled.*not indexed/i.test(coverage)) {
    return { category: CATEGORIES.crawled_not_indexed, googleIndexed: false, reason: coverage };
  }
  if (/submitted and indexed|^indexed$/i.test(coverage) && /PASS/i.test(verdict)) {
    return { category: CATEGORIES.indexed, googleIndexed: true, reason: coverage };
  }
  if (coverage) {
    return { category: CATEGORIES.unavailable, googleIndexed: /PASS/i.test(verdict) ? true : null, reason: coverage };
  }
  return { category: CATEGORIES.unknown_not_inspected, googleIndexed: null, reason: "Inspection returned no coverage state" };
}

module.exports = {
  CATEGORIES,
  mapInspectionCategory
};
