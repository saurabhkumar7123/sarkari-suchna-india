"use strict";

/**
 * Free / local AI document intelligence — regression suite.
 *
 * Covers the 32 required scenarios (classification, organizations, identity guards,
 * grounding, canonical human facts, cache, paid-AI lock) plus the local provider,
 * labelled-signal pre-pass and summary guard. No network, no DB, no paid AI.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

const di = require("../server/lib/recruitment/documentIntelligence");
const { classifyDocument } = require("../server/lib/recruitment/documentIntelligence/documentClassifier");
const { extractIdentity, extractLabelledNumbers } = require("../server/lib/recruitment/documentIntelligence/identityExtraction");
const { detectOrganization } = require("../server/lib/recruitment/documentIntelligence/organizationRegistry");
const { extractLabelledSignals } = require("../server/lib/recruitment/documentIntelligence/labelledSignals");
const { groundFacts, mergeGroundedFacts } = require("../server/lib/recruitment/documentIntelligence/grounding");
const { renderVerifiedDraft } = require("../server/lib/recruitment/documentIntelligence/draftRenderer");
const { buildCanonicalVerifiedFacts } = require("../server/lib/recruitment/documentIntelligence/canonicalFacts");
const { decideAutomationDraft } = require("../server/lib/recruitment/documentIntelligence/automationDraftDecision");
const aiProvider = require("../server/lib/recruitment/documentIntelligence/aiProvider");
const structuredAi = require("../server/lib/recruitment/documentIntelligence/structuredAi");

const PDF_URL = "https://ssc.gov.in/notice.pdf";
const REC = { id: 7, title: "SSC Combined Graduate Level Examination 2026", department: "Staff Selection Commission", status: "active" };

function pages(...texts) {
  return texts.map((text, i) => ({ page_number: i + 1, text, links: [] }));
}

function cls(text, extra = {}) {
  return classifyDocument({ pages: pages(...(Array.isArray(text) ? text : [text])), ...extra });
}

async function analyze(text, options = {}) {
  const ps = options.pages || pages(...(Array.isArray(text) ? text : [text]));
  return di.analyzeOfficialDocument({
    notice: options.notice || { title: "Important Notice", url: "https://ssc.gov.in/notices" },
    extraction: { text: ps.map((p) => p.text).join("\n"), pages: ps, links: options.links || [], documentKind: "text" },
    sourcePdfUrl: PDF_URL,
    candidateRecruitments: [REC],
    chat: options.chat,
    aiProvider: options.aiProvider,
    useCache: false,
    referenceYear: 2026,
    generateSummary: options.generateSummary
  });
}

const NO_PROVIDER = aiProvider.resolveAiProvider({ env: {} });

/* ------------------------------------------------------------------ */
/* Local provider / paid-AI lock                                        */
/* ------------------------------------------------------------------ */

