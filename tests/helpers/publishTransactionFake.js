"use strict";

/**
 * jest.mock factory for server/services/recruitmentPublishTransaction.service in controller tests
 * whose DB connection is a mock: a recruitment-bound draft is the draft of its own open (delta)
 * update workspace, any other draft has none; snapshot "taken", lifecycle "applied".
 * Tests that exercise the real service use tests/recruitmentUnifiedPublish.*.test.js instead.
 */
function create() {
  return {
    stepError: jest.requireActual("../../server/services/recruitmentPublishTransaction.service").stepError,
    evaluateWorkspaceForPublish: jest.fn(async ({ draftId, recruitmentId, recruitmentEventId } = {}) =>
      recruitmentId != null
        ? { ok: true, workspace: { id: 5, mode: "delta", status: "editing", open: true, draftId, recruitmentId, recruitmentEventId }, storeReady: true }
        : { ok: true, workspace: null, storeReady: true }
    ),
    lockWorkspaceForPublish: jest.fn(async (_conn, { workspace } = {}) => ({ workspace: workspace || null })),
    snapshotPageBeforeUpdate: jest.fn(async (_conn, { previousRow }) =>
      previousRow ? { skipped: false, versionId: 900, versionNo: 1 } : { skipped: true, reason: "no_previous_page" }
    ),
    applyLifecycleInTransaction: jest.fn(async (_conn, { recruitmentId, recruitmentEventId }) => ({
      applied: Boolean(recruitmentId && recruitmentEventId),
      eventActivated: true,
      supersededEventIds: [],
      linkage: null,
      lifecycleState: null,
      workspacePublished: false
    }))
  };
}

module.exports = { create };
