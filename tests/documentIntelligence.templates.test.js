"use strict";

/**
 * Public templates + lifecycle schemas + SSC CHSL reference layout + local-AI grounding.
 * AI is always a scripted in-process mock (or an unreachable loopback provider); no network,
 * no database, no paid provider. Real-PDF extraction runs in a child Node process.
 */

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const di = require("../server/lib/recruitment/documentIntelligence");
const templates = require("../server/lib/recruitment/documentIntelligence/publicTemplates");
const { STAGE_SCHEMA_FIELDS, STAGE_SCHEMA_BY_TYPE, filterToStageSchema } = require("../server/lib/recruitment/documentIntelligence/aiSchemas");
const { classifyDocument } = require("../server/lib/recruitment/documentIntelligence/documentClassifier");
const { groundFacts, REASONS, VALIDATION_STATUS } = require("../server/lib/recruitment/documentIntelligence/grounding");
const { renderVerifiedDraft, draftSectionTitles, NOT_MENTIONED } = require("../server/lib/recruitment/documentIntelligence/draftRenderer");
const { diffVerifiedFacts, DIFF_ACTIONS } = require("../server/lib/recruitment/documentIntelligence/factDiff");
const { runDeterministicPrepass } = require("../server/lib/recruitment/documentIntelligence/prepass");
const { decideAutomationDraft } = require("../server/lib/recruitment/documentIntelligence/automationDraftDecision");
const aiProvider = require("../server/lib/recruitment/documentIntelligence/aiProvider");
const structuredAi = require("../server/lib/recruitment/documentIntelligence/structuredAi");
const { MATCH_LEVELS, PERSISTENCE_DECISIONS } = require("../server/lib/recruitment/lifecycleSafety");
const { normalizePublisherDocument } = require("../server/lib/recruitment/preparationPipeline/structuredNormalizeMerge");
const fx = require("./fixtures/templates/sscChslSyntheticNotification");
const layout = require("./fixtures/templates/ssc-chsl-reference-layout.json");

const ROOT = path.join(__dirname, "..");
const DI_DIR = path.join(ROOT, "server", "lib", "recruitment", "documentIntelligence");
const SYNTH_PDF_URL = fx.NOTIFICATION_PDF_URL;

const CGL = { id: 7, title: "SSC Combined Graduate Level Examination 2026", department: "Staff Selection Commission", status: "active" };
const CGL_HEAD = "STAFF SELECTION COMMISSION\nCombined Graduate Level Examination, 2026";

const env = (value, page, evidence, confidence = "high") => ({ value, page, evidence, confidence });
const row = (label, value, page, evidence, confidence = "high") => ({ label, value, page, evidence, confidence });

/** Scripted local-AI stand-in: answers by structured-call name, records every request. */
function scriptedChat(byName) {
  const calls = [];
  const chat = async (req) => {
    calls.push(req);
    const entry = byName[req.name];
    const data = typeof entry === "function" ? entry(req) : entry;
    return data ? { ok: true, data, model: "mock-local" } : { ok: false, error: "not_scripted" };
  };
  chat.calls = calls;
  return chat;
}

const noAi = async () => ({ ok: false, error: "ai_disabled_in_test" });

function call1(documentType, extra = {}) {
  return {
    document_type: documentType,
    document_subtype: extra.subtype || null,
    is_recruitment_related: documentType !== "IRRELEVANT",
    identity: extra.identity || {},
    classification_confidence: extra.confidence || "high",
    classification_evidence: extra.evidence || env(null, null, null, "low"),
    warnings: []
  };
}

/** Grounded facts an honest local model could return for the synthetic notification. */
function goodNewRecruitmentFacts() {
  return {
    recruitment_title: env("Combined Higher Secondary (10+2) Level Examination, 2026", 1, "Combined Higher Secondary (10+2) Level Examination, 2026"),
    advertisement_no: env("SYN-CHSL-01/2026", 1, "Advertisement No. SYN-CHSL-01/2026"),
    vacancy_count: env("1234", 2, "Total vacancies : 1234"),
    notification_date: env("01.11.2026", 1, "Date of publication of notification : 01.11.2026"),
    application_start_date: env("01.11.2026", 1, "Online application start date : 01.11.2026"),
    application_last_date: env("30.11.2026", 1, "Last date for receipt of online applications : 30.11.2026"),
    fee_payment_last_date: env("01.12.2026", 1, "Last date for making online fee payment : 01.12.2026"),
    correction_window: env("05.12.2026 to 06.12.2026", 1, "Window for Application Form Correction : 05.12.2026 to 06.12.2026"),
    exam_date: env("15.01.2027", 1, "Date of Computer Based Examination (Tier-I) : 15.01.2027"),
    application_fee: env("Rs. 100/-", 2, "Fee payable : Rs. 100/- (Rupees One Hundred only)"),
    category_fee: [
      row("Women, SC, ST, PwBD, ESM", "Exempted", 2, "Women candidates and candidates belonging to SC, ST, PwBD and ESM are exempted from payment of fee.")
    ],
    age_minimum: env("18", 2, "Age Limit : 18-27 years as on 01.01.2027"),
    age_maximum: env("27", 2, "Age Limit : 18-27 years as on 01.01.2027"),
    age_as_on_date: env("01.01.2027", 2, "Age Limit : 18-27 years as on 01.01.2027"),
    posts: [
      row("Lower Divisional Clerk / Junior Secretariat Assistant", "1000", 2, "Lower Divisional Clerk / Junior Secretariat Assistant : 1000"),
      row("Data Entry Operator", "234", 2, "Data Entry Operator : 234")
    ],
    category_vacancy: [
      row("UR", "500", 2, "UR 500"),
      row("OBC", "334", 2, "OBC 334"),
      row("SC", "200", 2, "SC 200"),
      row("ST", "100", 2, "ST 100"),
      row("EWS", "100", 2, "EWS 100")
    ],
    educational_qualification: env(
      "Candidates must have passed 12th Standard or equivalent examination from a recognized Board or University.",
      3,
      "4. Educational Qualification : Candidates must have passed 12th Standard or equivalent examination from a recognized Board or University."
    ),
    selection_process: env(
      "The examination will be conducted in two tiers, Tier-I Computer Based Examination and Tier-II Computer Based Examination with Skill Test.",
      3,
      "5. Selection Process : The examination will be conducted in two tiers, Tier-I Computer Based Examination and Tier-II Computer Based Examination with Skill Test."
    ),
    salary: env(
      "Pay Level-2 (Rs. 19,900-63,200) for LDC/JSA and Pay Level-4 (Rs. 25,500-81,100) for DEO.",
      3,
      "6. Pay Scale : Pay Level-2 (Rs. 19,900-63,200) for LDC/JSA and Pay Level-4 (Rs. 25,500-81,100) for DEO."
    ),
    how_to_apply: env(
      "Applications must be submitted only in online mode on the official website of the Commission after completing One-Time Registration.",
      4,
      "7. How to Apply : Applications must be submitted only in online mode on the official website of the Commission after completing One-Time Registration."
    ),
    documents_required: [
      row(null, "recent photograph", 4, "8. Documents to be uploaded : recent photograph, scanned signature and caste certificate where applicable."),
      row(null, "scanned signature", 4, "8. Documents to be uploaded : recent photograph, scanned signature and caste certificate where applicable.")
    ],
    apply_online_url: env(fx.APPLY_URL, 4, "Apply Online"),
    notification_url: env(fx.NOTIFICATION_PDF_URL, 4, "Detailed Notification"),
    official_website_url: env("https://ssc.gov.in", 6, "For details visit the official website https://ssc.gov.in"),
    important_dates: [],
    other_links: [],
    warnings: []
  };
}

