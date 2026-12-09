"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const request = require("supertest");
const app = require("../server/app");
const service = require("../server/services/openai/openAiDraftProcessing.service");

describe("OpenAI draft processing screen", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ssi-openai-"));
  const secret = "sk-test-openai-draft-secret-value";
  const previousKey = process.env.OPENAI_API_KEY;

  beforeAll(() => {
    delete process.env.OPENAI_API_KEY;
  });

  afterAll(() => {
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousKey;
  });

  test("stores a masked key, keeps processing ineffective while paid AI is locked, and does not call the network", async () => {
    const fetchSpy = jest.spyOn(global, "fetch").mockRejectedValue(new Error("network should not be called"));
    await service.updateKey(dir, secret);
    const status = await service.testConnection(dir);
    const serialized = JSON.stringify(status);
    expect(serialized).not.toContain(secret);
    expect(status.keyConfigured).toBe(true);
    expect(status.keyLast4).toBe("alue");
    expect(status.paidAiLocked).toBe(true);
    expect(status.effectiveProcessing).toBe(false);
    expect(status.connectionMessage).toContain("No request was sent");
    expect(status.separateFrom).toBe("gemini-api");
    expect(status.autoPublishLocked).toBe(true);
    expect(status.dependencies.recruitmentPipeline.label).toBe("Recruitment Pipeline");
    expect(fetchSpy).not.toHaveBeenCalled();
    const saved = JSON.stringify(service.listHistory(dir));
    expect(saved).not.toContain(secret);
    const onDisk = fs.readFileSync(path.join(dir, "api-key.local.json"), "utf8");
    expect(onDisk).toContain(secret);
    fetchSpy.mockRestore();
  });

  test("the logged-out API does not return settings", async () => {
    const res = await request(app).get("/api/admin/openai-draft/status");
    expect(res.status).toBe(401);
    expect(JSON.stringify(res.body)).not.toContain("sk-");
  });
});
