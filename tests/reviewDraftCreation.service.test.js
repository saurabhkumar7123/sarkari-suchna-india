"use strict";

const { detectedDraftFiles, assertApiSelection } = require("../server/lib/recruitment/draftCreationMethods");
const { createReviewDraftCreationService } = require("../server/services/reviewDraftCreation.service");
const { errorFromHttpStatus } = require("../server/services/gemini/geminiTransport");
const geminiApi = require("../server/services/gemini/geminiApi.service");

const PASTE = [
  "Title: SSC CGL 2026",
  "Organization: Staff Selection Commission",
  "Advertisement No: HQ-PPII03/11/2026",
  "Eligibility: A bachelor degree from a recognised university."
].join("\n");

function review(overrides = {}) {
  return {
    id: 5,
    status: "pending",
    recruitment_id: 12,
    recruitment_event_id: null,
    update_id: 44,
    title: "SSC notice",
    source_url: "https://ssc.gov.in/notice.pdf",
    raw_notice: {
      attachments: [
        { url: "https://ssc.gov.in/photo.png", kind: "image", label: "Photo" }
      ]
    },
    processor_output: {},
    ...overrides
  };
}

function harness(row = review(), drafts = {}, extras = {}) {
  const calls = { save: [], extract: [], linked: [], deleted: [] };
  let current = row;
  const svc = createReviewDraftCreationService({
    reviewService: { getReviewItemById: async () => current },
    generatorDraftService: {
      getDraftById: drafts.getDraftById || (async () => {
        const err = new Error("Draft not found");
        err.statusCode = 404;
        throw err;
      }),
      findUnpublishedDraftByUpdateId: drafts.findUnpublishedDraftByUpdateId || (async () => null),
      saveDraft: async (input) => {
        calls.save.push(input);
        return { id: 80, recruitment_id: input.recruitmentId, payload: input.payload };
      },
      lockDraftForUpdate: async () => null,
      deleteDraftById: drafts.deleteDraftById || (async (id) => { calls.deleted.push(id); })
    },
    geminiApi: extras.geminiApi || {
      extractDocument: async (dir, input) => {
        calls.extract.push(input);
        return { text: PASTE };
      }
    },
    associationAudit: {
      runAuditedAssociationChange: async (_meta, work) => work({}),
      recordAssociationChange: async (_conn, entry) => { calls.linked.push(entry); }
    },
    reviewRepository: extras.reviewRepository || {
      findByIdForUpdate: async () => current,
      updateProcessorOutput: extras.updateProcessorOutput || (async (_id, processor) => {
        current = { ...current, processor_output: processor };
        return current;
      })
    }
  });
  return { svc, calls, getReview: () => current };
}

const audit = { actor: "admin", workflow: "review_center.draft_create" };

describe("detected files are listed and never fetched", () => {
  test("a source PDF and one image stay separate choices", () => {
    const files = detectedDraftFiles(review());
    expect(files.map((file) => file.kind)).toEqual(["pdf", "image"]);
    expect(files[0].id).toBe("file-1");
    expect(files[1].id).toBe("file-2");
  });

  test("Gemini API refuses a send that is not one confirmed file", () => {
    const detected = detectedDraftFiles(review());
    expect(() => assertApiSelection({ confirmApi: false, file: { buffer: Buffer.from("a") }, detected })).toThrow(/Nothing was sent/);
    expect(() => assertApiSelection({ confirmApi: true, file: [{ buffer: Buffer.from("a") }], detected })).toThrow(/Only one/);
    expect(() => assertApiSelection({ confirmApi: true, file: { buffer: Buffer.from("a") }, detected, selectedFileId: "file-9" })).toThrow(/Select one/);
    expect(() => assertApiSelection({
      confirmApi: true,
      file: { buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]), mimetype: "image/png", originalname: "photo.png" },
      detected,
      selectedFileId: "file-1"
    })).toThrow(/not the selected/);
    expect(assertApiSelection({
      confirmApi: true,
      file: { buffer: Buffer.from("%PDF"), mimetype: "application/pdf", originalname: "notice.pdf" },
      detected,
      selectedFileId: "file-1"
    })).toMatchObject({ selectedFileId: "file-1", kind: "pdf", fileName: "notice.pdf" });
  });
});

