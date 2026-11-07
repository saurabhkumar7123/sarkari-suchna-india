"use strict";

/** Date-conflict endpoints and the Manual Publish route refuse requests without an admin session. */

const request = require("supertest");
const app = require("../server/app");

describe("date-conflict endpoints require an admin session", () => {
  test.each([
    ["post", "/api/admin/generator-drafts/21/publish-preview"],
    ["post", "/api/admin/generator-drafts/21/date-conflicts/resolve"],
    ["post", "/api/admin/generator-drafts/21/link-conflicts/resolve"],
    ["post", "/api/admin/pages"]
  ])("%s %s → 401", async (method, url) => {
    const res = await request(app)[method](url).send({
      conflictId: "dc-0000000000000000",
      decision: "accept_existing",
      reason: "x".repeat(20),
      expectedRevision: 0,
      by: "attacker"
    });
    expect(res.status).toBe(401);
  });
});
