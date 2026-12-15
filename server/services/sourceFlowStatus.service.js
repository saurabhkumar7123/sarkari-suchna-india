"use strict";

/**
 * Read-only source-wise flow status for Automation Control Center.
 *
 * Reports where each monitored source stands across the live path:
 * registry → eligibility → scheduler → LIVE crawler → worker →
 * recruitment pipeline → admin review / draft.
 *
 * Uses the same gates the scheduler and worker already use. Does not
 * enqueue jobs, write rows, flip flags, or contact source websites.
 */

const {
  getAutomationFlags,
  canEnqueueLiveCrawlerJobs,
  canRunAutomationWorkers,
  isDryRunMode,
  isAutomationExecutionPermitted
} = require("../config/automationFlags");
const { getMasterControlState } = require("../config/automationKillSwitch");
const { isRecruitmentPipelineEnabled } = require("../config/recruitmentPipeline");
const {
  readLiveAllowlist,
  evaluateLiveEligibility,
  buildSourcePolicy,
  assertExactUrlBinding
} = require("./updates/sourceGovernancePolicy");
const { assertSafeMonitoringUrl, classifyMonitoringSource } = require("./updates/monitoringUrlSafety");
const { describeSourcePermission, readDocument, classifyAllowlist } = require("./updates/monitoringPermission.service");
const { describeJobOutcome } = require("./automationControlsDetail.service");
const { listHistory } = require("./updates/sourceCheckHistory");
const { classifyDraftOrigin } = require("../lib/recruitment/contentOrigin");
const { getLatest } = require("./updates/verificationHistory.service");
const { SCHEDULER_LOCK_KEY } = require("./updates/schedulerLeadership");

const STAGE_ORDER = Object.freeze([
  ["registry", "Source Registry"],
  ["eligibility", "Monitoring Eligibility"],
  ["scheduler", "Scheduler"],
  ["crawler", "LIVE Crawler"],
  ["worker", "Worker"],
  ["pipeline", "Recruitment Pipeline"],
  ["review", "Admin Review / Draft Status"]
]);

const OPEN_REVIEW_STATUSES = new Set(["pending", "under_review", "needs_matching", "frozen", "new_recruitment_required"]);
const DONE_REVIEW_STATUSES = new Set(["approved", "published", "resolved", "duplicate"]);
const STOPPED_REVIEW_STATUSES = new Set(["rejected", "dismissed"]);
const HIGH_PRIORITY_VALUE = parseInt(process.env.UPDATE_HIGH_PRIORITY_VALUE || "2", 10);
const JOB_WINDOW = 100;
const IO_TIMEOUT_MS = 4000;

