"use strict";

const crypto = require("crypto");
const fs = require("fs/promises");
const path = require("path");
const {
  applyTemplatePlaceholders,
  assertJobBannerPlaceholdersResolved,
  buildJobTemplateVariables,
  createSlug
} = require("../../server/utils/templatePlaceholders");
const logger = require("../../server/utils/logger");
const { isValidFilesystemSlug } = require("../../server/lib/safeFilesystemPath");

const JOBS_DIR = path.join(process.cwd(), "generated", "jobs");
const TEMPLATE_PATH = path.join(__dirname, "../../server/templates/template.html");

/**
 * Build final HTML for a job page (DB + disk). Does not touch the database.
 * @param {{
 *   title: string,
 *   text: string,
 *   slug: string,
 *   category?: string,
 *   normalizedStatus: string,
 *   postName?: string | null,
 *   totalPosts?: string | null,
 *   advertisementNo?: string | null,
 *   department?: string | null,
 *   state?: string | null,
 *   qualification?: string | null
 * }} input
 * @returns {Promise<string>}
 */
async function buildJobHtml({
  title,
  text,
  slug,
  category,
  normalizedStatus,
  postName = null,
  totalPosts = null,
  advertisementNo = null,
  department = null,
  state = null,
  qualification = null
}) {
  let template;
  try {
    template = await fs.readFile(TEMPLATE_PATH, "utf8");
  } catch (err) {
    logger.error("generatePage: template read failed", { path: TEMPLATE_PATH, message: err.message });
    const e = new Error("TEMPLATE_READ_FAILED");
    e.cause = err;
    throw e;
  }

  const variables = buildJobTemplateVariables({
    title,
    text,
    slug,
    category,
    normalizedStatus,
    postName,
    totalPosts,
    advertisementNo,
    department,
    state,
    qualification
  });

  const html = applyTemplatePlaceholders(template, variables);
  assertJobBannerPlaceholdersResolved(html);
  console.log("FINAL HTML HAS PLACEHOLDER:", html.includes("{{POST_NAME}}"));
  return html;
}

/**
 * Write HTML to generated/jobs/{slug}.html
 * @param {string} slug
 * @param {string} html
 */
async function writeJobHtmlFile(slug, html) {
  try {
    await fs.mkdir(JOBS_DIR, { recursive: true });
    const filePath = path.join(JOBS_DIR, `${slug}.html`);
    await fs.writeFile(filePath, html, "utf8");
  } catch (err) {
    logger.error("generatePage: write job HTML failed", { slug, message: err.message });
    const e = new Error("JOB_HTML_WRITE_FAILED");
    e.cause = err;
    throw e;
  }
}

function htmlSha256(html) {
  return crypto.createHash("sha256").update(String(html ?? ""), "utf8").digest("hex");
}

function stageError(code, err, extra = {}) {
  const e = new Error(code);
  e.code = code;
  e.cause = err;
  Object.assign(e, extra);
  return e;
}

/**
 * Write the page HTML to a temp file next to generated/jobs/{slug}.html without touching the
 * live file. The temp name never ends in ".html", so it is never served.
 * @returns {Promise<{ slug: string, tempPath: string, finalPath: string, sha256: string }>}
 */
async function stageJobHtmlFile(slug, html, { dir = JOBS_DIR } = {}) {
  const finalPath = path.join(dir, `${slug}.html`);
  const tempPath = path.join(dir, `.${slug}.${process.pid}-${crypto.randomBytes(6).toString("hex")}.tmp`);
  const root = path.resolve(dir);
  if (
    !isValidFilesystemSlug(slug) ||
    path.dirname(path.resolve(finalPath)) !== root ||
    path.dirname(path.resolve(tempPath)) !== root
  ) {
    logger.error("generatePage: refused to stage job HTML for an unsafe slug");
    throw stageError("JOB_HTML_STAGE_FAILED", new Error("unsafe page slug for a file name"), { slug: null });
  }
  try {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(tempPath, html, { encoding: "utf8", flag: "wx" });
  } catch (err) {
    await fs.unlink(tempPath).catch(() => {});
    logger.error("generatePage: stage job HTML failed", { slug, message: err.message });
    throw stageError("JOB_HTML_STAGE_FAILED", err, { slug });
  }
  return { slug, tempPath, finalPath, sha256: htmlSha256(html) };
}

/** Atomically replace generated/jobs/{slug}.html with the staged file (same-directory rename). */
async function commitStagedJobHtmlFile(staged) {
  try {
    await fs.rename(staged.tempPath, staged.finalPath);
  } catch (err) {
    logger.error("generatePage: replace job HTML failed", { slug: staged.slug, message: err.message });
    throw stageError("JOB_HTML_REPLACE_FAILED", err, { slug: staged.slug });
  }
}

/** Remove a staged temp file that was not committed. Only ever touches the temp path. */
async function discardStagedJobHtmlFile(staged) {
  if (!staged || !staged.tempPath) return;
  await fs.unlink(staged.tempPath).catch(() => {});
}

/** Stage + atomic replace; the live file is either the old or the new content, never partial. */
async function writeJobHtmlFileAtomic(slug, html, opts = {}) {
  const staged = await stageJobHtmlFile(slug, html, opts);
  try {
    await commitStagedJobHtmlFile(staged);
  } catch (err) {
    await discardStagedJobHtmlFile(staged);
    throw err;
  }
  return staged;
}

/**
 * Remove old file when slug changes after update.
 */
async function removeOldJobFile(oldSlug, newSlug) {
  // Case-insensitive file systems would otherwise resolve a differently-cased old slug to the live file.
  if (!oldSlug || String(oldSlug).toLowerCase() === String(newSlug || "").toLowerCase()) return;
  if (!isValidFilesystemSlug(oldSlug)) return;
  try {
    await fs.unlink(path.join(JOBS_DIR, `${oldSlug}.html`));
  } catch {
    // ignore missing file
  }
}

module.exports = {
  buildJobHtml,
  writeJobHtmlFile,
  stageJobHtmlFile,
  commitStagedJobHtmlFile,
  discardStagedJobHtmlFile,
  writeJobHtmlFileAtomic,
  htmlSha256,
  removeOldJobFile,
  createSlug,
  JOBS_DIR,
  applyTemplatePlaceholders,
  buildJobTemplateVariables
};