function analyzeSynthetic(options = {}) {
  return di.analyzeOfficialDocument({
    notice: { title: "Combined Higher Secondary (10+2) Level Examination, 2026", url: SYNTH_PDF_URL },
    extraction: fx.syntheticExtraction(),
    sourcePdfUrl: SYNTH_PDF_URL,
    candidateRecruitments: options.candidates || [],
    chat: options.chat || noAi,
    aiProvider: options.aiProvider,
    useCache: false,
    referenceYear: 2026
  });
}

function analyzeText(text, options = {}) {
  const pages = [{ page_number: 1, text, links: options.links || [] }];
  return di.analyzeOfficialDocument({
    notice: options.notice || { title: "Important Notice", url: "https://ssc.gov.in/notices" },
    extraction: { text, pages, links: options.links || [], documentKind: "text" },
    sourcePdfUrl: "https://ssc.gov.in/notice.pdf",
    candidateRecruitments: options.candidates || [CGL],
    lookupCandidates: async () => [],
    loadExistingFacts: options.loadExistingFacts,
    chat: options.chat || noAi,
    useCache: false,
    referenceYear: 2026
  });
}

function syntheticGroundCtx() {
  const pages = fx.syntheticPages();
  return {
    pages,
    links: pages.flatMap((p) => p.links).concat([{ url: "https://ssc.gov.in", anchor: "", context: "For details visit the official website https://ssc.gov.in" }]),
    officialUrls: [SYNTH_PDF_URL],
    sourceUrl: SYNTH_PDF_URL,
    referenceYear: 2026
  };
}

function rejectedReason(grounding, field) {
  const hit = grounding.unverified.find((u) => u.field === field || u.field.startsWith(`${field}[`));
  return hit ? hit.reason : null;
}

/* ------------------------------------------------------------------ */
/* 1. New-recruitment template ordering and optional sections          */
/* ------------------------------------------------------------------ */

describe("1. New Recruitment template: ordering and optional sections", () => {
  const T = templates.NEW_RECRUITMENT_TEMPLATE;

  test("template is versioned and has the 13 sections in the approved order", () => {
    expect(T.version).toBe(templates.TEMPLATE_VERSION);
    expect(T.sections.map((s) => s.key)).toEqual([
      "recruitment_title",
      "short_information",
      "important_dates",
      "application_fee",
      "age_limit",
      "vacancy_details",
      "eligibility",
      "selection_process",
      "salary",
      "how_to_apply",
      "documents_required",
      "important_links",
      "faq"
    ]);
    expect(T.createsRecruitment).toBe(true);
  });

  test("every field declares label, type, requirement, evidence rule, validation, hide-when-missing and human-edit policy", () => {
    for (const section of T.sections) {
      expect(Object.values(templates.WHEN_MISSING)).toContain(section.whenMissing);
      for (const field of section.fields) {
        expect(field.key).toMatch(/^[a-z_]+$/);
        expect(typeof field.label).toBe("string");
        expect(typeof field.type).toBe("string");
        expect(Object.values(templates.REQUIREMENT)).toContain(field.requirement);
        expect(field.evidence).toBeTruthy();
        expect(field.validation).toBeTruthy();
        expect(field.humanEditable).toBe(true);
      }
    }
    expect(T.humanEditPolicy).toBe(templates.HUMAN_EDIT_POLICY);
    expect(Object.keys(templates.HUMAN_EDIT_POLICY).length).toBeGreaterThan(0);
  });

  test("optional sections (Salary, How To Apply, Documents Required, Important Links, FAQ) are hidden when empty", () => {
    const byKey = Object.fromEntries(T.sections.map((s) => [s.key, s]));
    for (const key of ["salary", "how_to_apply", "documents_required", "important_links", "faq"]) {
      expect(byKey[key].whenMissing).toBe(templates.WHEN_MISSING.HIDE);
    }
    const sparse = renderVerifiedDraft({
      documentType: "NEW_RECRUITMENT",
      identity: { organization: { value: "Staff Selection Commission" } },
      verifiedFacts: { application_last_date: { value: "30.11.2026", verified: true } },
      title: "Combined Higher Secondary (10+2) Level Examination, 2026",
      sourcePdfUrl: null
    });
    const titles = draftSectionTitles(sparse.text);
    for (const hidden of ["Salary", "How To Apply", "Documents Required", "Important Links", "Important Questions"]) {
      expect(titles).not.toContain(hidden);
    }
    expect(titles).toContain("Important Dates");
  });

  test("rendered draft sections follow template order and stay inside the template", async () => {
    const chat = scriptedChat({
      document_classification_identity: call1("NEW_RECRUITMENT"),
      stage_facts_new_recruitment: goodNewRecruitmentFacts()
    });
    const a = await analyzeSynthetic({ chat });
    const titles = draftSectionTitles(a.draft.text);
    const order = T.sections.map((s) => s.sectionTitle).filter(Boolean);
    const positions = titles.map((t) => order.indexOf(t));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect([...positions].sort((x, y) => x - y)).toEqual(positions);
    expect(titles).toEqual(
      expect.arrayContaining(["Important Dates", "Application Fee", "Age Limit", "Vacancy Details", "Eligibility", "Selection Process", "Salary", "How To Apply", "Documents Required", "Important Links", "Important Questions"])
    );
    expect(a.draft.templateKey).toBe("NEW_RECRUITMENT");
    expect(a.draft.templateVersion).toBe(templates.TEMPLATE_VERSION);
    expect(a.template).toMatchObject({ key: "NEW_RECRUITMENT", createsRecruitment: true });
  });

  test("template section titles survive the publisher normalizer used for drafts", async () => {
    const chat = scriptedChat({
      document_classification_identity: call1("NEW_RECRUITMENT"),
      stage_facts_new_recruitment: goodNewRecruitmentFacts()
    });
    const a = await analyzeSynthetic({ chat });
    const normalized = normalizePublisherDocument(a.draft.text);
    const text = typeof normalized === "string" ? normalized : normalized.text || normalized.normalizedText || "";
    for (const title of ["Important Dates", "Application Fee", "Vacancy Details", "Selection Process", "How To Apply", "Important Links"]) {
      expect(text).toContain(`[Section: ${title}]`);
    }
  });
});

