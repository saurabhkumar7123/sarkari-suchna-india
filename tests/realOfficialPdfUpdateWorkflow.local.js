"use strict";

/**
 * Local DB E2E — real official SSC PDF update → Approve (no publish) → Manual Publish.
 * Same canonical page; second wave; automation OFF.
 *
 * Usage: node tests/realOfficialPdfUpdateWorkflow.local.js
 */

require("dotenv").config();

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const https = require("https");
const request = require("supertest");
const app = require("../server/app");
const db = require("../server/config/db");
const recruitmentService = require("../server/services/recruitment.service");
const recruitmentLifecycleService = require("../server/services/recruitmentLifecycle.service");
const recruitmentReviewService = require("../server/services/recruitmentReview.service");
const recruitmentPageLinkService = require("../server/services/recruitmentPageLink.service");
const pageRepository = require("../server/repositories/page.repository");
const { extractGeneratorPdfText } = require("../server/services/pdfGeneratorExtract.service");
const {
  convertAmpExtractedTextToPublisher
} = require("../server/lib/recruitment/productionRuntime/applyGeneratorAiConvert");
const {
  assertSafeOfficialPdfUrl,
  assertPdfMagic
} = require("../server/lib/recruitment/productionRuntime/downloadOfficialPdfForGeneratorExtraction");
const {
  mergePublisherSectionText,
  normalizePublisherDocument,
  buildRawSourceEnvelope,
  FIELD_ACTIONS,
  mergeStructuredPublisherDocuments
} = require("../server/lib/recruitment/preparationPipeline");
const {
  getAutomationFlags,
  isAutoPublishBlocked
} = require("../server/config/automationFlags");
const { REVIEW_DECISIONS } = require("../server/lib/recruitment/reviewQueue");

const PREFIX = `ropdf-${Date.now()}`;
const DOWNLOAD_DIR = path.join(__dirname, "fixtures", "generator-pdf", "e2e-download");
const ADMIT_URL =
  "https://ssc.gov.in/api/attachment/uploads/masterData/NoticeBoards/Notice_31082026.pdf";
const VACANCY_URL =
  "https://ssc.gov.in/api/attachment/uploads/masterData/NoticeBoards/tentative_vacancies_09072026.pdf";
const SECOND_URL =
  "https://ssc.gov.in/api/attachment/uploads/masterData/NoticeBoards/Notice_16072025.pdf";
const SITE = { url: "https://ssc.gov.in/", name: "SSC" };

const results = [];

function record(name, pass, detail) {
  results.push({ name, pass: Boolean(pass), detail: detail || "" });
  console.log(`[${pass ? "PASS" : "FAIL"}] ${name}${detail ? ` — ${detail}` : ""}`);
}

function fp(text) {
  return crypto.createHash("sha256").update(String(text || "")).digest("hex");
}

function download(url, file) {
  assertSafeOfficialPdfUrl(url, SITE);
  const dest = path.join(DOWNLOAD_DIR, file);
  return new Promise((resolve, reject) => {
    https
      .get(url, { headers: { "User-Agent": "sarkari-suchna-e2e/1.0", Accept: "application/pdf" }, timeout: 90000 }, (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const buf = Buffer.concat(chunks);
          assertPdfMagic(buf);
          fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
          fs.writeFileSync(dest, buf);
          resolve(buf);
        });
      })
      .on("error", reject);
  });
}

function manualAdmit(extracted, officialUrl) {
  const examDate = (String(extracted).match(/held on\s+(\d{2}\.\d{2}\.\d{4})/i) || [])[1] || "08.09.2026";
  return `[Section: Admit Card Details]
Admission Certificate via SSC login (manual structured from official PDF).

[Section: Important Dates]
Exam Date : ${examDate}
Exam City Details : Available via SSC login module
Admit Card : Download 2–3 days before exam

[Section: Important Links]
Official Website=https://ssc.gov.in/
Admit Card=https://ssc.gov.in/
Admission Certificate Notice=${officialUrl}

[Section: Important Instructions]
Keep an extra copy of Admission Certificate.
`;
}

