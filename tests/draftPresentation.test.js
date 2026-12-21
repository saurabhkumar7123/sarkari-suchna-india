"use strict";

/**
 * Draft presentation layer: verified extraction facts → lifecycle-aware reader-facing draft.
 * Extraction output is only read; the draft text is the one contract the Generator preview
 * and the public page both render. Synthetic fixtures only ("Example Board" is fictional).
 */

const fs = require("fs");
const path = require("path");
const tb = require("../server/lib/recruitment/templateBuilder");
const dp = require("../server/lib/recruitment/draftPresentation");
const fx = require("./fixtures/templates/templateBuilderFixtures");
const chsl = require("./fixtures/templates/sscChslSyntheticNotification");
const { buildDynamicSections } = require("../generator/builders/sectionBuilder");
const { parseSectionsFromText } = require("../generator/parse/sectionParse");
const { parseLineBlocks } = require("../generator/lib/listBlocks");
const { parseTableContent } = require("../generator/lib/csvGridParser");
const { parseDateToIso } = require("../server/lib/recruitment/documentIntelligence/dates");
const { NOT_EXTRACTED } = require("../server/lib/recruitment/documentIntelligence/draftRenderer");
const { LIFECYCLE_TEMPLATES } = require("../server/lib/recruitment/documentIntelligence/publicTemplates");
const { buildCanonicalVerifiedFacts } = require("../server/lib/recruitment/documentIntelligence/canonicalFacts");
const { mergeStructuredPublisherDocuments, sectionIdentityKey } = require("../server/lib/recruitment/preparationPipeline/structuredNormalizeMerge");

const SITES = [{ id: 3, name: "Staff Selection Commission", url: "https://ssc.gov.in/" }];
const URL = "https://ssc.gov.in/notice.pdf";

async function preview(extraction, sourceUrl = URL) {
  const src = tb.resolveSourceIdentity({ sourceUrl, monitoredSites: SITES });
  const analysis = await tb.analyzeForTemplate({ extraction, source: src, sourceUrl, aiProvider: tb.disabledProvider("test") });
  const sel = tb.selectTemplate({ documentType: analysis.classification.documentType, source: src, activeTemplates: [] });
  return tb.applyTemplate({
    analysis,
    extraction,
    template: sel.template,
    source: src,
    sourceUrl,
    corrections: {},
    mappingHints: {},
    matchResolution: null,
    configurationError: sel.ok ? null : sel.configurationError
  });
}

const clone = (x) => JSON.parse(JSON.stringify(x));
const titles = (model) => model.sections.map((s) => s.title);
const sectionOf = (model, key) => model.sections.find((s) => s.key === key);
const rowsOf = (model, key) => (sectionOf(model, key) ? sectionOf(model, key).blocks.filter((b) => b.type === "rows").flatMap((b) => b.rows) : []);
const htmlTitles = (html) => [...html.matchAll(/<h2 class="section-title">\s*([\s\S]*?)\s*<span/g)].map((m) => m[1].trim());

function present(facts, extra = {}) {
  const model = dp.buildDraftPresentation({ documentType: "NEW_RECRUITMENT", identity: { organization: { value: "Example Board", displayName: "Example Board" } }, verifiedFacts: facts, ...extra });
  const { text } = dp.serializePresentation(model);
  return { model, text, html: buildDynamicSections(text) };
}

