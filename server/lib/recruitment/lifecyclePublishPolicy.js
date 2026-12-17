"use strict";

/**
 * Event-type publish policy — advisory only; never publishes.
 *
 * PRODUCT FREEZE:
 * ONE RECRUITMENT → ONE CANONICAL PUBLIC PAGE (pages.slug).
 * Admit Card / Answer Key / Result / Other MUST update that page.
 * Dedicated status pages are NEVER the default target.
 *
 * LIVE PATH RULE:
 * resolvePublishPolicy() NEVER returns DEDICATED_STATUS_PAGE.
 * That enum value is retired from the operator path and retained only
 * so older stored/advisory reads do not crash.
 */

const {
  normalizeEventType,
  isAnnouncementEvent,
  isDownstreamEvent
} = require("./lifecycleSafety");

const PUBLISH_TARGETS = Object.freeze({
  NEW_VACANCY_PAGE: "new_vacancy_page",
  UPDATE_EXISTING_VACANCY_PAGE: "update_existing_vacancy_page",
  /** @deprecated Kept for backward-compat reads only — never returned as default. */
  DEDICATED_STATUS_PAGE: "dedicated_status_page",
  HUMAN_DECISION: "human_decision"
});

const STATUS_BY_EVENT = Object.freeze({
  notification: "latest job",
  short_notification: "latest job",
  correction: "latest job",
  exam_date: "latest job",
  admit_card: "admit card",
  answer_key: "answer key",
  result: "result",
  final_result: "result",
  objection: "answer key",
  city_intimation: "admit card",
  dv: "document",
  medical: "document",
  joining: "document",
  unknown: null
});

function resolvePublishPolicy(eventType) {
  const type = normalizeEventType(eventType);

  if (isAnnouncementEvent(type)) {
    return Object.freeze({
      eventType: type,
      target: PUBLISH_TARGETS.NEW_VACANCY_PAGE,
      suggestedStatus: STATUS_BY_EVENT[type],
      alsoUpdateParentLinks: false,
      autoPublish: false,
      humanChoosesTarget: true,
      oneCanonicalPage: true,
      dedicatedStatusPageAllowed: false,
      note:
        "First Notification/new-vacancy publish may CREATE the single canonical public page. Later stages must UPDATE it."
    });
  }

  if (isDownstreamEvent(type) || type === "correction" || type === "exam_date") {
    return Object.freeze({
      eventType: type,
      target: PUBLISH_TARGETS.UPDATE_EXISTING_VACANCY_PAGE,
      suggestedStatus: STATUS_BY_EVENT[type] || "document",
      alsoUpdateParentLinks: true,
      autoPublish: false,
      humanChoosesTarget: true,
      oneCanonicalPage: true,
      dedicatedStatusPageAllowed: false,
      note:
        "When this recruitment already has its canonical page, update that page (same pages.slug). When it has none, Manual Publish of this stage creates that one page. Do not create a second page."
    });
  }

  return Object.freeze({
    eventType: type,
    target: PUBLISH_TARGETS.HUMAN_DECISION,
    suggestedStatus: null,
    alsoUpdateParentLinks: false,
    autoPublish: false,
    humanChoosesTarget: true,
    oneCanonicalPage: true,
    dedicatedStatusPageAllowed: false,
    note: "Unknown event — human decides; still one Recruitment → one canonical page."
  });
}

/** True only for the retired enum token — never a live publish target. */
function isDedicatedStatusPageTarget(target) {
  return String(target || "") === PUBLISH_TARGETS.DEDICATED_STATUS_PAGE;
}

module.exports = {
  PUBLISH_TARGETS,
  STATUS_BY_EVENT,
  resolvePublishPolicy,
  isDedicatedStatusPageTarget
};
