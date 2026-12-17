"use strict";

/**
 * Deterministic coverage for the four authenticated UI blockers
 * + Generator ownership / events-probe fixes.
 * Static + pure-helper assertions — no DB wipe, no automation activation.
 */
const fs = require("fs");
const path = require("path");
const {
  deriveAuthoritativeStageFromEvents,
  selectAuthoritativeEvent
} = require("../server/lib/recruitment/authoritativeRecruitmentStage");

const root = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

// The separate Page Manager is retired: recruitment pages (stage, binding, repair) are managed in
// Recruitment Details, unbound pages in Recruitment Manager → Standalone Pages.
const recruitmentOpsJs = read("public/assets/js/admin-recruitment-operations.js");
const recruitmentsHtml = read("private/admin-recruitments.html");
const standaloneJs = read("public/assets/js/admin-standalone-pages.js");
const pageController = read("server/controllers/admin/page.controller.js");
const generatorJs = read("public/assets/js/generator.js");
const automationFlags = read("server/config/automationFlags.js");

describe("UI blocker fix — recruitment stage authority (Recruitment Details)", () => {
  test("1: the recruitment page's stage comes from the authoritative Event, not page.status", () => {
    expect(pageController).toContain("getAuthoritativeRecruitmentStage");
    expect(pageController).toContain("authoritativeEventType");
    expect(recruitmentsHtml).toContain("Current Stage");
    expect(read("private/admin-published-pages.html")).toContain("Listing status");
    // Recruitment Details picks the active / pending event (never superseded / cancelled) for the stage.
    const pick = recruitmentOpsJs.slice(recruitmentOpsJs.indexOf("function selectAuthoritativeEventClient("), recruitmentOpsJs.indexOf("function currentStageLabel("));
    expect(pick).toContain('new Set(["superseded", "cancelled"])');
    expect(pick).toContain('["active", "pending"]');
    const label = recruitmentOpsJs.slice(recruitmentOpsJs.indexOf("function currentStageLabel("), recruitmentOpsJs.indexOf("function computeRepairState("));
    expect(label).toContain("selectAuthoritativeEventClient(events)");
    expect(label).not.toMatch(/\.status\b/);
    // Standalone Pages never derive a recruitment stage from page.status.
    expect(standaloneJs).not.toMatch(/stageLabel|Current Stage/);
  });

  test("2–4: Event authority excludes superseded/cancelled; neutral when none", () => {
    const stage = deriveAuthoritativeStageFromEvents(
      [
        { id: 1, event_type: "notification", status: "superseded", sequence_order: 1 },
        { id: 2, event_type: "admit_card", status: "cancelled", sequence_order: 2 }
      ],
      { lifecycleStateProjection: "open" }
    );
    expect(stage.authority).toBe("projection_fallback");
    expect(stage.eventType).toBe(null);
    expect(
      selectAuthoritativeEvent([
        { id: 3, event_type: "result", status: "active", sequence_order: 5 },
        { id: 4, event_type: "notification", status: "active", sequence_order: 1 }
      ]).event_type
    ).toBe("result");

    // Without an authoritative event the stage falls back to the lifecycle projection (never page.status).
    expect(recruitmentOpsJs).toContain('labelize(selected?.lifecycle_state || "announced")');
  });
});

