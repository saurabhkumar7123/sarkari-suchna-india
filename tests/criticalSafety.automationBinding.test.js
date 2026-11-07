"use strict";

/**
 * Automation (monitoring / production runtime / workers) never attaches, creates or annotates a
 * recruitment — not on a HIGH match, not with every flag ON. Enforced in the service layer (the
 * audited association write), not only in the runtime or the UI.
 */

const fs = require("fs");
const path = require("path");

const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");

describe("lifecycleSafety: matching outcomes are proposals", () => {
  const safety = require("../server/lib/recruitment/lifecycleSafety");
  const { MATCH_LEVELS, PERSISTENCE_DECISIONS } = safety;

  test.each(Object.values(MATCH_LEVELS))("canAutoAttach(%s) is false", (level) => {
    expect(safety.canAutoAttach(level)).toBe(false);
  });

  test("ATTACH on a HIGH match becomes NEEDS_MATCHING with an attach proposal", () => {
    const decision = safety.resolvePersistenceDecision({ eventType: "admit_card", matchLevel: "HIGH" });
    expect(decision.decision).toBe(PERSISTENCE_DECISIONS.ATTACH);
    const out = safety.toHumanReviewPersistence(decision, { matchLevel: "HIGH", selectedRecruitmentId: 41 });
    expect(out).toMatchObject({
      decision: PERSISTENCE_DECISIONS.NEEDS_MATCHING,
      reason: "human_approval_required:high_confidence_match",
      proposal: { action: "attach", recruitmentId: 41, matchLevel: "HIGH", requiresHumanApproval: true }
    });
  });

  test("CREATE_ELIGIBLE becomes NEEDS_MATCHING with a create_parent proposal (no recruitment id)", () => {
    const out = safety.toHumanReviewPersistence(
      { decision: PERSISTENCE_DECISIONS.CREATE_ELIGIBLE, reason: "announcement_no_match_high_identity" },
      { matchLevel: "NO_MATCH", selectedRecruitmentId: null }
    );
    expect(out).toMatchObject({ decision: "NEEDS_MATCHING", proposal: { action: "create_parent", recruitmentId: null } });
  });

  test("ambiguous / medium / low / conflict / unbound are returned unchanged", () => {
    for (const level of ["AMBIGUOUS", "MEDIUM", "LOW", "HARD_NEGATIVE"]) {
      const d = safety.resolvePersistenceDecision({ eventType: "admit_card", matchLevel: level });
      expect(safety.toHumanReviewPersistence(d, { matchLevel: level })).toBe(d);
      expect(d.decision).toBe(PERSISTENCE_DECISIONS.NEEDS_MATCHING);
    }
    const unbound = { decision: PERSISTENCE_DECISIONS.UNBOUND, reason: "x" };
    expect(safety.toHumanReviewPersistence(unbound, null)).toBe(unbound);
    expect(safety.toHumanReviewPersistence(null)).toBeNull();
  });
});