function toIso(value) {
  if (value === undefined || value === null || value === "") return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? new Date(value).toISOString() : null;
  const numeric = /^\d{10,}$/.test(String(value)) ? Number(value) : NaN;
  if (Number.isFinite(numeric)) return new Date(numeric).toISOString();
  const parsed = Date.parse(String(value).replace(" ", "T"));
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function clip(value, max = 300) {
  if (value == null) return null;
  const text = String(value).replace(/\s+/g, " ").trim();
  if (!text) return null;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function parseJson(value) {
  if (!value) return null;
  if (typeof value === "object") return value;
  try {
    return JSON.parse(String(value));
  } catch {
    return null;
  }
}

function stage(id, label, status, reason, extra = {}) {
  return {
    id,
    label,
    status,
    reason: clip(reason, 500),
    checkedAt: extra.checkedAt || null,
    nextCheckAt: extra.nextCheckAt || null
  };
}

function withTimeout(promise, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out`)), IO_TIMEOUT_MS);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function executionBlockReason(master, dryRun) {
  if (dryRun) return "dry_run_mode";
  if (master && master.emergencyStop === true) return "emergency_stop";
  if (!master || master.executionPermitted !== true) return "master_execution_not_permitted";
  return null;
}

function schedulerBlockReason(flags, master, dryRun) {
  const execution = executionBlockReason(master, false);
  if (dryRun) return "dry_run_mode: scheduler cycle does not enqueue LIVE jobs";
  if (execution) return execution;
  if (flags.PRODUCTION_MONITORING_ENABLED !== true) return "PRODUCTION_MONITORING_ENABLED is false";
  if (flags.SCHEDULER_ACTIVATION_ENABLED !== true) return "SCHEDULER_ACTIVATION_ENABLED is false";
  return null;
}

function crawlerBlockReason(flags, master, dryRun, gates) {
  if (dryRun) return "dry_run_mode: canEnqueueLiveCrawlerJobs() is false";
  if (gates && gates.canEnqueueLiveCrawlerJobs === true) return null;
  const execution = executionBlockReason(master, false);
  if (execution) return `${execution}: canEnqueueLiveCrawlerJobs() is false`;
  if (flags.PRODUCTION_MONITORING_ENABLED !== true) return "PRODUCTION_MONITORING_ENABLED is false";
  if (flags.SCHEDULER_ACTIVATION_ENABLED !== true) return "SCHEDULER_ACTIVATION_ENABLED is false";
  if (flags.LIVE_CRAWLER_ENABLED !== true) return "LIVE_CRAWLER_ENABLED is false";
  return "canEnqueueLiveCrawlerJobs() is false";
}

function workerBlockReason(flags, master, dryRun, gates) {
  if (dryRun) return "dry_run_mode: live site-check jobs are skipped";
  if (gates && gates.canRunAutomationWorkers === true) return null;
  const execution = executionBlockReason(master, false);
  if (execution) return `${execution}: canRunAutomationWorkers() is false`;
  if (flags.PRODUCTION_MONITORING_ENABLED !== true) return "PRODUCTION_MONITORING_ENABLED is false";
  if (flags.WORKER_ACTIVATION_ENABLED !== true) return "WORKER_ACTIVATION_ENABLED is false";
  if (flags.LIVE_CRAWLER_ENABLED !== true) return "LIVE_CRAWLER_ENABLED is false";
  return "canRunAutomationWorkers() is false";
}

function pipelineBlockReason(flags, master, dryRun, gates) {
  if (dryRun) return "dry_run_mode: production pipeline is not run";
  const execution = executionBlockReason(master, false);
  if (execution) return execution;
  if (flags.RECRUITMENT_PIPELINE_ENABLED !== true || !gates || gates.recruitmentPipelineEnabled !== true) {
    return "RECRUITMENT_PIPELINE_ENABLED is false";
  }
  if (flags.PRODUCTION_MONITORING_ENABLED !== true) {
    return "PRODUCTION_MONITORING_ENABLED is false (production runtime requires it)";
  }
  return null;
}

function urlSafetyReason(url) {
  try {
    assertSafeMonitoringUrl(url);
    return null;
  } catch (err) {
    const code = err && err.code ? String(err.code) : "";
    const message = err && err.message ? String(err.message) : "unsafe monitoring URL";
    return code ? `${code}: ${message}` : message;
  }
}

function nextPollAt(lastCheckedAt, pollIntervalMinutes, nextRetryAt) {
  const intervalMs = Math.max(1, Number(pollIntervalMinutes) || 10) * 60 * 1000;
  const last = lastCheckedAt ? Date.parse(lastCheckedAt) : NaN;
  const due = Number.isFinite(last) ? last + intervalMs : Date.now();
  const retry = nextRetryAt ? Date.parse(nextRetryAt) : NaN;
  const next = Number.isFinite(retry) && retry > due ? retry : due;
  return new Date(next).toISOString();
}

function newestJob(jobs) {
  const list = Array.isArray(jobs) ? jobs.filter(Boolean) : [];
  if (!list.length) return null;
  return [...list].sort((a, b) => {
    const at = (job) => job.finishedOn || job.processedOn || job.queuedAt || "";
    return String(at(b)).localeCompare(String(at(a)));
  })[0];
}

function pendingJob(jobs) {
  const pending = (jobs || []).filter((job) => ["active", "waiting", "delayed", "prioritized"].includes(job.state));
  return newestJob(pending);
}

function jobEvidence(job) {
  if (!job) return null;
  const when = job.finishedOn || job.processedOn || job.queuedAt;
  const outcome = job.outcome && job.outcome.label ? job.outcome.label : job.state;
  const detail = (job.outcome && job.outcome.detail) || job.failedReason || job.returnReason || null;
  return `job ${job.id || "?"} ${job.state} at ${when || "unknown time"} (${outcome}${detail ? `: ${detail}` : ""})`;
}

function historyEvidence(entry) {
  if (!entry) return null;
  const when = entry.lastCheckedAt || entry.checkedAt || null;
  return `check history ${entry.status || "unknown"} at ${when || "unknown time"} trigger=${entry.trigger || "unknown"}${entry.reason ? `: ${entry.reason}` : ""}${entry.error ? ` error=${entry.error}` : ""}`;
}

function reviewLogicalStatus(row) {
  const payload = parseJson(row && row.payloadJson) || {};
  return String(payload.logical_status || payload.status || (row && row.reviewStatus) || "")
    .trim()
    .toLowerCase();
}

function notReached(stages) {
  const stop = (stages || []).find((item) => item.status === "BLOCKED" || item.status === "FAILED" || item.status === "SKIPPED");
  if (!stop) return null;
  return `Not reached because ${stop.label} is ${stop.status}${stop.reason ? `: ${stop.reason}` : ""}`;
}

function overallFrom(stages) {
  const first = stages.find((item) => item.status !== "OK");
  if (!first) {
    return {
      status: "COMPLETE",
      stuckAt: null,
      summary: "Complete working flow. Every stage is OK."
    };
  }
  const laterHard = stages.filter(
    (item) => item !== first && (item.status === "BLOCKED" || item.status === "FAILED")
  );
  const laterNote = laterHard.length
    ? ` Also ${laterHard.map((item) => `${item.label} is ${item.status}: ${item.reason}`).join(" ")}`
    : "";
  if (first.status === "FAILED") {
    return { status: "FAILED", stuckAt: first.id, summary: `Stuck at ${first.label}: ${first.reason}${laterNote}` };
  }
  if (first.status === "BLOCKED") {
    return { status: "BLOCKED", stuckAt: first.id, summary: `Stuck at ${first.label}: ${first.reason}${laterNote}` };
  }
  if (first.status === "PENDING") {
    return { status: "WAITING", stuckAt: first.id, summary: `Waiting at ${first.label}: ${first.reason}${laterNote}` };
  }
  const monitoringOk = ["registry", "eligibility", "scheduler", "crawler", "worker"].every((id) => {
    const item = stages.find((row) => row.id === id);
    return item && item.status === "OK";
  });
  const onlyPipelineSkipped = stages
    .filter((item) => item.status === "SKIPPED")
    .every((item) => item.id === "pipeline" || item.id === "review");
  if (monitoringOk && onlyPipelineSkipped) {
    return {
      status: "WORKING",
      stuckAt: null,
      summary: `Monitoring flow is working. ${first.label} is SKIPPED: ${first.reason}`
    };
  }
  return { status: "BLOCKED", stuckAt: first.id, summary: `Stopped at ${first.label}: ${first.reason}${laterNote}` };
}

/**
 * Pure evaluation. `facts` is data already read from runtime; this function does no I/O.
 * @param {object} facts
 */
function evaluateSourceFlow(facts) {
  const site = facts.site || {};
  const flags = facts.flags || {};
  const master = facts.master || {};
  const dryRun = facts.dryRun === true;
  const allowlist = facts.allowlist || { valid: false, reason: "allowlist_missing", sourceIds: [] };
  const gates = facts.gates || {};
  const lock = facts.lock || { available: false, held: false, reason: "scheduler_lock_not_read" };
  const queue = facts.queue || { available: false, reason: "queue_not_read", workerCount: null };
  const jobs = Array.isArray(facts.jobs) ? facts.jobs : [];
  const history = facts.history || null;
  const update = facts.update || null;
  const review = facts.review || null;
  const draft = facts.draft || null;
  const reviewReadable = facts.reviewReadable !== false;
  const draftReadable = facts.draftReadable !== false;
  const now = Number.isFinite(facts.now) ? facts.now : Date.now();

  const id = Number(site.id);
  const name = clip(site.name, 160) || (Number.isFinite(id) ? `Source ${id}` : "Source");
  const url = String(site.url || "").trim();
  const selector = String(site.selector || "").trim();
  const active = site.active === true || Number(site.active) === 1;
  const policy = facts.policy || null;
  const pollIntervalMinutes = policy && policy.pollIntervalMinutes ? policy.pollIntervalMinutes : null;
  const lastCheckedAt = toIso(site.lastCheckedAt);
  const nextRetryAt = toIso(site.nextRetryAt);
  const schedulerArmed = schedulerBlockReason(flags, master, dryRun) == null && lock.available === true && lock.held === true;
  const nextCheckAt = schedulerArmed ? nextPollAt(lastCheckedAt, pollIntervalMinutes || 10, nextRetryAt) : null;

  const stages = [];

  let registryReason = null;
  if (!clip(site.name, 160)) registryReason = "monitored_sites.name is empty";
  else if (!url) registryReason = "monitored_sites.url is empty";
  else {
    try {
      const parsed = new URL(url);
      if (!/^https?:$/.test(parsed.protocol)) registryReason = `monitoring URL protocol is ${parsed.protocol}`;
    } catch {
      registryReason = "monitoring URL is not a valid URL";
    }
  }
  if (!registryReason && !selector) registryReason = "monitored_sites.selector is empty";
  stages.push(
    stage(
      "registry",
      "Source Registry",
      registryReason ? "FAILED" : "OK",
      registryReason || `Registered in monitored_sites as #${id}`,
      { checkedAt: lastCheckedAt }
    )
  );

  const eligibility = evaluateLiveEligibility({ ...site, id, active }, { allowlist });
  let eligibilityStatus = "OK";
  let eligibilityReason = "Active and on the LIVE allowlist";
  if (eligibility.allowed !== true) {
    eligibilityStatus = "BLOCKED";
    eligibilityReason = eligibility.reason || "not_live_eligible";
  } else {
    const unsafe = urlSafetyReason(url);
    if (unsafe) {
      eligibilityStatus = "BLOCKED";
      eligibilityReason = unsafe;
    } else if (policy) {
      const binding = assertExactUrlBinding(policy, policy.approvedUrl || url, { requireEnabled: true });
      if (binding.allowed !== true) {
        eligibilityStatus = "BLOCKED";
        eligibilityReason = binding.code ? `${binding.code}: ${binding.reason}` : binding.reason;
      }
    }
  }
  stages.push(stage("eligibility", "Monitoring Eligibility", eligibilityStatus, eligibilityReason, { checkedAt: lastCheckedAt }));

  const schedulerGate = schedulerBlockReason(flags, master, dryRun);
  let schedulerStatus = "OK";
  let schedulerReason = "Scheduler lock is held and this source is inside its poll interval";
  if (eligibilityStatus !== "OK") {
    schedulerStatus = "SKIPPED";
    schedulerReason = `Scheduler skips this source: ${eligibilityReason}`;
  } else if (schedulerGate) {
    schedulerStatus = "BLOCKED";
    schedulerReason = schedulerGate;
  } else if (lock.available !== true) {
    schedulerStatus = "FAILED";
    schedulerReason = `Scheduler lock unreadable: ${lock.reason || "unknown"}`;
  } else if (lock.held !== true) {
    schedulerStatus = "BLOCKED";
    schedulerReason = `Scheduler process is not holding ${SCHEDULER_LOCK_KEY}`;
  } else if (nextRetryAt && Date.parse(nextRetryAt) > now) {
    schedulerStatus = "PENDING";
    schedulerReason = `Failure backoff until ${nextRetryAt}`;
  } else if (lastCheckedAt && nextCheckAt && Date.parse(nextCheckAt) > now) {
    schedulerStatus = "OK";
    schedulerReason = `Inside poll interval (${pollIntervalMinutes || "?"} min). Next check ${nextCheckAt}`;
  } else {
    const priority = Number(site.priority) || 1;
    if (priority >= HIGH_PRIORITY_VALUE) {
      schedulerStatus = "OK";
      schedulerReason = `Due now. Priority ${priority} is checked every scheduler cycle. Next check ${nextCheckAt || "now"}`;
    } else {
      schedulerStatus = "PENDING";
      schedulerReason = `Due now. Priority ${priority} is below ${HIGH_PRIORITY_VALUE}, so the scheduler enqueues it only on even cycles. The live cycle counter is process-local and is not stored.`;
    }
  }
  stages.push(
    stage("scheduler", "Scheduler", schedulerStatus, schedulerReason, {
      checkedAt: lock.ownerStartedAt || null,
      nextCheckAt: schedulerStatus === "SKIPPED" || schedulerStatus === "BLOCKED" || schedulerStatus === "FAILED" ? null : nextCheckAt
    })
  );

  const crawlerGate = crawlerBlockReason(flags, master, dryRun, gates);
  const queued = pendingJob(jobs);
  const lastJob = newestJob(jobs);
  const historyTrigger = history && history.trigger ? String(history.trigger) : "";
  const scheduledHistory = history && historyTrigger !== "admin_check" ? history : null;
  let crawlerStatus = "OK";
  let crawlerReason = null;
  if (eligibilityStatus !== "OK") {
    crawlerStatus = "SKIPPED";
    crawlerReason = `LIVE crawler does not enqueue this source: ${eligibilityReason}`;
  } else if (crawlerGate) {
    crawlerStatus = "BLOCKED";
    crawlerReason = crawlerGate;
    const evidence = jobEvidence(lastJob) || historyEvidence(scheduledHistory);
    if (evidence) crawlerReason = `${crawlerGate}. Last evidence: ${evidence}`;
  } else if (queue.available !== true) {
    crawlerStatus = "FAILED";
    crawlerReason = `LIVE queue unreadable: ${queue.reason || "unknown"}`;
  } else if (queued) {
    crawlerStatus = "OK";
    crawlerReason = `Enqueued. ${jobEvidence(queued)}`;
  } else if (lastJob) {
    crawlerStatus = "OK";
    crawlerReason = `Last enqueue recorded. ${jobEvidence(lastJob)}`;
  } else if (scheduledHistory) {
    crawlerStatus = "OK";
    crawlerReason = historyEvidence(scheduledHistory);
  } else if (history && historyTrigger === "admin_check") {
    crawlerStatus = "PENDING";
    crawlerReason = `No LIVE queue job in the retained history. Latest check history is an admin check, not a crawler job. ${historyEvidence(history)}`;
  } else if (lastCheckedAt) {
    crawlerStatus = "PENDING";
    crawlerReason = `last_checked_at is ${lastCheckedAt}, but retained queue history and check history have no LIVE crawler record`;
  } else {
    crawlerStatus = "PENDING";
    crawlerReason = "Enqueue is permitted, but this source has no retained LIVE job and no check history";
  }
  stages.push(stage("crawler", "LIVE Crawler", crawlerStatus, crawlerReason, { checkedAt: (lastJob && (lastJob.finishedOn || lastJob.queuedAt)) || (history && toIso(history.lastCheckedAt || history.checkedAt)) || lastCheckedAt, nextCheckAt }));

  const workerGate = workerBlockReason(flags, master, dryRun, gates);
  const workerOnline = queue.available === true && Number(queue.workerCount) > 0;
  let workerStatus = "OK";
  let workerReason = null;
  const finished = (jobs || []).find((job) => job.state === "completed" || job.state === "failed");
  if (eligibilityStatus !== "OK") {
    workerStatus = "SKIPPED";
    workerReason = `Worker does not run this source: ${eligibilityReason}`;
  } else if (workerGate) {
    workerStatus = "BLOCKED";
    workerReason = workerGate;
    if (finished) workerReason = `${workerGate}. Last evidence: ${jobEvidence(finished)}`;
  } else if (queue.available !== true) {
    workerStatus = "FAILED";
    workerReason = `Worker status unreadable: ${queue.reason || "unknown"}`;
  } else if (queued && queued.state === "active") {
    workerStatus = "PENDING";
    workerReason = workerOnline ? `Worker is processing ${jobEvidence(queued)}` : `Job is active but no worker is connected to site-check-queue. ${jobEvidence(queued)}`;
  } else if (queued) {
    workerStatus = workerOnline ? "PENDING" : "BLOCKED";
    workerReason = workerOnline
      ? `Job is ${queued.state}. ${jobEvidence(queued)}`
      : `No worker is connected to site-check-queue. ${jobEvidence(queued)}`;
  } else if (finished && finished.state === "failed") {
    workerStatus = "FAILED";
    workerReason = jobEvidence(finished);
  } else if (finished && finished.outcome && finished.outcome.tone === "warn") {
    workerStatus = finished.outcome.label === "SKIPPED" || finished.outcome.label === "POLICY SKIP" ? "BLOCKED" : "FAILED";
    workerReason = jobEvidence(finished);
  } else if (finished) {
    workerStatus = workerOnline ? "OK" : "BLOCKED";
    workerReason = workerOnline
      ? jobEvidence(finished)
      : `No worker is connected to site-check-queue. Last result: ${jobEvidence(finished)}`;
  } else if (history && (history.status === "error" || history.status === "blocked")) {
    workerStatus = history.status === "blocked" ? "BLOCKED" : "FAILED";
    workerReason = historyEvidence(history);
  } else if (scheduledHistory && (scheduledHistory.status === "unchanged" || scheduledHistory.status === "changed" || scheduledHistory.status === "ok")) {
    workerStatus = workerOnline ? "OK" : "BLOCKED";
    workerReason = workerOnline
      ? historyEvidence(scheduledHistory)
      : `No worker is connected to site-check-queue. Last result: ${historyEvidence(scheduledHistory)}`;
  } else if (Number(site.broken) === 1 || site.broken === true) {
    workerStatus = "FAILED";
    workerReason = `monitored_sites.broken=1, fail_count=${Number(site.failCount) || 0}`;
  } else if (!workerOnline) {
    workerStatus = "BLOCKED";
    workerReason = "No worker is connected to site-check-queue, and this source has no retained job result";
  } else {
    workerStatus = "PENDING";
    workerReason = "Worker is connected, but this source has no retained job result and no check history";
  }
  stages.push(
    stage("worker", "Worker", workerStatus, workerReason, {
      checkedAt: (finished && (finished.finishedOn || finished.processedOn)) || lastCheckedAt
    })
  );

  const pipelineGate = pipelineBlockReason(flags, master, dryRun, gates);
  const upstreamStop = notReached(stages.filter((item) => ["eligibility", "scheduler", "crawler", "worker"].includes(item.id)));
  const pathOpen = ["eligibility", "scheduler", "crawler", "worker"].every((idKey) => {
    const item = stages.find((row) => row.id === idKey);
    return item && (item.status === "OK" || item.status === "PENDING");
  });
  let pipelineStatus = "SKIPPED";
  let pipelineReason = upstreamStop || "No detected update has been saved for this source";
  if (update && update.id) {
    const saved = `Update #${update.id} saved at ${toIso(update.createdAt) || "unknown time"}${update.title ? ` (${clip(update.title, 120)})` : ""}`;
    const produced = update.recruitmentId
      ? `Linked to recruitment #${update.recruitmentId}`
      : review && review.id
        ? `Review #${review.id} exists for this update`
        : lastJob && Number(lastJob.productionOutcomeCount) > 0
          ? `Last job reported ${Number(lastJob.productionOutcomeCount)} production outcome(s)`
          : null;
    if (produced) {
      pipelineStatus = "OK";
      pipelineReason = pipelineGate ? `${saved}. ${produced}. Current gate would block the next notice: ${pipelineGate}` : `${saved}. ${produced}`;
    } else if (pipelineGate) {
      pipelineStatus = "BLOCKED";
      pipelineReason = `${saved}. ${pipelineGate}`;
    } else {
      pipelineStatus = "PENDING";
      pipelineReason = `${saved}. Pipeline flags are on. No recruitment_id and no review row were found`;
    }
  } else if (pathOpen && pipelineGate) {
    pipelineStatus = "BLOCKED";
    const last = historyEvidence(history);
    pipelineReason = last
      ? `${pipelineGate}. A new notice would not enter the pipeline. ${last}`
      : `${pipelineGate}. A new notice would not enter the pipeline.`;
  } else if (pathOpen) {
    pipelineStatus = "SKIPPED";
    pipelineReason = history
      ? `No detected update saved. ${historyEvidence(history)}`
      : "No detected update saved for this source";
  } else if (upstreamStop) {
    pipelineStatus = "SKIPPED";
    pipelineReason = upstreamStop;
  }
  stages.push(stage("pipeline", "Recruitment Pipeline", pipelineStatus, pipelineReason, { checkedAt: update ? toIso(update.createdAt) : null }));

  let reviewStatus = "SKIPPED";
  let reviewReason = update && update.id ? null : "No detected update has been saved for this source";
  if (!update || !update.id) {
    if (pathOpen && pipelineGate) {
      reviewReason = `No review item. ${pipelineGate}`;
    } else if (!pathOpen) {
      reviewReason = notReached(stages.filter((item) => item.id !== "review")) || reviewReason;
    }
  } else if (!reviewReadable) {
    reviewStatus = "FAILED";
    reviewReason = `Update #${update.id} exists, but the review queue could not be read: ${facts.reviewError || "unknown"}`;
  } else if (!review || !review.id) {
    const pipelineStage = stages.find((item) => item.id === "pipeline");
    if (pipelineStage && pipelineStage.status === "BLOCKED") {
      reviewStatus = "SKIPPED";
      reviewReason = `Not reached because Recruitment Pipeline is BLOCKED: ${pipelineStage.reason}`;
    } else {
      reviewStatus = "PENDING";
      reviewReason = `Update #${update.id} has no review item`;
    }
  } else {
    const logical = reviewLogicalStatus(review);
    const draftNote = draft && draft.id
      ? `Draft #${draft.id} status=${draft.status || "unknown"} at ${toIso(draft.updatedAt) || "unknown time"}`
      : draftReadable
        ? flags.AUTO_DRAFT_ENABLED === true
          ? "No generator draft is linked"
          : "No generator draft is linked. AUTO_DRAFT_ENABLED is false"
        : `Draft records could not be read: ${facts.draftError || "unknown"}`;
    if (DONE_REVIEW_STATUSES.has(logical) || (draft && String(draft.status) === "published")) {
      reviewStatus = "OK";
    } else if (STOPPED_REVIEW_STATUSES.has(logical)) {
      reviewStatus = "BLOCKED";
    } else if (OPEN_REVIEW_STATUSES.has(logical) || logical) {
      reviewStatus = "PENDING";
    } else {
      reviewStatus = "PENDING";
    }
    reviewReason = `Review #${review.id} status=${logical || review.reviewStatus || "unknown"}${review.matchedUpdate ? "" : " (newest review for this source; it does not match the latest update)"}. ${draftNote}`;
    if (draft && String(draft.status) === "draft" && reviewStatus === "OK") {
      reviewStatus = "PENDING";
    }
  }
  stages.push(
    stage("review", "Admin Review / Draft Status", reviewStatus, reviewReason, {
      checkedAt: (review && toIso(review.updatedAt)) || (draft && toIso(draft.updatedAt)) || null
    })
  );

  const ordered = STAGE_ORDER.map(([stageId]) => stages.find((item) => item.id === stageId));
  const overall = overallFrom(ordered);
  const schedulerStage = ordered.find((item) => item.id === "scheduler");
  const expectAnotherCheck = schedulerStage && (schedulerStage.status === "OK" || schedulerStage.status === "PENDING");
  const permission = describeSourcePermission({
    site: { id, name, url, selector, active },
    verification: facts.verification || null,
    allowlist,
    recordedSourceIds: facts.recordedSourceIds,
    allowlistReadable: facts.allowlistReadable !== false,
    eligibilityStatus,
    eligibilityReason,
    nextCheckAt: expectAnotherCheck ? nextCheckAt : null
  });
  const sourceClass = classifyMonitoringSource(url);
  const journey = buildJourney({
    id,
    name,
    active,
    lastCheckedAt,
    nextCheckAt: expectAnotherCheck ? nextCheckAt : null,
    stages: ordered,
    overall,
    update,
    review,
    draft,
    history,
    verification: facts.verification || null,
    permission
  });
  return {
    id,
    name,
    url: url || null,
    active,
    purpose: site.purpose || null,
    sourceClass,
    permission,
    verification: facts.verification || null,
    lastCheckedAt,
    nextCheckAt: expectAnotherCheck ? nextCheckAt : null,
    stages: ordered,
    overall,
    journey
  };
}

