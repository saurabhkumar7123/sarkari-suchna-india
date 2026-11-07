"use strict";

/**
 * Safety integration: corrigendum fact-diff mapping, vacancy-total propagation, Template Builder
 * critical checks at preview and publish, extraction page hints / keywords / table rules end to end,
 * and the stored-facts loader. Synthetic fixtures; no AI, no network, no DB.
 */

const { diffVerifiedFacts, DIFF_ACTIONS } = require("../server/lib/recruitment/documentIntelligence/factDiff");
const { canonicalDateFieldForText } = require("../server/lib/recruitment/dateFactLabels");
const { deterministicStageFacts } = require("../server/lib/recruitment/documentIntelligence/structuredAi");
const { deriveCriticalChecks, evaluateCriticalChecks, associationDecidedByHuman } = require("../server/lib/recruitment/templateBuilder/criticalChecks");
const { evaluateTemplateDraftPublishGate } = require("../server/lib/recruitment/templateBuilder/publishGate");
const { extractFieldByAliases } = require("../server/lib/recruitment/templateBuilder/aliasExtraction");
const { validateDefinition, systemTemplateFor, definitionHash } = require("../server/lib/recruitment/templateBuilder/templateDefinition");
const tb = require("../server/lib/recruitment/templateBuilder");
const fx = require("./fixtures/templates/templateBuilderFixtures");

describe("corrigendum fact diff maps changed dates onto stored facts", () => {
  test("labels name canonical date fields conservatively", () => {
    expect(canonicalDateFieldForText("Last date for receipt of online applications")).toBe("application_last_date");
    expect(canonicalDateFieldForText("The last date for online application has been extended to")).toBe("application_last_date");
    expect(canonicalDateFieldForText("Date of Examination")).toBe("exam_date");
    // Ambiguous or non-stored facts stay unknown — never guessed.
    expect(canonicalDateFieldForText("Last Date")).toBeNull();
    expect(canonicalDateFieldForText("last date for fee payment")).toBeNull();
  });

  test("a deterministic 'other' correction is an UPDATE of the stored date (was dropped before)", () => {
    const d = diffVerifiedFacts({
      existing: { application_last_date: { value: "31.07.2026", humanApproved: true } },
      incoming: { corrections: [{ field: "other", label: "The last date for online application has been extended to", old_value: null, new_value: "15.08.2026", page: 1, evidence: "… extended to 15.08.2026" }] },
      documentType: "CORRIGENDUM"
    });
    const e = d.entries.find((x) => x.field === "application_last_date");
    expect(e).toMatchObject({ action: DIFF_ACTIONS.UPDATE, previousValue: "31.07.2026", newValue: "15.08.2026", requiresHumanApproval: true });
  });

  test("an Important Dates row is compared with the stored scalar, not added beside it", () => {
    const d = diffVerifiedFacts({
      existing: { application_last_date: { value: "31.07.2026" } },
      incoming: { important_dates: [{ label: "Last date for receipt of online applications", value: "15.08.2026", page: 1 }] },
      documentType: "CORRIGENDUM"
    });
    expect(d.entries.find((x) => x.field === "application_last_date").action).toBe(DIFF_ACTIONS.UPDATE);
    expect(d.entries.some((x) => x.field.startsWith("important_dates:"))).toBe(false);
  });

  test("a stated old value that differs from the stored date is a conflict", () => {
    const d = diffVerifiedFacts({
      existing: { exam_date: { value: "12.09.2026" } },
      incoming: { corrections: [{ field: "other", label: "Date of Examination", old_value: "10.09.2026", new_value: "20.09.2026" }] },
      documentType: "CORRIGENDUM"
    });
    expect(d.entries.find((x) => x.field === "exam_date")).toMatchObject({ action: DIFF_ACTIONS.CONFLICT, reason: "correction_old_value_differs_from_stored" });
    expect(d.hasConflicts).toBe(true);
  });

  test("a vacancy-total correction whose old value disagrees with the stored total conflicts", () => {
    const d = diffVerifiedFacts({
      existing: { vacancy_count: { value: "480" } },
      incoming: { corrections: [{ field: "vacancy_count", old_value: "500", new_value: "550" }] },
      documentType: "CORRIGENDUM"
    });
    expect(d.entries.find((x) => x.field === "vacancy_count").action).toBe(DIFF_ACTIONS.CONFLICT);
  });
});

