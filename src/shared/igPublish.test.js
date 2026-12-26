import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseRejectedTagUsernames, createWithTagFallback, looksLikeTagError, parseHandleInput, splitIntoCarousels, removeBlockedUserTags, planScheduledPosts, computeSlideSchedule, parseClockInput } from "./igPublish.js";

// Fake container call: rejects any body whose tags include a handle in `bad`.
// `named` controls whether the error names the offending users.
function fakeCreate(bad, { named }) {
  const calls = [];
  const create = async (body) => {
    calls.push(body);
    const hit = (body.user_tags || []).filter((t) => bad.includes(t.username)).map((t) => t.username);
    if (hit.length) {
      throw new Error(named
        ? `Instagram API error (status 400): Invalid user id - The following user(s) cannot be accessed: ${hit.join(", ")}`
        : "Instagram API error (status 400): Invalid parameter user_tags");
    }
    return { id: "container-1" };
  };
  return { create, calls };
}
const mk = (...names) => names.map((username) => ({ username, x: 0.5, y: 0.85 }));

const tags = [{ username: "cryoutcave" }, { username: "heythere" }, { username: "Other.Handle" }];

describe("parseRejectedTagUsernames", () => {
  it("reads the username from Instagram's invalid-user error", () => {
    const msg = "composio INSTAGRAM_POST_IG_USER_MEDIA failed: Instagram API error (status 400): Invalid user id - The following user(s) cannot be accessed: heythere";
    assert.deepEqual(parseRejectedTagUsernames(msg, tags), ["heythere"]);
  });

  it("handles several usernames, @ signs and trailing punctuation", () => {
    const msg = "Invalid user id - The following user(s) cannot be accessed: @heythere, other.handle.";
    assert.deepEqual(parseRejectedTagUsernames(msg, tags), ["heythere", "other.handle"]);
  });

  it("ignores usernames that were not actually sent", () => {
    const msg = "The following user(s) cannot be accessed: someoneelse";
    assert.deepEqual(parseRejectedTagUsernames(msg, tags), []);
  });

  it("returns nothing for unrelated errors", () => {
    assert.deepEqual(parseRejectedTagUsernames("Media could not be fetched", tags), []);
    assert.deepEqual(parseRejectedTagUsernames("", tags), []);
  });
});

describe("createWithTagFallback", () => {
  it("drops every handle Instagram names, across several rounds", async () => {
    const { create, calls } = fakeCreate(["heythere", "ghostacct"], { named: true });
    const dropped = new Set();
    const out = await createWithTagFallback({ create, payload: { image_url: "u", user_tags: mk("a", "heythere", "b", "ghostacct") }, dropped });
    assert.equal(out.id, "container-1");
    assert.deepEqual([...dropped].sort(), ["ghostacct", "heythere"]);
    assert.deepEqual(calls.at(-1).user_tags.map((t) => t.username), ["a", "b"]);
  });

  it("keeps valid tags when the error doesn't name anyone", async () => {
    const { create, calls } = fakeCreate(["bad1", "bad2"], { named: false });
    const dropped = new Set();
    const out = await createWithTagFallback({ create, payload: { image_url: "u", user_tags: mk("a", "bad1", "b", "bad2", "c") }, dropped });
    assert.equal(out.id, "container-1");
    assert.deepEqual([...dropped].sort(), ["bad1", "bad2"]);
    assert.deepEqual(calls.at(-1).user_tags.map((t) => t.username), ["a", "b", "c"]);
  });

  it("posts the slide untagged when every tag is bad", async () => {
    const { create, calls } = fakeCreate(["x", "y"], { named: false });
    const dropped = new Set();
    const out = await createWithTagFallback({ create, payload: { image_url: "u", user_tags: mk("x", "y") }, dropped });
    assert.equal(out.id, "container-1");
    assert.deepEqual([...dropped].sort(), ["x", "y"]);
    assert.equal("user_tags" in calls.at(-1), false);
  });

  it("passes through a clean slide with one call and nothing dropped", async () => {
    const { create, calls } = fakeCreate([], { named: true });
    const dropped = new Set();
    await createWithTagFallback({ create, payload: { image_url: "u", user_tags: mk("a", "b") }, dropped });
    assert.equal(calls.length, 1);
    assert.equal(dropped.size, 0);
  });

  it("rethrows errors that aren't about tags without retrying", async () => {
    let n = 0;
    const create = async () => { n++; throw new Error("The media could not be fetched from this URI"); };
    await assert.rejects(createWithTagFallback({ create, payload: { image_url: "u", user_tags: mk("a") }, dropped: new Set() }), /could not be fetched/);
    assert.equal(n, 1);
  });

  it("rethrows when there were no tags to blame", async () => {
    const create = async () => { throw new Error("Invalid user id"); };
    await assert.rejects(createWithTagFallback({ create, payload: { image_url: "u" }, dropped: new Set() }), /Invalid user id/);
  });
});

