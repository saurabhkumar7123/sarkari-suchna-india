"use strict";

/**
 * Section Editor ↔ draft presentation format: [list] blocks, [b] headings, quoted tables.
 * Load → parse into editor sections → edit → save (compile) → reopen → render (Generator).
 * Synthetic fixtures only ("Example Board" is fictional).
 */

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const M = require("../server/utils/sectionEditorModel");
const dp = require("../server/lib/recruitment/draftPresentation");
const { buildDynamicSections } = require("../generator/builders/sectionBuilder");

const ROOT = path.join(__dirname, "..");

function presentedDraft() {
  const model = dp.buildDraftPresentation({
    documentType: "NEW_RECRUITMENT",
    identity: { organization: { value: "Example Board", displayName: "Example Board" } },
    sourcePdfUrl: "https://example.gov.in/notice.pdf",
    verifiedFacts: {
      recruitment_title: { value: "Example Board Clerk Recruitment 2026" },
      application_start_date: { value: "01.11.2026" },
      application_last_date: { value: "30.11.2026" },
      application_fee: { value: "Rs. 100/-" },
      category_fee: [
        { label: "General / OBC / EWS", value: "Rs. 100/-" },
        { label: "SC / ST / Female", value: "Exempted" }
      ],
      fee_payment_mode: { value: "Debit Card, Credit Card, Net Banking; UPI" },
      age_relaxation: { value: "SC/ST: 5 years; OBC: 3 years; PwBD: 10 years" },
      educational_qualification: { value: "Bachelor's degree in Engineering, Science, or Arts from a recognised university: see notice." },
      eligibility: { value: "Candidates must be citizens of India." },
      post_eligibility: [
        { label: "Clerk", value: "Graduate, with typing" },
        { label: "Driver", value: "10th pass" }
      ],
      salary: { value: "Pay Level 4: Rs. 25,500 - 81,100" },
      how_to_apply: { value: "Register on the portal. Fill in the application form. Upload the documents." },
      documents_required: [{ value: "Photo" }, { value: "Signature" }],
      selection_process: { value: "(i) Written Exam (ii) Physical Efficiency Test (iii) Document Verification" },
      exam_details: { value: "Objective type, 100 questions." },
      apply_online_url: { value: "https://example.gov.in/apply" },
      vacancy_count: { value: "120" }
    }
  });
  return dp.serializePresentation(model).text;
}

const open = (text) => M.parseTextToEditorSections(M.normalizeEditorText(text));
const save = (sections) => M.normalizeEditorText(M.compileEditorSectionsToText(JSON.parse(JSON.stringify(sections))));
const byName = (sections, name) => sections.find((s) => s.name === name);
const html = (text) => buildDynamicSections(text);
const listHtml = (out, items, ordered) =>
  `<${ordered ? 'ol class="content-list content-list--ordered"' : 'ul class="content-list"'}>${items.map((i) => `<li>${i}</li>`).join("")}</${ordered ? "ol" : "ul"}>`;

