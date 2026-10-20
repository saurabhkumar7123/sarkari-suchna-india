"use strict";

/**
 * Extensible recruiting-organization alias registry (English + Hindi).
 *
 * Matching runs on `normalizeUnicodeText` output, uses script-aware word
 * boundaries (JS `\b` does not work for Devanagari) and keeps only the longest
 * overlapping mention, so "Haryana Staff Selection Commission" never also
 * yields SSC.
 *
 * To add an organization append an entry; `names` are full names (any
 * script), `abbreviations` are whole-word tokens, `departmentAliases` are the
 * literal strings that may be stored in `recruitments.department`.
 */

const { normalizeUnicodeText } = require("./unicodeText");

const STATE_NAMES = [
  "uttar pradesh",
  "bihar",
  "rajasthan",
  "madhya pradesh",
  "haryana",
  "punjab",
  "delhi",
  "west bengal",
  "tamil nadu",
  "karnataka",
  "kerala",
  "maharashtra",
  "gujarat",
  "odisha",
  "jharkhand",
  "chhattisgarh",
  "uttarakhand",
  "himachal pradesh",
  "assam",
  "telangana",
  "andhra pradesh"
];

const ORGANIZATION_REGISTRY = Object.freeze(
  [
    {
      key: "ssc",
      displayName: "Staff Selection Commission",
      names: ["staff selection commission", "कर्मचारी चयन आयोग"],
      abbreviations: ["ssc"]
    },
    {
      key: "upsc",
      displayName: "Union Public Service Commission",
      names: ["union public service commission", "संघ लोक सेवा आयोग"],
      abbreviations: ["upsc"]
    },
    {
      key: "uppsc",
      displayName: "Uttar Pradesh Public Service Commission",
      names: [
        "uttar pradesh public service commission",
        "u p public service commission",
        "up public service commission",
        "उत्तर प्रदेश लोक सेवा आयोग"
      ],
      abbreviations: ["uppsc"]
    },
    {
      key: "upsssc",
      displayName: "Uttar Pradesh Subordinate Services Selection Commission",
      names: [
        "uttar pradesh subordinate services selection commission",
        "u p subordinate services selection commission",
        "up subordinate services selection commission",
        "उत्तर प्रदेश अधीनस्थ सेवा चयन आयोग"
      ],
      abbreviations: ["upsssc"]
    },
    {
      key: "rpsc",
      displayName: "Rajasthan Public Service Commission",
      names: ["rajasthan public service commission", "राजस्थान लोक सेवा आयोग"],
      abbreviations: ["rpsc"]
    },
    {
      key: "bpsc",
      displayName: "Bihar Public Service Commission",
      names: ["bihar public service commission", "बिहार लोक सेवा आयोग"],
      abbreviations: ["bpsc"]
    },
    {
      key: "rrb",
      displayName: "Railway Recruitment Board",
      names: ["railway recruitment board", "railway recruitment boards", "रेलवे भर्ती बोर्ड"],
      abbreviations: ["rrb", "rrbs"]
    },
    {
      key: "rrc",
      displayName: "Railway Recruitment Cell",
      names: ["railway recruitment cell", "रेलवे भर्ती प्रकोष्ठ"],
      abbreviations: ["rrc"]
    },
    {
      key: "ibps",
      displayName: "Institute of Banking Personnel Selection",
      names: ["institute of banking personnel selection", "बैंकिंग कार्मिक चयन संस्थान"],
      abbreviations: ["ibps"]
    },
    {
      key: "nta",
      displayName: "National Testing Agency",
      names: ["national testing agency", "राष्ट्रीय परीक्षा एजेंसी"],
      abbreviations: ["nta"]
    },
    {
      key: "upprpb",
      displayName: "Uttar Pradesh Police Recruitment and Promotion Board",
      names: [
        "uttar pradesh police recruitment and promotion board",
        "u p police recruitment and promotion board",
        "up police recruitment and promotion board",
        "उत्तर प्रदेश पुलिस भर्ती एवं प्रोन्नति बोर्ड"
      ],
      abbreviations: ["upprpb", "uppbpb", "uprpb"]
    },
    {
      key: "csbc",
      displayName: "Central Selection Board of Constable, Bihar",
      names: ["central selection board of constable", "केन्द्रीय चयन पर्षद सिपाही भर्ती"],
      abbreviations: ["csbc"]
    },
    {
      key: "bpssc",
      displayName: "Bihar Police Subordinate Services Commission",
      names: ["bihar police subordinate services commission", "बिहार पुलिस अवर सेवा आयोग"],
      abbreviations: ["bpssc"]
    },
    {
      key: "hssc",
      displayName: "Haryana Staff Selection Commission",
      names: ["haryana staff selection commission", "हरियाणा कर्मचारी चयन आयोग"],
      abbreviations: ["hssc"]
    },
    {
      key: "tnusrb",
      displayName: "Tamil Nadu Uniformed Services Recruitment Board",
      names: ["tamil nadu uniformed services recruitment board"],
      abbreviations: ["tnusrb"]
    },
    {
      key: "wbprb",
      displayName: "West Bengal Police Recruitment Board",
      names: ["west bengal police recruitment board"],
      abbreviations: ["wbprb"]
    },
    {
      key: "dsssb",
      displayName: "Delhi Subordinate Services Selection Board",
      names: ["delhi subordinate services selection board"],
      abbreviations: ["dsssb"]
    }
  ].map((entry) => Object.freeze({ ...entry, departmentAliases: buildDepartmentAliases(entry) }))
);