/* ------------------------------------------------------------------ */
/* 2. Lifecycle schemas and allowlists                                 */
/* ------------------------------------------------------------------ */

describe("2. Lifecycle templates and stage allowlists", () => {
  test("every lifecycle template is versioned, never creates a recruitment and maps to a stage schema", () => {
    for (const tpl of Object.values(templates.LIFECYCLE_TEMPLATES)) {
      expect(tpl.version).toBe(templates.TEMPLATE_VERSION);
      if (tpl.key !== "NEW_RECRUITMENT") expect(tpl.createsRecruitment).toBe(false);
      expect(STAGE_SCHEMA_FIELDS[tpl.schemaKey]).toBeTruthy();
    }
    for (const type of ["APPLICATION_UPDATE", "CORRIGENDUM", "ADMIT_CARD", "ANSWER_KEY", "RESULT", "FINAL_RESULT", "SYLLABUS", "EXAM_NOTICE", "VACANCY_UPDATE", "IMPORTANT_NOTICE"]) {
      expect(templates.templateForDocumentType(type)).toBeTruthy();
    }
    expect(templates.templateForDocumentType("IRRELEVANT")).toBeNull();
    expect(templates.templateForDocumentType("UNKNOWN")).toBeNull();
  });

  test("application updates have their own schema; answer keys and results stay separate", () => {
    expect(STAGE_SCHEMA_BY_TYPE.APPLICATION_UPDATE).toBe("APPLICATION_UPDATE");
    expect(STAGE_SCHEMA_BY_TYPE.ANSWER_KEY).not.toBe(STAGE_SCHEMA_BY_TYPE.FINAL_RESULT);
    expect(STAGE_SCHEMA_BY_TYPE.RESULT).not.toBe(STAGE_SCHEMA_BY_TYPE.ANSWER_KEY);
  });

  test("fields outside a stage allowlist are dropped before grounding", () => {
    const { facts, dropped } = filterToStageSchema("ADMIT_CARD", {
      exam_date: env("12.09.2026", 1, "Date of Examination: 12.09.2026"),
      application_fee: env("Rs. 100", 1, "Fee Rs. 100"),
      vacancy_count: env("500", 1, "500 posts")
    });
    expect(Object.keys(facts)).toContain("exam_date");
    expect(dropped).toEqual(expect.arrayContaining(["application_fee", "vacancy_count"]));
  });

  test("the pipeline records AI fields outside the template as dropped instead of rendering them", async () => {
    const facts = goodNewRecruitmentFacts();
    facts.admit_card_url = env("https://ssc.gov.in/admit", 4, "Admit card");
    facts.faq = [{ question: "Is this real?", answer: "Yes" }];
    const chat = scriptedChat({ document_classification_identity: call1("NEW_RECRUITMENT"), stage_facts_new_recruitment: facts });
    const a = await analyzeSynthetic({ chat });
    expect(a.facts.droppedFields).toEqual(expect.arrayContaining(["ai:admit_card_url", "ai:faq"]));
    expect(a.draft.text).not.toContain("Is this real?");
    expect(a.draft.text).not.toContain("https://ssc.gov.in/admit");
  });
});

/* ------------------------------------------------------------------ */
/* 3 + 4. Missing values stay null; grounding                           */
/* ------------------------------------------------------------------ */

describe("3. Missing values stay null — no placeholders or filler", () => {
  test("null AI values are never rendered and never invented", async () => {
    const facts = goodNewRecruitmentFacts();
    for (const key of ["salary", "how_to_apply", "selection_process", "category_fee"]) facts[key] = Array.isArray(facts[key]) ? [] : env(null, null, null, "low");
    facts.documents_required = [];
    const chat = scriptedChat({ document_classification_identity: call1("NEW_RECRUITMENT"), stage_facts_new_recruitment: facts });
    const a = await analyzeSynthetic({ chat });
    const text = a.draft.text;
    expect(text).not.toMatch(/Will Be Updated|Coming Soon|Before Exam|Available Soon|Notify Soon/i);
    expect(text).not.toMatch(/\bnull\b|\bundefined\b/);
    // Whatever survives came from grounded deterministic extraction, never from the null AI fields.
    if (a.facts.verified.salary) expect(a.facts.verified.salary.source).toBe("deterministic");
    const { salary, how_to_apply, documents_required, ...rest } = a.facts.verified;
    const rerendered = renderVerifiedDraft({ documentType: "NEW_RECRUITMENT", identity: a.identity, verifiedFacts: rest, title: "CHSL 2026", sourcePdfUrl: SYNTH_PDF_URL });
    for (const hidden of ["Salary", "How To Apply", "Documents Required"]) expect(draftSectionTitles(rerendered.text)).not.toContain(hidden);
  });

  test("an empty table is never emitted for a section without verified rows", () => {
    const out = renderVerifiedDraft({ documentType: "NEW_RECRUITMENT", identity: {}, verifiedFacts: {}, title: "Some Recruitment 2026", sourcePdfUrl: null });
    expect(out.text).not.toMatch(/\[Section: [^\]]+\]\s*(?=\[Section:|$)/);
    expect(out.text).not.toMatch(/Q:\s*\n|A:\s*\n/);
  });
});

