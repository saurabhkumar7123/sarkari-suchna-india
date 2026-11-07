"use strict";

/**
 * Document-intelligence regression suite (28 required scenarios).
 * Extraction scenarios run the real Generator extractor in a child Node process
 * (pdfjs-dist is ESM-only and cannot load inside Jest). Runtime scenarios use the
 * real productionRuntime with persistence mocked; no DB, no network, no OpenAI.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const di = require("../server/lib/recruitment/documentIntelligence");
const { isSameRecruitment, normalizeRecruitmentIdentity } = require("../server/lib/recruitment/recruitmentMatcher");
const { classifyRecruitmentEventType } = require("../server/lib/recruitment/eventTypeClassifier");
const { evaluateLifecycleMatch } = require("../server/lib/recruitment/lifecycleMatching");
const { MATCH_LEVELS, PERSISTENCE_DECISIONS } = require("../server/lib/recruitment/lifecycleSafety");
const { EVENT_UPDATE_ALLOWLIST } = require("../server/lib/recruitment/preparationPipeline/structuredNormalizeMerge");
const { buildPdf } = require("./helpers/minimalPdfBuilder");

const REC = {
  id: 7,
  title: "SSC Combined Graduate Level Examination 2026",
  department: "Staff Selection Commission",
  status: "active"
};
const BOILERPLATE =
  "Candidates are advised to read the instructions carefully and visit the official website of the Commission regularly for further updates. " +
  "Candidates must carry a valid photo identity card. Mobile phones and electronic gadgets are not permitted inside the examination venue.";
const HEAD = "STAFF SELECTION COMMISSION\nCombined Graduate Level Examination, 2026";

function doc(body) {
  return `${HEAD}\n${body}\n${BOILERPLATE}`;
}

function extraction(text, links = []) {
  return { text, pages: [{ page_number: 1, text, links }], links, documentKind: "text" };
}

const noAi = async () => ({ ok: false, error: "ai_disabled_in_test" });

async function analyze(text, options = {}) {
  return di.analyzeOfficialDocument({
    notice: options.notice || { title: "Important Notice", url: "https://ssc.gov.in/notices" },
    extraction: extraction(text, options.links || []),
    sourcePdfUrl: "https://ssc.gov.in/notice.pdf",
    candidateRecruitments: options.candidates || [REC],
    pageCandidates: options.pages || [],
    chat: options.chat || noAi,
    useCache: false,
    referenceYear: 2026
  });
}

/* ------------------------------------------------------------------ */
/* Child-process extraction helper                                     */
/* ------------------------------------------------------------------ */

const HELPER = path.join(__dirname, "helpers", "extractPdfInChild.js");
let tmpDir;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ssi-di-regression-"));
});

afterAll(() => {
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

function extractInChild(pdfBuffer, ocrStub) {
  const pdfPath = path.join(tmpDir, `doc-${Date.now()}-${Math.random().toString(36).slice(2)}.pdf`);
  fs.writeFileSync(pdfPath, pdfBuffer);
  const args = [HELPER, pdfPath];
  if (ocrStub) {
    const stubPath = `${pdfPath}.ocr.json`;
    fs.writeFileSync(stubPath, JSON.stringify(ocrStub));
    args.push(stubPath);
  }
  const run = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 60000 });
  const line = String(run.stdout || "")
    .split("\n")
    .find((l) => l.startsWith("@@RESULT@@"));
  if (!line) throw new Error(`extractor child produced no result: ${run.stderr}`);
  return JSON.parse(line.slice("@@RESULT@@".length));
}

/* ------------------------------------------------------------------ */
/* 1–13 identity, classification, matching                             */
/* ------------------------------------------------------------------ */

