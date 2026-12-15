"use strict";

/**
 * Read-only Bot Health snapshot.
 * Does not start the scheduler, enqueue jobs, write rows, change flags, or run a capacity test.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

const { buildMeasuredCapacitySection } = require("./updates/monitoringCapacityReport");

const CACHE_MS = 20000;
const IO_TIMEOUT_MS = 2500;
const SUCCESS_STATUSES = new Set(["ok", "no_change", "changed", "baseline"]);

let cache = { at: 0, report: null };

function withTimeout(promise, ms, label) {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label || "timeout")), ms);
    })
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function iso(value) {
  if (value == null || value === "") return null;
  const date = value instanceof Date ? value : new Date(value);
  const time = date.getTime();
  return Number.isFinite(time) ? date.toISOString() : null;
}

function plain(value, max = 240) {
  if (value == null) return null;
  const text = String(value)
    .replace(/\b\d{5,}:[A-Za-z0-9_-]{10,}\b/g, "[redacted]")
    .replace(/bearer\s+\S+/gi, "bearer [redacted]")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return null;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function publicUrl(raw) {
  const value = String(raw || "").trim();
  if (!value) return null;
  try {
    const parsed = new URL(value);
    parsed.username = "";
    parsed.password = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return null;
  }
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  const total = Math.floor(seconds);
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

function card(id, label, extra) {
  return {
    id,
    label,
    display: extra.display,
    value: extra.value !== undefined ? extra.value : null,
    state: extra.state,
    kind: extra.kind || "text",
    source: extra.source,
    freshness: extra.freshness || null,
    updatedAt: extra.updatedAt || null,
    note: extra.note || null
  };
}

function notAvailable(id, label, source, note) {
  return card(id, label, {
    display: "Not Available",
    value: null,
    state: "not_available",
    source,
    note: note || "This value is not recorded."
  });
}

function notMeasured(id, label, source, note) {
  return card(id, label, {
    display: "Not Measured",
    value: null,
    state: "not_measured",
    source,
    note
  });
}

function countCard(id, label, value, state, source, freshness, note) {
  return card(id, label, {
    display: String(value),
    value,
    state,
    kind: "count",
    source,
    freshness,
    note
  });
}

function allowlistPlain(reason) {
  switch (reason) {
    case "policy_file_missing":
      return "The allowlist file was not found, so no website is allowed.";
    case "policy_file_unreadable":
      return "The allowlist file could not be read, so no website is allowed.";
    case "allowlist_missing":
      return "The allowlist is missing, so no website is allowed.";
    case "allowlist_empty":
      return "The allowlist is empty, so no website is allowed.";
    case "allowlist_invalid":
      return "The allowlist is not valid, so no website is allowed.";
    default:
      return reason ? "The allowlist cannot be used, so no website is allowed." : null;
  }
}

function classifyHistoryEntry(entry) {
  const blob = `${entry.status || ""} ${entry.error || ""} ${entry.reason || ""}`;
  const tooLarge = /response_too_large|response too large|max(?:imum)? response/i.test(blob);
  const timeout = /timeout|etimedout|econnaborted/i.test(blob);
  const http = /monitoring_fetch_(?:http_client_error|upstream_error)|http[_\s-]*(?:4|5)\d\d|\bstatus(?:\s+code)?\s*(?:4|5)\d\d/i.test(blob);
  const status = String(entry.status || "").toLowerCase();
  return {
    success: SUCCESS_STATUSES.has(status),
    failed: status === "error",
    blocked: status === "blocked",
    tooLarge,
    timeout,
    http
  };
}

function latestIso(values) {
  let best = null;
  let bestMs = -Infinity;
  for (const value of values) {
    const text = iso(value);
    const ms = text ? Date.parse(text) : NaN;
    if (Number.isFinite(ms) && ms > bestMs) {
      best = text;
      bestMs = ms;
    }
  }
  return best;
}

function historyLabel(entry) {
  const kind = classifyHistoryEntry(entry);
  if (kind.failed || kind.blocked || kind.tooLarge || kind.timeout || kind.http) return "Website Check Failed";
  if (kind.success) return "Monitoring Completed";
  return null;
}

function pushActivity(list, item) {
  if (!item || !item.label) return;
  list.push({
    at: iso(item.at),
    label: item.label,
    component: item.component || "Bot",
    detail: plain(item.detail, 220),
    website: plain(item.website, 160),
    websiteUrl: publicUrl(item.websiteUrl)
  });
}

function buildBotHealthReport(snapshot) {
  const collectedAt = iso(snapshot.collectedAt) || new Date().toISOString();
  const sites = snapshot.sites && snapshot.sites.available ? snapshot.sites.rows : null;
  const history = snapshot.history && snapshot.history.available ? snapshot.history.entries : null;
  const queue = snapshot.queue && snapshot.queue.available ? snapshot.queue : null;
  const flags = snapshot.flags || {};
  const lock = snapshot.scheduler && snapshot.scheduler.lock ? snapshot.scheduler.lock : { available: false };
  const byId = new Map((sites || []).map((row) => [Number(row.id), row]));

  const siteOf = (id) => byId.get(Number(id)) || null;

  const historyKinds = (history || []).map((entry) => ({ entry, kind: classifyHistoryEntry(entry) }));
  const countKind = (key) => historyKinds.filter((row) => row.kind[key]).length;

  const successTimes = historyKinds.filter((row) => row.kind.success).map((row) => row.entry.lastCheckedAt || row.entry.checkedAt);
  const jobSuccessTimes = (queue && queue.recentJobs ? queue.recentJobs : [])
    .filter((job) => job.success === true)
    .map((job) => job.finishedOn);
  const lastSuccessAt = latestIso([...successTimes, ...jobSuccessTimes]);

  const checkTimes = [
    ...(history || []).map((entry) => entry.lastCheckedAt || entry.checkedAt),
    ...(sites || []).map((row) => row.lastCheckedAt)
  ];
  const lastCheckAt = latestIso(checkTimes);

  const errorEntries = historyKinds
    .filter((row) => row.kind.failed || row.kind.blocked || row.kind.tooLarge || row.kind.timeout || row.kind.http)
    .map((row) => row.entry)
    .sort((a, b) => Date.parse(b.lastCheckedAt || b.checkedAt || 0) - Date.parse(a.lastCheckedAt || a.checkedAt || 0));
  const lastErrorEntry = errorEntries[0] || null;
  const lastErrorSite = lastErrorEntry ? siteOf(lastErrorEntry.siteId) : null;

  const enabled = sites ? sites.filter((row) => row.enabled) : null;
  const eligible = sites ? sites.filter((row) => row.liveEligible) : null;
  const healthCount = (status) => (sites ? sites.filter((row) => row.healthStatus === status).length : null);

  const monitoringArmed = flags.crawlerEffective === true;
  let currentlyMonitored;
  if (!sites) {
    currentlyMonitored = notAvailable(
      "currentlyMonitored",
      "Currently monitored websites",
      "monitored_sites",
      "The website list could not be read, so this is not shown as zero."
    );
  } else if (!monitoringArmed) {
    currentlyMonitored = countCard(
      "currentlyMonitored",
      "Currently monitored websites",
      0,
      "offline",
      "automation flags + live allowlist",
      "realtime",
      "Monitoring is not running, so no website is being checked right now."
    );
  } else {
    currentlyMonitored = countCard(
      "currentlyMonitored",
      "Currently monitored websites",
      eligible.length,
      eligible.length > 0 ? "healthy" : "warning",
      "monitored_sites + live allowlist",
      "realtime",
      "Turned-on websites on the live allowlist. The scheduler checks them only when their interval is due. This is not a capacity measurement."
    );
  }

  let allowedCard;
  if (!sites) {
    allowedCard = notAvailable("allowedWebsites", "Allowed websites", "live allowlist", "The website list could not be read.");
  } else if (snapshot.allowlist && snapshot.allowlist.valid === false) {
    allowedCard = countCard(
      "allowedWebsites",
      "Allowed websites",
      0,
      "warning",
      "source policy allowlist",
      "realtime",
      allowlistPlain(snapshot.allowlist.reason)
    );
  } else {
    allowedCard = countCard(
      "allowedWebsites",
      "Allowed websites",
      eligible.length,
      eligible.length > 0 ? "healthy" : "warning",
      "monitored_sites + live allowlist",
      "realtime",
      "Turned on and listed in the live allowlist. They are checked only while monitoring is running."
    );
  }

  const intervalMinutes = snapshot.scheduler ? snapshot.scheduler.intervalMinutes : null;
  const pollValues = sites ? [...new Set(sites.map((row) => row.pollIntervalMinutes).filter((n) => Number.isFinite(n)))] : [];
  const intervalNote = [
    "Saved scheduler interval. This is not a measured gap between checks.",
    pollValues.length > 1 ? `Website rules use ${Math.min(...pollValues)}–${Math.max(...pollValues)} minute gaps.` : null
  ]
    .filter(Boolean)
    .join(" ");

  let loadCard;
  if (!queue) {
    loadCard = notAvailable(
      "monitoringLoad",
      "Current monitoring load",
      "site-check queue",
      snapshot.queue && snapshot.queue.reason ? plain(snapshot.queue.reason) : "The queue could not be read. This is not shown as zero."
    );
  } else {
    const waiting = queue.counts.waiting;
    const active = queue.counts.active;
    const delayed = queue.counts.delayed;
    let state = "healthy";
    if (active > 0) state = "healthy";
    else if (waiting > 0 && queue.workerCount === 0) state = "critical";
    else if (waiting > 0 || delayed > 0) state = "warning";
    loadCard = card("monitoringLoad", "Current monitoring load", {
      display: `${waiting} waiting, ${active} running${delayed ? `, ${delayed} delayed` : ""}`,
      value: { waiting, active, delayed },
      state,
      source: "BullMQ site-check queue job counts",
      freshness: "realtime",
      note: "Jobs in the queue right now. This is not a capacity percentage."
    });
  }

  const capacityNote = "No load-test benchmark is stored. Measured throughput from real scheduled checks is in Real monitoring performance. Registered websites are not a capacity limit.";
  const capacityCards = [
    notMeasured("testedCapacity", "Actual tested monitoring capacity", "no benchmark record", capacityNote),
    notMeasured("safeCapacity", "Recommended safe capacity", "no benchmark record", capacityNote),
    notMeasured("capacityUtilization", "Current capacity utilization", "no benchmark record", "Utilization cannot be calculated until capacity has been measured."),
    notMeasured("capacityStatus", "Capacity status", "no benchmark record", capacityNote)
  ];

  function historyCount(id, label, key, emptyState) {
    if (!history) {
      return notAvailable(id, label, "source-check-history.json", "Retained check history could not be read. This is not shown as zero.");
    }
    const value = countKind(key);
    const state = value === 0 ? (key === "success" ? "unknown" : emptyState) : key === "success" ? "healthy" : "warning";
    return countCard(
      id,
      label,
      value,
      state,
      "source-check-history.json",
      "historical",
      key === "success" || key === "failed" || key === "blocked"
        ? "Counted from retained check history (up to 40 records per website), not a lifetime total."
        : "Matched inside retained check history. A check can also appear in the failed or blocked count."
    );
  }

  const monitoringCards = [
    historyCount("successfulChecks", "Successful checks", "success", "warning"),
    historyCount("failedChecks", "Failed checks", "failed", "healthy"),
    historyCount("blockedChecks", "Blocked checks", "blocked", "healthy"),
    historyCount("tooLarge", "Response too large", "tooLarge", "healthy"),
    historyCount("timeouts", "Timeout errors", "timeout", "healthy"),
    historyCount("httpErrors", "HTTP errors", "http", "healthy"),
    lastCheckAt
      ? card("lastCheck", "Last check time", {
          display: lastCheckAt,
          value: lastCheckAt,
          state: "unknown",
          kind: "time",
          source: history ? "source-check-history.json or monitored_sites.last_checked_at" : "monitored_sites.last_checked_at",
          freshness: "historical",
          note: "Latest stored check time. A stored time is not proof the check succeeded."
        })
      : notAvailable("lastCheck", "Last check time", "check history and monitored_sites", "No check time is stored."),
    lastErrorEntry
      ? card("lastError", "Last error", {
          display: plain(lastErrorEntry.error || lastErrorEntry.reason) || "Error recorded",
          value: plain(lastErrorEntry.error || lastErrorEntry.reason),
          state: "warning",
          source: "source-check-history.json",
          freshness: "historical",
          updatedAt: iso(lastErrorEntry.lastCheckedAt || lastErrorEntry.checkedAt),
          note: lastErrorSite ? `${lastErrorSite.name}` : "The website name was not in the current registry."
        })
      : history
        ? card("lastError", "Last error", {
            display: "None in retained history",
            value: null,
            state: "healthy",
            source: "source-check-history.json",
            freshness: "historical",
            note: "No failed or blocked check is stored in retained history."
          })
        : notAvailable("lastError", "Last error", "source-check-history.json", "Check history could not be read.")
  ];

  const affectedWebsite = lastErrorSite
    ? card("affectedWebsite", "Affected website", {
        display: lastErrorSite.name,
        value: lastErrorSite.url,
        state: "warning",
        source: "monitored_sites",
        freshness: "historical",
        note: lastErrorSite.url || "No public address is stored for this website."
      })
    : lastErrorEntry
      ? card("affectedWebsite", "Affected website", {
          display: `Website #${lastErrorEntry.siteId}`,
          value: null,
          state: "warning",
          source: "source-check-history.json",
          freshness: "historical",
          note: "This website is no longer in the registry, so its name and address are not available."
        })
      : notAvailable("affectedWebsite", "Affected website", "check history", "No failed check is available to attach to a website.");

  let workerState = "not_available";
  let workerDisplay = "Not Available";
  if (queue && Number.isInteger(queue.workerCount)) {
    if (queue.workerCount > 0) {
      workerState = "healthy";
      workerDisplay = "Online";
    } else {
      workerState = flags.workerExpected ? "critical" : "offline";
      workerDisplay = flags.workerExpected ? "Offline" : "Off";
    }
  }

  let workerActivity = notAvailable(
    "workerLastActivity",
    "Worker last activity",
    "BullMQ retained jobs",
    "No finished job is retained, and this queue does not provide a separate worker heartbeat."
  );
  if (queue && queue.lastFinishedOn) {
    workerActivity = card("workerLastActivity", "Worker last activity", {
      display: queue.lastFinishedOn,
      value: queue.lastFinishedOn,
      kind: "time",
      state: "unknown",
      source: "BullMQ retained jobs",
      freshness: "historical",
      note: "Time of the newest retained finished job. Not a live heartbeat."
    });
  }

  function queueCount(id, label, key) {
    if (!queue || queue.counts[key] == null || !Number.isFinite(queue.counts[key])) {
      return notAvailable(id, label, "BullMQ site-check queue", "The queue did not report this count. It is not shown as zero.");
    }
    const value = queue.counts[key];
    const bad = (key === "failed" || key === "waiting") && value > 0;
    return countCard(
      id,
      label,
      value,
      bad ? "warning" : "healthy",
      "BullMQ site-check queue",
      "realtime",
      "Retained by the queue. Removed jobs are not included."
    );
  }

  let processing;
  if (!queue) {
    processing = notAvailable("processing", "Processing status", "BullMQ site-check queue", "The queue could not be read.");
  } else if (queue.counts.active > 0) {
    processing = card("processing", "Processing status", {
      display: "Processing",
      value: "processing",
      state: "healthy",
      source: "BullMQ active job count",
      freshness: "realtime",
      note: `${queue.counts.active} job(s) are running now.`
    });
  } else if (queue.counts.waiting > 0) {
    processing = card("processing", "Processing status", {
      display: "Waiting",
      value: "waiting",
      state: queue.workerCount === 0 ? "critical" : "warning",
      source: "BullMQ waiting job count",
      freshness: "realtime",
      note: "Jobs are waiting and none are running right now."
    });
  } else {
    processing = card("processing", "Processing status", {
      display: "Idle",
      value: "idle",
      state: "idle",
      source: "BullMQ job counts",
      freshness: "realtime",
      note: "No website-check job is waiting or running. This is not the worker on/off state."
    });
  }

  const schedulerFlag = snapshot.scheduler && snapshot.scheduler.flagOn === true;
  const schedulerRunning = Boolean(
    (snapshot.scheduler && snapshot.scheduler.processActive === true) || (lock.available && lock.held === true)
  );
  let schedulerRunCard;
  if (!snapshot.scheduler) {
    schedulerRunCard = notAvailable("schedulerRunning", "Scheduler running", "scheduler process", "Scheduler state could not be read.");
  } else if (!schedulerFlag && !snapshot.scheduler.processActive) {
    schedulerRunCard = card("schedulerRunning", "Scheduler running", {
      display: "Off",
      value: false,
      state: "offline",
      source: "scheduler flag and this server process",
      freshness: "realtime",
      note: "The scheduler switch is off, and this server process is not running it."
    });
  } else if (snapshot.scheduler.processActive === true) {
    schedulerRunCard = card("schedulerRunning", "Scheduler running", {
      display: "Running",
      value: true,
      state: "healthy",
      source: "update scheduler in this server process",
      freshness: "realtime",
      note: "The timer is active in this server process."
    });
  } else if (lock.available && lock.held) {
    schedulerRunCard = card("schedulerRunning", "Scheduler running", {
      display: "Running",
      value: true,
      state: "healthy",
      source: "Redis scheduler lock",
      freshness: "realtime",
      note: "Another process holds the scheduler lock. The holder name is not shown."
    });
  } else if (!lock.available) {
    schedulerRunCard = notAvailable(
      "schedulerRunning",
      "Scheduler running",
      "Redis scheduler lock",
      "The lock could not be read, so running status is not guessed."
    );
  } else {
    schedulerRunCard = card("schedulerRunning", "Scheduler running", {
      display: "Not running",
      value: false,
      state: schedulerFlag ? "warning" : "offline",
      source: "Redis scheduler lock",
      freshness: "realtime",
      note: schedulerFlag
        ? "The switch is on, but no scheduler lock is held."
        : "No scheduler lock is held."
    });
  }

  const notification = snapshot.notification || {};
  let notificationCard;
  if (notification.available === false) {
    notificationCard = notAvailable("notifications", "Notification status", "notification gateway", "Notification status could not be read.");
  } else if (notification.telegramEnabled !== true) {
    notificationCard = card("notifications", "Notification status", {
      display: "Off",
      value: "off",
      state: "offline",
      source: "automation flags",
      freshness: "realtime",
      note: notification.gatewayEnabled
        ? "Telegram delivery is off. No message was sent to test it."
        : "The notification gateway is off. No message was sent to test it."
    });
  } else if (notification.configValid !== true) {
    notificationCard = card("notifications", "Notification status", {
      display: "Problem",
      value: "invalid",
      state: "critical",
      source: "Telegram configuration check",
      freshness: "realtime",
      note: notification.configReason === "configuration_format_invalid"
        ? "Telegram settings are not valid. No message was sent."
        : "Telegram is not set up on this server. No message was sent."
    });
  } else if (notification.deliveryVerified === true) {
    notificationCard = card("notifications", "Notification status", {
      display: "Delivered",
      value: "delivered",
      state: "healthy",
      source: "retained queue job result",
      freshness: "historical",
      updatedAt: notification.lastDeliveryAt || null,
      note: "A retained job recorded a successful Telegram send. This refresh did not send a message."
    });
  } else {
    notificationCard = card("notifications", "Notification status", {
      display: "Not verified",
      value: "unverified",
      state: "warning",
      source: "Telegram configuration and retained jobs",
      freshness: "realtime",
      note: "Settings look complete, but no successful delivery is in retained job history."
    });
  }

  const server = snapshot.server || {};
  const ramCard = server.ram
    ? card("ram", "RAM usage", {
        display: `${server.ram.usedPct}% used · ${server.ram.freeMb} MB free`,
        value: server.ram,
        state: server.ram.usedPct >= 95 ? "critical" : server.ram.usedPct >= 85 ? "warning" : "healthy",
        source: "operating system memory",
        freshness: "realtime",
        note: "One reading taken for this refresh."
      })
    : notAvailable("ram", "RAM usage", "operating system memory", "Memory could not be read.");

  const diskCard = server.disk
    ? card("disk", "Disk usage", {
        display: `${server.disk.usedPct}% used · ${server.disk.freeMb} MB free`,
        value: server.disk,
        state: server.disk.usedPct >= 95 ? "critical" : server.disk.usedPct >= 85 ? "warning" : "healthy",
        source: "disk free space of this project drive",
        freshness: "realtime",
        note: "One reading. Available space is the free space on that drive."
      })
    : notAvailable("disk", "Disk usage", "disk free space", "Disk space could not be read safely.");

  const cpuCard = notAvailable(
    "cpu",
    "CPU usage",
    "operating system",
    server.cpuReason || "A single reading cannot show CPU percent, and this page does not sample CPU."
  );

  const dbCard = !snapshot.database || snapshot.database.available === false
    ? notAvailable("database", "Database connection", "database ping", "The database check did not finish. It is not shown as connected.")
    : card("database", "Database connection", {
        display: snapshot.database.ok ? "Connected" : "Disconnected",
        value: snapshot.database.ok === true,
        state: snapshot.database.ok ? "healthy" : "critical",
        source: "SELECT 1",
        freshness: "realtime",
        note: "A lightweight connection check for this refresh."
      });

  const redisReady = snapshot.redis && snapshot.redis.ready === true;
  const redisCard = !snapshot.redis || snapshot.redis.available === false
    ? notAvailable("redis", "Redis status", "Redis client", "Redis status could not be read.")
    : card("redis", "Redis status", {
        display: redisReady ? "Connected" : "Disconnected",
        value: redisReady,
        state: redisReady ? "healthy" : "critical",
        source: "local Redis client",
        freshness: "realtime",
        note: redisReady ? "The client reports ready. No new connection was forced by this page." : "The Redis client is not ready."
      });

  const queueConn = queue
    ? card("queueConnection", "Queue connection", {
        display: "Connected",
        value: true,
        state: "healthy",
        source: "BullMQ Redis connection",
        freshness: "realtime",
        note: "The site-check queue accepted a status read."
      })
    : notAvailable(
        "queueConnection",
        "Queue connection",
        "BullMQ",
        snapshot.queue && snapshot.queue.reason ? plain(snapshot.queue.reason) : "The queue connection could not be confirmed."
      );

  const overall = decideOverall({
    snapshot,
    sites,
    queue,
    lastSuccessAt,
    healthCount,
    schedulerRunning,
    redisReady
  });

  const problems = buildProblems({
    snapshot,
    sites,
    historyKinds,
    queue,
    lastSuccessAt,
    intervalMinutes,
    schedulerRunning,
    redisReady,
    collectedAt,
    siteOf
  });

  const activity = buildActivity({ snapshot, history, queue, siteOf });
  const monitoringActivity = (history || [])
    .map((entry) => {
      const site = siteOf(entry.siteId);
      const label = historyLabel(entry);
      if (!label) return null;
      return {
        at: iso(entry.lastCheckedAt || entry.checkedAt),
        label,
        website: site ? site.name : `Website #${entry.siteId}`,
        websiteUrl: site ? site.url : null,
        detail: plain(entry.reason || entry.error)
      };
    })
    .filter(Boolean)
    .sort((a, b) => Date.parse(b.at || 0) - Date.parse(a.at || 0))
    .slice(0, 12);

  const monitoringBot = flags.monitoringEnabled === true
    ? card("monitoringBot", "Monitoring bot", {
        display: flags.monitoringPermitted === false ? "Blocked" : "On",
        value: flags.monitoringPermitted !== false,
        state: flags.monitoringPermitted === false ? "warning" : "healthy",
        source: "automation flags and control plane",
        freshness: "realtime",
        note: flags.monitoringPermitted === false
          ? "The monitoring switch is on, but the control plane does not permit a fetch."
          : "The switch is on. This does not by itself prove a check just succeeded."
      })
    : card("monitoringBot", "Monitoring bot", {
        display: "Off",
        value: false,
        state: "offline",
        source: "PRODUCTION_MONITORING_ENABLED",
        freshness: "realtime",
        note: "Production monitoring is turned off."
      });

  return {
    collectedAt,
    fromCache: false,
    readOnly: true,
    automationChanged: false,
    headline: overall,
    links: [
      { label: "Websites", href: "/admin/automation-control-center/flow-status" },
      { label: "Controls", href: "/admin/automation-control-center/controls" },
      { label: "Advanced", href: "/admin/automation-control-center/advanced" },
      { label: "Queue", href: "/admin/automation-control-center/queue" },
      { label: "Logs", href: "/admin/automation-control-center/logs" },
      { label: "Official sources", href: "/admin/monitoring" },
      { label: "Monitoring activity", href: "/admin/monitoring/activity" },
      { label: "Diagnostics", href: "/admin/automation-control-center/health" }
    ],
    sections: {
      overall: {
        title: "Overall bot health",
        intro: "A direct reading of the switches, database, Redis, queue, and retained check history. Missing data is not treated as healthy.",
        cards: [
          card("overall", "Overall bot status", {
            display: overall.title,
            value: overall.state,
            state: overall.state,
            source: "combined read-only checks on this refresh",
            freshness: "realtime",
            note: overall.summary
          }),
          monitoringBot,
          card("schedulerSwitch", "Scheduler switch", {
            display: schedulerFlag ? "On" : "Off",
            value: schedulerFlag,
            state: schedulerFlag ? "healthy" : "offline",
            source: "SCHEDULER_ACTIVATION_ENABLED",
            freshness: "realtime",
            note: "The saved switch only. Running status is separate."
          }),
          schedulerRunCard,
          card("worker", "Worker", {
            display: workerDisplay,
            value: queue ? queue.workerCount : null,
            state: workerState,
            source: "BullMQ connected workers",
            freshness: queue ? "realtime" : null,
            note: queue
              ? flags.workerExpected
                ? "Worker processing is turned on."
                : "Worker processing is turned off."
              : "Worker count was not read."
          }),
          processing,
          notificationCard,
          lastSuccessAt
            ? card("lastSuccess", "Last successful activity", {
                display: lastSuccessAt,
                value: lastSuccessAt,
                kind: "time",
                state: "healthy",
                source: "retained check history and successful queue jobs",
                freshness: "historical",
                note: "Newest stored success. A website check time alone is not counted as success."
              })
            : notAvailable(
                "lastSuccess",
                "Last successful activity",
                "check history and queue jobs",
                "No successful check or successful job is stored."
              ),
          card("lastHealthCheck", "Last health check", {
            display: collectedAt,
            value: collectedAt,
            kind: "time",
            state: "unknown",
            source: "this dashboard refresh",
            freshness: "realtime",
            note: "When this page last read status. Refresh does not start the bot."
          })
        ]
      },
      websites: {
        title: "Website monitoring",
        intro: "Registered and enabled websites are not the same as websites being checked, and neither number is a capacity limit.",
        cards: [
          sites
            ? countCard("registered", "Registered websites", sites.length, "unknown", "monitored_sites", "realtime", "Rows in the website registry.")
            : notAvailable("registered", "Registered websites", "monitored_sites", "The website list could not be read. This is not shown as zero."),
          sites
            ? countCard("enabled", "Enabled websites", enabled.length, "unknown", "monitored_sites.is_active", "realtime", "Turned on in the registry. Not all of them are being checked.")
            : notAvailable("enabled", "Enabled websites", "monitored_sites", "The website list could not be read."),
          currentlyMonitored,
          allowedCard,
          sites
            ? countCard("healthySites", "Healthy websites", healthCount("HEALTHY"), healthCount("HEALTHY") ? "healthy" : "unknown", "source governance rules", "realtime", "From registry rules: recently checkable, approved address, and not in failure. Not a new test.")
            : notAvailable("healthySites", "Healthy websites", "monitored_sites", "The website list could not be read."),
          sites
            ? countCard("warningSites", "Warning websites", healthCount("DEGRADED"), healthCount("DEGRADED") ? "warning" : "healthy", "source governance rules", "realtime", "Elevated failures or a missing page selector.")
            : notAvailable("warningSites", "Warning websites", "monitored_sites", "The website list could not be read."),
          sites
            ? countCard("failedSites", "Failed websites", healthCount("ERROR"), healthCount("ERROR") ? "critical" : "healthy", "source governance rules", "realtime", "Marked broken or with repeated failures.")
            : notAvailable("failedSites", "Failed websites", "monitored_sites", "The website list could not be read."),
          sites
            ? countCard("blockedSites", "Blocked websites", healthCount("BLOCKED"), healthCount("BLOCKED") ? "warning" : "healthy", "source governance rules", "realtime", "Blocked by a safety rule or an unapproved address.")
            : notAvailable("blockedSites", "Blocked websites", "monitored_sites", "The website list could not be read."),
          lastSuccessAt
            ? card("lastSuccessfulCheck", "Last successful check", {
                display: lastSuccessAt,
                value: lastSuccessAt,
                kind: "time",
                state: "healthy",
                source: "retained successful checks",
                freshness: "historical",
                note: "Does not use a bare last-checked time unless that check was recorded as successful."
              })
            : notAvailable("lastSuccessfulCheck", "Last successful check", "check history", "No successful check is stored."),
          Number.isFinite(intervalMinutes)
            ? card("interval", "Monitoring interval", {
                display: `${intervalMinutes} minutes`,
                value: intervalMinutes,
                state: "unknown",
                source: "saved scheduler interval",
                freshness: "configured",
                note: intervalNote
              })
            : notAvailable("interval", "Monitoring interval", "scheduler settings", "The saved interval could not be read."),
          loadCard,
          ...capacityCards
        ]
      },
      measuredCapacity: buildMeasuredCapacitySection(snapshot),
      monitoring: {
        title: "Monitoring health",
        intro: "Counts come from retained check history. They are not reset on refresh, and they are not lifetime totals.",
        cards: [...monitoringCards, affectedWebsite],
        activity: monitoringActivity
      },
      worker: {
        title: "Worker and queue",
        intro: "Queue numbers are whatever the queue still retains. Stalled jobs are not reported by this queue.",
        cards: [
          card("workerOnline", "Worker", {
            display: workerDisplay,
            value: queue ? queue.workerCount : null,
            state: workerState,
            source: "BullMQ connected workers",
            freshness: queue ? "realtime" : null,
            note: queue && Number.isInteger(queue.workerCount) ? `${queue.workerCount} connected worker process(es).` : "Worker processes could not be listed."
          }),
          workerActivity,
          queue && Number.isInteger(queue.workerCount)
            ? card("workerProcess", "Worker process", {
                display: queue.workerCount > 0 ? "Running" : "Not running",
                value: queue.workerCount > 0,
                state: queue.workerCount > 0 ? "healthy" : workerState,
                source: "BullMQ worker list",
                freshness: "realtime",
                note: "Connected to the site-check queue. Process names are not shown."
              })
            : notAvailable("workerProcess", "Worker process", "BullMQ worker list", "The worker list could not be read."),
          queueCount("pending", "Pending jobs", "waiting"),
          queueCount("active", "Active jobs", "active"),
          queueCount("completed", "Completed jobs", "completed"),
          queueCount("failedJobs", "Failed jobs", "failed"),
          notAvailable("stalled", "Stalled jobs", "BullMQ job counts", "This queue does not provide a stalled-job total."),
          queueConn,
          redisCard,
          queue && queue.lastJob
            ? card("lastJob", "Last processed job", {
                display: queue.lastJob.summary,
                value: queue.lastJob.finishedOn,
                kind: "time",
                state: queue.lastJob.success ? "healthy" : "warning",
                source: "newest retained finished job",
                freshness: "historical",
                updatedAt: queue.lastJob.finishedOn,
                note: queue.lastJob.website || "Website name was not on the job."
              })
            : notAvailable("lastJob", "Last processed job", "BullMQ retained jobs", "No finished job is retained.")
        ]
      },
      scheduler: {
        title: "Scheduler",
        intro: "Refresh only reads the switch, this process, and the lock. It does not start or stop the scheduler.",
        cards: [
          card("schedulerOn", "Scheduler switch", {
            display: schedulerFlag ? "On" : "Off",
            value: schedulerFlag,
            state: schedulerFlag ? "healthy" : "offline",
            source: "SCHEDULER_ACTIVATION_ENABLED",
            freshness: "realtime",
            note: snapshot.scheduler && snapshot.scheduler.effective
              ? "Live checks are also allowed."
              : "Live checks are not currently allowed. The switch alone does not fetch websites."
          }),
          schedulerRunCard,
          Number.isFinite(intervalMinutes)
            ? card("schedulerInterval", "Configured interval", {
                display: `${intervalMinutes} minutes`,
                value: intervalMinutes,
                state: "unknown",
                source: "saved scheduler interval",
                freshness: "configured",
                note: "The interval the scheduler would use. Not a measured runtime."
              })
            : notAvailable("schedulerInterval", "Configured interval", "scheduler settings", "The saved interval could not be read."),
          notAvailable("schedulerLastRun", "Last run", "scheduler process", "A scheduler run time is not saved. Website check times are shown in Monitoring health instead."),
          notAvailable("schedulerNext", "Next scheduled run", "scheduler process", "The next tick is kept in process memory and is not reliable to calculate from here."),
          notAvailable("schedulerLastSuccess", "Last successful run", "scheduler process", "A successful scheduler run is not stored separately from website checks."),
          schedulerFailureCard(snapshot),
          lock.available
            ? card("schedulerLock", "Scheduler lock", {
                display: lock.held ? "Held" : "Not held",
                value: lock.held === true,
                state: lock.held ? "healthy" : schedulerFlag ? "warning" : "offline",
                source: "Redis scheduler lock",
                freshness: "realtime",
                updatedAt: lock.ownerStartedAt || null,
                note: lock.held
                  ? `Lock is held${lock.ttlSeconds != null ? ` for about ${lock.ttlSeconds}s more` : ""}. The holder is not shown.`
                  : "No process currently holds the scheduler lock."
              })
            : notAvailable("schedulerLock", "Scheduler lock", "Redis scheduler lock", lock.reason ? plain(lock.reason) : "The lock could not be read.")
        ]
      },
      server: {
        title: "Server",
        intro: "One lightweight reading per refresh. CPU percent is not sampled.",
        cards: [
          cpuCard,
          ramCard,
          server.ram
            ? card("ramFree", "Available RAM", {
                display: `${server.ram.freeMb} MB`,
                value: server.ram.freeMb,
                state: "unknown",
                source: "operating system memory",
                freshness: "realtime",
                note: `Of ${server.ram.totalMb} MB.`
              })
            : notAvailable("ramFree", "Available RAM", "operating system memory", "Memory could not be read."),
          diskCard,
          server.disk
            ? card("diskFree", "Available disk space", {
                display: `${server.disk.freeMb} MB`,
                value: server.disk.freeMb,
                state: "unknown",
                source: "disk free space of this project drive",
                freshness: "realtime",
                note: `Of ${server.disk.totalMb} MB on this drive.`
              })
            : notAvailable("diskFree", "Available disk space", "disk free space", "Disk space could not be read."),
          Number.isFinite(server.processRssMb)
            ? card("processMemory", "Node.js process memory", {
                display: `${server.processRssMb} MB`,
                value: server.processRssMb,
                state: "unknown",
                source: "process.memoryUsage",
                freshness: "realtime",
                note: "Memory of this server process only."
              })
            : notAvailable("processMemory", "Node.js process memory", "process memory", "Process memory could not be read."),
          server.osUptimeSec != null
            ? card("uptime", "Server uptime", {
                display: formatDuration(server.osUptimeSec),
                value: server.osUptimeSec,
                state: "unknown",
                source: "operating system uptime",
                freshness: "realtime",
                note: server.processUptimeSec != null ? `This server process has been up ${formatDuration(server.processUptimeSec)}.` : null
              })
            : notAvailable("uptime", "Server uptime", "operating system uptime", "Uptime could not be read."),
          redisCard,
          dbCard
        ]
      },
      problems: {
        title: "Problems and alerts",
        intro: "Only issues found in this reading. Times are from retained records when a record exists.",
        items: problems
      },
      activity: {
        title: "Recent bot activity",
        intro: "Taken from retained check history, queue jobs, and audit events. Nothing here is invented.",
        items: activity
      }
    }
  };
}

function schedulerFailureCard(snapshot) {
  const audit = snapshot.audit && snapshot.audit.available ? snapshot.audit.rows : null;
  if (!audit) {
    return notAvailable("schedulerLastFailure", "Last failure", "automation audit log", "The audit log could not be read.");
  }
  const row = audit.find((item) => item.eventType === "SCHEDULER_FAILURE");
  if (!row) {
    return card("schedulerLastFailure", "Last failure", {
      display: "None recorded",
      value: null,
      state: "healthy",
      source: "automation audit log",
      freshness: "historical",
      note: "No scheduler failure is in the recent audit log."
    });
  }
  return card("schedulerLastFailure", "Last failure", {
    display: plain(row.reason) || "Scheduler failure recorded",
    value: row.reason || null,
    state: "warning",
    kind: "time",
    source: "automation audit log",
    freshness: "historical",
    updatedAt: row.at || null,
    note: row.at ? `Recorded ${row.at}.` : "A scheduler failure is recorded without a time."
  });
}

function decideOverall({ snapshot, sites, queue, lastSuccessAt, healthCount, schedulerRunning, redisReady }) {
  if (!snapshot.database || snapshot.database.available === false || !sites) {
    return {
      state: "unknown",
      title: "Unknown",
      summary: "Required data could not be read, so the bot is not marked healthy."
    };
  }
  if (snapshot.database.ok !== true) {
    return {
      state: "critical",
      title: "Critical",
      summary: "The database is not connected. Website monitoring cannot be confirmed."
    };
  }
  if (!redisReady && !queue) {
    return {
      state: "critical",
      title: "Critical",
      summary: "Redis is not connected. The queue and scheduler lock cannot be checked."
    };
  }
  if (snapshot.flags && snapshot.flags.workerExpected && queue && queue.workerCount === 0) {
    return {
      state: "critical",
      title: "Critical",
      summary: "Worker processing is turned on, but no worker is connected."
    };
  }
  if (snapshot.flags && snapshot.flags.crawlerEffective && !queue) {
    return {
      state: "unknown",
      title: "Unknown",
      summary: "Monitoring is allowed, but the queue could not be read, so this is not marked healthy."
    };
  }
  const failedSites = healthCount ? healthCount("ERROR") : 0;
  const blockedSites = healthCount ? healthCount("BLOCKED") : 0;
  const failedJobs = queue && Number.isFinite(queue.counts.failed) ? queue.counts.failed : 0;
  const historyProblem = Boolean(
    snapshot.history &&
      snapshot.history.available &&
      (snapshot.history.entries || []).some((entry) => {
        const kind = classifyHistoryEntry(entry);
        return kind.failed || kind.blocked || kind.tooLarge || kind.timeout || kind.http;
      })
  );
  const schedulerProblem = snapshot.flags && snapshot.flags.schedulerExpected && !schedulerRunning && snapshot.scheduler && snapshot.scheduler.lock && snapshot.scheduler.lock.available;
  if (failedSites > 0 || blockedSites > 0 || failedJobs > 0 || schedulerProblem || historyProblem) {
    return {
      state: "warning",
      title: "Needs attention",
      summary: "Something in the website list, queue, or scheduler needs a look. Open Problems below."
    };
  }
  if (snapshot.flags && snapshot.flags.dormant) {
    return {
      state: "offline",
      title: "Off",
      summary: "The bot is turned off, so it is not monitoring websites. The database could be read."
    };
  }
  if (!queue || queue.workerCount < 1 || !schedulerRunning || !(snapshot.flags && snapshot.flags.crawlerEffective)) {
    return {
      state: "warning",
      title: "Needs attention",
      summary: "The bot is not fully running. Check the worker, scheduler, and monitoring switch."
    };
  }
  if (!lastSuccessAt && snapshot.history && snapshot.history.available) {
    return {
      state: "warning",
      title: "Needs attention",
      summary: "Monitoring is allowed, but no successful check is stored."
    };
  }
  return {
    state: "healthy",
    title: "Working",
    summary: "The checks this refresh could read look normal. Capacity has not been measured."
  };
}

function buildProblems({ snapshot, sites, historyKinds, queue, lastSuccessAt, intervalMinutes, schedulerRunning, redisReady, collectedAt, siteOf }) {
  const items = [];
  const add = (item) => items.push(item);

  if (snapshot.database && snapshot.database.available && snapshot.database.ok === false) {
    add({
      name: "Database disconnected",
      severity: "critical",
      component: "Database",
      website: null,
      websiteUrl: null,
      firstDetected: null,
      lastDetected: collectedAt,
      message: "The database did not answer a connection check.",
      action: "Check the local database. This page cannot repair it.",
      href: "/admin/automation-control-center/health"
    });
  }
  if (snapshot.redis && snapshot.redis.available && !redisReady) {
    add({
      name: "Redis disconnected",
      severity: "critical",
      component: "Redis",
      website: null,
      websiteUrl: null,
      firstDetected: null,
      lastDetected: collectedAt,
      message: "Redis is not ready, so the queue and scheduler lock may be unreadable.",
      action: "Check that local Redis is running. This page does not reconnect it.",
      href: "/admin/automation-control-center/advanced"
    });
  }
  if (snapshot.flags && snapshot.flags.workerExpected && queue && queue.workerCount === 0) {
    add({
      name: "Worker offline",
      severity: "critical",
      component: "Worker",
      website: null,
      websiteUrl: null,
      firstDetected: null,
      lastDetected: collectedAt,
      message: "Worker processing is turned on, but no worker is connected to the queue.",
      action: "Open Controls to review the worker. This page cannot start it.",
      href: "/admin/automation-control-center/controls"
    });
  } else if (
    queue &&
    queue.workerCount === 0 &&
    snapshot.flags &&
    snapshot.flags.workerEnabled !== true &&
    snapshot.flags.dormant !== true &&
    snapshot.flags.monitoringEnabled === true
  ) {
    add({
      name: "Worker is turned off",
      severity: "offline",
      component: "Worker",
      website: null,
      websiteUrl: null,
      firstDetected: null,
      lastDetected: collectedAt,
      message: "No worker is connected, and worker processing is off.",
      action: "This is expected while the worker switch is off. This page cannot turn it on.",
      href: "/admin/automation-control-center/controls"
    });
  }
  if (snapshot.flags && snapshot.flags.schedulerExpected && !schedulerRunning && snapshot.scheduler && snapshot.scheduler.lock && snapshot.scheduler.lock.available) {
    add({
      name: "Scheduler not running",
      severity: "warning",
      component: "Scheduler",
      website: null,
      websiteUrl: null,
      firstDetected: null,
      lastDetected: collectedAt,
      message: "The scheduler is allowed to run, but no lock is held and this process is not running it.",
      action: "Open Controls to review the scheduler. This page cannot start it.",
      href: "/admin/automation-control-center/controls"
    });
  }
  if (queue && queue.counts.failed > 0) {
    add({
      name: "Queue jobs failed",
      severity: "warning",
      component: "Queue",
      website: queue.lastFailed && queue.lastFailed.website ? queue.lastFailed.website : null,
      websiteUrl: queue.lastFailed ? queue.lastFailed.websiteUrl : null,
      firstDetected: null,
      lastDetected: queue.lastFailed ? queue.lastFailed.finishedOn : collectedAt,
      message: `${queue.counts.failed} failed job(s) are still retained in the queue.`,
      action: "Open the queue page to read them. This page does not retry jobs.",
      href: "/admin/automation-control-center/queue"
    });
  }

  if (historyKinds) {
    const groups = new Map();
    for (const row of historyKinds) {
      const kind = row.kind;
      const keyName = kind.tooLarge
        ? "Response too large"
        : kind.timeout
          ? "Timeout"
          : kind.http
            ? "HTTP error"
            : kind.blocked
              ? "Website blocked"
              : kind.failed
                ? "Monitoring failed"
                : null;
      if (!keyName) continue;
      const site = siteOf(row.entry.siteId);
      const key = `${keyName}:${row.entry.siteId}`;
      const at = iso(row.entry.checkedAt);
      const last = iso(row.entry.lastCheckedAt || row.entry.checkedAt);
      const prev = groups.get(key);
      if (!prev) {
        groups.set(key, {
          name: keyName,
          severity: keyName === "Monitoring failed" ? "critical" : "warning",
          component: "Monitoring",
          website: site ? site.name : `Website #${row.entry.siteId}`,
          websiteUrl: site ? site.url : null,
          firstDetected: at,
          lastDetected: last,
          message: plain(row.entry.error || row.entry.reason) || keyName,
          action: keyName === "Response too large"
            ? "Open Advanced to review the size limit. This page does not change it."
            : "Open Websites or Monitoring activity for this website. This page does not recheck it.",
          href: keyName === "Response too large" ? "/admin/automation-control-center/advanced" : "/admin/automation-control-center/flow-status"
        });
      } else {
        if (at && (!prev.firstDetected || Date.parse(at) < Date.parse(prev.firstDetected))) prev.firstDetected = at;
        if (last && (!prev.lastDetected || Date.parse(last) > Date.parse(prev.lastDetected))) prev.lastDetected = last;
      }
    }
    for (const item of groups.values()) add(item);
  }

  if (snapshot.audit && snapshot.audit.available) {
    const seen = new Set(items.map((item) => item.name));
    for (const row of snapshot.audit.rows) {
      if (row.eventType === "SCHEDULER_FAILURE" && !seen.has("Scheduler error")) {
        seen.add("Scheduler error");
        add({
          name: "Scheduler error",
          severity: "warning",
          component: "Scheduler",
          website: null,
          websiteUrl: null,
          firstDetected: row.at,
          lastDetected: row.at,
          message: plain(row.reason) || "A scheduler failure is in the audit log.",
          action: "Open Logs for the audit event. This page does not restart the scheduler.",
          href: "/admin/automation-control-center/logs"
        });
      }
      if (row.eventType === "WORKER_FAILURE" && !seen.has("Worker error")) {
        seen.add("Worker error");
        add({
          name: "Worker error",
          severity: "warning",
          component: "Worker",
          website: null,
          websiteUrl: null,
          firstDetected: row.at,
          lastDetected: row.at,
          message: plain(row.reason) || "A worker failure is in the audit log.",
          action: "Open Logs. This page does not restart the worker.",
          href: "/admin/automation-control-center/logs"
        });
      }
    }
  }

  const armed = snapshot.flags && (snapshot.flags.schedulerExpected || snapshot.flags.crawlerEffective);
  if (armed && snapshot.history && snapshot.history.available && Number.isFinite(intervalMinutes) && intervalMinutes > 0) {
    const staleMs = intervalMinutes * 3 * 60 * 1000;
    const age = lastSuccessAt ? Date.now() - Date.parse(lastSuccessAt) : Infinity;
    if (!lastSuccessAt || age > staleMs) {
      add({
        name: "No recent successful activity",
        severity: "warning",
        component: "Monitoring",
        website: null,
        websiteUrl: null,
        firstDetected: null,
        lastDetected: lastSuccessAt,
        message: lastSuccessAt
          ? "The newest successful check is older than three configured intervals."
          : "Monitoring is allowed, but no successful check is stored.",
        action: "Open Monitoring activity. This page does not run a check.",
        href: "/admin/monitoring/activity"
      });
    }
  }

  if (sites) {
    for (const row of sites.filter((site) => site.healthStatus === "ERROR" || site.healthStatus === "BLOCKED")) {
      const name = row.healthStatus === "BLOCKED" ? "Website blocked" : "Monitoring failed";
      if (items.some((item) => item.website === row.name && (item.name === name || item.name === "Response too large"))) continue;
      add({
        name,
        severity: row.healthStatus === "ERROR" ? "critical" : "warning",
        component: "Website",
        website: row.name,
        websiteUrl: row.url,
        firstDetected: null,
        lastDetected: row.lastCheckedAt,
        message: plain(row.healthReason || row.lastError) || (row.healthStatus === "BLOCKED" ? "Blocked by website rules." : "Marked failed in the registry."),
        action: "Open Websites for the reason. This page does not recheck it.",
        href: "/admin/automation-control-center/flow-status"
      });
    }
  }

  return items.slice(0, 40);
}

function buildActivity({ snapshot, history, queue, siteOf }) {
  const items = [];
  for (const entry of history || []) {
    const label = historyLabel(entry);
    if (!label) continue;
    const site = siteOf(entry.siteId);
    const started = entry.trigger === "scheduled_check" || entry.trigger === "admin_check";
    if (started && label === "Monitoring Completed") {
      pushActivity(items, {
        at: entry.checkedAt,
        label: "Monitoring Started",
        component: "Monitoring",
        detail: entry.trigger === "admin_check" ? "Started from an admin check record." : "Started from a scheduled check record.",
        website: site && site.name,
        websiteUrl: site && site.url
      });
    }
    pushActivity(items, {
      at: entry.lastCheckedAt || entry.checkedAt,
      label,
      component: "Monitoring",
      detail: entry.reason || entry.error,
      website: site && site.name,
      websiteUrl: site && site.url
    });
  }
  for (const job of (queue && queue.recentJobs) || []) {
    if (job.state === "waiting" || job.state === "delayed") {
      pushActivity(items, {
        at: job.queuedAt,
        label: "Job Added to Queue",
        component: "Queue",
        detail: job.state,
        website: job.website,
        websiteUrl: job.websiteUrl
      });
    } else if (job.state === "completed") {
      pushActivity(items, {
        at: job.finishedOn,
        label: job.success ? "Job Processed" : "Website Check Failed",
        component: "Worker",
        detail: job.summary,
        website: job.website,
        websiteUrl: job.websiteUrl
      });
    } else if (job.state === "failed") {
      pushActivity(items, {
        at: job.finishedOn,
        label: "Worker Error",
        component: "Worker",
        detail: job.summary,
        website: job.website,
        websiteUrl: job.websiteUrl
      });
    }
    if (job.notificationError) {
      pushActivity(items, {
        at: job.finishedOn,
        label: "Notification Error",
        component: "Notifications",
        detail: "A retained job tried to notify and did not record a successful send.",
        website: job.website,
        websiteUrl: job.websiteUrl
      });
    }
  }
  for (const row of (snapshot.audit && snapshot.audit.available ? snapshot.audit.rows : [])) {
    if (row.eventType === "SCHEDULER_FAILURE") {
      pushActivity(items, { at: row.at, label: "Scheduler Error", component: "Scheduler", detail: row.reason });
    } else if (row.eventType === "WORKER_FAILURE") {
      pushActivity(items, { at: row.at, label: "Worker Error", component: "Worker", detail: row.reason });
    } else if (row.eventType === "MONITORING_EXECUTION") {
      pushActivity(items, {
        at: row.at,
        label: row.status && /error|fail/i.test(row.status) ? "Website Check Failed" : "Monitoring Completed",
        component: "Monitoring",
        detail: row.reason || row.result
      });
    }
  }
  for (const row of (snapshot.activityLog && snapshot.activityLog.available ? snapshot.activityLog.rows : [])) {
    const action = String(row.action || "");
    if (action === "run_check") {
      pushActivity(items, { at: row.timestamp, label: "Monitoring Started", component: "Monitoring", detail: "An admin asked for a check. This refresh did not." });
    } else if (action === "run_check_skipped") {
      pushActivity(items, { at: row.timestamp, label: "Check skipped", component: "Monitoring", detail: "A check was requested and skipped because monitoring is off." });
    }
  }
  const seen = new Set();
  return items
    .filter((item) => item.at)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .filter((item) => {
      const key = `${item.label}|${item.at}|${item.website || ""}|${item.detail || ""}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 20);
}

async function loadSites() {
  const db = require("../config/db");
  const {
    buildSourcePolicy,
    deriveSourceHealth,
    evaluateLiveEligibility,
    readLiveAllowlist
  } = require("./updates/sourceGovernancePolicy");
  const allowlist = readLiveAllowlist();
  const [cols] = await db.query(
    `SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'monitored_sites'`
  );
  const names = new Set((cols || []).map((row) => String(row.name)));
  if (!names.size) {
    return { available: false, reason: "monitored_sites table was not found", rows: null, allowlist };
  }
  const col = (name, alias, fallback = "NULL") => (names.has(name) ? `\`${name}\` AS ${alias}` : `${fallback} AS ${alias}`);
  const [rows] = await db.query(
    `SELECT id, name, url,
      ${col("purpose", "purpose")},
      ${col("fail_count", "failCount", "0")},
      ${col("broken", "broken", "0")},
      ${col("is_active", "active", "0")},
      ${col("last_checked_at", "lastCheckedAt")},
      ${col("selector", "selector")}
     FROM monitored_sites
     ORDER BY id ASC`
  );
  const mapped = (rows || []).map((row) => {
    const enabled = row.active === true || Number(row.active) === 1;
    const site = { ...row, active: enabled ? 1 : 0 };
    let policy = null;
    let health = null;
    try {
      policy = buildSourcePolicy(site);
      health = deriveSourceHealth(site, { policy });
    } catch (err) {
      health = { healthStatus: "UNKNOWN", reason: plain(err && err.message), lastError: null };
    }
    let eligibility = { allowed: false, reason: "not_evaluated" };
    try {
      eligibility = evaluateLiveEligibility(site, { allowlist });
    } catch (err) {
      eligibility = { allowed: false, reason: plain(err && err.message) };
    }
    return {
      id: Number(row.id),
      name: plain(row.name, 160) || `Website #${row.id}`,
      url: publicUrl(row.url),
      enabled,
      healthStatus: health && health.healthStatus ? health.healthStatus : "UNKNOWN",
      healthReason: plain(health && (health.reason || health.lastError)),
      lastError: plain(health && health.lastError),
      liveEligible: eligibility.allowed === true,
      lastCheckedAt: iso(row.lastCheckedAt),
      pollIntervalMinutes: policy && Number.isFinite(policy.pollIntervalMinutes) ? policy.pollIntervalMinutes : null
    };
  });
  return { available: true, rows: mapped, allowlist };
}

function readHistory() {
  const { storePath } = require("./updates/sourceCheckHistory");
  const file = storePath();
  try {
    if (!fs.existsSync(file)) return { available: true, entries: [], updatedAt: null };
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const sources = parsed && parsed.sources && typeof parsed.sources === "object" ? parsed.sources : {};
    const entries = [];
    for (const [siteId, list] of Object.entries(sources)) {
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        if (!entry || typeof entry !== "object") continue;
        entries.push({
          siteId: Number(siteId),
          status: plain(entry.status, 40),
          error: plain(entry.error),
          reason: plain(entry.reason),
          checkedAt: iso(entry.checkedAt),
          lastCheckedAt: iso(entry.lastCheckedAt || entry.checkedAt),
          trigger: plain(entry.trigger, 40)
        });
      }
    }
    const stat = fs.statSync(file);
    return { available: true, entries, updatedAt: stat.mtime.toISOString() };
  } catch {
    return { available: false, reason: "check_history_unreadable", entries: null };
  }
}

async function readQueue() {
  const queueModule = require("./queue/siteQueue");
  const compatibility = await withTimeout(queueModule.getQueueCompatibility(), IO_TIMEOUT_MS, "redis_version");
  if (!compatibility.supported) {
    return {
      available: false,
      reason: compatibility.version ? `Redis ${compatibility.version} is below 5` : "Redis version could not be read"
    };
  }
  if (!queueModule.queueConnection || queueModule.queueConnection.status !== "ready") {
    const connectionError = typeof queueModule.getQueueConnectionError === "function" ? queueModule.getQueueConnectionError() : null;
    return { available: false, reason: plain(connectionError) || "Queue connection is not ready" };
  }
  const queue = queueModule.siteCheckQueue;
  const counts = await withTimeout(
    queue.getJobCounts("waiting", "active", "completed", "failed", "delayed"),
    IO_TIMEOUT_MS,
    "job_counts"
  );
  const workers = await withTimeout(queue.getWorkers(), IO_TIMEOUT_MS, "workers").catch(() => null);
  const [completed, failed, waitingJobs] = await Promise.all([
    withTimeout(queue.getJobs(["completed"], 0, 14, false), IO_TIMEOUT_MS, "completed_jobs").catch(() => []),
    withTimeout(queue.getJobs(["failed"], 0, 14, false), IO_TIMEOUT_MS, "failed_jobs").catch(() => []),
    withTimeout(queue.getJobs(["waiting", "delayed"], 0, 4, false), IO_TIMEOUT_MS, "waiting_jobs").catch(() => [])
  ]);
  const mapJob = (job, state) => {
    if (!job) return null;
    const data = job.data && typeof job.data === "object" ? job.data : {};
    const rv = job.returnvalue && typeof job.returnvalue === "object" ? job.returnvalue : {};
    const success = state === "completed" && rv.invalid !== true && rv.skipped !== true;
    const summary = state === "failed"
      ? plain(job.failedReason) || "Job failed"
      : rv.changed
        ? "Change detected"
        : rv.baseline
          ? "Baseline stored"
          : rv.invalid
            ? plain(rv.reason) || "Check failed"
            : "No change";
    return {
      state,
      queuedAt: iso(job.timestamp),
      finishedOn: iso(job.finishedOn || job.processedOn),
      website: plain(data.name, 160),
      websiteUrl: publicUrl(data.url),
      summary,
      success,
      telegramSent: rv.telegramSent === true,
      notificationError: rv.telegramAttempted === true && rv.telegramSent !== true
    };
  };
  const recentJobs = []
    .concat((completed || []).map((job) => mapJob(job, "completed")))
    .concat((failed || []).map((job) => mapJob(job, "failed")))
    .concat((waitingJobs || []).map((job) => mapJob(job, "waiting")))
    .filter(Boolean);
  const finishedJobs = recentJobs.filter((job) => job.state === "completed" || job.state === "failed");
  finishedJobs.sort((a, b) => Date.parse(b.finishedOn || 0) - Date.parse(a.finishedOn || 0));
  const lastJob = finishedJobs[0] || null;
  const lastFailed = finishedJobs.find((job) => job.state === "failed") || null;
  const numeric = (key) => (counts && Number.isFinite(Number(counts[key])) ? Number(counts[key]) : null);
  return {
    available: true,
    counts: {
      waiting: numeric("waiting"),
      active: numeric("active"),
      completed: numeric("completed"),
      failed: numeric("failed"),
      delayed: numeric("delayed")
    },
    workerCount: Array.isArray(workers) ? workers.length : null,
    lastFinishedOn: lastJob ? lastJob.finishedOn : null,
    lastJob,
    lastFailed,
    recentJobs
  };
}

async function readLock() {
  const redisClient = require("../config/redis");
  const { SCHEDULER_LOCK_KEY } = require("./updates/schedulerLeadership");
  if (!redisClient || redisClient.isOpen !== true) {
    return { available: false, held: false, reason: "redis_not_connected" };
  }
  const [owner, ttl] = await Promise.all([
    withTimeout(redisClient.get(SCHEDULER_LOCK_KEY), IO_TIMEOUT_MS, "scheduler_lock"),
    withTimeout(redisClient.ttl(SCHEDULER_LOCK_KEY), IO_TIMEOUT_MS, "scheduler_lock_ttl")
  ]);
  let ownerStartedAt = null;
  if (owner) {
    const parts = String(owner).split(":");
    ownerStartedAt = iso(Number(parts[parts.length - 1]));
  }
  return {
    available: true,
    held: Boolean(owner),
    reason: null,
    ownerStartedAt,
    ttlSeconds: Number.isFinite(Number(ttl)) && Number(ttl) >= 0 ? Number(ttl) : null
  };
}

async function readAudit() {
  const audit = require("../repositories/enterprise/auditEnterprise.repository");
  const result = await withTimeout(audit.listEvents({ page: 1, limit: 40 }), IO_TIMEOUT_MS, "audit");
  const rows = Array.isArray(result && result.data) ? result.data : [];
  return {
    available: true,
    rows: rows.map((row) => {
      const detail = row.detail_json && typeof row.detail_json === "object" ? row.detail_json : {};
      return {
        at: iso(row.created_at),
        eventType: plain(row.event_type, 64),
        status: plain(row.status, 32),
        reason: plain(detail.reason),
        result: plain(detail.result, 64)
      };
    })
  };
}

async function readActivityLog() {
  const { listActivity } = require("./adminActivity.service");
  const result = await listActivity({ page: 1, limit: 40 });
  const rows = Array.isArray(result && result.data) ? result.data : [];
  return {
    available: true,
    rows: rows
      .filter((row) => /^(run_check|run_check_skipped)$/.test(String(row.action || "")))
      .map((row) => ({ action: plain(row.action, 64), timestamp: iso(row.timestamp) }))
  };
}

function readServer() {
  const total = os.totalmem();
  const free = os.freemem();
  const ram = total > 0
    ? {
        totalMb: Math.round(total / (1024 * 1024)),
        freeMb: Math.round(free / (1024 * 1024)),
        usedPct: Math.round(((total - free) / total) * 100)
      }
    : null;
  let disk = null;
  try {
    if (typeof fs.statfsSync === "function") {
      const stats = fs.statfsSync(path.resolve(__dirname, "../.."));
      const block = Number(stats.bsize) || 0;
      const blocks = Number(stats.blocks) || 0;
      const avail = Number(stats.bavail) || 0;
      const totalBytes = blocks * block;
      const freeBytes = avail * block;
      if (totalBytes > 0) {
        disk = {
          totalMb: Math.round(totalBytes / (1024 * 1024)),
          freeMb: Math.round(freeBytes / (1024 * 1024)),
          usedPct: Math.round(((totalBytes - freeBytes) / totalBytes) * 100)
        };
      }
    }
  } catch {
    disk = null;
  }
  const rss = process.memoryUsage().rss;
  return {
    ram,
    disk,
    processRssMb: Number.isFinite(rss) ? Math.round(rss / (1024 * 1024)) : null,
    processUptimeSec: Math.floor(process.uptime()),
    osUptimeSec: Math.floor(os.uptime()),
    cpuReason: process.platform === "win32"
      ? "Windows does not report a CPU load average here, and this page does not sample CPU."
      : "CPU percent is not sampled, so it is not shown as a number."
  };
}

async function collectSnapshot() {
  const flagsApi = require("../config/automationFlags");
  const { getControlPlaneSnapshot } = require("../config/automationControlPlane");
  const flags = flagsApi.getAutomationFlags();
  let plane = null;
  try {
    plane = getControlPlaneSnapshot();
  } catch {
    plane = null;
  }
  let intervalMinutes = null;
  try {
    intervalMinutes = require("./automationControlCenter.service").readConfiguredIntervalMinutes();
  } catch {
    intervalMinutes = null;
  }
  let schedulerProcess = { active: false, timerInstalled: false };
  try {
    schedulerProcess = require("./updates/updateScheduler").getSchedulerRuntimeState();
  } catch {
    schedulerProcess = { active: false, timerInstalled: false };
  }
  const dbHealth = require("../lib/dbHealth");
  const notificationGateway = require("../lib/enterprise/notificationGateway");

  try {
    const redisClient = require("../config/redis");
    if (redisClient && redisClient.isReady !== true && typeof redisClient.ensureRedis === "function") {
      await redisClient.ensureRedis();
    }
  } catch {
    /* status is reported below; connecting must not fail the snapshot */
  }

  const [database, sitesResult, history, queue, lock, audit, activityLog] = await Promise.all([
    dbHealth.isUp(true).then((ok) => ({ available: true, ok: ok === true })).catch(() => ({ available: false, ok: false })),
    loadSites().catch((err) => ({ available: false, reason: plain(err && err.message), rows: null, allowlist: null })),
    Promise.resolve().then(readHistory),
    readQueue().catch((err) => ({ available: false, reason: plain(err && err.message) || "queue_unreadable" })),
    readLock().catch((err) => ({ available: false, held: false, reason: plain(err && err.message) || "lock_unreadable" })),
    readAudit().catch(() => ({ available: false, rows: null })),
    readActivityLog().catch(() => ({ available: false, rows: null }))
  ]);

  let redis = { available: false, ready: false };
  try {
    const redisClient = require("../config/redis");
    redis = { available: true, ready: redisClient && redisClient.isReady === true };
  } catch {
    redis = { available: false, ready: false };
  }

  const channels = notificationGateway.getChannelStatus();
  const telegram = (channels || []).find((row) => row && row.channel === "telegram") || null;
  const recent = queue && queue.available ? queue.recentJobs || [] : [];
  const telegramSentJob = recent.find((job) => job.telegramSent === true);

  return {
    collectedAt: new Date().toISOString(),
    database,
    redis,
    sites: sitesResult,
    allowlist: sitesResult.allowlist || { valid: false, reason: "allowlist_unread" },
    history,
    queue,
    scheduler: {
      flagOn: flags.SCHEDULER_ACTIVATION_ENABLED === true,
      effective: flagsApi.canStartMonitoringScheduler() === true,
      processActive: schedulerProcess.active === true || schedulerProcess.timerInstalled === true,
      intervalMinutes: Number.isFinite(Number(intervalMinutes)) ? Number(intervalMinutes) : null,
      lock
    },
    flags: {
      dormant: flagsApi.isAutomationDormant() === true,
      monitoringEnabled: flags.PRODUCTION_MONITORING_ENABLED === true,
      monitoringPermitted: plane ? plane.monitoringFetchPermitted === true : null,
      workerEnabled: flags.WORKER_ACTIVATION_ENABLED === true,
      workerExpected: flagsApi.canRunAutomationWorkers() === true,
      schedulerExpected: flagsApi.canStartMonitoringScheduler() === true,
      crawlerEffective: flagsApi.canEnqueueLiveCrawlerJobs() === true
    },
    notification: {
      available: true,
      gatewayEnabled: flags.NOTIFICATION_GATEWAY_ENABLED === true,
      telegramEnabled: flags.TELEGRAM_DELIVERY_ENABLED === true && flags.NOTIFICATION_GATEWAY_ENABLED === true,
      configValid: telegram ? telegram.configurationValid === true : false,
      configReason: telegram ? telegram.infrastructureReason : null,
      deliveryVerified: Boolean(telegramSentJob),
      lastDeliveryAt: telegramSentJob ? telegramSentJob.finishedOn : null
    },
    audit,
    activityLog,
    server: readServer(),
    capacity: readCapacityLog(),
    nodeEnv: process.env.NODE_ENV || null
  };
}

