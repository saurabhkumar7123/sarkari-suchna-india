"use strict";

/**
 * Focused IA tests: Recruitments simplification + Review Center / Needs Matching.
 */
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

describe("Recruitments IA simplification", () => {
  test("/admin/recruitments is the primary recruitment workspace without workflow dump", () => {
    const html = read("private/admin-recruitments.html");
    expect(html).toContain('id="romPageTitle"');
    expect(html).toContain(">Recruitments</h1>");
    expect(html).toContain('id="newRecruitmentBtn"');
    expect(html).toContain("New Recruitment");
    expect(html).not.toContain('data-adm-wf="recruitments"');
    expect(html).not.toContain('data-adm-wf="events"');
    expect(html).not.toContain("Where am I");
    expect(html).not.toContain("admin-ops-flow");
    expect(html).not.toContain("rom-workflow");
    expect(html).not.toContain('data-workspace="events"');
    expect(html).toContain("Manual Publish");
    // Page-purpose explainer copy intentionally removed from Recruitments head.
    expect(html).not.toMatch(/One recruitment = one permanent public page/i);
  });

  test("New Recruitment copy and existing actions remain available", () => {
    const html = read("private/admin-recruitments.html");
    expect(html).not.toMatch(/Create a recruitment record when this vacancy does not already exist/i);
    expect(html).toContain('id="newRecruitmentBtn"');
    expect(html).toContain('id="recruitmentForm"');
    expect(html).toContain('id="recruitmentSearch"');
    expect(html).toContain("Event Timeline");
    expect(html).toContain("Recruitment Draft");
    expect(html).not.toContain("Page linkage");
    expect(html).not.toContain('id="recruitmentStateFilter"');
    expect(html).toContain("1. Add Stage");
    expect(html).not.toContain("manualUpdateForm");
    expect(html).toContain("Shared Runtime Preview");
    expect(html).toContain(">Editorial Review</a>");
  });

  test("Event Timeline does not duplicate the main Recruitment Manager", () => {
    const html = read("private/admin-recruitments.html");
    const css = read("public/assets/css/admin/admin-design-system.css");
    const js = read("public/assets/js/admin-recruitment-operations.js");
    const nav = read("public/assets/js/admin-nav.js");

    expect(html).toContain('id="eventTimeline"');
    expect(html).toContain('id="recruitmentEventsSection"');
    expect(html).not.toContain('href="/admin/recruitments#eventTimeline"');
    expect(html).not.toContain("/admin/event-timeline");
    expect(css).not.toMatch(
      /body\[data-admin-hash="eventTimeline"\]\s*\[data-workspace="recruitments"\]/
    );
    expect(js).toContain("handleEventTimelineHash");
    expect(js).toContain("focusEventTimeline");
    expect(nav).not.toContain('navLink("/admin/recruitments#eventTimeline"');
  });

  test("sidebar has Recruitments + Review Center; no Needs Matching / Timeline duplicates", () => {
    const nav = read("public/assets/js/admin-nav.js");
    expect(nav).toContain('ADMIN_NAV_VERSION = "43"');
    expect(nav).toContain(
      'navLink("/admin/recruitments", "/admin/recruitments", I.rec, "Recruitments"'
    );
    expect(nav).toContain(
      'navLink("/admin/recruitment-review-queue", "/admin/recruitment-review-queue", I.review, "Review Center"'
    );
    expect(nav).not.toContain(
      'navLink("/admin/recruitment-review-queue?status=needs_matching"'
    );
    expect(nav).not.toContain('"Recruitment Timeline"');
    expect(nav).not.toMatch(/navLink\([^)]*"Needs Matching"/);
    expect(nav).toContain("not a separate sidebar item");
  });

  test("Review Center clarifies Needs Matching as a filter; query still works", () => {
    const html = read("private/admin-recruitment-review-queue.html");
    const wf = read("public/assets/js/admin-workflow-ia.js");
    const rrq = read("public/assets/js/admin-recruitment-review-queue.js");
    const css = read("public/assets/css/admin/recruitment-review-queue.css");

    expect(html).not.toMatch(/Operational decisions/i);
    expect(html).toMatch(/Needs Matching/);
    expect(html).toContain('data-rrq-status="needs_matching"');
    expect(html).toContain('id="rrqFilterLegend"');
    expect(html).toContain("Attach to existing Recruitment");
    expect(html).toContain('data-field="source_url"');
    expect(html).not.toContain('aria-label="Review workflow"');
    expect(html).toContain("recruitment-review-queue.css?v=23");
    expect(html).toContain("admin-recruitment-review-queue.js?v=48");
    expect(html).toContain('aria-label="Filter by Status"');
    expect(html).toContain('id="rrqStatusChips"');
    expect(css).toContain(".rrq-status-filters");
    expect(css).toContain(".rrq-status-filters__controls button.is-active");
    expect(wf).toMatch(/Needs Matching is a status filter/i);
    expect(wf).toContain("Review Center · Needs Matching");
    expect(rrq).toContain("Showing: Needs Matching");
    expect(rrq).toContain('status === "needs_matching"');
    expect(rrq).toContain("nextStepMessage");
    expect(rrq).toContain("setAttachSelection");
    expect(rrq).toContain("rrq-cell-title");
    expect(rrq).toContain("syncListDetailChrome");
    expect(rrq).toContain("rrq-layout--detail-only");
    expect(rrq).toContain("closeReviewDetail");
    expect(rrq).toContain("syncReviewUrl");
    expect(css).toContain(".rrq-layout.rrq-layout--detail-only");
    expect(css).toContain("body.rrq-detail-active");
    expect(css).toContain("table-layout: fixed");
    expect(css).toContain(".rrq-cell-title");
  });

  test("list shows human-readable recruitment fields; create success includes name", () => {
    const html = read("private/admin-recruitments.html");
    const js = read("public/assets/js/admin-recruitment-operations.js");
    expect(html).toContain("Recruitment Name");
    expect(html).toContain("Organization");
    expect(html).toContain("Exam / post");
    const header = html.slice(html.indexOf("<thead><tr>"), html.indexOf("</thead>"));
    expect(header.indexOf("Recruitment Name")).toBeGreaterThan(-1);
    expect(header.indexOf(">Public Title<")).toBeGreaterThan(header.indexOf("Recruitment Name"));
    expect(header.indexOf("Organization")).toBeGreaterThan(header.indexOf(">Public Title<"));
    expect(js).toContain("Recruitment created successfully —");
    expect(js).toContain("row.post_name");
    expect(js).toContain("if (!steps.length) return");
  });

  test("safety flags unchanged", () => {
    const flags = read("server/config/automationFlags.js");
    expect(flags).toContain("AUTO_PUBLISH_ENABLED: false");
    expect(flags).toContain("LIVE_CRAWLER_ENABLED: false");
    expect(flags).toContain("PRODUCTION_MONITORING_ENABLED: false");
  });

  test("Recruitment ID column + compact detail accordion with close/back", () => {
    const html = read("private/admin-recruitments.html");
    const js = read("public/assets/js/admin-recruitment-operations.js");
    const css = read("public/assets/css/admin/recruitment-operations.css");

    expect(html).toContain("Recruitment ID");
    expect(html).toContain('id="romDetailIdLabel"');
    expect(html).toContain('id="closeRecruitmentDetailBtn"');
    expect(html).toContain("← Back to Recruitments");
    expect(html).toContain('data-rom-accordion="exclusive"');
    // Information (overview) and History are read only; every working control lives in Actions.
    expect((html.match(/data-rom-acc="/g) || []).length).toBe(4);
    expect(html).toContain('data-rom-acc="overview"');
    expect(html).toContain('data-rom-acc="history"');
    expect(html).toContain('data-rom-acc="actions"');
    expect(html).toContain('data-rom-acc="advanced"');
    expect(html).toMatch(/data-rom-acc="overview"[^>]*\sopen/);
    expect(html).toContain("recruitment-operations.css?v=26");
    expect(html).toContain("admin-recruitment-operations.js?v=38");
    expect(html).toContain('id="romDetailTabs"');
    expect((html.match(/data-rom-tab="/g) || []).length).toBe(4);
    expect(html).toContain('data-rom-tab="overview"');
    expect(html).toContain('data-rom-tab="history"');
    expect(html).toContain('data-rom-tab="actions"');
    expect(html).toContain('data-rom-tab="advanced"');
    expect(html).toContain('id="romDetailHeaderActions"');
    expect(html).toContain('form="recruitmentForm"');

    expect(js).toContain("rom-rec-id");
    expect(js).toContain("closeRecruitmentDetail");
    expect(js).toContain("syncRecruitmentUrl");
    expect(js).toContain("openAccordionSection");
    expect(js).toContain("wireExclusiveAccordion");
    expect(js).toContain("wireDetailTabs");
    expect(js).toContain("syncListDetailChrome");
    expect(js).toContain("syncUiContext");
    expect(js).toContain("getUiMode");
    expect(js).toContain("rom-layout--detail-only");
    expect(js).toContain("Recruitment ID:");
    expect(js).toContain('colspan="8"');
    expect(js).toContain("setIdentityEditMode");
    expect(js).toContain("enterIdentityEditMode");
    expect(js).toContain("cancelIdentityEdit");
    expect(js).toContain("editRecruitmentIdentityBtn");
    expect(js).toContain("bar.hidden = count === 0");
    expect(js).toContain('mode === "create"');
    expect(js).toContain('params.get("mode")');

    expect(css).toContain(".rom-detail-header");
    expect(css).toContain(".rom-acc-group");
    expect(css).toContain(".rom-layout--detail-only");
    expect(css).toContain(".rom-detail-tabs");
    expect(css).toContain(".rom-filters--toolbar");
    expect(css).toContain(".rom-rec-id");
    expect(css).toContain(".rom-form--readonly");
    expect(css).toContain(".rom-detail-header__actions");
    expect(css).toContain("body.rom-mode-edit #romDetailTabs");
  });

  test("Actions order: Add Stage, Draft Management, Source Documents, Event Timeline", () => {
    const html = read("private/admin-recruitments.html");
    const updates = read("public/assets/js/admin-recruitment-updates.js");
    const start = html.indexOf('data-rom-acc="actions"');
    const actions = html.slice(start, html.indexOf("</details>", start));
    const order = ["recruitmentUpdatesPanel", "romDraftActions", "romSourceDocuments", "recruitmentEventsSection"];
    let at = -1;
    for (const id of order) {
      const next = actions.indexOf(`id="${id}"`);
      expect([id, next > at]).toEqual([id, true]);
      at = next;
    }
    expect(actions.indexOf('id="rmCanonicalActions"')).toBeGreaterThan(at);
    expect(html).not.toContain("+ Create Stage Event");
    expect(html).not.toContain('id="addEventBtn"');
    expect(html).not.toContain("manualUpdateForm");
    expect(html).not.toContain("romManualUpdateActions");
    expect(html).toContain("Open Generator");
    expect(html).toContain(">Editorial Review</a>");
    expect(updates).not.toContain("Create a new pending stage event");
    expect(updates).not.toContain("Link draft &amp; open Generator");
    expect(updates).toContain("Existing Stage Update");
    expect(updates).toContain('data-rup-action="update-existing"');
    expect(updates).toContain('activeType !== "short_notification"');
    expect(updates).toContain("Choose Existing PDF / Source Document");
    expect(updates).not.toContain("Upload New PDF");
    expect(updates).not.toContain('href="/admin/gemini');
    expect(updates).toContain("Add Stage");
    expect(updates).toContain("Gemini App/Web");
    expect(updates).toContain("Gemini API");
    expect(updates).toContain("Manual Generator Entry");
    expect(updates).toContain("OpenAI");
    expect(updates).toContain("/api/admin/gemini/process");
    expect(updates).toContain("/api/admin/openai-draft/status");
    expect(updates).toContain("/api/admin/recruitments/${encodeURIComponent(rid)}/update-workspaces");
    expect(updates).toContain("Auto-Publish is off and locked");
  });

  test("Recruitment Details: each action has one place (Actions); Information / History are read only", () => {
    const html = read("private/admin-recruitments.html");
    const ops = read("public/assets/js/admin-recruitment-operations.js");
    const updates = read("public/assets/js/admin-recruitment-updates.js");
    const lifecycle = read("public/assets/js/admin-recruitment-page-lifecycle.js");
    const panel = (name) => {
      const start = html.indexOf(`data-rom-acc="${name}"`);
      return html.slice(start, html.indexOf("</details>", start));
    };
    const header = html.slice(html.indexOf('id="romDetailHeaderActions"'), html.indexOf("</header>"));
    const actionIds = ["recruitmentUpdatesPanel", "rupBody", "openBoundDraftGeneratorBtn", "openEditorialReviewBtn", "romSourceDocuments", "rmCanonicalActions", "editRecruitmentIdentityBtn", "recruitmentOpenCloseBtn", "eventForm", "eventTimeline"];
    for (const id of actionIds) {
      expect([id, (html.match(new RegExp(`id="${id}"`, "g")) || []).length]).toEqual([id, 1]);
      expect([id, panel("actions").includes(`id="${id}"`)]).toEqual([id, true]);
    }
    expect(header).not.toMatch(/editRecruitmentIdentityBtn|recruitmentOpenCloseBtn/);
    for (const name of ["overview", "history"]) {
      expect([name, /<button|header-action-btn/.test(panel(name))]).toEqual([name, false]);
    }
    expect(panel("overview")).toContain('id="rmCanonicalLifecycle"');
    expect(panel("overview")).not.toContain("View Published Page");
    expect(panel("overview")).not.toContain("View Stage History");
    expect(panel("overview")).not.toContain("View Published Version History");
    expect(panel("overview")).not.toContain('id="romViewLinks"');
    expect(panel("history")).toContain('id="rupStageHistory"');
    expect(panel("history")).toContain('id="rupVersionHistory"');
    // The duplicated shortcuts (Manual Update / Add Event / Update page (Add Stage) / Open Page / View links) are gone.
    for (const id of ["lifecycleManualUpdateBtn", "lifecycleAddEventBtn", "lifecycleEditPage", "lifecycleOpenPage", "lifecycleCanonicalActions", "romViewLinks", "romViewPublishedPage"]) {
      expect([id, html.includes(`id="${id}"`) || ops.includes(`"${id}"`)]).toEqual([id, false]);
    }
    expect(updates).not.toContain("View Published Page");
    expect(updates).not.toMatch(/data-rup-action="(stage|version)-history"/);
    expect(lifecycle).toContain('byId("rmCanonicalActions")?.contains(t)');
    expect(ops).toContain('openAccordionSection(inTrash ? "actions" : "overview")');
    expect(read("public/assets/css/admin/recruitment-operations.css")).toContain("body.rom-recruitment-detail-active #romPageHeader");
    expect(html).toContain("recruitment-manager.css?v=9");
    expect(read("public/assets/css/admin/recruitment-manager.css")).toContain("#recruitmentDetailPanel [hidden]");
  });

  test("list vs detail chrome: Review Center and New Recruitment only on list", () => {
    const html = read("private/admin-recruitments.html");
    const js = read("public/assets/js/admin-recruitment-operations.js");
    const css = read("public/assets/css/admin/recruitment-operations.css");

    expect(html).toContain('id="newRecruitmentBtn"');
    expect(html).toContain("New Recruitment");
    expect(html).not.toMatch(/href="\/admin\/recruitment-review-queue"/);
    expect(html).not.toMatch(/>\s*Review Center\s*</);
    expect(js).toContain("syncListDetailChrome");
    expect(js).toContain("syncUiContext");
    expect(js).toContain('return "create"');
    expect(js).toContain('return "view"');
    expect(js).toContain('return "edit"');
    expect(js).toContain("rom-recruitment-detail-active");
    expect(js).toMatch(/if \(selected\?\.id\) return/);
    expect(js).toContain("AdminUI?.simpleConfirm");
    expect(js).toContain("confirmLabel: verb");
    expect(js).toContain("title: `${verb} recruitment?`");
    expect(js).not.toContain('href="/admin/recruitment-review-queue"');
    expect(css).toContain("body.rom-recruitment-detail-active #newRecruitmentBtn");
    expect(css).toContain("body.rom-recruitment-detail-active #adminLastUpdated");
    expect(css).toContain("body.rom-mode-create #romDetailTabs");
    expect(css).toContain("body.rom-mode-edit #romDetailTabs");
  });

  test("Recruitment Identity uses Edit → Save/Cancel workflow", () => {
    const html = read("private/admin-recruitments.html");
    const js = read("public/assets/js/admin-recruitment-operations.js");

    expect(html).toContain('id="editRecruitmentIdentityBtn"');
    expect(html).toContain('id="recruitmentIdentityEditActions"');
    expect(html).toContain('id="saveRecruitmentBtn"');
    expect(html).toContain('id="romDetailHeaderActions"');
    expect(html).toContain('data-identity-mode="view"');
    expect(html).toContain("rom-form--readonly");
    expect(html).toMatch(/id="saveRecruitmentBtn"[^>]*>Save</);
    expect(js).toContain("setIdentityEditMode(false)");
    expect(js).toContain("setIdentityEditMode(!row?.id)");
    expect(js).toContain("if (!identityEditMode) return");
    expect(js).toContain("syncUiContext");
    expect(js).toContain("dataset.romMode");
    expect(js).toContain('saveBtn.textContent = "Save"');
    expect(js).toMatch(/\/\/ edit[\s\S]*cancelBtn\.hidden = false/);
  });

  test("LIST / CREATE / VIEW / EDIT context matrix is encoded in UI state", () => {
    const html = read("private/admin-recruitments.html");
    const js = read("public/assets/js/admin-recruitment-operations.js");
    const css = read("public/assets/css/admin/recruitment-operations.css");

    // LIST
    expect(html).toContain('id="newRecruitmentBtn"');
    expect(html).toContain('id="recruitmentBulkBar" hidden');
    expect(js).toContain("bar.hidden = count === 0");
    expect(js).toMatch(/if \(mode === "list"\)[\s\S]*newBtn\.hidden = false/);
    expect(js).toMatch(/if \(mode === "list"\)[\s\S]*editBtn\.hidden = true/);
    expect(js).toMatch(/if \(mode === "list"\)[\s\S]*saveBtn\.hidden = true/);
    expect(js).toMatch(/if \(mode === "list"\)[\s\S]*openCloseBtn\.hidden = true/);

    // CREATE (+ URL)
    expect(js).toContain('mode === "create"');
    expect(js).toContain('syncRecruitmentUrl(null, { replace: false, mode: "create" })');
    expect(js).toContain("createModeRequested");
    expect(js).toMatch(/if \(mode === "create"\)[\s\S]*tabs\.hidden = true/);
    expect(js).toMatch(/if \(mode === "create"\)[\s\S]*openCloseBtn\.hidden = true/);
    expect(js).toMatch(/if \(mode === "create"\)[\s\S]*cancelBtn\.hidden = false/);
    expect(css).toContain("body.rom-mode-create #romDetailTabs");

    // VIEW
    expect(js).toMatch(/if \(mode === "view"\)[\s\S]*editBtn\.hidden = false/);
    expect(js).toMatch(/if \(mode === "view"\)[\s\S]*cancelBtn\.hidden = true/);
    expect(js).toMatch(/if \(mode === "view"\)[\s\S]*saveBtn\.hidden = true/);
    expect(js).toMatch(/if \(mode === "view"\)[\s\S]*tabs\.hidden = false/);
    expect(html).toContain('data-rom-tab="overview"');
    expect(html).toContain('data-rom-tab="history"');
    expect(html).toContain('data-rom-tab="actions"');
    expect(html).toContain('data-rom-tab="advanced"');
    expect(html).not.toMatch(/href="\/admin\/recruitment-review-queue"/);

    // EDIT
    expect(js).toContain('return "edit"');
    expect(js).toMatch(/\/\/ edit[\s\S]*tabs\.hidden = true/);
    expect(js).toMatch(/\/\/ edit[\s\S]*openCloseBtn\.hidden = true/);
    expect(js).toContain('if (getUiMode() !== "view") return');
    expect(css).toContain("body.rom-mode-edit #romDetailTabs");
    // Detail identity chrome is .rom-detail-header only (no duplicate page header).
    expect(css).toContain("body.rom-recruitment-detail-active #romPageHeader");
    expect(css).not.toContain("body.rom-mode-view .rom-detail-header__main");

    // Open / Close is the only recruitment status control
    expect(js).toContain('openCloseBtn.textContent = closed ? "Reopen" : "Close"');
    expect(js).toContain('lifecycle_state: closing ? "closed" : "open"');
  });
});
