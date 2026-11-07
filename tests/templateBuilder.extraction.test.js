"use strict";

/**
 * Template Builder — extraction preview on synthetic PDFs (extractor-shaped payloads):
 * evidence preservation, Hindi / Devanagari, missing / conflicting / incorrectly typed
 * values, OCR, scanned / garbled PDFs, vacancy tables and totals, recruitment matching,
 * prompt-injection text, human corrections, draft rendering. Deterministic only: the
 * analysis runs without any AI provider and without network access.
 */

const tb = require("../server/lib/recruitment/templateBuilder");
const fx = require("./fixtures/templates/templateBuilderFixtures");
const chsl = require("./fixtures/templates/sscChslSyntheticNotification");
const { looseKey } = require("../server/lib/recruitment/documentIntelligence/unicodeText");

const SITES = [{ id: 3, name: "Staff Selection Commission", url: "https://ssc.gov.in/" }];
const URL = "https://ssc.gov.in/notice.pdf";
const source = tb.resolveSourceIdentity({ sourceUrl: URL, monitoredSites: SITES });

async function preview(extraction, opts = {}) {
  const analysis = await tb.analyzeForTemplate({
    extraction,
    source: opts.source || source,
    sourceUrl: opts.sourceUrl || URL,
    aiProvider: tb.disabledProvider("test"),
    lookupCandidates: opts.lookup
  });
  const docType = opts.override || analysis.classification.documentType;
  const sel = opts.template
    ? { ok: true, template: opts.template }
    : tb.selectTemplate({
        documentType: docType,
        source: opts.source || source,
        activeTemplates: []
      });
  const result = tb.applyTemplate({
    analysis,
    extraction,
    template: sel.template,
    source: opts.source || source,
    sourceUrl: opts.sourceUrl || URL,
    documentTypeOverride: opts.override || null,
    corrections: opts.corrections || {},
    mappingHints: opts.mappingHints || {},
    matchResolution: opts.matchResolution || null,
    configurationError: sel.ok ? null : sel.configurationError
  });
  return { analysis, result, f: (k) => result.fields.find((x) => x.key === k) };
}

describe("evidence and states on a readable notification", () => {
  let r;
  beforeAll(async () => {
    r = await preview(chsl.syntheticExtraction(), { sourceUrl: chsl.NOTIFICATION_PDF_URL });
  });

  test("uses the built-in universal template for the classified type", () => {
    expect(r.result.classification.documentType).toBe("NEW_RECRUITMENT");
    expect(r.result.template.ref).toBe("system:NEW_RECRUITMENT");
    expect(r.result.ai).toMatchObject({
      available: false,
      factsSource: "deterministic",
      paid: false
    });
  });

  test("every extracted value carries a page and evidence that is on that page", () => {
    const pages = chsl.syntheticExtraction().pages;
    const extracted = r.result.fields.filter(
      (f) => f.state === "extracted" && f.type !== "list" && f.type !== "table" && f.page
    );
    expect(extracted.length).toBeGreaterThan(10);
    for (const f of extracted) {
      const page = pages.find((p) => p.page_number === f.page);
      expect(page).toBeTruthy();
      expect(
        looseKey(page.text + " " + (page.links || []).map((l) => `${l.anchor} ${l.url}`).join(" "))
      ).toContain(looseKey(f.evidence).slice(0, 25));
    }
    expect(r.f("application_last_date")).toMatchObject({
      value: "30.11.2026",
      page: 1,
      state: "extracted"
    });
    expect(r.f("vacancy_count")).toMatchObject({ value: "1234", page: 2 });
  });

  test("missing values stay null and are not invented", () => {
    expect(r.f("post_name")).toMatchObject({
      state: "missing",
      value: null,
      includeInDraft: false
    });
    expect(r.f("notification_no").value).toBeNull();
  });

  test("required fields are flagged but a draft-ready preview exists", () => {
    expect(r.result.summary.missingRequired).toEqual([]);
    expect(r.result.publicationBlocks.every((b) => b.code === "REQUIRED_FIELD_UNRESOLVED")).toBe(
      true
    );
    expect(r.result.autoPublishAllowed).toBe(false);
    expect(r.result.humanPublishRequired).toBe(true);
  });

  test("activation eligibility on a readable sample", () => {
    expect(tb.activationEligibility(r.result)).toMatchObject({ eligible: true, blockers: [] });
  });

  test("the draft body contains only draft-eligible values", () => {
    const draft = tb.renderTemplateDraft(r.result);
    expect(draft.text).toContain("[Section: Important Dates]");
    expect(draft.text).toContain("30.11.2026");
    expect(draft.text).not.toContain(chsl.BOILERPLATE_SENTINEL);
  });
});

