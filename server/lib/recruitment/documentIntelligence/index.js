"use strict";

/**
 * Document intelligence for official recruitment PDFs (live productionRuntime path).
 */

module.exports = {
  ...require("./unicodeText"),
  ...require("./organizationRegistry"),
  ...require("./dates"),
  ...require("./identityExtraction"),
  ...require("./documentClassifier"),
  ...require("./prepass"),
  ...require("./labelledSignals"),
  ...require("./vacancyTables"),
  ...require("./reviewEvidence"),
  ...require("./aiProvider"),
  ...require("./publicTemplates"),
  ...require("./aiSchemas"),
  ...require("./structuredAi"),
  ...require("./grounding"),
  ...require("./factDiff"),
  ...require("./draftRenderer"),
  ...require("./analysisCache"),
  ...require("./durableAnalysisCache"),
  ...require("./draftSources"),
  ...require("./automationDraftDecision"),
  ...require("./canonicalFacts"),
  ...require("./documentPipeline")
};
