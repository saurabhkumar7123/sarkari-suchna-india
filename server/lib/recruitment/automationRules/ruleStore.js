"use strict";

/**
 * Versioned, file-backed store for admin-edited Identity and Stage rules
 * (same pattern as automation-control-plane.json / source-policies.json; no migration needed).
 *
 * - Built-in defaults apply until an admin saves; "Reset to defaults" restores them.
 * - Every save needs the rowVersion the admin started from (stale edits → 409) and is validated.
 * - Writes are atomic (temp file + rename). The last 100 changes are kept with actor, time and
 *   reason; each change is also recorded best-effort in the enterprise audit log.
 * - An unreadable file never blocks matching: the built-in defaults are used and the problem is
 *   reported to the admin screen.
 */

const fs = require("fs");
const path = require("path");
const logger = require("../../../utils/logger");
const { DEFAULT_IDENTITY_RULES, validateIdentityRules } = require("./identityRules");
const { DEFAULT_STAGE_RULES, validateStageRules } = require("./stageRules");

const DEFAULT_STORE_PATH = path.join(__dirname, "../../../data/automation-rules.json");
const MAX_HISTORY = 100;

const KINDS = Object.freeze({
  identity: { defaults: DEFAULT_IDENTITY_RULES, validate: validateIdentityRules, title: "Recruitment Identity Rules" },
  stage: { defaults: DEFAULT_STAGE_RULES, validate: validateStageRules, title: "Stage Detection Rules" }
});

let cache = null;

function storePath() {
  const fromEnv = String(process.env.AUTOMATION_RULES_PATH || "").trim();
  return fromEnv || DEFAULT_STORE_PATH;
}

function httpError(statusCode, code, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

function emptyStore() {
  return { version: 1, ruleSets: {}, history: [] };
}

/** @returns {{ data: object, readError: string|null }} */
function readStore() {
  const file = storePath();
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return { data: emptyStore(), readError: null };
  }
  if (cache && cache.file === file && cache.mtimeMs === stat.mtimeMs && cache.size === stat.size) return cache.value;
  let value;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    value = { data: { ...emptyStore(), ...parsed, ruleSets: parsed.ruleSets || {}, history: Array.isArray(parsed.history) ? parsed.history : [] }, readError: null };
  } catch (err) {
    logger.warn("automation-rules: store unreadable, built-in defaults used", { message: err.message });
    value = { data: emptyStore(), readError: `Saved rules could not be read (${err.message}); built-in defaults are in use.` };
  }
  cache = { file, mtimeMs: stat.mtimeMs, size: stat.size, value };
  return value;
}

function writeStore(data) {
  const file = storePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, file);
  cache = null;
}

function kindDef(kind) {
  const def = KINDS[kind];
  if (!def) throw httpError(404, "rule_kind_unknown", `Unknown rule set "${kind}"`);
  return def;
}

/**
 * Current rule set (saved, or built-in defaults). A saved definition that no longer validates
 * (e.g. after a code change) is reported and the defaults are used.
 */
function getRuleSet(kind) {
  const def = kindDef(kind);
  const { data, readError } = readStore();
  const saved = data.ruleSets[kind];
  if (saved && saved.definition) {
    const check = def.validate(saved.definition);
    if (check.ok) {
      return {
        kind,
        title: def.title,
        source: "saved",
        definition: check.value,
        rowVersion: Number(saved.rowVersion) || 1,
        updatedAt: saved.updatedAt || null,
        updatedBy: saved.updatedBy || null,
        readError
      };
    }
    return {
      kind,
      title: def.title,
      source: "default",
      definition: clone(def.defaults),
      rowVersion: Number(saved.rowVersion) || 1,
      updatedAt: saved.updatedAt || null,
      updatedBy: saved.updatedBy || null,
      readError: `Saved ${def.title} are invalid (${check.errors.slice(0, 2).join("; ")}); built-in defaults are in use.`
    };
  }
  return { kind, title: def.title, source: "default", definition: clone(def.defaults), rowVersion: 0, updatedAt: null, updatedBy: null, readError };
}