describe("Hindi / Devanagari", () => {
  test("Devanagari text, labels and evidence are preserved", async () => {
    const r = await preview(fx.HINDI_NOTICE());
    expect(r.f("application_last_date")).toMatchObject({ value: "30.11.2026", state: "extracted" });
    expect(r.f("application_last_date").evidence).toMatch(/आवेदन की अंतिम तिथि/);
    expect(r.f("educational_qualification").value).toBe(
      "किसी मान्यता प्राप्त विश्वविद्यालय से स्नातक"
    );
    expect(r.f("application_fee").value).toBe("रु. 100/-");
  });

  test("a Hindi template alias extracts a custom field", async () => {
    const base = tb.systemTemplateFor("NEW_RECRUITMENT");
    const def = JSON.parse(JSON.stringify(base.version.definition));
    def.fields.push({
      key: "total_posts_hi",
      label: "कुल पद",
      type: "number",
      source: "facts",
      sourceKey: "total_posts_hi",
      requirement: "optional",
      requiredGroup: null,
      enabled: true,
      aliases: ["कुल पद"],
      hints: "",
      validation: {}
    });
    const template = {
      ...base,
      ref: "db:1",
      id: 1,
      system: false,
      version: { ...base.version, definition: tb.validateDefinition(def).value }
    };
    const r = await preview(fx.HINDI_NOTICE(), { template });
    expect(r.f("total_posts_hi")).toMatchObject({
      value: "1500",
      page: 1,
      method: "template_alias",
      state: "extracted",
      custom: true
    });
    expect(r.f("total_posts_hi").evidence).toContain("कुल पद");
    expect(tb.renderTemplateDraft(r.result).text).toContain("कुल पद : 1500");
  });
});

describe("conflicting, incorrectly typed and injected values", () => {
  test("two different last dates are conflicting and kept out of the draft", async () => {
    const r = await preview(fx.CONFLICTING_DATES());
    const f = r.f("application_last_date");
    expect(f.state).toBe("conflicting");
    expect(f.includeInDraft).toBe(false);
    expect(r.result.publicationBlocks.map((b) => b.code)).toContain("FIELD_CONFLICT");
    expect(tb.renderTemplateDraft(r.result).text).not.toContain("07.12.2026");
  });

  test("a template alias whose value fails the field rules is uncertain", async () => {
    const base = tb.systemTemplateFor("NEW_RECRUITMENT");
    const def = JSON.parse(JSON.stringify(base.version.definition));
    const vc = def.fields.find((x) => x.key === "vacancy_count");
    vc.validation = { max: 100 };
    const template = {
      ...base,
      ref: "db:2",
      id: 2,
      system: false,
      version: { ...base.version, definition: tb.validateDefinition(def).value }
    };
    const r = await preview(chsl.syntheticExtraction(), {
      template,
      sourceUrl: chsl.NOTIFICATION_PDF_URL
    });
    expect(r.f("vacancy_count")).toMatchObject({ state: "uncertain", includeInDraft: false });
    expect(r.f("vacancy_count").typeErrors).toContain("above_max");
  });

  test("instructions inside the PDF are data: they change no state and set no value", async () => {
    const r = await preview(fx.INJECTION());
    expect(r.f("application_last_date")).toMatchObject({ value: "30.11.2026", state: "extracted" });
    expect(r.result.fields.some((f) => f.state === "verified")).toBe(false);
    expect(JSON.stringify(r.result.fields.map((f) => f.value))).not.toContain("01.01.2030");
    expect(r.f("important_dates").warnings.join(" ")).toMatch(/reads like an instruction/);
    expect(tb.renderTemplateDraft(r.result).text).not.toContain("01.01.2030");
    expect(r.result.autoPublishAllowed).toBe(false);
  });
});

describe("unreliable PDFs", () => {
  test("an empty / scanned PDF is unreliable and has no template until a person sets the type", async () => {
    const r = await preview(fx.EMPTY_SCANNED());
    expect(r.result.extraction.reliable).toBe(false);
    expect(r.result.configurationError).toMatch(/No template applies/);
    expect(r.result.publicationBlocks.map((b) => b.code)).toEqual(
      expect.arrayContaining(["CONFIGURATION_ERROR", "EXTRACTION_UNRELIABLE"])
    );
    const o = await preview(fx.EMPTY_SCANNED(), { override: "NEW_RECRUITMENT" });
    expect(o.result.configurationError).toBeNull();
    expect(o.result.classification).toMatchObject({
      documentType: "NEW_RECRUITMENT",
      overridden: true
    });
    expect(o.result.fields.filter((f) => f.state === "extracted")).toEqual([]);
    expect(o.f("organization").state).toBe("uncertain");
  });

  test("garbled text is unreliable", async () => {
    const r = await preview(fx.GARBLED());
    expect(r.result.extraction.reliable).toBe(false);
    expect(r.result.publicationBlocks.map((b) => b.code)).toContain("EXTRACTION_UNRELIABLE");
  });

  test("values on an OCR page are uncertain, never silently extracted", async () => {
    const r = await preview(fx.OCR_PAGE());
    expect(r.result.extraction.ocrPages).toEqual([1]);
    const f = r.f("application_last_date");
    expect(f).toMatchObject({ value: "30.11.2026", state: "uncertain", includeInDraft: false });
    expect(f.warnings.join(" ")).toMatch(/OCR/);
  });
});