describe("vacancy-total mismatch reaches the result envelope and the publish gate", () => {
  test("the deterministic envelope keeps the mismatch warning", () => {
    const facts = deterministicStageFacts("NEW_RECRUITMENT", {
      signals: { vacancy_total: { value: "100", page: 2, evidence: "Total 10 20 30 100", confidence: "medium", warning: "total_row_does_not_equal_category_sum", consistency: "category_sum_mismatch" } },
      dates: [],
      links: [],
      vacancies: []
    }).facts;
    expect(facts.vacancy_count).toMatchObject({ warning: "total_row_does_not_equal_category_sum", consistency: "category_sum_mismatch" });
  });

  const analysis = {
    validation: { problems: [{ code: "VACANCY_TOTAL_MISMATCH", field: "vacancy_count", page: 2, message: "Vacancy total row does not equal the category sum" }, { code: "STAGE_DISAGREEMENT", message: "AI and deterministic stage disagree" }] },
    diff: { entries: [{ field: "exam_date", action: "CONFLICT" }] }
  };

  test("critical checks block until the related field is verified by a person", () => {
    const checks = deriveCriticalChecks(analysis);
    expect(checks.map((c) => c.code)).toEqual(["VACANCY_TOTAL_MISMATCH", "STAGE_DISAGREEMENT"]);
    const extracted = [{ key: "vacancy_count", state: "extracted", value: "100" }];
    const blocked = evaluateCriticalChecks({ checks, fields: extracted, associationDecidedByHuman: false });
    expect(blocked.blocks.map((b) => b.check)).toEqual(["VACANCY_TOTAL_MISMATCH", "STAGE_DISAGREEMENT"]);
    const verified = [{ key: "vacancy_count", state: "verified", value: "100", correction: { action: "verify", by: "reviewer", at: "2026-10-24" } }];
    const cleared = evaluateCriticalChecks({ checks, fields: verified, associationDecidedByHuman: true });
    expect(cleared.blocks).toEqual([]);
    // A "verified" state without the reviewer record never clears the check.
    const forged = evaluateCriticalChecks({ checks, fields: [{ key: "vacancy_count", state: "verified", value: "100" }], associationDecidedByHuman: true });
    expect(forged.blocks.map((b) => b.check)).toEqual(["VACANCY_TOTAL_MISMATCH"]);
  });

  test("association-bound checks need a human recruitment decision", () => {
    expect(associationDecidedByHuman({ status: "matched" }, 41)).toBe(false);
    expect(associationDecidedByHuman({ status: "unresolved" }, 41)).toBe(true);
    expect(associationDecidedByHuman({ status: "resolved_by_human" }, null)).toBe(true);
    expect(associationDecidedByHuman({ status: "unresolved" }, null)).toBe(false);
  });

  function draftRow(fieldState, criticalChecks) {
    const field = { key: "vacancy_count", label: "Total posts", type: "number", requirement: "required", enabled: true, state: fieldState.state, value: "100", correction: fieldState.correction || null };
    return {
      status: "draft",
      recruitment_id: null,
      payload: {
        origin: "template_builder",
        templateExtraction: {
          rules: [{ key: "vacancy_count", requirement: "required", enabled: true, type: "number" }],
          fields: [field],
          extraction: { reliable: true },
          classification: { family: "NEW_RECRUITMENT" },
          matching: { status: "new_recruitment" },
          criticalChecks
        }
      }
    };
  }

  test("Manual Publish gate rejects an unresolved critical conflict and accepts it once verified", () => {
    const checks = [{ code: "VACANCY_TOTAL_MISMATCH", scope: "field", fields: ["vacancy_count"], message: "Vacancy total row does not equal the category sum" }];
    const verify = { state: "verified", correction: { action: "verify", by: "reviewer", at: "2026-10-24" } };
    const open = evaluateTemplateDraftPublishGate(draftRow(verify, checks));
    expect(open.allowed).toBe(true);
    const stillOpen = evaluateTemplateDraftPublishGate(draftRow({ state: "manually_corrected" }, checks));
    expect(stillOpen.allowed).toBe(false);
    const malformed = evaluateTemplateDraftPublishGate(draftRow(verify, { not: "a list" }));
    expect(malformed.blocks[0].code).toBe("TEMPLATE_STATE_INVALID");
  });
});

