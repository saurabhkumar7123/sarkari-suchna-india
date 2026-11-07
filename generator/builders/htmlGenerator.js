/**
 * Retired legacy entry. It wrote generated/jobs/{slug}.html for any slug without the page row,
 * a version snapshot or the ownership check, so a recruitment page's public HTML could change
 * outside Recruitment Details → Manual Publish. Nothing calls it; it now refuses.
 *
 * Standalone pages: Recruitment Manager → Standalone Pages → Regenerate HTML
 * (server/services/pageBulkRegenerate.service.js). Recruitment pages: Recruitment Details →
 * Add Stage → Combined Update Draft → Manual Publish.
 */
async function generateHTML() {
  const err = new Error(
    "htmlGenerator is retired: page HTML is written only by Manual Publish or Standalone Pages → Regenerate HTML. Nothing was written."
  );
  err.code = "html_generator_retired";
  throw err;
}

module.exports = generateHTML;
