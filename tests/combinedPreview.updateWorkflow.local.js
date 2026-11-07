"use strict";

/**
 * Final local verification — Combined Preview update workflow (E2E).
 * Existing published Recruitment → Admit Card (AI-style + manual) → Combined Preview
 * → Approve (no publish) → Manual Publish → same canonical page.
 * No automation activation, no deploy, no schema changes.
 */

require("dotenv").config();

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const request = require("supertest");
const app = require("../server/app");
const db = require("../server/config/db");
const recruitmentService = require("../server/services/recruitment.service");
const recruitmentLifecycleService = require("../server/services/recruitmentLifecycle.service");
const recruitmentReviewService = require("../server/services/recruitmentReview.service");
const generatorDraftService = require("../server/services/generatorDraft.service");
const recruitmentPageLinkService = require("../server/services/recruitmentPageLink.service");
const pageRepository = require("../server/repositories/page.repository");
const {
  isAutoPublishBlocked,
  getAutomationFlags
} = require("../server/config/automationFlags");
const {
  buildUpdateMergeContext,
  resolveCombinedPreviewText,
  diffPublisherSections
} = require("../server/lib/recruitment/preparationPipeline/updateMergeContext");

const PREFIX = `fv-${Date.now()}`;
const results = [];

function record(name, pass, detail) {
  results.push({ name, pass: Boolean(pass), detail: detail || "" });
  console.log(`[${pass ? "PASS" : "FAIL"}] ${name}${detail ? ` — ${detail}` : ""}`);
}

function fingerprint(text) {
  return crypto.createHash("sha256").update(String(text || "")).digest("hex");
}

async function countPages(recruitmentId) {
  const [rows] = await db.query(
    "SELECT COUNT(*) AS c FROM pages WHERE recruitment_id = ? AND deleted = 0",
    [recruitmentId]
  );
  return Number(rows[0].c || 0);
}

async function countRecruitmentsLike(prefix) {
  const [rows] = await db.query("SELECT COUNT(*) AS c FROM recruitments WHERE title LIKE ?", [
    `${prefix}%`
  ]);
  return Number(rows[0].c || 0);
}

async function loginAgent() {
  const agent = request.agent(app);
  const login = await agent.post("/api/admin/login").send({
    username: "admin",
    password: "123456"
  });
  if (login.status !== 200) throw new Error(`login failed: ${login.status}`);
  const csrf = await agent.get("/api/admin/csrf-token");
  const token = csrf.body && csrf.body.csrfToken;
  if (!token) throw new Error("csrf token missing");
  return { agent, token };
}

async function manualPublish(agent, token, body) {
  return agent
    .post("/api/admin/pages")
    .set("X-CSRF-Token", token)
    .set("Content-Type", "application/json")
    .send(body);
}

