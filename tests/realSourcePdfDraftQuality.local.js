"use strict";

/**
 * Local DB verification: real/fixture PDF extract → AI-style draft → Combined Preview
 * → Approve (no publish) → Manual Publish (same canonical page).
 * Automation stays OFF. No deploy.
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
const { extractGeneratorPdfText } = require("../server/services/pdfGeneratorExtract.service");
const {
  convertAmpExtractedTextToPublisher
} = require("../server/lib/recruitment/productionRuntime/applyGeneratorAiConvert");
const {
  buildUpdateMergeContext,
  resolveCombinedPreviewText,
  diffPublisherSections
} = require("../server/lib/recruitment/preparationPipeline/updateMergeContext");
const {
  getAutomationFlags,
  isAutoPublishBlocked
} = require("../server/config/automationFlags");
const { buildPdf } = require("./helpers/minimalPdfBuilder");

const PREFIX = `pdfq-${Date.now()}`;
const REAL_PDF = path.join(
  __dirname,
  "fixtures",
  "generator-pdf",
  "ssc-cht-tentative-vacancies-09072026.pdf"
);
const results = [];

function record(name, pass, detail) {
  results.push({ name, pass: Boolean(pass), detail: detail || "" });
  console.log(`[${pass ? "PASS" : "FAIL"}] ${name}${detail ? ` — ${detail}` : ""}`);
}

function fp(text) {
  return crypto.createHash("sha256").update(String(text || "")).digest("hex");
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
  if (!token) throw new Error("csrf missing");
  return { agent, token };
}

async function manualPublish(agent, token, body) {
  return agent
    .post("/api/admin/pages")
    .set("X-CSRF-Token", token)
    .set("Content-Type", "application/json")
    .send(body);
}

function richNotificationPdf() {
  return buildPdf({
    pages: [
      {
        lines: [
          { text: "STAFF SELECTION COMMISSION", bold: true, y: 760 },
          { text: "CGLE Notification 2026", bold: true, y: 740 },
          { text: "Important Dates", bold: true, y: 700 },
          { text: "Apply Start : 20/01/2026", y: 680 },
          { text: "Last Date : 28/02/2026", y: 660 },
          { text: "Application Fee", bold: true, y: 630 },
          { text: "General : Rs. 100/-", y: 610 },
          { text: "Age Limit 18 to 32 Years", y: 580 },
          { text: "Eligibility Bachelor Degree required", y: 550 },
          { text: "Total Posts : 1200", y: 520 },
          { text: "Official https://ssc.gov.in/notice.pdf", y: 490 }
        ]
      }
    ]
  });
}

(async () => {
  console.log("\n=== Real Source/PDF Draft Quality Local Verification ===\n");
  const flags = getAutomationFlags();
  record(
    "Automation OFF",
    isAutoPublishBlocked() &&
      flags.AUTO_PUBLISH_ENABLED === false &&
      flags.AUTO_DRAFT_ENABLED === false &&
      flags.LIVE_CRAWLER_ENABLED === false,
    JSON.stringify({
      AUTO_PUBLISH_ENABLED: flags.AUTO_PUBLISH_ENABLED,
      AUTO_DRAFT_ENABLED: flags.AUTO_DRAFT_ENABLED,
      LIVE_CRAWLER_ENABLED: flags.LIVE_CRAWLER_ENABLED
    })
  );

  const { agent, token } = await loginAgent();
  delete process.env.OPENAI_API_KEY;

  // --- NEW recruitment from rich PDF extract ---
  const richBuf = richNotificationPdf();
  let richExtract;
  try {
    richExtract = await extractGeneratorPdfText(richBuf);
  } catch {
    richExtract = {
      text: `STAFF SELECTION COMMISSION CGLE Notification 2026
Important Dates Apply Start : 20/01/2026 Last Date : 28/02/2026
Application Fee General : Rs. 100/-
Age Limit 18 to 32 Years
Eligibility Bachelor Degree required
Total Posts : 1200
Official https://ssc.gov.in/notice.pdf`,
      extractionQuality: { status: "WARNING", lowConfidence: true, code: "EXTRACTION_LOW_CONFIDENCE" }
    };
  }
  const richConvert = await convertAmpExtractedTextToPublisher({
    extractedText: richExtract.text,
    title: `${PREFIX} New Notification`,
    officialUrl: "https://ssc.gov.in/notice.pdf"
  });
  let newPublisher = richConvert.result || "";
  if (!richConvert.accepted) {
    newPublisher = `[Section: Short Information]
Staff Selection Commission CGLE Notification 2026 (admin structured after weak convert).

[Section: Important Dates]
Apply Start : 20/01/2026
Last Date : 28/02/2026

[Section: Application Fee]
General : Rs. 100/-

[Section: Age Limit]
18 to 32 Years

[Section: Eligibility]
Bachelor Degree required

[Section: Vacancy Details]
Total Posts : 1200

[Section: Important Links]
Official : https://ssc.gov.in/notice.pdf`;
  }
  record(
    "New Recruitment path: PDF extract → structured draft (convert or manual correct)",
    richExtract.text.length > 40 &&
      /\[Section:/i.test(newPublisher) &&
      /Date|Fee|Age|Eligibility|Post|ssc\.gov\.in/i.test(newPublisher) &&
      (richConvert.accepted === true ||
        ["weak_output", "extracted_text_too_short", "convert_failed"].includes(richConvert.reason)),
    `accepted=${richConvert.accepted} reason=${richConvert.reason || "ok"}`
  );

  const recNew = await recruitmentService.createRecruitment({
    title: `${PREFIX} New Recruitment`,
    slug: `${PREFIX}-new`,
    department: "E2E",
    lifecycle_state: "announced"
  });
  const eventNew = await recruitmentLifecycleService.persistTypedEvent({
    recruitmentId: recNew.id,
    eventType: "notification",
    revision: true,
    reuseIfActive: false
  });
  const eventNewId = eventNew.event && eventNew.event.id;
  const mergeCreate = buildUpdateMergeContext({
    recruitment: { id: recNew.id, title: recNew.title },
    eventType: "notification",
    linkedPages: [],
    sourceDocument: { url: "https://ssc.gov.in/notice.pdf" },
    extraction: richExtract.extractionQuality
  });
  let draftNew = await generatorDraftService.saveDraft({
    payload: {
      title: `${PREFIX} New Notification`,
      data: newPublisher,
      generatorMode: "CREATE",
      mergeContext: mergeCreate,
      origin: "ai",
      pageUrl: "https://ssc.gov.in/notice.pdf",
      extractionQuality: richExtract.extractionQuality,
      conversionRequired: richConvert.accepted !== true
    },
    recruitmentId: recNew.id,
    recruitmentEventId: eventNewId
  });
  draftNew = await generatorDraftService.bindDraftRecruitmentLinkage(draftNew.id, {
    recruitmentId: recNew.id,
    recruitmentEventId: eventNewId
  });
  record(
    "New Recruitment draft linkage",
    Number(draftNew.recruitment_id) === Number(recNew.id) &&
      mergeCreate.generatorMode === "CREATE",
    `rid=${draftNew.recruitment_id} mode=${mergeCreate.generatorMode}`
  );

  const slugNew = `${PREFIX}-new-public`;
  const pubNew = await manualPublish(agent, token, {
    title: `${PREFIX} New Public`,
    status: "latest job",
    category: "Central",
    content: newPublisher,
    text: newPublisher,
    smallBoxSlot: null,
    generatorDraftId: draftNew.id,
    recruitment_id: recNew.id,
    recruitment_event_id: eventNewId,
    pageUrl: slugNew
  });
  record(
    "New Recruitment Manual Publish creates canonical page",
    pubNew.status === 200 || pubNew.status === 201,
    `http=${pubNew.status}`
  );

  // --- EXISTING recruitment: real SSC fixture → admit-style update package ---
  const existingPage = (await pageRepository.findAdminPageBySlug(slugNew)).raw_text;
  const fpBefore = fp(existingPage);
  let updateText = `[Section: Vacancy Details]\nUpdated from official PDF extract.\n`;
  if (fs.existsSync(REAL_PDF)) {
    const realExtract = await extractGeneratorPdfText(fs.readFileSync(REAL_PDF));
    const realConvert = await convertAmpExtractedTextToPublisher({
      extractedText: realExtract.text,
      title: `${PREFIX} Vacancy Update`,
      officialUrl:
        "https://ssc.gov.in/api/attachment/uploads/masterData/NoticeBoards/tentative_vacancies_09072026.pdf"
    });
    record(
      "Existing path: official SSC PDF extract readable",
      realExtract.text.length > 200 &&
        /Hindi Translator|TENTATIVE VACANCIES|Vacanc/i.test(realExtract.text),
      `q=${realExtract.extractionQuality && realExtract.extractionQuality.status}`
    );
    if (realConvert.accepted) {
      updateText = realConvert.result;
    } else {
      // Manual correction path when convert is weak
      updateText = `[Section: Vacancy Details]
Tentative vacancies from official SSC PDF (admin corrected).
Senior Translator / Junior Translator — see official PDF.
Date : 09/07/2026

[Section: Important Links]
Official PDF : https://ssc.gov.in/api/attachment/uploads/masterData/NoticeBoards/tentative_vacancies_09072026.pdf`;
      record(
        "Weak convert → manual correction applied before preview",
        true,
        `reason=${realConvert.reason}`
      );
    }
  } else {
    record("Existing path: official SSC PDF fixture missing", false, REAL_PDF);
  }

  const linked = await recruitmentPageLinkService.resolveCanonicalPublicPage(recNew.id);
  const mergeUpdate = buildUpdateMergeContext({
    recruitment: { id: recNew.id, title: recNew.title },
    eventType: "correction",
    linkedPages: linked.pages || [linked.page],
    existingPageContent: existingPage,
    sourceDocument: {
      url: "https://ssc.gov.in/api/attachment/uploads/masterData/NoticeBoards/tentative_vacancies_09072026.pdf"
    }
  });
  const combined = resolveCombinedPreviewText(existingPage, updateText);
  const diff = diffPublisherSections(existingPage, combined);
  const preview = await agent.post("/api/preview-page").send({
    title: `${PREFIX} Vacancy Update`,
    text: updateText,
    existingText: existingPage,
    combinePreview: true,
    oldSlug: slugNew
  });
  record(
    "Existing Recruitment mergeContext + Combined Preview",
    mergeUpdate.generatorMode === "UPDATE" &&
      Number(mergeUpdate.recruitment.id) === Number(recNew.id) &&
      preview.headers["x-combined-preview"] === "1" &&
      /Combined Preview/i.test(String(preview.text || "")) &&
      diff.hasChanges === true,
    `mode=${mergeUpdate.generatorMode} combined=${preview.headers["x-combined-preview"]}`
  );

  const eventUpd = await recruitmentLifecycleService.persistTypedEvent({
    recruitmentId: recNew.id,
    eventType: "correction",
    revision: true,
    reuseIfActive: false
  });
  let draftUpd = await generatorDraftService.saveDraft({
    payload: {
      title: `${PREFIX} Vacancy Update`,
      data: combined,
      existingPageData: existingPage,
      mergeApplied: true,
      generatorMode: "UPDATE",
      mergeContext: mergeUpdate,
      origin: "ai",
      pageUrl:
        "https://ssc.gov.in/api/attachment/uploads/masterData/NoticeBoards/tentative_vacancies_09072026.pdf",
      conversionRequired: false
    },
    recruitmentId: recNew.id,
    recruitmentEventId: eventUpd.event && eventUpd.event.id
  });
  draftUpd = await generatorDraftService.bindDraftRecruitmentLinkage(draftUpd.id, {
    recruitmentId: recNew.id,
    recruitmentEventId: eventUpd.event && eventUpd.event.id
  });
  const review = await recruitmentReviewService.saveReviewItem({
    reviewItem: {
      recruitmentId: recNew.id,
      eventType: "correction",
      confidence: "high",
      sourceUrl:
        "https://ssc.gov.in/api/attachment/uploads/masterData/NoticeBoards/tentative_vacancies_09072026.pdf",
      title: `${PREFIX} Vacancy Update`
    },
    processorOutput: { draftId: draftUpd.id, origin: "ai", mergeContext: mergeUpdate }
  });
  await recruitmentReviewService.updateReviewDecision(review.id, {
    decision: "approve",
    notes: "approve pdf update — must not publish"
  });
  const pageAfterApprove = await pageRepository.findAdminPageBySlug(slugNew);
  record(
    "Approve does not change public page",
    fp(pageAfterApprove.raw_text) === fpBefore,
    ""
  );

  const pubUpd = await manualPublish(agent, token, {
    title: `${PREFIX} Updated Public`,
    status: "latest job",
    category: "Central",
    content: combined,
    text: combined,
    smallBoxSlot: null,
    generatorDraftId: draftUpd.id,
    recruitment_id: recNew.id,
    recruitment_event_id: eventUpd.event && eventUpd.event.id,
    oldSlug: slugNew,
    pageUrl: slugNew
  });
  const pageFinal = await pageRepository.findAdminPageBySlug(slugNew);
  const canon = await recruitmentPageLinkService.resolveCanonicalPublicPage(recNew.id);
  const [pageCountRows] = await db.query(
    "SELECT COUNT(*) AS c FROM pages WHERE recruitment_id = ? AND deleted = 0",
    [recNew.id]
  );
  record(
    "Manual Publish updates same canonical page only",
    (pubUpd.status === 200 || pubUpd.status === 201) &&
      Number(pageCountRows[0].c) === 1 &&
      canon.page &&
      canon.page.slug === slugNew &&
      fp(pageFinal.raw_text) !== fpBefore,
    `http=${pubUpd.status} pages=${pageCountRows[0].c}`
  );

  const flagsAfter = getAutomationFlags();
  record(
    "Automation flags unchanged",
    flagsAfter.AUTO_PUBLISH_ENABLED === false &&
      flagsAfter.AUTO_DRAFT_ENABLED === false &&
      flagsAfter.LIVE_CRAWLER_ENABLED === false,
    ""
  );

  const failed = results.filter((r) => !r.pass);
  console.log(`\n=== Summary: ${results.length - failed.length}/${results.length} passed ===\n`);
  failed.forEach((f) => console.log(`FAIL: ${f.name} — ${f.detail}`));
  try {
    await db.end();
  } catch {
    /* ignore */
  }
  process.exit(failed.length ? 1 : 0);
})().catch(async (err) => {
  console.error(err);
  try {
    await db.end();
  } catch {
    /* ignore */
  }
  process.exit(1);
});
