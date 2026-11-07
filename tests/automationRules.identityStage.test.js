"use strict";

/**
 * Admin-configurable Recruitment Identity Rules + Stage Detection Rules: evaluators, rule store,
 * and their stricter-only effect on the document pipeline. Deterministic; no AI, no network, no DB.
 */

jest.mock("../server/repositories/enterprise/auditEnterprise.repository", () => ({ recordEvent: jest.fn(async () => ({})) }));

const fs = require("fs");
const identity = require("../server/lib/recruitment/automationRules/identityRules");
const stage = require("../server/lib/recruitment/automationRules/stageRules");
const ruleStore = require("../server/lib/recruitment/automationRules/ruleStore");
const { IDENTITY_SAMPLES, STAGE_SAMPLES } = require("../server/lib/recruitment/automationRules/previewSamples");
const di = require("../server/lib/recruitment/documentIntelligence/documentPipeline");
const { PERSISTENCE_DECISIONS, MATCH_LEVELS } = require("../server/lib/recruitment/lifecycleSafety");

const sample = (id) => IDENTITY_SAMPLES.find((s) => s.id === id);
const clone = (v) => JSON.parse(JSON.stringify(v));

describe("Recruitment Identity Rules", () => {
  test("strong identity match proposes the existing recruitment with explained signals", () => {
    const s = sample("strong");
    const r = identity.evaluateIdentityRules({ incoming: s.incoming, candidates: s.candidates });
    expect(r.proposedDecision).toBe("existing");
    expect(r.proposedRecruitmentId).toBe(7);
    const top = r.candidates[0];
    expect(top).toMatchObject({ recruitmentId: 7, outcome: "strong" });
    expect(top.matched).toEqual(expect.arrayContaining(["organization", "exam_post", "advertisement_no", "year"]));
    const advt = top.signals.find((x) => x.signal === "advertisement_no");
    // Original value is kept next to the conservative normalized comparison.
    expect(advt.incoming.original).toBe("Advt. No. CGL-01/2026");
    expect(advt.status).toBe("matched");
    // The 2025 cycle of the same exam is a different recruitment, not a match.
    expect(r.candidates.find((c) => c.recruitmentId === 9).conflicts).toContain("year");
  });

  test("same advertisement number with a different year is ambiguous and goes to review", () => {
    const s = sample("conflict");
    const r = identity.evaluateIdentityRules({ incoming: s.incoming, candidates: s.candidates });
    expect(r.proposedDecision).toBe("uncertain");
    const c7 = r.candidates.find((c) => c.recruitmentId === 7);
    expect(c7.outcome).toBe("ambiguous");
    expect(c7.conflicts).toContain("year");
    expect(c7.matched).toContain("advertisement_no");
    expect(c7.reasons.join(" ")).toMatch(/needs a person/);
  });

  test("missing identifiers never propose a new recruitment", () => {
    const s = sample("missing");
    const r = identity.evaluateIdentityRules({ incoming: s.incoming, candidates: s.candidates });
    expect(r.proposedDecision).toBe("uncertain");
    expect(r.proposedRecruitmentId).toBeNull();
    const r2 = identity.evaluateIdentityRules({ incoming: {}, candidates: [] });
    expect(r2.proposedDecision).toBe("uncertain");
    expect(r2.reasons.join(" ")).toMatch(/required evidence/);
  });

  test("two strong candidates make the identity ambiguous", () => {
    const twin = { ...sample("strong").candidates[0], id: 70, title: "SSC CGL 2026 (duplicate row)" };
    const r = identity.evaluateIdentityRules({ incoming: sample("strong").incoming, candidates: [...sample("strong").candidates, twin] });
    expect(r.proposedDecision).toBe("uncertain");
    expect(r.reasons[0]).toMatch(/2 recruitments match strongly/);
  });

  test("no matching recruitment proposes new; a duplicate input proposes duplicate", () => {
    const s = sample("new");
    expect(identity.evaluateIdentityRules({ incoming: s.incoming, candidates: s.candidates }).proposedDecision).toBe("new");
    expect(identity.evaluateIdentityRules({ incoming: s.incoming, candidates: s.candidates, duplicateOf: { reason: "same PDF" } }).proposedDecision).toBe("duplicate");
  });

  test("signal modes change the decision: required missing evidence and ignored signals", () => {
    const rules = clone(identity.DEFAULT_IDENTITY_RULES);
    rules.signals.advertisement_no.mode = "required";
    const incoming = { organization: "SSC", exam_name: "CGL", recruitment_year: "2026" };
    const r = identity.evaluateIdentityRules({ rules, incoming, candidates: sample("strong").candidates });
    const c7 = r.candidates.find((c) => c.recruitmentId === 7);
    expect(c7.outcome).toBe("insufficient");
    expect(c7.missingRequired).toEqual(["advertisement_no"]);
    expect(r.proposedDecision).toBe("uncertain");

    const ignoring = clone(identity.DEFAULT_IDENTITY_RULES);
    ignoring.signals.year.mode = "ignored";
    const r2 = identity.evaluateIdentityRules({ rules: ignoring, incoming: sample("strong").incoming, candidates: sample("strong").candidates });
    expect(r2.candidates[0].signals.find((x) => x.signal === "year").status).toBe("ignored");
  });

  test("validation rejects unsafe or contradictory settings with plain-language errors", () => {
    const bad = clone(identity.DEFAULT_IDENTITY_RULES);
    bad.signals.organization.mode = "ignored";
    bad.thresholds.possible = 90;
    const v = identity.validateIdentityRules(bad);
    expect(v.ok).toBe(false);
    expect(v.errors.join(" ")).toMatch(/Organization cannot be ignored/);
    expect(v.errors.join(" ")).toMatch(/lower than/);
    expect(identity.validateIdentityRules(identity.DEFAULT_IDENTITY_RULES).ok).toBe(true);
  });
});

