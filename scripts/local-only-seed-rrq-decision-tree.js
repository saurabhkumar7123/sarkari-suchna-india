"use strict";

/**
 * Local-only seed for Review Queue decision-tree browser verification.
 *
 * Seeds identifiable disposable fixtures into the local MySQL DB (jobportal)
 * so each UI branch can be exercised at:
 *   /admin/recruitment-review-queue?update_id=...
 *
 * Does NOT: touch production, change schema, activate automation, commit, push, deploy.
 *
 * Usage:
 *   node scripts/local-only-seed-rrq-decision-tree.js
 *   node scripts/local-only-seed-rrq-decision-tree.js --cleanup
 *   node scripts/local-only-seed-rrq-decision-tree.js --cleanup --force
 *
 * Env:
 *   KEEP=1          skip auto-cleanup tips only (data still seeded)
 *   RRQ_SEED_PORT=  base URL port for printed links (default 3000)
 */

for (const k of [
  "AUTO_DRAFT_ENABLED",
  "AUTO_PUBLISH_ENABLED",
  "TELEGRAM_DELIVERY_ENABLED",
  "PRODUCTION_MONITORING_ENABLED",
  "SCHEDULER_ACTIVATION_ENABLED",
  "LIVE_CRAWLER_ENABLED",
  "WORKER_ACTIVATION_ENABLED",
  "RECRUITMENT_PIPELINE_ENABLED"
]) {
  process.env[k] = "false";
}

require("dotenv").config();

const db = require("../server/config/db");
const recruitmentReviewService = require("../server/services/recruitmentReview.service");

const MARKER = "LOCAL-RRQ-DT";
const SLUG_PREFIX = "local-rrq-dt";
const SITE_PREFIX = "local-rrq-dt-site";
const PORT = Number(process.env.RRQ_SEED_PORT || 3000) || 3000;
const BASE = `http://127.0.0.1:${PORT}`;

const args = new Set(process.argv.slice(2));
const WANT_CLEANUP = args.has("--cleanup") || process.env.CLEANUP === "1";
const FORCE = args.has("--force");

function urlForUpdate(updateId) {
  return `${BASE}/admin/recruitment-review-queue?update_id=${updateId}`;
}

async function assertLocalOnly() {
  const host = String(process.env.DB_HOST || "127.0.0.1").trim();
  if (!/^(127\.0\.0\.1|localhost)$/i.test(host)) {
    throw new Error(`Refusing non-local DB_HOST=${host}`);
  }
  if (String(process.env.NODE_ENV || "").toLowerCase() === "production") {
    throw new Error("Refusing NODE_ENV=production");
  }
  const [rows] = await db.query("SELECT DATABASE() AS db");
  const dbName = rows[0] && rows[0].db;
  if (dbName !== "jobportal") {
    throw new Error(
      `Refusing DATABASE()=${dbName}. This script is local jobportal only (not staging/prod).`
    );
  }
}

async function cleanup() {
  await assertLocalOnly();
  const likeTitle = `%${MARKER}%`;
  const likeSlug = `${SLUG_PREFIX}%`;
  const likeSite = `${SITE_PREFIX}%`;

  const summary = {};

  // Child rows first where FK may exist; ignore missing-table errors softly.
  async function del(label, sql, params) {
    try {
      const [res] = await db.query(sql, params);
      summary[label] = Number(res.affectedRows || 0);
    } catch (err) {
      summary[label] = `skip:${err.code || err.message}`;
    }
  }

  // Reviews that reference seeded updates / titles
  await del(
    "recruitment_review_queue_by_title",
    "DELETE FROM recruitment_review_queue WHERE title LIKE ?",
    [likeTitle]
  );
  await del(
    "recruitment_review_queue_by_update",
    `DELETE rq FROM recruitment_review_queue rq
     INNER JOIN updates u ON u.id = rq.update_id
     WHERE u.title LIKE ?`,
    [likeTitle]
  );

  await del(
    "generator_drafts",
    "DELETE FROM generator_drafts WHERE title LIKE ? OR slug_hint LIKE ?",
    [likeTitle, likeSlug]
  );

  // Events for seeded recruitments
  await del(
    "recruitment_events",
    `DELETE e FROM recruitment_events e
     INNER JOIN recruitments r ON r.id = e.recruitment_id
     WHERE r.slug LIKE ? OR r.title LIKE ?`,
    [likeSlug, likeTitle]
  );

  await del(
    "updates",
    "DELETE FROM updates WHERE title LIKE ?",
    [likeTitle]
  );

  await del(
    "recruitments",
    "DELETE FROM recruitments WHERE slug LIKE ? OR title LIKE ?",
    [likeSlug, likeTitle]
  );

  await del(
    "monitored_sites",
    "DELETE FROM monitored_sites WHERE name LIKE ?",
    [likeSite]
  );

  return summary;
}

