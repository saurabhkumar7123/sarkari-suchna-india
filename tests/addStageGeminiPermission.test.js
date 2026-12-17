"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { createSourceDocumentService, GEMINI_API_DENIED_MESSAGE } = require("../server/services/sourceDocument.service");

const DENIED = GEMINI_API_DENIED_MESSAGE;

function harness(dir, { rows, reviews, geminiStatus, extract }) {
  const calls = [];
  const repository = {
    async tableExists() {
      return true;
    },
    async getById(id) {
      return rows.find((row) => row.id === Number(id)) || null;
    },
    async getByIdForUpdate(_conn, id) {
      return rows.find((row) => row.id === Number(id)) || null;
    },
    async setProcessing(_conn, id, status, startedAt) {
      const row = rows.find((item) => item.id === Number(id));
      if (!row || row.deleted_at) return false;
      row.processing_status = status;
      row.processing_started_at = startedAt;
      return true;
    }
  };
  const database = {
    async getConnection() {
      return {
        async beginTransaction() {},
        async commit() {},
        async rollback() {},
        release() {}
      };
    }
  };
  const reviewWrites = [];
  const service = createSourceDocumentService({
    repository,
    db: database,
    root: path.join(dir, "private", "source-documents"),
    uploadsRoot: path.join(dir, "uploads"),
    now: () => new Date("2026-12-16T12:00:00Z"),
    geminiStatus: geminiStatus || (() => ({ apiEnabled: false, keyConfigured: false })),
    openAiStatus: () => false,
    geminiApi: {
      async extractDocument() {
        calls.push("extract");
        if (extract) return extract();
        return { text: "notice text" };
      }
    },
    reviews: {
      getReviewItemById: async (id) => {
        calls.push(`review:${id}`);
        return reviews.byId[id] || null;
      },
      getReviewItemByUpdateId: async (id) => {
        calls.push(`update:${id}`);
        return reviews.byUpdate[id] || null;
      }
    },
    reviewRepository: {
      async updateProcessorOutput() {
        reviewWrites.push("update");
        return true;
      }
    }
  });
  return { service, calls, reviewWrites };
}

function doc(extra) {
  return {
    id: 5,
    recruitment_id: 37,
    update_id: 32,
    review_id: 62,
    recruitment_event_id: null,
    stage: "admit_card",
    original_filename: "notice.pdf",
    storage_key: "5/notice.pdf",
    mime_type: "application/pdf",
    file_size: 12,
    checksum: "abc",
    processing_status: "stored",
    processing_started_at: null,
    deleted_at: null,
    ...extra
  };
}

function review(decision, extra = {}) {
  return {
    id: extra.id || 62,
    recruitment_id: 37,
    update_id: extra.update_id || 32,
    processor_output: decision ? { geminiApiDecision: decision } : {},
    ...extra
  };
}

