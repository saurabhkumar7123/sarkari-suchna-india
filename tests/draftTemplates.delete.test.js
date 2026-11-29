"use strict";

/**
 * Draft Templates — permanent delete of a template and of one version.
 *
 *   service    — transactional in-memory repository: persistence, dependency blocks, ownership,
 *                confirmation, stale / duplicate requests, rollback, Archive / Restore unchanged.
 *   repository — SQL shape against a mocked db (guarded DELETEs, share-locked dependency scan).
 *   real app   — session + CSRF, id validation, status codes and messages.
 *   UI         — the real admin script in a vm whose fetch goes through the real app.
 * No MySQL, no network, no files written.
 */

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const dt = require("../server/lib/recruitment/draftTemplates");
const { createDraftTemplateService, draftTemplateReferences } = require("../server/services/draftTemplate.service");

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const clone = (v) => JSON.parse(JSON.stringify(v));
const USER = { username: "editor" };
const NOW = () => new Date("2026-10-28T09:00:00.000Z");

/* ------------------------------------------------------------------ */
/* transactional in-memory repository                                  */
/* ------------------------------------------------------------------ */

function transactionalRepo({ drafts = [], ready = true } = {}) {
  let db = { templates: [], versions: [], audit: [], seqT: 0, seqV: 0 };
  let snap = null;
  const fail = {};
  const T = (id) => db.templates.find((t) => t.id === Number(id)) || null;
  const V = (id) => db.versions.find((v) => v.id === Number(id)) || null;
  const view = (t) => {
    if (!t) return null;
    const v = t.current_version_id ? V(t.current_version_id) : null;
    return {
      id: t.id,
      ref: String(t.id),
      name: t.name,
      description: t.description || "",
      stage: t.stage,
      status: t.status,
      isDefault: t.default_stage_key != null,
      currentVersionId: t.current_version_id,
      currentVersionNo: v ? v.versionNo : null,
      sha: v ? v.sha : null,
      versionCount: db.versions.filter((x) => x.templateId === t.id).length,
      rowVersion: t.row_version,
      definition: v ? clone(v.definition) : null
    };
  };
  const vview = (v, withDefinition) =>
    v ? { id: v.id, templateId: v.templateId, versionNo: v.versionNo, sha: v.sha, changeNote: v.changeNote || null, createdBy: v.createdBy || null, createdAt: v.createdAt, ...(withDefinition ? { definition: clone(v.definition) } : {}) } : null;
  const conn = {
    beginTransaction: async () => {
      snap = clone(db);
    },
    commit: async () => {
      snap = null;
    },
    rollback: async () => {
      if (snap) db = snap;
      snap = null;
    },
    release: () => {}
  };
  return {
    fail,
    drafts,
    get state() {
      return db;
    },
    tablesReady: async () => ready,
    getConnection: async () => conn,
    listTemplates: async ({ stage, status } = {}) => db.templates.filter((t) => (!stage || t.stage === stage) && (!status || t.status === status)).map(view),
    getTemplate: async (id) => view(T(id)),
    lockTemplate: async (_c, id) => view(T(id)),
    getDefaultForStage: async (stage) => view(db.templates.find((t) => t.default_stage_key === stage && t.status === "available")),
    insertTemplate: async (_c, t) => {
      const id = ++db.seqT;
      db.templates.push({ id, name: t.name, description: t.description, stage: t.stage, status: "available", current_version_id: null, default_stage_key: null, row_version: 1 });
      return id;
    },
    nextVersionNo: async (_c, tid) => Math.max(0, ...db.versions.filter((v) => v.templateId === tid).map((v) => v.versionNo)) + 1,
    insertVersion: async (_c, v) => {
      const id = ++db.seqV;
      db.versions.push({ id, templateId: v.templateId, versionNo: v.versionNo, sha: v.sha, changeNote: v.changeNote || null, createdBy: v.actor || null, createdAt: NOW().toISOString(), definition: clone(v.definition) });
      return id;
    },
    updateTemplate: async (_c, id, p) => {
      const t = T(id);
      if (fail.updateTemplate || !t || t.row_version !== p.expectedRowVersion) return false;
      if (p.name !== undefined) t.name = p.name;
      if (p.description !== undefined) t.description = p.description;
      if (p.currentVersionId !== undefined) t.current_version_id = p.currentVersionId;
      t.row_version += 1;
      return true;
    },
    clearDefaultForStage: async (_c, stage) => {
      for (const t of db.templates)
        if (t.default_stage_key === stage) {
          t.default_stage_key = null;
          t.row_version += 1;
        }
    },
    setDefault: async (_c, id, { stage, expectedRowVersion }) => {
      const t = T(id);
      if (!t || t.row_version !== expectedRowVersion || t.status !== "available") return false;
      t.default_stage_key = stage;
      t.row_version += 1;
      return true;
    },
    clearDefault: async (_c, id, { expectedRowVersion }) => {
      const t = T(id);
      if (!t || t.row_version !== expectedRowVersion) return false;
      t.default_stage_key = null;
      t.row_version += 1;
      return true;
    },
    setStatus: async (_c, id, { status, expectedRowVersion }) => {
      const t = T(id);
      if (!t || t.row_version !== expectedRowVersion || t.default_stage_key) return false;
      t.status = status;
      t.row_version += 1;
      return true;
    },
    listVersions: async (tid) =>
      db.versions
        .filter((v) => v.templateId === Number(tid))
        .sort((a, b) => b.versionNo - a.versionNo)
        .map((v) => vview(v, false)),
    getVersion: async (id) => vview(V(id), true),
    lockVersion: async (_c, id) => vview(V(id), false),
    findDraftsMentioningTemplate: async (_c, tid) => {
      if (fail.lock) throw Object.assign(new Error("Lock wait timeout exceeded"), { code: fail.lock });
      return drafts
        .filter((d) => {
          const s = JSON.stringify(d.payload);
          return s.includes('"draftTemplate') && s.includes(`"ref":"${Number(tid)}"`);
        })
        .map((d) => ({ id: d.id, title: d.title, status: d.status, payload: clone(d.payload) }));
    },
    deleteVersion: async (_c, { templateId, versionId }) => {
      const before = db.versions.length;
      db.versions = db.versions.filter((v) => !(v.id === Number(versionId) && v.templateId === Number(templateId)));
      return before - db.versions.length;
    },
    deleteTemplate: async (_c, { id, expectedRowVersion }) => {
      const before = db.versions.length;
      db.versions = db.versions.filter((v) => v.templateId !== Number(id));
      const t = T(id);
      const deleted = Boolean(t && t.row_version === expectedRowVersion && t.default_stage_key == null);
      if (deleted) db.templates = db.templates.filter((x) => x.id !== Number(id));
      return { deleted, versionsDeleted: before - db.versions.length };
    },
    insertAudit: async (_c, e) => {
      if (fail.insertAudit) throw new Error("audit table unavailable");
      db.audit.push(clone(e));
    },
    listAudit: async () => clone(db.audit)
  };
}

function draftService() {
  return {
    getDraftById: jest.fn(),
    lockDraftForUpdate: jest.fn(),
    listDraftsByRecruitmentId: jest.fn(async () => []),
    writeTemplateDraftState: jest.fn()
  };
}

function definitionFor(stage, title) {
  const d = dt.builtinDefinition(stage);
  if (title) d.sections[0].title = title;
  return d;
}

/** Template with versions v1..vN (vN current). */
async function seedTemplate(svc, { name, stage = "NEW_VACANCY", versions = 1 } = {}) {
  let t = await svc.createTemplate({ name, stage, definition: definitionFor(stage) }, USER);
  for (let i = 2; i <= versions; i += 1) {
    t = await svc.saveTemplate(t.id, { expectedRowVersion: t.rowVersion, definition: definitionFor(stage, `Overview ${i}`), changeNote: `v${i}` }, USER);
  }
  return svc.getTemplate(String(t.id));
}

function setup({ drafts = [], ready = true } = {}) {
  const repo = transactionalRepo({ drafts, ready });
  const draftsSvc = draftService();
  const svc = createDraftTemplateService({ repo, generatorDraftService: draftsSvc, now: NOW });
  return { repo, draftsSvc, svc };
}

const pin = (t, v, extra = {}) => ({ ref: String(t.id), templateId: t.id, versionId: v.id, versionNo: v.versionNo, stage: t.stage, name: t.name, ...extra });
const confirmT = (t, extra = {}) => ({ confirm: true, confirmTemplateId: t.id, expectedRowVersion: t.rowVersion, ...extra });
const confirmV = (t, v, extra = {}) => ({ confirm: true, confirmVersionId: v.id, expectedRowVersion: t.rowVersion, ...extra });
const byNo = (t, no) => t.versions.find((v) => v.versionNo === no);