function buildDepartmentAliases(entry) {
  const out = new Set();
  out.add(entry.displayName);
  for (const abbr of entry.abbreviations || []) out.add(abbr.toUpperCase());
  for (const name of entry.names || []) {
    if (/[\u0900-\u097F]/.test(name)) out.add(name);
    else out.add(name.replace(/\b\w/g, (c) => c.toUpperCase()));
  }
  return Object.freeze([...out]);
}

const BOUNDARY_BEFORE = "(?<![\\p{L}\\p{M}\\p{N}])";
const BOUNDARY_AFTER = "(?![\\p{L}\\p{M}\\p{N}])";

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function phrasePattern(phrase) {
  const normalized = normalizeUnicodeText(phrase);
  const body = normalized.split(" ").map(escapeRegex).join("\\s+");
  return new RegExp(`${BOUNDARY_BEFORE}${body}${BOUNDARY_AFTER}`, "gu");
}

const COMPILED = ORGANIZATION_REGISTRY.map((entry) => ({
  key: entry.key,
  patterns: [...(entry.names || []), ...(entry.abbreviations || [])].map(phrasePattern)
}));

const STATE_POLICE_BOARD_PATTERN = new RegExp(
  `${BOUNDARY_BEFORE}(${STATE_NAMES.map((s) => s.split(" ").join("\\s+")).join("|")})\\s+police\\s+recruitment(?:\\s+and\\s+promotion)?\\s+board${BOUNDARY_AFTER}`,
  "gu"
);

// Bare "<State> Police" (e.g. "Rajasthan Police Constable Recruitment").
const STATE_POLICE_PATTERN = new RegExp(
  `${BOUNDARY_BEFORE}(${STATE_NAMES.map((s) => s.split(" ").join("\\s+")).join("|")})\\s+police${BOUNDARY_AFTER}`,
  "gu"
);

// States whose police recruitment is run by a dedicated registry board.
const STATE_POLICE_BOARD_KEYS = Object.freeze({
  "uttar pradesh": "upprpb",
  "west bengal": "wbprb",
  "tamil nadu": "tnusrb"
});

function statePoliceKey(stateName) {
  const state = normalizeUnicodeText(stateName);
  return STATE_POLICE_BOARD_KEYS[state] || `police:${state.replace(/\s+/g, "-")}`;
}

/**
 * @param {string} text raw or normalized text
 * @returns {{ key: string, start: number, end: number, matched: string }[]}
 */
