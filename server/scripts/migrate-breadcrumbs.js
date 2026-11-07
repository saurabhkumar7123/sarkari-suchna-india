"use strict";

/**
 * Read-only report: which generated/jobs/*.html files still carry a breadcrumb that
 * normalizeBreadcrumbInHtml would change.
 *
 * Retired as a writer. It used to rewrite every file in generated/jobs directly — recruitment pages
 * included — without touching pages.content, so file and row diverged (HTML Recovery then reports
 * drift) and recruitment pages changed outside Recruitment Details → Manual Publish. The breadcrumb
 * is normalized when a page is served (server/app.js), so no file needs rewriting. To rebuild a
 * standalone page use Recruitment Manager → Standalone Pages → Regenerate HTML; recruitment pages
 * change only through Recruitment Details → Add Stage → Manual Publish.
 *
 * Usage (from project root): node server/scripts/migrate-breadcrumbs.js
 */

const fs = require("fs");
const path = require("path");
const { normalizeBreadcrumbInHtml } = require("../lib/breadcrumb");

function report({ argv = process.argv.slice(2), jobsDir = path.join(process.cwd(), "generated", "jobs") } = {}) {
  if (argv.length) {
    console.error("migrate-breadcrumbs is read-only and takes no arguments; nothing was written.");
    return { refused: true, wouldChange: [] };
  }
  if (!fs.existsSync(jobsDir)) {
    console.error("jobs dir not found:", jobsDir);
    return { refused: false, wouldChange: [] };
  }
  const files = fs.readdirSync(jobsDir).filter((name) => name.endsWith(".html"));
  const wouldChange = files.filter((file) => {
    const before = fs.readFileSync(path.join(jobsDir, file), "utf8");
    return normalizeBreadcrumbInHtml(before) !== before;
  });
  for (const file of wouldChange) console.log("would differ (normalized when served):", file);
  console.log(`done — ${wouldChange.length}/${files.length} job page file(s) differ; nothing was written`);
  return { refused: false, wouldChange };
}

if (require.main === module) {
  const out = report();
  if (out.refused) process.exitCode = 2;
}

module.exports = { report };