describe("4. Grounding of dates, fees, ages, vacancies, identifiers and URLs", () => {
  const ctx = syntheticGroundCtx();

  test("grounded facts carry value, page, evidence, confidence, validationStatus and sourceUrl", () => {
    const g = groundFacts(goodNewRecruitmentFacts(), ctx);
    const v = g.verified.application_last_date;
    expect(v).toMatchObject({ value: "30.11.2026", page: 1, verified: true, validationStatus: VALIDATION_STATUS.VERIFIED, sourceUrl: SYNTH_PDF_URL });
    expect(v.evidence).toContain("30.11.2026");
    expect(v.confidence).toBe("high");
    expect(g.verified.category_fee[0]).toMatchObject({ value: "Exempted", verified: true });
    expect(g.verified.age_maximum.value).toBe("27");
    expect(g.verified.apply_online_url.value).toBe(fx.APPLY_URL);
  });

  test("unsupported values are rejected with a reason (never kept)", () => {
    const g = groundFacts(
      {
        application_last_date: env("31.12.2026", 1, "Last date for receipt of online applications : 30.11.2026"),
        application_fee: env("Rs. 500/-", 2, "Fee payable : Rs. 100/- (Rupees One Hundred only)"),
        age_maximum: env("30", 2, "Age Limit : 18-27 years as on 01.01.2027"),
        salary: env("Rs. 99,999", 3, "6. Pay Scale : Pay Level-2 (Rs. 19,900-63,200) for LDC/JSA and Pay Level-4 (Rs. 25,500-81,100) for DEO."),
        vacancy_count: env("1234", 3, "Total vacancies : 1234")
      },
      ctx
    );
    for (const field of ["application_last_date", "application_fee", "age_maximum", "salary", "vacancy_count"]) {
      expect(g.verified[field] == null || g.verified[field].value == null).toBe(true);
      expect(rejectedReason(g, field)).toBeTruthy();
    }
    expect(g.unverified.every((u) => u.validationStatus === VALIDATION_STATUS.REJECTED)).toBe(true);
  });

  test("a category row is never accepted as the total vacancy count", () => {
    const g = groundFacts({ vacancy_count: env("500", 2, "UR 500") }, ctx);
    expect(g.verified.vacancy_count).toBeFalsy();
    expect(rejectedReason(g, "vacancy_count")).toBe(REASONS.VACANCY_CATEGORY_ROW);
  });

  test("an advertisement number must be labelled and must not be a date", () => {
    const g = groundFacts({ advertisement_no: env("15.01.2027", 1, "Date of Computer Based Examination (Tier-I) : 15.01.2027") }, ctx);
    expect(g.verified.advertisement_no).toBeFalsy();
    expect([REASONS.IDENTIFIER_LOOKS_LIKE_DATE_OR_PAGE, REASONS.IDENTIFIER_NOT_LABELLED]).toContain(rejectedReason(g, "advertisement_no"));
  });

  test("the homepage cannot be the Apply Online link and unknown hosts are rejected", () => {
    const g = groundFacts(
      {
        apply_online_url: env("https://ssc.gov.in", 6, "For details visit the official website https://ssc.gov.in"),
        notification_url: env("https://example.com/chsl.pdf", 4, "Detailed Notification")
      },
      ctx
    );
    expect(g.verified.apply_online_url).toBeFalsy();
    expect(rejectedReason(g, "apply_online_url")).toBe(REASONS.URL_PURPOSE_NOT_ESTABLISHED);
    expect(g.verified.notification_url).toBeFalsy();
    expect(rejectedReason(g, "notification_url")).toBeTruthy();
  });

  test("AI/deterministic disagreement is recorded as a conflict and does not overwrite the deterministic value", async () => {
    const facts = goodNewRecruitmentFacts();
    facts.application_last_date = env("01.12.2026", 1, "Last date for making online fee payment : 01.12.2026");
    const chat = scriptedChat({ document_classification_identity: call1("NEW_RECRUITMENT"), stage_facts_new_recruitment: facts });
    const a = await analyzeSynthetic({ chat });
    const conflict = a.facts.conflicts.find((c) => (c.fields || []).includes("application_last_date"));
    expect(conflict).toBeTruthy();
    expect(conflict.values).toEqual(expect.arrayContaining(["01.12.2026", "30.11.2026"]));
    expect(a.facts.verified.application_last_date).toMatchObject({ value: "30.11.2026", aiValue: "01.12.2026", validationStatus: VALIDATION_STATUS.CONFLICT });
    expect(a.validation.humanReviewRequired).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* 5 + 6. Answer key vs final result; admit-card vs exam dates          */
/* ------------------------------------------------------------------ */

describe("5. Answer key vs final result", () => {
  test("a final answer key is an answer key, not a final result", () => {
    const ak = classifyDocument({ title: "SSC CGL 2025 Final Answer Key", text: `${CGL_HEAD}\nUploading of Final Answer Keys of Tier-I examination` });
    expect(ak.documentType).toBe("ANSWER_KEY");
    const fr = classifyDocument({ title: "Final Result of Combined Graduate Level Examination 2025", text: `${CGL_HEAD}\nFinal Result: list of candidates finally selected for appointment` });
    expect(fr.documentType).toBe("FINAL_RESULT");
    expect(templates.templateForDocumentType(ak.documentType).key).toBe("ANSWER_KEY");
    expect(templates.templateForDocumentType(fr.documentType).key).toBe("FINAL_RESULT");
  });

  test("answer key draft states the key type and never contains result sections", () => {
    const out = renderVerifiedDraft({
      documentType: "ANSWER_KEY",
      subtype: "final",
      identity: {},
      verifiedFacts: { release_date: { value: "05.10.2026", verified: true } },
      title: "SSC CGL 2025 Final Answer Key",
      sourcePdfUrl: null
    });
    expect(out.text).toMatch(/Answer Key Type : Final/i);
    expect(draftSectionTitles(out.text)).not.toContain("Result Details");
    expect(out.templateKey).toBe("ANSWER_KEY");
  });

  test("stage disagreement between AI and deterministic classification blocks auto-attach", async () => {
    const chat = scriptedChat({ document_classification_identity: call1("FINAL_RESULT"), stage_facts_answer_key: { warnings: [] }, stage_facts_final_result: { warnings: [] } });
    const a = await analyzeText(`${CGL_HEAD}\nUploading of Final Answer Keys of Tier-I examination held on 12.09.2026`, { notice: { title: "Final Answer Key", url: "https://ssc.gov.in/notices" }, chat });
    expect(a.validation.problems.map((p) => p.code || p)).toEqual(expect.arrayContaining(["STAGE_DISAGREEMENT"]));
    expect(a.persistence.decision).not.toBe(PERSISTENCE_DECISIONS.ATTACH);
  });
});

describe("6. Admit card release date vs exam date", () => {
  const TEXT = `${CGL_HEAD}\nDownload Admit Card\nThe admit cards will be available for download from 01.09.2026.\nDate of Examination: 12.09.2026`;

  test("an exam date offered as the admit-card release date is rejected", async () => {
    const chat = scriptedChat({
      document_classification_identity: call1("ADMIT_CARD"),
      stage_facts_admit_card: { release_date: env("12.09.2026", 1, "Date of Examination: 12.09.2026"), exam_date: env("12.09.2026", 1, "Date of Examination: 12.09.2026"), warnings: [] }
    });
    const a = await analyzeText(TEXT, { chat });
    expect(a.facts.verified.release_date == null || a.facts.verified.release_date.value !== "12.09.2026").toBe(true);
    expect(a.facts.unverified.find((u) => u.field === "release_date").reason).toBe(REASONS.DATE_PURPOSE_NOT_ESTABLISHED);
  });

  test("release and exam dates are both shown once, each under its own label", async () => {
    const chat = scriptedChat({
      document_classification_identity: call1("ADMIT_CARD"),
      stage_facts_admit_card: {
        release_date: env("01.09.2026", 1, "The admit cards will be available for download from 01.09.2026."),
        exam_date: env("12.09.2026", 1, "Date of Examination: 12.09.2026"),
        warnings: []
      }
    });
    const a = await analyzeText(TEXT, { chat });
    expect(a.draft.text).toMatch(/Admit Card[^\n]*: 01\.09\.2026/);
    expect(a.draft.text.match(/12\.09\.2026/g)).toHaveLength(1);
    expect(a.template.key).toBe("ADMIT_CARD");
  });
});

/* ------------------------------------------------------------------ */
/* 7. Corrigendum old/new                                               */
/* ------------------------------------------------------------------ */

describe("7. Corrigendum and application update old/new values", () => {
  const CORR_TEXT = [
    CGL_HEAD,
    "CORRIGENDUM",
    "The last date for receipt of online applications has been extended from 31.07.2026 to 15.08.2026.",
    "The number of vacancies has been revised from 500 to 550.",
    "All other terms and conditions of the notice remain unchanged."
  ].join("\n");

  const corrections = [
    {
      field: "application_last_date",
      label: "Last date for receipt of online applications",
      old_value: "31.07.2026",
      new_value: "15.08.2026",
      page: 1,
      evidence: "The last date for receipt of online applications has been extended from 31.07.2026 to 15.08.2026.",
      confidence: "high"
    },
    { field: "vacancy_count", label: "Total vacancies", old_value: "500", new_value: "550", page: 1, evidence: "The number of vacancies has been revised from 500 to 550.", confidence: "high" }
  ];

  test("corrections keep old and new values and are rendered as revisions", async () => {
    const chat = scriptedChat({ document_classification_identity: call1("CORRIGENDUM"), stage_facts_corrigendum: { corrections, warnings: [] } });
    const a = await analyzeText(CORR_TEXT, { notice: { title: "Corrigendum", url: "https://ssc.gov.in/notices" }, chat });
    expect(a.template.key).toBe("CORRIGENDUM");
    const verified = a.facts.verified.corrections || [];
    expect(verified.find((c) => c.field === "application_last_date")).toMatchObject({ old_value: "31.07.2026", new_value: "15.08.2026" });
    expect(a.draft.text).toContain("31.07.2026");
    expect(a.draft.text).toContain("15.08.2026");
  });

  test("diff never silently overwrites human-approved facts", () => {
    const existing = {
      application_last_date: { value: "31.07.2026", humanApproved: true, sourceVerified: true },
      vacancy_count: { value: "480", humanApproved: true, humanEdited: true }
    };
    const incoming = {
      corrections: corrections.map((c) => ({ ...c, verified: true }))
    };
    const diff = diffVerifiedFacts({ existing, incoming, documentType: "CORRIGENDUM" });
    const lastDate = diff.entries.find((c) => c.field === "application_last_date");
    expect(lastDate.action).toBe(DIFF_ACTIONS.UPDATE);
    expect(lastDate.requiresHumanApproval).toBe(true);
    const vacancies = diff.entries.find((c) => c.field === "vacancy_count");
    expect(vacancies.action).toBe(DIFF_ACTIONS.CONFLICT);
    expect(vacancies.reason).toBe("correction_old_value_differs_from_stored");
    expect(diff.autoApplyAllowed).toBe(false);
  });

  test("an application update shows revised dates and uses the APPLICATION_UPDATE schema", async () => {
    const text = `${CGL_HEAD}\nExtension of last date\nThe last date for receipt of online applications has been extended to 15.08.2026.`;
    const chat = scriptedChat({
      document_classification_identity: call1("APPLICATION_UPDATE"),
      stage_facts_application_update: {
        application_last_date: env("15.08.2026", 1, "The last date for receipt of online applications has been extended to 15.08.2026."),
        corrections: [],
        warnings: []
      }
    });
    const a = await analyzeText(text, { notice: { title: "Last Date Extended", url: "https://ssc.gov.in/notices" }, chat });
    expect(a.facts.schemaKey).toBe("APPLICATION_UPDATE");
    expect(a.draft.text).toMatch(/Last Date[^\n]*: 15\.08\.2026/);
  });
});

/* ------------------------------------------------------------------ */
/* 8. Hindi / Devanagari                                                */
/* ------------------------------------------------------------------ */

describe("8. Hindi / Devanagari", () => {
  test("Devanagari evidence grounds and labels are preserved in the draft", () => {
    const g = groundFacts(
      {
        application_last_date: env("30.11.2026", 5, "ऑनलाइन आवेदन की अंतिम तिथि : 30.11.2026"),
        important_dates: [row("ऑनलाइन आवेदन की अंतिम तिथि", "30.11.2026", 5, "ऑनलाइन आवेदन की अंतिम तिथि : 30.11.2026")]
      },
      syntheticGroundCtx()
    );
    expect(g.verified.application_last_date.value).toBe("30.11.2026");
    const out = renderVerifiedDraft({
      documentType: "NEW_RECRUITMENT",
      identity: {},
      verifiedFacts: { important_dates: [{ label: "परीक्षा की तिथि", value: "12.01.2027", verified: true }] },
      title: "संयुक्त उच्चतर माध्यमिक स्तरीय परीक्षा 2026",
      sourcePdfUrl: null
    });
    expect(out.text).toContain("परीक्षा की तिथि : 12.01.2027");
  });

  test("a Hindi admit-card notice is classified as an admit card", () => {
    const c = classifyDocument({ title: "प्रवेश पत्र", text: "कर्मचारी चयन आयोग\nप्रवेश पत्र डाउनलोड करें\nपरीक्षा की तिथि : 12.09.2026" });
    expect(["ADMIT_CARD", "EXAM_NOTICE"]).toContain(c.documentType);
  });
});

/* ------------------------------------------------------------------ */
/* 9. Long PDF reduced to relevant sections                             */
/* ------------------------------------------------------------------ */

describe("9. Long notifications are reduced, not dumped", () => {
  test("synthetic 40-page notification: only template sections, no boilerplate, compact output", async () => {
    const chat = scriptedChat({ document_classification_identity: call1("NEW_RECRUITMENT"), stage_facts_new_recruitment: goodNewRecruitmentFacts() });
    const a = await analyzeSynthetic({ chat });
    const source = fx.syntheticExtraction().text;
    const text = a.draft.text;
    expect(text).not.toContain(fx.BOILERPLATE_SENTINEL);
    expect(text).not.toContain(fx.SYNTHETIC_MARKER);
    expect(text).not.toMatch(/Mobile phones|Annexure|scribe|10\.05\.2019/);
    expect(text.length).toBeLessThan(source.length * 0.15);
    expect(a.draft.recruitmentTitle).toMatch(/Combined Higher Secondary/);
  });

  test("prepass sends the fact pages to the model, not the boilerplate tail", () => {
    const prepass = runDeterministicPrepass({ title: "CHSL 2026", url: SYNTH_PDF_URL, document: { pages: fx.syntheticPages() } }, { maxInputChars: 9000 });
    const selected = prepass.selection.call2Pages;
    expect(selected).toEqual(expect.arrayContaining([1, 2, 3, 4]));
    expect(selected.length).toBeLessThan(fx.META.pageCount);
  });

  test("the call-2 prompt names the template, the evidence rules and the field guide", async () => {
    const chat = scriptedChat({ document_classification_identity: call1("NEW_RECRUITMENT"), stage_facts_new_recruitment: goodNewRecruitmentFacts() });
    await analyzeSynthetic({ chat });
    const req = chat.calls.find((c) => c.name === "stage_facts_new_recruitment");
    expect(req.system).toContain(templates.TEMPLATE_VERSION);
    expect(req.system).toMatch(/FIELD GUIDE/);
    expect(req.system).toMatch(/null/);
    expect(req.user).not.toContain(`${fx.BOILERPLATE_SENTINEL} 40`);
  });
});

/* ------------------------------------------------------------------ */
/* 10. Irrelevant documents never create recruitments                   */
/* ------------------------------------------------------------------ */

describe("10. Irrelevant and downstream documents never create recruitments", () => {
  test("a tender notice is irrelevant, has no template, no stage call and no create decision", async () => {
    const chat = scriptedChat({ document_classification_identity: call1("IRRELEVANT") });
    const a = await analyzeText("STAFF SELECTION COMMISSION\nTender Notice for supply of office furniture\nLast date for bid submission 12.09.2026", {
      notice: { title: "Tender Notice", url: "https://ssc.gov.in/tenders" },
      chat,
      candidates: []
    });
    expect(a.classification.isRecruitmentRelated).toBe(false);
    expect(a.template).toBeNull();
    expect(chat.calls.some((c) => c.name.startsWith("stage_facts_"))).toBe(false);
    expect(a.persistence.decision).not.toBe(PERSISTENCE_DECISIONS.CREATE_ELIGIBLE);
  });

  test("a downstream admit card without a matching recruitment is never create-eligible", async () => {
    const a = await analyzeText(`${CGL_HEAD}\nDownload Admit Card\nDate of Examination: 12.09.2026`, { candidates: [] });
    expect(a.persistence.decision).not.toBe(PERSISTENCE_DECISIONS.CREATE_ELIGIBLE);
    expect(a.template.createsRecruitment).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* 11 + 12. Human-approved facts; non-HIGH never a merge base            */
/* ------------------------------------------------------------------ */

describe("11. Human-approved facts are preserved", () => {
  test("a differing non-correction value on a human-approved fact becomes a conflict, not an update", () => {
    const diff = diffVerifiedFacts({
      existing: { exam_date: { value: "12.09.2026", humanApproved: true } },
      incoming: { exam_date: { value: "19.09.2026", verified: true } },
      documentType: "ADMIT_CARD"
    });
    const change = diff.entries.find((c) => c.field === "exam_date");
    expect(change.action).toBe(DIFF_ACTIONS.CONFLICT);
    expect(change.reason).toBe("differs_from_human_approved_value");
    expect(diff.autoApplyAllowed).toBe(false);
  });

  test("the pipeline flags human-approved value changes for review", async () => {
    const chat = scriptedChat({
      document_classification_identity: call1("ADMIT_CARD"),
      stage_facts_admit_card: { exam_date: env("19.09.2026", 1, "Date of Examination: 19.09.2026"), warnings: [] }
    });
    const a = await analyzeText(`${CGL_HEAD}\nDownload Admit Card\nDate of Examination: 19.09.2026`, {
      chat,
      loadExistingFacts: async () => ({ exam_date: { value: "12.09.2026", humanApproved: true } })
    });
    expect(a.matching.matchLevel).toBe(MATCH_LEVELS.HIGH);
    expect(a.diff.entries.find((c) => c.field === "exam_date")).toMatchObject({ action: DIFF_ACTIONS.CONFLICT, humanApprovedValue: "12.09.2026" });
    expect(a.persistence.decision).not.toBe(PERSISTENCE_DECISIONS.ATTACH);
    expect(a.validation.humanReviewRequired).toBe(true);
    expect(a.validation.autoPublishAllowed).toBe(false);
  });
});

describe("12. Non-HIGH matches are never a merge base", () => {
  test("canonicalPagesForMerge returns pages only for HIGH matches", () => {
    const { canonicalPagesForMerge } = require("../server/lib/recruitment/productionRuntime");
    const page = { id: 1, recruitment_id: 7, recruitmentId: 7, slug: "ssc-cgl-2026" };
    for (const level of [MATCH_LEVELS.MEDIUM, MATCH_LEVELS.LOW, MATCH_LEVELS.NONE].filter(Boolean)) {
      expect(canonicalPagesForMerge([page], { matchLevel: level, selectedRecruitmentId: 7 }, 7)).toEqual([]);
    }
  });

  test("facts are only diffed against stored facts for HIGH matches", async () => {
    const loadExistingFacts = jest.fn(async () => ({ exam_date: { value: "12.09.2026", humanApproved: true } }));
    const a = await analyzeText(`STAFF SELECTION COMMISSION\nDownload Admit Card\nDate of Examination: 19.09.2026`, { loadExistingFacts });
    expect(a.matching.matchLevel).not.toBe(MATCH_LEVELS.HIGH);
    expect(loadExistingFacts).not.toHaveBeenCalled();
    expect(a.diff).toBeNull();
    expect(a.persistence.decision).not.toBe(PERSISTENCE_DECISIONS.ATTACH);
  });
});

/* ------------------------------------------------------------------ */
/* 13 + 14. Local AI fallback; paid AI hard lock                        */
/* ------------------------------------------------------------------ */

describe("13. Local AI unavailable — deterministic or sparse fallback", () => {
  test("no local provider: deterministic template draft, no network", async () => {
    const realFetch = global.fetch;
    global.fetch = jest.fn(async () => {
      throw new Error("network must not be used");
    });
    try {
      const a = await di.analyzeOfficialDocument({
        notice: { title: "Combined Higher Secondary (10+2) Level Examination, 2026", url: SYNTH_PDF_URL },
        extraction: fx.syntheticExtraction(),
        sourcePdfUrl: SYNTH_PDF_URL,
        aiProvider: aiProvider.resolveAiProvider({ env: {} }),
        useCache: false,
        referenceYear: 2026
      });
      expect(a.ai.call2.skipped).toBe("local_ai_unavailable");
      expect(a.facts.source).toBe("deterministic");
      expect(a.draft.templateKey).toBe("NEW_RECRUITMENT");
      expect(a.draft.text).toContain("30.11.2026");
      expect(global.fetch).not.toHaveBeenCalled();
      const decision = decideAutomationDraft(a);
      expect(decision.draftSource).toBe("deterministic_verified_fallback");
      expect(decision.autoPublishAllowed).toBe(false);
    } finally {
      global.fetch = realFetch;
    }
  });

  test("configured local provider that is unreachable falls back and only ever calls loopback", async () => {
    const fetchImpl = jest.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    const provider = aiProvider.resolveAiProvider({ env: { LOCAL_AI_PROVIDER: "openai_compatible", LOCAL_AI_MODEL: "local-model" }, fetch: fetchImpl });
    const a = await di.analyzeOfficialDocument({
      notice: { title: "Combined Higher Secondary (10+2) Level Examination, 2026", url: SYNTH_PDF_URL },
      extraction: fx.syntheticExtraction(),
      sourcePdfUrl: SYNTH_PDF_URL,
      aiProvider: provider,
      useCache: false,
      referenceYear: 2026
    });
    expect(a.ai.call1.ok).toBe(false);
    expect(a.facts.source).toBe("deterministic");
    expect(a.draft.text).toContain("30.11.2026");
    expect(fetchImpl).toHaveBeenCalled();
    for (const [url] of fetchImpl.mock.calls) expect(new URL(url).hostname).toBe("127.0.0.1");
  });

  test("a leftover LOCAL_AI_PROVIDER=ollama setting is unavailable, never fetches, and keeps the deterministic draft", async () => {
    const fetchImpl = jest.fn(async () => {
      throw new Error("network must not be used");
    });
    const provider = aiProvider.resolveAiProvider({ env: { LOCAL_AI_PROVIDER: "ollama", LOCAL_AI_MODEL: "qwen2.5:7b" }, fetch: fetchImpl });
    expect(provider.kind).toBe("none");
    expect(provider.status()).toEqual({ available: false, reason: "unknown_provider" });
    const a = await di.analyzeOfficialDocument({
      notice: { title: "Combined Higher Secondary (10+2) Level Examination, 2026", url: SYNTH_PDF_URL },
      extraction: fx.syntheticExtraction(),
      sourcePdfUrl: SYNTH_PDF_URL,
      aiProvider: provider,
      useCache: false,
      referenceYear: 2026
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(a.ai.call1.skipped).toBe("local_ai_unavailable");
    expect(a.ai.call2.skipped).toBe("local_ai_unavailable");
    expect(a.facts.source).toBe("deterministic");
    expect(a.draft.templateKey).toBe("NEW_RECRUITMENT");
    expect(a.draft.text).toContain("30.11.2026");
    const decision = decideAutomationDraft(a);
    expect(decision.draftSource).toBe("deterministic_verified_fallback");
    expect(decision.humanReviewRequired).toBe(true);
    expect(decision.autoPublishAllowed).toBe(false);
  });

  test("unreliable extraction yields a sparse seed with no generated body", () => {
    const decision = decideAutomationDraft({
      extraction: { reliable: false },
      classification: { isRecruitmentRelated: true, documentType: "NEW_RECRUITMENT" },
      facts: { verified: {}, source: "deterministic" },
      draft: { text: "" },
      ai: { call2: { ok: false, skipped: "local_ai_unavailable" } },
      validation: { humanReviewRequired: true, autoPublishAllowed: false }
    });
    expect(decision.draftSource).toBe("sparse_seed");
    expect(decision.text).toBeNull();
  });
});

describe("14. Paid AI hard lock", () => {
  test("paid providers and public API hosts are refused", () => {
    expect(aiProvider.PAID_AI_HARD_LOCKED).toBe(true);
    expect(aiProvider.resolveAiProvider({ env: { LOCAL_AI_PROVIDER: "openai", LOCAL_AI_MODEL: "gpt-4o" } }).status().available).toBe(false);
    expect(
      aiProvider.resolveAiProvider({ env: { LOCAL_AI_PROVIDER: "openai_compatible", LOCAL_AI_MODEL: "gpt-4o", LOCAL_AI_BASE_URL: "https://api.openai.com" } }).status().available
    ).toBe(false);
  });

  test("an OPENAI_API_KEY in the environment never triggers a network call from the template pipeline", async () => {
    const realFetch = global.fetch;
    global.fetch = jest.fn();
    const prevKey = process.env.OPENAI_API_KEY;
    const prevProvider = process.env.LOCAL_AI_PROVIDER;
    process.env.OPENAI_API_KEY = "sk-test-should-never-be-used";
    delete process.env.LOCAL_AI_PROVIDER;
    try {
      const a = await di.analyzeOfficialDocument({
        notice: { title: "CHSL 2026", url: SYNTH_PDF_URL },
        extraction: fx.syntheticExtraction(),
        sourcePdfUrl: SYNTH_PDF_URL,
        useCache: false,
        referenceYear: 2026
      });
      expect(a.ai.provider.paid).toBe(false);
      expect(global.fetch).not.toHaveBeenCalled();
    } finally {
      global.fetch = realFetch;
      if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevKey;
      if (prevProvider !== undefined) process.env.LOCAL_AI_PROVIDER = prevProvider;
    }
  });

  test("template, prompt and fixture modules reference no paid AI endpoint or SDK", () => {
    const files = [
      path.join(DI_DIR, "publicTemplates.js"),
      path.join(DI_DIR, "structuredAi.js"),
      path.join(DI_DIR, "draftRenderer.js"),
      path.join(DI_DIR, "grounding.js"),
      path.join(__dirname, "fixtures", "templates", "sscChslSyntheticNotification.js")
    ];
    for (const file of files) {
      const src = fs.readFileSync(file, "utf8");
      expect(src).not.toMatch(/api\.openai\.com|require\(["']openai["']\)|anthropic|generativelanguage|OPENAI_API_KEY/);
    }
    expect(structuredAi.PROMPT_VERSION).toMatch(/local-templates/);
  });
});

/* ------------------------------------------------------------------ */
/* 15. Human review mandatory; automation OFF                           */
/* ------------------------------------------------------------------ */

describe("15. Human review required and auto-publish blocked", () => {
  test("every analysis requires human review and blocks auto-publish", async () => {
    const chat = scriptedChat({ document_classification_identity: call1("NEW_RECRUITMENT"), stage_facts_new_recruitment: goodNewRecruitmentFacts() });
    for (const a of [await analyzeSynthetic({ chat }), await analyzeSynthetic()]) {
      expect(a.validation.humanReviewRequired).toBe(true);
      expect(a.validation.autoPublishAllowed).toBe(false);
      const decision = decideAutomationDraft(a);
      expect(decision.humanReviewRequired).toBe(true);
      expect(decision.autoPublishAllowed).toBe(false);
    }
  });

  test("automation flags stay OFF", () => {
    const { getAutomationFlags, isAutoPublishBlocked } = require("../server/config/automationFlags");
    const flags = getAutomationFlags();
    expect(flags.AUTO_PUBLISH_ENABLED).toBe(false);
    expect(isAutoPublishBlocked()).toBe(true);
    expect(flags.AUTO_DRAFT_ENABLED).toBe(false);
    expect(flags.SCHEDULER_ACTIVATION_ENABLED).toBe(false);
    expect(flags.WORKER_ACTIVATION_ENABLED).toBe(false);
    expect(flags.LIVE_CRAWLER_ENABLED).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* 16. SSC CHSL reference: layout only                                  */
/* ------------------------------------------------------------------ */

describe("16. SSC CHSL reference fixture is layout-only", () => {
  test("the layout file is non-authoritative and carries no facts", () => {
    expect(layout.kind).toBe("REFERENCE_LAYOUT_ONLY");
    expect(layout.authoritative).toBe(false);
    expect(layout.referenceSiteIsOfficial).toBe(false);
    const { referenceUrl, inspectedOn, ...rest } = layout;
    expect(JSON.stringify(rest)).not.toMatch(/\d/);
  });

  test("every observed heading maps to a template section", () => {
    const keys = templates.NEW_RECRUITMENT_TEMPLATE.sections.map((s) => s.key);
    for (const entry of layout.observedSectionOrder) expect(keys).toContain(entry.templateSection);
  });

  test("facts copied from the reference page cannot pass grounding against the official document", () => {
    const g = groundFacts(
      {
        vacancy_count: env("3131", 1, "Total Post : 3131"),
        notification_url: env(layout.referenceUrl, 1, "SSC CHSL 2026"),
        apply_online_url: env(layout.referenceUrl, 4, "Apply Online")
      },
      syntheticGroundCtx()
    );
    expect(g.verified.vacancy_count).toBeFalsy();
    expect(g.verified.notification_url).toBeFalsy();
    expect(g.verified.apply_online_url).toBeFalsy();
    expect(g.unverified.length).toBe(3);
  });

  test("fixtures are never wired into server code or generated public pages", () => {
    const serverHits = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "node_modules") continue;
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(p);
        else if (/\.(js|json|html)$/.test(entry.name) && /sscChslSynthetic|ssc-chsl-reference-layout|SYN-CHSL/.test(fs.readFileSync(p, "utf8"))) serverHits.push(p);
      }
    };
    walk(path.join(ROOT, "server"));
    const generated = path.join(ROOT, "generated");
    if (fs.existsSync(generated)) walk(generated);
    expect(serverHits).toEqual([]);
    expect(fx.META.synthetic).toBe(true);
    for (const p of fx.syntheticPages()) expect(p.text).toContain(fx.SYNTHETIC_MARKER);
  });
});

/* ------------------------------------------------------------------ */
/* 9 (real PDF). Official SSC GD 2026 notification, 74 pages            */
/* ------------------------------------------------------------------ */

const CTGD_PDF = path.join(__dirname, "fixtures", "generator-pdf", "e2e-download", "Notice_of_CTGD_2026.pdf");
const describeIfPdf = fs.existsSync(CTGD_PDF) ? describe : describe.skip;

describeIfPdf("9b. Real official long notification is reduced to the template", () => {
  let extraction;

  beforeAll(() => {
    const out = spawnSync(process.execPath, [path.join(__dirname, "helpers", "extractPdfInChild.js"), CTGD_PDF], {
      cwd: ROOT,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      timeout: 170000
    });
    const marker = (out.stdout || "").lastIndexOf("@@RESULT@@");
    if (marker >= 0) {
      const result = JSON.parse(out.stdout.slice(marker + "@@RESULT@@".length).trim().split("\n")[0]);
      if (result.ok) extraction = result.out;
    }
  }, 180000);

  test("deterministic analysis renders a compact New Recruitment draft", async () => {
    expect(extraction).toBeTruthy();
    const a = await di.analyzeOfficialDocument({
      notice: { title: "Constable (GD) Examination, 2026", url: "https://ssc.gov.in/notice.pdf" },
      extraction,
      sourcePdfUrl: "https://ssc.gov.in/notice.pdf",
      chat: noAi,
      useCache: false,
      referenceYear: 2026
    });
    expect(a.classification.documentType).toBe("NEW_RECRUITMENT");
    expect(a.draft.templateKey).toBe("NEW_RECRUITMENT");
    const sourceChars = (extraction.text || "").length;
    expect(sourceChars).toBeGreaterThan(50000);
    expect(a.draft.text.length).toBeLessThan(sourceChars * 0.05);
    const order = templates.NEW_RECRUITMENT_TEMPLATE.sections.map((s) => s.sectionTitle).filter(Boolean);
    const positions = draftSectionTitles(a.draft.text).map((t) => order.indexOf(t));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect(a.facts.unverified.filter((u) => u.validationStatus !== VALIDATION_STATUS.REJECTED)).toEqual([]);
    expect(a.validation.autoPublishAllowed).toBe(false);
    expect(a.draft.text).not.toContain(NOT_MENTIONED.repeat(2));
  }, 60000);
});
