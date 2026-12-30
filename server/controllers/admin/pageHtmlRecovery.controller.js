"use strict";

const pageHtmlRecoveryService = require("../../services/pageHtmlRecovery.service");
const { logGeneratorActivity } = require("../../lib/generatorActivity");
const logger = require("../../utils/logger");

/**
 * Only errors raised deliberately by the recovery service (explicit statusCode) reach the client with
 * their code and message; database / file-system errors (which carry paths or SQL) are logged only.
 */
function sendError(res, err, fallbackCode) {
  const known = Boolean(err && Number.isInteger(err.statusCode));
  const status = known ? err.statusCode : 500;
  if (status >= 500) {
    logger.error("page-html-recovery failed", {
      code: err && err.code,
      message: err && err.cause && err.cause.message ? err.cause.message : err && err.message
    });
  }
  return res.status(status).json({
    success: false,
    code: known && err.code ? err.code : fallbackCode,
    message: known ? err.message : "The HTML check could not be completed. See the server log.",
    ...(known && err.status ? { data: err.status } : {})
  });
}

async function getPageHtmlStatus(req, res) {
  try {
    const data = await pageHtmlRecoveryService.inspectPageHtml(req.params.slug);
    return res.json({ success: true, data });
  } catch (err) {
    return sendError(res, err, "page_html_status_failed");
  }
}

async function scanPageHtmlConsistency(req, res) {
  try {
    const data = await pageHtmlRecoveryService.scanPagesHtmlConsistency({ limit: req.query && req.query.limit });
    return res.json({ success: true, data });
  } catch (err) {
    return sendError(res, err, "page_html_consistency_failed");
  }
}

/** Rewrites generated/jobs/{slug}.html from the committed page row. Not a publish. */
async function recoverPageHtml(req, res) {
  const slug = req.params.slug;
  try {
    const data = await pageHtmlRecoveryService.recoverPageHtml(slug, {
      expectedContentSha256: req.body && req.body.expectedContentSha256
    });
    await logGeneratorActivity(req, {
      action: data.recovered ? "page_html_recovered" : "page_html_recovery_noop",
      target: String(data.page.slug),
      status: "success"
    });
    if (data && data.recovered) {
      require("../../services/sitemapRefresh.service").requestSitemapRefresh("html_recovery", {
        eventType: "updated",
        slug: data.page && data.page.slug,
        notifyGoogle: true
      });
    }
    return res.json({ success: true, data });
  } catch (err) {
    await logGeneratorActivity(req, { action: "page_html_recovery", target: String(slug || ""), status: "fail" });
    return sendError(res, err, "page_html_recovery_failed");
  }
}

module.exports = { getPageHtmlStatus, scanPageHtmlConsistency, recoverPageHtml };