describe("free / local AI provider", () => {
  test("no configuration → status unavailable, no request", async () => {
    expect(NO_PROVIDER.kind).toBe("none");
    expect(NO_PROVIDER.paid).toBe(false);
    expect(NO_PROVIDER.status()).toEqual({ available: false, reason: "no_local_provider_configured" });
    const out = await NO_PROVIDER.structuredJson({ name: "x", schema: {}, system: "", user: "" });
    expect(out).toMatchObject({ ok: false, skipped: "local_ai_unavailable" });
  });

  test("paid provider ids and paid vendor hosts are refused", () => {
    expect(aiProvider.PAID_AI_HARD_LOCKED).toBe(true);
    for (const id of ["openai", "anthropic", "gemini", "azure_openai"]) {
      const p = aiProvider.resolveAiProvider({ env: { LOCAL_AI_PROVIDER: id, LOCAL_AI_MODEL: "x" } });
      expect(p.kind).toBe("none");
      expect(p.status().available).toBe(false);
    }
    const p = aiProvider.resolveAiProvider({ env: { LOCAL_AI_PROVIDER: "openai_compatible", LOCAL_AI_MODEL: "gpt-4o", LOCAL_AI_BASE_URL: "https://api.openai.com" } });
    expect(p.kind).toBe("none");
    expect(p.status().reason).toBe("paid_provider_forbidden");
  });

  test("non-loopback endpoints are refused unless private network explicitly allowed", () => {
    expect(aiProvider.resolveAiProvider({ env: { LOCAL_AI_PROVIDER: "openai_compatible", LOCAL_AI_MODEL: "local-model", LOCAL_AI_BASE_URL: "https://example.com" } }).status().reason).toBe(
      "non_local_endpoint_forbidden"
    );
    const lan = aiProvider.resolveAiProvider({
      env: { LOCAL_AI_PROVIDER: "openai_compatible", LOCAL_AI_MODEL: "local-model", LOCAL_AI_BASE_URL: "http://192.168.1.20:8080", LOCAL_AI_ALLOW_PRIVATE_NETWORK: "true" },
      fetch: async () => ({})
    });
    expect(lan.kind).toBe("local");
  });

  test("openai_compatible provider sends schema-constrained JSON to the loopback endpoint and normalizes output", async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return { ok: true, json: async () => ({ choices: [{ message: { content: '{"summary": "Hello"}' } }], usage: { prompt_tokens: 10, completion_tokens: 3 } }) };
    };
    const p = aiProvider.resolveAiProvider({ env: { LOCAL_AI_PROVIDER: "openai_compatible", LOCAL_AI_MODEL: "local-model" }, fetch: fetchImpl });
    expect(p.kind).toBe("local");
    expect(p.paid).toBe(false);
    const out = await p.structuredJson({ name: "s", schema: di.SUMMARY_SCHEMA, system: "sys", user: "u" });
    expect(out).toMatchObject({ ok: true, data: { summary: "Hello" }, model: "local-model" });
    expect(calls[0].url).toBe("http://127.0.0.1:8080/v1/chat/completions");
    expect(calls[0].body.response_format.json_schema.schema).toEqual(di.SUMMARY_SCHEMA);
    expect(calls[0].body.temperature).toBe(0);
    expect(aiProvider.providerModelLabel(p)).toBe("openai_compatible:local-model");
  });

  test("Ollama integration is removed: LOCAL_AI_PROVIDER=ollama resolves unavailable and never fetches", async () => {
    const fetchImpl = jest.fn(async () => {
      throw new Error("network must not be used");
    });
    const p = aiProvider.resolveAiProvider({ env: { LOCAL_AI_PROVIDER: "ollama", LOCAL_AI_MODEL: "qwen2.5:7b" }, fetch: fetchImpl });
    expect(p.kind).toBe("none");
    expect(p.status()).toEqual({ available: false, reason: "unknown_provider" });
    expect(await p.probe()).toEqual({ available: false, reason: "unknown_provider" });
    const out = await p.structuredJson({ name: "x", schema: {}, system: "", user: "" });
    expect(out).toMatchObject({ ok: false, skipped: "local_ai_unavailable" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(Object.values(aiProvider.PROVIDER_IDS)).not.toContain("ollama");
    const src = fs.readFileSync(path.join(__dirname, "../server/lib/recruitment/documentIntelligence/aiProvider.js"), "utf8");
    expect(src).not.toMatch(/ollama|11434|\/api\/chat|\/api\/tags/i);
  });

  test("model output missing fields becomes null, invalid enums become null (never invented)", () => {
    const schema = {
      type: "object",
      required: ["a", "b", "c"],
      properties: { a: { type: ["string", "null"] }, b: { type: ["string", "null"], enum: ["high", "low", null] }, c: { type: "array", items: { type: "string" } } }
    };
    expect(aiProvider.normalizeToSchema({ b: "very high" }, schema)).toEqual({ ok: true, value: { a: null, b: null, c: [] } });
  });

  test("facade exposes classifyDocument / extractIdentity / extractStageFacts / generateSummary; unavailable without provider", async () => {
    const ai = structuredAi.createDocumentAi({ provider: NO_PROVIDER });
    expect(ai.status()).toMatchObject({ available: false, paid: false });
    const prepass = di.runDeterministicPrepass({ document: { pages: pages("STAFF SELECTION COMMISSION\nAdmit Card") } });
    for (const op of ["classifyDocument", "extractIdentity"]) {
      expect(await ai[op]({ prepass })).toMatchObject({ ok: false, skipped: "local_ai_unavailable" });
    }
    expect(await ai.extractStageFacts({ documentType: "ADMIT_CARD", identity: {}, prepass })).toMatchObject({ ok: false, skipped: "local_ai_unavailable" });
  });

  test("classifyDocument and extractIdentity share one AI call", async () => {
    const chat = jest.fn(async () => ({ ok: true, data: { document_type: "ADMIT_CARD", identity: { organization: { value: "ssc" } } } }));
    const ai = structuredAi.createDocumentAi({ chat });
    const prepass = di.runDeterministicPrepass({ document: { pages: pages("STAFF SELECTION COMMISSION\nAdmit Card") } });
    const c = await ai.classifyDocument({ prepass });
    const i = await ai.extractIdentity({ prepass });
    expect(c.data.document_type).toBe("ADMIT_CARD");
    expect(i.data.organization.value).toBe("ssc");
    expect(chat).toHaveBeenCalledTimes(1);
  });
});

/* ------------------------------------------------------------------ */
/* 1–20 classification and organizations                               */
/* ------------------------------------------------------------------ */

