"use strict";

const recruitmentRepository = require("../repositories/recruitment.repository");
const recruitmentEventRepository = require("../repositories/recruitmentEvent.repository");
const recruitmentPageLinkRepository = require("../repositories/recruitmentPageLink.repository");
const {
  resolveCanonicalFromLinkedPages
} = require("../lib/recruitment/canonicalPublicPage");
const associationAudit = require("./associationAudit.service");

function assertLinkageReady() {
  return recruitmentPageLinkRepository.linkageColumnsExist().then((ok) => {
    if (!ok) {
      const err = new Error(
        "pages recruitment linkage columns are missing. Run db/migrations/2026-07-13-add-pages-recruitment-linkage.sql"
      );
      err.statusCode = 503;
      throw err;
    }
  });
}

function parsePositiveId(value, fieldName) {
  const id = parseInt(String(value), 10);
  if (!Number.isInteger(id) || id <= 0) {
    const err = new Error(`Invalid ${fieldName}`);
    err.statusCode = 400;
    throw err;
  }
  return id;
}

function trimSlug(value) {
  return String(value ?? "").trim();
}

function parsePageRef(input = {}) {
  if (input.page_id !== undefined && input.page_id !== null && input.page_id !== "") {
    return { kind: "id", value: parsePositiveId(input.page_id, "page_id") };
  }
  const slug = trimSlug(input.slug);
  if (slug) {
    return { kind: "slug", value: slug };
  }
  const err = new Error("page_id or slug is required");
  err.statusCode = 400;
  throw err;
}

async function resolvePageLinkage(input = {}) {
  const ref = parsePageRef(input);
  const page =
    ref.kind === "id"
      ? await recruitmentPageLinkRepository.findPageLinkageById(ref.value)
      : await recruitmentPageLinkRepository.findPageLinkageBySlug(ref.value);
  if (!page) {
    const err = new Error("Page not found");
    err.statusCode = 404;
    throw err;
  }
  return page;
}

async function assertRecruitmentExists(recruitmentId) {
  const recruitment = await recruitmentRepository.getRecruitmentById(recruitmentId);
  if (!recruitment) {
    const err = new Error("Recruitment not found");
    err.statusCode = 404;
    throw err;
  }
  return recruitment;
}

async function assertRecruitmentEventExists(recruitmentEventId, recruitmentId) {
  const event = await recruitmentEventRepository.getRecruitmentEventById(recruitmentEventId);
  if (!event) {
    const err = new Error("Recruitment event not found");
    err.statusCode = 404;
    throw err;
  }
  if (Number(event.recruitment_id) !== Number(recruitmentId)) {
    const err = new Error("recruitment_event_id does not belong to recruitment_id");
    err.statusCode = 400;
    throw err;
  }
  return event;
}

function parseOptionalPositiveId(value, fieldName) {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  return parsePositiveId(value, fieldName);
}

function pageNotFound() {
  const err = new Error("Page not found");
  err.statusCode = 404;
  return err;
}

/**
 * Link a page to a recruitment (+ optional event) during Manual Publish. The change and its audit
 * row commit together. A page owned by another recruitment is never moved.
 */