describe("Add Stage Gemini API permission", () => {
  let dir;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ssi-stage-perm-"));
    fs.mkdirSync(path.join(dir, "private", "source-documents", "5"), { recursive: true });
    fs.writeFileSync(path.join(dir, "private", "source-documents", "5", "notice.pdf"), "%PDF-1.4");
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("Review YES offers Gemini API only when the API is globally enabled", async () => {
    const off = harness(dir, {
      rows: [doc()],
      reviews: { byId: { 62: review("yes") }, byUpdate: {} },
      geminiStatus: () => ({ apiEnabled: false, keyConfigured: true })
    });
    const hidden = await off.service.stageProcessingPermission({ recruitmentId: 37, sourceDocumentId: 5 });
    expect(hidden.geminiApiOffered).toBe(false);
    expect(hidden.permissionCase).toBe("review_yes");
    expect(hidden.decision).toBe("yes");
    expect(hidden.autoPublishLocked).toBe(true);

    const on = harness(dir, {
      rows: [doc()],
      reviews: { byId: { 62: review("yes") }, byUpdate: {} },
      geminiStatus: () => ({ apiEnabled: true, keyConfigured: true })
    });
    const shown = await on.service.stageProcessingPermission({ recruitmentId: 37, sourceDocumentId: 5 });
    expect(shown.geminiApiOffered).toBe(true);
    expect(shown.requiresExistingSourceDocument).toBe(true);
    expect(shown.requiresExplicitAuthorization).toBe(false);
    expect(shown.message).toBeNull();
  });

  test("Review NO hides Gemini API and a direct process call is rejected without changing the decision", async () => {
    const { service, calls, reviewWrites } = harness(dir, {
      rows: [doc()],
      reviews: { byId: { 62: review("no") }, byUpdate: {} },
      geminiStatus: () => ({ apiEnabled: true, keyConfigured: true })
    });
    const permission = await service.stageProcessingPermission({ recruitmentId: 37, sourceDocumentId: 5 });
    expect(permission.geminiApiOffered).toBe(false);
    expect(permission.permissionCase).toBe("review_no");
    expect(permission.decision).toBe("no");
    expect(permission.message).toBe(DENIED);

    await expect(
      service.processWithGemini(5, { confirm: true, authorize: true, recruitmentId: 37 })
    ).rejects.toMatchObject({ code: "gemini_api_declined", message: DENIED });
    expect(calls).not.toContain("extract");
    expect(reviewWrites).toEqual([]);
  });

  test("a missing review decision is not treated as YES", async () => {
    const missing = harness(dir, {
      rows: [doc()],
      reviews: { byId: {}, byUpdate: {} },
      geminiStatus: () => ({ apiEnabled: true, keyConfigured: true })
    });
    const permission = await missing.service.stageProcessingPermission({ recruitmentId: 37, sourceDocumentId: 5 });
    expect(permission.geminiApiOffered).toBe(false);
    expect(permission.decision).toBeNull();
    expect(permission.permissionCase).toBe("review_unset");
    await expect(
      missing.service.processWithGemini(5, { confirm: true, authorize: true, recruitmentId: 37 })
    ).rejects.toMatchObject({ code: "gemini_api_decision_required" });
    expect(missing.calls).not.toContain("extract");

    const unset = harness(dir, {
      rows: [doc()],
      reviews: { byId: { 62: review(null) }, byUpdate: {} },
      geminiStatus: () => ({ apiEnabled: true, keyConfigured: true })
    });
    const open = await unset.service.stageProcessingPermission({ recruitmentId: 37, sourceDocumentId: 5 });
    expect(open.geminiApiOffered).toBe(false);
    expect(open.decision).not.toBe("yes");
  });

  test("the selected document's review is used when another review on the same update disagrees", async () => {
    const rows = [
      doc({ id: 5, review_id: 62, storage_key: "5/notice.pdf" }),
      doc({ id: 6, review_id: 70, original_filename: "other.pdf", storage_key: "6/other.pdf" })
    ];
    const { service, calls } = harness(dir, {
      rows,
      reviews: {
        byId: {
          62: review("no", { id: 62 }),
          70: review("yes", { id: 70 })
        },
        byUpdate: { 32: review("yes", { id: 70 }) }
      },
      geminiStatus: () => ({ apiEnabled: true, keyConfigured: true })
    });
    const noDoc = await service.stageProcessingPermission({ recruitmentId: 37, sourceDocumentId: 5 });
    const yesDoc = await service.stageProcessingPermission({ recruitmentId: 37, sourceDocumentId: 6 });
    expect(noDoc.geminiApiOffered).toBe(false);
    expect(noDoc.reviewId).toBe(62);
    expect(yesDoc.geminiApiOffered).toBe(true);
    expect(yesDoc.reviewId).toBe(70);
    expect(calls.filter((item) => item.startsWith("update:"))).toEqual([]);
  });

  test("a document linked only by its update uses that review and does not ignore a NO", async () => {
    const { service, calls } = harness(dir, {
      rows: [doc({ review_id: null })],
      reviews: { byId: {}, byUpdate: { 32: review("no") } },
      geminiStatus: () => ({ apiEnabled: true, keyConfigured: true })
    });
    const permission = await service.stageProcessingPermission({ recruitmentId: 37, sourceDocumentId: 5 });
    expect(permission.permissionCase).toBe("review_no");
    expect(permission.geminiApiOffered).toBe(false);
    await expect(
      service.processWithGemini(5, { confirm: true, authorize: true, recruitmentId: 37 })
    ).rejects.toMatchObject({ code: "gemini_api_declined" });
    expect(calls).toContain("update:32");
    expect(calls).not.toContain("extract");
  });

  test("direct manual Add Stage offers the API only when it is globally enabled and requires explicit authorization", async () => {
    const off = harness(dir, {
      rows: [doc({ review_id: null, update_id: null })],
      reviews: { byId: {}, byUpdate: {} },
      geminiStatus: () => ({ apiEnabled: false, keyConfigured: true })
    });
    const hidden = await off.service.stageProcessingPermission({ recruitmentId: 37, sourceDocumentId: 5 });
    expect(hidden.permissionCase).toBe("manual");
    expect(hidden.decision).toBeNull();
    expect(hidden.geminiApiOffered).toBe(false);
    await expect(
      off.service.processWithGemini(5, { confirm: true, authorize: true, recruitmentId: 37 })
    ).rejects.toMatchObject({ code: "gemini_api_disabled" });
    expect(off.calls).not.toContain("extract");

    const on = harness(dir, {
      rows: [doc({ review_id: null, update_id: null })],
      reviews: { byId: {}, byUpdate: {} },
      geminiStatus: () => ({ apiEnabled: true, keyConfigured: true })
    });
    const shown = await on.service.stageProcessingPermission({ recruitmentId: 37 });
    expect(shown.permissionCase).toBe("manual");
    expect(shown.geminiApiOffered).toBe(true);
    expect(shown.requiresExplicitAuthorization).toBe(true);
    await expect(
      on.service.processWithGemini(5, { confirm: true, recruitmentId: 37 })
    ).rejects.toMatchObject({ code: "gemini_api_not_authorized" });
    expect(on.calls).not.toContain("extract");

    const processed = await on.service.processWithGemini(5, { confirm: true, authorize: true, recruitmentId: 37 });
    expect(processed.text).toBe("notice text");
    expect(on.calls).toContain("extract");
    expect(on.reviewWrites).toEqual([]);
  });

  test("processing rejects a document from another recruitment, a deleted file, and a file already processing", async () => {
    const rows = [
      doc(),
      doc({ id: 8, recruitment_id: 99, review_id: null, update_id: null, storage_key: "5/notice.pdf" }),
      doc({ id: 9, review_id: null, update_id: null, deleted_at: new Date("2026-12-16T11:00:00Z"), storage_key: "5/notice.pdf" })
    ];
    const { service, calls } = harness(dir, {
      rows,
      reviews: { byId: { 62: review("yes") }, byUpdate: {} },
      geminiStatus: () => ({ apiEnabled: true, keyConfigured: true })
    });
    await expect(
      service.processWithGemini(5, { confirm: true, recruitmentId: 4 })
    ).rejects.toMatchObject({ code: "source_document_recruitment_mismatch" });
    await expect(
      service.processWithGemini(9, { confirm: true, authorize: true, recruitmentId: 37 })
    ).rejects.toMatchObject({ code: "source_document_not_found" });
    rows[0].processing_status = "processing";
    rows[0].processing_started_at = new Date("2026-12-16T11:50:00Z");
    await expect(
      service.processWithGemini(5, { confirm: true, recruitmentId: 37 })
    ).rejects.toMatchObject({ code: "source_document_processing" });
    expect(calls).not.toContain("extract");
  });

  test("Review YES still requires confirmation and does not call Gemini until the API is configured", async () => {
    const { service, calls } = harness(dir, {
      rows: [doc()],
      reviews: { byId: { 62: review("yes") }, byUpdate: {} },
      geminiStatus: () => ({ apiEnabled: true, keyConfigured: false })
    });
    await expect(service.processWithGemini(5, { recruitmentId: 37 })).rejects.toMatchObject({
      code: "gemini_api_not_confirmed"
    });
    await expect(
      service.processWithGemini(5, { confirm: true, recruitmentId: 37 })
    ).rejects.toMatchObject({ code: "gemini_api_key_missing" });
    expect(calls).not.toContain("extract");
  });

  test("OpenAI is offered only when that provider reports itself configured and enabled", async () => {
    const service = createSourceDocumentService({
      repository: { async tableExists() { return true; } },
      db: { async getConnection() { throw new Error("no database"); } },
      root: path.join(dir, "private", "source-documents"),
      uploadsRoot: path.join(dir, "uploads"),
      geminiStatus: () => ({ apiEnabled: false, keyConfigured: false }),
      openAiStatus: () => false
    });
    const hidden = await service.stageProcessingPermission({ recruitmentId: 37 });
    expect(hidden.openaiAvailable).toBe(false);
    const enabled = createSourceDocumentService({
      repository: { async tableExists() { return true; } },
      db: { async getConnection() { throw new Error("no database"); } },
      root: path.join(dir, "private", "source-documents"),
      uploadsRoot: path.join(dir, "uploads"),
      geminiStatus: () => ({ apiEnabled: true, keyConfigured: true }),
      openAiStatus: () => true
    });
    const shown = await enabled.stageProcessingPermission({ recruitmentId: 37 });
    expect(shown.openaiAvailable).toBe(true);
    expect(shown.autoPublishLocked).toBe(true);
  });
});

