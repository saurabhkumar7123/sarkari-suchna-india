"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { inspectUpload, resolveInsideRoot, assertPrivateRoot } = require("../server/lib/recruitment/sourceDocumentFile");
const { createSourceDocumentService } = require("../server/services/sourceDocument.service");
const { preserveGeminiDecisionHistory } = require("../server/repositories/recruitmentReview.repository");

function memoryService(dir) {
  const rows = [];
  let nextId = 1;
  const repository = {
    async tableExists() {
      return true;
    },
    async findActiveDuplicate(_conn, { checksum, recruitmentId, stage }) {
      return (
        rows.find(
          (row) =>
            !row.deleted_at &&
            row.checksum === checksum &&
            (row.recruitment_id == null ? null : Number(row.recruitment_id)) === (recruitmentId == null ? null : Number(recruitmentId)) &&
            (row.stage || null) === (stage || null)
        ) || null
      );
    },
    async insertDocument(_conn, row) {
      const id = nextId++;
      rows.push({
        id,
        recruitment_id: row.recruitmentId,
        update_id: row.updateId,
        review_id: row.reviewId,
        recruitment_event_id: row.recruitmentEventId,
        stage: row.stage,
        original_filename: row.originalFilename,
        storage_key: row.storageKey,
        mime_type: row.mimeType,
        file_size: row.fileSize,
        checksum: row.checksum,
        source_url: row.sourceUrl,
        uploaded_by: row.uploadedBy,
        processing_status: "stored",
        processing_started_at: null,
        created_at: new Date("2026-12-16T12:00:00Z"),
        deleted_at: null,
        deleted_by: null
      });
      return id;
    },
    async getById(id) {
      return rows.find((row) => row.id === Number(id)) || null;
    },
    async getByIdForUpdate(_conn, id) {
      return rows.find((row) => row.id === Number(id)) || null;
    },
    async setStorageKey(id, storageKey) {
      const row = rows.find((item) => item.id === Number(id));
      if (row) row.storage_key = storageKey;
    },
    async setProcessing(_conn, id, status, startedAt) {
      const row = rows.find((item) => item.id === Number(id));
      if (!row || row.deleted_at) return false;
      row.processing_status = status;
      row.processing_started_at = startedAt;
      return true;
    },
    async markDeleted(_conn, id, actor) {
      const row = rows.find((item) => item.id === Number(id));
      if (!row || row.deleted_at) return false;
      row.processing_status = "deleted";
      row.deleted_at = new Date("2026-12-16T12:05:00Z");
      row.deleted_by = actor;
      return true;
    },
    async removeFailedInsert(id) {
      const index = rows.findIndex((row) => row.id === Number(id));
      if (index >= 0) rows.splice(index, 1);
    },
    async listActive() {
      return rows.filter((row) => !row.deleted_at);
    },
    async bindReview() {
      return 0;
    },
    async associateStage(_conn, { id, recruitmentId, stage, recruitmentEventId }) {
      const row = rows.find((item) => item.id === Number(id) && !item.deleted_at);
      if (!row || Number(row.recruitment_id) !== Number(recruitmentId)) return false;
      const current = row.stage == null || String(row.stage).trim() === "" ? "unknown" : String(row.stage).trim().toLowerCase();
      if (current === "unknown" && stage) row.stage = stage;
      if (row.recruitment_event_id == null && recruitmentEventId) row.recruitment_event_id = Number(recruitmentEventId);
      return true;
    }
  };
  const database = {
    async getConnection() {
      return {
        async beginTransaction() {},
        async commit() {},
        async rollback() {},
        release() {},
        async query(sql) {
          if (String(sql).includes("GET_LOCK")) return [[{ locked: 1 }]];
          return [[]];
        }
      };
    }
  };
  const uploads = path.join(dir, "uploads");
  const root = path.join(dir, "private", "source-documents");
  fs.mkdirSync(uploads, { recursive: true });
  const service = createSourceDocumentService({
    repository,
    db: database,
    root,
    uploadsRoot: uploads,
    now: () => new Date("2026-12-16T12:00:00Z")
  });
  return { service, rows, root };
}

