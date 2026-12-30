const path = require("path");
const fs = require("fs");
const pageRepository = require("../../repositories/page.repository");
const pageService = require("../../services/page.service");
const pageOwnership = require("../../services/pageOwnership.service");
const standalonePageActions = require("../../services/standalonePageActions.service");
const { buildPageQualityFlags, titleSimilarityScore } = require("../../lib/pageAdminInsights");
const { invalidatePageCaches } = require("../../services/cache.services");
const db = require("../../config/db");
const pipeline = require("../../../generator/pipeline/generatePage");
const { embedRelatedJobsInJobHtml } = require("../../lib/relatedJobsEmbed");
const { getRelatedPagesForSlug } = require("../../services/relatedPages.service");
const { siteCheckQueue } = require("../../services/queue/siteQueue");
const { recordActivity, listActivity, countActivity } = require("../../services/adminActivity.service");
const { getTodayViewCount } = require("../../services/pageViews.service");
const { canSendTelegram } = require("../../services/updates/telegramNotifier");
const { fetchSites } = require("../../services/updates/updates.repository");

/** Same canonical status list as regenerate / generator (for buildJobHtml). */
const CANONICAL_STATUSES = new Set([
  "latest job",
  "admit card",
  "result",
  "answer key",
  "document",
  "admission",
  "syllabus"
]);
const LEGACY_STATUS_ALIASES = {
  "new form": "latest job",
  new: "latest job",
  form: "latest job",
  admit: "admit card",
  answer: "answer key"
};

function normalizeStatusForPipeline(input) {
  const raw = String(input ?? "").trim();
  if (!raw) return "other";
  const lower = raw.toLowerCase();
  if (CANONICAL_STATUSES.has(lower)) return lower;
  if (Object.prototype.hasOwnProperty.call(LEGACY_STATUS_ALIASES, lower)) {
    return LEGACY_STATUS_ALIASES[lower];
  }
  const cleaned = raw.replace(/\s+/g, " ").slice(0, 64).trim();
  if (!cleaned) return "other";
  return cleaned.toLowerCase();
}

/**
 * Canonical page↔recruitment ownership for admin UI (Recruitment Manager + Generator).
 * Uses pages.recruitment_id linkage only — never guesses from title/slug text.
 */
async function resolveCanonicalPageRecruitmentOwnership(pageRow) {
  const rid =
    pageRow && pageRow.recruitment_id != null ? Number(pageRow.recruitment_id) : null;
  const eventId =
    pageRow && pageRow.recruitment_event_id != null
      ? Number(pageRow.recruitment_event_id)
      : null;
  if (!Number.isInteger(rid) || rid <= 0) {
    return {
      recruitment_id: null,
      recruitment_event_id: null,
      recruitmentTitle: null,
      recruitmentLifecycleState: null,
      authoritativeEventType: null,
      stageAuthority: null,
      recruitmentLinkage: "unbound",
      recruitmentBound: false,
      recruitmentOrphan: false
    };
  }

  let recruitmentTitle = null;
  let recruitmentLifecycleState = null;
  let authoritativeEventType = null;
  let stageAuthority = "projection_fallback";
  let missing = false;

  try {
    const recruitmentRepository = require("../../repositories/recruitment.repository");
    const {
      getAuthoritativeRecruitmentStage
    } = require("../../lib/recruitment/authoritativeRecruitmentStage");
    const rec = await recruitmentRepository.getRecruitmentById(rid);
    if (!rec) {
      missing = true;
    } else {
      recruitmentTitle = rec.title || null;
      recruitmentLifecycleState = rec.lifecycle_state || null;
      try {
        const stage = await getAuthoritativeRecruitmentStage(rid, {
          lifecycleStateProjection: rec.lifecycle_state || null
        });
        authoritativeEventType = stage.eventType || null;
        stageAuthority = stage.authority || "projection_fallback";
        recruitmentLifecycleState = stage.lifecycleState || recruitmentLifecycleState;
      } catch {
        /* keep projection fields only */
      }
    }
  } catch {
    missing = true;
  }

  const linkageStatus = missing ? "orphan" : "bound";
  return {
    recruitment_id: rid,
    recruitment_event_id: Number.isInteger(eventId) && eventId > 0 ? eventId : null,
    recruitmentTitle: missing ? null : recruitmentTitle,
    recruitmentLifecycleState: missing ? null : recruitmentLifecycleState,
    authoritativeEventType: missing ? null : authoritativeEventType,
    stageAuthority: missing ? null : stageAuthority,
    recruitmentLinkage: linkageStatus,
    recruitmentBound: linkageStatus === "bound",
    recruitmentOrphan: linkageStatus === "orphan"
  };
}

