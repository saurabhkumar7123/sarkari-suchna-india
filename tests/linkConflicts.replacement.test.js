"use strict";

/**
 * Safe Important Links replacement (lib/recruitment/linkConflicts + dateConflictResolution.service
 * resolveLinkConflict): one label, published URL vs the update's URL. Neither replaces the other
 * until a reviewer accepts the replacement or keeps the existing URL; stale or other-Recruitment
 * decisions never apply. DB / repositories are mocked.
 */

jest.mock("../server/config/db", () => ({ getConnection: jest.fn(), query: jest.fn() }));
jest.mock("../server/repositories/generatorDraft.repository", () => ({
  findById: jest.fn(),
  findByIdForUpdate: jest.fn(),
  updateDraft: jest.fn()
}));
jest.mock("../server/services/recruitmentPageLink.service", () => ({ resolveCanonicalPublicPage: jest.fn() }));
jest.mock("../server/repositories/page.repository", () => ({ findAdminPageBySlug: jest.fn() }));
jest.mock("../server/repositories/enterprise/recruitmentEnterprise.repository", () => ({ getByRecruitmentId: jest.fn(async () => null) }));
jest.mock("../server/repositories/enterprise/auditEnterprise.repository", () => ({ recordEvent: jest.fn(async () => {}) }));
jest.mock("../server/services/associationAudit.service", () => ({
  ...jest.requireActual("../server/services/associationAudit.service"),
  assertAuditReady: jest.fn(async () => {})
}));
jest.mock("../server/services/recruitmentEvent.service", () => ({ getRecruitmentEvent: jest.fn(async () => ({ id: 90, recruitment_id: 14, event_type: "correction" })) }));
jest.mock("../server/utils/logger", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const db = require("../server/config/db");
const repo = require("../server/repositories/generatorDraft.repository");
const linkService = require("../server/services/recruitmentPageLink.service");
const pageRepo = require("../server/repositories/page.repository");
const auditRepo = require("../server/repositories/enterprise/auditEnterprise.repository");
const service = require("../server/services/dateConflictResolution.service");
const lc = require("../server/lib/recruitment/linkConflicts");
const { combineForUpdate, resolveCombinedPublishContent } = require("../server/lib/recruitment/combinedPublishContent");
const { parsePublisherDocument } = require("../server/lib/recruitment/preparationPipeline/structuredNormalizeMerge");

const SLUG = "example-board-2026";
const EXISTING = `[Section: Short Information]
Example Board recruitment for 120 posts.

[Section: Important Dates]
Application Last Date : 10.01.2027

[Section: Important Links]
Apply Online=https://example.gov.in/apply
Official Notification=https://example.gov.in/notice.pdf
Official Website=https://example.gov.in/`;
const UPDATE = "[Section: Important Links]\nOfficial Notification=https://example.gov.in/notice-revised.pdf";
const ADMIN = { actor: "admin", actorId: "1", ip: "127.0.0.1", userAgent: "jest", requestId: "r-1", workflow: "generator.link_conflict_resolution" };

function linksOf(text) {
  const s = parsePublisherDocument(text).map.get("important_links");
  return s ? s.body.split("\n").filter(Boolean) : [];
}

function analyze(update, resolutions = null, scope = null) {
  const combined = combineForUpdate({ existingText: EXISTING, updateText: update, eventType: "correction" });
  return lc.analyzeLinkConflicts({ text: combined.text, changeProposal: combined.changeProposal, existingText: EXISTING, updateText: update, resolutions, scope });
}

function decided(conflict, decision, extra = {}) {
  return {
    [conflict.conflictId]: {
      conflictId: conflict.conflictId,
      label: conflict.label,
      currentUrl: conflict.current,
      proposedUrl: conflict.proposed,
      basis: conflict.basis,
      decision,
      revision: 1,
      by: "admin",
      at: "2026-10-24T10:00:00.000Z",
      recruitmentId: 14,
      pageId: 14,
      ...extra
    }
  };
}

describe("link conflicts (lib)", () => {
  test("same label, new URL: both rows kept, current → proposed reported, publish blocked", () => {
    const a = analyze(UPDATE);
    expect(a.conflicts).toEqual([
      expect.objectContaining({ label: "Official Notification", current: "https://example.gov.in/notice.pdf", proposed: "https://example.gov.in/notice-revised.pdf", status: "unresolved" })
    ]);
    expect(a.conflicts[0].conflictId).toMatch(lc.CONFLICT_ID_RE);
    expect(a.gate).toMatchObject({ allowed: false, unresolved: 1 });
    expect(linksOf(a.text)).toEqual(expect.arrayContaining(["Official Notification=https://example.gov.in/notice.pdf", "Official Notification=https://example.gov.in/notice-revised.pdf"]));
  });

  test("Accept Replacement: only the new URL is published, in place; other links untouched", () => {
    const c = analyze(UPDATE).conflicts[0];
    const a = analyze(UPDATE, decided(c, "accept_replacement"), { recruitmentId: 14, pageId: 14 });
    expect(a.gate.allowed).toBe(true);
    expect(linksOf(a.text)).toEqual(["Apply Online=https://example.gov.in/apply", "Official Notification=https://example.gov.in/notice-revised.pdf", "Official Website=https://example.gov.in/"]);
    expect(a.removedRows).toEqual([{ conflictId: c.conflictId, label: "Official Notification", url: "https://example.gov.in/notice.pdf" }]);
  });

  test("Keep Existing: the published URL stays and the update's URL is not published", () => {
    const c = analyze(UPDATE).conflicts[0];
    const a = analyze(UPDATE, decided(c, "keep_existing"));
    expect(a.gate.allowed).toBe(true);
    expect(linksOf(a.text)).toEqual(["Apply Online=https://example.gov.in/apply", "Official Notification=https://example.gov.in/notice.pdf", "Official Website=https://example.gov.in/"]);
    expect(a.text).not.toMatch(/notice-revised/);
  });

  test("Keep for Review: both rows stay and publish stays blocked", () => {
    const c = analyze(UPDATE).conflicts[0];
    const a = analyze(UPDATE, decided(c, "keep_for_review"));
    expect(a.conflicts[0].status).toBe("keep_for_review");
    expect(a.gate).toMatchObject({ allowed: false, keepForReview: 1 });
    expect(a.text).toMatch(/notice-revised/);
    expect(a.text).toMatch(/notice\.pdf/);
  });

  test("a link with a different label is added, never replaces another link", () => {
    const a = analyze("[Section: Important Links]\nRevised Notification=https://example.gov.in/notice-revised.pdf");
    expect(a.conflicts).toEqual([]);
    expect(a.gate.allowed).toBe(true);
    expect(linksOf(a.text)).toEqual(expect.arrayContaining(["Official Notification=https://example.gov.in/notice.pdf", "Revised Notification=https://example.gov.in/notice-revised.pdf"]));
  });

  test("URL normalization and duplicate prevention are unchanged (www / trailing slash / other label)", () => {
    const a = analyze("[Section: Important Links]\nOfficial Notification=https://www.example.gov.in/notice.pdf/\nWebsite=http://example.gov.in");
    expect(a.conflicts).toEqual([]);
    expect(linksOf(a.text)).toEqual(linksOf(EXISTING));
  });

  test("a decision for an older proposal does not resolve a changed one", () => {
    const c = analyze(UPDATE).conflicts[0];
    const changed = "[Section: Important Links]\nOfficial Notification=https://example.gov.in/notice-v3.pdf";
    const a = analyze(changed, decided(c, "accept_replacement"));
    expect(a.conflicts[0].conflictId).not.toBe(c.conflictId);
    expect(a.conflicts[0].status).toBe("unresolved");
    expect(a.gate.allowed).toBe(false);
    expect(a.text).toMatch(/notice\.pdf/);
  });

  test("a decision recorded for another Recruitment or page is stale and does not apply", () => {
    const c = analyze(UPDATE).conflicts[0];
    const other = analyze(UPDATE, decided(c, "accept_replacement"), { recruitmentId: 99, pageId: 14 });
    expect(other.conflicts[0]).toMatchObject({ status: "unresolved", staleResolution: { reason: "recruitment_changed_since_decision" } });
    expect(other.gate).toMatchObject({ allowed: false, stale: 1 });
    expect(other.text).toMatch(/notice\.pdf/);
    expect(analyze(UPDATE, decided(c, "accept_replacement"), { recruitmentId: 14, pageId: 15 }).gate.allowed).toBe(false);
  });

  test("a decision whose basis was not recorded, or whose URLs differ, fails closed", () => {
    const c = analyze(UPDATE).conflicts[0];
    expect(analyze(UPDATE, decided(c, "accept_replacement", { basis: undefined })).gate.allowed).toBe(false);
    expect(analyze(UPDATE, decided(c, "accept_replacement", { proposedUrl: "https://evil.example/x.pdf" })).gate.allowed).toBe(false);
    expect(analyze(UPDATE, decided(c, "replace_everything")).gate.allowed).toBe(false);
  });

  test("a decision that cannot be applied (kept row missing) changes nothing and blocks", () => {
    const c = analyze(UPDATE).conflicts[0];
    const [annotated] = lc.attachLinkResolutions([c], decided(c, "accept_replacement"));
    const text = "[Section: Important Links]\nOfficial Notification=https://example.gov.in/notice.pdf";
    const out = lc.applyLinkResolutions(text, [annotated]);
    expect(out.text).toBe(text);
    expect(out.failures).toEqual([expect.objectContaining({ conflictId: c.conflictId, reason: "kept_link_not_found" })]);
  });

  test("Manual Publish content applies link and date decisions together; unrelated content preserved", () => {
    const update = `${UPDATE}\n\n[Section: Important Dates]\nResult Date : 30.04.2027`;
    const c = analyze(update).conflicts[0];
    const out = resolveCombinedPublishContent({
      draftRow: { id: 21, status: "draft", recruitment_id: 14, payload: { data: update, linkConflictResolutions: decided(c, "accept_replacement") } },
      recruitmentId: 14,
      eventType: "correction",
      resolution: { status: "unique", page: { id: 14, slug: SLUG } },
      oldSlug: SLUG,
      existingPage: { id: 14, raw_text: EXISTING },
      text: update,
      fields: {}
    });
    expect(out.linkGate.allowed).toBe(true);
    expect(out.dateConflictGate.allowed).toBe(true);
    expect(linksOf(out.text)).toEqual(["Apply Online=https://example.gov.in/apply", "Official Notification=https://example.gov.in/notice-revised.pdf", "Official Website=https://example.gov.in/"]);
    expect(out.text).toMatch(/Application Last Date : 10\.01\.2027/);
    expect(out.text).toMatch(/Result Date : 30\.04\.2027/);
    expect(out.text).toMatch(/Example Board recruitment for 120 posts\./);
  });
});

/* ------------------------------- service (decisions) ------------------------------- */

let store;
let audits;

function clone(x) {
  return JSON.parse(JSON.stringify(x));
}

function newConn() {
  return {
    beginTransaction: jest.fn(async () => {}),
    commit: jest.fn(async () => {}),
    rollback: jest.fn(async () => {}),
    release: jest.fn(),
    query: jest.fn(async (sql, params) => {
      if (/INSERT INTO automation_audit_log/.test(sql)) audits.push({ sql, params, detail: JSON.parse(params[3]) });
      return [{ affectedRows: 1 }];
    })
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  audits = [];
  store = { id: 21, title: "Corrigendum", slug_hint: SLUG, status: "draft", recruitment_id: 14, recruitment_event_id: 90, payload: { data: UPDATE, sourceUrl: "https://example.gov.in/corrigendum.pdf" } };
  db.getConnection.mockImplementation(async () => newConn());
  repo.findById.mockImplementation(async () => clone(store));
  repo.findByIdForUpdate.mockImplementation(async () => clone(store));
  repo.updateDraft.mockImplementation(async (_id, { payload }) => {
    store.payload = clone(payload);
    return true;
  });
  linkService.resolveCanonicalPublicPage.mockResolvedValue({ status: "unique", page: { id: 14, slug: SLUG } });
  pageRepo.findAdminPageBySlug.mockResolvedValue({ id: 14, slug: SLUG, title: "Example Board 2026", status: "latest job", raw_text: EXISTING, updated_at: "2026-10-01 10:00:00" });
});

async function currentLinkConflict() {
  const p = await service.buildPublishPreview(21, { text: UPDATE });
  return p.linkGate.conflicts[0];
}

function body(conflict, decision, extra = {}) {
  return { conflictId: conflict.conflictId, decision, reason: "Revised notification PDF on the official site.", expectedRevision: 0, recruitmentId: 14, ...extra };
}

describe("link decisions (service)", () => {
  test("preview shows current → proposed URL with both sources and the Recruitment; publish blocked", async () => {
    const p = await service.buildPublishPreview(21, { text: UPDATE });
    expect(p.recruitmentId).toBe(14);
    expect(p.linkGate).toMatchObject({ allowed: false, unresolved: 1 });
    expect(p.linkGate.conflicts[0]).toMatchObject({
      label: "Official Notification",
      current: "https://example.gov.in/notice.pdf",
      proposed: "https://example.gov.in/notice-revised.pdf",
      currentSource: expect.objectContaining({ name: `Published page /${SLUG} — Example Board 2026` }),
      proposedSource: expect.objectContaining({ url: "https://example.gov.in/corrigendum.pdf" })
    });
    expect(p.changeProposal.linkGate.allowed).toBe(false);
  });

  test("Accept Replacement is recorded with both URLs, audited, and applied to the preview", async () => {
    const c = await currentLinkConflict();
    const out = await service.resolveLinkConflict(21, body(c, "accept_replacement"), ADMIN);
    expect(out).toMatchObject({ unchanged: false, status: "resolved", revision: 1, keptUrl: c.proposed, removedUrl: c.current });
    expect(store.payload.linkConflictResolutions[c.conflictId]).toMatchObject({
      decision: "accept_replacement",
      currentUrl: "https://example.gov.in/notice.pdf",
      proposedUrl: "https://example.gov.in/notice-revised.pdf",
      keptUrl: "https://example.gov.in/notice-revised.pdf",
      removedUrl: "https://example.gov.in/notice.pdf",
      by: "admin",
      recruitmentId: 14,
      pageId: 14
    });
    expect(audits).toHaveLength(1);
    expect(audits[0].sql).toMatch(/'link_conflict_resolution'/);
    expect(audits[0].params[2]).toBe("link_conflict.accept_replacement");
    expect(audits[0].detail).toMatchObject({ currentUrl: c.current, proposedUrl: c.proposed, removedUrl: c.current, recruitmentId: 14, previous: null });
    const p = await service.buildPublishPreview(21, { text: UPDATE });
    expect(p.linkGate.allowed).toBe(true);
    expect(linksOf(p.combinedText)).toEqual(["Apply Online=https://example.gov.in/apply", "Official Notification=https://example.gov.in/notice-revised.pdf", "Official Website=https://example.gov.in/"]);
  });

  test("Keep Existing keeps the published URL; changing it later keeps the earlier decision in history", async () => {
    const c = await currentLinkConflict();
    await service.resolveLinkConflict(21, body(c, "keep_existing"), ADMIN);
    let p = await service.buildPublishPreview(21, { text: UPDATE });
    expect(p.linkGate.allowed).toBe(true);
    expect(p.combinedText).not.toMatch(/notice-revised/);
    await service.resolveLinkConflict(21, body(c, "keep_for_review", { expectedRevision: 1 }), ADMIN);
    expect(store.payload.linkConflictResolutions[c.conflictId].history).toEqual([expect.objectContaining({ decision: "keep_existing", keptUrl: c.current, revision: 1 })]);
    p = await service.buildPublishPreview(21, { text: UPDATE });
    expect(p.linkGate).toMatchObject({ allowed: false, keepForReview: 1 });
  });

  test("a repeated identical decision is a no-op", async () => {
    const c = await currentLinkConflict();
    await service.resolveLinkConflict(21, body(c, "accept_replacement"), ADMIN);
    const again = await service.resolveLinkConflict(21, body(c, "accept_replacement"), ADMIN);
    expect(again).toMatchObject({ unchanged: true, revision: 1 });
    expect(audits).toHaveLength(1);
  });

  test("a stale expected revision is refused", async () => {
    const c = await currentLinkConflict();
    await service.resolveLinkConflict(21, body(c, "accept_replacement"), ADMIN);
    await expect(service.resolveLinkConflict(21, body(c, "keep_existing"), ADMIN)).rejects.toMatchObject({ statusCode: 409, code: "link_conflict_stale" });
  });

  test("a decision for another Recruitment is refused and nothing is written", async () => {
    const c = await currentLinkConflict();
    await expect(service.resolveLinkConflict(21, body(c, "accept_replacement", { recruitmentId: 99 }), ADMIN)).rejects.toMatchObject({ statusCode: 409, code: "decision_wrong_recruitment" });
    expect(repo.updateDraft).not.toHaveBeenCalled();
    expect(audits).toHaveLength(0);
  });

  test("a stale proposal (draft changed after the preview) is 404 and nothing is written", async () => {
    const c = await currentLinkConflict();
    store.payload.data = "[Section: Important Links]\nOfficial Notification=https://example.gov.in/notice-v3.pdf";
    await expect(service.resolveLinkConflict(21, body(c, "accept_replacement"), ADMIN)).rejects.toMatchObject({ statusCode: 404, code: "conflict_not_found" });
    expect(repo.updateDraft).not.toHaveBeenCalled();
  });

  test.each([
    ["forged reviewer", (c) => body(c, "accept_replacement", { by: "someone" }), "reviewer_identity_not_accepted"],
    ["malformed id", (c) => body(c, "accept_replacement", { conflictId: "lc-xyz" }), "invalid_conflict_id"],
    ["unknown decision", (c) => body(c, "replace_all"), "invalid_decision"],
    ["short reason", (c) => body(c, "accept_replacement", { reason: "ok" }), "reason_required"],
    ["missing recruitment", (c) => body(c, "accept_replacement", { recruitmentId: undefined }), "invalid_recruitment_id"]
  ])("%s → 400, nothing written", async (_name, make, code) => {
    const c = await currentLinkConflict();
    await expect(service.resolveLinkConflict(21, make(c), ADMIN)).rejects.toMatchObject({ statusCode: 400, code });
    expect(repo.updateDraft).not.toHaveBeenCalled();
    expect(auditRepo.recordEvent).toHaveBeenCalledWith(expect.objectContaining({ eventType: "link_conflict_resolution_rejected", status: "rejected" }));
  });

  test("no session actor → 401", async () => {
    const c = await currentLinkConflict();
    await expect(service.resolveLinkConflict(21, body(c, "accept_replacement"), {})).rejects.toMatchObject({ statusCode: 401 });
    expect(db.getConnection).not.toHaveBeenCalled();
  });

  test("date decisions also refuse another Recruitment", async () => {
    store.payload.data = "[Section: Important Dates]\nApplication Last Date : 31.01.2027";
    const p = await service.buildPublishPreview(21, {});
    const dc = p.conflicts[0];
    expect(dc.candidates.map((x) => [x.origin, x.value])).toEqual([
      ["existing", "10.01.2027"],
      ["proposed", "31.01.2027"]
    ]);
    const req = { conflictId: dc.conflictId, decision: "accept_proposed", candidateId: dc.candidates[1].candidateId, reason: "Corrigendum extends the last date.", expectedRevision: 0 };
    await expect(service.resolveDateConflict(21, { ...req, recruitmentId: 99 }, ADMIN)).rejects.toMatchObject({ statusCode: 409, code: "decision_wrong_recruitment" });
    expect(repo.updateDraft).not.toHaveBeenCalled();
    await expect(service.resolveDateConflict(21, { ...req, recruitmentId: 14 }, ADMIN)).resolves.toMatchObject({ status: "resolved" });
  });
});

describe("server-owned decisions", () => {
  test("a client draft save cannot supply or drop link decisions", () => {
    const src = require("fs").readFileSync(require("path").join(__dirname, "../server/services/generatorDraft.service.js"), "utf8");
    expect(src).toMatch(/DATE_CONFLICT_DRAFT_META_KEYS = Object\.freeze\(\[[^\]]*"linkConflictResolutions"/);
  });
});