function draftKind(draft) {
  if (!draft || !draft.id) return { kind: "none", label: "कोई ड्राफ्ट नहीं" };
  const origin = classifyDraftOrigin({
    draftSource: draft.draftSource || null,
    origin: draft.origin || null,
    updateId: draft.updateId,
    templateExtraction: draft.hasTemplateExtraction ? {} : null,
    creationOrigin: draft.creationChannel ? { channel: draft.creationChannel } : null
  });
  if (origin.group === "automation") return { kind: "automatic", label: "ऑटोमैटिक मॉनिटरिंग ड्राफ्ट" };
  if (origin.group === "manual") return { kind: "manual", label: "मैन्युअल जनरेटर ड्राफ्ट" };
  return { kind: "unknown", label: "ड्राफ्ट का स्रोत स्पष्ट नहीं" };
}

function journeyStep(id, label, state, detail) {
  return { id, label, state, detail: clip(detail, 300) };
}

function verificationJourney(verification) {
  if (verification && verification.result === "passed") {
    return { state: "done", detail: "Verification passed. Permission is still a separate approval." };
  }
  if (verification && verification.result === "failed") {
    return { state: "blocked", detail: verification.reason || "Verification failed." };
  }
  return { state: "pending", detail: "Verification is not recorded." };
}