/* ------------------------------------------------------------------ */
/* dependency detection                                                */
/* ------------------------------------------------------------------ */

describe("draftTemplateReferences", () => {
  const t = { id: 5 };
  const v2 = { id: 21, versionNo: 2 };
  test.each([
    [{ draftTemplate: { ref: "5", templateId: 5, versionId: 21 } }, null, ["layout"]],
    [{ draftTemplate: { ref: "5", templateId: 5, versionId: 21 } }, v2, ["layout"]],
    [{ draftTemplate: { ref: "5", templateId: 5, versionId: 22 } }, v2, []],
    [{ draftTemplate: { ref: "5", versionNo: 2 } }, v2, ["layout"]],
    [{ draftTemplate: { ref: "5" } }, v2, []],
    [{ draftTemplate: { ref: "55", templateId: 55, versionId: 21 } }, null, []],
    [{ draftTemplate: { ref: "builtin:NEW_VACANCY" } }, null, []],
    [{ draftTemplateStageUpdates: [{ ref: "5", versionId: 21 }] }, v2, ["stage_update"]],
    [{ draftTemplate: { ref: "5", versionId: 21 }, draftTemplateStageUpdates: [{ ref: "5", versionId: 21 }] }, null, ["layout", "stage_update"]],
    [null, null, []]
  ])("%j against version %j → %j", (payload, version, expected) => {
    expect(draftTemplateReferences(payload, t.id, version)).toEqual(expected);
  });
});

/* ------------------------------------------------------------------ */
/* service: template delete                                            */
/* ------------------------------------------------------------------ */

describe("permanent delete of a template", () => {
  test("an unused template and all its versions are removed; everything else stays", async () => {
    const drafts = [];
    const { repo, draftsSvc, svc } = setup({ drafts });
    const keep = await seedTemplate(svc, { name: "Keep me", versions: 2 });
    const gone = await seedTemplate(svc, { name: "Delete me", stage: "ADMIT_CARD", versions: 3 });
    drafts.push({ id: 90, title: "Uses keep", status: "published", payload: { data: "text", draftTemplate: pin(keep, byNo(keep, 2)) } });
    const draftsBefore = clone(drafts);
    const auditBefore = repo.state.audit.length;

    const check = await svc.getTemplateDeleteCheck(gone.id);
    expect(check).toMatchObject({ templateId: gone.id, name: "Delete me", versionCount: 3, canDelete: true, blockers: [] });
    expect(repo.state.templates.map((t) => t.id)).toContain(gone.id);

    const out = await svc.deleteTemplate(gone.id, confirmT(gone), USER);
    expect(out).toEqual({ deleted: gone.id, name: "Delete me", stage: "ADMIT_CARD", versionsDeleted: 3 });
    expect(repo.state.templates.map((t) => t.id)).toEqual([keep.id]);
    expect(repo.state.versions.filter((v) => v.templateId === gone.id)).toEqual([]);
    expect(repo.state.versions.filter((v) => v.templateId === keep.id).map((v) => v.versionNo).sort()).toEqual([1, 2]);
    expect(drafts).toEqual(draftsBefore);
    expect(draftsSvc.writeTemplateDraftState).not.toHaveBeenCalled();
    expect(repo.state.audit).toHaveLength(auditBefore + 1);
    expect(repo.state.audit.at(-1)).toMatchObject({ templateId: gone.id, action: "template.deleted", actor: "editor", details: { name: "Delete me", versions: expect.any(Array) } });
    expect(repo.state.audit.at(-1).details.versions).toHaveLength(3);
    await expect(svc.getTemplate(String(gone.id))).rejects.toMatchObject({ statusCode: 404 });
    expect((await svc.listTemplates({})).templates.map((t) => t.id)).toEqual([keep.id]);
    expect((await svc.resolve(keep.ref)).versionNo).toBe(2);
  });

  test("an archived template can be deleted under the same checks", async () => {
    const { repo, svc } = setup();
    const t = await seedTemplate(svc, { name: "Old layout" });
    const archived = await svc.archive(t.id, { expectedRowVersion: t.rowVersion }, USER);
    expect(archived.status).toBe("archived");
    await svc.deleteTemplate(t.id, confirmT(archived), USER);
    expect(repo.state.templates).toEqual([]);
  });

  test("the stage default is refused (no Archive offer either); nothing changes", async () => {
    const { repo, svc } = setup();
    const t = await seedTemplate(svc, { name: "Default NV" });
    const def = await svc.setDefault(t.id, { expectedRowVersion: t.rowVersion }, USER);
    const before = clone(repo.state);
    const check = await svc.getTemplateDeleteCheck(t.id);
    expect(check).toMatchObject({ canDelete: false, canArchive: false, blockers: [expect.objectContaining({ code: "TEMPLATE_IS_DEFAULT" })] });
    await expect(svc.deleteTemplate(t.id, confirmT(def), USER)).rejects.toMatchObject({
      statusCode: 409,
      code: "TEMPLATE_DELETE_BLOCKED",
      canArchive: false,
      blockers: [expect.objectContaining({ code: "TEMPLATE_IS_DEFAULT" })]
    });
    expect(repo.state).toEqual(before);
  });

  test("a template used by an open or a published draft is refused with the draft ids; Archive is offered", async () => {
    const drafts = [];
    const { repo, svc } = setup({ drafts });
    const t = await seedTemplate(svc, { name: "In use", versions: 2 });
    drafts.push({ id: 41, title: "Open", status: "draft", payload: { data: "x", draftTemplate: pin(t, byNo(t, 1)) } });
    drafts.push({ id: 42, title: "Published", status: "published", payload: { data: "y", draftTemplate: pin(t, byNo(t, 2)) } });
    drafts.push({ id: 43, title: "Builtin", status: "draft", payload: { data: "z", draftTemplate: { ref: "builtin:NEW_VACANCY" } } });
    const before = clone(repo.state);
    const err = await svc.deleteTemplate(t.id, confirmT(t), USER).catch((e) => e);
    expect(err).toMatchObject({ statusCode: 409, code: "TEMPLATE_DELETE_BLOCKED", canArchive: true });
    expect(err.blockers).toEqual([expect.objectContaining({ code: "TEMPLATE_IN_USE", draftCount: 2, drafts: [expect.objectContaining({ id: 41, status: "draft" }), expect.objectContaining({ id: 42, status: "published" })] })]);
    expect(err.message).toContain("#41, #42 (published)");
    expect(err.message).toContain("Archive it instead");
    expect(repo.state).toEqual(before);
  });

  test("a stage-update record alone also counts as a dependency", async () => {
    const drafts = [];
    const { svc } = setup({ drafts });
    const t = await seedTemplate(svc, { name: "Stage merge", stage: "ADMIT_CARD" });
    drafts.push({ id: 7, title: "Merged", status: "draft", payload: { data: "x", draftTemplate: { ref: "builtin:ADMIT_CARD" }, draftTemplateStageUpdates: [{ ref: String(t.id), versionId: t.currentVersionId, stage: "ADMIT_CARD" }] } });
    const check = await svc.getTemplateDeleteCheck(t.id);
    expect(check.blockers[0]).toMatchObject({ code: "TEMPLATE_IN_USE", drafts: [{ id: 7, title: "Merged", status: "draft", via: ["stage_update"] }] });
  });

  test.each([
    [{ confirm: false }, 400, "CONFIRMATION_REQUIRED"],
    [{ confirmTemplateId: 999 }, 400, "CONFIRMATION_MISMATCH"]
  ])("confirmation %p is required before anything is read or written", async (override, statusCode, code) => {
    const { repo, svc } = setup();
    const t = await seedTemplate(svc, { name: "Guarded" });
    await expect(svc.deleteTemplate(t.id, confirmT(t, override), USER)).rejects.toMatchObject({ statusCode, code });
    expect(repo.state.templates).toHaveLength(1);
  });

  test("missing id → 404; stale row version → 409; a duplicate request after success → 404", async () => {
    const { repo, svc } = setup();
    const t = await seedTemplate(svc, { name: "Once" });
    await expect(svc.deleteTemplate(999, { confirm: true, confirmTemplateId: 999, expectedRowVersion: 1 }, USER)).rejects.toMatchObject({ statusCode: 404, code: "TEMPLATE_NOT_FOUND" });
    await expect(svc.getTemplateDeleteCheck(999)).rejects.toMatchObject({ statusCode: 404 });
    await expect(svc.deleteTemplate(t.id, confirmT(t, { expectedRowVersion: t.rowVersion - 1 }), USER)).rejects.toMatchObject({ statusCode: 409, code: "STALE_TEMPLATE" });
    expect(repo.state.templates).toHaveLength(1);
    await svc.deleteTemplate(t.id, confirmT(t), USER);
    await expect(svc.deleteTemplate(t.id, confirmT(t), USER)).rejects.toMatchObject({ statusCode: 404, code: "TEMPLATE_NOT_FOUND" });
  });

  test("a failure after the rows are deleted rolls the whole delete back", async () => {
    const { repo, svc } = setup();
    const t = await seedTemplate(svc, { name: "Rollback", versions: 2 });
    const before = clone(repo.state);
    repo.fail.insertAudit = true;
    await expect(svc.deleteTemplate(t.id, confirmT(t), USER)).rejects.toThrow("audit table unavailable");
    expect(repo.state).toEqual(before);
  });

  test("row-lock timeouts and deadlocks answer a retryable 409", async () => {
    const { repo, svc } = setup();
    const t = await seedTemplate(svc, { name: "Busy" });
    for (const code of ["ER_LOCK_WAIT_TIMEOUT", "ER_LOCK_DEADLOCK"]) {
      repo.fail.lock = code;
      await expect(svc.deleteTemplate(t.id, confirmT(t), USER)).rejects.toMatchObject({ statusCode: 409, code: "TEMPLATE_BUSY" });
    }
    expect(repo.state.templates).toHaveLength(1);
  });

  test("without the migration deletes answer 503", async () => {
    const { svc } = setup({ ready: false });
    await expect(svc.deleteTemplate(1, { confirm: true, confirmTemplateId: 1, expectedRowVersion: 1 }, USER)).rejects.toMatchObject({ statusCode: 503 });
    await expect(svc.deleteVersion(1, 1, { confirm: true, confirmVersionId: 1, expectedRowVersion: 1 }, USER)).rejects.toMatchObject({ statusCode: 503 });
  });
});