describe("draft presentation text opens in the Section Editor without changes", () => {
  const text = presentedDraft();

  test("every section opens visually and saves back byte-for-byte", () => {
    const sections = open(text);
    expect(sections.length).toBeGreaterThan(8);
    for (const sec of sections) expect({ name: sec.name, safe: sec.editorSafe, reason: sec.unsafeReason }).toEqual({ name: sec.name, safe: true, reason: "" });
    expect(save(sections)).toBe(M.normalizeEditorText(text));
    expect(M.analyzeVisualEditorSafety(text)).toMatchObject({ safe: true, unsafeCount: 0 });
  });

  test("[list] sections become list editors with distinct items in order; numbered ones stay ordered", () => {
    const sections = open(text);
    const steps = byName(sections, "How to Fill Form");
    expect(steps.contentType).toBe(M.CONTENT_TYPES.LIST);
    expect(steps.payload.explicit).toBe(true);
    expect(steps.payload.items).toEqual([
      { text: "Register on the portal.", ordered: true },
      { text: "Fill in the application form.", ordered: true },
      { text: "Upload the documents.", ordered: true },
      { text: "Apply through the Apply Online link under Important Links on or before 30 November 2026.", ordered: true }
    ]);
    const docs = byName(sections, "Documents Required");
    expect(docs.payload).toEqual({ explicit: true, items: [{ text: "Photo", ordered: false }, { text: "Signature", ordered: false }] });
  });

  test("a list mixed with rows, a bold heading or a table becomes ordered blocks, nothing moved", () => {
    const sections = open(text);
    const selection = byName(sections, "Mode of Selection");
    expect(selection.contentType).toBe(M.CONTENT_TYPES.BLOCKS);
    expect(selection.payload.blocks.map((b) => b.type)).toEqual(["list", "text"]);
    expect(selection.payload.blocks[0].items.map((i) => [i.text, i.ordered])).toEqual([
      ["Written Exam", true],
      ["Physical Efficiency Test", true],
      ["Document Verification", true]
    ]);
    expect(selection.payload.blocks[1].text).toBe("[b]Exam Pattern[/b]\nObjective type, 100 questions.");

    const fee = byName(sections, "Application Fee");
    expect(fee.payload.blocks.map((b) => b.type)).toEqual(["dates", "list"]);
    expect(fee.payload.blocks[0].blocks.map((b) => b.type)).toEqual(["date", "date", "paragraph"]);
    expect(fee.payload.blocks[0].blocks[2].text).toBe("[b]Payment Methods[/b]");

    const eligibility = byName(sections, "Eligibility Criteria");
    expect(eligibility.payload.blocks.map((b) => b.type)).toEqual(["list", "table"]);
    expect(eligibility.payload.blocks[1].grid).toEqual([
      ["Post Name", "Eligibility"],
      ["Clerk", "Graduate, with typing"],
      ["Driver", "10th pass"]
    ]);
  });

  test("list items that contain ':' stay list items (not rewritten as date rows)", () => {
    expect(M.normalizeEditorText(text)).toContain("[list]\nSC/ST: 5 years\nOBC: 3 years\nPwBD: 10 years\n[/list]");
    const age = byName(open(text), "Age Limit");
    expect(age.payload.blocks[1].items.map((i) => i.text)).toEqual(["SC/ST: 5 years", "OBC: 3 years", "PwBD: 10 years"]);
  });
});

