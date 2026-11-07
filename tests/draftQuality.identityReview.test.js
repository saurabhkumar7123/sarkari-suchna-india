"use strict";

/**
 * Draft-quality regressions: recruitment identity, lifecycle stage, review routing,
 * reviewer evidence, manual AI-Convert flags, safety invariants and the evidence UI.
 * Synthetic inputs; no network, DB, Redis or AI provider.
 */

jest.mock("../server/utils/logger", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { isSameRecruitment } = require("../server/lib/recruitment/recruitmentMatcher");
const { classifyDocument } = require("../server/lib/recruitment/documentIntelligence/documentClassifier");
const {
  analyzeOfficialDocument,
  summarizeAnalysis,
  tableValidation,
  stageOrderCheck
} = require("../server/lib/recruitment/documentIntelligence/documentPipeline");
const { mapRowToCandidate } = require("../server/services/recruitmentCandidateLookup.service");
const { processJobParse } = require("../server/services/aiParseJob.service");

const ROOT = path.join(__dirname, "..");
const pages = (...texts) => texts.map((text, i) => ({ page_number: i + 1, text }));
const analyze = (input) => analyzeOfficialDocument({ useCache: false, analysisCache: null, referenceYear: 2026, ...input });

const CGL_NOTICE =
  "Staff Selection Commission\nNotice\nCombined Graduate Level Examination, 2026\nAdvertisement No. HQ-PPII03/5/2026\n" +
  "Online applications are invited\nLast date for receipt of online applications: 30.11.2026\n";

describe("identity: advertisement number is not enough on its own", () => {
  test("same number, no organization / exam corroboration → medium (review), not high", () => {
    const r = isSameRecruitment({ advertisement_no: "01/2026" }, { department: "Bihar Police", advertisement_no: "01/2026", post_name: "Constable" });
    expect(r).toMatchObject({ match: true, confidence: "medium" });
  });

  test("same number + same organization → high", () => {
    const r = isSameRecruitment({ department: "UPSC", advertisement_no: "01/2026" }, { department: "UPSC", advertisement_no: "01/2026" });
    expect(r).toMatchObject({ match: true, confidence: "high" });
  });

  test("same number, different exam → not the same recruitment", () => {
    const r = isSameRecruitment({ advertisement_no: "01/2026", exam_name: "CDS" }, { department: "UPSC", advertisement_no: "01/2026", exam_name: "NDA", title: "UPSC NDA 2026" });
    expect(r.match).toBe(false);
    expect(r.conflictingSignals).toContain("EXAM");
  });

  test("same number, different year → hard negative", () => {
    const r = isSameRecruitment({ department: "UPSC", advertisement_no: "05", recruitment_year: 2025 }, { department: "UPSC", advertisement_no: "05", recruitment_year: 2026 });
    expect(r.match).toBe(false);
    expect(r.conflictingSignals).toContain("YEAR");
  });

  test("same number + organization but a different post (multi-post advertisement) → medium", () => {
    const r = isSameRecruitment(
      { department: "Delhi Subordinate Services Selection Board", advertisement_no: "02/2026", post_name: "Stenographer" },
      { department: "Delhi Subordinate Services Selection Board", advertisement_no: "02/2026", post_name: "Lower Division Clerk" }
    );
    expect(r).toMatchObject({ match: true, confidence: "medium" });
    expect(r.conflictingSignals).toContain("POST");
  });

  test("pipeline: advertisement-only candidate from another organization is never auto-attached", async () => {
    const a = await analyze({
      extraction: { pages: pages(CGL_NOTICE) },
      candidateRecruitments: [{ id: 9, department: "Bihar Police", advertisement_no: "HQ-PPII03/5/2026", post_name: "Constable", cycle_year: 2026, title: "Bihar Police Constable" }]
    });
    expect(a.matching.matchLevel).not.toBe("HIGH");
    expect(a.persistence.decision).not.toBe("ATTACH");
  });
});

describe("lifecycle stage", () => {
  test.each([
    ["Staff Selection Commission\nNotice\nCombined Graduate Level Examination 2026\nOnline applications are invited\nLast date: 30.11.2026", "NEW_RECRUITMENT"],
    ["Staff Selection Commission\nCorrigendum\nCombined Graduate Level Examination 2026\nThe last date has been extended to 05.12.2026", "CORRIGENDUM"],
    ["Staff Selection Commission\nRelease of Admit Card for Combined Graduate Level Examination 2026\nCandidates can download their admit card", "ADMIT_CARD"],
    ["Staff Selection Commission\nUploading of Tentative Answer Keys of Combined Graduate Level Examination 2026", "ANSWER_KEY"],
    ["Staff Selection Commission\nCombined Graduate Level Examination 2026 Tier-I: Declaration of Result\nList of candidates qualified", "RESULT"],
    ["Staff Selection Commission\nCombined Graduate Level Examination 2026: Declaration of Final Result\nFinal selection list", "FINAL_RESULT"]
  ])("classifies %#", (text, expected) => {
    expect(classifyDocument({ title: "", url: "", pages: pages(text) }).documentType).toBe(expected);
  });

  test("final answer key is an answer key (subtype final), not a result", () => {
    const c = classifyDocument({ title: "", url: "", pages: pages("Staff Selection Commission\nUploading of Final Answer Keys along with question paper of Combined Graduate Level Examination 2026") });
    expect(c).toMatchObject({ documentType: "ANSWER_KEY", subtype: "final" });
  });

  test("candidate lookup keeps the recruitment's lifecycle_state", () => {
    expect(mapRowToCandidate({ id: 1, department: "ssc", lifecycle_state: "results" }).lifecycle_state).toBe("results");
    expect(mapRowToCandidate({ id: 1 }).lifecycle_state).toBeNull();
  });

  test("stage-order check: notification vs a recruitment already at results is flagged; adjacent stages are not", () => {
    expect(stageOrderCheck("notification", { id: 7, lifecycle_state: "results" })).toEqual({ documentState: "announced", recruitmentState: "results", recruitmentId: 7 });
    expect(stageOrderCheck("admit_card", { id: 7, lifecycle_state: "post_exam" })).toBeNull();
    expect(stageOrderCheck("result", { id: 7, lifecycle_state: "announced" })).toBeNull();
    expect(stageOrderCheck("notification", { id: 7 })).toBeNull();
  });

  test("pipeline: an old notification matched to a recruitment at results carries STAGE_OLDER_THAN_RECRUITMENT", async () => {
    const a = await analyze({
      extraction: { pages: pages(CGL_NOTICE) },
      candidateRecruitments: [
        { id: 7, department: "Staff Selection Commission", exam_name: "Combined Graduate Level Examination", advertisement_no: "HQ-PPII03/5/2026", cycle_year: 2026, title: "SSC CGL 2026", lifecycle_state: "results" }
      ]
    });
    expect(a.matching.matchLevel).toBe("HIGH");
    expect(a.validation.warnings.map((w) => w.code)).toContain("STAGE_OLDER_THAN_RECRUITMENT");
    expect(a.validation.autoPublishAllowed).toBe(false);
  });
});

describe("review routing and reviewer evidence", () => {
  const NOTICE =
    "Staff Selection Commission\nNotice\nCombined Graduate Level Examination, 2026\nOnline applications are invited\n" +
    "Last date for receipt of online applications: 30.11.2026\nLast date for downloading admit card: 10.01.2027\n" +
    "Application Fee\nGeneral/OBC/EWS: Rs. 100/-\nSC/ST/Female/PwBD/ESM: Nil\n" +
    "Age Limit\nPost 1 Junior Clerk: 18-27 years\nPost 2 Stenographer: 18-30 years\n";

  let analysis;
  beforeAll(async () => {
    analysis = await analyze({ extraction: { pages: pages(NOTICE) }, sourcePdfUrl: "https://ssc.gov.in/notice.pdf", documentHash: "abc123" });
  });

  test("ambiguous post-wise age is a review problem, not 'not mentioned'", () => {
    const problems = analysis.validation.problems;
    expect(problems).toEqual(expect.arrayContaining([expect.objectContaining({ code: "AMBIGUOUS_VALUE", field: "age_maximum" })]));
    const missing = analysis.validation.warnings.filter((w) => w.code === "MISSING_FIELD").map((w) => w.message);
    expect(missing.some((m) => /age_m(?:in|ax)imum/.test(m))).toBe(false);
    expect(analysis.facts.verified.age_maximum).toBeUndefined();
    expect(analysis.validation.status).toBe("NEEDS_REVIEW");
  });

  test("draft keeps the Nil fee row and the real application last date", () => {
    expect(analysis.facts.verified.application_last_date.value).toBe("30.11.2026");
    expect(analysis.draft.text).toContain("SC/ST/Female/PwBD/ESM : Nil");
    expect(analysis.draft.text).not.toMatch(/Last Date to Apply\s*:\s*10\.01\.2027/);
  });

  test("summary carries reviewEvidence: verified fields with page + verbatim evidence; ambiguous and missing flagged", () => {
    const ev = summarizeAnalysis(analysis).reviewEvidence;
    expect(ev).toMatchObject({ documentHash: "abc123", humanReviewRequired: true, autoPublishAllowed: false, status: "NEEDS_REVIEW" });
    expect(ev.sourceUrls).toContain("https://ssc.gov.in/notice.pdf");
    const last = ev.fields.find((f) => f.field === "application_last_date");
    expect(last).toMatchObject({ value: "30.11.2026", page: 1, status: "verified", evidence: "Last date for receipt of online applications: 30.11.2026" });
    const nil = ev.fields.find((f) => f.field === "category_fee" && f.value === "Nil");
    expect(nil).toMatchObject({ label: "SC/ST/Female/PwBD/ESM", page: 1 });
    expect(ev.fields.find((f) => f.status === "ambiguous" && f.field === "age_maximum")).toBeTruthy();
    for (const f of ev.fields.filter((x) => x.status === "verified")) {
      expect(Number.isInteger(f.page)).toBe(true);
      expect(NOTICE.replace(/\s+/g, " ")).toContain(String(f.evidence).replace(/\s+/g, " "));
    }
    expect(ev.flags.find((f) => f.code === "AMBIGUOUS_VALUE")).toMatchObject({ severity: "problem" });
  });

  test("validated table grand total that disagrees with the stated total → VACANCY_TOTAL_MISMATCH problem", () => {
    const signals = { vacancy_tables: [{ page: 2, ok: true, grandTotal: 671, issues: [] }] };
    const r = tableValidation(signals, { vacancy_count: { value: "700", page: 1 } });
    expect(r.problems).toEqual([expect.objectContaining({ code: "VACANCY_TOTAL_MISMATCH" })]);
    expect(tableValidation(signals, { vacancy_count: { value: "671", page: 1 } }).problems).toEqual([]);
  });
});

describe("manual AI Convert: vacancy-table flags (text unchanged)", () => {
  const TABLE =
    "Vacancy details\nPost UR OBC SC ST EWS Total\nClerk 10 5 3 2 1 21\nTypist 4 2 1 1 0 8\nTotal 15 7 4 3 1 30\n" +
    "Last date for online application: 30.11.2026\nApplication Fee: Rs. 100/-\n";

  test("TOTAL row mismatch is flagged as reviewFlags", async () => {
    const out = await processJobParse(TABLE);
    expect(typeof out.result).toBe("string");
    expect(out.reviewFlags).toEqual(expect.arrayContaining([expect.objectContaining({ code: "TOTAL_ROW_MISMATCH", severity: "problem" })]));
  });

  test("consistent table → no reviewFlags key", async () => {
    const out = await processJobParse(TABLE.replace("Total 15 7 4 3 1 30", "Total 14 7 4 3 1 29"));
    expect(out.reviewFlags).toBeUndefined();
  });
});

describe("safety invariants", () => {
  const savedEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...savedEnv };
    delete global.fetch;
  });

  test("LOCAL_AI_PROVIDER=ollama: no AI call, no network; deterministic draft still produced; never auto-publish", async () => {
    process.env.LOCAL_AI_PROVIDER = "ollama";
    global.fetch = jest.fn(() => {
      throw new Error("network must not be used");
    });
    const a = await analyze({ extraction: { pages: pages(CGL_NOTICE) } });
    expect(global.fetch).not.toHaveBeenCalled();
    expect(a.ai.provider).toMatchObject({ available: false, paid: false });
    expect(a.facts.source).toBe("deterministic");
    expect(a.validation).toMatchObject({ humanReviewRequired: true, autoPublishAllowed: false });
  });
});