const PAGE_SCOPES = new Set(["all", "standalone", "needs_review", "recruitment"]);

/** Ownership of each row (see pageOwnership.service); an unreadable history marks rows unresolved. */
async function attachOwnership(rows) {
  let map = null;
  try {
    map = await pageOwnership.classifyPages(rows);
  } catch {
    map = null;
  }
  return rows.map((row) => {
    const own = map ? map.get(Number(row.id)) : null;
    return {
      ...row,
      ownership: own || {
        pageId: Number(row.id) || null,
        slug: row.slug,
        classification: "unresolved",
        label: pageOwnership.LABELS.unresolved,
        managedIn: row.recruitment_id != null ? "recruitment" : "review",
        standaloneMutable: false,
        recruitmentId: row.recruitment_id != null ? Number(row.recruitment_id) : null,
        formerRecruitmentIds: []
      }
    };
  });
}

/** 4xx / 503 refusals carry their code and message; anything else is a logged 500. */
function sendOwnershipError(res, err, fallback) {
  const status = err && Number.isInteger(err.statusCode) ? err.statusCode : 500;
  const known = Number.isInteger(err && err.statusCode) && (status < 500 || status === 503 || /^page_/.test(String(err.code || "")));
  if (!known) console.error(`❌ ${fallback}:`, err);
  return res.status(status).json({
    success: false,
    ...(known && err.code ? { code: err.code } : {}),
    ...(known && err.recruitmentId ? { recruitmentId: err.recruitmentId, recruitmentDetailHref: err.recruitmentDetailHref } : {}),
    ...(known && err.formerRecruitmentIds ? { formerRecruitmentIds: err.formerRecruitmentIds } : {}),
    ...(known && err.blockers ? { blockers: err.blockers } : {}),
    ...(known && err.recommendedAction ? { recommendedAction: err.recommendedAction } : {}),
    message: known ? err.message || fallback : fallback
  });
}

function adminActor(req) {
  return req.user && req.user.username ? req.user.username : "admin";
}

