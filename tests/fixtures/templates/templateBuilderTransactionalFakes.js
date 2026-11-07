"use strict";

/**
 * In-memory Template Builder storage with transaction semantics for regression tests.
 *
 * - conn.beginTransaction snapshots runs, drafts and audit; rollback restores the snapshot.
 * - lockRun / lockDraftForUpdate take per-row mutexes held until commit / rollback
 *   (models InnoDB SELECT … FOR UPDATE).
 * - withDraftCreationLock is a per-sha256 mutex (models MySQL GET_LOCK); `lockMode: "none"`
 *   disables it to show the race the lock prevents.
 * - `failures` lets a test make one named write throw once.
 * No MySQL, no network, no PDF engine.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { createTemplateBuilderService } = require("../../../server/services/templateBuilder.service");
const chsl = require("./sscChslSyntheticNotification");
const fx = require("./templateBuilderFixtures");

const SITES = [
  { id: 3, name: "Staff Selection Commission", url: "https://ssc.gov.in/" },
  { id: 4, name: "Union Public Service Commission", url: "https://upsc.gov.in/" }
];

const clone = (x) => (x == null ? x : JSON.parse(JSON.stringify(x)));

function mutexMap() {
  const tails = new Map();
  return async function acquire(key) {
    const prev = tails.get(key) || Promise.resolve();
    let release;
    const next = new Promise((r) => (release = r));
    tails.set(key, prev.then(() => next));
    await prev;
    return () => release();
  };
}

function createStore({ lockMode = "mutex" } = {}) {
  const db = { runs: new Map(), drafts: new Map(), reviews: [], audit: [], seq: { r: 0, d: 100, rv: 500 } };
  const failures = {};
  const calls = { claim: 0 };
  const rowLock = mutexMap();
  const shaLock = mutexMap();

  function maybeFail(name) {
    if (failures[name]) {
      const err = failures[name];
      delete failures[name];
      throw err;
    }
  }

  function makeConn() {
    const held = [];
    const undo = [];
    const releaseAll = () => held.splice(0).forEach((r) => r());
    return {
      held,
      undo,
      async beginTransaction() {
        undo.length = 0;
      },
      async commit() {
        undo.length = 0;
        releaseAll();
      },
      async rollback() {
        while (undo.length) undo.pop()();
        releaseAll();
      },
      release() {
        releaseAll();
      }
    };
  }

  /** Record how to undo a write made inside `conn`'s transaction. */
  function journal(conn, fn) {
    if (conn && conn.undo) conn.undo.push(fn);
  }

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

  const repo = {
    db,
    tablesReady: async () => true,
    getConnection: async () => makeConn(),
    listMonitoredSites: async () => SITES,
    listActiveTemplatesWithVersions: async () => [],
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
    lockRun: async (conn, id) => {
      conn.held.push(await rowLock(`run:${id}`));
      return runView(db.runs.get(Number(id)));
    },
    updateRunResult: async (id, r, rev, statuses = ["previewed"], conn = null) => {
      maybeFail("updateRunResult");
      const cur = db.runs.get(id);
      if (!cur || cur.revision !== rev || !statuses.includes(cur.status)) return false;
      const before = clone(cur);
      journal(conn, () => db.runs.set(id, before));
      const { extraction, ...rest } = clone(r);
      Object.assign(cur, rest, extraction ? { extraction } : {}, { revision: cur.revision + 1 });
      return true;
    },
    claimRunForDraft: async (id, rev) => {
      calls.claim += 1;
      if (failures.claimLostRace) {
        const winner = failures.claimLostRace;
        delete failures.claimLostRace;
        Object.assign(db.runs.get(id), { status: "draft_created", draftId: winner.draftId, reviewId: winner.reviewId });
        return false;
      }
      const r = db.runs.get(id);
      if (!r || r.status !== "previewed" || r.revision !== rev || r.purpose !== "generator_preview") return false;
      Object.assign(r, { status: "creating_draft", revision: r.revision + 1 });
      return true;
    },
    releaseRunClaim: async (id) => {
      const r = db.runs.get(id);
      if (r && r.status === "creating_draft") Object.assign(r, { status: "previewed", revision: r.revision + 1 });
    },
    finishRunDraft: async (id, { draftId, reviewId }) => {
      const r = db.runs.get(id);
      if (r && r.status === "creating_draft")
        Object.assign(r, { status: "draft_created", draftId, reviewId, revision: r.revision + 1 });
    },
    linkRunToExistingDraft: async (id, { draftId, reviewId }, rev) => {
      const r = db.runs.get(id);
      if (!r || r.status !== "previewed" || r.revision !== rev) return false;
      Object.assign(r, { status: "draft_created", draftId, reviewId, revision: r.revision + 1 });
      return true;
    },
    withDraftCreationLock: async (sha, fn) => {
      if (lockMode === "none") return fn();
      const release = await shaLock(sha);
      try {
        return await fn();
      } finally {
        release();
      }
    },
    discardRun: async () => false,
    listPriorRunsForSource: async () => [],
    findDraftRunsBySample: async (sha, excludeId) =>
      [...db.runs.values()]
        .filter((r) => r.sampleSha256 === sha && r.draftId && r.id !== excludeId)
        .map((r) => ({
          runId: r.id,
          draftId: r.draftId,
          reviewId: r.reviewId,
          documentType: r.documentTypeOverride || r.documentType || null,
          documentFamily: r.documentFamily || null,
          sourceHost: r.sourceHost || null,
          sourceAuthorized: Boolean(r.sourceAuthorized)
        })),
    findUpdatesByDocumentHash: async () => [],
    linkedRecordStates: async ({ draftIds = [], reviewIds = [] } = {}) => {
      const drafts = new Map();
      const reviews = new Map();
      for (const id of draftIds.map(Number)) {
        const d = db.drafts.get(id);
        if (d) drafts.set(id, { status: d.status, publishedSlug: d.published_slug || null, publishedPageId: d.published_page_id || null });
      }
      for (const id of reviewIds.map(Number)) {
        const r = db.reviews.find((x) => x.id === id);
        if (r) reviews.set(id, { status: r.status || "pending" });
      }
      return { drafts, reviews };
    },
    upsertSuggestion: async () => null,
    insertAudit: async (conn, a) => {
      maybeFail("insertAudit");
      const row = clone(a);
      db.audit.push(row);
      journal(conn, () => db.audit.splice(db.audit.indexOf(row), 1));
    },
    listAudit: async () => db.audit.map(clone)
  };

  const gates = {};
  const draftService = {
    saveDraft: jest.fn(async ({ id, payload, serverOwnedMeta }) => {
      if (gates.saveDraft) await gates.saveDraft();
      maybeFail("saveDraft");
      const d = id ? db.drafts.get(id) : { id: ++db.seq.d, status: "draft", recruitment_id: null };
      d.payload = { ...payload, ...(serverOwnedMeta || {}) };
      db.drafts.set(d.id, d);
      return clone(d);
    }),
    getDraftById: jest.fn(async (id) => {
      const d = db.drafts.get(Number(id));
      if (!d) throw Object.assign(new Error("Draft not found"), { statusCode: 404 });
      return clone(d);
    }),
    bindDraftRecruitmentLinkage: jest.fn(async (id, { recruitmentId }) => {
      db.drafts.get(id).recruitment_id = recruitmentId;
      return clone(db.drafts.get(id));
    }),
    lockDraftForUpdate: jest.fn(async (conn, id) => {
      conn.held.push(await rowLock(`draft:${id}`));
      return db.drafts.has(Number(id)) ? clone(db.drafts.get(Number(id))) : null;
    }),
    writeTemplateDraftState: jest.fn(async (conn, locked, { payload, serverOwnedMeta, recruitmentId }) => {
      maybeFail("writeTemplateDraftState");
      const d = db.drafts.get(Number(locked.id));
      const before = clone(d);
      journal(conn, () => db.drafts.set(Number(locked.id), before));
      const previousRecruitmentId = d.recruitment_id;
      d.payload = { ...payload, ...(serverOwnedMeta || {}) };
      if (recruitmentId !== undefined) d.recruitment_id = recruitmentId;
      return { previousRecruitmentId, recruitmentId: d.recruitment_id };
    }),
    markDraftPublished: jest.fn()
  };
  const reviewService = {
    saveReviewItem: jest.fn(async (input) => {
      const row = { id: ++db.seq.rv, ...clone(input) };
      db.reviews.push(row);
      return row;
    })
  };
  const recruitmentRepo = {
    getRecruitmentById: jest.fn(async (id) =>
      [41, 42].includes(Number(id)) ? { id: Number(id), title: `Recruitment ${id}` } : null
    )
  };
  return { db, repo, draftService, reviewService, recruitmentRepo, failures, gates, calls };
}