async function insertSite(suffix) {
  const name = `${SITE_PREFIX}-${suffix}`;
  const [res] = await db.query(
    `INSERT INTO monitored_sites (name, url, selector, is_active)
     VALUES (?, ?, 'a', 1)`,
    [name, `https://example.invalid/${name}`]
  );
  return Number(res.insertId);
}

async function insertUpdate(siteId, title, link) {
  const [res] = await db.query(
    `INSERT INTO updates (site_id, title, link, recruitment_id, recruitment_event_id)
     VALUES (?, ?, ?, NULL, NULL)`,
    [siteId, title, link]
  );
  return Number(res.insertId);
}

async function insertRecruitment({ title, slug, department, postName, advNo, year }) {
  const [res] = await db.query(
    `INSERT INTO recruitments
      (title, slug, department, post_name, advertisement_no, cycle_year, lifecycle_state)
     VALUES (?, ?, ?, ?, ?, ?, 'announced')`,
    [title, slug, department, postName, advNo, year]
  );
  return Number(res.insertId);
}

async function insertDraft({ title, slugHint, updateId, recruitmentId }) {
  const payload = {
    title,
    data: `[Section: Short Information]\n${title}\nLOCAL seed — Combined Preview fixture.`,
    updateId: updateId || null,
    origin: "local_rrq_dt_seed"
  };
  const [res] = await db.query(
    `INSERT INTO generator_drafts (title, slug_hint, payload, status, recruitment_id)
     VALUES (?, ?, ?, 'draft', ?)`,
    [title, slugHint, JSON.stringify(payload), recruitmentId || null]
  );
  return Number(res.insertId);
}

function buildCandidates(recruitments) {
  return recruitments.map((r, idx) => ({
    kind: "recruitment",
    id: r.id,
    recruitmentId: r.id,
    title: r.title,
    level: idx === 0 ? "medium" : "low",
    score: idx === 0 ? 0.72 : 0.41,
    matchLevel: idx === 0 ? "medium" : "low"
  }));
}

async function seedNeedsMatching({
  key,
  title,
  eventType,
  reason,
  recommendedAction,
  candidates,
  draftId
}) {
  const siteId = await insertSite(key);
  const updateId = await insertUpdate(
    siteId,
    title,
    `https://example.invalid/${MARKER}/${key}.pdf`
  );
  const review = await recruitmentReviewService.saveReviewItem({
    updateId,
    status: "needs_matching",
    rawNotice: { title, organization: "LOCAL-TEST", marker: MARKER, branch: key },
    normalizedNotice: {
      title,
      organization: "LOCAL-TEST",
      eventType,
      marker: MARKER,
      branch: key
    },
    matchResult: {
      matchLevel: candidates.length ? "ambiguous" : "no_match",
      candidates,
      reason,
      recommendedAction,
      confidence: "medium"
    },
    needsMatching: {
      reason,
      recommendedAction,
      candidateRecruitments: candidates,
      matchLevel: candidates.length ? "ambiguous" : "no_match"
    },
    reviewItem: {
      recruitmentId: null,
      eventType,
      confidence: "medium",
      sourceUrl: `https://example.invalid/${MARKER}/${key}.pdf`,
      title
    },
    processorOutput: {
      draftId: draftId || null,
      origin: "local_rrq_dt_seed",
      needsMatching: true,
      candidates,
      persistenceReason: reason,
      recommendedAction,
      publishPolicy: { autoPublish: false },
      marker: MARKER,
      branch: key
    }
  });
  return { updateId, reviewId: review.id, draftId: draftId || null, siteId };
}