describe("associationAudit: an automation actor cannot bind a recruitment", () => {
  let audit;
  let recorded;
  let conn;

  beforeEach(() => {
    jest.resetModules();
    recorded = [];
    jest.doMock("../server/repositories/enterprise/auditEnterprise.repository", () => ({
      recordEvent: jest.fn(async (e) => recorded.push(e))
    }));
    jest.doMock("../server/lib/enterprise/base/schemaGuard", () => ({ tableExists: jest.fn(async () => true) }));
    conn = { query: jest.fn(async () => [{ affectedRows: 1 }]) };
    audit = require("../server/services/associationAudit.service");
  });

  afterAll(() => {
    jest.dontMock("../server/repositories/enterprise/auditEnterprise.repository");
    jest.dontMock("../server/lib/enterprise/base/schemaGuard");
    jest.resetModules();
  });

  const none = { recruitmentId: null, recruitmentEventId: null };

  test.each([
    ["system:production_runtime.strong_match"],
    ["system:production_runtime.review_queue"],
    ["system:site_worker"],
    ["system:monitoring.dry_run"],
    ["system:automation"]
  ])("%s binding → 403, no audit row inserted", async (actor) => {
    await expect(
      audit.recordAssociationChange(conn, {
        entityType: "generator_draft",
        entityId: 8,
        action: "draft.recruitment.bind",
        previous: none,
        next: { recruitmentId: 41, recruitmentEventId: null },
        context: { actor, workflow: "x" }
      })
    ).rejects.toMatchObject({ statusCode: 403, code: "automation_recruitment_binding_forbidden" });
    expect(conn.query).not.toHaveBeenCalled();
  });

  test("an automation-marked context with any actor name is refused too, also when moving to another recruitment", async () => {
    await expect(
      audit.recordAssociationChange(conn, {
        entityType: "monitoring_update",
        entityId: 6,
        action: "update.recruitment.rebind",
        previous: { recruitmentId: 40, recruitmentEventId: null },
        next: { recruitmentId: 41, recruitmentEventId: null },
        context: audit.automationAuditContext("anything")
      })
    ).rejects.toMatchObject({ code: "automation_recruitment_binding_forbidden" });
  });

  test("automation may keep or clear an association (no new binding)", async () => {
    const ctx = audit.automationAuditContext("production_runtime.review_draft_link");
    await audit.recordAssociationChange(conn, { entityType: "recruitment_review", entityId: 13, action: "review_item.draft.link", previous: { draftId: null }, next: { draftId: 5 }, context: ctx });
    await audit.recordAssociationChange(conn, { entityType: "generator_draft", entityId: 8, action: "draft.recruitment.unbind", previous: { recruitmentId: 41, recruitmentEventId: null }, next: none, context: ctx });
    await audit.recordAssociationChange(conn, { entityType: "generator_draft", entityId: 8, action: "draft.recruitment.save", previous: { recruitmentId: 41, recruitmentEventId: null }, next: { recruitmentId: 41, recruitmentEventId: 90 }, context: ctx });
    expect(conn.query).toHaveBeenCalledTimes(3);
  });

  test("a signed-in person (and a non-automation system workflow) may bind", async () => {
    for (const actor of ["reviewer-1", "system:template_builder", "system:generator_draft.save"]) {
      await audit.recordAssociationChange(conn, {
        entityType: "generator_draft",
        entityId: 8,
        action: "draft.recruitment.bind",
        previous: none,
        next: { recruitmentId: 41, recruitmentEventId: null },
        context: { actor, workflow: "review_center.needs_matching_attach" }
      });
    }
    expect(conn.query).toHaveBeenCalledTimes(3);
  });

  test("runAuditedAssociationChange refuses before opening a transaction and records the rejection", async () => {
    const work = jest.fn();
    await expect(
      audit.runAuditedAssociationChange(
        {
          entityType: "recruitment_review",
          entityId: null,
          action: "review_item.recruitment.create_bound",
          context: audit.systemAuditContext("production_runtime.review_queue"),
          requested: { recruitmentId: 41, recruitmentEventId: null }
        },
        work
      )
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(work).not.toHaveBeenCalled();
    expect(recorded).toEqual([
      expect.objectContaining({ eventType: "association_change_rejected", status: "rejected", actor: "system:production_runtime.review_queue" })
    ]);
  });

  test("a client cannot pose as a person through the request body", () => {
    const ctx = audit.auditContextFromRequest({ user: { username: "editor" }, headers: {}, body: { automation: false, actor: "x" } }, { workflow: "w" });
    expect(ctx.actor).toBe("editor");
    expect(audit.isAutomationContext(ctx)).toBe(false);
  });
});

describe("recruitment create / attach paths: only human workflows", () => {
  test("the production runtime has no recruitment write, binding or extended-metadata call left", () => {
    const src = read("server/lib/recruitment/productionRuntime/index.js");
    expect(src).not.toMatch(/createAnnouncementRecruitment|persistStrongMatchLinkage|bindDraftRecruitmentLinkage|bindReviewItemRecruitment|recruitment\.upsertExtended|canAutoAttach/);
    expect(src).toMatch(/toHumanReviewPersistence\(persistence, evaluation\)/);
  });

  test("worker and pipeline facade reach recruitments only through the runtime", () => {
    for (const rel of ["server/services/workers/siteWorker.js", "server/lib/monitoringBot/pipelineIntegration/index.js"]) {
      const src = read(rel);
      expect(src).not.toMatch(/createRecruitment|bindDraftRecruitmentLinkage|bindReviewItemRecruitment|linkUpdate\(|persistStrongMatchLinkage|createAnnouncementRecruitment/);
    }
  });

  test("Template Builder: a HIGH match is proposed and create-draft binds only a human-resolved match", () => {
    const tb = require("../server/lib/recruitment/templateBuilder");
    const { MATCH_LEVELS, PERSISTENCE_DECISIONS } = require("../server/lib/recruitment/lifecycleSafety");
    const analysis = {
      matching: { matchLevel: MATCH_LEVELS.HIGH, selectedRecruitmentId: 41, candidates: [{ kind: "recruitment", id: 41, level: "HIGH" }] },
      persistence: { decision: PERSISTENCE_DECISIONS.ATTACH, reason: "high_confidence_match" }
    };
    expect(tb.deriveMatchStatus({ family: "RESULT", analysis })).toMatchObject({ status: "proposed_match", recruitmentId: null, blocksPublication: true });
    const svc = read("server/services/templateBuilder.service.js");
    expect(svc).toMatch(/result\.matching && !result\.matching\.blocksPublication && result\.matching\.recruitmentId/);
  });

  test("Template Builder publish gate: a legacy automatic 'matched' binding must be confirmed by a person", () => {
    const { evaluateTemplateDraftPublishGate } = require("../server/lib/recruitment/templateBuilder/publishGate");
    const te = (status) => ({
      rules: [{ key: "exam_date", requirement: "required", enabled: true }],
      fields: [{ key: "exam_date", state: "verified", correction: { by: "editor", at: "2026-10-01", action: "verify" } }],
      extraction: { reliable: true },
      classification: { family: "ADMIT_CARD" },
      matching: { status }
    });
    const row = (status) => ({ id: 9, status: "draft", recruitment_id: 41, payload: { templateExtraction: te(status) } });
    const legacy = evaluateTemplateDraftPublishGate(row("matched"));
    expect(legacy.allowed).toBe(false);
    expect(legacy.blocks.map((b) => b.message).join(" ")).toMatch(/attached automatically[\s\S]*must confirm/);
    const human = evaluateTemplateDraftPublishGate(row("resolved_by_human"));
    expect(human.blocks.filter((b) => /attached automatically/.test(b.message))).toEqual([]);
  });

  test("Auto-Publish stays hard-locked and every automation flag defaults OFF (Telegram included)", () => {
    const flags = jest.requireActual("../server/config/automationFlags");
    const current = flags.getAutomationFlags();
    expect(current.AUTO_PUBLISH_ENABLED).toBe(false);
    expect(flags.isAutoPublishBlocked()).toBe(true);
    expect(flags.isAutomationDormant()).toBe(true);
    expect(current.RECRUITMENT_PIPELINE_ENABLED).not.toBe(true);
    expect(current.PRODUCTION_MONITORING_ENABLED).not.toBe(true);
    expect(current.TELEGRAM_DELIVERY_ENABLED).not.toBe(true);
  });
});