describe("classification taxonomy", () => {
  test("1. Hindi documents classify by Hindi stage words", () => {
    expect(cls("उत्तर प्रदेश लोक सेवा आयोग\nप्रवेश पत्र डाउनलोड करने हेतु सूचना\nसम्मिलित राज्य प्रवर अधीनस्थ सेवा परीक्षा-2025").documentType).toBe("ADMIT_CARD");
    expect(cls("राजस्थान लोक सेवा आयोग\nशुद्धि पत्र\nविज्ञापन संख्या 05/2025-26 में आयु सीमा संशोधित").documentType).toBe("CORRIGENDUM");
    expect(cls("बिहार लोक सेवा आयोग\nउत्तर कुंजी\n70वीं संयुक्त प्रारंभिक प्रतियोगिता परीक्षा").documentType).toBe("ANSWER_KEY");
  });

  test("2. Hindi organization names resolve to registry keys", () => {
    expect(detectOrganization("कर्मचारी चयन आयोग")).toBe("ssc");
    expect(detectOrganization("संघ लोक सेवा आयोग")).toBe("upsc");
    expect(detectOrganization("उत्तर प्रदेश लोक सेवा आयोग, प्रयागराज")).toBe("uppsc");
    expect(detectOrganization("उत्तर प्रदेश अधीनस्थ सेवा चयन आयोग")).toBe("upsssc");
    expect(detectOrganization("राजस्थान लोक सेवा आयोग, अजमेर")).toBe("rpsc");
    expect(detectOrganization("बिहार लोक सेवा आयोग")).toBe("bpsc");
    expect(detectOrganization("रेलवे भर्ती बोर्ड")).toBe("rrb");
    expect(detectOrganization("बैंकिंग कार्मिक चयन संस्थान")).toBe("ibps");
    expect(detectOrganization("राष्ट्रीय परीक्षा एजेंसी")).toBe("nta");
    expect(detectOrganization("उत्तर प्रदेश पुलिस भर्ती एवं प्रोन्नति बोर्ड")).toBe("upprpb");
  });

  const ORG_CASES = [
    ["3. SSC", "STAFF SELECTION COMMISSION\nCombined Graduate Level Examination, 2026\nAdmit Card", "ssc"],
    ["4. UPSC", "UNION PUBLIC SERVICE COMMISSION\nCivil Services (Preliminary) Examination, 2026\nResult", "upsc"],
    ["5. UPPSC", "UTTAR PRADESH PUBLIC SERVICE COMMISSION\nCombined State / Upper Subordinate Services Examination, 2025\nAdmit Card", "uppsc"],
    ["6. UPSSSC", "UTTAR PRADESH SUBORDINATE SERVICES SELECTION COMMISSION\nPreliminary Eligibility Test, 2025\nResult", "upsssc"],
    ["7. RPSC", "RAJASTHAN PUBLIC SERVICE COMMISSION\nSenior Teacher Competitive Examination, 2025\nAnswer Key", "rpsc"],
    ["8. BPSC", "BIHAR PUBLIC SERVICE COMMISSION\n70th Combined Competitive Examination, 2025\nFinal Result", "bpsc"],
    ["9. RRB", "RAILWAY RECRUITMENT BOARDS\nCENTRALISED EMPLOYMENT NOTIFICATION (CEN) No.02/2026\nAdmit Card", "rrb"],
    ["10. IBPS", "INSTITUTE OF BANKING PERSONNEL SELECTION\nCommon Recruitment Process for PO/MT-XVI, 2026\nResult", "ibps"],
    ["11. NTA", "NATIONAL TESTING AGENCY\nUGC-NET June 2026 Examination\nAnswer Key", "nta"],
    ["12. state police board", "UTTAR PRADESH POLICE RECRUITMENT AND PROMOTION BOARD\nConstable Recruitment-2025\nAdmit Card", "upprpb"]
  ];
  test.each(ORG_CASES)("%s organization identity comes from the document head", (_, text, key) => {
    const { identity } = extractIdentity({ pages: pages(text) });
    expect(identity.organization.value).toBe(key);
    expect(identity.organization.source).toBe("pdf");
  });

  test("12b. bare state police name maps to the state police key", () => {
    const { identity } = extractIdentity({ pages: pages("RAJASTHAN POLICE\nConstable Recruitment Examination, 2026\nAdmit Card") });
    expect(String(identity.organization.value)).toMatch(/police/);
  });

  test("13. 'Final Answer Key' → ANSWER_KEY (subtype final), never FINAL_RESULT", () => {
    const r = cls("STAFF SELECTION COMMISSION\nFinal Answer Key of Combined Graduate Level Examination, 2026");
    expect(r.documentType).toBe("ANSWER_KEY");
    expect(r.subtype).toBe("final");
  });

  test("14. 'Tentative Answer Keys' → ANSWER_KEY", () => {
    expect(cls("STAFF SELECTION COMMISSION\nUploading of Tentative Answer Keys of Combined Graduate Level Examination, 2026").documentType).toBe("ANSWER_KEY");
  });

  test("14b. a procedural mention of answer keys in a syllabus does not make it an answer key", () => {
    const r = cls([
      "13. Scheme of the Examination:\n13.1 The Computer Based Examination will be conducted in two tiers.\n13.3 Tentative Answer Keys of the Computer Based Examinations will be\nplaced on the website of the Commission after the examination.",
      "Syllabus for Tier-I: General Intelligence and Reasoning, General Awareness, Quantitative Aptitude, English Comprehension."
    ], { title: "SSC CGL Syllabus Exam Pattern 2026" });
    expect(r.documentType).not.toBe("ANSWER_KEY");
  });

  test("15. Result", () => {
    expect(cls("UNION PUBLIC SERVICE COMMISSION\nResult of Civil Services (Preliminary) Examination, 2026").documentType).toBe("RESULT");
  });

  test("16. Final result", () => {
    expect(cls("BIHAR PUBLIC SERVICE COMMISSION\nFinal Result of 70th Combined Competitive Examination").documentType).toBe("FINAL_RESULT");
  });

  test("17. 'Download Admit Card' → ADMIT_CARD", () => {
    expect(cls("STAFF SELECTION COMMISSION\nDownload Admit Card for Selection Post Phase-XIII Examination, 2025").documentType).toBe("ADMIT_CARD");
  });

  test("18. Corrigendum", () => {
    expect(cls("STAFF SELECTION COMMISSION\nCORRIGENDUM\nIn partial modification of the notice dated 01.12.2025 the age limit is revised.").documentType).toBe("CORRIGENDUM");
  });

  test("19. 'Last Date Extended' → APPLICATION_UPDATE", () => {
    expect(cls("STAFF SELECTION COMMISSION\nLast Date Extended for Online Application of Combined Graduate Level Examination, 2026").documentType).toBe("APPLICATION_UPDATE");
  });

  test("19b. a rescheduled application-correction window spread over lines → APPLICATION_UPDATE", () => {
    const r = cls(
      "Constable (GD) in CAPFs Examination, 2026\nCandidates are hereby informed that 'Window for Online Application\nForm Correction' has been rescheduled and the same will now be made live from 13.01.2026."
    );
    expect(r.documentType).toBe("APPLICATION_UPDATE");
  });

  test("20. Irrelevant notice (tender) → IRRELEVANT, even under a generic 'Important Notice' title", () => {
    const r = cls("STAFF SELECTION COMMISSION\nTender Notice\nSealed bids are invited for the supply of office furniture.", { title: "Important Notice" });
    expect(r.documentType).toBe("IRRELEVANT");
    expect(r.isRecruitmentRelated).toBe(false);
  });

  test("tentative vacancies → VACANCY_UPDATE (not NEW_RECRUITMENT / ANSWER_KEY)", () => {
    const r = cls("TENTATIVE VACANCIES FOR COMBINED HINDI TRANSLATORS EXAMINATION, 2026 (as on 09.07.2026)\nMinistry | UR | SC | ST | OBC | EWS | Total\nTOTAL | 156 37 15 75 20 303");
    expect(r.documentType).toBe("VACANCY_UPDATE");
  });

  test("a long full notification whose head lists the schedule stays NEW_RECRUITMENT", () => {
    const head =
      "STAFF SELECTION COMMISSION\nNOTICE\nConstable (GD) in CAPFs Examination, 2026\nDates for submission of Online Application Form 01.12.2025 to 31.12.2025\nTentative Schedule of Computer Based Examination Feb- April, 2026\nFinal answer keys will be uploaded after the declaration of final result.";
    const body = [
      "Application Fee: ₹100/-. Women candidates are exempted.",
      "Age Limit: 18-23 years as on 01-01-2026.",
      "Educational Qualification: Matriculation or 10th Class pass from a recognized Board.",
      "Vacancies: Total 25487 posts.",
      "Selection Process: Computer Based Examination, PET/PST, Medical Examination.",
      "How to apply: Applications must be submitted online on the official website.",
      "Pay Scale: Pay Level-3 (₹21,700 to ₹69,100).",
      "General instructions."
    ];
    const r = classifyDocument({ pages: pages(head, ...body) });
    expect(r.documentType).toBe("NEW_RECRUITMENT");
  });

  test("a generated template print (non-official) → UNKNOWN with warning", () => {
    const r = cls("Advertisement no: advr 234/233 [Section: ShortInfo] Police Constable\n[Section: ImportantDates] Apply 01.01.2026\n[Section: ImportantLinks] Apply Online");
    expect(r.documentType).toBe("UNKNOWN");
    expect(r.warnings).toContain("generated_template_document_not_official_source");
  });

  test("21. a disclaimer can never become the title", () => {
    const text =
      "Disclaimer: The information in this notice is for reference only; the Commission is not responsible for any error.\nSTAFF SELECTION COMMISSION\nCombined Graduate Level Examination, 2026 - Admit Card";
    const { identity } = extractIdentity({ pages: pages(text) });
    expect(String((identity.recruitment_title || {}).value || "")).not.toMatch(/disclaimer/i);
    expect(cls(text).documentType).toBe("ADMIT_CARD");
  });

  test("22. a footer / repeated line cannot become identity", () => {
    const footer = "Website designed and developed by National Informatics Centre — Union Public Service Commission";
    const ps = pages(
      `STAFF SELECTION COMMISSION\nCombined Graduate Level Examination, 2026\nAdmit Card\n${footer}`,
      `Instructions to candidates.\n${footer}`,
      `More instructions.\n${footer}`
    );
    const { identity } = extractIdentity({ pages: ps });
    expect(identity.organization.value).toBe("ssc");
    const r = classifyDocument({ pages: ps });
    expect(r.documentType).toBe("ADMIT_CARD");
  });
});