describe("identity and classification", () => {
  test("1. a date such as 15/01/2026 is never an advertisement number", () => {
    expect(di.extractLabelledNumbers("SSC CGL Result dated 15/01/2026")).toEqual([]);
    expect(normalizeRecruitmentIdentity({ title: "SSC CGL Result dated 15/01/2026" }).advertisementNo).toBeNull();
    const { identity } = di.extractIdentity({ pages: [{ page_number: 1, text: "Notice dated 15/01/2026 regarding CGL" }] });
    expect(identity.advertisement_no).toBeNull();
  });

  test("2. 'Tier 2 2025' is not an advertisement number; 2025 is the year", () => {
    const id = normalizeRecruitmentIdentity({ title: "SSC CGL Tier 2 2025 Result" });
    expect(id.advertisementNo).toBeNull();
    expect(id.recruitmentYear).toBe(2025);
    expect(di.extractLabelledNumbers("SSC CGL Tier 2 2025 Result")).toEqual([]);
  });

  test("3. a Final Result title carrying a date still matches its recruitment", () => {
    const result = isSameRecruitment(
      { title: "SSC CGL 2025 Final Result 15/01/2026" },
      { title: "SSC Combined Graduate Level Examination 2025", department: "Staff Selection Commission" }
    );
    expect(result.match).toBe(true);
    expect(result.conflictingSignals).toEqual([]);
  });

  test("4. 'final answer key' is ANSWER_KEY, not a result", () => {
    expect(di.classifyDocument({ title: "SSC CGL Final Answer Key 2025" }).documentType).toBe("ANSWER_KEY");
    expect(classifyRecruitmentEventType({ title: "SSC CGL Final Answer Key 2025" }).eventType).toBe("answer_key");
  });

  test("5. 'Tentative Answer Keys' (plural) is ANSWER_KEY", () => {
    expect(di.classifyDocument({ title: "Tentative Answer Keys of CHSL 2025" }).documentType).toBe("ANSWER_KEY");
    expect(classifyRecruitmentEventType({ title: "Tentative Answer Keys of CHSL 2025" }).eventType).toBe("answer_key");
  });

  test("6. Devanagari titles stay meaningful after normalization", () => {
    const title = "राजस्थान लोक सेवा आयोग — प्रवेश पत्र 2026";
    const normalized = di.normalizeUnicodeText(title);
    expect(di.containsDevanagari(normalized)).toBe(true);
    expect(normalized).toContain("प्रवेश पत्र");
    expect(di.classifyDocument({ title }).documentType).toBe("ADMIT_CARD");
    expect(di.detectOrganization(title)).toBe("rpsc");
  });

  test("7. RPSC organization extraction", () => {
    expect(di.detectOrganization("Rajasthan Public Service Commission, Ajmer")).toBe("rpsc");
    expect(di.detectOrganization("RPSC RAS Pre 2026")).toBe("rpsc");
  });

  test("8. UPSSSC organization extraction", () => {
    expect(di.detectOrganization("Uttar Pradesh Subordinate Services Selection Commission")).toBe("upsssc");
    expect(di.detectOrganization("UPSSSC PET 2026")).toBe("upsssc");
  });

  test("9. state police organization extraction", () => {
    expect(di.detectOrganization("Rajasthan Police Constable Recruitment 2026")).toBe("police:rajasthan");
    expect(di.detectOrganization("Haryana Police Recruitment Board")).toBe("police:haryana");
    expect(di.detectOrganization("Uttar Pradesh Police Constable 2026")).toBe("upprpb");
    expect(di.detectOrganization("Central Selection Board of Constable, Bihar")).toBe("csbc");
  });

  test("10. NTA organization extraction", () => {
    expect(di.detectOrganization("National Testing Agency UGC NET June 2026")).toBe("nta");
  });

  test("11. department aliases resolve to the same organization", () => {
    const values = di.getOrganizationLookupValues("RPSC");
    expect(values).toEqual(expect.arrayContaining(["Rajasthan Public Service Commission", "राजस्थान लोक सेवा आयोग"]));
    const a = normalizeRecruitmentIdentity({ department: "Rajasthan Public Service Commission", title: "RAS 2026" });
    const b = normalizeRecruitmentIdentity({ organization: "RPSC", title: "RAS 2026" });
    expect(a.organization).toBe(b.organization);
  });

  test("12. a non-HIGH page candidate never becomes the merge base", () => {
    const { canonicalPagesForMerge } = require("../server/lib/recruitment/productionRuntime");
    const page = { id: 101, slug: "ssc-cgl-2026", recruitment_id: 7 };
    const otherPage = { id: 102, slug: "ssc-chsl-2026", recruitment_id: 8 };
    for (const level of [MATCH_LEVELS.MEDIUM, MATCH_LEVELS.LOW, MATCH_LEVELS.AMBIGUOUS, MATCH_LEVELS.NO_MATCH]) {
      expect(canonicalPagesForMerge([page], { matchLevel: level, selectedRecruitmentId: 7 }, 7)).toEqual([]);
    }
    expect(canonicalPagesForMerge([page], null, 7)).toEqual([]);
    expect(canonicalPagesForMerge([page, otherPage], { matchLevel: MATCH_LEVELS.HIGH, selectedRecruitmentId: 7 }, 7)).toEqual([page]);
  });

  test("13. a corrigendum may update vacancy, fee, eligibility and age", () => {
    expect(EVENT_UPDATE_ALLOWLIST.correction).toEqual(
      expect.arrayContaining(["vacancy", "application_fee", "eligibility", "age_limit", "important_dates"])
    );
    expect(di.CORRECTABLE_FIELDS).toEqual(expect.arrayContaining(["vacancy_count", "application_fee", "age_maximum"]));
  });
});

/* ------------------------------------------------------------------ */
/* 14–18 per-page extraction (real extractor, child process)           */
/* ------------------------------------------------------------------ */