function fakeExtractor() {
  const byMarker = { CHSL: chsl.syntheticExtraction, ADMIT: fx.ADMIT_CARD };
  return jest.fn(async (buffer) => {
    const marker = buffer.toString("latin1").split("\n")[1] || "CHSL";
    return (byMarker[marker] || chsl.syntheticExtraction)();
  });
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "tb-hardening-"));
let fileSeq = 0;
function pdfFile(marker, extra = "") {
  const p = path.join(TMP, `f${++fileSeq}.pdf`);
  fs.writeFileSync(p, `%PDF-1.4\n${marker}\n${extra}`);
  return { path: p, originalname: `${marker}.pdf` };
}

function buildService(options = {}) {
  const store = createStore(options);
  const samples = new Map();
  const svc = createTemplateBuilderService({
    repo: store.repo,
    extractPdf: fakeExtractor(),
    lookupCandidates: options.lookupCandidates || jest.fn(async () => []),
    loadExistingFacts: async () => null,
    generatorDraftService: store.draftService,
    recruitmentReviewService: store.reviewService,
    recruitmentRepository: store.recruitmentRepo,
    sampleStore: {
      save: async (sha, b) => samples.set(sha, b),
      read: async (sha) => samples.get(sha),
      exists: async (sha) => samples.has(sha)
    }
  });
  return { svc, ...store };
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
}

module.exports = { buildService, pdfFile, deferred, clone, chsl, SITES };
