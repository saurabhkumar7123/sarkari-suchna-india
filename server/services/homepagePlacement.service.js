"use strict";

const db = require("../config/db");
const pageRepository = require("../repositories/page.repository");
const smallBoxService = require("./smallBox.service");
const pageOwnership = require("./pageOwnership.service");

async function ensureActivePageIdBySlug(slug, conn) {
  const row = await pageRepository.findActiveIdBySlug(slug, conn);
  const pageId = row && row.id != null ? Number(row.id) : null;
  if (!pageId) {
    const err = new Error("Page not found");
    err.code = "PAGE_NOT_FOUND";
    throw err;
  }
  await pageOwnership.lockStandaloneMutable(conn, pageId, "edit");
  return pageId;
}

/**
 * Lock an active page for a homepage placement-only write (badges, small boxes).
 * Works for recruitment and general pages: these writes change only homepage
 * presentation columns, so the standalone ownership guard does not apply.
 */
async function lockActivePageIdForPlacement(slug, conn) {
  const row = await pageRepository.lockActiveIdBySlug(slug, conn);
  const pageId = row && row.id != null ? Number(row.id) : null;
  if (!pageId) {
    const err = new Error("Page not found");
    err.code = "PAGE_NOT_FOUND";
    throw err;
  }
  return pageId;
}

/**
 * @param {string} slug
 * @param {{ breaking: boolean, breakingOrder?: number }} input
 */