describe("review draft creation", () => {
  test("direct generator stores the review, update and recruitment ids from the review row", async () => {
    const { svc, calls } = harness();
    const out = await svc.createReviewDraft({
      reviewId: 5,
      method: "direct",
      title: "SSC CGL",
      content: "Eligibility and dates copied from the official notice.",
      seenRecruitmentId: 12,
      seenUpdateId: 44,
      seenReviewId: 5,
      audit
    });
    expect(out.created).toBe(true);
    expect(out).toMatchObject({ draftId: 80, reviewId: 5, updateId: 44, recruitmentId: 12 });
    expect(out.generatorHref).toContain("draftId=80");
    expect(out.generatorHref).toContain("preview=combined");
    expect(out.generatorHref).not.toContain("#drafts");
    expect(calls.save).toHaveLength(1);
    expect(calls.save[0].recruitmentId).toBe(12);
    expect(calls.save[0].payload.updateId).toBe(44);
    expect(calls.save[0].serverOwnedMeta.reviewLinkage).toMatchObject({ reviewId: 5, updateId: 44, recruitmentId: 12, method: "direct" });
    expect(calls.save[0].serverOwnedMeta.creationOrigin).toMatchObject({ method: "manual", channel: "generator" });
    expect(calls.linked[0].next).toEqual({ draftId: 80 });
  });

  test("a mismatched recruitment id does not create a draft", async () => {
    const { svc, calls } = harness();
    await expect(svc.createReviewDraft({
      reviewId: 5,
      method: "direct",
      content: "Eligibility and dates copied from the official notice.",
      seenRecruitmentId: 99,
      audit
    })).rejects.toMatchObject({ code: "review_recruitment_mismatch" });
    expect(calls.save).toHaveLength(0);
  });

  test("gemini app paste creates one generator draft and does not call the API", async () => {
    const { svc, calls } = harness();
    const out = await svc.createReviewDraft({ reviewId: 5, method: "gemini_app", content: PASTE, audit });
    expect(out.created).toBe(true);
    expect(calls.extract).toHaveLength(0);
    expect(calls.save[0].serverOwnedMeta.creationOrigin.channel).toBe("gemini_app");
    expect(calls.save[0].payload.title).toBe("SSC CGL 2026");
    expect(calls.save[0].payload.data).toContain("Staff Selection Commission");
  });

  test("gemini API sends only the selected file after confirmation and a YES decision", async () => {
    const { svc, calls } = harness(review({ processor_output: { geminiApiDecision: "yes" } }));
    await expect(svc.createReviewDraft({
      reviewId: 5,
      method: "gemini_api",
      confirmApi: false,
      file: { buffer: Buffer.from("pdf"), mimetype: "application/pdf", originalname: "notice.pdf" },
      audit
    })).rejects.toMatchObject({ code: "gemini_api_not_confirmed" });
    expect(calls.extract).toHaveLength(0);

    await expect(svc.createReviewDraft({
      reviewId: 5,
      method: "gemini_api",
      confirmApi: true,
      files: ["https://ssc.gov.in/notice.pdf", "https://ssc.gov.in/photo.png"],
      audit
    })).rejects.toMatchObject({ code: "gemini_bulk_refused" });
    expect(calls.extract).toHaveLength(0);

    await expect(svc.createReviewDraft({
      reviewId: 5,
      method: "gemini_api",
      confirmApi: true,
      selectedFileId: "file-2",
      file: { buffer: Buffer.from("%PDF"), mimetype: "application/pdf", originalname: "notice.pdf" },
      audit
    })).rejects.toMatchObject({ code: "gemini_file_mismatch" });
    expect(calls.extract).toHaveLength(0);

    const out = await svc.createReviewDraft({
      reviewId: 5,
      method: "gemini_api",
      confirmApi: true,
      selectedFileId: "file-1",
      file: { buffer: Buffer.from("%PDF"), mimetype: "application/pdf", originalname: "notice.pdf" },
      audit
    });
    expect(out.created).toBe(true);
    expect(calls.extract).toHaveLength(1);
    expect(calls.extract[0].fileName).toBe("notice.pdf");
    expect(calls.save[0].serverOwnedMeta.creationOrigin.channel).toBe("gemini_api");
    expect(calls.save[0].serverOwnedMeta.reviewLinkage.selectedFileId).toBe("file-1");
  });

  test("gemini API is not called when the draft decision is missing or NO", async () => {
    const file = { buffer: Buffer.from("%PDF"), mimetype: "application/pdf", originalname: "notice.pdf" };
    const missing = harness();
    await expect(missing.svc.createReviewDraft({
      reviewId: 5,
      method: "gemini_api",
      confirmApi: true,
      selectedFileId: "file-1",
      file,
      audit
    })).rejects.toMatchObject({ code: "gemini_api_decision_required" });
    expect(missing.calls.extract).toHaveLength(0);

    const declined = harness(review({ processor_output: { geminiApiDecision: "no" } }));
    await expect(declined.svc.createReviewDraft({
      reviewId: 5,
      method: "gemini_api",
      confirmApi: true,
      selectedFileId: "file-1",
      file,
      audit
    })).rejects.toMatchObject({ code: "gemini_api_declined" });
    expect(declined.calls.extract).toHaveLength(0);
    expect(declined.calls.save).toHaveLength(0);

    const direct = harness(review({ processor_output: { geminiApiDecision: "no" } }));
    const typed = await direct.svc.createReviewDraft({
      reviewId: 5,
      method: "direct",
      title: "SSC CGL",
      content: "Eligibility and dates copied from the official notice.",
      audit
    });
    expect(typed.created).toBe(true);
    expect(direct.calls.extract).toHaveLength(0);

    const app = harness(review({ processor_output: { geminiApiDecision: "no" } }));
    const pasted = await app.svc.createReviewDraft({
      reviewId: 5,
      method: "gemini_app",
      content: PASTE,
      audit
    });
    expect(pasted.created).toBe(true);
    expect(app.calls.extract).toHaveLength(0);
  });

  test("saved YES does not call Gemini when the global API switch is off", async () => {
    const file = { buffer: Buffer.from("%PDF"), mimetype: "application/pdf", originalname: "notice.pdf" };
    const { svc, calls } = harness(review({ processor_output: { geminiApiDecision: "yes" } }), {}, {
      geminiApi: {
        publicConfig: () => ({ apiEnabled: false, keyConfigured: true }),
        extractDocument: async () => {
          calls.extract.push("api");
          return { text: PASTE };
        }
      }
    });
    await expect(svc.createReviewDraft({
      reviewId: 5,
      method: "gemini_api",
      confirmApi: true,
      selectedFileId: "file-1",
      file,
      authorize: true,
      audit
    })).rejects.toMatchObject({ code: "gemini_api_disabled" });
    expect(calls.extract).toHaveLength(0);
  });

  test("an existing linked draft is reused and a second draft is not saved", async () => {
    const existing = {
      id: 70,
      status: "draft",
      recruitment_id: 12,
      payload: { updateId: 44, reviewLinkage: { reviewId: 5 } }
    };
    const { svc, calls } = harness(review({ processor_output: { draftId: 70 } }), {
      getDraftById: async () => existing
    });
    const out = await svc.createReviewDraft({
      reviewId: 5,
      method: "direct",
      content: "This text must not become a second draft.",
      audit
    });
    expect(out).toMatchObject({ draftId: 70, created: false, recruitmentId: 12, updateId: 44 });
    expect(calls.save).toHaveLength(0);
  });

  test("a missing draft is replaced by one new draft for the same review", async () => {
    const { svc, calls, getReview } = harness(review({ processor_output: { draftId: 37, draftMissing: true } }));
    const out = await svc.createReviewDraft({
      reviewId: 5,
      method: "direct",
      content: "Replacement notice text for the deleted draft.",
      audit
    });
    expect(out.created).toBe(true);
    expect(out.draftId).toBe(80);
    expect(getReview().processor_output.draftId).toBe(80);
    expect(getReview().processor_output.draftMissing).toBe(false);
    expect(getReview().processor_output.draftHistory[0].event).toBe("draft_replaced_missing");
    expect(calls.save).toHaveLength(1);
  });

  test("another review's unpublished update draft is not remapped", async () => {
    const { svc, calls } = harness(review(), {
      findUnpublishedDraftByUpdateId: async () => ({
        id: 61,
        status: "draft",
        recruitment_id: 12,
        payload: { updateId: 44, reviewLinkage: { reviewId: 9 } }
      })
    });
    await expect(svc.createReviewDraft({
      reviewId: 5,
      method: "direct",
      content: "Should not steal draft 61.",
      audit
    })).rejects.toMatchObject({ code: "update_draft_exists" });
    expect(calls.save).toHaveLength(0);
  });

  test("a failed review link removes the temporary draft it just created", async () => {
    const { svc, calls } = harness(review(), {}, { updateProcessorOutput: async () => null });
    await expect(svc.createReviewDraft({
      reviewId: 5,
      method: "direct",
      content: "Eligibility and dates copied from the official notice.",
      audit
    })).rejects.toMatchObject({ code: "review_link_failed" });
    expect(calls.save).toHaveLength(1);
    expect(calls.deleted).toEqual([80]);
  });

  test("a failed cleanup names the temporary draft that is still saved", async () => {
    const { svc, calls } = harness(review(), {
      deleteDraftById: async () => {
        const err = new Error("audit table missing");
        err.code = "association_audit_unavailable";
        throw err;
      }
    }, { updateProcessorOutput: async () => null });
    await expect(svc.createReviewDraft({
      reviewId: 5,
      method: "direct",
      content: "Eligibility and dates copied from the official notice.",
      audit
    })).rejects.toMatchObject({ code: "review_link_failed", orphanDraftId: 80, cleanupError: "association_audit_unavailable" });
    expect(calls.save).toHaveLength(1);
  });

  test("a failed link of an existing draft does not delete that draft", async () => {
    const deleted = [];
    const existing = {
      id: 70,
      status: "draft",
      recruitment_id: 12,
      payload: { updateId: 44, reviewLinkage: { reviewId: 5 } }
    };
    const { svc, calls } = harness(review({ processor_output: { draftId: 70 } }), {
      getDraftById: async () => existing,
      deleteDraftById: async (id) => { deleted.push(id); }
    }, { updateProcessorOutput: async () => null });
    await expect(svc.createReviewDraft({
      reviewId: 5,
      method: "direct",
      content: "This text must not become a second draft.",
      audit
    })).rejects.toMatchObject({ code: "review_link_failed" });
    expect(calls.save).toHaveLength(0);
    expect(deleted).toEqual([]);
  });

  test("a review without a confirmed recruitment does not create a draft", async () => {
    const { svc, calls } = harness(review({ recruitment_id: null, status: "needs_matching" }));
    await expect(svc.createReviewDraft({
      reviewId: 5,
      method: "direct",
      content: "Too early.",
      audit
    })).rejects.toMatchObject({ code: "recruitment_required" });
    expect(calls.save).toHaveLength(0);
  });
});