function buildJourney(row) {
  const stages = row.stages || [];
  const byId = {};
  stages.forEach((item) => {
    if (item) byId[item.id] = item;
  });
  const permission = row.permission || {};
  const granted = permission.granted === true;
  const registryOk = byId.registry && byId.registry.status === "OK";
  const kind = draftKind(row.draft);
  const draftStatus = row.draft && row.draft.status ? String(row.draft.status) : "";
  const published = draftStatus === "published" || (row.review && ["approved", "published", "resolved"].includes(String(row.review.reviewStatus || row.review.status || "")));
  const draftReady = Boolean(row.draft && row.draft.id) && !published && draftStatus !== "failed";
  const reviewOpen = byId.review && (byId.review.status === "PENDING" || byId.review.status === "OK");
  const updateDetected = Boolean(row.update && row.update.id);
  const verified = verificationJourney(row.verification);
  const liveState = permission.state === "active" ? "done" : permission.state === "not_granted" ? "pending" : "blocked";
  const permissionState = granted ? "done" : permission.canGrant === true ? "pending" : "blocked";
  const steps = [
    journeyStep("registered", "Registered", registryOk ? "done" : "blocked", registryOk ? "रजिस्ट्री में दर्ज है।" : (byId.registry && byId.registry.reason) || "रजिस्ट्री अधूरी है।"),
    journeyStep("active", "Active", row.active ? "done" : "blocked", row.active ? "वेबसाइट चालू है।" : "वेबसाइट बंद है।"),
    journeyStep("monitoringAllowed", "Permission Granted", permissionState, permission.statusLabel || (granted ? "Permission is recorded." : "Permission has not been granted.")),
    journeyStep("liveMonitoring", "Live Monitoring", liveState, permission.explanation || "Live monitoring is not active."),
    journeyStep("verification", "Verification Status", verified.state, verified.detail),
    journeyStep("nextCheck", "Next Check", row.nextCheckAt ? "done" : "pending", row.nextCheckAt ? `अगली जाँच ${row.nextCheckAt}` : "अगली जाँच निर्धारित नहीं है।"),
    journeyStep("updateDetected", "Update Detected", updateDetected ? "done" : "pending", updateDetected ? `अपडेट #${row.update.id} दर्ज है।` : "कोई नया अपडेट दर्ज नहीं है।"),
    journeyStep("draftProcessing", "Draft Processing", kind.kind === "automatic" && !draftReady && !published ? "pending" : kind.kind === "none" ? "pending" : "done", kind.label),
    journeyStep("draftReady", "Draft Ready", draftReady ? "done" : "pending", draftReady ? `ड्राफ्ट #${row.draft.id} तैयार है।` : "तैयार ड्राफ्ट नहीं है।"),
    journeyStep("adminReview", "Admin Review", published && byId.review && byId.review.status === "OK" ? "done" : reviewOpen ? "pending" : "pending", (byId.review && byId.review.reason) || "समीक्षा एडमिन के YES/NO पर रुकी है।"),
    journeyStep("published", "Published", published ? "done" : "pending", published ? "मैन्युअल पब्लिश हो चुका है।" : "अभी पब्लिश नहीं हुआ। Auto-Publish बंद है।")
  ];
  const current = steps.find((item) => item.state !== "done") || steps[steps.length - 1];
  const errors = stages.filter((item) => item && (item.status === "FAILED" || item.status === "BLOCKED")).map((item) => ({
    stage: item.label,
    reason: item.reason
  }));
  const historyError = row.history && (row.history.error || row.history.status === "error" || row.history.status === "failed")
    ? clip(row.history.error || row.history.reason, 300)
    : null;
  let nextAction = "कोई तत्काल कार्रवाई नहीं।";
  if (!registryOk) nextAction = "Monitoring registry में नाम, URL और selector पूरा करें।";
  else if (!row.active) nextAction = "वेबसाइट को Active करें। अनुमति अपने आप नहीं मिलेगी।";
  else if (permission.state === "blocked") nextAction = permission.explanation || "सत्यापन या सुरक्षा जाँच पूरी नहीं हुई। अनुमति नहीं दी गई।";
  else if (permission.canGrant === true) nextAction = "सफल Verify हो चुका है। Allow Automatic Monitoring दबाएँ। जाँच अभी शुरू नहीं होगी।";
  else if (!granted) nextAction = permission.explanation || "अनुमति नहीं है।";
  else if (permission.state === "granted_not_live") nextAction = permission.explanation || "अनुमति दर्ज है, पर लाइव अनुमति-सूची में नहीं है।";
  else if (byId.worker && byId.worker.status !== "OK") nextAction = "वर्कर प्रक्रिया जुड़ी नहीं है। जाँच शुरू नहीं हुई।";
  else if (draftReady) nextAction = "Review Center में YES या NO चुनें। अपने आप पब्लिश नहीं होगा।";
  else if (published) nextAction = "पब्लिश हो चुका है। नई कार्रवाई तभी जब नया अपडेट मिले।";
  const times = [row.lastCheckedAt, row.update && row.update.createdAt, row.review && row.review.updatedAt, row.draft && row.draft.updatedAt, row.history && (row.history.lastCheckedAt || row.history.checkedAt)];
  const lastActivity = times
    .map((value) => ({ value, time: Date.parse(value || "") }))
    .filter((item) => Number.isFinite(item.time))
    .sort((a, b) => b.time - a.time)[0];
  return {
    steps,
    currentStage: current ? current.label : null,
    currentDetail: current ? current.detail : null,
    lastActivity: lastActivity ? lastActivity.value : null,
    errors,
    historyError,
    nextAction,
    draft: kind
  };
}