/* ------------------------------------------------------------------ */
/* service: version delete                                             */
/* ------------------------------------------------------------------ */

describe("permanent delete of one version", () => {
  test("only the chosen version goes; the template, its current and sibling versions stay usable", async () => {
    const drafts = [];
    const { repo, draftsSvc, svc } = setup({ drafts });
    const t = await seedTemplate(svc, { name: "Three versions", versions: 3 });
    const other = await seedTemplate(svc, { name: "Other", versions: 2 });
    drafts.push({ id: 5, title: "Pinned v3", status: "published", payload: { data: "x", draftTemplate: pin(t, byNo(t, 3)) } });
    const v1 = byNo(t, 1);
    const check = await svc.getVersionDeleteCheck(t.id, v1.id);
    expect(check).toMatchObject({ templateId: t.id, name: "Three versions", versionId: v1.id, versionNo: 1, isCurrent: false, canDelete: true, currentVersionNo: 3 });

    const out = await svc.deleteVersion(t.id, v1.id, confirmV(t, v1), USER);
    expect(out.deletedVersion).toEqual({ id: v1.id, templateId: t.id });
    expect(out.versions.map((v) => v.versionNo)).toEqual([3, 2]);
    expect(out).toMatchObject({ id: t.id, currentVersionId: t.currentVersionId, currentVersionNo: 3, rowVersion: t.rowVersion + 1 });
    expect(repo.state.versions.filter((v) => v.templateId === other.id)).toHaveLength(2);
    expect((await svc.resolve(t.ref)).versionNo).toBe(3);
    expect((await svc.resolve(t.ref, byNo(t, 2).id)).versionNo).toBe(2);
    await expect(svc.getVersion(t.id, v1.id)).rejects.toMatchObject({ statusCode: 404 });
    expect(draftsSvc.writeTemplateDraftState).not.toHaveBeenCalled();
    expect(repo.state.audit.at(-1)).toMatchObject({ templateId: t.id, versionId: v1.id, action: "template.version_deleted", details: { versionNo: 1 } });
  });

  test("the current version is refused (the template must stay usable)", async () => {
    const { repo, svc } = setup();
    const t = await seedTemplate(svc, { name: "Current", versions: 2 });
    const cur = byNo(t, 2);
    const before = clone(repo.state);
    expect(await svc.getVersionDeleteCheck(t.id, cur.id)).toMatchObject({ isCurrent: true, canDelete: false, blockers: [expect.objectContaining({ code: "VERSION_IS_CURRENT" })] });
    await expect(svc.deleteVersion(t.id, cur.id, confirmV(t, cur), USER)).rejects.toMatchObject({ statusCode: 409, code: "VERSION_DELETE_BLOCKED", blockers: [expect.objectContaining({ code: "VERSION_IS_CURRENT" })] });
    const single = await seedTemplate(svc, { name: "Single" });
    await expect(svc.deleteVersion(single.id, single.currentVersionId, confirmV(single, { id: single.currentVersionId }), USER)).rejects.toMatchObject({ code: "VERSION_DELETE_BLOCKED" });
    expect(repo.state.versions.filter((v) => v.templateId === t.id)).toEqual(before.versions.filter((v) => v.templateId === t.id));
  });

  test("a version of another template is not found through this template (ownership)", async () => {
    const { repo, svc } = setup();
    const a = await seedTemplate(svc, { name: "A", versions: 2 });
    const b = await seedTemplate(svc, { name: "B", versions: 2 });
    const bv1 = byNo(b, 1);
    await expect(svc.getVersionDeleteCheck(a.id, bv1.id)).rejects.toMatchObject({ statusCode: 404, code: "VERSION_NOT_FOUND" });
    await expect(svc.deleteVersion(a.id, bv1.id, confirmV(a, bv1), USER)).rejects.toMatchObject({ statusCode: 404, code: "VERSION_NOT_FOUND" });
    await expect(svc.deleteVersion(a.id, 999, confirmV(a, { id: 999 }), USER)).rejects.toMatchObject({ statusCode: 404, code: "VERSION_NOT_FOUND" });
    await expect(svc.deleteVersion(999, bv1.id, confirmV({ rowVersion: 1 }, bv1), USER)).rejects.toMatchObject({ statusCode: 404, code: "TEMPLATE_NOT_FOUND" });
    expect(repo.state.versions).toHaveLength(4);
  });

  test("a version pinned by a draft layout, a version-number pin or a stage update is refused", async () => {
    const drafts = [];
    const { repo, svc } = setup({ drafts });
    const t = await seedTemplate(svc, { name: "Pinned", versions: 4 });
    drafts.push({ id: 1, title: "id pin", status: "draft", payload: { data: "x", draftTemplate: pin(t, byNo(t, 1)) } });
    drafts.push({ id: 2, title: "no pin", status: "published", payload: { data: "x", draftTemplate: { ref: String(t.id), versionNo: 2 } } });
    drafts.push({ id: 3, title: "stage", status: "draft", payload: { data: "x", draftTemplateStageUpdates: [{ ref: String(t.id), versionId: byNo(t, 3).id }] } });
    for (const [no, id, via] of [
      [1, 1, "layout"],
      [2, 2, "layout"],
      [3, 3, "stage_update"]
    ]) {
      const v = byNo(t, no);
      const err = await svc.deleteVersion(t.id, v.id, confirmV(t, v), USER).catch((e) => e);
      expect(err).toMatchObject({ statusCode: 409, code: "VERSION_DELETE_BLOCKED" });
      expect(err.blockers).toEqual([expect.objectContaining({ code: "VERSION_IN_USE", drafts: [expect.objectContaining({ id, via: [via] })] })]);
    }
    expect(repo.state.versions.filter((v) => v.templateId === t.id)).toHaveLength(4);
  });

  test("a pin to a sibling version does not block deleting this one", async () => {
    const drafts = [];
    const { repo, svc } = setup({ drafts });
    const t = await seedTemplate(svc, { name: "Siblings", versions: 3 });
    drafts.push({ id: 9, title: "pins v2", status: "draft", payload: { data: "x", draftTemplate: pin(t, byNo(t, 2)) } });
    await svc.deleteVersion(t.id, byNo(t, 1).id, confirmV(t, byNo(t, 1)), USER);
    expect(repo.state.versions.filter((v) => v.templateId === t.id).map((v) => v.versionNo).sort()).toEqual([2, 3]);
  });

  test("confirmation, stale and duplicate requests", async () => {
    const { repo, svc } = setup();
    const t = await seedTemplate(svc, { name: "Guarded", versions: 3 });
    const v1 = byNo(t, 1);
    await expect(svc.deleteVersion(t.id, v1.id, confirmV(t, v1, { confirm: false }), USER)).rejects.toMatchObject({ statusCode: 400, code: "CONFIRMATION_REQUIRED" });
    await expect(svc.deleteVersion(t.id, v1.id, confirmV(t, v1, { confirmVersionId: byNo(t, 2).id }), USER)).rejects.toMatchObject({ statusCode: 400, code: "CONFIRMATION_MISMATCH" });
    await expect(svc.deleteVersion(t.id, v1.id, confirmV(t, v1, { expectedRowVersion: t.rowVersion - 1 }), USER)).rejects.toMatchObject({ statusCode: 409, code: "STALE_TEMPLATE" });
    expect(repo.state.versions).toHaveLength(3);
    const out = await svc.deleteVersion(t.id, v1.id, confirmV(t, v1), USER);
    await expect(svc.deleteVersion(t.id, v1.id, confirmV(out, v1), USER)).rejects.toMatchObject({ statusCode: 404, code: "VERSION_NOT_FOUND" });
    const v2 = byNo(t, 2);
    await expect(svc.deleteVersion(t.id, v2.id, confirmV(t, v2), USER)).rejects.toMatchObject({ statusCode: 409, code: "STALE_TEMPLATE" });
    expect(repo.state.versions).toHaveLength(2);
  });

  test("when the template row cannot be moved on, the version delete is rolled back", async () => {
    const { repo, svc } = setup();
    const t = await seedTemplate(svc, { name: "Rollback", versions: 2 });
    const before = clone(repo.state);
    repo.fail.updateTemplate = true;
    await expect(svc.deleteVersion(t.id, byNo(t, 1).id, confirmV(t, byNo(t, 1)), USER)).rejects.toMatchObject({ statusCode: 409, code: "STALE_TEMPLATE" });
    expect(repo.state).toEqual(before);
  });
});

