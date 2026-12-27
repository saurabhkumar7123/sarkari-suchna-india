"use strict";

/**
 * Structured normalize + field-level merge for Generator publisher documents.
 *
 * Raw PDF/extracted text is NEVER treated as publish content.
 * Existing published page is the merge base. Blind whole-page replace is forbidden.
 * REMOVE is never automatic — only when explicitly opted in (human-approved).
 * A later stage never adds a permanent stage section (see STAGE_DETAIL_IDENTITIES), a known link is
 * never listed twice, a published link is never replaced by another URL under its label, and a
 * placeholder ("not extracted") never replaces or adds a value.
 *
 * Shared by AI (productionRuntime.persistDraft) and Manual
 * (createManualRecruitmentUpdate) paths via mergePublisherSectionText.
 */

const {
  applyCanonicalPublisherFormat,
  canonicalSectionTitle,
  normalizeKeyValueLine,
  normalizeLinksBody,
  normalizeFaqBody,
  normalizePublisherSection
} = require("../../../utils/canonicalPublisherFormat");
const {
  parseLinkLines,
  formatLinksForPublisher
} = require("../../generatorIntelligence/linkClassification");
const { isDownstreamEvent } = require("../lifecycleSafety");
const { assessExtractionConfidence, ADVISORY_STATUS } = require("./extractionQualityGate");
const dateFactLabels = require("../dateFactLabels");

const FIELD_ACTIONS = Object.freeze({
  ADD: "ADD",
  UPDATE: "UPDATE",
  KEEP: "KEEP",
  REMOVE: "REMOVE",
  NO_CHANGE: "NO_CHANGE",
  /** Same fact under an older / newer label with a different value: both rows kept for a human. */
  CONFLICT: "CONFLICT"
});

/**
 * Important Dates labels that name the same lifecycle date, from the shared label table
 * (lib/recruitment/dateFactLabels.js). Ambiguous labels (bare "Last Date", "Release Date",
 * "Result") are not in any group and match only by their exact text.
 */
const DATE_LABEL_ALIASES = dateFactLabels.mergeAliasGroups();

/** Sections allowed on event-specific UPDATE packages (unrelated sections stripped). */
const EVENT_UPDATE_ALLOWLIST = Object.freeze({
  admit_card: Object.freeze([
    "short_information",
    "admit_card",
    "important_dates",
    "important_links",
    "important_instructions"
  ]),
  city_intimation: Object.freeze([
    "short_information",
    "admit_card",
    "important_dates",
    "important_links",
    "important_instructions"
  ]),
  exam_date: Object.freeze([
    "short_information",
    "important_dates",
    "important_links",
    "important_instructions"
  ]),
  answer_key: Object.freeze([
    "short_information",
    "answer_key",
    "important_dates",
    "important_links",
    "important_instructions"
  ]),
  objection: Object.freeze([
    "short_information",
    "answer_key",
    "important_dates",
    "important_links",
    "important_instructions"
  ]),
  result: Object.freeze([
    "short_information",
    "result",
    "important_dates",
    "important_links",
    "important_instructions"
  ]),
  final_result: Object.freeze([
    "short_information",
    "result",
    "important_dates",
    "important_links",
    "important_instructions"
  ]),
  // Corrigendum / date extension may legitimately change any recruitment fact.
  correction: Object.freeze([
    "short_information",
    "important_dates",
    "application_fee",
    "age_limit",
    "vacancy",
    "eligibility",
    "physical_standard",
    "selection_process",
    "salary",
    "exam_pattern",
    "how_to_apply",
    "important_links",
    "important_instructions"
  ])
});

/** Preferred Generator titles when adding a section that did not exist. */
const IDENTITY_DISPLAY_TITLE = Object.freeze({
  short_information: "Short Information",
  important_dates: "Important Dates",
  application_fee: "Application Fee",
  age_limit: "Age Limit",
  vacancy: "Vacancy Details",
  eligibility: "Eligibility",
  physical_standard: "Physical Standard / PET",
  selection_process: "Selection Process",
  important_links: "Important Links",
  faq: "Important Questions",
  admit_card: "Admit Card Details",
  answer_key: "Answer Key Details",
  result: "Result Details",
  important_instructions: "Important Instructions",
  how_to_apply: "How To Apply",
  salary: "Salary",
  helpline: "Helpline",
  exam_pattern: "Exam Pattern",
  syllabus: "Syllabus"
});

const FIELD_MERGE_KINDS = new Set(["dates", "links", "fee", "age", "faq"]);

/**
 * Stage detail sections (Admit Card / Answer Key / Result Details) are never added to a canonical
 * page that does not already have them: their rows are merged into Important Dates, Important Links
 * and Important Instructions instead. A page that already has such a section keeps it.
 */
const STAGE_DETAIL_IDENTITIES = Object.freeze(["admit_card", "answer_key", "result"]);

/** Renderer / stub wording for "no value": never merged as a fact and never replaces a value. */
const PLACEHOLDER_VALUE_RE = /^(?:not extracted automatically\b|not mentioned in the source document\b|[-—–]+$)/i;

function isPlaceholderValue(value) {
  return PLACEHOLDER_VALUE_RE.test(String(value == null ? "" : value).trim());
}