describe("per-page PDF extraction", () => {
  const row = "Constable   General   100   Male";
  const vacancyPdf = () =>
    buildPdf({
      pages: [
        {
          lines: [
            { text: "Vacancy Details for Constable Recruitment 2026", y: 740 },
            { text: row, y: 700 },
            { text: row, y: 680 },
            { text: row, y: 660 },
            { text: row, y: 640 },
            { text: "Total posts in this table are listed category wise above.", y: 600 }
          ]
        },
        {
          lines: [
            { text: "Important Dates and Links", y: 740 },
            { text: "Online application starts 01/08/2026 and ends 31/08/2026.", y: 700 },
            { text: "Apply online through the official recruitment portal.", y: 680 }
          ],
          links: [{ uri: "https://police.rajasthan.gov.in/apply", rect: [72, 670, 400, 690] }]
        },
        {
          lines: [
            { text: "General Instructions", y: 740 },
            { text: "Candidates must upload a recent photograph and signature.", y: 700 }
          ]
        }
      ]
    });

  test("14. repeated vacancy rows are preserved", () => {
    const res = extractInChild(vacancyPdf());
    expect(res.ok).toBe(true);
    const page1 = res.out.pages.find((p) => p.page_number === 1);
    const count = page1.text.split("\n").filter((l) => l.replace(/\s+/g, " ").trim() === row.replace(/\s+/g, " ")).length;
    expect(count).toBe(4);
  });

  test("15. page numbers survive extraction", () => {
    const res = extractInChild(vacancyPdf());
    expect(res.out.pages.map((p) => p.page_number)).toEqual([1, 2, 3]);
    expect(res.out.pages[1].text).toContain("Online application starts 01/08/2026");
    expect(res.out.pages[2].text).toContain("recent photograph");
  });

  test("16. PDF links keep their page association", () => {
    const res = extractInChild(vacancyPdf());
    const link = res.out.links.find((l) => l.url === "https://police.rajasthan.gov.in/apply");
    expect(link).toBeTruthy();
    expect(link.page_number).toBe(2);
    expect(res.out.pages[1].links.map((l) => l.url)).toContain("https://police.rajasthan.gov.in/apply");
  });

  test("17. a scanned PDF is OCR'd per page", () => {
    const scanned = buildPdf({ pages: [{ lines: [] }, { lines: [] }] });
    const res = extractInChild(scanned, {
      1: "Rajasthan Police Constable Recruitment 2026 scanned notification page one text.",
      2: "Last date for online application is 31/08/2026 as per the scanned notice."
    });
    expect(res.ok).toBe(true);
    expect(res.ocrRequested).toEqual([1, 2]);
    expect(res.out.documentKind).toBe("scanned");
    expect(res.out.pages[0].text).toContain("scanned notification page one");
    expect(res.out.pages[1].text).toContain("31/08/2026");
  });

  test("18. a mixed text + scanned PDF OCRs only the scanned page", () => {
    const mixed = buildPdf({
      pages: [
        {
          lines: [
            { text: "Rajasthan Police Constable Recruitment 2026", y: 740 },
            { text: "This page is a normal text page with enough characters to be readable.", y: 700 }
          ]
        },
        { lines: [] }
      ]
    });
    const res = extractInChild(mixed, { 2: "Scanned annexure: category wise vacancy table for Constable posts 2026." });
    expect(res.ok).toBe(true);
    expect(res.ocrRequested).toEqual([2]);
    expect(res.out.documentKind).toBe("mixed");
    expect(res.out.pages[0].text).toContain("normal text page");
    expect(res.out.pages[1].text).toContain("Scanned annexure");
  });
});

/* ------------------------------------------------------------------ */
/* 19–23 grounding                                                      */
/* ------------------------------------------------------------------ */