describe("edit → save → reopen keeps lists, order and bold", () => {
  test("editing an ordered list keeps it ordered, in the same order, and renders as <ol>", () => {
    const sections = open(presentedDraft());
    const selection = byName(sections, "Mode of Selection");
    selection.payload.blocks[0].items[1].text = "Physical Efficiency Test (PET)";
    const saved = save(sections);
    expect(saved).toContain("[Section: Mode of Selection]\n[list]\n1. Written Exam\n2. Physical Efficiency Test (PET)\n3. Document Verification\n[/list]\n[b]Exam Pattern[/b]\nObjective type, 100 questions.");

    const reopened = byName(open(saved), "Mode of Selection");
    expect(reopened.payload.blocks[0].items).toEqual([
      { text: "Written Exam", ordered: true },
      { text: "Physical Efficiency Test (PET)", ordered: true },
      { text: "Document Verification", ordered: true }
    ]);
    const out = html(saved);
    expect(out).toContain(listHtml(out, ["Written Exam", "Physical Efficiency Test (PET)", "Document Verification"], true));
  });

  test("adding, removing and reordering list items renumbers the ordered list", () => {
    const sections = open(presentedDraft());
    const steps = byName(sections, "How to Fill Form");
    const items = steps.payload.items;
    items.splice(1, 1);
    items.push({ text: "Print the confirmation page.", ordered: true });
    [items[0], items[1]] = [items[1], items[0]];
    const saved = save(sections);
    expect(saved).toContain("[Section: How to Fill Form]\n[list]\n1. Upload the documents.\n2. Register on the portal.\n3. Apply through the Apply Online link under Important Links on or before 30 November 2026.\n4. Print the confirmation page.\n[/list]");
    expect(html(saved)).toContain('<ol class="content-list content-list--ordered"><li>Upload the documents.</li><li>Register on the portal.</li>');
  });

  test("bold markers are kept and rendered bold; no raw [b] or [list] reaches the page", () => {
    const sections = open(presentedDraft());
    byName(sections, "Documents Required").payload.items[0].text = "[b]Recent[/b] photograph";
    const saved = save(sections);
    expect(saved).toContain("[b]Payment Methods[/b]");
    expect(saved).toContain("[b]Exam Pattern[/b]");
    const out = html(saved);
    expect(out).toContain('<strong class="rt-bold">Payment Methods</strong>');
    expect(out).toContain('<strong class="rt-bold">Exam Pattern</strong>');
    expect(out).toContain('<strong class="rt-bold">Recent</strong>');
    expect(out).not.toMatch(/\[\/?(?:b|list)\]/i);
  });

  test("paragraphs, rows, lists, bold text, links and tables render the same after the round trip", () => {
    const text = presentedDraft();
    const saved = save(open(text));
    expect(html(saved)).toBe(html(text));
    const out = html(saved);
    expect(out).toContain("Graduate, with typing");
    expect(out).toContain('href="https://example.gov.in/apply"');
    expect(out).toContain("<li>Net Banking</li>");
  });

  test("a second save changes nothing and adds no duplicate markers", () => {
    const first = save(open(presentedDraft()));
    const second = save(open(first));
    expect(second).toBe(first);
    const count = (s, re) => (s.match(re) || []).length;
    expect(count(second, /^\[list\]$/gm)).toBe(count(first, /^\[list\]$/gm));
    expect(count(second, /^\[\/list\]$/gm)).toBe(count(second, /^\[list\]$/gm));
    expect(second).not.toMatch(/\[list\]\n\[\/list\]/);
    expect(second).not.toMatch(/^\d+\.\s+\d+\.\s/m);
  });

  test("toggling 'Numbered' turns a bullet list into an ordered list and back", () => {
    const sections = open(presentedDraft());
    const docs = byName(sections, "Documents Required");
    docs.payload.items.forEach((i) => (i.ordered = true));
    let saved = save(sections);
    expect(saved).toContain("[Section: Documents Required]\n[list]\n1. Photo\n2. Signature\n[/list]");
    expect(html(saved)).toContain('<ol class="content-list content-list--ordered"><li>Photo</li><li>Signature</li></ol>');
    const again = open(saved);
    byName(again, "Documents Required").payload.items.forEach((i) => (i.ordered = false));
    saved = save(again);
    expect(saved).toContain("[Section: Documents Required]\n[list]\nPhoto\nSignature\n[/list]");
  });

  test("an item typed with line breaks stays one item; a bare marker typed as an item is not emitted", () => {
    const sections = open(presentedDraft());
    const docs = byName(sections, "Documents Required");
    docs.payload.items[0].text = "Photo\nwith white background";
    docs.payload.items.push({ text: "[/list]", ordered: false });
    const saved = save(sections);
    expect(saved).toContain("[Section: Documents Required]\n[list]\nPhoto with white background\nSignature\n[/list]");
  });

  test("ordinary text is never turned into list items or tables; sections that do not round-trip are saved as loaded", () => {
    const text = "[Section: Salary]\nPay Level 4, Rs. 25,500, with allowances.\n\n[Section: Notes]\n1. This is a sentence, not a list\nSecond line\n\n[Section: Documents Required]\n[list]\nPhoto\n[/list]";
    const sections = open(text);
    expect(byName(sections, "Salary").editorSafe).toBe(false);
    expect(byName(sections, "Notes").editorSafe).toBe(false);
    byName(sections, "Documents Required").payload.items.push({ text: "Signature", ordered: false });
    const saved = save(sections);
    expect(saved).toBe(M.normalizeEditorText(text.replace("Photo\n[/list]", "Photo\nSignature\n[/list]")));
    expect(html(saved)).not.toMatch(/<ol\b|<table\b/);
    expect(html(saved)).toContain("1. This is a sentence, not a list");
  });

  test("a reviewer's edit to a section that does not round-trip is still saved", () => {
    const sections = open("[Section: Extra]\n[color=red]orphan line[/color]\nKey : value, with, commas");
    const extra = sections[0];
    if (extra.contentType === M.CONTENT_TYPES.MIXED) extra.payload.raw = "Edited line";
    else extra.payload = { raw: "Edited line" };
    extra.contentType = M.CONTENT_TYPES.MIXED;
    expect(save(sections)).toBe("[Section: Extra]\nEdited line");
  });
});

