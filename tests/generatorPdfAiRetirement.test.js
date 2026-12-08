"use strict";

/**
 * Generator PDF Extraction and AI Conversion are retired.
 * Negative: no Generator extract / AI parse route answers (real app for public and unauthenticated
 * calls; the admin file router mounted behind a stub session for authenticated calls), and the
 * old local auth bypass for the extract route is gone.
 * Positive: Template Builder Process keeps its PDF upload route, the shared upload middleware and
 * the shared extraction / AI services the monitoring runtime relies on.
 */

const fs = require("fs");
const path = require("path");
const express = require("express");
const request = require("supertest");

const ROOT = path.join(__dirname, "..");
const SAMPLE_PDF = path.join(ROOT, "tests/fixtures/generator-pdf/ssc-cht-tentative-vacancies-09072026.pdf");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

function routesOf(router) {
  return router.stack
    .filter((layer) => layer.route)
    .flatMap((layer) => Object.keys(layer.route.methods).map((m) => `${m.toUpperCase()} ${layer.route.path}`));
}

describe("retired Generator endpoints through the real app", () => {
  const app = require("../server/app");
  const TEXT = "Staff Selection Commission notice for Combined Graduate Level Examination 2026 with full details. ".repeat(3);

  test("POST /api/ai-parse (JSON) → 404, no AI output, no receipt", async () => {
    const res = await request(app).post("/api/ai-parse").send({ text: TEXT, content: TEXT });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ success: false, message: "Not found" });
    expect(JSON.stringify(res.body)).not.toMatch(/aiReceipt|result/);
  });

  test("POST /api/ai-parse (multipart form) → 404", async () => {
    const res = await request(app).post("/api/ai-parse").field("text", TEXT);
    expect(res.status).toBe(404);
  });

  test("GET /api/ai-parse → 404", async () => {
    expect((await request(app).get("/api/ai-parse")).status).toBe(404);
  });

  test.each([
    ["post", "/api/admin/pdf/extract"],
    ["get", "/api/admin/pdf/extract/123"]
  ])("%s %s without a session → 401 (admin gate; nothing behind it)", async (method, url) => {
    const res = await request(app)[method](url);
    expect(res.status).toBe(401);
    expect(res.body).not.toHaveProperty("text");
  });

  test("the old PDF_EXTRACT_SKIP_AUTH bypass no longer opens the extract path", async () => {
    const saved = process.env.PDF_EXTRACT_SKIP_AUTH;
    process.env.PDF_EXTRACT_SKIP_AUTH = "true";
    try {
      const tinyPdf = Buffer.from("%PDF-1.4\n%%EOF\n");
      const res = await request(app).post("/api/admin/pdf/extract").attach("pdf", tinyPdf, { filename: "notice.pdf", contentType: "application/pdf" });
      expect(res.status).toBe(401);
      expect(res.body).not.toHaveProperty("text");
    } finally {
      if (saved === undefined) delete process.env.PDF_EXTRACT_SKIP_AUTH;
      else process.env.PDF_EXTRACT_SKIP_AUTH = saved;
    }
  });
});

describe("retired Generator extract routes with an admin session", () => {
  let app;
  beforeAll(() => {
    app = express();
    app.use((req, _res, next) => {
      req.user = { username: "editor" };
      next();
    });
    app.use("/api/admin", require("../server/api/admin/file.routes"));
    app.use((_req, res) => res.status(404).json({ success: false, message: "Not found" }));
  });

  test("POST /api/admin/pdf/extract with a PDF → 404; no text is extracted", async () => {
    const pdf = fs.readFileSync(SAMPLE_PDF).subarray(0, 2048);
    const res = await request(app).post("/api/admin/pdf/extract").attach("pdf", pdf, { filename: "notice.pdf", contentType: "application/pdf" });
    expect(res.status).toBe(404);
    expect(res.body).not.toHaveProperty("text");
  });

  test("GET /api/admin/pdf/extract/:jobId → 404", async () => {
    expect((await request(app).get("/api/admin/pdf/extract/42")).status).toBe(404);
  });

  test("the file router keeps the Media Library / dashboard upload and drops only the extract routes", () => {
    const routes = routesOf(require("../server/api/admin/file.routes"));
    expect(routes).toEqual(expect.arrayContaining(["POST /pdf", "GET /files", "GET /media", "DELETE /media"]));
    expect(routes.filter((r) => /extract/.test(r))).toEqual([]);
  });

  test("the PDF controller no longer exports Generator extraction handlers", () => {
    const pdf = require("../server/controllers/admin/pdf.controller");
    expect(pdf.extractPDF).toBeUndefined();
    expect(pdf.getExtractJobStatus).toBeUndefined();
    expect(typeof pdf.uploadPDF).toBe("function");
  });
});

describe("no retired entry point is left in the backend", () => {
  test("public router and controller have no ai-parse handler; rate limits have no ai-parse limiter", () => {
    expect(routesOf(require("../server/api/public/misc.routes")).filter((r) => /ai-parse/.test(r))).toEqual([]);
    expect(require("../server/controllers/public/misc.controller").aiParse).toBeUndefined();
    expect(require("../server/config/rateLimits").aiParseLimiter).toBeUndefined();
    expect(require("../server/validations/public.validation").aiParseBodySchema).toBeUndefined();
    expect(read("server/middleware/auth.middleware.js")).not.toMatch(/PDF_EXTRACT_SKIP_AUTH|pdf\/extract/);
  });

  test("no server source registers /ai-parse or /pdf/extract", () => {
    const files = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".js")) files.push(full);
      }
    };
    walk(path.join(ROOT, "server/api"));
    for (const file of files) {
      const src = fs.readFileSync(file, "utf8");
      expect([path.relative(ROOT, file), /["'`]\/ai-parse|["'`]\/pdf\/extract/.test(src)]).toEqual([path.relative(ROOT, file), false]);
    }
  });
});

describe("Template Builder PDF processing is retired; shared extraction and Draft Review stay", () => {
  test("new PDF processing is not routed; Draft Review and the stored sample remain", () => {
    const routes = routesOf(require("../server/api/admin/templateBuilder.routes"));
    expect(routes.filter((r) => /\/runs$|processPdf|\/templates/.test(r))).toEqual([]);
    expect(routes).toEqual(
      expect.arrayContaining([
        "GET /template-builder/drafts/:draftId",
        "POST /template-builder/drafts/:draftId/corrections",
        "GET /template-builder/runs/:id/sample.pdf"
      ])
    );
    const src = read("server/api/admin/templateBuilder.routes.js");
    expect(src).not.toContain("pdfExtractMulter");
    expect(src).not.toContain("processPdf");
    expect(src).toContain("extraction_system_retired");
  });

  test("the shared text extractor and the AI job service still load", () => {
    expect(typeof require("../server/services/pdfGeneratorExtract.service").extractGeneratorPdfText).toBe("function");
    expect(typeof require("../server/services/aiParseJob.service").processJobParse).toBe("function");
    expect(typeof require("../server/middleware/pdfExtractMulter.middleware")).toBe("function");
    expect(read("server/services/templateBuilder.service.js")).toContain('require("./pdfGeneratorExtract.service").extractGeneratorPdfText');
  });

  test("Template Builder drafts still record their creation origin", () => {
    const c = require("../server/lib/recruitment/draftCreation");
    expect(c.buildCreationOrigin({ method: c.CREATION_METHODS.AI_GENERATED, channel: c.CREATION_CHANNELS.TEMPLATE_BUILDER, evidence: "templateExtraction.factsSource" })).toMatchObject({
      method: "ai_generated",
      channel: "template_builder"
    });
  });
});
