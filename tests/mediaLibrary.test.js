const express = require("express");
const request = require("supertest");
const fs = require("fs");
const os = require("os");
const path = require("path");
const fsp = require("fs/promises");

const upload = require("../server/config/multer");
const { MAX_UPLOAD_BYTES } = require("../server/config/uploadLimits");
const dashboardUploadMulter = require("../server/middleware/dashboardUploadMulter.middleware");
const {
  MSG_FILE_TOO_LARGE,
  MSG_INVALID_TYPE
} = require("../server/middleware/dashboardUploadMulter.middleware");
const fileController = require("../server/controllers/admin/file.controller");
const mediaService = require("../server/services/media.service");
const { buildSafeStoredName, isAllowedImageMime, allowedExt } = require("../server/config/multer");

function tinyPdfBuffer() {
  return Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\nxref\n0 0\ntrailer\n<<>>\n%%EOF\n");
}

function tinyPngBuffer() {
  return Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
    0xde, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82
  ]);
}

function tinyWebpBuffer() {
  // RIFF....WEBP
  const buf = Buffer.alloc(16);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(8, 4);
  buf.write("WEBP", 8);
  buf.write("VP8 ", 12);
  return buf;
}

function buildMulterApp() {
  const app = express();
  app.post("/upload", dashboardUploadMulter(upload), (req, res) => {
    res.json({
      success: true,
      size: req.file && req.file.size,
      filename: req.file && req.file.filename,
      mimetype: req.file && req.file.mimetype
    });
  });
  return app;
}

function buildFilesApp() {
  const app = express();
  app.use(express.json());
  app.get("/files", (req, res, next) => Promise.resolve(fileController.getFiles(req, res)).catch(next));
  app.get("/media/detail", (req, res, next) =>
    Promise.resolve(fileController.getFileDetail(req, res)).catch(next)
  );
  app.patch("/media", (req, res, next) =>
    Promise.resolve(fileController.updateFileMeta(req, res)).catch(next)
  );
  app.delete("/media", (req, res, next) =>
    Promise.resolve(fileController.deleteFile(req, res)).catch(next)
  );
  return app;
}

