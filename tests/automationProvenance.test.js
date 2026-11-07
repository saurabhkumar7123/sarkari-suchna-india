"use strict";

/**
 * Automation is identified by server-side provenance (async scope / Symbol marker), never by a
 * client-supplied actor name. Name checks may only refuse more. Covers the association audit
 * service, the production-runtime entry points and a real binding service call.
 */

jest.mock("../server/repositories/enterprise/auditEnterprise.repository", () => ({ recordEvent: jest.fn(async () => ({})) }));
jest.mock("../server/lib/enterprise/base/schemaGuard", () => ({ tableExists: jest.fn(async () => true) }));

const provenance = require("../server/lib/recruitment/automationProvenance");
const associationAudit = require("../server/services/associationAudit.service");

const HUMAN = { actor: "reviewer-1", actorId: "4", workflow: "review_center.attach" };

describe("automation provenance scope", () => {
  test("isAutomationScope is true only inside runAsAutomation, across awaits", async () => {
    expect(provenance.isAutomationScope()).toBe(false);
    const seen = await provenance.runAsAutomation("production_runtime", async () => {
      await new Promise((r) => setTimeout(r, 1));
      return [provenance.isAutomationScope(), provenance.automationScopeWorkflow()];
    });
    expect(seen).toEqual([true, "production_runtime"]);
    expect(provenance.isAutomationScope()).toBe(false);
  });

  test("nested scopes keep the outer workflow; automationEntry keeps args, this and the result", async () => {
    const target = {
      factor: 3,
      fn: provenance.automationEntry("site_worker", async function scaled(n) {
        return [n * this.factor, provenance.automationScopeWorkflow()];
      })
    };
    const out = await provenance.runAsAutomation("production_runtime", () => target.fn(2));
    expect(out).toEqual([6, "production_runtime"]);
    expect(await target.fn(5)).toEqual([15, "site_worker"]);
    expect(target.fn.name).toBe("scaled");
  });

  test("the marker is a Symbol: JSON from a request can never carry it", () => {
    const marked = provenance.markAutomation({ actor: "system:x" });
    expect(provenance.hasAutomationMark(marked)).toBe(true);
    expect(provenance.hasAutomationMark({ ...marked })).toBe(true);
    const fromJson = JSON.parse(JSON.stringify(marked));
    expect(provenance.hasAutomationMark(fromJson)).toBe(false);
    expect(provenance.hasAutomationMark(JSON.parse('{"Symbol(ssi.automationProvenance)":true}'))).toBe(false);
  });
});

describe("associationAudit automation detection", () => {
  test("a human context is human outside the scope and automation inside it", async () => {
    expect(associationAudit.isAutomationContext(HUMAN)).toBe(false);
    await provenance.runAsAutomation("production_runtime", async () => {
      expect(associationAudit.isAutomationContext(HUMAN)).toBe(true);
      expect(() => associationAudit.assertAutomationMayNotBind(HUMAN, null, { recruitmentId: 9 })).toThrow(
        expect.objectContaining({ statusCode: 403, code: "automation_recruitment_binding_forbidden" })
      );
      // Clearing or keeping an association stays allowed for automation.
      expect(() => associationAudit.assertAutomationMayNotBind(HUMAN, { recruitmentId: 9 }, { recruitmentId: null })).not.toThrow();
      expect(() => associationAudit.assertAutomationMayNotBind(HUMAN, { recruitmentId: 9 }, { recruitmentId: 9 })).not.toThrow();
    });
  });

  test("automationAuditContext carries the trusted marker; a renamed actor is still automation", () => {
    const ctx = associationAudit.automationAuditContext("production_runtime.review_queue");
    expect(provenance.hasAutomationMark(ctx)).toBe(true);
    expect(associationAudit.isAutomationContext({ ...ctx, actor: "reviewer-1", automation: undefined })).toBe(true);
  });

  test("a signed-in person named like a system actor is recorded as a person, never as automation", () => {
    const req = { user: { id: 3, username: "system:monitoring" }, headers: {}, ip: "127.0.0.1" };
    const ctx = associationAudit.auditContextFromRequest(req, { workflow: "generator.draft_save" });
    expect(ctx.actor).toBe("user:system:monitoring");
    expect(associationAudit.isAutomationContext(ctx)).toBe(false);
    expect(associationAudit.auditContextFromRequest({ user: { username: "editor" } }).actor).toBe("editor");
    expect(associationAudit.auditContextFromRequest({}).actor).toBeNull();
  });

  test("legacy name / flag checks still refuse (they can only add refusals)", () => {
    expect(associationAudit.isAutomationContext({ actor: "system:site_worker.check" })).toBe(true);
    expect(associationAudit.isAutomationContext({ actor: "someone", automation: true })).toBe(true);
  });
});

describe("binding services refuse attaches made inside the automation scope", () => {
  beforeEach(() => jest.resetModules());

  test("bindDraftRecruitmentLinkage with a human-looking audit is refused when called by automation", async () => {
    jest.doMock("../server/repositories/generatorDraft.repository", () => ({
      tableExists: jest.fn(async () => true),
      linkageColumnsExist: jest.fn(async () => true),
      findByIdForUpdate: jest.fn(),
      updateDraftLinkage: jest.fn(),
      findById: jest.fn()
    }));
    jest.doMock("../server/repositories/recruitment.repository", () => ({ getRecruitmentById: jest.fn(async (id) => ({ id })) }));
    jest.doMock("../server/repositories/enterprise/auditEnterprise.repository", () => ({ recordEvent: jest.fn(async () => ({})) }));
    const scope = require("../server/lib/recruitment/automationProvenance");
    const drafts = require("../server/services/generatorDraft.service");
    const repo = require("../server/repositories/generatorDraft.repository");
    await expect(
      scope.runAsAutomation("production_runtime", () => drafts.bindDraftRecruitmentLinkage(5, { recruitmentId: 9 }, { actor: "reviewer-1", workflow: "x" }))
    ).rejects.toMatchObject({ statusCode: 403, code: "automation_recruitment_binding_forbidden" });
    expect(repo.findByIdForUpdate).not.toHaveBeenCalled();
    expect(repo.updateDraftLinkage).not.toHaveBeenCalled();
  });
});

describe("production runtime entry points run inside the automation scope", () => {
  test("runProductionDetectionPipeline, persistDraft and persistReviewQueue are wrapped by automationEntry", () => {
    jest.isolateModules(() => {
      const wrapped = [];
      jest.doMock("../server/lib/recruitment/automationProvenance", () => {
        const actual = jest.requireActual("../server/lib/recruitment/automationProvenance");
        return {
          ...actual,
          automationEntry: (workflow, fn) => {
            wrapped.push([workflow, fn.name]);
            return actual.automationEntry(workflow, fn);
          }
        };
      });
      const runtime = require("../server/lib/recruitment/productionRuntime");
      expect(wrapped).toEqual([
        ["production_runtime", "runProductionDetectionPipeline"],
        ["production_runtime.draft_save", "persistDraft"],
        ["production_runtime.review_queue", "persistReviewQueue"]
      ]);
      expect(runtime.runProductionDetectionPipeline.name).toBe("runProductionDetectionPipeline");
    });
  });
});