/* ------------------------------------------------------------------ */
/* 23–26 identity number guards                                        */
/* ------------------------------------------------------------------ */

describe("advertisement-number guards", () => {
  test("23. a date can never become the advertisement number", () => {
    const nums = extractLabelledNumbers("Notice No. dated 15/01/2026 regarding the examination");
    expect(nums.find((n) => n.kind === "notification" && /15\/01\/2026/.test(n.value))).toBeUndefined();
    const { identity } = extractIdentity({ pages: pages("STAFF SELECTION COMMISSION\nAdvertisement No. 15/01/2026\nAdmit Card") });
    expect(identity.advertisement_no == null || identity.advertisement_no.value !== "15/01/2026").toBe(true);
  });

  test("24. a Tier number can never become the advertisement number", () => {
    const { identity } = extractIdentity({ pages: pages("STAFF SELECTION COMMISSION\nNotice No. Tier 2\nCombined Graduate Level Examination, 2026") });
    expect(identity.notification_no == null || !/tier/i.test(identity.notification_no.value)).toBe(true);
  });

  test("25. a page number can never become the advertisement number", () => {
    const { identity } = extractIdentity({ pages: pages("STAFF SELECTION COMMISSION\nAdvt. No. Page 2\nCombined Graduate Level Examination, 2026") });
    expect(identity.advertisement_no == null || !/page/i.test(identity.advertisement_no.value)).toBe(true);
  });

  test("25b. a real slash-number survives (CEN No.02/2026, Phase-XIII/2025/Selection Posts)", () => {
    expect(extractIdentity({ pages: pages("RAILWAY RECRUITMENT BOARDS\nCENTRALISED EMPLOYMENT NOTIFICATION (CEN) No.02/2026") }).identity.advertisement_no.value).toBe("02/2026");
  });

  test("25c. a referenced old notification number is not this recruitment's number", () => {
    const { identity } = extractIdentity({
      pages: pages("उत्तर प्रदेश पुलिस भर्ती एवं प्रोन्नति बोर्ड\nआरक्षी नागरिक पुलिस सीधी भर्ती-2025 शुद्धि पत्र\nकार्मिक विभाग की अधिसूचना संख्या 11/1991 दिनांक 23.07.1992 के अनुसार आयु सीमा में छूट")
    });
    expect(identity.notification_no == null || identity.notification_no.value !== "11/1991").toBe(true);
  });

  test("26. missing values remain null", () => {
    const { identity } = extractIdentity({ pages: pages("STAFF SELECTION COMMISSION\nAdmit Card for the examination") });
    expect(identity.advertisement_no).toBeNull();
    expect(identity.vacancy_count).toBeNull();
    expect(identity.apply_url).toBeNull();
    const signals = extractLabelledSignals({ pages: pages("STAFF SELECTION COMMISSION\nAdmit Card") });
    expect(signals.application_fee).toBeUndefined();
    expect(signals.vacancy_total).toBeUndefined();
  });

  test("zero-padded / serial numbers are not vacancy counts", () => {
    const { identity } = extractIdentity({ pages: pages("RAILWAY RECRUITMENT BOARDS\ncommon ONLINE application for any of the 00080 posts\n3 Vacancies : The details of vacancies are as follows:") });
    expect(identity.vacancy_count).toBeNull();
  });

  test("a notice covering two exams flags multiple exams and lowers exam confidence", () => {
    const { identity } = extractIdentity({
      pages: pages("STAFF SELECTION COMMISSION\nAdmission Certificate for Combined Hindi Translators Examination, 2026 and Stenographer Grade 'C' and 'D' Examination, 2026")
    });
    expect(identity.exam_name.confidence).toBe("medium");
    expect(identity.exam_name.otherExams.length).toBeGreaterThan(0);
  });
});