/** A whole line whose value (after an optional "Label :" / "Label =") is a placeholder. */
function isPlaceholderLine(line) {
  const t = String(line || "").trim();
  if (!t) return true;
  const m = t.match(/^[^:=]{1,120}?\s*[:=]\s*(.*)$/);
  return isPlaceholderValue(m ? m[1] : t);
}

/** Same official link regardless of scheme, "www.", trailing slash or fragment. */
function linkUrlKey(url) {
  return String(url || "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\/(?:www\.)?/, "")
    .replace(/#.*$/, "")
    .replace(/\/+$/, "");
}

function normalizeEventType(eventType) {
  return String(eventType || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "_");
}

function sectionIdentityKey(title) {
  const raw = canonicalSectionTitle(String(title || ""))
    .replace(/\|\s*table\s*$/i, "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
  if (!raw) return "unknown";
  if (raw === "short information" || raw === "short info") return "short_information";
  if (raw === "important dates" || raw === "important date") return "important_dates";
  if (raw === "application fee" || raw === "application fees") return "application_fee";
  if (raw === "age limit" || raw === "age limits") return "age_limit";
  if (raw === "vacancy" || raw === "vacancy details") return "vacancy";
  if (raw === "eligibility" || raw === "eligibility criteria") return "eligibility";
  if (/physical standard|^\s*pet\s*$|pst|pmt|physical efficiency/i.test(raw)) {
    return "physical_standard";
  }
  if (raw === "selection process" || raw === "mode of selection") return "selection_process";
  if (raw === "important links" || raw === "important link") return "important_links";
  if (raw === "important questions" || raw === "faq") return "faq";
  if (raw === "admit card" || raw === "admit card details") return "admit_card";
  if (raw === "answer key" || raw === "answer key details") return "answer_key";
  if (raw === "result" || raw === "result details" || raw === "final result") return "result";
  if (raw === "important instructions" || raw === "general instructions") {
    return "important_instructions";
  }
  if (raw === "how to apply" || raw === "how to fill form") return "how_to_apply";
  if (raw === "salary" || raw === "pay scale") return "salary";
  if (raw === "helpline" || raw === "help line" || raw === "help desk") return "helpline";
  if (raw === "exam pattern") return "exam_pattern";
  if (raw === "syllabus") return "syllabus";
  return raw.replace(/\s+/g, "_");
}

function sectionKindFromIdentity(identity) {
  if (identity === "important_dates") return "dates";
  if (identity === "important_links") return "links";
  if (identity === "application_fee") return "fee";
  if (identity === "age_limit") return "age";
  if (identity === "faq") return "faq";
  if (identity === "vacancy") return "vacancy";
  if (identity === "short_information") return "short";
  return "other";
}

function preferDisplayTitle(identity, existingTitle, updateTitle) {
  if (existingTitle && String(existingTitle).trim()) {
    return String(existingTitle).trim();
  }
  if (IDENTITY_DISPLAY_TITLE[identity]) return IDENTITY_DISPLAY_TITLE[identity];
  if (updateTitle) return canonicalSectionTitle(updateTitle);
  return IDENTITY_DISPLAY_TITLE[identity] || "Short Information";
}

function labelKey(label) {
  return String(label || "")
    .toLowerCase()
    .replace(/[^a-z0-9\u0900-\u097f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const DATE_FACT_BY_LABEL_KEY = new Map(
  Object.entries(DATE_LABEL_ALIASES).flatMap(([fact, labels]) => labels.map((l) => [labelKey(l), fact]))
);

const MONTH_NUMBER = new Map(
  ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"].flatMap(
    (name, i) => [
      [name, i + 1],
      [name.slice(0, 3), i + 1]
    ]
  )
);
MONTH_NUMBER.set("sept", 9);

// dd.mm.yyyy | dd/mm/yy | 15 July 2026 / 15-Jul-2026 | July 15, 2026
const DATE_TOKEN_RE =
  /\b(\d{1,2})[./-](\d{1,2})[./-](\d{4}|\d{2})(?!\d)(?![./-]\d)|\b(\d{1,2})(?:st|nd|rd|th)?[\s-]+([A-Za-z]{3,9})\.?,?[\s-]+(\d{4})\b|\b([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/g;
// 11:59 PM | 11.59 p.m. | 23:59
const TIME_TOKEN_RE = /\b(\d{1,2})[:.](\d{2})\s*([ap])\.?\s?m\b\.?|\b(\d{1,2}):(\d{2})\b/gi;

function isoFromDateMatch(d1, m1, y1, d2, monthName, y2, monthName2, d3, y3) {
  const day = Number(d1 || d2 || d3);
  const month = d1 ? Number(m1) : MONTH_NUMBER.get(String(monthName || monthName2).toLowerCase());
  let year = y1 || y2 || y3;
  if (year && year.length === 2) year = `20${year}`;
  if (!month || month > 12 || day < 1 || day > 31) return null;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Index of the first calendar date written in `text`, or -1. */
function firstDateIndex(text) {
  const re = new RegExp(DATE_TOKEN_RE.source, "g");
  let m;
  while ((m = re.exec(String(text || ""))) !== null) {
    if (isoFromDateMatch(...m.slice(1, 10))) return m.index;
  }
  return -1;
}

/** Calendar dates (ISO) written in `text`, in order. */
function isoDatesIn(text) {
  const out = [];
  String(text || "").replace(DATE_TOKEN_RE, (match, ...g) => {
    const iso = isoFromDateMatch(...g.slice(0, 9));
    if (iso) out.push(iso);
    return match;
  });
  return out;
}

/**
 * Value for "same fact, same value" checks: 15.10.2026, 15-10-2026, 15/10/26, 15 October 2026 and
 * October 15, 2026 compare equal; 11:59 PM and 23:59 compare equal. A time is kept, so a date with
 * a time and the same date without one still differ.
 */
function dateComparable(value) {
  return String(value || "")
    .replace(DATE_TOKEN_RE, (match, ...g) => {
      const iso = isoFromDateMatch(...g.slice(0, 9));
      return iso ? ` ${iso} ` : match;
    })
    .replace(TIME_TOKEN_RE, (match, h12, m12, ap, h24, m24) => {
      if (h12 != null) {
        const h = Number(h12);
        if (h < 1 || h > 12 || Number(m12) > 59) return match;
        const hour = (h % 12) + (String(ap).toLowerCase() === "p" ? 12 : 0);
        return ` ${String(hour).padStart(2, "0")} ${m12} `;
      }
      if (Number(h24) > 23 || Number(m24) > 59) return match;
      return ` ${String(Number(h24)).padStart(2, "0")} ${m24} `;
    })
    .toLowerCase()
    .replace(/[^a-z0-9\u0900-\u097f-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Existing Important Dates rows holding the same lifecycle date as `row` under another label.
 * @returns {{ fact: string, rows: object[] } | null}
 */
/** Lifecycle date fact (DATE_LABEL_ALIASES key) named by an Important Dates label, or null. */
function dateFactForLabel(label) {
  return dateFactLabels.dateFactForLabel(label);
}

/** A label that may name the admit-card or the answer-key date ("Release Date"). */
function isCrossStageAmbiguousLabel(label) {
  if (!label) return false;
  const cls = dateFactLabels.classifyDateLabel(label);
  return cls.confidence === "ambiguous" && dateFactLabels.STAGE_RELEASE_FIELDS.every((f) => cls.candidates.includes(f));
}

function equivalentDateRows(row, order, byKey) {
  const fact = row.label ? DATE_FACT_BY_LABEL_KEY.get(row.key) : null;
  if (!fact) return null;
  const rows = order.map((k) => byKey.get(k)).filter((r) => r && r.label && DATE_FACT_BY_LABEL_KEY.get(r.key) === fact);
  return rows.length ? { fact, rows } : null;
}

function parsePublisherDocument(text) {
  const raw = String(text || "").replace(/\r\n/g, "\n");
  const SECTION_RE = /\[Section:\s*([^\]]+)\]/gi;
  const indices = [];
  let match;
  const re = new RegExp(SECTION_RE.source, "gi");
  while ((match = re.exec(raw)) !== null) {
    indices.push({
      title: match[1].trim(),
      start: match.index,
      end: match.index + match[0].length
    });
  }
  const order = [];
  const map = new Map();
  for (let i = 0; i < indices.length; i += 1) {
    const bodyStart = indices[i].end;
    const bodyEnd = i + 1 < indices.length ? indices[i + 1].start : raw.length;
    const title = indices[i].title;
    const body = raw.slice(bodyStart, bodyEnd).trim();
    const identity = sectionIdentityKey(title);
    if (!map.has(identity)) order.push(identity);
    const normalized = normalizePublisherSection(title, body);
    // Keep the page's original section title spelling (e.g. Vacancy Details vs Vacancy).
    const displayTitle = preferDisplayTitle(identity, title, normalized.title);
    map.set(identity, {
      identity,
      title: displayTitle,
      body: normalized.body,
      kind: sectionKindFromIdentity(identity)
    });
  }
  return { order, map, hasSections: order.length > 0 };
}

function serializePublisherDocument(order, map) {
  return order
    .map((identity) => {
      const row = map.get(identity);
      if (!row || !String(row.body || "").trim()) return null;
      return `[Section: ${row.title}]\n${String(row.body).trim()}`;
    })
    .filter(Boolean)
    .join("\n\n");
}

function isPipeTableRow(line) {
  return String(line).includes("|") && String(line).split("|").filter((x) => x.trim()).length >= 2;
}

function isTimeColonFirst(line) {
  return /^[^:]*\d:\d/.test(String(line));
}

function parseKvRows(body) {
  const rows = [];
  for (const line of String(body || "").split("\n")) {
    const t = line.trim();
    if (!t) continue;
    const normalized = normalizeKeyValueLine(t);
    // A table row's or a time's colon ("| 15 July 2026 (11:59 PM)", "at 10:00 AM") is not a label separator.
    const pipeCellColon = isPipeTableRow(normalized) && normalized.indexOf("|") < normalized.indexOf(":");
    const m = pipeCellColon || isTimeColonFirst(normalized)
      ? null
      : normalized.match(/^([^:=\n]{1,120}?)\s*:\s+(.+)$/) || normalized.match(/^([^:=\n]{1,120}?)\s*:\s*(.+)$/);
    if (m && m[1].trim() && m[2].trim()) {
      rows.push({
        label: m[1].trim(),
        value: m[2].trim(),
        key: labelKey(m[1]),
        raw: `${m[1].trim()} : ${m[2].trim()}`
      });
    } else {
      rows.push({
        label: null,
        value: normalized,
        key: `anon:${labelKey(normalized)}`,
        raw: normalized
      });
    }
  }
  return rows;
}

function formatKvRows(rows) {
  return rows.map((r) => r.raw).join("\n");
}

function parseLinkRows(body) {
  const rows = [];
  for (const line of String(body || "").split("\n")) {
    const t = line.trim();
    if (!t) continue;
    const parsedRows = parseLinkLines(t);
    if (parsedRows.length) {
      parsedRows.forEach((parsed) => {
        rows.push({
          label: parsed.label,
          url: parsed.url,
          key: labelKey(parsed.label),
          raw: `${parsed.label}=${parsed.url}`
        });
      });
    } else {
      rows.push({
        label: null,
        url: null,
        key: `anon:${labelKey(t)}`,
        raw: t
      });
    }
  }
  return rows;
}

function formatLinkRows(rows) {
  const structured = rows.filter((r) => r.url);
  const leftover = rows.filter((r) => !r.url).map((r) => r.raw);
  return [formatLinksForPublisher(structured), leftover.join("\n")].filter(Boolean).join("\n");
}

function parseFaqRows(body) {
  const normalized = normalizeFaqBody(body);
  const lines = normalized.split("\n").map((l) => l.trim()).filter(Boolean);
  const rows = [];
  let pendingQ = null;
  for (const line of lines) {
    if (/^Q:\s*/i.test(line)) {
      if (pendingQ) {
        rows.push({
          q: pendingQ,
          a: "",
          key: labelKey(pendingQ),
          raw: `Q: ${pendingQ}`
        });
      }
      pendingQ = line.replace(/^Q:\s*/i, "").trim();
    } else if (/^A:\s*/i.test(line)) {
      const a = line.replace(/^A:\s*/i, "").trim();
      if (pendingQ) {
        rows.push({
          q: pendingQ,
          a,
          key: labelKey(pendingQ),
          raw: `Q: ${pendingQ}\nA: ${a}`
        });
        pendingQ = null;
      } else {
        rows.push({ q: null, a, key: `a:${labelKey(a)}`, raw: `A: ${a}` });
      }
    } else if (pendingQ) {
      pendingQ = `${pendingQ} ${line}`.trim();
    } else {
      rows.push({ q: line, a: "", key: labelKey(line), raw: line });
    }
  }
  if (pendingQ) {
    rows.push({
      q: pendingQ,
      a: "",
      key: labelKey(pendingQ),
      raw: `Q: ${pendingQ}`
    });
  }
  return rows;
}

function formatFaqRows(rows) {
  return rows.map((r) => r.raw).join("\n");
}

/**
 * Field-level merge for keyed rows. Never deletes existing rows when missing from update.
 */
function mergeKeyedRows(existingRows, updateRows, options = {}) {
  const changes = [];
  const byKey = new Map();
  const order = [];

  for (const row of existingRows) {
    if (!byKey.has(row.key)) order.push(row.key);
    byKey.set(row.key, { ...row });
    changes.push({
      action: FIELD_ACTIONS.KEEP,
      key: row.key,
      label: row.label || row.q || null,
      value: row.value != null ? row.value : row.url || row.a || row.raw
    });
  }

  const keepIndex = new Map(changes.map((c, i) => [c.key, i]));
  let newLinkInsertAt = 0;

  for (const row of updateRows) {
    const prev = byKey.get(row.key);
    if (row.url == null && isPlaceholderLine(row.raw != null ? row.raw : row.value)) {
      changes.push({
        action: FIELD_ACTIONS.KEEP,
        key: row.key,
        label: row.label || null,
        value: String(row.value != null ? row.value : row.raw || "").trim(),
        reason: "update_value_not_extracted",
        ...(prev ? { previousValue: String(prev.value != null ? prev.value : prev.url || prev.raw || "").trim() } : {})
      });
      continue;
    }
    if (options.kind === "links" && row.url) {
      const urlKey = linkUrlKey(row.url);
      const sameUrl = order.map((k) => byKey.get(k)).find((r) => r && r.url && linkUrlKey(r.url) === urlKey);
      if (sameUrl) {
        const idx = keepIndex.get(sameUrl.key);
        if (idx != null) {
          changes[idx] = {
            action: FIELD_ACTIONS.NO_CHANGE,
            key: sameUrl.key,
            label: sameUrl.label,
            value: sameUrl.url,
            ...(row.label && row.label !== sameUrl.label ? { matchedLabel: row.label } : {})
          };
        }
        continue;
      }
      if (prev && prev.url) {
        // One label, two URLs: the published link is not replaced; both stay until a person decides.
        let key = `${row.key}#update`;
        for (let n = 2; byKey.has(key); n += 1) key = `${row.key}#update${n}`;
        order.splice(order.indexOf(prev.key) + 1, 0, key);
        byKey.set(key, { ...row, key });
        changes.push({
          action: FIELD_ACTIONS.CONFLICT,
          key,
          label: row.label,
          value: row.url,
          previousValue: prev.url,
          conflictsWith: [{ key: prev.key, label: prev.label, value: prev.url }],
          reason: "same_label_different_url",
          needsReview: true
        });
        continue;
      }
    }
    if (prev && options.kind === "dates") {
      // An earlier unresolved conflict (same fact under another label, other value) stays flagged.
      const others = equivalentDateRows(row, order, byKey);
      const disagree = others ? others.rows.filter((r) => r.key !== row.key && dateComparable(r.value) !== dateComparable(row.value)) : [];
      if (disagree.length) {
        changes.push({
          action: FIELD_ACTIONS.CONFLICT,
          key: row.key,
          label: row.label,
          value: String(row.value || "").trim(),
          fact: others.fact,
          conflictsWith: disagree.map((r) => ({ key: r.key, label: r.label, value: r.value })),
          reason: "equivalent_rows_disagree",
          needsReview: true
        });
      }
    }
    if (prev && options.kind === "dates" && isCrossStageAmbiguousLabel(row.label)) {
      // "Release Date" on an admit-card page and on an answer-key update are different dates:
      // the update never replaces the existing row; both stay for a person to label.
      const prevVal = String(prev.value || "").trim();
      const nextVal = String(row.value || "").trim();
      if (dateComparable(prevVal) !== dateComparable(nextVal)) {
        let key = `${row.key}#update`;
        for (let n = 2; byKey.has(key); n += 1) key = `${row.key}#update${n}`;
        order.splice(order.indexOf(prev.key) + 1, 0, key);
        byKey.set(key, { ...row, key });
        changes.push({
          action: FIELD_ACTIONS.CONFLICT,
          key,
          label: row.label,
          value: nextVal,
          conflictsWith: [{ key: prev.key, label: prev.label, value: prevVal }],
          reason: "ambiguous_stage_label_different_value",
          needsReview: true
        });
        continue;
      }
    }
    const equivalent = !prev && options.kind === "dates" ? equivalentDateRows(row, order, byKey) : null;
    if (equivalent) {
      const nextVal = String(row.value || "").trim();
      const same = equivalent.rows.find((r) => dateComparable(r.value) === dateComparable(nextVal));
      if (same) {
        // Same fact and value under the page's existing label: keep that row as published.
        const idx = keepIndex.get(same.key);
        const noChange = { action: FIELD_ACTIONS.NO_CHANGE, key: same.key, label: same.label, value: same.value, matchedLabel: row.label, fact: equivalent.fact };
        if (idx != null) changes[idx] = noChange;
        else changes.push(noChange);
        continue;
      }
      // Same fact, different value: neither value wins. The update row is placed next to the
      // existing one and both stay until a reviewer resolves them.
      const last = equivalent.rows[equivalent.rows.length - 1];
      order.splice(order.indexOf(last.key) + 1, 0, row.key);
      byKey.set(row.key, { ...row });
      changes.push({
        action: FIELD_ACTIONS.CONFLICT,
        key: row.key,
        label: row.label,
        value: nextVal,
        fact: equivalent.fact,
        conflictsWith: equivalent.rows.map((r) => ({ key: r.key, label: r.label, value: r.value })),
        reason: "equivalent_label_different_value",
        needsReview: true
      });
      continue;
    }
    if (!prev) {
      // New Important Links from a stage update appear first; other field kinds still append.
      if (options.kind === "links" && options.newLinksFirst !== false) order.splice(newLinkInsertAt++, 0, row.key);
      else order.push(row.key);
      byKey.set(row.key, { ...row });
      changes.push({
        action: FIELD_ACTIONS.ADD,
        key: row.key,
        label: row.label || row.q || null,
        value: row.value != null ? row.value : row.url || row.a || row.raw
      });
      continue;
    }
    const prevVal = String(
      prev.value != null ? prev.value : prev.url || prev.a || prev.raw || ""
    ).trim();
    const nextVal = String(
      row.value != null ? row.value : row.url || row.a || row.raw || ""
    ).trim();
    if (prevVal === nextVal) {
      const idx = keepIndex.get(row.key);
      if (idx != null) changes[idx].action = FIELD_ACTIONS.NO_CHANGE;
      continue;
    }
    // Prefer update label spelling when present
    const merged = {
      ...prev,
      ...row,
      label: row.label || prev.label,
      q: row.q || prev.q
    };
    if (options.kind === "links") {
      merged.raw = `${merged.label}=${merged.url}`;
    } else if (options.kind === "faq") {
      merged.raw =
        merged.q && merged.a
          ? `Q: ${merged.q}\nA: ${merged.a}`
          : merged.q
            ? `Q: ${merged.q}`
            : merged.raw;
    } else if (merged.label) {
      merged.raw = `${merged.label} : ${merged.value}`;
    }
    byKey.set(row.key, merged);
    const idx = keepIndex.get(row.key);
    if (idx != null) {
      changes[idx] = {
        action: FIELD_ACTIONS.UPDATE,
        key: row.key,
        label: merged.label || merged.q || null,
        value: nextVal,
        previousValue: prevVal
      };
    } else {
      changes.push({
        action: FIELD_ACTIONS.UPDATE,
        key: row.key,
        label: merged.label || merged.q || null,
        value: nextVal,
        previousValue: prevVal
      });
    }
  }

  // Explicit REMOVE only when opted in — never because update omitted a field.
  if (options.allowRemove === true && Array.isArray(options.removeKeys)) {
    for (const key of options.removeKeys) {
      if (!byKey.has(key)) continue;
      byKey.delete(key);
      const oi = order.indexOf(key);
      if (oi >= 0) order.splice(oi, 1);
      changes.push({ action: FIELD_ACTIONS.REMOVE, key });
    }
  }

  const rows = order.map((k) => byKey.get(k)).filter(Boolean);
  return { rows, changes };
}

function mergeFieldSection(existingBody, updateBody, kind, options = {}) {
  if (kind === "dates" || kind === "fee" || kind === "age") {
    const merged = mergeKeyedRows(parseKvRows(existingBody), parseKvRows(updateBody), {
      kind,
      allowRemove: options.allowRemove
    });
    return { body: formatKvRows(merged.rows), fieldChanges: merged.changes };
  }
  if (kind === "links") {
    const merged = mergeKeyedRows(parseLinkRows(existingBody), parseLinkRows(updateBody), {
      kind: "links",
      allowRemove: options.allowRemove
    });
    return { body: formatLinkRows(merged.rows), fieldChanges: merged.changes };
  }
  if (kind === "faq") {
    const merged = mergeKeyedRows(parseFaqRows(existingBody), parseFaqRows(updateBody), {
      kind: "faq",
      allowRemove: options.allowRemove
    });
    return { body: formatFaqRows(merged.rows), fieldChanges: merged.changes };
  }
  return { body: String(updateBody || existingBody || "").trim(), fieldChanges: [] };
}

function withoutPlaceholderLines(body) {
  return String(body || "")
    .split("\n")
    .filter((line) => !line.trim() || !isPlaceholderLine(line))
    .join("\n")
    .trim();
}

/** Important Instructions: published lines stay verbatim; a new line is appended once. */
function mergeInstructionLines(existingBody, updateBody) {
  const lines = String(existingBody || "")
    .split("\n")
    .map((l) => l.trimEnd());
  const seen = new Set(lines.map((l) => labelKey(l)).filter(Boolean));
  const fieldChanges = [];
  for (const raw of String(updateBody || "").split("\n")) {
    const t = raw.trim();
    if (!t) continue;
    const key = labelKey(t);
    if (isPlaceholderLine(t)) {
      fieldChanges.push({ action: FIELD_ACTIONS.KEEP, key: `line:${key}`, label: null, value: t, reason: "update_value_not_extracted" });
      continue;
    }
    if (!key || seen.has(key)) continue;
    seen.add(key);
    lines.push(t);
    fieldChanges.push({ action: FIELD_ACTIONS.ADD, key: `line:${key}`, label: null, value: t });
  }
  return { body: lines.join("\n").trim(), fieldChanges };
}

/**
 * Rows of stage detail sections the existing page does not have go to the update's Important Dates
 * (dated "Label : value" rows), Important Links (http(s) links) and Important Instructions (the
 * rest); placeholder rows are dropped. Mutates `updateParsed`; returns one classification per section.
 */
function foldStageDetailSections(existingParsed, updateParsed) {
  const folded = [];
  for (const identity of STAGE_DETAIL_IDENTITIES) {
    if (existingParsed.map.has(identity) || !updateParsed.map.has(identity)) continue;
    const section = updateParsed.map.get(identity);
    const moved = { important_dates: [], important_links: [], important_instructions: [] };
    let droppedPlaceholders = 0;
    for (const raw of String(section.body || "").split("\n")) {
      const t = raw.trim();
      if (!t) continue;
      if (isPlaceholderLine(t)) {
        droppedPlaceholders += 1;
        continue;
      }
      const links = /https?:\/\/|www\./i.test(t) ? parseLinkLines(t) : [];
      if (links.length) {
        links.forEach((link) => moved.important_links.push(`${link.label}=${link.url}`));
        continue;
      }
      const kv = parseKvRows(t)[0];
      if (kv && kv.label && isoDatesIn(kv.value).length) moved.important_dates.push(kv.raw);
      else moved.important_instructions.push(t);
    }
    updateParsed.map.delete(identity);
    updateParsed.order.splice(updateParsed.order.indexOf(identity), 1);
    for (const [target, rows] of Object.entries(moved)) {
      if (!rows.length) continue;
      const into = updateParsed.map.get(target);
      if (into) {
        // Stage detail links fold to the top of Important Links; other targets still append.
        into.body =
          target === "important_links"
            ? [...rows, String(into.body || "").trim()].filter(Boolean).join("\n")
            : [String(into.body || "").trim(), ...rows].filter(Boolean).join("\n");
      } else {
        updateParsed.map.set(target, { identity: target, title: IDENTITY_DISPLAY_TITLE[target], body: rows.join("\n"), kind: sectionKindFromIdentity(target) });
        updateParsed.order.push(target);
      }
    }
    folded.push({
      scope: "section",
      identity,
      title: section.title,
      action: FIELD_ACTIONS.KEEP,
      reason: "stage_section_not_added_rows_merged",
      movedTo: Object.fromEntries(Object.entries(moved).map(([k, v]) => [k, v.length])),
      droppedPlaceholders
    });
  }
  return folded;
}

function eventAllowlist(eventType) {
  const type = normalizeEventType(eventType);
  if (!type) return null;
  if (EVENT_UPDATE_ALLOWLIST[type]) return EVENT_UPDATE_ALLOWLIST[type];
  // Announcement / unknown → no strip (full package)
  if (!isDownstreamEvent(type)) return null;
  return EVENT_UPDATE_ALLOWLIST.admit_card
    ? Object.freeze(["short_information", "important_dates", "important_links", "important_instructions"])
    : null;
}

/**
 * Normalize publisher text into fixed Generator section format.
 * Optionally filter to event-relevant sections (UPDATE packages only).
 */
function normalizePublisherDocument(text, options = {}) {
  const input = String(text || "").trim();
  if (!input) {
    return {
      text: "",
      sectionCount: 0,
      identities: [],
      filteredOut: [],
      publishContent: false
    };
  }

  // Raw PDF without section markers is not publish content.
  const looksStructured = /\[Section:\s*[^\]]+\]/i.test(input);
  let working = input;
  if (!looksStructured) {
    return {
      text: "",
      sectionCount: 0,
      identities: [],
      filteredOut: [],
      publishContent: false,
      reason: "raw_text_not_structured",
      rawPreserved: true
    };
  }

  working = applyCanonicalPublisherFormat(working);
  const parsed = parsePublisherDocument(working);
  const allow = options.filterByEvent === true ? eventAllowlist(options.eventType) : null;
  const filteredOut = [];
  const order = [];
  const map = new Map();

  for (const identity of parsed.order) {
    const row = parsed.map.get(identity);
    if (!row || !String(row.body || "").trim()) continue;
    if (allow && !allow.includes(identity)) {
      filteredOut.push(identity);
      continue;
    }
    const title = preferDisplayTitle(identity, null, row.title);
    const normalized = normalizePublisherSection(title, row.body);
    order.push(identity);
    map.set(identity, {
      identity,
      title: IDENTITY_DISPLAY_TITLE[identity] || normalized.title,
      body: normalized.body,
      kind: sectionKindFromIdentity(identity)
    });
  }

  // Prefer existing-facing titles for vacancy/faq aliases already handled via IDENTITY_DISPLAY_TITLE
  const textOut = serializePublisherDocument(order, map);
  return {
    text: textOut,
    sectionCount: order.length,
    identities: order.slice(),
    filteredOut,
    publishContent: order.length > 0,
    eventType: normalizeEventType(options.eventType) || null
  };
}

/**
 * Merge existing published publisher text with a normalized update package.
 * @returns {{ text: string, classifications: object[], usedStructuredMerge: boolean, publishReadyHint: boolean }}
 */
function mergeStructuredPublisherDocuments(existingText, updateText, options = {}) {
  const classifications = [];
  const allowRemove = options.allowRemove === true;
  const eventType = normalizeEventType(options.eventType);
  const downstream = eventType ? isDownstreamEvent(eventType) : false;

  const existingParsed = parsePublisherDocument(String(existingText || ""));
  const updateNorm = normalizePublisherDocument(updateText, {
    eventType,
    filterByEvent: downstream
  });

  if (!updateNorm.publishContent) {
    // No structured update — keep existing untouched.
    const text = String(existingText || "").trim() || String(updateText || "").trim();
    return {
      text,
      classifications: [
        {
          scope: "document",
          action: existingText ? FIELD_ACTIONS.KEEP : FIELD_ACTIONS.NO_CHANGE,
          reason: updateNorm.reason || "empty_update"
        }
      ],
      usedStructuredMerge: true,
      publishReadyHint: false
    };
  }

  const updateParsed = parsePublisherDocument(updateNorm.text);
  if (!existingParsed.hasSections) {
    return {
      text: updateNorm.text,
      classifications: updateParsed.order.map((identity) => ({
        scope: "section",
        identity,
        title: updateParsed.map.get(identity).title,
        action: FIELD_ACTIONS.ADD
      })),
      usedStructuredMerge: true,
      publishReadyHint: true
    };
  }

  classifications.push(...foldStageDetailSections(existingParsed, updateParsed));

  const order = existingParsed.order.slice();
  const map = new Map();
  for (const identity of existingParsed.order) {
    map.set(identity, { ...existingParsed.map.get(identity) });
  }

  for (const identity of updateParsed.order) {
    const upd = updateParsed.map.get(identity);
    if (!upd || !String(upd.body || "").trim()) continue;
    const prev = map.get(identity);

    if (!prev) {
      const body = withoutPlaceholderLines(upd.body);
      if (!body) {
        classifications.push({ scope: "section", identity, title: upd.title, action: FIELD_ACTIONS.KEEP, reason: "update_value_not_extracted" });
        continue;
      }
      const title = preferDisplayTitle(identity, null, upd.title);
      map.set(identity, {
        identity,
        title,
        body,
        kind: upd.kind
      });
      order.push(identity);
      classifications.push({
        scope: "section",
        identity,
        title,
        action: FIELD_ACTIONS.ADD
      });
      continue;
    }

    // Downstream: never overwrite rich Short Information with a sparse admit/result stub. A corrigendum
    // may revise facts the summary states, so its Short Information is a (reviewed) section update.
    if (identity === "short_information" && downstream && eventType !== "correction" && String(prev.body || "").trim()) {
      classifications.push({
        scope: "section",
        identity,
        title: prev.title,
        action: FIELD_ACTIONS.KEEP,
        reason: "preserve_existing_short_information_on_event_update"
      });
      continue;
    }

    if (identity === "important_instructions" && String(prev.body || "").trim()) {
      const merged = mergeInstructionLines(prev.body, upd.body);
      const title = preferDisplayTitle(identity, prev.title, upd.title);
      const changed = String(merged.body).trim() !== String(prev.body).trim();
      map.set(identity, { ...prev, title, body: merged.body });
      classifications.push({
        scope: "section",
        identity,
        title,
        action: changed ? FIELD_ACTIONS.UPDATE : FIELD_ACTIONS.NO_CHANGE,
        fields: merged.fieldChanges
      });
      continue;
    }

    const kind = prev.kind || upd.kind;
    if (FIELD_MERGE_KINDS.has(kind)) {
      const fieldMerged = mergeFieldSection(prev.body, upd.body, kind, { allowRemove });
      const bodyChanged = String(fieldMerged.body).trim() !== String(prev.body).trim();
      const title = preferDisplayTitle(identity, prev.title, upd.title);
      const conflicts = fieldMerged.fieldChanges.filter((c) => c.action === FIELD_ACTIONS.CONFLICT);
      map.set(identity, {
        identity,
        title,
        body: fieldMerged.body,
        kind
      });
      classifications.push({
        scope: "section",
        identity,
        title,
        action: bodyChanged ? FIELD_ACTIONS.UPDATE : FIELD_ACTIONS.NO_CHANGE,
        fields: fieldMerged.fieldChanges,
        ...(conflicts.length ? { needsReview: true, conflicts } : {})
      });
      continue;
    }

    // Whole-body sections: UPDATE only when update has content (already filtered by event).
    const nextBody = withoutPlaceholderLines(upd.body);
    if (!nextBody || nextBody === String(prev.body).trim()) {
      classifications.push({
        scope: "section",
        identity,
        title: prev.title,
        action: nextBody ? FIELD_ACTIONS.NO_CHANGE : FIELD_ACTIONS.KEEP,
        ...(nextBody ? {} : { reason: "update_value_not_extracted" })
      });
      continue;
    }
    const title = preferDisplayTitle(identity, prev.title, upd.title);
    map.set(identity, {
      identity,
      title,
      body: nextBody,
      kind
    });
    classifications.push({
      scope: "section",
      identity,
      title,
      action: FIELD_ACTIONS.UPDATE
    });
  }

  // Existing sections absent from update → KEEP (never auto-REMOVE).
  for (const identity of existingParsed.order) {
    if (updateParsed.map.has(identity)) continue;
    const prev = map.get(identity);
    classifications.push({
      scope: "section",
      identity,
      title: prev ? prev.title : identity,
      action: FIELD_ACTIONS.KEEP,
      reason: "missing_from_update_source"
    });
  }

  if (updateNorm.filteredOut && updateNorm.filteredOut.length) {
    for (const identity of updateNorm.filteredOut) {
      classifications.push({
        scope: "section",
        identity,
        action: FIELD_ACTIONS.KEEP,
        reason: "event_filter_ignored_unrelated_update_section"
      });
    }
  }

  return {
    text: serializePublisherDocument(order, map),
    classifications,
    usedStructuredMerge: true,
    publishReadyHint: true,
    filteredOut: updateNorm.filteredOut || [],
    conflicts: classifications.flatMap((c) => c.conflicts || [])
  };
}

/**
 * Assess whether extraction/raw text is safe to treat as publish-prep input.
 * Does not publish. Raw text alone is never publish content.
 */
function assessPublishPrepReadiness({
  extractedText = null,
  publisherText = null,
  extractionQuality = null,
  conversionAccepted = null
} = {}) {
  const extraction =
    extractionQuality ||
    assessExtractionConfidence({
      text: extractedText || ""
    });
  const structured = normalizePublisherDocument(publisherText || "", { filterByEvent: false });
  const blocked =
    extraction.status === ADVISORY_STATUS.BLOCKED ||
    extraction.lowConfidence === true ||
    conversionAccepted === false ||
    !structured.publishContent;

  return Object.freeze({
    publishReady: !blocked && structured.publishContent && conversionAccepted !== false,
    extractionStatus: extraction.status,
    extractionCode: extraction.code || null,
    lowConfidence: Boolean(extraction.lowConfidence),
    structuredSectionCount: structured.sectionCount,
    rawIsNotPublishContent: true,
    reasons: Object.freeze(
      [
        blocked && extraction.status === ADVISORY_STATUS.BLOCKED
          ? "extraction_blocked"
          : null,
        extraction.lowConfidence ? "extraction_low_confidence" : null,
        conversionAccepted === false ? "conversion_not_accepted" : null,
        !structured.publishContent ? "publisher_text_not_structured" : null
      ].filter(Boolean)
    )
  });
}

/**
 * Build raw-source preservation envelope (never used as page body).
 */
function buildRawSourceEnvelope({
  url = null,
  documentHash = null,
  extractedText = null,
  maxChars = 200000
} = {}) {
  const full = extractedText != null ? String(extractedText) : "";
  const truncated = full.length > maxChars;
  return Object.freeze({
    url: url || null,
    documentHash: documentHash || null,
    extractedText: truncated ? full.slice(0, maxChars) : full || null,
    truncated,
    originalLength: full.length,
    notPublishContent: true
  });
}

module.exports = {
  FIELD_ACTIONS,
  DATE_LABEL_ALIASES,
  EVENT_UPDATE_ALLOWLIST,
  IDENTITY_DISPLAY_TITLE,
  STAGE_DETAIL_IDENTITIES,
  isPlaceholderValue,
  linkUrlKey,
  sectionIdentityKey,
  normalizeEventType,
  normalizePublisherDocument,
  mergeStructuredPublisherDocuments,
  mergeFieldSection,
  parsePublisherDocument,
  parseKvRows,
  labelKey,
  dateComparable,
  isoDatesIn,
  firstDateIndex,
  isPipeTableRow,
  dateFactForLabel,
  assessPublishPrepReadiness,
  buildRawSourceEnvelope,
  eventAllowlist
};
