"use strict";

/**
 * Template Builder: universal base templates, source profiles, provider-independent
 * extraction preview, field validation and publication gating.
 */

module.exports = {
  ...require("./fieldRegistry"),
  ...require("./templateDefinition"),
  ...require("./fieldValidation"),
  ...require("./aliasExtraction"),
  ...require("./layoutFingerprint"),
  ...require("./templateSelection"),
  ...require("./recruitmentMatch"),
  ...require("./aiAssist"),
  ...require("./templateExtraction"),
  ...require("./publishGate"),
  ...require("./publishChecklist"),
  ...require("./profileSuggestions")
};