/* ------------------------------------------------------------------ */
/* Labelled-signal pre-pass                                            */
/* ------------------------------------------------------------------ */

describe("deterministic labelled signals", () => {
  test("date range, fee, age, salary and total row are extracted with page + evidence", () => {
    const s = extractLabelledSignals({
      pages: pages(
        "Dates for submission of Online Application Form 01.12.2025 to 31.12.2025\nLast date and time for making Online Fee Payment 01.01.2026",
        "Pay Scale : Pay Level – 3 ( ₹ 21,700 / - to ₹ 69,100 / -)\nAge Limit: the age of the candidate must be 18-23 years as on 01-01-2026",
        "Vacancies\nTotal 3433 2091 5329 2416 10198 23467 2020 25487",
        "9.1 Fee payable: ₹100/- (Rupees One Hundred Only)."
      )
    });
    expect(s.application_start_date).toMatchObject({ value: "01.12.2025", page: 1, source: "deterministic", confidence: "high" });
    expect(s.application_last_date).toMatchObject({ value: "31.12.2025", page: 1 });
    expect(s.age_minimum.value).toBe("18");
    expect(s.age_maximum.value).toBe("23");
    expect(s.salary.page).toBe(2);
    expect(s.vacancy_total).toMatchObject({ value: "25487", confidence: "high", consistency: "category_sum_matches" });
    expect(s.application_fee).toMatchObject({ value: "₹100/-", page: 4 });
  });

  test("fee-payment closing date is not the application last date", () => {
    const s = extractLabelledSignals({ pages: pages("Last date for making online fee payment: 05.01.2026") });
    expect(s.application_last_date).toBeUndefined();
  });

  test("total column followed by breakdown columns is found by category sum", () => {
    const s = extractLabelledSignals({ pages: pages("Vacancies\nTOTAL | 156 37 15 75 20 303 6 5 3 1") });
    expect(s.vacancy_total).toMatchObject({ value: "303", confidence: "high" });
  });

  test("a rescheduled window 'from A to B' is a new range, not an old → new change", () => {
    const s = extractLabelledSignals({
      pages: pages("candidates are hereby informed that ‘Window for Online Application\nForm Correction’ has been\nrescheduled and the same will now be made live from 10.01.2026 to 13.01.2026")
    });
    expect(s.changes[0]).toMatchObject({ label: "Window for Online Application Form Correction", old_value: null, new_value: "10.01.2026 to 13.01.2026" });
    const ext = extractLabelledSignals({ pages: pages("The last date has been extended from 31.12.2025 to 07.01.2026") });
    expect(ext.changes[0]).toMatchObject({ old_value: "31.12.2025", new_value: "07.01.2026" });
  });

  test("a date after 'dated / दिनांकित' is a reference, never the changed value", () => {
    const s = extractLabelledSignals({ pages: pages("बोर्ड की विज्ञप्ति दिनांकित 31.12.2025 में संशोधित आयु सीमा") });
    expect((s.changes || []).filter((c) => c.new_value === "31.12.2025")).toEqual([]);
  });

  test("reference dates, footer dates and wrapped/broken links stay out of the deterministic draft", async () => {
    const text = [
      "STAFF SELECTION COMMISSION",
      "Admit Card for Combined Graduate Level Examination, 2026",
      "Date of Examination: 12.09.2026",
      "as mentioned in the DoP&T OM No. 36034/1/2014-Estt (Res) dated 14.08.2026",
      "All Rights Reserved Last updated on 28.11.2026",
      "Correction window 08.01.2026 to 10.01.2026",
      "Visit ( http://www.ssc - for details and https://ssc.gov.in"
    ].join("\n");
    const a = await analyze(text);
    expect(a.draft.text).toMatch(/08\.01\.2026 to 10\.01\.2026/);
    expect(a.draft.text).not.toMatch(/14\.08\.2026|28\.11\.2026/);
    expect(a.draft.text).not.toMatch(/=http:\/\/www\.ssc\s*$/m);
  });

  test("an 'examination dated …' reference is not an exam date", () => {
    const s = extractLabelledSignals({ pages: pages("Candidates are advised to refer to the notice of examination dated 02.06.2025.") });
    expect(s.exam_date).toBeUndefined();
  });
});

