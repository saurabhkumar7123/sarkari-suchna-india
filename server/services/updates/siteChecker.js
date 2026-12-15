"use strict";

const cheerio = require("cheerio");
const crypto = require("crypto");
const logger = require("../../utils/logger");
const {
  isSscApiEnabled,
  isSscApiSite,
  extractSscNoticeItems
} = require("./sscNoticeChecker");
const { evaluateRobotsAccessPolicy, MONITORING_BOT_UA } = require("./robotsAccessPolicy");
const {
  withHostPoliteness,
  noteHostRateLimited,
  noteHostCrawlDelay
} = require("./hostPoliteness");
const {
  classifyMonitoringHttpError,
  createMonitoringFetchError
} = require("./monitoringFetchErrors");
const {
  monitoringSafeGet,
  MonitoringHttpSafetyError,
  MONITORING_BOT_UA: SAFETY_UA,
  getMaxHtmlBytes: resolveMaxHtmlBytes
} = require("./monitoringHttpSafety");
const { resolveMonitoringTimeoutMs } = require("../../config/automationControlPlane");
const {
  buildSourcePolicy,
  assertExactUrlBinding,
  readOverrides,
  readMonitoringRule
} = require("./sourceGovernancePolicy");
const monitoringRules = require("./sourceMonitoringRules");
const checkHistory = require("./sourceCheckHistory");
const checkMeasurement = require("./checkMeasurement");
const {
  recordBlockedSecurityEvent,
  SECURITY_EVENT_TYPES
} = require("./monitoringSecurityAudit");

const SOURCE_METHODS = Object.freeze({
  HTML_SELECTOR: "HTML_SELECTOR",
  SSC_JSON: "SSC_JSON"
});

const FETCH_TIMEOUT_MS = 25000;
const FETCH_HEADERS = Object.freeze({
  "User-Agent": MONITORING_BOT_UA || SAFETY_UA,
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
});

function resolveSourceMethod(site) {
  if (isSscApiEnabled() && isSscApiSite(site)) {
    return SOURCE_METHODS.SSC_JSON;
  }
  return SOURCE_METHODS.HTML_SELECTOR;
}