/** Definition used by the matching runtime. Never throws. */
function getActiveDefinition(kind) {
  try {
    return getRuleSet(kind).definition;
  } catch (err) {
    logger.warn("automation-rules: active definition unavailable, defaults used", { kind, message: err.message });
    return clone(kindDef(kind).defaults);
  }
}

function summarizeChange(before, after) {
  const changed = [];
  const walk = (a, b, prefix) => {
    const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
    for (const k of keys) {
      const p = prefix ? `${prefix}.${k}` : k;
      const va = a ? a[k] : undefined;
      const vb = b ? b[k] : undefined;
      if (va && vb && typeof va === "object" && typeof vb === "object" && !Array.isArray(va) && !Array.isArray(vb)) walk(va, vb, p);
      else if (JSON.stringify(va) !== JSON.stringify(vb)) changed.push(p);
    }
  };
  walk(before, after, "");
  return changed.slice(0, 30);
}

async function recordAudit(entry) {
  try {
    const auditRepo = require("../../../repositories/enterprise/auditEnterprise.repository");
    await auditRepo.recordEvent({
      category: "workflow",
      eventType: "automation_rules_change",
      entityType: "automation_rules",
      action: entry.action,
      actor: entry.actor || "unknown",
      status: "success",
      detail: entry
    });
  } catch (err) {
    logger.warn("automation-rules: audit record failed (change kept)", { message: err && err.message });
  }
}

function assertActor(actor) {
  if (!actor || !String(actor).trim()) throw httpError(401, "actor_required", "An authenticated admin is required to change rules");
}

function cleanReason(reason) {
  if (reason == null) return null;
  if (typeof reason !== "string") throw httpError(400, "invalid_reason", "Reason must be text");
  const r = Array.from(reason, (ch) => (ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 ? " " : ch)).join("").trim();
  if (r.length > 500) throw httpError(400, "invalid_reason", "Reason must be at most 500 characters");
  return r || null;
}

/**
 * @param {string} kind
 * @param {object} definition
 * @param {{ expectedRowVersion: number, actor: string, reason?: string }} opts
 */
async function saveRuleSet(kind, definition, opts = {}) {
  const def = kindDef(kind);
  assertActor(opts.actor);
  const reason = cleanReason(opts.reason);
  const check = def.validate(definition);
  if (!check.ok) throw httpError(400, "rules_invalid", "The rules have problems that must be fixed before saving", { errors: check.errors });
  const current = getRuleSet(kind);
  if (Number(opts.expectedRowVersion) !== current.rowVersion) {
    throw httpError(409, "rules_stale", "These rules were changed in another window. Reload them before saving.", { currentRowVersion: current.rowVersion });
  }
  const { data, readError } = readStore();
  if (readError && fs.existsSync(storePath())) {
    throw httpError(409, "rules_store_unreadable", `${readError} Fix or remove the file before saving so earlier rules are not overwritten.`);
  }
  const at = new Date().toISOString();
  const rowVersion = current.rowVersion + 1;
  const changed = summarizeChange(current.definition, check.value);
  const next = clone(data);
  next.ruleSets[kind] = { definition: check.value, rowVersion, updatedAt: at, updatedBy: String(opts.actor) };
  const entry = { kind, action: opts.action || "save", actor: String(opts.actor), at, rowVersion, reason, changed };
  next.history = [entry, ...(next.history || [])].slice(0, MAX_HISTORY);
  writeStore(next);
  await recordAudit(entry);
  return getRuleSet(kind);
}

async function resetRuleSet(kind, opts = {}) {
  const def = kindDef(kind);
  return saveRuleSet(kind, clone(def.defaults), { ...opts, action: "reset_to_defaults" });
}

function listHistory(kind, limit = 20) {
  const { data } = readStore();
  return (data.history || []).filter((h) => !kind || h.kind === kind).slice(0, Math.max(1, Math.min(100, Number(limit) || 20)));
}

function defaultsFor(kind) {
  return clone(kindDef(kind).defaults);
}

module.exports = {
  KINDS,
  getRuleSet,
  getActiveDefinition,
  saveRuleSet,
  resetRuleSet,
  listHistory,
  defaultsFor,
  storePath
};
