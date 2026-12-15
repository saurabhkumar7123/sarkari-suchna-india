"use strict";

const {
  fetchSites,
  getSiteById,
  createSite,
  updateSite,
  fetchRecentUpdates,
  restoreSite,
  disableSite,
  markSiteChecked,
  saveSiteBaseline
} = require("./updates/updates.repository");
const { assertSourceMutationsEnabled } = require("./updates/sourceMutationGuard");
const { assertMonitoringSiteWritable } = require("./updates/monitoringSiteWriteGuard");
const {
  verifyMonitoringSource,
  assertSafeToActivateMonitoringSource,
  normalizePurpose,
  purposeLabel
} = require("./updates/monitoringSourceVerify");
const { checkSite } = require("./updates/siteChecker");
const { recordVerification } = require("./updates/verificationHistory.service");
const { assertSafeMonitoringUrl, classifyMonitoringSource } = require("./updates/monitoringUrlSafety");
const recruitmentService = require("./recruitment.service");
const generatorDraftService = require("./generatorDraft.service");
const recruitmentReviewService = require("./recruitmentReview.service");
const { listActivity } = require("./adminActivity.service");
const auditEnterpriseRepository = require("../repositories/enterprise/auditEnterprise.repository");
const automationSettingsRepository = require("../repositories/automationSettings.repository");
const {
  getAutomationFlags,
  FLAG_DEFAULTS,
  canRunAutomationWorkers,
  canRunProductionPipeline,
  canDeliverTelegram,
  canEnqueueLiveCrawlerJobs,
  canStartSchedulerProcess,
  canStartMonitoringScheduler,
  canAutoDraft,
  isAutoPublishBlocked,
  isAutomationDormant,
  isDryRunMode
} = require("../config/automationFlags");
const {
  getControlPlaneSnapshot,
  writeControlPlane,
  engageEmergencyStop,
  clearEmergencyStop,
  setMasterEnabled,
  setDryRunMode,
  AUTOMATION_MODES
} = require("../config/automationControlPlane");
const {
  buildSourcePolicy,
  deriveSourceHealth,
  HEALTH_STATUS
} = require("./updates/sourceGovernancePolicy");
const {
  recordControlAudit,
  SECURITY_EVENT_TYPES
} = require("./updates/monitoringSecurityAudit");
const monitoringDryRun = require("./updates/monitoringDryRun");
const { getPlatformSnapshot } = require("./enterprise/enterprisePersistence.service");
const { evaluateActivationReadiness } = require("../lib/recruitment/productionRuntime/activationReadiness");
const notificationGateway = require("../lib/enterprise/notificationGateway");
const { getTelegramConfigStatus } = require("./updates/telegramNotifier");

const AUTO_PUBLISH_KEYS = new Set([
  "AUTO_PUBLISH_ENABLED",
  "autoPublishEnabled",
  "autoPublish",
  "AUTO_PUBLISH"
]);

const NA = "Not available";

/** Mirrors updateScheduler interval bounds without importing the scheduler module. */
function readConfiguredIntervalMinutes() {
  const min = 5;
  const max = 10;
  const fallback = 10;
  const raw = parseInt(process.env.UPDATE_CHECK_INTERVAL_MINUTES || String(fallback), 10);
  if (!Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, raw));
}

function isTruthyFlag(value) {
  return value === true || value === 1 || value === "1" || String(value).trim().toLowerCase() === "true";
}

function statusLabel(on) {
  return on ? "ON" : "OFF";
}

function latestTimestamp(rows, fields) {
  let latest = null;
  for (const row of rows || []) {
    for (const field of fields) {
      const value = row && row[field];
      if (!value) continue;
      const time = Date.parse(value);
      if (!Number.isFinite(time)) continue;
      if (!latest || time > latest.time) {
        latest = { time, at: value, row };
      }
    }
  }
  return latest;
}

function getPublishingControlState() {
  const flags = getAutomationFlags();
  const controlPlane = getControlPlaneSnapshot();
  const schedulerArmed = flags.SCHEDULER_ACTIVATION_ENABLED === true && canStartSchedulerProcess();
  const schedulerEffective =
    flags.SCHEDULER_ACTIVATION_ENABLED === true && canStartMonitoringScheduler();
  const telegramOn =
    flags.TELEGRAM_DELIVERY_ENABLED === true && canDeliverTelegram();
  const telegramConfigured = getTelegramConfigStatus().valid === true;
  const monitoringOn = flags.PRODUCTION_MONITORING_ENABLED === true;
  const crawlerOn = flags.LIVE_CRAWLER_ENABLED === true;
  const gatewayOn = flags.NOTIFICATION_GATEWAY_ENABLED === true;
  const workerEffective =
    flags.WORKER_ACTIVATION_ENABLED === true && canRunAutomationWorkers();
  const aiDraftEffective =
    flags.AUTO_DRAFT_ENABLED === true && canAutoDraft();
  const recruitmentPipelineEffective =
    flags.RECRUITMENT_PIPELINE_ENABLED === true && canRunProductionPipeline();

  const components = [
    {
      id: "monitoring",
      name: "Monitoring / Bot",
      flag: "PRODUCTION_MONITORING_ENABLED",
      inputKey: "productionMonitoringEnabled",
      enabled: monitoringOn,
      status: !monitoringOn ? "OFF" : controlPlane.executionPermitted ? "ON" : "BLOCKED",
      purpose: "Authorizes production monitoring of approved official sources.",
      dependencies: [],
      unavailableBecause: null,
      enableEffect: "Allows monitoring flags to arm. Does not publish pages.",
      disableEffect: "Disarms production monitoring authorization.",
      locked: false
    },
    {
      id: "crawler",
      name: "Live crawler / source monitoring",
      flag: "LIVE_CRAWLER_ENABLED",
      inputKey: "liveCrawlerEnabled",
      enabled: crawlerOn,
      status: !crawlerOn ? "OFF" : canEnqueueLiveCrawlerJobs() ? "ON" : "BLOCKED",
      purpose: "Allows live crawler jobs against approved official sources.",
      dependencies: ["PRODUCTION_MONITORING_ENABLED"],
      unavailableBecause:
        crawlerOn && !monitoringOn
          ? "Monitoring / Bot is OFF"
          : null,
      enableEffect: "Allows crawler jobs when Monitoring and Scheduler are also armed.",
      disableEffect: "Stops live crawler authorization.",
      locked: false
    },
    {
      id: "scheduler",
      name: "Scheduler",
      flag: "SCHEDULER_ACTIVATION_ENABLED",
      inputKey: "schedulerEnabled",
      enabled: flags.SCHEDULER_ACTIVATION_ENABLED === true,
      status: !flags.SCHEDULER_ACTIVATION_ENABLED
        ? "OFF"
        : schedulerEffective
          ? "ON"
          : schedulerArmed
            ? "DORMANT"
            : "BLOCKED",
      armed: schedulerArmed === true,
      purpose: "Triggers monitoring cycles on an interval. Does not publish content.",
      dependencies: ["PRODUCTION_MONITORING_ENABLED"],
      unavailableBecause: !schedulerArmed
        ? !controlPlane.masterEnabled
          ? "Unavailable because Master execution permission is OFF"
          : !monitoringOn
            ? "Unavailable because Monitoring / Bot is OFF"
            : null
        : null,
      enableEffect: "Arms the recurring scheduler. LIVE checks also require the LIVE Crawler to be ON.",
      disableEffect: "Disarms scheduler activation.",
      locked: false
    },
    {
      id: "aiDraft",
      name: "AI Draft / processing",
      flag: "AUTO_DRAFT_ENABLED",
      inputKey: "autoDraftEnabled",
      enabled: flags.AUTO_DRAFT_ENABLED === true,
      status: !flags.AUTO_DRAFT_ENABLED ? "OFF" : aiDraftEffective ? "ON" : "BLOCKED",
      purpose: "AI may prepare structured drafts for human review.",
      dependencies: [
        "RECRUITMENT_PIPELINE_ENABLED",
        "PRODUCTION_MONITORING_ENABLED",
        "WORKER_ACTIVATION_ENABLED",
        "LIVE_CRAWLER_ENABLED"
      ],
      unavailableBecause:
        flags.AUTO_DRAFT_ENABLED && !aiDraftEffective
          ? "Unavailable until production pipeline prerequisites are ON"
          : null,
      enableEffect: "Allows AI draft preparation when the production pipeline is authorized. Does not publish.",
      disableEffect: "Disables automatic AI draft preparation.",
      locked: false
    },
    {
      id: "recruitmentPipeline",
      name: "Recruitment Pipeline",
      flag: "RECRUITMENT_PIPELINE_ENABLED",
      inputKey: "recruitmentPipelineEnabled",
      enabled: flags.RECRUITMENT_PIPELINE_ENABLED === true,
      status: !flags.RECRUITMENT_PIPELINE_ENABLED
        ? "OFF"
        : recruitmentPipelineEffective
          ? "ON"
          : "BLOCKED",
      purpose: "Matches detected official updates to recruitment records before optional AI drafting.",
      dependencies: [
        "PRODUCTION_MONITORING_ENABLED",
        "LIVE_CRAWLER_ENABLED",
        "WORKER_ACTIVATION_ENABLED"
      ],
      unavailableBecause:
        flags.RECRUITMENT_PIPELINE_ENABLED && !canRunProductionPipeline()
          ? "Unavailable until Monitoring, LIVE Crawler, Worker and Master execution permission are ON"
          : null,
      enableEffect: "Allows the Worker to match detected updates to recruitment records.",
      disableEffect: "Stops automatic recruitment matching; existing records and drafts remain unchanged.",
      locked: false
    },
    {
      id: "notificationGateway",
      name: "Notification Gateway",
      flag: "NOTIFICATION_GATEWAY_ENABLED",
      inputKey: "notificationGatewayEnabled",
      enabled: gatewayOn,
      status: statusLabel(gatewayOn),
      purpose: "Authorizes the notification delivery gateway.",
      dependencies: [],
      unavailableBecause: null,
      enableEffect: "Allows gateway channels (Telegram still needs its own flag).",
      disableEffect: "Blocks all gateway deliveries including Telegram.",
      locked: false
    },
    {
      id: "telegram",
      name: "Telegram Delivery",
      flag: "TELEGRAM_DELIVERY_ENABLED",
      inputKey: "telegramEnabled",
      enabled: flags.TELEGRAM_DELIVERY_ENABLED === true,
      status: !flags.TELEGRAM_DELIVERY_ENABLED
        ? "OFF"
        : telegramOn
          ? "ON"
          : "BLOCKED",
      configured: telegramConfigured === true,
      configurationStatus: telegramConfigured ? "Configured" : "Not configured",
      purpose: "Sends approved/authorized Telegram notifications.",
      dependencies: ["NOTIFICATION_GATEWAY_ENABLED"],
      unavailableBecause:
        flags.TELEGRAM_DELIVERY_ENABLED && !gatewayOn
          ? "Unavailable because Notification Gateway is OFF"
          : null,
      enableEffect: "Arms Telegram delivery. Requires Notification Gateway ON. Does not publish pages.",
      disableEffect: "Stops Telegram delivery authorization.",
      locked: false
    },
    {
      id: "worker",
      name: "Worker",
      flag: "WORKER_ACTIVATION_ENABLED",
      inputKey: "workerEnabled",
      enabled: flags.WORKER_ACTIVATION_ENABLED === true,
      status: !flags.WORKER_ACTIVATION_ENABLED
        ? "OFF"
        : workerEffective
          ? "ON"
          : "BLOCKED",
      purpose: "Authorizes automation workers. Availability alone does not authorize publish.",
      dependencies: ["PRODUCTION_MONITORING_ENABLED", "LIVE_CRAWLER_ENABLED"],
      unavailableBecause:
        flags.WORKER_ACTIVATION_ENABLED && !workerEffective
          ? !monitoringOn
            ? "Unavailable because Monitoring / Bot is OFF"
            : !crawlerOn
              ? "Unavailable because Live crawler is OFF"
              : null
          : null,
      enableEffect: "Arms worker activation when Monitoring + Live crawler are also ON.",
      disableEffect: "Disarms worker activation.",
      locked: false
    },
    {
      id: "autoPublish",
      name: "Auto Publish",
      flag: "AUTO_PUBLISH_ENABLED",
      inputKey: null,
      enabled: false,
      status: "LOCKED OFF",
      purpose: "Automatic publishing of public pages.",
      dependencies: [],
      unavailableBecause: "Human Manual Publish is mandatory.",
      enableEffect: "Not available from this UI.",
      disableEffect: "Always forced OFF.",
      locked: true,
      blocked: true
    }
  ];

  return {
    scheduler: {
      enabled: flags.SCHEDULER_ACTIVATION_ENABLED === true,
      status: schedulerArmed ? "ARMED" : "OFF",
      running: null,
      armed: schedulerArmed === true
    },
    telegram: {
      enabled: telegramOn === true,
      status: statusLabel(telegramOn),
      configured: telegramConfigured === true,
      configurationStatus: telegramConfigured ? "Configured" : "Not configured"
    },
    autoPublish: {
      enabled: false,
      locked: true,
      status: "LOCKED OFF",
      blocked: isAutoPublishBlocked() === true
    },
    publishingMode: "MANUAL REVIEW ONLY",
    dormant: isAutomationDormant() === true,
    dryRun: isDryRunMode() === true,
    controlPlane,
    master: {
      enabled: controlPlane.masterEnabled === true,
      emergencyStop: controlPlane.emergencyStop === true,
      executionPermitted: controlPlane.executionPermitted === true,
      mode: controlPlane.mode,
      note: controlPlane.note
    },
    hardRestrictions: {
      botCan: [
        "Read approved public URLs",
        "Use permitted GET requests",
        "Detect changes",
        "Perform permitted internal processing",
        "Create audit records",
        "Prepare internal results and drafts"
      ],
      botCannot: [
        "POST, PUT, PATCH, DELETE requests to external websites",
        "Login",
        "Bypass CAPTCHA",
        "Bypass authentication",
        "Bypass robots / security",
        "Crawl recursively",
        "Send monitoring requests through HTTP_PROXY, HTTPS_PROXY, or ALL_PROXY",
        "Accept a detected login wall or CAPTCHA challenge as a content update",
        "Visit unapproved hosts",
        "Follow unsafe redirects",
        "Modify external websites",
        "Auto-publish"
      ],
      toggleable: false
    },
    safetyGate: {
      active: true,
      label: "ACTIVE",
      liveActivationAvailable: false,
      liveLockedReason: "LIVE requires separate human approval after pre-LIVE readiness"
    },
    flags,
    components
  };
}

