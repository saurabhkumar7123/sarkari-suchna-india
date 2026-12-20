"use strict";

/**
 * Gemini Workspace, locked API, shared recruitment JSON, and Generator draft handoff.
 * No test opens a socket to Gemini.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const express = require("express");
const request = require("supertest");

const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-it-"));
process.env.GEMINI_INTEGRATION_DIR = DIR;

const { parsePastedRecruitment, validateRecruitmentDocument, toGeneratorPayload } = require("../server/services/gemini/recruitmentJson");
const { createGeminiWorkspace } = require("../server/services/gemini/geminiWorkspace.service");
const geminiApi = require("../server/services/gemini/geminiApi.service");

const SAMPLE = {
  title: "SSC CGL 2026",
  organization: "Staff Selection Commission",
  postName: "Combined Graduate Level",
  advertisementNo: "HQ-PPII03/11/2026",
  totalPosts: "14582",
  eligibility: "A bachelor degree from a recognised university.",
  importantDates: { lastDate: "21 July 2026", startDate: "21 June 2026" },
  vacancies: [{ post: "Assistant", posts: "100", category: "UR" }],
  importantSections: [{ heading: "Fee", body: "One hundred rupees for general category." }],
  links: { official: "https://ssc.gov.in/notice" }
};

function workspaceWith(saveDraft, lookup) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-unit-"));
  return {
    dir,
    api: createGeminiWorkspace({
      dir,
      saveDraft,
      lookup: lookup || (async () => [])
    })
  };
}

afterAll(() => {
  fs.rmSync(DIR, { recursive: true, force: true });
});

describe("shared recruitment JSON", () => {
  test("parses Gemini JSON and labeled text into one shape", () => {
    const fromJson = parsePastedRecruitment(JSON.stringify(SAMPLE), "gemini_web");
    const labeled = [
      "Title: SSC CGL 2026",
      "Organization: Staff Selection Commission",
      "Advertisement No: HQ-PPII03/11/2026",
      "Last Date: 21 July 2026",
      "Eligibility: A bachelor degree from a recognised university.",
      "Vacancy: Assistant | 100 | UR",
      "Section: Fee",
      "One hundred rupees for general category."
    ].join("\n");
    const fromText = parsePastedRecruitment("```json\n" + labeled + "\n```", "gemini_api");
    expect(fromJson.schemaVersion).toBe(1);
    expect(fromJson.source).toBe("gemini_web");
    expect(fromJson.recruitment.advertisementNo).toBe(SAMPLE.advertisementNo);
    expect(fromJson.recruitment.importantDates.lastDate).toBe("21 July 2026");
    expect(fromText.source).toBe("gemini_api");
    expect(fromText.recruitment.title).toBe("SSC CGL 2026");
    expect(fromText.recruitment.vacancies[0].post).toBe("Assistant");
    expect(fromText.recruitment.importantSections[0].heading).toBe("Fee");
  });

  test("blocks empty output and warns on missing identity fields", () => {
    expect(() => parsePastedRecruitment("   ", "gemini_web")).toThrow(/Paste the Gemini output/);
    const thin = parsePastedRecruitment(JSON.stringify({ title: "SSC CGL 2026" }), "gemini_web");
    const validation = validateRecruitmentDocument(thin);
    expect(validation.ok).toBe(true);
    expect(validation.warnings.map((row) => row.field)).toEqual(expect.arrayContaining(["advertisementNo", "lastDate", "eligibility"]));
    const payload = toGeneratorPayload(parsePastedRecruitment(JSON.stringify(SAMPLE), "gemini_web"), "gw1");
    expect(payload.title).toBe("SSC CGL 2026");
    expect(payload.advertisement_no).toBe(SAMPLE.advertisementNo);
    expect(payload.data.length).toBeGreaterThan(20);
    expect(payload).not.toHaveProperty("recruitmentId");
    expect(payload.geminiImport.sessionId).toBe("gw1");
  });
});

describe("Gemini API calls only when enabled", () => {
  const calls = [];

  beforeEach(() => {
    calls.length = 0;
    geminiApi.setTransport(async (options) => {
      calls.push(options);
      const text = String(options.parts && options.parts[0] && options.parts[0].text || "");
      if (text.includes("Reply with exactly: connected")) return { text: "connected", network: true };
      return { text: JSON.stringify({ title: "SSC CGL 2026" }), network: true };
    });
  });

  afterEach(() => {
    geminiApi.setTransport(null);
  });

  test("the workspace does not open its own HTTP client", () => {
    for (const rel of ["server/services/gemini/geminiApi.service.js", "server/services/gemini/geminiWorkspace.service.js"]) {
      const src = read(rel);
      expect(src).not.toMatch(/require\(["']https["']\)|require\(["']node:https["']\)|\bfetch\s*\(/);
    }
    expect(read("server/services/gemini/geminiTransport.js")).toContain('require("https")');
  });

  test("default config is OFF, and a request is sent only after a key is saved", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-api-"));
    const before = geminiApi.publicConfig(dir);
    expect(before.apiEnabled).toBe(false);
    expect(before.networkLocked).toBe(true);
    expect(before.connectionStatus).toBe("unknown");
    expect(before.extraction.outputLimit).toBe(8192);
    expect(before.extraction.timeoutMs).toBe(60000);
    expect(before.processing.pdfEnabled).toBe(true);
    expect(before.callsSent).toBe(0);
    expect(before.autoPublishLocked).toBe(true);
    expect(before.webPrompt).toContain("ONLY JSON");
    await expect(geminiApi.prepareApiCall(dir, { sessionId: "gw1", structuredText: "{}" })).rejects.toMatchObject({ code: "gemini_api_disabled" });
    await expect(geminiApi.testConnection(dir)).rejects.toMatchObject({ code: "gemini_api_disabled" });
    expect(calls).toHaveLength(0);
    await geminiApi.updateConfig(dir, {
      apiEnabled: true,
      model: "gemini-2.5-flash",
      extraction: { outputLimit: 1024, timeoutMs: 15000, temperature: 0 },
      processing: { pdfEnabled: true, imageEnabled: false, maxFileMb: 8 }
    });
    await expect(geminiApi.prepareApiCall(dir, { sessionId: "gw1", structuredText: "{}" })).rejects.toMatchObject({ code: "gemini_api_key_missing" });
    expect(calls).toHaveLength(0);
    const saved = await geminiApi.updateKey(dir, "local-test-key-value");
    expect(saved.keyConfigured).toBe(true);
    expect(saved.keyLast4).toBe("alue");
    expect(saved.networkLocked).toBe(false);
    expect(JSON.stringify(saved)).not.toContain("local-test-key-value");
    const sent = await geminiApi.prepareApiCall(dir, { sessionId: "gw1", structuredText: "{\"title\":\"SSC\"}" });
    expect(sent.network).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].apiKey).toBe("local-test-key-value");
    expect(calls[0].generationConfig.maxOutputTokens).toBe(1024);
    const tested = await geminiApi.testConnection(dir);
    expect(tested.connectionStatus).toBe("connected");
    expect(tested.callsSent).toBe(2);
    await expect(geminiApi.extractDocument(dir, {
      kind: "image",
      mimeType: "image/png",
      buffer: Buffer.from("png"),
      fileName: "notice.png"
    })).rejects.toMatchObject({ code: "gemini_image_disabled" });
    expect(calls).toHaveLength(2);
    const extracted = await geminiApi.extractDocument(dir, {
      kind: "pdf",
      mimeType: "application/pdf",
      buffer: Buffer.from("%PDF-1.4"),
      fileName: "notice.pdf"
    });
    expect(extracted.text).toContain("SSC CGL 2026");
    expect(calls[2].parts[1].inlineData.mimeType).toBe("application/pdf");
    const off = await geminiApi.updateConfig(dir, { apiEnabled: false });
    expect(off.apiEnabled).toBe(false);
    expect(off.connectionStatus).toBe("unknown");
    const reloaded = geminiApi.publicConfig(dir);
    expect(reloaded.extraction.outputLimit).toBe(1024);
    expect(reloaded.processing.imageEnabled).toBe(false);
    expect(reloaded.processing.maxFileMb).toBe(8);
    expect(JSON.stringify(reloaded)).not.toContain("local-test-key-value");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("workspace review and canonical draft handoff", () => {
  test("approve then create one draft, and a second create is refused", async () => {
    const calls = [];
    const { api } = workspaceWith(async (input) => {
      calls.push(input);
      return { id: 77, status: "draft" };
    }, async () => [{ kind: "recruitment", id: 3, title: "SSC CGL", advertisementNo: SAMPLE.advertisementNo, href: "/admin/recruitments?recruitment_id=3" }]);
    const session = await api.createSession({ kind: "pdf", fileName: "notice.pdf", note: "SSC" });
    expect(session.status).toBe("document_ready");
    const pasted = await api.paste(session.id, JSON.stringify(SAMPLE));
    expect(pasted.status).toBe("validated");
    expect(pasted.validation.ok).toBe(true);
    await expect(api.createDraft(session.id, {})).rejects.toMatchObject({ code: "gemini_not_approved" });
    const approved = await api.review(session.id, { decision: "approve", note: "checked" });
    expect(approved.status).toBe("approved");
    await expect(api.createDraft(session.id, {})).rejects.toMatchObject({ code: "gemini_duplicate" });
    expect(calls).toHaveLength(0);
    const created = await api.createDraft(session.id, { acknowledgeDuplicates: true, recruitmentId: "12" });
    expect(created.draftId).toBe(77);
    expect(created.generatorHref).toBe("/generator?draftId=77");
    expect(calls).toHaveLength(1);
    expect(calls[0].rejectRecruitmentRebind).toBe(true);
    expect(calls[0].explicitRecruitmentBinding).toBe(true);
    expect(calls[0].recruitmentId).toBe(12);
    expect(calls[0].generatorContentOrigin).toBeUndefined();
    expect(calls[0].serverOwnedMeta.creationOrigin).toMatchObject({ method: "ai_generated", channel: "gemini_app", evidence: "gemini_app" });
    expect(calls[0].payload.geminiImport.source).toBe("gemini_web");
    await expect(api.createDraft(session.id, { acknowledgeDuplicates: true })).rejects.toMatchObject({ code: "gemini_draft_exists" });
    expect(calls).toHaveLength(1);
  });

  test("an existing recruitment draft is not duplicated", async () => {
    const { api } = workspaceWith(async () => {
      const err = new Error("Recruitment #9 already has draft #4");
      err.statusCode = 409;
      err.code = "recruitment_draft_exists";
      err.recruitmentDraftId = 4;
      err.generatorHref = "/generator?draftId=4";
      throw err;
    });
    const session = await api.createSession({ kind: "image", fileName: "notice.png" });
    await api.paste(session.id, JSON.stringify(SAMPLE));
    await api.review(session.id, { decision: "approve" });
    await expect(api.createDraft(session.id, { acknowledgeDuplicates: true, recruitmentId: 9 })).rejects.toMatchObject({
      code: "recruitment_draft_exists",
      recruitmentDraftId: 4
    });
    expect(api.getSession(session.id).draftId).toBeNull();
  });

  test("duplicate lookup failure does not create a draft", async () => {
    let called = false;
    const { api } = workspaceWith(async () => {
      called = true;
      return { id: 1 };
    }, async () => {
      throw new Error("database unavailable");
    });
    const session = await api.createSession({ kind: "text" });
    await api.paste(session.id, JSON.stringify(SAMPLE));
    await api.review(session.id, { decision: "approve" });
    await expect(api.createDraft(session.id, { acknowledgeDuplicates: true })).rejects.toMatchObject({ code: "duplicate_check_unavailable" });
    expect(called).toBe(false);
  });
});

describe("admin routes and pages", () => {
  const app = express();
  app.use(express.json());
  app.use("/api/admin", require("../server/api/admin/gemini.routes"));

  test("session paste, review, and a locked API prepare", async () => {
    const created = await request(app).post("/api/admin/gemini/sessions").send({ kind: "pdf", fileName: "notice.pdf", note: "manual" });
    expect(created.status).toBe(201);
    const id = created.body.data.id;
    const pasted = await request(app).post(`/api/admin/gemini/sessions/${id}/paste`).send({ text: JSON.stringify(SAMPLE) });
    expect(pasted.status).toBe(200);
    expect(pasted.body.data.structured.schemaVersion).toBe(1);
    const approved = await request(app).post(`/api/admin/gemini/sessions/${id}/review`).send({ decision: "approve", note: "ok" });
    expect(approved.body.data.status).toBe("approved");
    const prepared = await request(app).post(`/api/admin/gemini/sessions/${id}/api/prepare`).send({});
    expect(prepared.status).toBe(409);
    expect(prepared.body.code).toBe("gemini_api_disabled");
    const status = await request(app).get("/api/admin/gemini/status");
    expect(status.body.data.apiEnabled).toBe(false);
    expect(status.body.data.callsSent).toBe(0);
    expect(status.body.data.networkLocked).toBe(true);
    const logs = await request(app).get("/api/admin/gemini/logs");
    expect(logs.body.data.some((row) => row.outcome === "blocked_disabled" && row.network === false)).toBe(true);
  });

  test("process stores a Gemini API session and does not publish", async () => {
    geminiApi.setTransport(async (options) => {
      const text = String(options.parts && options.parts[0] && options.parts[0].text || "");
      if (text.includes("Reply with exactly: connected")) return { text: "connected", network: true };
      return { text: JSON.stringify(SAMPLE), network: true };
    });
    await request(app).post("/api/admin/gemini/config").send({
      apiEnabled: true,
      model: "gemini-2.5-flash",
      processing: { pdfEnabled: true, imageEnabled: true, maxFileMb: 12 },
      extraction: { outputLimit: 2048, timeoutMs: 20000, temperature: 0 }
    });
    await request(app).post("/api/admin/gemini/config/key").send({ apiKey: "route-test-key-value" });
    const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n");
    const processed = await request(app).post("/api/admin/gemini/process").field("kind", "pdf").attach("file", pdf, { filename: "notice.pdf", contentType: "application/pdf" });
    expect(processed.status).toBe(201);
    expect(processed.body.data.session.structured.source).toBe("gemini_api");
    expect(processed.body.data.session.draftId).toBeNull();
    expect(processed.body.data.session.status).toBe("validated");
    const status = await request(app).get("/api/admin/gemini/status");
    expect(status.body.data.apiEnabled).toBe(true);
    expect(status.body.data.extraction.outputLimit).toBe(2048);
    expect(JSON.stringify(status.body)).not.toContain("route-test-key-value");
    const jobs = await request(app).get("/api/admin/gemini/processing");
    expect(jobs.body.data.some((row) => row.id === processed.body.data.session.id && row.source === "gemini_api")).toBe(true);
    const tested = await request(app).post("/api/admin/gemini/test").send({});
    expect(tested.status).toBe(200);
    expect(tested.body.data.connectionStatus).toBe("connected");
    await request(app).post("/api/admin/gemini/config").send({ apiEnabled: false });
    const blocked = await request(app).post("/api/admin/gemini/test").send({});
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe("gemini_api_disabled");
    geminiApi.setTransport(null);
  });

  test("a local PDF copy is stored and a bad kind is refused", async () => {
    const bad = await request(app).post("/api/admin/gemini/sessions").send({ kind: "docx" });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe("gemini_document_kind");
    const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n");
    const saved = await request(app).post("/api/admin/gemini/sessions").field("kind", "pdf").attach("file", pdf, { filename: "notice.pdf", contentType: "application/pdf" });
    expect(saved.status).toBe(201);
    expect(saved.body.data.document.byteSize).toBeGreaterThan(0);
    const file = await request(app).get(`/api/admin/gemini/sessions/${saved.body.data.id}/document`);
    expect(file.status).toBe(200);
    expect(file.body.slice(0, 4).toString()).toBe("%PDF");
  });

  test("the page is login-gated and the workspace is linked", async () => {
    const live = require("../server/app");
    const res = await request(live).get("/admin/gemini");
    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(/^\/login/);
    const html = read("private/admin-gemini.html");
    expect(html).toContain('href="https://gemini.google.com/"');
    expect(html).toContain("Copy Prompt");
    expect(html).toContain("Generate Prompt");
    expect(html).toContain('id="geminiFile"');
    expect(html).not.toContain("Create Generator draft");
    expect(html).not.toContain("API switch");
    expect(html).not.toContain("geminiApiKey");
    expect(html).not.toMatch(/telegram/i);
    const pageJs = read("public/assets/js/admin-gemini.js");
    expect(pageJs).not.toMatch(/\/api\/admin\/gemini/);
    const acc = read("private/admin-automation-controls.html");
    expect(acc).toContain('id="accGeminiApi"');
    expect(acc).toContain("LOCKED OFF");
    const nav = read("public/assets/js/admin-nav.js");
    expect(nav).toContain('ADMIN_NAV_VERSION = "43"');
    expect(nav).not.toContain('navLink("/admin/gemini"');
    expect(nav).not.toContain('navLink("/admin/automation-control-center/gemini-api"');
    expect(read("private/admin-automation-gemini-api.html")).toContain("Gemini API");
    expect(nav).not.toContain("New Extraction");
    const apiPage = read("private/admin-automation-gemini-api.html");
    expect(apiPage).toContain('id="geminiApiKey"');
    expect(apiPage).toContain('id="geminiApiEnabled"');
    expect(apiPage).toContain('id="geminiApiModel"');
    expect(apiPage).toContain('id="geminiApiTest"');
    expect(apiPage).toContain('id="geminiApiConnection"');
    expect(apiPage).toContain('id="geminiApiPdf"');
    expect(apiPage).toContain('id="geminiApiOutputLimit"');
    expect(apiPage).toContain('id="geminiApiUsageBody"');
    expect(apiPage).toContain('id="geminiApiErrorBody"');
    expect(apiPage).toContain('id="geminiApiJobsBody"');
    expect(apiPage).not.toContain("Copy Prompt");
    expect(read("public/assets/js/admin-gemini-api.js")).toContain("/api/admin/gemini/test");
    expect(read("public/assets/js/admin-gemini-api.js")).toContain("/api/admin/gemini/process");
  });
});

describe("external Gemini App prompt", () => {
  const vm = require("vm");
  const { buildPrompt, FORMAT_EXAMPLE } = require("../public/assets/js/gemini-external-prompt");
  const { parseSectionsFromText, resolveSectionRenderMode } = require("../generator/parse/sectionParse");
  const { analyzeJobContent } = require("../generator/analysis/contentAnalysis");

  test("the prompt asks for Generator section text and not JSON", () => {
    const prompt = buildPrompt({ kind: "pdf", fileName: "UP Police.pdf", label: "UP Police SI" });
    expect(prompt).toContain("[Section: Short Information]");
    expect(prompt).toContain("[Section: Vacancy Details | table]");
    expect(prompt).toContain("Field Name : Value");
    expect(prompt).toContain("Link Name=https://");
    expect(prompt).toContain("Not Mentioned");
    expect(prompt).toContain("UP Police.pdf");
    expect(prompt).toContain("UP Police SI");
    const staged = buildPrompt({
      kind: "pdf",
      fileName: "admit.pdf",
      recruitmentId: "37",
      stage: "admit_card",
      sourceDocumentId: "5",
      label: "Admit Card"
    });
    expect(staged).toContain("Recruitment ID (identification only — not a fact source): 37.");
    expect(staged).toContain("Selected stage (identification only — not a fact source): admit_card.");
    expect(staged).toContain("Private source document (identification only — not a fact source): #5.");
    expect(staged).toContain("admit.pdf");
    expect(prompt).toMatch(/Do not output JSON/i);
    expect(prompt).not.toMatch(/reply with only json/i);
    expect(prompt).toContain("Do not generate empty or unsupported sections");
    const image = buildPrompt({ kind: "image", fileName: "notice.png\nignored" });
    expect(image).toContain("as an image");
    expect(image).toContain("notice.png ignored");
    expect(image).not.toMatch(/notice\.png\n/);
  });

  test("the format example is Generator section text with a forced CSV table", () => {
    const sections = parseSectionsFromText(FORMAT_EXAMPLE);
    expect(sections.map((section) => section.cleanHeaderTitle)).toEqual([
      "Short Information",
      "Important Dates",
      "Application Fee",
      "Age Limit",
      "Vacancy Details",
      "Educational Qualification",
      "Physical Standard Test",
      "Physical Efficiency Test",
      "Selection Process",
      "Exam Pattern",
      "Salary Details",
      "Required Documents",
      "Important Instructions",
      "Important Links",
      "FAQ"
    ]);
    const vacancy = sections.find((section) => section.cleanHeaderTitle === "Vacancy Details");
    expect(vacancy.forceTable).toBe(true);
    expect(resolveSectionRenderMode(vacancy.lines, vacancy.forceTable, vacancy.content)).toBe("table_forced");
    expect(vacancy.lines[0]).toBe("Post Name, UR, EWS, OBC, SC, ST, Total");
    const links = sections.find((section) => section.cleanHeaderTitle === "Important Links");
    expect(links.content).toContain("Apply Online=https://example.gov.in/apply");
    const analysis = analyzeJobContent(FORMAT_EXAMPLE);
    expect(analysis.warnings.some((warning) => warning.code === "INVALID_SECTION")).toBe(false);
    expect(analysis.summary.sectionCount).toBe(15);
  });

  test("the page builds the prompt locally and Copy Prompt copies that text", async () => {
    const promptApi = require("../public/assets/js/gemini-external-prompt");
    const listeners = {};
    const nodes = {};
    function makeNode(id) {
      nodes[id] = {
        id,
        value: "",
        textContent: "",
        files: [],
        dataset: {},
        addEventListener(type, fn) {
          listeners[id + ":" + type] = fn;
        },
        focus() {},
        select() { this.selected = true; }
      };
      return nodes[id];
    }
    ["geminiMessage", "geminiKind", "geminiFile", "geminiLabel", "geminiFileName", "geminiPrompt", "geminiForm", "geminiCopyPrompt"].forEach(makeNode);
    nodes.geminiKind.value = "pdf";
    const clipboard = { text: "", writeText(text) { this.text = text; return Promise.resolve(); } };
    const context = {
      window: { GeminiExternalPrompt: promptApi },
      document: {
        getElementById(id) { return nodes[id]; },
        addEventListener() {},
        removeEventListener() {},
        execCommand() { return false; }
      },
      navigator: { clipboard }
    };
    vm.createContext(context);
    vm.runInContext(read("public/assets/js/admin-gemini.js"), context);
    expect(nodes.geminiPrompt.value).toContain("[Section: Important Links]");
    expect(nodes.geminiPrompt.value).toMatch(/Do not output JSON/i);
    nodes.geminiKind.value = "image";
    nodes.geminiFile.files = [{ name: "notice.png" }];
    nodes.geminiLabel.value = "UP Police SI";
    listeners["geminiForm:submit"]({ preventDefault() {} });
    expect(nodes.geminiPrompt.value).toContain("notice.png");
    expect(nodes.geminiPrompt.value).toContain("as an image");
    expect(nodes.geminiMessage.textContent).toMatch(/ready/i);
    await listeners["geminiCopyPrompt:click"]({});
    expect(clipboard.text).toBe(nodes.geminiPrompt.value);
    expect(nodes.geminiMessage.textContent).toBe("Prompt copied.");
  });
});
