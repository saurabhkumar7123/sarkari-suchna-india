"use strict";

/**
 * Negative tests: Draft Review never becomes a way around Manual Publish.
 * A recorded (or forged) "Review complete", creation origin or AI-conversion record does not lift
 * any server gate, and the review sign-off is not a new requirement for existing publish flows.
 * generatePage runs with every side effect mocked (manualPublishHarness); nothing is committed.
 */

const { loadManualPublish, unloadManualPublish, plainDraft, BODY_TEXT } = require("./helpers/manualPublishHarness");

const REVIEWED = {
  draftReview: { status: "complete", by: "attacker", at: "2026-11-06T05:00:00.000Z", contentSha: "f".repeat(64), readinessOverall: "ready_by_checked_gates" },
  creationOrigin: { method: "manual", channel: "generator", evidence: "no_ai_conversion" },
  aiConversions: []
};

const rules = [{ key: "application_last_date", label: "Last date", requirement: "required", requiredGroup: null, enabled: true }];
const unverifiedField = {
  key: "application_last_date",
  label: "Last date",
  type: "date",
  requirement: "required",
  requiredGroup: null,
  enabled: true,
  state: "extracted",
  value: "30.11.2026",
  page: 1,
  evidence: "Last Date to Apply : 30.11.2026",
  typeErrors: [],
  correction: null
};

function templateDraftWithOpenCheck(payloadExtra = {}) {
  return plainDraft({
    payload: {
      title: "SSC CHSL 2026",
      data: BODY_TEXT,
      origin: "template_builder",
      templateExtraction: {
        runId: 9,
        rules,
        fields: [unverifiedField],
        classification: { family: "NEW_RECRUITMENT" },
        matching: { status: "confirmed_new_by_human", blocksPublication: false },
        extraction: { reliable: true }
      },
      ...payloadExtra
    }
  });
}

describe("Manual Publish ignores Draft Review records", () => {
  let h;
  beforeEach(() => {
    h = loadManualPublish();
  });
  afterAll(() => unloadManualPublish());

  test("a 'Review complete' record does not lift an open Template Builder check", async () => {
    h.drafts.getDraftById.mockResolvedValue(templateDraftWithOpenCheck(REVIEWED));
    const res = await h.publish({ generatorDraftId: 77 });
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("template_validation_blocks_publish");
    h.expectNoSideEffects();
  });

  test("review / origin fields sent in the publish request are not trusted either", async () => {
    h.drafts.getDraftById.mockResolvedValue(templateDraftWithOpenCheck());
    const res = await h.publish({ generatorDraftId: 77, draftReview: REVIEWED.draftReview, reviewComplete: true, creationOrigin: { method: "manual" } });
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("template_validation_blocks_publish");
    h.expectNoSideEffects();
  });

  test("a reviewed draft bound to a recruitment without a stage event is still refused", async () => {
    h.drafts.getDraftById.mockResolvedValue(plainDraft({ recruitment_id: 50, recruitment_event_id: null, payload: { title: "Manual", data: BODY_TEXT, ...REVIEWED } }));
    const res = await h.publish({ generatorDraftId: 77, pageUrl: "ssc-chsl-2026" });
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("recruitment_event_required");
    h.expectNoSideEffects();
  });

  test("a reviewed draft that is already published history cannot be published again", async () => {
    h.drafts.getDraftById.mockResolvedValue(plainDraft({ status: "published", payload: { title: "Manual", data: BODY_TEXT, ...REVIEWED } }));
    const res = await h.publish({ generatorDraftId: 77 });
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe("draft_already_published");
    h.expectNoSideEffects();
  });

  test("the sign-off is not a new requirement: an unreviewed plain draft still reaches the page write", async () => {
    h.drafts.getDraftById.mockResolvedValue(plainDraft());
    h.stopBeforeCommit();
    await h.publish({ generatorDraftId: 77 });
    expect(h.pipeline.stageJobHtmlFile).toHaveBeenCalled();
    expect(h.conn.commit).not.toHaveBeenCalled();
  });
});

describe("publish readiness does not read the review record", () => {
  test("an open Template Builder check is Blocked with or without 'Review complete'", async () => {
    const { evaluatePublishReadiness } = require("../server/services/publishReadiness.service");
    const deps = (row) => ({
      getDraftById: async () => row,
      listReviewItemsForDraft: async () => [],
      buildPublishPreview: async () => ({ applies: false }),
      evaluateRejectedContentForPublish: async () => ({ ok: true })
    });
    const plain = await evaluatePublishReadiness(77, deps(templateDraftWithOpenCheck()));
    const reviewed = await evaluatePublishReadiness(77, deps(templateDraftWithOpenCheck(REVIEWED)));
    expect(plain.overall).toBe("blocked");
    expect(reviewed.overall).toBe("blocked");
    expect(reviewed.checks.find((c) => c.id === "draft").state).toBe("blocked");
    expect(reviewed.publishAuthorization).toBe(false);
  });
});
