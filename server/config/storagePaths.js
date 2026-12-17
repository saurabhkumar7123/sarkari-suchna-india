"use strict";

const path = require("path");

/**
 * Root of the local upload/temp storage tree (`<root>/uploads/{pdf,images}`, `<root>/temp`).
 * Defaults to `<cwd>/storage`. STORAGE_ROOT redirects it (used by the test setup so tests never
 * touch real uploads). Resolved once per module load.
 */
function resolveStorageRoot() {
  const fromEnv = String(process.env.STORAGE_ROOT || "").trim();
  return fromEnv ? path.resolve(fromEnv) : path.join(process.cwd(), "storage");
}

const storageRoot = resolveStorageRoot();
const uploadsRoot = path.join(storageRoot, "uploads");
/** Private recruitment source files. Not under uploads, so /pdf and /image never serve them. */
const privateSourceDocumentsRoot = path.join(storageRoot, "private", "source-documents");

module.exports = {
  resolveStorageRoot,
  storageRoot,
  uploadsRoot,
  privateSourceDocumentsRoot
};