function getHardPolicyRestrictions() {
  return getPublishingControlState().hardRestrictions;
}

function rejectAutoPublishEnable(input = {}) {
  for (const key of Object.keys(input || {})) {
    const looksLikeAutoPublish =
      AUTO_PUBLISH_KEYS.has(key) || String(key).toUpperCase().includes("AUTO_PUBLISH");
    if (looksLikeAutoPublish && isTruthyFlag(input[key])) {
      const err = new Error("AUTO_PUBLISH cannot be enabled");
      err.statusCode = 403;
      throw err;
    }
  }
}

function updatePublishingControls(input = {}) {
  rejectAutoPublishEnable(input);
  process.env.AUTO_PUBLISH_ENABLED = "false";

  const before = getPublishingControlState();
  const flags = getAutomationFlags();
  const plane = getControlPlaneSnapshot();
  const nextFlags = { ...flags };
  const requestedFlagMap = {
    productionMonitoringEnabled: "PRODUCTION_MONITORING_ENABLED",
    liveCrawlerEnabled: "LIVE_CRAWLER_ENABLED",
    schedulerEnabled: "SCHEDULER_ACTIVATION_ENABLED",
    autoDraftEnabled: "AUTO_DRAFT_ENABLED",
    recruitmentPipelineEnabled: "RECRUITMENT_PIPELINE_ENABLED",
    notificationGatewayEnabled: "NOTIFICATION_GATEWAY_ENABLED",
    telegramEnabled: "TELEGRAM_DELIVERY_ENABLED",
    workerEnabled: "WORKER_ACTIVATION_ENABLED"
  };
  const forceDisabledCapabilities = new Set(plane.forceDisabledCapabilities || []);
  for (const [inputKey, flagKey] of Object.entries(requestedFlagMap)) {
    if (input[inputKey] === true || input[inputKey] === false) {
      if (input[inputKey] === true && forceDisabledCapabilities.has(flagKey)) {
        const err = new Error(`${flagKey} is forced OFF by server environment setting AUTOMATION_FORCE_DISABLE_${flagKey}`);
        err.statusCode = 409;
        throw err;
      }
      nextFlags[flagKey] = input[inputKey];
    }
  }
  const nextMasterEnabled =
    input.masterEnabled === undefined ? plane.masterEnabled : input.masterEnabled === true;
  const nextEmergencyStop =
    input.emergencyStop === undefined ? plane.emergencyStop : input.emergencyStop === true;
  if (input.masterEnabled === true && plane.masterForceDisabled === true) {
    const err = new Error("Master execution is forced OFF by AUTOMATION_FORCE_DISABLE_MASTER on the server");
    err.statusCode = 409;
    throw err;
  }
  if (
    input.masterEnabled === true &&
    nextEmergencyStop === true &&
    input.emergencyStop !== false
  ) {
    const err = new Error("Clear the Emergency Stop before enabling Master execution permission");
    err.statusCode = 409;
    throw err;
  }
  const executionPermitted =
    nextMasterEnabled === true &&
    nextEmergencyStop !== true &&
    plane.masterForceDisabled !== true;
  const requireEnabled = (name, prerequisites) => {
    const missing = prerequisites.filter((key) => key.enabled !== true).map((key) => key.label);
    if (!missing.length) return;
    const err = new Error(`${name} cannot be enabled. Turn ON first: ${missing.join(", ")}.`);
    err.statusCode = 409;
    throw err;
  };

  if (input.productionMonitoringEnabled === true && !executionPermitted) {
    requireEnabled("Monitoring Bot", [{ label: "Master execution permission", enabled: false }]);
  }
  if (input.schedulerEnabled === true) {
    requireEnabled("Scheduler", [
      { label: "Master execution permission", enabled: executionPermitted },
      { label: "Monitoring Bot", enabled: nextFlags.PRODUCTION_MONITORING_ENABLED }
    ]);
  }
  if (input.liveCrawlerEnabled === true) {
    requireEnabled("LIVE Crawler", [
      { label: "Master execution permission", enabled: executionPermitted },
      { label: "Monitoring Bot", enabled: nextFlags.PRODUCTION_MONITORING_ENABLED },
      { label: "Scheduler", enabled: nextFlags.SCHEDULER_ACTIVATION_ENABLED }
    ]);
  }
  if (input.workerEnabled === true) {
    requireEnabled("Worker", [
      { label: "Master execution permission", enabled: executionPermitted },
      { label: "Monitoring Bot", enabled: nextFlags.PRODUCTION_MONITORING_ENABLED },
      { label: "LIVE Crawler", enabled: nextFlags.LIVE_CRAWLER_ENABLED }
    ]);
  }
  if (input.recruitmentPipelineEnabled === true) {
    requireEnabled("Recruitment Pipeline", [
      { label: "Master execution permission", enabled: executionPermitted },
      { label: "Monitoring Bot", enabled: nextFlags.PRODUCTION_MONITORING_ENABLED },
      { label: "LIVE Crawler", enabled: nextFlags.LIVE_CRAWLER_ENABLED },
      { label: "Worker", enabled: nextFlags.WORKER_ACTIVATION_ENABLED }
    ]);
  }
  if (input.autoDraftEnabled === true) {
    requireEnabled("AI Draft / Processing", [
      { label: "Master execution permission", enabled: executionPermitted },
      { label: "Monitoring Bot", enabled: nextFlags.PRODUCTION_MONITORING_ENABLED },
      { label: "LIVE Crawler", enabled: nextFlags.LIVE_CRAWLER_ENABLED },
      { label: "Worker", enabled: nextFlags.WORKER_ACTIVATION_ENABLED },
      { label: "Recruitment Pipeline", enabled: nextFlags.RECRUITMENT_PIPELINE_ENABLED }
    ]);
  }

  // LIVE is never an ordinary ACC control flip. Require explicit master + promoteToLive.
  const requestedMode = input.mode !== undefined ? String(input.mode).trim().toUpperCase() : "";
  if (requestedMode === AUTOMATION_MODES.LIVE) {
    const promoteOk =
      input.promoteToLive === true &&
      (input.masterEnabled === true || getControlPlaneSnapshot().masterEnabled === true);
    if (!promoteOk) {
      const err = new Error(
        "LIVE mode requires separate human approval (masterEnabled + promoteToLive). Use DORMANT or DRY_RUN from ACC."
      );
      err.statusCode = 403;
      throw err;
    }
  }

  if (input.telegramEnabled === true) {
    requireEnabled("Telegram Delivery", [
      { label: "Master execution permission", enabled: executionPermitted },
      { label: "Notification Gateway", enabled: nextFlags.NOTIFICATION_GATEWAY_ENABLED },
      { label: "Valid Telegram bot token and destination format", enabled: getTelegramConfigStatus().valid === true }
    ]);
  }

  // Strip LIVE from ordinary durable writes; promote path handled via setMasterEnabled below.
  const planeInput = { ...input, updatedBy: input.updatedBy || "acc_controls" };
  if (requestedMode === AUTOMATION_MODES.LIVE) {
    delete planeInput.mode;
  }

  // Durable shared control plane (file) — readable by web + worker on this host.
  writeControlPlane(planeInput);

  // Master / emergency / dry-run are separate durable controls.
  if (input.emergencyStop === true) {
    engageEmergencyStop({ updatedBy: input.updatedBy || "acc_controls" });
  } else if (input.emergencyStop === false) {
    clearEmergencyStop({ updatedBy: input.updatedBy || "acc_controls" });
  }

  if (input.masterEnabled === true || input.masterEnabled === false) {
    setMasterEnabled(input.masterEnabled === true, {
      updatedBy: input.updatedBy || "acc_controls",
      promoteToLive: input.masterEnabled === true && input.promoteToLive === true
    });
  } else if (requestedMode === AUTOMATION_MODES.LIVE && input.promoteToLive === true) {
    setMasterEnabled(true, {
      updatedBy: input.updatedBy || "acc_controls",
      promoteToLive: true
    });
  }

  if (input.dryRunEnabled === true || input.mode === AUTOMATION_MODES.DRY_RUN) {
    setDryRunMode(true, { updatedBy: input.updatedBy || "acc_controls" });
  } else if (input.dryRunEnabled === false) {
    setDryRunMode(false, { updatedBy: input.updatedBy || "acc_controls" });
  } else if (input.mode === AUTOMATION_MODES.DORMANT) {
    writeControlPlane({ mode: AUTOMATION_MODES.DORMANT, updatedBy: input.updatedBy || "acc_controls" });
  }

  recordControlAudit({
    eventType: SECURITY_EVENT_TYPES.CONFIG_CHANGED,
    action: "ACC_CONTROLS_UPDATE",
    actor: input.updatedBy || "acc_controls",
    detail: { inputKeys: Object.keys(input || {}) }
  }).catch(() => null);

  const after = getPublishingControlState();
  return {
    ...after,
    change: {
      beforeFlags: before.flags,
      afterFlags: after.flags,
      beforeMode: before.controlPlane && before.controlPlane.mode,
      afterMode: after.controlPlane && after.controlPlane.mode,
      input: { ...input }
    }
  };
}