async function seedDecisionState({
  key,
  title,
  eventType,
  status,
  decision,
  recruitmentId,
  draftId,
  notes
}) {
  const siteId = await insertSite(key);
  const updateId = await insertUpdate(
    siteId,
    title,
    `https://example.invalid/${MARKER}/${key}.pdf`
  );

  // Freeze must be applied via freezeReviewItem (under_review → frozen).
  const saveStatus = status === "frozen" ? "under_review" : status;

  const review = await recruitmentReviewService.saveReviewItem({
    updateId,
    status: saveStatus,
    rawNotice: { title, organization: "LOCAL-TEST", marker: MARKER, branch: key },
    normalizedNotice: {
      title,
      organization: "LOCAL-TEST",
      eventType,
      marker: MARKER,
      branch: key
    },
    reviewItem: {
      recruitmentId: recruitmentId || null,
      eventType,
      confidence: "high",
      sourceUrl: `https://example.invalid/${MARKER}/${key}.pdf`,
      title,
      notes: notes || null
    },
    processorOutput: {
      draftId: draftId || null,
      origin: "local_rrq_dt_seed",
      publishPolicy: { autoPublish: false },
      marker: MARKER,
      branch: key
    }
  });

  if (status === "frozen") {
    await recruitmentReviewService.freezeReviewItem(review.id);
  } else if (status === "approved" || status === "rejected" || status === "under_review") {
    if (decision && decision !== "none") {
      try {
        await recruitmentReviewService.updateReviewDecision(review.id, {
          decision,
          notes: notes || `${MARKER} ${key}`
        });
      } catch (_) {
        /* saveReviewItem status may already match; decision patch is best-effort */
      }
    }
  }

  return { updateId, reviewId: review.id, draftId: draftId || null, siteId };
}