function summarizeFlows(sources) {
  const counts = { sources: sources.length, complete: 0, working: 0, waiting: 0, blocked: 0, failed: 0 };
  for (const source of sources) {
    const status = String(source.overall && source.overall.status || "").toLowerCase();
    if (counts[status] != null) counts[status] += 1;
  }
  return counts;
}

async function loadColumnSet(db, tableName) {
  const [rows] = await db.query(
    `SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
    [tableName]
  );
  return new Set((rows || []).map((row) => String(row.name)));
}

async function loadSites(db) {
  const names = await loadColumnSet(db, "monitored_sites");
  if (!names.size) {
    const err = new Error("monitored_sites table was not found");
    err.statusCode = 503;
    throw err;
  }
  const col = (name, alias, fallback = "NULL") => (names.has(name) ? `\`${name}\` AS ${alias}` : `${fallback} AS ${alias}`);
  const [rows] = await db.query(
    `SELECT id, name, url, selector,
      ${col("purpose", "purpose")},
      ${col("last_content", "lastContent")},
      ${col("last_alert_at", "lastAlertAt")},
      ${col("fail_count", "failCount", "0")},
      ${col("broken", "broken", "0")},
      ${col("priority", "priority", "1")},
      ${col("is_active", "active", "0")},
      ${col("next_retry_at", "nextRetryAt")},
      ${col("last_checked_at", "lastCheckedAt")}
     FROM monitored_sites
     ORDER BY priority DESC, id ASC`
  );
  return rows || [];
}