describe("looksLikeTagError", () => {
  it("separates tag errors from others", () => {
    assert.equal(looksLikeTagError("Invalid parameter user_tags"), true);
    assert.equal(looksLikeTagError("Invalid user id - cannot be accessed: x"), true);
    assert.equal(looksLikeTagError("The media could not be fetched"), false);
  });
});

describe("parseHandleInput", () => {
  it("splits on spaces, commas and semicolons and strips @", () => {
    assert.deepEqual(parseHandleInput("@a, b  @@c;d"), ["a", "b", "c", "d"]);
  });
  it("returns an empty list for blank input", () => {
    assert.deepEqual(parseHandleInput("  "), []);
    assert.deepEqual(parseHandleInput(undefined), []);
  });
});

describe("splitIntoCarousels", () => {
  const nums = (n) => Array.from({ length: n }, (_, i) => i + 1);
  it("leaves 10 or fewer as one carousel", () => {
    assert.deepEqual(splitIntoCarousels(nums(10)).map((g) => g.length), [10]);
    assert.deepEqual(splitIntoCarousels(nums(2)).map((g) => g.length), [2]);
  });
  it("splits evenly, never leaving a 1-slide tail", () => {
    assert.deepEqual(splitIntoCarousels(nums(13)).map((g) => g.length), [7, 6]);
    assert.deepEqual(splitIntoCarousels(nums(11)).map((g) => g.length), [6, 5]);
    assert.deepEqual(splitIntoCarousels(nums(21)).map((g) => g.length), [7, 7, 7]);
  });
  it("keeps every item, in order", () => {
    assert.deepEqual(splitIntoCarousels(nums(13)).flat(), nums(13));
  });
  it("returns nothing for an empty list", () => {
    assert.deepEqual(splitIntoCarousels([]), []);
  });
  it("honors a larger limit for the one-carousel attempt", () => {
    assert.deepEqual(splitIntoCarousels(nums(15), 20).map((g) => g.length), [15]);
    assert.deepEqual(splitIntoCarousels(nums(20), 20).map((g) => g.length), [20]);
    assert.deepEqual(splitIntoCarousels(nums(25), 20).map((g) => g.length), [13, 12]);
    assert.deepEqual(splitIntoCarousels(nums(20)).map((g) => g.length), [10, 10]);
  });
});

describe("removeBlockedUserTags", () => {
  const t = (...names) => names.map((username) => ({ username, x: 0.5, y: 0.85 }));
  it("removes kinnectnj and CGE however they are written", () => {
    const out = removeBlockedUserTags(t("cryoutcave", "KinnectNJ", "@kinnectnj", " centralgroupevents ", "njpac"));
    assert.deepEqual(out.map((x) => x.username), ["cryoutcave", "njpac"]);
  });
  it("keeps look-alike handles", () => {
    assert.deepEqual(removeBlockedUserTags(t("kinnectnjevents", "kinnect_nj")).map((x) => x.username), ["kinnectnjevents", "kinnect_nj"]);
  });
  it("keeps positions on the tags it keeps and tolerates bad input", () => {
    assert.deepEqual(removeBlockedUserTags(t("a")), t("a"));
    assert.deepEqual(removeBlockedUserTags(undefined), []);
    assert.deepEqual(removeBlockedUserTags([null, {}]).length, 2);
  });
});

