"use strict";

const recruitmentDraftBindingService = require("../../services/recruitmentDraftBinding.service");

async function getRecruitmentDraftBinding(req, res) {
  try {
    const data = await recruitmentDraftBindingService.getBinding(req.params.recruitmentId);
    return res.json({ success: true, data });
  } catch (err) {
    const status = err.statusCode && Number.isInteger(err.statusCode) ? err.statusCode : 500;
    if (status >= 500) console.error("DRAFT BINDING GET ERROR:", err);
    return res.status(status).json({
      success: false,
      ...(err.code && status < 500 ? { code: err.code } : {}),
      message: err.message || "Failed to load draft binding"
    });
  }
}

module.exports = {
  getRecruitmentDraftBinding
};