async function updateBreakingPlacement(slug, { breaking, breakingOrder = 0 }) {
  const cleanSlug = String(slug || "").trim().replace(/^\/+|\.html$/gi, "");
  if (!cleanSlug) {
    const err = new Error("Invalid slug");
    err.code = "INVALID_SLUG";
    throw err;
  }

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    await ensureActivePageIdBySlug(cleanSlug, conn);
    const result = await pageRepository.updateBreakingFieldsBySlug(
      cleanSlug,
      breaking,
      breakingOrder,
      conn
    );
    if (!result || !result.affectedRows) {
      const err = new Error("Page not found");
      err.code = "PAGE_NOT_FOUND";
      throw err;
    }
    await conn.commit();
    return { slug: cleanSlug, breaking: !!breaking, breakingOrder: breakingOrder ?? 0 };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * @param {string} slug
 * @param {string[]} badges
 */
async function updateBadgePlacement(slug, badges) {
  const cleanSlug = String(slug || "").trim().replace(/^\/+|\.html$/gi, "");
  if (!cleanSlug) {
    const err = new Error("Invalid slug");
    err.code = "INVALID_SLUG";
    throw err;
  }

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    await lockActivePageIdForPlacement(cleanSlug, conn);
    const result = await pageRepository.updateBadgesBySlug(cleanSlug, badges, conn);
    if (!result || !result.affectedRows) {
      const err = new Error("Page not found");
      err.code = "PAGE_NOT_FOUND";
      throw err;
    }
    await conn.commit();
    return { slug: cleanSlug, badges: Array.isArray(badges) ? badges : [] };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * @param {string} slug
 * @param {unknown} smallBoxSlot
 */
async function updateSmallBoxPlacement(slug, smallBoxSlot) {
  const cleanSlug = String(slug || "").trim().replace(/^\/+|\.html$/gi, "");
  if (!cleanSlug) {
    const err = new Error("Invalid slug");
    err.code = "INVALID_SLUG";
    throw err;
  }

  const slotParsed = smallBoxService.parseSmallBoxSlot(smallBoxSlot);
  if (!slotParsed.ok) {
    const err = new Error(slotParsed.error);
    err.code = "INVALID_SLOT";
    throw err;
  }

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const pageId = await lockActivePageIdForPlacement(cleanSlug, conn);
    await smallBoxService.assignHomepageSmallBoxSlot({
      pageId,
      slot: slotParsed.value,
      conn
    });
    await conn.commit();
    return { slug: cleanSlug, smallBoxSlot: slotParsed.value };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * Assign, replace, or clear a homepage small-box slot by slot number.
 * @param {number | string} slot
 * @param {string | null | undefined} slug
 */
async function updateSmallBoxSlotPlacement(slot, slug) {
  const slotParsed = smallBoxService.parseSmallBoxSlot(slot);
  if (!slotParsed.ok || slotParsed.value === null) {
    const err = new Error(slotParsed.error || "Invalid slot");
    err.code = "INVALID_SLOT";
    throw err;
  }

  const targetSlot = slotParsed.value;
  const map = await smallBoxService.getSmallBoxSlotMap();
  const previous = map.find((row) => Number(row.slot) === targetSlot) || null;
  const cleanSlug =
    slug == null || slug === ""
      ? null
      : String(slug || "")
          .trim()
          .replace(/^\/+|\.html$/gi, "");

  if (!cleanSlug) {
    if (!previous) {
      return { slot: targetSlot, slug: null, previousSlug: null, smallBoxSlot: null };
    }
    const cleared = await updateSmallBoxPlacement(previous.slug, null);
    return {
      slot: targetSlot,
      slug: null,
      previousSlug: previous.slug,
      smallBoxSlot: cleared.smallBoxSlot
    };
  }

  const result = await updateSmallBoxPlacement(cleanSlug, targetSlot);
  return {
    slot: targetSlot,
    slug: cleanSlug,
    previousSlug: previous ? previous.slug : null,
    ...result
  };
}

function cleanPlacementSlug(slug) {
  return String(slug || "")
    .trim()
    .replace(/^\/+|\.html$/gi, "");
}

async function ensureFeaturedSchema() {
  const ready = await pageRepository.pagesHaveFeaturedColumns();
  if (!ready) {
    const err = new Error("Featured vacancies schema is not available");
    err.code = "FEATURED_SCHEMA_MISSING";
    err.statusCode = 503;
    throw err;
  }
}

/**
 * Pin or unpin a published page on the homepage. Works for recruitment and
 * general pages. Does not use standalone ownership locks, and does not change
 * content, status, recruitment linkage, or lifecycle fields.
 * @param {string} slug
 * @param {boolean} featured
 */
async function updateFeaturedPlacement(slug, featured) {
  const cleanSlug = cleanPlacementSlug(slug);
  if (!cleanSlug) {
    const err = new Error("Invalid slug");
    err.code = "INVALID_SLUG";
    throw err;
  }
  await ensureFeaturedSchema();

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const row = await pageRepository.lockPublishedPageBySlug(cleanSlug, conn);
    if (!row) {
      const err = new Error("Page not found");
      err.code = "PAGE_NOT_FOUND";
      throw err;
    }

    const alreadyFeatured = Number(row.featured) === 1;
    if (featured) {
      if (!alreadyFeatured) {
        const nextOrder = (await pageRepository.selectMaxFeaturedOrder(conn)) + 1;
        const result = await pageRepository.updateFeaturedBySlug(cleanSlug, true, nextOrder, conn);
        if (!result || !result.affectedRows) {
          const err = new Error("Page not found");
          err.code = "PAGE_NOT_FOUND";
          throw err;
        }
      }
    } else if (alreadyFeatured) {
      const result = await pageRepository.updateFeaturedBySlug(cleanSlug, false, 0, conn);
      if (!result || !result.affectedRows) {
        const err = new Error("Page not found");
        err.code = "PAGE_NOT_FOUND";
        throw err;
      }
    }

    await conn.commit();
    const featuredRows = await pageRepository.selectFeaturedPagesAdmin();
    const current = featuredRows.find((item) => item.slug === cleanSlug) || null;
    return {
      slug: cleanSlug,
      featured: Boolean(featured),
      featuredOrder: current ? Number(current.featuredOrder) || 0 : 0,
      recruitmentId: row.recruitmentId != null ? Number(row.recruitmentId) : null
    };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * Rewrite featured display order. `slugs` must be the current featured set.
 * @param {string[]} slugs
 */
async function reorderFeaturedPlacements(slugs) {
  await ensureFeaturedSchema();
  const requested = Array.isArray(slugs)
    ? slugs.map((slug) => cleanPlacementSlug(slug)).filter(Boolean)
    : [];
  if (!requested.length) {
    const err = new Error("Featured order is required");
    err.code = "INVALID_ORDER";
    throw err;
  }
  const unique = new Set(requested);
  if (unique.size !== requested.length) {
    const err = new Error("Featured order contains duplicate pages");
    err.code = "INVALID_ORDER";
    throw err;
  }

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const current = await pageRepository.selectFeaturedSlugsAdmin(conn);
    if (current.length !== requested.length || current.some((slug) => !unique.has(slug))) {
      const err = new Error("Featured order must include every currently featured page");
      err.code = "INVALID_ORDER";
      throw err;
    }
    for (let i = 0; i < requested.length; i += 1) {
      await pageRepository.lockPublishedPageBySlug(requested[i], conn);
      const result = await pageRepository.updateFeaturedOrderBySlug(requested[i], i + 1, conn);
      if (!result || !result.affectedRows) {
        const err = new Error("Page not found");
        err.code = "PAGE_NOT_FOUND";
        throw err;
      }
    }
    await conn.commit();
    return { slugs: requested };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

module.exports = {
  updateBreakingPlacement,
  updateBadgePlacement,
  updateSmallBoxPlacement,
  updateSmallBoxSlotPlacement,
  updateFeaturedPlacement,
  reorderFeaturedPlacements
};
