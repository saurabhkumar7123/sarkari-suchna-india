"use strict";

/** Shared URL detector for link lines, markdown, and table cells. */
function isUrlLike(value) {
  return /^(https?:\/\/|www\.|\/)/i.test(String(value || "").trim());
}

module.exports = { isUrlLike };