function buildActiveOfficialSources(sourceRows = []) {
  return (sourceRows || [])
    .filter((row) => row && row.enabled === true)
    .map((row) => ({
      id: row.id,
      name: String(row.name || "").trim() || `Source ${row.id}`,
      status: "ACTIVE"
    }));
}

function buildManualWorkflow(updates = [], drafts = [], reviews = [], published = []) {
  const pendingReview = (reviews || []).filter((row) =>
    ["pending", "under_review"].includes(String(row.status || "").toLowerCase())
  );
  const approved = (reviews || []).filter(
    (row) => String(row.status || "").toLowerCase() === "approved"
  );
  return [
    {
      id: "detected",
      label: "Detected Update",
      count: updates.length,
      status: updates.length ? "READY" : "OFF"
    },
    {
      id: "draft",
      label: "Draft",
      count: drafts.length,
      status: drafts.length ? "READY" : "OFF"
    },
    {
      id: "reviewQueue",
      label: "Review Queue",
      count: reviews.length,
      status: reviews.length ? "PENDING" : "OFF"
    },
    {
      id: "manualEdit",
      label: "Manual Edit / Review",
      count: pendingReview.length,
      status: pendingReview.length ? "PENDING" : "OFF"
    },
    {
      id: "manualApproval",
      label: "Manual Approval",
      count: approved.length,
      status: approved.length ? "READY" : "OFF"
    },
    {
      id: "manualPublish",
      label: "Manual Publish",
      count: published.length,
      status: published.length ? "READY" : "OFF"
    }
  ];
}

function displayOrNa(value) {
  if (value === undefined || value === null || value === "") return NA;
  return value;
}

function formatStatusTone(status) {
  const normalized = String(status || "").toUpperCase();
  if (normalized.includes("BLOCK") || normalized.includes("LOCK")) return "blocked";
  if (normalized === "ON" || normalized === "RUNNING" || normalized === "ONLINE" || normalized === "GREEN") {
    return "on";
  }
  if (normalized === "YELLOW" || normalized === "WARNING" || normalized === "PENDING") return "warn";
  if (normalized === "ERROR" || normalized === "FAILED") return "error";
  if (normalized === "DORMANT" || normalized === "SAFE") return "safe";
  return "off";
}

function mapSourceDisplayStatus(row) {
  if (!row) return { status: "OFF", tone: "off" };
  if (row.broken || row.operationalState === "ERROR") return { status: "ERROR", tone: "error" };
  if (row.operationalState === "BLOCKED" || row.qualityGrade === "BLOCKED") {
    return { status: "BLOCKED", tone: "blocked" };
  }
  if (!row.enabled) return { status: "OFF", tone: "off" };
  if (row.qualityGrade === "YELLOW" || row.healthStatus === "warning") {
    return { status: "YELLOW", tone: "warn" };
  }
  if (row.qualityGrade === "GREEN" || row.healthStatus === "healthy") {
    return { status: "GREEN", tone: "on" };
  }
  return { status: "YELLOW", tone: "warn" };
}

function reviewStatusOf(row) {
  return String(row?.status || row?.logical_status || "").toLowerCase();
}

function buildSafetyWhy(flags, publishingControls, readiness) {
  const why = [];
  if (publishingControls?.autoPublish?.blocked !== false || flags.AUTO_PUBLISH_ENABLED !== true) {
    why.push("Auto Publish flag OFF");
  }
  why.push("Human publish gate required");
  if (readiness?.ready !== true) {
    why.push("Automation activation not authorized");
  }
  if (flags.RECRUITMENT_PIPELINE_ENABLED !== true) {
    why.push("Recruitment pipeline disabled");
  }
  if (flags.LIVE_CRAWLER_ENABLED !== true) {
    why.push("Live crawler disabled");
  }
  if (flags.SCHEDULER_ACTIVATION_ENABLED !== true) {
    why.push("Scheduler activation disabled");
  }
  if (flags.WORKER_ACTIVATION_ENABLED !== true) {
    why.push("Worker activation disabled");
  }
  if (flags.TELEGRAM_DELIVERY_ENABLED !== true) {
    why.push("Telegram delivery disabled");
  }
  return why;
}

function buildHumanActions({ updates = [], drafts = [], reviews = [], sources = [] } = {}) {
  const actions = [];
  const pendingReviews = reviews.filter((row) =>
    ["pending", "under_review", "needs_matching"].includes(reviewStatusOf(row))
  );
  const frozen = reviews.filter((row) => reviewStatusOf(row) === "frozen");
  const draftWaiting = drafts.filter((row) => String(row.status || "draft").toLowerCase() === "draft");
  const blockedSources = sources.filter(
    (row) => row.broken || row.operationalState === "BLOCKED" || row.qualityGrade === "BLOCKED"
  );
  const warningSources = sources.filter(
    (row) => row.enabled && (row.qualityGrade === "YELLOW" || row.healthStatus === "warning")
  );

  if (updates.length) {
    actions.push({
      id: "updates-review",
      label: `${updates.length} update${updates.length === 1 ? "" : "s"} waiting for review`,
      count: updates.length,
      href: "/admin/monitoring/updates",
      cta: "Open Monitoring Updates"
    });
  }
  if (pendingReviews.length) {
    actions.push({
      id: "review-queue",
      label: `${pendingReviews.length} item${pendingReviews.length === 1 ? "" : "s"} in review queue`,
      count: pendingReviews.length,
      href: "/admin/recruitment-review-queue",
      cta: "Open Review Queue"
    });
  }
  if (draftWaiting.length) {
    actions.push({
      id: "drafts-edit",
      label: `${draftWaiting.length} draft${draftWaiting.length === 1 ? "" : "s"} need editing`,
      count: draftWaiting.length,
      href: "/generator#drafts",
      cta: "Open Drafts"
    });
  }
  if (frozen.length) {
    actions.push({
      id: "frozen-reviews",
      label: `${frozen.length} frozen review${frozen.length === 1 ? "" : "s"}`,
      count: frozen.length,
      href: "/admin/recruitment-review-queue",
      cta: "Open Review Queue"
    });
  }
  if (blockedSources.length) {
    actions.push({
      id: "blocked-sources",
      label: `${blockedSources.length} source${blockedSources.length === 1 ? "" : "s"} blocked or erroring`,
      count: blockedSources.length,
      href: "/admin/monitoring",
      cta: "Open Source Registry"
    });
  } else if (warningSources.length) {
    actions.push({
      id: "warning-sources",
      label: `${warningSources.length} source${warningSources.length === 1 ? "" : "s"} need verification`,
      count: warningSources.length,
      href: "/admin/monitoring",
      cta: "Open Source Registry"
    });
  }
  return actions;
}

function buildActivityTimeline({ sources = [], updates = [], drafts = [], reviews = [], activity = [] } = {}) {
  const events = [];
  for (const row of sources.slice(0, 20)) {
    if (!row.lastCheckedAt && !row.lastVisit) continue;
    const display = mapSourceDisplayStatus(row);
    events.push({
      at: row.lastCheckedAt || row.lastVisit,
      component: "Monitoring",
      title: "Official source checked",
      detail: row.name || `Source ${row.id}`,
      outcome: row.lastDetectedChange ? "Change detected" : "No change",
      status: display.status,
      href: "/admin/monitoring",
      ids: { sourceId: row.id }
    });
  }
  for (const row of updates.slice(0, 20)) {
    events.push({
      at: row.createdAt || row.updatedAt || null,
      component: "Updates",
      title: "Update created",
      detail: row.title || row.item || `Update ${row.id}`,
      outcome: "Needs Review",
      status: "PENDING",
      href: "/admin/monitoring/updates",
      ids: { updateId: row.id }
    });
  }
  for (const row of drafts.slice(0, 15)) {
    events.push({
      at: row.updated_at || row.created_at || row.updatedAt || row.createdAt || null,
      component: "Drafts",
      title: "Draft updated",
      detail: row.title || `Draft ${row.id}`,
      outcome: String(row.status || "draft"),
      status: String(row.status || "draft").toUpperCase(),
      href: row.id ? `/generator?draftId=${encodeURIComponent(row.id)}` : "/generator#drafts",
      ids: { draftId: row.id, recruitmentId: row.recruitment_id || row.recruitmentId || null }
    });
  }
  for (const row of reviews.slice(0, 15)) {
    events.push({
      at: row.updated_at || row.created_at || row.updatedAt || row.createdAt || null,
      component: "Review",
      title: "Human review pending",
      detail: row.title || `Review ${row.id}`,
      outcome: reviewStatusOf(row) || "pending",
      status: (reviewStatusOf(row) || "pending").toUpperCase(),
      href: "/admin/recruitment-review-queue",
      ids: { reviewId: row.id, recruitmentId: row.recruitment_id || row.recruitmentId || null }
    });
  }
  for (const row of activity.slice(0, 15)) {
    const text = `${row.action || ""} ${row.event || ""} ${row.summary || ""} ${row.target || ""}`;
    const isError = /error|fail|block|warn/i.test(text);
    if (!isError && !/telegram|monitor|scheduler|worker|draft|review|publish/i.test(text)) continue;
    events.push({
      at: row.timestamp || row.time || null,
      component: row.status || "Activity",
      title: row.action || row.event || "Activity",
      detail: row.target || row.summary || "",
      outcome: row.status || "",
      status: isError ? "WARNING" : "INFO",
      href: "/admin/activity",
      ids: {}
    });
  }
  return events
    .filter((event) => event.at)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, 25);
}