function existingPage(totalPosts) {
  return `[Section: Short Information]
${PREFIX} SSC Combined Hindi Translator Examination 2026

[Section: Important Dates]
Online Apply Start Date : 01 June 2026
Online Apply Last Date : 30 June 2026
Fee Payment : 30 June 2026
Exam Date : —

[Section: Application Fee]
For General / OBC / EWS : ₹ 100/-
For SC / ST / Female : ₹ 0/-

[Section: Age Limit]
Minimum Age : 18 Years
Maximum Age : 30 Years

[Section: Vacancy Details]
Total Posts : ${totalPosts}

[Section: Eligibility]
Bachelor Degree with Hindi/English as required.

[Section: Important Links]
Official Website=https://ssc.gov.in/
Notification PDF=${VACANCY_URL}
Apply Online=https://ssc.gov.in/
`;
}

async function loginAgent() {
  const agent = request.agent(app);
  const login = await agent.post("/api/admin/login").send({
    username: "admin",
    password: "123456"
  });
  if (login.status !== 200) throw new Error(`login failed ${login.status}`);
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

async function countPages(recruitmentId) {
  const [rows] = await db.query(
    "SELECT COUNT(*) AS c FROM pages WHERE recruitment_id = ? AND deleted = 0",
    [recruitmentId]
  );
  return Number(rows[0].c || 0);
}

(async () => {
  console.log("\n=== Real Official PDF Local DB E2E (Approve ≠ Publish → Manual Publish) ===\n");

  try {
    await db.query("SELECT 1 AS ok");
  } catch (err) {
    console.error(
      "DB unavailable — skip Manual Publish E2E on this machine:",
      err && err.message ? err.message : err
    );
    console.error(
      "Jest network E2E still covers download/extract/normalize/merge/Combined Preview/Approve≠Publish contracts."
    );
    try {
      await db.end();
    } catch {
      /* ignore */
    }
    process.exit(2);
  }

  const flags = getAutomationFlags();
  record(
    "AUTO_PUBLISH blocked",
    isAutoPublishBlocked() && flags.AUTO_PUBLISH_ENABLED === false,
    JSON.stringify({
      AUTO_PUBLISH_ENABLED: flags.AUTO_PUBLISH_ENABLED,
      AUTO_DRAFT_ENABLED: flags.AUTO_DRAFT_ENABLED
    })
  );

  const vacancyBuf = await download(VACANCY_URL, "tentative_vacancies_09072026.pdf");
  const admitBuf = await download(ADMIT_URL, "Notice_31082026.pdf");
  const secondBuf = await download(SECOND_URL, "Notice_16072025.pdf");
  record("Downloaded 3 official PDFs", vacancyBuf.length > 10000 && admitBuf.length > 10000, `v=${vacancyBuf.length} a=${admitBuf.length}`);

  delete process.env.OPENAI_API_KEY;
  const vacancyExtract = await extractGeneratorPdfText(vacancyBuf);
  const admitExtract = await extractGeneratorPdfText(admitBuf);
  const secondExtract = await extractGeneratorPdfText(secondBuf);
  record(
    "Extraction PASS",
    vacancyExtract.extractionQuality &&
      vacancyExtract.extractionQuality.status === "PASS" &&
      admitExtract.extractionQuality.status === "PASS",
    `vLen=${String(vacancyExtract.text||"").length} aLen=${String(admitExtract.text||"").length}`
  );

  const totalMatch = String(vacancyExtract.text || "").match(/TOTAL[^\n]*?\b(\d{2,4})\b\s*$/im);
  const totalPosts = totalMatch ? totalMatch[1] : "303";
  const baseContent = existingPage(totalPosts);
  const fpBefore = fp(baseContent);

  const raw = buildRawSourceEnvelope({
    url: ADMIT_URL,
    extractedText: admitExtract.text,
    documentHash: fp(admitBuf)
  });
  record("Raw source preserved notPublishContent", raw.notPublishContent === true, raw.url);

  const { agent, token } = await loginAgent();

  const rec = await recruitmentService.createRecruitment({
    title: `${PREFIX} SSC CHT 2026`,
    slug: `${PREFIX}-rec`,
    department: "SSC",
    lifecycle_state: "announced"
  });
  const initial = await recruitmentLifecycleService.createManualRecruitmentUpdate({
    recruitmentId: rec.id,
    eventType: "notification",
    title: `${PREFIX} Notification`
  });
  const slug = `${PREFIX}-public`;
  const pub0 = await manualPublish(agent, token, {
    title: `${PREFIX} Public`,
    status: "latest job",
    category: "Central",
    content: baseContent,
    text: baseContent,
    smallBoxSlot: null,
    generatorDraftId: initial.draft.id,
    recruitment_id: rec.id,
    recruitment_event_id: initial.recruitmentEventId,
    pageUrl: slug
  });
  const canon0 = await recruitmentPageLinkService.resolveCanonicalPublicPage(rec.id);
  record(
    "Seeded canonical published page",
    (pub0.status === 200 || pub0.status === 201) && canon0.status === "unique",
    `http=${pub0.status} slug=${canon0.page && canon0.page.slug}`
  );

  const pagesBefore = await countPages(rec.id);
  const pageBefore = await pageRepository.findAdminPageBySlug(slug);
  const rawBefore = pageBefore && pageBefore.raw_text;

  // AI-style convert (may be weak) + human structure from same official PDF
  const aiConv = await convertAmpExtractedTextToPublisher({
    extractedText: admitExtract.text,
    title: `${PREFIX} Admit`,
    officialUrl: ADMIT_URL
  });
  let admitPackage = manualAdmit(admitExtract.text, ADMIT_URL);
  if (aiConv.accepted && aiConv.result) {
    admitPackage = `${aiConv.result}\n\n${manualAdmit(admitExtract.text, ADMIT_URL)}`;
  }
  const norm = normalizePublisherDocument(admitPackage, {
    eventType: "admit_card",
    filterByEvent: true
  });
  const mergeDetail = mergeStructuredPublisherDocuments(rawBefore || baseContent, norm.text, {
    eventType: "admit_card"
  });
  record(
    "Merge KEEP fee/age/vacancy + ADD admit",
    /Application Fee/.test(mergeDetail.text) &&
      /Age Limit/.test(mergeDetail.text) &&
      /Total Posts/.test(mergeDetail.text) &&
      /Admit Card Details/.test(mergeDetail.text) &&
      mergeDetail.classifications.every((c) => c.action !== FIELD_ACTIONS.REMOVE),
    `fp ${fpBefore.slice(0, 8)}→${fp(mergeDetail.text).slice(0, 8)}`
  );

  const admitUpdate = await recruitmentLifecycleService.createManualRecruitmentUpdate({
    recruitmentId: rec.id,
    eventType: "admit_card",
    title: `${PREFIX} Admit Card`,
    payload: {
      title: `${PREFIX} Admit Card`,
      data: norm.text,
      pageUrl: ADMIT_URL,
      rawSource: raw
    }
  });

  const reviewBefore = await recruitmentReviewService.getReviewItemById
    ? await recruitmentReviewService.getReviewItemById(admitUpdate.review.id)
    : admitUpdate.review;

  const approved = await recruitmentReviewService.updateReviewDecision(admitUpdate.review.id, {
    decision: REVIEW_DECISIONS.APPROVE,
    notes: "E2E approve only — must not publish"
  });
  const pageAfterApprove = await pageRepository.findAdminPageBySlug(slug);
  record(
    "Approve ≠ Publish (raw_text unchanged)",
    String(approved.status || "").toLowerCase() === "approved" &&
      fp(pageAfterApprove.raw_text) === fp(rawBefore),
    `review=${approved.status} pageFpSame=${fp(pageAfterApprove.raw_text) === fp(rawBefore)}`
  );

  const pub1 = await manualPublish(agent, token, {
    title: `${PREFIX} Public`,
    status: "latest job",
    category: "Central",
    content: mergeDetail.text,
    text: mergeDetail.text,
    smallBoxSlot: null,
    generatorDraftId: admitUpdate.draft.id,
    recruitment_id: rec.id,
    recruitment_event_id: admitUpdate.recruitmentEventId,
    pageUrl: slug,
    oldSlug: slug
  });
  const pageAfterPublish = await pageRepository.findAdminPageBySlug(slug);
  const pagesAfter = await countPages(rec.id);
  const canon1 = await recruitmentPageLinkService.resolveCanonicalPublicPage(rec.id);
  record(
    "Manual Publish updates same canonical page",
    (pub1.status === 200 || pub1.status === 201) &&
      pagesAfter === pagesBefore &&
      canon1.status === "unique" &&
      canon1.page.slug === slug &&
      /Admit Card Details/.test(pageAfterPublish.raw_text) &&
      /Application Fee/.test(pageAfterPublish.raw_text) &&
      /Age Limit/.test(pageAfterPublish.raw_text) &&
      fp(pageAfterPublish.raw_text) !== fp(rawBefore),
    `http=${pub1.status} pages=${pagesBefore}→${pagesAfter} slug=${canon1.page && canon1.page.slug}`
  );

  // Second wave
  const secondPkg = normalizePublisherDocument(
    `[Section: Admit Card Details]
Second official notice update from ${SECOND_URL}

[Section: Important Dates]
Exam City Details : 16.07.2025
Admit Card : Before exam (~4 days)

[Section: Important Links]
Admit Card=https://ssc.gov.in/
Second Notice PDF=${SECOND_URL}
`,
    { eventType: "admit_card", filterByEvent: true }
  ).text;
  const secondMerge = mergePublisherSectionText(pageAfterPublish.raw_text, secondPkg, {
    eventType: "admit_card"
  });
  const wave2 = await recruitmentLifecycleService.createManualRecruitmentUpdate({
    recruitmentId: rec.id,
    eventType: "admit_card",
    title: `${PREFIX} Admit Card Wave2`,
    payload: { title: `${PREFIX} Admit Card Wave2`, data: secondPkg, pageUrl: SECOND_URL }
  });
  const pub2 = await manualPublish(agent, token, {
    title: `${PREFIX} Public`,
    status: "latest job",
    category: "Central",
    content: secondMerge,
    text: secondMerge,
    smallBoxSlot: null,
    generatorDraftId: wave2.draft.id,
    recruitment_id: rec.id,
    recruitment_event_id: wave2.recruitmentEventId,
    pageUrl: slug,
    oldSlug: slug
  });
  const pageFinal = await pageRepository.findAdminPageBySlug(slug);
  const pagesFinal = await countPages(rec.id);
  const [recCount] = await db.query("SELECT COUNT(*) AS c FROM recruitments WHERE id = ?", [rec.id]);
  const finalText = String(pageFinal && pageFinal.raw_text || "");
  const checks = {
    httpOk: pub2.status === 200 || pub2.status === 201,
    samePageCount: pagesFinal === pagesBefore,
    oneRecruitment: Number(recCount[0].c) === 1,
    feeKept: /Application Fee/i.test(finalText),
    datesKept: /Online Apply Start Date/i.test(finalText),
    admitKept: /Admit Card Details/i.test(finalText),
    secondWave: /Second Official Notice|Second official notice/i.test(finalText),
    vacancyKept: /Total Posts\s*:\s*303/i.test(finalText),
    ageKept: /Age Limit/i.test(finalText),
    eligibilityKept: /Eligibility/i.test(finalText),
    sameSlug: canon1.page && canon1.page.slug === slug
  };
  record(
    "Second wave: no duplicate page/recruitment; prior data kept",
    Object.values(checks).every(Boolean),
    `pages=${pagesFinal} fp=${fp(finalText).slice(0, 12)} checks=${JSON.stringify(checks)}`
  );

  // Final fingerprint / canonical linkage report
  const report = {
    slug,
    recruitmentId: rec.id,
    pagesCount: pagesFinal,
    fingerprints: {
      seeded: fpBefore,
      afterApproveUnchanged: fp(pageAfterApprove.raw_text),
      afterManualPublish: fp(pageAfterPublish.raw_text),
      afterSecondWave: fp(finalText)
    },
    canonical: {
      status: canon1.status,
      slug: canon1.page && canon1.page.slug,
      pageId: canon1.page && canon1.page.id
    },
    officialPdfs: { VACANCY_URL, ADMIT_URL, SECOND_URL }
  };
  fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(DOWNLOAD_DIR, "e2e-db-final-report.json"),
    JSON.stringify(report, null, 2),
    "utf8"
  );
  console.log("Wrote", path.join(DOWNLOAD_DIR, "e2e-db-final-report.json"));
  console.log("Final fp", report.fingerprints.afterSecondWave);

  const failed = results.filter((r) => !r.pass);
  console.log(`\n=== Summary: ${results.length - failed.length}/${results.length} passed ===\n`);
  if (failed.length) {
    failed.forEach((f) => console.log(`FAIL detail: ${f.name} — ${f.detail}`));
  }
  try {
    await db.end();
  } catch {
    /* ignore */
  }
  // Force exit — app/supertest may leave Redis/BullMQ handles open.
  process.exit(failed.length ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
