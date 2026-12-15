"use strict";

/**
 * Read-only Bot Health section for measured scheduled checks.
 * Does not read the live CPU of this request, and does not treat enabled websites as capacity.
 */

const { summarizeCapacity } = require("./monitoringCapacityLog");

const SOURCE = "scheduled monitoring measurement log";

function card(id, label, extra) {
  return {
    id,
    label,
    display: extra.display,
    value: extra.value !== undefined ? extra.value : null,
    state: extra.state,
    kind: extra.kind || "text",
    source: extra.source || SOURCE,
    freshness: extra.freshness || "historical",
    note: extra.note || null
  };
}

function insufficient(id, label, note) {
  return card(id, label, {
    display: "Insufficient Data",
    value: null,
    state: "insufficient",
    note
  });
}

function formatMs(ms) {
  if (!Number.isFinite(ms)) return null;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds >= 10 ? seconds.toFixed(1) : seconds.toFixed(2)} s`;
  const minutes = seconds / 60;
  return `${minutes.toFixed(1)} min`;
}

function formatSpan(ms) {
  if (!Number.isFinite(ms) || ms < 0) return null;
  const hours = ms / (60 * 60 * 1000);
  if (hours < 1) return `${Math.round(ms / 60000)} min`;
  if (hours < 48) return `${hours.toFixed(1)} h`;
  return `${(hours / 24).toFixed(1)} d`;
}

function domainOf(url) {
  try {
    return new URL(String(url || "")).hostname || null;
  } catch {
    return null;
  }
}

function outcomeLabel(outcome) {
  if (outcome === "success") return "Successful";
  if (outcome === "failed") return "Failed";
  if (outcome === "blocked") return "Blocked";
  return "Insufficient Data";
}

function measuredCount(id, label, value, note) {
  if (!Number.isFinite(value)) return insufficient(id, label, note);
  return card(id, label, {
    display: String(value),
    value,
    state: "unknown",
    kind: "count",
    note
  });
}

function durationCard(id, label, ms, samples, noun) {
  const text = formatMs(ms);
  if (text == null) {
    return insufficient(id, label, samples > 0
      ? `${samples} scheduled check(s) were recorded without a ${noun}.`
      : `No ${noun} has been recorded for a scheduled check.`);
  }
  return card(id, label, {
    display: text,
    value: ms,
    state: "unknown",
    kind: "duration",
    note: `Measured from ${samples} scheduled check(s). This is not an estimate.`
  });
}

function buildSiteRows(sites, summary) {
  const byId = new Map((summary.bySite || []).map((row) => [Number(row.siteId), row]));
  return sites.filter((site) => site && site.enabled).map((site) => {
    const stats = byId.get(Number(site.id));
    const domain = domainOf(site.url);
    return {
      siteId: site.id,
      name: site.name || `Website #${site.id}`,
      domain: domain || "Insufficient Data",
      lastCheckAt: stats && stats.lastAt ? stats.lastAt : null,
      lastDuration: stats && formatMs(stats.lastJobMs) ? formatMs(stats.lastJobMs) : "Insufficient Data",
      averageDuration: stats && formatMs(stats.avgJobMs) ? formatMs(stats.avgJobMs) : "Insufficient Data",
      p95Duration: stats && formatMs(stats.p95JobMs) ? formatMs(stats.p95JobMs) : "Insufficient Data",
      status: stats ? outcomeLabel(stats.lastOutcome) : "Insufficient Data",
      samples: stats ? stats.count : 0
    };
  });
}

