"use strict";

/**
 * Offline OCR safety and OCR-derived draft policy.
 * - tesseract.js is never started here: the worker factory is a fake, so no worker thread,
 *   language download or cache write can happen. Language files are fakes in os.tmpdir().
 * - Page texts reproduce the OCR output of a scanned UP Police corrigendum (05.01.2026),
 *   where OCR at 82–88% confidence dropped the first age-table row and read "2.7.1992" as "27.1992".
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  resolveOcrLanguageData,
  createOfflineOcrWorker,
  extractGeneratorPdfText,
  OCR_MIN_CONFIDENCE
} = require("../server/services/pdfGeneratorExtract.service");
const di = require("../server/lib/recruitment/documentIntelligence");
const { buildPdf } = require("./helpers/minimalPdfBuilder");

const REPO_ROOT = path.resolve(__dirname, "..");
const noAi = async () => ({ ok: false, error: "ai_disabled_in_test" });

describe("OCR language data is local and read-only", () => {
  let dir;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ssi-ocr-lang-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const writeLang = (lang, bytes = 200000) => fs.writeFileSync(path.join(dir, `${lang}.traineddata`), Buffer.alloc(bytes, 1));

  test("URL, UNC and relative language paths are refused (no CDN / remote data)", () => {
    for (const p of ["https://cdn.jsdelivr.net/npm/@tesseract.js-data/eng/4.0.0", "file:///opt/lang", "//fileserver/lang", "\\\\fileserver\\lang", "lang", "./lang"]) {
      expect(resolveOcrLanguageData({ OCR_LANG_PATH: p })).toEqual({ ok: false, reason: "ocr_lang_path_not_local" });
    }
  });

  test("missing or truncated English data disables OCR instead of downloading", () => {
    expect(resolveOcrLanguageData({ OCR_LANG_PATH: dir })).toEqual({ ok: false, reason: "ocr_language_data_missing:eng" });
    writeLang("eng", 10);
    expect(resolveOcrLanguageData({ OCR_LANG_PATH: dir })).toEqual({ ok: false, reason: "ocr_language_data_missing:eng" });
    expect(fs.readdirSync(dir)).toEqual(["eng.traineddata"]);
  });

  test("Hindi is added only when hin.traineddata is present", () => {
    writeLang("eng");
    expect(resolveOcrLanguageData({ OCR_LANG_PATH: dir })).toEqual({ ok: true, langPath: path.resolve(dir), langs: "eng" });
    writeLang("hin");
    expect(resolveOcrLanguageData({ OCR_LANG_PATH: dir })).toEqual({ ok: true, langPath: path.resolve(dir), langs: "eng+hin" });
  });

  test("the default language path is the repository root (where the deployed .traineddata files live)", () => {
    const r = resolveOcrLanguageData({});
    if (r.ok) expect(r.langPath).toBe(REPO_ROOT);
    else expect(r.reason).toBe("ocr_language_data_missing:eng");
  });
});

describe("OCR worker never fetches, caches or hangs", () => {
  const langData = { ok: true, langPath: "/srv/app", langs: "eng+hin" };

  test("the worker reads language data from langPath with caching off and gzip off", async () => {
    const calls = [];
    const worker = { terminate: jest.fn() };
    const tesseract = { OEM: { LSTM_ONLY: 1 }, createWorker: jest.fn(async (...args) => (calls.push(args), worker)) };
    await expect(createOfflineOcrWorker(tesseract, langData, 1000)).resolves.toBe(worker);
    expect(calls).toHaveLength(1);
    const [langs, oem, options] = calls[0];
    expect(langs).toBe("eng+hin");
    expect(oem).toBe(1);
    expect(options).toMatchObject({ langPath: "/srv/app", cachePath: "/srv/app", cacheMethod: "none", gzip: false });
    expect(typeof options.errorHandler).toBe("function");
    expect(() => options.errorHandler("Error: ENOENT eng.traineddata")).not.toThrow();
  });

  test("a worker that never starts is rejected (tesseract.js leaves createWorker pending on load errors)", async () => {
    let resolveLate;
    const late = { terminate: jest.fn() };
    const tesseract = {
      OEM: { LSTM_ONLY: 1 },
      createWorker: jest.fn((_l, _o, options) => {
        options.errorHandler("Error: ENOENT: no such file eng.traineddata");
        return new Promise((resolve) => {
          resolveLate = resolve;
        });
      })
    };
    await expect(createOfflineOcrWorker(tesseract, langData, 20)).rejects.toThrow(/^ocr_worker_start_failed: Error: ENOENT/);
    resolveLate(late);
    await new Promise((r) => setImmediate(r));
    expect(late.terminate).toHaveBeenCalledTimes(1);
  });
});

describe("OCR confidence reaches extraction quality", () => {
  const scanned = () => buildPdf({ includeImage: true, pages: [{ lines: [{ text: "Hi", y: 720 }] }] });
  const ocrText = "उत्तर प्रदेश पुलिस भर्ती एवं प्रोन्नति बोर्ड\nसूचना / विज्ञप्ति\nशुद्धि पत्र (CORRIGENDUM)\nसभी श्रेणी के अभ्यर्थियों के लिए निर्धारित आयु सीमा तथा छूट की स्थिति निम्नवत होगी।";

  test(
    "a low-confidence OCR page makes the extraction low confidence",
    async () => {
      const out = await extractGeneratorPdfText(scanned(), { ocrPages: async (_b, nums) => nums.map((n) => ({ page_number: n, text: ocrText, confidence: OCR_MIN_CONFIDENCE - 20 })) });
      expect(out.ocrUsed).toBe(true);
      expect(out.pages[0].quality).toMatchObject({ ocrUsed: true, ocrConfidence: OCR_MIN_CONFIDENCE - 20, ocrLowConfidence: true, status: "low" });
      expect(out.extractionQuality.lowConfidence).toBe(true);
      expect(out.extractionQuality.codes).toEqual(expect.arrayContaining(["OCR_TEXT", "OCR_LOW_CONFIDENCE"]));
    },
    120000
  );

  test(
    "a high-confidence OCR page is still reported as OCR text",
    async () => {
      const out = await extractGeneratorPdfText(scanned(), { ocrPages: async (_b, nums) => nums.map((n) => ({ page_number: n, text: ocrText, confidence: 88 })) });
      expect(out.pages[0].quality).toMatchObject({ ocrUsed: true, ocrConfidence: 88, ocrLowConfidence: false });
      expect(out.extractionQuality.codes).toContain("OCR_TEXT");
      expect(out.extractionQuality.codes).not.toContain("OCR_LOW_CONFIDENCE");
      expect(out.extractionQuality.findings.find((f) => f.code === "OCR_TEXT").message).toMatch(/p1 88%/);
    },
    120000
  );
});

describe("OCR-derived drafts stay in review and never show OCR table values", () => {
  // Page layout of the SSC GD 2026 notice (as in draftQualityCompletion.test.js); the age-relaxation table runs p3 → p4.
  const GD_P1 = [
    "STAFF SELECTION COMMISSION",
    "NOTICE",
    "Constable (GD) in Central Armed Police Forces (CAPFs), SSF and Rifleman (GD) in",
    "Assam Rifles Examination, 2026",
    "1. The Staff Selection Commission will hold an open competitive Computer Based Examination.",
    "Online applications are invited from 01.12.2025 to 31.12.2025 (23:00 hours).",
    "Last date for receipt of online applications: 31.12.2025 (23:00 hours)",
    "Application Fee: Rs 100/- (Rupees One Hundred only). Women candidates and candidates belonging to SC, ST and ESM are exempted.",
    "Total vacancies: 25487."
  ].join("\n");
  const GD_P3 = [
    "5.2 Age Limit: 18-23 years as on 01-01-2026.",
    "5.3 Permissible relaxation in upper age limit and the category codes for claiming age relaxation are as follows:",
    "Code No. Category Age relaxation permissible beyond the upper age limit",
    "01 SC/ ST 5 years",
    "02 OBC 3 years",
    "03 Ex-Servicemen (ESM) 03 years after deduction of the military service rendered from",
    "the actual age as on the date of reckoning.",
    "04 Children and dependents of victims killed in the riots of 1984 in Delhi (UR) 5 years"
  ].join("\n");
  const GD_P4 = [
    "05 Children and dependents of victims killed in the riots of 1984 in Delhi (OBC) 8 years",
    "06 Children and dependents of victims killed in the riots of 1984 in Delhi (SC/ ST) 10 years",
    "5.4 Upper age limit relaxation for Departmental candidates is not permitted."
  ].join("\n");
  const FILLER = "Candidates are advised to visit the website of the Commission regularly.";
  const PAGES = [GD_P1, FILLER, GD_P3, GD_P4];

  function analyze(ocrPages) {
    const pages = PAGES.map((text, i) => ({
      page_number: i + 1,
      text,
      links: [],
      quality: ocrPages.includes(i + 1) ? { ocrUsed: true, source: "ocr", ocrConfidence: 88, ocrLowConfidence: false, status: "good" } : null
    }));
    return di.analyzeOfficialDocument({
      notice: { title: "Notice of Constable GD 2026", url: "https://ssc.gov.in/notices" },
      extraction: { text: PAGES.join("\n"), pages, links: [], documentKind: ocrPages.length ? "mixed" : "text", ocrUsed: ocrPages.length > 0 },
      sourcePdfUrl: "https://ssc.gov.in/notice.pdf",
      candidateRecruitments: [],
      pageCandidates: [],
      chat: noAi,
      useCache: false,
      referenceYear: 2026
    });
  }

  test("text-layer control: the relaxation table is a verified fact in the draft", async () => {
    const a = await analyze([]);
    expect(a.facts.verified.age_relaxation.value.split("; ")).toHaveLength(6);
    expect(a.draft.text).toMatch(/Age Relaxation : 01 SC\/ ST 5 years/);
    expect(a.validation.problems.map((p) => p.code)).not.toContain("OCR_TEXT_UNVERIFIED");
  });

  test("a table whose continuation page was read by OCR is withheld and the analysis needs review", async () => {
    const a = await analyze([4]);
    expect(a.facts.verified.age_relaxation).toBeNull();
    expect(a.draft.text).not.toMatch(/01 SC\/ ST 5 years|riots of 1984/);
    expect(a.validation.status).toBe("NEEDS_REVIEW");
    const p = a.validation.problems.find((x) => x.code === "OCR_TEXT_UNVERIFIED");
    expect(p.page).toBe(4);
    expect(p.message).toMatch(/page\(s\) 4 was read by OCR/);
    expect(p.message).toMatch(/table values withheld from the draft: age_relaxation \(p3\)/);
    expect(a.validation.warnings.map((w) => w.message).join("\n")).not.toMatch(/Not found by automatic extraction[^\n]*age_relaxation/);
    expect(a.validation.humanReviewRequired).toBe(true);
    expect(a.validation.autoPublishAllowed).toBe(false);
    expect(a.draft.text).not.toMatch(/OCR|withheld|scanned image/i);
  });

  test("values on text-layer pages stay in the draft when another page was read by OCR", async () => {
    const a = await analyze([4]);
    expect(a.facts.verified.age_maximum.value).toBe("23");
    expect(a.facts.verified.application_last_date.value).toBe("31.12.2025");
    expect(a.validation.status).toBe("NEEDS_REVIEW");
  });
});

describe("date labels cut from mid-sentence", () => {
  const { renderVerifiedDraft } = require("../server/lib/recruitment/documentIntelligence/draftRenderer");
  const ev = "The candidates of Selection Post Phase-XIII Examination, 2025 can view their\nexamination city details from 16.07.2025 onwards";

  test("a lowercase label starts with a capital letter; Hindi labels are untouched", () => {
    const draft = renderVerifiedDraft({
      documentType: "ADMIT_CARD",
      identity: {},
      title: "City of Examination",
      sourcePdfUrl: "https://ssc.gov.in/notice.pdf",
      verifiedFacts: {
        important_dates: [
          { label: "examination city details from", value: "16.07.2025", page: 1, evidence: ev, verified: true },
          { label: "परीक्षा तिथि", value: "20.07.2025", page: 1, evidence: "परीक्षा तिथि 20.07.2025", verified: true }
        ]
      }
    });
    expect(draft.text).toMatch(/^Examination city details from : 16\.07\.2025$/m);
    expect(draft.text).toMatch(/^परीक्षा तिथि : 20\.07\.2025$/m);
  });
});

describe("Hindi reference dates are not important dates", () => {
  const CORR_P1 = [
    "उत्तर प्रदेश पुलिस भर्ती एवं प्रोन्नति बोर्ड",
    "उ0प्र0 पुलिस में आरक्षी नागरिक पुलिस एवं समकक्ष पदों पर सीधी भर्ती-2025",
    "शुद्धि पत्र",
    "(CORRIGENDUM)",
    "उत्तर प्रदेश पुलिस में आरक्षी नागरिक पुलिस एवं समकक्ष पदों पर सीधी भर्ती-2025 के",
    "अन्तर्गत अभ्यर्थियों से ऑनलाइन आवेदन पत्र आमंत्रित किये जाने विषयक समसंख्यक विज्ञप्ति",
    "दिनांकितः 31.12.2025 के अनुकम में शासनादेश संख्या-1/1194447 /6-1001(008)/24/2023, दिनांक:",
    "05.01.2026 के द्वारा आयु सीमा में 03 वर्ष का शिथिलीकरण प्रदान किया गया है।",
    "2. तदनुसार बोर्ड की विज्ञप्ति दिनांकित : 31.12.2025 को उपरोक्त सीमा तक संशोधित समझा जाय।",
    "ऑनलाइन आवेदन की अंतिम तिथि: 30.01.2026"
  ].join("\n");

  test("'विज्ञप्ति दिनांकित … के अनुक्रम में' and '… के द्वारा' are references, a real deadline is kept", async () => {
    const text = CORR_P1;
    const a = await di.analyzeOfficialDocument({
      notice: { title: "Corrigendum" },
      extraction: { text, pages: [{ page_number: 1, text, links: [] }], links: [], documentKind: "text" },
      candidateRecruitments: [],
      pageCandidates: [],
      chat: noAi,
      useCache: false,
      referenceYear: 2026
    });
    const dates = (a.facts.verified.important_dates || []).map((d) => d.value);
    expect(dates).not.toContain("31.12.2025");
    expect(dates).not.toContain("05.01.2026");
    expect(dates).toContain("30.01.2026");
    expect(a.draft.text).not.toMatch(/31\.12\.2025|दिनांकित/);
  });
});
