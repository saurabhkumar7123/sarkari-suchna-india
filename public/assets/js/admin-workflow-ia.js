/**
 * Workflow IA helpers — presentation only.
 * Clarifies manual vs automatic paths using existing routes/APIs.
 * Does not enable automation, publish, or invent backend actions.
 */
(function () {
  "use strict";

  const WF_VERSION = "4";

  /** Factual page catalog aligned to existing backend capabilities. */
  const PAGES = Object.freeze({
    recruitments: {
      id: "recruitments",
      where: "All Recruitments",
      purpose: "Create and manage recruitment records (organization, exam, year, advertisement, lifecycle).",
      before: "Official vacancy or update discovered (manual), or a matching decision that creates/attaches a parent.",
      here: "New recruitment, edit record, Open / Close, Add Stage, Event Timeline. Drafts are linked in the Generator or Draft Review.",
      next: "Prepare content in Generator. Use Review Center only if matching is needed. Editorial Review is optional QA.",
      path: "manual",
      currentStep: "recruitment",
      primaryAction: { label: "New recruitment", href: null, targetId: "newRecruitmentBtn" },
      secondaryAction: { label: "Add Stage", href: "#recruitmentUpdatesPanel" }
    },
    events: {
      id: "events",
      where: "Recruitment Timeline",
      purpose: "Lifecycle events for one selected recruitment (notification → correction → admit card → answer key → result → …).",
      before: "A recruitment record must exist and be selected.",
      here: "View and add events from recruitment_events. This is history for the parent recruitment — not a second recruitment.",
      next: "Create Manual Update or bind a draft, then Generator → Preview / Edit → Manual Publish. Review Center only if matching is needed.",
      path: "manual",
      currentStep: "events"
    },
    reviewCenter: {
      id: "reviewCenter",
      where: "Review Center",
      purpose: "Operational review queue. Needs Matching is a status filter here — not a separate workspace.",
      before: "A draft/update exists that needs a recruitment decision (automation match or manual update package).",
      here: "Filter by Needs Matching / pending / approved / rejected. Matching associates an item with the correct recruitment.",
      next: "YES confirms an existing recruitment. NO can reject, ignore, or create a New Recruitment. After a recruitment is linked, choose Gemini API Draft YES or NO. NO does not reject the update. Continue on Recruitment Detail → Add Stage, then Generator → Manual Publish. Auto-Publish stays off.",
      path: "both",
      currentStep: "matching",
      primaryAction: { label: "Needs Matching filter", href: "/admin/recruitment-review-queue?status=needs_matching" }
    },
    needsMatching: {
      id: "needsMatching",
      where: "Review Center · Needs Matching",
      purpose: "Filtered Review Center state: items that must be linked to the correct recruitment.",
      before: "Same Review Center queue — status filter = needs_matching.",
      here: "YES → select and confirm an existing recruitment. NO → Reject, Ignore, or New Recruitment.",
      next: "After the recruitment is linked, choose Gemini API Draft YES or NO on this page. Then Recruitment Detail → Add Stage, then Generator: Combined Preview → Verify → Save Draft → Manual Publish. Auto-Publish stays off.",
      path: "both",
      currentStep: "matching"
    },
    drafts: {
      id: "drafts",
      where: "Generator Drafts",
      purpose: "Parked content preparation. A draft is not published and never auto-publishes.",
      before: "Manual Generator save, Manual Update package, or (when automation is on) auto-draft from detection.",
      here: "Open, edit, and prepare structured content. Drafts may exist before a recruitment and can be bound later.",
      next: "Generator → Preview / Edit → Manual Publish. Review Center only if matching is needed. Editorial is optional. Draft ≠ Published.",
      path: "both",
      currentStep: "draft",
      primaryAction: { label: "Open Generator", href: "/generator" }
    },
    generator: {
      id: "generator",
      where: "Page Generator",
      purpose: "Create/edit structured page content and perform the final Manual Publish (POST pages).",
      before: "Source input (PDF/text) or an existing draft.",
      here: "Combined Preview → Verify → Save Draft → Manual Publish. Auto-Publish stays off.",
      next: "Published page appears in Recruitment Manager (Recruitment Details for a recruitment page, Published Pages otherwise). Editorial Approve does not publish.",
      path: "manual",
      currentStep: "publish"
    },
    editorial: {
      id: "editorial",
      where: "Editorial Review",
      purpose: "Optional content QA — approval here does not publish the page. Separate from Review Center matching.",
      before: "A draft is attached / ready for optional editorial workflow.",
      here: "Optional check: request changes, approve or reject. Approve ≠ Publish.",
      next: "Final manual publishing is done from Generator, then manage the live page in Recruitment Manager.",
      path: "both",
      currentStep: "editorial",
      primaryAction: { label: "Open Drafts", href: "/generator#drafts" }
    },
    pageManager: {
      id: "pageManager",
      where: "Recruitment Manager — Published Pages",
      purpose: "Manage pages that are already published. First-time publishing is done from Generator; recruitment pages are managed in Recruitment Details.",
      before: "Manual Publish from Generator created a page row + HTML.",
      here: "Inspect and manage published pages. A recruitment page has one canonical page managed in its Recruitment Details. General Pages are edited in the Generator.",
      next: "Return to Generator to publish another page, or Recruitments to attach page links.",
      path: "both",
      currentStep: "published"
    },
    monitoring: {
      id: "monitoring",
      where: "Monitoring — Source Health",
      purpose: "Official source registry and health. Entry for the automatic path when monitoring flags are on.",
      before: "Human-curated official sources configured in ACC Sources / Monitoring.",
      here: "Check source health. Live crawler is gated by safety flags (currently off by default).",
      next: "Detected Updates → (when pipeline on) matching / draft → Review Center if needed → Generator. Publishing stays manual.",
      path: "automatic",
      currentStep: "detect"
    },
    monitoringUpdates: {
      id: "monitoringUpdates",
      where: "Monitoring — Detected Updates",
      purpose: "Notices discovered by monitoring. One update maps to one draft when converted.",
      before: "A monitored source check found a change (or a stored update while pipeline is dormant).",
      here: "Inspect detections. With automation off, use manual recruitment/draft paths for content.",
      next: "Needs Matching (if uncertain) → Generator → Preview / Edit → Manual Publish → Recruitment Manager.",
      path: "automatic",
      currentStep: "detect"
    },
    acc: {
      id: "acc",
      where: "Automation Control Center",
      purpose: "Ops overview and safety flags. Snapshots of sources, queue, drafts, reviews — not the primary edit workspaces.",
      before: "—",
      here: "Inspect runtime posture. Deep work stays on Recruitments, Review Center, Drafts, Editorial, Generator.",
      next: "Use dedicated pages for actions. This page does not enable Auto Publish.",
      path: "automatic",
      currentStep: "detect"
    }
  });

  const STEPS_MANUAL = [
    { id: "recruitment", label: "1 Recruitment" },
    { id: "matching", label: "2 Review (if needed)" },
    { id: "draft", label: "3 Generator" },
    { id: "editorial", label: "4 Editorial (optional)" },
    { id: "publish", label: "5 Manual Publish" },
    { id: "published", label: "6 Recruitment Manager" }
  ];

  const STEPS_AUTO = [
    { id: "detect", label: "1 Detect" },
    { id: "matching", label: "2 Review (if needed)" },
    { id: "draft", label: "3 Generator" },
    { id: "editorial", label: "4 Editorial (optional)" },
    { id: "publish", label: "5 Manual Publish" },
    { id: "published", label: "6 Recruitment Manager" }
  ];

  function escapeHtml(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function pathLabel(path) {
    if (path === "manual") return "Manual path";
    if (path === "automatic") return "Automatic path";
    return "Manual + Automatic converge here";
  }

  function stepList(page) {
    const steps = page.path === "automatic" ? STEPS_AUTO : STEPS_MANUAL;
    const current = page.currentStep;
    const order = steps.map((s) => s.id);
    const idx = order.indexOf(current);
    return steps
      .map((step, i) => {
        let cls = "adm-wf-steps__step";
        if (step.id === current) cls += " is-current";
        else if (idx >= 0 && i < idx) cls += " is-done";
        if (step.id === "publish") cls += " is-locked";
        return `<span class="${cls}">${escapeHtml(step.label)}</span>`;
      })
      .join('<span class="adm-wf-steps__arrow" aria-hidden="true">&rarr;</span>');
  }

  function renderContext(_pageKey) {
    // Guidance panel (This page / Before this / Do here / Next step) removed from Admin UI.
    return "";
  }

  function hydrateMounts() {
    document.querySelectorAll("[data-adm-wf]").forEach((el) => {
      el.remove();
    });
  }

  function applyHashWorkspace() {
    const loc = typeof location !== "undefined" ? location : { hash: "" };
    const hash = String(loc.hash || "").replace(/^#/, "");
    const isEvents = hash === "eventTimeline";
    const isDrafts = hash === "drafts";
    if (typeof document !== "undefined" && document.body) {
      document.body.dataset.adminHash = hash || "";
    }
    if (typeof document === "undefined" || !document.querySelectorAll) return;
    document.querySelectorAll("[data-adm-wf-for]").forEach((el) => {
      const mode = el.getAttribute("data-adm-wf-for");
      if (mode === "events") el.hidden = !isEvents;
      if (mode === "recruitments") el.hidden = isEvents;
      if (mode === "drafts") el.hidden = !isDrafts;
      if (mode === "generator") el.hidden = isDrafts;
    });
  }

  function applyNeedsMatchingContext() {
    if (typeof window === "undefined" || !window.location) return;
    const params = new URLSearchParams(window.location.search || "");
    const status = String(params.get("status") || "").toLowerCase();
    const isNeeds = status === "needs_matching";
    const review = document.getElementById("admWfReviewCenter");
    const needs = document.getElementById("admWfNeedsMatching");
    if (review) review.hidden = isNeeds;
    if (needs) needs.hidden = !isNeeds;
  }

  async function refreshAutomationBadge() {
    const badges = document.querySelectorAll("[data-adm-wf-auto-badge]");
    if (!badges.length || typeof window.adminSafeFetch !== "function") return;
    try {
      const settingsRes = await window.adminSafeFetch("/api/admin/automation-control-center/settings");
      const flags =
        settingsRes && settingsRes.success && settingsRes.data
          ? settingsRes.data.runtimeFlags || {}
          : {};
      const monitoringOn = flags.PRODUCTION_MONITORING_ENABLED === true;
      const crawlerOn = flags.LIVE_CRAWLER_ENABLED === true;
      const autoOn = monitoringOn || crawlerOn || flags.RECRUITMENT_PIPELINE_ENABLED === true;
      const label = autoOn
        ? "Automation: PARTIAL · Publish still MANUAL"
        : "Automation: OFF · Manual workflow available";
      badges.forEach((el) => {
        el.textContent = label;
        el.classList.toggle("is-off", !autoOn);
        el.classList.toggle("is-partial", !!autoOn);
      });
    } catch (_err) {
      /* keep static OFF copy */
    }
  }

  function init() {
    hydrateMounts();
    applyHashWorkspace();
    applyNeedsMatchingContext();
    refreshAutomationBadge();
    window.addEventListener("hashchange", applyHashWorkspace);
    window.addEventListener("popstate", applyNeedsMatchingContext);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }

  window.AdminWorkflowIA = {
    VERSION: WF_VERSION,
    PAGES,
    renderContext,
    hydrate: hydrateMounts
  };
})();