async function loadLatestUpdates(db) {
  try {
    const names = await loadColumnSet(db, "updates");
    if (!names.size || !names.has("site_id")) {
      return { available: false, reason: "updates table was not found", bySite: new Map() };
    }
    const recruitment = names.has("recruitment_id") ? "u.recruitment_id AS recruitmentId" : "NULL AS recruitmentId";
    const [rows] = await db.query(
      `SELECT u.id, u.site_id AS siteId, u.title, u.created_at AS createdAt, ${recruitment}
       FROM updates u
       INNER JOIN (
         SELECT site_id, MAX(id) AS id FROM updates GROUP BY site_id
       ) latest ON latest.id = u.id`
    );
    const bySite = new Map();
    for (const row of rows || []) bySite.set(Number(row.siteId), row);
    return { available: true, reason: null, bySite };
  } catch (err) {
    return { available: false, reason: clip(err && err.message, 200) || "updates unreadable", bySite: new Map() };
  }
}

async function loadReviews(db) {
  try {
    const names = await loadColumnSet(db, "recruitment_review_queue");
    if (!names.size || !names.has("update_id")) {
      return { available: false, reason: "recruitment_review_queue table was not found", bySite: new Map() };
    }
    const statusSql = names.has("review_status") ? "q.review_status" : "NULL";
    const payloadSql = names.has("payload_json") ? "q.payload_json" : "NULL";
    const [rows] = await db.query(
      `SELECT q.id, q.update_id AS updateId, ${statusSql} AS reviewStatus, ${payloadSql} AS payloadJson,
              q.updated_at AS updatedAt, u.site_id AS siteId
       FROM recruitment_review_queue q
       LEFT JOIN updates u ON u.id = q.update_id
       ORDER BY q.id DESC
       LIMIT 500`
    );
    const bySite = new Map();
    for (const row of rows || []) {
      const siteId = Number(row.siteId);
      if (!Number.isFinite(siteId)) continue;
      const list = bySite.get(siteId) || [];
      list.push(row);
      bySite.set(siteId, list);
    }
    return { available: true, reason: null, bySite };
  } catch (err) {
    return { available: false, reason: clip(err && err.message, 200) || "review queue unreadable", bySite: new Map() };
  }
}

