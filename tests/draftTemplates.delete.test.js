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

describe("retired draft-template HTTP API", () => {
  const request = require("supertest");
  const express = require("express");
  const app = express();
  app.use(express.json());
  app.use("/api/admin", require("../server/api/admin/draftTemplate.routes"));

  test.each([
    ["get", "/api/admin/draft-templates"],
    ["post", "/api/admin/draft-templates/1/delete"],
    ["get", "/api/admin/draft-templates/1/delete-check"],
    ["post", "/api/admin/draft-templates/1/versions/2/delete"]
  ])("%s %s is retired and does not delete anything", async (method, url) => {
    const res = await request(app)[method](url).send({ confirm: true, confirmTemplateId: 1, confirmVersionId: 2, expectedRowVersion: 1 });
    expect(res.status).toBe(410);
    expect(res.body).toMatchObject({ success: false, retired: true, code: "draft_templates_retired" });
  });
});