function normalizeText(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeForFingerprint(value) {
  return normalizeText(value).toLowerCase();
}

function buildSignature(value) {
  const compact = normalizeForFingerprint(value).slice(0, 200);
  const hash = crypto.createHash("sha1").update(compact).digest("hex");
  return `sig:${hash}:${compact}`;
}

function isStoredFingerprint(value) {
  return /^sig:[a-f0-9]{40}:/i.test(String(value || "").trim());
}

const SIGSET_PREFIX = "sigset:v1:";
const MULTI_BASELINE_MAX_HASHES = 50;
const FILTERED_SCAN_LIMIT = 60;

/** Relevance keywords per source purpose; applied only to sources that opt in via noticeMonitoring. */
const PURPOSE_KEYWORDS = Object.freeze({
  admit_card: Object.freeze(["admit card", "e-admit", "call letter", "प्रवेश पत्र", "प्रवेश-पत्र"])
});

const PORTAL_TITLE_PATTERNS = Object.freeze([
  /^click here\b/i,
  /^fill online\b/i,
  /^apply online\b/i,
  /one time registration/i,
  /\(otr\)/i
]);

const PORTAL_LINK_PATTERNS = Object.freeze([
  /\/\/otr\./i,
  /applicant_otrauthentication/i,
  /\/candidatepages\//i
]);

function fingerprintHash(fingerprint) {
  const raw = String(fingerprint || "").trim();
  const match = raw.match(/^sig:([a-f0-9]{40}):/i);
  if (match) return match[1].toLowerCase();
  return buildSignature(raw).slice(4, 44);
}

function buildSignatureSet(hashes) {
  const unique = [];
  for (const h of hashes) {
    const value = String(h || "").toLowerCase();
    if (/^[a-f0-9]{40}$/.test(value) && !unique.includes(value)) unique.push(value);
    if (unique.length >= MULTI_BASELINE_MAX_HASHES) break;
  }
  return `${SIGSET_PREFIX}${unique.join(",")}`;
}

/**
 * Resolve stored last_content to a comparable baseline.
 * Supports legacy single fingerprint / raw text and the multi-notice `sigset:v1:` format.
 * @param {string|null|undefined} lastContent
 * @returns {{ hasBaseline: boolean, fingerprint: string|null, hashes?: Set<string> }}
 */
function normalizeStoredBaseline(lastContent) {
  const raw = String(lastContent || "").trim();
  if (!raw) {
    return { hasBaseline: false, fingerprint: null };
  }
  if (raw.startsWith(SIGSET_PREFIX)) {
    const hashes = raw
      .slice(SIGSET_PREFIX.length)
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .filter((h) => /^[a-f0-9]{40}$/.test(h));
    if (!hashes.length) return { hasBaseline: false, fingerprint: null };
    return { hasBaseline: true, fingerprint: raw, hashes: new Set(hashes) };
  }
  if (isStoredFingerprint(raw)) {
    return { hasBaseline: true, fingerprint: raw };
  }
  return { hasBaseline: true, fingerprint: buildSignature(raw) };
}

/**
 * @param {string} itemFingerprint
 * @param {{ hasBaseline: boolean, fingerprint: string|null, hashes?: Set<string> }} baseline
 */
function itemMatchesBaseline(itemFingerprint, baseline) {
  if (!baseline.hasBaseline || !baseline.fingerprint) return false;
  if (baseline.hashes) return baseline.hashes.has(fingerprintHash(itemFingerprint));
  return String(itemFingerprint || "") === baseline.fingerprint;
}

function toLowerList(value) {
  return (Array.isArray(value) ? value : [])
    .map((v) => normalizeForFingerprint(v))
    .filter(Boolean);
}

/**
 * Per-source notice monitoring config from source-policies overrides (`noticeMonitoring`).
 * Returns null when the source has not opted in — legacy behavior applies.
 */
function resolveNoticeMonitoring(site, options = {}) {
  if (!site || site.id == null) return null;
  const overrides = options.overrides || readOverrides();
  const override = overrides && overrides.sources ? overrides.sources[String(site.id)] : null;
  const cfg = override && override.noticeMonitoring;
  if (!cfg || typeof cfg !== "object" || cfg.enabled === false) return null;
  const purposeKeywords =
    cfg.usePurposeKeywords === false ? [] : PURPOSE_KEYWORDS[String(site.purpose || "")] || [];
  const maxItems = parseInt(cfg.maxItems, 10);
  return {
    baselineMode: cfg.baselineMode === "single" ? "single" : "multi",
    includeKeywords: toLowerList([...purposeKeywords, ...(cfg.includeKeywords || [])]),
    excludeKeywords: toLowerList(cfg.excludeKeywords),
    excludePortalLinks: cfg.excludePortalLinks !== false,
    maxItems: Number.isFinite(maxItems) ? Math.min(20, Math.max(1, maxItems)) : null
  };
}

function isPortalLink(item) {
  const title = normalizeText(item.title);
  const link = String(item.link || "");
  if (!link) return true;
  return (
    PORTAL_TITLE_PATTERNS.some((re) => re.test(title)) || PORTAL_LINK_PATTERNS.some((re) => re.test(link))
  );
}

function isRelevantNotice(item, monitoring) {
  const title = normalizeForFingerprint(item.title);
  if (monitoring.excludePortalLinks && isPortalLink(item)) return false;
  if (monitoring.excludeKeywords.some((k) => title.includes(k))) return false;
  if (monitoring.includeKeywords.length && !monitoring.includeKeywords.some((k) => title.includes(k))) {
    return false;
  }
  return true;
}

function applyNoticeFilter(items, monitoring, defaultMaxItems) {
  if (!monitoring) return items;
  const limit = monitoring.maxItems || defaultMaxItems;
  return items.filter((item) => isRelevantNotice(item, monitoring)).slice(0, limit);
}

function resolveMaxItems() {
  return Math.min(10, Math.max(1, parseInt(process.env.UPDATE_MAX_ITEMS_PER_SITE || "5", 10)));
}

/**
 * Select nodes using the exact configured selector only.
 * No host-specific guessing/fallback — selector miss stays UNKNOWN.
 */
function selectLatestRoots($, site) {
  return $(site.selector);
}

function absolutizeLink(siteUrl, href) {
  const raw = String(href || "").trim();
  if (!raw) return "";
  try {
    return new URL(raw, siteUrl).toString();
  } catch {
    return raw;
  }
}

/**
 * Live monitoring GET via central HTTP safety layer (GET-only, safe redirects, size limit).
 * @param {string} url
 * @param {object} [axiosConfig]
 * @param {{ allowWhenAutomationDormant?: boolean, siteId?: number|null }} [safetyOptions]
 */
async function assertCheckerRequestUrl(site, url) {
  const policy = buildSourcePolicy(site);
  const binding = assertExactUrlBinding(policy, url, { requireEnabled: false });
  if (binding.allowed) return;
  const err = new MonitoringHttpSafetyError(
    binding.code || "POLICY_REJECTION",
    binding.reason || "Monitoring checker may request only an approved URL for this source.",
    {
      securityEventType: SECURITY_EVENT_TYPES[binding.code] || SECURITY_EVENT_TYPES.POLICY_REJECTION,
      requestedUrl: url,
      statusCode: 403
    }
  );
  await recordBlockedSecurityEvent({
    eventType: err.securityEventType,
    reason: err.message,
    action: "CHECKER_EXACT_URL",
    requestedMethod: "GET",
    requestedUrl: url,
    siteId: site && site.id != null ? site.id : null
  }).catch(() => null);
  throw err;
}

async function axiosGetReadOnly(url, axiosConfig = {}, safetyOptions = {}) {
  try {
    if (!safetyOptions.boundSite) {
      const err = new MonitoringHttpSafetyError(
        "POLICY_REJECTION",
        "Monitoring checker refused a request that is not bound to a source.",
        {
          securityEventType: SECURITY_EVENT_TYPES.POLICY_REJECTION,
          requestedUrl: url,
          statusCode: 403
        }
      );
      await recordBlockedSecurityEvent({
        eventType: err.securityEventType,
        reason: err.message,
        action: "CHECKER_EXACT_URL",
        requestedMethod: "GET",
        requestedUrl: url
      }).catch(() => null);
      throw err;
    }
    await assertCheckerRequestUrl(safetyOptions.boundSite, url);
    const response = await monitoringSafeGet(url, {
      timeout: Number.isFinite(axiosConfig.timeout)
        ? Math.min(axiosConfig.timeout, FETCH_TIMEOUT_MS)
        : Math.min(resolveMonitoringTimeoutMs(), FETCH_TIMEOUT_MS),
      ...(Number.isFinite(axiosConfig.maxBytes) ? { maxBytes: axiosConfig.maxBytes } : {}),
      headers: { ...FETCH_HEADERS, ...(axiosConfig.headers || {}) },
      responseType: axiosConfig.responseType || "text",
      transformResponse: axiosConfig.transformResponse || [(data) => data],
      params: axiosConfig.params,
      allowWhenAutomationDormant: safetyOptions.allowWhenAutomationDormant === true,
      siteId: safetyOptions.siteId != null ? safetyOptions.siteId : null,
      requireOfficialHost: false
    });

    const status = Number(response.status || 0);
    if (status < 200 || status >= 300) {
      const err = new Error(`Request failed with status code ${status}`);
      err.response = { status, headers: response.headers || {}, data: response.data };
      throw err;
    }

    return {
      status,
      data: response.data,
      headers: response.headers || {},
      finalUrl: response.finalUrl,
      redirectChain: response.redirectChain
    };
  } catch (err) {
    if (err instanceof MonitoringHttpSafetyError) {
      throw err;
    }
    const classification = classifyMonitoringHttpError(err);
    if (classification.rateLimited) {
      noteHostRateLimited(
        url,
        classification.retryAfter ||
          (err.response && err.response.headers && err.response.headers["retry-after"])
      );
    }
    throw createMonitoringFetchError(classification, err);
  }
}

async function fetchHtml(url, options = {}) {
  const crawlDelayMs = Number(options.crawlDelayMs) || 0;
  return withHostPoliteness(
    url,
    () =>
      checkMeasurement.timeHttp(async () => {
        const response = await axiosGetReadOnly(
          url,
          {
            responseType: "text",
            transformResponse: [(data) => data],
            ...(options.limits ? { timeout: options.limits.timeoutMs, maxBytes: options.limits.maxBytes } : {})
          },
          {
            allowWhenAutomationDormant: options.allowWhenAutomationDormant === true,
            siteId: options.siteId != null ? options.siteId : null,
            boundSite: options.boundSite || null
          }
        );
        const data = response.data;
        return typeof data === "string" ? data : String(data || "");
      }),
    { crawlDelayMs }
  );
}

function extractLatestItems(html, site, monitoring = null) {
  const $ = cheerio.load(html);
  const roots = selectLatestRoots($, site);

  if (!roots.length) {
    logger.warn("updates: selector not found (structure changed?)", {
      siteId: site.id,
      siteName: site.name,
      selector: site.selector
    });
    return { invalid: true, reason: "selector_miss" };
  }
  const scanLimit = monitoring ? FILTERED_SCAN_LIMIT : resolveMaxItems();
  const items = [];
  roots.slice(0, scanLimit).each((_, node) => {
    const root = $(node);
    const title = normalizeText(root.text());
    const href = root.is("a") ? root.attr("href") : root.find("a").first().attr("href");
    const link = absolutizeLink(site.url, href);
    if (!title) return;
    const merged = normalizeText(`${title} ${link}`);
    items.push({
      title,
      link,
      latestContent: merged,
      fingerprint: buildSignature(merged)
    });
  });
  if (!items.length) {
    return { invalid: true, reason: "empty_text" };
  }
  return { items };
}

async function extractSourceItems(site, options = {}) {
  const method = resolveSourceMethod(site);
  const allowWhenAutomationDormant = options.allowWhenAutomationDormant === true;
  if (method === SOURCE_METHODS.SSC_JSON) {
    logger.info("updates: using SSC API handler", { siteId: site.id, name: site.name, method });
    const robots = await evaluateRobotsAccessPolicy(site.url, {
      allowWhenAutomationDormant,
      requireOfficialHost: false
    });
    if (!robots.allowed) {
      return {
        method,
        invalid: true,
        reason: "robots_denied",
        policySkip: true,
        robots
      };
    }
    noteHostCrawlDelay(site.url, robots.crawlDelayMs || 0);
    const extracted = await withHostPoliteness(
      site.url,
      async () =>
        extractSscNoticeItems(site, { buildSignature, normalizeText }, { allowWhenAutomationDormant }),
      { crawlDelayMs: robots.crawlDelayMs || 0 }
    );
    return extracted
      ? { method, ...extracted }
      : { method, invalid: true, reason: "selector_miss" };
  }

  const robots = await evaluateRobotsAccessPolicy(site.url, { allowWhenAutomationDormant, requireOfficialHost: false });
  if (!robots.allowed) {
    logger.warn("updates: skip fetch; robots/policy denied", {
      siteId: site.id,
      url: site.url,
      reason: robots.reason
    });
    return {
      method,
      invalid: true,
      reason: "robots_denied",
      policySkip: true,
      robots
    };
  }
  noteHostCrawlDelay(site.url, robots.crawlDelayMs || 0);

  const html = await fetchHtml(site.url, {
    crawlDelayMs: robots.crawlDelayMs || 0,
    allowWhenAutomationDormant,
    siteId: site && site.id,
    limits: options.limits || null,
    boundSite: site
  });
  logger.info("updates: fetched html", { siteId: site.id, bytes: html.length, method });
  const extracted = await checkMeasurement.timeParse(() => extractLatestItems(html, site, options.noticeMonitoring || null));
  return extracted ? { method, ...extracted } : { method, invalid: true, reason: "selector_miss" };
}

/**
 * Compare extracted items against the stored baseline.
 * @param {Array<{ title: string, link: string, fingerprint: string }>} rawItems
 * @param {string|null|undefined} lastContent
 * @param {ReturnType<typeof resolveNoticeMonitoring>} [noticeMonitoring]
 */
function evaluateNoticeChange(rawItems, lastContent, noticeMonitoring = null) {
  const items = applyNoticeFilter(rawItems, noticeMonitoring, resolveMaxItems());
  const baseline = normalizeStoredBaseline(lastContent);
  const minTitleLen = parseInt(process.env.UPDATE_MIN_TITLE_LENGTH || "8", 10);

  if (noticeMonitoring && !items.length) {
    return {
      changed: false,
      shouldNotify: false,
      reason: "no_relevant_items",
      baselineFingerprint: baseline.hasBaseline ? baseline.fingerprint : null,
      items: []
    };
  }

  if (noticeMonitoring && noticeMonitoring.baselineMode === "multi") {
    const currentHashes = items.map((item) => fingerprintHash(item.fingerprint));
    if (!baseline.hasBaseline) {
      return {
        changed: false,
        shouldNotify: false,
        establishBaseline: true,
        baselineFingerprint: buildSignatureSet(currentHashes),
        reason: "baseline_established",
        items: []
      };
    }

    let newItems;
    let previousHashes;
    if (baseline.hashes) {
      previousHashes = [...baseline.hashes];
      newItems = items.filter((item) => !baseline.hashes.has(fingerprintHash(item.fingerprint)));
    } else {
      // Legacy single top-item baseline: items listed above it are new; if it scrolled off, all are.
      previousHashes = [fingerprintHash(baseline.fingerprint)];
      const idx = items.findIndex((item) => itemMatchesBaseline(item.fingerprint, baseline));
      newItems = idx >= 0 ? items.slice(0, idx) : items.slice();
    }
    const nextBaseline = buildSignatureSet([...currentHashes, ...previousHashes]);

    if (!newItems.length) {
      return {
        changed: false,
        shouldNotify: false,
        reason: "no_change",
        baselineFingerprint: nextBaseline,
        items: []
      };
    }

    const filteredItems = newItems.filter((item) => normalizeText(item.title).length >= minTitleLen);
    return {
      changed: true,
      shouldNotify: filteredItems.length > 0,
      reason: !filteredItems.length ? "title_too_short" : "ok",
      baselineFingerprint: nextBaseline,
      items: filteredItems
    };
  }

  if (!baseline.hasBaseline) {
    const top = items[0];
    return {
      changed: false,
      shouldNotify: false,
      establishBaseline: true,
      baselineFingerprint: top.fingerprint,
      reason: "baseline_established",
      items: []
    };
  }

  const topItem = items[0];
  if (itemMatchesBaseline(topItem.fingerprint, baseline)) {
    return {
      changed: false,
      shouldNotify: false,
      reason: "no_change",
      baselineFingerprint: baseline.fingerprint,
      items: []
    };
  }

  const changedItems = items.filter((item) => !itemMatchesBaseline(item.fingerprint, baseline));
  const filteredItems = changedItems.filter((item) => normalizeText(item.title).length >= minTitleLen);
  const shouldNotify = filteredItems.length > 0;

  return {
    changed: true,
    shouldNotify,
    reason: !filteredItems.length ? "title_too_short" : "ok",
    baselineFingerprint: topItem.fingerprint,
    items: filteredItems
  };
}

/**
 * @param {object} site — full row including lastContent
 * @param {{ allowWhenAutomationDormant?: boolean }} [options]
 */
async function checkSite(site, options = {}) {
  return checkMeasurement.runMeasured(async () => {
    let result;
    try {
      logger.info("updates: checking site", {
        siteId: site.id,
        name: site.name,
        hasBaseline: Boolean(String(site.lastContent || "").trim())
      });
      let rule = monitoringRules.resolveMonitoringRule(null);
      try {
        rule = monitoringRules.resolveMonitoringRule(readMonitoringRule(site.id));
      } catch {
        /* unreadable overrides → listing default, as before */
      }
      const previous = site && site.id != null ? checkHistory.lastObservation(site.id) : null;
      result = await checkSiteWithRule(site, options, rule);
      recordCheckHistory(site, rule, result, previous, options);
      return result;
    } finally {
      checkMeasurement.remember(result, checkMeasurement.snapshot());
    }
  });
}

/** Explainable history entry for one check (never throws into the checker). */
function recordCheckHistory(site, rule, result, previous, options = {}) {
  if (!site || site.id == null || !result) return;
  try {
    const trigger = options.trigger || (options.allowWhenAutomationDormant ? "admin_check" : "scheduled_check");
    if (result.invalid) {
      checkHistory.recordCheck(site.id, {
        status: result.blocked || result.policySkip ? "blocked" : "error",
        reason: `Check did not complete: ${String(result.reason || "unknown").replace(/_/g, " ")}`,
        method: rule.detectionMethod,
        error: result.reason || "unknown",
        previous,
        trigger
      });
      return;
    }
    const monitoring = result.monitoring || null;
    if (monitoring && monitoring.explain) {
      checkHistory.recordCheck(site.id, { ...monitoring.explain, method: rule.detectionMethod, previous, current: monitoring.current, trigger });
      return;
    }
    const top = result.topItem || (result.items && result.items[0]) || null;
    const current = top ? { title: top.title, link: top.link } : null;
    const explain = current
      ? monitoringRules.evaluateSourceChange({ method: "listing_title_link", previous, current })
      : { status: "no_change", reason: "No listing item was read", checks: [], contentCompared: false, dedupeKey: null, changeKind: null };
    const status = result.changed ? "changed" : result.establishBaseline ? "baseline" : "no_change";
    const entry = { ...explain, status };
    if (status === "changed" && explain.status !== "changed") {
      entry.changeKind = "new_listing_item";
      entry.reason = "A listing item not seen before appeared. The document content was not compared.";
      entry.dedupeKey = top && top.fingerprint ? `listing:${monitoringRules.sha256(String(top.fingerprint)).slice(0, 32)}` : null;
    } else if (status !== "changed") {
      entry.changeKind = null;
      entry.dedupeKey = null;
      if (status === "baseline") entry.reason = "First check: the newest item was recorded as the starting point.";
      else if (explain.status === "changed") entry.reason = `${explain.reason} The item is already known (or filtered), so it is not a new change.`;
    }
    checkHistory.recordCheck(site.id, { ...entry, method: "listing_title_link", previous, current, trigger });
  } catch (err) {
    logger.warn("updates: check history not recorded", { siteId: site.id, message: err && err.message });
  }
}

const PDF_MAGIC = Buffer.from("%PDF-");
const IMAGE_MAGIC = [Buffer.from([0xff, 0xd8, 0xff]), Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from("GIF8"), Buffer.from("RIFF")];

/**
 * Document / page-text sources: one GET of the exact configured URL (robots, safety layer, size and
 * time limits), a SHA-256 fingerprint of the bytes (files) or of the visible text (pages) — computed
 * before, and without, any text extraction or OCR — compared with the stored fingerprint.
 */
async function checkContentSource(site, rule, limits, options = {}) {
  const allowWhenAutomationDormant = options.allowWhenAutomationDormant === true;
  const robots = await evaluateRobotsAccessPolicy(site.url, { allowWhenAutomationDormant, requireOfficialHost: false });
  if (!robots.allowed) return { changed: false, invalid: true, reason: "robots_denied", policySkip: true, robots };
  noteHostCrawlDelay(site.url, robots.crawlDelayMs || 0);
  const isFile = rule.detectionMethod === "file_hash";
  const response = await withHostPoliteness(
    site.url,
    () =>
      checkMeasurement.timeHttp(() =>
        axiosGetReadOnly(
          site.url,
          {
            responseType: isFile ? "arraybuffer" : "text",
            transformResponse: [(data) => data],
            timeout: limits.timeoutMs,
            maxBytes: limits.maxBytes,
            headers: isFile ? { Accept: rule.sourceType === "pdf_document" ? "application/pdf,*/*;q=0.5" : "image/*,*/*;q=0.5" } : undefined
          },
          { allowWhenAutomationDormant, siteId: site.id, boundSite: site }
        )
      ),
    { crawlDelayMs: robots.crawlDelayMs || 0 }
  );
  return checkMeasurement.timeParse(() => finishContentSource(site, rule, response, isFile));
}

function finishContentSource(site, rule, response, isFile) {
  const metadata = monitoringRules.pickMetadata(response.headers);
  let contentHash;
  let byteLength;
  if (isFile) {
    const bytes = Buffer.isBuffer(response.data) ? response.data : Buffer.from(response.data || []);
    byteLength = bytes.length;
    if (rule.sourceType === "pdf_document" && !bytes.subarray(0, 5).equals(PDF_MAGIC)) {
      return { changed: false, invalid: true, reason: "not_a_pdf" };
    }
    if (rule.sourceType === "image_document" && !IMAGE_MAGIC.some((m) => bytes.subarray(0, m.length).equals(m))) {
      return { changed: false, invalid: true, reason: "not_an_image" };
    }
    contentHash = monitoringRules.sha256(bytes);
  } else {
    const $ = cheerio.load(typeof response.data === "string" ? response.data : String(response.data || ""));
    const roots = site.selector ? selectLatestRoots($, site) : $("body");
    const text = monitoringRules.normalizeText((roots && roots.length ? roots : $("body")).text());
    if (!text) return { changed: false, invalid: true, reason: "empty_text" };
    contentHash = monitoringRules.sha256(text);
    byteLength = text.length;
  }
  const previousHash = monitoringRules.parseDocumentBaseline(site.lastContent);
  const prevObs = checkHistory.lastObservation(site.id);
  const current = { contentHash, metadata, byteLength, link: response.finalUrl || site.url };
  const explain = monitoringRules.evaluateSourceChange({
    method: rule.detectionMethod,
    previous: previousHash ? { contentHash: previousHash, metadata: prevObs && prevObs.contentHash === previousHash ? prevObs.metadata : null } : null,
    current
  });
  const monitoring = { method: rule.detectionMethod, explain, current };
  const baselineFingerprint = monitoringRules.documentBaseline(current);
  if (explain.status === "baseline") {
    return { changed: false, establishBaseline: true, reason: "baseline_established", baselineFingerprint, monitoring };
  }
  if (explain.status === "no_change") {
    return { changed: false, reason: "no_change", monitoring };
  }
  const label = rule.detectionMethod === "file_hash" ? "updated document" : "updated notice page";
  return {
    changed: true,
    shouldNotify: true,
    reason: "ok",
    baselineFingerprint,
    monitoring,
    items: [
      {
        title: `${site.name || "Official source"} — ${label} (${contentHash.slice(0, 8)})`,
        link: current.link,
        latestContent: `${label} ${contentHash}`,
        fingerprint: baselineFingerprint,
        documentHash: isFile ? contentHash : null
      }
    ]
  };
}

async function checkSiteWithRule(site, options, rule) {
  const contentRule = rule.detectionMethod === "file_hash" || rule.detectionMethod === "page_content_hash";
  const timeoutDefaultMs = Math.min(resolveMonitoringTimeoutMs(), FETCH_TIMEOUT_MS);
  const limits = rule && rule.configured
    ? monitoringRules.effectiveLimits(rule, resolveMaxHtmlBytes(), { timeoutDefaultMs })
    : { maxBytes: resolveMaxHtmlBytes(), timeoutMs: timeoutDefaultMs };
  try {
    const policy = buildSourcePolicy(site);
    // URL binding only here — enablement is enforced by scheduler/worker/ACC gates.
    const binding = assertExactUrlBinding(policy, policy.approvedUrl, { requireEnabled: false });
    if (!binding.allowed) {
      await recordBlockedSecurityEvent({
        eventType: binding.code || SECURITY_EVENT_TYPES.POLICY_REJECTION,
        reason: binding.reason,
        action: "SOURCE_URL_BINDING",
        requestedMethod: "GET",
        requestedUrl: policy.approvedUrl,
        siteId: site.id
      }).catch(() => null);
      return {
        changed: false,
        invalid: true,
        reason: binding.code || "policy_rejection",
        policySkip: true,
        blocked: true
      };
    }

    if (contentRule) {
      return await checkContentSource(site, rule, limits, options);
    }

    const noticeMonitoring = resolveNoticeMonitoring(site);
    const extracted = await extractSourceItems(site, { ...options, noticeMonitoring, limits });
    if (!extracted) {
      return { changed: false, reason: "selector_miss", invalid: true };
    }
    if (extracted.invalid) {
      return {
        changed: false,
        invalid: true,
        reason: extracted.reason,
        policySkip: Boolean(extracted.policySkip),
        robots: extracted.robots || null
      };
    }

    const evaluated = await checkMeasurement.timeParse(() => evaluateNoticeChange(extracted.items || [], site.lastContent, noticeMonitoring));
    const top = (extracted.items || [])[0];
    if (top && evaluated && typeof evaluated === "object" && !evaluated.topItem) {
      Object.defineProperty(evaluated, "topItem", { value: { title: top.title, link: top.link, fingerprint: top.fingerprint }, enumerable: false });
    }
    return evaluated;
  } catch (err) {
    if (err instanceof MonitoringHttpSafetyError) {
      logger.warn("updates: monitoring HTTP safety blocked fetch", {
        siteId: site && site.id,
        code: err.code,
        message: err.message
      });
      return {
        changed: false,
        invalid: true,
        reason: err.code || "policy_blocked",
        policySkip: true,
        blocked: true,
        safetyCode: err.code
      };
    }
    if (err && err.code === "MONITORING_FETCH_ERROR" && err.classification) {
      const classification = err.classification;
      logger.warn("updates: classified fetch failure", {
        siteId: site && site.id,
        kind: classification.kind,
        status: classification.status,
        rateLimited: classification.rateLimited
      });
      return {
        changed: false,
        invalid: true,
        reason: classification.kind,
        httpStatus: classification.status,
        rateLimited: classification.rateLimited === true,
        retryable: classification.retryable === true,
        policySkip: classification.kind === "access_denied"
      };
    }
    throw err;
  }
}

module.exports = {
  checkSite,
  buildSignature,
  normalizeStoredBaseline,
  isStoredFingerprint,
  itemMatchesBaseline,
  buildSignatureSet,
  fingerprintHash,
  resolveNoticeMonitoring,
  applyNoticeFilter,
  evaluateNoticeChange,
  SIGSET_PREFIX,
  SOURCE_METHODS,
  resolveSourceMethod,
  extractLatestItems,
  extractSourceItems,
  fetchHtml,
  axiosGetReadOnly
};
