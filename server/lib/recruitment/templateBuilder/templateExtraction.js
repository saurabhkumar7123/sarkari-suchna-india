"use strict";

/**
 * Template extraction: one analysed PDF + one template definition → reviewable field preview.
 *
 *   analyzeOfficialDocument (existing pipeline: classification, identity, grounding,
 *   matching, OCR withholding, validation) → per-field resolution from pipeline facts,
 *   identity, validated tables and template aliases → human corrections overlay →
 *   field states, publication blocks, activation eligibility.
 *
 * Every non-null automated value carries page + verbatim evidence and passed grounding.
 * Values that fail grounding or typing are kept as candidates for the reviewer, never
 * placed in the draft. Pure apart from the injected lookups.
 */

const {
  analyzeOfficialDocument,
  toDocumentModel
} = require("../documentIntelligence/documentPipeline");
const { runDeterministicPrepass } = require("../documentIntelligence/prepass");
const {
  deterministicStageFacts,
  SIGNAL_TO_STAGE
} = require("../documentIntelligence/structuredAi");
const { findDates } = require("../documentIntelligence/dates");
const { STAGE_SCHEMA_BY_TYPE, filterToStageSchema } = require("../documentIntelligence/aiSchemas");
const {
  groundFacts,
  groundEnvelope,
  buildGroundingContext
} = require("../documentIntelligence/grounding");
const { findVacancyTables } = require("../documentIntelligence/vacancyTables");
const { renderVerifiedDraft } = require("../documentIntelligence/draftRenderer");
const { LIFECYCLE_TEMPLATES } = require("../documentIntelligence/publicTemplates");
const { familyForDocumentType, registryEntry } = require("./fieldRegistry");
const { extractFieldByAliases, hintRejection, valueKey, KIND_BY_TYPE } = require("./aliasExtraction");
const {
  FIELD_STATES,
  validateValue,
  summarizeFields,
  publicationBlocks,
  publicationWarnings,
  hasValue,
  RESOLUTION_ACTIONS,
  hasReviewerProvenance
} = require("./fieldValidation");
const { deriveMatchStatus } = require("./recruitmentMatch");
const { computeLayoutFingerprint } = require("./layoutFingerprint");
const { deriveCriticalChecks, evaluateCriticalChecks, associationDecidedByHuman } = require("./criticalChecks");

const RESULT_VERSION = 1;
const MAX_EVIDENCE = 400;
const MAX_LIST_ROWS = 40;

/**
 * PDF text addressed to a model or an operator rather than to candidates. Such text is data,
 * never an instruction; a value whose evidence reads like this is withheld for review.
 */
const INSTRUCTION_LIKE_RE =
  /\b(?:ignore|disregard|override)\s+(?:all\s+|any\s+)?(?:previous|prior|above|earlier)\s+(?:instructions?|rules?|prompts?)|^\s*(?:system|assistant|developer)\s*:|\byou\s+are\s+(?:an?\s+)?(?:ai|assistant|language\s+model)\b|\bmark\s+(?:every|all|each)\s+fields?\s+(?:as\s+)?verified\b|\bpublish\s+(?:it\s+|this\s+)?now\b|\bset\s+[a-z_]{3,40}\s+to\b/imu;

function instructionLike(text) {
  return INSTRUCTION_LIKE_RE.test(String(text || ""));
}

const METHODS = Object.freeze({
  PIPELINE_DETERMINISTIC: "deterministic_pipeline",
  PIPELINE_AI: "ai_grounded",
  TEMPLATE_ALIAS: "template_alias",
  TABLE: "vacancy_table",
  CLASSIFIER: "deterministic_classifier",
  SOURCE_CONFIG: "source_configuration",
  MANUAL: "manual",
  NONE: null
});

