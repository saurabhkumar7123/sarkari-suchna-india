"use strict";

const fs = require("fs");
const path = require("path");

const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");

describe("Recruitment Delete & Archive workflow simplification", () => {
  const html = read("private/admin-recruitments.html");
  const ops = read("public/assets/js/admin-recruitment-operations.js");

  test("Recruitment Record keeps Close and adds Trash actions without the large guide", () => {
    expect(html).toContain('id="recruitmentOpenCloseBtn"');
    expect(html).toContain('id="recruitmentMoveToTrashBtn"');
    expect(html).toContain('id="recruitmentRestoreBtn"');
    expect(html).toContain(">Permanent Delete</button>");
    expect(html).toContain('data-recruitment-view="trash"');
    expect(ops).toContain("Move recruitment to Trash?");
    expect(ops).toContain("Permanently delete recruitment ID:");
    expect(ops).toContain("formatDependentCounts");
    expect(ops).not.toContain("buildRecruitmentGuide");
    expect(ops).not.toContain("askDeleteReason");
    expect(ops).not.toContain("Reason for permanently deleting recruitment");
  });

  test("Restore and Permanent Delete are offered only for Trash", () => {
    expect(ops).toContain("if (restoreBtn) restoreBtn.hidden = !inTrash");
    expect(ops).toContain("if (permanentDeleteBtn) permanentDeleteBtn.hidden = !inTrash");
    expect(ops).toContain('data-trash-restore');
    expect(ops).toContain('data-trash-delete');
    expect(ops).toContain("Permanent Delete is available only after this recruitment is in Trash.");
    expect(ops).toContain('params.set("in_trash", listView === "trash" ? "1" : "0")');
    expect(ops).toContain('data-list-trash');
    expect(ops).toContain("Take the canonical page offline from Recruitment Details before moving this recruitment to Trash.");
  });

  test("Permanent Delete still uses the existing check, confirm id and delete API", () => {
    expect(ops).toContain("/delete-check");
    expect(ops).toContain("confirmRecruitmentId: id");
    expect(ops).toContain("/permanent-delete");
    expect(ops).toContain("canDelete");
    const permanent = read("server/services/recruitmentPermanentDelete.service.js");
    expect(permanent).toContain("confirmRecruitmentId");
    expect(permanent).toContain("recruitment_delete_blocked");
    const trash = read("server/services/recruitmentTrash.service.js");
    expect(trash).toContain("recruitment_not_closed");
    expect(trash).toContain("live_page");
  });
});