function buildMeasuredCapacitySection(snapshot) {
  const nodeEnv = String(snapshot && snapshot.nodeEnv != null ? snapshot.nodeEnv : "").trim().toLowerCase();
  const local = nodeEnv === "development" || nodeEnv === "dev";
  const capacity = snapshot && snapshot.capacity ? snapshot.capacity : null;
  const logReady = capacity && capacity.available === true && Array.isArray(capacity.samples);
  const summary = logReady ? summarizeCapacity(capacity.samples, Date.parse(snapshot.collectedAt) || Date.now()) : summarizeCapacity([], Date.now());
  const sites = snapshot && snapshot.sites && snapshot.sites.available && Array.isArray(snapshot.sites.rows) ? snapshot.sites.rows : null;
  const countNote = "Counted from scheduled checks recorded after this measurement was deployed. Not a lifetime total, and not taken from enabled-website status.";
  const hasSamples = logReady && summary.sampleCount > 0;

  const performance = [
    hasSamples
      ? measuredCount("measuredChecks", "Actual checks completed", summary.sampleCount, countNote)
      : insufficient("measuredChecks", "Actual checks completed", logReady ? "No scheduled check has been recorded yet. A zero is not shown, because earlier checks were not measured." : "The measurement log could not be read. This is not shown as zero."),
    hasSamples
      ? card("measuredSuccess", "Successful checks", {
          display: String(summary.success),
          value: summary.success,
          state: summary.success > 0 ? "healthy" : "unknown",
          kind: "count",
          note: countNote
        })
      : insufficient("measuredSuccess", "Successful checks", "Successful checks are not counted until a scheduled check is recorded."),
    hasSamples
      ? card("measuredFailed", "Failed checks", {
          display: String(summary.failed),
          value: summary.failed,
          state: summary.failed > 0 ? "warning" : "healthy",
          kind: "count",
          note: countNote
        })
      : insufficient("measuredFailed", "Failed checks", "Failed checks are not counted until a scheduled check is recorded."),
    hasSamples
      ? card("measuredBlocked", "Blocked checks", {
          display: String(summary.blocked),
          value: summary.blocked,
          state: summary.blocked > 0 ? "warning" : "healthy",
          kind: "count",
          note: "Blocked by the existing robots.txt or source allowlist rules. Blocked sources were not bypassed."
        })
      : insufficient("measuredBlocked", "Blocked checks", "Blocked checks are not counted until a scheduled check is recorded."),
    durationCard("measuredAvgJob", "Average processing time", summary.avgJobMs, summary.jobSamples, "job duration"),
    summary.p95JobMs == null
      ? insufficient("measuredP95Job", "P95 processing time", "P95 is shown only after at least 5 measured job durations. Fewer points are not turned into a percentile.")
      : durationCard("measuredP95Job", "P95 processing time", summary.p95JobMs, summary.jobSamples, "job duration"),
    durationCard("measuredAvgWait", "Average queue wait time", summary.avgWaitMs, summary.waitSamples, "queue wait"),
    durationCard("measuredAvgHttp", "Average HTTP time", summary.avgHttpMs, summary.httpSamples, "HTTP duration"),
    durationCard("measuredAvgParse", "Average response processing time", summary.avgParseMs, summary.parseSamples, "parse duration")
  ];

  const serverLoad = [
    summary.cpuMedian == null
      ? insufficient("measuredCpu", "CPU usage", "CPU is recorded on Linux while a scheduled check runs. This page does not sample CPU on refresh, and a Windows reading is not used.")
      : card("measuredCpu", "CPU usage", {
          display: `${summary.cpuMedian}%`,
          value: summary.cpuMedian,
          state: summary.cpuMedian >= 90 ? "under_pressure" : "unknown",
          note: `Median CPU during ${summary.cpuSamples} scheduled check(s). Measured on the worker host, not on this page refresh.`
        }),
    summary.ramMedianMb == null
      ? insufficient("measuredRam", "Available RAM", "Available RAM is recorded on Linux while a scheduled check runs. The memory reading at page refresh is not substituted.")
      : card("measuredRam", "Available RAM", {
          display: `${summary.ramMedianMb} MB`,
          value: summary.ramMedianMb,
          state: "unknown",
          note: `Median available RAM during ${summary.ramSamples} scheduled check(s).`
        }),
    summary.swapUsedMb == null
      ? insufficient("measuredSwap", "Used swap", "Swap was not recorded during a scheduled check.")
      : card("measuredSwap", "Used swap", {
          display: `${summary.swapUsedMb} MB`,
          value: summary.swapUsedMb,
          state: summary.swapUsedMb > 0 ? "warning" : "healthy",
          note: "Used swap on the newest scheduled check that recorded it."
        }),
    summary.activeJobs == null
      ? insufficient("measuredActiveJobs", "Worker active jobs", "Active jobs were not recorded during a scheduled check.")
      : card("measuredActiveJobs", "Worker active jobs", {
          display: String(summary.activeJobs),
          value: summary.activeJobs,
          state: "unknown",
          kind: "count",
          note: summary.workerConcurrency
            ? `Newest recorded check. Configured concurrency is ${summary.workerConcurrency} and was not changed.`
            : "Newest recorded check. Configured concurrency was not recorded."
        }),
    summary.waitingJobs == null
      ? insufficient("measuredWaitingJobs", "Queue waiting jobs", "Waiting jobs were not recorded during a scheduled check.")
      : card("measuredWaitingJobs", "Queue waiting jobs", {
          display: String(summary.waitingJobs),
          value: summary.waitingJobs,
          state: summary.waitingJobs > 0 ? "warning" : "healthy",
          kind: "count",
          note: "Jobs still waiting when the newest recorded scheduled check finished."
        })
  ];

  const statusDisplay = summary.status === "healthy"
    ? "Healthy"
    : summary.status === "under_pressure"
      ? "Under Pressure"
      : "Insufficient Data";
  const spareDisplay = summary.spare === "yes" ? "Yes" : summary.spare === "no" ? "No" : "Insufficient Data";

  const assessment = [
    summary.perHour == null
      ? insufficient("measuredPerHour", "Measured checks per hour", "Shown only when at least two scheduled checks span one hour or more. The rate is not extrapolated from a shorter window.")
      : card("measuredPerHour", "Measured checks per hour", {
          display: String(summary.perHour),
          value: summary.perHour,
          state: "unknown",
          note: `Measured average from the first to the last recorded check (${formatSpan(summary.spanMs)}). Not a peak hour and not a synthetic benchmark.`
        }),
    summary.perDay == null
      ? insufficient("measuredPerDay", "Measured checks per day", "Shown only when recorded scheduled checks span at least 24 hours. The hourly figure is not multiplied by 24.")
      : card("measuredPerDay", "Measured checks per day", {
          display: String(summary.perDay),
          value: summary.perDay,
          state: "unknown",
          note: `Measured average across ${formatSpan(summary.spanMs)}. Not an estimate from the hourly rate.`
        }),
    hasSamples
      ? card("measuredWorkload", "Current workload", {
          display: `${summary.sampleCount} scheduled checks${formatSpan(summary.spanMs) ? ` in ${formatSpan(summary.spanMs)}` : ""}`,
          value: summary.sampleCount,
          state: "unknown",
          note: sites
            ? `${sites.filter((site) => site.enabled).length} enabled sources are configured. That count is not a capacity measurement.`
            : "The enabled-source list could not be read. The check count above is still only the recorded sample."
        })
      : insufficient("measuredWorkload", "Current workload", "Workload is the recorded scheduled checks, not the number of enabled websites."),
    card("measuredSpare", "Worker spare capacity", {
      display: spareDisplay,
      value: summary.spare === "insufficient" ? null : summary.spare === "yes",
      state: summary.spare === "yes" ? "healthy" : summary.spare === "no" ? "under_pressure" : "insufficient",
      note: summary.spare === "yes"
        ? "During recorded checks the queue was keeping up and CPU P95 stayed under 80%. This does not estimate how many more websites would fit."
        : summary.spare === "no"
          ? "Recorded checks showed long queue wait, a saturated worker, or CPU P95 at or above 80%."
          : "Spare capacity is stated only when both queue wait and Linux CPU were measured across enough scheduled checks."
    }),
    card("measuredCapacityStatus", "Capacity status", {
      display: statusDisplay,
      value: summary.status === "insufficient" ? null : summary.status,
      state: summary.status === "healthy" ? "healthy" : summary.status === "under_pressure" ? "under_pressure" : "insufficient",
      note: summary.statusReason
    })
  ];

  const period = !hasSamples
    ? "Measurement period: Insufficient Data. Last measurement update: no scheduled check is recorded yet."
    : `Measurement period: ${summary.periodStart} to ${summary.periodEnd} (${formatSpan(summary.spanMs) || "0 min"}, measured). Last measurement update: ${capacity.updatedAt || summary.periodEnd}.`;

  const intro = [
    local ? "This process is not production. Figures on this server are not production evidence." : null,
    "These figures come only from scheduled checks the worker already performed. No benchmark job was added, and website request behavior was not changed.",
    period,
    "Retains the newest 2000 scheduled checks from the last 14 days."
  ].filter(Boolean).join(" ");

  return {
    title: "Real monitoring performance",
    intro,
    measured: true,
    productionEvidence: !local && hasSamples,
    groups: [
      { id: "performance", title: "Measured check performance", cards: performance },
      { id: "serverLoad", title: "Server load during monitoring", cards: serverLoad },
      { id: "assessment", title: "Actual capacity assessment", cards: assessment }
    ],
    sites: {
      title: "Website-wise performance",
      intro: sites
        ? "Each enabled source is listed separately. Durations and status come from recorded scheduled checks. A source with no recorded check stays Insufficient Data."
        : "The website list could not be read, so per-source rows are not shown as an empty success.",
      rows: sites ? buildSiteRows(sites, summary) : null
    }
  };
}

module.exports = { buildMeasuredCapacitySection, formatMs };