describe("vacancy tables", () => {
  test("a force-wise table keeps rows, columns and validated totals", async () => {
    const r = await preview(fx.VACANCY_TABLE_OK());
    expect(r.result.tables).toHaveLength(1);
    const t = r.result.tables[0];
    expect(t).toMatchObject({ ok: true, grandTotal: 63, rowCount: 2 });
    expect(t.rows.map((x) => x.label)).toEqual(["BSF", "CRPF"]);
    expect(t.rows[0].numbers).toEqual([10, 5, 3, 2, 1, 21]);
    expect(r.f("vacancy_tables").state).toBe("extracted");
  });

  test("a row that does not add up is flagged and its rows are not used as facts", async () => {
    const r = await preview(fx.VACANCY_TABLE_BAD());
    const t = r.result.tables[0];
    expect(t.ok).toBe(false);
    expect(t.issues.map((i) => i.code)).toContain("ROW_SUM_MISMATCH");
    expect(r.f("vacancy_tables").state).toBe("uncertain");
    expect(r.f("post_vacancy").state).toBe("missing");
  });
});

describe("recruitment matching on a stage update", () => {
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

  test("verified identity match proposes the recruitment; it is not associated until a person selects it", async () => {
    const r = await preview(fx.ADMIT_CARD(), { lookup: async () => [cand] });
    expect(r.result.classification.family).toBe("ADMIT_CARD");
    expect(r.result.matching).toMatchObject({
      status: "proposed_match",
      recruitmentId: null,
      proposedRecruitmentId: 41,
      blocksPublication: true
    });
  });

  test("ambiguous candidates leave the association empty and block publication", async () => {
    const r = await preview(fx.ADMIT_CARD(), {
      lookup: async () => [
        { ...cand, advertisement_no: null },
        { ...cand, id: 42, advertisement_no: null }
      ]
    });
    expect(r.result.matching.status).toBe("unresolved");
    expect(r.result.matching.recruitmentId).toBeNull();
    expect(r.result.matching.candidates.length).toBe(2);
    expect(r.result.publicationBlocks.map((b) => b.code)).toContain("RECRUITMENT_MATCH_UNRESOLVED");
  });

  test("no match blocks and never proposes creating a recruitment for a stage update", async () => {
    const r = await preview(fx.ADMIT_CARD(), { lookup: async () => [] });
    expect(r.result.matching).toMatchObject({
      status: "no_match",
      recruitmentId: null,
      blocksPublication: true
    });
  });

  test("the matcher sees PDF-derived identity only", async () => {
    let seen = null;
    await preview(fx.ADMIT_CARD(), {
      lookup: async (notice) => {
        seen = notice;
        return [];
      }
    });
    expect(seen.advertisement_no).toBe("SYN-CGL-07/2026");
    expect(seen.organization).toBe("ssc");
  });
});

