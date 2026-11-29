"use strict";

/**
 * Draft Template service: stage templates (built-in + saved, immutable versions, one default per
 * stage), template layout for Generator drafts, and stage updates into the canonical
 * recruitment draft.
 *
 * Never publishes, never creates or re-binds a recruitment, never calls an AI provider. A
 * template edit only adds a version; existing drafts keep their text and their pinned version.
 */

const logger = require("../utils/logger");
const dt = require("../lib/recruitment/draftTemplates");
const { mergeStructuredPublisherDocuments } = require("../lib/recruitment/preparationPipeline/structuredNormalizeMerge");
const { TEMPLATE_STAGE_EVENT_TYPES } = require("../lib/recruitment/stageCompatibility");

const TEXT_MAX = 500000;
const STAGE_UPDATES_KEPT = 20;

function httpError(statusCode, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  Object.assign(err, extra);
  return err;
}

function actorOf(user) {
  if (!user) return null;
  return String(user.username || user.email || user.id || "admin").slice(0, 120);
}

function slugify(text) {
  return (
    String(text || "template")
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "template"
  );
}

function iso(v) {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function draftBody(payload) {
  const p = payload && typeof payload === "object" ? payload : {};
  return String(p.data ?? p.content ?? p.text ?? "");
}

function checkText(text, name = "text") {
  if (text == null) return "";
  if (typeof text !== "string") throw httpError(400, `${name} must be a string`);
  if (text.length > TEXT_MAX) throw httpError(413, `${name} is too large`);
  return text;
}

function validationError(errors) {
  return httpError(400, "The template has problems — fix the highlighted fields.", { code: "INVALID_TEMPLATE", errors });
}

function parseRef(ref) {
  const s = String(ref || "").trim();
  const builtin = s.match(/^builtin:([A-Z_]{3,32})$/);
  if (builtin) return dt.isStage(builtin[1]) ? { builtin: builtin[1] } : null;
  if (/^\d{1,12}$/.test(s) && Number(s) > 0) return { id: Number(s) };
  return null;
}

function summaryOfResolved(r) {
  return {
    ref: r.ref,
    id: r.id ?? null,
    builtin: Boolean(r.builtin),
    name: r.name,
    stage: r.stage,
    versionId: r.versionId ?? null,
    versionNo: r.versionNo ?? null,
    sha: r.sha,
    definition: r.definition
  };
}

/** A pin (payload.draftTemplate or a stage-update entry) naming saved template `templateId`, optionally one version. */
function pinNamesTemplate(pin, templateId, version = null) {
  if (!pin || typeof pin !== "object") return false;
  const byRef = String(pin.ref ?? "") === String(templateId);
  const byId = pin.templateId != null && Number(pin.templateId) === Number(templateId);
  if (!byRef && !byId) return false;
  if (!version) return true;
  if (pin.versionId != null) return Number(pin.versionId) === Number(version.id);
  return pin.versionNo != null && Number(pin.versionNo) === Number(version.versionNo);
}

/** How a draft payload depends on the template (or version): [] when it does not. */
function draftTemplateReferences(payload, templateId, version = null) {
  const p = payload && typeof payload === "object" ? payload : {};
  const via = [];
  if (pinNamesTemplate(p.draftTemplate, templateId, version)) via.push("layout");
  if (dt.stageUpdatesOf(p).some((e) => pinNamesTemplate(e, templateId, version))) via.push("stage_update");
  return via;
}

const LOCK_ERROR_CODES = new Set(["ER_LOCK_DEADLOCK", "ER_LOCK_WAIT_TIMEOUT"]);
const DEPENDENCY_LIST_MAX = 10;

function createDraftTemplateService(deps = {}) {
  const repo = deps.repo || require("../repositories/draftTemplate.repository");
  const drafts = deps.generatorDraftService || require("./generatorDraft.service");
  const lockEvent =
    deps.lockRecruitmentEvent || ((conn, id) => require("../repositories/recruitmentEvent.repository").findRecruitmentEventByIdForUpdate(conn, id));
  const now = deps.now || (() => new Date());

  async function ready() {
    try {
      return await repo.tablesReady();
    } catch {
      return false;
    }
  }

  async function assertReady() {
    if (!(await ready())) {
      throw httpError(
        503,
        "Draft template tables are missing. Apply db/migrations/2026-10-20-draft-templates.sql locally (npm run migrate:draft-templates:local). Built-in templates still work read-only.",
        { code: "DRAFT_TEMPLATES_NOT_MIGRATED" }
      );
    }
  }

  async function inTransaction(fn) {
    const conn = await repo.getConnection();
    try {
      await conn.beginTransaction();
      const out = await fn(conn);
      await conn.commit();
      return out;
    } catch (err) {
      try {
        await conn.rollback();
      } catch {
        /* keep the original error */
      }
      throw err;
    } finally {
      if (typeof conn.release === "function") conn.release();
    }
  }

  async function audit(conn, entry) {
    try {
      await repo.insertAudit(conn, entry);
    } catch (err) {
      if (conn) throw err;
      logger.warn("draft-templates: audit write failed", { action: entry.action, message: err.message });
    }
  }

  function checkedDefinition(definition, stage) {
    const input = definition && typeof definition === "object" ? { ...definition, stage: stage || definition.stage } : definition;
    const v = dt.validateDefinition(input);
    if (!v.ok) throw validationError(v.errors);
    return v.value;
  }

  /** Stored definition is re-validated on read; a damaged row is never applied to a draft. */
  function resolvedFromSaved(t, version) {
    const def = version ? version.definition : t.definition;
    const v = dt.validateDefinition(def);
    if (!v.ok) throw httpError(409, `Draft template #${t.id} has an unreadable stored definition; open it in Draft Templates and save it again.`, { code: "TEMPLATE_DEFINITION_INVALID" });
    return {
      ref: String(t.id),
      id: t.id,
      builtin: false,
      name: t.name,
      stage: t.stage,
      status: t.status,
      isDefault: t.isDefault,
      versionId: version ? version.id : t.currentVersionId,
      versionNo: version ? version.versionNo : t.currentVersionNo,
      sha: dt.definitionSha(v.value),
      definition: v.value
    };
  }

  /* ------------------------------- reads -------------------------------- */

  async function meta() {
    return {
      ready: await ready(),
      stages: dt.STAGE_KEYS.map((key) => ({ key, label: dt.STAGE_LABELS[key], eventType: dt.STAGE_EVENT_TYPE[key] })),
      sectionTypes: dt.SECTION_TYPE_KEYS.map((key) => ({
        key,
        label: dt.SECTION_TYPES[key].label,
        rows: dt.SECTION_TYPES[key].rows,
        columns: dt.SECTION_TYPES[key].columns,
        pairs: Boolean(dt.SECTION_TYPES[key].pairs),
        leaf: key !== "subsections"
      })),
      bindings: dt.BINDING_KEYS.map((key) => ({ key, label: dt.BINDINGS[key] })),
      limits: dt.LIMITS,
      builtinVersion: dt.BUILTIN_VERSION,
      separateFrom: "PDF Extraction Templates (/admin/template-builder) decide which fields are read from a PDF; draft templates decide how a draft is laid out."
    };
  }

  async function listTemplates(query = {}) {
    const stage = query.stage && dt.isStage(query.stage) ? query.stage : null;
    const isReady = await ready();
    const saved = isReady ? await repo.listTemplates({ stage, status: query.status || null }) : [];
    const builtins = dt.builtinTemplates().filter((b) => !stage || b.stage === stage);
    const defaults = {};
    for (const s of dt.STAGE_KEYS) {
      const t = saved.find((x) => x.stage === s && x.isDefault && x.status === "available");
      defaults[s] = t ? { ref: t.ref, name: t.name, versionNo: t.currentVersionNo } : { ref: `builtin:${s}`, name: `${dt.STAGE_LABELS[s]} (built-in)`, versionNo: null };
    }
    return {
      ready: isReady,
      defaults,
      builtins: builtins.map((b) => ({ ref: b.ref, name: b.name, stage: b.stage, builtin: true, sha: b.sha, sectionCount: b.definition.sections.length })),
      templates: saved
    };
  }

  async function getTemplate(ref) {
    const parsed = parseRef(ref);
    if (!parsed) throw httpError(400, "Invalid template reference");
    if (parsed.builtin) return { ...dt.builtinTemplate(parsed.builtin), versions: [] };
    await assertReady();
    const t = await repo.getTemplate(parsed.id);
    if (!t) throw httpError(404, "Draft template not found");
    const versions = await repo.listVersions(t.id);
    return { ...t, builtin: false, definition: t.definition, versions };
  }

  async function getVersion(id, versionId) {
    await assertReady();
    const t = await repo.getTemplate(id);
    if (!t) throw httpError(404, "Draft template not found");
    const v = await repo.getVersion(versionId);
    if (!v || v.templateId !== t.id) throw httpError(404, "Version not found for this template");
    return v;
  }

  /** Template for a reference; `versionId` pins an older immutable version. */
  async function resolve(ref, versionId = null) {
    const parsed = parseRef(ref);
    if (!parsed) throw httpError(400, "Invalid template reference");
    if (parsed.builtin) return dt.builtinTemplate(parsed.builtin);
    await assertReady();
    const t = await repo.getTemplate(parsed.id);
    if (!t) throw httpError(404, "Draft template not found");
    if (versionId != null) {
      const v = await repo.getVersion(Number(versionId));
      if (!v || v.templateId !== t.id) throw httpError(404, "Version not found for this template");
      return resolvedFromSaved(t, v);
    }
    if (!t.currentVersionId) throw httpError(409, "This template has no saved version yet");
    return resolvedFromSaved(t, null);
  }

  /** Default template for a stage: the saved default, else the built-in. */
  async function resolveForStage(stage) {
    if (!dt.isStage(stage)) throw httpError(400, "Unknown stage");
    if (await ready()) {
      const t = await repo.getDefaultForStage(stage);
      if (t && t.currentVersionId) return resolvedFromSaved(t, null);
    }
    return dt.builtinTemplate(stage);
  }

  /* ------------------------------- writes ------------------------------- */

  async function createTemplate(body, user) {
    await assertReady();
    const actor = actorOf(user);
    if (!dt.isStage(body.stage)) throw httpError(400, "Choose a stage");
    const definition = checkedDefinition(body.definition, body.stage);
    const sha = dt.definitionSha(definition);
    const id = await inTransaction(async (conn) => {
      const templateId = await repo.insertTemplate(conn, {
        templateKey: `dt-${body.stage.toLowerCase()}-${slugify(body.name)}-${now().getTime().toString(36)}`,
        name: body.name,
        description: body.description || "",
        stage: body.stage,
        basedOn: body.basedOn || null,
        actor
      });
      const versionId = await repo.insertVersion(conn, { templateId, versionNo: 1, definition, sha, changeNote: body.changeNote || "Created", actor });
      await repo.updateTemplate(conn, templateId, { expectedRowVersion: 1, currentVersionId: versionId, actor });
      await audit(conn, { templateId, versionId, action: "template.created", actor, details: { stage: body.stage, basedOn: body.basedOn || null, sha } });
      return templateId;
    });
    return getTemplate(String(id));
  }

  async function saveTemplate(id, body, user) {
    await assertReady();
    const actor = actorOf(user);
    const result = await inTransaction(async (conn) => {
      const t = await repo.lockTemplate(conn, id);
      if (!t) throw httpError(404, "Draft template not found");
      if (t.rowVersion !== body.expectedRowVersion)
        throw httpError(409, "This template was changed in another window. Reload it before saving.", { code: "STALE_TEMPLATE", rowVersion: t.rowVersion });
      if (t.status === "archived") throw httpError(409, "Restore the template before editing it", { code: "TEMPLATE_ARCHIVED" });
      let versionId;
      let sha = t.sha;
      if (body.definition !== undefined) {
        const definition = checkedDefinition(body.definition, t.stage);
        sha = dt.definitionSha(definition);
        if (sha !== t.sha) {
          const versionNo = await repo.nextVersionNo(conn, t.id);
          versionId = await repo.insertVersion(conn, { templateId: t.id, versionNo, definition, sha, changeNote: body.changeNote || null, actor });
        }
      }
      const nameChanged = body.name !== undefined && body.name !== t.name;
      const descChanged = body.description !== undefined && (body.description || "") !== (t.description || "");
      if (!versionId && !nameChanged && !descChanged) return { unchanged: true };
      const ok = await repo.updateTemplate(conn, t.id, {
        expectedRowVersion: t.rowVersion,
        name: nameChanged ? body.name : undefined,
        description: descChanged ? body.description : undefined,
        currentVersionId: versionId,
        actor
      });
      if (!ok) throw httpError(409, "This template was changed in another window. Reload it before saving.", { code: "STALE_TEMPLATE" });
      await audit(conn, { templateId: t.id, versionId: versionId || null, action: versionId ? "template.version_saved" : "template.renamed", actor, details: { sha, changeNote: body.changeNote || null } });
      return { unchanged: false, versionId: versionId || null };
    });
    return { ...(await getTemplate(String(id))), saved: result };
  }

  async function restoreVersion(id, versionId, body, user) {
    const v = await getVersion(id, versionId);
    return saveTemplate(id, { expectedRowVersion: body.expectedRowVersion, definition: v.definition, changeNote: `Restored from version ${v.versionNo}` }, user);
  }

  async function setDefault(id, body, user) {
    await assertReady();
    const actor = actorOf(user);
    await inTransaction(async (conn) => {
      const t = await repo.lockTemplate(conn, id);
      if (!t) throw httpError(404, "Draft template not found");
      if (t.rowVersion !== body.expectedRowVersion) throw httpError(409, "This template was changed in another window. Reload it.", { code: "STALE_TEMPLATE" });
      if (t.status !== "available") throw httpError(409, "An archived template cannot be the stage default", { code: "TEMPLATE_ARCHIVED" });
      if (!t.currentVersionId) throw httpError(409, "Save the template before making it the default");
      if (t.isDefault) return;
      await repo.clearDefaultForStage(conn, t.stage, actor);
      const ok = await repo.setDefault(conn, t.id, { stage: t.stage, expectedRowVersion: t.rowVersion, actor });
      if (!ok) throw httpError(409, "This template was changed in another window. Reload it.", { code: "STALE_TEMPLATE" });
      await audit(conn, { templateId: t.id, versionId: t.currentVersionId, action: "template.made_default", actor, details: { stage: t.stage } });
    });
    return getTemplate(String(id));
  }

  async function clearDefault(id, body, user) {
    await assertReady();
    const actor = actorOf(user);
    await inTransaction(async (conn) => {
      const t = await repo.lockTemplate(conn, id);
      if (!t) throw httpError(404, "Draft template not found");
      if (t.rowVersion !== body.expectedRowVersion) throw httpError(409, "This template was changed in another window. Reload it.", { code: "STALE_TEMPLATE" });
      if (!t.isDefault) return;
      const ok = await repo.clearDefault(conn, t.id, { expectedRowVersion: t.rowVersion, actor });
      if (!ok) throw httpError(409, "This template was changed in another window. Reload it.", { code: "STALE_TEMPLATE" });
      await audit(conn, { templateId: t.id, action: "template.default_cleared", actor, details: { stage: t.stage, fallsBackTo: `builtin:${t.stage}` } });
    });
    return getTemplate(String(id));
  }

  async function setArchived(id, body, user, archived) {
    await assertReady();
    const actor = actorOf(user);
    await inTransaction(async (conn) => {
      const t = await repo.lockTemplate(conn, id);
      if (!t) throw httpError(404, "Draft template not found");
      if (t.rowVersion !== body.expectedRowVersion) throw httpError(409, "This template was changed in another window. Reload it.", { code: "STALE_TEMPLATE" });
      if (archived && t.isDefault) throw httpError(409, "This template is the stage default. Make another template (or the built-in) the default first.", { code: "TEMPLATE_IS_DEFAULT" });
      const status = archived ? "archived" : "available";
      if (t.status === status) return;
      const ok = await repo.setStatus(conn, t.id, { status, expectedRowVersion: t.rowVersion, actor });
      if (!ok) throw httpError(409, "This template was changed in another window. Reload it.", { code: "STALE_TEMPLATE" });
      await audit(conn, { templateId: t.id, action: archived ? "template.archived" : "template.restored", actor });
    });
    return getTemplate(String(id));
  }

  /* ------------------------------ permanent delete ------------------------ */

  function staleTemplate(rowVersion) {
    return httpError(409, "This template was changed in another window. Reload it.", { code: "STALE_TEMPLATE", rowVersion });
  }

  function templateLabel(t) {
    return `“${t.name}” (template #${t.id})`;
  }

  /** Generator drafts that pin the template (or one version); share-locked until the transaction ends. */
  async function dependentDrafts(conn, templateId, version = null) {
    const rows = await repo.findDraftsMentioningTemplate(conn, templateId);
    return rows
      .map((r) => ({ id: r.id, title: r.title, status: r.status, via: draftTemplateReferences(r.payload, templateId, version) }))
      .filter((r) => r.via.length);
  }

  function draftsBlocker(code, lead, drafts) {
    const shown = drafts.slice(0, DEPENDENCY_LIST_MAX);
    const names = shown.map((d) => `#${d.id}${d.status === "published" ? " (published)" : ""}`).join(", ");
    const more = drafts.length > shown.length ? ` and ${drafts.length - shown.length} more` : "";
    return {
      code,
      draftCount: drafts.length,
      drafts: shown.map((d) => ({ id: d.id, title: d.title, status: d.status, via: d.via })),
      message: `${lead} Generator draft${drafts.length === 1 ? "" : "s"} ${names}${more} ${drafts.length === 1 ? "was" : "were"} laid out with it and keep${drafts.length === 1 ? "s" : ""} a reference to it.`
    };
  }

  async function templateDeletePlan(conn, t) {
    const blockers = [];
    if (t.isDefault)
      blockers.push({
        code: "TEMPLATE_IS_DEFAULT",
        message: `It is the default ${dt.STAGE_LABELS[t.stage] || t.stage} template the Generator uses. Make another template (or the built-in) the default first.`
      });
    const drafts = await dependentDrafts(conn, t.id);
    if (drafts.length) blockers.push(draftsBlocker("TEMPLATE_IN_USE", "Drafts depend on it.", drafts));
    return { blockers, canArchive: t.status !== "archived" && !t.isDefault };
  }

  async function versionDeletePlan(conn, t, v) {
    const blockers = [];
    if (v.id === t.currentVersionId)
      blockers.push({
        code: "VERSION_IS_CURRENT",
        message: `Version ${v.versionNo} is the current version — the one the Generator applies. It cannot be deleted; save or restore another version first, or delete the whole template.`
      });
    const drafts = await dependentDrafts(conn, t.id, v);
    if (drafts.length) blockers.push(draftsBlocker("VERSION_IN_USE", `Drafts are pinned to version ${v.versionNo}.`, drafts));
    return { blockers };
  }

  function templateView(t) {
    return { templateId: t.id, name: t.name, stage: t.stage, status: t.status, isDefault: t.isDefault, versionCount: t.versionCount, currentVersionNo: t.currentVersionNo, rowVersion: t.rowVersion };
  }

  function versionView(v) {
    return { versionId: v.id, versionNo: v.versionNo, sha: v.sha, changeNote: v.changeNote, createdBy: v.createdBy, createdAt: v.createdAt };
  }

  async function lockedVersionOf(conn, t, versionId) {
    const v = await repo.lockVersion(conn, versionId);
    if (!v || v.templateId !== t.id) throw httpError(404, `Version #${versionId} was not found for ${templateLabel(t)} — it may already have been deleted.`, { code: "VERSION_NOT_FOUND" });
    return v;
  }

  async function lockedTemplate(conn, id) {
    const t = await repo.lockTemplate(conn, id);
    if (!t) throw httpError(404, `Draft template #${id} was not found — it may already have been deleted.`, { code: "TEMPLATE_NOT_FOUND" });
    return t;
  }

  /** Row locks on a busy template/draft surface as a retryable conflict, not a server error. */
  async function lockedWrite(fn) {
    try {
      return await inTransaction(fn);
    } catch (err) {
      if (err && LOCK_ERROR_CODES.has(err.code)) throw httpError(409, "Another change to this template or its drafts is in progress. Try again in a moment.", { code: "TEMPLATE_BUSY" });
      throw err;
    }
  }

  function assertConfirmed(input, field, expected, what) {
    if (!input || input.confirm !== true) throw httpError(400, "Deleting needs explicit confirmation", { code: "CONFIRMATION_REQUIRED" });
    if (Number(input[field]) !== Number(expected))
      throw httpError(400, `The confirmation names ${what} #${input[field]}, not #${expected}. Nothing was deleted.`, { code: "CONFIRMATION_MISMATCH" });
  }

  /** Read-only answer for the delete dialog; deleteTemplate re-checks under lock. */
  async function getTemplateDeleteCheck(id) {
    await assertReady();
    return lockedWrite(async (conn) => {
      const t = await lockedTemplate(conn, id);
      const plan = await templateDeletePlan(conn, t);
      return { ...templateView(t), canDelete: plan.blockers.length === 0, ...plan };
    });
  }

  /**
   * Permanently delete a saved template and all of its versions in one transaction. Refused
   * while it is a stage default or any Generator draft (open or published) references it. Kept:
   * the audit trail, drafts, published pages and every other template.
   */
  async function deleteTemplate(id, input, user) {
    await assertReady();
    const actor = actorOf(user);
    assertConfirmed(input, "confirmTemplateId", id, "template");
    return lockedWrite(async (conn) => {
      const t = await lockedTemplate(conn, id);
      if (t.rowVersion !== input.expectedRowVersion) throw staleTemplate(t.rowVersion);
      const plan = await templateDeletePlan(conn, t);
      if (plan.blockers.length)
        throw httpError(409, `${templateLabel(t)} can't be permanently deleted: ${plan.blockers.map((b) => b.message).join(" ")}${plan.canArchive ? " Archive it instead to hide it from the Generator." : ""}`, {
          code: "TEMPLATE_DELETE_BLOCKED",
          blockers: plan.blockers,
          canArchive: plan.canArchive
        });
      const versions = await repo.listVersions(t.id, conn);
      const out = await repo.deleteTemplate(conn, { id: t.id, expectedRowVersion: t.rowVersion });
      if (!out.deleted) throw staleTemplate(t.rowVersion);
      await audit(conn, {
        templateId: t.id,
        action: "template.deleted",
        actor,
        details: { name: t.name, stage: t.stage, status: t.status, currentVersionNo: t.currentVersionNo, versions: versions.map((v) => ({ id: v.id, versionNo: v.versionNo, sha: v.sha })) }
      });
      return { deleted: t.id, name: t.name, stage: t.stage, versionsDeleted: out.versionsDeleted };
    });
  }

  async function getVersionDeleteCheck(id, versionId) {
    await assertReady();
    return lockedWrite(async (conn) => {
      const t = await lockedTemplate(conn, id);
      const v = await lockedVersionOf(conn, t, versionId);
      const plan = await versionDeletePlan(conn, t, v);
      return { ...templateView(t), ...versionView(v), isCurrent: v.id === t.currentVersionId, canDelete: plan.blockers.length === 0, ...plan };
    });
  }

  /**
   * Permanently delete one non-current version of a template. The template, its current
   * version, other versions and drafts stay; the template's row version moves on so another
   * window reloads before acting on the old version list.
   */
  async function deleteVersion(id, versionId, input, user) {
    await assertReady();
    const actor = actorOf(user);
    assertConfirmed(input, "confirmVersionId", versionId, "version");
    await lockedWrite(async (conn) => {
      const t = await lockedTemplate(conn, id);
      const v = await lockedVersionOf(conn, t, versionId);
      if (t.rowVersion !== input.expectedRowVersion) throw staleTemplate(t.rowVersion);
      const plan = await versionDeletePlan(conn, t, v);
      if (plan.blockers.length)
        throw httpError(409, `Version ${v.versionNo} of ${templateLabel(t)} can't be permanently deleted: ${plan.blockers.map((b) => b.message).join(" ")}`, {
          code: "VERSION_DELETE_BLOCKED",
          blockers: plan.blockers
        });
      if ((await repo.deleteVersion(conn, { templateId: t.id, versionId: v.id })) !== 1)
        throw httpError(409, "This version changed while it was being deleted. Reload and try again.", { code: "VERSION_CHANGED" });
      if (!(await repo.updateTemplate(conn, t.id, { expectedRowVersion: t.rowVersion, actor }))) throw staleTemplate(t.rowVersion);
      await audit(conn, { templateId: t.id, versionId: v.id, action: "template.version_deleted", actor, details: { name: t.name, versionNo: v.versionNo, sha: v.sha, changeNote: v.changeNote || null } });
    });
    const template = await getTemplate(String(id));
    return { ...template, deletedVersion: { id: Number(versionId), templateId: Number(id) } };
  }

  /* --------------------------- layout / preview -------------------------- */

  async function preview(body) {
    const definition = checkedDefinition(body.definition, body.definition && body.definition.stage);
    return {
      sha: dt.definitionSha(definition),
      definition,
      previewText: dt.buildPreviewText(definition),
      skeletonText: dt.buildSkeletonText(definition)
    };
  }

  async function resolveFromBody(body) {
    if (body.ref) return resolve(body.ref, body.versionId ?? null);
    if (body.stage) return resolveForStage(body.stage);
    throw httpError(400, "Choose a template or a stage");
  }

  /**
   * Template layout for the Generator editor text (no write). order: re-order into the template;
   * stage: keep the order and add the stage's missing sections / rows.
   */
  async function layout(body) {
    const text = checkText(body.text);
    const resolved = await resolveFromBody(body);
    const mode = body.mode === "stage" ? "stage" : "order";
    const out = dt.applyTemplateLayout(resolved.definition, text, {
      mode,
      addRows: body.addRows !== false,
      includeOptional: body.includeOptional
    });
    return {
      text: out.text,
      report: out.report,
      template: summaryOfResolved(resolved),
      pin: dt.templatePin(resolved, { appliedAt: now().toISOString(), mode }),
      checks: {
        emptyRows: dt.emptyTemplateRows(resolved.definition, out.text),
        placeholders: dt.unfilledPlaceholders(out.text),
        dateConflicts: dt.internalDateConflicts(out.text)
      }
    };
  }

  async function check(body) {
    const text = checkText(body.text);
    const resolved = await resolveFromBody(body);
    return {
      template: { ref: resolved.ref, name: resolved.name, versionNo: resolved.versionNo ?? null, stage: resolved.stage },
      emptyRows: dt.emptyTemplateRows(resolved.definition, text),
      placeholders: dt.unfilledPlaceholders(text),
      dateConflicts: dt.internalDateConflicts(text)
    };
  }

  /* ------------------------------ stage update ---------------------------- */

  async function stageUpdateCandidates(draftId) {
    const row = await drafts.getDraftById(draftId);
    const recruitmentId = row.recruitment_id != null ? Number(row.recruitment_id) : null;
    if (!recruitmentId) return { draftId, recruitmentId: null, candidates: [] };
    const list = await drafts.listDraftsByRecruitmentId(recruitmentId, { limit: 50 });
    return {
      draftId,
      recruitmentId,
      candidates: (list || [])
        .filter((d) => d && Number(d.id) !== Number(draftId) && String(d.status) === "draft")
        .map((d) => ({ id: Number(d.id), title: d.title || "", updatedAt: iso(d.updated_at) }))
    };
  }

  /**
   * Merge a later stage (admit card, answer key, result …) into the canonical recruitment draft:
   * same draft row, same recruitment binding. Existing facts stay; a disagreeing date keeps both
   * rows (Manual Publish waits for a person); the stage's missing sections / rows are added empty.
   */
  async function stageUpdate(body, user) {
    const actor = actorOf(user);
    const draftId = Number(body.draftId);
    const resolved = await resolveFromBody(body);
    const stage = resolved.stage;
    if (stage === dt.STAGES.NEW_VACANCY)
      throw httpError(400, "New Vacancy is the first stage. Use “Apply template” for it; stage updates are for later stages.", { code: "NOT_A_STAGE_UPDATE" });
    const baseText = body.baseText != null ? checkText(body.baseText, "baseText") : null;
    let updateText = body.updateText != null ? checkText(body.updateText, "updateText") : "";
    const sourceDraftId = body.sourceDraftId != null ? Number(body.sourceDraftId) : null;
    if (sourceDraftId != null && sourceDraftId === draftId) throw httpError(400, "Choose another draft as the source of the stage update");
    const eventType = dt.STAGE_EVENT_TYPE[stage];

    const conn = await repo.getConnection();
    let result;
    try {
      await conn.beginTransaction();
      const locked = await drafts.lockDraftForUpdate(conn, draftId);
      if (!locked) throw httpError(404, "Draft not found");
      if (String(locked.status) !== "draft") throw httpError(409, "This draft is already published history. Open the recruitment's current draft.", { code: "DRAFT_NOT_OPEN" });
      const recruitmentId = locked.recruitment_id != null ? Number(locked.recruitment_id) : null;
      if (!recruitmentId)
        throw httpError(409, "Bind this draft to its recruitment first (Recruitment selector in the Generator or in Draft Review). A stage update never creates a recruitment.", {
          code: "STAGE_UPDATE_NEEDS_RECRUITMENT"
        });
      // The template stage is layout only: the draft must already be bound to a stage event of the
      // matching type (started from Recruitment Detail), and that event must still be open.
      const eventId = locked.recruitment_event_id != null ? Number(locked.recruitment_event_id) : null;
      const allowedTypes = TEMPLATE_STAGE_EVENT_TYPES[stage] || [eventType];
      if (!eventId)
        throw httpError(
          409,
          `This draft has no ${dt.STAGE_LABELS[stage] || stage} stage event. Start the stage from Recruitment Detail → Add Stage (it creates the stage and its update draft), then apply the template there. A template never creates a stage.`,
          { code: "STAGE_UPDATE_NEEDS_EVENT", recruitmentId }
        );
      const event = await lockEvent(conn, eventId);
      if (
        !event ||
        Number(event.recruitment_id) !== recruitmentId ||
        !allowedTypes.includes(String(event.event_type)) ||
        !["pending", "active"].includes(String(event.status))
      )
        throw httpError(
          409,
          event && Number(event.recruitment_id) === recruitmentId && allowedTypes.includes(String(event.event_type))
            ? `The draft's stage event #${eventId} is ${event.status}; open the current update from Recruitment Detail.`
            : `The ${dt.STAGE_LABELS[stage] || stage} template does not match the draft's stage event #${eventId}${event ? ` (${String(event.event_type).replace(/_/g, " ")})` : ""}. Use the template of that stage, or start the ${dt.STAGE_LABELS[stage] || stage} stage from Recruitment Detail.`,
          { code: "STAGE_UPDATE_EVENT_MISMATCH", recruitmentId, eventId }
        );
      if (body.expectedUpdatedAt && iso(locked.updated_at) !== iso(body.expectedUpdatedAt))
        throw httpError(409, "This draft was saved in another window. Reload it before applying the stage update.", { code: "STALE_DRAFT", updatedAt: iso(locked.updated_at) });
      if (sourceDraftId != null) {
        const source = await drafts.getDraftById(sourceDraftId);
        if (Number(source.recruitment_id) !== recruitmentId)
          throw httpError(409, `Draft #${sourceDraftId} belongs to another recruitment; only drafts of recruitment #${recruitmentId} can be merged here.`, {
            code: "SOURCE_DRAFT_OTHER_RECRUITMENT"
          });
        updateText = draftBody(source.payload);
        if (!updateText.trim()) throw httpError(400, `Draft #${sourceDraftId} has no content to merge`);
      }

      const base = baseText != null ? baseText : draftBody(locked.payload);
      const layoutOptions = { mode: "stage", addRows: body.addRows !== false };
      // Stage sections / rows first, so the update fills them where the template places them.
      const pre = dt.applyTemplateLayout(resolved.definition, base, layoutOptions);
      let merged = pre.text;
      let mergeConflicts = [];
      let filteredOut = [];
      if (updateText.trim()) {
        const m = mergeStructuredPublisherDocuments(pre.text, updateText, { eventType });
        merged = dt.dropFilledPlaceholders(dt.restoreEmptySections(pre.text, m.text || pre.text));
        mergeConflicts = m.conflicts || [];
        filteredOut = m.filteredOut || [];
      }
      const laid = dt.applyTemplateLayout(resolved.definition, merged, layoutOptions);
      const finalSections = dt.parseDraftSections(laid.text).sections;
      const stillEmpty = (title) => finalSections.some((s) => s.title === title && !s.body.trim());
      const unfilled = dt.unfilledPlaceholders(laid.text);
      laid.report = {
        ...laid.report,
        added: [...pre.report.added.filter((a) => stillEmpty(a.title)), ...laid.report.added],
        addedRows: [...pre.report.addedRows, ...laid.report.addedRows]
          .map((r) => ({ ...r, labels: r.labels.filter((l) => unfilled.some((u) => u.title === r.title && u.label === l)) }))
          .filter((r) => r.labels.length)
      };
      const conflicts = dt.internalDateConflicts(laid.text);
      const at = now().toISOString();
      const entry = {
        at,
        actor,
        stage,
        ref: resolved.ref,
        versionId: resolved.versionId ?? null,
        versionNo: resolved.versionNo ?? null,
        sha: resolved.sha,
        sourceDraftId,
        merged: Boolean(updateText.trim()),
        addedSections: laid.report.added.map((a) => a.title),
        addedRows: laid.report.addedRows.flatMap((r) => r.labels.map((l) => `${r.title}: ${l}`)),
        conflicts: conflicts.map((c) => ({ fact: c.fact, title: c.title, rows: c.rows.slice(0, 6) })),
        ignoredSections: filteredOut
      };
      const payload = { ...locked.payload, data: laid.text, draftTemplate: dt.templatePin(resolved, { appliedAt: at, mode: "stage" }) };
      delete payload.content;
      delete payload.text;
      // Re-derived by the save so an automated conversion status is not read as current.
      if (draftBody(locked.payload) !== laid.text) delete payload.conversionReview;
      const previous = dt.stageUpdatesOf(locked.payload);
      await drafts.writeTemplateDraftState(conn, locked, {
        payload,
        serverOwnedMeta: { draftTemplateStageUpdates: [...previous, entry].slice(-STAGE_UPDATES_KEPT) }
      });
      if (await ready()) {
        await repo.insertAudit(conn, {
          templateId: resolved.id ?? null,
          versionId: resolved.versionId ?? null,
          draftId,
          action: "draft.stage_update",
          actor,
          details: { stage, ref: resolved.ref, sourceDraftId, merged: entry.merged, conflicts: conflicts.length, addedSections: entry.addedSections }
        });
      }
      await conn.commit();
      result = { entry, laid, conflicts, mergeConflicts, recruitmentId };
    } catch (err) {
      try {
        await conn.rollback();
      } catch {
        /* keep the original error */
      }
      throw err;
    } finally {
      if (typeof conn.release === "function") conn.release();
    }
    const saved = await drafts.getDraftById(draftId);
    return {
      draftId,
      recruitmentId: result.recruitmentId,
      text: draftBody(saved.payload),
      updatedAt: iso(saved.updated_at),
      report: result.laid.report,
      conflicts: result.conflicts,
      mergeConflicts: result.mergeConflicts.length,
      publishBlocked: result.conflicts.length > 0,
      pin: saved.payload.draftTemplate || null,
      entry: result.entry
    };
  }

  async function listAudit(query = {}) {
    await assertReady();
    return repo.listAudit({ templateId: query.templateId, draftId: query.draftId, limit: query.limit });
  }

  return {
    ready,
    meta,
    listTemplates,
    getTemplate,
    getVersion,
    resolve,
    resolveForStage,
    createTemplate,
    saveTemplate,
    restoreVersion,
    setDefault,
    clearDefault,
    archive: (id, body, user) => setArchived(id, body, user, true),
    unarchive: (id, body, user) => setArchived(id, body, user, false),
    getTemplateDeleteCheck,
    deleteTemplate,
    getVersionDeleteCheck,
    deleteVersion,
    preview,
    layout,
    check,
    stageUpdateCandidates,
    stageUpdate,
    listAudit
  };
}

let singleton = null;
function getDraftTemplateService() {
  if (!singleton) singleton = createDraftTemplateService();
  return singleton;
}

/**
 * Presentation layout for a classified document type, for drafts built from verified PDF facts.
 * Never fails a draft: on any error the built-in presentation order is used.
 */
async function draftLayoutForDocumentType(documentType, service = getDraftTemplateService()) {
  const stage = dt.stageForDocumentType(documentType);
  if (!stage) return null;
  try {
    const resolved = await service.resolveForStage(stage);
    return { layout: dt.presentationLayout(resolved), pin: dt.templatePin(resolved, { appliedAt: new Date().toISOString(), mode: "facts" }) };
  } catch (err) {
    logger.warn("draft-templates: layout unavailable, built-in order used", { stage, message: err && err.message });
    return null;
  }
}

/**
 * Layout for a Template Builder draft. A draft that already has a pin is re-rendered with that
 * pinned version (a later template edit never changes it); a new draft uses the stage default.
 */
async function draftLayoutForTemplateDraft({ documentType, family, pin } = {}, service = getDraftTemplateService()) {
  if (pin && pin.ref) {
    try {
      const resolved = await service.resolve(pin.ref, pin.versionId ?? null);
      return { layout: dt.presentationLayout(resolved), pin };
    } catch (err) {
      logger.warn("draft-templates: pinned layout unavailable, built-in order used", { ref: pin.ref, message: err && err.message });
      return null;
    }
  }
  return (await draftLayoutForDocumentType(documentType, service)) || (family ? draftLayoutForDocumentType(family, service) : null);
}

module.exports = {
  createDraftTemplateService,
  draftTemplateReferences,
  getDraftTemplateService,
  draftLayoutForDocumentType,
  draftLayoutForTemplateDraft
};