describe("Stage Detection Rules", () => {
  const cases = [
    ["notification", "Recruitment Notification 2026", "Applications are invited online for the posts. Apply online."],
    ["corrigendum", "Corrigendum", "Corrigendum regarding the earlier notice."],
    ["exam_date", "Examination Schedule", "Exam schedule for Tier-I is announced."],
    ["admit_card", "Admit Card released", "Download admit card."],
    ["answer_key", "Tentative Answer Key", "Answer keys are uploaded; objections may be submitted."],
    ["result", "Result of Tier-I", "List of qualified candidates (result)."],
    ["final_result", "Final Result", "Final selection list of recommended candidates."]
  ];
  test.each(cases)("detects %s with the rule and words that matched", (expected, title, text) => {
    const r = stage.evaluateStageRules({ title, text });
    expect(r.status).toBe("detected");
    expect(r.detectedStage).toBe(expected);
    const m = r.matches.find((x) => x.stage === expected);
    expect(m.evidence.length).toBeGreaterThan(0);
    expect(m.ruleId).toBe(expected);
  });

  test("a final result is not a plain result (negative signal)", () => {
    const r = stage.evaluateStageRules({ title: "Final Result of CGL 2026", text: "Final Result declared." });
    expect(r.detectedStage).toBe("final_result");
    const plain = r.matches.find((x) => x.stage === "result");
    expect(plain.negative.map((n) => n.keyword)).toContain("final result");
    expect(plain.qualifies).toBe(false);
  });

  test("a multi-stage document is ambiguous and needs review", () => {
    const s = STAGE_SAMPLES.find((x) => x.id === "multi");
    const r = stage.evaluateStageRules(s);
    expect(r.status).toBe("ambiguous");
    expect(r.needsReview).toBe(true);
    expect(stage.compareWithClassifier(r, "result", "high").needsReview).toBe(true);
  });

  test("insufficient evidence goes to review only when the classifier is not confident", () => {
    const r = stage.evaluateStageRules(STAGE_SAMPLES.find((x) => x.id === "none"));
    expect(r.status).toBe("insufficient");
    expect(stage.compareWithClassifier(r, "unknown", "low").needsReview).toBe(true);
    expect(stage.compareWithClassifier(r, "admit_card", "high").needsReview).toBe(false);
  });

  test("disagreement with the classifier is explained and needs review", () => {
    const r = stage.evaluateStageRules({ title: "Admit Card for CGL", text: "Download the admit card." });
    const cmp = stage.compareWithClassifier(r, "result", "high");
    expect(cmp.needsReview).toBe(true);
    expect(cmp.reason).toMatch(/Admit Card.*Result/);
  });

  test("stage rule validation catches a word that is both positive and negative", () => {
    const rules = clone(stage.DEFAULT_STAGE_RULES);
    rules.rules[0].negativeKeywords.push("notification");
    const v = stage.validateStageRules(rules);
    expect(v.ok).toBe(false);
    expect(v.errors.join(" ")).toMatch(/both a stage word/);
  });
});

