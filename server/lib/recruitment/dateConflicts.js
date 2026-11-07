"use strict";

/**
 * Important Dates conflicts in the content Manual Publish writes for a recruitment-bound draft
 * (existing published page + pending update).
 *
 * The structured merge keeps both rows when one lifecycle date (DATE_LABEL_ALIASES) appears under
 * another label with a different value. Such a date has no authoritative value until a person
 * records a decision: this module finds those dates in the combined text, attaches the recorded
 * decisions, and removes only the rows a decision rejected. Equivalent spellings of one calendar
 * date (10.01.2027 / 10 January 2027) are not conflicts.
 *
 *
 * A decision is bound to the rows it was made for (`basis`) and is invalidated when the draft's
 * rows for that date change (`invalidations`, written on draft saves); a stale decision never
 * applies again, even when the same conflict comes back. After decisions are applied, the content
 * is checked as a whole: a rejected date still written for the same fact anywhere (Short
 * Information, prose, table) or a Generator form date that disagrees with the accepted value
 * blocks publishing, and rows whose meaning cannot be established (ambiguous labels, multi-column
 * or split table rows) need a person.
 *
 * Deterministic and read-only: no AI, no extraction, no recruitment matching.
 */

const crypto = require("crypto");
const {
  parsePublisherDocument,
  parseKvRows,
  labelKey,
  sectionIdentityKey,
  dateComparable,
  isoDatesIn,
  firstDateIndex,
  isPipeTableRow
} = require("./preparationPipeline/structuredNormalizeMerge");
const dateFactLabels = require("./dateFactLabels");

const FACT_TITLES = Object.freeze(Object.fromEntries(Object.keys(dateFactLabels.DATE_FACTS).map((f) => [f, dateFactLabels.factTitle(f)])));

/** Generator form fields that state a lifecycle date (form value must agree with an accepted value). */
const FORM_DATE_FIELDS = Object.freeze({ lastDate: "application_last_date" });

const REVIEW_KINDS = Object.freeze({
  AMBIGUOUS_LABEL: "ambiguous_label",
  RELATED_STAGE: "related_stage_dates",
  MULTI_COLUMN: "multi_column_table_row",
  SPLIT_ROW: "split_row",
  MULTI_DATE_ROW: "multiple_dates_in_row"
});

const CONFLICT_STATUS = Object.freeze({
  UNRESOLVED: "unresolved",
  RESOLVED: "resolved",
  UNABLE_TO_VERIFY: "unable_to_verify"
});

const DECISIONS = Object.freeze({
  ACCEPT_EXISTING: "accept_existing",
  ACCEPT_PROPOSED: "accept_proposed",
  UNABLE_TO_VERIFY: "unable_to_verify"
});

const CONFLICT_ID_RE = /^dc-[0-9a-f]{16}$/;
const CANDIDATE_ID_RE = /^c-[0-9a-f]{12}$/;
const SINGLE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HAS_DATE_RE = /\b\d{4}-\d{2}-\d{2}\b/;
const EXCERPT_MAX = 300;

function sha(text, length) {
  return crypto.createHash("sha256").update(String(text)).digest("hex").slice(0, length);
}