async function loadDrafts(db, updateIds) {
  try {
    const names = await loadColumnSet(db, "generator_drafts");
    if (!names.size || !names.has("payload")) {
      return { available: false, reason: "generator_drafts table was not found", byUpdate: new Map() };
    }
    const ids = [...updateIds].filter((id) => Number.isInteger(id) && id > 0);
    if (!ids.length) return { available: true, reason: null, byUpdate: new Map() };
    const [rows] = await db.query(
      `SELECT id, status, updated_at AS updatedAt,
              CAST(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.updateId')) AS UNSIGNED) AS updateId,
              JSON_UNQUOTE(JSON_EXTRACT(payload, '$.draftSource')) AS draftSource,
              JSON_UNQUOTE(JSON_EXTRACT(payload, '$.origin')) AS origin,
              JSON_UNQUOTE(JSON_EXTRACT(payload, '$.creationOrigin.channel')) AS creationChannel,
              (JSON_EXTRACT(payload, '$.templateExtraction') IS NOT NULL) AS hasTemplateExtraction
       FROM generator_drafts
       WHERE CAST(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.updateId')) AS UNSIGNED) IN (?)
       ORDER BY id DESC`,
      [ids]
    );
    const byUpdate = new Map();
    for (const row of rows || []) {
      const updateId = Number(row.updateId);
      if (!Number.isFinite(updateId) || byUpdate.has(updateId)) continue;
      byUpdate.set(updateId, row);
    }
    return { available: true, reason: null, byUpdate };
  } catch (err) {
    return { available: false, reason: clip(err && err.message, 200) || "drafts unreadable", byUpdate: new Map() };
  }
}

async function loadSchedulerLock() {
  try {
    const redisClient = require("../config/redis");
    if (redisClient && typeof redisClient.ensureRedis === "function" && redisClient.isReady !== true) {
      await redisClient.ensureRedis();
    }
    if (!redisClient || redisClient.isReady !== true) {
      return { available: false, held: false, reason: "redis_not_connected", ownerStartedAt: null, ttlSeconds: null };
    }
    const [owner, ttl] = await Promise.all([
      withTimeout(redisClient.get(SCHEDULER_LOCK_KEY), "scheduler_lock"),
      withTimeout(redisClient.ttl(SCHEDULER_LOCK_KEY), "scheduler_lock_ttl")
    ]);
    let ownerStartedAt = null;
    if (owner) {
      const parts = String(owner).split(":");
      ownerStartedAt = toIso(Number(parts[parts.length - 1]));
    }
    return {
      available: true,
      held: Boolean(owner),
      reason: null,
      ownerStartedAt,
      ttlSeconds: Number.isFinite(Number(ttl)) && Number(ttl) >= 0 ? Number(ttl) : null
    };
  } catch (err) {
    return { available: false, held: false, reason: clip(err && err.message, 200) || "scheduler_lock_unreadable", ownerStartedAt: null, ttlSeconds: null };
  }
}

function mapQueueJob(job, state) {
  if (!job) return null;
  const data = job.data && typeof job.data === "object" ? job.data : {};
  const siteId = data.siteId != null ? Number(data.siteId) : NaN;
  const rv = job.returnvalue && typeof job.returnvalue === "object" ? job.returnvalue : {};
  return {
    id: job.id != null ? String(job.id) : null,
    state,
    siteId: Number.isFinite(siteId) ? siteId : null,
    queuedAt: toIso(job.timestamp),
    processedOn: toIso(job.processedOn),
    finishedOn: toIso(job.finishedOn),
    failedReason: clip(job.failedReason, 240),
    outcome: describeJobOutcome(job, state),
    productionOutcomeCount: Number(rv.productionOutcomeCount) || 0,
    returnReason: clip(rv.reason, 200)
  };
}

async function loadQueue() {
  let queueModule;
  try {
    queueModule = require("./queue/siteQueue");
  } catch (err) {
    return { available: false, reason: clip(err && err.message, 200) || "queue_module_unavailable", workerCount: null, bySite: new Map() };
  }
  try {
    const compatibility = await withTimeout(queueModule.getQueueCompatibility(), "redis_version");
    if (!compatibility.supported) {
      return {
        available: false,
        reason: compatibility.version ? `Redis ${compatibility.version} is below 5.0.0` : "redis_version_unavailable",
        workerCount: null,
        bySite: new Map()
      };
    }
    if (!queueModule.queueConnection || queueModule.queueConnection.status !== "ready") {
      const connectionError = typeof queueModule.getQueueConnectionError === "function" ? queueModule.getQueueConnectionError() : null;
      return {
        available: false,
        reason: connectionError || "redis_queue_connection_not_ready",
        workerCount: null,
        bySite: new Map()
      };
    }
    const queue = queueModule.siteCheckQueue;
    const [workers, completed, failed, active, waiting, delayed] = await Promise.all([
      withTimeout(queue.getWorkers(), "workers").catch(() => null),
      withTimeout(queue.getJobs(["completed"], 0, JOB_WINDOW - 1, false), "completed_jobs"),
      withTimeout(queue.getJobs(["failed"], 0, JOB_WINDOW - 1, false), "failed_jobs"),
      withTimeout(queue.getJobs(["active"], 0, JOB_WINDOW - 1, false), "active_jobs"),
      withTimeout(queue.getJobs(["waiting"], 0, JOB_WINDOW - 1, false), "waiting_jobs"),
      withTimeout(queue.getJobs(["delayed"], 0, JOB_WINDOW - 1, false), "delayed_jobs")
    ]);
    const jobs = [];
    for (const job of completed || []) jobs.push(mapQueueJob(job, "completed"));
    for (const job of failed || []) jobs.push(mapQueueJob(job, "failed"));
    for (const job of active || []) jobs.push(mapQueueJob(job, "active"));
    for (const job of waiting || []) jobs.push(mapQueueJob(job, "waiting"));
    for (const job of delayed || []) jobs.push(mapQueueJob(job, "delayed"));
    const bySite = new Map();
    for (const job of jobs) {
      if (!job || job.siteId == null) continue;
      const list = bySite.get(job.siteId) || [];
      list.push(job);
      bySite.set(job.siteId, list);
    }
    return {
      available: true,
      reason: null,
      workerCount: Array.isArray(workers) ? workers.length : null,
      bySite
    };
  } catch (err) {
    return {
      available: false,
      reason: clip(err && err.message, 200) || "queue_unreadable",
      workerCount: null,
      bySite: new Map()
    };
  }
}

function pickReview(rows, updateId) {
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return null;
  const matched = list.find((row) => Number(row.updateId) === Number(updateId));
  const chosen = matched || list[0];
  return { ...chosen, matchedUpdate: Boolean(matched) };
}

function readHistory(siteId) {
  try {
    const list = listHistory(siteId, 1);
    return Array.isArray(list) && list.length ? list[0] : null;
  } catch {
    return null;
  }
}

