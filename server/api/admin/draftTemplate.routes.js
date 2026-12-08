"use strict";

/**
 * Draft Templates admin API is retired.
 * Section text of existing drafts stays in the Generator. Placeholder and stage-merge
 * checks used by Manual Publish stay in lib/recruitment/draftTemplates. No rows are deleted.
 */

const express = require("express");

const router = express.Router();

router.use("/draft-templates", (_req, res) => {
  res.status(410).json({
    success: false,
    retired: true,
    code: "draft_templates_retired",
    message:
      "Draft templates are retired. Edit section text in the Generator. Manual Publish checks are unchanged. Nothing was saved or published."
  });
});

module.exports = router;