function findOrganizationMentions(text) {
  const normalized = normalizeUnicodeText(text);
  if (!normalized) return [];
  const mentions = [];
  for (const { key, patterns } of COMPILED) {
    for (const pattern of patterns) {
      pattern.lastIndex = 0;
      let m;
      while ((m = pattern.exec(normalized))) {
        mentions.push({ key, start: m.index, end: m.index + m[0].length, matched: m[0] });
      }
    }
  }
  STATE_POLICE_BOARD_PATTERN.lastIndex = 0;
  let pm;
  while ((pm = STATE_POLICE_BOARD_PATTERN.exec(normalized))) {
    const explicit = mentions.some((x) => x.start <= pm.index && x.end >= pm.index + pm[0].length);
    if (!explicit) {
      mentions.push({
        key: statePoliceKey(pm[1]),
        start: pm.index,
        end: pm.index + pm[0].length,
        matched: pm[0]
      });
    }
  }
  STATE_POLICE_PATTERN.lastIndex = 0;
  while ((pm = STATE_POLICE_PATTERN.exec(normalized))) {
    const covered = mentions.some((x) => x.start <= pm.index && x.end >= pm.index + pm[0].length);
    if (!covered) {
      mentions.push({
        key: statePoliceKey(pm[1]),
        start: pm.index,
        end: pm.index + pm[0].length,
        matched: pm[0]
      });
    }
  }
  const kept = mentions.filter(
    (m) =>
      !mentions.some(
        (o) => o !== m && o.start <= m.start && o.end >= m.end && o.end - o.start > m.end - m.start
      )
  );
  kept.sort((a, b) => a.start - b.start);
  return kept;
}

/**
 * Most frequent organization mention (ties → earliest). Null when absent.
 * @param {string} text
 */
function detectOrganization(text) {
  const mentions = findOrganizationMentions(text);
  if (!mentions.length) return null;
  const counts = new Map();
  for (const m of mentions) counts.set(m.key, (counts.get(m.key) || 0) + 1);
  let best = null;
  for (const m of mentions) {
    if (!best || counts.get(m.key) > counts.get(best.key)) best = m;
  }
  return best.key;
}

function getRegistryEntry(key) {
  return ORGANIZATION_REGISTRY.find((entry) => entry.key === key) || null;
}

/**
 * Canonical organization key for a free-form value ("Staff Selection Commission",
 * "SSC", "कर्मचारी चयन आयोग"). Unknown values return their normalized form.
 */
function canonicalizeOrganization(value) {
  if (value == null) return null;
  const normalized = normalizeUnicodeText(value);
  if (!normalized) return null;
  if (getRegistryEntry(normalized)) return normalized;
  if (/^police:[a-z-]+$/.test(String(value).trim())) return String(value).trim();
  const detected = detectOrganization(normalized);
  return detected || normalized;
}

/** Literal department strings to use for SQL lookups of an organization. */
function getOrganizationLookupValues(value) {
  const key = canonicalizeOrganization(value);
  if (!key) return [];
  const entry = getRegistryEntry(key);
  const values = new Set();
  if (value != null && String(value).trim()) values.add(String(value).trim());
  if (entry) {
    for (const alias of entry.departmentAliases) values.add(alias);
    values.add(entry.key);
  } else if (key.startsWith("police:")) {
    const state = key.slice("police:".length).replace(/-/g, " ");
    const title = state.replace(/\b\w/g, (c) => c.toUpperCase());
    values.add(`${title} Police Recruitment Board`);
    values.add(`${title} Police Recruitment and Promotion Board`);
  }
  return [...values];
}

function getOrganizationDisplayName(key) {
  const entry = getRegistryEntry(key);
  if (entry) return entry.displayName;
  if (key && key.startsWith("police:")) {
    const state = key.slice("police:".length).replace(/-/g, " ");
    return `${state.replace(/\b\w/g, (c) => c.toUpperCase())} Police Recruitment Board`;
  }
  return key || null;
}

module.exports = {
  ORGANIZATION_REGISTRY,
  STATE_NAMES,
  findOrganizationMentions,
  detectOrganization,
  canonicalizeOrganization,
  getOrganizationLookupValues,
  getOrganizationDisplayName,
  getRegistryEntry
};