describe("Archive / Restore / version restore are unchanged", () => {
  test("archive → unarchive → restore an old version still work after a version delete", async () => {
    const { repo, svc } = setup();
    const t = await seedTemplate(svc, { name: "Lifecycle", versions: 3 });
    const afterDelete = await svc.deleteVersion(t.id, byNo(t, 1).id, confirmV(t, byNo(t, 1)), USER);
    const archived = await svc.archive(t.id, { expectedRowVersion: afterDelete.rowVersion }, USER);
    expect(archived.status).toBe("archived");
    await expect(svc.saveTemplate(t.id, { expectedRowVersion: archived.rowVersion, name: "x".repeat(5) }, USER)).rejects.toMatchObject({ code: "TEMPLATE_ARCHIVED" });
    const restored = await svc.unarchive(t.id, { expectedRowVersion: archived.rowVersion }, USER);
    expect(restored.status).toBe("available");
    const v2 = restored.versions.find((v) => v.versionNo === 2);
    const back = await svc.restoreVersion(t.id, v2.id, { expectedRowVersion: restored.rowVersion }, USER);
    expect(back).toMatchObject({ currentVersionNo: 4 });
    expect(back.versions.map((v) => v.versionNo)).toEqual([4, 3, 2]);
    expect(repo.state.audit.map((a) => a.action)).toEqual(expect.arrayContaining(["template.version_deleted", "template.archived", "template.restored", "template.version_saved"]));
  });

  test("archived templates' old versions can be deleted; the current one still cannot", async () => {
    const { svc } = setup();
    const t = await seedTemplate(svc, { name: "Archived versions", versions: 2 });
    const archived = await svc.archive(t.id, { expectedRowVersion: t.rowVersion }, USER);
    const out = await svc.deleteVersion(t.id, byNo(t, 1).id, confirmV(archived, byNo(t, 1)), USER);
    expect(out).toMatchObject({ status: "archived", versions: [expect.objectContaining({ versionNo: 2 })] });
    await expect(svc.deleteVersion(t.id, byNo(t, 2).id, confirmV(out, byNo(t, 2)), USER)).rejects.toMatchObject({ code: "VERSION_DELETE_BLOCKED" });
  });
});

/* ------------------------------------------------------------------ */
/* repository SQL                                                      */
/* ------------------------------------------------------------------ */

describe("repository SQL", () => {
  function repoWithConn(results) {
    const calls = [];
    const conn = {
      query: jest.fn(async (sql, params) => {
        calls.push({ sql: sql.replace(/\s+/g, " ").trim(), params });
        const next = results.shift();
        if (next instanceof Error) throw next;
        return next;
      })
    };
    let repo;
    jest.isolateModules(() => {
      jest.doMock("../server/config/db", () => ({ query: jest.fn(), getConnection: jest.fn() }));
      repo = require("../server/repositories/draftTemplate.repository");
    });
    return { repo, conn, calls };
  }

  test("deleteTemplate removes versions, then the template only at the expected row version and when not a default", async () => {
    const { repo, conn, calls } = repoWithConn([[{ affectedRows: 3 }], [{ affectedRows: 1 }]]);
    expect(await repo.deleteTemplate(conn, { id: 4, expectedRowVersion: 7 })).toEqual({ deleted: true, versionsDeleted: 3 });
    expect(calls).toEqual([
      { sql: "DELETE FROM draft_template_versions WHERE template_id = ?", params: [4] },
      { sql: "DELETE FROM draft_templates WHERE id = ? AND row_version = ? AND default_stage_key IS NULL", params: [4, 7] }
    ]);
    const stale = repoWithConn([[{ affectedRows: 2 }], [{ affectedRows: 0 }]]);
    expect(await stale.repo.deleteTemplate(stale.conn, { id: 4, expectedRowVersion: 6 })).toEqual({ deleted: false, versionsDeleted: 2 });
  });

  test("deleteVersion is scoped to the owning template", async () => {
    const { repo, conn, calls } = repoWithConn([[{ affectedRows: 0 }]]);
    expect(await repo.deleteVersion(conn, { templateId: 2, versionId: 9 })).toBe(0);
    expect(calls[0]).toEqual({ sql: "DELETE FROM draft_template_versions WHERE id = ? AND template_id = ?", params: [9, 2] });
  });

  test("lockVersion takes a row lock; the dependency scan is parameterized and share-locked", async () => {
    const payload = JSON.stringify({ draftTemplate: { ref: "3", versionId: 5 } });
    const { repo, conn, calls } = repoWithConn([[[{ id: 5, template_id: 3, version_no: 2, definition_sha: "a" }]], [[{ id: 11, title: "T", status: "draft", payload }]]]);
    expect(await repo.lockVersion(conn, 5)).toMatchObject({ id: 5, templateId: 3, versionNo: 2 });
    expect(calls[0].sql).toMatch(/FROM draft_template_versions WHERE id = \? FOR UPDATE$/);
    expect(await repo.findDraftsMentioningTemplate(conn, 3)).toEqual([{ id: 11, title: "T", status: "draft", payload: { draftTemplate: { ref: "3", versionId: 5 } } }]);
    expect(calls[1].sql).toMatch(/FROM generator_drafts WHERE payload LIKE \? AND payload LIKE \? ORDER BY id ASC LOCK IN SHARE MODE$/);
    expect(calls[1].params).toEqual(['%"draftTemplate%', '%"ref":"3"%']);
  });

  test("a missing generator_drafts table means no dependencies; any other error is raised", async () => {
    const missing = repoWithConn([Object.assign(new Error("no table"), { code: "ER_NO_SUCH_TABLE" })]);
    expect(await missing.repo.findDraftsMentioningTemplate(missing.conn, 3)).toEqual([]);
    const broken = repoWithConn([Object.assign(new Error("gone away"), { code: "PROTOCOL_CONNECTION_LOST" })]);
    await expect(broken.repo.findDraftsMentioningTemplate(broken.conn, 3)).rejects.toThrow("gone away");
  });
});

/* ------------------------------------------------------------------ */
/* real app + the real admin script                                    */
/* ------------------------------------------------------------------ */