function buildErrorsWarnings({ sources = [], activity = [], reviews = [] } = {}) {
  const rows = [];
  for (const source of sources) {
    if (source.broken || source.operationalState === "ERROR") {
      rows.push({
        at: source.lastCheckedAt || source.lastVisit || null,
        component: "Official source",
        message: `${source.name || `Source ${source.id}`} unavailable or erroring`,
        status: "ERROR",
        href: "/admin/monitoring"
      });
    } else if (source.operationalState === "BLOCKED" || source.qualityGrade === "BLOCKED") {
      rows.push({
        at: source.lastCheckedAt || null,
        component: "Official source",
        message: `${source.name || `Source ${source.id}`} blocked`,
        status: "BLOCKED",
        href: "/admin/monitoring"
      });
    } else if (source.selectorStatus === "missing" || source.selectorStatus === "too_broad") {
      rows.push({
        at: source.lastCheckedAt || null,
        component: "Selector",
        message: `${source.name || `Source ${source.id}`} selector needs attention (${source.selectorStatus})`,
        status: "WARNING",
        href: "/admin/monitoring"
      });
    }
  }
  for (const review of reviews) {
    const status = reviewStatusOf(review);
    if (status === "needs_matching") {
      rows.push({
        at: review.updated_at || review.created_at || null,
        component: "Review",
        message: `${review.title || `Review ${review.id}`} needs matching`,
        status: "WARNING",
        href: "/admin/recruitment-review-queue"
      });
    }
    if (status === "frozen") {
      rows.push({
        at: review.updated_at || review.created_at || null,
        component: "Review",
        message: `${review.title || `Review ${review.id}`} is frozen`,
        status: "BLOCKED",
        href: "/admin/recruitment-review-queue"
      });
    }
  }
  for (const row of activity) {
    const text = `${row.action || ""} ${row.summary || ""} ${row.target || ""}`;
    if (!/error|fail|block|warn|unavailable|selector/i.test(text)) continue;
    rows.push({
      at: row.timestamp || row.time || null,
      component: row.status || "System",
      message: row.action || row.summary || "Warning",
      status: /error|fail/i.test(text) ? "ERROR" : /block/i.test(text) ? "BLOCKED" : "WARNING",
      href: "/admin/activity"
    });
  }
  return rows.slice(0, 20);
}

function buildOperatorOverview({
  flags,
  runtime,
  publishingControls,
  readiness,
  notificationGatewayStatus,
  sources = [],
  updates = [],
  drafts = [],
  published = [],
  reviews = [],
  activity = [],
  isDormant
} = {}) {
  const schedulerArmed = runtime?.schedulerArmed === true;
  const monitoringOn = flags.PRODUCTION_MONITORING_ENABLED === true && flags.LIVE_CRAWLER_ENABLED === true;
  const aiDraftArmed = canAutoDraft() === true;
  const telegramOn = runtime?.telegramActive === true;
  const workerOn = runtime?.workerActive === true;
  const gatewayOn = flags.NOTIFICATION_GATEWAY_ENABLED === true;
  const autoPublishBlocked = runtime?.autoPublishBlocked !== false;
  const overallState = isDormant
    ? "DORMANT / SAFE"
    : autoPublishBlocked
      ? "RESTRICTED / SAFE"
      : "LIVE";

  const intervalMinutes = readConfiguredIntervalMinutes();

  const enabledSources = sources.filter((row) => row.enabled === true);
  const healthy = sources.filter((row) => row.healthStatus === "healthy").length;
  const warning = sources.filter((row) => row.healthStatus === "warning" || row.qualityGrade === "YELLOW").length;
  const blocked = sources.filter(
    (row) => row.broken || row.operationalState === "BLOCKED" || row.qualityGrade === "BLOCKED"
  ).length;
  const lastCycle = latestTimestamp(sources, ["lastVisit", "lastCheckedAt", "lastSuccessfulCheck"]);
  const pendingReviews = reviews.filter((row) =>
    ["pending", "under_review", "needs_matching"].includes(reviewStatusOf(row))
  );
  const approvedReviews = reviews.filter((row) => reviewStatusOf(row) === "approved");
  const frozenReviews = reviews.filter((row) => reviewStatusOf(row) === "frozen");
  const rejectedReviews = reviews.filter((row) =>
    ["rejected", "dismissed"].includes(reviewStatusOf(row))
  );
  const draftWaiting = drafts.filter((row) => String(row.status || "draft").toLowerCase() === "draft");
  const telegramChannel = (notificationGatewayStatus || []).find((row) => row.channel === "telegram");
  const recentActivity = buildRecentPipelineActivity({ sources, updates, drafts, reviews, activity });
  const safetyWhy = buildSafetyWhy(flags, publishingControls, readiness);

  let aiState = "OFF";
  if (flags.AUTO_DRAFT_ENABLED === true && aiDraftArmed) aiState = "AVAILABLE";
  else if (flags.AUTO_DRAFT_ENABLED === true) aiState = "BLOCKED";

  let workerState = "OFF";
  if (workerOn) workerState = "ONLINE";
  else if (flags.WORKER_ACTIVATION_ENABLED === true) workerState = "DORMANT";

  let schedulerState = "OFF";
  if (schedulerArmed) schedulerState = "DORMANT";
  else if (flags.SCHEDULER_ACTIVATION_ENABLED === true) schedulerState = "DORMANT";

  const sourcesPreview = sources.slice(0, 25).map((row) => {
    const display = mapSourceDisplayStatus(row);
    return {
      id: row.id,
      name: row.name || `Source ${row.id}`,
      organization: row.officialDomain || NA,
      officialUrl: row.monitoringUrl || NA,
      status: display.status,
      tone: display.tone,
      lastChecked: displayOrNa(row.lastCheckedAt || row.lastVisit),
      lastChange: displayOrNa(row.lastDetectedChange),
      latestUpdate: displayOrNa(row.lastDetectedChange),
      reason:
        row.broken
          ? "Source marked broken"
          : !row.enabled
            ? "Source disabled"
            : row.selectorStatus === "missing"
              ? "Selector missing"
              : row.selectorStatus === "too_broad"
                ? "Selector too broad"
                : row.qualityGrade === "YELLOW"
                  ? "Needs curation"
                  : row.enabled
                    ? "Enabled"
                    : NA,
      href: "/admin/monitoring"
    };
  });

  const advancedRefs = [];
  for (const row of updates.slice(0, 5)) {
    advancedRefs.push({
      title: row.title || row.item || `Update ${row.id}`,
      updateId: row.id,
      recruitmentId: row.recruitmentId || row.recruitment_id || null,
      reviewId: null,
      draftId: null,
      event: row.eventType || row.type || null
    });
  }
  for (const row of reviews.slice(0, 5)) {
    advancedRefs.push({
      title: row.title || `Review ${row.id}`,
      updateId: row.update_id || row.updateId || null,
      recruitmentId: row.recruitment_id || row.recruitmentId || null,
      reviewId: row.id,
      draftId: row.draft_id || row.draftId || null,
      event: row.event_type || row.eventType || null
    });
  }
  for (const row of drafts.slice(0, 5)) {
    advancedRefs.push({
      title: row.title || `Draft ${row.id}`,
      updateId: null,
      recruitmentId: row.recruitment_id || row.recruitmentId || null,
      reviewId: null,
      draftId: row.id,
      event: null
    });
  }

  return {
    overall: {
      state: overallState,
      tone: formatStatusTone(isDormant ? "DORMANT" : "SAFE"),
      explanation: isDormant
        ? "All activation flags are OFF. System is dormant and safe."
        : "Some runtime capability flags differ from full dormant defaults. Auto publish remains blocked.",
      lastUpdated: displayOrNa(lastCycle?.at)
    },
    statusStrip: {
      monitoring: {
        state: monitoringOn ? "ON" : "OFF",
        explanation: monitoringOn
          ? "Production monitoring and live crawler flags are armed."
          : "Monitoring bot is not authorized to run continuous checks.",
        lastUpdated: displayOrNa(lastCycle?.at)
      },
      scheduler: {
        state: schedulerState,
        explanation: schedulerArmed
          ? "Scheduler flags allow start, but continuous operation is not active from this view."
          : "Scheduler is currently OFF. This is intentional, not broken.",
        lastUpdated: NA
      },
      aiDraft: {
        state: aiState,
        explanation:
          "AI converts extracted official-source information into the site's structured publisher format.",
        lastUpdated: displayOrNa(recentActivity?.lastDraft?.at)
      },
      autoPublish: {
        state: autoPublishBlocked ? "BLOCKED" : "ON",
        explanation: "Human publish is required. AI does not publish directly.",
        lastUpdated: NA
      },
      telegram: {
        state: telegramOn ? "ON" : "OFF",
        explanation: telegramOn
          ? "Telegram delivery flags are armed."
          : "Telegram delivery is OFF.",
        lastUpdated: displayOrNa(recentActivity?.lastTelegramDelivery?.at),
        configured: publishingControls?.telegram?.configured === true,
        connection: telegramOn
          ? telegramChannel?.deliveryVerified === true
            ? "Delivery verified"
            : "Delivery unverified"
          : publishingControls?.telegram?.configured
            ? "Not Active"
            : "Not Active"
      },
      worker: {
        state: workerState,
        explanation: "Worker availability does not mean automation is authorized.",
        lastUpdated: NA,
        lastHeartbeat: NA,
        lastJob: NA,
        lastError: NA
      },
      notificationGateway: {
        state: gatewayOn ? "ON" : "OFF",
        explanation: "Notification gateway remains informational until explicitly authorized.",
        lastActivity: displayOrNa(recentActivity?.lastTelegramDelivery?.at),
        pending: NA,
        failures: NA,
        channels: notificationGatewayStatus || []
      }
    },
    safety: {
      autoPublish: autoPublishBlocked ? "BLOCKED" : "ON",
      humanPublishRequired: "YES",
      automationActivation: readiness?.ready === true ? "AUTHORIZED" : "OFF",
      productionMutation: autoPublishBlocked || readiness?.ready !== true ? "BLOCKED" : "ALLOWED",
      publishingMode: publishingControls?.publishingMode || "MANUAL REVIEW ONLY",
      why: safetyWhy,
      activationDecision: readiness?.decision || "NO-GO",
      blockers: Array.isArray(readiness?.blockers) ? readiness.blockers : [],
      mode: (publishingControls && publishingControls.controlPlane && publishingControls.controlPlane.mode) || "DORMANT",
      live: publishingControls?.controlPlane?.live === true,
      masterEnabled: publishingControls?.master?.enabled === true,
      emergencyStop: publishingControls?.master?.emergencyStop === true,
      dryRun: publishingControls?.dryRun === true,
      hardRestrictions: publishingControls?.hardRestrictions || null,
      controlPlaneNote: publishingControls?.master?.note || null,
      safetyGate: publishingControls?.safetyGate || null
    },
    monitoring: {
      status: monitoringOn ? "ON" : "OFF",
      lastCycle: displayOrNa(lastCycle?.at),
      nextScheduledCycle: schedulerArmed && intervalMinutes != null
        ? `About every ${intervalMinutes} minutes when scheduler is running`
        : "Not scheduled",
      sourcesEnabled: enabledSources.length,
      sourcesHealthy: healthy,
      sourcesWarning: warning,
      sourcesBlocked: blocked,
      updatesDetected: updates.length,
      updatesPendingReview: pendingReviews.length,
      sources: sourcesPreview
    },
    scheduler: {
      status: schedulerState,
      intervalMinutes: intervalMinutes != null ? intervalMinutes : null,
      intervalLabel: intervalMinutes != null ? `${intervalMinutes} minutes` : NA,
      lastRun: displayOrNa(lastCycle?.at),
      nextRun: schedulerArmed ? NA : "Not scheduled",
      lastResult: displayOrNa(recentActivity?.lastMonitoring?.summary),
      cyclesCompleted: NA,
      errors: NA,
      explanation:
        "When active, Scheduler triggers monitoring cycles. It does not itself publish content."
    },
    ai: {
      conversion: aiState,
      explanation:
        "AI converts extracted official-source information into the site's structured publisher format.",
      latestExtraction: NA,
      latestConversion: displayOrNa(recentActivity?.lastDraft?.at),
      successful: NA,
      weak: NA,
      blocked: NA,
      needsManualStructure: NA
    },
    draftQueue: {
      waiting: draftWaiting.length,
      needsReview: pendingReviews.length,
      approved: approvedReviews.length,
      frozen: frozenReviews.length,
      rejected: rejectedReviews.length,
      published: Array.isArray(published) ? published.length : 0,
      links: {
        needsReview: "/admin/recruitment-review-queue",
        drafts: "/generator#drafts",
        approved: "/generator#drafts",
        monitoringUpdates: "/admin/monitoring/updates"
      }
    },
    telegram: {
      delivery: telegramOn ? "ON" : "OFF",
      connection: telegramOn
        ? "Connected"
        : publishingControls?.telegram?.configured
          ? "Not Active"
          : "Not Active",
      configured: publishingControls?.telegram?.configured === true,
      lastDelivery: displayOrNa(recentActivity?.lastTelegramDelivery?.at),
      lastError: NA,
      pendingNotifications: NA,
      sent: NA,
      failed: NA,
      explanation:
        "Telegram delivery sends approved/authorized notification content according to the existing delivery workflow.",
      channelImplemented: telegramChannel ? telegramChannel.implemented === true : false
    },
    pipeline: {
      autoPublish: autoPublishBlocked ? "OFF/BLOCKED" : "ON",
      humanPublish: "REQUIRED",
      note: "AI does NOT directly publish. One recruitment = one canonical page."
    },
    whatWouldHappenNext: [
      monitoringOn
        ? "Monitoring would continue checking enabled official sources."
        : "If Monitoring were enabled, the bot would check official sources on a schedule.",
      schedulerArmed
        ? "Scheduler flags are armed; enabling the process would trigger monitoring cycles only — not publish."
        : "If Scheduler were enabled, it would trigger monitoring cycles only — not publish.",
      aiDraftArmed
        ? "AI draft conversion could prepare structured drafts for human review."
        : "If AI Draft were enabled, extraction could convert into structured drafts for review.",
      "Auto Publish remains blocked; human approval and manual publish are required.",
      telegramOn
        ? "Telegram could deliver authorized notifications per existing workflow."
        : "If Telegram were enabled, approved notifications could be delivered — never auto-publish."
    ],
    humanActions: buildHumanActions({ updates, drafts, reviews, sources }),
    activityTimeline: buildActivityTimeline({ sources, updates, drafts, reviews, activity }),
    errorsWarnings: buildErrorsWarnings({ sources, activity, reviews }),
    advanced: {
      flags,
      runtime,
      publishingControls,
      readiness,
      lastCycleId: NA,
      refs: advancedRefs
    }
  };
}