describe("extraction page hints and keywords take effect", () => {
  const doc = {
    pages: [
      { page_number: 1, text: "Last date for receipt of online applications : 30.11.2026", links: [], tables: [] },
      { page_number: 2, text: "Last date for receipt of offline applications : 07.12.2026", links: [], tables: [] }
    ],
    links: []
  };
  const rule = (extra) => ({ key: "application_last_date", type: "date", aliases: ["Last date for receipt of"], ...extra });

  test("a value outside the page hint is a visible rejected candidate", () => {
    const r = extractFieldByAliases(rule({ pageHints: [1] }), doc);
    expect(r.grounded.map((g) => g.page)).toEqual([1]);
    expect(r.rejected.find((x) => x.page === 2).reason).toBe("outside_page_hint:p2");
  });

  test("keywords keep only values whose line names them", () => {
    const r = extractFieldByAliases(rule({ keywords: ["online"] }), doc);
    expect(r.grounded.map((g) => g.value)).toEqual(["30.11.2026"]);
    expect(r.rejected.find((x) => x.value === "07.12.2026").reason).toBe("keyword_not_on_line");
  });

  test("definitions accept the new settings; unchanged built-in templates keep their hash", () => {
    const sys = systemTemplateFor("NEW_RECRUITMENT");
    expect(sys.version.definitionSha).toBe(definitionHash(sys.version.definition));
    expect(sys.version.definition.fields.every((f) => f.pageHints === undefined && f.keywords === undefined)).toBe(true);
    const def = JSON.parse(JSON.stringify(sys.version.definition));
    def.fields[0].pageHints = [1, 2];
    def.fields[0].keywords = ["online"];
    const v = validateDefinition(def);
    expect(v.ok).toBe(true);
    expect(v.value.fields[0]).toMatchObject({ pageHints: [1, 2], keywords: ["online"] });
  });

  async function preview(extraction, template) {
    const SITES = [{ id: 3, name: "Staff Selection Commission", url: "https://ssc.gov.in/" }];
    const URL = "https://ssc.gov.in/notice.pdf";
    const source = tb.resolveSourceIdentity({ sourceUrl: URL, monitoredSites: SITES });
    const analysis = await tb.analyzeForTemplate({ extraction, source, sourceUrl: URL, aiProvider: tb.disabledProvider("test") });
    return tb.applyTemplate({ analysis, extraction, template, source, sourceUrl: URL, corrections: {}, mappingHints: {} });
  }

  function templateWith(mutate) {
    const sys = systemTemplateFor("NEW_RECRUITMENT");
    const def = JSON.parse(JSON.stringify(sys.version.definition));
    mutate(def);
    const v = validateDefinition(def);
    if (!v.ok) throw new Error(JSON.stringify(v.errors));
    return { ...sys, ref: "test:1", system: false, version: { ...sys.version, definition: v.value, definitionSha: definitionHash(v.value) } };
  }

  test("end to end: a page hint on a template field changes the preview value and keeps evidence", async () => {
    const extraction = fx.extraction([
      "STAFF SELECTION COMMISSION\nCombined Higher Secondary Level Examination, 2026\nAdvertisement No. SYN-PH-01/2026\nDates for submission of online applications\nCandidates are advised to read the notice carefully and visit the website regularly.",
      `Schedule\nLast date for receipt of online applications : 30.11.2026\n${fx.MARK}`
    ]);
    const base = await preview(extraction, templateWith(() => {}));
    const baseField = base.fields.find((f) => f.key === "application_last_date");
    expect(baseField.value).toBe("30.11.2026");
    expect(baseField.page).toBe(2);
    expect(baseField.evidence).toMatch(/30\.11\.2026/);
    const hinted = await preview(
      extraction,
      templateWith((def) => {
        const f = def.fields.find((x) => x.key === "application_last_date");
        f.pageHints = [1];
        f.hints = "Read the date from the schedule page only";
      })
    );
    const hf = hinted.fields.find((f) => f.key === "application_last_date");
    expect(hf.state).not.toBe("extracted");
    expect(hf.includeInDraft).toBe(false);
    expect([...(hf.warnings || []), ...hf.rejected.map((r) => r.reason)].join(" ")).toMatch(/outside_page_hint/);
    expect(hf.hint).toMatch(/schedule page/);
  });

  test("table rules: headings select the table, totals-off makes table values reference-only", async () => {
    const tableField = (def) => {
      if (!def.fields.some((f) => f.source === "table")) {
        def.fields.push({ key: "vacancy_table", label: "Vacancy table", type: "table", source: "table", sourceKey: "vacancy_table", requirement: "optional", enabled: true, aliases: [], hints: "", validation: {} });
      }
    };
    const ok = await preview(fx.VACANCY_TABLE_OK(), templateWith(tableField));
    const tf = (r) => r.fields.find((f) => f.source === "table");
    expect(tf(ok).state).toBe("extracted");
    const wrongHeading = await preview(fx.VACANCY_TABLE_OK(), templateWith((def) => {
      tableField(def);
      def.tableRules = { validateTotals: true, headerAliases: ["Post-wise vacancy position"] };
    }));
    expect(wrongHeading.tableSelection.reason).toBe("no_table_under_configured_headings");
    expect(tf(wrongHeading).state).not.toBe("extracted");
    const rightHeading = await preview(fx.VACANCY_TABLE_OK(), templateWith((def) => {
      tableField(def);
      def.tableRules = { validateTotals: true, headerAliases: ["Force-wise vacancies"] };
    }));
    expect(rightHeading.tableSelection.matchedHeadings[0].heading).toBe("force wise vacancies");
    expect(tf(rightHeading).state).toBe("extracted");
    const referenceOnly = await preview(fx.VACANCY_TABLE_OK(), templateWith((def) => {
      tableField(def);
      def.tableRules = { validateTotals: false, headerAliases: [] };
    }));
    expect(tf(referenceOnly).state).not.toBe("extracted");
    expect(tf(referenceOnly).warnings.join(" ")).toMatch(/reference_only/);
  });
});

