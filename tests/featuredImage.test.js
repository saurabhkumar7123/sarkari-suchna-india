"use strict";

const {
  collectFeaturedImageFields,
  renderFeaturedImageBuffer,
  FEATURED_IMAGE_WIDTH,
  FEATURED_IMAGE_HEIGHT
} = require("../server/controllers/public/ogJob.controller");

function pngSize(buffer) {
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20)
  };
}

describe("featured recruitment image", () => {
  test("uses the public page title and only available recruitment facts", () => {
    const fields = collectFeaturedImageFields({
      title: "SSC GD Constable Online Form 2026",
      post_name: "Constable (GD)",
      total_posts: "26146",
      last_date: "2026-06-22",
      category: "SSC"
    });

    expect(fields.title).toBe("SSC GD Constable Online Form 2026");
    expect(fields.cards.map((card) => card.label)).toEqual(["Post Name", "Total Posts", "Last Date"]);
    expect(fields.cards.map((card) => card.value)).toEqual([
      "Constable (GD)",
      "26,146",
      "22 June 2026"
    ]);
  });

  test("hides missing, placeholder, and non-numeric facts", () => {
    const fields = collectFeaturedImageFields({
      title: "Railway ALP Recruitment 2026",
      post_name: "  ",
      total_posts: "As per Notification",
      last_date: "Will Be Updated Soon",
      raw_text: "No vacancy count in this notice."
    });

    expect(fields.title).toBe("Railway ALP Recruitment 2026");
    expect(fields.cards).toEqual([]);
  });

  test("does not invent a title when the public title is empty", () => {
    const fields = collectFeaturedImageFields({
      title: "",
      post_name: "Assistant",
      total_posts: "12",
      last_date: null
    });

    expect(fields.title).toBe("");
    expect(fields.cards.map((card) => card.label)).toEqual(["Post Name", "Total Posts"]);
  });

  test("renders a 1200 by 675 PNG", () => {
    const buffer = renderFeaturedImageBuffer({
      title: "UP Police SI Online Form 2026",
      post_name: "Sub Inspector",
      total_posts: "4543",
      last_date: new Date(2026, 6, 24)
    });

    expect(buffer.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    expect(pngSize(buffer)).toEqual({
      width: FEATURED_IMAGE_WIDTH,
      height: FEATURED_IMAGE_HEIGHT
    });
    expect(FEATURED_IMAGE_WIDTH).toBe(1200);
    expect(FEATURED_IMAGE_HEIGHT).toBe(675);
  });
});