describe("source document file checks", () => {
  test("rejects a non-PDF and a type mismatch before any path is used", () => {
    expect(() => inspectUpload(Buffer.from("hello"), "application/pdf")).toThrow(/PDF, PNG, JPEG/);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(() => inspectUpload(png, "application/pdf")).toThrow(/do not match/);
    expect(inspectUpload(Buffer.from("%PDF-1.4"), "application/octet-stream").mimeType).toBe("application/pdf");
  });

  test("refuses a path that leaves the private root or sits inside public uploads", () => {
    const root = path.join(os.tmpdir(), "ssi-source-root");
    expect(() => resolveInsideRoot(root, "../uploads/pdf/notice.pdf")).toThrow(/outside private storage/);
    expect(() => assertPrivateRoot(path.join(root, "uploads", "pdf"), path.join(root, "uploads"))).toThrow(/public upload/);
  });
});

describe("source document storage", () => {
  let dir;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ssi-source-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("stores a PDF privately, detects a duplicate, and does not publish a /pdf URL", async () => {
    const { service, rows, root } = memoryService(dir);
    const pdf = Buffer.from("%PDF-1.4 notice");
    const first = await service.storeUpload({
      buffer: pdf,
      originalFilename: "SSC Notice.pdf",
      declaredMime: "application/pdf",
      recruitmentId: 4,
      stage: "notification",
      uploadedBy: "editor"
    });
    expect(first.duplicate).toBe(false);
    expect(first.document.downloadUrl).toBe(`/api/admin/source-documents/${first.document.id}/file`);
    expect(first.document.downloadUrl).not.toMatch(/^\/pdf\//);
    expect(first.document.storageKey).toBeUndefined();
    const full = resolveInsideRoot(root, rows[0].storage_key);
    expect(full.startsWith(path.resolve(root))).toBe(true);
    expect(fs.readFileSync(full).equals(pdf)).toBe(true);

    const second = await service.storeUpload({
      buffer: pdf,
      originalFilename: "copy.pdf",
      declaredMime: "application/pdf",
      recruitmentId: 4,
      stage: "notification"
    });
    expect(second.duplicate).toBe(true);
    expect(second.document.id).toBe(first.document.id);
    expect(rows).toHaveLength(1);
  });

  test("blocks deletion while processing and removes only that file afterwards", async () => {
    const { service, rows } = memoryService(dir);
    const stored = await service.storeUpload({
      buffer: Buffer.from("%PDF-1.4 one"),
      originalFilename: "one.pdf",
      declaredMime: "application/pdf",
      recruitmentId: 4,
      stage: "admit_card"
    });
    const other = await service.storeUpload({
      buffer: Buffer.from("%PDF-1.4 two"),
      originalFilename: "two.pdf",
      declaredMime: "application/pdf",
      recruitmentId: 4,
      stage: "result"
    });
    rows[0].processing_status = "processing";
    rows[0].processing_started_at = new Date("2026-12-16T11:50:00Z");
    await expect(service.deleteDocument(stored.document.id, { confirm: true, actor: "editor" })).rejects.toMatchObject({
      code: "source_document_processing"
    });
    expect(rows[1].deleted_at).toBeNull();

    rows[0].processing_started_at = new Date("2026-12-16T10:00:00Z");
    const removed = await service.deleteDocument(stored.document.id, { confirm: true, actor: "editor" });
    expect(removed).toMatchObject({ id: stored.document.id, deleted: true, fileRemoved: true });
    expect(rows[0].processing_status).toBe("deleted");
    expect(rows[1].id).toBe(other.document.id);
    expect(rows[1].deleted_at).toBeNull();
    expect(fs.existsSync(resolveInsideRoot(path.join(dir, "private", "source-documents"), rows[1].storage_key))).toBe(true);
  });

  test("associates an unknown-stage document with the selected stage and keeps the original file", async () => {
    const { service, rows } = memoryService(dir);
    const stored = await service.storeUpload({
      buffer: Buffer.from("%PDF-1.4 notice"),
      originalFilename: "notice.pdf",
      declaredMime: "application/pdf",
      recruitmentId: 37,
      stage: "unknown",
      uploadedBy: "admin"
    });
    const before = {
      storage_key: rows[0].storage_key,
      checksum: rows[0].checksum,
      original_filename: rows[0].original_filename
    };
    const linked = await service.associateWithStage({
      id: stored.document.id,
      recruitmentId: 37,
      stage: "admit_card",
      recruitmentEventId: 88
    });
    expect(linked).toMatchObject({ stage: "admit_card", recruitmentEventId: 88, fileChanged: false });
    expect(rows).toHaveLength(1);
    expect(rows[0].storage_key).toBe(before.storage_key);
    expect(rows[0].checksum).toBe(before.checksum);
    expect(rows[0].original_filename).toBe(before.original_filename);

    await service.associateWithStage({
      id: stored.document.id,
      recruitmentId: 37,
      stage: "result",
      recruitmentEventId: 99
    });
    expect(rows[0].stage).toBe("admit_card");
    expect(rows[0].recruitment_event_id).toBe(88);
  });

  test("does not call Gemini when the review decision is NO", async () => {
    const calls = [];
    const apiService = createSourceDocumentService({
      repository: {
        async tableExists() {
          return true;
        },
        async getById() {
          return {
            id: 3,
            recruitment_id: 37,
            review_id: 9,
            deleted_at: null,
            processing_status: "stored",
            processing_started_at: null,
            storage_key: "3/3.pdf",
            mime_type: "application/pdf",
            original_filename: "api.pdf"
          };
        }
      },
      db: {
        async getConnection() {
          throw new Error("database used before the decision check");
        }
      },
      root: path.join(dir, "private", "source-documents"),
      uploadsRoot: path.join(dir, "uploads"),
      geminiApi: {
        extractDocument: async () => {
          calls.push("api");
          return { text: "x" };
        }
      },
      reviews: {
        getReviewItemById: async () => ({ id: 9, recruitment_id: 37, processor_output: { geminiApiDecision: "no" } })
      }
    });
    await expect(apiService.processWithGemini(3, { confirm: true, recruitmentId: 37, authorize: true })).rejects.toMatchObject({
      code: "gemini_api_declined"
    });
    expect(calls).toEqual([]);
  });

  test("saved YES does not call Gemini when the global API switch is off", async () => {
    const calls = [];
    const apiService = createSourceDocumentService({
      repository: {
        async tableExists() {
          return true;
        },
        async getById() {
          return {
            id: 3,
            recruitment_id: 37,
            review_id: 9,
            deleted_at: null,
            processing_status: "stored",
            processing_started_at: null
          };
        }
      },
      db: {
        async getConnection() {
          throw new Error("database used before the switch check");
        }
      },
      geminiStatus: async () => ({ apiEnabled: false, keyConfigured: true }),
      geminiApi: {
        extractDocument: async () => {
          calls.push("api");
          return { text: "x" };
        }
      },
      reviews: {
        getReviewItemById: async () => ({ id: 9, recruitment_id: 37, processor_output: { geminiApiDecision: "yes" } })
      }
    });
    await expect(apiService.processWithGemini(3, { confirm: true, recruitmentId: 37, authorize: true })).rejects.toMatchObject({
      code: "gemini_api_disabled"
    });
    expect(calls).toEqual([]);
  });
});

describe("Gemini API decision lock and history", () => {
  function decisionService(processor = {}) {
    let row = { id: 62, recruitment_id: 12, processor_output: { ...processor } };
    const audits = [];
    const service = createSourceDocumentService({
      now: () => new Date("2026-12-16T12:00:00.000Z"),
      recordDecisionAudit: async (entry) => {
        audits.push(entry);
      },
      reviewRepository: {
        async findById() {
          return row;
        },
        async updateProcessorOutput(_id, next) {
          row = { ...row, processor_output: JSON.parse(JSON.stringify(next)) };
          return JSON.parse(JSON.stringify(row));
        }
      }
    });
    return {
      service,
      audits,
      row: () => row
    };
  }

  test("an unselected decision can be saved as YES and then stays locked", async () => {
    const { service, audits, row } = decisionService();
    const saved = await service.setReviewGeminiDecision({ reviewId: 62, decision: "yes", actor: "admin" });
    expect(saved).toMatchObject({ decision: "yes", locked: true, unchanged: false, previous: null });
    expect(row().processor_output.geminiApiDecisionLocked).toBe(true);
    expect(row().processor_output.geminiApiDecisionHistory).toEqual([
      { previous: null, decision: "yes", at: "2026-12-16T12:00:00.000Z", by: "admin" }
    ]);
    expect(audits[0]).toMatchObject({ action: "gemini_api_decision.save", detail: { previous: null, decision: "yes" } });
    await expect(service.setReviewGeminiDecision({ reviewId: 62, decision: "no", actor: "admin" })).rejects.toMatchObject({
      code: "gemini_api_decision_locked"
    });
    expect(row().processor_output.geminiApiDecision).toBe("yes");
    expect(row().processor_output.geminiApiDecisionHistory).toHaveLength(1);
  });

  test("NO locks the decision, and a confirmed save keeps the previous decision in history", async () => {
    const { service, row } = decisionService();
    await service.setReviewGeminiDecision({ reviewId: 62, decision: "no", actor: "admin" });
    expect(row().processor_output.geminiApiDecision).toBe("no");
    const changed = await service.setReviewGeminiDecision({
      reviewId: 62,
      decision: "yes",
      actor: "editor",
      confirmChange: true
    });
    expect(changed.decision).toBe("yes");
    expect(changed.history.map((entry) => entry.decision)).toEqual(["no", "yes"]);
    expect(changed.history[1]).toMatchObject({ previous: "no", by: "editor" });
    expect(row().processor_output.geminiApiDecisionHistory).toHaveLength(2);
  });

  test("Review 62's saved NO is unchanged until a confirmed save, and reload keeps both decisions", async () => {
    const { service, audits, row } = decisionService({
      origin: "monitoring",
      geminiApiDecision: "no",
      geminiApiDecisionAt: "2026-12-16T11:18:47.559Z",
      geminiApiDecisionBy: "admin"
    });
    await expect(service.setReviewGeminiDecision({ reviewId: 62, decision: "yes", actor: "editor" })).rejects.toMatchObject({
      code: "gemini_api_decision_locked"
    });
    expect(row().processor_output.geminiApiDecision).toBe("no");
    expect(row().processor_output.geminiApiDecisionHistory).toBeUndefined();
    expect(audits).toEqual([]);

    const changed = await service.setReviewGeminiDecision({
      reviewId: 62,
      decision: "yes",
      actor: "editor",
      confirmChange: true
    });
    expect(changed.history.map((entry) => entry.decision)).toEqual(["no", "yes"]);
    expect(changed.history[0]).toMatchObject({ previous: null, decision: "no", by: "admin" });
    expect(changed.history[1]).toMatchObject({ previous: "no", decision: "yes", by: "editor" });
    const reloaded = JSON.parse(JSON.stringify(row().processor_output));
    expect(reloaded.geminiApiDecision).toBe("yes");
    expect(reloaded.origin).toBe("monitoring");
    expect(reloaded.geminiApiDecisionHistory).toEqual(changed.history);

    const again = await service.setReviewGeminiDecision({
      reviewId: 62,
      decision: "no",
      actor: "admin",
      confirmChange: true
    });
    expect(again.history.map((entry) => entry.decision)).toEqual(["no", "yes", "no"]);
    expect(JSON.parse(JSON.stringify(row().processor_output)).geminiApiDecisionHistory).toHaveLength(3);
    expect(row().processor_output.geminiApiDecisionHistory[0].decision).toBe("no");
  });
});

describe("Gemini decision history survives a shorter processor overwrite", () => {
  test("stored YES/NO entries stay when a later write omits them", () => {
    const existing = {
      geminiApiDecision: "yes",
      geminiApiDecisionHistory: [
        { previous: null, decision: "no", at: "t1", by: "admin" },
        { previous: "no", decision: "yes", at: "t2", by: "editor" }
      ]
    };
    const kept = preserveGeminiDecisionHistory(existing, { geminiApiDecision: "no", origin: "monitoring" });
    expect(kept.geminiApiDecision).toBe("no");
    expect(kept.origin).toBe("monitoring");
    expect(kept.geminiApiDecisionHistory.map((entry) => entry.decision)).toEqual(["no", "yes"]);
  });

  test("a new transition on a short write is appended after the stored entries", () => {
    const existing = {
      geminiApiDecisionHistory: [
        { previous: null, decision: "no", at: "t1", by: "admin" },
        { previous: "no", decision: "yes", at: "t2", by: "editor" }
      ]
    };
    const kept = preserveGeminiDecisionHistory(existing, {
      geminiApiDecision: "no",
      geminiApiDecisionHistory: [{ previous: "yes", decision: "no", at: "t3", by: "admin" }]
    });
    expect(kept.geminiApiDecisionHistory.map((entry) => entry.decision)).toEqual(["no", "yes", "no"]);
  });
});