describe("UI blocker fix — page versions removed", () => {
  test("5–6: no version rollback / restore of a live page; bulk actions keep confirm:true", () => {
    expect(fs.existsSync(path.join(root, "public/assets/js/admin-page-manager.js"))).toBe(false);
    for (const js of [standaloneJs, recruitmentOpsJs]) {
      expect(js).not.toContain('textContent = "Versions"');
      expect(js).not.toContain("openPageVersionHistory");
      expect(js).not.toContain("/api/admin/enterprise-persistence/versions/page/");
    }
    // History is read-only (compare); Restore is offered only for rows in Trash.
    const actions = standaloneJs.slice(standaloneJs.indexOf("function rowActions("), standaloneJs.indexOf("function selectable("));
    expect(actions.indexOf("data-sp-restore")).toBeGreaterThan(actions.indexOf('if (state.view === "trash")'));
    expect(standaloneJs).toMatch(/bulk-regenerate", \{ method: "POST", body: \{ slugs, confirm: true \} \}/);
    expect(fs.existsSync(path.join(root, "server/lib/recruitment/pageRestore.js"))).toBe(false);
  });
});

describe("UI blocker fix — Generator slug UPDATE mode", () => {
  test("7–10: ?slug= existing page forces UPDATE; draft UPDATE; create remains create", () => {
    expect(generatorJs).toContain("loadPageFromURL");
    expect(generatorJs).toContain("updateRecruitmentContextCard()");
    // After oldSlug set, context card must refresh (blocker root cause).
    const loadFn = generatorJs.slice(
      generatorJs.indexOf("async function loadPageFromURL"),
      generatorJs.indexOf("// ================= SEARCH =================")
    );
    expect(loadFn).toContain('oldSlug").value');
    expect(loadFn).toContain("setPageUrlLocked(true)");
    expect(loadFn).toContain("updateRecruitmentContextCard()");
    expect(loadFn).toContain("applyCanonicalPageOwnershipFromAdminPage");

    // live-first mode selection.
    expect(generatorJs).toMatch(
      /if \(live\) \{\s*modeLabel = "UPDATE EXISTING PAGE"/
    );
    expect(generatorJs).toContain("CREATE NEW CANONICAL PAGE");
    expect(generatorJs).toContain("UPDATE EXISTING PAGE · slug locked");
  });
});

describe("UI blocker fix — Repair UI", () => {
  test("11–13: repair is shown in Recruitment Details; binding is a human action there; no auto-bind", () => {
    expect(recruitmentOpsJs).toContain("REPAIR REQUIRED — missing canonical page");
    expect(recruitmentOpsJs).toContain("REPAIR REQUIRED — ambiguous canonical pages");
    // No manual page attach: a page is linked only by publishing the recruitment's draft.
    expect(recruitmentsHtml).not.toContain('id="pageLinkForm"');
    expect(recruitmentOpsJs).not.toContain("/api/admin/page-linkages");
    // Standalone Pages: unbound rows with recruitment history are only offered a re-bind link.
    expect(standaloneJs).toContain("Former Recruitment #");
    expect(standaloneJs).not.toContain("page-linkages");
    expect(read("server/services/associationAudit.service.js")).toContain("automation_recruitment_binding_forbidden");
    expect(pageController).toContain("recruitmentLinkage");
    expect(pageController).toContain('"orphan"');
    expect(pageController).toContain('"unbound"');
    expect(pageController).toContain('"bound"');
  });
});

describe("UI blocker fix — safety unchanged", () => {
  test("14–16: Human publish gate + automation remain off", () => {
    expect(generatorJs).toContain("Manual Publish");
    expect(automationFlags).toContain("AUTO_PUBLISH_ENABLED: false");
    expect(automationFlags).toContain("AUTO_DRAFT_ENABLED: false");
    expect(automationFlags).toContain("LIVE_CRAWLER_ENABLED: false");
    expect(automationFlags).toContain("PRODUCTION_MONITORING_ENABLED: false");
    expect(automationFlags).toContain("RECRUITMENT_PIPELINE_ENABLED: false");
    expect(automationFlags).toContain("TELEGRAM_DELIVERY_ENABLED: false");
    expect(automationFlags).toContain("SCHEDULER_ACTIVATION_ENABLED: false");
    expect(automationFlags).toContain("WORKER_ACTIVATION_ENABLED: false");
    expect(automationFlags).toContain("CRON_ACTIVATION_ENABLED: false");
  });
});

describe("Generator Issue 1 — no default recruitment events probe", () => {
  test("A: CREATE probe must not call /recruitments/1/events", () => {
    expect(generatorJs).not.toContain("/api/admin/recruitments/1/events");
    expect(generatorJs).not.toMatch(/recruitments\/1\/events/);
    const probeFn = generatorJs.slice(
      generatorJs.indexOf("async function probeEditorialAttachmentFlag"),
      generatorJs.indexOf("function formatRecruitmentOptionLabel")
    );
    expect(probeFn).toContain("/api/admin/recruitments?limit=1");
    expect(probeFn).not.toMatch(/\/events/);
  });

  test("A/E: stage events are loaded only for a real draft and recruitment ID", () => {
    const fn = generatorJs.slice(generatorJs.indexOf("async function loadStageOptions"), generatorJs.indexOf("async function handleUpdateContextAction"));
    expect(fn).toContain("if (!rid)");
    expect(fn).toContain("/stage-options");
    expect(fn).toMatch(/encodeURIComponent\(row\.id\)/);
    expect(fn).toMatch(/encodeURIComponent\(rid\)/);
  });
});

describe("Generator Issue 2 — canonical ownership on slug load", () => {
  test("B: getAdminPageBySlug returns Page Manager ownership fields", () => {
    expect(pageController).toContain("resolveCanonicalPageRecruitmentOwnership");
    const getFn = pageController.slice(
      pageController.indexOf("const getAdminPageBySlug"),
      pageController.indexOf("const checkDuplicatePages")
    );
    expect(getFn).toContain("recruitmentTitle");
    expect(getFn).toContain("recruitmentBound");
    expect(getFn).toContain("recruitmentLinkage");
    expect(getFn).toContain("authoritativeEventType");
    expect(getFn).toContain("ownership.recruitment_id");
  });

  test("B: Generator applies ownership from admin page payload (bound)", () => {
    expect(generatorJs).toContain("applyCanonicalPageOwnershipFromAdminPage");
    expect(generatorJs).toContain("__generatorPageOwnership");
    expect(generatorJs).toContain("pageOwn.recruitmentBound");
    const applyFn = generatorJs.slice(
      generatorJs.indexOf("async function applyCanonicalPageOwnershipFromAdminPage"),
      generatorJs.indexOf("function storedRecruitmentBindingForPublish")
    );
    expect(applyFn).toContain("recruitmentBound");
    expect(applyFn).toContain("window.__generatorPageOwnership = {");
    expect(applyFn).not.toMatch(/auto-?bind/i);
    expect(applyFn).toContain("recruitmentLinkage");
    expect(applyFn).toMatch(/linkage === "bound" && Number\.isInteger\(rid\) && rid > 0/);
  });

  test("C: unbound/orphan keeps NOT BOUND + repair guidance; no guessing", () => {
    expect(generatorJs).toContain("REPAIR REQUIRED: page not linked to a Recruitment");
    expect(generatorJs).toContain("REPAIR REQUIRED: linked recruitment missing");
    expect(generatorJs).toContain('"NOT BOUND"');
    const applyFn = generatorJs.slice(
      generatorJs.indexOf("async function applyCanonicalPageOwnershipFromAdminPage"),
      generatorJs.indexOf("function storedRecruitmentBindingForPublish")
    );
    expect(applyFn).not.toMatch(/page\.title/);
    expect(applyFn).not.toMatch(/page\.slug/);
  });

  test("D: invalid/missing slug path does not invent recruitment fallback", () => {
    const loadFn = generatorJs.slice(
      generatorJs.indexOf("async function loadPageFromURL"),
      generatorJs.indexOf("// ================= SEARCH =================")
    );
    expect(loadFn).toContain("if(!slug) return;");
    expect(loadFn).toMatch(
      /if \(!data\.ok \|\| !data\.body \|\| !data\.body\.success \|\| !data\.body\.data\) \{\s*if \(data\.status === 404\) showPageNotLive\(slug\);\s*return;\s*\}/
    );
    expect(loadFn).not.toMatch(/recruitment_id\s*=\s*1/);
    expect(loadFn).not.toContain("/recruitments/1/");
  });
});
