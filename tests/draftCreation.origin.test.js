"use strict";

/**
 * Draft creation origin (server/lib/recruitment/draftCreation.js): AI Generated / Manual /
 * Automated / Unknown are read only from persisted evidence. The Generator AI Conversion (and its
 * signed receipts) is retired: a new Generator draft is never recorded as AI Generated, while the
 * aiConversions older drafts stored are still reported as stored.
 */

const draftCreation = require("../server/lib/recruitment/draftCreation");
const { CREATION_METHODS, classifyDraftCreation, buildCreationOrigin, generatorCreationFromDeclaration } = draftCreation;

const NOW = Date.parse("2026-11-06T05:00:00Z");

describe("classifyDraftCreation — legacy drafts use only stored provenance", () => {
  test.each([
    ["no provenance at all", { title: "x", data: "y" }, "unknown", null],
    ["Template Builder with AI facts", { templateExtraction: { factsSource: "ai" }, origin: "template_builder" }, "ai_generated", "template_builder"],
    ["Template Builder deterministic", { templateExtraction: { factsSource: "deterministic" } }, "manual", "template_builder"],
    ["Template Builder without factsSource", { templateExtraction: { runId: 4 } }, "unknown", "template_builder"],
    ["Manual Update", { origin: "manual_update" }, "manual", "manual_update"],
    ["automation structured AI", { draftSource: "structured_verified", updateId: 9 }, "ai_generated", "monitoring"],
    ["automation deterministic", { draftSource: "deterministic_verified_fallback" }, "automated", "monitoring"],
    ["automation sparse seed", { draftSource: "sparse_seed" }, "automated", "monitoring"],
    ["Generator legacy AI convert", { draftSource: "unverified_legacy_convert" }, "ai_generated", "generator"],
    ["monitoring update only", { updateId: 12 }, "automated", "monitoring"]
  ])("%s", (_name, payload, method, channel) => {
    const c = classifyDraftCreation(payload);
    expect(c.method).toBe(method);
    expect(c.channel).toBe(channel);
    expect(c.legacy).toBe(true);
    if (method === "unknown") expect(c.label).toBe("Unknown / Legacy");
  });

  test("a payload that is not an object is unknown, never manual", () => {
    for (const p of [null, undefined, "manual", [], 7]) expect(classifyDraftCreation(p).method).toBe("unknown");
  });

  test("an origin a client might plant (origin: manual / ai) is not evidence", () => {
    expect(classifyDraftCreation({ origin: "manual" }).method).toBe("unknown");
    expect(classifyDraftCreation({ creationOrigin: { method: "ai" } }).method).toBe("unknown");
  });

  test("a recorded creationOrigin wins and is not legacy", () => {
    const rec = buildCreationOrigin({ method: "manual", channel: "generator", evidence: "no_ai_conversion", now: new Date(NOW) });
    const c = classifyDraftCreation({ creationOrigin: rec, templateExtraction: { factsSource: "ai" } });
    expect(c).toMatchObject({ method: "manual", channel: "generator", legacy: false, evidence: "creationOrigin:no_ai_conversion" });
  });

  test("AI Conversion used after a manual creation is reported, the creation method is kept", () => {
    const c = classifyDraftCreation({
      creationOrigin: { method: "manual", channel: "generator" },
      aiConversions: [{ issuedAt: "2026-11-06T04:00:00.000Z", resultSha256: "a" }]
    });
    expect(c.method).toBe("manual");
    expect(c.aiConversionLater).toEqual({ count: 1, lastAt: "2026-11-06T04:00:00.000Z" });
  });

  test("buildCreationOrigin refuses unknown methods and channels", () => {
    expect(() => buildCreationOrigin({ method: "guess", channel: "generator" })).toThrow();
    expect(() => buildCreationOrigin({ method: "manual", channel: "browser" })).toThrow();
  });
});