describe("media library upload types", () => {
  const app = buildMulterApp();

  test("accepts valid PDF", async () => {
    const res = await request(app)
      .post("/upload")
      .attach("pdf", tinyPdfBuffer(), { filename: "notice.pdf", contentType: "application/pdf" });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(String(res.body.filename)).toMatch(/\.pdf$/i);
    expect(String(res.body.filename)).not.toMatch(/\.\./);
  });

  test("accepts valid PNG image", async () => {
    const res = await request(app)
      .post("/upload")
      .attach("pdf", tinyPngBuffer(), { filename: "banner.png", contentType: "image/png" });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  test("accepts image/webp with .webp extension", async () => {
    const res = await request(app)
      .post("/upload")
      .attach("pdf", tinyWebpBuffer(), { filename: "photo.webp", contentType: "image/webp" });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(isAllowedImageMime("image/webp")).toBe(true);
    expect(allowedExt).toContain(".webp");
  });

  test("rejects executable / script types", async () => {
    const res = await request(app)
      .post("/upload")
      .attach("pdf", Buffer.from("#!/bin/sh\necho hi\n"), {
        filename: "evil.sh",
        contentType: "application/x-sh"
      });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(MSG_INVALID_TYPE);
  });

  test("rejects mismatched extension (pdf mime + .exe)", async () => {
    const res = await request(app)
      .post("/upload")
      .attach("pdf", tinyPdfBuffer(), { filename: "notice.exe", contentType: "application/pdf" });
    expect(res.status).toBe(400);
  });

  test("rejects oversized upload with 413", async () => {
    const tmp = path.join(os.tmpdir(), `media-large-${Date.now()}.pdf`);
    const buf = Buffer.alloc(MAX_UPLOAD_BYTES + 1024, 0x41);
    buf.write("%PDF", 0);
    fs.writeFileSync(tmp, buf);
    try {
      const res = await request(app).post("/upload").attach("pdf", tmp, "large.pdf");
      expect(res.status).toBe(413);
      expect(res.body.message).toBe(MSG_FILE_TOO_LARGE);
    } finally {
      fs.unlinkSync(tmp);
    }
  });
});

describe("safe stored filename", () => {
  test("sanitizes path traversal and special chars", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "media-name-"));
    try {
      const name = buildSafeStoredName("../../etc/passwd.pdf", dir);
      expect(name).not.toContain("..");
      expect(name).not.toContain("/");
      expect(name).not.toContain("\\");
      expect(name).toMatch(/\.pdf$/i);
      expect(name).toMatch(/^\d{14}-/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("avoids colliding with an existing file", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "media-coll-"));
    try {
      const first = buildSafeStoredName("Notice.pdf", dir);
      fs.writeFileSync(path.join(dir, first), "x");
      const second = buildSafeStoredName("Notice.pdf", dir);
      expect(second).not.toBe(first);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("media library list / detail / delete safety", () => {
  const { uploadsRoot } = require("../server/config/storagePaths");
  const pdfDir = path.join(uploadsRoot, "pdf");
  const testName = `test-media-lib-${Date.now()}.pdf`;
  const testPath = path.join(pdfDir, testName);
  const virtual = `pdf/${testName}`;

  beforeAll(async () => {
    await fsp.mkdir(pdfDir, { recursive: true });
    await fsp.writeFile(testPath, tinyPdfBuffer());
    await mediaService.setMeta("pdf", testName, {
      title: "Test Media Lib PDF",
      originalName: "Test Media Lib PDF.pdf"
    });
  });

  afterAll(async () => {
    await fsp.unlink(testPath).catch(() => {});
    await mediaService.deleteMeta("pdf", testName).catch(() => {});
  });

  test("lists media including uploaded test file", async () => {
    const app = buildFilesApp();
    const res = await request(app).get("/files");
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const hit = (res.body.data || []).find((f) => f.name === testName);
    expect(hit).toBeTruthy();
    expect(hit.url).toBe(`/pdf/${testName}`);
    expect(hit.title).toBe("Test Media Lib PDF");
  });

  test("detail returns public URL and usage fields", async () => {
    const app = buildFilesApp();
    const res = await request(app).get(`/media/detail?file=${encodeURIComponent(virtual)}`);
    expect(res.status).toBe(200);
    expect(res.body.data.url).toBe(`/pdf/${testName}`);
    expect(Array.isArray(res.body.data.usage)).toBe(true);
    expect(typeof res.body.data.canDeleteSafely).toBe("boolean");
  });

  test("rejects path traversal on delete", async () => {
    const app = buildFilesApp();
    const res = await request(app).delete("/media?file=" + encodeURIComponent("pdf/../images/x.png"));
    expect(res.status).toBe(400);
  });

  test("blocks delete when usage reports references, including a force flag", async () => {
    const app = buildFilesApp();
    const spy = jest
      .spyOn(mediaService, "findMediaUsage")
      .mockResolvedValue([{ kind: "page", id: 1, title: "Demo", href: "/demo" }]);
    try {
      const blocked = await request(app).delete(`/media?file=${encodeURIComponent(virtual)}`);
      expect(blocked.status).toBe(409);
      expect(blocked.body.code).toBe("MEDIA_IN_USE");
      expect(blocked.body.message).toMatch(/Nothing was deleted/);
      expect(blocked.body.blockers.length).toBeGreaterThan(0);

      const forced = await request(app).delete(`/media?file=${encodeURIComponent(virtual)}&force=1`);
      expect(forced.status).toBe(409);
      expect(forced.body.code).toBe("MEDIA_IN_USE");
      expect(fs.existsSync(testPath)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("media usage scan is complete or fail-closed", () => {
  afterEach(() => {
    jest.dontMock("../server/config/db");
    jest.resetModules();
  });

  function loadMedia(query) {
    jest.resetModules();
    jest.doMock("../server/config/db", () => ({ query }));
    return require("../server/services/media.service");
  }

  test("every matching page is returned, including rows past the first batch", async () => {
    const pages = Array.from({ length: 501 }, (_, index) => ({
      id: index + 1,
      title: `Page ${index + 1}`,
      slug: `page-${index + 1}`,
      status: "published",
      deleted: 0
    }));
    const query = jest.fn(async (sql, params) => {
      if (/FROM pages/.test(sql)) {
        const lastId = params[params.length - 2];
        const limit = params[params.length - 1];
        expect(sql).not.toMatch(/LIMIT 50/);
        return [pages.filter((row) => row.id > lastId).slice(0, limit)];
      }
      return [[]];
    });
    const media = loadMedia(query);
    const usage = await media.findMediaUsage("/pdf/notice-abcdefgh.pdf");
    expect(usage.filter((row) => row.kind === "page")).toHaveLength(501);
    expect(usage.some((row) => row.id === 501)).toBe(true);
  });

  test("a store error fails the scan instead of returning a partial list", async () => {
    const query = jest.fn(async (sql) => {
      if (/FROM pages/.test(sql)) return [[{ id: 1, title: "Seen", slug: "seen", status: "published", deleted: 0 }]];
      if (/FROM generator_drafts/.test(sql)) throw new Error("drafts unavailable");
      return [[]];
    });
    const media = loadMedia(query);
    await expect(media.findMediaUsage("/pdf/notice-abcdefgh.pdf")).rejects.toMatchObject({
      statusCode: 503,
      code: "media_usage_scan_failed"
    });
  });
});

describe("media library admin route registration", () => {
  test("app.js registers /admin/media and redirects /upload", () => {
    const src = fs.readFileSync(path.join(process.cwd(), "server/app.js"), "utf8");
    expect(src).toContain('"/admin/media"');
    expect(src).toContain("admin-media.html");
    expect(src).toMatch(/route === "upload".*\/admin\/media/s);
  });

  test("nav points to Media Library", () => {
    const nav = fs.readFileSync(path.join(process.cwd(), "public/assets/js/admin-nav.js"), "utf8");
    expect(nav).toContain("/admin/media");
    expect(nav).toContain("Media Library");
    expect(nav).toContain('ADMIN_NAV_VERSION = "39"');
  });

  test("generator exposes media library selection", () => {
    const html = fs.readFileSync(path.join(process.cwd(), "private/generator.html"), "utf8");
    const js = fs.readFileSync(path.join(process.cwd(), "public/assets/js/sectionEditor.js"), "utf8");
    expect(html).toContain("Select From Media Library");
    expect(html).toContain("admin-media-picker.js");
    expect(js).toContain("AdminMediaPicker");
  });

  test("media list/detail chrome exists", () => {
    const html = fs.readFileSync(path.join(process.cwd(), "private/admin-media.html"), "utf8");
    const js = fs.readFileSync(path.join(process.cwd(), "public/assets/js/admin-media.js"), "utf8");
    expect(html).toContain("ml-layout--list-only");
    expect(html).toContain("mediaDetailPanel");
    expect(html).toContain("Back to Media Library");
    expect(js).toContain("syncListDetailChrome");
    expect(js).toContain("popstate");
  });
});