describe("grounding of AI facts", () => {
  const ctx = {
    pages: [{ page_number: 1, text: "Last date 31/07/2026\nTotal Posts: 250\nFee General Rs 500", links: [] }],
    links: [{ url: "https://ssc.gov.in/apply", page_number: 1 }],
    officialUrls: ["https://ssc.gov.in"],
    referenceYear: 2026
  };

  test("19. a missing field stays null and the prompt forbids guessing", () => {
    const g = di.groundFacts({ application_fee: { value: null, page: null, evidence: null, confidence: null } }, ctx);
    expect(g.verified.application_fee).toBeNull();
    expect(g.unverified).toEqual([]);
    expect(di.NULL_RULE).toContain("If the source does not contain the information, return null.");
    // A null value means "not extracted", not "absent from the source": the draft must not claim absence.
    const draft = di.renderVerifiedDraft({ documentType: "NEW_RECRUITMENT", identity: {}, verifiedFacts: {}, title: "X" });
    expect(draft.text).not.toContain(di.NOT_MENTIONED);
    expect(draft.text).toContain(di.NOT_EXTRACTED);
    expect(di.NOT_EXTRACTED).toBe("Not extracted automatically; check the official notification");
    const placeholderSections = draft.text.split("\n\n").filter((b) => b.includes(di.NOT_EXTRACTED)).length;
    expect(draft.reviewNotes.filter((n) => n.code === "NOT_EXTRACTED")).toHaveLength(placeholderSections);
  });

  test("20. an AI date not present in the source is rejected", () => {
    const g = di.groundFacts(
      { application_last_date: { value: "31/08/2026", page: 1, evidence: "Last date 31/07/2026", confidence: "high" } },
      ctx
    );
    expect(g.verified.application_last_date).toBeNull();
    expect(g.unverified[0].reason).toBe(di.REASONS.DATE_NOT_IN_EVIDENCE);
    const ok = di.groundFacts(
      { application_last_date: { value: "31/07/2026", page: 1, evidence: "Last date 31/07/2026", confidence: "high" } },
      ctx
    );
    expect(ok.verified.application_last_date.value).toBe("31/07/2026");
  });

  test("21. an AI fee not present in the source is rejected", () => {
    const g = di.groundFacts(
      { category_fee: [{ label: "General", value: "Rs 100", page: 1, evidence: "Fee General Rs 500", confidence: "high" }] },
      ctx
    );
    expect(g.verified.category_fee).toEqual([]);
    expect(g.unverified[0].reason).toBe(di.REASONS.NUMBER_NOT_IN_EVIDENCE);
  });

  test("22. an AI vacancy count not present in the source is rejected", () => {
    const g = di.groundFacts({ vacancy_count: { value: "500", page: 1, evidence: "Total Posts: 250", confidence: "high" } }, ctx);
    expect(g.verified.vacancy_count).toBeNull();
    expect(g.unverified[0].reason).toBe(di.REASONS.NUMBER_NOT_IN_EVIDENCE);
    const wrongPage = di.groundFacts({ vacancy_count: { value: "250", page: 2, evidence: "Total Posts: 250", confidence: "high" } }, ctx);
    expect(wrongPage.unverified[0].reason).toBe(di.REASONS.PAGE_MISSING);
  });

  test("23. an AI URL that is not among the harvested/official links is rejected", () => {
    const g = di.groundFacts(
      { apply_online_url: { value: "https://fake.example.com/apply", page: 1, evidence: "apply", confidence: "high" } },
      ctx
    );
    expect(g.verified.apply_online_url).toBeNull();
    expect(g.unverified[0].reason).toBe(di.REASONS.URL_NOT_ALLOWED);
    const ok = di.groundFacts(
      { apply_online_url: { value: "https://ssc.gov.in/apply", page: 1, evidence: "apply", confidence: "high" } },
      ctx
    );
    expect(ok.verified.apply_online_url.value).toBe("https://ssc.gov.in/apply");
  });
});

/* ------------------------------------------------------------------ */
/* 25, 27, 28 pipeline decisions                                        */
/* ------------------------------------------------------------------ */

