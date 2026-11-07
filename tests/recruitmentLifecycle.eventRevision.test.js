"use strict";

jest.mock("../server/services/recruitmentEvent.service", () => ({
  listRecruitmentEvents: jest.fn(),
  createRecruitmentEvent: jest.fn(),
  updateRecruitmentEvent: jest.fn(),
  getRecruitmentEvent: jest.fn()
}));

const recruitmentEventService = require("../server/services/recruitmentEvent.service");
const { persistTypedEvent } = require("../server/services/recruitmentLifecycle.service");

describe("persistTypedEvent revision / supersession", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test("reuses active same-type event by default", async () => {
    recruitmentEventService.listRecruitmentEvents.mockResolvedValue({
      data: [{ id: 5, event_type: "admit_card", status: "active" }]
    });
    const out = await persistTypedEvent({
      recruitmentId: 1,
      eventType: "admit_card"
    });
    expect(out.reused).toBe(true);
    expect(out.event.id).toBe(5);
    expect(recruitmentEventService.createRecruitmentEvent).not.toHaveBeenCalled();
  });

  test("revision creates a NEW pending event and leaves the current active one untouched (supersede happens at publish)", async () => {
    recruitmentEventService.listRecruitmentEvents.mockResolvedValue({
      data: [{ id: 5, event_type: "admit_card", status: "active" }]
    });
    recruitmentEventService.createRecruitmentEvent.mockResolvedValue({ id: 6, event_type: "admit_card", status: "pending" });

    const out = await persistTypedEvent({
      recruitmentId: 1,
      eventType: "admit_card",
      revision: true
    });

    expect(recruitmentEventService.updateRecruitmentEvent).not.toHaveBeenCalled();
    expect(recruitmentEventService.createRecruitmentEvent).toHaveBeenCalledWith(expect.objectContaining({ event_type: "admit_card", status: "pending" }));
    expect(out.revised).toBe(true);
    expect(out.supersededEventId).toBeNull();
    expect(out.event.id).toBe(6);
  });

  test("new stage creates a pending event when none exists", async () => {
    recruitmentEventService.listRecruitmentEvents.mockResolvedValue({ data: [] });
    recruitmentEventService.createRecruitmentEvent.mockResolvedValue({
      id: 9,
      event_type: "result",
      status: "pending"
    });
    const out = await persistTypedEvent({
      recruitmentId: 1,
      eventType: "result"
    });
    expect(out.reused).toBe(false);
    expect(out.event.id).toBe(9);
    expect(recruitmentEventService.createRecruitmentEvent).toHaveBeenCalledWith(expect.objectContaining({ status: "pending" }));
  });

  test("an existing pending same-type event is reused instead of creating a duplicate", async () => {
    recruitmentEventService.listRecruitmentEvents.mockResolvedValue({ data: [{ id: 7, event_type: "result", status: "pending" }] });
    const out = await persistTypedEvent({ recruitmentId: 1, eventType: "result" });
    expect(out).toMatchObject({ reused: true, event: { id: 7 } });
    expect(recruitmentEventService.createRecruitmentEvent).not.toHaveBeenCalled();
  });
});