const getAllPages = async (req, res) => {
  try {
    let { page = 1, limit = 20, status, category, q, notag, sort } = req.query;

    page = Math.max(parseInt(page) || 1, 1);
    limit = Math.min(parseInt(limit) || 20, 50);

    const offset = (page - 1) * limit;
    const orderDir = String(sort || "desc").toLowerCase() === "asc" ? "ASC" : "DESC";

    let where = "WHERE deleted=0";
    const params = [];

    // Recruitment Manager sections: Standalone Pages list unbound pages; recruitment pages are
    // listed only for lookup (they are managed in Recruitment Details).
    const scope = PAGE_SCOPES.has(String(req.query.scope || "")) ? String(req.query.scope) : "all";
    if (scope === "standalone") {
      where += " AND recruitment_id IS NULL";
    } else if (scope === "recruitment") {
      where += " AND recruitment_id IS NOT NULL";
    } else if (scope === "needs_review") {
      const ownershipRepo = require("../../repositories/pageOwnership.repository");
      const history = await ownershipRepo.recruitmentHistoryExistsSql("pages");
      const decided = await ownershipRepo.standaloneDecisionSql("pages");
      where += ` AND recruitment_id IS NULL AND ${history}${decided ? ` AND NOT ${decided}` : ""}`;
    }

    if (status && String(status).trim()) {
      where += " AND LOWER(status) = LOWER(?)";
      params.push(String(status).trim());
    }

    if (notag === "1" || notag === "true") {
      where += " AND (category IS NULL OR TRIM(category) = '')";
    } else if (category && String(category).trim()) {
      where += " AND category = ?";
      params.push(String(category).trim());
    }

    const qTrim = q != null ? String(q).trim() : "";
    if (qTrim.length >= 1) {
      where += " AND (title LIKE ? OR slug LIKE ?)";
      const like = `%${qTrim}%`;
      params.push(like, like);
    }

    const expiry = String(req.query.expiry || "").trim().toLowerCase();
    const jobStatusSql = "LOWER(status) IN ('latest job', 'new form', 'new', 'form')";
    if (expiry === "closing_soon") {
      where += ` AND last_date IS NOT NULL AND last_date >= CURDATE() AND last_date <= DATE_ADD(CURDATE(), INTERVAL 3 DAY) AND ${jobStatusSql}`;
    } else if (expiry === "expired") {
      where += ` AND last_date IS NOT NULL AND last_date < CURDATE() AND ${jobStatusSql}`;
    } else if (expiry === "no_last_date") {
      where += ` AND last_date IS NULL AND ${jobStatusSql}`;
    }

    const total = await pageRepository.countAdminPages(where, params);

    const rows = await pageRepository.selectAdminPageList(where, params, orderDir, limit, offset);
    const recruitmentIds = [
      ...new Set(
        rows
          .map((r) => (r.recruitment_id != null ? Number(r.recruitment_id) : null))
          .filter((id) => Number.isInteger(id) && id > 0)
      )
    ];
    const recruitmentMeta = {};
    if (recruitmentIds.length) {
      try {
        const recruitmentRepository = require("../../repositories/recruitment.repository");
        const {
          getAuthoritativeRecruitmentStage
        } = require("../../lib/recruitment/authoritativeRecruitmentStage");
        await Promise.all(
          recruitmentIds.map(async (id) => {
            try {
              const rec = await recruitmentRepository.getRecruitmentById(id);
              if (!rec) {
                recruitmentMeta[id] = { missing: true };
                return;
              }
              let authoritativeEventType = null;
              let stageAuthority = "projection_fallback";
              let lifecycleState = rec.lifecycle_state || null;
              try {
                const stage = await getAuthoritativeRecruitmentStage(id, {
                  lifecycleStateProjection: rec.lifecycle_state || null
                });
                authoritativeEventType = stage.eventType || null;
                stageAuthority = stage.authority || "projection_fallback";
                // Cached projection only — UI must prefer eventType for stage display.
                lifecycleState = stage.lifecycleState || lifecycleState;
              } catch {
                /* keep projection fields only */
              }
              recruitmentMeta[id] = {
                title: rec.title || null,
                lifecycle_state: lifecycleState,
                authoritativeEventType,
                stageAuthority,
                missing: false
              };
            } catch {
              recruitmentMeta[id] = { missing: true };
            }
          })
        );
      } catch {
        /* recruitment repo unavailable */
      }
    }
    const data = rows.map((row) => {
      const rid =
        row.recruitment_id != null ? Number(row.recruitment_id) : null;
      const meta =
        Number.isInteger(rid) && rid > 0 ? recruitmentMeta[rid] : null;
      const recruitmentMissing = Boolean(meta && meta.missing);
      const recruitmentBound = Boolean(meta && !meta.missing);
      const linkageStatus = !rid
        ? "unbound"
        : recruitmentMissing
          ? "orphan"
          : "bound";
      return {
        ...row,
        lastDate: pageService.normalizeLastDate(pageService.pickLastDateColumn(row)) ?? "",
        qualityFlags: buildPageQualityFlags(row),
        recruitmentTitle: meta && !meta.missing ? meta.title || null : null,
        // Projection/cache only — never use page.status/title as stage.
        recruitmentLifecycleState:
          meta && !meta.missing ? meta.lifecycle_state || null : null,
        authoritativeEventType:
          meta && !meta.missing ? meta.authoritativeEventType || null : null,
        stageAuthority:
          meta && !meta.missing ? meta.stageAuthority || null : null,
        recruitmentLinkage: linkageStatus,
        recruitmentBound,
        recruitmentOrphan: linkageStatus === "orphan"
      };
    });

    const categories = await pageRepository.selectDistinctCategories();
    const statuses = await pageRepository.selectDistinctStatusesAll();

    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

    return res.json({
      success: true,
      data: await attachOwnership(data),
      pagination: {
        total,
        page,
        limit,
        totalPages
      },
      meta: {
        categories,
        statuses,
        expiry: expiry || "",
        scope
      }
    });
  } catch (error) {
    console.error("❌ GET ALL PAGES:", error);
    return res.status(500).json({ success: false });
  }
};