function buildRecentPipelineActivity({ sources = [], updates = [], drafts = [], reviews = [], activity = [] } = {}) {
  const lastMonitoring = latestTimestamp(sources, ["lastVisit", "lastSuccess", "lastCheckedAt"]);
  const lastDetectedUpdate = latestTimestamp(updates, ["createdAt", "updatedAt"]);
  const lastDraft = latestTimestamp(drafts, ["updated_at", "created_at", "updatedAt", "createdAt"]);
  const lastReview = latestTimestamp(reviews, ["updated_at", "created_at", "updatedAt", "createdAt"]);
  const telegramRows = (activity || []).filter((row) =>
    /telegram/i.test(`${row.action || ""} ${row.event || ""} ${row.summary || ""} ${row.target || ""}`)
  );
  const lastTelegramDelivery = latestTimestamp(telegramRows, ["timestamp", "time"]);

  const recent = {};
  if (lastMonitoring) {
    recent.lastMonitoring = {
      at: lastMonitoring.at,
      summary: lastMonitoring.row.name || "Monitoring event"
    };
  }
  if (lastDetectedUpdate) {
    recent.lastDetectedUpdate = {
      at: lastDetectedUpdate.at,
      summary: lastDetectedUpdate.row.title || lastDetectedUpdate.row.item || "Detected update"
    };
  }
  if (lastDraft) {
    recent.lastDraft = {
      at: lastDraft.at,
      summary: lastDraft.row.title || `Draft ${lastDraft.row.id}`
    };
  }
  if (lastReview) {
    recent.lastReview = {
      at: lastReview.at,
      summary: lastReview.row.title || `Review ${lastReview.row.id}`
    };
  }
  if (lastTelegramDelivery) {
    recent.lastTelegramDelivery = {
      at: lastTelegramDelivery.at,
      summary: lastTelegramDelivery.row.action || lastTelegramDelivery.row.event || "Telegram delivery"
    };
  }
  return Object.keys(recent).length ? recent : null;
}

