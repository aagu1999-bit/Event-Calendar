import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { createMemoryQueue, createSqlQueue, MAX_LATE_MS, STUCK_POSTING_MS, KEEP_FINISHED_MS } from "./igQueue.js";

const T0 = 1_800_000_000_000;
const post = (id, over = {}) => ({
  id, accountAlias: "cge", igAccount: { org: "primary", id: "instagram_x" },
  caption: "cap " + id, alsoStory: false, storyOnly: false, day: "Fri", label: "Friday",
  scheduledAt: T0, slides: [{ imageBase64: "AAAA", userTags: [{ username: "a", x: 0.5, y: 0.85 }] }], thumb: "t", ...over,
});

// One suite, run against every queue implementation.
function suite(name, make) {
  describe(`${name} queue`, () => {
    it("lists what was queued without the slide images", async () => {
      const q = await make();
      await q.enqueue(post("a"), T0 - 1000);
      const [row] = await q.list();
      assert.equal(row.id, "a");
      assert.equal(row.status, "pending");
      assert.equal(row.slideCount, 1);
      assert.equal(row.caption, "cap a");
      assert.equal("slides" in row, false);
    });

    it("claims due posts oldest-first, one at a time, and only once", async () => {
      const q = await make();
      await q.enqueue(post("late", { scheduledAt: T0 + 20 }), T0);
      await q.enqueue(post("early", { scheduledAt: T0 + 10 }), T0);
      await q.enqueue(post("future", { scheduledAt: T0 + 99999 }), T0);
      const now = T0 + 100;
      const first = await q.claimDue(now);
      assert.equal(first.id, "early");
      assert.equal(first.status, "posting");
      assert.equal(first.slides.length, 1);
      assert.deepEqual(first.igAccount, { org: "primary", id: "instagram_x" });
      assert.equal((await q.claimDue(now)).id, "late");
      assert.equal(await q.claimDue(now), null, "the future post is not due");
      assert.equal((await q.list()).find((r) => r.id === "future").status, "pending");
    });

    it("finishes a post, recording the result and dropping the images", async () => {
      const q = await make();
      await q.enqueue(post("a"), T0);
      await q.claimDue(T0 + 1);
      await q.finish("a", "posted", { permalink: "https://x/p/1" }, T0 + 2);
      const row = await q.get("a");
      assert.equal(row.status, "posted");
      assert.equal(row.result.permalink, "https://x/p/1");
    });

    it("marks a post as missed instead of posting it hours late", async () => {
      const q = await make();
      await q.enqueue(post("old", { scheduledAt: T0 }), T0);
      assert.equal(await q.claimDue(T0 + MAX_LATE_MS + 1), null);
      assert.equal((await q.get("old")).status, "missed");
    });

    it("still posts something that is only a little late", async () => {
      const q = await make();
      await q.enqueue(post("ok", { scheduledAt: T0 }), T0);
      assert.equal((await q.claimDue(T0 + MAX_LATE_MS - 1)).id, "ok");
    });

    it("cancels a pending post, and a cancelled post is never claimed", async () => {
      const q = await make();
      await q.enqueue(post("a"), T0);
      assert.equal(await q.cancel("a", T0 + 1), true);
      assert.equal((await q.get("a")).status, "cancelled");
      assert.equal(await q.claimDue(T0 + 5), null);
      assert.equal(await q.cancel("a"), false, "already cancelled");
    });

    it("cannot cancel a post that is already posting or posted", async () => {
      const q = await make();
      await q.enqueue(post("a"), T0);
      await q.claimDue(T0 + 1);
      assert.equal(await q.cancel("a"), false);
      await q.finish("a", "posted", {});
      assert.equal(await q.cancel("a"), false);
      assert.equal((await q.get("a")).status, "posted");
    });

    it("cancels everything still waiting, leaving finished posts alone", async () => {
      const q = await make();
      await q.enqueue(post("done"), T0);
      await q.claimDue(T0 + 1);
      await q.finish("done", "posted", {});
      await q.enqueue(post("p1", { scheduledAt: T0 + 5000 }), T0);
      await q.enqueue(post("p2", { scheduledAt: T0 + 6000 }), T0);
      assert.equal(await q.cancelAllPending(T0 + 2), 2);
      const rows = Object.fromEntries((await q.list()).map((r) => [r.id, r.status]));
      assert.deepEqual(rows, { done: "posted", p1: "cancelled", p2: "cancelled" });
    });

    it("post-now makes a waiting or missed post due immediately", async () => {
      const q = await make();
      await q.enqueue(post("a", { scheduledAt: T0 + 999999 }), T0);
      assert.equal(await q.claimDue(T0 + 10), null);
      assert.equal(await q.postNow("a", T0 + 20), true);
      assert.equal((await q.claimDue(T0 + 21)).id, "a");
      await q.enqueue(post("m", { scheduledAt: T0 }), T0);
      await q.claimDue(T0 + MAX_LATE_MS + 5); // marks m as missed
      assert.equal((await q.get("m")).status, "missed");
      assert.equal(await q.postNow("m", T0 + MAX_LATE_MS + 6), true);
      assert.equal((await q.claimDue(T0 + MAX_LATE_MS + 7)).id, "m");
    });

    it("reschedules a waiting post", async () => {
      const q = await make();
      await q.enqueue(post("a", { scheduledAt: T0 + 1000 }), T0);
      assert.equal(await q.reschedule("a", T0 + 500000, T0 + 1), true);
      assert.equal((await q.get("a")).scheduledAt, T0 + 500000);
      assert.equal(await q.claimDue(T0 + 2000), null);
      await q.claimDue(T0 + 500001);
      assert.equal(await q.reschedule("a", T0 + 9), false, "can't move one that is posting");
    });

    it("marks a post stuck in 'posting' as failed instead of re-posting it", async () => {
      const q = await make();
      await q.enqueue(post("a"), T0);
      await q.claimDue(T0 + 1);
      assert.equal(await q.recoverStuck(T0 + 1 + STUCK_POSTING_MS - 1000), 0);
      assert.equal(await q.recoverStuck(T0 + 1 + STUCK_POSTING_MS + 1000), 1);
      const row = await q.get("a");
      assert.equal(row.status, "failed");
      assert.match(row.result.error, /restarted/);
      assert.equal(await q.claimDue(T0 + 2 * STUCK_POSTING_MS), null);
    });

    it("purges old finished posts but keeps open and recent ones", async () => {
      const q = await make();
      await q.enqueue(post("old"), T0);
      await q.claimDue(T0 + 1);
      await q.finish("old", "posted", {}, T0 + 2);
      await q.enqueue(post("recent", { scheduledAt: T0 + 2 * KEEP_FINISHED_MS }), T0 + 2 * KEEP_FINISHED_MS);
      await q.enqueue(post("waiting", { scheduledAt: T0 + 3 * KEEP_FINISHED_MS }), T0);
      await q.purge(T0 + 2 * KEEP_FINISHED_MS);
      assert.deepEqual((await q.list()).map((r) => r.id).sort(), ["recent", "waiting"]);
    });
  });
}

suite("memory", async () => { const q = createMemoryQueue(); await q.init(); return q; });

// The same suite against real Postgres SQL (PGlite), when it's installed.
let PGlite = null;
try { ({ PGlite } = await import("@electric-sql/pglite")); } catch { /* optional */ }
if (PGlite) {
  suite("sql (PGlite)", async () => {
    const db = new PGlite();
    const q = createSqlQueue((sql, params) => db.query(sql, params));
    await q.init();
    await q.init(); // init is safe to repeat
    return q;
  });
} else {
  describe("sql queue", () => { it.skip("needs @electric-sql/pglite (npm i --no-save @electric-sql/pglite)", () => {}); });
}
