"use strict";

/**
 * Built-in sample cases for the "Test a rule" panels. Local, synthetic, never fetched.
 * They let an admin see how the saved (or edited, unsaved) rules decide, without touching records.
 */

const EXISTING = Object.freeze([
  Object.freeze({ id: 7, title: "SSC Combined Graduate Level Examination 2026", department: "Staff Selection Commission", exam_name: "Combined Graduate Level", post_name: null, advertisement_no: "CGL-01/2026", cycle_year: 2026, status: "active" }),
  Object.freeze({ id: 8, title: "SSC Combined Higher Secondary Level Examination 2026", department: "Staff Selection Commission", exam_name: "Combined Higher Secondary Level", post_name: null, advertisement_no: "CHSL-02/2026", cycle_year: 2026, status: "active" }),
  Object.freeze({ id: 9, title: "SSC Combined Graduate Level Examination 2025", department: "Staff Selection Commission", exam_name: "Combined Graduate Level", post_name: null, advertisement_no: "CGL-01/2025", cycle_year: 2025, status: "active" })
]);

const IDENTITY_SAMPLES = Object.freeze([
  Object.freeze({
    id: "strong",
    label: "Admit card for an existing recruitment (strong match)",
    incoming: { organization: "SSC", exam_name: "CGL", advertisement_no: "Advt. No. CGL-01/2026", recruitment_year: "2026" },
    candidates: EXISTING
  }),
  Object.freeze({
    id: "conflict",
    label: "Same advertisement number, different year (conflict)",
    incoming: { organization: "Staff Selection Commission", exam_name: "Combined Graduate Level", advertisement_no: "CGL-01/2026", recruitment_year: "2027" },
    candidates: EXISTING
  }),
  Object.freeze({
    id: "missing",
    label: "Only the organization is known (missing evidence)",
    incoming: { organization: "SSC" },
    candidates: EXISTING
  }),
  Object.freeze({
    id: "new",
    label: "A recruitment that does not exist yet",
    incoming: { organization: "SSC", exam_name: "Selection Post Phase XIV", recruitment_year: "2026", advertisement_no: "Phase-XIV/2026" },
    candidates: EXISTING
  })
]);

const STAGE_SAMPLES = Object.freeze([
  Object.freeze({ id: "admit", label: "Admit card notice", title: "Admit Card for CGL Tier-I 2026", url: "https://ssc.gov.in/notices/admit-card-cgl-2026.pdf", text: "Admit Card released for Combined Graduate Level Examination 2026 Tier-I. Exam Date: 12/09/2026.", classifierEventType: "admit_card" }),
  Object.freeze({ id: "final", label: "Final result (not a plain result)", title: "Final Result of CGL 2026", url: "", text: "Final Result of Combined Graduate Level Examination 2026 declared. Final selection list of recommended candidates.", classifierEventType: "final_result" }),
  Object.freeze({ id: "multi", label: "Answer key and result in one notice (ambiguous)", title: "Answer Key and Result of CGL Tier-I 2026", url: "", text: "Final answer keys and result of Tier-I are uploaded.", classifierEventType: "result" }),
  Object.freeze({ id: "corrigendum", label: "Corrigendum extending the last date", title: "Corrigendum: last date extended", url: "", text: "The last date for receipt of online applications has been extended to 15.08.2026.", classifierEventType: "correction" }),
  Object.freeze({ id: "none", label: "No stage words (insufficient evidence)", title: "Important notice", url: "", text: "Candidates are advised to visit the website regularly.", classifierEventType: "unknown" })
]);

module.exports = { IDENTITY_SAMPLES, STAGE_SAMPLES };