/* ------------------------------------------------------------------ */
/* 27–29 grounding                                                     */
/* ------------------------------------------------------------------ */

describe("grounding of AI values", () => {
  const ctx = { pages: pages("STAFF SELECTION COMMISSION\nTotal Posts: 500\nLast Date: 31.12.2025", "Apply at https://ssc.gov.in"), links: [{ url: "https://ssc.gov.in", page_number: 2 }], referenceYear: 2026 };

  test("27. unsupported AI values are rejected; the labelled source value is used", () => {
    const ai = groundFacts({ vacancy_count: { value: "550", page: 1, evidence: "Total Posts: 500", confidence: "high" } }, ctx);
    const det = groundFacts({ vacancy_count: { value: "500", page: 1, evidence: "Total Posts: 500", confidence: "medium" } }, ctx);
    const merged = mergeGroundedFacts(ai, det);
    expect(merged.verified.vacancy_count).toMatchObject({ value: "500", source: "deterministic" });
    expect(merged.unverified).toEqual(expect.arrayContaining([expect.objectContaining({ field: "vacancy_count", value: "550", source: "ai" })]));
  });

  test("27b. AI and deterministic agree → merged; both verified but different → CONFLICT", () => {
    const agree = mergeGroundedFacts(
      groundFacts({ application_last_date: { value: "31.12.2025", page: 1, evidence: "Last Date: 31.12.2025" } }, ctx),
      groundFacts({ application_last_date: { value: "31/12/2025", page: 1, evidence: "Last Date: 31.12.2025" } }, ctx)
    );
    expect(agree.verified.application_last_date.source).toBe("ai+deterministic");
    const twoPages = { ...ctx, pages: pages("Total Posts: 500", "Total Posts: 450") };
    const clash = mergeGroundedFacts(
      groundFacts({ vacancy_count: { value: "450", page: 2, evidence: "Total Posts: 450" } }, twoPages),
      groundFacts({ vacancy_count: { value: "500", page: 1, evidence: "Total Posts: 500" } }, twoPages)
    );
    expect(clash.verified.vacancy_count).toMatchObject({ value: "500", conflict: true, aiValue: "450" });
    expect(clash.conflicts[0].type).toBe("ai_deterministic_mismatch");
  });

  test("28. invented URLs are rejected", () => {
    const g = groundFacts({ apply_online_url: { value: "https://ssc-apply-now.example.com", page: 2, evidence: "Apply at", confidence: "high" } }, ctx);
    expect(g.verified.apply_online_url).toBeNull();
    expect(g.unverified[0].reason).toBe("url_not_in_allowed_sources");
  });

  test("29. a wrong evidence page is rejected", () => {
    const g = groundFacts({ vacancy_count: { value: "500", page: 2, evidence: "Total Posts: 500" } }, ctx);
    expect(g.verified.vacancy_count).toBeNull();
    expect(g.unverified[0].reason).toBe("evidence_not_on_stated_page");
  });
});