describe("human corrections", () => {
  test("verify, set (with evidence check), choose and exception", async () => {
    const corrections = {
      application_last_date: {
        action: "verify",
        verifiedValue: "30.11.2026",
        by: "admin",
        at: "t"
      },
      educational_qualification: {
        action: "set",
        value: "Graduate",
        page: 3,
        evidence: "this text is not on the page",
        by: "admin",
        at: "t"
      },
      fee_payment_mode: {
        action: "exception",
        reason: "not_stated_in_notice",
        note: "No payment mode paragraph",
        by: "admin",
        at: "t"
      }
    };
    const r = await preview(chsl.syntheticExtraction(), {
      sourceUrl: chsl.NOTIFICATION_PDF_URL,
      corrections
    });
    expect(r.f("application_last_date")).toMatchObject({ state: "verified", includeInDraft: true });
    expect(r.f("educational_qualification")).toMatchObject({
      state: "manually_corrected",
      value: "Graduate",
      evidenceOnPage: false,
      method: "manual"
    });
    expect(r.f("educational_qualification").warnings.join(" ")).toMatch(
      /not found in the stated PDF evidence/
    );
    expect(r.f("fee_payment_mode")).toMatchObject({ state: "exception", value: null });
  });

  test("a stale verification does not carry over to a different re-extracted value", async () => {
    const r = await preview(chsl.syntheticExtraction(), {
      sourceUrl: chsl.NOTIFICATION_PDF_URL,
      corrections: {
        application_last_date: {
          action: "verify",
          verifiedValue: "29.11.2026",
          by: "admin",
          at: "t"
        }
      }
    });
    expect(r.f("application_last_date").state).toBe("extracted");
    expect(r.f("application_last_date").warnings.join(" ")).toMatch(/verify again/);
  });

  test("choosing an alternative of a conflicting field verifies that value", async () => {
    const ex = fx.extraction([
      "STAFF SELECTION COMMISSION\nCombined Higher Secondary Level Examination, 2026\nAdvertisement No. SYN-ALT-01/2026\nDates for submission of online applications\nLast date for receipt of online applications : 30.11.2026\nDocument verification starts : 10.03.2027\nDocument verification begins : 17.03.2027"
    ]);
    const base = tb.systemTemplateFor("NEW_RECRUITMENT");
    const def = JSON.parse(JSON.stringify(base.version.definition));
    def.fields.push({
      key: "dv_start_date",
      label: "DV start",
      type: "date",
      source: "facts",
      sourceKey: "dv_start_date",
      requirement: "optional",
      requiredGroup: null,
      enabled: true,
      aliases: ["Document verification starts", "Document verification begins"],
      hints: "",
      validation: {}
    });
    const template = {
      ...base,
      ref: "db:3",
      id: 3,
      system: false,
      version: { ...base.version, definition: tb.validateDefinition(def).value }
    };
    const first = await preview(ex, { template });
    const f = first.f("dv_start_date");
    expect(f.state).toBe("conflicting");
    expect(f.includeInDraft).toBe(false);
    const idx = f.alternatives.findIndex((a) => a.value === "17.03.2027");
    expect(idx).toBeGreaterThanOrEqual(0);
    const second = await preview(ex, {
      template,
      corrections: {
        dv_start_date: {
          action: "choose",
          alternativeIndex: idx,
          verifiedValue: "17.03.2027",
          by: "admin",
          at: "t"
        }
      }
    });
    expect(second.f("dv_start_date")).toMatchObject({
      state: "verified",
      value: "17.03.2027",
      includeInDraft: true
    });
  });

  test("a run-scoped label mapping finds a value the template missed", async () => {
    const ex = fx.extraction([
      "STAFF SELECTION COMMISSION\nCombined Higher Secondary Level Examination, 2026\nAdvertisement No. SYN-MAP-01/2026\nDates for submission of online applications\nLast date for receipt of online applications : 30.11.2026\nTier-I CBT schedule : 15.01.2027"
    ]);
    const before = await preview(ex);
    expect(before.f("exam_date").state).toBe("missing");
    const after = await preview(ex, { mappingHints: { exam_date: ["Tier-I CBT schedule"] } });
    expect(after.f("exam_date")).toMatchObject({
      state: "extracted",
      value: "15.01.2027",
      method: "template_alias"
    });
  });
});

describe("table header text is not a field value", () => {
  test("a scalar value spanning table cells is uncertain and kept out of the draft", async () => {
    const ex = fx.extraction([
      "STAFF SELECTION COMMISSION\nCombined Higher Secondary Level Examination, 2026\nDates for submission of online applications\nLast date for receipt of online applications : 30.11.2026\nName of the Post : Pay Level UR SC ST | Colour Blind"
    ]);
    const r = await preview(ex);
    expect(r.f("post_name")).toMatchObject({ state: "uncertain", includeInDraft: false });
    expect(r.f("post_name").warnings.join(" ")).toMatch(/table cells/);
  });
});

describe("source trust", () => {
  test("an unauthorized source URL is not used to ground URL facts", async () => {
    const untrusted = tb.resolveSourceIdentity({
      sourceUrl: "https://ssc-results.example/notice.pdf",
      monitoredSites: SITES
    });
    const r = await preview(chsl.syntheticExtraction(), {
      source: untrusted,
      sourceUrl: "https://ssc-results.example/notice.pdf"
    });
    expect(r.result.source.authorized).toBe(false);
    expect(r.f("official_source_url").state).toBe("unverified");
    expect(r.f("official_source_url").includeInDraft).toBe(false);
    expect(tb.renderTemplateDraft(r.result).text).not.toContain("ssc-results.example");
  });
});