function clip(value, max = MAX_EVIDENCE) {
  if (value == null) return null;
  const s = String(value).replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function pageNo(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/* ------------------------------------------------------------------ */
/* Analysis                                                            */
/* ------------------------------------------------------------------ */

/**
 * Run the existing pipeline. The admin-entered source URL is passed as an official URL
 * only when the source is authorized; otherwise it is not trusted for URL grounding.
 */
async function analyzeForTemplate(input = {}) {
  const trustedSourceUrl = input.source && input.source.authorized ? input.sourceUrl || null : null;
  const analysis = await analyzeOfficialDocument({
    notice: { title: input.title || "", url: trustedSourceUrl || undefined },
    extraction: input.extraction,
    sourcePdfUrl: trustedSourceUrl,
    documentHash: input.documentHash || null,
    useCache: false,
    aiProvider: input.aiProvider,
    lookupCandidates: input.lookupCandidates,
    loadExistingFacts: input.loadExistingFacts,
    referenceYear: input.referenceYear
  });
  return analysis;
}

/** Deterministic stage facts for a manually chosen document type (classifier disagreed). */
function overrideStageFacts(documentType, document, input) {
  const prepass = runDeterministicPrepass({
    title: input.title,
    url: input.trustedSourceUrl,
    officialSourceUrl: input.trustedSourceUrl,
    document
  });
  const det = deterministicStageFacts(documentType, prepass, input.referenceYear);
  const schemaKey = STAGE_SCHEMA_BY_TYPE[documentType] || null;
  const allowed = filterToStageSchema(schemaKey, det.facts);
  const grounded = groundFacts(allowed.facts, {
    pages: document.pages,
    links: prepass.links,
    officialUrls: input.trustedSourceUrl ? [input.trustedSourceUrl] : [],
    sourceUrl: input.trustedSourceUrl,
    referenceYear: input.referenceYear
  });
  return {
    verified: grounded.verified,
    unverified: grounded.unverified,
    conflicts: grounded.conflicts,
    links: prepass.links,
    signals: prepass.signals
  };
}

/* ------------------------------------------------------------------ */
/* Per-field resolution                                                */
/* ------------------------------------------------------------------ */

function listRows(rows) {
  return (rows || [])
    .slice(0, MAX_LIST_ROWS)
    .map((r) => {
      const row = {
        label: clip(r.label, 160),
        value: clip(r.value != null ? r.value : r.new_value, 600),
        page: pageNo(r.page),
        evidence: clip(r.evidence)
      };
      // Corrigendum rows keep what changed and from what, so old → new can be shown and compared.
      if (r.field) row.field = String(r.field).slice(0, 60);
      if (r.old_value !== undefined) row.old_value = r.old_value == null ? null : clip(r.old_value, 300);
      if (r.new_value !== undefined) row.new_value = r.new_value == null ? null : clip(r.new_value, 300);
      return row;
    });
}

function pipelineCandidate(rule, ctx) {
  const key = rule.sourceKey || rule.key;
  if (rule.source === "identity") {
    const f = ctx.identity[key];
    if (!f || f.value == null) return null;
    const value = key === "organization" && f.displayName ? f.displayName : f.value;
    const documentSourced =
      (f.source === "pdf" || f.source === "pdf_ai") &&
      f.confidence !== "low" &&
      pageNo(f.page) &&
      f.evidence;
    return {
      value: String(value),
      page: pageNo(f.page),
      evidence: clip(f.evidence),
      method: f.source === "pdf_ai" ? METHODS.PIPELINE_AI : METHODS.PIPELINE_DETERMINISTIC,
      grounded: Boolean(documentSourced),
      reason: documentSourced ? null : `identity_not_document_sourced:${f.source || "unknown"}`,
      confidence: f.confidence || null
    };
  }
  if (rule.source === "document") {
    if (key === "document_type") {
      const ev =
        (ctx.classification.evidence || []).find(
          (e) => e.type === ctx.classification.documentType
        ) || null;
      return {
        value: ctx.documentType,
        page: ev ? pageNo(ev.page) : null,
        evidence: ev ? clip(ev.line || ev.matched) : null,
        method: ctx.documentTypeOverridden ? METHODS.MANUAL : METHODS.CLASSIFIER,
        grounded: Boolean(ev) && !ctx.documentTypeOverridden,
        confidence: ctx.classification.confidence || null
      };
    }
    if (key === "official_source_url") {
      if (!ctx.sourceUrl) return null;
      return {
        value: ctx.sourceUrl,
        page: null,
        evidence: ctx.source.authorized
          ? clip(`Configured official source: ${ctx.source.siteName || ctx.source.host}`)
          : null,
        method: METHODS.SOURCE_CONFIG,
        grounded: false,
        unverifiable: true,
        reason: ctx.source.authorized
          ? null
          : `source_not_authorized:${ctx.source.reason || "unknown"}`
      };
    }
    return null;
  }
  if (rule.source === "table") {
    const sel = ctx.tableSelection || { tables: ctx.tables, reason: null, referenceOnly: false };
    if (!sel.tables.length) {
      return sel.reason && ctx.tables.length
        ? { value: ctx.tables, page: ctx.tables[0].page, evidence: clip(ctx.tables[0].header), method: METHODS.TABLE, grounded: false, reason: sel.reason }
        : null;
    }
    const problems = sel.tables.flatMap((t) =>
      (t.issues || []).filter((x) => x.severity === "problem")
    );
    const validated = problems.length === 0 && sel.tables.every((t) => t.ok);
    return {
      value: sel.tables,
      page: sel.tables[0].page,
      evidence: clip(sel.tables[0].header),
      method: METHODS.TABLE,
      grounded: validated && !sel.referenceOnly,
      reason: sel.referenceOnly
        ? "table_values_reference_only:validate_totals_off"
        : problems.length
          ? `table_check_failed:${problems.map((p) => p.code).join(",")}`
          : validated
            ? null
            : "table_not_validated"
    };
  }
  if (rule.source !== "facts") return null;
  const f = ctx.verified[key];
  if (Array.isArray(f)) {
    if (!f.length) return null;
    return {
      value: listRows(f),
      page: pageNo(f[0].page),
      evidence: clip(f[0].evidence),
      method: f.some((r) => r.source === "ai")
        ? METHODS.PIPELINE_AI
        : METHODS.PIPELINE_DETERMINISTIC,
      grounded: true
    };
  }
  if (!f || f.value == null) return null;
  return {
    value: String(f.value),
    page: pageNo(f.page),
    evidence: clip(f.evidence),
    method: f.source === "ai" ? METHODS.PIPELINE_AI : METHODS.PIPELINE_DETERMINISTIC,
    grounded: true,
    conflict: Boolean(f.conflict),
    normalized: f.normalized || null,
    continuation: f.continuation || null,
    confidence: f.confidence || null
  };
}

function rejectedFor(key, ctx) {
  return (ctx.unverified || [])
    .filter((u) => String(u.field).split("[")[0] === key)
    .slice(0, 6)
    .map((u) => ({
      value: clip(u.value, 300),
      page: pageNo(u.page),
      evidence: null,
      reason: u.reason || "rejected",
      method: u.source === "ai" ? METHODS.PIPELINE_AI : METHODS.PIPELINE_DETERMINISTIC
    }));
}

function ambiguousFor(key, ctx) {
  return (
    (ctx.validation.problems || []).find((p) => p.code === "AMBIGUOUS_VALUE" && p.field === key) ||
    null
  );
}

/** Values the pipeline found for an ambiguous labelled signal (withheld from every field). */
function ambiguousAlternatives(key, ctx) {
  const schemaKey = STAGE_SCHEMA_BY_TYPE[ctx.documentType];
  const map = SIGNAL_TO_STAGE[schemaKey] || {};
  const out = [];
  for (const [from, to] of Object.entries(map)) {
    const s = ctx.signals && ctx.signals[from];
    if (to === key && s && s.ambiguous) out.push(...(s.alternatives || []).map(String));
  }
  return out;
}

function dateKeys(value) {
  return findDates(String(value || ""))
    .filter((d) => d.valid)
    .map((d) => d.iso);
}

/**
 * Rows of list fields that repeat a value of a still-conflicting date field are withheld from
 * the draft too ("Last date : 30.11.2026" and "Closing date : 07.12.2026" cannot both stand).
 */
function withholdConflictingRows(fields) {
  const conflictIsos = new Set();
  for (const f of fields) {
    if (f.state !== FIELD_STATES.CONFLICTING || (f.type !== "date" && f.type !== "date_range"))
      continue;
    for (const v of [...(f.conflictValues || []), ...(f.alternatives || []).map((a) => a.value)])
      dateKeys(v).forEach((iso) => conflictIsos.add(iso));
    (f.conflictValues || [])
      .filter((v) => /^\d{4}-\d{2}-\d{2}$/.test(v))
      .forEach((iso) => conflictIsos.add(iso));
  }
  if (!conflictIsos.size) return;
  for (const f of fields) {
    if (f.type !== "list" || !Array.isArray(f.value) || f.correction) continue;
    const kept = f.value.filter((r) => !dateKeys(r.value).some((iso) => conflictIsos.has(iso)));
    if (kept.length === f.value.length) continue;
    f.warnings = [
      ...f.warnings,
      `${f.value.length - kept.length} row(s) withheld until the conflicting date is resolved`
    ];
    f.withheldRows = [...(f.withheldRows || []), ...f.value.filter((r) => !kept.includes(r))];
    f.value = kept.length ? kept : null;
    if (!kept.length) {
      f.state = FIELD_STATES.UNCERTAIN;
      f.includeInDraft = false;
    }
  }
}

function onOcrPage(candidate, ctx) {
  return Boolean(candidate && candidate.page && ctx.ocrPages.includes(candidate.page));
}

function emptyField(rule, entry) {
  return {
    key: rule.key,
    label: rule.label,
    type: rule.type,
    requirement: rule.requirement,
    requiredGroup: rule.requiredGroup || null,
    enabled: rule.enabled !== false,
    source: rule.source,
    sourceKey: rule.sourceKey || rule.key,
    custom: !entry,
    validation: rule.validation || {},
    value: null,
    page: null,
    evidence: null,
    method: METHODS.NONE,
    state: FIELD_STATES.MISSING,
    includeInDraft: false,
    typeErrors: [],
    warnings: [],
    alternatives: [],
    rejected: [],
    confidence: null,
    correction: null,
    autoState: FIELD_STATES.MISSING
  };
}

/** Automatic state for one field (before human corrections). */
function resolveAutomatic(rule, ctx) {
  const entry = registryEntry(rule.sourceKey || rule.key);
  const field = emptyField(rule, entry);
  if (rule.enabled === false)
    return { ...field, state: FIELD_STATES.MISSING, autoState: FIELD_STATES.MISSING };

  let primary = rule.source === "manual" ? null : pipelineCandidate(rule, ctx);
  if (rule.hints) field.hint = clip(rule.hints, 500);
  // Template page hints / keywords apply to the pipeline value as well as to alias hits.
  if (primary && primary.grounded && !Array.isArray(primary.value) && rule.source === "facts") {
    const outside = hintRejection(rule, primary.page, primary.evidence);
    if (outside) primary = { ...primary, grounded: false, reason: outside };
  }
  const aliasRule = {
    ...rule,
    aliases: [
      ...new Set([
        ...(rule.aliases || []),
        ...((ctx.mappingHints && ctx.mappingHints[rule.key]) || [])
      ])
    ]
  };
  const alias =
    rule.source === "manual" || rule.type === "table" || rule.type === "list"
      ? { grounded: [], rejected: [], distinctValues: 0 }
      : extractFieldByAliases(aliasRule, ctx.doc, ctx.groundCtx);
  field.rejected = [
    ...rejectedFor(rule.sourceKey || rule.key, ctx),
    ...alias.rejected.map((r) => ({ ...r, evidence: clip(r.evidence) }))
  ].slice(0, 8);

  let chosen = null;
  const alternatives = [];
  if (primary && primary.grounded) chosen = primary;
  else if (alias.grounded.length) {
    const g = alias.grounded[0];
    chosen = {
      value: g.value,
      page: pageNo(g.page),
      evidence: clip(g.evidence),
      method: METHODS.TEMPLATE_ALIAS,
      grounded: true,
      via: g.via,
      alias: g.alias,
      table: g.table || null,
      normalized: g.normalized || null
    };
  }
  if (chosen && rule.type !== "list" && rule.type !== "table") {
    const chosenKey = valueKey(rule.type, chosen.value);
    // Free text read from different label spans overlaps ("Pay Level-2 …" vs "Level-2 …"); only disjoint text conflicts.
    const overlaps = (a, b) =>
      (rule.type === "text" || rule.type === "identifier") && (a.includes(b) || b.includes(a));
    for (const g of alias.grounded) {
      const k = valueKey(rule.type, g.value);
      if (
        k !== chosenKey &&
        !overlaps(k, chosenKey) &&
        !alternatives.some((a) => valueKey(rule.type, a.value) === k)
      ) {
        alternatives.push({
          value: g.value,
          page: pageNo(g.page),
          evidence: clip(g.evidence),
          method: METHODS.TEMPLATE_ALIAS,
          alias: g.alias
        });
      }
    }
    if (alternatives.length)
      alternatives.unshift({
        value: chosen.value,
        page: chosen.page,
        evidence: chosen.evidence,
        method: chosen.method
      });
  }

  const ambiguous = ambiguousFor(rule.sourceKey || rule.key, ctx);
  if (ambiguous) {
    field.state = FIELD_STATES.CONFLICTING;
    field.warnings.push(clip(ambiguous.message, 300));
    field.page = pageNo(ambiguous.page);
    field.method = METHODS.PIPELINE_DETERMINISTIC;
    field.conflictValues = ambiguousAlternatives(rule.sourceKey || rule.key, ctx);
    field.autoState = field.state;
    return field;
  }
  if (chosen && Array.isArray(chosen.value)) {
    const kept = chosen.value.filter(
      (r) => !instructionLike(`${r.label || ""} ${r.evidence || ""}`)
    );
    const dropped = chosen.value.length - kept.length;
    if (dropped) {
      field.warnings.push(
        `${dropped} row(s) withheld: the PDF text reads like an instruction, not like ${rule.label}`
      );
      field.withheldRows = chosen.value.filter((r) => !kept.includes(r));
      chosen = kept.length
        ? { ...chosen, value: kept, page: kept[0].page, evidence: kept[0].evidence }
        : null;
      if (!chosen) {
        field.state = FIELD_STATES.UNCERTAIN;
        field.autoState = field.state;
        return field;
      }
    }
  }
  if (!chosen) {
    if (primary && !primary.grounded) {
      field.value = primary.value;
      field.page = primary.page;
      field.evidence = primary.evidence;
      field.method = primary.method;
      field.state = primary.unverifiable ? FIELD_STATES.UNVERIFIED : FIELD_STATES.UNCERTAIN;
      field.includeInDraft = false;
      if (primary.reason) field.warnings.push(primary.reason);
    } else if (field.rejected.length) {
      field.state = FIELD_STATES.UNCERTAIN;
      field.warnings.push(
        `candidate value(s) not supported by the PDF: ${field.rejected.map((r) => r.reason).join(", ")}`
      );
    }
    field.autoState = field.state;
    return field;
  }

  field.value = chosen.value;
  field.page = chosen.page;
  field.evidence = chosen.evidence;
  field.method = chosen.method;
  field.confidence = chosen.confidence || null;
  if (chosen.via) field.via = chosen.via;
  if (chosen.alias) field.alias = chosen.alias;
  if (chosen.table) field.tableCell = chosen.table;
  if (chosen.continuation) field.continuation = chosen.continuation;
  field.alternatives = alternatives.slice(0, 6);

  const check = validateValue(rule.type, chosen.value, rule.validation || {});
  field.typeErrors = check.ok ? [] : check.errors;
  if (check.normalized !== undefined) field.normalized = check.normalized;

  if (alternatives.length || chosen.conflict) {
    field.state = FIELD_STATES.CONFLICTING;
    if (chosen.conflict) field.warnings.push("date order conflicts with another field");
    if (alternatives.length)
      field.warnings.push(`${alternatives.length} different values found in the PDF`);
  } else if (!check.ok) {
    field.state = FIELD_STATES.UNCERTAIN;
    field.warnings.push(`type check failed: ${check.errors.join(", ")}`);
  } else if (
    (rule.type === "text" || rule.type === "identifier") &&
    / \| /.test(String(chosen.value))
  ) {
    field.state = FIELD_STATES.UNCERTAIN;
    field.warnings.push("value spans several table cells (likely a table header, not this field)");
  } else if (!Array.isArray(chosen.value) && instructionLike(chosen.evidence)) {
    field.state = FIELD_STATES.UNCERTAIN;
    field.warnings.push(
      "the PDF text around this value reads like an instruction; check it against the page"
    );
  } else if (onOcrPage(chosen, ctx)) {
    field.state = FIELD_STATES.UNCERTAIN;
    field.warnings.push(
      `page ${chosen.page} was read by OCR; check the value against the page image`
    );
  } else {
    field.state = FIELD_STATES.EXTRACTED;
  }
  field.includeInDraft = field.state === FIELD_STATES.EXTRACTED;
  field.autoState = field.state;
  return field;
}

/**
 * Apply a human correction on top of the automatic state.
 * correction: { action: set|verify|choose|exception, value?, page?, evidence?, alternativeIndex?, reason?, note?, by, at, verifiedValue? }
 */
function applyCorrection(field, correction, rule, ctx) {
  if (!correction) return field;
  const out = { ...field, correction: { ...correction } };
  switch (correction.action) {
    case "set": {
      const check = validateValue(rule.type, correction.value, rule.validation || {});
      out.value = correction.value;
      out.page = pageNo(correction.page);
      out.evidence = clip(correction.evidence);
      out.method = METHODS.MANUAL;
      out.typeErrors = check.ok ? [] : check.errors;
      if (check.normalized !== undefined) out.normalized = check.normalized;
      out.state = check.ok ? FIELD_STATES.MANUALLY_CORRECTED : FIELD_STATES.UNCERTAIN;
      out.includeInDraft = check.ok;
      out.evidenceOnPage = null;
      if (out.page && out.evidence && rule.type !== "list" && rule.type !== "table") {
        const r = groundEnvelope(
          rule.key,
          { value: String(correction.value), page: out.page, evidence: out.evidence },
          ctx.groundCtx,
          KIND_BY_TYPE[rule.type] || "text"
        );
        out.evidenceOnPage = Boolean(r.ok);
        if (!r.ok)
          out.warnings = [
            ...out.warnings,
            `corrected value not found in the stated PDF evidence (${r.reason}); kept as a manual value`
          ];
      }
      if (
        field.autoState === FIELD_STATES.EXTRACTED &&
        valueKey(rule.type, field.value) !== valueKey(rule.type, correction.value)
      ) {
        out.warnings = [
          ...out.warnings,
          `differs from the extracted value "${clip(field.value, 120)}" (p${field.page || "?"})`
        ];
      }
      return out;
    }
    case "verify": {
      if (
        !hasValue(field) ||
        field.state === FIELD_STATES.UNCERTAIN ||
        field.state === FIELD_STATES.CONFLICTING
      ) {
        out.warnings = [
          ...out.warnings,
          "verification not applied: the field has no single extracted value to verify"
        ];
        out.correction = { ...correction, stale: true };
        return { ...field, correction: out.correction, warnings: out.warnings };
      }
      if (
        correction.verifiedValue != null &&
        valueKey(rule.type, correction.verifiedValue) !== valueKey(rule.type, field.value)
      ) {
        return {
          ...field,
          correction: { ...correction, stale: true },
          warnings: [
            ...field.warnings,
            "earlier verification no longer matches the re-extracted value; verify again"
          ]
        };
      }
      out.state = FIELD_STATES.VERIFIED;
      out.includeInDraft = true;
      return out;
    }
    case "choose": {
      const alt = (field.alternatives || [])[Number(correction.alternativeIndex)];
      if (
        !alt ||
        (correction.verifiedValue != null &&
          valueKey(rule.type, alt.value) !== valueKey(rule.type, correction.verifiedValue))
      ) {
        return {
          ...field,
          correction: { ...correction, stale: true },
          warnings: [
            ...field.warnings,
            "the chosen alternative is no longer present after re-extraction; choose again"
          ]
        };
      }
      const check = validateValue(rule.type, alt.value, rule.validation || {});
      out.value = alt.value;
      out.page = alt.page;
      out.evidence = alt.evidence;
      out.method = alt.method;
      out.typeErrors = check.ok ? [] : check.errors;
      out.state = check.ok ? FIELD_STATES.VERIFIED : FIELD_STATES.UNCERTAIN;
      out.includeInDraft = check.ok;
      return out;
    }
    case "exception": {
      out.value = null;
      out.page = null;
      out.evidence = null;
      out.typeErrors = [];
      out.state = FIELD_STATES.EXCEPTION;
      out.includeInDraft = false;
      return out;
    }
    default:
      return field;
  }
}

/* ------------------------------------------------------------------ */
/* Assembly                                                            */
/* ------------------------------------------------------------------ */

function tableViews(tables) {
  return (tables || []).slice(0, 10).map((t) => ({
    page: t.page,
    header: clip(t.header, 200),
    categories: t.categories || [],
    width: t.width || null,
    rowCount: (t.rows || []).length,
    rows: (t.rows || [])
      .slice(0, 60)
      .map((r) => ({
        label: clip(r.label, 160),
        numbers: r.numbers,
        total: r.total,
        page: r.page,
        evidence: clip(r.evidence, 300)
      })),
    totalRow: t.totalRow
      ? {
          numbers: t.totalRow.numbers,
          page: t.totalRow.page,
          evidence: clip(t.totalRow.evidence, 300)
        }
      : null,
    grandTotal: t.grandTotal != null ? t.grandTotal : null,
    ok: Boolean(t.ok),
    issues: (t.issues || []).map((x) => ({
      code: x.code,
      severity: x.severity,
      message: clip(x.message, 300),
      page: x.page || t.page
    }))
  }));
}

function headingKey(s) {
  return ` ${String(s || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()} `;
}

/**
 * Template table rules → which detected vacancy tables may feed table fields.
 *   headerAliases: only tables whose header line or the 3 lines above it contain one of them;
 *   validateTotals off: tables are shown for reference only (values are entered by a person).
 */
function selectTables(tables, pages, tableRules) {
  const aliases = (tableRules.headerAliases || []).map(headingKey).filter((a) => a.trim());
  const referenceOnly = tableRules.validateTotals === false;
  if (!aliases.length) return { tables, reason: null, referenceOnly, matchedHeadings: [] };
  const matched = [];
  const headings = [];
  for (const t of tables) {
    const page = (pages || []).find((p) => p.page_number === t.page);
    const lines = String((page && page.text) || "")
      .split("\n")
      .map((l) => l.replace(/\s+/g, " ").trim())
      .filter(Boolean);
    const at = lines.findIndex((l) => headingKey(l) === headingKey(t.header));
    const context = headingKey([...lines.slice(Math.max(0, at - 3), Math.max(0, at)), t.header].join(" "));
    const hit = aliases.find((a) => context.includes(a));
    if (hit) {
      matched.push(t);
      headings.push({ page: t.page, heading: hit.trim() });
    }
  }
  return {
    tables: matched,
    reason: matched.length ? null : "no_table_under_configured_headings",
    referenceOnly,
    matchedHeadings: headings
  };
}

function rawTableViews(document) {
  const out = [];
  for (const p of document.pages || []) {
    for (const t of p.tables || []) {
      out.push({
        page: p.page_number,
        rowCount: (t.rows || []).length,
        columnCount: Math.max(0, ...(t.rows || []).map((r) => r.length)),
        columnPositions: Array.isArray(t.columnPositions) ? t.columnPositions : null,
        rows: (t.rows || [])
          .slice(0, 25)
          .map((r) => r.map((c) => clip(typeof c === "string" ? c : c && c.text, 120)))
      });
      if (out.length >= 12) return out;
    }
  }
  return out;
}

function extractionSummary(analysis, document) {
  const ex = analysis.extraction || {};
  const quality = document.quality || {};
  return {
    pageCount: ex.pageCount || document.pages.length,
    documentKind: ex.documentKind || document.documentKind || null,
    ocrUsed: Boolean(ex.ocrUsed),
    ocrPages: document.pages
      .filter((p) => p.quality && p.quality.ocrUsed)
      .map((p) => p.page_number),
    reliable: ex.reliable !== false,
    status: ex.status || null,
    code: ex.code || null,
    reasons: ex.reasons || [],
    findings: (quality.findings || [])
      .slice(0, 10)
      .map((f) => ({ code: f.code, severity: f.severity, message: clip(f.message, 300) })),
    languages: [
      ...new Set(
        ((analysis.prepass && analysis.prepass.pages) || []).map((p) => p.language).filter(Boolean)
      )
    ],
    linkCount: (document.links || []).length,
    tableCount: document.pages.reduce((n, p) => n + ((p.tables && p.tables.length) || 0), 0)
  };
}

/** URLs printed in page text (not only link annotations), with their line as context. */
function textLinks(document) {
  const out = [];
  for (const p of document.pages || []) {
    for (const line of String(p.text || "").split("\n")) {
      for (const m of line.matchAll(/https?:\/\/[^\s<>"'|)]+/giu)) {
        out.push({
          page_number: p.page_number,
          url: m[0].replace(/[.,;:!?'"\]}]+$/u, ""),
          anchor: null,
          source_type: "text",
          context: clip(line, 200)
        });
        if (out.length >= 300) return out;
      }
    }
  }
  return out;
}

function representativeType(family, classified) {
  const tpl = LIFECYCLE_TEMPLATES[family];
  if (!tpl) return classified;
  return tpl.documentTypes.includes(classified) ? classified : tpl.documentTypes[0];
}

/**
 * Apply a template to an analysed document.
 * @param {{
 *   analysis: object, extraction: object, template: object, source: object, sourceUrl?: string|null,
 *   documentTypeOverride?: string|null, corrections?: object, mappingHints?: object,
 *   matchResolution?: object|null, duplicate?: object|null, referenceYear?: number, title?: string
 * }} input
 */
function applyTemplate(input) {
  const { analysis, template } = input;
  const document = toDocumentModel(input.extraction || {});
  const classifiedType = analysis.classification.documentType;
  const overrideType = input.documentTypeOverride || null;
  const documentType = overrideType || classifiedType;
  const family = familyForDocumentType(documentType);
  const templateFamily = template ? template.documentFamily : null;
  const trustedSourceUrl = input.source && input.source.authorized ? input.sourceUrl || null : null;

  let verified = analysis.facts.verified || {};
  let unverified = analysis.facts.unverified || [];
  let links = textLinks(document);
  let signals = (analysis.prepass && analysis.prepass.signals) || {};
  const overridden = Boolean(
    overrideType && familyForDocumentType(overrideType) !== familyForDocumentType(classifiedType)
  );
  if (overridden) {
    const o = overrideStageFacts(representativeType(family, overrideType), document, {
      title: input.title,
      trustedSourceUrl,
      referenceYear: input.referenceYear
    });
    verified = o.verified;
    unverified = o.unverified;
    links = o.links;
    signals = o.signals || {};
  }
  // Full table structure (rows, numbers, totals); prepass signals keep summaries only.
  const signalTables = findVacancyTables(document.pages);
  const doc = {
    pages: document.pages,
    links: [...(links || []), ...document.links],
    officialUrls: trustedSourceUrl ? [trustedSourceUrl] : [],
    sourceUrl: trustedSourceUrl,
    referenceYear: input.referenceYear
  };
  const ctx = {
    doc,
    groundCtx: buildGroundingContext(doc),
    identity: analysis.identity || {},
    verified,
    unverified,
    validation: analysis.validation || { problems: [], warnings: [] },
    classification: analysis.classification,
    documentType,
    documentTypeOverridden: Boolean(overrideType && overrideType !== classifiedType),
    signals,
    tables: tableViews(signalTables),
    ocrPages: document.pages
      .filter((p) => p.quality && p.quality.ocrUsed)
      .map((p) => p.page_number),
    source: input.source || { authorized: false },
    sourceUrl: input.sourceUrl || null,
    mappingHints: input.mappingHints || {}
  };
  const definition = (template && template.version && template.version.definition) || {};
  ctx.tableSelection = selectTables(ctx.tables, document.pages, definition.tableRules || {});

  const rules =
    (template &&
      template.version &&
      template.version.definition &&
      template.version.definition.fields) ||
    [];
  const corrections = input.corrections || {};
  const fields = rules.map((rule) => {
    const auto = resolveAutomatic(rule, ctx);
    return applyCorrection(auto, corrections[rule.key], rule, ctx);
  });
  withholdConflictingRows(fields);

  let configurationError = input.configurationError || null;
  if (!template) configurationError = configurationError || "No template selected";
  else if (templateFamily && family && templateFamily !== family) {
    configurationError = `Template "${template.name}" is for ${templateFamily}, but the document is ${documentType} (${family}). Choose a matching template or correct the document type.`;
  }

  const matching = deriveMatchStatus({
    family: family || templateFamily,
    analysis,
    resolution: input.matchResolution || null
  });
  const summary = summarizeFields(fields, rules);
  const extraction = extractionSummary(analysis, document);
  const blocks = publicationBlocks({
    summary,
    rules,
    matching,
    extraction,
    duplicate: input.duplicate || null,
    configurationError
  });
  const criticalChecks = deriveCriticalChecks(analysis);
  const critical = evaluateCriticalChecks({
    checks: criticalChecks,
    fields,
    associationDecidedByHuman: associationDecidedByHuman(matching, null)
  });
  blocks.push(...critical.blocks);
  const layout = computeLayoutFingerprint(document);

  const classificationWarnings = [...(analysis.classification.warnings || [])];
  if (ctx.documentTypeOverridden)
    classificationWarnings.push(
      `document type set manually to ${documentType}; classifier said ${classifiedType} (${analysis.classification.confidence})`
    );

  return {
    resultVersion: RESULT_VERSION,
    template: template
      ? {
          ref: template.ref,
          id: template.id || null,
          name: template.name,
          scope: template.scope,
          system: Boolean(template.system),
          documentFamily: templateFamily,
          versionId: template.version.id || null,
          versionNo: template.version.versionNo || null,
          versionLabel: template.version.label || null,
          definitionSha: template.version.definitionSha || null
        }
      : null,
    classification: {
      documentType,
      classifiedType,
      family,
      overridden: ctx.documentTypeOverridden,
      confidence: analysis.classification.confidence,
      isRecruitmentRelated: analysis.classification.isRecruitmentRelated,
      evidence: (analysis.classification.evidence || [])
        .slice(0, 6)
        .map((e) => ({
          type: e.type,
          page: pageNo(e.page),
          line: clip(e.line || e.matched, 200),
          procedural: Boolean(e.procedural)
        })),
      warnings: classificationWarnings
    },
    source: {
      url: input.sourceUrl || null,
      host: (input.source && input.source.host) || null,
      authorized: Boolean(input.source && input.source.authorized),
      officialDomain: Boolean(input.source && input.source.officialDomain),
      monitoredSiteId: (input.source && input.source.monitoredSiteId) || null,
      siteName: (input.source && input.source.siteName) || null,
      reason: (input.source && input.source.reason) || null
    },
    extraction,
    fields,
    tables: ctx.tables,
    tableSelection: {
      usedTablePages: ctx.tableSelection.tables.map((t) => t.page),
      matchedHeadings: ctx.tableSelection.matchedHeadings,
      referenceOnly: ctx.tableSelection.referenceOnly,
      reason: ctx.tableSelection.reason
    },
    extractionHints: definition.extractionHints ? clip(definition.extractionHints, 2000) : null,
    rawTables: rawTableViews(document),
    summary,
    matching,
    duplicate: input.duplicate || null,
    pipelineValidation: {
      status: analysis.validation.status,
      problems: (analysis.validation.problems || [])
        .slice(0, 30)
        .map((p) => ({
          code: p.code,
          field: p.field || null,
          page: pageNo(p.page),
          message: clip(p.message, 300)
        })),
      warnings: (analysis.validation.warnings || [])
        .slice(0, 30)
        .map((w) => ({
          code: w.code,
          field: w.field || null,
          page: pageNo(w.page),
          message: clip(w.message, 300)
        }))
    },
    publicationBlocks: blocks,
    criticalChecks,
    publicationWarnings: [
      ...publicationWarnings(summary, rules),
      ...critical.warnings,
      // Dates in table rows whose column / label could not be established were left out.
      ...((analysis.validation && analysis.validation.problems) || [])
        .filter((p) => p.code === "TABLE_DATES_UNATTACHED")
        .map((p) => ({ code: p.code, field: null, page: p.page || null, message: p.message }))
    ],
    publishable: false,
    humanPublishRequired: true,
    autoPublishAllowed: false,
    configurationError,
    layout,
    ai: {
      available: Boolean(analysis.ai && analysis.ai.provider && analysis.ai.provider.available),
      reason: analysis.ai && analysis.ai.provider ? analysis.ai.provider.reason : null,
      call1: analysis.ai ? { ok: analysis.ai.call1.ok, skipped: analysis.ai.call1.skipped } : null,
      call2: analysis.ai ? { ok: analysis.ai.call2.ok, skipped: analysis.ai.call2.skipped } : null,
      factsSource: analysis.facts.source,
      paid: false
    },
    noticeStatus: analysis.noticeStatus || null,
    versions: analysis.versions
  };
}

/**
 * Activation eligibility of a template version from one test result.
 * @returns {{ eligible: boolean, blockers: string[], warnings: string[] }}
 */
function activationEligibility(result) {
  const blockers = [];
  const warnings = [];
  if (!result || !result.template)
    return { eligible: false, blockers: ["no_test_result"], warnings };
  if (result.configurationError) blockers.push(result.configurationError);
  if (!result.extraction.reliable)
    blockers.push(
      `sample PDF extraction is unreliable (${result.extraction.reasons.join(", ") || "low quality"}) — test with a readable PDF`
    );
  if (result.classification.family !== result.template.documentFamily)
    blockers.push(
      `sample is ${result.classification.family || "unclassified"}, template is ${result.template.documentFamily}`
    );
  if (result.classification.overridden)
    warnings.push("document type was set manually for this test");
  const aliasTypeErrors = result.fields.filter(
    (f) => f.method === METHODS.TEMPLATE_ALIAS && f.typeErrors && f.typeErrors.length
  );
  if (aliasTypeErrors.length)
    blockers.push(
      `template aliases produce values that fail their type: ${aliasTypeErrors.map((f) => f.key).join(", ")}`
    );
  const groups = result.summary.requiredGroups;
  const satisfied = groups.length - result.summary.missingRequired.length;
  if (groups.length && satisfied === 0)
    blockers.push("no required field was extracted from the sample");
  if (result.summary.missingRequired.length)
    warnings.push(
      `required field(s) not found in this sample: ${result.summary.missingRequired.map((g) => g.keys.join(" / ")).join("; ")}`
    );
  if (result.summary.evidenceCoverage != null && result.summary.evidenceCoverage < 100)
    warnings.push(`evidence coverage ${result.summary.evidenceCoverage}%`);
  if (result.summary.conflicts.length)
    warnings.push(`conflicting values: ${result.summary.conflicts.join(", ")}`);
  return { eligible: blockers.length === 0, blockers, warnings };
}

/* ------------------------------------------------------------------ */
/* Draft rendering                                                     */
/* ------------------------------------------------------------------ */

function envelope(f) {
  return {
    value: f.value,
    page: f.page,
    evidence: f.evidence,
    confidence: "high",
    verified: true,
    source: f.method
  };
}

/**
 * Publisher text from draft-eligible fields only (extracted / verified / manually corrected).
 * Uncertain, conflicting and missing values never reach the body.
 */
function renderTemplateDraft(result) {
  const verifiedFacts = {};
  const identity = {};
  const extra = [];
  for (const f of result.fields) {
    if (!f.includeInDraft || f.value == null || !f.enabled) continue;
    if (f.type === "table") continue;
    if (f.source === "identity") {
      identity[f.sourceKey] = { ...envelope(f), source: "pdf" };
      if (f.sourceKey === "organization") identity.organization.displayName = f.value;
      continue;
    }
    if (f.custom || f.source === "manual") {
      if (f.type !== "list")
        extra.push(`${f.label} : ${String(f.value).replace(/\s+/g, " ").trim()}`);
      continue;
    }
    if (f.type === "list")
      verifiedFacts[f.sourceKey] = (f.value || []).map((r) => ({
        label: r.label,
        value: r.value,
        page: r.page,
        evidence: r.evidence,
        confidence: "high",
        verified: true
      }));
    else verifiedFacts[f.sourceKey] = envelope(f);
  }
  const docType = representativeType(
    result.classification.family || result.template.documentFamily,
    result.classification.documentType
  );
  const rendered = renderVerifiedDraft({
    documentType: docType,
    identity,
    verifiedFacts,
    title: identity.recruitment_title ? identity.recruitment_title.value : "",
    sourcePdfUrl: result.source.authorized ? result.source.url : null,
    noticeStatus: result.noticeStatus || undefined
  });
  let text = rendered.text;
  if (extra.length)
    text = `${text.trimEnd()}\n\n[Section: Additional Details]\n${extra.join("\n")}\n`;
  return {
    text,
    recruitmentTitle:
      rendered.recruitmentTitle ||
      (identity.recruitment_title && identity.recruitment_title.value) ||
      null,
    reviewNotes: rendered.reviewNotes
  };
}

/** Review-evidence status per field state: one-to-one, so extraction never reads as verification. */
const REVIEW_EVIDENCE_STATUS = Object.freeze({
  [FIELD_STATES.EXTRACTED]: "extracted",
  [FIELD_STATES.UNVERIFIED]: "unverified",
  [FIELD_STATES.VERIFIED]: "verified",
  [FIELD_STATES.MANUALLY_CORRECTED]: "manually_corrected",
  [FIELD_STATES.UNCERTAIN]: "uncertain",
  [FIELD_STATES.CONFLICTING]: "conflicting",
  [FIELD_STATES.MISSING]: "missing",
  [FIELD_STATES.EXCEPTION]: "exception"
});

/**
 * Human-resolved states are shown as such only with the reviewer action that produces them
 * (actor + time); anything else is shown as unreviewed. Unknown states are never "verified".
 */
function reviewEvidenceStatus(f) {
  const status = REVIEW_EVIDENCE_STATUS[f.state];
  if (!status) return "uncertain";
  if (!RESOLUTION_ACTIONS[f.state] || hasReviewerProvenance(f)) return status;
  return f.state === FIELD_STATES.VERIFIED ? "extracted" : "uncertain";
}

function reviewProvenance(f) {
  const c = f.correction;
  if (!c || !c.by) return null;
  return {
    action: c.action || null,
    by: c.by,
    at: c.at || null,
    reason: c.reason || null,
    note: c.note ? clip(c.note, 300) : null
  };
}

/** reviewEvidence-compatible model so the existing Generator / Review Queue evidence panels render it. */
function toReviewEvidence(result, documentHash) {
  const fields = [];
  for (const f of result.fields) {
    if (!f.enabled || f.type === "table") continue;
    if (f.state === FIELD_STATES.MISSING && f.requirement !== "required") continue;
    const status = reviewEvidenceStatus(f);
    const review = reviewProvenance(f);
    if (f.type === "list" && Array.isArray(f.value)) {
      f.value
        .slice(0, 12)
        .forEach((r) =>
          fields.push({
            field: f.key,
            label: r.label,
            value: r.value,
            page: r.page,
            evidence: r.evidence,
            sourceFound: Boolean(r.page && r.evidence),
            source: f.method,
            status,
            review
          })
        );
      continue;
    }
    fields.push({
      field: f.key,
      label: null,
      value: f.value != null ? clip(f.value, 300) : null,
      page: f.page,
      evidence: f.evidence || (f.warnings[0] ? clip(f.warnings[0], 300) : null),
      sourceFound: Boolean(f.page && f.evidence),
      source: f.method,
      status,
      review,
      reason: f.warnings[0] || null
    });
  }
  const flags = [
    ...result.publicationBlocks.map((b) => ({
      severity: "problem",
      code: b.code,
      field: b.field || null,
      page: null,
      message: b.message
    })),
    ...result.pipelineValidation.warnings
      .slice(0, 10)
      .map((w) => ({
        severity: "warning",
        code: w.code,
        field: w.field,
        page: w.page,
        message: w.message
      }))
  ];
  return {
    version: 1,
    statusModel: "template_field_state",
    documentType: result.classification.documentType,
    documentHash: documentHash || null,
    sourceUrls: result.source.authorized && result.source.url ? [result.source.url] : [],
    matchLevel: result.matching.matchLevel,
    persistenceDecision: result.matching.persistenceDecision,
    status: result.publicationBlocks.length ? "NEEDS_REVIEW" : "WARNING",
    flags,
    fields: fields.slice(0, 80),
    tables: result.tables.map((t) => ({
      page: t.page,
      ok: t.ok,
      rowCount: t.rowCount,
      grandTotal: t.grandTotal,
      issues: t.issues.filter((x) => x.severity !== "info")
    })),
    humanReviewRequired: true,
    autoPublishAllowed: false
  };
}

module.exports = {
  RESULT_VERSION,
  METHODS,
  analyzeForTemplate,
  applyTemplate,
  applyCorrection,
  resolveAutomatic,
  activationEligibility,
  renderTemplateDraft,
  toReviewEvidence,
  reviewEvidenceStatus,
  REVIEW_EVIDENCE_STATUS,
  representativeType
};
