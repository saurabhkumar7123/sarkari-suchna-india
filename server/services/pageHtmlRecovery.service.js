"use strict";

/**
 * Detect and repair drift between a committed page row and its generated HTML file.
 *
 * `pages.content` holds the exact HTML that Manual Publish rendered, so the DB row is the source of
 * truth and generated/jobs/{slug}.html is a materialized copy. Recovery only rewrites that copy
 * (atomic temp file + rename) for an active page: it never touches the database, never creates a
 * page, recruitment or event, never deletes files and never runs the publish pipeline or its gate.
 */

const fs = require("fs/promises");
const path = require("path");
const pageRepository = require("../repositories/page.repository");
const pipeline = require("../../generator/pipeline/generatePage");
const { isValidFilesystemSlug, resolveInsideRoot } = require("../lib/safeFilesystemPath");

// Windows device names: "con.html" etc. would not be an ordinary file there.
const RESERVED_FILE_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

const STATES = Object.freeze({
  IN_SYNC: "in_sync",
  MISSING: "html_missing",
  STALE: "html_stale",
  NO_CONTENT: "db_content_missing"
});

const MAX_RECOVERY_ATTEMPTS = 3;
const SHA256_HEX = /^[a-f0-9]{64}$/;

function httpError(statusCode, code, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function normalizeSlug(slug) {
  const s = String(slug ?? "")
    .trim()
    .replace(/^\/+|\.html$/gi, "");
  if (!s || !isValidFilesystemSlug(s) || RESERVED_FILE_NAME.test(s)) throw httpError(400, "invalid_slug", "Invalid page slug");
  return s;
}

/**
 * The request slug only finds the row (the slug column is case-insensitive); the file name always
 * comes from the stored row and must resolve inside the jobs directory.
 */
function canonicalHtmlPath(row, jobsDir) {
  const slug = String((row && row.slug) || "");
  const filePath =
    slug && isValidFilesystemSlug(slug) && !RESERVED_FILE_NAME.test(slug) ? resolveInsideRoot(jobsDir, `${slug}.html`) : null;
  if (!filePath || path.dirname(filePath) !== path.resolve(jobsDir))
    throw httpError(409, "page_slug_unsafe", "The stored page slug is not a safe file name; its HTML is not read or written.");
  return { slug, filePath };
}

/**
 * null = no file; "not_a_file" = a directory, symlink or anything else occupies the path (reported as
 * stale; a symlink is never followed, so nothing outside the jobs directory is read).
 */
async function readFileSha(filePath) {
  try {
    const info = await fs.lstat(filePath);
    if (!info.isFile()) return "not_a_file";
    return pipeline.htmlSha256(await fs.readFile(filePath, "utf8"));
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    if (err && err.code === "EISDIR") return "not_a_file";
    throw err;
  }
}

/** Removes the file only while it still holds exactly what recovery wrote (never a newer publish). */
async function withdrawWrittenCopy({ filePath, sha256 }) {
  try {
    if (sha256 && (await readFileSha(filePath)) === sha256) await fs.unlink(filePath);
  } catch {
    // the next status check reports the drift
  }
}

async function loadActivePage(slug, repo) {
  const row = await repo.findRowBySlug(slug);
  if (!row) throw httpError(404, "page_not_found", `No page with slug "${slug}".`);
  if (Number(row.deleted) === 1)
    throw httpError(409, "page_deleted", "The page is in Trash. Its HTML is not restored by recovery.");
  return row;
}

function describe(row, fileSha) {
  const content = row.content != null ? String(row.content) : "";
  const expectedSha256 = content.trim() ? pipeline.htmlSha256(content) : null;
  let state = STATES.IN_SYNC;
  if (!expectedSha256) state = STATES.NO_CONTENT;
  else if (fileSha == null) state = STATES.MISSING;
  else if (fileSha !== expectedSha256) state = STATES.STALE;
  return {
    page: { id: Number(row.id), slug: String(row.slug) },
    state,
    recoveryNeeded: state === STATES.MISSING || state === STATES.STALE,
    expectedContentSha256: expectedSha256,
    fileSha256: fileSha
  };
}

/** Read-only comparison of pages.content and the generated file. */
async function inspectPageHtml(slugInput, { jobsDir = pipeline.JOBS_DIR, repo = pageRepository } = {}) {
  const row = await loadActivePage(normalizeSlug(slugInput), repo);
  const { filePath } = canonicalHtmlPath(row, jobsDir);
  return describe(row, await readFileSha(filePath));
}

/**
 * Idempotent: an in-sync file is left untouched; otherwise the file is replaced atomically with
 * the current committed content. `expectedContentSha256` (from the publish failure response or a
 * status check) pins the version the operator meant to restore.
 */
async function recoverPageHtml(
  slugInput,
  { expectedContentSha256 } = {},
  { jobsDir = pipeline.JOBS_DIR, repo = pageRepository } = {}
) {
  const slug = normalizeSlug(slugInput);
  if (expectedContentSha256 !== undefined && expectedContentSha256 !== null && expectedContentSha256 !== "") {
    if (!SHA256_HEX.test(String(expectedContentSha256)))
      throw httpError(400, "invalid_content_sha256", "expectedContentSha256 must be a 64-character hex SHA-256");
  }
  const pinned = expectedContentSha256 ? String(expectedContentSha256) : null;

  let row = await loadActivePage(slug, repo);
  let target = canonicalHtmlPath(row, jobsDir);
  let status = describe(row, await readFileSha(target.filePath));
  const previousState = status.state;

  if (status.state === STATES.NO_CONTENT)
    throw httpError(409, "page_content_missing", "The page row has no stored HTML; recovery cannot rebuild it.", { status });
  if (pinned && pinned !== status.expectedContentSha256)
    throw httpError(409, "page_version_changed", "The page was published again since this recovery was requested. Re-check its status.", {
      status
    });
  if (status.state === STATES.IN_SYNC) return { recovered: false, previousState, ...status };

  for (let attempt = 1; attempt <= MAX_RECOVERY_ATTEMPTS; attempt += 1) {
    const written = { pageId: Number(row.id), filePath: target.filePath, sha256: status.expectedContentSha256 };
    try {
      await pipeline.writeJobHtmlFileAtomic(target.slug, String(row.content), { dir: jobsDir });
    } catch (err) {
      throw httpError(500, "page_html_recovery_failed", "The HTML file could not be written. The page row is unchanged; retry recovery.", {
        status,
        cause: err
      });
    }
    // A publish committed meanwhile may have replaced the file first; converge on the latest row.
    // The public site serves the file without reading pages.deleted, so a page taken offline, moved
    // to Trash or renamed after the first read must not keep the copy recovery just wrote.
    try {
      row = await loadActivePage(slug, repo);
    } catch (err) {
      await withdrawWrittenCopy(written);
      throw err;
    }
    if (Number(row.id) !== written.pageId) {
      await withdrawWrittenCopy(written);
      throw httpError(409, "page_changed_during_recovery", "The slug now belongs to a different page. Re-check its status; nothing was recovered.");
    }
    target = canonicalHtmlPath(row, jobsDir);
    status = describe(row, await readFileSha(target.filePath));
    if (status.state === STATES.IN_SYNC) return { recovered: true, previousState, attempts: attempt, ...status };
    if (status.state === STATES.NO_CONTENT) break;
  }
  throw httpError(500, "page_html_recovery_failed", "The HTML file still differs from the page row after recovery. Retry recovery.", {
    status
  });
}

/** Read-only scan of active pages for missing / stale HTML. Rows with an unsafe stored slug are counted, never read. */
async function scanPagesHtmlConsistency({ limit = 200 } = {}, { jobsDir = pipeline.JOBS_DIR, query = null } = {}) {
  const max = Math.min(1000, Math.max(1, parseInt(String(limit), 10) || 200));
  const run = query || ((sql, params) => require("../config/db").query(sql, params));
  const [rows] = await run(
    "SELECT id, slug, content, deleted FROM pages WHERE deleted = 0 ORDER BY id DESC LIMIT ?",
    [max]
  );
  const results = [];
  let unsafeSlugs = 0;
  for (const row of rows) {
    let target;
    try {
      target = canonicalHtmlPath(row, jobsDir);
    } catch {
      unsafeSlugs += 1;
      continue;
    }
    results.push(describe(row, await readFileSha(target.filePath)));
  }
  const problems = results.filter((r) => r.state !== STATES.IN_SYNC);
  return { checked: results.length, problems: problems.length, unsafeSlugs, items: problems };
}

module.exports = {
  STATES,
  inspectPageHtml,
  recoverPageHtml,
  scanPagesHtmlConsistency
};