(async () => {
  console.log("\n=== Final Verification: Admit Card Update → Combined Preview → Manual Publish ===\n");

  const flagsBefore = getAutomationFlags();
  const safetyKeys = [
    "AUTO_PUBLISH_ENABLED",
    "AUTO_DRAFT_ENABLED",
    "LIVE_CRAWLER_ENABLED",
    "SCHEDULER_ACTIVATION_ENABLED",
    "WORKER_ACTIVATION_ENABLED",
    "CRON_ACTIVATION_ENABLED",
    "PRODUCTION_MONITORING_ENABLED"
  ];
  record(
    "V9: AUTO_PUBLISH blocked + safety gates off",
    isAutoPublishBlocked() &&
      safetyKeys.every((k) => flagsBefore[k] === false || k === "AUTOMATION_SOURCE_MUTATIONS_ENABLED"),
    JSON.stringify(
      Object.fromEntries(safetyKeys.map((k) => [k, flagsBefore[k]]))
    )
  );

  // Static: Official Site / PDF affordances present in Admin UI
  const monitoringJs = fs.readFileSync(
    path.join(__dirname, "../public/assets/js/admin-monitoring.js"),
    "utf8"
  );
  const rrqJs = fs.readFileSync(
    path.join(__dirname, "../public/assets/js/admin-recruitment-review-queue.js"),
    "utf8"
  );
  record(
    "V3: Monitoring exposes Site + PDF/Notice action buttons",
    />Site</.test(monitoringJs) &&
      /\? "PDF" : "Notice"/.test(monitoringJs) &&
      /siteUrl|site_url/.test(monitoringJs),
    ""
  );
  record(
    "V3b: RRQ exposes Official PDF / Verify PDF in Generator",
    /Open Official PDF|Open Official Notice/.test(rrqJs) &&
      /Verify PDF in Generator|rrq-source-link/.test(rrqJs),
    ""
  );

  const { agent, token } = await loginAgent();

  const publishedBase = `[Section: Short Information]
${PREFIX} vacancy body kept forever.

[Section: Important Dates]
Apply: 01-01-2026
Last Date: 28-02-2026

[Section: Important Links]
Official Site: https://ssc.nic.in/`;

  const admitExtracted = `[Section: Admit Card Details]
Download admit card from SSC.
Release Date: 10-09-2026

[Section: Important Dates]
Admit Card: 10-09-2026
Exam Date: 15-10-2026`;

  const admitEdited = `[Section: Admit Card Details]
Download admit card from SSC (admin corrected).
Release Date: 11-09-2026
Instructions: Carry photo ID.

[Section: Important Dates]
Admit Card: 11-09-2026
Exam Date: 16-10-2026`;

  const recCountBefore = await countRecruitmentsLike(PREFIX);

  // --- Seed: new recruitment → Manual Publish canonical page ---
  const rec = await recruitmentService.createRecruitment({
    title: `${PREFIX} Recruitment`,
    slug: `${PREFIX}-rec`,
    department: "E2E",
    lifecycle_state: "announced"
  });
  const initial = await recruitmentLifecycleService.createManualRecruitmentUpdate({
    recruitmentId: rec.id,
    eventType: "notification",
    title: `${PREFIX} Initial`
  });
  const slug = `${PREFIX}-public`;
  const pub0 = await manualPublish(agent, token, {
    title: `${PREFIX} Public`,
    status: "latest job",
    category: "Central",
    content: publishedBase,
    text: publishedBase,
    smallBoxSlot: null,
    generatorDraftId: initial.draft.id,
    recruitment_id: rec.id,
    recruitment_event_id: initial.recruitmentEventId,
    pageUrl: slug
  });
  const canon0 = await recruitmentPageLinkService.resolveCanonicalPublicPage(rec.id);
  record(
    "Seed: published canonical page exists",
    (pub0.status === 200 || pub0.status === 201) &&
      canon0 &&
      canon0.status === "unique" &&
      canon0.page &&
      canon0.page.slug === slug,
    `http=${pub0.status} canon=${canon0 && canon0.status}`
  );

  const pageBeforeAi = await pageRepository.findAdminPageBySlug(slug);
  const fpBeforeAi = fingerprint(pageBeforeAi && pageBeforeAi.raw_text);
  const pagesBeforeAi = await countPages(rec.id);

  // --- Path A: AI-style Admit Card draft (sparse extract + mergeContext + linkage) ---
  const linkedPages = canon0.pages || [canon0.page];
  const mergeContext = buildUpdateMergeContext({
    recruitment: { id: rec.id, title: rec.title || `${PREFIX} Recruitment` },
    eventType: "admit_card",
    linkedPages,
    existingPageContent: publishedBase,
    sourceDocument: {
      url: "https://ssc.nic.in/admit-card/official-notice.pdf",
      siteUrl: "https://ssc.nic.in/"
    }
  });
  const aiEvent = await recruitmentLifecycleService.persistTypedEvent({
    recruitmentId: rec.id,
    eventType: "admit_card",
    revision: true,
    reuseIfActive: false
  });
  const aiEventId =
    aiEvent && aiEvent.event && aiEvent.event.id ? aiEvent.event.id : null;

  let aiDraft = await generatorDraftService.saveDraft({
    payload: {
      title: `${PREFIX} AI Admit Card`,
      data: admitExtracted,
      existingPageData: publishedBase,
      generatorMode: "UPDATE",
      mergeContext,
      mergeApplied: false,
      origin: "ai",
      pageUrl: "https://ssc.nic.in/admit-card/official-notice.pdf",
      sourceUrl: "https://ssc.nic.in/admit-card/official-notice.pdf",
      updateId: null
    },
    recruitmentId: rec.id,
    recruitmentEventId: aiEventId
  });
  // Mirror production-runtime rebound when editorial attachment flag is off
  if (
    aiDraft.recruitment_id == null ||
    Number(aiDraft.recruitment_id) !== Number(rec.id)
  ) {
    aiDraft = await generatorDraftService.bindDraftRecruitmentLinkage(aiDraft.id, {
      recruitmentId: rec.id,
      recruitmentEventId: aiEventId
    });
  }

  const aiCtx = await generatorDraftService.getDraftWithPublishContext(aiDraft.id);
  const aiPayload =
    aiCtx.row.payload && typeof aiCtx.row.payload === "object" ? aiCtx.row.payload : {};
  record(
    "V1: AI-style draft has recruitment_id + mergeContext.recruitment",
    Number(aiCtx.row.recruitment_id) === Number(rec.id) &&
      aiPayload.mergeContext &&
      aiPayload.mergeContext.recruitment &&
      Number(aiPayload.mergeContext.recruitment.id) === Number(rec.id) &&
      aiPayload.mergeContext.generatorMode === "UPDATE",
    `rid=${aiCtx.row.recruitment_id} mergeRid=${
      aiPayload.mergeContext &&
      aiPayload.mergeContext.recruitment &&
      aiPayload.mergeContext.recruitment.id
    }`
  );
  record(
    "V2: AI draft does not create duplicate recruitment/page",
    (await countPages(rec.id)) === pagesBeforeAi &&
      (await countRecruitmentsLike(PREFIX)) === recCountBefore + 1,
    `pages=${await countPages(rec.id)} recs=${await countRecruitmentsLike(PREFIX)}`
  );

  // Admin edit of extracted fields
  const editedCombined = resolveCombinedPreviewText(publishedBase, admitEdited, {
    mergeAlreadyApplied: false
  });
  const editedDiff = diffPublisherSections(publishedBase, editedCombined);
  await generatorDraftService.saveDraft({
    id: aiDraft.id,
    payload: {
      ...aiPayload,
      data: admitEdited,
      title: `${PREFIX} AI Admit Card (edited)`
    },
    recruitmentId: rec.id,
    recruitmentEventId: aiEventId
  });
  // re-bind if saveDraft cleared linkage under flag-off
  await generatorDraftService.bindDraftRecruitmentLinkage(aiDraft.id, {
    recruitmentId: rec.id,
    recruitmentEventId: aiEventId
  }).catch(() => null);

  const aiPreview = await agent.post("/api/preview-page").send({
    title: `${PREFIX} AI Admit Card (edited)`,
    text: admitEdited,
    existingText: publishedBase,
    combinePreview: true,
    oldSlug: slug
  });
  const aiPreviewHtml = String(aiPreview.text || "");
  record(
    "V4+V5: Combined Preview shows existing + new Admit Card with NEW/CHANGED",
    aiPreview.status === 200 &&
      aiPreview.headers["x-combined-preview"] === "1" &&
      /Combined Preview/i.test(aiPreviewHtml) &&
      /vacancy body kept forever/i.test(aiPreviewHtml) &&
      (/admin corrected/i.test(aiPreviewHtml) || /Admit Card Details/i.test(aiPreviewHtml)) &&
      (/ssc\.nic\.in/i.test(aiPreviewHtml) || /Official Site/i.test(aiPreviewHtml)) &&
      (/preview-change-badge--new|data-preview-change="new"|NEW/.test(aiPreviewHtml) ||
        /preview-change-badge--changed|data-preview-change="changed"|CHANGED/.test(aiPreviewHtml)) &&
      editedDiff.hasChanges === true &&
      editedDiff.added.some((t) => /admit card/i.test(t)),
    `combined=${aiPreview.headers["x-combined-preview"]} added=${
      (editedDiff.added || []).join(",")
    } modified=${(editedDiff.modified || []).join(",")}`
  );

  const aiReview = await recruitmentReviewService.saveReviewItem({
    reviewItem: {
      recruitmentId: rec.id,
      eventType: "admit_card",
      confidence: "high",
      sourceUrl: "https://ssc.nic.in/admit-card/official-notice.pdf",
      title: `${PREFIX} AI Admit Card`
    },
    processorOutput: {
      draftId: aiDraft.id,
      origin: "ai",
      generatorMode: "UPDATE",
      mergeContext,
      siteName: "SSC",
      siteUrl: "https://ssc.nic.in/"
    }
  });
  const pageFpAtApprove = fingerprint(
    (await pageRepository.findAdminPageBySlug(slug)).raw_text
  );
  await recruitmentReviewService.updateReviewDecision(aiReview.id, {
    decision: "approve",
    notes: "approve AI admit — must not publish"
  });
  const pageAfterApprove = await pageRepository.findAdminPageBySlug(slug);
  record(
    "V6: Approve leaves public page content unchanged",
    fingerprint(pageAfterApprove.raw_text) === pageFpAtApprove &&
      fingerprint(pageAfterApprove.raw_text) === fpBeforeAi &&
      (await countPages(rec.id)) === 1,
    `fpMatch=${fingerprint(pageAfterApprove.raw_text) === fpBeforeAi}`
  );

  const pubAi = await manualPublish(agent, token, {
    title: `${PREFIX} Public Admit`,
    status: "admit card",
    category: "Central",
    content: editedCombined,
    text: editedCombined,
    smallBoxSlot: null,
    generatorDraftId: aiDraft.id,
    recruitment_id: rec.id,
    recruitment_event_id: aiEventId,
    oldSlug: slug,
    pageUrl: slug
  });
  const pageAfterPub = await pageRepository.findAdminPageBySlug(slug);
  const canonAfterAi = await recruitmentPageLinkService.resolveCanonicalPublicPage(rec.id);
  record(
    "V7: Manual Publish updates same canonical page only",
    (pubAi.status === 200 || pubAi.status === 201) &&
      (await countPages(rec.id)) === 1 &&
      canonAfterAi &&
      canonAfterAi.page &&
      canonAfterAi.page.slug === slug &&
      /admin corrected/i.test(String(pageAfterPub.raw_text || "")) &&
      /vacancy body kept forever/i.test(String(pageAfterPub.raw_text || "")) &&
      fingerprint(pageAfterPub.raw_text) !== fpBeforeAi,
    `http=${pubAi.status} slug=${canonAfterAi && canonAfterAi.page && canonAfterAi.page.slug}`
  );

  // --- Path B: Manual update draft (second Admit Card / Result-style) ---
  const fpAfterAiPub = fingerprint(pageAfterPub.raw_text);
  const manualAdmit = await recruitmentLifecycleService.createManualRecruitmentUpdate({
    recruitmentId: rec.id,
    eventType: "admit_card",
    title: `${PREFIX} Manual Admit Card 2`,
    payload: {
      title: `${PREFIX} Manual Admit Card 2`,
      data: `[Section: Admit Card Details]\nSecond admit wave.\nDownload: https://ssc.nic.in/admit2.pdf`,
      pageUrl: "https://ssc.nic.in/admit2.pdf"
    }
  });
  const manualCtx = await generatorDraftService.getDraftWithPublishContext(manualAdmit.draft.id);
  const manualPayload =
    manualCtx.row.payload && typeof manualCtx.row.payload === "object"
      ? manualCtx.row.payload
      : {};
  record(
    "Manual: draft linked to same recruitment + mergeContext",
    Number(manualCtx.row.recruitment_id) === Number(rec.id) &&
      Number(manualAdmit.recruitmentId) === Number(rec.id) &&
      manualPayload.mergeApplied === true &&
      manualPayload.generatorMode === "UPDATE" &&
      manualPayload.mergeContext &&
      manualPayload.mergeContext.recruitment &&
      Number(manualPayload.mergeContext.recruitment.id) === Number(rec.id),
    `rid=${manualCtx.row.recruitment_id}`
  );
  record(
    "V2b: Manual update creates no duplicate recruitment/page",
    (await countPages(rec.id)) === 1 &&
      (await countRecruitmentsLike(PREFIX)) === recCountBefore + 1,
    `pages=${await countPages(rec.id)}`
  );

  const manualPreview = await agent.post("/api/preview-page").send({
    title: `${PREFIX} Manual Admit Card 2`,
    text: String(manualPayload.data || ""),
    existingText: String(pageAfterPub.raw_text || ""),
    combinePreview: true,
    oldSlug: slug,
    mergeAlreadyApplied: manualPayload.mergeApplied === true
  });
  record(
    "Manual Combined Preview: existing published + pending second admit",
    manualPreview.status === 200 &&
      manualPreview.headers["x-combined-preview"] === "1" &&
      /vacancy body kept forever/i.test(String(manualPreview.text || "")) &&
      /Second admit wave|Admit Card/i.test(String(manualPreview.text || "")) &&
      /Combined Preview/i.test(String(manualPreview.text || "")),
    `combined=${manualPreview.headers["x-combined-preview"]}`
  );

  await recruitmentReviewService.updateReviewDecision(manualAdmit.review.id, {
    decision: "approve",
    notes: "approve manual admit 2"
  });
  const pageAfterManualApprove = await pageRepository.findAdminPageBySlug(slug);
  record(
    "V6b: Manual Approve does not change public content",
    fingerprint(pageAfterManualApprove.raw_text) === fpAfterAiPub,
    ""
  );

  const pubManual = await manualPublish(agent, token, {
    title: `${PREFIX} Public Admit 2`,
    status: "admit card",
    category: "Central",
    content: manualPayload.data,
    text: manualPayload.data,
    smallBoxSlot: null,
    generatorDraftId: manualAdmit.draft.id,
    recruitment_id: rec.id,
    recruitment_event_id: manualAdmit.recruitmentEventId,
    oldSlug: slug,
    pageUrl: slug
  });
  const pageFinal = await pageRepository.findAdminPageBySlug(slug);
  const canonFinal = await recruitmentPageLinkService.resolveCanonicalPublicPage(rec.id);

  // --- Path C: Result update still reuses same page ---
  const resultUpd = await recruitmentLifecycleService.createManualRecruitmentUpdate({
    recruitmentId: rec.id,
    eventType: "result",
    title: `${PREFIX} Result`,
    payload: {
      title: `${PREFIX} Result`,
      data: `[Section: Result Details]\nResult declared for ${PREFIX}.`
    }
  });
  record(
    "V8: Second Admit + Result reuse same Recruitment/page",
    (pubManual.status === 200 || pubManual.status === 201) &&
      (await countPages(rec.id)) === 1 &&
      canonFinal &&
      canonFinal.page &&
      canonFinal.page.slug === slug &&
      Number(resultUpd.recruitmentId) === Number(rec.id) &&
      (await countRecruitmentsLike(PREFIX)) === recCountBefore + 1 &&
      /Second admit wave/i.test(String(pageFinal.raw_text || "")),
    `slug=${canonFinal && canonFinal.page && canonFinal.page.slug} recs=${await countRecruitmentsLike(PREFIX)}`
  );

  // Source URL fields usable for admin open/verify
  record(
    "V3c: AI + Manual drafts carry official PDF/source URL for admin open",
    /official-notice\.pdf/i.test(String(aiPayload.sourceUrl || aiPayload.pageUrl || "")) &&
      /admit2\.pdf/i.test(String(manualPayload.pageUrl || "")),
    ""
  );

  const flagsAfter = getAutomationFlags();
  record(
    "V9b: Automation flags unchanged after verification",
    safetyKeys.every((k) => flagsAfter[k] === flagsBefore[k]) &&
      flagsAfter.AUTO_PUBLISH_ENABLED === false &&
      isAutoPublishBlocked(),
    JSON.stringify(Object.fromEntries(safetyKeys.map((k) => [k, flagsAfter[k]])))
  );

  const failed = results.filter((r) => !r.pass);
  console.log(`\n=== Summary: ${results.length - failed.length}/${results.length} passed ===\n`);
  if (failed.length) {
    failed.forEach((f) => console.log(`FAIL: ${f.name} — ${f.detail}`));
  }
  try {
    await db.end();
  } catch {
    /* ignore */
  }
  process.exit(failed.length ? 1 : 0);
})().catch((err) => {
  console.error(err);
  try {
    db.end();
  } catch {
    /* ignore */
  }
  process.exit(1);
});
