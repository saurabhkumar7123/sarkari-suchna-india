"use strict";

/**
 * Authoritative recruitment stage — Event is sole stage authority.
 * lifecycle_state / enterprise current_stage are projections only.
 */

jest.mock("../server/repositories/recruitment.repository", () => ({
  patchRecruitment: jest.fn()
}));
jest.mock("../server/repositories/enterprise/recruitmentEnterprise.repository", () => ({
  getByRecruitmentId: jest.fn(),
  upsertExtended: jest.fn()
}));
jest.mock("../server/services/generatorDraft.service", () => ({
  getDraftById: jest.fn(),
  markDraftPublished: jest.fn()
}));
jest.mock("../server/services/recruitmentPageLink.service", () => ({
  linkPage: jest.fn()
}));
jest.mock("../server/services/recruitmentEvent.service", () => ({
  getRecruitmentEvent: jest.fn(),
  updateRecruitmentEvent: jest.fn()
}));

const {
  selectAuthoritativeEvent,
  deriveAuthoritativeStageFromEvents,
  getAuthoritativeRecruitmentStage
} = require("../server/lib/recruitment/authoritativeRecruitmentStage");
const {
  projectRecruitmentStageFromEvent
} = require("../server/lib/recruitment/lifecycleAtomicPublish");
const recruitmentRepository = require("../server/repositories/recruitment.repository");
const enterpriseRepo = require("../server/repositories/enterprise/recruitmentEnterprise.repository");

describe("authoritative recruitment stage", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test("notification active → stage notification / announced projection", () => {
    const stage = deriveAuthoritativeStageFromEvents([
      { id: 1, event_type: "notification", status: "active", sequence_order: 1 }
    ]);
    expect(stage.authority).toBe("event");
    expect(stage.eventType).toBe("notification");
    expect(stage.lifecycleState).toBe("announced");
    expect(stage.enterpriseStageProjection).toBe("notification");
  });

  test("admit card active → stage admit_card / exam_scheduled", () => {
    const stage = deriveAuthoritativeStageFromEvents([
      { id: 1, event_type: "notification", status: "superseded", sequence_order: 1 },
      { id: 2, event_type: "admit_card", status: "active", sequence_order: 2 }
    ]);
    expect(stage.eventType).toBe("admit_card");
    expect(stage.lifecycleState).toBe("exam_scheduled");
    expect(stage.excluded.some((e) => e.status === "superseded")).toBe(true);
  });

  test("result active → stage result / results", () => {
    const stage = deriveAuthoritativeStageFromEvents([
      { id: 3, event_type: "result", status: "active", sequence_order: 3 }
    ]);
    expect(stage.eventType).toBe("result");
    expect(stage.lifecycleState).toBe("results");
  });

  test("correction remains event type; superseded admit_card never wins", () => {
    const stage = deriveAuthoritativeStageFromEvents([
      { id: 10, event_type: "admit_card", status: "superseded", sequence_order: 5 },
      { id: 11, event_type: "correction", status: "active", sequence_order: 6 }
    ]);
    expect(stage.eventType).toBe("correction");
    expect(
      selectAuthoritativeEvent([
        { id: 10, event_type: "admit_card", status: "superseded", sequence_order: 99 },
        { id: 11, event_type: "result", status: "active", sequence_order: 2 }
      ]).event_type
    ).toBe("result");
  });

  test("cancelled event cannot override newer active event", () => {
    const stage = deriveAuthoritativeStageFromEvents([
      { id: 20, event_type: "result", status: "cancelled", sequence_order: 9 },
      { id: 21, event_type: "admit_card", status: "active", sequence_order: 4 }
    ]);
    expect(stage.eventType).toBe("admit_card");
  });

  test("page status is irrelevant — only events drive authority", () => {
    const stage = deriveAuthoritativeStageFromEvents(
      [{ id: 1, event_type: "answer_key", status: "active", sequence_order: 2 }],
      {
        lifecycleStateProjection: "announced",
        enterpriseCurrentStage: "notification"
      }
    );
    expect(stage.eventType).toBe("answer_key");
    expect(stage.projectionAligned.lifecycle_state).toBe(false);
    expect(stage.projectionAligned.current_stage).toBe(false);
  });

  test("getAuthoritativeRecruitmentStage uses injected listEvents", async () => {
    const stage = await getAuthoritativeRecruitmentStage(9, {
      listEvents: async () => [
        { id: 1, event_type: "notification", status: "active", sequence_order: 1 }
      ]
    });
    expect(stage.authority).toBe("event");
    expect(stage.eventType).toBe("notification");
  });

  test("projectRecruitmentStageFromEvent writes lifecycle + enterprise projection caches", async () => {
    recruitmentRepository.patchRecruitment.mockResolvedValue({
      id: 9,
      lifecycle_state: "exam_scheduled"
    });
    enterpriseRepo.getByRecruitmentId.mockResolvedValue({
      id: 9,
      current_stage: "notification",
      metadata: {},
      enterprise: { lock_version: 0, version: 1, current_stage: "notification" }
    });
    enterpriseRepo.upsertExtended.mockResolvedValue({ id: 9 });

    const out = await projectRecruitmentStageFromEvent({
      recruitmentId: 9,
      eventType: "admit_card"
    });

    expect(out.skipped).toBe(false);
    expect(out.authority).toBe("event");
    expect(out.lifecycle_state).toBe("exam_scheduled");
    expect(out.current_stage).toBe("admit_card");
    expect(recruitmentRepository.patchRecruitment).toHaveBeenCalledWith(9, {
      lifecycle_state: "exam_scheduled"
    });
    expect(enterpriseRepo.upsertExtended).toHaveBeenCalled();
    const patch = enterpriseRepo.upsertExtended.mock.calls[0][1];
    expect(patch.current_stage).toBe("admit_card");
    expect(patch.previous_stage).toBe("notification");
  });
});
