"use strict";

const { buildDiagnosticsReport, reportToCsv, healthScore, countChecks } = require("./report");
const { classifyPage, analyzePage, KIND_LABELS } = require("./analyze");
const { extractHtmlSignals } = require("./htmlSignals");
const { inspectSearchConsoleConfig, querySearchConsole, createServiceAccountJwt } = require("./searchConsole");
const { probeUrls } = require("./httpProbe");

module.exports = {
  KIND_LABELS,
  classifyPage,
  analyzePage,
  extractHtmlSignals,
  buildDiagnosticsReport,
  reportToCsv,
  healthScore,
  countChecks,
  inspectSearchConsoleConfig,
  querySearchConsole,
  createServiceAccountJwt,
  probeUrls
};