async function linkPage(input = {}, audit = null) {
  await assertLinkageReady();
  const page = await resolvePageLinkage(input);
  const recruitmentId = parsePositiveId(input.recruitment_id, "recruitment_id");
  const recruitmentEventId = parseOptionalPositiveId(
    input.recruitment_event_id,
    "recruitment_event_id"
  );

  await assertRecruitmentExists(recruitmentId);
  if (recruitmentEventId != null) {
    await assertRecruitmentEventExists(recruitmentEventId, recruitmentId);
  }

  const context = audit || associationAudit.systemAuditContext("page_link");
  const next = { recruitmentId, recruitmentEventId };
  return associationAudit.runAuditedAssociationChange(
    { entityType: "page", entityId: page.id, action: "page.recruitment.link", context, requested: next },
    async (conn) => {
      const locked = await recruitmentPageLinkRepository.findPageLinkageByIdForUpdate(conn, page.id);
      if (!locked) throw pageNotFound();
      const previous = associationAudit.associationOf(locked);
      if (associationAudit.sameAssociation(previous, next)) return locked;
      if (previous.recruitmentId !== recruitmentId) {
        // One recruitment → one canonical page; a page in Trash still is that page.
        const others = await recruitmentPageLinkRepository.findOtherRecruitmentPagesForUpdate(conn, recruitmentId, page.id);
        if (others.length) {
          const err = new Error(
            `Recruitment #${recruitmentId} already has its canonical page ${others
              .map((p) => `/${p.slug}${Number(p.deleted) === 1 ? " (in Trash)" : ""}`)
              .join(", ")}. A second page is not attached; update that page through Add Stage, or restore it from Recruitment Details.`
          );
          err.statusCode = 409;
          err.code = "recruitment_has_canonical_page";
          throw err;
        }
      }
      if (previous.recruitmentId != null && previous.recruitmentId !== recruitmentId) {
        const err = new Error(
          `Page #${page.id} belongs to recruitment #${previous.recruitmentId}; it is not moved to recruitment #${recruitmentId}.`
        );
        err.statusCode = 409;
        err.code = "page_owned_by_other_recruitment";
        throw err;
      }
      const reason = associationAudit.normalizeReason(input.reason !== undefined ? input.reason : context.reason);
      const updated = await recruitmentPageLinkRepository.setPageLinkage(
        page.id,
        { recruitment_id: recruitmentId, recruitment_event_id: recruitmentEventId },
        conn
      );
      if (!updated) throw pageNotFound();
      await associationAudit.recordAssociationChange(conn, {
        entityType: "page",
        entityId: page.id,
        action: previous.recruitmentId === recruitmentId ? "page.recruitment.event_change" : "page.recruitment.link",
        previous,
        next,
        reason,
        context
      });
      return updated;
    }
  );
}

async function listLinkedPages(query = {}) {
  await assertLinkageReady();

  const hasRecruitmentId =
    query.recruitment_id !== undefined && query.recruitment_id !== null && query.recruitment_id !== "";
  const hasEventId =
    query.recruitment_event_id !== undefined &&
    query.recruitment_event_id !== null &&
    query.recruitment_event_id !== "";

  if (hasRecruitmentId === hasEventId) {
    const err = new Error("Provide exactly one of recruitment_id or recruitment_event_id");
    err.statusCode = 400;
    throw err;
  }

  if (hasRecruitmentId) {
    const recruitmentId = parsePositiveId(query.recruitment_id, "recruitment_id");
    await assertRecruitmentExists(recruitmentId);
    return recruitmentPageLinkRepository.listPageLinkagesByRecruitmentId({
      recruitment_id: recruitmentId,
      page: query.page,
      limit: query.limit
    });
  }

  const recruitmentEventId = parsePositiveId(query.recruitment_event_id, "recruitment_event_id");
  const event = await recruitmentEventRepository.getRecruitmentEventById(recruitmentEventId);
  if (!event) {
    const err = new Error("Recruitment event not found");
    err.statusCode = 404;
    throw err;
  }
  return recruitmentPageLinkRepository.listPageLinkagesByRecruitmentEventId({
    recruitment_event_id: recruitmentEventId,
    page: query.page,
    limit: query.limit
  });
}

/**
 * Identify the canonical/primary public page for a recruitment.
 * Never deletes or merges pages. Ambiguous multi-page sets are flagged.
 */
async function resolveCanonicalPublicPage(recruitmentId) {
  await assertLinkageReady();
  const id = parsePositiveId(recruitmentId, "recruitment_id");
  await assertRecruitmentExists(id);
  const listed = await recruitmentPageLinkRepository.listPageLinkagesByRecruitmentId({
    recruitment_id: id,
    page: 1,
    limit: 50
  });
  return resolveCanonicalFromLinkedPages(listed && listed.data ? listed.data : []);
}

/** Pages of the recruitment that are in Trash (its canonical page while it is offline). */
async function findTrashedRecruitmentPages(recruitmentId, executor) {
  const id = parsePositiveId(recruitmentId, "recruitment_id");
  const rows = await recruitmentPageLinkRepository.listAllPagesByRecruitmentId(id, executor);
  return rows.filter((p) => Number(p.deleted) === 1).map((p) => ({ id: Number(p.id), slug: String(p.slug) }));
}

module.exports = {
  findTrashedRecruitmentPages,
  linkPage,
  listLinkedPages,
  resolveCanonicalPublicPage
};