describe("extraction output is only read", () => {
  let result;
  beforeAll(async () => {
    result = await preview(chsl.syntheticExtraction(), chsl.NOTIFICATION_PDF_URL);
  });

  test("presenting a draft does not modify the extraction result, its fields or the templates", () => {
    const before = clone(result);
    const templatesBefore = JSON.stringify(LIFECYCLE_TEMPLATES);
    const systemBefore = JSON.stringify(tb.systemTemplateFor("NEW_RECRUITMENT"));
    const legacyBefore = tb.renderTemplateDraft(result).text;
    dp.presentTemplateResult(result);
    expect(clone(result)).toEqual(before);
    expect(JSON.stringify(LIFECYCLE_TEMPLATES)).toBe(templatesBefore);
    expect(JSON.stringify(tb.systemTemplateFor("NEW_RECRUITMENT"))).toBe(systemBefore);
    expect(tb.renderTemplateDraft(result).text).toBe(legacyBefore);
    const f = (k) => result.fields.find((x) => x.key === k);
    expect(f("application_last_date")).toMatchObject({ value: "30.11.2026", state: "extracted" });
    expect(f("vacancy_count").value).toBe("1234");
  });

  test("extraction field identifiers stay the template keys; only display labels change", () => {
    const { presentation } = dp.presentTemplateResult(result);
    const dates = rowsOf(presentation, "important_dates");
    expect(dates.find((r) => r.field === "application_last_date")).toMatchObject({ label: "Online Apply Last Date", raw: "30.11.2026" });
    const keys = new Set(result.fields.map((x) => x.sourceKey || x.key));
    for (const r of dates) expect(keys.has(r.field)).toBe(true);
  });

  test("Template Builder draft creation uses the presentation layer", () => {
    const src = fs.readFileSync(path.join(__dirname, "../server/services/templateBuilder.service.js"), "utf8");
    const body = src.slice(src.indexOf("function buildDraftPayload"), src.indexOf("async function createDraftFromRun"));
    expect(body).toMatch(/presentTemplateResult\(result[,)]/);
    expect(body).not.toMatch(/renderTemplateDraft\(/);
  });
});

describe("display labels and dates never change the underlying facts", () => {
  test("every formatted date parses back to the extracted date", async () => {
    const result = await preview(chsl.syntheticExtraction(), chsl.NOTIFICATION_PDF_URL);
    const input = dp.presentationInputFromTemplateResult(result);
    const { presentation } = dp.presentTemplateResult(result);
    for (const row of rowsOf(presentation, "important_dates")) {
      const fact = input.verifiedFacts[row.field];
      if (!fact || !fact.value) continue;
      const want = dp.formatDatesInText(fact.value).isos;
      expect(dp.formatDatesInText(row.value).isos).toEqual(want);
      expect(want.length).toBeGreaterThan(0);
    }
    expect(input.verifiedFacts.application_last_date.value).toBe("30.11.2026");
  });

  test("date formatting is display-only and never invents or shifts a date", () => {
    expect(dp.formatDatesInText("15.10.2026").text).toBe("15 October 2026");
    expect(parseDateToIso("15 October 2026")).toBe(parseDateToIso("15.10.2026"));
    expect(dp.formatDatesInText("05.12.2026 to 06.12.2026").text).toBe("5 December 2026 to 6 December 2026");
    expect(dp.formatDatesInText("20.01.2027 (Tentative)").text).toBe("20 January 2027 (Tentative)");
    expect(dp.formatDatesInText("01.12.25").text).toBe("01.12.25");
    expect(dp.formatDatesInText("31.02.2026")).toMatchObject({ text: "31.02.2026", invalid: ["31.02.2026"] });
    expect(dp.formatDatesInText("To be notified later").text).toBe("To be notified later");
    expect(dp.formatDatesInText("").text).toBe("");
  });

  test("an invalid date is shown as printed and flagged", () => {
    const { model } = present({ application_last_date: { value: "31.02.2026" } });
    expect(rowsOf(model, "important_dates")[0]).toMatchObject({ label: "Online Apply Last Date", value: "31.02.2026" });
    expect(model.reviewNotes.map((n) => n.code)).toContain("INVALID_DATE");
  });

  test("published text with the new labels still yields the same canonical facts", () => {
    const grounded = {
      application_start_date: { value: "01.11.2026", page: 1, evidence: "start 01.11.2026" },
      application_last_date: { value: "30.11.2026", page: 1, evidence: "last 30.11.2026" },
      vacancy_count: { value: "1234", page: 2, evidence: "Total 1234" }
    };
    const { text } = present(grounded);
    const unchanged = buildCanonicalVerifiedFacts({ groundedFacts: grounded, publishedText: text });
    expect(unchanged.facts.application_last_date).toMatchObject({ value: "30.11.2026", sourceVerified: true, humanEdited: false });
    expect(unchanged.facts.application_start_date).toMatchObject({ value: "01.11.2026", sourceVerified: true });
    const edited = buildCanonicalVerifiedFacts({ groundedFacts: grounded, publishedText: text.replace("Online Apply Last Date : 30 November 2026", "Online Apply Last Date : 7 December 2026") });
    expect(edited.facts.application_last_date).toMatchObject({ value: "7 December 2026", humanEdited: true });
  });
});

describe("section order and content types", () => {
  let p;
  beforeAll(async () => {
    p = dp.presentTemplateResult(await preview(chsl.syntheticExtraction(), chsl.NOTIFICATION_PDF_URL));
  });

  test("a notification follows the reader order and shows only supported sections", () => {
    expect(p.presentation.stage).toBe("NEW_RECRUITMENT");
    expect(titles(p.presentation)).toEqual([
      "Short Information",
      "Important Dates",
      "Application Fee",
      "Age Limit",
      "Vacancy Details",
      "Eligibility Criteria",
      "Salary",
      "Mode of Selection",
      "Important Links",
      "Important Questions"
    ]);
    expect(titles(p.presentation)).not.toContain("How to Fill Form");
  });

  test("each section uses the expected block type", () => {
    const types = (key) => sectionOf(p.presentation, key).blocks.map((b) => b.type);
    expect(types("short_information")).toEqual(["paragraph", "rows"]);
    expect(types("important_dates")).toEqual(["rows"]);
    expect(types("eligibility")).toEqual(["list"]);
    expect(types("important_links")).toEqual(["links"]);
    expect(types("faq")).toEqual(["qa"]);
  });

  test("Important Dates use canonical labels in a fixed order", () => {
    expect(rowsOf(p.presentation, "important_dates").map((r) => `${r.label} : ${r.value}`)).toEqual([
      "Notification Date : 1 November 2026",
      "Online Apply Start Date : 1 November 2026",
      "Online Apply Last Date : 30 November 2026",
      "Last Date For Fee Payment : 1 December 2026",
      "Correction Window : 5 December 2026 to 6 December 2026",
      "Exam Date : 15 January 2027"
    ]);
  });

  test("Short Information is a concise stage paragraph with cleaned text", () => {
    const para = sectionOf(p.presentation, "short_information").blocks[0].text;
    expect(para).toBe(
      "Staff Selection Commission has released a recruitment notification for Combined Higher Secondary (10+2) Level Examination, 2026. A total of 1234 posts are notified. Applications can be submitted from 1 November 2026 to 30 November 2026."
    );
    const { model } = present({ recruitment_title: { value: "Example&amp;amp;nbsp;Driver &amp;amp; Clerk Recruitment 2026 <br/>" } });
    expect(sectionOf(model, "short_information").blocks[0].text).toBe("Example Board has released a recruitment notification for Example Driver & Clerk Recruitment 2026.");
  });

  test("FAQ answers match the canonical facts shown in the draft", () => {
    const qa = sectionOf(p.presentation, "faq").blocks[0].items;
    const last = qa.find((q) => q.fields.includes("application_last_date"));
    expect(last.answer).toBe(rowsOf(p.presentation, "important_dates").find((r) => r.field === "application_last_date").value);
    expect(qa.every((q) => q.question && q.answer)).toBe(true);
  });

  test("fees list categories as rows and payment methods as a separate list", () => {
    const { model, html } = present({
      application_fee: { value: "Rs. 100/-" },
      category_fee: [
        { label: "General / OBC / EWS", value: "Rs. 100/-" },
        { label: "SC / ST / Female", value: "Exempted" }
      ],
      fee_payment_mode: { value: "Debit Card, Credit Card, Net Banking; UPI" }
    });
    expect(sectionOf(model, "application_fee").blocks.map((b) => b.type)).toEqual(["rows", "heading", "list"]);
    expect(rowsOf(model, "application_fee").map((r) => r.value)).toEqual(["Rs. 100/-", "Exempted"]);
    expect(sectionOf(model, "application_fee").blocks[2].items).toEqual(["Debit Card", "Credit Card", "Net Banking", "UPI"]);
    expect(html).toContain('<strong class="rt-bold">Payment Methods</strong>');
    expect(html).toContain("<li>Net Banking</li>");
  });

  test("how to apply and selection stages render as ordered lists", () => {
    const { model, text, html } = present({
      how_to_apply: { value: "Register on the portal. Fill in the application form. Upload the documents." },
      selection_process: { value: "(i) Written Exam (ii) Physical Efficiency Test (iii) Document Verification" },
      application_last_date: { value: "30.11.2026" },
      apply_online_url: { value: "https://example.gov.in/apply" }
    });
    expect(sectionOf(model, "how_to_apply").blocks[0]).toEqual({
      type: "steps",
      items: [
        "Register on the portal.",
        "Fill in the application form.",
        "Upload the documents.",
        "Apply through the Apply Online link under Important Links on or before 30 November 2026."
      ]
    });
    expect(sectionOf(model, "selection_process").blocks[0]).toEqual({ type: "steps", items: ["Written Exam", "Physical Efficiency Test", "Document Verification"] });
    expect(text).toContain("[Section: Mode of Selection]\n[list]\n1. Written Exam\n2. Physical Efficiency Test\n3. Document Verification\n[/list]");
    expect(html).toContain('<ol class="content-list content-list--ordered"><li>Written Exam</li><li>Physical Efficiency Test</li><li>Document Verification</li></ol>');
  });

  test("selection prose that is not an explicit list stays a paragraph", () => {
    const { model } = present({ selection_process: { value: "The examination will be conducted in two tiers, Tier-I and Tier-II." } });
    expect(sectionOf(model, "selection_process").blocks[0].type).toBe("paragraph");
  });
});

describe("missing and conflicting data", () => {
  test("conflicting dates are withheld, marked in the draft and flagged", async () => {
    const r = await preview(fx.CONFLICTING_DATES());
    const p = dp.presentTemplateResult(r);
    expect(p.text).not.toMatch(/07\.12\.2026|7 December 2026|30\.11\.2026|30 November 2026/);
    expect(rowsOf(p.presentation, "important_dates")).toEqual([expect.objectContaining({ label: "Online Apply Last Date", value: NOT_EXTRACTED, withheld: "conflicting" })]);
    expect(p.reviewNotes.map((n) => n.code)).toEqual(expect.arrayContaining(["FIELD_CONFLICTING"]));
  });

  test("required sections show the placeholder; optional ones are omitted", () => {
    const { model, text } = present({});
    for (const key of ["important_dates", "application_fee", "age_limit", "vacancy_details", "eligibility"]) {
      expect(sectionOf(model, key)).toMatchObject({ placeholder: true });
    }
    for (const key of ["salary", "how_to_apply", "documents_required", "faq"]) expect(sectionOf(model, key)).toBeUndefined();
    expect(text).toContain(`Important Dates : ${NOT_EXTRACTED}`);
    expect(model.reviewNotes.filter((n) => n.code === "NOT_EXTRACTED").length).toBeGreaterThanOrEqual(5);
  });

  test("no sample or inferred date is used when a date is missing", () => {
    const { model, text } = present({ exam_date: { value: "15.01.2027" } });
    expect(rowsOf(model, "important_dates").map((r) => r.field)).toEqual(["exam_date"]);
    expect(text).not.toMatch(/Online Apply Last Date/);
    expect(sectionOf(model, "short_information").blocks[0].text).not.toMatch(/last date|submitted/i);
  });
});

describe("vacancy and eligibility tables keep their structure", () => {
  test("a validated force-wise table renders as a table with its total row", async () => {
    const p = dp.presentTemplateResult(await preview(fx.VACANCY_TABLE_OK()));
    const table = sectionOf(p.presentation, "vacancy_details").blocks.find((b) => b.type === "table");
    expect(table.rows).toEqual([
      ["Force", "UR", "OBC", "SC", "ST", "EWS", "Total"],
      ["BSF", "10", "5", "3", "2", "1", "21"],
      ["CRPF", "20", "10", "6", "4", "2", "42"],
      ["Total", "30", "15", "9", "6", "3", "63"]
    ]);
    // The same rows exist as list facts; they are not repeated under the table.
    expect(sectionOf(p.presentation, "vacancy_details").blocks.filter((b) => b.type === "table")).toHaveLength(1);
    const html = buildDynamicSections(p.text);
    expect(html).toMatch(/<th>Force<\/th><th>UR<\/th>[\s\S]*<td>BSF<\/td><td>10<\/td>[\s\S]*<td>Total<\/td><td>30<\/td>/);
    expect(html).toContain('class="table-responsive');
  });

  test("a table that failed its checks is not shown and is flagged", async () => {
    const p = dp.presentTemplateResult(await preview(fx.VACANCY_TABLE_BAD()));
    expect(sectionOf(p.presentation, "vacancy_details").blocks.some((b) => b.type === "table")).toBe(false);
    expect(p.reviewNotes.some((n) => n.field === "vacancy_tables")).toBe(true);
  });

  test("grouped (Male / Female) tables keep a two-level header", () => {
    const view = {
      page: 2,
      header: "Force Male SC ST OBC EWS UR Female SC ST OBC EWS UR Total",
      categories: ["SC", "ST", "OBC", "EWS", "UR", "SC", "ST", "OBC", "EWS", "UR"],
      rows: [{ label: "BSF", numbers: [10, 7, 20, 5, 30, 72, 2, 1, 4, 1, 6, 14, 86], evidence: "BSF row" }],
      totalRow: { numbers: [10, 7, 20, 5, 30, 72, 2, 1, 4, 1, 6, 14, 86], evidence: "Total row" },
      ok: true
    };
    const { model, html } = present({}, { vacancyTables: [view] });
    const table = sectionOf(model, "vacancy_details").blocks.find((b) => b.type === "table");
    expect(table.headerRows).toBe(2);
    expect(html).toMatch(/<th rowspan="2">Force<\/th><th colspan="6">Male<\/th><th colspan="6">Female<\/th><th rowspan="2">Grand Total<\/th>/);
    expect(html).toMatch(/<td>SC<\/td><td>ST<\/td><td>OBC<\/td><td>EWS<\/td><td>UR<\/td><td>Total<\/td><td>SC<\/td>/);
    expect(html).toContain("<td>BSF</td><td>10</td><td>7</td><td>20</td>");
  });

  test("a grouped table without group names is not guessed", () => {
    const view = {
      page: 3,
      header: "Post SC ST OBC EWS UR SC ST OBC EWS UR",
      categories: ["SC", "ST", "OBC", "EWS", "UR", "SC", "ST", "OBC", "EWS", "UR"],
      rows: [{ label: "Clerk", numbers: [1, 1, 1, 1, 1, 5, 1, 1, 1, 1, 1, 5, 10] }],
      totalRow: { numbers: [1, 1, 1, 1, 1, 5, 1, 1, 1, 1, 1, 5, 10] },
      ok: true
    };
    const { model } = present({}, { vacancyTables: [view] });
    expect(sectionOf(model, "vacancy_details").placeholder).toBe(true);
    expect(model.reviewNotes.map((n) => n.code)).toContain("VACANCY_TABLE_NOT_SHOWN");
  });

  test("post-wise eligibility stays one row per post, commas included", () => {
    const { model, text, html } = present({
      educational_qualification: { value: "Graduation from a recognised university." },
      post_eligibility: [
        { label: "Constable", value: "10th pass, from a recognised board" },
        { label: "Driver", value: '12th pass with "LMV" licence' }
      ]
    });
    const blocks = sectionOf(model, "eligibility").blocks;
    expect(blocks.map((b) => b.type)).toEqual(["list", "table"]);
    expect(blocks[1].rows).toEqual([
      ["Post Name", "Eligibility"],
      ["Constable", "10th pass, from a recognised board"],
      ["Driver", '12th pass with "LMV" licence']
    ]);
    const tableBody = text.split("---table---\n")[1].split("\n---endtable---")[0];
    expect(parseTableContent(tableBody).rows).toEqual(blocks[1].rows);
    expect(html).toContain("<td>10th pass, from a recognised board</td>");
    expect(html).toContain("<td>12th pass with &quot;LMV&quot; licence</td>");
  });

  test("table cells that look like merge markers are not merged", () => {
    const { model, html } = present({ post_eligibility: [{ label: "Clerk", value: "Graduate" }, { label: "Peon", value: "-" }] });
    expect(sectionOf(model, "eligibility").blocks[0].rows[2]).toEqual(["Peon", "-"]);
    expect(html).toContain("<td>Peon</td><td>–</td>");
    expect(html).not.toContain('rowspan="2">Graduate');
  });
});

describe("links and HTML are rendered safely", () => {
  test("only valid http(s) links are listed, with descriptive labels and a Click Here action", () => {
    const { model, html } = present({
      apply_online_url: { value: "https://example.gov.in/apply" },
      notification_url: { value: "https://example.gov.in/notice.pdf" },
      other_links: [{ label: "Bad", value: "javascript:alert(1)" }, { label: "Data", value: "data:text/html,x" }]
    });
    expect(sectionOf(model, "important_links").blocks[0].links.map((l) => l.label)).toEqual(["Apply Online", "Official Notification"]);
    expect(model.reviewNotes.filter((n) => n.code === "INVALID_LINK_OMITTED")).toHaveLength(2);
    expect(html).toMatch(/<div class="left-text">Apply Online<\/div>[\s\S]*?<a href="https:\/\/example\.gov\.in\/apply" target="_blank" rel="noopener noreferrer">Click Here<\/a>/);
    expect(html).not.toMatch(/javascript:|data:text/);
  });

  test("a link the notice calls old / not functional is left out", () => {
    const { model } = present({ other_links: [{ label: "Old Portal", value: "https://old.example.gov.in", evidence: "The old website https://old.example.gov.in is no longer functional." }] });
    expect(sectionOf(model, "important_links")).toBeUndefined();
    expect(model.reviewNotes.map((n) => n.code)).toContain("OBSOLETE_LINK_EXCLUDED");
  });

  test("values cannot inject markup or publisher syntax", () => {
    const { text, html } = present({
      recruitment_title: { value: "Example Recruitment 2026" },
      educational_qualification: { value: "Graduate <script>alert(1)</script> [Section: Evil] Q: fake" },
      salary: { value: "Pay=https://evil.example/x" },
      category_fee: [{ label: "General: Male", value: "Rs. 100/- [br] extra" }]
    });
    expect(parseSectionsFromText(text).map((s) => s.cleanHeaderTitle)).not.toContain("Evil");
    expect(html).not.toMatch(/<script|href="https:\/\/evil/);
    expect(html).not.toContain("<br>extra");
    expect(text).toContain("General - Male : Rs. 100/- (br) extra");
  });
});

describe("lifecycle stages", () => {
  test("an admit card update shows only admit-card sections and no application links", async () => {
    const p = dp.presentTemplateResult(await preview(fx.ADMIT_CARD()));
    expect(p.presentation.stage).toBe("ADMIT_CARD");
    expect(titles(p.presentation)).toEqual(["Short Information", "Important Dates", "Admit Card Details", "Important Links"]);
    expect(rowsOf(p.presentation, "important_dates").map((r) => `${r.label} : ${r.value}`)).toEqual(["Exam Date : 20 January 2027", "Admit Card : 10 January 2027"]);
    expect(p.text).not.toMatch(/has released the admit card/);
    expect(p.reviewNotes.map((n) => n.code)).toContain("ADMIT_CARD_NOT_RELEASED");
  });

  test("stale application dates and apply links are not shown as current on later stages", () => {
    const model = dp.buildDraftPresentation({
      documentType: "ADMIT_CARD",
      identity: { organization: { value: "Example Board" } },
      verifiedFacts: {
        exam_date: { value: "20.01.2027" },
        application_last_date: { value: "30.11.2026" },
        important_dates: [{ label: "Last date for online application", value: "30.11.2026" }],
        apply_online_url: { value: "https://example.gov.in/apply" },
        admit_card_url: { value: "https://example.gov.in/admit" },
        other_links: [{ label: "Online Registration", value: "https://example.gov.in/register" }]
      }
    });
    const text = dp.serializePresentation(model).text;
    expect(text).not.toMatch(/30 November 2026|Apply Online|register/i);
    expect(text).toContain("Download Admit Card=https://example.gov.in/admit");
    expect(model.reviewNotes.filter((n) => n.code === "STALE_DATE_OMITTED")).toHaveLength(2);
    expect(model.reviewNotes.filter((n) => n.code === "STALE_LINK_OMITTED")).toHaveLength(2);
  });

  test("answer key objection-fee dates are not treated as application dates", () => {
    const model = dp.buildDraftPresentation({
      documentType: "ANSWER_KEY",
      verifiedFacts: { important_dates: [{ label: "Last date for payment of objection fee", value: "12.02.2027" }] }
    });
    expect(rowsOf(model, "important_dates").map((r) => r.value)).toEqual(["12 February 2027"]);
  });

  test("result stages never get vacancy, fee or application sections", () => {
    const model = dp.buildDraftPresentation({
      documentType: "RESULT",
      verifiedFacts: { result_date: { value: "01.03.2027" }, application_fee: { value: "Rs. 100/-" }, vacancy_count: { value: "50" }, cutoff: { value: "UR 120" } }
    });
    expect(model.stage).toBe("RESULT");
    expect(titles(model)).toEqual(["Short Information", "Important Dates", "Result Details"]);
  });

  test("a corrigendum lists revised values under the sections they change", () => {
    const model = dp.buildDraftPresentation({
      documentType: "CORRIGENDUM",
      identity: { organization: { value: "Example Board" } },
      verifiedFacts: {
        corrections: [
          { field: "application_last_date", label: "Last date for online application", old_value: "30.11.2026", new_value: "07.12.2026", page: 1 },
          { field: "selection_process", label: "Selection Process", new_value: "Written Exam followed by Interview", page: 2 }
        ]
      }
    });
    expect(titles(model)).toEqual(["Short Information", "Important Dates", "Mode of Selection", "Important Instructions"]);
    expect(rowsOf(model, "important_dates")[0]).toMatchObject({ value: "7 December 2026", field: "application_last_date" });
    expect(sectionOf(model, "important_instructions").blocks[0].items[0]).toBe("Last date for online application: 30 November 2026 → 7 December 2026 (page 1)");
  });

  test("a later update merges into the existing page sections instead of adding new ones", () => {
    const notification = present({ selection_process: { value: "Written Exam" }, how_to_apply: { value: "Apply online." } }).text;
    expect(sectionIdentityKey("Mode of Selection")).toBe("selection_process");
    expect(sectionIdentityKey("How to Fill Form")).toBe("how_to_apply");
    expect(sectionIdentityKey("Eligibility Criteria")).toBe("eligibility");
    const update = dp.serializePresentation(
      dp.buildDraftPresentation({
        documentType: "CORRIGENDUM",
        verifiedFacts: { corrections: [{ field: "selection_process", label: "Selection Process", new_value: "Written Exam and Interview", page: 1 }] }
      })
    ).text;
    const merged = mergeStructuredPublisherDocuments(notification, update, { eventType: "corrigendum" }).text;
    const selectionSections = parseSectionsFromText(merged).filter((s) => sectionIdentityKey(s.cleanHeaderTitle) === "selection_process");
    expect(selectionSections).toHaveLength(1);
  });

  test("the presentation never creates or changes a recruitment association", async () => {
    const r = await preview(fx.ADMIT_CARD());
    const before = clone(r.matching);
    const p = dp.presentTemplateResult(r);
    expect(r.matching).toEqual(before);
    expect(JSON.stringify(p.presentation)).not.toMatch(/recruitmentId|createRecruitment/);
  });
});

describe("one presentation contract for draft and preview", () => {
  test("the draft text renders through the preview / publish section builder in model order", async () => {
    const p = dp.presentTemplateResult(await preview(chsl.syntheticExtraction(), chsl.NOTIFICATION_PDF_URL));
    expect(dp.serializePresentation(p.presentation).text).toBe(p.text);
    expect(htmlTitles(buildDynamicSections(p.text))).toEqual(titles(p.presentation));
  });

  test("numbered [list] items are an ordered list; other lists are unchanged", () => {
    expect(parseLineBlocks(["[list]", "1. A", "2. B", "[/list]"])).toEqual([{ type: "list", items: ["A", "B"], ordered: true }]);
    expect(parseLineBlocks(["[list]", "1. A", "3. B", "[/list]"])).toEqual([{ type: "list", items: ["1. A", "3. B"] }]);
    expect(parseLineBlocks(["[list]", "Written Exam", "Interview", "[/list]"])).toEqual([{ type: "list", items: ["Written Exam", "Interview"] }]);
  });

  test("fully quoted CSV tables keep commas inside cells; unquoted tables parse as before", () => {
    expect(parseTableContent('"Post","Pay"\n"Clerk","Rs. 19,900-63,200"').rows).toEqual([
      ["Post", "Pay"],
      ["Clerk", "Rs. 19,900-63,200"]
    ]);
    expect(parseTableContent("Post,Posts\nClerk,10").rows).toEqual([
      ["Post", "Posts"],
      ["Clerk", "10"]
    ]);
  });

  test("the page's JobPosting validThrough keeps the formatted last date on the same calendar day", () => {
    const { buildJobTemplateVariables } = require("../server/utils/templatePlaceholders");
    const { text } = present({ application_last_date: { value: "30.11.2026" } });
    const vars = buildJobTemplateVariables({ title: "Example Recruitment 2026", text, slug: "example-recruitment-2026", now: new Date("2026-10-19T00:00:00Z") });
    const schema = JSON.parse(vars.STRUCTURED_DATA_SCHEMA);
    const posting = (schema["@graph"] || []).find((node) => node["@type"] === "JobPosting");
    expect(posting.validThrough).toBe("2026-11-30");
    expect(posting.hiringOrganization.name).not.toMatch(/Sarkari Suchna India/i);
  });

  test("every stage template maps to a presentation stage with a section order", () => {
    for (const key of Object.keys(LIFECYCLE_TEMPLATES)) {
      expect(dp.sectionOrder(key)[0]).toBe("short_information");
      expect(dp.sectionOrder(key)).toContain("important_links");
    }
    expect(dp.stageForDocumentType("UNKNOWN")).toBe("GENERIC_UPDATE");
  });
});