const getTrashPages = async (req, res) => {
  try {
    let { page = 1, limit = 20, q } = req.query;
    page = Math.max(parseInt(page, 10) || 1, 1);
    limit = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);
    const offset = (page - 1) * limit;
    const qTrim = q != null ? String(q).trim() : "";
    const scopeRaw = String(req.query.scope || "");
    const scope = scopeRaw === "standalone" || scopeRaw === "recruitment" ? scopeRaw : "";

    const total = await pageRepository.countTrashPagesAdmin({ q: qTrim, scope });
    const rows = await pageRepository.selectTrashPagesAdmin({ limit, offset, q: qTrim, scope });

    return res.json({
      success: true,
      data: await attachOwnership(rows),
      pagination: {
        total,
        page,
        limit,
        totalPages: total === 0 ? 0 : Math.ceil(total / limit)
      }
    });
  } catch (error) {
    console.error("❌ TRASH ERROR:", error);
    return res.status(500).json({ success: false });
  }
};

const getAdminActivity = async (req, res) => {
  try {
    const page = Math.max(1, Number(req.query.page || 1));
    const limit = Math.min(100, Math.max(1, Number(req.query.limit || 20)));
    const action = String(req.query.action || "");
    const from = String(req.query.from || "");
    const to = String(req.query.to || "");
    const result = await listActivity({ page, limit, action, from, to });
    return res.json({ success: true, data: result.data, pagination: result.pagination });
  } catch (error) {
    console.error("❌ ADMIN ACTIVITY:", error);
    return res.status(500).json({ success: false });
  }
};

/** The sitemap lists only live pages; refresh it after a page leaves or returns to the site. */
function refreshSitemapSoon(reason, event) {
  require("../../services/sitemapRefresh.service").requestSitemapRefresh(reason, event);
}

/**
 * Standalone Pages → Move to Trash. Row and public file change together under the page row lock
 * with the strict ownership check (standalonePageActions); recruitment pages go offline only
 * through Recruitment Details.
 */
const deletePage = async (req, res) => {
  try {
    const { slug } = await standalonePageActions.moveToTrash(req.params.slug);

    await invalidatePageCaches([slug]);
    refreshSitemapSoon("move to Trash", {
      eventType: "unpublished",
      slug,
      notifyGoogle: true
    });
    await recordActivity({
      admin: req.user && req.user.username ? req.user.username : "admin",
      action: "page_delete",
      target: slug,
      status: "success",
      ip: req.ip,
      userAgent: String(req.headers["user-agent"] || ""),
      requestId: req.id || ""
    }).catch(() => {});

    return res.json({ success: true });
  } catch (error) {
    if (error && error.statusCode) return sendOwnershipError(res, error, "Move to Trash failed");
    console.error("❌ DELETE ERROR:", error);
    return res.status(500).json({ success: false });
  }
};

