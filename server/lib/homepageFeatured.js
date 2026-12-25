"use strict";

/**
 * Homepage section lists pin featured pages first (admin order), then fill
 * remaining slots with the existing latest-first rows. Featured count is
 * unlimited: if featured pages already exceed the section limit, every
 * featured page is still returned.
 *
 * @param {object[]} featuredRows
 * @param {object[]} latestRows
 * @param {number} limit
 * @returns {object[]}
 */
function mergeFeaturedSectionRows(featuredRows, latestRows, limit) {
  const featured = Array.isArray(featuredRows) ? featuredRows : [];
  const latest = Array.isArray(latestRows) ? latestRows : [];
  const cap = Math.max(0, Number(limit) || 0);
  if (featured.length >= cap) return featured.slice();
  return featured.concat(latest.slice(0, cap - featured.length));
}

function parsePinFeaturedFlag(value) {
  if (value === true || value === 1) return true;
  const raw = String(value == null ? "" : value)
    .trim()
    .toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

module.exports = {
  mergeFeaturedSectionRows,
  parsePinFeaturedFlag
};