describe("stored facts are never overwritten from an unreadable record", () => {
  test("Template Builder's default loader reads the enterprise record and fails loudly when unreadable", async () => {
    const { loadStoredVerifiedFacts } = require("../server/services/templateBuilder.service");
    const repo = {
      getByRecruitmentId: jest.fn(async (id) => (id === 1 ? { metadata: { verifiedFacts: { exam_date: { value: "12.09.2026" } } } } : id === 2 ? { metadata: null } : null))
    };
    await expect(loadStoredVerifiedFacts(1, repo)).resolves.toEqual({ exam_date: { value: "12.09.2026" } });
    await expect(loadStoredVerifiedFacts(2, repo)).rejects.toThrow(/unreadable/);
    await expect(loadStoredVerifiedFacts(3, repo)).resolves.toBeNull();
  });

  test("a stored-facts read failure is reported as a critical problem and withholds attach", async () => {
    const di = require("../server/lib/recruitment/documentIntelligence/documentPipeline");
    const text =
      "STAFF SELECTION COMMISSION\nCombined Graduate Level Examination, 2026\nAdmit Card released for Combined Graduate Level Examination 2026 Tier-I. Exam Date: 12/09/2026.\n" +
      "Candidates are advised to read the instructions carefully and visit the official website of the Commission regularly for further updates. Candidates must carry a valid photo identity card.";
    const a = await di.analyzeOfficialDocument({
      notice: { title: "Admit Card", url: "https://ssc.gov.in/notices" },
      extraction: { text, pages: [{ page_number: 1, text, links: [] }], links: [], documentKind: "text" },
      sourcePdfUrl: "https://ssc.gov.in/notice.pdf",
      candidateRecruitments: [{ id: 7, title: "SSC Combined Graduate Level Examination 2026", department: "Staff Selection Commission", cycle_year: 2026, status: "active" }],
      chat: async () => ({ ok: false, error: "ai_disabled_in_test" }),
      useCache: false,
      referenceYear: 2026,
      loadExistingFacts: async () => {
        throw new Error("db down");
      }
    });
    expect(a.validation.problems.map((p) => p.code)).toContain("EXISTING_FACTS_UNAVAILABLE");
    expect(a.persistence).toMatchObject({ decision: "NEEDS_MATCHING", reason: "stored_facts_unavailable_requires_human" });
  });

  test("storeVerifiedFactsAfterPublish skips instead of replacing unreadable stored metadata", async () => {
    const { storeVerifiedFactsAfterPublish } = require("../server/lib/recruitment/lifecycleAtomicPublish");
    const upsertExtended = jest.fn();
    const repo = { getByRecruitmentId: jest.fn(async () => ({ metadata: null })), upsertExtended };
    const out = await storeVerifiedFactsAfterPublish({
      recruitmentId: 5,
      draft: { id: 9, payload: { documentIntelligence: { facts: { exam_date: { value: "12.09.2026", page: 1, evidence: "Exam date 12.09.2026" } } } } },
      eventType: "admit_card",
      publishedContent: { text: "Exam Date : 12.09.2026" },
      repo
    });
    expect(out).toMatchObject({ skipped: true, reason: "existing_metadata_unreadable" });
    expect(upsertExtended).not.toHaveBeenCalled();
    const corrupt = { getByRecruitmentId: jest.fn(async () => ({ metadata: { verifiedFacts: "not an object" } })), upsertExtended };
    const out2 = await storeVerifiedFactsAfterPublish({
      recruitmentId: 5,
      draft: { id: 9, payload: { documentIntelligence: { facts: { exam_date: { value: "12.09.2026" } } } } },
      publishedContent: { text: "Exam Date : 12.09.2026" },
      repo: corrupt
    });
    expect(out2.reason).toBe("existing_metadata_unreadable");
    expect(upsertExtended).not.toHaveBeenCalled();
  });
});