describe("Add Stage UI keeps the other methods and the existing draft path", () => {
  const updates = fs.readFileSync(path.join(__dirname, "../public/assets/js/admin-recruitment-updates.js"), "utf8");

  test("Gemini App/Web and Manual Generator Entry stay available, and a NO review explains the hidden API", () => {
    expect(updates).toContain("Gemini App/Web");
    expect(updates).toContain("Manual Generator Entry");
    expect(updates).toContain("stage-processing-permission");
    expect(updates).toContain("note.textContent = text");
    expect(updates).toContain('id="rupMethodApi" hidden');
    expect(updates).toContain('id="rupMethodOpenai" hidden');
    expect(updates).toContain("Start Processing");
    expect(updates).toContain("I authorize Gemini API processing for this manual stage update");
    expect(updates).toContain("Generate Prompt");
    expect(updates).toContain("Copy Prompt");
    expect(updates).toContain("https://gemini.google.com/app");
    expect(updates).toContain("isReviewSourcePdf");
    expect(updates).not.toContain('id="rupStageFile"');
    expect(updates).not.toContain('href="/admin/gemini');
    expect(updates).not.toContain("gemini-api-decision");
  });

  test("Gemini API text is loaded into the existing draft workflow and Auto-Publish stays locked", () => {
    expect(updates).toContain("Auto-Publish is off and locked");
    expect(updates).toContain("/api/admin/recruitments/${encodeURIComponent(rid)}/update-workspaces");
    expect(updates).toContain("recruitment_id: rid");
    expect(updates).toContain("box.value = (data && data.text) || \"\"");
    expect(updates).not.toContain("Create a new pending stage event");
    expect(updates.match(/update-workspaces/g)).toHaveLength(3);
  });
});
