"use strict";

const fs = require("fs");
const path = require("path");
const store = require("./geminiStore");
const {
  parsePastedRecruitment,
  validateRecruitmentDocument,
  toGeneratorPayload
} = require("./recruitmentJson");
const geminiApi = require("./geminiApi.service");

const KINDS = new Set(["pdf", "image", "text"]);
const MAX_SESSIONS = 200;
const MAX_FILE_BYTES = 12 * 1024 * 1024;

function fail(statusCode, code, message, details) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  if (details) err.details = details;
  return err;
}

function newId() {
  return `gw${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function safeFileName(name) {
  const base = path.basename(String(name || "notice")).replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 80);
  return base || "notice";
}

function summary(session) {
  const title = session.structured && session.structured.recruitment ? session.structured.recruitment.title : "";
  return {
    id: session.id,
    status: session.status,
    document: session.document,
    title,
    draftId: session.draftId || null,
    recruitmentId: session.recruitmentId || null,
    updatedAt: session.updatedAt,
    createdAt: session.createdAt,
    errorCount: session.validation && Array.isArray(session.validation.errors) ? session.validation.errors.length : 0,
    warningCount: session.validation && Array.isArray(session.validation.warnings) ? session.validation.warnings.length : 0
  };
}

function publicSession(session) {
  return {
    ...summary(session),
    pastedText: session.pastedText || "",
    structured: session.structured || null,
    validation: session.validation || null,
    reviewNote: session.reviewNote || "",
    lastError: session.lastError || null,
    generatorHref: session.draftId ? `/generator?draftId=${session.draftId}` : null,
    recruitmentHref: session.recruitmentId ? `/admin/recruitments?recruitment_id=${session.recruitmentId}` : null
  };
}

async function defaultLookup(structured) {
  const recruitment = structured && structured.recruitment ? structured.recruitment : {};
  const repo = require("../../repositories/recruitment.repository");
  let rows = [];
  if (recruitment.advertisementNo && typeof repo.findCandidatesByAdvertisementNoLoose === "function") {
    rows = await repo.findCandidatesByAdvertisementNoLoose(recruitment.advertisementNo, 8);
  } else if (typeof repo.findCandidatesForLookup === "function" && (recruitment.organization || recruitment.postName)) {
    rows = await repo.findCandidatesForLookup({
      department: recruitment.organization || null,
      postName: recruitment.postName || null,
      limit: 8
    });
  }
  return (Array.isArray(rows) ? rows : []).map((row) => ({
    kind: "recruitment",
    id: Number(row.id),
    title: row.title || "",
    advertisementNo: row.advertisement_no || "",
    department: row.department || "",
    href: `/admin/recruitments?recruitment_id=${encodeURIComponent(row.id)}`
  }));
}

function createGeminiWorkspace(deps = {}) {
  const dir = deps.dir || null;
  const lookup = deps.lookup || defaultLookup;
  const saveDraft = deps.saveDraft || ((input) => require("../generatorDraft.service").saveDraft(input));

  function localDuplicates(state, session) {
    const adv = session.structured && session.structured.recruitment ? session.structured.recruitment.advertisementNo : "";
    if (!adv) return [];
    return state.sessions
      .filter((row) => row.id !== session.id && row.draftId && row.structured && row.structured.recruitment && row.structured.recruitment.advertisementNo === adv)
      .map((row) => ({
        kind: "gemini_draft",
        id: row.draftId,
        title: row.structured.recruitment.title || "",
        advertisementNo: adv,
        department: "",
        href: `/generator?draftId=${row.draftId}`
      }));
  }

  async function findDuplicates(session) {
    let remote = [];
    try {
      remote = await lookup(session.structured);
    } catch (err) {
      throw fail(503, "duplicate_check_unavailable", "Duplicate check could not read Recruitment Manager. No draft was created.", {
        reason: err && err.message ? String(err.message).slice(0, 200) : "lookup failed"
      });
    }
    if (!Array.isArray(remote)) remote = [];
    const state = store.loadState(dir);
    const local = localDuplicates(state, session);
    const seen = new Set();
    const matches = [];
    for (const row of [...local, ...remote]) {
      const key = `${row.kind}:${row.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      matches.push(row);
    }
    return matches.slice(0, 12);
  }

  function identityIsWeak(session) {
    const r = session.structured.recruitment;
    return !r.advertisementNo && String(r.title || "").trim().length < 8;
  }

  return {
    listSessions() {
      const state = store.loadState(dir);
      return state.sessions.map(summary).reverse();
    },

    getSession(id) {
      const state = store.loadState(dir);
      const session = state.sessions.find((row) => row.id === id);
      if (!session) throw fail(404, "gemini_session_not_found", "That Gemini session was not found.");
      return publicSession(session);
    },

    async createSession({ kind, fileName, note, file }) {
      const documentKind = String(kind || "").toLowerCase();
      if (!KINDS.has(documentKind)) {
        throw fail(400, "gemini_document_kind", "Choose PDF, image, or text. Nothing was saved.");
      }
      if (file && file.size > MAX_FILE_BYTES) {
        throw fail(400, "gemini_file_too_large", "The local copy must be 12 MB or smaller. Nothing was saved.");
      }
      return store.withLock(async () => {
        const state = store.loadState(dir);
        if (state.sessions.length >= MAX_SESSIONS) {
          throw fail(409, "gemini_history_full", `Gemini history already has ${MAX_SESSIONS} sessions. Nothing was deleted and nothing new was saved.`);
        }
        const now = new Date().toISOString();
        const id = newId();
        let storedName = null;
        if (file && file.buffer && file.buffer.length) {
          const name = `${id}-${safeFileName(file.originalname || fileName)}`;
          fs.mkdirSync(store.documentsDir(dir), { recursive: true });
          fs.writeFileSync(path.join(store.documentsDir(dir), name), file.buffer);
          storedName = name;
        }
        const session = {
          id,
          status: "document_ready",
          document: {
            kind: documentKind,
            fileName: safeFileName(fileName || (file && file.originalname) || ""),
            byteSize: file && file.size ? file.size : 0,
            storedName,
            note: String(note || "").slice(0, 500)
          },
          pastedText: "",
          structured: null,
          validation: null,
          reviewNote: "",
          draftId: null,
          recruitmentId: null,
          lastError: null,
          createdAt: now,
          updatedAt: now
        };
        state.sessions.push(session);
        store.saveState(dir, state);
        return publicSession(session);
      });
    },

    documentPath(id) {
      const state = store.loadState(dir);
      const session = state.sessions.find((row) => row.id === id);
      if (!session || !session.document || !session.document.storedName) {
        throw fail(404, "gemini_document_missing", "This session has no local PDF or image copy.");
      }
      const root = store.documentsDir(dir);
      const name = path.basename(session.document.storedName);
      const full = path.resolve(root, name);
      if (full !== path.join(root, name) || !fs.existsSync(full)) {
        throw fail(404, "gemini_document_missing", "The local copy is not on disk.");
      }
      return { full, fileName: session.document.fileName || name };
    },

    async paste(id, text, source) {
      const origin = source === "gemini_api" ? "gemini_api" : "gemini_web";
      const structured = parsePastedRecruitment(text, origin);
      const validation = validateRecruitmentDocument(structured);
      return store.withLock(async () => {
        const state = store.loadState(dir);
        const session = state.sessions.find((row) => row.id === id);
        if (!session) throw fail(404, "gemini_session_not_found", "That Gemini session was not found.");
        if (session.draftId) throw fail(409, "gemini_draft_exists", "This session already created a Generator draft. Paste was not changed.");
        session.pastedText = String(text || "").slice(0, 400000);
        session.structured = structured;
        session.validation = validation;
        session.status = "validated";
        session.lastError = validation.ok ? null : { code: "gemini_validation_failed", message: "Fix the errors before approval." };
        session.updatedAt = new Date().toISOString();
        store.saveState(dir, state);
        return publicSession(session);
      });
    },

    async review(id, { decision, note }) {
      const choice = String(decision || "").toLowerCase();
      if (choice !== "approve" && choice !== "reject" && choice !== "reopen") {
        throw fail(400, "gemini_review_decision", "Choose approve, reject, or reopen.");
      }
      return store.withLock(async () => {
        const state = store.loadState(dir);
        const session = state.sessions.find((row) => row.id === id);
        if (!session) throw fail(404, "gemini_session_not_found", "That Gemini session was not found.");
        if (session.draftId) throw fail(409, "gemini_draft_exists", "This session already created a Generator draft. Review was not changed.");
        if (choice === "approve") {
          if (!session.validation || session.validation.ok !== true) {
            throw fail(400, "gemini_validation_failed", "Validate the Gemini output and clear blocking errors before approval. Nothing was approved.");
          }
          session.status = "approved";
        } else if (choice === "reject") {
          session.status = "rejected";
        } else {
          if (session.status !== "rejected") throw fail(409, "gemini_not_rejected", "Only a rejected session can be reopened.");
          session.status = session.structured ? "validated" : "document_ready";
        }
        session.reviewNote = String(note || "").slice(0, 1000);
        session.lastError = null;
        session.updatedAt = new Date().toISOString();
        store.saveState(dir, state);
        return publicSession(session);
      });
    },

    async duplicates(id) {
      const state = store.loadState(dir);
      const session = state.sessions.find((row) => row.id === id);
      if (!session) throw fail(404, "gemini_session_not_found", "That Gemini session was not found.");
      if (!session.structured) throw fail(400, "gemini_not_validated", "Paste and validate Gemini output before a duplicate check.");
      const matches = await findDuplicates(session);
      return { matches, weakIdentity: identityIsWeak(session) };
    },

    async createDraft(id, input) {
      const body = input && typeof input === "object" ? input : {};
      const acknowledge = body.acknowledgeDuplicates === true || body.acknowledgeDuplicates === "true";
      const recruitmentId = body.recruitmentId == null || body.recruitmentId === "" ? null : Number(body.recruitmentId);
      const recruitmentEventId = body.recruitmentEventId == null || body.recruitmentEventId === "" ? null : Number(body.recruitmentEventId);
      if (recruitmentId != null && (!Number.isInteger(recruitmentId) || recruitmentId < 1)) {
        throw fail(400, "invalid_recruitment_id", "Recruitment id must be a positive number, or left empty.");
      }
      if (recruitmentEventId != null && (!Number.isInteger(recruitmentEventId) || recruitmentEventId < 1)) {
        throw fail(400, "invalid_recruitment_event_id", "Recruitment event id must be a positive number, or left empty.");
      }
      return store.withLock(async () => {
        const state = store.loadState(dir);
        const session = state.sessions.find((row) => row.id === id);
        if (!session) throw fail(404, "gemini_session_not_found", "That Gemini session was not found.");
        if (session.draftId) {
          throw fail(409, "gemini_draft_exists", `Draft #${session.draftId} was already created from this session. A second draft was not created.`, {
            draftId: session.draftId,
            generatorHref: `/generator?draftId=${session.draftId}`
          });
        }
        if (session.status !== "approved" || !session.structured || !session.validation || session.validation.ok !== true) {
          throw fail(409, "gemini_not_approved", "Approve the validated Gemini output before creating a draft. Nothing was created.");
        }
        const matches = await findDuplicates(session);
        const weak = identityIsWeak(session);
        if ((matches.length > 0 || weak) && !acknowledge) {
          throw fail(409, matches.length ? "gemini_duplicate" : "gemini_weak_identity", matches.length
            ? "A matching recruitment or Gemini draft already exists. Confirm it before creating a draft. Nothing was created."
            : "Advertisement number is missing and the title is short. Confirm this is not a duplicate before creating a draft. Nothing was created.", {
            matches,
            weakIdentity: weak
          });
        }
        const payload = toGeneratorPayload(session.structured, session.id);
        const { buildCreationOrigin, CREATION_METHODS, CREATION_CHANNELS } = require("../../lib/recruitment/draftCreation");
        const geminiSource = session.structured && session.structured.source === "gemini_api" ? "gemini_api" : "gemini_app";
        let row;
        try {
          row = await saveDraft({
            id: null,
            payload,
            recruitmentId,
            recruitmentEventId,
            rejectRecruitmentRebind: true,
            explicitRecruitmentBinding: true,
            serverOwnedMeta: {
              creationOrigin: buildCreationOrigin({
                method: CREATION_METHODS.AI_GENERATED,
                channel: geminiSource === "gemini_api" ? CREATION_CHANNELS.GEMINI_API : CREATION_CHANNELS.GEMINI_APP,
                evidence: geminiSource
              })
            }
          });
        } catch (err) {
          session.lastError = { code: err.code || "draft_save_failed", message: err.message || "Draft was not created." };
          session.updatedAt = new Date().toISOString();
          store.saveState(dir, state);
          throw err;
        }
        const draftId = row && row.id != null ? Number(row.id) : null;
        if (!draftId) throw fail(500, "draft_save_failed", "The Generator did not return a draft id. Check My Drafts before trying again.");
        session.draftId = draftId;
        session.recruitmentId = recruitmentId;
        session.status = "draft_created";
        session.lastError = null;
        session.updatedAt = new Date().toISOString();
        store.saveState(dir, state);
        return {
          session: publicSession(session),
          draftId,
          generatorHref: `/generator?draftId=${draftId}`,
          matches
        };
      });
    },

    async prepareApi(id) {
      const state = store.loadState(dir);
      const session = state.sessions.find((row) => row.id === id);
      if (!session || !session.structured) throw fail(400, "gemini_not_validated", "Paste Gemini output before preparing an API request.");
      const structuredText = JSON.stringify(session.structured);
      try {
        const result = await geminiApi.prepareApiCall(dir, { sessionId: id, structuredText });
        return { sent: true, network: true, reply: result.text || "", session: this.getSession(id) };
      } catch (err) {
        await store.withLock(async () => {
          const fresh = store.loadState(dir);
          const current = fresh.sessions.find((row) => row.id === id);
          if (!current) return;
          current.lastError = { code: err.code || "gemini_api_blocked", message: err.message };
          current.updatedAt = new Date().toISOString();
          store.saveState(dir, fresh);
        });
        throw err;
      }
    }
  };
}

module.exports = createGeminiWorkspace();
module.exports.createGeminiWorkspace = createGeminiWorkspace;
