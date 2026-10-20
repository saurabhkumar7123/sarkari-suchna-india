"use strict";

/**
 * Template Builder service: templates + versions, template tests, Generator PDF preview runs,
 * field corrections, recruitment association, draft creation into the existing Generator
 * draft + Review Queue workflow, source-profile suggestions, audit.
 *
 * Never publishes, never creates a recruitment, never fetches a URL, never calls an AI
 * provider unless TEMPLATE_BUILDER_AI_ASSIST=true and a local provider is configured.
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const logger = require("../utils/logger");
const tb = require("../lib/recruitment/templateBuilder");
const { presentTemplateResult } = require("../lib/recruitment/draftPresentation");
const { buildReviewNotesBasis, reviewNotesStatusFor, bodyFingerprint } = require("../lib/recruitment/reviewNotesFreshness");
const { DOCUMENT_TYPES } = require("../lib/recruitment/documentIntelligence/documentClassifier");
const { MAX_EXTRACT_BYTES } = require("../config/pdfExtractLimits");

const FIELD_STATES = tb.FIELD_STATES;
const MAX_LIST_ROWS = 40;
const MAX_VALUE_CHARS = 2000;
/** Earlier bodies kept when a confirmed re-render replaced manual edits. */
const REPLACED_BODIES_MAX = 3;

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
      .slice(0, 60) || "template"
  );
}

function sanitizeName(name) {
  return String(name || "sample.pdf")
    .replace(/[^\p{L}\p{N}._ -]/gu, "_")
    .slice(0, 200);
}

function isoToday() {
  return new Date().toISOString();
}

/* ------------------------------------------------------------------ */
/* Private sample storage (never public, sha256-addressed)              */
/* ------------------------------------------------------------------ */

function createSampleStore(root) {
  const base =
    root || path.join(require("../config/storagePaths").storageRoot, "private", "template-samples");
  const file = (sha) => {
    if (!/^[a-f0-9]{64}$/.test(String(sha))) throw httpError(400, "Invalid sample id");
    return path.join(base, `${sha}.pdf`);
  };
  return {
    async save(sha, buffer) {
      await fs.promises.mkdir(base, { recursive: true });
      try {
        await fs.promises.writeFile(file(sha), buffer, { flag: "wx" });
      } catch (err) {
        if (err.code !== "EEXIST") throw err;
      }
    },
    async read(sha) {
      return fs.promises.readFile(file(sha));
    },
    async exists(sha) {
      try {
        await fs.promises.access(file(sha));
        return true;
      } catch {
        return false;
      }
    }
  };
}

/** Uploaded temp file → verified PDF buffer + sha256. The caller unlinks the temp file. */
async function readUploadedPdf(file) {
  if (!file || !file.path) throw httpError(400, "Choose a PDF file first");
  const buffer = await fs.promises.readFile(file.path);
  if (!buffer.length) throw httpError(400, "The PDF file is empty");
  if (buffer.length > MAX_EXTRACT_BYTES)
    throw httpError(413, "The PDF is larger than the extraction limit");
  if (buffer.subarray(0, 5).toString("latin1") !== "%PDF-")
    throw httpError(400, "The file is not a valid PDF (signature check failed)");
  const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");
  return { buffer, sha256, name: sanitizeName(file.originalname), bytes: buffer.length };
}

/** Extractor output reduced to what the analysis and the page viewer need. */
function compactExtraction(ex) {
  return {
    pages: (ex.pages || []).map((p) => ({
      page_number: p.page_number,
      text: String(p.text || ""),
      headings: p.headings || [],
      tables: p.tables || [],
      links: p.links || [],
      quality: p.quality || null
    })),
    links: ex.links || [],
    documentKind: ex.documentKind || null,
    pageCount: ex.pageCount || (ex.pages || []).length,
    ocrUsed: Boolean(ex.ocrUsed),
    ocrPages: ex.ocrPages || [],
    extractionQuality: ex.extractionQuality || null,
    extractionNote: ex.extractionNote || null
  };
}

/** A failed extraction is still a reviewable run (manual entry), never a silent drop. */
function failedExtraction(err) {
  const quality =
    err && err.extractionQuality
      ? err.extractionQuality
      : {
          status: "BLOCKED",
          code: (err && err.code) || "EXTRACTION_FAILED",
          lowConfidence: true,
          confidence: "none"
        };
  return {
    pages: [],
    links: [],
    documentKind: "unknown",
    pageCount: 0,
    ocrUsed: false,
    ocrPages: [],
    extractionQuality: { ...quality, status: "BLOCKED", lowConfidence: true },
    extractionNote: `${(err && err.code) || "EXTRACTION_FAILED"}: ${String((err && err.message) || "PDF could not be read").slice(0, 300)}`,
    failed: true
  };
}

const VALID_DOCUMENT_TYPES = Object.freeze(new Set(Object.values(DOCUMENT_TYPES)));

function emptyCorrections() {
  return {
    fields: {},
    mappingHints: {},
    extractionAcknowledgement: null,
    duplicateConfirmation: null
  };
}

function normalizeCorrections(c) {
  const base = emptyCorrections();
  if (!c || typeof c !== "object") return base;
  return {
    fields: c.fields && typeof c.fields === "object" ? c.fields : {},
    mappingHints: c.mappingHints && typeof c.mappingHints === "object" ? c.mappingHints : {},
    extractionAcknowledgement: c.extractionAcknowledgement || null,
    duplicateConfirmation: c.duplicateConfirmation || null
  };
}

/** Event type for the Review Queue row (validated list in lib/recruitment/reviewQueue). */
function reviewEventType(result) {
  const ev = result && result.eventType;
  const allowed = new Set([
    "notification",
    "short_notification",
    "correction",
    "exam_date",
    "city_intimation",
    "admit_card",
    "answer_key",
    "objection",
    "result",
    "final_result",
    "dv",
    "medical",
    "joining"
  ]);
  if (ev && allowed.has(ev)) return ev;
  const byFamily = {
    NEW_RECRUITMENT: "notification",
    CORRIGENDUM: "correction",
    APPLICATION_UPDATE: "correction",
    ADMIT_CARD: "admit_card",
    ANSWER_KEY: "answer_key",
    RESULT: "result",
    FINAL_RESULT: "final_result",
    VACANCY_UPDATE: "correction"
  };
  return byFamily[result && result.classification && result.classification.family] || "unknown";
}

/** Review Queue state label for a template draft (distinguishes the agreed review states). */
function reviewStateOf(result) {
  if (result.configurationError) return "configuration_error";
  if (result.duplicate && result.duplicate.isDuplicate) return "duplicate_notice";
  if (!result.extraction.reliable) return "extraction_failure";
  if (result.matching && result.matching.blocksPublication)
    return "unresolved_recruitment_association";
  if (result.summary.unresolvedRequired.length) return "unresolved_fields";
  return "ready_for_review";
}

function ddmmyyyy(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ""));
  return m ? `${m[3]}/${m[2]}/${m[1]}` : null;
}

/** Field states stored in the draft (compact; enough to recompute the publish gate). */
function compactFields(fields) {
  return fields.map((f) => ({
    key: f.key,
    label: f.label,
    type: f.type,
    requirement: f.requirement,
    requiredGroup: f.requiredGroup,
    enabled: f.enabled,
    source: f.source,
    sourceKey: f.sourceKey,
    custom: f.custom,
    state: f.state,
    autoState: f.autoState,
    value: f.type === "table" ? null : f.value,
    page: f.page,
    evidence: f.evidence,
    method: f.method,
    typeErrors: f.typeErrors,
    warnings: (f.warnings || []).slice(0, 5),
    includeInDraft: f.includeInDraft,
    correction: f.correction
      ? {
          action: f.correction.action,
          by: f.correction.by,
          at: f.correction.at,
          reason: f.correction.reason || null,
          note: f.correction.note || null
        }
      : null
  }));
}