describe("rule store (file-backed, versioned, isolated per test run)", () => {
  afterEach(() => {
    try {
      fs.unlinkSync(ruleStore.storePath());
    } catch {
      /* no file */
    }
  });

  test("defaults apply until saved; saves need the current version and are recorded", async () => {
    expect(ruleStore.storePath()).not.toMatch(/server[\\/]data/);
    const initial = ruleStore.getRuleSet("identity");
    expect(initial).toMatchObject({ source: "default", rowVersion: 0 });
    const def = clone(initial.definition);
    def.thresholds.existing = 80;
    await expect(ruleStore.saveRuleSet("identity", def, { expectedRowVersion: 3, actor: "admin" })).rejects.toMatchObject({ statusCode: 409, code: "rules_stale" });
    const saved = await ruleStore.saveRuleSet("identity", def, { expectedRowVersion: 0, actor: "admin", reason: "stricter" });
    expect(saved).toMatchObject({ source: "saved", rowVersion: 1, updatedBy: "admin" });
    expect(ruleStore.getActiveDefinition("identity").thresholds.existing).toBe(80);
    const history = ruleStore.listHistory("identity");
    expect(history[0]).toMatchObject({ actor: "admin", reason: "stricter", rowVersion: 1 });
    expect(history[0].changed).toContain("thresholds.existing");
    const reset = await ruleStore.resetRuleSet("identity", { expectedRowVersion: 1, actor: "admin" });
    expect(reset.definition.thresholds.existing).toBe(identity.DEFAULT_IDENTITY_RULES.thresholds.existing);
  });

  test("invalid rules are refused with errors; no actor is refused", async () => {
    const def = clone(stage.DEFAULT_STAGE_RULES);
    def.rules = [];
    await expect(ruleStore.saveRuleSet("stage", def, { expectedRowVersion: 0, actor: "admin" })).rejects.toMatchObject({ statusCode: 400, code: "rules_invalid" });
    await expect(ruleStore.saveRuleSet("stage", stage.DEFAULT_STAGE_RULES, { expectedRowVersion: 0 })).rejects.toMatchObject({ statusCode: 401 });
  });

  test("an unreadable store falls back to defaults and refuses to overwrite it", async () => {
    fs.mkdirSync(require("path").dirname(ruleStore.storePath()), { recursive: true });
    fs.writeFileSync(ruleStore.storePath(), "{ not json");
    const set = ruleStore.getRuleSet("stage");
    expect(set.source).toBe("default");
    expect(set.readError).toMatch(/could not be read/);
    await expect(ruleStore.saveRuleSet("stage", stage.DEFAULT_STAGE_RULES, { expectedRowVersion: 0, actor: "admin" })).rejects.toMatchObject({ code: "rules_store_unreadable" });
  });
});

describe("admin Test Rule previews (controller, no records changed)", () => {
  const res = () => {
    const r = { statusCode: 200, body: null };
    r.status = (c) => ((r.statusCode = c), r);
    r.json = (b) => ((r.body = b), r);
    return r;
  };

  test("stage preview explains matched words, negative words and the decision", async () => {
    const c = require("../server/controllers/admin/automationRules.controller");
    const out = res();
    await c.previewStage({ body: { sampleId: "multi" }, user: { username: "admin" } }, out);
    expect(out.body.success).toBe(true);
    expect(out.body.data).toMatchObject({ status: "ambiguous", decision: "needs_review", recordsChanged: 0, preview: true });
    expect(out.body.data.matches.some((m) => m.evidence.some((e) => e.keywords.length))).toBe(true);
  });

  test("identity preview uses edited (unsaved) rules and rejects invalid ones with reasons", async () => {
    const c = require("../server/controllers/admin/automationRules.controller");
    const ok = res();
    await c.previewIdentity({ body: { sampleId: "strong" } }, ok);
    expect(ok.body.data).toMatchObject({ proposedDecision: "existing", proposedRecruitmentId: 7, recordsChanged: 0 });
    const bad = clone(identity.DEFAULT_IDENTITY_RULES);
    bad.signals.organization.mode = "ignored";
    const refused = res();
    await c.previewIdentity({ body: { sampleId: "strong", definition: bad } }, refused);
    expect(refused.statusCode).toBe(400);
    expect(refused.body.errors.join(" ")).toMatch(/Organization cannot be ignored/);
  });

  test("source monitoring preview explains a title-only change without any network use", async () => {
    const c = require("../server/controllers/admin/sourceMonitoringRules.controller");
    const out = res();
    await c.preview(
      {
        body: {
          rule: { sourceType: "html_listing", detectionMethod: "listing_title_link" },
          previous: { title: "Notice A", link: "https://ssc.gov.in/a.pdf" },
          current: { title: "Notice A (revised)", link: "https://ssc.gov.in/a.pdf" }
        }
      },
      out
    );
    expect(out.body.data).toMatchObject({ status: "changed", changeKind: "listing_title_changed", contentCompared: false, networkUsed: false });
  });
});