describe("evidence UI (admin-review-evidence.js)", () => {
  const SOURCE = fs.readFileSync(path.join(ROOT, "public", "assets", "js", "admin-review-evidence.js"), "utf8");

  function fakeDom() {
    class FakeNode {
      constructor(tag) {
        this.tagName = tag;
        this.children = [];
        this.ownText = "";
        this.className = "";
        this.attrs = {};
      }
      appendChild(child) {
        this.children.push(child);
        return child;
      }
      replaceChildren(...nodes) {
        this.children = nodes;
      }
      set textContent(v) {
        this.ownText = String(v);
        this.children = [];
      }
      get textContent() {
        return this.ownText + this.children.map((c) => c.textContent).join("");
      }
      set innerHTML(_v) {
        throw new Error("innerHTML must not be used");
      }
      set href(v) {
        this.attrs.href = v;
      }
      get href() {
        return this.attrs.href;
      }
      all() {
        return [this, ...this.children.flatMap((c) => c.all())];
      }
    }
    const document = {
      createElement: (tag) => new FakeNode(tag),
      createTextNode: (text) => {
        const n = new FakeNode("#text");
        n.ownText = String(text);
        return n;
      }
    };
    const window = {};
    vm.runInNewContext(SOURCE, { window, document, URL });
    return { api: window.SSIReviewEvidence, root: new FakeNode("div") };
  }

  const CODE = SOURCE.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

  test("code never uses innerHTML / insertAdjacentHTML / eval", () => {
    expect(CODE).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
  });

  test("renders PDF values as text (markup is inert) and links only http(s) URLs", () => {
    const { api, root } = fakeDom();
    const shown = api.render(root, {
      documentType: "NEW_RECRUITMENT",
      status: "NEEDS_REVIEW",
      flags: [{ severity: "problem", code: "AMBIGUOUS_VALUE", message: "age_maximum: <b>27</b> / 30", page: 1 }],
      fields: [{ field: "application_fee", value: "<img src=x onerror=alert(1)>", page: 2, evidence: "Fee <script>x</script>", status: "verified" }],
      tables: [{ page: 2, ok: false, rowCount: 3, grandTotal: null, issues: [{ severity: "problem", code: "TOTAL_ROW_MISMATCH", message: "rows 151 ≠ TOTAL 156" }] }],
      sourceUrls: ["https://ssc.gov.in/a.pdf", "javascript:alert(1)"],
      documentHash: "abcdef0123456789ffff"
    });
    expect(shown).toBe(true);
    const text = root.textContent;
    expect(text).toContain("<img src=x onerror=alert(1)>");
    expect(text).toContain("Human review required · auto-publish off");
    expect(text).toContain("rows 151 ≠ TOTAL 156");
    const links = root.all().filter((n) => n.tagName === "a");
    expect(links.map((a) => a.href)).toEqual(["https://ssc.gov.in/a.pdf"]);
    expect(links[0].rel).toBe("noopener noreferrer");
    expect(root.all().some((n) => n.tagName === "script" || n.tagName === "img")).toBe(false);
  });

  test("nothing to show → returns false and leaves the container empty", () => {
    const { api, root } = fakeDom();
    expect(api.render(root, null)).toBe(false);
    expect(root.children).toEqual([]);
    expect(api.renderFlags(root, [])).toBe(0);
  });

  test("Draft Review and the Review Center load the shared script; the Generator no longer hosts the panel", () => {
    const gen = fs.readFileSync(path.join(ROOT, "private", "generator.html"), "utf8");
    const tb = fs.readFileSync(path.join(ROOT, "private", "admin-template-builder.html"), "utf8");
    const rrq = fs.readFileSync(path.join(ROOT, "private", "admin-recruitment-review-queue.html"), "utf8");
    for (const html of [tb, rrq]) {
      expect(html).toContain('<script src="/js/admin-review-evidence.js?v=2"></script>');
      expect(html).toContain('href="/css/admin/review-evidence.css?v=2"');
    }
    expect(tb.indexOf("/js/admin-review-evidence.js")).toBeLessThan(tb.indexOf("/js/admin-template-builder.js"));
    expect(fs.readFileSync(path.join(ROOT, "public/assets/js/admin-template-builder.js"), "utf8")).toContain("window.SSIReviewEvidence.render(evidenceBox, rv.evidence)");
    expect(gen).not.toContain("generatorReviewEvidence");
    expect(gen).not.toContain("/js/admin-review-evidence.js");
    expect(rrq).toContain('id="rrqEvidenceBody"');
    expect(CODE).not.toMatch(/fetch\(|XMLHttpRequest|\/api\//);
  });
});