/** Rebuild of a Trash row that has no stored HTML (the only case Restore does not reuse pages.content). */
async function rebuildFromSourceText(page) {
  let html = await pipeline.buildJobHtml({
    title: page.title || "",
    text: page.raw_text || "",
    slug: page.slug,
    category: page.category || "",
    normalizedStatus: normalizeStatusForPipeline(page.status),
    postName: page.post_name != null ? String(page.post_name) : null,
    totalPosts: page.total_posts != null ? String(page.total_posts) : null,
    advertisementNo: page.advertisement_no != null ? String(page.advertisement_no) : null,
    department: page.department != null ? String(page.department) : null,
    state: page.state != null ? String(page.state) : null,
    qualification: page.qualification != null ? String(page.qualification) : null
  });
  try {
    const relatedItems = await getRelatedPagesForSlug(page.slug, 6);
    html = embedRelatedJobsInJobHtml(html, page.slug, relatedItems);
  } catch {
    // non-blocking
  }
  return html;
}

/**
 * Standalone Pages → Restore. The page returns with the exact HTML it had when it went to Trash
 * (pages.content) — slug, URL and published HTML are unchanged and nothing is regenerated. Only a
 * row without stored HTML is rebuilt from its source text. Row and file change together under the
 * page row lock; a file that cannot be written leaves the page in Trash. Recruitment pages are
 * restored only through Recruitment Details.
 */
const restorePage = async (req, res) => {
  try {
    const data = await standalonePageActions.restore(req.params.slug, { rebuild: rebuildFromSourceText });
    const slug = data.slug;

    await invalidatePageCaches([slug]);
    refreshSitemapSoon("restore", {
      eventType: "published",
      slug,
      notifyGoogle: true
    });
    await recordActivity({
      admin: adminActor(req),
      action: "page_restore",
      target: `${slug}${data.htmlSource === "rebuilt_from_source_text" ? " (rebuilt: no stored HTML)" : ""}`,
      status: "success",
      ip: req.ip,
      userAgent: String(req.headers["user-agent"] || ""),
      requestId: req.id || ""
    }).catch(() => {});

    return res.json({ success: true, data });
  } catch (error) {
    if (error && error.statusCode) return sendOwnershipError(res, error, "Restore failed");
    console.error("❌ RESTORE ERROR:", error);
    return res.status(500).json({ success: false });
  }
};

/**
 * Standalone Pages → Trash → Delete permanently. Recruitment pages are never deleted from here; the
 * last HTML is kept as a page version and the delete is audited in the same transaction.
 */
const permanentDelete = async (req, res) => {
  try {
    const { auditContextFromRequest } = require("../../services/associationAudit.service");
    const { slug } = await standalonePageActions.permanentDelete(req.params.slug, {
      audit: auditContextFromRequest(req, { workflow: "standalone_pages.permanent_delete" })
    });

    await invalidatePageCaches([slug]);
    refreshSitemapSoon("permanent delete", {
      eventType: "deleted",
      slug,
      notifyGoogle: true
    });
    await recordActivity({
      admin: req.user && req.user.username ? req.user.username : "admin",
      action: "page_permanent_delete",
      target: slug,
      status: "success",
      ip: req.ip,
      userAgent: String(req.headers["user-agent"] || ""),
      requestId: req.id || ""
    }).catch(() => {});

    return res.json({ success: true });
  } catch (error) {
    if (error && error.statusCode) return sendOwnershipError(res, error, "Permanent delete failed");
    console.error("❌ PERMANENT DELETE ERROR:", error);
    return res.status(500).json({ success: false });
  }
};

/** Standalone Pages → History: published versions of one page (read-only; compare uses /page-versions). */
const getPageVersions = async (req, res) => {
  try {
    const row = await pageRepository.findRowBySlug(req.params.slug);
    if (!row) return res.status(404).json({ success: false, message: "Page not found" });
    const pageVersionRepo = require("../../repositories/pageVersion.repository");
    const ownership = await pageOwnership.classifyPageRow(row).catch(() => null);
    if (!(await pageVersionRepo.tableExists())) {
      return res.json({ success: true, data: { storeReady: false, page: { id: Number(row.id), slug: row.slug }, ownership, versions: [] } });
    }
    const versions = await pageVersionRepo.listByPageId(Number(row.id), { limit: req.query && req.query.limit });
    return res.json({
      success: true,
      data: { storeReady: true, page: { id: Number(row.id), slug: row.slug, deleted: Number(row.deleted) === 1 }, ownership, versions }
    });
  } catch (error) {
    console.error("❌ PAGE VERSIONS:", error);
    return res.status(500).json({ success: false });
  }
};