describe("planScheduledPosts", () => {
  const T = { Fri: 1000, Sat: 2000, Sun: 3000 };
  const scheduleFor = (day) => ({ scheduledAt: T[day] ?? 500, immediate: !T[day] });
  const sl = (day, i) => ({ slideIndex: i, day });
  const make = (spec) => { let i = 0; return Object.entries(spec).flatMap(([day, n]) => Array.from({ length: n }, () => sl(day, i++))); };

  it("makes one carousel per day at that day's time", () => {
    const posts = planScheduledPosts({ slides: make({ Fri: 4, Sat: 6, Sun: 3 }), scheduleFor });
    assert.deepEqual(posts.map((p) => [p.day, p.slides.length, p.scheduledAt]), [["Fri", 4, 1000], ["Sat", 6, 2000], ["Sun", 3, 3000]]);
    assert.equal(posts[0].label, "Friday · 4 slides");
  });
  it("keeps slides in their original order within a post", () => {
    const [fri] = planScheduledPosts({ slides: make({ Fri: 3 }), scheduleFor });
    assert.deepEqual(fri.slides.map((x) => x.slideIndex), [0, 1, 2]);
  });
  it("splits a day with more than 10 slides into carousels two minutes apart", () => {
    const posts = planScheduledPosts({ slides: make({ Sat: 13 }), scheduleFor });
    assert.deepEqual(posts.map((p) => [p.slides.length, p.scheduledAt]), [[7, 2000], [6, 2000 + 120000]]);
    assert.equal(posts[1].label, "Saturday · 6 slides (part 2 of 2)");
  });
  it("can post every slide separately, a minute apart within a day", () => {
    const posts = planScheduledPosts({ slides: make({ Fri: 2, Sat: 1 }), style: "perSlide", scheduleFor });
    assert.deepEqual(posts.map((p) => [p.day, p.scheduledAt]), [["Fri", 1000], ["Fri", 61000], ["Sat", 2000]]);
    assert.equal(posts[1].label, "Friday · slide 2");
  });
  it("groups days in the order they first appear, even if interleaved", () => {
    const slides = [sl("Sat", 0), sl("Fri", 1), sl("Sat", 2)];
    const posts = planScheduledPosts({ slides, scheduleFor });
    assert.deepEqual(posts.map((p) => [p.day, p.slides.map((x) => x.slideIndex)]), [["Sat", [0, 2]], ["Fri", [1]]]);
  });
  it("posts a slide with no day straight away", () => {
    const [p] = planScheduledPosts({ slides: [sl(null, 0)], scheduleFor });
    assert.equal(p.immediate, true);
    assert.equal(p.label, "Posts · 1 slide");
  });
});

describe("separate feed and story times", () => {
  const slides = [{ slideIndex: 0, day: "Fri" }, { slideIndex: 1, day: "Fri" }, { slideIndex: 2, day: "Sat" }];
  const at = (h, m = 0) => (day) => computeSlideSchedule({ day, friDate: "12/18", now: new Date(2026, 11, 1), time: { hour: h, minute: m } });
  it("parses clock input", () => {
    assert.deepEqual(parseClockInput("09:30"), { hour: 9, minute: 30 });
    assert.equal(parseClockInput("25:00"), null);
    assert.equal(parseClockInput(""), null);
  });
  it("time override changes the time of day only", () => {
    const r = at(18, 15)("Sat");
    const d = new Date(r.scheduledAt);
    assert.deepEqual([d.getDate(), d.getHours(), d.getMinutes()], [19, 18, 15]);
  });
  it("different story time → a feed post and a Stories-only post per day", () => {
    const posts = planScheduledPosts({ slides, scheduleFor: at(11), storyScheduleFor: at(18) });
    assert.equal(posts.length, 4);
    const fri = posts.filter((p) => p.day === "Fri");
    assert.deepEqual(fri.map((p) => [p.storyOnly, p.alsoStory]), [[false, false], [true, true]]);
    assert.ok(fri[1].scheduledAt > fri[0].scheduledAt);
    assert.match(fri[1].label, /Stories \(2\)/);
  });
  it("same time keeps one combined post", () => {
    const posts = planScheduledPosts({ slides, scheduleFor: at(11), storyScheduleFor: at(11) });
    assert.equal(posts.length, 2);
    assert.equal(posts[0].storyOnly, undefined);
  });
});