describe("every lifecycle stage's draft round-trips through the Section Editor", () => {
  const stageFacts = {
    NEW_RECRUITMENT: { application_last_date: { value: "30.11.2026" }, documents_required: [{ value: "Photo" }, { value: "Signature" }] },
    APPLICATION_UPDATE: {
      update_title: { value: "Extension of last date" },
      application_last_date: { value: "15.12.2026" },
      corrections: [{ field: "application_last_date", label: "Last date", old_value: "30.11.2026", new_value: "15.12.2026", page: 1 }]
    },
    CORRIGENDUM: {
      corrigendum_reference: { value: "Corrigendum No. 2" },
      corrections: [
        { field: "vacancy_count", label: "Total posts", old_value: "100", new_value: "120", page: 1 },
        { field: "educational_qualification", label: "Qualification", new_value: "Graduate, with typing: 30 wpm", page: 2 }
      ]
    },
    ADMIT_CARD: { release_date: { value: "10.01.2027" }, exam_date: { value: "15.01.2027" }, key_instructions: [{ value: "Carry a photo ID: Aadhaar, PAN or Voter ID" }, { value: "Reach 1 hour early" }] },
    ANSWER_KEY: { release_date: { value: "20.01.2027" }, objection_start_date: { value: "21.01.2027" }, objection_last_date: { value: "25.01.2027" }, objection_fee: { value: "Rs. 100 per question" } },
    RESULT: { result_date: { value: "01.03.2027" }, result_type: { value: "Tier I" }, next_step: { value: "Document verification" } },
    FINAL_RESULT: { final_result_date: { value: "01.05.2027" }, selected_candidates: { value: "120" } }
  };
  test.each(Object.keys(stageFacts))("%s", (documentType) => {
    const model = dp.buildDraftPresentation({
      documentType,
      identity: { organization: { value: "Example Board", displayName: "Example Board" } },
      sourcePdfUrl: "https://example.gov.in/notice.pdf",
      verifiedFacts: stageFacts[documentType]
    });
    const text = dp.serializePresentation(model).text;
    const sections = open(text);
    expect(sections.filter((s) => !s.editorSafe).map((s) => [s.name, s.unsafeReason])).toEqual([]);
    const saved = save(sections);
    expect(saved).toBe(M.normalizeEditorText(text));
    expect(html(saved)).toBe(html(text));
    for (const note of model.reviewNotes) expect(saved).not.toContain(note.message);
  });
});

describe("unsupported or malformed list markup is preserved and flagged", () => {
  test.each([
    ["unclosed list", "[Section: Documents Required]\n[list]\nPhoto\nSignature"],
    ["stray close", "[Section: Documents Required]\nPhoto\n[/list]"],
    ["nested list", "[Section: Documents Required]\n[list]\nPhoto\n[list]\nInner\n[/list]\n[/list]"]
  ])("%s → raw editor with a warning; text unchanged", (_label, text) => {
    const [sec] = open(text);
    expect(sec.contentType).toBe(M.CONTENT_TYPES.MIXED);
    expect(sec.editorSafe).toBe(false);
    expect(sec.unsafeReason).toMatch(/\[\/?list\]|Nested/);
    expect(save([sec])).toBe(M.normalizeEditorText(text));
  });
});

describe("escaping", () => {
  test("HTML / script typed into list items, headings or rows is escaped on the page", () => {
    const sections = open(presentedDraft());
    byName(sections, "Documents Required").payload.items[0].text = '<script>alert(1)</script><img src=x onerror="alert(2)">';
    byName(sections, "Mode of Selection").payload.blocks[1].text = "[b]<b onmouseover=alert(3)>Exam</b>[/b]\nPattern";
    const saved = save(sections);
    expect(saved).toContain("<script>alert(1)</script>");
    const out = html(saved);
    expect(out).not.toMatch(/<script/i);
    expect(out).not.toMatch(/<img/i);
    expect(out).not.toMatch(/<b onmouseover/i);
    expect(out).toContain("&lt;script&gt;");
  });
});