/** Standalone Pages → Confirm as Standalone (human decision with reason; needs the 2026-11-05 migration). */
const confirmStandalonePage = async (req, res) => {
  try {
    const { auditContextFromRequest } = require("../../services/associationAudit.service");
    const ownership = await pageOwnership.confirmStandalone({
      slug: req.params.slug,
      reason: req.body && req.body.reason,
      confirm: req.body && req.body.confirm,
      audit: auditContextFromRequest(req, { workflow: "recruitment_manager.confirm_standalone" })
    });
    await recordActivity({
      admin: adminActor(req),
      action: "page_confirm_standalone",
      target: req.params.slug,
      status: "success",
      ip: req.ip,
      userAgent: String(req.headers["user-agent"] || ""),
      requestId: req.id || ""
    }).catch(() => {});
    return res.json({ success: true, data: { ownership } });
  } catch (error) {
    return sendOwnershipError(res, error, "Confirm as Standalone failed");
  }
};

async function countPdfsUploadedToday() {
  const dir = path.join(require("../../config/storagePaths").uploadsRoot, "pdf");
  const files = await fs.promises.readdir(dir).catch(() => []);
  if (!Array.isArray(files) || !files.length) return 0;
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  let count = 0;
  await Promise.all(
    files.map(async (name) => {
      try {
        const stat = await fs.promises.stat(path.join(dir, name));
        if (stat.mtime >= start) count += 1;
      } catch {
        /* ignore */
      }
    })
  );
  return count;
}

async function countActivityEventsToday() {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const result = await listActivity({ page: 1, limit: 1, from: start.toISOString() });
  return Number(result.pagination && result.pagination.total) || 0;
}