async function getSourceFlowStatus() {
  const db = require("../config/db");
  const flags = getAutomationFlags();
  const master = getMasterControlState();
  const dryRun = isDryRunMode() === true;
  const allowlist = readLiveAllowlist();
  const now = Date.now();

  const [sites, updates, reviews, lock, queue] = await Promise.all([
    loadSites(db),
    loadLatestUpdates(db),
    loadReviews(db),
    loadSchedulerLock(),
    loadQueue()
  ]);

  const updateIds = new Set();
  for (const update of updates.bySite.values()) {
    if (update && update.id) updateIds.add(Number(update.id));
  }
  const drafts = await loadDrafts(db, updateIds);
  const knownIds = new Set(
    sites.map((site) => Number(site.id)).filter((id) => Number.isInteger(id) && id > 0)
  );
  const policyFile = readDocument();
  const classified = policyFile.readable
    ? classifyAllowlist(policyFile.document, knownIds)
    : { registeredIds: [], valid: false, reason: "policy_file_unreadable" };

  const sources = sites.map((site) => {
    let policy = null;
    try {
      policy = buildSourcePolicy({ ...site, active: site.active === true || Number(site.active) === 1 });
    } catch (err) {
      policy = null;
      site.policyError = clip(err && err.message, 200);
    }
    const update = updates.bySite.get(Number(site.id)) || null;
    const review = pickReview(reviews.bySite.get(Number(site.id)), update && update.id);
    const draft = update && drafts.byUpdate.get(Number(update.id)) ? drafts.byUpdate.get(Number(update.id)) : null;
    let verification = null;
    try {
      verification = getLatest(site.id);
    } catch {
      verification = null;
    }
    const row = evaluateSourceFlow({
      site,
      policy,
      flags,
      master,
      dryRun,
      allowlist,
      gates: {
        canEnqueueLiveCrawlerJobs: canEnqueueLiveCrawlerJobs() === true,
        canRunAutomationWorkers: canRunAutomationWorkers() === true,
        recruitmentPipelineEnabled: isRecruitmentPipelineEnabled() === true
      },
      lock,
      queue: { available: queue.available, reason: queue.reason, workerCount: queue.workerCount },
      jobs: queue.bySite.get(Number(site.id)) || [],
      history: readHistory(site.id),
      update: updates.available ? update : null,
      review,
      draft,
      reviewReadable: reviews.available,
      reviewError: reviews.reason,
      draftReadable: drafts.available,
      draftError: drafts.reason,
      now,
      verification,
      recordedSourceIds: classified.registeredIds,
      allowlistReadable: policyFile.readable === true
    });
    if (!updates.available && row.stages) {
      const pipeline = row.stages.find((item) => item.id === "pipeline");
      const blockedEarlier = row.stages.some(
        (item) =>
          ["registry", "eligibility", "scheduler", "crawler", "worker"].includes(item.id) &&
          (item.status === "BLOCKED" || item.status === "FAILED" || item.status === "SKIPPED")
      );
      if (pipeline && !blockedEarlier) {
        pipeline.status = "FAILED";
        pipeline.reason = `Detected updates could not be read: ${updates.reason}`;
        const review = row.stages.find((item) => item.id === "review");
        if (review && review.status === "SKIPPED") {
          review.status = "SKIPPED";
          review.reason = `Not reached because detected updates could not be read: ${updates.reason}`;
        }
        row.overall = overallFrom(row.stages);
      }
    }
    if (site.policyError) {
      const eligibility = row.stages.find((item) => item.id === "eligibility");
      if (eligibility && eligibility.status === "OK") {
        eligibility.status = "FAILED";
        eligibility.reason = `Source policy could not be built: ${site.policyError}`;
        row.overall = overallFrom(row.stages);
        const step = row.journey && row.journey.steps && row.journey.steps.find((item) => item.id === "liveMonitoring");
        if (step) {
          step.state = "blocked";
          step.detail = eligibility.reason;
        }
        if (row.permission) {
          row.permission = {
            ...row.permission,
            state: "blocked",
            statusLabel: "Blocked / Verification Failed",
            explanation: eligibility.reason,
            liveEligible: false,
            canGrant: false
          };
        }
        row.journey.currentStage = "Live Monitoring";
        row.journey.nextAction = "स्रोत की नीति नहीं बनी। अनुमति नहीं दी गई।";
      }
    }
    return row;
  });

  return {
    generatedAt: new Date(now).toISOString(),
    readOnly: true,
    counts: summarizeFlows(sources),
    runtime: {
      mode: dryRun ? "DRY_RUN" : master && master.executionPermitted === true ? "execution_permitted" : "execution_not_permitted",
      dryRun,
      executionPermitted: isAutomationExecutionPermitted() === true,
      emergencyStop: master && master.emergencyStop === true,
      flags: {
        PRODUCTION_MONITORING_ENABLED: flags.PRODUCTION_MONITORING_ENABLED === true,
        SCHEDULER_ACTIVATION_ENABLED: flags.SCHEDULER_ACTIVATION_ENABLED === true,
        LIVE_CRAWLER_ENABLED: flags.LIVE_CRAWLER_ENABLED === true,
        WORKER_ACTIVATION_ENABLED: flags.WORKER_ACTIVATION_ENABLED === true,
        RECRUITMENT_PIPELINE_ENABLED: flags.RECRUITMENT_PIPELINE_ENABLED === true,
        AUTO_DRAFT_ENABLED: flags.AUTO_DRAFT_ENABLED === true
      },
      gates: {
        canEnqueueLiveCrawlerJobs: canEnqueueLiveCrawlerJobs() === true,
        canRunAutomationWorkers: canRunAutomationWorkers() === true
      },
      allowlist: {
        valid: allowlist.valid === true,
        reason: allowlist.reason || null,
        sourceIds: allowlist.sourceIds || [],
        missingSourceIds: (allowlist.sourceIds || []).filter((id) => !sources.some((source) => source.id === id))
      },
      schedulerLock: {
        available: lock.available === true,
        held: lock.held === true,
        reason: lock.reason || null,
        ownerStartedAt: lock.ownerStartedAt || null,
        ttlSeconds: lock.ttlSeconds != null ? lock.ttlSeconds : null
      },
      queue: {
        available: queue.available === true,
        reason: queue.reason || null,
        workerCount: queue.workerCount
      },
      collection: {
        updates: updates.available ? "ok" : updates.reason,
        reviews: reviews.available ? "ok" : reviews.reason,
        drafts: drafts.available ? "ok" : drafts.reason
      }
    },
    sources
  };
}

module.exports = {
  STAGE_ORDER,
  evaluateSourceFlow,
  summarizeFlows,
  overallFrom,
  getSourceFlowStatus
};
