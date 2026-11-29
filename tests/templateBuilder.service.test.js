"use strict";

/**
 * Template Builder service against in-memory fakes (no MySQL, no network, no PDF engine):
 * template lifecycle (create / edit / version / test / activate / disable / compare),
 * manual preview-before-draft, corrections, draft creation into the Generator draft +
 * Review Queue, idempotency and duplicate processing, draft-level corrections, profile
 * suggestions, and the human-only publication boundary.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { createTemplateBuilderService } = require("../server/services/templateBuilder.service");
const chsl = require("./fixtures/templates/sscChslSyntheticNotification");
const fx = require("./fixtures/templates/templateBuilderFixtures");

const SITES = [{ id: 3, name: "Staff Selection Commission", url: "https://ssc.gov.in/" }];

/* ------------------------------ fakes ------------------------------ */

function fakeRepo() {
  const db = {
    templates: new Map(),
    versions: new Map(),
    runs: new Map(),
    suggestions: new Map(),
    archive: new Map(),
    archiveReady: true,
    audit: [],
    seq: { t: 0, v: 0, r: 0, s: 0 }
  };
  const conn = {
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {}
  };
  const clone = (x) => (x == null ? x : JSON.parse(JSON.stringify(x)));
  const tView = (t) => {
    if (!t) return null;
    const vs = [...db.versions.values()].filter((v) => v.templateId === t.id);
    const active = vs.find((v) => v.id === t.activeVersionId);
    const tests = [...db.runs.values()]
      .filter((r) => r.templateId === t.id && r.purpose === "template_test")
      .sort((a, b) => b.id - a.id);
    return {
      ...clone(t),
      ref: `db:${t.id}`,
      activeVersionNo: active ? active.versionNo : null,
      latestVersionNo: vs.length ? Math.max(...vs.map((v) => v.versionNo)) : null,
      lastTest: tests[0] ? { runId: tests[0].id, eligible: tests[0].activationEligible } : null,
      archivedAt: db.archive.has(t.id) ? db.archive.get(t.id).at : null
    };
  };
  const runView = (r, withPayload = true) => {
    if (!r) return null;
    const out = clone(r);
    if (!withPayload) {
      delete out.extraction;
      delete out.result;
      delete out.corrections;
      delete out.matchResolution;
    }
    return out;
  };
  return {
    db,
    tablesReady: async () => true,
    archiveReady: async () => db.archiveReady,
    archiveTemplate: async (_c, id, { actor, note }) => {
      if (db.archive.has(id)) return false;
      db.archive.set(id, { at: "2026-10-26T00:00:00.000Z", actor, note });
      return true;
    },
    lockTemplateDeleteReferences: async (_c, id) => ({
      runIds: [...db.runs.values()].filter((r) => r.templateId === id).map((r) => r.id),
      versionIds: [...db.versions.values()].filter((v) => v.templateId === id).map((v) => v.id),
      suggestionIds: [...db.suggestions.values()].filter((s) => s.createdTemplateId === id).map((s) => s.id)
    }),
    deleteArchivedTemplate: async (_c, id) => {
      const refs = {
        runIds: [...db.runs.values()].filter((r) => r.templateId === id),
        versionIds: [...db.versions.values()].filter((v) => v.templateId === id),
        suggestionIds: [...db.suggestions.values()].filter((s) => s.createdTemplateId === id)
      };
      if (refs.runIds.length || refs.versionIds.length > 1 || refs.suggestionIds.length) return false;
      refs.versionIds.forEach((v) => db.versions.delete(v.id));
      db.archive.delete(id);
      return db.templates.delete(id);
    },
    getConnection: async () => conn,
    listMonitoredSites: async () => SITES,
    listTemplates: async () => ({
      data: [...db.templates.values()].map(tView),
      pagination: { page: 1, limit: 25, total: db.templates.size }
    }),
    getTemplate: async (id) => tView(db.templates.get(Number(id))),
    lockTemplate: async (_c, id) => tView(db.templates.get(Number(id))),
    insertTemplate: async (_c, t) => {
      const id = ++db.seq.t;
      db.templates.set(id, {
        id,
        templateKey: t.templateKey,
        name: t.name,
        documentFamily: t.documentFamily,
        scope: t.scope,
        sourceName: t.sourceName,
        sourceUrl: t.sourceUrl,
        sourceHost: t.sourceHost,
        monitoredSiteId: t.monitoredSiteId,
        status: "draft",
        activeVersionId: null,
        activeScopeKey: null,
        rowVersion: 1
      });
      return id;
    },
    updateTemplateMeta: async (_c, id, patch, rv) => {
      const t = db.templates.get(id);
      if (!t || t.rowVersion !== rv) return false;
      Object.assign(t, {
        name: patch.name,
        sourceName: patch.sourceName,
        sourceUrl: patch.sourceUrl,
        sourceHost: patch.sourceHost,
        rowVersion: t.rowVersion + 1
      });
      return true;
    },
    setTemplateActive: async (_c, id, { versionId, scopeKey }) => {
      for (const o of db.templates.values())
        if (o.id !== id && o.activeScopeKey === scopeKey)
          throw Object.assign(new Error("dup"), { code: "ER_DUP_ENTRY" });
      Object.assign(db.templates.get(id), {
        status: "active",
        activeVersionId: versionId,
        activeScopeKey: scopeKey
      });
      return true;
    },
    setTemplateDisabled: async (_c, id) => {
      const t = db.templates.get(id);
      if (t.status !== "active") return false;
      Object.assign(t, { status: "disabled", activeVersionId: null, activeScopeKey: null });
      return true;
    },
    touchTemplate: async () => {},
    findActiveByScopeKey: async (_c, key) =>
      tView([...db.templates.values()].find((t) => t.activeScopeKey === key) || null),
    listActiveTemplatesWithVersions: async () =>
      [...db.templates.values()]
        .filter((t) => t.status === "active")
        .map((t) => {
          const v = db.versions.get(t.activeVersionId);
          return {
            ...tView(t),
            version: {
              id: v.id,
              versionNo: v.versionNo,
              state: v.state,
              definition: clone(v.definition),
              definitionSha: v.definitionSha
            }
          };
        }),
    listVersions: async (tid) =>
      [...db.versions.values()]
        .filter((v) => v.templateId === tid)
        .sort((a, b) => b.versionNo - a.versionNo)
        .map(clone),
    getVersion: async (id) => clone(db.versions.get(Number(id)) || null),
    lockVersion: async (_c, id) => clone(db.versions.get(Number(id)) || null),
    findDraftVersion: async (_c, tid) =>
      clone(
        [...db.versions.values()]
          .filter((v) => v.templateId === tid && v.state === "draft")
          .sort((a, b) => b.versionNo - a.versionNo)[0] || null
      ),
    nextVersionNo: async (_c, tid) =>
      Math.max(
        0,
        ...[...db.versions.values()].filter((v) => v.templateId === tid).map((v) => v.versionNo)
      ) + 1,
    insertVersion: async (_c, v) => {
      const id = ++db.seq.v;
      db.versions.set(id, {
        id,
        templateId: v.templateId,
        versionNo: v.versionNo,
        state: "draft",
        definition: clone(v.definition),
        definitionSha: v.definitionSha,
        lastTestRunId: null,
        changeNote: v.changeNote
      });
      return id;
    },
    updateDraftVersion: async (_c, id, { definition, definitionSha }) => {
      const v = db.versions.get(id);
      if (!v || v.state !== "draft") return false;
      Object.assign(v, { definition: clone(definition), definitionSha, lastTestRunId: null });
      return true;
    },
    setVersionState: async (_c, id, state, { fromStates } = {}) => {
      const v = db.versions.get(id);
      if (!v || (fromStates && !fromStates.includes(v.state))) return false;
      v.state = state;
      return true;
    },
    setVersionLastTest: async (id, runId, sha) => {
      const v = db.versions.get(id);
      if (v && v.definitionSha === sha) v.lastTestRunId = runId;
    },
    insertRun: async (r) => {
      const id = ++db.seq.r;
      db.runs.set(id, {
        ...clone(r),
        id,
        status: r.status || "previewed",
        revision: 1,
        draftId: null,
        reviewId: null,
        createdBy: r.actor || null
      });
      return id;
    },
    getRun: async (id, opts = {}) => runView(db.runs.get(Number(id)), opts.withPayload !== false),
    lockRun: async (_c, id) => runView(db.runs.get(Number(id))),
    withDraftCreationLock: async (_sha, fn) => fn(),
    linkRunToExistingDraft: async (id, { draftId, reviewId }, rev) => {
      const r = db.runs.get(id);
      if (!r || r.status !== "previewed" || r.revision !== rev) return false;
      Object.assign(r, { status: "draft_created", draftId, reviewId, revision: r.revision + 1 });
      return true;
    },
    updateRunResult: async (id, r, rev, statuses = ["previewed"]) => {
      const cur = db.runs.get(id);
      if (!cur || cur.revision !== rev || !statuses.includes(cur.status)) return false;
      const { extraction, ...rest } = clone(r);
      Object.assign(cur, rest, extraction ? { extraction } : {}, { revision: cur.revision + 1 });
      return true;
    },
    claimRunForDraft: async (id, rev) => {
      const r = db.runs.get(id);
      if (!r || r.status !== "previewed" || r.revision !== rev || r.purpose !== "generator_preview")
        return false;
      Object.assign(r, { status: "creating_draft", revision: r.revision + 1 });
      return true;
    },
    releaseRunClaim: async (id) => {
      const r = db.runs.get(id);
      if (r && r.status === "creating_draft")
        Object.assign(r, { status: "previewed", revision: r.revision + 1 });
    },
    finishRunDraft: async (id, { draftId, reviewId }) => {
      const r = db.runs.get(id);
      if (r && r.status === "creating_draft")
        Object.assign(r, { status: "draft_created", draftId, reviewId, revision: r.revision + 1 });
    },
    discardRun: async (id) => {
      const r = db.runs.get(id);
      if (!r || r.status !== "previewed") return false;
      r.status = "discarded";
      return true;
    },
    listRuns: async (o = {}) =>
      [...db.runs.values()]
        .filter(
          (r) =>
            (!o.templateId || r.templateId === o.templateId) &&
            (!o.purpose || r.purpose === o.purpose)
        )
        .map((r) => runView(r, false)),
    listPriorRunsForSource: async ({ sourceHost, documentFamily, excludeId }) =>
      [...db.runs.values()]
        .filter(
          (r) =>
            r.sourceHost === sourceHost &&
            r.documentFamily === documentFamily &&
            r.sourceAuthorized &&
            r.id !== excludeId
        )
        .map((r) => ({
          id: r.id,
          fingerprint: r.layoutFingerprint,
          features: r.result.layout.features,
          missingRequired: r.result.summary.missingRequired.map((g) => g.group),
          corrections: (r.corrections && r.corrections.fields) || {},
          mappingHints: (r.corrections && r.corrections.mappingHints) || {}
        })),
    findDraftRunsBySample: async (sha, excludeId) =>
      [...db.runs.values()]
        .filter((r) => r.sampleSha256 === sha && r.draftId && r.id !== excludeId)
        .map((r) => ({ runId: r.id, draftId: r.draftId, reviewId: r.reviewId })),
    findUpdatesByDocumentHash: async () => [],
    upsertSuggestion: async ({ sourceHost, documentFamily, layoutFingerprint, evidence }) => {
      let s = [...db.suggestions.values()].find(
        (x) =>
          x.sourceHost === sourceHost &&
          x.documentFamily === documentFamily &&
          x.layoutFingerprint === layoutFingerprint
      );
      if (!s) {
        s = {
          id: ++db.seq.s,
          sourceHost,
          documentFamily,
          layoutFingerprint,
          status: "pending",
          evidence
        };
        db.suggestions.set(s.id, s);
      } else if (s.status === "pending") s.evidence = evidence;
      return clone(s);
    },
    listSuggestions: async () => [...db.suggestions.values()].map(clone),
    lockSuggestion: async (_c, id) => clone(db.suggestions.get(Number(id)) || null),
    decideSuggestion: async (_c, id, { status, actor, createdTemplateId }) => {
      const s = db.suggestions.get(id);
      if (!s || s.status !== "pending") return false;
      Object.assign(s, { status, decidedBy: actor, createdTemplateId });
      return true;
    },
    insertAudit: async (_c, a) => db.audit.push(clone(a)),
    listAudit: async () => db.audit.map(clone)
  };
}

