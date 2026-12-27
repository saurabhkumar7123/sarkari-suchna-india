"use strict";

/**
 * Important Links conflicts in the content Manual Publish writes for a recruitment-bound draft:
 * one link label with its published URL and a different URL in the update. The structured merge
 * keeps both rows (reason same_label_different_url, see combinedPublishContent linkGate); neither
 * URL replaces the other until a reviewer records a decision:
 *   accept_replacement — the published row is removed, the update's URL takes its place;
 *   keep_existing      — the update's row is removed, the published URL stays;
 *   keep_for_review    — both stay and Manual Publish stays blocked.
 * A decision is bound to the label's rows it was made for (`basis`) and to the Recruitment /
 * canonical page; otherwise it is stale and never applies. Rows under other labels are never
 * touched. Every row a decision removes must be found, and the kept row must remain; otherwise
 * nothing is changed and the failure is reported (publish refuses).
 *
 * Deterministic and read-only: no AI, no fetch, no recruitment matching.
 */

const crypto = require("crypto");
const { parsePublisherDocument, labelKey, linkUrlKey, sectionIdentityKey } = require("./preparationPipeline/structuredNormalizeMerge");
const { parseLinkLines } = require("../generatorIntelligence/linkClassification");

const DECISIONS = Object.freeze({
  ACCEPT_REPLACEMENT: "accept_replacement",
  KEEP_EXISTING: "keep_existing",
  KEEP_FOR_REVIEW: "keep_for_review"
});

const LINK_CONFLICT_STATUS = Object.freeze({
  UNRESOLVED: "unresolved",
  RESOLVED: "resolved",
  KEEP_FOR_REVIEW: "keep_for_review"
});

const CONFLICT_ID_RE = /^lc-[0-9a-f]{16}$/;

function sha(text, length) {
  return crypto.createHash("sha256").update(String(text)).digest("hex").slice(0, length);
}

function plainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

/** Important Links rows of `text` whose label has this label key. */
function linkRowsOf(text, key) {
  const section = parsePublisherDocument(String(text || "")).map.get("important_links");
  if (!section) return [];
  return String(section.body)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .flatMap((l) => parseLinkLines(l))
    .filter((p) => p && p.url && labelKey(p.label) === key);
}

function decisionBasis(key, existingText, updateText) {
  const sig = (text) =>
    linkRowsOf(text, key)
      .map((r) => linkUrlKey(r.url))
      .sort()
      .join("\n");
  return `b1-${sha(`${key}\n--existing--\n${sig(existingText)}\n--update--\n${sig(updateText)}`, 16)}`;
}

/**
 * Link conflicts from the merge's Change Proposal (fields with reason same_label_different_url).
 * @param {{ changeProposal: object, existingText: string, updateText: string }} input
 */
function detectLinkConflicts({ changeProposal, existingText, updateText }) {
  const fields = changeProposal && changeProposal.linkGate && Array.isArray(changeProposal.linkGate.conflicts) ? changeProposal.linkGate.conflicts : [];
  const seen = new Set();
  const out = [];
  for (const f of fields) {
    const key = labelKey(f.label);
    const conflictId = `lc-${sha(`${key}|${linkUrlKey(f.current)}|${linkUrlKey(f.proposed)}`, 16)}`;
    if (seen.has(conflictId)) continue;
    seen.add(conflictId);
    out.push({ ...f, conflictId, labelKey: key, basis: decisionBasis(key, existingText, updateText) });
  }
  return out;
}

function scopeMismatch(record, scope) {
  if (!scope) return false;
  const differs = (recorded, current) => recorded != null && current != null && Number(recorded) !== Number(current);
  return differs(record.recruitmentId, scope.recruitmentId) || differs(record.pageId, scope.pageId);
}

function staleReasonOf(record, conflict, scope) {
  if (typeof record.basis !== "string" || !record.basis) return "decision_basis_not_recorded";
  if (scopeMismatch(record, scope)) return "recruitment_changed_since_decision";
  if (record.basis !== conflict.basis) return "links_changed_since_decision";
  if (linkUrlKey(record.currentUrl) !== linkUrlKey(conflict.current) || linkUrlKey(record.proposedUrl) !== linkUrlKey(conflict.proposed)) return "links_changed_since_decision";
  return null;
}

function resolutionView(record) {
  return {
    decision: record.decision,
    keptUrl: record.keptUrl || null,
    removedUrl: record.removedUrl || null,
    reason: record.reason || null,
    by: record.by || null,
    at: record.at || null,
    revision: Number(record.revision) || 0
  };
}