function readCapacityLog() {
  try {
    return require("./updates/monitoringCapacityLog").readSamples();
  } catch {
    return { available: false, samples: null, updatedAt: null, reason: "measurement_log_unreadable" };
  }
}

function unavailableReport(message) {
  const collectedAt = new Date().toISOString();
  const blank = buildBotHealthReport({
    collectedAt,
    database: { available: false },
    redis: { available: false },
    sites: { available: false, rows: null },
    allowlist: { valid: false, reason: null },
    history: { available: false, entries: null },
    queue: { available: false, reason: message },
    scheduler: { flagOn: false, effective: false, processActive: false, intervalMinutes: null, lock: { available: false } },
    flags: { dormant: false, crawlerEffective: false },
    notification: { available: false },
    audit: { available: false, rows: null },
    activityLog: { available: false, rows: null },
    server: {}
  });
  blank.loadError = message;
  blank.headline = {
    state: "unknown",
    title: "Unknown",
    summary: message
  };
  return blank;
}

function readBotHealthEnvironment(env = process.env) {
  const nodeEnv = String(env && env.NODE_ENV != null ? env.NODE_ENV : "").trim();
  const normalized = nodeEnv.toLowerCase();
  if (normalized === "development") return { nodeEnv, label: "LOCAL", local: true };
  if (normalized === "production") return { nodeEnv, label: "PRODUCTION", local: false };
  if (normalized === "test") return { nodeEnv, label: "TEST", local: false };
  return { nodeEnv: nodeEnv || null, label: nodeEnv ? nodeEnv.toUpperCase() : "UNKNOWN", local: false };
}

function withEnvironment(report, extra) {
  return { ...report, ...extra, environment: readBotHealthEnvironment() };
}

async function getBotHealth({ fresh = false } = {}) {
  if (!fresh && cache.report && Date.now() - cache.at < CACHE_MS) {
    return withEnvironment(cache.report, { fromCache: true });
  }
  try {
    const snapshot = await collectSnapshot();
    const report = buildBotHealthReport(snapshot);
    cache = { at: Date.now(), report };
    return withEnvironment(report, { fromCache: false });
  } catch (err) {
    const logger = require("../utils/logger");
    logger.warn("bot-health: snapshot failed", { message: err && err.message ? err.message : String(err) });
    return withEnvironment(unavailableReport("Bot health could not be read. Nothing was changed."), { fromCache: false });
  }
}

module.exports = {
  getBotHealth,
  buildBotHealthReport,
  classifyHistoryEntry,
  readBotHealthEnvironment
};
