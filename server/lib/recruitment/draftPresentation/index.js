"use strict";

/**
 * Draft presentation layer: verified extraction facts → lifecycle-aware, reader-facing
 * Generator draft text. Extraction (templates, rules, AI, matching, evidence) is upstream
 * and is only read; publishing stays a separate human action.
 */

module.exports = {
  ...require("./sectionPlan"),
  ...require("./format"),
  ...require("./presentationModel"),
  ...require("./publisherText"),
  ...require("./templateResult")
};
