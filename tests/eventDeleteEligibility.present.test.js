"use strict";

const { presentEventDeleteEligibility } = require("../server/services/recruitmentEvent.service");

const emptyHistory = {
  pages: 0,
  publishedDrafts: 0,
  updates: 0,
  pageVersions: 0,
  any: false,
  stagePublished: false,
  kept: false
};

function event(status) {
  return { id: 107, event_type: "notification", status };
}

describe("stage event delete eligibility uses eventDeletePlan", () => {
  test("a pending unused event can be deleted", () => {
    expect(presentEventDeleteEligibility(event("pending"), emptyHistory)).toMatchObject({
      canDelete: true,
      deleteBlockedCode: null,
      deleteBlockers: []
    });
  });

  test("published, current, superseded and discarded stages are not deletable", () => {
    expect(presentEventDeleteEligibility(event("active"), { ...emptyHistory, stagePublished: true, kept: true })).toMatchObject({
      canDelete: false,
      deleteBlockedCode: "event_published_stage"
    });
    expect(presentEventDeleteEligibility(event("superseded"), { ...emptyHistory, stagePublished: true, kept: true })).toMatchObject({
      canDelete: false,
      deleteBlockedCode: "event_published_stage"
    });
    expect(presentEventDeleteEligibility(event("cancelled"), emptyHistory)).toMatchObject({
      canDelete: false,
      deleteBlockedCode: "event_not_pending"
    });
  });

  test("a pending event named by a page, draft, workspace or version stays protected", () => {
    expect(presentEventDeleteEligibility(event("pending"), { ...emptyHistory, pages: 1, any: true, kept: true }).deleteBlockedCode).toBe("event_pages");
    expect(presentEventDeleteEligibility(event("pending"), { ...emptyHistory, publishedDrafts: 1, any: true, kept: true }).deleteBlockedCode).toBe("event_published_drafts");
    expect(presentEventDeleteEligibility(event("pending"), { ...emptyHistory, updates: 1, any: true, kept: true }).deleteBlockedCode).toBe("event_workspace");
    expect(presentEventDeleteEligibility(event("pending"), { ...emptyHistory, pageVersions: 2, any: true, kept: true }).deleteBlockedCode).toBe("event_page_versions");
  });
});
