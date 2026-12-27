"use strict";

const stage = require("../server/lib/recruitment/stageCompatibility");

describe("stage catalog and normal progression", () => {
  test("UI order starts with Short Notification then Notification, Admit Card, Result", () => {
    expect(stage.STAGE_UI_ORDER.slice(0, 4)).toEqual(["short_notification", "notification", "correction", "exam_date"]);
    expect(stage.STAGE_UI_ORDER).toContain("admit_card");
    expect(stage.describeStage("admit_card")).toMatchObject({
      label: "Admit Card",
      homepageSection: "admit card",
      homepageSectionLabel: "Admit Card"
    });
    expect(stage.describeStage("result").homepageSection).toBe("result");
    expect(stage.describeStage("dv")).toMatchObject({ homepageSection: "result", homepageSectionLabel: "Result" });
    expect(stage.describeStage("medical")).toMatchObject({ homepageSection: "result", homepageSectionLabel: "Result" });
    expect(stage.describeStage("joining")).toMatchObject({ homepageSection: "result", homepageSectionLabel: "Result" });
    expect(stage.EVENT_SEQUENCE.dv).toBe(80);
    expect(stage.EVENT_SEQUENCE.medical).toBe(85);
    expect(stage.EVENT_SEQUENCE.joining).toBe(90);
  });

  test("normal start cannot move back; current stage and corrigendum stay allowed", () => {
    expect(stage.normalStageStartAllowed("result", "admit_card")).toBe(true);
    expect(stage.normalStageStartAllowed("admit_card", "admit_card")).toBe(true);
    expect(stage.normalStageStartAllowed("correction", "result")).toBe(true);
    expect(stage.normalStageStartAllowed("admit_card", "result")).toBe(false);
    expect(stage.normalStageStartAllowed("notification", null)).toBe(true);
  });
});

describe("Correct Stage service", () => {
  const RID = 9;
  const AUDIT = { actor: "editor", workflow: "test" };

  function load({ events, page, open = null } = {}) {
    jest.resetModules();
    const conn = {
      query: jest.fn(async (sql, params = []) => {
        if (/SELECT \* FROM pages WHERE id/.test(sql)) return [[page]];
        if (/FROM recruitment_events WHERE recruitment_id/.test(sql)) return [events];
        if (/INSERT INTO recruitment_events/.test(sql)) return [{ insertId: 501, affectedRows: 1 }];
        if (/UPDATE recruitment_events SET status = 'active'/.test(sql)) return [{ affectedRows: 1 }];
        if (/UPDATE recruitment_events SET status = 'superseded'/.test(sql)) return [{ affectedRows: 1 }];
        if (/UPDATE pages SET status/.test(sql)) return [{ affectedRows: 1 }];
        if (/UPDATE recruitments SET lifecycle_state/.test(sql)) return [{ affectedRows: 1 }];
        return [[]];
      })
    };
    jest.doMock("../server/repositories/recruitment.repository", () => ({
      getRecruitmentById: jest.fn(async () => ({ id: RID, title: "SSC CGL 2026" })),
      findRecruitmentByIdForUpdate: jest.fn(async () => ({ id: RID }))
    }));
    jest.doMock("../server/repositories/recruitmentEvent.repository", () => ({
      listRecruitmentEventsByRecruitmentId: jest.fn(async () => ({ data: events }))
    }));
    jest.doMock("../server/repositories/recruitmentUpdateWorkspace.repository", () => ({
      tableExists: jest.fn(async () => true),
      findOpenByRecruitmentId: jest.fn(async () => open)
    }));
    jest.doMock("../server/repositories/page.repository", () => ({
      findAdminPageBySlug: jest.fn(async () => page)
    }));
    jest.doMock("../server/repositories/pageVersion.repository", () => ({
      tableExists: jest.fn(async () => true),
      insertSnapshot: jest.fn(async () => ({ id: 77, versionNo: 2 }))
    }));
    jest.doMock("../server/repositories/recruitmentPageLink.repository", () => ({
      setPageLinkageGuarded: jest.fn(async () => 1)
    }));
    jest.doMock("../server/services/recruitmentPageLink.service", () => ({
      resolveCanonicalPublicPage: jest.fn(async () => ({ status: "unique", page }))
    }));
    jest.doMock("../server/services/associationAudit.service", () => ({
      normalizeReason: (reason, { required } = {}) => {
        const text = String(reason || "").trim();
        if (required && text.length < 10) {
          const err = new Error("reason required");
          err.statusCode = 409;
          throw err;
        }
        return text;
      },
      runAuditedAssociationChange: jest.fn(async (_meta, work) => work(conn)),
      recordAssociationChange: jest.fn(async () => ({}))
    }));
    jest.doMock("../server/services/cache.services", () => ({ invalidatePageCaches: jest.fn(async () => {}) }));
    jest.doMock("../generator/pipeline/generatePage", () => ({
      buildJobHtml: jest.fn(async () => "<html>corrected</html>"),
      writeJobHtmlFileAtomic: jest.fn(async () => {})
    }));
    jest.doMock("../server/lib/relatedJobsEmbed", () => ({ embedRelatedJobsInJobHtml: (html) => html }));
    jest.doMock("../server/services/relatedPages.service", () => ({ getRelatedPagesForSlug: jest.fn(async () => []) }));
    jest.doMock("../server/config/db", () => ({ query: jest.fn(async () => [[]]) }));
    const service = require("../server/services/recruitmentStageCorrection.service");
    return { service, conn };
  }

  afterEach(() => {
    jest.resetModules();
  });

  const page = {
    id: 600,
    slug: "ssc-cgl-2026",
    title: "SSC CGL 2026",
    status: "result",
    raw_text: "[Section: Short Information]\nResult published.",
    content: "<html>old</html>",
    recruitment_id: RID,
    recruitment_event_id: 90,
    deleted: 0
  };
  const events = [{ id: 90, recruitment_id: RID, event_type: "result", status: "active", sequence_order: 60 }];

  test("preview names the current published stage and content", async () => {
    const { service } = load({ events, page });
    await expect(service.previewStageCorrection(RID)).resolves.toMatchObject({
      canCorrect: true,
      currentStage: { eventType: "result", label: "Result" },
      page: { title: "SSC CGL 2026" }
    });
  });

  test("correction requires confirmation and a reason, then keeps history", async () => {
    const { service, conn } = load({ events, page });
    await expect(service.correctPublishedStage({ recruitmentId: RID, eventType: "admit_card", reason: "short", confirm: true, audit: AUDIT })).rejects.toBeTruthy();
    await expect(service.correctPublishedStage({ recruitmentId: RID, eventType: "admit_card", reason: "Published under Result by mistake", confirm: false, audit: AUDIT })).rejects.toMatchObject({
      code: "correction_confirm_required"
    });

    const out = await service.correctPublishedStage({
      recruitmentId: RID,
      eventType: "admit_card",
      reason: "Published under Result by mistake",
      confirm: true,
      audit: AUDIT
    });
    expect(out).toMatchObject({
      oldStage: { eventType: "result" },
      newStage: { eventType: "admit_card", eventId: 501 },
      homepageSection: "admit card"
    });
    expect(conn.query.mock.calls.some(([sql]) => /INSERT INTO recruitment_events/.test(sql))).toBe(true);
    expect(conn.query.mock.calls.some(([sql]) => /status = 'superseded'/.test(sql))).toBe(true);
    expect(conn.query.mock.calls.some(([sql]) => /DELETE FROM recruitment_events/.test(sql))).toBe(false);
  });
});
