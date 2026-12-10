import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { fitRect, coverRect, STORY_W, STORY_H } from "./storyImage.js";

describe("fitRect (the slide on the Story)", () => {
  it("puts a 4:5 slide at full width with room above and below", () => {
    assert.deepEqual(fitRect(1080, 1350, STORY_W, STORY_H), { x: 0, y: 285, w: 1080, h: 1350 });
  });
  it("centres a square slide", () => {
    assert.deepEqual(fitRect(1080, 1080, STORY_W, STORY_H), { x: 0, y: 420, w: 1080, h: 1080 });
  });
  it("scales a high-resolution slide to the same layout", () => {
    assert.deepEqual(fitRect(2160, 2700, STORY_W, STORY_H), { x: 0, y: 285, w: 1080, h: 1350 });
  });
  it("shrinks a slide taller than the frame instead of cropping it", () => {
    const r = fitRect(1000, 3000, STORY_W, STORY_H);
    assert.equal(r.h, STORY_H);
    assert.ok(r.w < STORY_W && r.x > 0);
  });
});

describe("coverRect (the blurred backdrop)", () => {
  it("covers the whole frame", () => {
    const r = coverRect(1080, 1350, STORY_W, STORY_H);
    assert.ok(r.y <= 0 && r.x <= 0);
    assert.ok(r.x + r.w >= STORY_W && r.y + r.h >= STORY_H);
  });
});
