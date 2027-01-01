"use strict";

/**
 * Board hub slugs — must match pages.department values.
 * Board listings use department column, not page_tags.
 */

const { DEPARTMENT_CATEGORIES } = require("./jobCategories");

const EXISTING_HUB_COPY = {
  ssc: {
    title: "SSC Government Jobs & Updates 2026 | Sarkari Suchna India",
    description:
      "Browse latest SSC recruitment notifications, exam forms, results, admit cards and answer keys on Sarkari Suchna India.",
    h1: "SSC Jobs",
    sub: "Latest SSC recruitment forms, results, admit cards and exam updates in one place."
  },
  railway: {
    title: "Railway Jobs 2026 | Sarkari Suchna India",
    description:
      "Find latest Railway recruitment, RRB notifications, results and admit card updates on Sarkari Suchna India.",
    h1: "Railway Jobs",
    sub: "Latest Railway and RRB job notifications, results and hall ticket updates."
  },
  upsc: {
    title: "UPSC Jobs & Exams 2026 | Sarkari Suchna India",
    description:
      "Browse UPSC exam notifications, civil services updates, results and admit cards on Sarkari Suchna India.",
    h1: "UPSC Jobs",
    sub: "Latest UPSC recruitment and examination updates."
  },
  bank: {
    title: "Bank Jobs 2026 | Sarkari Suchna India",
    description:
      "Find latest bank recruitment, IBPS, SBI and other banking job notifications on Sarkari Suchna India.",
    h1: "Bank Jobs",
    sub: "Latest bank and IBPS recruitment updates."
  },
  police: {
    title: "Police Jobs 2026 | Sarkari Suchna India",
    description:
      "Browse state and central police recruitment, constable and SI notifications on Sarkari Suchna India.",
    h1: "Police Jobs",
    sub: "Latest police recruitment and constable exam updates."
  },
  teaching: {
    title: "Teaching Jobs 2026 | Sarkari Suchna India",
    description:
      "Find teaching recruitment, TET, lecturer and education department jobs on Sarkari Suchna India.",
    h1: "Teaching Jobs",
    sub: "Latest teaching and education department recruitment updates."
  },
  army: {
    title: "Army Jobs 2026 | Sarkari Suchna India",
    description:
      "Browse Indian Army, Agniveer and armed forces recruitment notifications on Sarkari Suchna India.",
    h1: "Army Jobs",
    sub: "Latest Indian Army and armed forces recruitment updates."
  },
  upsssc: {
    title: "UPSSSC Jobs 2026 | Sarkari Suchna India",
    description:
      "Browse latest UPSSSC recruitment notifications, exam forms, results and admit cards on Sarkari Suchna India.",
    h1: "UPSSSC Jobs",
    sub: "Latest UPSSSC recruitment and examination updates."
  },
  health: {
    title: "Health Department Jobs 2026 | Sarkari Suchna India",
    description:
      "Find health department recruitment, medical officer and staff nurse notifications on Sarkari Suchna India.",
    h1: "Health Jobs",
    sub: "Latest health department and medical recruitment updates."
  }
};

function defaultHubCopy(label) {
  return {
    title: `${label} Jobs 2026 | Sarkari Suchna India`,
    description: `Browse latest ${label} government job notifications, recruitment forms, results and admit card updates on Sarkari Suchna India.`,
    h1: `${label} Jobs`,
    sub: `Latest ${label} recruitment and examination updates.`
  };
}

const BOARD_HUBS = {};
for (const entry of DEPARTMENT_CATEGORIES) {
  const copy = EXISTING_HUB_COPY[entry.slug] || defaultHubCopy(entry.label);
  BOARD_HUBS[entry.slug] = {
    slug: entry.slug,
    label: entry.label,
    title: copy.title,
    description: copy.description,
    h1: copy.h1,
    sub: copy.sub
  };
}

const { LEGACY_DEPARTMENT_ALIASES } = require("./legacyAliases");

const BOARD_SLUG_SET = new Set(Object.keys(BOARD_HUBS));

function normalizeBoardSlug(raw) {
  const lowered = String(raw || "")
    .trim()
    .toLowerCase();
  if (!lowered) return "";
  const spaced = lowered.replace(/-/g, " ").replace(/\s+/g, " ");
  const aliased =
    LEGACY_DEPARTMENT_ALIASES.get(spaced) ||
    LEGACY_DEPARTMENT_ALIASES.get(lowered) ||
    LEGACY_DEPARTMENT_ALIASES.get(spaced.replace(/\s+/g, "-"));
  if (aliased && BOARD_SLUG_SET.has(aliased)) return aliased;
  if (BOARD_SLUG_SET.has(lowered)) return lowered;
  const hyphenated = spaced.replace(/\s+/g, "-");
  if (BOARD_SLUG_SET.has(hyphenated)) return hyphenated;
  return lowered.replace(/\s+/g, " ");
}

function isBoardSlug(slug) {
  return BOARD_SLUG_SET.has(normalizeBoardSlug(slug));
}

function getBoardHub(slug) {
  return BOARD_HUBS[normalizeBoardSlug(slug)] || null;
}

function allBoardHubs() {
  return DEPARTMENT_CATEGORIES.map((entry) => BOARD_HUBS[entry.slug]);
}

module.exports = {
  BOARD_HUBS,
  BOARD_SLUG_SET,
  normalizeBoardSlug,
  isBoardSlug,
  getBoardHub,
  allBoardHubs
};
