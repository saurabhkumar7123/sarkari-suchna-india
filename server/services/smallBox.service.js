"use strict";

const pageRepository = require("../repositories/page.repository");
const pageOwnership = require("./pageOwnership.service");
const { parseSmallBoxSlot } = require("../lib/smallBoxSlots");

/**
 * Assign or clear a homepage small-box slot inside an open transaction.
 * Step A: remove slot N from any other active page (not deleted).
 * Step B: assign slot N to target page, or clear slot when null.
 *
 * @param {{ pageId: number, slot: number | null, conn: import("mysql2/promise").PoolConnection }} params
 */
async function assignSmallBoxSlot({ pageId, slot, conn }) {
  if (!pageId) {
    throw new Error("assignSmallBoxSlot: pageId is required");
  }
  if (!conn) {
    throw new Error("assignSmallBoxSlot: database connection is required");
  }

  const parsed = parseSmallBoxSlot(slot);
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  const normalizedSlot = parsed.value;

  if (normalizedSlot === null) {
    await pageRepository.clearSmallBoxSlotForPage(pageId, conn);
    return { slot: null, displaced: [] };
  }

  const occupants = await pageRepository.lockSmallBoxSlotOccupants(normalizedSlot, pageId, conn);
  for (const occupant of occupants) {
    await pageOwnership.lockStandaloneMutable(conn, Number(occupant.id), "edit");
  }

  const displaced = await pageRepository.displaceSmallBoxSlot(normalizedSlot, pageId, conn);
  await pageRepository.setSmallBoxSlotForPage(pageId, normalizedSlot, conn);
  return { slot: normalizedSlot, displaced };
}

/**
 * Homepage Management variant of assignSmallBoxSlot. Only for the homepage
 * placement service: it changes small-box columns alone, so a recruitment-owned
 * occupant may be displaced. Generator publishes keep using assignSmallBoxSlot.
 *
 * @param {{ pageId: number, slot: number | null, conn: import("mysql2/promise").PoolConnection }} params
 */
async function assignHomepageSmallBoxSlot({ pageId, slot, conn }) {
  if (!pageId) {
    throw new Error("assignHomepageSmallBoxSlot: pageId is required");
  }
  if (!conn) {
    throw new Error("assignHomepageSmallBoxSlot: database connection is required");
  }

  const parsed = parseSmallBoxSlot(slot);
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  const normalizedSlot = parsed.value;

  if (normalizedSlot === null) {
    await pageRepository.clearSmallBoxSlotForPage(pageId, conn);
    return { slot: null, displaced: [] };
  }

  await pageRepository.lockSmallBoxSlotOccupants(normalizedSlot, pageId, conn);
  const displaced = await pageRepository.displaceSmallBoxSlot(normalizedSlot, pageId, conn);
  await pageRepository.setSmallBoxSlotForPage(pageId, normalizedSlot, conn);
  return { slot: normalizedSlot, displaced };
}

async function getSmallBoxSlotMap() {
  return pageRepository.selectSmallBoxSlotMap();
}

module.exports = {
  assignSmallBoxSlot,
  assignHomepageSmallBoxSlot,
  getSmallBoxSlotMap,
  parseSmallBoxSlot
};
