"use strict";

/**
 * Recruitment trash is a marker row. Move to Trash requires the recruitment to be
 * closed and its canonical page to already be offline. Restore deletes only the
 * marker: the recruitment id, slug, canonical page id, page slug and page versions
 * are not rewritten.
 */

const recruitmentRepository = require("../repositories/recruitment.repository");
const associationAudit = require("./associationAudit.service");
const ownedDelete = require("./recruitmentOwnedDelete.service");

function httpError(statusCode, code, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function positiveId(value) {
  const id = parseInt(String(value), 10);
  if (!Number.isInteger(id) || id <= 0) throw httpError(400, "invalid_id", "recruitment_id must be a positive integer");
  return id;
}

function requireActor(audit) {
  if (!audit || !audit.actor) throw httpError(401, "actor_required", "An authenticated admin is required.");
  return audit;
}

async function livePageCount(executor, recruitmentId) {
  if (!(await ownedDelete.tableExists(executor, "pages"))) return 0;
  try {
    const [[row]] = await executor.query(
      "SELECT COUNT(*) AS n FROM pages WHERE recruitment_id = ? AND deleted = 0",
      [recruitmentId]
    );
    return Number(row && row.n) || 0;
  } catch (err) {
    if (err && (err.code === "ER_NO_SUCH_TABLE" || err.code === "ER_BAD_FIELD_ERROR")) return 0;
    throw err;
  }
}

async function identityOf(executor, recruitmentId) {
  const [[recruitment]] = await executor.query("SELECT id, slug, lifecycle_state FROM recruitments WHERE id = ? LIMIT 1", [recruitmentId]);
  let pages = [];
  let versions = 0;
  if (await ownedDelete.tableExists(executor, "pages")) {
    const [rows] = await executor.query(
      "SELECT id, slug, deleted FROM pages WHERE recruitment_id = ? ORDER BY id",
      [recruitmentId]
    );
    pages = rows || [];
  }
  if (await ownedDelete.tableExists(executor, "page_versions")) {
    const [[row]] = await executor.query("SELECT COUNT(*) AS n FROM page_versions WHERE recruitment_id = ?", [recruitmentId]);
    versions = Number(row && row.n) || 0;
  }
  return {
    recruitmentId: Number(recruitment && recruitment.id),
    slug: recruitment ? recruitment.slug : null,
    lifecycleState: recruitment ? recruitment.lifecycle_state : null,
    pages: pages.map((page) => ({ id: Number(page.id), slug: page.slug, deleted: Number(page.deleted) })),
    pageVersionCount: versions
  };
}

function sameIdentity(before, after) {
  if (!before || !after) return false;
  if (before.slug !== after.slug || before.recruitmentId !== after.recruitmentId) return false;
  if (before.pageVersionCount !== after.pageVersionCount) return false;
  if (before.pages.length !== after.pages.length) return false;
  return before.pages.every((page, index) => {
    const next = after.pages[index];
    return next && next.id === page.id && next.slug === page.slug && next.deleted === page.deleted;
  });
}

async function moveToTrash(recruitmentId, input = {}, audit = null) {
  const id = positiveId(recruitmentId);
  const actor = requireActor(audit);
  if (input.confirm !== true) throw httpError(400, "confirmation_required", "Move to Trash needs confirm: true.");
  const reason = associationAudit.normalizeReason(input.reason, { required: true });
  if (!(await ownedDelete.tableExists(dbOf(), "recruitment_trash"))) {
    throw httpError(503, "recruitment_trash_unavailable", "recruitment_trash is missing. Apply db/migrations/2026-12-15-recruitment-trash.sql. Nothing was changed.");
  }
  const context = { ...actor, reason, workflow: "recruitment_manager.move_to_trash" };
  return associationAudit.runAuditedAssociationChange(
    { entityType: "recruitment", entityId: id, action: "recruitment.move_to_trash", context },
    async (conn) => {
      const locked = await recruitmentRepository.findRecruitmentByIdForUpdate(conn, id);
      if (!locked) throw httpError(404, "recruitment_not_found", `Recruitment #${id} was not found.`);
      if (String(locked.lifecycle_state || "") !== "closed") {
        throw httpError(409, "recruitment_not_closed", "Close the recruitment before moving it to Trash. Nothing was changed.", {
          recommendedAction: "close"
        });
      }
      const live = await livePageCount(conn, id);
      if (live > 0) {
        throw httpError(
          409,
          "live_page",
          "Take the canonical page offline before moving this recruitment to Trash. The page id, slug and versions stay. Nothing was changed.",
          { recommendedAction: "take_offline" }
        );
      }
      const before = await identityOf(conn, id);
      const existing = await ownedDelete.findTrashMarker(conn, id);
      if (!existing) {
        await conn.query("INSERT INTO recruitment_trash (recruitment_id, trashed_at, trashed_by) VALUES (?, NOW(), ?)", [
          id,
          String(actor.actor).slice(0, 128)
        ]);
      }
      const after = await identityOf(conn, id);
      if (!sameIdentity(before, after)) {
        throw httpError(409, "identity_changed", "Move to Trash would have changed the recruitment id, slug or page. Nothing was changed.");
      }
      await associationAudit.recordAssociationChange(conn, {
        entityType: "recruitment",
        entityId: id,
        action: "recruitment.move_to_trash",
        previous: { recruitmentId: id, slug: locked.slug || null },
        next: { recruitmentId: id, slug: locked.slug || null, inTrash: true },
        reason,
        context
      });
      return { recruitmentId: id, slug: locked.slug || null, inTrash: true, already: Boolean(existing) };
    }
  );
}

async function restoreFromTrash(recruitmentId, input = {}, audit = null) {
  const id = positiveId(recruitmentId);
  const actor = requireActor(audit);
  if (input.confirm !== true) throw httpError(400, "confirmation_required", "Restore needs confirm: true.");
  const reason = associationAudit.normalizeReason(input.reason, { required: true });
  const context = { ...actor, reason, workflow: "recruitment_manager.restore_from_trash" };
  return associationAudit.runAuditedAssociationChange(
    { entityType: "recruitment", entityId: id, action: "recruitment.restore_from_trash", context },
    async (conn) => {
      const locked = await recruitmentRepository.findRecruitmentByIdForUpdate(conn, id);
      if (!locked) throw httpError(404, "recruitment_not_found", `Recruitment #${id} was not found.`);
      const existing = await ownedDelete.findTrashMarker(conn, id);
      if (!existing) throw httpError(409, "recruitment_not_in_trash", "This recruitment is not in Trash. Nothing was changed.");
      const before = await identityOf(conn, id);
      const [result] = await conn.query("DELETE FROM recruitment_trash WHERE recruitment_id = ?", [id]);
      if (!result || result.affectedRows !== 1) {
        throw httpError(409, "recruitment_not_in_trash", "This recruitment left Trash while it was being restored. Nothing was changed.");
      }
      const after = await identityOf(conn, id);
      if (!sameIdentity(before, after)) {
        throw httpError(
          409,
          "identity_changed",
          "Restore would have changed the recruitment id, canonical slug or page versions. Nothing was changed."
        );
      }
      await associationAudit.recordAssociationChange(conn, {
        entityType: "recruitment",
        entityId: id,
        action: "recruitment.restore_from_trash",
        previous: { recruitmentId: id, slug: before.slug, inTrash: true },
        next: { recruitmentId: id, slug: after.slug, inTrash: false, pages: after.pages, pageVersionCount: after.pageVersionCount },
        reason,
        context
      });
      return {
        recruitmentId: id,
        slug: after.slug,
        lifecycleState: after.lifecycleState,
        inTrash: false,
        pages: after.pages,
        pageVersionCount: after.pageVersionCount
      };
    }
  );
}

function dbOf() {
  return require("../config/db");
}

module.exports = {
  moveToTrash,
  restoreFromTrash,
  sameIdentity
};