const getDashboardStats = async (req, res) => {
  try {
    const { agg, catRow } = await pageRepository.selectDashboardAggregate();
    const counts = await siteCheckQueue.getJobCounts("waiting", "active", "completed", "failed").catch(() => ({}));
    const waitingJobs = Number(counts && counts.waiting ? counts.waiting : 0);
    const activeJobs = Number(counts && counts.active ? counts.active : 0);
    const completedJobs = Number(counts && counts.completed ? counts.completed : 0);
    const failedJobs = Number(counts && counts.failed ? counts.failed : 0);
    const totalProcessed = completedJobs + failedJobs;
    const successRate = totalProcessed > 0 ? Math.round((completedJobs / totalProcessed) * 100) : 0;
    const storageRoot = require("../../config/storagePaths").uploadsRoot;
    const [pdfFiles, imageFiles] = await Promise.all([
      fs.promises.readdir(path.join(storageRoot, "pdf")).catch(() => []),
      fs.promises.readdir(path.join(storageRoot, "images")).catch(() => [])
    ]);
    const totalUploads = (Array.isArray(pdfFiles) ? pdfFiles.length : 0) + (Array.isArray(imageFiles) ? imageFiles.length : 0);

    const [pdfsToday, activityToday, sites, todayViews, successfulPublishes, failedActions] =
      await Promise.all([
      countPdfsUploadedToday(),
      countActivityEventsToday(),
      fetchSites().catch(() => []),
      getTodayViewCount(),
      countActivity({ action: "page_publish", status: "success" }),
      countActivity({ status: "failed" })
    ]);
    const brokenSites = Array.isArray(sites) ? sites.filter((s) => Number(s && s.broken) === 1).length : 0;
    const telegramOk = canSendTelegram();
    const expirySummary = await pageRepository.selectExpirySummary();

    const actionInbox = [];
    if (failedJobs > 0) {
      actionInbox.push({
        type: "queue",
        label: `${failedJobs} failed queue job(s)`,
        href: "/admin/monitoring",
        priority: 1
      });
    }
    if (brokenSites > 0) {
      actionInbox.push({
        type: "monitor",
        label: `${brokenSites} broken monitored site(s)`,
        href: "/admin/monitoring",
        priority: 2
      });
    }
    if (expirySummary.counts.expiredLive > 0) {
      actionInbox.push({
        type: "expired",
        label: `${expirySummary.counts.expiredLive} expired job(s) still live`,
        href: "/admin/published-pages?scope=all&expiry=expired",
        priority: 3
      });
    }
    if (expirySummary.counts.closingSoon > 0) {
      actionInbox.push({
        type: "closing",
        label: `${expirySummary.counts.closingSoon} job(s) closing in 3 days`,
        href: "/admin/published-pages?scope=all&expiry=closing_soon",
        priority: 4
      });
    }
    if (expirySummary.counts.missingLastDate > 0) {
      actionInbox.push({
        type: "missing_date",
        label: `${expirySummary.counts.missingLastDate} active job(s) without last date`,
        href: "/admin/published-pages?scope=all&expiry=no_last_date",
        priority: 5
      });
    }
    if (pdfsToday > 0) {
      actionInbox.push({
        type: "pdf",
        label: `${pdfsToday} PDF upload(s) today — review in Media Library`,
        href: "/admin/media",
        priority: 6
      });
    }
    actionInbox.sort((a, b) => a.priority - b.priority);

    const stats = {
      totalPages: Number(agg.totalPages) || 0,
      smallPages: Number(agg.smallPages) || 0,
      trashPages: Number(agg.trashPages) || 0,
      totalViews: Number(agg.totalViews) || 0,
      totalCategories: Number(catRow.totalCategories) || 0,
      todayViews,
      successfulPublishes,
      failedActions,
      totalUploads,
      failedJobs,
      pendingJobs: waitingJobs + activeJobs,
      completedJobs,
      successRate,
      avgProcessingTimeMs: null,
      needsAttention: {
        failedJobs,
        manualActionItems: failedJobs + (waitingJobs > 0 ? 1 : 0)
      },
      todaySummary: {
        pdfUploads: pdfsToday,
        adminActions: activityToday,
        queueFailed: failedJobs,
        queuePending: waitingJobs + activeJobs,
        brokenSites,
        telegramConfigured: telegramOk,
        telegramStatus: telegramOk ? "ready" : "not_configured"
      },
      expiry: expirySummary.counts,
      closingSoonPages: expirySummary.closingSoon,
      expiredLivePages: expirySummary.expiredLive,
      actionInbox
    };

    return res.json({
      success: true,
      data: stats
    });
  } catch (error) {
    console.error("❌ DASHBOARD ERROR:", error);
    return res.status(500).json({ success: false });
  }
};