describe("workflow origin of a Generator draft (contentOrigin.classifyDraftOrigin)", () => {
  const { classifyDraftOrigin } = require("../server/lib/recruitment/contentOrigin");

  test("a server-recorded Generator creation is the manual Generator workflow; Gemini drafts keep their own channel", () => {
    expect(classifyDraftOrigin({ creationOrigin: { method: "ai_generated", channel: "generator" } })).toMatchObject({ group: "manual", kind: "generator", evidence: "creationOrigin" });
    expect(classifyDraftOrigin({ creationOrigin: { method: "ai_generated", channel: "gemini_api" } })).toMatchObject({ group: "manual", kind: "gemini_api", label: "Gemini API" });
    expect(classifyDraftOrigin({ creationOrigin: { method: "ai_generated", channel: "gemini_app" } })).toMatchObject({ group: "manual", kind: "gemini_app", label: "Gemini App / External" });
    expect(classifyDraftOrigin({ title: "x" })).toMatchObject({ group: "unknown" });
    expect(classifyDraftOrigin({ creationOrigin: { channel: "browser" } })).toMatchObject({ group: "unknown" });
  });

  test("stronger evidence keeps precedence over the creation record", () => {
    expect(classifyDraftOrigin({ templateExtraction: {}, creationOrigin: { channel: "generator" } }).kind).toBe("template_builder");
    expect(classifyDraftOrigin({ updateId: 4, creationOrigin: { channel: "generator" } }).group).toBe("automation");
  });
});

describe("Generator AI Conversion receipts are retired", () => {
  test("no receipt can be issued or verified any more", () => {
    for (const name of ["issueAiReceipt", "verifyAiReceipt", "appendVerifiedAiConversions", "normalizeReviewFlags", "AI_RECEIPT_TTL_MS"])
      expect([name, Object.prototype.hasOwnProperty.call(draftCreation, name)]).toEqual([name, false]);
  });

  test("drafts that stored AI Conversion runs before the retirement are still classified from them", () => {
    const stored = [{ issuedAt: "2026-11-01T04:00:00.000Z", resultSha256: "a", reviewFlags: [] }];
    expect(classifyDraftCreation({ creationOrigin: { method: "ai_generated", channel: "generator", evidence: "ai_conversion_receipt" }, aiConversions: stored })).toMatchObject({
      method: "ai_generated",
      channel: "generator",
      evidence: "creationOrigin:ai_conversion_receipt"
    });
    expect(classifyDraftCreation({ creationOrigin: { method: "manual", channel: "generator" }, aiConversions: stored }).aiConversionLater).toEqual({ count: 1, lastAt: "2026-11-01T04:00:00.000Z" });
  });
});

describe("Generator creation record", () => {
  test("an editor that declares nothing (older script) records unknown, never manual", () => {
    const out = generatorCreationFromDeclaration(null, { now: NOW });
    expect(out.creationOrigin).toMatchObject({ method: CREATION_METHODS.UNKNOWN, channel: "generator", evidence: "not_declared" });
    expect(out).not.toHaveProperty("aiConversions");
  });

  test("no AI Conversion declared → Manual", () => {
    expect(generatorCreationFromDeclaration({ aiConversions: [] }, { now: NOW }).creationOrigin).toMatchObject({ method: "manual", evidence: "no_ai_conversion" });
  });

  test("a stale editor that still declares AI Conversion runs is unknown — never AI Generated, never manual", () => {
    for (const declared of [[{ receipt: "forged.receipt", reviewFlags: [] }], [{ receipt: "eyJ2IjoxfQ.c2ln", reviewFlags: [{ code: "X", message: "m" }] }]]) {
      const out = generatorCreationFromDeclaration({ aiConversions: declared }, { now: NOW });
      expect(out.creationOrigin).toMatchObject({ method: "unknown", channel: "generator", evidence: "ai_conversion_unverified" });
      expect(out).not.toHaveProperty("aiConversions");
    }
  });
});
