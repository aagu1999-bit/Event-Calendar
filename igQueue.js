// Durable queue for scheduled Instagram posts.
//
// A queued post is ONE Instagram post: a carousel of 1-10 slides (a single
// slide is a plain image post), optionally followed by a Story per slide, or
// Stories only. The queue lives in Postgres so it survives redeploys and
// restarts; with no DATABASE_URL (local dev) an in-memory copy is used.
//
// Statuses:
//   pending    waiting for its time
//   posting    claimed by the scheduler and being sent to Instagram
//   posted     live
//   failed     Instagram/Composio refused it, or the server died mid-post
//   missed     its time passed by more than MAX_LATE_MS while nothing was
//              running (e.g. the server was down); waits for the operator
//   cancelled  stopped by the operator before it posted
//
// Both implementations expose the same async API; see igQueue.test.js, which
// runs one suite against each.

export const MAX_LATE_MS = 90 * 60 * 1000;      // later than this → "missed", not posted
export const STUCK_POSTING_MS = 15 * 60 * 1000; // "posting" this long → the server died mid-post
export const KEEP_FINISHED_MS = 14 * 24 * 60 * 60 * 1000;

const OPEN = ["pending", "missed"]; // statuses the operator can still change

// What the list endpoint returns: everything except the (large) slide images.
function summary(row) {
  return {
    id: row.id,
    accountAlias: row.accountAlias,
    caption: row.caption,
    alsoStory: !!row.alsoStory,
    storyOnly: !!row.storyOnly,
    day: row.day || null,
    label: row.label || "",
    scheduledAt: row.scheduledAt,
    status: row.status,
    slideCount: row.slideCount,
    thumb: row.thumb || "",
    result: row.result || null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// ---------------------------------------------------------------- memory ---

export function createMemoryQueue() {
  const rows = [];
  const find = (id) => rows.find((r) => r.id === id);
  const sortKey = (a, b) => a.scheduledAt - b.scheduledAt || a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1);

  return {
    durable: false,
    async init() {},
    async enqueue(post, now = Date.now()) {
      rows.push({
        id: post.id,
        accountAlias: post.accountAlias,
        igAccount: post.igAccount,
        caption: post.caption || "",
        alsoStory: !!post.alsoStory,
        storyOnly: !!post.storyOnly,
        day: post.day || null,
        label: post.label || "",
        scheduledAt: post.scheduledAt,
        status: "pending",
        slideCount: post.slides.length,
        thumb: post.thumb || "",
        slides: post.slides,
        result: null,
        attempts: 0,
        createdAt: now,
        updatedAt: now,
      });
    },
    async list({ limit = 100 } = {}) {
      return [...rows].sort(sortKey).slice(0, limit).map(summary);
    },
    async get(id) {
      const r = find(id);
      return r ? summary(r) : null;
    },
    async claimDue(now = Date.now()) {
      for (const r of rows) {
        if (r.status === "pending" && r.scheduledAt < now - MAX_LATE_MS) {
          r.status = "missed";
          r.updatedAt = now;
        }
      }
      const due = rows.filter((r) => r.status === "pending" && r.scheduledAt <= now).sort(sortKey)[0];
      if (!due) return null;
      due.status = "posting";
      due.attempts += 1;
      due.updatedAt = now;
      return { ...due, slides: due.slides };
    },
    async finish(id, status, result, now = Date.now()) {
      const r = find(id);
      if (!r) return false;
      r.status = status;
      r.result = result || null;
      r.slides = [];
      r.updatedAt = now;
      return true;
    },
    async cancel(id, now = Date.now()) {
      const r = find(id);
      if (!r || !OPEN.includes(r.status)) return false;
      r.status = "cancelled";
      r.slides = [];
      r.updatedAt = now;
      return true;
    },
    async cancelAllPending(now = Date.now()) {
      let n = 0;
      for (const r of rows) {
        if (OPEN.includes(r.status)) { r.status = "cancelled"; r.slides = []; r.updatedAt = now; n++; }
      }
      return n;
    },
    async postNow(id, now = Date.now()) {
      const r = find(id);
      if (!r || !OPEN.includes(r.status)) return false;
      r.status = "pending";
      r.scheduledAt = now;
      r.updatedAt = now;
      return true;
    },
    async reschedule(id, scheduledAt, now = Date.now()) {
      const r = find(id);
      if (!r || !OPEN.includes(r.status)) return false;
      r.status = "pending";
      r.scheduledAt = scheduledAt;
      r.updatedAt = now;
      return true;
    },
    async recoverStuck(now = Date.now()) {
      let n = 0;
      for (const r of rows) {
        if (r.status === "posting" && r.updatedAt < now - STUCK_POSTING_MS) {
          r.status = "failed";
          r.slides = [];
          r.result = { error: "The server restarted while this was posting. Check Instagram before posting it again." };
          r.updatedAt = now;
          n++;
        }
      }
      return n;
    },
    async purge(now = Date.now()) {
      let n = 0;
      for (let i = rows.length - 1; i >= 0; i--) {
        const r = rows[i];
        if (["posted", "failed", "cancelled", "missed"].includes(r.status) && r.updatedAt < now - KEEP_FINISHED_MS) { rows.splice(i, 1); n++; }
      }
      return n;
    },
  };
}

// ------------------------------------------------------------------- SQL ---

const COLS = `id, account_alias, ig_account, caption, also_story, story_only, day, label,
  scheduled_at, status, slide_count, thumb, result, attempts, created_at, updated_at`;

function fromRow(r, withSlides) {
  const row = {
    id: r.id,
    accountAlias: r.account_alias,
    igAccount: r.ig_account ? JSON.parse(r.ig_account) : null,
    caption: r.caption,
    alsoStory: !!r.also_story,
    storyOnly: !!r.story_only,
    day: r.day || null,
    label: r.label || "",
    scheduledAt: Number(r.scheduled_at),
    status: r.status,
    slideCount: Number(r.slide_count),
    thumb: r.thumb || "",
    result: r.result ? JSON.parse(r.result) : null,
    attempts: Number(r.attempts),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
  if (withSlides) row.slides = r.slides ? JSON.parse(r.slides) : [];
  return row;
}

// `query(sql, params)` resolves to { rows } — a pg Pool's query, or PGlite's.
export function createSqlQueue(query) {
  const OPEN_SQL = "status IN ('pending','missed')";
  return {
    durable: true,
    async init() {
      await query(`CREATE TABLE IF NOT EXISTS ig_scheduled_posts (
        id            text PRIMARY KEY,
        account_alias text NOT NULL,
        ig_account    text NOT NULL,
        caption       text NOT NULL DEFAULT '',
        also_story    boolean NOT NULL DEFAULT false,
        story_only    boolean NOT NULL DEFAULT false,
        day           text,
        label         text NOT NULL DEFAULT '',
        scheduled_at  bigint NOT NULL,
        status        text NOT NULL DEFAULT 'pending',
        slide_count   integer NOT NULL,
        thumb         text NOT NULL DEFAULT '',
        slides        text NOT NULL DEFAULT '[]',
        result        text,
        attempts      integer NOT NULL DEFAULT 0,
        created_at    bigint NOT NULL,
        updated_at    bigint NOT NULL
      )`);
      await query("CREATE INDEX IF NOT EXISTS ig_scheduled_posts_due ON ig_scheduled_posts (status, scheduled_at)");
    },
    async enqueue(post, now = Date.now()) {
      await query(
        `INSERT INTO ig_scheduled_posts
           (id, account_alias, ig_account, caption, also_story, story_only, day, label,
            scheduled_at, status, slide_count, thumb, slides, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending',$10,$11,$12,$13,$13)`,
        [post.id, post.accountAlias, JSON.stringify(post.igAccount), post.caption || "", !!post.alsoStory,
         !!post.storyOnly, post.day || null, post.label || "", post.scheduledAt, post.slides.length,
          post.thumb || "", JSON.stringify(post.slides), now],
      );
    },
    async list({ limit = 100 } = {}) {
      const { rows } = await query(
        `SELECT ${COLS} FROM ig_scheduled_posts ORDER BY scheduled_at, created_at, id LIMIT $1`, [limit]);
      return rows.map((r) => {
        const { accountAlias, caption, alsoStory, storyOnly, day, label, scheduledAt, status, slideCount, thumb, result, createdAt, updatedAt, id } = fromRow(r, false);
        return { id, accountAlias, caption, alsoStory, storyOnly, day, label, scheduledAt, status, slideCount, thumb, result, createdAt, updatedAt };
      });
    },
    async get(id) {
      const { rows } = await query(`SELECT ${COLS} FROM ig_scheduled_posts WHERE id = $1`, [id]);
      return rows[0] ? summary(fromRow(rows[0], false)) : null;
    },
    async claimDue(now = Date.now()) {
      await query(
        "UPDATE ig_scheduled_posts SET status='missed', updated_at=$1 WHERE status='pending' AND scheduled_at < $2",
        [now, now - MAX_LATE_MS]);
      const { rows } = await query(
        `UPDATE ig_scheduled_posts
            SET status='posting', attempts = attempts + 1, updated_at = $2
          WHERE id = (SELECT id FROM ig_scheduled_posts
                       WHERE status='pending' AND scheduled_at <= $1
                       ORDER BY scheduled_at, created_at, id
                       LIMIT 1 FOR UPDATE SKIP LOCKED)
          RETURNING ${COLS}, slides`,
        [now, now]);
      return rows[0] ? fromRow(rows[0], true) : null;
    },
    async finish(id, status, result, now = Date.now()) {
      const r = await query(
        "UPDATE ig_scheduled_posts SET status=$2, result=$3, slides='[]', updated_at=$4 WHERE id=$1",
        [id, status, result ? JSON.stringify(result) : null, now]);
      return (r.affectedRows ?? r.rowCount ?? 0) > 0;
    },
    async cancel(id, now = Date.now()) {
      const r = await query(
        `UPDATE ig_scheduled_posts SET status='cancelled', slides='[]', updated_at=$2 WHERE id=$1 AND ${OPEN_SQL}`, [id, now]);
      return (r.affectedRows ?? r.rowCount ?? 0) > 0;
    },
    async cancelAllPending(now = Date.now()) {
      const r = await query(
        `UPDATE ig_scheduled_posts SET status='cancelled', slides='[]', updated_at=$1 WHERE ${OPEN_SQL}`, [now]);
      return r.affectedRows ?? r.rowCount ?? 0;
    },
    async postNow(id, now = Date.now()) {
      const r = await query(
        `UPDATE ig_scheduled_posts SET status='pending', scheduled_at=$2, updated_at=$2 WHERE id=$1 AND ${OPEN_SQL}`, [id, now]);
      return (r.affectedRows ?? r.rowCount ?? 0) > 0;
    },
    async reschedule(id, scheduledAt, now = Date.now()) {
      const r = await query(
        `UPDATE ig_scheduled_posts SET status='pending', scheduled_at=$2, updated_at=$3 WHERE id=$1 AND ${OPEN_SQL}`,
        [id, scheduledAt, now]);
      return (r.affectedRows ?? r.rowCount ?? 0) > 0;
    },
    async recoverStuck(now = Date.now()) {
      const r = await query(
        `UPDATE ig_scheduled_posts SET status='failed', slides='[]', result=$3, updated_at=$1
          WHERE status='posting' AND updated_at < $2`,
        [now, now - STUCK_POSTING_MS,
          JSON.stringify({ error: "The server restarted while this was posting. Check Instagram before posting it again." })]);
      return r.affectedRows ?? r.rowCount ?? 0;
    },
    async purge(now = Date.now()) {
      const r = await query(
        "DELETE FROM ig_scheduled_posts WHERE status IN ('posted','failed','cancelled','missed') AND updated_at < $1",
        [now - KEEP_FINISHED_MS]);
      return r.affectedRows ?? r.rowCount ?? 0;
    },
  };
}