describe("real app and admin UI", () => {
  let request;
  let app;
  let token;
  let env;

  beforeAll(() => {
    jest.resetModules();
    jest.doMock("../server/controllers/admin/auth.controller", () => ({
      ...jest.requireActual("../server/controllers/admin/auth.controller"),
      isSessionActive: async (sid) => sid === "test-session",
      touchSessionActivity: async () => {}
    }));
    jest.doMock("../server/services/adminActivity.service", () => ({ ...jest.requireActual("../server/services/adminActivity.service"), recordActivity: jest.fn(async () => {}) }));
    jest.doMock("../server/services/draftTemplate.service", () => ({
      ...jest.requireActual("../server/services/draftTemplate.service"),
      getDraftTemplateService: () => env.svc
    }));
    request = require("supertest");
    app = require("../server/app");
    token = require("jsonwebtoken").sign({ sid: "test-session", type: "access", username: "admin" }, process.env.JWT_SECRET, { expiresIn: "5m" });
  });

  async function session() {
    const res = await request(app).get("/api/admin/csrf-token").set("Cookie", `access_token=${token}`);
    const secret = (res.headers["set-cookie"] || []).map((c) => c.split(";")[0]).find((c) => c.startsWith("_csrf="));
    return { csrf: res.body.csrfToken, cookie: `access_token=${token}; ${secret}` };
  }

  async function freshEnv(drafts = []) {
    env = setup({ drafts });
    const keep = await seedTemplate(env.svc, { name: "Keep layout", versions: 2 });
    const used = await seedTemplate(env.svc, { name: "Used layout", versions: 2 });
    const spare = await seedTemplate(env.svc, { name: "Spare layout", stage: "ADMIT_CARD", versions: 3 });
    drafts.push({ id: 42, title: "Published SSC", status: "published", payload: { data: "x", draftTemplate: pin(used, byNo(used, 2)) } });
    return { keep, used, spare };
  }

  describe("routes", () => {
    test.each([
      ["get", "/api/admin/draft-templates/1/delete-check"],
      ["post", "/api/admin/draft-templates/1/delete"],
      ["get", "/api/admin/draft-templates/1/versions/2/delete-check"],
      ["post", "/api/admin/draft-templates/1/versions/2/delete"]
    ])("no session: %s %s → 401", async (method, url) => {
      await freshEnv();
      expect((await request(app)[method](url).send({ confirm: true, confirmTemplateId: 1, confirmVersionId: 2, expectedRowVersion: 1 })).status).toBe(401);
      expect(env.repo.state.templates).toHaveLength(3);
    });

    test("with a session but without / with a forged CSRF token nothing is deleted (403)", async () => {
      const { spare } = await freshEnv();
      const { cookie } = await session();
      for (const [url, body] of [
        [`/api/admin/draft-templates/${spare.id}/delete`, confirmT(spare)],
        [`/api/admin/draft-templates/${spare.id}/versions/${byNo(spare, 1).id}/delete`, confirmV(spare, byNo(spare, 1))]
      ]) {
        expect((await request(app).post(url).set("Cookie", cookie).send(body)).status).toBe(403);
        expect((await request(app).post(url).set("Cookie", cookie).set("x-csrf-token", "forged").send(body)).status).toBe(403);
      }
      expect(env.repo.state.templates).toHaveLength(3);
      expect(env.repo.state.versions).toHaveLength(7);
    });

    test("invalid ids and bodies are rejected before the service", async () => {
      await freshEnv();
      const { csrf, cookie } = await session();
      const post = (url, body) => request(app).post(url).set("Cookie", cookie).set("x-csrf-token", csrf).send(body);
      expect((await post("/api/admin/draft-templates/abc/delete", { confirm: true, confirmTemplateId: 1, expectedRowVersion: 1 })).body).toMatchObject({ success: false, message: "Invalid id" });
      expect((await post("/api/admin/draft-templates/1/versions/x1/delete", { confirm: true, confirmVersionId: 1, expectedRowVersion: 1 })).status).toBe(400);
      expect((await post("/api/admin/draft-templates/1/delete", { confirmTemplateId: 1, expectedRowVersion: 1 })).body).toMatchObject({ success: false, message: "Validation failed" });
      expect((await post("/api/admin/draft-templates/1/delete", { confirm: true, expectedRowVersion: 1 })).status).toBe(400);
      expect((await post("/api/admin/draft-templates/1/versions/2/delete", { confirm: true, confirmVersionId: 2 })).status).toBe(400);
      expect(env.repo.state.templates).toHaveLength(3);
    });

    test("status codes and messages: 404 missing, 404 wrong owner, 400 mismatch, 409 in use / current / stale, 200 deleted", async () => {
      const { keep, used, spare } = await freshEnv();
      const { csrf, cookie } = await session();
      const post = (url, body) => request(app).post(url).set("Cookie", cookie).set("x-csrf-token", csrf).send(body);
      const get = (url) => request(app).get(url).set("Cookie", cookie);

      const missing = await post("/api/admin/draft-templates/999/delete", { confirm: true, confirmTemplateId: 999, expectedRowVersion: 1 });
      expect(missing.status).toBe(404);
      expect(missing.body).toMatchObject({ success: false, code: "TEMPLATE_NOT_FOUND" });
      const wrongOwner = await post(`/api/admin/draft-templates/${keep.id}/versions/${byNo(spare, 1).id}/delete`, confirmV(keep, byNo(spare, 1)));
      expect(wrongOwner.status).toBe(404);
      expect(wrongOwner.body.code).toBe("VERSION_NOT_FOUND");
      const mismatch = await post(`/api/admin/draft-templates/${spare.id}/delete`, confirmT(spare, { confirmTemplateId: keep.id }));
      expect(mismatch.status).toBe(400);
      expect(mismatch.body.code).toBe("CONFIRMATION_MISMATCH");

      const check = await get(`/api/admin/draft-templates/${used.id}/delete-check`);
      expect(check.body.data).toMatchObject({ canDelete: false, canArchive: true });
      const inUse = await post(`/api/admin/draft-templates/${used.id}/delete`, confirmT(used));
      expect(inUse.status).toBe(409);
      expect(inUse.body).toMatchObject({ success: false, code: "TEMPLATE_DELETE_BLOCKED", canArchive: true, blockers: [expect.objectContaining({ code: "TEMPLATE_IN_USE", drafts: [expect.objectContaining({ id: 42, status: "published" })] })] });
      expect(inUse.body.message).toContain("#42 (published)");
      const current = await post(`/api/admin/draft-templates/${spare.id}/versions/${byNo(spare, 3).id}/delete`, confirmV(spare, byNo(spare, 3)));
      expect(current.status).toBe(409);
      expect(current.body.blockers[0].code).toBe("VERSION_IS_CURRENT");
      const stale = await post(`/api/admin/draft-templates/${spare.id}/delete`, confirmT(spare, { expectedRowVersion: 1 }));
      expect(stale.status).toBe(409);
      expect(stale.body.code).toBe("STALE_TEMPLATE");

      const v1 = await post(`/api/admin/draft-templates/${spare.id}/versions/${byNo(spare, 1).id}/delete`, confirmV(spare, byNo(spare, 1)));
      expect(v1.status).toBe(200);
      expect(v1.body.data.versions.map((v) => v.versionNo)).toEqual([3, 2]);
      const fresh = (await get(`/api/admin/draft-templates/${spare.id}`)).body.data;
      const gone = await post(`/api/admin/draft-templates/${spare.id}/delete`, confirmT(fresh));
      expect(gone.status).toBe(200);
      expect(gone.body).toEqual({ success: true, data: { deleted: spare.id, name: "Spare layout", stage: "ADMIT_CARD", versionsDeleted: 2 } });
      const list = (await get("/api/admin/draft-templates")).body.data.templates.map((t) => t.id);
      expect(list.sort()).toEqual([keep.id, used.id].sort());
      expect((await get(`/api/admin/draft-templates/${spare.id}`)).status).toBe(404);
    });

    test("a database error answers 500 with a generic message and changes nothing", async () => {
      const { spare } = await freshEnv();
      env.repo.fail.insertAudit = true;
      const { csrf, cookie } = await session();
      const res = await request(app).post(`/api/admin/draft-templates/${spare.id}/delete`).set("Cookie", cookie).set("x-csrf-token", csrf).send(confirmT(spare));
      expect(res.status).toBe(500);
      expect(res.body).toMatchObject({ success: false, message: "Draft template request failed" });
      expect(env.repo.state.templates).toHaveLength(3);
      expect(env.repo.state.versions).toHaveLength(7);
    });
  });

  /* ----------------------------- the admin script ----------------------------- */

  class FakeNode {
    constructor(tag, doc) {
      this.tagName = String(tag).toUpperCase();
      this.ownerDocument = doc;
      this.children = [];
      this.parentNode = null;
      this.attributes = {};
      this.listeners = {};
      this._text = "";
      this.id = "";
      this.className = "";
      this.value = "";
      this.checked = false;
      this.disabled = false;
      this.hidden = false;
      const self = this;
      this.classList = {
        add: (...c) => (self.className = [...new Set([...self.className.split(/\s+/).filter(Boolean), ...c])].join(" ")),
        remove: (...c) => (self.className = self.className.split(/\s+/).filter((x) => x && !c.includes(x)).join(" ")),
        toggle: (c, force) => {
          const on = force === undefined ? !self.classList.contains(c) : Boolean(force);
          if (on) self.classList.add(c);
          else self.classList.remove(c);
          return on;
        },
        contains: (c) => self.className.split(/\s+/).includes(c)
      };
    }
    get textContent() {
      return this._text + this.children.map((c) => c.textContent).join("");
    }
    set textContent(v) {
      this.children = [];
      this._text = String(v);
    }
    get isConnected() {
      let n = this;
      while (n.parentNode) n = n.parentNode;
      return n === this.ownerDocument.body;
    }
    appendChild(c) {
      if (c.parentNode) c.parentNode.children = c.parentNode.children.filter((x) => x !== c);
      c.parentNode = this;
      this.children.push(c);
      return c;
    }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentNode = null;
      this.children = [];
      this._text = "";
      nodes.forEach((n) => this.appendChild(n));
    }
    remove() {
      if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((x) => x !== this);
      this.parentNode = null;
    }
    setAttribute(k, v) {
      this.attributes[k] = String(v);
      if (k === "hidden") this.hidden = true;
    }
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null;
    }
    removeAttribute(k) {
      delete this.attributes[k];
      if (k === "hidden") this.hidden = false;
    }
    addEventListener(type, fn) {
      (this.listeners[type] = this.listeners[type] || []).push(fn);
    }
    dispatch(type) {
      if (this.disabled && type === "click") return [];
      const ev = { type, target: this, currentTarget: this, preventDefault() {}, stopPropagation() {} };
      return (this.listeners[type] || []).map((fn) => fn(ev));
    }
    *walk() {
      for (const c of this.children) {
        yield c;
        yield* c.walk();
      }
    }
    matches(sel) {
      if (sel.startsWith("#")) return this.id === sel.slice(1);
      if (sel.startsWith(".")) return sel.slice(1).split(".").every((c) => this.classList.contains(c));
      return this.tagName === sel.toUpperCase();
    }
    querySelectorAll(sel) {
      const parts = sel.trim().split(/\s*>\s*|\s+/);
      if (parts.length > 2 || /[[:,]/.test(sel)) return [];
      let roots = [this];
      if (parts.length === 2) roots = [...this.walk()].filter((n) => n.matches(parts[0]));
      const last = parts[parts.length - 1];
      return roots.flatMap((r) => [...r.walk()].filter((n) => n.matches(last)));
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    closest() {
      return null;
    }
    focus() {}
    scrollIntoView() {}
    getBoundingClientRect() {
      return { top: 0 };
    }
  }

  function loadAdminScript({ confirmAnswer = true, hash = "" } = {}) {
    const doc = { readyState: "complete", listeners: {} };
    doc.body = new FakeNode("body", doc);
    for (const id of ["dtCrumbs", "dtPageTitle", "dtPageIntro", "dtStatus", "dtMessage", "dtListNotice", "dtList", "dtListCount", "dtListView", "dtDetailView", "dtNewBtn", "dtSearch", "dtStageFilter", "dtKindFilter", "dtStatusFilter"]) {
      const el = new FakeNode("div", doc);
      el.id = id;
      doc.body.appendChild(el);
    }
    doc.createElement = (tag) => new FakeNode(tag, doc);
    doc.createTextNode = (text) => {
      const n = new FakeNode("#text", doc);
      n._text = String(text);
      return n;
    };
    doc.getElementById = (id) => [...doc.body.walk()].find((n) => n.id === id) || null;
    doc.querySelectorAll = (sel) => doc.body.querySelectorAll(sel);
    doc.querySelector = (sel) => doc.body.querySelector(sel);
    doc.addEventListener = () => {};

    const calls = [];
    const dialogs = [];
    const viaApp = async (method, url, init = {}) => {
      const { csrf, cookie } = await session();
      let r = request(app)[method.toLowerCase()](url).set("Cookie", cookie);
      if (method !== "GET") r = r.set("x-csrf-token", csrf);
      if (init.body) r = r.set("Content-Type", "application/json").send(init.body);
      const res = await r;
      calls.push({ method, url, body: init.body ? JSON.parse(init.body) : null, status: res.status });
      return { status: res.status, ok: res.status >= 200 && res.status < 300, json: async () => res.body };
    };
    const winListeners = {};
    const loc = { _hash: hash, href: "", pushed: [] };
    Object.defineProperty(loc, "hash", {
      get: () => loc._hash,
      set: (v) => {
        loc._hash = String(v).startsWith("#") ? String(v) : `#${v}`;
        loc.pushed.push(loc._hash);
        setImmediate(() => (winListeners.hashchange || []).forEach((fn) => fn()));
      }
    });
    const ctx = {
      document: doc,
      Node: FakeNode,
      console,
      setTimeout,
      clearTimeout,
      setImmediate,
      fetch: (url) => viaApp("GET", url),
      fetchAdminWithCsrf: (url, init) => viaApp(init.method, url, init),
      location: loc,
      history: { replaceState: (_s, _t, hash) => (loc._hash = hash) },
      scrollTo() {},
      addEventListener: (type, fn) => (winListeners[type] = winListeners[type] || []).push(fn),
      AdminUI: {
        simpleConfirm: async (o) => {
          dialogs.push({ kind: "simple", ...o });
          return confirmAnswer;
        },
        typedConfirm: async (o) => {
          dialogs.push({ kind: "typed", ...o });
          return confirmAnswer;
        },
        toastSuccess() {}
      }
    };
    ctx.window = ctx;
    vm.createContext(ctx);
    vm.runInContext(read("public/assets/js/admin-draft-templates.js"), ctx, { filename: "admin-draft-templates.js" });
    const byId = (id) => doc.getElementById(id);
    const buttons = (root, text) => root.querySelectorAll("button").filter((b) => b.textContent === text);
    return { ctx, doc, byId, buttons, calls, dialogs, loc };
  }

  const settle = async (ui, done) => {
    for (let i = 0; i < 200; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
      if (done()) return;
    }
    throw new Error(`UI did not settle; calls: ${JSON.stringify(ui.calls.map((c) => `${c.method} ${c.url} ${c.status}`))}`);
  };
  const rowFor = (ui, name) => ui.byId("dtList").querySelectorAll("tr").find((tr) => tr.textContent.includes(name));
  const message = (ui) => ui.byId("dtMessage").textContent;

  describe("admin script", () => {
    test("list Delete: confirmation names the template and its ID, the backend deletes it and the row disappears", async () => {
      const { spare } = await freshEnv();
      const ui = loadAdminScript();
      await settle(ui, () => Boolean(rowFor(ui, "Spare layout")));
      const del = ui.buttons(rowFor(ui, "Spare layout"), "Delete")[0];
      expect(del).toBeTruthy();
      expect(ui.buttons(rowFor(ui, "Spare layout"), "Open")).toHaveLength(1);
      del.dispatch("click");
      await settle(ui, () => !rowFor(ui, "Spare layout"));
      const typed = ui.dialogs.find((d) => d.kind === "typed");
      expect(typed.title).toBe(`Permanently delete “Spare layout” (ID: ${spare.id})?`);
      expect(typed.details).toContain(`Template ID: ${spare.id}`);
      expect(typed.details).toContain("3 saved versions");
      expect(typed.requireText).toBeUndefined();
      expect(typed.confirmLabel).toBe("Delete permanently");
      expect(typed.variant).toBe("danger");
      expect(ui.calls.map((c) => `${c.method} ${c.url.replace(/\?.*$/, "")}`)).toEqual(
        expect.arrayContaining([`GET /api/admin/draft-templates/${spare.id}/delete-check`, `POST /api/admin/draft-templates/${spare.id}/delete`])
      );
      expect(ui.calls.filter((c) => c.method === "POST").map((c) => [c.url, c.body])).toEqual([
        [`/api/admin/draft-templates/${spare.id}/delete`, { confirm: true, confirmTemplateId: spare.id, expectedRowVersion: spare.rowVersion }]
      ]);
      expect(env.repo.state.templates.map((t) => t.name).sort()).toEqual(["Keep layout", "Used layout"]);
      expect(message(ui)).toContain(`“Spare layout” (ID: ${spare.id}) was permanently deleted with 3 versions.`);
      expect(rowFor(ui, "Keep layout")).toBeTruthy();
    });

    test("cancelling the confirmation deletes nothing", async () => {
      await freshEnv();
      const ui = loadAdminScript({ confirmAnswer: false });
      await settle(ui, () => Boolean(rowFor(ui, "Spare layout")));
      ui.buttons(rowFor(ui, "Spare layout"), "Delete")[0].dispatch("click");
      await settle(ui, () => ui.dialogs.length > 0);
      await new Promise((r) => setImmediate(r));
      expect(ui.calls.some((c) => c.method === "POST")).toBe(false);
      expect(env.repo.state.templates).toHaveLength(3);
    });

    test("a template used by a draft: the dialog explains why and offers Archive instead; Archive is a separate action", async () => {
      const { used } = await freshEnv();
      const ui = loadAdminScript();
      await settle(ui, () => Boolean(rowFor(ui, "Used layout")));
      ui.buttons(rowFor(ui, "Used layout"), "Delete")[0].dispatch("click");
      await settle(ui, () => ui.calls.some((c) => c.url === `/api/admin/draft-templates/${used.id}/archive`) && !rowFor(ui, "Used layout"));
      const blocked = ui.dialogs.find((d) => d.kind === "simple");
      expect(blocked.title).toBe(`Can't delete “Used layout” (ID: ${used.id})`);
      expect(blocked.details).toContain("#42 (published)");
      expect(blocked.confirmLabel).toBe("Archive instead");
      expect(blocked.warnText).toBe("Nothing was deleted.");
      expect(ui.dialogs.some((d) => d.kind === "typed")).toBe(false);
      expect(ui.calls.some((c) => c.url.endsWith("/delete") && c.method === "POST")).toBe(false);
      expect(env.repo.state.templates.find((t) => t.id === used.id)).toMatchObject({ status: "archived" });
      expect(env.repo.state.versions.filter((v) => v.templateId === used.id)).toHaveLength(2);
    });

    test("version history: Delete removes only the chosen version; the current version's Delete is disabled", async () => {
      const { spare } = await freshEnv();
      const ui = loadAdminScript();
      await settle(ui, () => Boolean(rowFor(ui, "Spare layout")));
      ui.loc.hash = `#template=${spare.id}`;
      await settle(ui, () => ui.byId("dtDetailView").querySelectorAll(".dt-version-delete-btn").length === 3);
      const detail = ui.byId("dtDetailView");
      const historyRows = detail.querySelectorAll(".dt-table--history")[0].querySelectorAll("tr").filter((tr) => tr.querySelector(".dt-version-delete-btn"));
      const byLabel = (no) => historyRows.find((tr) => tr.textContent.startsWith(`v${no}`)).querySelector(".dt-version-delete-btn");
      expect(byLabel(3).disabled).toBe(true);
      expect(byLabel(3).getAttribute("title")).toContain("current version can't be deleted");
      expect(ui.buttons(detail, "Delete permanently")).toHaveLength(1);
      expect(ui.buttons(detail, "Archive")).toHaveLength(1);

      byLabel(2).dispatch("click");
      await settle(ui, () => ui.byId("dtDetailView").querySelectorAll(".dt-version-delete-btn").length === 2);
      const typed = ui.dialogs.find((d) => d.kind === "typed");
      const v2 = byNo(spare, 2);
      expect(typed.title).toBe("Permanently delete version 2?");
      expect(typed.details).toContain(`Template: “Spare layout” (ID: ${spare.id}) · Version 2 (version ID: ${v2.id})`);
      expect(typed.details).toContain("current version 3");
      expect(ui.calls.filter((c) => c.method === "POST" && c.url.endsWith("/delete")).map((c) => [c.url, c.body])).toEqual([
        [`/api/admin/draft-templates/${spare.id}/versions/${v2.id}/delete`, { confirm: true, confirmVersionId: v2.id, expectedRowVersion: spare.rowVersion }]
      ]);
      expect(env.repo.state.versions.filter((v) => v.templateId === spare.id).map((v) => v.versionNo).sort()).toEqual([1, 3]);
      expect(env.repo.state.templates.find((t) => t.id === spare.id)).toBeTruthy();
      expect(message(ui)).toContain("Version 2 of “Spare layout”");
    });

    test("a version pinned by a draft is refused with the reason; nothing is deleted", async () => {
      const { used } = await freshEnv();
      const extra = await env.svc.saveTemplate(used.id, { expectedRowVersion: used.rowVersion, definition: definitionFor("NEW_VACANCY", "Overview 9") }, USER);
      expect(extra.currentVersionNo).toBe(3);
      const ui = loadAdminScript();
      await settle(ui, () => Boolean(rowFor(ui, "Used layout")));
      ui.loc.hash = `#template=${used.id}`;
      await settle(ui, () => ui.byId("dtDetailView").querySelectorAll(".dt-version-delete-btn").length === 3);
      const rows = ui.byId("dtDetailView").querySelectorAll(".dt-table--history")[0].querySelectorAll("tr");
      rows.find((tr) => tr.textContent.startsWith("v2")).querySelector(".dt-version-delete-btn").dispatch("click");
      await settle(ui, () => ui.dialogs.length > 0);
      expect(ui.dialogs[0]).toMatchObject({ kind: "simple", confirmLabel: "OK", warnText: "Nothing was deleted." });
      expect(ui.dialogs[0].title).toBe(`Can't delete version 2 of “Used layout” (ID: ${used.id})`);
      expect(ui.dialogs[0].details).toContain("pinned to version 2");
      expect(env.repo.state.versions.filter((v) => v.templateId === used.id)).toHaveLength(3);
    });

    test("script stays text-only (no innerHTML) and the page loads the new script version", () => {
      const src = read("public/assets/js/admin-draft-templates.js");
      expect(src).not.toMatch(/\.innerHTML\s*=|insertAdjacentHTML|document\.write/);
      expect(read("private/admin-draft-templates.html")).toContain("/js/admin-draft-templates.js?v=6");
    });
  });

  describe("admin script — list, New template, Customize and Duplicate are separate workflows", () => {
    const shown = (node) => {
      for (let n = node; n; n = n.parentNode) if (n.hidden) return false;
      return true;
    };
    const detail = (ui) => ui.byId("dtDetailView");
    const visibleButtons = (ui, text) => ui.buttons(detail(ui), text).filter(shown);
    const visibleTexts = (ui) => detail(ui).querySelectorAll("button").filter(shown).map((b) => b.textContent);
    const panel = (ui, key) => detail(ui).querySelectorAll(".dt-panel").find((p) => p.getAttribute("data-panel") === key);
    const stepTab = (ui, key) => detail(ui).querySelectorAll(".dt-step").find((b) => b.getAttribute("data-step") === key);
    const currentStep = (ui) => detail(ui).querySelectorAll(".dt-step").find((b) => b.classList.contains("is-current")).getAttribute("data-step");
    const type = (node, value) => {
      node.value = value;
      node.dispatch("input");
    };
    const createPosts = (ui) => ui.calls.filter((c) => c.method === "POST" && c.url === "/api/admin/draft-templates");
    const snapshot = () => ({ templates: clone(env.repo.state.templates), versions: clone(env.repo.state.versions) });
    const expectUnchanged = (before) => {
      for (const t of before.templates) expect(env.repo.state.templates.find((x) => x.id === t.id)).toEqual(t);
      for (const v of before.versions) expect(env.repo.state.versions.find((x) => x.id === v.id)).toEqual(v);
    };
    async function builtinFor(stage) {
      const { cookie } = await session();
      return (await request(app).get(`/api/admin/draft-templates/builtin:${stage}`).set("Cookie", cookie)).body.data;
    }

    test("sidebar entry (no hash): the saved-template list with status and versions — no creation editor", async () => {
      await freshEnv();
      const ui = loadAdminScript();
      await settle(ui, () => Boolean(rowFor(ui, "Keep layout")));
      expect(ui.byId("dtListView").hidden).toBe(false);
      expect(detail(ui).hidden).toBe(true);
      expect(detail(ui).children).toHaveLength(0);
      expect(ui.byId("dtNewBtn").hidden).toBe(false);
      expect(ui.byId("dtPageTitle").textContent).toBe("Draft Templates");
      expect(ui.byId("dtCrumbs").hidden).toBe(true);
      expect(ui.byId("dtList").querySelectorAll("button").map((b) => b.textContent)).not.toContain("Create template");
      const keep = rowFor(ui, "Keep layout");
      expect(keep.textContent).toContain("v2");
      expect(keep.textContent).toContain("2 saved versions");
      expect(keep.textContent).toContain("Active");
      expect(ui.buttons(keep, "Open")).toHaveLength(1);
      expect(ui.buttons(keep, "Duplicate")).toHaveLength(1);
    });

    test("New template: blank 3-step wizard; Next is gated; Create template exists only on the last step and saves once", async () => {
      await freshEnv();
      const before = snapshot();
      const ui = loadAdminScript();
      await settle(ui, () => Boolean(rowFor(ui, "Keep layout")));
      ui.byId("dtNewBtn").dispatch("click");
      await settle(ui, () => Boolean(panel(ui, "basics")));
      expect(ui.loc.hash).toBe("#new=NEW_VACANCY");
      expect(ui.byId("dtPageTitle").textContent).toBe("New template");
      expect(ui.byId("dtListView").hidden).toBe(true);
      expect(ui.byId("dtNewBtn").hidden).toBe(true);
      expect(detail(ui).querySelectorAll(".dt-context")[0].getAttribute("data-context")).toBe("new");
      expect(detail(ui).querySelectorAll(".dt-section")).toHaveLength(0);
      expect(detail(ui).querySelectorAll(".dt-actionbar")).toHaveLength(0);
      expect(detail(ui).querySelectorAll(".dt-savebar")).toHaveLength(0);
      expect(ui.buttons(detail(ui), "Create template")).toHaveLength(1);

      expect(currentStep(ui)).toBe("basics");
      expect(visibleTexts(ui)).toEqual(expect.arrayContaining(["Cancel", "Next: Sections →"]));
      expect(visibleButtons(ui, "Create template")).toHaveLength(0);
      visibleButtons(ui, "Next: Sections →")[0].dispatch("click");
      expect(currentStep(ui)).toBe("basics");
      expect(ui.byId("dtStepNote-basics").hidden).toBe(false);
      type(ui.byId("dtName"), "SSC custom layout");
      visibleButtons(ui, "Next: Sections →")[0].dispatch("click");

      expect(currentStep(ui)).toBe("sections");
      expect(visibleButtons(ui, "Create template")).toHaveLength(0);
      expect(visibleButtons(ui, "Cancel")).toHaveLength(0);
      expect(visibleTexts(ui)).toEqual(expect.arrayContaining(["← Back: Name & stage", "Next: Preview & save →"]));
      stepTab(ui, "preview").dispatch("click");
      expect(currentStep(ui)).toBe("sections");
      expect(ui.byId("dtStepNote-sections").textContent).toContain("Add at least one section");
      ui.byId("dtNewType").value = "paragraph";
      type(ui.byId("dtNewTitle"), "Overview");
      visibleButtons(ui, "+ Add section")[0].dispatch("click");
      expect(detail(ui).querySelectorAll(".dt-section")).toHaveLength(1);
      visibleButtons(ui, "Next: Preview & save →")[0].dispatch("click");

      expect(currentStep(ui)).toBe("preview");
      expect(visibleButtons(ui, "Create template")).toHaveLength(1);
      expect(visibleButtons(ui, "Cancel")).toHaveLength(1);
      expect(visibleButtons(ui, "← Back: Sections")).toHaveLength(1);
      const create = visibleButtons(ui, "Create template")[0];
      create.dispatch("click");
      create.dispatch("click");
      await settle(ui, () => ui.byId("dtPageTitle").textContent === "SSC custom layout");

      expect(createPosts(ui)).toHaveLength(1);
      expect(createPosts(ui)[0].body).toMatchObject({ name: "SSC custom layout", stage: "NEW_VACANCY", basedOn: null });
      expect(createPosts(ui)[0].body.definition.sections.map((s) => s.title)).toEqual(["Overview"]);
      const created = env.repo.state.templates.find((t) => t.name === "SSC custom layout");
      expect(ui.loc.hash).toBe(`#template=${created.id}`);
      expect(ui.loc.pushed.filter((x) => x.startsWith("#template="))).toEqual([]);
      expect(visibleButtons(ui, "Create template")).toHaveLength(0);
      expect(message(ui)).toContain("Created “SSC custom layout” — version 1.");
      expectUnchanged(before);
    });

    test("Customize on a built-in opens a copy of that template (not a blank New template), also after a refresh", async () => {
      await freshEnv();
      const before = snapshot();
      const builtin = await builtinFor("ADMIT_CARD");
      const ui = loadAdminScript();
      await settle(ui, () => Boolean(rowFor(ui, "Keep layout")));
      ui.byId("dtList")
        .querySelectorAll("button")
        .find((b) => b.getAttribute("aria-label") === `Customize ${builtin.name}`)
        .dispatch("click");
      await settle(ui, () => Boolean(panel(ui, "basics")));

      expect(ui.loc.hash).toBe("#customize=builtin:ADMIT_CARD");
      expect(ui.byId("dtPageTitle").textContent).toBe(`Customize “${builtin.name}”`);
      expect(ui.byId("dtCrumbs").textContent).toContain(builtin.name);
      expect(detail(ui).querySelectorAll(".dt-context")[0].textContent).toContain(`Customizing the built-in template “${builtin.name}”`);
      expect(detail(ui).querySelectorAll(".dt-section")).toHaveLength(builtin.definition.sections.length);
      expect(ui.byId("dtName").value).toMatch(/ — custom$/);
      expect(detail(ui).querySelectorAll("select").find((s) => s.getAttribute("data-path") === "stage").disabled).toBe(true);
      expect(visibleButtons(ui, "Create template")).toHaveLength(0);

      const refreshed = loadAdminScript({ hash: "#customize=builtin:ADMIT_CARD" });
      await settle(refreshed, () => Boolean(panel(refreshed, "basics")));
      expect(refreshed.byId("dtPageTitle").textContent).toBe(`Customize “${builtin.name}”`);
      expect(detail(refreshed).querySelectorAll(".dt-section")).toHaveLength(builtin.definition.sections.length);

      visibleButtons(ui, "Next: Sections →")[0].dispatch("click");
      visibleButtons(ui, "Next: Preview & save →")[0].dispatch("click");
      const name = ui.byId("dtName").value;
      visibleButtons(ui, "Create template")[0].dispatch("click");
      await settle(ui, () => ui.byId("dtPageTitle").textContent === name);
      expect(createPosts(ui)).toHaveLength(1);
      expect(createPosts(ui)[0].body).toMatchObject({ stage: "ADMIT_CARD", basedOn: "builtin:ADMIT_CARD" });
      expect(createPosts(ui)[0].body.definition.sections.map((s) => s.id)).toEqual(builtin.definition.sections.map((s) => s.id));
      expect(await builtinFor("ADMIT_CARD")).toEqual(builtin);
      expectUnchanged(before);
    });

    test("the read-only built-in view's Customize uses the same route", async () => {
      await freshEnv();
      const ui = loadAdminScript({ hash: "#template=builtin:RESULT" });
      await settle(ui, () => visibleButtons(ui, "Customize this template").length === 1);
      expect(visibleButtons(ui, "Create template")).toHaveLength(0);
      visibleButtons(ui, "Customize this template")[0].dispatch("click");
      await settle(ui, () => ui.loc.hash === "#customize=builtin:RESULT" && /^Customize “/.test(ui.byId("dtPageTitle").textContent));
    });

    test("Duplicate opens a copy of the saved template; Cancel returns to the list without saving", async () => {
      const { keep } = await freshEnv();
      const before = snapshot();
      const ui = loadAdminScript();
      await settle(ui, () => Boolean(rowFor(ui, "Keep layout")));
      ui.buttons(rowFor(ui, "Keep layout"), "Duplicate")[0].dispatch("click");
      await settle(ui, () => Boolean(panel(ui, "basics")));
      expect(ui.loc.hash).toBe(`#duplicate=${keep.id}`);
      expect(ui.byId("dtPageTitle").textContent).toBe("Duplicate “Keep layout”");
      expect(ui.byId("dtName").value).toBe("Keep layout (copy)");
      expect(detail(ui).querySelectorAll(".dt-context")[0].getAttribute("data-context")).toBe("duplicate");
      visibleButtons(ui, "Cancel")[0].dispatch("click");
      await settle(ui, () => ui.byId("dtListView").hidden === false);
      expect(ui.byId("dtPageTitle").textContent).toBe("Draft Templates");
      expect(createPosts(ui)).toHaveLength(0);
      expectUnchanged(before);
    });
  });
});