async function seed() {
  await assertLocalOnly();

  // Remove previous fixtures of the same marker so seed is idempotent.
  const cleaned = await cleanup();

  const stamp = Date.now();
  const parentA = await insertRecruitment({
    title: `${MARKER} Parent A SSC JE 2024 (USE FOR ATTACH)`,
    slug: `${SLUG_PREFIX}-parent-a-${stamp}`,
    department: "SSC",
    postName: "JE",
    advNo: "JE-01/2024-LOCAL",
    year: 2024
  });
  const parentB = await insertRecruitment({
    title: `${MARKER} Parent B SSC JE 2023 (ALT CANDIDATE)`,
    slug: `${SLUG_PREFIX}-parent-b-${stamp}`,
    department: "SSC",
    postName: "JE",
    advNo: "JE-01/2023-LOCAL",
    year: 2023
  });
  const linkedRec = await insertRecruitment({
    title: `${MARKER} Linked Recruitment (Review / Approve path)`,
    slug: `${SLUG_PREFIX}-linked-${stamp}`,
    department: "UPSC",
    postName: "CSE",
    advNo: "CSE-LOCAL-01",
    year: 2025
  });

  const candidates = buildCandidates([
    { id: parentA, title: `${MARKER} Parent A SSC JE 2024 (USE FOR ATTACH)` },
    { id: parentB, title: `${MARKER} Parent B SSC JE 2023 (ALT CANDIDATE)` }
  ]);

  const fixtures = [];

  // 1) YES → Select → Attach
  {
    const title = `${MARKER} BRANCH Attach — YES existing Recruitment`;
    const draftId = await insertDraft({
      title,
      slugHint: `${SLUG_PREFIX}-attach-${stamp}`,
      updateId: null
    });
    const row = await seedNeedsMatching({
      key: "attach",
      title,
      eventType: "admit_card",
      reason: `${MARKER}: ambiguous candidates — choose YES → Select Parent A → Attach`,
      recommendedAction: "ATTACH_EXISTING_RECRUITMENT",
      candidates,
      draftId
    });
    // bind draft updateId for Generator context
    await db.query("UPDATE generator_drafts SET payload = ? WHERE id = ?", [
      JSON.stringify({
        title,
        data: `[Section: Short Information]\n${title}`,
        updateId: row.updateId,
        origin: "local_rrq_dt_seed"
      }),
      draftId
    ]);
    fixtures.push({
      branch: "YES → Select Recruitment → Attach",
      how: "Open URL → YES → Use/select Parent A → Attach",
      expectUi: "After YES only Attach UI; Create Parent / Standalone / Reject hidden",
      preferredRecruitmentId: parentA,
      ...row,
      draftId,
      url: urlForUpdate(row.updateId)
    });
  }

  // 2) NO → Create Parent
  {
    const title = `${MARKER} BRANCH CreateParent — NO new Recruitment`;
    const draftId = await insertDraft({
      title,
      slugHint: `${SLUG_PREFIX}-create-parent-${stamp}`
    });
    const row = await seedNeedsMatching({
      key: "create-parent",
      title,
      eventType: "notification",
      reason: `${MARKER}: no confident parent — choose NO → Create Parent`,
      recommendedAction: "CREATE_PARENT_RECRUITMENT",
      candidates: [],
      draftId
    });
    fixtures.push({
      branch: "NO → Create Parent",
      how: "Open URL → NO → Create Parent",
      expectUi: "After NO only Create Parent / Standalone / Reject; Attach hidden",
      ...row,
      draftId,
      url: urlForUpdate(row.updateId)
    });
  }

  // 3) NO → Standalone
  {
    const title = `${MARKER} BRANCH Standalone — NO without Recruitment`;
    const draftId = await insertDraft({
      title,
      slugHint: `${SLUG_PREFIX}-standalone-${stamp}`
    });
    const row = await seedNeedsMatching({
      key: "standalone",
      title,
      eventType: "correction",
      reason: `${MARKER}: leave without recruitment — choose NO → Standalone`,
      recommendedAction: "STANDALONE",
      candidates: [],
      draftId
    });
    fixtures.push({
      branch: "NO → Standalone",
      how: "Open URL → NO → Standalone",
      expectUi: "After NO only alternate actions; Attach hidden",
      ...row,
      draftId,
      url: urlForUpdate(row.updateId)
    });
  }

  // 4) NO → Reject
  {
    const title = `${MARKER} BRANCH Reject — NO then Reject (notes required)`;
    const row = await seedNeedsMatching({
      key: "reject",
      title,
      eventType: "unknown",
      reason: `${MARKER}: discard — choose NO → Reject (fill Notes first)`,
      recommendedAction: "REJECT",
      candidates: [],
      draftId: null
    });
    fixtures.push({
      branch: "NO → Reject",
      how: "Open URL → fill Notes → NO → Reject",
      expectUi: "Reject requires Notes; after reject terminal step only",
      ...row,
      url: urlForUpdate(row.updateId)
    });
  }

  // 5) Keep Under Review → resume (start pending with recruitment + draft)
  {
    const title = `${MARKER} BRANCH KeepUnderReview — defer then resume Approve`;
    const draftId = await insertDraft({
      title,
      slugHint: `${SLUG_PREFIX}-under-review-${stamp}`,
      recruitmentId: linkedRec
    });
    const row = await seedDecisionState({
      key: "keep-under-review",
      title,
      eventType: "exam_date",
      status: "pending",
      decision: "none",
      recruitmentId: linkedRec,
      draftId,
      notes: null
    });
    fixtures.push({
      branch: "Keep Under Review → resume",
      how: "Open URL → Keep Under Review → reopen → Approve (or Edit Draft)",
      expectUi: "Review-decision step only (no matching YES/NO). Matching actions hidden.",
      recruitmentId: linkedRec,
      ...row,
      draftId,
      url: urlForUpdate(row.updateId)
    });
  }

  // 6) Freeze → Unfreeze (pre-frozen)
  {
    const title = `${MARKER} BRANCH FreezeUnfreeze — Unfreeze then continue`;
    const draftId = await insertDraft({
      title,
      slugHint: `${SLUG_PREFIX}-frozen-${stamp}`,
      recruitmentId: linkedRec
    });
    const row = await seedDecisionState({
      key: "freeze-unfreeze",
      title,
      eventType: "result",
      status: "frozen",
      decision: "skip",
      recruitmentId: linkedRec,
      draftId,
      notes: `${MARKER} seeded frozen`
    });
    fixtures.push({
      branch: "Freeze → Unfreeze",
      how: "Open URL → Unfreeze only → then Review decision actions return",
      expectUi: "While frozen only Unfreeze; Approve/Attach/Reject hidden",
      recruitmentId: linkedRec,
      ...row,
      draftId,
      url: urlForUpdate(row.updateId)
    });
  }

  // 7) Also one under_review item you can Freeze yourself (fresh Freeze click)
  {
    const title = `${MARKER} BRANCH FreshFreeze — click Freeze yourself`;
    const draftId = await insertDraft({
      title,
      slugHint: `${SLUG_PREFIX}-fresh-freeze-${stamp}`,
      recruitmentId: linkedRec
    });
    const row = await seedDecisionState({
      key: "fresh-freeze",
      title,
      eventType: "answer_key",
      status: "under_review",
      decision: "skip",
      recruitmentId: linkedRec,
      draftId,
      notes: `${MARKER} ready to freeze`
    });
    fixtures.push({
      branch: "Freeze (fresh click)",
      how: "Open URL → Freeze → then use FreezeUnfreeze item or Unfreeze this one",
      expectUi: "Review step shows Freeze; after freeze only Unfreeze",
      recruitmentId: linkedRec,
      ...row,
      draftId,
      url: urlForUpdate(row.updateId)
    });
  }

  // 8) Edit Draft → Combined Preview → Approve → Manual Publish
  {
    const title = `${MARKER} BRANCH ApprovePublish — Edit Draft → Approve → Manual Publish`;
    const draftId = await insertDraft({
      title,
      slugHint: `${SLUG_PREFIX}-approve-publish-${stamp}`,
      recruitmentId: linkedRec
    });
    const row = await seedDecisionState({
      key: "approve-publish",
      title,
      eventType: "notification",
      status: "under_review",
      decision: "skip",
      recruitmentId: linkedRec,
      draftId,
      notes: `${MARKER} ready for Edit Draft / Approve`
    });
    fixtures.push({
      branch: "Edit Draft → Combined Preview → Approve → Manual Publish",
      how:
        "Open URL → Edit Draft (Generator Combined Preview) → back → Approve → Manual Publish link",
      expectUi:
        "Review step: Edit Draft + Approve. After Approve: Manual Publish (required). Approve ≠ publish.",
      recruitmentId: linkedRec,
      ...row,
      draftId,
      generatorUrl: `${BASE}/generator?draftId=${draftId}`,
      url: urlForUpdate(row.updateId)
    });
  }

  // 9) Already approved — Manual Publish gate only
  {
    const title = `${MARKER} BRANCH AlreadyApproved — Manual Publish (required)`;
    const draftId = await insertDraft({
      title,
      slugHint: `${SLUG_PREFIX}-already-approved-${stamp}`,
      recruitmentId: linkedRec
    });
    const row = await seedDecisionState({
      key: "already-approved",
      title,
      eventType: "notification",
      status: "approved",
      decision: "approve",
      recruitmentId: linkedRec,
      draftId,
      notes: `${MARKER} approved waiting manual publish`
    });
    fixtures.push({
      branch: "Already Approved → Manual Publish only",
      how: "Open URL → Draft → Manual Publish step (no Approve again)",
      expectUi: "Publish handoff only; matching + Approve hidden",
      recruitmentId: linkedRec,
      ...row,
      draftId,
      generatorUrl: `${BASE}/generator?draftId=${draftId}`,
      url: urlForUpdate(row.updateId)
    });
  }

  return {
    cleanedBeforeSeed: cleaned,
    marker: MARKER,
    parents: { parentA, parentB, linkedRec },
    fixtures
  };
}

