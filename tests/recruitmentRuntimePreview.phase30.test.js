"use strict";

/**
 * Phase 30 regression: runtime preview is in-memory only.
 * No review-queue / DB persistence from worker or preview buffer.
 */

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");

function read(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

describe("Phase 30 regression — runtime preview has no persistence", () => {
  test("preview buffer module has no DB or review persistence imports", () => {
    const source = read("server/lib/recruitment/runtimePreviewBuffer.js");
    expect(source).not.toMatch(/recruitmentReview\.service/);
    expect(source).not.toMatch(/recruitmentReview\.repository/);
    expect(source).not.toMatch(/saveReviewItem/);
    expect(source).not.toMatch(/mysql|createPool|INSERT INTO/i);
    expect(source).toMatch(/MAX_PREVIEW_ENTRIES\s*=\s*100/);
  });

  test("site worker no longer feeds the preview buffer and does not persist review items", () => {
    const worker = read("server/services/workers/siteWorker.js");
    expect(worker).not.toMatch(/recordRuntimePreviewFromPipeline/);
    expect(worker).not.toMatch(/recruitmentReview\.service/);
    expect(worker).not.toMatch(/saveReviewItem/);
    expect(worker).not.toMatch(/recruitment_review_queue/);
  });

  test("pipeline runner remains free of preview and review persistence", () => {
    const source = read("server/lib/recruitment/runRecruitmentPipeline.js");
    expect(source).not.toMatch(/runtimePreviewBuffer/);
    expect(source).not.toMatch(/recruitmentReview\.service/);
    expect(source).not.toMatch(/saveReviewItem/);
  });

  test("retired admin runtime preview page and API are not routed", () => {
    const protectedRoutes = read("server/api/admin/protected.routes.js");
    const app = read("server/app.js");
    expect(protectedRoutes).not.toMatch(/recruitmentRuntimePreview\.routes/);
    expect(app).not.toMatch(/recruitment-runtime-preview/);
  });

  test("retired admin runtime preview UI and HTTP layer are removed", () => {
    for (const rel of [
      "private/admin-recruitment-runtime-preview.html",
      "public/assets/js/admin-recruitment-runtime-preview.js",
      "public/assets/css/admin/recruitment-runtime-preview.css",
      "server/api/admin/recruitmentRuntimePreview.routes.js",
      "server/controllers/admin/recruitmentRuntimePreview.controller.js"
    ]) {
      expect(fs.existsSync(path.join(ROOT, rel))).toBe(false);
    }
  });

  test("preview service still wraps the buffer (library-level, no HTTP surface)", () => {
    const service = read("server/services/recruitmentRuntimePreview.service.js");
    expect(service).toMatch(/runtimePreviewBuffer/);
  });
});