function clip(value, max = EXCERPT_MAX) {
  const s = value == null ? "" : String(value).replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Absolute http(s) URL or a same-site path; anything else is not shown as a link. */
function safeLinkUrl(value) {
  const s = value == null ? "" : String(value).trim();
  if (!s) return null;
  if (/^\/(?!\/)[^\s\\]*$/.test(s)) return s;
  try {
    const u = new URL(s);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

/**
 * One Important Dates line as label / value: "Label : value", a two-cell table row
 * "Label | value" (detection only; the line itself is published unchanged), or a space-delimited
 * "Label 15 July 2026" whose label is a known date label. Anything else has no label.
 */
function parseDateLine(line) {
  const t = String(line || "").trim();
  if (!t) return null;
  if (isPipeTableRow(t)) {
    const cells = t.split("|").map((c) => c.trim()).filter(Boolean);
    const datedCells = cells.filter((c) => isoDatesIn(c).length).length;
    if (cells.length === 2 && datedCells === 1 && !isoDatesIn(cells[0]).length) {
      return { label: cells[0], value: cells[1], key: labelKey(cells[0]), raw: t, format: "table" };
    }
    return { label: null, value: t, raw: t, format: "table", cells, datedCells };
  }
  const kv = parseKvRows(t)[0];
  if (kv && kv.label) return { label: kv.label, value: kv.value, key: kv.key, raw: t, format: "kv" };
  const at = firstDateIndex(t);
  if (at > 0) {
    const label = t.slice(0, at).replace(/[\s:–—-]+$/, "").trim();
    const cls = dateFactLabels.classifyDateLabel(label);
    if (label && cls.confidence) return { label, value: t.slice(at).trim(), key: labelKey(label), raw: t, format: "space" };
  }
  return { label: null, value: t, raw: t, format: "text" };
}

function rowOf(parsed) {
  const cls = dateFactLabels.classifyDateLabel(parsed.label);
  return {
    label: parsed.label,
    value: parsed.value,
    key: parsed.key,
    format: parsed.format,
    fact: cls.fact,
    confidence: cls.confidence,
    candidates: cls.candidates,
    comparable: dateComparable(parsed.value),
    dates: isoDatesIn(parsed.value)
  };
}

function importantDatesBody(text) {
  const doc = parsePublisherDocument(String(text || ""));
  const section = doc.map.get("important_dates");
  return section ? section.body : null;
}

/**
 * Every Important Dates line: labelled rows (with their date fact, if any) and unlabelled lines.
 * @returns {{ rows: object[], lines: object[] }}
 */
function importantDatesLines(text) {
  const body = importantDatesBody(text);
  if (body == null) return { rows: [], lines: [] };
  const lines = String(body)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => parseDateLine(l));
  return { rows: lines.filter((l) => l.label).map(rowOf), lines };
}

/** Labelled Important Dates rows that name a lifecycle date, parsed like the structured merge. */
function importantDatesRows(text) {
  return importantDatesLines(text).rows.filter((r) => r.fact);
}

/** Rows of one fact, as "label key = value" (decision basis and invalidation). */
function factRowsSignature(text, fact) {
  const rows = importantDatesLines(text).rows.filter((r) => (fact ? r.fact === fact : r.fact || r.confidence === "ambiguous"));
  return rows
    .map((r) => `${r.key}=${String(r.value).replace(/\s+/g, " ").trim()}`)
    .sort()
    .join("\n");
}

function decisionBasis(fact, existingText, updateText) {
  return `b1-${sha(`${fact}\n--existing--\n${factRowsSignature(existingText, fact)}\n--update--\n${factRowsSignature(updateText, fact)}`, 16)}`;
}

/**
 * Rows whose date fact cannot be established, introduced by the update: an ambiguous label that
 * disagrees with a candidate fact, a generic and a stage-specific exam date that differ, and
 * multi-column, split or multi-date table rows.
 */
function reviewFindings({ existingText, combinedText }) {
  const existing = importantDatesLines(existingText);
  const combined = importantDatesLines(combinedText);
  const existingRaw = new Set(existing.lines.map((l) => l.raw));
  const onPage = (row) => existing.rows.some((e) => e.key === row.key && e.comparable === row.comparable);
  const rows = combined.rows.map((r) => ({ ...r, origin: onPage(r) ? "existing" : "proposed" }));
  const findings = [];
  const seen = new Set();
  const push = (f) => {
    const id = `rv-${sha(`${f.kind}|${(f.rows || []).map((r) => `${r.label}=${r.value}`).sort().join("|")}|${f.line || ""}`, 12)}`;
    if (seen.has(id)) return;
    seen.add(id);
    findings.push({ reviewId: id, ...f });
  };
  const disagree = (a, b) => {
    if (!a.dates.length || !b.dates.length) return a.comparable !== b.comparable;
    return !b.dates.every((d) => a.dates.includes(d)) && !a.dates.every((d) => b.dates.includes(d));
  };

  for (const amb of rows.filter((r) => r.confidence === "ambiguous" && r.dates.length)) {
    for (const other of rows) {
      if (other === amb || other.key === amb.key || !other.fact || !amb.candidates.includes(other.fact)) continue;
      if (amb.origin !== "proposed" && other.origin !== "proposed") continue;
      if (!disagree(amb, other)) continue;
      push({
        kind: REVIEW_KINDS.AMBIGUOUS_LABEL,
        candidates: amb.candidates,
        message: `“${amb.label}” could mean ${amb.candidates.map((f) => FACT_TITLES[f] || f).join(" or ")}; its value differs from “${other.label}”.`,
        rows: [amb, other].map((r) => ({ label: r.label, value: r.value, origin: r.origin }))
      });
    }
  }
  for (const a of rows.filter((r) => r.fact)) {
    for (const b of rows) {
      if (!b.fact || a.key >= b.key || !dateFactLabels.relatedFacts(a.fact, b.fact)) continue;
      if (a.origin !== "proposed" && b.origin !== "proposed") continue;
      if (!disagree(a, b)) continue;
      push({
        kind: REVIEW_KINDS.RELATED_STAGE,
        candidates: [a.fact, b.fact],
        message: `“${a.label}” and “${b.label}” give different dates; it cannot be decided automatically whether they are the same examination.`,
        rows: [a, b].map((r) => ({ label: r.label, value: r.value, origin: r.origin }))
      });
    }
  }
  const lines = combined.lines;
  lines.forEach((line, i) => {
    if (existingRaw.has(line.raw)) return;
    if (line.format === "table" && !line.label && line.datedCells > 0) {
      push({ kind: REVIEW_KINDS.MULTI_COLUMN, line: line.raw, message: "A table row with several columns: which date belongs to which event cannot be established automatically." });
      return;
    }
    if (line.label && isoDatesIn(line.value).length > 1 && line.format !== "kv") {
      push({ kind: REVIEW_KINDS.MULTI_DATE_ROW, line: line.raw, message: `“${line.label}” is followed by more than one date in a table row.` });
      return;
    }
    if (!line.label && !isoDatesIn(line.raw).length && dateFactLabels.classifyDateLabel(line.raw).confidence) {
      const next = lines[i + 1];
      if (next && !next.label && isoDatesIn(next.raw).length && firstDateIndex(next.raw) === 0) {
        push({ kind: REVIEW_KINDS.SPLIT_ROW, line: `${line.raw} / ${next.raw}`, message: `“${line.raw}” and the date on the next line are on separate lines; the date is not attached to it automatically.` });
      }
    }
  });
  return findings;
}

function valueKind(comparable) {
  if (SINGLE_DATE_RE.test(comparable)) return "date";
  if (HAS_DATE_RE.test(comparable)) return "date_text";
  return "no_date";
}

function conflictKind(candidates) {
  if (candidates.some((c) => c.valueKind === "no_date")) return "missing_value";
  if (candidates.every((c) => c.valueKind === "date")) return "different_dates";
  return "different_values";
}

function rowView(r) {
  return { label: r.label, value: r.value, origin: r.origin, inContent: r.inContent !== false, ...(r.format && r.format !== "kv" ? { format: r.format } : {}) };
}

/**
 * @param {{ existingText: string, combinedText: string, updateText?: string|null }} input
 * @returns {{ conflicts: object[], equivalents: object[], labelUpdates: object[] }}
 */
function detectDateConflicts({ existingText, combinedText, updateText = null } = {}) {
  const existing = importantDatesRows(existingText);
  const onExistingPage = (row) => existing.some((e) => e.key === row.key && e.comparable === row.comparable);
  const combined = importantDatesRows(combinedText).map((r) => ({ ...r, origin: onExistingPage(r) ? "existing" : "proposed" }));

  const byFact = new Map();
  for (const row of combined) {
    if (!byFact.has(row.fact)) byFact.set(row.fact, []);
    byFact.get(row.fact).push(row);
  }

  // A published row missing from the combined text competes like a kept row: replaced under
  // another label (the editor held the full page), or given a new value under its own label
  // (a date change). A published value with no date (e.g. "Notify Soon") being filled is not.
  for (const [fact, rows] of byFact) {
    for (const ex of existing) {
      if (ex.fact !== fact || rows.some((r) => r.key === ex.key && r.comparable === ex.comparable)) continue;
      if (rows.some((r) => r.key === ex.key) && valueKind(ex.comparable) === "no_date") continue;
      rows.push({ ...ex, origin: "existing", inContent: false });
    }
  }

  const conflicts = [];
  for (const [fact, rows] of byFact) {
    const groups = new Map();
    for (const row of rows) {
      if (!groups.has(row.comparable)) groups.set(row.comparable, []);
      groups.get(row.comparable).push(row);
    }
    if (groups.size < 2) continue;
    const candidates = [...groups.entries()]
      .map(([comparable, list]) => ({
        candidateId: `c-${sha(comparable, 12)}`,
        origin: list.some((r) => r.origin === "existing") ? "existing" : "proposed",
        value: list[0].value,
        comparable,
        valueKind: valueKind(comparable),
        rows: list.map(rowView)
      }))
      .sort((a, b) => (a.origin === b.origin ? a.comparable.localeCompare(b.comparable) : a.origin === "existing" ? -1 : 1));
    const signature = candidates
      .map((c) => `${c.origin}:${c.comparable}:${c.rows.map((r) => r.label.toLowerCase()).sort().join(",")}`)
      .join("|");
    conflicts.push({
      conflictId: `dc-${sha(`${fact}|${signature}`, 16)}`,
      fact,
      factLabel: FACT_TITLES[fact] || fact,
      kind: conflictKind(candidates),
      candidates,
      basis: decisionBasis(fact, existingText, updateText != null ? updateText : combinedText)
    });
  }

  // Informational: the update names a published date again — same calendar date (another label
  // or spelling, not a conflict), or a date filled in under the page's own label.
  const equivalents = [];
  const labelUpdates = [];
  const conflicted = new Set(conflicts.map((c) => c.fact));
  if (updateText != null) {
    for (const upd of importantDatesRows(updateText)) {
      if (conflicted.has(upd.fact)) continue;
      for (const ex of existing.filter((e) => e.fact === upd.fact)) {
        if (ex.comparable === upd.comparable && (ex.key !== upd.key || ex.value !== upd.value)) {
          equivalents.push({ fact: upd.fact, factLabel: FACT_TITLES[upd.fact] || upd.fact, existing: { label: ex.label, value: ex.value }, proposed: { label: upd.label, value: upd.value } });
        } else if (ex.key === upd.key && ex.comparable !== upd.comparable) {
          labelUpdates.push({ fact: upd.fact, factLabel: FACT_TITLES[upd.fact] || upd.fact, label: ex.label, previousValue: ex.value, value: upd.value });
        }
      }
    }
  }
  return { conflicts, equivalents, labelUpdates, reviewRequired: reviewFindings({ existingText, combinedText }) };
}

function resolutionView(record) {
  return {
    decision: record.decision,
    chosenCandidateId: record.chosenCandidateId || null,
    chosenValue: record.chosen ? record.chosen.value : null,
    rejected: Array.isArray(record.rejected) ? record.rejected.map((r) => ({ candidateId: r.candidateId, value: r.value, origin: r.origin })) : [],
    reason: record.reason || null,
    by: record.by || null,
    at: record.at || null,
    revision: Number(record.revision) || 0
  };
}

function plainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

/** A decision recorded for another Recruitment or canonical page than the one being published. */
function scopeMismatch(record, scope) {
  if (!scope) return false;
  const differs = (recorded, current) => recorded != null && current != null && Number(recorded) !== Number(current);
  return differs(record.recruitmentId, scope.recruitmentId) || differs(record.pageId, scope.pageId);
}

/**
 * Why a recorded decision no longer applies, or null while it does: recorded for other rows of
 * this date (or before decisions were bound to rows), or invalidated by a later draft edit.
 */
function staleReasonOf(record, conflict, invalidations, scope = null) {
  if (typeof record.basis !== "string" || !record.basis) return "decision_basis_not_recorded";
  if (scopeMismatch(record, scope)) return "recruitment_changed_since_decision";
  if (record.basis !== conflict.basis) return "dates_changed_since_decision";
  const inv = plainObject(invalidations)[conflict.conflictId];
  if (inv && typeof inv === "object" && (Number(inv.revision) || 0) >= (Number(record.revision) || 0)) return inv.reason || "draft_dates_changed";
  return null;
}

/** Status from the decision recorded for each conflict id (server-owned draft metadata). */
function attachResolutions(conflicts, resolutions, invalidations = null, scope = null) {
  const store = plainObject(resolutions);
  return conflicts.map((c) => {
    const record = Object.prototype.hasOwnProperty.call(store, c.conflictId) ? store[c.conflictId] : null;
    if (!record || typeof record !== "object") return { ...c, status: CONFLICT_STATUS.UNRESOLVED, resolution: null, revision: 0 };
    const revision = Number(record.revision) || 0;
    const stale = staleReasonOf(record, c, invalidations, scope);
    if (stale) return { ...c, status: CONFLICT_STATUS.UNRESOLVED, resolution: null, revision, staleResolution: { reason: stale, previous: resolutionView(record) } };
    if (record.decision === DECISIONS.UNABLE_TO_VERIFY)
      return { ...c, status: CONFLICT_STATUS.UNABLE_TO_VERIFY, resolution: resolutionView(record), revision };
    const chosen = c.candidates.find((x) => x.candidateId === record.chosenCandidateId);
    const expectedOrigin = record.decision === DECISIONS.ACCEPT_EXISTING ? "existing" : record.decision === DECISIONS.ACCEPT_PROPOSED ? "proposed" : null;
    if (!chosen || chosen.origin !== expectedOrigin) return { ...c, status: CONFLICT_STATUS.UNRESOLVED, resolution: null, revision };
    return { ...c, status: CONFLICT_STATUS.RESOLVED, resolution: resolutionView(record), revision };
  });
}

/**
 * Remove the rows of rejected candidates from the Important Dates section(s). Every rejected row
 * in the content must be found; otherwise nothing is changed and the failure is reported
 * (publish refuses).
 */
function applyResolutions(text, conflicts) {
  const toRemove = [];
  const failures = [];
  for (const c of conflicts) {
    if (c.status !== CONFLICT_STATUS.RESOLVED) continue;
    const chosen = c.candidates.find((cand) => cand.candidateId === c.resolution.chosenCandidateId);
    // An accepted published row the editor no longer contains goes back in place of the rejected row.
    const restore = chosen && !chosen.rows.some((r) => r.inContent !== false) ? chosen.rows[0] : null;
    let replaced = false;
    for (const cand of c.candidates) {
      if (cand === chosen) continue;
      for (const row of cand.rows) {
        if (row.inContent === false) continue;
        toRemove.push({
          conflictId: c.conflictId,
          key: labelKey(row.label),
          comparable: cand.comparable,
          label: row.label,
          replaceWith: restore && !replaced ? `${restore.label} : ${restore.value}` : null,
          hits: 0
        });
        replaced = replaced || Boolean(restore);
      }
    }
    if (restore && !replaced) failures.push({ conflictId: c.conflictId, label: restore.label });
  }
  const source = String(text || "");
  if (failures.length) return { text: source, removed: [], failures };
  if (!toRemove.length) return { text: source, removed: [], failures: [] };

  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const out = [];
  const removed = [];
  let inDates = false;
  for (const line of lines) {
    const header = line.match(/\[Section:\s*([^\]]+)\]/i);
    if (header) {
      inDates = sectionIdentityKey(header[1]) === "important_dates";
      out.push(line);
      continue;
    }
    if (inDates && line.trim()) {
      const parsed = parseDateLine(line);
      if (parsed && parsed.label) {
        const comparable = dateComparable(parsed.value);
        const hit = toRemove.find((r) => r.key === parsed.key && r.comparable === comparable);
        if (hit) {
          if (hit.replaceWith && hit.hits === 0) out.push(hit.replaceWith);
          hit.hits += 1;
          removed.push({ conflictId: hit.conflictId, label: parsed.label, value: parsed.value });
          continue;
        }
      }
    }
    out.push(line);
  }
  const missing = toRemove.filter((r) => r.hits === 0).map((r) => ({ conflictId: r.conflictId, label: r.label }));
  if (missing.length) return { text: source, removed: [], failures: missing };
  return { text: out.join("\n"), removed, failures: [] };
}

/** Dates of the rejected values that the accepted value does not also contain. */
function rejectedDatesOf(conflict) {
  const chosen = conflict.candidates.find((c) => c.candidateId === conflict.resolution.chosenCandidateId);
  const keep = new Set(chosen ? isoDatesIn(chosen.value) : []);
  const out = new Map();
  for (const cand of conflict.candidates) {
    if (cand === chosen) continue;
    for (const iso of isoDatesIn(cand.value)) if (!keep.has(iso) && !out.has(iso)) out.set(iso, cand.value);
  }
  return out;
}

function sentencesOf(line) {
  return String(line)
    .split(/(?<=[.!?।])\s+|;\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * A rejected date still written for the decided fact anywhere in the content being published.
 * The same calendar date under another fact (a fee deadline, an exam date) is not reported; a
 * mention whose fact cannot be told is, so a person checks it.
 */
function rejectedValueMentions(text, conflicts) {
  const decided = conflicts.filter((c) => c.status === CONFLICT_STATUS.RESOLVED && c.resolution);
  if (!decided.length) return [];
  const targets = decided.map((c) => ({ conflict: c, dates: rejectedDatesOf(c) })).filter((t) => t.dates.size);
  if (!targets.length) return [];
  const out = [];
  let section = null;
  for (const raw of String(text || "").replace(/\r\n/g, "\n").split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const header = line.match(/^\[Section:\s*([^\]]+)\]/i);
    if (header) {
      section = header[1].trim();
      continue;
    }
    if (/^[^=]{1,120}=\s*https?:\/\//i.test(line)) continue;
    const dates = isoDatesIn(line);
    if (!dates.length) continue;
    const inDates = section != null && sectionIdentityKey(section) === "important_dates";
    const parsed = inDates ? parseDateLine(line) : parseKvRows(line)[0];
    const labelled = parsed && parsed.label ? dateFactLabels.classifyDateLabel(parsed.label) : null;
    for (const { conflict, dates: rejected } of targets) {
      const hits = dates.filter((d) => rejected.has(d));
      if (!hits.length) continue;
      let reason = null;
      if (labelled && labelled.confidence) {
        if (labelled.fact === conflict.fact) reason = "same_fact_row";
        else if (labelled.fact && dateFactLabels.relatedFacts(labelled.fact, conflict.fact)) reason = "related_fact_row";
        else if (!labelled.fact && labelled.candidates.includes(conflict.fact)) reason = "ambiguous_row";
      } else {
        for (const s of sentencesOf(line)) {
          if (!isoDatesIn(s).some((d) => rejected.has(d))) continue;
          const ctx = dateFactLabels.sentenceFactContext(s, conflict.fact);
          if (ctx !== "other_fact") {
            reason = ctx === "same_fact" ? "same_fact_context" : "ambiguous_context";
            break;
          }
        }
      }
      if (!reason) continue;
      out.push({
        conflictId: conflict.conflictId,
        fact: conflict.fact,
        factLabel: conflict.factLabel,
        rejectedValue: rejected.get(hits[0]),
        section: section || null,
        excerpt: clip(line, 200),
        reason
      });
    }
  }
  return out;
}

function isoOf(value) {
  const s = value == null ? "" : String(value).trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const dates = isoDatesIn(s);
  return dates.length === 1 ? dates[0] : "invalid";
}

/**
 * A Generator form date (e.g. Last Date) that disagrees with the value accepted for its fact.
 * An empty form value is not a disagreement; it is never filled in silently.
 */
function formFieldMismatches(conflicts, formDates) {
  const fields = plainObject(formDates);
  const out = [];
  for (const [field, fact] of Object.entries(FORM_DATE_FIELDS)) {
    const formIso = isoOf(fields[field]);
    if (!formIso) continue;
    for (const c of conflicts) {
      if (c.fact !== fact || c.status !== CONFLICT_STATUS.RESOLVED || !c.resolution) continue;
      const accepted = isoDatesIn(c.resolution.chosenValue);
      if (accepted.length === 1 && accepted[0] === formIso) continue;
      out.push({
        conflictId: c.conflictId,
        fact,
        factLabel: c.factLabel,
        field,
        formValue: String(fields[field]),
        acceptedValue: c.resolution.chosenValue,
        acceptedIso: accepted.length === 1 ? accepted[0] : null,
        rejectedValueMatch: rejectedDatesOf(c).has(formIso),
        reason: accepted.length === 1 ? "differs_from_accepted_value" : "accepted_value_not_a_single_date"
      });
    }
  }
  return out;
}

function gateOf(conflicts, failures, extra = {}) {
  const blocking = conflicts.filter((c) => c.status !== CONFLICT_STATUS.RESOLVED);
  const fieldMismatches = extra.fieldMismatches || [];
  const rejectedMentions = extra.rejectedMentions || [];
  const reviewRequired = extra.reviewRequired || [];
  return {
    allowed: blocking.length === 0 && failures.length === 0 && !fieldMismatches.length && !rejectedMentions.length && !reviewRequired.length,
    unresolved: blocking.filter((c) => c.status === CONFLICT_STATUS.UNRESOLVED).length,
    unableToVerify: blocking.filter((c) => c.status === CONFLICT_STATUS.UNABLE_TO_VERIFY).length,
    stale: blocking.filter((c) => c.staleResolution).length,
    resolved: conflicts.length - blocking.length,
    applyFailures: failures,
    fieldMismatches,
    rejectedMentions,
    reviewRequired
  };
}

/** Structured refusal code for a closed gate (most fundamental cause first). */
function gateRefusalCode(gate) {
  if (!gate || gate.allowed) return null;
  if (gate.unresolved - gate.stale > 0 || gate.unableToVerify > 0 || gate.applyFailures.length) return "date_conflict_unresolved";
  if (gate.stale > 0) return "date_conflict_stale";
  if (gate.fieldMismatches.length) return "date_conflict_field_mismatch";
  if (gate.rejectedMentions.length) return "date_conflict_rejected_value_in_content";
  return "date_review_required";
}

/**
 * Conflicts of the combined Manual Publish text with recorded decisions applied.
 * `text` is the content to show / publish: rejected rows removed, otherwise unchanged.
 * `formDates` are the Generator form date fields sent with the publish ({ lastDate }).
 * `scope` ({ recruitmentId, pageId }) is the publish target; decisions recorded for another are stale.
 */
function analyzeCombinedDates({ existingText, combinedText, updateText = null, resolutions = null, invalidations = null, formDates = null, scope = null } = {}) {
  const detected = detectDateConflicts({ existingText, combinedText, updateText });
  const conflicts = attachResolutions(detected.conflicts, resolutions, invalidations, scope);
  const applied = applyResolutions(combinedText, conflicts);
  const checked = applied.failures.length ? [] : conflicts;
  return {
    conflicts,
    equivalents: detected.equivalents,
    labelUpdates: detected.labelUpdates,
    text: applied.text,
    removedRows: applied.removed,
    gate: gateOf(conflicts, applied.failures, {
      fieldMismatches: formFieldMismatches(checked, formDates),
      rejectedMentions: rejectedValueMentions(applied.text, checked),
      reviewRequired: detected.reviewRequired
    })
  };
}

/**
 * Decisions invalidated by a draft save: a decision whose fact has different Important Dates
 * rows in the new body no longer applies (also if the rows later return to what they were).
 * @returns {object|null} the next invalidation ledger, or null when nothing changed
 */
function invalidationsAfterBodyChange({ previousBody, nextBody, resolutions, invalidations, at = new Date().toISOString() }) {
  const store = plainObject(resolutions);
  const ids = Object.keys(store);
  if (!ids.length || String(previousBody || "") === String(nextBody || "")) return null;
  const ledger = { ...plainObject(invalidations) };
  let changed = false;
  for (const id of ids) {
    const record = store[id];
    if (!record || typeof record !== "object") continue;
    const fact = typeof record.fact === "string" && dateFactLabels.DATE_FACTS[record.fact] ? record.fact : null;
    if (factRowsSignature(previousBody, fact) === factRowsSignature(nextBody, fact)) continue;
    const revision = Number(record.revision) || 0;
    if (ledger[id] && (Number(ledger[id].revision) || 0) >= revision) continue;
    ledger[id] = { revision, reason: "draft_dates_changed", at };
    changed = true;
  }
  return changed ? ledger : null;
}

function sameDate(value, comparable) {
  return value != null && String(value).trim() !== "" && dateComparable(value) === comparable;
}

function factOfEvidenceEntry(entry) {
  if (entry.label) return dateFactLabels.dateFactForLabel(entry.label);
  return entry.field ? dateFactLabels.dateFactForLabel(String(entry.field).replace(/_/g, " ")) : null;
}

/** Evidence already recorded for this exact value of this date; never inferred. */
function evidenceFor(fact, candidate, ctx) {
  const items = [];
  if (candidate.origin === "existing" || candidate.rows.some((r) => r.origin === "existing")) {
    const stored = ctx.existingFacts && typeof ctx.existingFacts === "object" ? ctx.existingFacts : null;
    if (stored) {
      const entries = [];
      for (const [name, v] of Object.entries(stored)) {
        if (name === "important_dates" && Array.isArray(v)) v.forEach((item) => item && entries.push({ ...item, field: "important_dates" }));
        else if (v && typeof v === "object" && !Array.isArray(v) && "value" in v) entries.push({ ...v, field: name, label: null });
      }
      for (const e of entries) {
        if (factOfEvidenceEntry(e) !== fact || !sameDate(e.value, candidate.comparable)) continue;
        items.push({
          origin: "existing",
          kind: "stored_verified_fact",
          page: e.page != null ? e.page : null,
          excerpt: e.evidence ? clip(e.evidence) : null,
          sourceVerified: e.sourceVerified === true,
          humanApproved: e.humanApproved === true,
          recordedBy: e.approvedBy || null,
          recordedAt: e.approvedAt || null
        });
      }
    }
  }
  if (candidate.origin === "proposed" || candidate.rows.some((r) => r.origin === "proposed")) {
    const fields = ctx.proposedEvidence && Array.isArray(ctx.proposedEvidence.fields) ? ctx.proposedEvidence.fields : [];
    for (const e of fields) {
      if (!e || factOfEvidenceEntry(e) !== fact || !sameDate(e.value, candidate.comparable)) continue;
      items.push({
        origin: "proposed",
        kind: "draft_source_evidence",
        page: e.page != null ? e.page : null,
        excerpt: e.evidence ? clip(e.evidence) : null,
        sourceFound: e.sourceFound === true,
        status: e.status || null
      });
    }
  }
  return items;
}

function sourceView(source) {
  if (!source) return null;
  return {
    name: source.name ? clip(source.name, 160) : null,
    url: safeLinkUrl(source.url),
    note: source.note ? clip(source.note, 200) : null,
    recordedAt: source.recordedAt || null
  };
}

/**
 * @param {object[]} conflicts annotated conflicts
 * @param {{ existingSource?: object|null, proposedSource?: object|null, existingFacts?: object|null, proposedEvidence?: object|null }} ctx
 */
function attachEvidence(conflicts, ctx = {}) {
  return conflicts.map((c) => ({
    ...c,
    candidates: c.candidates.map((cand) => {
      const evidence = evidenceFor(c.fact, cand, ctx);
      const hasExisting = cand.origin === "existing" || cand.rows.some((r) => r.origin === "existing");
      const hasProposed = cand.origin === "proposed" || cand.rows.some((r) => r.origin === "proposed");
      return {
        ...cand,
        sources: [hasExisting ? sourceView(ctx.existingSource) : null, hasProposed ? sourceView(ctx.proposedSource) : null].filter(Boolean),
        evidence,
        evidenceStatus: evidence.some((e) => e.excerpt) ? "available" : evidence.length ? "value_recorded_without_excerpt" : "unavailable"
      };
    })
  }));
}

module.exports = {
  FACT_TITLES,
  CONFLICT_STATUS,
  DECISIONS,
  CONFLICT_ID_RE,
  CANDIDATE_ID_RE,
  FORM_DATE_FIELDS,
  REVIEW_KINDS,
  safeLinkUrl,
  importantDatesRows,
  importantDatesLines,
  detectDateConflicts,
  attachResolutions,
  applyResolutions,
  analyzeCombinedDates,
  rejectedValueMentions,
  formFieldMismatches,
  gateRefusalCode,
  invalidationsAfterBodyChange,
  attachEvidence
};