/* ------------------------------------------------------------------ */
/* Summary guard (AI may only restate verified facts)                  */
/* ------------------------------------------------------------------ */

describe("summary call guard", () => {
  test("a summary introducing a new number or URL is rejected", () => {
    const allowed = "vacancy_count: 500\napplication_last_date: 31.12.2025\napply_online_url: https://ssc.gov.in";
    expect(structuredAi.summaryViolations("SSC has announced 500 posts; apply by 31.12.2025 at https://ssc.gov.in.", allowed)).toEqual([]);
    expect(structuredAi.summaryViolations("SSC has announced 550 posts.", allowed)).toEqual([{ kind: "number", value: "550" }]);
    expect(structuredAi.summaryViolations("Apply at https://ssc-jobs.example.com", allowed)[0].kind).toBe("url");
  });

  test("pipeline drops an unsafe AI summary and keeps the deterministic draft", async () => {
    const chat = jest.fn(async ({ name }) => {
      if (name === "verified_summary") return { ok: true, data: { summary: "Fee is ₹999 and there are 9999 posts." } };
      return { ok: false, error: "not_needed" };
    });
    const a = await analyze("STAFF SELECTION COMMISSION\nCombined Graduate Level Examination, 2026\nDownload Admit Card\nDate of Examination: 12/09/2026", { chat, generateSummary: true });
    expect(a.ai.call3.error).toBe("summary_introduced_unverified_values");
    expect(a.draft.text).not.toMatch(/9999|999/);
  });

  test("a safe summary becomes the Introduction section", async () => {
    const chat = jest.fn(async ({ name }) => {
      if (name === "verified_summary") return { ok: true, data: { summary: "The Staff Selection Commission has released the admit card notice." } };
      return { ok: false, error: "not_needed" };
    });
    // The source states the release; an unsupported release claim is dropped (draftWording.noticeStatus.test.js).
    const a = await analyze(
      "STAFF SELECTION COMMISSION\nCombined Graduate Level Examination, 2026\nThe Admit Cards have been released on the website of the Commission.\nDownload Admit Card\nDate of Examination: 12/09/2026",
      { chat, generateSummary: true }
    );
    expect(a.draft.text).toMatch(/\[Section: Introduction\]\nThe Staff Selection Commission has released/);
  });
});

/* ------------------------------------------------------------------ */
/* 30 canonical verifiedFacts                                           */
/* ------------------------------------------------------------------ */

