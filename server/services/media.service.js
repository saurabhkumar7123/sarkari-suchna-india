/**
 * Media Library helpers — metadata sidecar + usage lookup for site-hosted uploads.
 * Storage remains storage/uploads/{pdf|images}; public URLs stay /pdf/… and /image/….
 */
const path = require("path");
const fsp = require("fs/promises");
const fileService = require("./file.service");
const { uploadsRoot } = require("../config/storagePaths");

const metaPath = path.join(uploadsRoot, "media-meta.json");

function virtualKey(folder, fileName) {
  const f = String(folder || "").replace(/^\/+|\/+$/g, "");
  const n = path.basename(String(fileName || ""));
  if ((f !== "pdf" && f !== "image") || !n) return null;
  return `${f}/${n}`;
}

function publicPathFromKey(key) {
  return `/${String(key || "").replace(/^\/+/, "")}`;
}

async function readMetaStore() {
  try {
    const raw = await fileService.readFile(metaPath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function writeMetaStore(store) {
  await fsp.mkdir(uploadsRoot, { recursive: true });
  const tmp = `${metaPath}.${process.pid}.${Date.now()}.tmp`;
  await fileService.writeFile(tmp, JSON.stringify(store, null, 2), "utf8");
  await fsp.rename(tmp, metaPath);
}

async function getMeta(folder, fileName) {
  const key = virtualKey(folder, fileName);
  if (!key) return null;
  const store = await readMetaStore();
  const row = store[key];
  return row && typeof row === "object" ? { key, ...row } : null;
}

async function setMeta(folder, fileName, patch) {
  const key = virtualKey(folder, fileName);
  if (!key) throw new Error("Invalid media key");
  const store = await readMetaStore();
  const prev = store[key] && typeof store[key] === "object" ? store[key] : {};
  const next = {
    ...prev,
    ...patch,
    updatedAt: new Date().toISOString()
  };
  if (next.title != null) next.title = String(next.title).trim().slice(0, 240);
  store[key] = next;
  await writeMetaStore(store);
  return { key, ...next };
}

async function deleteMeta(folder, fileName) {
  const key = virtualKey(folder, fileName);
  if (!key) return;
  const store = await readMetaStore();
  if (!(key in store)) return;
  delete store[key];
  await writeMetaStore(store);
}

/** Page size for one batch. The scan continues until a short page, so this is not a match cap. */
const MEDIA_USAGE_PAGE_SIZE = 500;

function mediaScanError(message) {
  const err = new Error(message || "Media references could not be fully scanned. Nothing was deleted.");
  err.statusCode = 503;
  err.code = "media_usage_scan_failed";
  return err;
}

/**
 * Read every matching row, ordered by id. A query error or a page that cannot be
 * advanced fails the whole scan. Callers must not delete on that error.
 */
async function scanAllMatches(db, sql, params, mapRow) {
  const usages = [];
  let lastId = 0;
  for (;;) {
    let rows;
    try {
      const [result] = await db.query(sql, [...params, lastId, MEDIA_USAGE_PAGE_SIZE]);
      rows = result;
    } catch {
      throw mediaScanError("Media references could not be fully scanned. Nothing was deleted.");
    }
    if (!Array.isArray(rows)) {
      throw mediaScanError("Media reference scan returned an incomplete result. Nothing was deleted.");
    }
    let previousId = lastId;
    for (const row of rows) {
      const id = Number(row && row.id);
      if (!Number.isInteger(id) || id <= previousId) {
        throw mediaScanError("Media reference scan could not page through every matching row. Nothing was deleted.");
      }
      previousId = id;
      usages.push(mapRow(row));
    }
    if (rows.length < MEDIA_USAGE_PAGE_SIZE) return usages;
    lastId = previousId;
  }
}

/**
 * Find every record that names a site-hosted media path.
 * Live pages, trash, drafts, page versions, review payloads and detected updates
 * are included unless a caller explicitly turns one of those scans off.
 * There is no match cap. A store error fails the scan instead of returning a partial list.
 */
async function findMediaUsage(publicUrlPath, options = {}) {
  const needle = String(publicUrlPath || "").trim();
  if (!needle || !needle.startsWith("/")) return [];

  const fileName = path.basename(needle);
  const includeTrash = options.includeTrash !== false;
  const includeVersions = options.includeVersions !== false;
  const includeHistory = options.includeHistory !== false;

  let db;
  try {
    db = require("../config/db");
  } catch {
    throw mediaScanError("Media references could not be fully scanned. Nothing was deleted.");
  }

  const like = `%${needle}%`;
  const likeName = fileName.length > 8 ? `%${fileName}%` : null;
  const deletedClause = includeTrash ? "1=1" : "deleted = 0";
  const pageSql = `SELECT id, title, slug, status, deleted
       FROM pages
       WHERE ${deletedClause}
         AND (content LIKE ? OR raw_text LIKE ?${likeName ? " OR content LIKE ?" : ""})
         AND id > ?
       ORDER BY id ASC
       LIMIT ?`;
  const pageParams = likeName ? [like, like, likeName] : [like, like];

  const usages = [];
  usages.push(
    ...(await scanAllMatches(db, pageSql, pageParams, (row) => ({
      kind: Number(row.deleted) === 1 ? "page_trash" : "page",
      id: row.id,
      title: row.title || row.slug || `Page #${row.id}`,
      slug: row.slug || null,
      status: row.status || "published",
      href: row.slug ? `/${row.slug}` : `/admin/recruitments?section=standalone`
    })))
  );

  usages.push(
    ...(await scanAllMatches(
      db,
      `SELECT id, title, status, slug_hint
       FROM generator_drafts
       WHERE payload LIKE ?
         AND id > ?
       ORDER BY id ASC
       LIMIT ?`,
      [like],
      (row) => ({
        kind: "draft",
        id: row.id,
        title: row.title || `Draft #${row.id}`,
        slug: row.slug_hint || null,
        status: row.status || "draft",
        href: `/generator?draftId=${row.id}`
      })
    ))
  );

  if (includeVersions) {
    usages.push(
      ...(await scanAllMatches(
        db,
        `SELECT id, page_id, slug, title
         FROM page_versions
         WHERE (html LIKE ? OR raw_text LIKE ? OR fields_json LIKE ?)
           AND id > ?
         ORDER BY id ASC
         LIMIT ?`,
        [like, like, like],
        (row) => ({
          kind: "page_version",
          id: row.id,
          title: row.title || row.slug || `Page version #${row.id}`,
          slug: row.slug || null,
          status: "version",
          href: row.slug ? `/${row.slug}` : null
        })
      ))
    );
  }

  if (includeHistory) {
    usages.push(
      ...(await scanAllMatches(
        db,
        `SELECT id, title, review_status
         FROM recruitment_review_queue
         WHERE (payload_json LIKE ? OR title LIKE ? OR source_url LIKE ? OR raw_notice_json LIKE ?)
           AND id > ?
         ORDER BY id ASC
         LIMIT ?`,
        [like, like, like, like],
        (row) => ({
          kind: "review",
          id: row.id,
          title: row.title || `Review #${row.id}`,
          slug: null,
          status: row.review_status || "review",
          href: "/admin/recruitment-review-queue"
        })
      ))
    );
    usages.push(
      ...(await scanAllMatches(
        db,
        `SELECT id, title, link
         FROM updates
         WHERE (title LIKE ? OR link LIKE ?)
           AND id > ?
         ORDER BY id ASC
         LIMIT ?`,
        [like, like],
        (row) => ({
          kind: "update",
          id: row.id,
          title: row.title || `Update #${row.id}`,
          slug: null,
          status: "detected",
          href: "/admin/monitoring/updates"
        })
      ))
    );
  }

  return usages;
}

module.exports = {
  uploadsRoot,
  virtualKey,
  publicPathFromKey,
  getMeta,
  setMeta,
  deleteMeta,
  readMetaStore,
  findMediaUsage,
  MEDIA_USAGE_PAGE_SIZE
};