function createTemplateBuilderService(deps = {}) {
  const repo = deps.repo || require("../repositories/templateBuilder.repository");
  const extractPdf =
    deps.extractPdf ||
    ((buffer) => require("./pdfGeneratorExtract.service").extractGeneratorPdfText(buffer));
  const lookupCandidates =
    deps.lookupCandidates ||
    ((notice) => {
      const svc = require("./recruitmentCandidateLookup.service");
      return typeof svc.lookupRecruitmentCandidatesByIdentity === "function"
        ? svc.lookupRecruitmentCandidatesByIdentity(notice)
        : [];
    });
  const loadExistingFacts =
    deps.loadExistingFacts ||
    (async (recruitmentId) => {
      const row = await require("../repositories/recruitment.repository").getRecruitmentById(
        recruitmentId
      );
      const facts = row && row.metadata && row.metadata.verifiedFacts;
      return facts && typeof facts === "object" ? facts : null;
    });
  const drafts = deps.generatorDraftService || require("./generatorDraft.service");
  const reviews = deps.recruitmentReviewService || require("./recruitmentReview.service");
  const recruitments =
    deps.recruitmentRepository || require("../repositories/recruitment.repository");
  const samples = deps.sampleStore || createSampleStore();
  const ai = deps.ai || (() => tb.templateBuilderAi());

  async function assertReady() {
    if (!(await repo.tablesReady())) {
      throw httpError(
        503,
        "Template Builder tables are missing. Apply db/migrations/2026-10-18-template-builder.sql locally (npm run migrate:template-builder:local).",
        { code: "TEMPLATE_BUILDER_NOT_MIGRATED" }
      );
    }
  }

  async function audit(conn, entry) {
    try {
      await repo.insertAudit(conn, entry);
    } catch (err) {
      if (conn) throw err;
      logger.warn("template-builder: audit write failed", {
        action: entry.action,
        message: err.message
      });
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
      await conn.rollback().catch(() => {});
      if (err && err.code === "ER_DUP_ENTRY") {
        throw httpError(
          409,
          "Another template already holds this active scope or key. Reload and try again.",
          { code: "CONFLICT" }
        );
      }
      throw err;
    } finally {
      conn.release();
    }
  }

  /* -------------------------------- meta -------------------------------- */

  async function meta() {
    const flags = require("../config/automationFlags");
    return {
      families: tb.DOCUMENT_FAMILIES.map((f) => ({
        key: f.key,
        label: f.label,
        documentTypes: f.documentTypes
      })),
      documentTypes: [...VALID_DOCUMENT_TYPES].filter((t) => tb.familyForDocumentType(t)),
      fieldTypes: tb.FIELD_TYPES,
      fieldSources: tb.FIELD_SOURCES,
      registry: Object.values(tb.FIELD_REGISTRY).map((e) => ({
        key: e.key,
        label: e.label,
        type: e.type,
        source: e.source,
        section: e.section,
        families: e.families,
        aliases: e.aliases,
        hint: e.hint
      })),
      exceptionReasons: tb.EXCEPTION_REASONS,
      fieldStates: Object.values(FIELD_STATES),
      aiAssist: ai().status,
      automation: {
        dormant: flags.isAutomationDormant(),
        autoPublishBlocked: flags.isAutoPublishBlocked(),
        botIntegration: "dormant — manual Process/Confirm only"
      },
      tablesReady: await repo.tablesReady(),
      limits: { maxPdfBytes: MAX_EXTRACT_BYTES, maxFields: tb.MAX_FIELDS }
    };
  }

  /* ------------------------------ templates ----------------------------- */

  function systemList(filters = {}) {
    return Object.values(tb.SYSTEM_TEMPLATES)
      .filter(
        (t) =>
          (!filters.family || t.documentFamily === filters.family) &&
          (!filters.scope || filters.scope === "universal") &&
          (!filters.status || filters.status === "active")
      )
      .filter(
        (t) =>
          !filters.search ||
          `${t.name} ${t.templateKey}`.toLowerCase().includes(String(filters.search).toLowerCase())
      )
      .map((t) => ({
        ref: t.ref,
        id: null,
        system: true,
        name: t.name,
        templateKey: t.templateKey,
        documentFamily: t.documentFamily,
        scope: t.scope,
        sourceName: null,
        sourceHost: null,
        status: "active",
        activeVersionNo: 1,
        versionLabel: t.version.label,
        fieldCount: t.version.definition.fields.length,
        lastTest: null,
        updatedAt: null
      }));
  }

  async function listTemplates(query = {}) {
    const ready = await repo.tablesReady();
    const db = ready
      ? await repo.listTemplates(query)
      : { data: [], pagination: { page: 1, limit: 25, total: 0 } };
    const activeUniversal = new Set(
      db.data
        .filter((t) => t.status === "active" && t.scope === "universal")
        .map((t) => t.documentFamily)
    );
    const system =
      query.includeSystem === "false" || query.includeSystem === false
        ? []
        : systemList(query).map((t) => ({
            ...t,
            overriddenByActiveUniversal: activeUniversal.has(t.documentFamily)
          }));
    return { system, templates: db.data, pagination: db.pagination, tablesReady: ready };
  }

  async function resolveTemplateRef(ref) {
    const s = String(ref || "");
    if (s.startsWith("system:")) {
      const t = tb.systemTemplateFor(s.slice(7));
      if (!t) throw httpError(404, "Built-in template not found");
      return t;
    }
    const id = parseInt(s.replace(/^db:/, ""), 10);
    if (!Number.isInteger(id) || id <= 0) throw httpError(400, "Invalid template reference");
    await assertReady();
    const t = await repo.getTemplate(id);
    if (!t) throw httpError(404, "Template not found");
    return t;
  }

  async function templateWithVersion(t, versionId) {
    if (t.system) return t;
    const versions = await repo.listVersions(t.id);
    const v = versionId
      ? versions.find((x) => x.id === Number(versionId))
      : versions.find((x) => x.id === t.activeVersionId) || versions[0];
    if (!v) throw httpError(404, "Template version not found");
    return {
      ...t,
      version: {
        id: v.id,
        versionNo: v.versionNo,
        state: v.state,
        definition: v.definition,
        definitionSha: v.definitionSha,
        label: `v${v.versionNo}`
      }
    };
  }

  async function getTemplate(ref) {
    const t = await resolveTemplateRef(ref);
    if (t.system)
      return {
        template: { ...t, system: true },
        versions: [{ ...t.version, state: "active" }],
        tests: [],
        audit: []
      };
    const [versions, tests, auditRows] = await Promise.all([
      repo.listVersions(t.id),
      repo.listRuns({ templateId: t.id, purpose: "template_test", limit: 25 }),
      repo.listAudit({ templateId: t.id, limit: 50 })
    ]);
    return { template: t, versions, tests, audit: auditRows };
  }

  async function sourceForProfile(sourceUrl) {
    const source = tb.resolveSourceIdentity({
      sourceUrl,
      monitoredSites: await repo.listMonitoredSites()
    });
    if (!source.authorized) {
      throw httpError(
        400,
        `Source profiles can only be created for a configured official source (${source.reason}). Add the source in Monitoring first; a URL typed here is not trusted on its own.`,
        { code: "SOURCE_NOT_AUTHORIZED" }
      );
    }
    return source;
  }

  async function baseDefinition(basedOn, family) {
    if (basedOn) {
      const t = await templateWithVersion(await resolveTemplateRef(basedOn));
      if (t.documentFamily !== family)
        throw httpError(400, `Base template is for ${t.documentFamily}, not ${family}`);
      return {
        definition: JSON.parse(JSON.stringify(t.version.definition)),
        basedOn: t.system ? t.ref : `${t.ref}@v${t.version.versionNo}`
      };
    }
    const sys = tb.systemTemplateFor(family);
    if (!sys) throw httpError(400, `Unknown document family ${family}`);
    return { definition: JSON.parse(JSON.stringify(sys.version.definition)), basedOn: sys.ref };
  }

  async function createTemplate(input, user) {
    await assertReady();
    const actor = actorOf(user);
    const family = input.documentFamily;
    if (!tb.DOCUMENT_FAMILIES.some((f) => f.key === family))
      throw httpError(400, "Unknown document family");
    let source = { host: null, authorized: false, monitoredSiteId: null };
    if (input.scope === tb.SCOPES.SOURCE_PROFILE) source = await sourceForProfile(input.sourceUrl);
    const base = await baseDefinition(input.basedOn || null, family);
    const definitionInput = input.definition || base.definition;
    const checked = tb.validateDefinition(definitionInput);
    if (!checked.ok)
      throw httpError(400, "Template definition is invalid", { errors: checked.errors });
    const sha = tb.definitionHash(checked.value);
    const id = await inTransaction(async (conn) => {
      const templateId = await repo.insertTemplate(conn, {
        templateKey: `${slugify(input.name)}-${crypto.randomBytes(3).toString("hex")}`,
        name: input.name,
        documentFamily: family,
        scope: input.scope,
        sourceName: input.sourceName || source.siteName || null,
        sourceUrl: input.scope === tb.SCOPES.SOURCE_PROFILE ? input.sourceUrl : null,
        sourceHost: source.host,
        monitoredSiteId: source.monitoredSiteId,
        duplicatedFrom: input.duplicatedFrom || base.basedOn,
        actor
      });
      const versionId = await repo.insertVersion(conn, {
        templateId,
        versionNo: 1,
        definition: checked.value,
        definitionSha: sha,
        basedOn: base.basedOn,
        changeNote: input.changeNote || "Initial draft",
        actor
      });
      await audit(conn, {
        entity: "template",
        entityId: templateId,
        templateId,
        action: input.duplicatedFrom ? "template.duplicated" : "template.created",
        actor,
        details: {
          name: input.name,
          family,
          scope: input.scope,
          sourceHost: source.host,
          basedOn: base.basedOn,
          versionId
        }
      });
      return templateId;
    });
    return getTemplate(`db:${id}`);
  }

  async function duplicateTemplate(ref, input, user) {
    const src = await templateWithVersion(await resolveTemplateRef(ref), input.versionId);
    return createTemplate(
      {
        name: input.name || `${src.name} (copy)`,
        documentFamily: src.documentFamily,
        scope: input.scope || (src.system ? "universal" : src.scope),
        sourceUrl: input.sourceUrl || src.sourceUrl || null,
        sourceName: input.sourceName || src.sourceName || null,
        definition: src.version.definition,
        duplicatedFrom: src.system ? src.ref : `${src.ref}@v${src.version.versionNo}`,
        changeNote: `Duplicated from ${src.name}`
      },
      user
    );
  }

  async function updateTemplateMeta(id, input, user) {
    await assertReady();
    const actor = actorOf(user);
    return inTransaction(async (conn) => {
      const t = await repo.lockTemplate(conn, id);
      if (!t) throw httpError(404, "Template not found");
      let source = {
        host: t.sourceHost,
        monitoredSiteId: t.monitoredSiteId,
        siteName: t.sourceName
      };
      if (
        t.scope === tb.SCOPES.SOURCE_PROFILE &&
        input.sourceUrl &&
        input.sourceUrl !== t.sourceUrl
      ) {
        if (t.status === "active")
          throw httpError(409, "Disable the profile before changing its source");
        source = await sourceForProfile(input.sourceUrl);
      }
      const ok = await repo.updateTemplateMeta(
        conn,
        id,
        {
          name: input.name || t.name,
          sourceName: input.sourceName != null ? input.sourceName : t.sourceName,
          sourceUrl: t.scope === tb.SCOPES.SOURCE_PROFILE ? input.sourceUrl || t.sourceUrl : null,
          sourceHost: source.host,
          monitoredSiteId: source.monitoredSiteId,
          actor
        },
        input.rowVersion
      );
      if (!ok)
        throw httpError(409, "The template was changed by someone else. Reload and try again.", {
          code: "STALE_ROW_VERSION"
        });
      await audit(conn, {
        entity: "template",
        entityId: id,
        templateId: id,
        action: "template.updated",
        actor,
        details: { name: input.name, sourceName: input.sourceName }
      });
      return true;
    }).then(() => getTemplate(`db:${id}`));
  }

  /** Save the editable draft version (creating one from the latest version when none exists). */
  async function saveDraftVersion(id, input, user) {
    await assertReady();
    const actor = actorOf(user);
    const checked = tb.validateDefinition(input.definition);
    if (!checked.ok)
      throw httpError(400, "Template definition is invalid", { errors: checked.errors });
    const sha = tb.definitionHash(checked.value);
    const versionId = await inTransaction(async (conn) => {
      const t = await repo.lockTemplate(conn, id);
      if (!t) throw httpError(404, "Template not found");
      const draft = await repo.findDraftVersion(conn, id);
      if (draft) {
        if (input.versionId && Number(input.versionId) !== draft.id)
          throw httpError(409, "A newer draft version exists. Reload before saving.", {
            code: "STALE_VERSION"
          });
        await repo.updateDraftVersion(conn, draft.id, {
          definition: checked.value,
          definitionSha: sha,
          changeNote: input.changeNote || draft.changeNote
        });
        await repo.touchTemplate(conn, id, actor);
        await audit(conn, {
          entity: "version",
          entityId: draft.id,
          templateId: id,
          action: "version.draft_saved",
          actor,
          details: {
            versionNo: draft.versionNo,
            definitionSha: sha,
            diff: tb.diffDefinitions(draft.definition, checked.value)
          }
        });
        return draft.id;
      }
      const versionNo = await repo.nextVersionNo(conn, id);
      const prev = t.activeVersionId ? await repo.getVersion(t.activeVersionId, conn) : null;
      const newId = await repo.insertVersion(conn, {
        templateId: id,
        versionNo,
        definition: checked.value,
        definitionSha: sha,
        basedOn: prev ? `db:${id}@v${prev.versionNo}` : null,
        changeNote: input.changeNote || null,
        actor
      });
      await repo.touchTemplate(conn, id, actor);
      await audit(conn, {
        entity: "version",
        entityId: newId,
        templateId: id,
        action: "version.created",
        actor,
        details: {
          versionNo,
          definitionSha: sha,
          diff: prev ? tb.diffDefinitions(prev.definition, checked.value) : null
        }
      });
      return newId;
    });
    const out = await getTemplate(`db:${id}`);
    return { ...out, savedVersionId: versionId };
  }

  async function compareVersions(id, fromVersionId, toVersionId) {
    await assertReady();
    const [a, b] = await Promise.all([
      repo.getVersion(fromVersionId),
      repo.getVersion(toVersionId)
    ]);
    if (!a || !b || a.templateId !== Number(id) || b.templateId !== Number(id))
      throw httpError(404, "Version not found for this template");
    return {
      from: { id: a.id, versionNo: a.versionNo, state: a.state },
      to: { id: b.id, versionNo: b.versionNo, state: b.state },
      diff: tb.diffDefinitions(a.definition, b.definition)
    };
  }

  async function activateVersion(id, input, user) {
    await assertReady();
    const actor = actorOf(user);
    if (input.confirm !== true)
      throw httpError(400, "Activation needs explicit confirmation", {
        code: "CONFIRMATION_REQUIRED"
      });
    await inTransaction(async (conn) => {
      const t = await repo.lockTemplate(conn, id);
      if (!t) throw httpError(404, "Template not found");
      const expected =
        input.expectedActiveVersionId == null ? null : Number(input.expectedActiveVersionId);
      if ((t.activeVersionId || null) !== expected) {
        throw httpError(
          409,
          `The active version changed (now ${t.activeVersionId ? `#${t.activeVersionId}` : "none"}). Reload and confirm again — an active template is never replaced silently.`,
          { code: "ACTIVE_VERSION_CHANGED" }
        );
      }
      const v = await repo.lockVersion(conn, input.versionId);
      if (!v || v.templateId !== Number(id))
        throw httpError(404, "Version not found for this template");
      if (v.id === t.activeVersionId && t.status === "active")
        throw httpError(409, "This version is already active");
      if (!v.lastTestRunId)
        throw httpError(409, "Test this exact version against a sample PDF before activating it", {
          code: "TEST_REQUIRED"
        });
      const run = await repo.getRun(v.lastTestRunId, { withPayload: false });
      if (!run || run.definitionSha !== v.definitionSha || run.versionId !== v.id)
        throw httpError(409, "The last test does not match the current definition; test again", {
          code: "TEST_STALE"
        });
      if (!run.activationEligible)
        throw httpError(
          409,
          "The last test did not pass the activation checks; see the test result",
          { code: "TEST_NOT_ELIGIBLE" }
        );
      const scopeKey = tb.activeScopeKey({
        scope: t.scope,
        documentFamily: t.documentFamily,
        sourceHost: t.sourceHost
      });
      const holder = await repo.findActiveByScopeKey(conn, scopeKey);
      if (holder && holder.id !== t.id) {
        throw httpError(
          409,
          `"${holder.name}" is already active for this scope. Disable it first — two active templates for one scope are not allowed.`,
          { code: "SCOPE_ALREADY_ACTIVE", holderId: holder.id }
        );
      }
      if (t.scope === tb.SCOPES.SOURCE_PROFILE) {
        const source = tb.resolveSourceIdentity({
          sourceUrl: t.sourceUrl,
          monitoredSites: await repo.listMonitoredSites()
        });
        if (!source.authorized)
          throw httpError(409, "The profile's source is no longer a configured official source", {
            code: "SOURCE_NOT_AUTHORIZED"
          });
      }
      if (t.activeVersionId)
        await repo.setVersionState(conn, t.activeVersionId, "superseded", {
          fromStates: ["active"]
        });
      const moved = await repo.setVersionState(conn, v.id, "active", {
        actor,
        fromStates: ["draft", "superseded", "retired"]
      });
      if (!moved) throw httpError(409, "Version state changed concurrently; reload");
      await repo.setTemplateActive(conn, id, { versionId: v.id, scopeKey, actor });
      await audit(conn, {
        entity: "version",
        entityId: v.id,
        templateId: id,
        action: "version.activated",
        actor,
        details: {
          versionNo: v.versionNo,
          previousActiveVersionId: t.activeVersionId || null,
          testRunId: run.id,
          note: input.note || null
        }
      });
    });
    return getTemplate(`db:${id}`);
  }

  async function disableTemplate(id, input, user) {
    await assertReady();
    const actor = actorOf(user);
    if (input.confirm !== true)
      throw httpError(400, "Disabling needs explicit confirmation", {
        code: "CONFIRMATION_REQUIRED"
      });
    await inTransaction(async (conn) => {
      const t = await repo.lockTemplate(conn, id);
      if (!t) throw httpError(404, "Template not found");
      if (t.status !== "active") throw httpError(409, "Only an active template can be disabled");
      if (t.activeVersionId)
        await repo.setVersionState(conn, t.activeVersionId, "retired", { fromStates: ["active"] });
      await repo.setTemplateDisabled(conn, id, actor);
      await audit(conn, {
        entity: "template",
        entityId: id,
        templateId: id,
        action: "template.disabled",
        actor,
        details: { versionId: t.activeVersionId, note: input.note || null }
      });
    });
    return getTemplate(`db:${id}`);
  }

  /* --------------------------- extraction core -------------------------- */

  /** Live drafts (and monitoring updates) produced from the same PDF bytes, with their context. */
  async function findDuplicateSources(sampleSha256, runId) {
    const [draftRuns, updateIds] = await Promise.all([
      repo.findDraftRunsBySample(sampleSha256, runId),
      repo.findUpdatesByDocumentHash(sampleSha256)
    ]);
    const found = [];
    const seen = new Set();
    for (const r of draftRuns) {
      if (seen.has(r.draftId)) continue;
      seen.add(r.draftId);
      let d;
      try {
        d = await drafts.getDraftById(r.draftId);
      } catch (err) {
        if (err && err.statusCode === 404) continue; // deleted draft: not a duplicate
        throw err;
      }
      if (!d) continue;
      found.push({
        ...r,
        draftStatus: d.status,
        recruitmentId: d.recruitment_id != null ? Number(d.recruitment_id) : null
      });
    }
    return { drafts: found, updateIds };
  }

  async function detectDuplicate(sampleSha256, runId) {
    const { drafts: found, updateIds } = await findDuplicateSources(sampleSha256, runId);
    if (found.length)
      return {
        isDuplicate: true,
        draftId: found[0].draftId,
        reviewId: found[0].reviewId,
        draftStatus: found[0].draftStatus,
        updateId: null,
        draftIds: found.map((d) => d.draftId),
        updateIds
      };
    if (updateIds.length)
      return {
        isDuplicate: true,
        draftId: null,
        reviewId: null,
        updateId: updateIds[0],
        draftIds: [],
        updateIds
      };
    return { isDuplicate: false };
  }

  /** A human duplicate confirmation covers only the duplicates that existed when it was given. */
  function confirmationCovers(confirmation, { draftIds = [], updateIds = [] }) {
    if (!confirmation || !confirmation.by) return false;
    if (!Array.isArray(confirmation.draftIds)) return true;
    const d = new Set(confirmation.draftIds.map(Number));
    const u = new Set((confirmation.updateIds || []).map(Number));
    return draftIds.every((id) => d.has(Number(id))) && updateIds.every((id) => u.has(Number(id)));
  }

  async function compute({
    extraction,
    sourceUrl,
    sourceName,
    documentTypeOverride,
    corrections,
    matchResolution,
    sampleSha256,
    runId,
    purpose,
    forcedTemplate
  }) {
    if (documentTypeOverride && !VALID_DOCUMENT_TYPES.has(documentTypeOverride))
      throw httpError(400, "Unknown document type");
    const source = tb.resolveSourceIdentity({
      sourceUrl,
      monitoredSites: await repo.listMonitoredSites()
    });
    const aiState = ai();
    const analysis = await tb.analyzeForTemplate({
      extraction,
      source,
      sourceUrl,
      documentHash: sampleSha256,
      aiProvider: aiState.provider,
      lookupCandidates,
      loadExistingFacts
    });
    const documentType = documentTypeOverride || analysis.classification.documentType;
    let selection;
    if (forcedTemplate) {
      selection = {
        ok: true,
        family: forcedTemplate.documentFamily,
        template: forcedTemplate,
        level: forcedTemplate.system ? "built_in" : forcedTemplate.scope,
        reason: "template_under_test",
        configurationError: null,
        considered: []
      };
    } else {
      selection = tb.selectTemplate({
        documentType,
        source,
        activeTemplates: await repo.listActiveTemplatesWithVersions()
      });
    }
    const dup = purpose === "generator_preview" ? await detectDuplicate(sampleSha256, runId) : null;
    const duplicate =
      dup && dup.isDuplicate && confirmationCovers(corrections.duplicateConfirmation, dup)
        ? {
            ...dup,
            confirmedBy: corrections.duplicateConfirmation.by,
            confirmedAt: corrections.duplicateConfirmation.at
          }
        : dup;
    const result = tb.applyTemplate({
      analysis,
      extraction,
      template: selection.template,
      source,
      sourceUrl,
      documentTypeOverride: documentTypeOverride || null,
      corrections: corrections.fields,
      mappingHints: corrections.mappingHints,
      matchResolution,
      duplicate,
      configurationError: selection.ok ? null : selection.configurationError
    });
    result.eventType = analysis.classification.eventType || null;
    result.selection = {
      level: selection.level,
      reason: selection.reason,
      considered: selection.considered
    };
    result.sourceName = sourceName || null;
    result.aiAssist = aiState.status;
    result.extractionNote = extraction.extractionNote || null;
    result.extractionAcknowledgement = corrections.extractionAcknowledgement || null;
    result.reviewState = reviewStateOf(result);
    if (purpose === "template_test") result.activation = tb.activationEligibility(result);
    return { result, source, selection };
  }

  function runRecord({
    purpose,
    result,
    source,
    extraction,
    corrections,
    matchResolution,
    sample,
    sourceUrl,
    sourceName,
    documentTypeOverride,
    forcedTemplate
  }) {
    return {
      purpose,
      templateRef: result.template ? result.template.ref : null,
      templateId: result.template ? result.template.id : null,
      versionId: result.template ? result.template.versionId : null,
      definitionSha: result.template ? result.template.definitionSha : null,
      selectionLevel: result.selection.level,
      sourceName,
      sourceUrl: sourceUrl || null,
      sourceHost: source.host,
      sourceAuthorized: source.authorized,
      monitoredSiteId: source.monitoredSiteId,
      sampleSha256: sample.sha256,
      sampleName: sample.name,
      sampleBytes: sample.bytes,
      pageCount: result.extraction.pageCount,
      documentType: result.classification.documentType,
      documentFamily:
        result.classification.family || (forcedTemplate && forcedTemplate.documentFamily) || null,
      documentTypeOverride: documentTypeOverride || null,
      layoutFingerprint: result.layout.fingerprint,
      missingRequiredCount: result.summary.missingRequired.length,
      blockCount: result.publicationBlocks.length,
      evidenceCoverage: result.summary.evidenceCoverage,
      activationEligible: Boolean(result.activation && result.activation.eligible),
      extraction,
      result,
      corrections,
      matchResolution
    };
  }

  async function maybeSuggestProfile(runId, result, source, corrections) {
    try {
      if (!source.authorized || !result.classification.family) return null;
      const prior = await repo.listPriorRunsForSource({
        sourceHost: source.host,
        documentFamily: result.classification.family,
        excludeId: runId
      });
      const s = tb.evaluateProfileSuggestion({
        source,
        family: result.classification.family,
        level: result.selection.level,
        current: {
          runId,
          fingerprint: result.layout.fingerprint,
          features: result.layout.features,
          missingRequired: result.summary.missingRequired.map((g) => g.group),
          corrections: corrections.fields,
          mappingHints: corrections.mappingHints
        },
        priorRuns: prior
      });
      if (!s.suggest) return { suggested: false, reason: s.reason };
      const row = await repo.upsertSuggestion({
        sourceHost: source.host,
        documentFamily: result.classification.family,
        layoutFingerprint: result.layout.fingerprint,
        evidence: s.evidence
      });
      return { suggested: true, suggestionId: row && row.id, status: row && row.status };
    } catch (err) {
      logger.warn("template-builder: profile suggestion skipped", { message: err.message });
      return null;
    }
  }

  async function extractSample(sample) {
    try {
      return compactExtraction(await extractPdf(sample.buffer));
    } catch (err) {
      logger.warn("template-builder: extraction failed", {
        code: err && err.code,
        sha: sample.sha256.slice(0, 12)
      });
      return failedExtraction(err);
    }
  }

  /* ------------------------------ template tests ------------------------- */

  async function testTemplate(ref, input, user) {
    await assertReady();
    const actor = actorOf(user);
    const template = await templateWithVersion(await resolveTemplateRef(ref), input.versionId);
    let sample;
    let extraction;
    if (input.file) {
      sample = await readUploadedPdf(input.file);
      await samples.save(sample.sha256, sample.buffer);
      extraction = await extractSample(sample);
    } else if (input.fromRunId) {
      const prev = await repo.getRun(input.fromRunId);
      if (!prev || !prev.extraction) throw httpError(404, "Sample run not found");
      sample = { sha256: prev.sampleSha256, name: prev.sampleName, bytes: prev.sampleBytes };
      extraction = prev.extraction;
    } else {
      throw httpError(400, "Upload a sample PDF or choose an earlier sample");
    }
    const corrections = emptyCorrections();
    const sourceUrl = input.sourceUrl || template.sourceUrl || null;
    const { result, source } = await compute({
      extraction,
      sourceUrl,
      sourceName: input.sourceName || template.sourceName,
      documentTypeOverride: input.documentTypeOverride,
      corrections,
      matchResolution: null,
      sampleSha256: sample.sha256,
      runId: 0,
      purpose: "template_test",
      forcedTemplate: template
    });
    const runId = await repo.insertRun({
      ...runRecord({
        purpose: "template_test",
        result,
        source,
        extraction,
        corrections,
        matchResolution: null,
        sample,
        sourceUrl,
        sourceName: input.sourceName,
        documentTypeOverride: input.documentTypeOverride,
        forcedTemplate: template
      }),
      actor
    });
    if (!template.system && template.version.id)
      await repo.setVersionLastTest(template.version.id, runId, template.version.definitionSha);
    await audit(null, {
      entity: "run",
      entityId: runId,
      templateId: template.id || null,
      action: "template.tested",
      actor,
      details: {
        ref: template.ref,
        versionId: template.version.id || null,
        sample: sample.sha256.slice(0, 16),
        eligible: result.activation.eligible,
        blockers: result.activation.blockers
      }
    });
    const suggestion = await maybeSuggestProfile(runId, result, source, corrections);
    return { ...(await getRunView(runId)), profileSuggestion: suggestion };
  }

  /* ------------------------------ generator runs ------------------------- */

  async function processPdf(input, user) {
    await assertReady();
    const actor = actorOf(user);
    const sample = await readUploadedPdf(input.file);
    await samples.save(sample.sha256, sample.buffer);
    const extraction = await extractSample(sample);
    const corrections = emptyCorrections();
    const { result, source } = await compute({
      extraction,
      sourceUrl: input.sourceUrl,
      sourceName: input.sourceName,
      documentTypeOverride: input.documentTypeOverride,
      corrections,
      matchResolution: null,
      sampleSha256: sample.sha256,
      runId: 0,
      purpose: "generator_preview"
    });
    const runId = await repo.insertRun({
      ...runRecord({
        purpose: "generator_preview",
        result,
        source,
        extraction,
        corrections,
        matchResolution: null,
        sample,
        sourceUrl: input.sourceUrl,
        sourceName: input.sourceName,
        documentTypeOverride: input.documentTypeOverride
      }),
      actor
    });
    await audit(null, {
      entity: "run",
      entityId: runId,
      templateId: result.template ? result.template.id : null,
      action: "run.processed",
      actor,
      details: {
        sample: sample.sha256.slice(0, 16),
        template: result.template && result.template.ref,
        documentType: result.classification.documentType,
        reviewState: result.reviewState
      }
    });
    const suggestion = await maybeSuggestProfile(runId, result, source, corrections);
    return { ...(await getRunView(runId)), profileSuggestion: suggestion };
  }

  function pageIndex(extraction) {
    return ((extraction && extraction.pages) || []).map((p) => ({
      page: p.page_number,
      chars: String(p.text || "").length,
      status: p.quality ? p.quality.status : null,
      ocrUsed: Boolean(p.quality && p.quality.ocrUsed),
      language: p.quality ? p.quality.language || null : null,
      headings: (p.headings || []).slice(0, 5),
      tableCount: (p.tables || []).length,
      linkCount: (p.links || []).length
    }));
  }

  async function getRunView(id) {
    await assertReady();
    const run = await repo.getRun(id);
    if (!run) throw httpError(404, "Run not found");
    const { extraction, ...rest } = run;
    return {
      ...rest,
      pages: pageIndex(extraction),
      sampleAvailable: await samples.exists(run.sampleSha256)
    };
  }

  async function getRunPage(id, pageNumber) {
    await assertReady();
    const run = await repo.getRun(id);
    if (!run) throw httpError(404, "Run not found");
    const page = ((run.extraction && run.extraction.pages) || []).find(
      (p) => Number(p.page_number) === Number(pageNumber)
    );
    if (!page) throw httpError(404, "Page not found");
    return {
      page: page.page_number,
      text: String(page.text || "").slice(0, 60000),
      headings: page.headings || [],
      tables: (page.tables || []).slice(0, 20),
      links: (page.links || []).slice(0, 50),
      quality: page.quality || null
    };
  }

  async function getRunSample(id) {
    await assertReady();
    const run = await repo.getRun(id, { withPayload: false });
    if (!run) throw httpError(404, "Run not found");
    if (!(await samples.exists(run.sampleSha256)))
      throw httpError(404, "Sample PDF is no longer stored");
    return { buffer: await samples.read(run.sampleSha256), name: run.sampleName || "sample.pdf" };
  }

  async function forcedTemplateForRun(run) {
    if (run.purpose !== "template_test" || !run.templateRef) return null;
    const t = await resolveTemplateRef(run.templateRef);
    return templateWithVersion(t, run.versionId);
  }

  /** Recompute a stored run (corrections / mapping / document type / re-extraction) and save it. */
  async function recomputeRun(run, patch, actor, auditAction, auditDetails) {
    const corrections = normalizeCorrections(patch.corrections || run.corrections);
    const matchResolution =
      patch.matchResolution !== undefined ? patch.matchResolution : run.matchResolution;
    const documentTypeOverride =
      patch.documentTypeOverride !== undefined
        ? patch.documentTypeOverride
        : run.documentTypeOverride;
    const extraction = patch.extraction || run.extraction;
    const forcedTemplate = await forcedTemplateForRun(run);
    const { result, source } = await compute({
      extraction,
      sourceUrl: run.sourceUrl,
      sourceName: run.sourceName,
      documentTypeOverride,
      corrections,
      matchResolution,
      sampleSha256: run.sampleSha256,
      runId: run.id,
      purpose: run.purpose,
      forcedTemplate
    });
    const record = runRecord({
      purpose: run.purpose,
      result,
      source,
      extraction: patch.extraction || null,
      corrections,
      matchResolution,
      sample: { sha256: run.sampleSha256, name: run.sampleName, bytes: run.sampleBytes },
      sourceUrl: run.sourceUrl,
      sourceName: run.sourceName,
      documentTypeOverride,
      forcedTemplate
    });
    const ok = await repo.updateRunResult(run.id, record, run.revision);
    if (!ok)
      throw httpError(
        409,
        "This preview changed in another window or a draft was already created. Reload it.",
        { code: "STALE_REVISION" }
      );
    if (
      run.purpose === "template_test" &&
      forcedTemplate &&
      !forcedTemplate.system &&
      forcedTemplate.version.id
    ) {
      await repo.setVersionLastTest(
        forcedTemplate.version.id,
        run.id,
        forcedTemplate.version.definitionSha
      );
    }
    await audit(null, {
      entity: "run",
      entityId: run.id,
      templateId: result.template ? result.template.id : null,
      action: auditAction,
      actor,
      details: auditDetails
    });
    const suggestion = await maybeSuggestProfile(run.id, result, source, corrections);
    return { ...(await getRunView(run.id)), profileSuggestion: suggestion };
  }

  async function loadEditableRun(id, revision) {
    await assertReady();
    const run = await repo.getRun(id);
    if (!run) throw httpError(404, "Run not found");
    if (run.status !== "previewed")
      throw httpError(
        409,
        `This preview is ${run.status.replace(/_/g, " ")}; corrections now go through the draft`,
        { code: "RUN_NOT_EDITABLE", draftId: run.draftId }
      );
    if (revision != null && Number(revision) !== run.revision)
      throw httpError(409, "This preview changed in another window. Reload it.", {
        code: "STALE_REVISION"
      });
    return run;
  }

  function ruleFor(run, key) {
    const rules = (run.result && run.result.template && run.result.fields) || [];
    const field = rules.find((f) => f.key === key);
    if (!field) throw httpError(404, `Field "${key}" is not in the selected template`);
    return field;
  }

  /** Validate one correction request against the field's type and the exception policy. */
  function buildCorrection(field, body, actor, pageCount) {
    const at = isoToday();
    const previous = {
      value: field.type === "table" ? null : field.value,
      state: field.state,
      page: field.page
    };
    switch (body.action) {
      case "set": {
        if (field.type === "table")
          throw httpError(
            400,
            "Vacancy tables are corrected through their row fields, not as one value"
          );
        let value = body.value;
        if (field.type === "list") {
          if (!Array.isArray(value))
            throw httpError(400, "List fields need rows of { label, value }");
          value = value
            .slice(0, MAX_LIST_ROWS)
            .map((r) => ({
              label: r && r.label != null ? String(r.label).slice(0, 160) : null,
              value: String((r && r.value) || "").slice(0, 600)
            }));
        } else {
          value = String(value == null ? "" : value)
            .trim()
            .slice(0, MAX_VALUE_CHARS);
        }
        const check = tb.validateValue(field.type, value, field.validation || {});
        if (!check.ok)
          throw httpError(400, `Value is not a valid ${field.type}: ${check.errors.join(", ")}`, {
            code: "TYPE_ERROR",
            errors: check.errors
          });
        const page = body.page != null && body.page !== "" ? Number(body.page) : null;
        if (
          page != null &&
          (!Number.isInteger(page) || page < 1 || (pageCount && page > pageCount))
        )
          throw httpError(400, "Page number is outside the PDF");
        return {
          action: "set",
          value,
          page,
          evidence: body.evidence ? String(body.evidence).slice(0, 400) : null,
          note: body.note ? String(body.note).slice(0, 500) : null,
          by: actor,
          at,
          previous
        };
      }
      case "verify":
        if (
          !tb.hasValue(field) ||
          field.state === FIELD_STATES.UNCERTAIN ||
          field.state === FIELD_STATES.CONFLICTING
        )
          throw httpError(
            409,
            "Only a single extracted value can be verified; correct or choose a value instead"
          );
        return { action: "verify", verifiedValue: field.value, by: actor, at, previous };
      case "choose": {
        const idx = Number(body.alternativeIndex);
        const alt = (field.alternatives || [])[idx];
        if (!alt) throw httpError(400, "Unknown alternative");
        return {
          action: "choose",
          alternativeIndex: idx,
          verifiedValue: alt.value,
          by: actor,
          at,
          previous
        };
      }
      case "exception": {
        const check = tb.validateException({ reason: body.reason, note: body.note });
        if (!check.ok)
          throw httpError(400, `Exception not allowed: ${check.error}`, {
            code: "EXCEPTION_POLICY"
          });
        return {
          action: "exception",
          reason: body.reason,
          note: String(body.note).trim().slice(0, 500),
          by: actor,
          at,
          previous
        };
      }
      default:
        throw httpError(400, "Unknown correction action");
    }
  }

  async function correctRunField(id, key, body, user) {
    const actor = actorOf(user);
    const run = await loadEditableRun(id, body.revision);
    const field = ruleFor(run, key);
    const corrections = normalizeCorrections(run.corrections);
    if (body.action === "clear") delete corrections.fields[key];
    else corrections.fields[key] = buildCorrection(field, body, actor, run.pageCount);
    return recomputeRun(run, { corrections }, actor, `field.${body.action}`, {
      key,
      previous: { value: field.type === "table" ? null : field.value, state: field.state },
      correction:
        body.action === "clear" ? null : { ...corrections.fields[key], previous: undefined }
    });
  }

  async function addMappingHint(id, key, body, user) {
    const actor = actorOf(user);
    const run = await loadEditableRun(id, body.revision);
    ruleFor(run, key);
    const alias = String(body.alias || "").trim();
    if (alias.length < 2 || alias.length > 120)
      throw httpError(400, "Label must be 2–120 characters");
    const corrections = normalizeCorrections(run.corrections);
    const list = new Set(corrections.mappingHints[key] || []);
    if (body.remove) list.delete(alias);
    else list.add(alias);
    corrections.mappingHints[key] = [...list].slice(0, 10);
    if (!corrections.mappingHints[key].length) delete corrections.mappingHints[key];
    return recomputeRun(
      run,
      { corrections },
      actor,
      body.remove ? "mapping.alias_removed" : "mapping.alias_added",
      { key, alias }
    );
  }

  async function setDocumentType(id, body, user) {
    const actor = actorOf(user);
    const run = await loadEditableRun(id, body.revision);
    const override = body.documentType || null;
    if (override && !VALID_DOCUMENT_TYPES.has(override))
      throw httpError(400, "Unknown document type");
    return recomputeRun(
      run,
      {
        documentTypeOverride: override,
        corrections: { ...normalizeCorrections(run.corrections), fields: {} }
      },
      actor,
      "run.document_type_set",
      {
        documentType: override,
        previous: run.documentType,
        correctionsCleared: Object.keys(normalizeCorrections(run.corrections).fields)
      }
    );
  }

  async function validateRecruitmentId(recruitmentId) {
    const rid = parseInt(String(recruitmentId), 10);
    if (!Number.isInteger(rid) || rid <= 0) throw httpError(400, "Invalid recruitment id");
    const row = await recruitments.getRecruitmentById(rid);
    if (!row) throw httpError(404, "Recruitment not found");
    return { id: rid, title: row.title || null };
  }

  async function setRunMatch(id, body, user) {
    const actor = actorOf(user);
    const run = await loadEditableRun(id, body.revision);
    let resolution = null;
    if (body.action === "select") {
      const r = await validateRecruitmentId(body.recruitmentId);
      resolution = {
        action: "select",
        recruitmentId: r.id,
        recruitmentTitle: r.title,
        by: actor,
        at: isoToday(),
        note: body.note || null
      };
    } else if (body.action === "confirm_new") {
      if (
        (run.result && run.result.classification && run.result.classification.family) !==
        "NEW_RECRUITMENT"
      )
        throw httpError(
          400,
          "Only a new-recruitment notice can be confirmed as new; stage updates need their parent recruitment"
        );
      if (!body.note || String(body.note).trim().length < 10)
        throw httpError(400, "Explain (10+ characters) why this is a new recruitment");
      resolution = {
        action: "confirm_new",
        by: actor,
        at: isoToday(),
        note: String(body.note).trim().slice(0, 500)
      };
    } else if (body.action !== "clear") {
      throw httpError(400, "Unknown match action");
    }
    return recomputeRun(run, { matchResolution: resolution }, actor, `match.${body.action}`, {
      resolution,
      previousStatus: run.result && run.result.matching && run.result.matching.status
    });
  }

  async function acknowledgeExtraction(id, body, user) {
    const actor = actorOf(user);
    const run = await loadEditableRun(id, body.revision);
    if (!body.note || String(body.note).trim().length < 10)
      throw httpError(400, "Describe (10+ characters) how the values were checked against the PDF");
    const corrections = normalizeCorrections(run.corrections);
    corrections.extractionAcknowledgement = {
      by: actor,
      at: isoToday(),
      note: String(body.note).trim().slice(0, 500)
    };
    return recomputeRun(
      run,
      { corrections },
      actor,
      "run.extraction_acknowledged",
      corrections.extractionAcknowledgement
    );
  }

  async function rerunExtraction(id, body, user) {
    const actor = actorOf(user);
    const run = await loadEditableRun(id, body.revision);
    if (!(await samples.exists(run.sampleSha256)))
      throw httpError(409, "The stored sample PDF is missing; upload it again");
    const sample = { sha256: run.sampleSha256, buffer: await samples.read(run.sampleSha256) };
    const extraction = await extractSample(sample);
    return recomputeRun(run, { extraction }, actor, "run.extraction_rerun", {
      pages: extraction.pageCount,
      failed: Boolean(extraction.failed)
    });
  }

  async function revalidateRun(id, body, user) {
    const actor = actorOf(user);
    const run = await loadEditableRun(id, body.revision);
    return recomputeRun(run, {}, actor, "run.revalidated", null);
  }

  async function discardRun(id, user) {
    await assertReady();
    const ok = await repo.discardRun(id);
    if (!ok) throw httpError(409, "Only an open preview can be discarded");
    await audit(null, {
      entity: "run",
      entityId: id,
      action: "run.discarded",
      actor: actorOf(user)
    });
    return { discarded: id };
  }

  /* ------------------------------ draft creation ------------------------- */

  function buildDraftPayload(run, result) {
    const rendered = presentTemplateResult(result);
    const f = (k) => result.fields.find((x) => x.key === k && x.includeInDraft && x.value != null);
    const lastDate = f("application_last_date");
    const title =
      (f("recruitment_title") && f("recruitment_title").value) ||
      rendered.recruitmentTitle ||
      (f("update_title") && f("update_title").value) ||
      run.sampleName ||
      "Template Builder draft";
    const reviewEvidence = tb.toReviewEvidence(result, run.sampleSha256);
    const payload = {
      title: String(title).slice(0, 480),
      data: rendered.text,
      post_name: f("post_name") ? f("post_name").value : f("exam_name") ? f("exam_name").value : "",
      total_posts: f("vacancy_count") ? String(f("vacancy_count").value) : "",
      advertisement_no: f("advertisement_no")
        ? f("advertisement_no").value
        : f("notification_no")
          ? f("notification_no").value
          : "",
      lastDate: lastDate && lastDate.normalized ? ddmmyyyy(lastDate.normalized) : null,
      pageUrl: "",
      origin: "template_builder",
      draftSource: "template_builder",
      sourceUrl: result.source.authorized ? result.source.url : null,
      extractionQuality: {
        status: result.extraction.status,
        code: result.extraction.code,
        reliable: result.extraction.reliable
      },
      validation: {
        status: result.publicationBlocks.length ? "NEEDS_REVIEW" : "WARNING",
        problems: result.publicationBlocks.map((b) => ({
          code: b.code,
          field: b.field || null,
          message: b.message
        })),
        warnings: (result.publicationWarnings || []).map((w) => ({
          code: w.code,
          field: w.field || null,
          message: w.message
        }))
      },
      classification: {
        event_type: reviewEventType(result),
        documentType: result.classification.documentType
      },
      documentIntelligence: { reviewEvidence, templateBuilder: true }
    };
    const rules =
      (result.template &&
        result.fields.map((x) => ({
          key: x.key,
          label: x.label,
          type: x.type,
          requirement: x.requirement,
          requiredGroup: x.requiredGroup,
          enabled: x.enabled
        }))) ||
      [];
    const templateExtraction = {
      version: 1,
      runId: run.id,
      sampleSha256: run.sampleSha256,
      template: result.template,
      selection: result.selection,
      classification: result.classification,
      source: result.source,
      extraction: {
        reliable: result.extraction.reliable,
        reasons: result.extraction.reasons,
        pageCount: result.extraction.pageCount,
        ocrPages: result.extraction.ocrPages,
        status: result.extraction.status
      },
      extractionAcknowledgement: result.extractionAcknowledgement || null,
      rules,
      fields: compactFields(result.fields),
      tables: result.tables,
      matching: result.matching,
      duplicate: result.duplicate || null,
      configurationError: result.configurationError || null,
      reviewState: result.reviewState,
      aiAssist: result.aiAssist,
      factsSource: result.ai.factsSource,
      draftReviewNotes: rendered.reviewNotes || [],
      draftPresentation: {
        version: rendered.presentation.version,
        stage: rendered.presentation.stage,
        sections: rendered.presentation.sections.map((s) => ({
          key: s.key,
          title: s.title,
          placeholder: s.placeholder,
          formats: [...new Set(s.blocks.map((b) => b.type))]
        }))
      },
      humanPublishRequired: true,
      autoPublishAllowed: false
    };
    templateExtraction.reviewNotesBasis = buildReviewNotesBasis({
      body: payload.data,
      fields: templateExtraction.fields,
      generatorFields: payload,
      dateConflictResolutions: null,
      presentationVersion: rendered.presentation.version,
      runId: run.id,
      runRevision: run.revision
    });
    // The body the renderer last wrote into the draft: a different saved body holds manual edits.
    templateExtraction.renderedBodyFingerprint = bodyFingerprint(payload.data);
    return { payload, templateExtraction };
  }

  async function createDraftFromRun(id, body, user) {
    await assertReady();
    const actor = actorOf(user);
    const run = await repo.getRun(id);
    if (!run) throw httpError(404, "Run not found");
    if (run.purpose !== "generator_preview")
      throw httpError(400, "Template tests never create drafts");
    if (run.status === "draft_created" && run.draftId)
      return {
        created: false,
        draftId: run.draftId,
        reviewId: run.reviewId,
        message: "Draft already created from this preview"
      };
    if (run.status !== "previewed")
      throw httpError(409, `This preview is ${run.status.replace(/_/g, " ")}`);
    if (body.confirm !== true)
      throw httpError(400, "Creating a draft needs explicit confirmation", {
        code: "CONFIRMATION_REQUIRED"
      });
    if (Number(body.revision) !== run.revision)
      throw httpError(409, "This preview changed in another window. Reload it.", {
        code: "STALE_REVISION"
      });
    const result = run.result;
    if (!result || !result.template)
      throw httpError(
        409,
        result && result.configurationError
          ? result.configurationError
          : "No template is selected for this PDF",
        { code: "CONFIGURATION_ERROR" }
      );
    if (result.configurationError)
      throw httpError(409, result.configurationError, { code: "CONFIGURATION_ERROR" });
    if (result.classification.isRecruitmentRelated === false && !run.documentTypeOverride)
      throw httpError(
        409,
        "The PDF does not look recruitment-related. Set the document type manually if it is.",
        { code: "NOT_RECRUITMENT_RELATED" }
      );
    if (!result.fields.some((f) => f.enabled && tb.hasValue(f)))
      throw httpError(409, "No field has a value yet; nothing meaningful to draft", {
        code: "NOTHING_TO_DRAFT"
      });

    let current = run;
    if (result.duplicate && result.duplicate.isDuplicate && !result.duplicate.confirmedBy) {
      current = await confirmDuplicateOverride(run, result.duplicate, body, actor);
    } else if (body.confirmDuplicate === true) {
      // A duplicate first detected at draft creation is not yet in the stored preview.
      const dupNow = await detectDuplicate(run.sampleSha256, run.id);
      const existing = normalizeCorrections(run.corrections).duplicateConfirmation;
      if (dupNow.isDuplicate && !confirmationCovers(existing, dupNow))
        current = await confirmDuplicateOverride(run, dupNow, body, actor);
    }

    return repo.withDraftCreationLock(run.sampleSha256, () =>
      createDraftLocked(id, current.revision, body, actor)
    );
  }

  function duplicateNoticeError(duplicate) {
    return httpError(
      409,
      `This PDF already produced ${duplicate.draftId ? `draft #${duplicate.draftId}` : `update #${duplicate.updateId}`}. Open that item, or confirm with a reason to create another draft.`,
      { code: "DUPLICATE_NOTICE", duplicate }
    );
  }

  /** Explicit human override for a known duplicate: confirmation + reason, recorded and audited. */
  async function confirmDuplicateOverride(run, duplicate, body, actor) {
    if (body.confirmDuplicate !== true) throw duplicateNoticeError(duplicate);
    const note = String(body.note || "").trim();
    if (note.length < 10)
      throw httpError(
        400,
        "Explain (10+ characters) why another draft is needed for the same PDF",
        { code: "DUPLICATE_REASON_REQUIRED", duplicate }
      );
    const corrections = normalizeCorrections(run.corrections);
    corrections.duplicateConfirmation = {
      by: actor,
      at: isoToday(),
      note: note.slice(0, 500),
      draftIds: duplicate.draftIds || (duplicate.draftId ? [duplicate.draftId] : []),
      updateIds: duplicate.updateIds || (duplicate.updateId ? [duplicate.updateId] : [])
    };
    await recomputeRun(
      run,
      { corrections },
      actor,
      "run.duplicate_confirmed",
      corrections.duplicateConfirmation
    );
    return repo.getRun(run.id);
  }

  /** Same PDF bytes AND the same document context: the existing draft is the same logical notice. */
  function sameDocumentContext(run, result, other) {
    const ownType = run.documentTypeOverride || run.documentType || null;
    const ownRecruitment =
      result.matching && !result.matching.blocksPublication && result.matching.recruitmentId
        ? Number(result.matching.recruitmentId)
        : null;
    return (
      other.documentType === ownType &&
      other.documentFamily === (run.documentFamily || null) &&
      (other.sourceHost || null) === (run.sourceHost || null) &&
      Boolean(other.sourceAuthorized) === Boolean(run.sourceAuthorized) &&
      (other.recruitmentId != null ? Number(other.recruitmentId) : null) === ownRecruitment
    );
  }

  function alreadyCreated(r) {
    return {
      created: false,
      draftId: r.draftId,
      reviewId: r.reviewId,
      message: "Draft already created from this preview"
    };
  }

  /** Runs while holding the per-PDF draft-creation lock. */
  async function createDraftLocked(id, expectedRevision, body, actor) {
    const current = await repo.getRun(id);
    if (!current) throw httpError(404, "Run not found");
    if (current.status === "draft_created" && current.draftId) return alreadyCreated(current);
    if (current.status !== "previewed")
      throw httpError(409, `This preview is ${current.status.replace(/_/g, " ")}`);
    if (current.revision !== expectedRevision)
      throw httpError(409, "This preview changed in another window. Reload it.", {
        code: "STALE_REVISION"
      });
    const result = current.result;

    // No other request can create a draft for this PDF now: recheck against committed drafts.
    const sources = await findDuplicateSources(current.sampleSha256, current.id);
    const confirmation = normalizeCorrections(current.corrections).duplicateConfirmation;
    const confirmedSet = new Set(
      confirmation && Array.isArray(confirmation.draftIds) ? confirmation.draftIds.map(Number) : []
    );
    const confirmedUpdates = new Set(
      confirmation && Array.isArray(confirmation.updateIds) ? confirmation.updateIds.map(Number) : []
    );
    const legacyConfirmation = Boolean(confirmation && confirmation.by && !Array.isArray(confirmation.draftIds));
    const newDrafts = legacyConfirmation ? [] : sources.drafts.filter((d) => !confirmedSet.has(d.draftId));
    const newUpdates = legacyConfirmation ? [] : sources.updateIds.filter((u) => !confirmedUpdates.has(Number(u)));
    if (newDrafts.length || newUpdates.length) {
      const reusable =
        !newUpdates.length &&
        newDrafts.length === 1 &&
        newDrafts[0].draftStatus === "draft" &&
        sameDocumentContext(current, result, newDrafts[0])
          ? newDrafts[0]
          : null;
      if (reusable) {
        const linked = await repo.linkRunToExistingDraft(
          id,
          { draftId: reusable.draftId, reviewId: reusable.reviewId },
          current.revision
        );
        if (!linked) {
          const again = await repo.getRun(id, { withPayload: false });
          if (again && again.status === "draft_created" && again.draftId) return alreadyCreated(again);
          throw httpError(409, "This preview changed in another window. Reload it.", {
            code: "STALE_REVISION"
          });
        }
        await audit(null, {
          entity: "run",
          entityId: id,
          templateId: result.template && result.template.id,
          action: "draft.duplicate_reused",
          actor,
          details: { draftId: reusable.draftId, reviewId: reusable.reviewId, fromRunId: reusable.runId }
        });
        return {
          created: false,
          reused: true,
          draftId: reusable.draftId,
          reviewId: reusable.reviewId,
          message: `This PDF already produced draft #${reusable.draftId} for the same document; that draft is reused and no second draft or review item was created.`
        };
      }
      await recomputeRun(current, {}, actor, "run.duplicate_detected", {
        draftIds: sources.drafts.map((d) => d.draftId),
        updateIds: sources.updateIds
      }).catch((err) =>
        logger.warn("template-builder: duplicate refresh of the preview failed", { message: err.message })
      );
      throw duplicateNoticeError({
        isDuplicate: true,
        detectedAt: "draft_creation",
        draftId: newDrafts[0] ? newDrafts[0].draftId : null,
        reviewId: newDrafts[0] ? newDrafts[0].reviewId : null,
        updateId: newDrafts[0] ? null : newUpdates[0],
        draftIds: sources.drafts.map((d) => d.draftId),
        updateIds: sources.updateIds
      });
    }

    const claimed = await repo.claimRunForDraft(id, current.revision);
    if (!claimed) {
      const again = await repo.getRun(id, { withPayload: false });
      if (again && again.status === "draft_created") return alreadyCreated(again);
      throw httpError(409, "Another request is creating a draft from this preview", {
        code: "IN_PROGRESS"
      });
    }
    let draft = null;
    let review = null;
    try {
      const { payload, templateExtraction } = buildDraftPayload(current, result);
      draft = await drafts.saveDraft({ payload, serverOwnedMeta: { templateExtraction } });
      const matchedRecruitmentId =
        result.matching && !result.matching.blocksPublication && result.matching.recruitmentId
          ? result.matching.recruitmentId
          : null;
      if (matchedRecruitmentId) {
        try {
          draft = await drafts.bindDraftRecruitmentLinkage(
            draft.id,
            { recruitmentId: matchedRecruitmentId },
            { actor: actor || "system:template_builder", workflow: "template_builder.create_draft", reason: `Template Builder run #${id} matched recruitment #${matchedRecruitmentId}` }
          );
        } catch (err) {
          logger.warn("template-builder: draft recruitment binding failed", {
            draftId: draft.id,
            message: err.message
          });
        }
      }
      const needsMatching = Boolean(result.matching && result.matching.blocksPublication);
      review = await reviews.saveReviewItem({
        audit: { actor: actor || "system:template_builder", workflow: "template_builder.create_draft" },
        recruitmentId: matchedRecruitmentId,
        reviewItem: {
          recruitmentId: matchedRecruitmentId,
          eventType: reviewEventType(result),
          confidence:
            result.classification.confidence === "high"
              ? "high"
              : result.classification.confidence === "medium"
                ? "medium"
                : "low",
          sourceUrl: result.source.authorized ? result.source.url : null,
          title: payload.title,
          createdAt: isoToday(),
          notes: null
        },
        matchResult: {
          matchLevel: result.matching.matchLevel,
          status: result.matching.status,
          candidates: result.matching.candidates,
          identityEvidence: result.matching.identityEvidence
        },
        rawNotice: {
          origin: "template_builder",
          runId: current.id,
          sampleName: current.sampleName,
          sampleSha256: current.sampleSha256,
          sourceName: current.sourceName,
          sourceUrl: current.sourceUrl,
          sourceAuthorized: current.sourceAuthorized
        },
        processorOutput: {
          origin: "template_builder",
          draftId: draft.id,
          publishPolicy: "human_publish_required",
          reviewState: result.reviewState,
          templateRunId: current.id,
          documentIntelligence: {
            reviewEvidence: payload.documentIntelligence.reviewEvidence,
            templateBuilder: true
          }
        },
        status: needsMatching ? "needs_matching" : "pending",
        needsMatching: needsMatching
          ? { reason: result.matching.message, candidates: result.matching.candidates }
          : null
      });
      await repo.finishRunDraft(id, { draftId: draft.id, reviewId: review && review.id });
      await audit(null, {
        entity: "draft",
        entityId: draft.id,
        templateId: result.template.id || null,
        action: "draft.created",
        actor,
        details: {
          runId: id,
          reviewId: review && review.id,
          reviewState: result.reviewState,
          blocks: result.publicationBlocks.map((b) => b.code),
          recruitmentId: matchedRecruitmentId,
          duplicateOverride: confirmation && confirmation.by ? confirmation : null
        }
      });
      return {
        created: true,
        draftId: draft.id,
        reviewId: review ? review.id : null,
        reviewState: result.reviewState,
        publicationBlocks: result.publicationBlocks
      };
    } catch (err) {
      if (!draft) await repo.releaseRunClaim(id).catch(() => {});
      else
        await repo
          .finishRunDraft(id, { draftId: draft.id, reviewId: review && review.id })
          .catch(() => {});
      throw err;
    }
  }

  /* --------------------------- draft-level review ------------------------ */

  async function loadTemplateDraft(draftId) {
    const draft = await drafts.getDraftById(draftId);
    const te = draft && draft.payload && draft.payload.templateExtraction;
    if (!te) throw httpError(404, "This draft was not created by the Template Builder");
    return { draft, te };
  }

  async function getDraftState(draftId) {
    const { draft, te } = await loadTemplateDraft(draftId);
    const run = te.runId ? await repo.getRun(te.runId, { withPayload: false }) : null;
    return {
      draftId: Number(draft.id),
      status: draft.status,
      recruitmentId: draft.recruitment_id != null ? Number(draft.recruitment_id) : null,
      runRevision: run ? run.revision : null,
      templateExtraction: te,
      reviewNotesStatus: reviewNotesStatusFor(draft.payload),
      gate: tb.evaluateTemplateDraftPublishGate(draft)
    };
  }

  /**
   * Correct a field of an unpublished template draft: the stored run is recomputed with the
   * correction (same validation + grounding as the preview) and the draft's server-owned
   * field states are replaced. The draft body is re-rendered only on explicit request.
   */
  async function correctDraft(draftId, body, user) {
    await assertReady();
    const actor = actorOf(user);
    const { draft, te } = await loadTemplateDraft(draftId);
    if (String(draft.status) !== "draft")
      throw httpError(409, "Published drafts are history and cannot be corrected");
    const run = await repo.getRun(te.runId);
    if (!run) throw httpError(404, "The preview this draft came from is missing");
    if (body.revision != null && Number(body.revision) !== run.revision)
      throw httpError(409, "This draft's field states changed in another window. Reload it.", {
        code: "STALE_REVISION"
      });
    const corrections = normalizeCorrections(run.corrections);
    let matchResolution = run.matchResolution;
    let action = body.action;
    const previousRecruitmentId = draft.recruitment_id != null ? Number(draft.recruitment_id) : null;
    if (body.kind === "field") {
      const field = (run.result.fields || []).find((x) => x.key === body.key);
      if (!field) throw httpError(404, "Field not in template");
      if (action === "clear") delete corrections.fields[body.key];
      else corrections.fields[body.key] = buildCorrection(field, body, actor, run.pageCount);
      action = `draft.field.${action}`;
    } else if (body.kind === "acknowledge_extraction") {
      if (!body.note || String(body.note).trim().length < 10)
        throw httpError(
          400,
          "Describe (10+ characters) how the values were checked against the PDF"
        );
      corrections.extractionAcknowledgement = {
        by: actor,
        at: isoToday(),
        note: String(body.note).trim().slice(0, 500)
      };
      action = "draft.extraction_acknowledged";
    } else if (body.kind === "match") {
      if (body.action === "confirm_new") {
        if (te.classification.family !== "NEW_RECRUITMENT")
          throw httpError(400, "Only a new-recruitment notice can be confirmed as new");
        if (!body.note || String(body.note).trim().length < 10)
          throw httpError(400, "Explain (10+ characters) why this is a new recruitment");
        matchResolution = {
          action: "confirm_new",
          by: actor,
          at: isoToday(),
          note: String(body.note).trim().slice(0, 500)
        };
      } else if (body.action === "select") {
        const r = await validateRecruitmentId(body.recruitmentId);
        const note = String(body.note || "").trim();
        if (previousRecruitmentId != null && previousRecruitmentId !== r.id && note.length < 10)
          throw httpError(
            400,
            `This draft is bound to recruitment #${previousRecruitmentId}. Explain (10+ characters) why it moves to #${r.id}.`,
            { code: "REBIND_REASON_REQUIRED" }
          );
        matchResolution = {
          action: "select",
          recruitmentId: r.id,
          recruitmentTitle: r.title,
          by: actor,
          at: isoToday(),
          note: note ? note.slice(0, 500) : null
        };
      } else throw httpError(400, "Unknown match action");
      action = `draft.match.${body.action}`;
    } else {
      throw httpError(400, "Unknown correction kind");
    }

    const forcedTemplate =
      run.result && run.result.template && !run.result.template.system && run.result.template.id
        ? await templateWithVersion(
            await resolveTemplateRef(run.result.template.ref),
            run.result.template.versionId
          )
        : run.result && run.result.template && run.result.template.system
          ? tb.systemTemplateFor(run.result.template.documentFamily)
          : null;
    const { result, source } = await compute({
      extraction: run.extraction,
      sourceUrl: run.sourceUrl,
      sourceName: run.sourceName,
      documentTypeOverride: run.documentTypeOverride,
      corrections,
      matchResolution,
      sampleSha256: run.sampleSha256,
      runId: run.id,
      purpose: "generator_preview",
      forcedTemplate
    });
    if (te.duplicate && te.duplicate.confirmedBy) result.duplicate = te.duplicate;
    result.reviewState = reviewStateOf(result);
    const record = runRecord({
      purpose: run.purpose,
      result,
      source,
      extraction: null,
      corrections,
      matchResolution,
      sample: { sha256: run.sampleSha256, name: run.sampleName, bytes: run.sampleBytes },
      sourceUrl: run.sourceUrl,
      sourceName: run.sourceName,
      documentTypeOverride: run.documentTypeOverride
    });
    const { payload, templateExtraction } = buildDraftPayload(run, result);
    const linkageChange =
      body.kind === "match" && matchResolution && matchResolution.action === "select"
        ? matchResolution.recruitmentId
        : undefined;
    const stale = () =>
      httpError(409, "This draft's field states changed in another window. Reload it.", {
        code: "STALE_REVISION"
      });

    // Run result, draft state, association and audit commit together or not at all.
    await inTransaction(async (conn) => {
      const lockedRun = await repo.lockRun(conn, run.id);
      if (
        !lockedRun ||
        lockedRun.revision !== run.revision ||
        lockedRun.status !== "draft_created" ||
        Number(lockedRun.draftId) !== Number(draft.id)
      )
        throw stale();
      const lockedDraft = await drafts.lockDraftForUpdate(conn, draft.id);
      if (!lockedDraft) throw httpError(404, "Draft not found");
      if (String(lockedDraft.status) !== "draft")
        throw httpError(409, "Published drafts are history and cannot be corrected");
      const lockedTe = lockedDraft.payload && lockedDraft.payload.templateExtraction;
      if (!lockedTe || Number(lockedTe.runId) !== Number(run.id)) throw stale();
      const lockedRid = lockedDraft.recruitment_id != null ? Number(lockedDraft.recruitment_id) : null;
      if (linkageChange !== undefined && lockedRid !== previousRecruitmentId) throw stale();

      // A re-render replaces the Generator body. Manual edits (anything other than the body the
      // renderer last wrote) are never replaced silently: the caller must confirm, and the
      // replaced body is kept in the draft's history.
      const savedBody = String(lockedDraft.payload.data ?? "");
      const savedFp = bodyFingerprint(savedBody);
      const manualEdits =
        body.rerenderBody === true && savedFp !== bodyFingerprint(payload.data) && savedFp !== lockedTe.renderedBodyFingerprint;
      if (manualEdits && body.confirmReplaceManualEdits !== true)
        throw httpError(
          409,
          "The Generator body has edits that were not made by the Template Builder (or cannot be confirmed as unedited). Re-rendering would replace them. Confirm the replacement explicitly — the current body is kept in the draft history — or correct the field without re-rendering.",
          { code: "MANUAL_EDITS_WOULD_BE_REPLACED" }
        );
      templateExtraction.replacedBodies = Array.isArray(lockedTe.replacedBodies) ? lockedTe.replacedBodies.slice(-REPLACED_BODIES_MAX) : [];
      if (manualEdits)
        templateExtraction.replacedBodies = [
          ...templateExtraction.replacedBodies,
          { at: new Date().toISOString(), by: actor, bodyFingerprint: savedFp, body: savedBody, reason: "rerender_confirmed" }
        ].slice(-REPLACED_BODIES_MAX);
      if (body.rerenderBody !== true) templateExtraction.renderedBodyFingerprint = lockedTe.renderedBodyFingerprint || null;

      if (!(await repo.updateRunResult(run.id, record, run.revision, ["draft_created"], conn)))
        throw stale();
      const nextPayload = { ...lockedDraft.payload };
      if (body.rerenderBody === true) nextPayload.data = payload.data;
      // The new notes describe the re-rendered body; without a re-render they are not current.
      templateExtraction.reviewNotesBasis = buildReviewNotesBasis({
        body: payload.data,
        fields: templateExtraction.fields,
        generatorFields: nextPayload,
        dateConflictResolutions: lockedDraft.payload.dateConflictResolutions,
        presentationVersion: templateExtraction.draftPresentation.version,
        runId: run.id,
        runRevision: run.revision + 1
      });
      const linkage = await drafts.writeTemplateDraftState(conn, lockedDraft, {
        payload: nextPayload,
        serverOwnedMeta: {
          templateExtraction,
          documentIntelligence: payload.documentIntelligence,
          validation: payload.validation
        },
        recruitmentId: linkageChange
      });
      await audit(conn, {
        entity: "draft",
        entityId: draft.id,
        templateId: result.template && result.template.id,
        action,
        actor,
        details: {
          key: body.key || null,
          rerenderBody: body.rerenderBody === true,
          replacedManualEdits: manualEdits ? { previousBodyFingerprint: savedFp } : null,
          reviewState: result.reviewState,
          runRevision: run.revision + 1,
          linkage:
            linkageChange !== undefined
              ? {
                  previousRecruitmentId: linkage.previousRecruitmentId,
                  recruitmentId: linkage.recruitmentId,
                  reason: matchResolution.note || null,
                  by: actor,
                  at: matchResolution.at
                }
              : null
        }
      });
    });
    return getDraftState(draft.id);
  }

  /* ------------------------------ suggestions --------------------------- */

  async function listSuggestions(query = {}) {
    await assertReady();
    return repo.listSuggestions({ status: query.status || null });
  }

  async function decideSuggestion(id, body, user) {
    await assertReady();
    const actor = actorOf(user);
    if (body.decision !== "accept" && body.decision !== "reject")
      throw httpError(400, "decision must be accept or reject");
    let createdTemplateId = null;
    let suggestion = null;
    await inTransaction(async (conn) => {
      suggestion = await repo.lockSuggestion(conn, id);
      if (!suggestion) throw httpError(404, "Suggestion not found");
      if (suggestion.status !== "pending")
        throw httpError(409, `Suggestion already ${suggestion.status}`);
      if (body.decision === "reject") {
        await repo.decideSuggestion(conn, id, {
          status: "rejected",
          actor,
          note: body.note || null
        });
        await audit(conn, {
          entity: "suggestion",
          entityId: id,
          action: "suggestion.rejected",
          actor,
          details: { note: body.note || null }
        });
      }
    });
    if (body.decision === "reject") return { id, status: "rejected" };

    const sites = await repo.listMonitoredSites();
    const sourceUrl = `https://${suggestion.sourceHost}/`;
    const source = tb.resolveSourceIdentity({ sourceUrl, monitoredSites: sites });
    if (!source.authorized)
      throw httpError(409, "The suggestion's source is no longer a configured official source");
    const base = await baseDefinition(null, suggestion.documentFamily);
    const aliases = (suggestion.evidence && suggestion.evidence.suggestedAliases) || {};
    const definition = {
      ...base.definition,
      fields: base.definition.fields.map((f) =>
        aliases[f.key]
          ? { ...f, aliases: [...new Set([...(aliases[f.key] || []), ...f.aliases])].slice(0, 20) }
          : f
      )
    };
    const created = await createTemplate(
      {
        name:
          body.name ||
          `${source.siteName || suggestion.sourceHost} — ${suggestion.documentFamily} profile`,
        documentFamily: suggestion.documentFamily,
        scope: tb.SCOPES.SOURCE_PROFILE,
        sourceUrl,
        sourceName: source.siteName,
        definition,
        changeNote: `From layout suggestion #${id}`
      },
      user
    );
    createdTemplateId = created.template.id;
    await inTransaction(async (conn) => {
      const ok = await repo.decideSuggestion(conn, id, {
        status: "accepted",
        actor,
        note: body.note || null,
        createdTemplateId
      });
      if (!ok) throw httpError(409, "Suggestion was decided concurrently");
      await audit(conn, {
        entity: "suggestion",
        entityId: id,
        templateId: createdTemplateId,
        action: "suggestion.accepted",
        actor,
        details: { createdTemplateId, note: body.note || null }
      });
    });
    return { id, status: "accepted", createdTemplateId, template: created.template };
  }

  async function listRuns(query = {}) {
    await assertReady();
    return repo.listRuns({
      templateId: query.templateId,
      purpose: query.purpose,
      status: query.status,
      limit: query.limit
    });
  }

  async function listAudit(query = {}) {
    await assertReady();
    return repo.listAudit(query);
  }

  return {
    meta,
    listTemplates,
    getTemplate,
    createTemplate,
    duplicateTemplate,
    updateTemplateMeta,
    saveDraftVersion,
    compareVersions,
    activateVersion,
    disableTemplate,
    testTemplate,
    processPdf,
    getRunView,
    getRunPage,
    getRunSample,
    correctRunField,
    addMappingHint,
    setDocumentType,
    setRunMatch,
    acknowledgeExtraction,
    rerunExtraction,
    revalidateRun,
    discardRun,
    createDraftFromRun,
    getDraftState,
    correctDraft,
    listSuggestions,
    decideSuggestion,
    listRuns,
    listAudit
  };
}

let defaultService = null;
function getTemplateBuilderService() {
  if (!defaultService) defaultService = createTemplateBuilderService();
  return defaultService;
}

module.exports = {
  createTemplateBuilderService,
  getTemplateBuilderService,
  createSampleStore,
  readUploadedPdf,
  compactExtraction,
  failedExtraction,
  reviewStateOf
};