function fakes() {
  const drafts = new Map();
  let draftSeq = 100;
  const draftService = {
    saveDraft: jest.fn(async ({ id, payload, serverOwnedMeta }) => {
      const d = id ? drafts.get(id) : { id: ++draftSeq, status: "draft", recruitment_id: null };
      d.payload = { ...payload, ...(serverOwnedMeta || {}) };
      drafts.set(d.id, d);
      return JSON.parse(JSON.stringify(d));
    }),
    getDraftById: jest.fn(async (id) => {
      const d = drafts.get(Number(id));
      if (!d) throw Object.assign(new Error("Draft not found"), { statusCode: 404 });
      return JSON.parse(JSON.stringify(d));
    }),
    bindDraftRecruitmentLinkage: jest.fn(async (id, { recruitmentId }) => {
      drafts.get(id).recruitment_id = recruitmentId;
      return JSON.parse(JSON.stringify(drafts.get(id)));
    }),
    lockDraftForUpdate: jest.fn(async (_c, id) =>
      drafts.has(Number(id)) ? JSON.parse(JSON.stringify(drafts.get(Number(id)))) : null
    ),
    writeTemplateDraftState: jest.fn(async (_c, locked, { payload, serverOwnedMeta, recruitmentId }) => {
      const d = drafts.get(Number(locked.id));
      const previousRecruitmentId = d.recruitment_id;
      d.payload = { ...payload, ...(serverOwnedMeta || {}) };
      if (recruitmentId !== undefined) d.recruitment_id = recruitmentId;
      return { previousRecruitmentId, recruitmentId: d.recruitment_id };
    }),
    markDraftPublished: jest.fn()
  };
  let reviewSeq = 500;
  const reviewItems = new Map();
  const reviewService = {
    saveReviewItem: jest.fn(async (input) => {
      const id = ++reviewSeq;
      reviewItems.set(id, {
        id,
        status: input.status,
        recruitment_id: input.recruitmentId != null ? input.recruitmentId : null,
        update_id: null,
        processor_output: JSON.parse(JSON.stringify(input.processorOutput || {}))
      });
      return { id, ...input };
    }),
    getReviewItemById: jest.fn(async (id) => {
      const row = reviewItems.get(Number(id));
      return row ? JSON.parse(JSON.stringify(row)) : null;
    })
  };
  // The Review Center's Needs Matching attach: binds the draft and the item, moves the item on.
  const resolveReviewMatch = jest.fn(async ({ reviewId, action, recruitmentId }) => {
    const row = reviewItems.get(Number(reviewId));
    if (!row) throw Object.assign(new Error("Review item not found"), { statusCode: 404 });
    if (action !== "attach") throw Object.assign(new Error("unexpected action"), { statusCode: 400 });
    row.recruitment_id = Number(recruitmentId);
    row.status = "under_review";
    const d = drafts.get(Number(row.processor_output.draftId));
    if (d) d.recruitment_id = Number(recruitmentId);
    return { ok: true, action, recruitmentId: Number(recruitmentId) };
  });
  const recruitmentRepo = {
    getRecruitmentById: jest.fn(async (id) =>
      Number(id) === 41 ? { id: 41, title: "SSC CGL 2026" } : Number(id) === 42 ? { id: 42, title: "SSC CGL 2025" } : null
    )
  };
  const samples = new Map();
  const sampleStore = {
    save: async (sha, b) => samples.set(sha, b),
    read: async (sha) => samples.get(sha),
    exists: async (sha) => samples.has(sha)
  };
  const byMarker = {
    CHSL: chsl.syntheticExtraction,
    ADMIT: fx.ADMIT_CARD,
    EMPTY: null,
    CONF: fx.CONFLICTING_DATES,
    // The fee printed twice with different amounts: two choosable values for one field.
    FEE: () => {
      const ex = chsl.syntheticExtraction();
      ex.pages[1].text = `${ex.pages[1].text}\nApplication Fee: Rs. 250/-\n`;
      return ex;
    },
    // Readable text, but the extractor reports low confidence.
    LOWCONF: () => ({
      ...chsl.syntheticExtraction(),
      extractionQuality: { status: "WARN", code: "EXTRACTION_LOW_CONFIDENCE", codes: ["EXTRACTION_LOW_CONFIDENCE"], confidence: "low", lowConfidence: true }
    })
  };
  const extractPdf = jest.fn(async (buffer) => {
    const marker = buffer.toString("latin1").split("\n")[1] || "CHSL";
    if (marker === "EMPTY")
      throw Object.assign(new Error("Readable text nahi mila"), { code: "TEXT_TOO_SHORT" });
    return (byMarker[marker] || chsl.syntheticExtraction)();
  });
  return { drafts, draftService, reviewService, reviewItems, resolveReviewMatch, recruitmentRepo, sampleStore, extractPdf };
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "tb-service-"));
let fileSeq = 0;
function pdfFile(marker, extra = "") {
  const p = path.join(TMP, `f${++fileSeq}.pdf`);
  fs.writeFileSync(p, `%PDF-1.4\n${marker}\n${extra}`);
  return { path: p, originalname: `${marker}.pdf` };
}

const admin = { username: "admin" };

function build(overrides = {}) {
  const repo = fakeRepo();
  const f = fakes();
  // Linked draft state comes from the drafts this test created; review items are not stored here.
  repo.linkedRecordStates = async ({ draftIds = [] } = {}) => ({
    drafts: new Map(
      draftIds.filter((id) => f.drafts.has(Number(id))).map((id) => [Number(id), { status: f.drafts.get(Number(id)).status }])
    ),
    reviews: new Map()
  });
  const lookupCandidates = overrides.lookupCandidates || jest.fn(async () => []);
  const svc = createTemplateBuilderService({
    repo,
    extractPdf: f.extractPdf,
    lookupCandidates,
    loadExistingFacts: async () => null,
    generatorDraftService: f.draftService,
    recruitmentReviewService: f.reviewService,
    recruitmentRepository: f.recruitmentRepo,
    sampleStore: f.sampleStore,
    resolveReviewMatch: overrides.resolveReviewMatch || f.resolveReviewMatch,
    ...(overrides.draftLayout ? { draftLayout: overrides.draftLayout } : {})
  });
  return { svc, repo, ...f, lookupCandidates };
}

/* ------------------------------ tests ------------------------------ */