function formatDatetimeLocal(value) {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const getAdminPageBySlug = async (req, res) => {
  try {
    const slug = req.params.slug;
    const p = await pageRepository.findAdminPageBySlug(slug);
    if (!p) {
      return res.status(404).json({ success: false, message: "Page not found" });
    }
    const ownership = await resolveCanonicalPageRecruitmentOwnership(p);
    return res.json({
      success: true,
      data: {
        id: p.id,
        title: p.title || "",
        slug: p.slug,
        url: `/${p.slug}`,
        status: p.status || "",
        badges: pageService.parseBadges(p.badges),
        category: p.category || "",
        qualification: p.qualification != null ? String(p.qualification) : "",
        state: p.state != null ? String(p.state) : "",
        department: p.department != null ? String(p.department) : "",
        post_name: p.post_name != null ? String(p.post_name) : "",
        total_posts: p.total_posts != null ? String(p.total_posts) : "",
        advertisement_no: p.advertisement_no != null ? String(p.advertisement_no) : "",
        lastDate: pageService.normalizeLastDate(pageService.pickLastDateColumn(p)) ?? "",
        rawText: p.raw_text || "",
        breaking: !!p.breaking,
        breakingOrder: p.breaking_order != null && p.breaking_order !== 0 ? String(p.breaking_order) : "",
        eventTime: formatDatetimeLocal(p.event_time),
        position: p.position || "normal",
        smallBoxSlot: p.small_box_slot != null ? Number(p.small_box_slot) : null,
        // Canonical ownership — same source as Recruitment Manager (pages.recruitment_id).
        recruitment_id: ownership.recruitment_id,
        recruitment_event_id: ownership.recruitment_event_id,
        recruitmentTitle: ownership.recruitmentTitle,
        recruitmentLifecycleState: ownership.recruitmentLifecycleState,
        authoritativeEventType: ownership.authoritativeEventType,
        stageAuthority: ownership.stageAuthority,
        recruitmentLinkage: ownership.recruitmentLinkage,
        recruitmentBound: ownership.recruitmentBound,
        recruitmentOrphan: ownership.recruitmentOrphan
      }
    });
  } catch (error) {
    console.error("❌ ADMIN GET PAGE:", error);
    return res.status(500).json({ success: false });
  }
};

const checkDuplicatePages = async (req, res) => {
  try {
    const title = String(req.query.title || "").trim();
    const slug = String(req.query.slug || req.query.excludeSlug || "").trim();
    const department = String(req.query.department || "").trim();
    const state = String(req.query.state || "").trim();

    if (!title) {
      return res.json({ success: true, data: { matches: [], hasStrongMatch: false } });
    }

    const candidates = await pageRepository.findSimilarPages({
      title,
      slug,
      department,
      state,
      limit: 8
    });

    const matches = candidates
      .map((row) => ({
        id: row.id,
        title: row.title,
        slug: row.slug,
        status: row.status,
        department: row.department,
        state: row.state,
        lastDate: pageService.normalizeLastDate(pageService.pickLastDateColumn(row)) ?? "",
        score: titleSimilarityScore(title, row.title)
      }))
      .filter((row) => row.score >= 0.55)
      .sort((a, b) => b.score - a.score);

    const hasStrongMatch = matches.some((m) => m.score >= 0.92);

    return res.json({
      success: true,
      data: { matches, hasStrongMatch }
    });
  } catch (error) {
    console.error("❌ DUPLICATE CHECK:", error);
    return res.status(500).json({ success: false });
  }
};

const getSmallBoxSlots = async (req, res) => {
  try {
    const smallBoxService = require("../../services/smallBox.service");
    const rows = await smallBoxService.getSmallBoxSlotMap();
    return res.json({ success: true, data: rows });
  } catch (error) {
    console.error("ADMIN SMALL BOX SLOTS:", error);
    return res.status(500).json({ success: false });
  }
};

/** Package 4E — Bulk regenerate selected pages (manual, confirmed). */
const bulkRegeneratePages = async (req, res) => {
  const pageBulkRegenerateService = require("../../services/pageBulkRegenerate.service");
  const result = await pageBulkRegenerateService.regeneratePages(req.body || {}, { actor: adminActor(req) });
  await recordActivity({
    admin: req.user && req.user.username ? req.user.username : "admin",
    action: "page_bulk_regenerate",
    target: `${result.summary.ok}/${result.summary.requested}: ${result.results
      .map((r) => `${r.slug}=${r.status === "ok" ? "ok" : r.reason || "failed"}`)
      .join(", ")}`.slice(0, 480),
    status: result.summary.failed > 0 ? "partial" : "success",
    ip: req.ip,
    userAgent: String(req.headers["user-agent"] || ""),
    requestId: req.id || ""
  }).catch(() => {});
  return res.json({ success: true, data: result });
};

module.exports = {
  getAllPages,
  deletePage,
  restorePage,
  permanentDelete,
  getTrashPages,
  getAdminActivity,
  getDashboardStats,
  checkDuplicatePages,
  getAdminPageBySlug,
  getSmallBoxSlots,
  bulkRegeneratePages,
  getPageVersions,
  confirmStandalonePage
};