function toPositiveInt(value, fallback, { min = 1, max = 50 } = {}) {
  const parsed = parseInt(String(value || fallback), 10);
  if (!Number.isInteger(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function normalizeString(value, max = 500) {
  return String(value || "").trim().slice(0, max);
}

function paginate(rows, page, limit) {
  const safePage = toPositiveInt(page, 1, { min: 1, max: 100000 });
  const safeLimit = toPositiveInt(limit, 20, { min: 1, max: 100 });
  const start = (safePage - 1) * safeLimit;
  return {
    data: rows.slice(start, start + safeLimit),
    pagination: {
      page: safePage,
      limit: safeLimit,
      total: rows.length
    }
  };
}

function normalizeSourceRow(site) {
  let officialDomain = String(site.officialDomain || "");
  if (!officialDomain) {
    try {
      officialDomain = new URL(String(site.url || "")).hostname;
    } catch {
      officialDomain = "";
    }
  }
  const broken = Number(site.broken) === 1;
  const active = Number(site.active) === 1 || site.enabled === true;
  const selector = String(site.selector || "").trim();
  const monitoringUrl = String(site.url || "");
  const purpose = normalizePurpose(site.purpose);
  const failCount = Number(site.failCount || 0);

  const policy = buildSourcePolicy(site);
  const governanceHealth = deriveSourceHealth(site, { policy });
  const governanceStatus = governanceHealth.healthStatus || HEALTH_STATUS.UNKNOWN;

  // Legacy ACC display strings (preserved) + truthful governance enum.
  let healthStatus = "warning";
  if (governanceStatus === HEALTH_STATUS.HEALTHY) healthStatus = "healthy";
  else if (governanceStatus === HEALTH_STATUS.ERROR || governanceStatus === HEALTH_STATUS.BLOCKED) {
    healthStatus = "offline";
  } else if (broken) healthStatus = "offline";
  else if (active) healthStatus = "healthy";

  let operationalState = "DRAFT";
  if (governanceStatus === HEALTH_STATUS.BLOCKED) {
    operationalState = "BLOCKED";
  } else if (broken || governanceStatus === HEALTH_STATUS.ERROR) {
    operationalState = failCount > 0 ? "ERROR" : "BLOCKED";
  } else if (active) {
    operationalState = "ACTIVE";
  } else if (site.lastCheckedAt || governanceStatus === HEALTH_STATUS.DISABLED) {
    operationalState = "DISABLED";
  }

  // Human-curation quality hint (derived; no schema change).
  // Homepage + bare/generic `a` selectors stay YELLOW even if enabled (not auto-promoted GREEN).
  let qualityGrade = "YELLOW";
  if (broken || governanceStatus === HEALTH_STATUS.BLOCKED) {
    qualityGrade = "BLOCKED";
  } else if (active && selector && !/^body$/i.test(selector)) {
    let pathname;
    try {
      pathname = new URL(monitoringUrl).pathname || "/";
    } catch {
      pathname = "/";
    }
    const isHomepage = pathname === "/" || pathname === "";
    if (isHomepage && /^a(\[|$)/i.test(selector)) qualityGrade = "YELLOW";
    else if (governanceStatus === HEALTH_STATUS.DEGRADED || governanceStatus === HEALTH_STATUS.UNKNOWN) {
      qualityGrade = "YELLOW";
    } else qualityGrade = "GREEN";
  }

  return {
    id: Number(site.id),
    name: String(site.name || ""),
    priority: `P${Math.max(0, Math.min(3, Number(site.priority || 1) - 1))}`,
    officialDomain: policy.officialHost || officialDomain,
    officialHost: policy.officialHost || officialDomain,
    sourceClass: classifyMonitoringSource(monitoringUrl),
    approvedUrl: policy.approvedUrl || monitoringUrl,
    monitoringUrl,
    notificationUrl: monitoringUrl,
    selector,
    purpose,
    purposeLabel: purposeLabel(purpose) || "",
    healthStatus,
    healthStatusSource: "governance",
    governanceHealthStatus: governanceStatus,
    governance: {
      pollIntervalMinutes: policy.pollIntervalMinutes,
      timeoutMs: policy.timeoutMs,
      rateLimitMs: policy.rateLimitMs,
      maxResponseBytes: policy.maxResponseBytes,
      hostApproved: policy.hostApproved,
      selectorPolicy: policy.selectorPolicy,
      robotsPolicy: policy.robotsPolicy,
      redirectPolicy: policy.redirectPolicy
    },
    health: governanceHealth,
    operationalState,
    qualityGrade,
    enabled: active,
    failCount,
    broken,
    lastVisit: site.lastCheckedAt || null,
    lastCheckedAt: site.lastCheckedAt || null,
    lastSuccessfulCheck: broken ? null : site.lastCheckedAt || null,
    lastDetectedChange: site.lastAlertAt || null,
    lastError: governanceHealth.lastError || null,
    nextEligibleCheck: site.nextRetryAt || null,
    pollIntervalMinutes: policy.pollIntervalMinutes,
    selectorStatus:
      governanceHealth.selectorStatus ||
      (!selector ? "missing" : /^body$/i.test(selector) ? "too_broad" : "configured"),
    version: Number(site.version || 1)
  };
}

function enrichSiteRows(rows = []) {
  return rows.map((site) =>
    normalizeSourceRow({
      ...site,
      officialDomain: (() => {
        try {
          return new URL(String(site.url || "")).hostname;
        } catch {
          return "";
        }
      })()
    })
  );
}

async function listSources(query = {}) {
  const all = enrichSiteRows(await fetchSites());
  const search = normalizeString(query.search || query.q || "", 200).toLowerCase();
  const health = normalizeString(query.health, 40).toLowerCase();
  const enabledFilter = query.enabled === undefined || query.enabled === "" ? "" : String(query.enabled).toLowerCase();
  const filtered = all.filter((row) => {
    if (health && row.healthStatus !== health) return false;
    if (enabledFilter) {
      const expected = enabledFilter === "true" || enabledFilter === "1";
      if (row.enabled !== expected) return false;
    }
    if (!search) return true;
    return [
      row.name,
      row.officialDomain,
      row.monitoringUrl || row.notificationUrl,
      row.selector,
      row.purpose,
      row.purposeLabel,
      row.sourceClass && row.sourceClass.label,
      row.healthStatus,
      row.operationalState
    ]
      .join(" ")
      .toLowerCase()
      .includes(search);
  });
  return paginate(filtered, query.page, query.limit);
}

async function getSourceById(id) {
  const site = await getSiteById(parseInt(String(id), 10));
  if (!site) {
    const err = new Error("Source not found");
    err.statusCode = 404;
    throw err;
  }
  return normalizeSourceRow({
    ...site,
    officialDomain: (() => {
      try {
        return new URL(String(site.url || "")).hostname;
      } catch {
        return "";
      }
    })()
  });
}

function normalizeSourceInput(input = {}) {
  const name = normalizeString(input.name, 160);
  const notificationUrl = normalizeString(
    input.monitoringUrl || input.notificationUrl || input.url,
    2000
  );
  const selector = normalizeString(input.selector, 255);
  const purpose = normalizePurpose(input.purpose);
  if (!name) {
    const err = new Error("name is required");
    err.statusCode = 400;
    throw err;
  }
  if (!notificationUrl) {
    const err = new Error("Monitoring URL is required.");
    err.statusCode = 400;
    throw err;
  }
  if (!selector) {
    const err = new Error("CSS selector is required.");
    err.statusCode = 400;
    throw err;
  }
  if (/^body$/i.test(selector) && input.enabled === true) {
    const err = new Error(
      "Selector 'body' is too broad for activation. Choose a stable notice/list selector."
    );
    err.statusCode = 400;
    throw err;
  }
  if (input.purpose != null && String(input.purpose).trim() && !purpose) {
    const err = new Error("Invalid monitoring purpose.");
    err.statusCode = 400;
    throw err;
  }
  return {
    name,
    notificationUrl,
    selector,
    purpose: purpose || null,
    priorityNumber: Math.max(1, Math.min(4, Number(String(input.priority || "P1").replace(/^P/i, "")) + 1 || 2)),
    // Opt-in activation: new sources stay inactive until admin verifies + enables.
    enabled: input.enabled === true
  };
}

async function createSource(input = {}) {
  assertSourceMutationsEnabled("create source");
  const normalized = normalizeSourceInput(input);
  await assertMonitoringSiteWritable({
    url: normalized.notificationUrl,
    requireRobotsAllow: normalized.enabled === true
  });
  if (normalized.enabled) {
    await assertSafeToActivateMonitoringSource({
      url: normalized.notificationUrl,
      selector: normalized.selector,
      checkDuplicates: false
    });
  }
  const id = await createSite({
    name: normalized.name,
    url: normalized.notificationUrl,
    selector: normalized.selector,
    priority: normalized.priorityNumber,
    purpose: normalized.purpose,
    active: normalized.enabled === true
  });
  return getSourceById(id);
}

async function updateSource(id, input = {}) {
  const sourceId = parseInt(String(id), 10);
  if (!Number.isInteger(sourceId) || sourceId <= 0) {
    const err = new Error("Invalid source id");
    err.statusCode = 400;
    throw err;
  }
  const existing = await getSiteById(sourceId);
  if (!existing) {
    const err = new Error("Source not found");
    err.statusCode = 404;
    throw err;
  }
  const merged = normalizeSourceInput({
    name: input.name !== undefined ? input.name : existing.name,
    notificationUrl:
      input.monitoringUrl !== undefined
        ? input.monitoringUrl
        : input.notificationUrl !== undefined
          ? input.notificationUrl
          : input.url !== undefined
            ? input.url
            : existing.url,
    selector: input.selector !== undefined ? input.selector : existing.selector,
    purpose: input.purpose !== undefined ? input.purpose : existing.purpose,
    priority: input.priority !== undefined ? input.priority : `P${Math.max(0, Number(existing.priority || 1) - 1)}`,
    enabled: input.enabled !== undefined ? input.enabled === true : Number(existing.active) === 1
  });
  const wasActive = Number(existing.active) === 1;
  const willEnable = merged.enabled === true;
  const urlChanged = String(merged.notificationUrl) !== String(existing.url || "");
  const selectorChanged = String(merged.selector) !== String(existing.selector || "");
  const fieldsChanged =
    urlChanged ||
    selectorChanged ||
    String(merged.name) !== String(existing.name || "") ||
    Number(merged.priorityNumber) !== Number(existing.priority) ||
    String(merged.purpose || "") !== String(existing.purpose || "");
  if (!willEnable && wasActive && !fieldsChanged) {
    await disableSite(sourceId);
    return getSourceById(sourceId);
  }
  assertSourceMutationsEnabled(willEnable && !wasActive ? "enable source" : "edit source");
  await assertMonitoringSiteWritable({
    url: merged.notificationUrl,
    excludeId: sourceId,
    // Fail-closed robots when enabling or changing URL while active
    requireRobotsAllow: willEnable
  });
  if (willEnable && (!wasActive || urlChanged || selectorChanged)) {
    await assertSafeToActivateMonitoringSource({
      url: merged.notificationUrl,
      selector: merged.selector,
      excludeId: sourceId,
      checkDuplicates: false
    });
  }
  await updateSite(sourceId, {
    name: merged.name,
    url: merged.notificationUrl,
    selector: merged.selector,
    priority: merged.priorityNumber,
    purpose: merged.purpose
  });
  if (willEnable && !wasActive) {
    await restoreSite(sourceId);
  } else if (!willEnable && wasActive) {
    await disableSite(sourceId);
  }
  return getSourceById(sourceId);
}

function rememberVerification(siteId, report) {
  if (!siteId || !report) return report;
  try {
    recordVerification(siteId, report);
  } catch {
    /* history is display-only; a failed write must not hide the verification result */
  }
  return report;
}

async function verifySourceInput(input = {}) {
  const report = await verifyMonitoringSource({
    url: input.monitoringUrl || input.notificationUrl || input.url,
    selector: input.selector,
    excludeId: input.excludeId != null ? Number(input.excludeId) : null,
    checkDuplicates: input.checkDuplicates !== false
  });
  return rememberVerification(input.excludeId, report);
}

async function verifySourceById(id) {
  const source = await getSourceById(id);
  const report = await verifyMonitoringSource({
    url: source.monitoringUrl,
    selector: source.selector,
    excludeId: source.id,
    checkDuplicates: true
  });
  return rememberVerification(source.id, report);
}

async function setSourceEnabled(id, enabled) {
  return updateSource(id, { enabled: enabled === true });
}

/**
 * Manual single-source check: GET exact configured URL only.
 * Does not crawl, discover, or activate continuous monitoring flags.
 */
async function runSourceCheck(id) {
  const sourceId = parseInt(String(id), 10);
  if (!Number.isInteger(sourceId) || sourceId <= 0) {
    const err = new Error("Invalid source id");
    err.statusCode = 400;
    throw err;
  }
  const row = await getSiteById(sourceId);
  if (!row) {
    const err = new Error("Source not found");
    err.statusCode = 404;
    throw err;
  }
  if (Number(row.active) !== 1) {
    const err = new Error("Disabled source is not eligible for monitoring.");
    err.statusCode = 400;
    err.code = "MONITORING_SOURCE_DISABLED";
    throw err;
  }
  assertSafeMonitoringUrl(row.url);

  const site = {
    id: row.id,
    name: row.name,
    url: row.url,
    selector: row.selector,
    lastContent: row.lastContent,
    lastAlertAt: row.lastAlertAt,
    failCount: row.failCount,
    broken: row.broken,
    priority: row.priority,
    active: row.active
  };

  const result = await checkSite(site, { allowWhenAutomationDormant: true });
  if (result && result.establishBaseline) {
    await saveSiteBaseline(sourceId, result.baselineFingerprint || "");
  } else {
    await markSiteChecked(sourceId);
  }

  return {
    sourceId,
    monitoringUrl: row.url,
    exactUrlUsed: row.url,
    result: {
      changed: Boolean(result && result.changed),
      invalid: Boolean(result && result.invalid),
      reason: (result && result.reason) || null,
      policySkip: Boolean(result && result.policySkip),
      httpStatus: (result && result.httpStatus) || null,
      establishBaseline: Boolean(result && result.establishBaseline),
      shouldNotify: Boolean(result && result.shouldNotify)
    }
  };
}

/** Permanent delete only for a source without monitoring history; see sourceDeletion.service. */
async function deleteSourceById(id, { actor = null, confirm, confirmSourceId, reason = null } = {}) {
  const source = await getSourceById(id);
  const result = await require("./updates/sourceDeletion.service").deleteSourcePermanently(id, {
    actor,
    confirm,
    confirmSourceId,
    reason,
    via: "automation_control_center"
  });
  return { deleted: result.deleted === true, source };
}

function normalizeSettingsPayload(input = {}) {
  const runtimeFlags = getAutomationFlags();
  return {
    thresholds: {
      confidenceThreshold: Math.max(0, Math.min(100, Number(input.confidenceThreshold || input.thresholds?.confidenceThreshold || 82) || 82)),
      riskThreshold: Math.max(0, Math.min(100, Number(input.riskThreshold || input.thresholds?.riskThreshold || 58) || 58))
    },
    rules: {
      reviewRules: normalizeString(input.reviewRules || input.rules?.reviewRules, 5000),
      draftRules: normalizeString(input.draftRules || input.rules?.draftRules, 5000),
      recoveryRules: normalizeString(input.recoveryRules || input.rules?.recoveryRules, 5000),
      departmentRules: normalizeString(input.departmentRules || input.rules?.departmentRules, 5000)
    },
    featureFlags: Object.keys(FLAG_DEFAULTS).map((key) => ({ key, state: runtimeFlags[key] === true }))
  };
}

function getSettings() {
  const stored = automationSettingsRepository.readSettings();
  return {
    ...stored,
    runtimeFlags: getAutomationFlags()
  };
}

function saveSettings(input = {}) {
  const normalized = normalizeSettingsPayload(input);
  const saved = automationSettingsRepository.writeSettings(normalized);
  return {
    ...saved,
    runtimeFlags: getAutomationFlags()
  };
}

async function getDashboardSummary() {
  const [sources, recruitments, drafts, reviewItems, recentActivity, enterpriseSnapshot, readiness, updates] =
    await Promise.all([
    fetchSites().catch(() => []),
    recruitmentService.listRecruitments({ page: 1, limit: 100 }).catch(() => ({ data: [] })),
    generatorDraftService.listDrafts({ limit: 100 }).catch(() => ({ drafts: [], published: [] })),
    recruitmentReviewService.listReviewItems({ page: 1, limit: 100 }).catch(() => ({ data: [] })),
    listActivity({ page: 1, limit: 25 }).catch(() => ({ data: [] })),
    getPlatformSnapshot().catch(() => null),
    evaluateActivationReadiness().catch(() => ({ ready: false, decision: "NO-GO", blockers: [] })),
    fetchRecentUpdates(50).catch(() => [])
  ]);

  const flags = getAutomationFlags();
  const sourceRows = enrichSiteRows(sources);
  const recruitmentRows = Array.isArray(recruitments.data) ? recruitments.data : [];
  const draftRows = Array.isArray(drafts.drafts) ? drafts.drafts : [];
  const publishedRows = Array.isArray(drafts.published) ? drafts.published : [];
  const reviewRows = Array.isArray(reviewItems.data) ? reviewItems.data : [];
  const activityRows = Array.isArray(recentActivity.data) ? recentActivity.data : [];
  const updateRows = Array.isArray(updates) ? updates : [];
  const activeOfficialSources = buildActiveOfficialSources(sourceRows);
  const isDormant = isAutomationDormant();
  const runtime = {
    workerActive: canRunAutomationWorkers(),
    pipelineActive: canRunProductionPipeline(),
    telegramActive: canDeliverTelegram(),
    schedulerArmed: canStartMonitoringScheduler(),
    autoPublishBlocked: isAutoPublishBlocked(),
    activationDecision: readiness.decision,
    activationReady: readiness.ready === true
  };
  const publishingControls = getPublishingControlState();
  const notificationGatewayStatus = notificationGateway.getChannelStatus();
  const [securityBlocks, lastDryRun] = await Promise.all([
    getSecurityBlockSummary().catch(() => ({ counts: {}, total: 0, recent: [] })),
    getLastDryRunSummary().catch(() => ({ available: false, ranAt: null, count: 0, results: [] }))
  ]);
  const liveReadiness = await buildLiveReadinessChecklist({
    publishingControls,
    sources: sourceRows,
    flags,
    runtime,
    lastDryRun
  }).catch(() => ({
    checks: [],
    readyForHumanApproval: false,
    verdict: "NOT READY",
    liveArmed: false,
    note: "Readiness unavailable"
  }));
  const operatorOverview = buildOperatorOverview({
    flags,
    runtime,
    publishingControls,
    readiness,
    notificationGatewayStatus,
    sources: sourceRows,
    updates: updateRows,
    drafts: draftRows,
    published: publishedRows,
    reviews: reviewRows,
    activity: activityRows,
    isDormant
  });

  return {
    flags,
    isDormant,
    runtime,
    publishingControls,
    activeOfficialSources,
    activeOfficialSourceCount: activeOfficialSources.length,
    manualWorkflow: buildManualWorkflow(updateRows, draftRows, reviewRows, publishedRows),
    recentPipelineActivity: buildRecentPipelineActivity({
      sources: sourceRows,
      updates: updateRows,
      drafts: draftRows,
      reviews: reviewRows,
      activity: activityRows
    }),
    operatorOverview,
    enterprise: enterpriseSnapshot,
    readiness,
    liveReadiness,
    securityBlocks,
    lastDryRun,
    notificationGateway: notificationGatewayStatus,
    totals: {
      sources: sourceRows.length,
      sourcesOnline: sourceRows.filter((row) => row.healthStatus === "healthy").length,
      sourcesOffline: sourceRows.filter((row) => row.healthStatus === "offline").length,
      recruitments: recruitmentRows.length,
      drafts: draftRows.length,
      reviewQueue: reviewRows.length
    },
    recentActivity: activityRows
  };
}

async function listWorkflowItems(query = {}) {
  const [reviewItems, updates] = await Promise.all([
    recruitmentReviewService.listReviewItems({
      page: 1,
      limit: 200,
      status: query.status || undefined,
      search: query.search || undefined
    }).catch(() => ({ data: [] })),
    fetchRecentUpdates(100).catch(() => [])
  ]);
  const combined = [];
  for (const item of reviewItems.data || []) {
    combined.push({
      id: `review-${item.id}`,
      item: item.title || `Review ${item.id}`,
      status: item.status || "pending",
      priority: item.confidence === "high" ? "P0" : item.confidence === "medium" ? "P1" : "P2",
      department: item.event_type || "review",
      source: item.source_url || "review_queue",
      updatedAt: item.updated_at || item.created_at || null,
      retry: "No"
    });
  }
  for (const item of updates || []) {
    combined.push({
      id: `update-${item.id}`,
      item: item.title || `Update ${item.id}`,
      status: "detected",
      priority: "P1",
      department: item.siteName || "monitoring",
      source: item.link || "updates",
      updatedAt: item.createdAt || null,
      retry: "No"
    });
  }
  return paginate(combined, query.page, query.limit);
}

const SECURITY_BLOCK_TYPES = Object.freeze([
  SECURITY_EVENT_TYPES.BLOCKED_HTTP_METHOD,
  SECURITY_EVENT_TYPES.UNSAFE_REDIRECT,
  SECURITY_EVENT_TYPES.UNAPPROVED_HOST,
  SECURITY_EVENT_TYPES.RESPONSE_TOO_LARGE,
  SECURITY_EVENT_TYPES.POLICY_REJECTION,
  SECURITY_EVENT_TYPES.UNSUPPORTED_PROTOCOL,
  SECURITY_EVENT_TYPES.INVALID_URL,
  SECURITY_EVENT_TYPES.AUTOMATION_KILL_SWITCH
]);

function classifyAuditFilterBucket(row) {
  const eventType = String(row.eventType || row.event_type || "").toUpperCase();
  const status = String(row.status || "").toLowerCase();
  const category = String(row.category || "").toLowerCase();
  if (
    SECURITY_BLOCK_TYPES.includes(eventType) ||
    eventType.includes("UNSAFE") ||
    eventType.includes("UNAPPROVED") ||
    eventType.includes("KILL_SWITCH")
  ) {
    return "SECURITY";
  }
  if (status === "blocked" || eventType.startsWith("BLOCKED_") || eventType.includes("POLICY_REJECTION")) {
    return "BLOCKED";
  }
  if (
    category === "controls" ||
    eventType === SECURITY_EVENT_TYPES.CONFIG_CHANGED ||
    eventType === SECURITY_EVENT_TYPES.SOURCE_ENABLED ||
    eventType === SECURITY_EVENT_TYPES.SOURCE_DISABLED
  ) {
    return "CONTROL";
  }
  if (
    status === "error" ||
    eventType.includes("FAILURE") ||
    eventType.includes("ERROR") ||
    eventType === SECURITY_EVENT_TYPES.SELECTOR_MISS
  ) {
    return "ERROR";
  }
  if (
    eventType === SECURITY_EVENT_TYPES.DRY_RUN_EXECUTION ||
    eventType === SECURITY_EVENT_TYPES.MONITORING_EXECUTION ||
    category === "dry_run" ||
    category === "monitoring"
  ) {
    return "EXECUTION";
  }
  return "OTHER";
}

function mapEnterpriseAuditRow(row) {
  const detail =
    row.detail_json && typeof row.detail_json === "object"
      ? row.detail_json
      : row.detail && typeof row.detail === "object"
        ? row.detail
        : {};
  const eventType = String(row.event_type || row.eventType || row.action || "event");
  const filterBucket = classifyAuditFilterBucket({
    eventType,
    status: row.status,
    category: row.category
  });
  return {
    id: row.id != null ? row.id : null,
    time: row.created_at || row.time || null,
    category: filterBucket === "OTHER" || filterBucket === "ALL" ? String(row.category || "system").toUpperCase() : filterBucket,
    filterBucket,
    event: eventType,
    entity:
      row.entity_id != null
        ? `${row.entity_type || "entity"}:${row.entity_id}`
        : row.entity_type || row.actor || "-",
    source: detail.sourceName || detail.siteId || row.entity_id || null,
    method: detail.requestedMethod || null,
    result: detail.result || row.status || null,
    reason: detail.reason || null,
    durationMs: detail.durationMs != null ? Number(detail.durationMs) : null,
    mode: detail.dryRun === true ? "DRY_RUN" : detail.mode || null,
    websiteContacted: detail.websiteContacted,
    processContext: detail.process || null,
    summary: [
      eventType,
      detail.reason ? `reason=${detail.reason}` : null,
      detail.result ? `result=${detail.result}` : null,
      row.actor ? `by ${row.actor}` : null
    ]
      .filter(Boolean)
      .join(" · ")
  };
}

async function listSecurityAuditEvents(limit = 200) {
  try {
    const result = await auditEnterpriseRepository.listEvents({ page: 1, limit });
    return Array.isArray(result.data) ? result.data : [];
  } catch {
    return [];
  }
}

async function getSecurityBlockSummary() {
  const rows = await listSecurityAuditEvents(500);
  const counts = {};
  for (const type of SECURITY_BLOCK_TYPES) counts[type] = 0;
  const recent = [];
  for (const row of rows) {
    const eventType = String(row.event_type || "");
    if (SECURITY_BLOCK_TYPES.includes(eventType)) {
      counts[eventType] = (counts[eventType] || 0) + 1;
      if (recent.length < 25) recent.push(mapEnterpriseAuditRow(row));
    }
  }
  return {
    counts,
    total: Object.values(counts).reduce((sum, n) => sum + n, 0),
    recent
  };
}

async function getLastDryRunSummary() {
  const rows = await listSecurityAuditEvents(200);
  const dryRuns = rows.filter(
    (row) => String(row.event_type || "") === SECURITY_EVENT_TYPES.DRY_RUN_EXECUTION
  );
  if (!dryRuns.length) {
    return {
      available: false,
      ranAt: null,
      count: 0,
      results: [],
      note: "No dry-run execution audit recorded yet. Dry-run is not LIVE."
    };
  }
  const results = dryRuns.slice(0, 10).map((row) => {
    const mapped = mapEnterpriseAuditRow(row);
    const detail = row.detail_json || {};
    return {
      source: mapped.source || detail.sourceName || mapped.entity,
      mode: "DRY_RUN",
      requestMethod: mapped.method || "GET",
      websiteContacted: detail.websiteContacted !== false,
      result: mapped.result || "OK",
      selector: detail.selectorStatus || null,
      health: detail.healthStatus || null,
      published: false,
      draft: false,
      telegram: false,
      auditEvent: mapped.event,
      reason: mapped.reason,
      durationMs: mapped.durationMs,
      time: mapped.time
    };
  });
  return {
    available: true,
    ranAt: results[0]?.time || null,
    count: results.length,
    results,
    note: "DRY-RUN is NOT LIVE. Nothing was published or delivered."
  };
}

/**
 * Read-only LIVE readiness checklist. Does NOT arm LIVE.
 * Verdict is for human approval visibility only.
 */
async function buildLiveReadinessChecklist({
  publishingControls,
  sources = [],
  flags,
  runtime,
  lastDryRun
} = {}) {
  const plane = publishingControls?.controlPlane || getControlPlaneSnapshot();
  const master = publishingControls?.master || {};
  const safetyGate = publishingControls?.safetyGate || {};
  const greenSources = sources.filter((row) => row.qualityGrade === "GREEN" && row.enabled === true);
  const enabledSources = sources.filter((row) => row.enabled === true);
  const governanceOk =
    enabledSources.length === 0 ||
    enabledSources.every((row) => {
      const host = row.officialHost || row.officialDomain || row.governance?.hostApproved;
      const url = row.approvedUrl || row.monitoringUrl;
      return Boolean(host && url);
    });

  let auditPass;
  try {
    auditPass = (await auditEnterpriseRepository.isReady()) === true;
    if (!auditPass) {
      // File-store fallback still records events.
      await auditEnterpriseRepository.listEvents({ page: 1, limit: 1 });
      auditPass = true;
    }
  } catch {
    auditPass = false;
  }

  const dryRunPass = lastDryRun?.available === true && Number(lastDryRun.count || 0) > 0;
  const telegramOff = flags?.TELEGRAM_DELIVERY_ENABLED !== true && runtime?.telegramActive !== true;
  const autoPublishLocked = isAutoPublishBlocked() === true;
  const schedulerSafe =
    flags?.SCHEDULER_ACTIVATION_ENABLED !== true || plane.mode !== AUTOMATION_MODES.LIVE;
  const workerSafe =
    flags?.WORKER_ACTIVATION_ENABLED !== true || plane.mode !== AUTOMATION_MODES.LIVE;
  const killSwitchPass = master.emergencyStop === true || master.emergencyStop === false;
  const controlPlanePass = Boolean(plane && plane.mode);
  const safetyFirewallPass = safetyGate.active === true || publishingControls?.hardRestrictions != null;

  const checks = [
    {
      id: "safety_firewall",
      label: "Safety Firewall",
      status: safetyFirewallPass ? "PASS" : "FAIL",
      detail: safetyFirewallPass ? "Hard policy + safety gate present" : "Safety gate unavailable"
    },
    {
      id: "exact_url_governance",
      label: "Exact URL Governance",
      status: governanceOk ? "PASS" : "FAIL",
      detail: governanceOk
        ? enabledSources.length
          ? `${enabledSources.length} enabled source(s) have approved URL/host binding`
          : "No enabled sources yet"
        : "One or more enabled sources lack approved URL/host binding"
    },
    {
      id: "kill_switch",
      label: "Kill Switch",
      status: killSwitchPass ? "PASS" : "FAIL",
      detail: master.emergencyStop
        ? "Emergency stop ACTIVE (blocks execution)"
        : "Emergency stop READY"
    },
    {
      id: "audit",
      label: "Audit",
      status: auditPass ? "PASS" : "FAIL",
      detail: auditPass ? "Audit recording available" : "Audit store unavailable"
    },
    {
      id: "green_sources",
      label: "GREEN Sources",
      status: greenSources.length > 0 ? "PASS" : "FAIL",
      detail: `${greenSources.length}`,
      count: greenSources.length
    },
    {
      id: "real_dry_run",
      label: "Real Dry-Run",
      status: dryRunPass ? "PASS" : "FAIL",
      detail: dryRunPass
        ? `Last dry-run audit at ${lastDryRun.ranAt || "recorded"}`
        : "No real dry-run execution recorded yet"
    },
    {
      id: "scheduler_safety",
      label: "Scheduler Safety",
      status: schedulerSafe ? "PASS" : "FAIL",
      detail: schedulerSafe
        ? "Scheduler is not in LIVE continuous mode"
        : "Scheduler safety gate failed"
    },
    {
      id: "worker_safety",
      label: "Worker Safety",
      status: workerSafe ? "PASS" : "FAIL",
      detail: workerSafe ? "Worker is not LIVE-armed" : "Worker safety gate failed"
    },
    {
      id: "telegram_gate",
      label: "Telegram Gate",
      status: telegramOff ? "PASS" : "FAIL",
      detail: telegramOff ? "Telegram delivery OFF" : "Telegram delivery is armed"
    },
    {
      id: "auto_publish_lock",
      label: "Auto-Publish Lock",
      status: autoPublishLocked ? "PASS" : "FAIL",
      detail: autoPublishLocked ? "LOCKED" : "Auto-publish is not locked"
    },
    {
      id: "acc_control_plane",
      label: "ACC Control Plane",
      status: controlPlanePass ? "PASS" : "FAIL",
      detail: controlPlanePass ? `Mode ${plane.mode}` : "Control plane unavailable"
    }
  ];

  const allPass = checks.every((row) => row.status === "PASS");
  return {
    checks,
    readyForHumanApproval: allPass,
    verdict: allPass ? "READY FOR HUMAN APPROVAL" : "NOT READY",
    liveArmed: false,
    note: "Readiness indicator only. Does not activate LIVE. Ready ≠ Live."
  };
}

async function listAuditEntries(query = {}) {
  const filter = String(query.filter || query.category || "").trim().toUpperCase();
  const search = String(query.search || "").trim().toLowerCase();
  const enterpriseRows = await listSecurityAuditEvents(Number(query.limit) || 100);
  let data = enterpriseRows.map(mapEnterpriseAuditRow);

  if (!data.length) {
    const activity = await listActivity({
      page: query.page || 1,
      limit: query.limit || 50,
      action: query.search || ""
    }).catch(() => ({ data: [], pagination: { page: 1, limit: 50, total: 0 } }));
    data = (activity.data || []).map((row) => ({
      time: row.timestamp,
      category: String(row.status || "system").toUpperCase(),
      filterBucket: "OTHER",
      event: row.action,
      entity: row.target || row.admin,
      summary: `${row.action} by ${row.admin}`,
      method: null,
      result: row.status || null,
      reason: null,
      durationMs: null,
      mode: null,
      source: null,
      processContext: null
    }));
  }

  if (filter && filter !== "ALL") {
    data = data.filter((row) => String(row.filterBucket || row.category || "").toUpperCase() === filter);
  }
  if (search) {
    data = data.filter((row) =>
      `${row.event || ""} ${row.entity || ""} ${row.summary || ""} ${row.source || ""} ${row.reason || ""}`
        .toLowerCase()
        .includes(search)
    );
  }

  return {
    data,
    pagination: {
      page: Number(query.page) || 1,
      limit: Number(query.limit) || data.length,
      total: data.length
    }
  };
}

async function getAccSnapshot() {
  const [dashboard, sources, settings, workflow, audit, drafts, reviews, recruitments] = await Promise.all([
    getDashboardSummary(),
    listSources({ page: 1, limit: 200 }),
    Promise.resolve(getSettings()),
    listWorkflowItems({ page: 1, limit: 200 }),
    listAuditEntries({ page: 1, limit: 100 }),
    generatorDraftService.listDrafts({ limit: 50 }).catch(() => ({ drafts: [], published: [] })),
    recruitmentReviewService.listReviewItems({ page: 1, limit: 50 }).catch(() => ({ data: [] })),
    recruitmentService.listRecruitments({ page: 1, limit: 100 }).catch(() => ({ data: [] }))
  ]);
  return {
    dashboard,
    sources: sources.data,
    settings,
    workflow: workflow.data,
    audit: audit.data,
    recruitments: recruitments.data || [],
    drafts: drafts.drafts || [],
    reviews: reviews.data || [],
    controls: getPublishingControlState(),
    controlPlane: getControlPlaneSnapshot()
  };
}

module.exports = {
  listSources,
  getSourceById,
  createSource,
  updateSource,
  deleteSourceById,
  verifySourceInput,
  verifySourceById,
  setSourceEnabled,
  runSourceCheck,
  getSettings,
  saveSettings,
  getDashboardSummary,
  listWorkflowItems,
  listAuditEntries,
  getAccSnapshot,
  getPublishingControlState,
  updatePublishingControls,
  getHardPolicyRestrictions,
  engageEmergencyStop: (input) => engageEmergencyStop(input),
  clearEmergencyStop: (input) => clearEmergencyStop(input),
  setMasterEnabled: (enabled, input) => setMasterEnabled(enabled, input),
  setDryRunMode: (enabled, input) => setDryRunMode(enabled, input),
  getControlPlaneSnapshot: () => getControlPlaneSnapshot(),
  runDryRunBatch: (options) => monitoringDryRun.runDryRunBatch(options),
  runSourceDryRun: (siteOrId, options) => monitoringDryRun.runSourceDryRun(siteOrId, options),
  getDryRunStatus: () => monitoringDryRun.getDryRunStatus(),
  getSecurityBlockSummary,
  getLastDryRunSummary,
  readConfiguredIntervalMinutes,
  buildLiveReadinessChecklist,
  buildActiveOfficialSources,
  buildManualWorkflow,
  buildRecentPipelineActivity,
  buildOperatorOverview
};