describe("tables and existing formats are unchanged", () => {
  test("a quoted CSV cell keeps its comma; a cell typed with a comma is written as quoted CSV", () => {
    expect(M.parseTableSection('---table---\n"Post","Eligibility"\n"Clerk","Graduate, with typing"\n---endtable---').blocks[0].grid).toEqual([
      ["Post", "Eligibility"],
      ["Clerk", "Graduate, with typing"]
    ]);
    const compiled = M.compileTableSection({ blocks: [{ type: "table", grid: [["Post", "Pay"], ["Clerk", "Rs. 25,500"]] }] });
    expect(compiled).toBe('"Post","Pay"\n"Clerk","Rs. 25,500"');
    expect(M.parseTableSection(compiled).blocks[0].grid).toEqual([["Post", "Pay"], ["Clerk", "Rs. 25,500"]]);
  });

  test("unquoted tables, bullet lines and numbered lines keep their previous output", () => {
    expect(M.compileTableSection({ blocks: [{ type: "table", grid: [["A", "B"], ["1", "2"]] }] })).toBe("A, B\n1, 2");
    const legacy = "[Section: Selection Process]\n1. Written Exam\n2. Interview\n\n[Section: Documents]\n- Photo\n- Signature";
    const sections = open(legacy);
    expect(sections.map((s) => [s.contentType, Boolean(s.payload.explicit)])).toEqual([
      [M.CONTENT_TYPES.LIST, false],
      [M.CONTENT_TYPES.LIST, false]
    ]);
    expect(save(sections)).toBe(M.normalizeEditorText(legacy));
  });
});

describe("browser mirror", () => {
  test("public/assets/js/sectionEditorModel.js matches the server model apart from its wrapper", () => {
    const strip = (s) =>
      s
        .replace(/\r\n/g, "\n")
        .replace(/^[\s\S]*?\nconst CONTENT_TYPES/, "const CONTENT_TYPES")
        .replace(/\n(?: {2})?(?:global\.SectionEditorModel|module\.exports) = \{[\s\S]*$/, "");
    const server = fs.readFileSync(path.join(ROOT, "server/utils/sectionEditorModel.js"), "utf8");
    const browser = fs.readFileSync(path.join(ROOT, "public/assets/js/sectionEditorModel.js"), "utf8");
    expect(strip(browser)).toBe(strip(server));
  });

  test("the browser model gives the same round trip", () => {
    const window = {};
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, "public/assets/js/sectionEditorModel.js"), "utf8"), { window, globalThis: window });
    const B = window.SectionEditorModel;
    const text = presentedDraft();
    const sections = B.parseTextToEditorSections(B.normalizeEditorText(text));
    expect(sections.every((s) => s.editorSafe)).toBe(true);
    expect(B.normalizeEditorText(B.compileEditorSectionsToText(sections))).toBe(save(open(text)));
  });

  test("the editor UI keeps the list format flags when it rebuilds payloads from the form", () => {
    const src = fs.readFileSync(path.join(ROOT, "public/assets/js/sectionEditor.js"), "utf8");
    const collectList = src.slice(src.indexOf("function collectListFromCard"), src.indexOf("function collectParagraphListFromCard"));
    expect(collectList).toMatch(/sec\.payload\?\.explicit \? \{ explicit: true \}/);
    const collectBlocks = src.slice(src.indexOf("function collectBlocksFromCard"), src.indexOf("function collectSectionFromDom"));
    expect(collectBlocks).toMatch(/prev\?\.explicit \? \{ explicit: true \}/);
    expect(collectBlocks).toMatch(/sec\.payload\?\.compact \? \{ compact: true \}/);
    const ensureTable = src.slice(src.indexOf("function ensureTableBlocks"), src.indexOf("function renderTableBodyCell"));
    expect(ensureTable).toMatch(/CONTENT_TYPES\.BLOCKS\) return sec\.payload\?\.blocks/);
  });
});