async function main() {
  console.log("\n=== LOCAL RRQ decision-tree seed ===\n");
  console.log("DB_HOST:", process.env.DB_HOST || "127.0.0.1");
  console.log("DB_NAME:", process.env.DB_NAME);
  console.log("NODE_ENV:", process.env.NODE_ENV);

  if (WANT_CLEANUP) {
    if (!FORCE && process.env.CI) {
      throw new Error("Cleanup in CI requires --force");
    }
    const summary = await cleanup();
    console.log(JSON.stringify({ action: "cleanup", marker: MARKER, summary }, null, 2));
    console.log("\nCleanup done. Only LOCAL-RRQ-DT* fixtures were removed.");
    return;
  }

  const report = await seed();
  console.log(JSON.stringify(report, null, 2));
  console.log("\n--- Browser checklist ---");
  for (const f of report.fixtures) {
    console.log(`\n[${f.branch}]`);
    console.log(`  URL: ${f.url}`);
    console.log(`  How: ${f.how}`);
    console.log(`  UI:  ${f.expectUi}`);
    if (f.draftId) console.log(`  Draft: ${BASE}/generator?draftId=${f.draftId}`);
    if (f.preferredRecruitmentId) {
      console.log(`  Attach target recruitment_id: ${f.preferredRecruitmentId}`);
    }
  }
  console.log(`\nCleanup later:\n  node scripts/local-only-seed-rrq-decision-tree.js --cleanup`);
  console.log("Marker:", MARKER);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("\nSEED FAILED:", err && err.message ? err.message : err);
    if (err && err.stack) console.error(err.stack);
    process.exit(1);
  })
  .finally(async () => {
    try {
      if (db && typeof db.end === "function") await db.end();
    } catch (_) {
      /* ignore */
    }
  });