/** Status from the decision recorded for each conflict id (server-owned draft metadata). */
function attachLinkResolutions(conflicts, resolutions, scope = null) {
  const store = plainObject(resolutions);
  return conflicts.map((c) => {
    const record = Object.prototype.hasOwnProperty.call(store, c.conflictId) ? store[c.conflictId] : null;
    if (!record || typeof record !== "object") return { ...c, status: LINK_CONFLICT_STATUS.UNRESOLVED, resolution: null, revision: 0 };
    const revision = Number(record.revision) || 0;
    const stale = staleReasonOf(record, c, scope);
    if (stale) return { ...c, status: LINK_CONFLICT_STATUS.UNRESOLVED, resolution: null, revision, staleResolution: { reason: stale, previous: resolutionView(record) } };
    if (record.decision === DECISIONS.KEEP_FOR_REVIEW) return { ...c, status: LINK_CONFLICT_STATUS.KEEP_FOR_REVIEW, resolution: resolutionView(record), revision };
    if (record.decision === DECISIONS.ACCEPT_REPLACEMENT || record.decision === DECISIONS.KEEP_EXISTING)
      return { ...c, status: LINK_CONFLICT_STATUS.RESOLVED, resolution: resolutionView(record), revision };
    return { ...c, status: LINK_CONFLICT_STATUS.UNRESOLVED, resolution: null, revision };
  });
}

/** URL a resolved conflict removes and the one it keeps. */
function decidedUrls(conflict) {
  return conflict.resolution.decision === DECISIONS.KEEP_EXISTING
    ? { remove: conflict.proposed, keep: conflict.current }
    : { remove: conflict.current, keep: conflict.proposed };
}

/** Remove the row each decision rejects from the Important Links section(s); all-or-nothing. */
function applyLinkResolutions(text, conflicts) {
  const source = String(text || "");
  const targets = conflicts
    .filter((c) => c.status === LINK_CONFLICT_STATUS.RESOLVED && c.resolution)
    .map((c) => {
      const { remove, keep } = decidedUrls(c);
      return { conflictId: c.conflictId, label: c.label, key: c.labelKey, removeKey: linkUrlKey(remove), keepKey: linkUrlKey(keep), hits: 0, kept: 0 };
    });
  if (!targets.length) return { text: source, removed: [], failures: [] };

  const out = [];
  const removed = [];
  let inLinks = false;
  for (const line of source.replace(/\r\n/g, "\n").split("\n")) {
    const header = line.match(/\[Section:\s*([^\]]+)\]/i);
    if (header) {
      inLinks = sectionIdentityKey(header[1]) === "important_links";
      out.push(line);
      continue;
    }
    const parsedRows = inLinks && line.trim() ? parseLinkLines(line.trim()) : [];
    if (parsedRows.length) {
      const keptRows = [];
      parsedRows.forEach((parsed) => {
        const key = labelKey(parsed.label);
        const urlKey = linkUrlKey(parsed.url);
        const hit = targets.find((t) => t.key === key && t.removeKey === urlKey);
        if (hit) {
          hit.hits += 1;
          removed.push({ conflictId: hit.conflictId, label: parsed.label, url: parsed.url });
          return;
        }
        for (const t of targets) if (t.key === key && t.keepKey === urlKey) t.kept += 1;
        keptRows.push(parsed);
      });
      if (!keptRows.length) continue;
      if (keptRows.length !== parsedRows.length) {
        keptRows.forEach((parsed) => out.push(`${parsed.label}=${parsed.url}`));
        continue;
      }
    }
    out.push(line);
  }
  const failures = targets.filter((t) => t.hits === 0 || t.kept === 0).map((t) => ({ conflictId: t.conflictId, label: t.label, reason: t.hits === 0 ? "rejected_link_not_found" : "kept_link_not_found" }));
  if (failures.length) return { text: source, removed: [], failures };
  return { text: out.join("\n"), removed, failures: [] };
}

function linkGateOf(conflicts, failures) {
  const blocking = conflicts.filter((c) => c.status !== LINK_CONFLICT_STATUS.RESOLVED);
  return {
    allowed: blocking.length === 0 && failures.length === 0,
    conflicts,
    unresolved: blocking.filter((c) => c.status === LINK_CONFLICT_STATUS.UNRESOLVED).length,
    keepForReview: blocking.filter((c) => c.status === LINK_CONFLICT_STATUS.KEEP_FOR_REVIEW).length,
    stale: blocking.filter((c) => c.staleResolution).length,
    resolved: conflicts.length - blocking.length,
    applyFailures: failures
  };
}

/**
 * Link conflicts of the combined Manual Publish text with recorded decisions applied.
 * @param {{ text: string, changeProposal: object, existingText: string, updateText: string, resolutions?: object|null, scope?: { recruitmentId: number, pageId: number }|null }} input
 * @returns {{ conflicts: object[], text: string, removedRows: object[], gate: object }}
 */
function analyzeLinkConflicts({ text, changeProposal, existingText, updateText, resolutions = null, scope = null }) {
  const conflicts = attachLinkResolutions(detectLinkConflicts({ changeProposal, existingText, updateText }), resolutions, scope);
  const applied = applyLinkResolutions(text, conflicts);
  return { conflicts, text: applied.text, removedRows: applied.removed, gate: linkGateOf(conflicts, applied.failures) };
}

module.exports = {
  DECISIONS,
  LINK_CONFLICT_STATUS,
  CONFLICT_ID_RE,
  detectLinkConflicts,
  attachLinkResolutions,
  applyLinkResolutions,
  analyzeLinkConflicts
};