describe("pipeline wiring: rules only withhold automatic attach", () => {
  const REC = { id: 7, title: "SSC Combined Graduate Level Examination 2026", department: "Staff Selection Commission", advertisement_no: null, cycle_year: 2026, status: "active" };
  const HEAD = "STAFF SELECTION COMMISSION\nCombined Graduate Level Examination, 2026";
  const BOILERPLATE =
    "Candidates are advised to read the instructions carefully and visit the official website of the Commission regularly for further updates. " +
    "Candidates must carry a valid photo identity card. Mobile phones and electronic gadgets are not permitted inside the examination venue.";
  const analyze = (body, automationRules, title = "Important Notice") => {
    const text = `${HEAD}\n${body}\n${BOILERPLATE}`;
    return di.analyzeOfficialDocument({
      notice: { title, url: "https://ssc.gov.in/notices" },
      extraction: { text, pages: [{ page_number: 1, text, links: [] }], links: [], documentKind: "text" },
      sourcePdfUrl: "https://ssc.gov.in/notice.pdf",
      candidateRecruitments: [REC],
      chat: async () => ({ ok: false, error: "ai_disabled_in_test" }),
      useCache: false,
      referenceYear: 2026,
      automationRules
    });
  };

  test("default rules keep a clear HIGH admit-card match attached and explain it", async () => {
    const a = await analyze("Admit Card released for Combined Graduate Level Examination 2026 Tier-I. Exam Date: 12/09/2026.");
    expect(a.matching.matchLevel).toBe(MATCH_LEVELS.HIGH);
    expect(a.persistence.decision).toBe(PERSISTENCE_DECISIONS.ATTACH);
    expect(a.identityRules.proposedDecision).toBe("existing");
    expect(a.stageRules.detectedStage).toBe("admit_card");
    expect(a.matching.candidates[0].matchedSignals.length).toBeGreaterThan(0);
  });

  test("an admin rule that requires the advertisement number sends the match to review", async () => {
    const strict = clone(identity.DEFAULT_IDENTITY_RULES);
    strict.signals.advertisement_no.mode = "required";
    const a = await analyze("Admit Card released for Combined Graduate Level Examination 2026 Tier-I. Exam Date: 12/09/2026.", { identity: strict });
    expect(a.persistence).toMatchObject({ decision: PERSISTENCE_DECISIONS.NEEDS_MATCHING, reason: "identity_rules_require_review" });
    expect(a.validation.problems.map((p) => p.code)).toContain("IDENTITY_RULES_REVIEW");
  });

  test("an ambiguous multi-stage document is sent to review even on a HIGH identity match", async () => {
    const a = await analyze("Answer Key and Result of Combined Graduate Level Examination 2026 Tier-I declared.", undefined, "Answer Key and Result");
    expect(a.stageRules.status).toBe("ambiguous");
    expect(a.persistence.decision).not.toBe(PERSISTENCE_DECISIONS.ATTACH);
  });

  test("disabled rules add no strictness", async () => {
    const off = { identity: { ...clone(identity.DEFAULT_IDENTITY_RULES), enabled: false }, stage: { ...clone(stage.DEFAULT_STAGE_RULES), enabled: false } };
    const a = await analyze("Answer Key and Result of Combined Graduate Level Examination 2026 Tier-I declared.", off, "Answer Key and Result");
    expect(a.persistence.reason).not.toBe("stage_rules_require_review");
    expect(a.persistence.reason).not.toBe("identity_rules_require_review");
  });
});