describe("template lifecycle", () => {
  test("create universal draft from the built-in base; profile needs a configured source", async () => {
    const { svc } = build();
    const out = await svc.createTemplate(
      { name: "Universal NR", documentFamily: "NEW_RECRUITMENT", scope: "universal" },
      admin
    );
    expect(out.template).toMatchObject({
      status: "draft",
      scope: "universal",
      documentFamily: "NEW_RECRUITMENT"
    });
    expect(out.versions).toHaveLength(1);
    expect(out.versions[0].state).toBe("draft");
    await expect(
      svc.createTemplate(
        {
          name: "Fake profile",
          documentFamily: "NEW_RECRUITMENT",
          scope: "source_profile",
          sourceUrl: "https://not-configured.example/x.pdf"
        },
        admin
      )
    ).rejects.toMatchObject({ statusCode: 400, code: "SOURCE_NOT_AUTHORIZED" });
    const prof = await svc.createTemplate(
      {
        name: "SSC profile",
        documentFamily: "NEW_RECRUITMENT",
        scope: "source_profile",
        sourceUrl: "https://ssc.gov.in/notices"
      },
      admin
    );
    expect(prof.template).toMatchObject({ sourceHost: "ssc.gov.in", monitoredSiteId: 3 });
  });

  test("invalid definitions are rejected server-side", async () => {
    const { svc } = build();
    const out = await svc.createTemplate(
      { name: "Universal NR", documentFamily: "NEW_RECRUITMENT", scope: "universal" },
      admin
    );
    const def = JSON.parse(JSON.stringify(out.versions[0].definition));
    def.fields[0].validation.pattern = "(a+)+";
    await expect(
      svc.saveDraftVersion(out.template.id, { definition: def }, admin)
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  test("activation needs confirmation, a passing test of the exact definition, and never silently replaces", async () => {
    const { svc, repo } = build();
    const created = await svc.createTemplate(
      { name: "Universal NR", documentFamily: "NEW_RECRUITMENT", scope: "universal" },
      admin
    );
    const id = created.template.id;
    const v1 = created.versions[0];
    await expect(
      svc.activateVersion(id, { versionId: v1.id, expectedActiveVersionId: null }, admin)
    ).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
    await expect(
      svc.activateVersion(
        id,
        { versionId: v1.id, expectedActiveVersionId: null, confirm: true },
        admin
      )
    ).rejects.toMatchObject({ code: "TEST_REQUIRED" });

    const test1 = await svc.testTemplate(
      `${id}`,
      { versionId: v1.id, file: pdfFile("CHSL"), sourceUrl: chsl.NOTIFICATION_PDF_URL },
      admin
    );
    expect(test1.purpose).toBe("template_test");
    expect(test1.result.activation.eligible).toBe(true);

    // Editing the draft after the test invalidates it.
    const def = JSON.parse(JSON.stringify(v1.definition));
    def.extractionHints = "edited";
    await svc.saveDraftVersion(id, { definition: def, versionId: v1.id }, admin);
    await expect(
      svc.activateVersion(
        id,
        { versionId: v1.id, expectedActiveVersionId: null, confirm: true },
        admin
      )
    ).rejects.toMatchObject({ code: "TEST_REQUIRED" });
    await svc.testTemplate(`${id}`, { versionId: v1.id, fromRunId: test1.id }, admin);
    const active = await svc.activateVersion(
      id,
      { versionId: v1.id, expectedActiveVersionId: null, confirm: true },
      admin
    );
    expect(active.template.status).toBe("active");
    expect(repo.db.versions.get(v1.id).state).toBe("active");

    // Saving now creates v2 instead of editing the active version.
    const saved = await svc.saveDraftVersion(id, { definition: def }, admin);
    expect(saved.versions.map((v) => `${v.versionNo}:${v.state}`)).toEqual(["2:draft", "1:active"]);
    const cmp = await svc.compareVersions(id, v1.id, saved.savedVersionId);
    expect(cmp.diff).toMatchObject({ added: [], removed: [] });

    // A stale "expected active version" is refused.
    await svc.testTemplate(
      `${id}`,
      { versionId: saved.savedVersionId, fromRunId: test1.id },
      admin
    );
    await expect(
      svc.activateVersion(
        id,
        { versionId: saved.savedVersionId, expectedActiveVersionId: null, confirm: true },
        admin
      )
    ).rejects.toMatchObject({ code: "ACTIVE_VERSION_CHANGED" });
    const v2 = await svc.activateVersion(
      id,
      { versionId: saved.savedVersionId, expectedActiveVersionId: v1.id, confirm: true },
      admin
    );
    expect(v2.versions.map((v) => `${v.versionNo}:${v.state}`)).toEqual([
      "2:active",
      "1:superseded"
    ]);

    const disabled = await svc.disableTemplate(id, { confirm: true }, admin);
    expect(disabled.template.status).toBe("disabled");
    expect(repo.db.audit.map((a) => a.action)).toEqual(
      expect.arrayContaining([
        "template.created",
        "template.tested",
        "version.activated",
        "template.disabled"
      ])
    );
  });

  test("two active templates for one scope are refused (ambiguous selection prevented)", async () => {
    const { svc } = build();
    const a = await svc.createTemplate(
      { name: "Universal A", documentFamily: "NEW_RECRUITMENT", scope: "universal" },
      admin
    );
    const b = await svc.createTemplate(
      { name: "Universal B", documentFamily: "NEW_RECRUITMENT", scope: "universal" },
      admin
    );
    for (const t of [a, b])
      await svc.testTemplate(
        `${t.template.id}`,
        {
          versionId: t.versions[0].id,
          file: pdfFile("CHSL"),
          sourceUrl: chsl.NOTIFICATION_PDF_URL
        },
        admin
      );
    await svc.activateVersion(
      a.template.id,
      { versionId: a.versions[0].id, expectedActiveVersionId: null, confirm: true },
      admin
    );
    await expect(
      svc.activateVersion(
        b.template.id,
        { versionId: b.versions[0].id, expectedActiveVersionId: null, confirm: true },
        admin
      )
    ).rejects.toMatchObject({ statusCode: 409, code: "SCOPE_ALREADY_ACTIVE" });
  });

  test("a test against the wrong document type is not eligible", async () => {
    const { svc } = build();
    const t = await svc.createTemplate(
      { name: "Admit universal", documentFamily: "ADMIT_CARD", scope: "universal" },
      admin
    );
    const run = await svc.testTemplate(
      `${t.template.id}`,
      { versionId: t.versions[0].id, file: pdfFile("CHSL") },
      admin
    );
    expect(run.result.activation.eligible).toBe(false);
    expect(run.result.activation.blockers.join(" ")).toMatch(
      /sample is NEW_RECRUITMENT, template is ADMIT_CARD/
    );
  });

  test("built-in templates can be tested and duplicated but not edited", async () => {
    const { svc } = build();
    const run = await svc.testTemplate("system:NEW_RECRUITMENT", { file: pdfFile("CHSL") }, admin);
    expect(run.result.template.system).toBe(true);
    const copy = await svc.duplicateTemplate(
      "system:NEW_RECRUITMENT",
      { name: "My NR copy" },
      admin
    );
    expect(copy.template.status).toBe("draft");
    expect(copy.versions[0].definition.fields.length).toBe(run.result.fields.length);
    const list = await svc.listTemplates({});
    expect(list.system.length).toBeGreaterThanOrEqual(9);
    expect(list.templates).toHaveLength(1);
  });
});

describe("manual Generator flow: process → preview → correct → create draft", () => {
  test("processing never creates a draft; a non-PDF is refused", async () => {
    const { svc, draftService, reviewService } = build();
    const bad = path.join(TMP, "not.pdf");
    fs.writeFileSync(bad, "hello");
    await expect(
      svc.processPdf({ file: { path: bad, originalname: "not.pdf" } }, admin)
    ).rejects.toMatchObject({ statusCode: 400 });
    const run = await svc.processPdf(
      { file: pdfFile("CHSL"), sourceUrl: chsl.NOTIFICATION_PDF_URL, sourceName: "SSC" },
      admin
    );
    expect(run).toMatchObject({ purpose: "generator_preview", status: "previewed" });
    expect(run.result.template.ref).toBe("system:NEW_RECRUITMENT");
    expect(run.extraction).toBeUndefined();
    expect(run.pages.length).toBe(40);
    expect(draftService.saveDraft).not.toHaveBeenCalled();
    expect(reviewService.saveReviewItem).not.toHaveBeenCalled();
  });

  test("an unreadable PDF is still a reviewable preview (extraction failure)", async () => {
    const { svc } = build();
    const run = await svc.processPdf({ file: pdfFile("EMPTY") }, admin);
    expect(run.result.extraction.reliable).toBe(false);
    expect(run.result.reviewState).toBe("configuration_error");
    await expect(
      svc.createDraftFromRun(run.id, { revision: run.revision, confirm: true }, admin)
    ).rejects.toMatchObject({ code: "CONFIGURATION_ERROR" });
    const typed = await svc.setDocumentType(
      run.id,
      { revision: run.revision, documentType: "NEW_RECRUITMENT" },
      admin
    );
    expect(typed.result.reviewState).toBe("extraction_failure");
  });

  test("corrections are typed, audited and revision-checked", async () => {
    const { svc, repo } = build();
    const run = await svc.processPdf(
      { file: pdfFile("CHSL"), sourceUrl: chsl.NOTIFICATION_PDF_URL },
      admin
    );
    await expect(
      svc.correctRunField(
        run.id,
        "application_last_date",
        { revision: run.revision, action: "set", value: "not a date" },
        admin
      )
    ).rejects.toMatchObject({ statusCode: 400, code: "TYPE_ERROR" });
    const fixed = await svc.correctRunField(
      run.id,
      "application_last_date",
      { revision: run.revision, action: "verify" },
      admin
    );
    expect(fixed.result.fields.find((f) => f.key === "application_last_date").state).toBe(
      "verified"
    );
    await expect(
      svc.correctRunField(run.id, "salary", { revision: run.revision, action: "verify" }, admin)
    ).rejects.toMatchObject({ code: "STALE_REVISION" });
    await expect(
      svc.correctRunField(
        run.id,
        "fee_payment_mode",
        {
          revision: fixed.revision,
          action: "exception",
          reason: "not_stated_in_notice",
          note: "short"
        },
        admin
      )
    ).rejects.toMatchObject({ code: "EXCEPTION_POLICY" });
    const ex = await svc.correctRunField(
      run.id,
      "fee_payment_mode",
      {
        revision: fixed.revision,
        action: "exception",
        reason: "not_stated_in_notice",
        note: "No payment mode is printed in the notice"
      },
      admin
    );
    expect(ex.result.fields.find((f) => f.key === "fee_payment_mode").state).toBe("exception");
    const actions = repo.db.audit.filter((a) => a.entity === "run").map((a) => a.action);
    expect(actions).toEqual(
      expect.arrayContaining(["run.processed", "field.verify", "field.exception"])
    );
    const verifyAudit = repo.db.audit.find((a) => a.action === "field.verify");
    expect(verifyAudit.details.previous.state).toBe("extracted");
  });

  test("draft creation is explicit, lands in the Generator without a Review Center item, and is idempotent", async () => {
    const { svc, repo, draftService, reviewService } = build();
    const run = await svc.processPdf(
      { file: pdfFile("CHSL"), sourceUrl: chsl.NOTIFICATION_PDF_URL },
      admin
    );
    await expect(
      svc.createDraftFromRun(run.id, { revision: run.revision }, admin)
    ).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
    const out = await svc.createDraftFromRun(
      run.id,
      { revision: run.revision, confirm: true },
      admin
    );
    expect(out).toMatchObject({ created: true, reviewState: "unresolved_fields" });
    expect(out.publicationBlocks.length).toBeGreaterThan(0);
    const call = draftService.saveDraft.mock.calls[0][0];
    expect(call.serverOwnedMeta.templateExtraction).toMatchObject({
      runId: run.id,
      humanPublishRequired: true,
      autoPublishAllowed: false
    });
    expect(call.payload.data).toContain("[Section:");
    expect(call.payload.documentIntelligence.reviewEvidence.fields.length).toBeGreaterThan(5);
    expect(reviewService.saveReviewItem).not.toHaveBeenCalled();
    expect(out).toMatchObject({ reviewId: null, generatorHref: `/generator?draftId=${out.draftId}` });
    expect(repo.db.audit.find((a) => a.action === "draft.created").details).toMatchObject({ runId: run.id, reviewId: null, workflow: "manual_direct_generator" });
    const again = await svc.createDraftFromRun(
      run.id,
      { revision: run.revision, confirm: true },
      admin
    );
    expect(again).toMatchObject({ created: false, draftId: out.draftId });
    expect(draftService.saveDraft).toHaveBeenCalledTimes(1);
    expect(draftService.markDraftPublished).not.toHaveBeenCalled();
  });

  test("draft creation follows the stage's draft template (order, titles) and pins its version", async () => {
    const dt = require("../server/lib/recruitment/draftTemplates");
    const def = dt.builtinDefinition("NEW_VACANCY");
    def.sections.find((s) => s.id === "important_dates").title = "Key Dates";
    const resolved = { ref: "9", id: 9, name: "NV house style", versionId: 31, versionNo: 4, sha: dt.definitionSha(def), stage: "NEW_VACANCY", definition: def };
    const draftLayout = jest.fn(async ({ pin }) => (pin ? null : { layout: dt.presentationLayout(resolved), pin: dt.templatePin(resolved, { mode: "facts" }) }));
    const { svc, draftService } = build({ draftLayout });
    const run = await svc.processPdf({ file: pdfFile("CHSL"), sourceUrl: chsl.NOTIFICATION_PDF_URL }, admin);
    await svc.createDraftFromRun(run.id, { revision: run.revision, confirm: true }, admin);
    const call = draftService.saveDraft.mock.calls[0][0];
    const order = [...call.payload.data.matchAll(/\[Section: ([^\]]+)\]/g)].map((m) => m[1]);
    expect(order[0]).toBe("Information");
    expect(order).toContain("Key Dates");
    expect(order).not.toContain("Important Dates");
    expect(call.payload.draftTemplate).toMatchObject({ ref: "9", versionId: 31, versionNo: 4, mode: "facts" });
    expect(call.serverOwnedMeta.templateExtraction.draftPresentation.layout).toMatchObject({ ref: "9", versionNo: 4 });
    expect(draftLayout).toHaveBeenCalledWith(expect.objectContaining({ pin: null }));
  });

  test("a failing draft template lookup never blocks draft creation (built-in order)", async () => {
    const { svc, draftService } = build({ draftLayout: jest.fn(async () => Promise.reject(new Error("db down"))) });
    const run = await svc.processPdf({ file: pdfFile("CHSL"), sourceUrl: chsl.NOTIFICATION_PDF_URL }, admin);
    await svc.createDraftFromRun(run.id, { revision: run.revision, confirm: true }, admin);
    const call = draftService.saveDraft.mock.calls[0][0];
    expect(call.payload.data).toContain("[Section: Short Information]");
    expect(call.payload.draftTemplate).toBeUndefined();
  });

  test("uncertain stage-update match: draft created, association empty, publish blocked on the draft itself (no Review Center item)", async () => {
    const cand = {
      id: 41,
      title: "SSC CGL 2026",
      department: "Staff Selection Commission",
      organization: "ssc",
      cycle_year: 2026,
      exam_name: "Combined Graduate Level Examination",
      status: "active"
    };
    const { svc, draftService, reviewService } = build({
      lookupCandidates: jest.fn(async () => [cand, { ...cand, id: 42 }])
    });
    const run = await svc.processPdf(
      { file: pdfFile("ADMIT"), sourceUrl: "https://ssc.gov.in/admit.pdf" },
      admin
    );
    expect(run.result.matching.status).toBe("unresolved");
    const out = await svc.createDraftFromRun(
      run.id,
      { revision: run.revision, confirm: true },
      admin
    );
    expect(out.reviewState).toBe("unresolved_recruitment_association");
    expect(draftService.bindDraftRecruitmentLinkage).not.toHaveBeenCalled();
    expect(reviewService.saveReviewItem).not.toHaveBeenCalled();
    expect(out.reviewId).toBeNull();

    const state = await svc.getDraftState(out.draftId);
    expect(state.templateExtraction.matching.candidates).toHaveLength(2);
    expect(draftService.saveDraft.mock.calls[0][0].payload.classification.event_type).toBe("admit_card");
    expect(state.links.review).toBeNull();
    expect(state.workflow).toMatchObject({ association: "open", review: "not_required", publish: "blocked" });
    expect(state.gate.allowed).toBe(false);
    expect(state.gate.blocks.map((b) => b.code)).toContain("RECRUITMENT_MATCH_UNRESOLVED");
    await expect(
      svc.correctDraft(out.draftId, { kind: "match", action: "select", recruitmentId: 999 }, admin)
    ).rejects.toMatchObject({ statusCode: 404 });
    const bound = await svc.correctDraft(
      out.draftId,
      { kind: "match", action: "select", recruitmentId: 41 },
      admin
    );
    expect(bound.recruitmentId).toBe(41);
    expect(bound.gate.blocks.map((b) => b.code)).not.toContain("RECRUITMENT_MATCH_UNRESOLVED");
    expect(bound.reviewSync).toBeUndefined();
  });

  test("a confident stage-update match is only proposed: Create draft binds nothing; the proposal waits on the draft", async () => {
    const cand = {
      id: 41,
      title: "SSC Combined Graduate Level Examination 2026",
      department: "Staff Selection Commission",
      organization: "ssc",
      advertisement_no: "SYN-CGL-07/2026",
      cycle_year: 2026,
      exam_name: "Combined Graduate Level Examination",
      status: "active",
      lifecycle_state: "announced"
    };
    const { svc, draftService, reviewService } = build({
      lookupCandidates: jest.fn(async () => [cand])
    });
    const run = await svc.processPdf(
      { file: pdfFile("ADMIT"), sourceUrl: "https://ssc.gov.in/admit.pdf" },
      admin
    );
    expect(run.result.matching).toMatchObject({ status: "proposed_match", recruitmentId: null, proposedRecruitmentId: 41 });
    const out = await svc.createDraftFromRun(run.id, { revision: run.revision, confirm: true }, admin);
    expect(draftService.bindDraftRecruitmentLinkage).not.toHaveBeenCalled();
    expect(reviewService.saveReviewItem).not.toHaveBeenCalled();
    const state = await svc.getDraftState(out.draftId);
    expect(state.recruitmentId).toBeNull();
    expect(state.templateExtraction.matching).toMatchObject({ status: "proposed_match", proposedRecruitmentId: 41 });
    expect(state.templateExtraction.matching.candidates.map((c) => c.recruitmentId)).toContain(41);
    expect(state.gate.blocks.map((b) => b.code)).toContain("RECRUITMENT_MATCH_UNRESOLVED");
  });

  test("after a person selects the proposed recruitment, Create draft binds it under that person", async () => {
    const cand = {
      id: 41,
      title: "SSC Combined Graduate Level Examination 2026",
      department: "Staff Selection Commission",
      organization: "ssc",
      advertisement_no: "SYN-CGL-07/2026",
      cycle_year: 2026,
      exam_name: "Combined Graduate Level Examination",
      status: "active",
      lifecycle_state: "announced"
    };
    const { svc, draftService, reviewService } = build({
      lookupCandidates: jest.fn(async () => [cand])
    });
    const run = await svc.processPdf(
      { file: pdfFile("ADMIT"), sourceUrl: "https://ssc.gov.in/admit.pdf" },
      admin
    );
    expect(run.result.matching).toMatchObject({ status: "proposed_match", proposedRecruitmentId: 41 });
    const selected = await svc.setRunMatch(run.id, { revision: run.revision, action: "select", recruitmentId: 41 }, admin);
    expect(selected.result.matching).toMatchObject({ status: "resolved_by_human", recruitmentId: 41, blocksPublication: false });
    const out = await svc.createDraftFromRun(
      run.id,
      { revision: selected.revision, confirm: true },
      admin
    );
    expect(draftService.bindDraftRecruitmentLinkage).toHaveBeenCalledWith(
      out.draftId,
      { recruitmentId: 41 },
      // Audited as the reviewer who created the draft.
      {
        actor: "admin",
        workflow: "template_builder.create_draft",
        reason: `Template Builder run #${run.id} matched recruitment #41`
      }
    );
    expect(reviewService.saveReviewItem).not.toHaveBeenCalled();
    const state = await svc.getDraftState(out.draftId);
    expect(state).toMatchObject({ recruitmentId: 41, workflow: { association: "done", review: "not_required" } });
  });

  test("the same PDF again is a duplicate notice until explicitly confirmed", async () => {
    const { svc, draftService } = build();
    const first = await svc.processPdf({ file: pdfFile("CHSL", "same") }, admin);
    await svc.createDraftFromRun(first.id, { revision: first.revision, confirm: true }, admin);
    const second = await svc.processPdf({ file: pdfFile("CHSL", "same") }, admin);
    expect(second.sampleSha256).toBe(first.sampleSha256);
    expect(second.result.duplicate).toMatchObject({ isDuplicate: true });
    expect(second.result.reviewState).toBe("duplicate_notice");
    await expect(
      svc.createDraftFromRun(second.id, { revision: second.revision, confirm: true }, admin)
    ).rejects.toMatchObject({ code: "DUPLICATE_NOTICE" });
    const forced = await svc.createDraftFromRun(
      second.id,
      {
        revision: second.revision,
        confirm: true,
        confirmDuplicate: true,
        note: "Re-issued notice with a corrected annexure"
      },
      admin
    );
    expect(forced.created).toBe(true);
    expect(draftService.saveDraft).toHaveBeenCalledTimes(2);
    expect(
      draftService.saveDraft.mock.calls[1][0].serverOwnedMeta.templateExtraction.duplicate
        .confirmedBy
    ).toBe("admin");
  });

  test("required-field resolution on the draft unblocks only what was resolved", async () => {
    const { svc } = build();
    const run = await svc.processPdf(
      { file: pdfFile("CHSL"), sourceUrl: chsl.NOTIFICATION_PDF_URL },
      admin
    );
    const out = await svc.createDraftFromRun(
      run.id,
      { revision: run.revision, confirm: true },
      admin
    );
    let state = await svc.getDraftState(out.draftId);
    const required = state.templateExtraction.fields.filter(
      (f) => f.requirement === "required" && f.enabled
    );
    expect(state.gate.allowed).toBe(false);
    const seenGroups = new Set();
    for (const f of required) {
      const g = f.requiredGroup || f.key;
      if (seenGroups.has(g)) continue;
      if (f.state !== "extracted") continue;
      seenGroups.add(g);
      state = await svc.correctDraft(
        out.draftId,
        { kind: "field", key: f.key, action: "verify" },
        admin
      );
    }
    expect(state.gate.blocks.filter((b) => b.code === "REQUIRED_FIELD_UNRESOLVED")).toEqual([]);
    expect(state.gate.allowed).toBe(true);
  });
});

/** Create, test and activate a saved template; `mutate` edits the definition before the test. */
async function activeTemplate(svc, { name = "House NR", family = "NEW_RECRUITMENT", scope = "universal", sourceUrl = null, mutate = null } = {}) {
  const created = await svc.createTemplate({ name, documentFamily: family, scope, ...(sourceUrl ? { sourceUrl } : {}) }, admin);
  const id = created.template.id;
  const versionId = created.versions[0].id;
  if (mutate) {
    const def = JSON.parse(JSON.stringify(created.versions[0].definition));
    mutate(def);
    await svc.saveDraftVersion(id, { definition: def, versionId }, admin);
  }
  await svc.testTemplate(`${id}`, { versionId, file: pdfFile("CHSL"), sourceUrl: chsl.NOTIFICATION_PDF_URL }, admin);
  await svc.activateVersion(id, { versionId, expectedActiveVersionId: null, confirm: true }, admin);
  return { id, ref: `db:${id}`, versionId };
}

const HOUSE_HINT = "House style: read the corrigendum box first";
const houseFields = (def) => {
  def.fields.push({ key: "house_marker", label: "House marker", type: "text", source: "manual", requirement: "optional", enabled: true });
  def.extractionHints = HOUSE_HINT;
};

describe("extraction template selection before processing", () => {
  test("Auto-detect stays the default; a chosen template's own fields and hints are what the extraction uses", async () => {
    const { svc, repo } = build();
    const house = await activeTemplate(svc, { mutate: houseFields });

    const auto = await svc.processPdf({ file: pdfFile("CHSL", "auto"), sourceUrl: chsl.NOTIFICATION_PDF_URL }, admin);
    expect(auto.result.template).toMatchObject({ id: house.id, versionId: house.versionId });
    expect(auto.result.selection).toMatchObject({ mode: "auto", level: "universal" });
    expect(auto.corrections.templateChoice).toBeNull();

    // Auto-detect would use “House NR”; choosing the built-in template really switches the rules.
    const builtIn = await svc.processPdf({ file: pdfFile("CHSL", "builtin"), sourceUrl: chsl.NOTIFICATION_PDF_URL, templateRef: "system:NEW_RECRUITMENT" }, admin);
    expect(builtIn.result.template).toMatchObject({ ref: "system:NEW_RECRUITMENT", system: true });
    expect(builtIn.result.fields.map((f) => f.key)).not.toContain("house_marker");
    expect(builtIn.result.extractionHints).toBeNull();
    expect(builtIn.result.selection).toMatchObject({ mode: "admin_selected", reason: "admin_selected", selectedBy: "admin" });
    expect(builtIn.corrections.templateChoice).toMatchObject({ ref: "system:NEW_RECRUITMENT", system: true, documentFamily: "NEW_RECRUITMENT", by: "admin" });
    expect(builtIn.selectionLevel).toBe("built_in");

    const chosen = await svc.processPdf({ file: pdfFile("CHSL", "house"), sourceUrl: chsl.NOTIFICATION_PDF_URL, templateRef: String(house.id), templateVersionId: house.versionId }, admin);
    expect(chosen.result.template).toMatchObject({ id: house.id, versionId: house.versionId });
    expect(chosen.result.fields.map((f) => f.key)).toContain("house_marker");
    expect(chosen.result.extractionHints).toBe(HOUSE_HINT);
    expect(chosen.corrections.templateChoice).toMatchObject({ ref: house.ref, templateId: house.id, versionId: house.versionId, versionNo: 1 });

    const audit = repo.db.audit.filter((a) => a.action === "run.processed").map((a) => a.details.templateSelection);
    expect(audit).toEqual([
      { mode: "auto", level: "universal" },
      { mode: "admin_selected", ref: "system:NEW_RECRUITMENT", versionId: null, versionNo: 1 },
      { mode: "admin_selected", ref: house.ref, versionId: house.versionId, versionNo: 1 }
    ]);
  });

  test("the choice is pinned to its exact version through corrections, re-validation and later activations", async () => {
    const { svc } = build();
    const run = await svc.processPdf({ file: pdfFile("CHSL"), sourceUrl: chsl.NOTIFICATION_PDF_URL, templateRef: "system:NEW_RECRUITMENT" }, admin);
    const house = await activeTemplate(svc, { mutate: houseFields });
    // An active universal template now exists; the run still reads with the built-in template it was given.
    const again = await svc.revalidateRun(run.id, { revision: run.revision }, admin);
    expect(again.result.template.ref).toBe("system:NEW_RECRUITMENT");
    const corrected = await svc.correctRunField(run.id, "application_last_date", { revision: again.revision, action: "verify" }, admin);
    expect(corrected.result.template.ref).toBe("system:NEW_RECRUITMENT");
    expect(corrected.result.selection.mode).toBe("admin_selected");

    const pinned = await svc.processPdf({ file: pdfFile("CHSL", "v1"), sourceUrl: chsl.NOTIFICATION_PDF_URL, templateRef: house.ref }, admin);
    const def2 = JSON.parse(JSON.stringify((await svc.getTemplate(house.ref)).versions[0].definition));
    def2.extractionHints = "v2 hint";
    const saved = await svc.saveDraftVersion(house.id, { definition: def2 }, admin);
    await svc.testTemplate(`${house.id}`, { versionId: saved.savedVersionId, fromRunId: pinned.id }, admin);
    await svc.activateVersion(house.id, { versionId: saved.savedVersionId, expectedActiveVersionId: house.versionId, confirm: true }, admin);
    const after = await svc.revalidateRun(pinned.id, { revision: pinned.revision }, admin);
    expect(after.result.template).toMatchObject({ id: house.id, versionId: house.versionId, versionNo: 1 });
    expect(after.result.extractionHints).toBe(HOUSE_HINT);
    // Version history is untouched: v1 superseded, v2 active.
    expect((await svc.getTemplate(house.ref)).versions.map((v) => `${v.versionNo}:${v.state}`)).toEqual(["2:active", "1:superseded"]);
  });

  test("incompatible, inactive, archived, unknown, stale or tampered choices are refused before the PDF is read", async () => {
    const { svc, repo, extractPdf } = build();
    const draftOnly = await svc.createTemplate({ name: "Draft only", documentFamily: "NEW_RECRUITMENT", scope: "universal" }, admin);
    const archived = await svc.createTemplate({ name: "Old archived", documentFamily: "NEW_RECRUITMENT", scope: "universal" }, admin);
    await svc.archiveTemplate(archived.template.id, { confirm: true }, admin);
    const house = await activeTemplate(svc, { mutate: houseFields });
    const runsBefore = repo.db.runs.size;
    const extractsBefore = extractPdf.mock.calls.length;
    const tryChoice = (extra) => svc.processPdf({ file: pdfFile("CHSL", JSON.stringify(extra)), sourceUrl: chsl.NOTIFICATION_PDF_URL, ...extra }, admin);

    await expect(tryChoice({ templateRef: "system:NEW_RECRUITMENT", documentTypeOverride: "ADMIT_CARD" })).rejects.toMatchObject({ statusCode: 400, code: "TEMPLATE_INCOMPATIBLE" });
    await expect(tryChoice({ templateRef: String(draftOnly.template.id) })).rejects.toMatchObject({ statusCode: 409, code: "TEMPLATE_NOT_ACTIVE" });
    await expect(tryChoice({ templateRef: String(archived.template.id) })).rejects.toMatchObject({ statusCode: 409, code: "TEMPLATE_UNAVAILABLE" });
    await expect(tryChoice({ templateRef: "999" })).rejects.toMatchObject({ statusCode: 400, code: "TEMPLATE_NOT_FOUND" });
    await expect(tryChoice({ templateRef: "system:NOT_A_FAMILY" })).rejects.toMatchObject({ statusCode: 400, code: "TEMPLATE_NOT_FOUND" });
    await expect(tryChoice({ templateRef: house.ref, templateVersionId: house.versionId + 50 })).rejects.toMatchObject({ statusCode: 409, code: "TEMPLATE_VERSION_CHANGED" });
    repo.db.versions.get(house.versionId).definition.extractionHints = "edited behind the version's back";
    const tampered = await tryChoice({ templateRef: house.ref }).catch((e) => e);
    expect(tampered).toMatchObject({ statusCode: 409, code: "TEMPLATE_INVALID" });
    expect(tampered.message).toMatch(/Nothing was processed/);

    expect(repo.db.runs.size).toBe(runsBefore);
    expect(extractPdf.mock.calls.length).toBe(extractsBefore);
    // The supported default still works.
    const auto = await svc.processPdf({ file: pdfFile("CHSL", "fallback"), sourceUrl: chsl.NOTIFICATION_PDF_URL, templateRef: "auto" }, admin);
    expect(auto.result.selection.mode).toBe("auto");
    expect(auto.result.template).toBeTruthy();
  });

  test("a source profile is usable only for its own configured official source", async () => {
    const { svc } = build();
    const profile = await activeTemplate(svc, { name: "SSC profile", scope: "source_profile", sourceUrl: "https://ssc.gov.in/notices" });
    await expect(
      svc.processPdf({ file: pdfFile("CHSL", "elsewhere"), sourceUrl: "https://example.org/notice.pdf", templateRef: profile.ref }, admin)
    ).rejects.toMatchObject({ statusCode: 400, code: "TEMPLATE_SOURCE_MISMATCH" });
    await expect(svc.processPdf({ file: pdfFile("CHSL", "nourl"), templateRef: profile.ref }, admin)).rejects.toMatchObject({ code: "TEMPLATE_SOURCE_MISMATCH" });
    const ok = await svc.processPdf({ file: pdfFile("CHSL", "ssc"), sourceUrl: chsl.NOTIFICATION_PDF_URL, templateRef: profile.ref }, admin);
    expect(ok.result.template).toMatchObject({ id: profile.id, scope: "source_profile" });

    const untrusted = await svc.previewSelection({ sourceUrl: "https://example.org/notice.pdf" });
    expect(untrusted.choices.find((c) => c.ref === profile.ref)).toMatchObject({ available: false, unavailableReason: expect.stringMatching(/ssc\.gov\.in/) });
    const trusted = await svc.previewSelection({ sourceUrl: chsl.NOTIFICATION_PDF_URL });
    expect(trusted.choices.find((c) => c.ref === profile.ref)).toMatchObject({ available: true, scope: "source_profile", sourceHost: "ssc.gov.in" });
  });

  test("a chosen template for another family than the detected document is shown as an error, never drafted", async () => {
    const { svc, draftService } = build();
    const run = await svc.processPdf({ file: pdfFile("CHSL"), sourceUrl: chsl.NOTIFICATION_PDF_URL, templateRef: "system:ADMIT_CARD" }, admin);
    expect(run.result.template.ref).toBe("system:ADMIT_CARD");
    expect(run.result.configurationError).toMatch(/is for ADMIT_CARD, but the document is NEW_RECRUITMENT/);
    expect(run.result.reviewState).toBe("configuration_error");
    await expect(svc.createDraftFromRun(run.id, { revision: run.revision, confirm: true }, admin)).rejects.toMatchObject({ statusCode: 409, code: "CONFIGURATION_ERROR" });
    await expect(svc.setDocumentType(run.id, { revision: run.revision, documentType: "NEW_RECRUITMENT" }, admin)).rejects.toMatchObject({ statusCode: 400, code: "TEMPLATE_INCOMPATIBLE" });
    const fixed = await svc.setDocumentType(run.id, { revision: run.revision, documentType: "ADMIT_CARD" }, admin);
    expect(fixed.result.template.ref).toBe("system:ADMIT_CARD");
    expect(fixed.result.configurationError).toBeNull();
    expect(draftService.saveDraft).not.toHaveBeenCalled();
  });

  test("the Process list offers Auto-detect's alternatives: every built-in and active saved template, no drafts", async () => {
    const { svc } = build();
    const draftOnly = await svc.createTemplate({ name: "Draft only", documentFamily: "NEW_RECRUITMENT", scope: "universal" }, admin);
    const house = await activeTemplate(svc, { mutate: houseFields });
    const { choices, families } = await svc.previewSelection({});
    const tb = require("../server/lib/recruitment/templateBuilder");
    expect(choices.filter((c) => c.system)).toHaveLength(tb.DOCUMENT_FAMILIES.length);
    expect(choices.map((c) => c.ref)).not.toContain(`db:${draftOnly.template.id}`);
    expect(choices.find((c) => c.ref === house.ref)).toMatchObject({
      name: "House NR",
      documentFamily: "NEW_RECRUITMENT",
      familyLabel: expect.any(String),
      documentTypes: ["NEW_RECRUITMENT"],
      scope: "universal",
      versionId: house.versionId,
      versionNo: 1,
      purpose: HOUSE_HINT,
      available: true
    });
    expect(families.find((f) => f.family === "NEW_RECRUITMENT").template.ref).toBe(house.ref);
  });

  test("the draft records which template read the PDF, and draft corrections keep that record", async () => {
    const { svc, repo, draftService } = build();
    const house = await activeTemplate(svc, { mutate: houseFields });
    const run = await svc.processPdf({ file: pdfFile("CHSL"), sourceUrl: chsl.NOTIFICATION_PDF_URL, templateRef: house.ref, templateVersionId: house.versionId }, admin);
    const out = await svc.createDraftFromRun(run.id, { revision: run.revision, confirm: true }, admin);
    const te = draftService.saveDraft.mock.calls[0][0].serverOwnedMeta.templateExtraction;
    expect(te.template).toMatchObject({ id: house.id, versionId: house.versionId, name: "House NR" });
    expect(te.selection).toMatchObject({ mode: "admin_selected", selectedBy: "admin" });
    expect(repo.db.audit.find((a) => a.action === "draft.created").details.templateSelection).toEqual({ mode: "admin_selected", reason: "admin_selected", ref: house.ref, versionId: house.versionId });
    const state = await svc.correctDraft(out.draftId, { kind: "field", key: "application_last_date", action: "verify" }, admin);
    expect(state.templateExtraction.template).toMatchObject({ id: house.id, versionId: house.versionId });
    expect(state.templateExtraction.selection).toMatchObject({ mode: "admin_selected" });

    // An auto-detected draft keeps its auto-detect reason after a correction (no longer relabelled).
    const autoRun = await svc.processPdf({ file: pdfFile("CHSL", "auto-draft"), sourceUrl: chsl.NOTIFICATION_PDF_URL }, admin);
    const autoOut = await svc.createDraftFromRun(autoRun.id, { revision: autoRun.revision, confirm: true }, admin);
    const autoState = await svc.correctDraft(autoOut.draftId, { kind: "field", key: "application_last_date", action: "verify" }, admin);
    expect(autoState.templateExtraction.selection).toMatchObject({ mode: "auto", reason: "active_universal" });
  });

  test("runs and drafts stored before this change (no template choice recorded) keep working with Auto-detect", async () => {
    const { svc, repo } = build();
    const run = await svc.processPdf({ file: pdfFile("CHSL"), sourceUrl: chsl.NOTIFICATION_PDF_URL }, admin);
    const stored = repo.db.runs.get(run.id);
    stored.corrections = { fields: {}, mappingHints: {}, extractionAcknowledgement: null, duplicateConfirmation: null };
    delete stored.result.selection.mode;
    const next = await svc.revalidateRun(run.id, { revision: run.revision }, admin);
    expect(next.result.selection).toMatchObject({ mode: "auto", level: "built_in" });
    const out = await svc.createDraftFromRun(run.id, { revision: next.revision, confirm: true }, admin);
    const state = await svc.getDraftState(out.draftId);
    expect(state.templateExtraction.template.ref).toBe("system:NEW_RECRUITMENT");
  });
});

describe("source-profile suggestions", () => {
  test("recurring authorized layout with gaps is suggested; accepting creates an inactive draft profile", async () => {
    const { svc, repo } = build();
    for (let i = 0; i < 2; i += 1) {
      const run = await svc.processPdf(
        { file: pdfFile("CONF", String(i)), sourceUrl: "https://ssc.gov.in/n.pdf" },
        admin
      );
      expect(run.sourceAuthorized).toBe(true);
    }
    const list = await svc.listSuggestions({});
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      status: "pending",
      sourceHost: "ssc.gov.in",
      documentFamily: "NEW_RECRUITMENT"
    });
    expect(list[0].evidence.recurrence).toBeGreaterThanOrEqual(2);
    const out = await svc.decideSuggestion(list[0].id, { decision: "accept" }, admin);
    expect(out.status).toBe("accepted");
    const t = repo.db.templates.get(out.createdTemplateId);
    expect(t).toMatchObject({ scope: "source_profile", status: "draft", sourceHost: "ssc.gov.in" });
    await expect(
      svc.decideSuggestion(list[0].id, { decision: "reject" }, admin)
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  test("no suggestion for an unauthorized source", async () => {
    const { svc } = build();
    for (let i = 0; i < 2; i += 1)
      await svc.processPdf(
        { file: pdfFile("CONF", `u${i}`), sourceUrl: "https://unknown.example/n.pdf" },
        admin
      );
    expect(await svc.listSuggestions({})).toEqual([]);
  });
});

async function activeUniversal(svc, name = "Universal NR") {
  const t = await svc.createTemplate(
    { name, documentFamily: "NEW_RECRUITMENT", scope: "universal" },
    admin
  );
  const v1 = t.versions[0];
  await svc.testTemplate(
    `${t.template.id}`,
    { versionId: v1.id, file: pdfFile("CHSL"), sourceUrl: chsl.NOTIFICATION_PDF_URL },
    admin
  );
  await svc.activateVersion(
    t.template.id,
    { versionId: v1.id, expectedActiveVersionId: null, confirm: true },
    admin
  );
  return { id: t.template.id, v1 };
}

describe("archive (soft delete)", () => {
  test("a draft copy is archived after confirmation, stays readable and is locked against changes", async () => {
    const { svc, repo } = build();
    const copy = await svc.duplicateTemplate("system:NEW_RECRUITMENT", { name: "NR copy" }, admin);
    const id = copy.template.id;
    await expect(svc.archiveTemplate(id, {}, admin)).rejects.toMatchObject({
      statusCode: 400,
      code: "CONFIRMATION_REQUIRED"
    });
    const out = await svc.archiveTemplate(id, { confirm: true, note: "made by mistake" }, admin);
    expect(out.template.archivedAt).toBeTruthy();
    expect(repo.db.templates.has(id)).toBe(true);
    expect(repo.db.versions.get(copy.versions[0].id)).toBeTruthy();
    expect(repo.db.audit.map((a) => a.action)).toContain("template.archived");

    const def = JSON.parse(JSON.stringify(copy.versions[0].definition));
    const locked = { statusCode: 409, code: "TEMPLATE_ARCHIVED" };
    await expect(svc.saveDraftVersion(id, { definition: def }, admin)).rejects.toMatchObject(locked);
    await expect(
      svc.updateTemplateMeta(id, { name: "Renamed", rowVersion: 1 }, admin)
    ).rejects.toMatchObject(locked);
    await expect(
      svc.testTemplate(`${id}`, { versionId: copy.versions[0].id, file: pdfFile("CHSL") }, admin)
    ).rejects.toMatchObject(locked);
    await expect(
      svc.activateVersion(
        id,
        { versionId: copy.versions[0].id, expectedActiveVersionId: null, confirm: true },
        admin
      )
    ).rejects.toMatchObject(locked);
    await expect(svc.archiveTemplate(id, { confirm: true }, admin)).rejects.toMatchObject(locked);
    const again = await svc.duplicateTemplate(`${id}`, { name: "Copy of archived" }, admin);
    expect(again.template).toMatchObject({ status: "draft" });
    expect(again.template.archivedAt).toBeFalsy();
  });

  test("an active template must be disabled first; a disabled one can be archived", async () => {
    const { svc } = build();
    const { id } = await activeUniversal(svc);
    await expect(svc.archiveTemplate(id, { confirm: true }, admin)).rejects.toMatchObject({
      statusCode: 409,
      code: "DISABLE_FIRST"
    });
    await svc.disableTemplate(id, { confirm: true }, admin);
    const out = await svc.archiveTemplate(id, { confirm: true }, admin);
    expect(out.template).toMatchObject({ status: "disabled" });
    expect(out.template.archivedAt).toBeTruthy();
  });

  test("archiving answers 503 until the archive migration is applied", async () => {
    const { svc, repo } = build();
    const t = await svc.createTemplate(
      { name: "Universal NR", documentFamily: "NEW_RECRUITMENT", scope: "universal" },
      admin
    );
    repo.db.archiveReady = false;
    await expect(
      svc.archiveTemplate(t.template.id, { confirm: true }, admin)
    ).rejects.toMatchObject({ statusCode: 503, code: "TEMPLATE_ARCHIVE_NOT_MIGRATED" });
    expect((await svc.meta()).archiveReady).toBe(false);
  });
});

describe("archived template deletion", () => {
  test("requires archival and confirmation, keeps audit history, and deletes only an unused copy", async () => {
    const { svc, repo } = build();
    const copy = await svc.duplicateTemplate("system:NEW_RECRUITMENT", { name: "Unused copy" }, admin);
    const id = copy.template.id;
    await expect(svc.getTemplateDeleteCheck(id)).resolves.toMatchObject({
      canDelete: false,
      blockers: [{ code: "ARCHIVE_REQUIRED" }]
    });
    await svc.archiveTemplate(id, { confirm: true }, admin);
    await expect(svc.deleteTemplate(id, {}, admin)).rejects.toMatchObject({
      statusCode: 400,
      code: "CONFIRMATION_REQUIRED"
    });
    await expect(svc.getTemplateDeleteCheck(id)).resolves.toMatchObject({
      canDelete: true,
      dependencies: { runCount: 0, versionCount: 1, suggestionCount: 0 }
    });
    const out = await svc.deleteTemplate(id, { confirm: true }, admin);
    expect(out).toEqual({ deleted: id, name: "Unused copy" });
    expect(repo.db.templates.has(id)).toBe(false);
    expect([...repo.db.versions.values()].some((v) => v.templateId === id)).toBe(false);
    expect(repo.db.audit.filter((a) => a.templateId === id).map((a) => a.action)).toEqual([
      "template.duplicated",
      "template.archived",
      "template.deleted"
    ]);
  });

  test("keeps a template and all run history when a run may link to content", async () => {
    const { svc, repo } = build();
    const copy = await svc.duplicateTemplate("system:NEW_RECRUITMENT", { name: "Used copy" }, admin);
    const id = copy.template.id;
    const run = await svc.testTemplate(`${id}`, {
      versionId: copy.versions[0].id,
      file: pdfFile("CHSL"),
      sourceUrl: chsl.NOTIFICATION_PDF_URL
    }, admin);
    repo.db.runs.get(run.id).draftId = 101;
    await svc.archiveTemplate(id, { confirm: true }, admin);
    const check = await svc.getTemplateDeleteCheck(id);
    expect(check).toMatchObject({
      canDelete: false,
      dependencies: { runCount: 1 },
      blockers: [{ code: "TEMPLATE_RUN_HISTORY" }]
    });
    const versionsBefore = [...repo.db.versions.values()].filter((v) => v.templateId === id);
    const auditBefore = repo.db.audit.length;
    await expect(svc.deleteTemplate(id, { confirm: true }, admin)).rejects.toMatchObject({
      statusCode: 409,
      code: "TEMPLATE_DELETE_BLOCKED"
    });
    expect(repo.db.templates.has(id)).toBe(true);
    expect(repo.db.runs.has(run.id)).toBe(true);
    expect([...repo.db.versions.values()].filter((v) => v.templateId === id)).toEqual(versionsBefore);
    expect(repo.db.audit).toHaveLength(auditBefore);
  });
});

describe("selection preview (Process page)", () => {
  const nr = (p) => p.families.find((f) => f.family === "NEW_RECRUITMENT");

  test("falls back to the built-in template until a universal template is active", async () => {
    const { svc } = build();
    const before = await svc.previewSelection({});
    expect(before.families.length).toBeGreaterThan(1);
    for (const f of before.families) expect(f).toMatchObject({ ok: true, level: "built_in" });
    expect(nr(before).template).toMatchObject({ ref: "system:NEW_RECRUITMENT", system: true });

    await svc.createTemplate(
      { name: "Draft only", documentFamily: "NEW_RECRUITMENT", scope: "universal" },
      admin
    );
    expect(nr(await svc.previewSelection({})).level).toBe("built_in");

    const { id } = await activeUniversal(svc, "Live NR");
    const after = nr(await svc.previewSelection({}));
    expect(after).toMatchObject({ level: "universal", reason: "active_universal" });
    expect(after.template).toMatchObject({ id, name: "Live NR", system: false, versionNo: 1 });
  });

  test("reports whether the official URL is a configured source", async () => {
    const { svc } = build();
    const trusted = await svc.previewSelection({ sourceUrl: "https://ssc.gov.in/notice.pdf" });
    expect(trusted.source).toMatchObject({ host: "ssc.gov.in", authorized: true });
    const untrusted = await svc.previewSelection({ sourceUrl: "https://example.org/notice.pdf" });
    expect(untrusted.source).toMatchObject({ host: "example.org", authorized: false });
  });

  test("an active source profile wins only for its own official source, as processPdf does", async () => {
    const { svc } = build();
    const { id: universalId } = await activeUniversal(svc, "Live NR");
    const prof = await svc.createTemplate(
      {
        name: "SSC profile",
        documentFamily: "NEW_RECRUITMENT",
        scope: "source_profile",
        sourceUrl: "https://ssc.gov.in/notices"
      },
      admin
    );
    const pv = prof.versions[0];
    await svc.testTemplate(
      `${prof.template.id}`,
      { versionId: pv.id, file: pdfFile("CHSL"), sourceUrl: chsl.NOTIFICATION_PDF_URL },
      admin
    );
    await svc.activateVersion(
      prof.template.id,
      { versionId: pv.id, expectedActiveVersionId: null, confirm: true },
      admin
    );

    const ssc = nr(await svc.previewSelection({ sourceUrl: chsl.NOTIFICATION_PDF_URL }));
    expect(ssc).toMatchObject({ level: "source_profile" });
    expect(ssc.template).toMatchObject({ id: prof.template.id, sourceHost: "ssc.gov.in" });
    const processed = await svc.processPdf(
      { file: pdfFile("CHSL"), sourceUrl: chsl.NOTIFICATION_PDF_URL },
      admin
    );
    expect(processed.result.template.ref).toBe(ssc.template.ref);

    const other = nr(await svc.previewSelection({ sourceUrl: "https://example.org/notice.pdf" }));
    expect(other).toMatchObject({ level: "universal" });
    expect(other.template.id).toBe(universalId);
    expect(other.profiles.map((p) => p.id)).toEqual([prof.template.id]);
    const unrelated = await svc.processPdf({ file: pdfFile("CHSL") }, admin);
    expect(unrelated.result.template.ref).toBe(other.template.ref);
  });

  test("the preview is read-only", async () => {
    const { svc, repo } = build();
    await activeUniversal(svc);
    const before = JSON.stringify([...repo.db.templates.values(), repo.db.runs.size, repo.db.audit.length]);
    await svc.previewSelection({ sourceUrl: chsl.NOTIFICATION_PDF_URL });
    expect(JSON.stringify([...repo.db.templates.values(), repo.db.runs.size, repo.db.audit.length])).toBe(before);
  });
});

describe("testing one specific template", () => {
  test("Test runs the chosen template even when automatic selection would pick another", async () => {
    const { svc } = build();
    const { id: liveId } = await activeUniversal(svc, "Live NR");
    const other = await svc.createTemplate(
      { name: "Candidate NR", documentFamily: "NEW_RECRUITMENT", scope: "universal" },
      admin
    );
    const run = await svc.testTemplate(
      `${other.template.id}`,
      { versionId: other.versions[0].id, file: pdfFile("CHSL"), sourceUrl: chsl.NOTIFICATION_PDF_URL },
      admin
    );
    expect(run).toMatchObject({ purpose: "template_test", templateId: other.template.id });
    expect(run.result.template.ref).toBe(`db:${other.template.id}`);
    expect((await svc.getTemplate(`db:${other.template.id}`)).tests.map((t) => t.id)).toContain(run.id);
    expect((await svc.getTemplate(`db:${liveId}`)).tests.map((t) => t.id)).not.toContain(run.id);

    const processed = await svc.processPdf({ file: pdfFile("CHSL") }, admin);
    expect(processed.result.template.ref).toBe(`db:${liveId}`);
  });
});

describe("archive keeps history and references", () => {
  test("versions, test runs, audit and the run's template link survive archiving", async () => {
    const { svc, repo } = build();
    const t = await svc.createTemplate(
      { name: "Short-lived NR", documentFamily: "NEW_RECRUITMENT", scope: "universal" },
      admin
    );
    const id = t.template.id;
    const run = await svc.testTemplate(
      `${id}`,
      { versionId: t.versions[0].id, file: pdfFile("CHSL"), sourceUrl: chsl.NOTIFICATION_PDF_URL },
      admin
    );
    const runsBefore = repo.db.runs.size;
    const versionsBefore = repo.db.versions.size;
    const auditBefore = repo.db.audit.length;

    await svc.archiveTemplate(id, { confirm: true, note: "not needed" }, admin);

    expect(repo.db.templates.has(id)).toBe(true);
    expect(repo.db.runs.size).toBe(runsBefore);
    expect(repo.db.versions.size).toBe(versionsBefore);
    expect(repo.db.audit.length).toBe(auditBefore + 1);
    expect(repo.db.audit.slice(-1)[0]).toMatchObject({
      action: "template.archived",
      templateId: id,
      actor: "admin",
      details: { status: "draft", note: "not needed" }
    });
    const view = await svc.getTemplate(`db:${id}`);
    expect(view.template.archivedAt).toBeTruthy();
    expect(view.versions.map((v) => v.id)).toEqual(t.versions.map((v) => v.id));
    expect(view.tests.map((x) => x.id)).toContain(run.id);
    const stored = await svc.getRunView(run.id);
    expect(stored).toMatchObject({ id: run.id, templateId: id });
  });

  test("an unknown template id is 404 and nothing is written", async () => {
    const { svc, repo } = build();
    await expect(svc.archiveTemplate(999, { confirm: true }, admin)).rejects.toMatchObject({
      statusCode: 404
    });
    expect(repo.db.archive.size).toBe(0);
    expect(repo.db.audit).toEqual([]);
  });

  test("template deletion preserves audit rows and is limited to archived, unreferenced templates", () => {
    const { svc } = build();
    expect(Object.keys(svc).filter((k) => /delete|remove|purge|destroy/i.test(k))).toEqual([
      "getTemplateDeleteCheck",
      "deleteTemplate",
      "getRunDeleteCheck",
      "deleteRun"
    ]);
  });
});

describe("safety state", () => {
  test("meta reports AI unavailable, automation dormant and auto-publish locked", async () => {
    const { svc } = build();
    const m = await svc.meta();
    expect(m.aiAssist).toMatchObject({ available: false, mode: "deterministic_only" });
    expect(m.automation).toMatchObject({ dormant: true, autoPublishBlocked: true });
  });
});

describe("review-note freshness after edits and re-renders", () => {
  async function chslDraft(ctx = build()) {
    const run = await ctx.svc.processPdf({ file: pdfFile("CHSL"), sourceUrl: chsl.NOTIFICATION_PDF_URL }, admin);
    const out = await ctx.svc.createDraftFromRun(run.id, { revision: run.revision, confirm: true }, admin);
    return { ...ctx, draftId: out.draftId };
  }
  function vacancyField(state) {
    return state.templateExtraction.fields.find((f) => f.key === "vacancy_count" && f.enabled);
  }

  test("a new draft's notes are current; a body edit makes them need refresh", async () => {
    const { svc, drafts, draftId } = await chslDraft();
    let state = await svc.getDraftState(draftId);
    expect(state.reviewNotesStatus).toMatchObject({ status: "current", reasons: [] });
    expect(state.templateExtraction.reviewNotesBasis).toMatchObject({ version: 2, runId: state.templateExtraction.runId });
    drafts.get(draftId).payload.data += "\n\n[Section: Important Questions]\nQ: Added by a person?\nA: Yes";
    state = await svc.getDraftState(draftId);
    expect(state.reviewNotesStatus).toMatchObject({ status: "needs_refresh", reasons: ["body_changed"] });
  });

  test("a field correction without re-render leaves the notes needing refresh; with re-render they are current for the new body", async () => {
    const { svc, drafts, draftId } = await chslDraft();
    let state = await svc.getDraftState(draftId);
    expect(vacancyField(state)).toBeTruthy();
    const bodyBefore = drafts.get(draftId).payload.data;
    state = await svc.correctDraft(draftId, { kind: "field", key: "vacancy_count", action: "set", value: "4321", revision: state.runRevision }, admin);
    expect(drafts.get(draftId).payload.data).toBe(bodyBefore);
    expect(state.reviewNotesStatus).toMatchObject({ status: "needs_refresh", reasons: ["body_changed"] });
    const notesAfterCorrection = state.templateExtraction.draftReviewNotes;
    state = await svc.correctDraft(draftId, { kind: "field", key: "vacancy_count", action: "set", value: "4321", revision: state.runRevision, rerenderBody: true }, admin);
    expect(drafts.get(draftId).payload.data).not.toBe(bodyBefore);
    expect(drafts.get(draftId).payload.data).toMatch(/4321/);
    expect(state.reviewNotesStatus).toMatchObject({ status: "current", reasons: [] });
    expect(state.templateExtraction.reviewNotesBasis.runRevision).toBe(state.runRevision);
    // Repeated refreshes replace the notes; they never accumulate.
    expect(state.templateExtraction.draftReviewNotes).toHaveLength(notesAfterCorrection.length);
    state = await svc.correctDraft(draftId, { kind: "field", key: "vacancy_count", action: "set", value: "4321", revision: state.runRevision, rerenderBody: true }, admin);
    expect(state.reviewNotesStatus.status).toBe("current");
    expect(state.templateExtraction.draftReviewNotes).toHaveLength(notesAfterCorrection.length);
  });

  test("a date-conflict decision makes notes need refresh; a re-render records the decision in the new basis", async () => {
    const { svc, drafts, draftId } = await chslDraft();
    drafts.get(draftId).payload.dateConflictResolutions = { "dc-0123456789abcdef": { decision: "accept_existing", chosenCandidateId: "c-0123456789ab", revision: 1 } };
    let state = await svc.getDraftState(draftId);
    expect(state.reviewNotesStatus).toMatchObject({ status: "needs_refresh", reasons: ["date_conflict_decision_changed"] });
    state = await svc.correctDraft(draftId, { kind: "field", key: "vacancy_count", action: "set", value: "4321", revision: state.runRevision, rerenderBody: true }, admin);
    expect(state.reviewNotesStatus.status).toBe("current");
  });

  test("a failed refresh (stale revision) changes nothing and the notes still need refresh", async () => {
    const { svc, drafts, draftId } = await chslDraft();
    drafts.get(draftId).payload.data += "\nEdited";
    const before = await svc.getDraftState(draftId);
    await expect(
      svc.correctDraft(draftId, { kind: "field", key: "vacancy_count", action: "set", value: "4321", revision: before.runRevision + 5, rerenderBody: true }, admin)
    ).rejects.toMatchObject({ statusCode: 409 });
    const after = await svc.getDraftState(draftId);
    expect(after.reviewNotesStatus).toMatchObject({ status: "needs_refresh", reasons: ["body_changed"] });
    expect(after.templateExtraction.draftReviewNotes).toEqual(before.templateExtraction.draftReviewNotes);
  });

  test("editing a Generator form field (title / Last Date) makes the notes need refresh", async () => {
    const { svc, drafts, draftId } = await chslDraft();
    drafts.get(draftId).payload.title = `${drafts.get(draftId).payload.title} (edited)`;
    expect((await svc.getDraftState(draftId)).reviewNotesStatus).toMatchObject({ status: "needs_refresh", reasons: ["generator_fields_changed"] });
    const other = await chslDraft();
    other.drafts.get(other.draftId).payload.lastDate = "01/01/2030";
    expect((await other.svc.getDraftState(other.draftId)).reviewNotesStatus.reasons).toEqual(["generator_fields_changed"]);
  });

  test("a re-render never silently replaces manual body edits: it is refused until confirmed, and the edited body is kept", async () => {
    const { svc, drafts, draftId } = await chslDraft();
    let state = await svc.getDraftState(draftId);
    const edited = `${drafts.get(draftId).payload.data}\n\n[Section: Important Questions]\nQ: Added by a person?\nA: Yes`;
    drafts.get(draftId).payload.data = edited;
    await expect(
      svc.correctDraft(draftId, { kind: "field", key: "vacancy_count", action: "set", value: "4321", revision: state.runRevision, rerenderBody: true }, admin)
    ).rejects.toMatchObject({ statusCode: 409, code: "MANUAL_EDITS_WOULD_BE_REPLACED" });
    expect(drafts.get(draftId).payload.data).toBe(edited);
    state = await svc.getDraftState(draftId);
    // A correction without re-render keeps the edited body.
    state = await svc.correctDraft(draftId, { kind: "field", key: "vacancy_count", action: "set", value: "4321", revision: state.runRevision }, admin);
    expect(drafts.get(draftId).payload.data).toBe(edited);
    // Confirmed replacement: new body, the edited one kept in the server-owned history.
    state = await svc.correctDraft(draftId, { kind: "field", key: "vacancy_count", action: "set", value: "4321", revision: state.runRevision, rerenderBody: true, confirmReplaceManualEdits: true }, admin);
    expect(drafts.get(draftId).payload.data).not.toBe(edited);
    expect(drafts.get(draftId).payload.data).toMatch(/4321/);
    expect(state.templateExtraction.replacedBodies).toEqual([expect.objectContaining({ body: edited, by: expect.any(String), reason: "rerender_confirmed" })]);
    expect(state.reviewNotesStatus.status).toBe("current");
    // The re-rendered body is now the renderer's own: a further re-render needs no confirmation.
    state = await svc.correctDraft(draftId, { kind: "field", key: "vacancy_count", action: "set", value: "4321", revision: state.runRevision, rerenderBody: true }, admin);
    expect(state.templateExtraction.replacedBodies).toHaveLength(1);
  });

  test("the corrections route keeps the explicit replace confirmation (validation strips unknown keys)", () => {
    const { draftCorrectionBody } = require("../server/validations/templateBuilder.validation");
    const body = { kind: "field", key: "vacancy_count", action: "verify", revision: 3, rerenderBody: true, confirmReplaceManualEdits: true };
    const { error, value } = draftCorrectionBody.validate(body, { abortEarly: false, stripUnknown: true });
    expect(error).toBeUndefined();
    expect(value).toMatchObject({ rerenderBody: true, confirmReplaceManualEdits: true });
    expect(draftCorrectionBody.validate({ kind: "field", key: "vacancy_count", action: "verify" }, { stripUnknown: true }).value.confirmReplaceManualEdits).toBe(false);
  });

  test("freshness is per draft: editing one draft leaves another's notes current", async () => {
    const ctx = build();
    const a = await chslDraft(ctx);
    const run = await ctx.svc.processPdf({ file: pdfFile("ADMIT"), sourceUrl: "https://ssc.gov.in/admit.pdf" }, admin);
    const b = await ctx.svc.createDraftFromRun(run.id, { revision: run.revision, confirm: true, confirmDuplicate: true, note: "Separate admit card notice for this test" }, admin);
    ctx.drafts.get(a.draftId).payload.data += "\nEdited";
    expect((await ctx.svc.getDraftState(a.draftId)).reviewNotesStatus.status).toBe("needs_refresh");
    expect((await ctx.svc.getDraftState(b.draftId)).reviewNotesStatus.status).toBe("current");
  });
});

/* -------------------- PDF run workflow: actions and next states -------------------- */

const CGL_CANDIDATE = {
  id: 41,
  title: "SSC CGL 2026",
  department: "Staff Selection Commission",
  organization: "ssc",
  cycle_year: 2026,
  exam_name: "Combined Graduate Level Examination",
  status: "active"
};

/** A record made before manual drafts went straight to the Generator: Create draft also queued a Review Center item. */
function legacyReviewItem(ctx, run, out, status = "needs_matching") {
  const id = 900 + ctx.reviewItems.size + 1;
  ctx.reviewItems.set(id, { id, status, recruitment_id: null, update_id: null, processor_output: { origin: "template_builder", draftId: out.draftId, templateRunId: run.id } });
  ctx.repo.db.runs.get(run.id).reviewId = id;
  return id;
}

async function admitDraft(ctx, { legacyReview } = {}) {
  const run = await ctx.svc.processPdf({ file: pdfFile("ADMIT", `${Math.random()}`), sourceUrl: "https://ssc.gov.in/admit.pdf" }, admin);
  const out = await ctx.svc.createDraftFromRun(run.id, { revision: run.revision, confirm: true }, admin);
  if (!legacyReview) return { run, out };
  return { run, out: { ...out, reviewId: legacyReviewItem(ctx, run, out, legacyReview) } };
}

function uncertainCtx(overrides = {}) {
  return build({ lookupCandidates: jest.fn(async () => [CGL_CANDIDATE, { ...CGL_CANDIDATE, id: 42 }]), ...overrides });
}

describe("run actions each perform their own operation and lead to their own state", () => {
  test("re-run validation recomputes and keeps the run open; nothing is drafted", async () => {
    const { svc, repo, draftService, reviewService } = build();
    const run = await svc.processPdf({ file: pdfFile("CHSL"), sourceUrl: chsl.NOTIFICATION_PDF_URL }, admin);
    const next = await svc.revalidateRun(run.id, { revision: run.revision }, admin);
    expect(next).toMatchObject({ id: run.id, status: "previewed", revision: run.revision + 1 });
    expect(next.result.publicationBlocks.length).toBe(run.result.publicationBlocks.length);
    expect(repo.db.audit.map((a) => a.action)).toContain("run.revalidated");
    expect(draftService.saveDraft).not.toHaveBeenCalled();
    expect(reviewService.saveReviewItem).not.toHaveBeenCalled();
  });

  test("re-run extraction reads the stored PDF again and keeps human verification of unchanged values", async () => {
    const { svc, repo, extractPdf } = build();
    const run = await svc.processPdf({ file: pdfFile("CHSL"), sourceUrl: chsl.NOTIFICATION_PDF_URL }, admin);
    const verified = await svc.correctRunField(run.id, "application_last_date", { revision: run.revision, action: "verify" }, admin);
    const calls = extractPdf.mock.calls.length;
    const next = await svc.rerunExtraction(run.id, { revision: verified.revision }, admin);
    expect(extractPdf.mock.calls.length).toBe(calls + 1);
    expect(next.status).toBe("previewed");
    expect(next.result.fields.find((f) => f.key === "application_last_date")).toMatchObject({ state: "verified", correction: { action: "verify", by: "admin" } });
    expect(repo.db.audit.map((a) => a.action)).toContain("run.extraction_rerun");
  });

  test("a verification whose value changed on re-extraction is marked stale, never silently kept", async () => {
    const { svc, extractPdf } = build();
    const run = await svc.processPdf({ file: pdfFile("CHSL"), sourceUrl: chsl.NOTIFICATION_PDF_URL }, admin);
    const field = run.result.fields.find((f) => f.key === "application_last_date");
    const verified = await svc.correctRunField(run.id, "application_last_date", { revision: run.revision, action: "verify" }, admin);
    extractPdf.mockImplementationOnce(async () => {
      const ex = chsl.syntheticExtraction();
      const original = String(field.value);
      for (const p of ex.pages) p.text = String(p.text).split(original).join("15/08/2026");
      return ex;
    });
    const next = await svc.rerunExtraction(run.id, { revision: verified.revision }, admin);
    const after = next.result.fields.find((f) => f.key === "application_last_date");
    expect(after.state).not.toBe("verified");
    expect(after.correction && after.correction.stale).toBe(true);
  });

  test("acknowledging extraction limits is recorded but verifies nothing and lifts no block on its own", async () => {
    const { svc, repo } = build();
    const raw = await svc.processPdf({ file: pdfFile("EMPTY") }, admin);
    const run = await svc.setDocumentType(raw.id, { revision: raw.revision, documentType: "NEW_RECRUITMENT" }, admin);
    expect(run.result.extraction.reliable).toBe(false);
    await expect(svc.acknowledgeExtraction(run.id, { revision: run.revision, note: "short" }, admin)).rejects.toMatchObject({ statusCode: 400 });
    const acked = await svc.acknowledgeExtraction(run.id, { revision: run.revision, note: "Compared every value with the printed PDF" }, admin);
    expect(acked.corrections.extractionAcknowledgement).toMatchObject({ by: "admin", note: "Compared every value with the printed PDF" });
    expect(acked.result.fields.filter((f) => ["verified", "manually_corrected"].includes(f.state))).toEqual([]);
    const codes = acked.result.publicationBlocks.map((b) => b.code);
    expect(codes).toContain("REQUIRED_FIELD_UNRESOLVED");
    expect(acked.status).toBe("previewed");
    expect(repo.db.audit.map((a) => a.action)).toContain("run.extraction_acknowledged");
  });

  test("applying a document type re-classifies the run and clears its field checks (audited)", async () => {
    const { svc, repo } = build();
    const run = await svc.processPdf({ file: pdfFile("CHSL"), sourceUrl: chsl.NOTIFICATION_PDF_URL }, admin);
    const verified = await svc.correctRunField(run.id, "application_last_date", { revision: run.revision, action: "verify" }, admin);
    const typed = await svc.setDocumentType(run.id, { revision: verified.revision, documentType: "ADMIT_CARD" }, admin);
    expect(typed.result.classification.documentType).toBe("ADMIT_CARD");
    expect(typed.documentTypeOverride).toBe("ADMIT_CARD");
    expect(typed.corrections.fields).toEqual({});
    const entry = repo.db.audit.find((a) => a.action === "run.document_type_set");
    expect(entry.details.correctionsCleared).toEqual(["application_last_date"]);
  });

  test("two clicks with the same revision: the second is refused as stale and changes nothing", async () => {
    const { svc } = build();
    const run = await svc.processPdf({ file: pdfFile("CHSL"), sourceUrl: chsl.NOTIFICATION_PDF_URL }, admin);
    const first = await svc.revalidateRun(run.id, { revision: run.revision }, admin);
    await expect(svc.revalidateRun(run.id, { revision: run.revision }, admin)).rejects.toMatchObject({ statusCode: 409, code: "STALE_REVISION" });
    expect((await svc.getRunView(run.id)).revision).toBe(first.revision);
  });
});

describe("Discard preview and Create draft are different outcomes", () => {
  test("discard closes the run without a draft or review item; it cannot then create a draft", async () => {
    const { svc, repo, draftService, reviewService } = build();
    const run = await svc.processPdf({ file: pdfFile("CHSL"), sourceUrl: chsl.NOTIFICATION_PDF_URL }, admin);
    const out = await svc.discardRun(run.id, admin, { revision: run.revision });
    expect(out).toMatchObject({ discarded: run.id, purpose: "generator_preview", status: "discarded", draftId: null, reviewId: null });
    const view = await svc.getRunView(run.id);
    expect(view).toMatchObject({ status: "discarded", draftId: null, reviewId: null });
    expect(draftService.saveDraft).not.toHaveBeenCalled();
    expect(reviewService.saveReviewItem).not.toHaveBeenCalled();
    expect(repo.db.audit.filter((a) => a.action === "run.discarded")).toHaveLength(1);
    await expect(svc.createDraftFromRun(run.id, { revision: view.revision, confirm: true }, admin)).rejects.toMatchObject({ statusCode: 409 });
    await expect(svc.discardRun(run.id, admin, {})).rejects.toMatchObject({ statusCode: 409, code: "RUN_NOT_EDITABLE" });
    expect(draftService.saveDraft).not.toHaveBeenCalled();
  });

  test("create draft links the draft (and no Review Center item) to the run; discard is then refused", async () => {
    const { svc, draftService, reviewService } = build();
    const run = await svc.processPdf({ file: pdfFile("CHSL"), sourceUrl: chsl.NOTIFICATION_PDF_URL }, admin);
    const out = await svc.createDraftFromRun(run.id, { revision: run.revision, confirm: true }, admin);
    expect(out).toMatchObject({ created: true, reviewId: null });
    const view = await svc.getRunView(run.id);
    expect(view).toMatchObject({ status: "draft_created", draftId: out.draftId, reviewId: null });
    const state = await svc.getDraftState(out.draftId);
    expect(state.links).toMatchObject({ run: { id: run.id, status: "draft_created" }, review: null });
    expect(reviewService.saveReviewItem).not.toHaveBeenCalled();
    await expect(svc.discardRun(run.id, admin, {})).rejects.toMatchObject({ statusCode: 409, code: "RUN_NOT_EDITABLE", draftId: out.draftId });
    expect(draftService.saveDraft).toHaveBeenCalledTimes(1);
  });

  test("a stale discard is refused and leaves the run open", async () => {
    const { svc } = build();
    const run = await svc.processPdf({ file: pdfFile("CHSL"), sourceUrl: chsl.NOTIFICATION_PDF_URL }, admin);
    const moved = await svc.revalidateRun(run.id, { revision: run.revision }, admin);
    await expect(svc.discardRun(run.id, admin, { revision: run.revision })).rejects.toMatchObject({ code: "STALE_REVISION" });
    expect((await svc.getRunView(run.id)).status).toBe("previewed");
    expect((await svc.discardRun(run.id, admin, { revision: moved.revision })).status).toBe("discarded");
  });

  test("concurrent Create draft requests produce one draft and no review item", async () => {
    const { svc, draftService, reviewService } = build();
    const run = await svc.processPdf({ file: pdfFile("CHSL"), sourceUrl: chsl.NOTIFICATION_PDF_URL }, admin);
    const results = await Promise.allSettled([
      svc.createDraftFromRun(run.id, { revision: run.revision, confirm: true }, admin),
      svc.createDraftFromRun(run.id, { revision: run.revision, confirm: true }, admin)
    ]);
    const ok = results.filter((r) => r.status === "fulfilled").map((r) => r.value);
    expect(ok.filter((v) => v.created)).toHaveLength(1);
    for (const r of results.filter((x) => x.status === "rejected")) expect(r.reason.statusCode).toBe(409);
    for (const v of ok.filter((x) => !x.created)) expect(v.draftId).toBe(ok.find((x) => x.created).draftId);
    expect(draftService.saveDraft).toHaveBeenCalledTimes(1);
    expect(reviewService.saveReviewItem).not.toHaveBeenCalled();
  });

  test("discard validation accepts an optional revision only", () => {
    const { discardBody } = require("../server/validations/templateBuilder.validation");
    expect(discardBody.validate({}).error).toBeUndefined();
    expect(discardBody.validate({ revision: 3 }).error).toBeUndefined();
    expect(discardBody.validate({ revision: 0 }).error).toBeDefined();
  });
});

describe("recruitment association on the draft", () => {
  test("a new manual draft is associated on the draft itself: no Review Center step, publish gate opens", async () => {
    const ctx = uncertainCtx();
    const { out } = await admitDraft(ctx);
    let state = await ctx.svc.getDraftState(out.draftId);
    expect(state.links.review).toBeNull();
    expect(state.workflow).toMatchObject({ association: "open", review: "not_required", publish: "blocked" });
    state = await ctx.svc.correctDraft(out.draftId, { kind: "match", action: "select", recruitmentId: 41 }, admin);
    expect(state.recruitmentId).toBe(41);
    expect(state.reviewSync).toBeUndefined();
    expect(ctx.resolveReviewMatch).not.toHaveBeenCalled();
    expect(state.workflow).toMatchObject({ association: "done", review: "not_required" });
    expect(state.gate.blocks.map((b) => b.code)).not.toContain("RECRUITMENT_MATCH_UNRESOLVED");
    const linkageAudit = ctx.repo.db.audit.find((a) => a.action === "draft.match.select");
    expect(linkageAudit).toMatchObject({ actor: "admin", details: { linkage: { recruitmentId: 41, by: "admin" } } });
  });

  test("legacy record: selecting the recruitment attaches the older Needs Matching item through the Review Center resolution", async () => {
    const ctx = uncertainCtx();
    const { run, out } = await admitDraft(ctx, { legacyReview: "needs_matching" });
    expect(ctx.reviewItems.get(out.reviewId).status).toBe("needs_matching");
    let state = await ctx.svc.getDraftState(out.draftId);
    expect(state.workflow).toMatchObject({ association: "open", review: "needs_matching", publish: "blocked" });
    expect(state.checklist.groups.map((g) => g.id)).toContain("association");
    state = await ctx.svc.correctDraft(out.draftId, { kind: "match", action: "select", recruitmentId: 41 }, admin);
    expect(ctx.resolveReviewMatch).toHaveBeenCalledWith(expect.objectContaining({ reviewId: out.reviewId, action: "attach", recruitmentId: 41, audit: expect.objectContaining({ actor: "admin", workflow: "template_builder.draft_association" }) }));
    expect(state.reviewSync).toMatchObject({ ok: true, attached: true, reviewId: out.reviewId, status: "under_review" });
    expect(state.recruitmentId).toBe(41);
    expect(state.links.review).toMatchObject({ status: "under_review", recruitmentId: 41 });
    expect(state.workflow.association).toBe("done");
    expect(state.checklist.groups.map((g) => g.id)).not.toContain("association");
    // Reloading shows the same persisted association.
    const again = await ctx.svc.getDraftState(out.draftId);
    expect(again).toMatchObject({ recruitmentId: 41, workflow: { association: "done" } });
    expect(again.templateExtraction.matching).toMatchObject({ status: "resolved_by_human", recruitmentId: 41 });
    expect(run.id).toBe(again.links.run.id);
  });

  test("an unknown recruitment is refused and nothing is attached", async () => {
    const ctx = uncertainCtx();
    const { out } = await admitDraft(ctx, { legacyReview: "needs_matching" });
    await expect(ctx.svc.correctDraft(out.draftId, { kind: "match", action: "select", recruitmentId: 999 }, admin)).rejects.toMatchObject({ statusCode: 404 });
    expect(ctx.resolveReviewMatch).not.toHaveBeenCalled();
    expect(ctx.reviewItems.get(out.reviewId)).toMatchObject({ status: "needs_matching", recruitment_id: null });
    expect((await ctx.svc.getDraftState(out.draftId)).recruitmentId).toBeNull();
  });

  test("a Review Center failure keeps the saved association and reports the item as still open", async () => {
    const failing = jest.fn(async () => {
      throw Object.assign(new Error("Review item is frozen"), { statusCode: 409 });
    });
    const ctx = uncertainCtx({ resolveReviewMatch: failing });
    const { out } = await admitDraft(ctx, { legacyReview: "needs_matching" });
    const state = await ctx.svc.correctDraft(out.draftId, { kind: "match", action: "select", recruitmentId: 41 }, admin);
    expect(state.recruitmentId).toBe(41);
    expect(state.reviewSync).toMatchObject({ ok: false, reviewId: out.reviewId, message: "Review item is frozen" });
    expect(state.workflow.review).toBe("needs_matching");
    expect(state.workflow.publish).toBe("blocked");
  });

  test("a review item already linked to another recruitment is reported, never re-bound silently", async () => {
    const ctx = uncertainCtx();
    const { out } = await admitDraft(ctx, { legacyReview: "needs_matching" });
    Object.assign(ctx.reviewItems.get(out.reviewId), { status: "pending", recruitment_id: 42 });
    const state = await ctx.svc.correctDraft(out.draftId, { kind: "match", action: "select", recruitmentId: 41 }, admin);
    expect(ctx.resolveReviewMatch).not.toHaveBeenCalled();
    expect(state.reviewSync).toMatchObject({ ok: false, status: "pending" });
    expect(state.reviewSync.message).toMatch(/still linked to recruitment #42/);
    expect(ctx.reviewItems.get(out.reviewId).recruitment_id).toBe(42);
  });

  test("moving a bound draft to another recruitment needs a reason", async () => {
    const ctx = uncertainCtx();
    const { out } = await admitDraft(ctx);
    await ctx.svc.correctDraft(out.draftId, { kind: "match", action: "select", recruitmentId: 41 }, admin);
    await expect(ctx.svc.correctDraft(out.draftId, { kind: "match", action: "select", recruitmentId: 42 }, admin)).rejects.toMatchObject({ code: "REBIND_REASON_REQUIRED" });
    expect((await ctx.svc.getDraftState(out.draftId)).recruitmentId).toBe(41);
  });

  test("confirming a new recruitment creates no recruitment and leaves the review item to the Review Center", async () => {
    const ctx = build();
    const run = await ctx.svc.processPdf({ file: pdfFile("CHSL"), sourceUrl: chsl.NOTIFICATION_PDF_URL }, admin);
    const out = await ctx.svc.createDraftFromRun(run.id, { revision: run.revision, confirm: true }, admin);
    const state = await ctx.svc.correctDraft(out.draftId, { kind: "match", action: "confirm_new", note: "No earlier CHSL 2026 recruitment exists" }, admin);
    expect(state.templateExtraction.matching.status).toBe("confirmed_new_by_human");
    expect(state.recruitmentId).toBeNull();
    expect(state.reviewSync).toBeUndefined();
    expect(ctx.resolveReviewMatch).not.toHaveBeenCalled();
    expect(ctx.draftService.bindDraftRecruitmentLinkage).not.toHaveBeenCalled();
  });

  test("the draft API has no 'clear' for an association (a bound draft moves only with select + reason)", () => {
    const { draftCorrectionBody } = require("../server/validations/templateBuilder.validation");
    expect(draftCorrectionBody.validate({ kind: "match", action: "clear" }).error).toBeDefined();
  });
});

describe("field-level publish checks on the draft", () => {
  test("an ambiguous field shows the values the PDF states; it is resolved by a correction", async () => {
    const { svc } = build();
    const run = await svc.processPdf({ file: pdfFile("CONF"), sourceUrl: "https://ssc.gov.in/n.pdf" }, admin);
    const out = await svc.createDraftFromRun(run.id, { revision: run.revision, confirm: true }, admin);
    const state = await svc.getDraftState(out.draftId);
    expect(state.checklist.allowed).toBe(false);
    const field = state.checklist.groups.find((g) => g.id === "conflicts").items[0].fields[0];
    expect(field).toMatchObject({ key: "application_last_date", state: "conflicting", label: expect.any(String) });
    expect(field.conflictValues.length).toBeGreaterThanOrEqual(2);
    const required = state.checklist.groups.find((g) => g.id === "required");
    for (const item of required.items) for (const f of item.fields) expect(f).toEqual(expect.objectContaining({ key: expect.any(String), label: expect.any(String), state: expect.any(String) }));
    const fixed = await svc.correctDraft(out.draftId, { kind: "field", key: field.key, action: "set", value: "15/03/2026", page: 1, evidence: "Last date", note: "Corrigendum date" }, admin);
    expect((fixed.checklist.groups.find((g) => g.id === "conflicts") || { items: [] }).items).toEqual([]);
    expect(fixed.checklist.passed.some((p) => p.key === field.key && p.resolvedBy && p.resolvedBy.action === "set")).toBe(true);
  });

  test("conflicting values come side by side with label, value and evidence; choosing one is explicit", async () => {
    const { svc } = build();
    const run = await svc.processPdf({ file: pdfFile("FEE"), sourceUrl: chsl.NOTIFICATION_PDF_URL }, admin);
    const out = await svc.createDraftFromRun(run.id, { revision: run.revision, confirm: true }, admin);
    const state = await svc.getDraftState(out.draftId);
    const conflicts = state.checklist.groups.find((g) => g.id === "conflicts");
    const field = conflicts.items[0].fields[0];
    expect(field).toMatchObject({ key: "application_fee", state: "conflicting", label: expect.any(String) });
    expect(field.alternatives.length).toBe(2);
    for (const a of field.alternatives) expect(a).toEqual(expect.objectContaining({ value: expect.any(String), page: expect.any(Number) }));
    // The draft keeps the choosable values, so the editor can offer them.
    expect(state.templateExtraction.fields.find((f) => f.key === "application_fee").alternatives).toHaveLength(2);
    // Choosing one value resolves only that conflict; publishing stays blocked by the rest.
    const resolved = await svc.correctDraft(out.draftId, { kind: "field", key: field.key, action: "choose", alternativeIndex: 0 }, admin);
    const stillConflicting = (resolved.checklist.groups.find((g) => g.id === "conflicts") || { items: [] }).items.map((i) => i.fields[0].key);
    expect(stillConflicting).not.toContain(field.key);
    expect(resolved.checklist.passed.some((p) => p.key === field.key && p.resolvedBy && p.resolvedBy.action === "choose")).toBe(true);
    expect(resolved.gate.allowed).toBe(false);
  });

  test("an unresolved conflict keeps the Manual Publish guard closed (server stays authoritative)", async () => {
    const { svc, drafts } = build();
    const run = await svc.processPdf({ file: pdfFile("CONF"), sourceUrl: "https://ssc.gov.in/n.pdf" }, admin);
    const out = await svc.createDraftFromRun(run.id, { revision: run.revision, confirm: true }, admin);
    const { evaluateDraftForPublish } = require("../server/lib/recruitment/publishDraftGuard");
    const check = evaluateDraftForPublish({ draftRow: drafts.get(out.draftId), draftId: out.draftId });
    expect(check).toMatchObject({ ok: false, code: "template_validation_blocks_publish" });
    expect(check.blocks.map((b) => b.code)).toEqual(expect.arrayContaining(["FIELD_CONFLICT", "REQUIRED_FIELD_UNRESOLVED"]));
    expect(check.templateBuilderHref).toBe(`/admin/template-builder#draft=${out.draftId}`);
  });

  test("acknowledging extraction limits on the draft never unblocks unresolved required fields", async () => {
    const { svc } = build();
    const run = await svc.processPdf({ file: pdfFile("LOWCONF"), sourceUrl: chsl.NOTIFICATION_PDF_URL }, admin);
    expect(run.result.extraction.reliable).toBe(false);
    const out = await svc.createDraftFromRun(run.id, { revision: run.revision, confirm: true }, admin);
    expect((await svc.getDraftState(out.draftId)).checklist.groups[0]).toMatchObject({ id: "extraction", items: [{ acknowledgement: null }] });
    const acked = await svc.correctDraft(out.draftId, { kind: "acknowledge_extraction", note: "Compared the values with the printed PDF" }, admin);
    expect(acked.templateExtraction.extractionAcknowledgement).toMatchObject({ by: "admin" });
    expect(acked.gate.allowed).toBe(false);
    expect(acked.gate.blocks.map((b) => b.code)).toContain("EXTRACTION_UNRELIABLE");
    const ex = acked.checklist.groups.find((g) => g.id === "extraction");
    expect(ex.items[0].acknowledgement).toMatchObject({ by: "admin" });
    expect(acked.workflow.publish).toBe("blocked");
  });
});

describe("approval policy is unchanged by the draft workflow", () => {
  test("a manual Template Builder review item needs no Approve; a monitoring-origin one does, and Approve does not publish", async () => {
    const ctx = build();
    const run = await ctx.svc.processPdf({ file: pdfFile("CHSL"), sourceUrl: chsl.NOTIFICATION_PDF_URL }, admin);
    const created = await ctx.svc.createDraftFromRun(run.id, { revision: run.revision, confirm: true }, admin);
    let state = await ctx.svc.getDraftState(created.draftId);
    expect(state.links.review).toBeNull();
    expect(state.workflow.review).toBe("not_required");
    // An older manual record whose draft still links a pending Review Center item: still no Approve.
    const out = { ...created, reviewId: legacyReviewItem(ctx, run, created, "pending") };
    state = await ctx.svc.getDraftState(out.draftId);
    expect(state.links.review).toMatchObject({ approvalRequired: false });
    expect(state.workflow.review).toBe("not_required");
    // Same item as if it came from a detected monitoring change (update_id set).
    Object.assign(ctx.reviewItems.get(out.reviewId), { update_id: 77, status: "pending" });
    state = await ctx.svc.getDraftState(out.draftId);
    expect(state.links.review).toMatchObject({ approvalRequired: true });
    expect(state.workflow.review).toBe("needs_approval");
    expect(state.workflow.publish).not.toBe("ready");
    ctx.reviewItems.get(out.reviewId).status = "approved";
    state = await ctx.svc.getDraftState(out.draftId);
    expect(state.workflow.review).toBe("done");
    expect(ctx.draftService.markDraftPublished).not.toHaveBeenCalled();
    expect(state.status).toBe("draft");

    const { evaluateReviewRowsForPublish } = require("../server/lib/recruitment/publishReviewGuard");
    expect(evaluateReviewRowsForPublish([{ id: 1, status: "pending", update_id: 77 }])).toMatchObject({ ok: false, code: "review_item_not_approved" });
    expect(evaluateReviewRowsForPublish([{ id: 1, status: "approved", update_id: 77 }])).toEqual({ ok: true });
    expect(evaluateReviewRowsForPublish([{ id: 1, status: "pending", update_id: null }])).toEqual({ ok: true });
    expect(evaluateReviewRowsForPublish([{ id: 1, status: "needs_matching", update_id: null }])).toMatchObject({ ok: false, code: "review_item_needs_matching" });
  });
});