describe("document pipeline decisions", () => {
  test("25. an irrelevant notice becomes IRRELEVANT and never attaches or creates", async () => {
    const text =
      "STAFF SELECTION COMMISSION\nTender Notice\nSealed bids are invited from reputed vendors for the supply of office furniture and stationery. " +
      "Earnest money deposit and tender fee must be submitted with the bid. " +
      BOILERPLATE;
    const a = await analyze(text);
    expect(a.classification.documentType).toBe("IRRELEVANT");
    expect(a.classification.isRecruitmentRelated).toBe(false);
    expect([PERSISTENCE_DECISIONS.ATTACH, PERSISTENCE_DECISIONS.CREATE_ELIGIBLE]).not.toContain(a.persistence.decision);
  });

  test("27. Notification → Admit Card → Answer Key → Result → Final Result stay one recruitment", async () => {
    const chain = [
      ["NEW_RECRUITMENT", doc("Notice for Combined Graduate Level Examination 2026. Applications are invited online. Last date for receipt of online applications: 31/07/2026.")],
      ["ADMIT_CARD", doc("Admit Card released for Combined Graduate Level Examination 2026 Tier-I. Exam Date: 12/09/2026.")],
      ["ANSWER_KEY", doc("Tentative Answer Keys of Combined Graduate Level Examination 2026 Tier-I uploaded. Representations accepted till 30/09/2026.")],
      ["RESULT", doc("Result of Combined Graduate Level Examination 2026 Tier-I declared. List of candidates qualified for Tier-II.")],
      ["FINAL_RESULT", doc("Final Result of Combined Graduate Level Examination 2026 declared. Final selection list of recommended candidates.")]
    ];
    for (const [expectedType, text] of chain) {
      const a = await analyze(text);
      expect(a.classification.documentType).toBe(expectedType);
      expect(a.extraction.reliable).toBe(true);
      expect(a.matching.matchLevel).toBe(MATCH_LEVELS.HIGH);
      expect(a.matching.selectedRecruitmentId).toBe(7);
      expect(a.persistence.decision).toBe(PERSISTENCE_DECISIONS.ATTACH);
    }
  });

  test("28. ambiguous identity goes to human matching (Review Queue)", async () => {
    const twin = { id: 8, title: "SSC CGL 2026 Re-examination", department: "Staff Selection Commission", status: "active" };
    const a = await analyze(doc("Admit Card released for Combined Graduate Level Examination 2026 Tier-I. Exam Date: 12/09/2026."), {
      candidates: [REC, twin]
    });
    expect([MATCH_LEVELS.AMBIGUOUS, MATCH_LEVELS.MEDIUM]).toContain(a.matching.matchLevel);
    expect(a.matching.selectedRecruitmentId).toBeNull();
    expect(a.persistence.decision).toBe(PERSISTENCE_DECISIONS.NEEDS_MATCHING);
    expect(a.validation.humanReviewRequired).toBe(true);
    expect(a.validation.autoPublishAllowed).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* 24, 26 + runtime wiring (real productionRuntime, mocked persistence) */
/* ------------------------------------------------------------------ */

const FLAG_KEYS = [
  "RECRUITMENT_PIPELINE_ENABLED",
  "AUTO_DRAFT_ENABLED",
  "AUTO_PUBLISH_ENABLED",
  "TELEGRAM_DELIVERY_ENABLED",
  "LIVE_CRAWLER_ENABLED",
  "NOTIFICATION_GATEWAY_ENABLED",
  "PRODUCTION_MONITORING_ENABLED",
  "SCHEDULER_ACTIVATION_ENABLED",
  "WORKER_ACTIVATION_ENABLED",
  "CRON_ACTIVATION_ENABLED"
];
const savedEnv = {};

function armFlags() {
  for (const key of FLAG_KEYS) {
    if (!(key in savedEnv)) savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.RECRUITMENT_PIPELINE_ENABLED = "true";
  process.env.AUTO_DRAFT_ENABLED = "true";
  process.env.PRODUCTION_MONITORING_ENABLED = "true";
  process.env.AUTO_PUBLISH_ENABLED = "false";
  process.env.TELEGRAM_DELIVERY_ENABLED = "false";
  process.env.NOTIFICATION_GATEWAY_ENABLED = "false";
}

afterAll(() => {
  for (const key of FLAG_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

const PDF_URL = "https://ssc.gov.in/notices/cgl-2026-admit.pdf";
const ADMIT_TEXT = doc("Admit Card / Hall Ticket released for Combined Graduate Level Examination 2026 Tier-I.\nExam Date: 12/09/2026");

function loadRuntime({ download, duplicateRows = [], existingReviewForUpdate = null }) {
  jest.resetModules();
  armFlags();
  const mocks = {
    saveDraft: jest.fn(async ({ payload, recruitmentId }) => ({ id: 31, title: payload.title, payload, status: "draft", recruitment_id: recruitmentId ?? null })),
    saveReviewItem: jest.fn(async (input) => ({ id: 41, status: "pending", update_id: input.updateId, processor_output: input.processorOutput || null })),
    getReviewItemByUpdateId: jest.fn(async (id) => (existingReviewForUpdate && Number(id) === Number(existingReviewForUpdate.update_id) ? existingReviewForUpdate : null)),
    findUpdatesByDocumentHash: jest.fn(async () => duplicateRows),
    storeDocumentHash: jest.fn(async () => true),
    createAnnouncementRecruitment: jest.fn(async () => ({ created: false })),
    persistStrongMatchLinkage: jest.fn(async () => ({ updateLinked: true })),
    recruitmentUpsert: jest.fn(async () => ({ ok: true })),
    draftUpsert: jest.fn(async () => ({ ok: true })),
    reviewUpsert: jest.fn(async () => ({ ok: true })),
    recordEvent: jest.fn(async () => ({ ok: true })),
    convert: jest.fn(async () => ({ accepted: false, reason: "legacy_convert_not_used", result: "" })),
    download
  };
  // In-memory capability override for this module registry only; the durable
  // control-plane file is never read or written. AUTO_PUBLISH stays hard-locked.
  jest.doMock("../server/config/automationControlPlane", () => {
    const actual = jest.requireActual("../server/config/automationControlPlane");
    const armed = new Set(["RECRUITMENT_PIPELINE_ENABLED", "PRODUCTION_MONITORING_ENABLED", "AUTO_DRAFT_ENABLED"]);
    return { ...actual, getDurableCapability: (name) => armed.has(name) };
  });
  jest.doMock("../server/services/generatorDraft.service", () => ({
    saveDraft: mocks.saveDraft,
    findUnpublishedDraftByUpdateId: jest.fn(async () => null),
    listDraftsByRecruitmentId: jest.fn(async () => []),
    getDraftById: jest.fn(async () => null)
  }));
  jest.doMock("../server/repositories/generatorDraft.repository", () => ({ updateDraftLinkage: jest.fn(async () => true) }));
  jest.doMock("../server/services/recruitmentReview.service", () => ({
    saveReviewItem: mocks.saveReviewItem,
    getReviewItemByUpdateId: mocks.getReviewItemByUpdateId
  }));
  jest.doMock("../server/services/recruitmentLifecycle.service", () => ({
    createAnnouncementRecruitment: mocks.createAnnouncementRecruitment,
    persistStrongMatchLinkage: mocks.persistStrongMatchLinkage
  }));
  jest.doMock("../server/services/pageCandidateLookup.service", () => ({
    lookupPageCandidatesForRuntime: jest.fn(async () => ({ candidates: [] }))
  }));
  jest.doMock("../server/services/updates/updates.repository", () => ({
    storeDocumentHash: mocks.storeDocumentHash,
    insertDetectedUpdate: jest.fn(async () => 999),
    findUpdatesByDocumentHash: mocks.findUpdatesByDocumentHash
  }));
  jest.doMock("../server/lib/recruitment/runRecruitmentPipeline", () => ({
    runRecruitmentPipeline: jest.fn(() => ({
      skipped: false,
      failed: false,
      updateId: 500,
      result: { eventType: "admit_card", selectedRecruitment: null }
    }))
  }));
  jest.doMock("../server/lib/recruitment/automationWorkflow", () => ({
    runProductionAutomationWorkflow: jest.fn(async () => ({
      recruitmentObject: {},
      intelligenceResult: {},
      validation: {},
      historyRecovery: {},
      workflowState: "detected",
      generatorPayload: { title: "SSC CGL 2026 Admit Card", pageUrl: PDF_URL, data: "[Section: Short Information]\nSSC CGL 2026 Admit Card" }
    }))
  }));
  jest.doMock("../server/lib/enterprise/notificationGateway", () => ({ sendNotification: jest.fn(), CHANNELS: { TELEGRAM: "telegram" } }));
  jest.doMock("../server/services/enterprise/enterprisePersistence.service", () => ({
    defaultService: {
      recruitment: { upsertExtended: mocks.recruitmentUpsert, getByRecruitmentId: jest.fn(async () => ({ metadata: {} })) },
      draft: { upsertExtended: mocks.draftUpsert },
      workflow: {
        getByKey: jest.fn(async () => null),
        createWorkflow: jest.fn(async () => ({ workflow_key: "wk", current_state: "detected" })),
        updateWorkflow: jest.fn()
      },
      reviewQueue: { upsertExtended: mocks.reviewUpsert },
      audit: { recordEvent: mocks.recordEvent },
      metrics: { upsertMetric: jest.fn(async () => ({ ok: true })) }
    }
  }));
  jest.doMock("../server/lib/recruitment/productionRuntime/downloadOfficialPdfForGeneratorExtraction", () => ({
    downloadOfficialPdfForGeneratorExtraction: download
  }));
  jest.doMock("../server/lib/recruitment/productionRuntime/applyGeneratorAiConvert", () => ({
    convertAmpExtractedTextToPublisher: mocks.convert,
    withConvertedPublisherData: (payload, text) => ({ ...payload, data: text })
  }));
  const runtime = require("../server/lib/recruitment/productionRuntime");
  return { runtime, mocks };
}

function downloadReturning(text, hash, links = []) {
  return jest.fn(async () => ({
    text,
    pages: [{ page_number: 1, text, links }],
    links,
    documentKind: "text",
    sourceUrl: PDF_URL,
    documentHash: hash
  }));
}

describe("productionRuntime wiring", () => {
  afterEach(() => {
    jest.resetModules();
  });

  test("24. an identical PDF hash is deduplicated globally without an AI run or a new review", async () => {
    const chat = jest.fn(noAi);
    const { runtime, mocks } = loadRuntime({
      download: downloadReturning(ADMIT_TEXT, "a".repeat(64)),
      duplicateRows: [{ id: 400 }],
      existingReviewForUpdate: { id: 77, update_id: 400 }
    });
    const out = await runtime.runProductionDetectionPipeline({
      notice: { title: "SSC CGL 2026 Admit Card", url: PDF_URL },
      updateId: 500,
      candidateRecruitments: [REC],
      candidatePages: [],
      chatCompletion: chat,
      lookupCandidates: async () => []
    });
    expect(out.globalDuplicate).toBe(true);
    expect(out.duplicateOfUpdateId).toBe(400);
    expect(mocks.findUpdatesByDocumentHash).toHaveBeenCalledWith("a".repeat(64), { excludeUpdateId: 500 });
    expect(mocks.download).toHaveBeenCalledTimes(1);
    expect(chat).not.toHaveBeenCalled();
    expect(mocks.saveDraft).not.toHaveBeenCalled();
    expect(mocks.saveReviewItem).not.toHaveBeenCalled();
    expect(mocks.storeDocumentHash).toHaveBeenCalledWith(500, "a".repeat(64));
    expect(out.publishingBlocked).toBe(true);
  });

  test("26. a title-only match never decides identity before the PDF is processed", async () => {
    const notice = { title: "SSC CGL 2026 Admit Card", url: PDF_URL };
    // Precondition: the listing title alone would look like a strong match.
    expect(evaluateLifecycleMatch({ notice, recruitmentCandidates: [REC], pageCandidates: [] }).matchLevel).toBe(MATCH_LEVELS.HIGH);

    const unrelatedPdf =
      "STAFF SELECTION COMMISSION\nOffice Notice\nThe regional office of the Commission is shifting to new premises with effect from next month. " +
      "All correspondence should be addressed to the new office address. " +
      BOILERPLATE;
    const { runtime, mocks } = loadRuntime({ download: downloadReturning(unrelatedPdf, "b".repeat(64)) });
    const out = await runtime.runProductionDetectionPipeline({
      notice,
      updateId: 500,
      candidateRecruitments: [REC],
      candidatePages: [],
      chatCompletion: noAi,
      lookupCandidates: async () => []
    });
    expect(out.success).toBe(true);
    expect(out.recruitmentId).toBeNull();
    expect(out.persistenceDecision).not.toBe(PERSISTENCE_DECISIONS.ATTACH);
    expect(out.documentIntelligence.matchLevel).not.toBe(MATCH_LEVELS.HIGH);
    expect(mocks.recruitmentUpsert).not.toHaveBeenCalled();
    expect(mocks.persistStrongMatchLinkage).not.toHaveBeenCalled();
    expect(mocks.createAnnouncementRecruitment).not.toHaveBeenCalled();
    expect(mocks.saveReviewItem).toHaveBeenCalledTimes(1);

    // Official document unavailable → human matching, never a title-based attach.
    const failing = jest.fn(async () => {
      const err = new Error("not a direct PDF");
      err.code = "NOT_DIRECT_PDF";
      throw err;
    });
    const second = loadRuntime({ download: failing });
    const out2 = await second.runtime.runProductionDetectionPipeline({
      notice,
      updateId: 501,
      candidateRecruitments: [REC],
      candidatePages: [],
      chatCompletion: noAi,
      lookupCandidates: async () => []
    });
    expect(out2.recruitmentId).toBeNull();
    expect(out2.persistenceDecision).toBe(PERSISTENCE_DECISIONS.NEEDS_MATCHING);
    expect(failing).toHaveBeenCalledTimes(1);
    expect(second.mocks.recruitmentUpsert).not.toHaveBeenCalled();
    expect(second.mocks.saveReviewItem).toHaveBeenCalledTimes(1);
  });

  test("both runtime flags ON: a create-eligible new recruitment is only proposed; no recruitment is created", async () => {
    const env = (value, evidence) => ({ value, page: 1, evidence, confidence: "high" });
    const nullEnv = { value: null, page: null, evidence: null, confidence: null };
    const chat = jest.fn(async ({ name }) => {
      if (name === "document_classification_identity") {
        return {
          ok: true,
          model: "test-model",
          data: {
            document_type: "NEW_RECRUITMENT",
            document_subtype: null,
            is_recruitment_related: true,
            classification_confidence: "high",
            classification_evidence: env("NEW_RECRUITMENT", "Notice of Examination"),
            warnings: [],
            identity: {
              organization: env("Staff Selection Commission", "STAFF SELECTION COMMISSION"),
              recruitment_title: env("Combined Hindi Translators Examination, 2026", "Combined Hindi Translators Examination, 2026"),
              exam_name: env("Combined Hindi Translators Examination", "Combined Hindi Translators Examination, 2026"),
              post_name: nullEnv,
              advertisement_no: nullEnv,
              notification_no: nullEnv,
              recruitment_year: env("2026", "Combined Hindi Translators Examination, 2026"),
              vacancy_count: nullEnv,
              official_url: nullEnv,
              apply_url: nullEnv
            }
          }
        };
      }
      return { ok: true, model: "test-model", data: { release_date: nullEnv, important_dates: [], other_links: [] } };
    });
    const text = doc("Notice of Examination. Combined Hindi Translators Examination, 2026. Applications are invited online. Last date for online application: 30/11/2026");
    const { runtime, mocks } = loadRuntime({ download: downloadReturning(text, "d".repeat(64)) });
    const out = await runtime.runProductionDetectionPipeline({
      notice: { title: "Combined Hindi Translators Examination 2026", url: PDF_URL },
      updateId: 502,
      candidateRecruitments: [],
      candidatePages: [],
      chatCompletion: chat,
      lookupCandidates: async () => []
    });
    expect(out.success).toBe(true);
    expect(out.recruitmentId).toBeNull();
    expect(out.recruitmentCreated).toBe(false);
    expect(out.persistenceDecision).toBe(PERSISTENCE_DECISIONS.NEEDS_MATCHING);
    expect(mocks.createAnnouncementRecruitment).not.toHaveBeenCalled();
    expect(mocks.recruitmentUpsert).not.toHaveBeenCalled();
    const savedReview = mocks.saveReviewItem.mock.calls[0][0];
    expect(savedReview.status).toBe("needs_matching");
    expect(savedReview.needsMatching.proposal).toMatchObject({ action: "create_parent", recruitmentId: null, requiresHumanApproval: true });
    expect(out.publishingBlocked).toBe(true);
  });

  test("runtime uses PDF identity, grounded AI facts and the verified draft; Review Queue stores the analysis", async () => {
    const links = [{ page_number: 1, url: "https://ssc.gov.in/admit-card", anchor: "Download Admit Card" }];
    const env = (value, evidence) => ({ value, page: 1, evidence, confidence: "high" });
    const nullEnv = { value: null, page: null, evidence: null, confidence: null };
    const chat = jest.fn(async ({ name }) => {
      if (name === "document_classification_identity") {
        return {
          ok: true,
          model: "test-model",
          data: {
            document_type: "ADMIT_CARD",
            document_subtype: null,
            is_recruitment_related: true,
            classification_confidence: "high",
            classification_evidence: env("ADMIT_CARD", "Admit Card / Hall Ticket released"),
            warnings: [],
            identity: {
              organization: env("Staff Selection Commission", "STAFF SELECTION COMMISSION"),
              recruitment_title: nullEnv,
              exam_name: env("Combined Graduate Level Examination", "Combined Graduate Level Examination, 2026"),
              post_name: nullEnv,
              advertisement_no: nullEnv,
              notification_no: nullEnv,
              recruitment_year: env("2026", "Combined Graduate Level Examination, 2026"),
              vacancy_count: nullEnv,
              official_url: nullEnv,
              apply_url: nullEnv
            }
          }
        };
      }
      return {
        ok: true,
        model: "test-model",
        data: {
          release_date: nullEnv,
          exam_date: env("12/09/2026", "Exam Date: 12/09/2026"),
          exam_shift_time: nullEnv,
          city_intimation: nullEnv,
          admit_card_url: env("https://ssc.gov.in/admit-card", "Download Admit Card"),
          official_notice_url: env("https://invented.example.org/notice.pdf", "notice"),
          important_dates: [],
          other_links: []
        }
      };
    });
    const { runtime, mocks } = loadRuntime({ download: downloadReturning(ADMIT_TEXT, "c".repeat(64), links) });
    const out = await runtime.runProductionDetectionPipeline({
      notice: { title: "Important Notice", url: PDF_URL },
      updateId: 500,
      candidateRecruitments: [REC],
      candidatePages: [],
      chatCompletion: chat,
      lookupCandidates: async () => []
    });

    expect(chat).toHaveBeenCalledTimes(2);
    expect(mocks.download).toHaveBeenCalledTimes(1);
    expect(out.matchLevel).toBe(MATCH_LEVELS.HIGH);
    // A HIGH document match is only a proposal: queued as Needs Matching, nothing attached.
    expect(out.persistenceDecision).toBe(PERSISTENCE_DECISIONS.NEEDS_MATCHING);
    expect(out.recruitmentId).toBeNull();
    expect(out.recruitmentCreated).toBe(false);
    expect(mocks.recruitmentUpsert).not.toHaveBeenCalled();
    expect(mocks.persistStrongMatchLinkage).not.toHaveBeenCalled();
    expect(mocks.createAnnouncementRecruitment).not.toHaveBeenCalled();
    const savedReview = mocks.saveReviewItem.mock.calls[0][0];
    expect(savedReview.status).toBe("needs_matching");
    expect(savedReview.reviewItem.recruitmentId).toBeNull();
    expect(savedReview.needsMatching.proposal).toMatchObject({ action: "attach", recruitmentId: 7, requiresHumanApproval: true });
    expect(mocks.saveDraft.mock.calls[0][0].recruitmentId).toBeUndefined();
    expect(out.documentIntelligence.documentType).toBe("ADMIT_CARD");

    const savedPayload = mocks.saveDraft.mock.calls[0][0].payload;
    expect(savedPayload.draftSource).toBe("structured_verified");
    expect(savedPayload.data).toContain("12/09/2026");
    expect(savedPayload.data).not.toContain("invented.example.org");
    expect(savedPayload.documentIntelligence.groundingFailures.map((u) => u.reason)).toContain(di.REASONS.URL_NOT_ALLOWED);
    expect(mocks.convert).not.toHaveBeenCalled();

    const draftExtended = mocks.draftUpsert.mock.calls[0][1];
    expect(draftExtended.structured_output.documentIntelligence.facts.verified.exam_date.value).toBe("12/09/2026");
    const reviewExtended = mocks.reviewUpsert.mock.calls[0][1];
    expect(reviewExtended.confidence_detail.matchLevel).toBe(MATCH_LEVELS.HIGH);
    expect(reviewExtended.recommendation.action).toBe("manual_review");
    expect(mocks.saveReviewItem).toHaveBeenCalledTimes(1);
    expect(out.publishingBlocked).toBe(true);
  });
});