describe("30. human edits become canonical verifiedFacts", () => {
  test("human-edited value wins over the AI/source value and gets no fake evidence", () => {
    const groundedFacts = { vacancy_count: { value: "500", page: 1, evidence: "Total Posts: 500", confidence: "high", verified: true, kind: "number" } };
    const draftText = renderVerifiedDraft({ documentType: "NEW_RECRUITMENT", identity: {}, verifiedFacts: groundedFacts }).text;
    const publishedText = draftText.replace(/Total Posts : 500/g, "Total Posts : 550");
    const { facts } = buildCanonicalVerifiedFacts({ groundedFacts, publishedText, draftText });
    expect(facts.vacancy_count).toMatchObject({ value: "550", humanEdited: true });
    expect(facts.vacancy_count.evidence == null).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* 31 cache                                                            */
/* ------------------------------------------------------------------ */

describe("31. cache hit avoids repeated AI processing", () => {
  let dir;
  beforeEach(() => {
    jest.resetModules();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ssi-freeai-cache-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test("same document hash → second analysis makes no local-AI call", async () => {
    const { createDocumentAnalysisStore } = require("../server/repositories/documentAnalysisCache.repository");
    const { createAnalysisCache } = require("../server/lib/recruitment/documentIntelligence/durableAnalysisCache");
    const { analyzeOfficialDocument } = require("../server/lib/recruitment/documentIntelligence/documentPipeline");
    const cache = () => createAnalysisCache({ store: createDocumentAnalysisStore({ dir, useDb: false }) });
    const text = "STAFF SELECTION COMMISSION\nCombined Graduate Level Examination, 2026\nDownload Admit Card\nDate of Examination: 12/09/2026";
    const chat = jest.fn(async ({ name }) =>
      name === "document_classification_identity"
        ? { ok: true, data: { document_type: "ADMIT_CARD", document_subtype: null, is_recruitment_related: true, identity: {}, classification_confidence: "high", classification_evidence: null, warnings: [] }, model: "local:test" }
        : { ok: true, data: { exam_date: { value: "12/09/2026", page: 1, evidence: "Date of Examination: 12/09/2026", confidence: "high" } }, model: "local:test" }
    );
    const run = () =>
      analyzeOfficialDocument({
        notice: { title: "Admit Card", url: PDF_URL },
        extraction: { text, pages: pages(text), links: [], documentKind: "text" },
        sourcePdfUrl: PDF_URL,
        documentHash: "f".repeat(64),
        chat,
        model: "local:test",
        analysisCache: cache(),
        referenceYear: 2026
      });
    await run();
    const calls = chat.mock.calls.length;
    expect(calls).toBe(2);
    const second = await run();
    expect(chat.mock.calls.length).toBe(calls);
    expect(second.ai.call1.cached).toBe(true);
    expect(second.facts.verified.exam_date.value).toBe("12/09/2026");
  });
});

/* ------------------------------------------------------------------ */
/* 32 + static guard: automation never uses a paid provider             */
/* ------------------------------------------------------------------ */

describe("32. automation never uses a paid provider", () => {
  test("without a local provider the pipeline skips AI as 'local_ai_unavailable' and never fetches", async () => {
    const realFetch = global.fetch;
    global.fetch = jest.fn(async () => {
      throw new Error("network must not be used");
    });
    const prevKey = process.env.OPENAI_API_KEY;
    const prevProvider = process.env.LOCAL_AI_PROVIDER;
    process.env.OPENAI_API_KEY = "sk-test-should-never-be-used";
    delete process.env.LOCAL_AI_PROVIDER;
    try {
      const a = await analyze("STAFF SELECTION COMMISSION\nCombined Graduate Level Examination, 2026\nDownload Admit Card\nDate of Examination: 12/09/2026");
      expect(a.ai.call1.skipped).toBe("local_ai_unavailable");
      expect(a.ai.call2.skipped).toBe("local_ai_unavailable");
      expect(a.ai.provider).toMatchObject({ available: false, paid: false });
      expect(a.validation.humanReviewRequired).toBe(true);
      expect(a.validation.autoPublishAllowed).toBe(false);
      expect(global.fetch).not.toHaveBeenCalled();
      const decision = decideAutomationDraft(a);
      expect(decision.humanReviewRequired).toBe(true);
      expect(decision.autoPublishAllowed).toBe(false);
      expect(decision.reasons).toContain("structured_ai_unavailable");
    } finally {
      global.fetch = realFetch;
      if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevKey;
      if (prevProvider !== undefined) process.env.LOCAL_AI_PROVIDER = prevProvider;
    }
  });

  test("the dormant OpenAI service never sends a request, even with a key set", async () => {
    const realFetch = global.fetch;
    global.fetch = jest.fn();
    const prevKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "sk-test-should-never-be-used";
    try {
      const openAi = require("../server/services/openAiChat.service");
      expect(openAi.isOpenAiConfigured()).toBe(false);
      const out = await openAi.createChatCompletion({ messages: [{ role: "user", content: "x" }] });
      expect(out.ok).toBe(false);
      expect(out.error).toBe("paid_ai_locked");
      const out2 = await openAi.requestStructuredJson({ name: "x", schema: {}, system: "", user: "" });
      expect(out2.ok).toBe(false);
      expect(global.fetch).not.toHaveBeenCalled();
    } finally {
      global.fetch = realFetch;
      if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevKey;
    }
  });

  test("static guard: automation / document-intelligence code never references a paid AI client", () => {
    const roots = [
      path.join(__dirname, "../server/lib/recruitment"),
      path.join(__dirname, "../server/workers"),
      path.join(__dirname, "../server/jobs")
    ].filter((p) => fs.existsSync(p));
    const offenders = [];
    const FORBIDDEN = [
      /openAiChat\.service/,
      /api\.openai\.com/,
      /api\.anthropic\.com/,
      /generativelanguage\.googleapis\.com/,
      /require\(["'](?:openai|@anthropic-ai\/sdk|@google\/generative-ai)["']\)/,
      /process\.env\.OPENAI_API_KEY/
    ];
    const allow = new Set([path.normalize(path.join(__dirname, "../server/lib/recruitment/documentIntelligence/aiProvider.js"))]);
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".js") && !allow.has(path.normalize(full))) {
          const src = fs.readFileSync(full, "utf8");
          for (const re of FORBIDDEN) if (re.test(src)) offenders.push(`${path.relative(path.join(__dirname, ".."), full)} :: ${re}`);
        }
      }
    };
    roots.forEach(walk);
    expect(offenders).toEqual([]);
  });

  test("static guard: the paid-AI lock constant is true and the provider never reports paid", () => {
    expect(aiProvider.PAID_AI_HARD_LOCKED).toBe(true);
    const src = fs.readFileSync(path.join(__dirname, "../server/lib/recruitment/documentIntelligence/aiProvider.js"), "utf8");
    expect(src).toMatch(/PAID_AI_HARD_LOCKED\s*=\s*true/);
    expect(src).not.toMatch(/paid:\s*true/);
  });
});