describe("Review Center draft methods", () => {
  const page = require("fs").readFileSync(require("path").join(__dirname, "../private/admin-recruitment-review-queue.html"), "utf8");
  const js = require("fs").readFileSync(require("path").join(__dirname, "../public/assets/js/admin-recruitment-review-queue.js"), "utf8");

  test("the review decision ends on this page; stage extraction reuses Gemini and OpenAI on Add Stage", () => {
    expect(page).toContain("Gemini App/Web");
    expect(page).toContain("Gemini API");
    expect(page).toContain('id="rrqGeminiApiConfirm"');
    expect(js).toContain("fillDecisionTerminal");
    expect(js).toContain('setStepVisibility("rrqStepDraftCreate", false)');
    expect(js).not.toContain("create one draft with Gemini");
    const updates = require("fs").readFileSync(require("path").join(__dirname, "../public/assets/js/admin-recruitment-updates.js"), "utf8");
    expect(updates).toContain("Gemini App/Web");
    expect(updates).toContain("Gemini API");
    expect(updates).toContain("OpenAI");
    expect(updates).toContain("/api/admin/gemini/process");
    expect(updates).toContain("/api/admin/openai-draft/status");
    expect(updates).toContain("https://gemini.google.com/app");
    expect(updates).toContain("Generate Prompt");
    expect(updates).not.toContain("/admin/gemini?");
    expect(updates).toContain("withCombinedPreview");
    expect(updates).toContain("I confirm sending this one selected file to the Gemini API");
  });
});

describe("Gemini 429 is reported once and automatic processing stays off", () => {
  test("HTTP 429 is not turned into a generic server error", () => {
    const err = errorFromHttpStatus(429, "quota", "30");
    expect(err.statusCode).toBe(429);
    expect(err.code).toBe("gemini_rate_limited");
    expect(err.message).toMatch(/No other file was sent/);
    expect(err.retryAfter).toBe("30");
  });

  test("config cannot turn automatic processing on", async () => {
    const dir = require("os").tmpdir();
    await expect(geminiApi.updateConfig(dir, { automaticProcessing: true })).rejects.toMatchObject({
      code: "gemini_automatic_processing_locked"
    });
    expect(geminiApi.publicConfig(dir).automaticProcessing).toBe(false);
  });
});
