import { useState, useEffect, useCallback } from "react";

// Everything queued for Instagram, with control over each post: change its time,
// post it now, or cancel it before it goes out. Instagram doesn't let an app
// delete a post once it's live, so cancelling here is the only way to stop one.

const WAITING = ["pending", "missed"];

const STATUS = {
  pending:   { label: "Waiting",             color: "#63B3ED" },
  posting:   { label: "Posting now…",        color: "#FBBF24" },
  posted:    { label: "Posted",              color: "#34D399" },
  failed:    { label: "Failed",              color: "#F87171" },
  cancelled: { label: "Cancelled",           color: "rgba(245,240,232,0.45)" },
  missed:    { label: "Missed — not posted", color: "#FBBF24" },
};

// ms → the "YYYY-MM-DDTHH:mm" a datetime-local input wants, in local time.
function toInputValue(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatWhen(ms) {
  const d = new Date(ms);
  return `${d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })}, ${d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`;
}

async function api(path, method = "GET", body) {
  const r = await fetch(path, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = {};
  try { data = await r.json(); } catch { /* empty body */ }
  if (!r.ok) throw new Error(data?.message || data?.error || `HTTP ${r.status}`);
  return data;
}

const B = { padding: "6px 11px", borderRadius: 4, fontSize: "0.68rem", fontWeight: 700, letterSpacing: "0.3px", cursor: "pointer", border: "1px solid rgba(245,240,232,0.2)", background: "transparent", color: "rgba(245,240,232,0.85)" };

export function ScheduledPostsModal({ open, onClose }) {
  const [items, setItems] = useState([]);
  const [durable, setDurable] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [err, setErr] = useState("");
  const [busyId, setBusyId] = useState("");
  const [times, setTimes] = useState({}); // id → edited datetime-local value

  const load = useCallback(async () => {
    try {
      const data = await api("/api/instagram/scheduled");
      setItems(Array.isArray(data.items) ? data.items : []);
      setDurable(data.durable !== false);
      setErr("");
    } catch (e) {
      setErr(String(e?.message || e));
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    if (!open) return undefined;
    setLoaded(false);
    setTimes({});
    load();
    const t = setInterval(load, 8000);
    return () => clearInterval(t);
  }, [open, load]);

  const act = async (id, fn) => {
    setBusyId(id);
    setErr("");
    try { await fn(); await load(); }
    catch (e) { setErr(String(e?.message || e)); await load(); }
    finally { setBusyId(""); }
  };

  if (!open) return null;

  const waiting = items.filter((x) => WAITING.includes(x.status) || x.status === "posting");
  const openCount = items.filter((x) => WAITING.includes(x.status)).length;
  const done = items.filter((x) => !WAITING.includes(x.status) && x.status !== "posting")
    .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 20);

  const cancelAll = async () => {
    if (!window.confirm(`Cancel all ${openCount} waiting post${openCount === 1 ? "" : "s"}? Nothing will be posted.`)) return;
    await act("all", () => api("/api/instagram/scheduled/cancel-all", "POST"));
  };

  const row = (it) => {
    const st = STATUS[it.status] || { label: it.status, color: "#F5F0E8" };
    const editable = WAITING.includes(it.status);
    const edited = times[it.id];
    const changed = edited && new Date(edited).getTime() !== it.scheduledAt;
    const what = it.storyOnly
      ? `${it.slideCount} Stor${it.slideCount === 1 ? "y" : "ies"}`
      : `${it.slideCount} slide${it.slideCount === 1 ? "" : "s"}${it.slideCount > 1 ? " · carousel" : ""}${it.alsoStory ? " + Stories" : ""}`;
    const links = it.result?.permalink ? [it.result.permalink] : [];
    return (
      <div key={it.id} data-testid="scheduled-row" style={{ display: "flex", gap: 10, padding: "10px 0", borderBottom: "1px solid rgba(245,240,232,0.08)" }}>
        {it.thumb && it.thumb.startsWith("data:image")
          ? <img src={it.thumb} alt="" style={{ width: 48, height: 60, objectFit: "cover", borderRadius: 3, flexShrink: 0, background: "#000" }} />
          : <div style={{ width: 48, height: 60, borderRadius: 3, background: "#161619", flexShrink: 0 }} />}
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span style={{ fontWeight: 700, fontSize: "0.8rem" }}>{it.label || it.day || "Post"}</span>
            <span style={{ fontSize: "0.58rem", fontWeight: 700, letterSpacing: "0.5px", textTransform: "uppercase", color: st.color, border: `1px solid ${st.color}`, borderRadius: 3, padding: "1px 6px" }}>{st.label}</span>
          </div>
          <div style={{ fontSize: "0.66rem", color: "rgba(245,240,232,0.6)", marginTop: 2 }}>{what} · @{it.accountAlias === "cge" ? "centralgroupevents" : it.accountAlias}</div>
          {it.caption && <div style={{ fontSize: "0.64rem", color: "rgba(245,240,232,0.45)", marginTop: 2, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{it.caption.split("\n")[0]}</div>}
          {editable ? (
            <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 6, flexWrap: "wrap" }}>
              <input
                type="datetime-local"
                aria-label="Post time"
                value={edited ?? toInputValue(it.scheduledAt)}
                onChange={(e) => setTimes((t) => ({ ...t, [it.id]: e.target.value }))}
                disabled={busyId === it.id}
                style={{ background: "#161619", color: "#F5F0E8", border: "1px solid rgba(245,240,232,0.15)", borderRadius: 4, padding: "4px 6px", fontSize: "0.7rem", fontFamily: "inherit", colorScheme: "dark" }}
              />
              {changed && (
                <button style={{ ...B, color: "#34D399", borderColor: "rgba(52,211,153,0.5)" }} disabled={busyId === it.id}
                  onClick={() => act(it.id, async () => { await api(`/api/instagram/scheduled/${it.id}`, "PATCH", { scheduledAt: new Date(edited).getTime() }); setTimes((t) => { const n = { ...t }; delete n[it.id]; return n; }); })}>
                  Save time
                </button>
              )}
              <button style={{ ...B, color: "#63B3ED", borderColor: "rgba(99,179,237,0.5)" }} disabled={busyId === it.id}
                onClick={() => act(it.id, () => api(`/api/instagram/scheduled/${it.id}/post-now`, "POST"))}>
                Post now
              </button>
              <button style={{ ...B, color: "#F87171", borderColor: "rgba(248,113,113,0.5)" }} disabled={busyId === it.id}
                onClick={() => act(it.id, () => api(`/api/instagram/scheduled/${it.id}/cancel`, "POST"))}>
                Cancel
              </button>
            </div>
          ) : (
            <div style={{ fontSize: "0.66rem", color: "rgba(245,240,232,0.55)", marginTop: 5 }}>
              {it.status === "posted" && it.result?.postedAt ? `Posted ${formatWhen(Date.parse(it.result.postedAt))}` : `Was set for ${formatWhen(it.scheduledAt)}`}
              {links.map((href) => <a key={href} href={href} target="_blank" rel="noreferrer" style={{ color: "#34D399", marginLeft: 8 }}>Open post →</a>)}
              {it.result?.droppedTags?.length > 0 && <div style={{ color: "#FBBF24", marginTop: 2 }}>Skipped tags Instagram couldn't find: {it.result.droppedTags.map((h) => `@${h}`).join(", ")}</div>}
              {it.status === "failed" && it.result?.error && <div style={{ color: "#F87171", marginTop: 2 }}>{it.result.error}</div>}
            </div>
          )}
          {it.status === "missed" && <div style={{ fontSize: "0.64rem", color: "#FBBF24", marginTop: 4 }}>This was more than 90 minutes late, so it wasn't posted. Post it now, move it, or cancel it.</div>}
        </div>
        {!editable && <div style={{ fontSize: "0.66rem", color: "rgba(245,240,232,0.55)", whiteSpace: "nowrap" }}>{it.status === "posting" ? "" : formatWhen(it.scheduledAt)}</div>}
      </div>
    );
  };

  return (
    <div onClick={onClose} style={{ position: "fixed", inset: 0, background: "rgba(14,14,16,0.85)", zIndex: 9100, display: "flex", justifyContent: "center", alignItems: "flex-start", padding: "40px 16px", overflowY: "auto" }}>
      <div onClick={(e) => e.stopPropagation()} style={{ background: "#1a1a1e", color: "#F5F0E8", borderRadius: 10, maxWidth: 620, width: "100%", padding: 22, border: "1px solid rgba(245,240,232,0.1)", boxShadow: "0 20px 60px rgba(0,0,0,0.5)" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
          <h2 style={{ margin: 0, fontSize: "1.05rem" }}>📅 Scheduled posts</h2>
          <button onClick={onClose} title="Close" style={{ background: "none", border: "none", color: "rgba(245,240,232,0.5)", fontSize: "1.3rem", cursor: "pointer" }}>×</button>
        </div>
        <div style={{ fontSize: "0.64rem", color: "rgba(245,240,232,0.5)", marginBottom: 10, lineHeight: 1.4 }}>
          Instagram doesn't let an app delete a post once it's live, so cancel here before it goes out.
        </div>
        {!durable && (
          <div style={{ fontSize: "0.68rem", color: "#FBBF24", background: "rgba(251,191,36,0.1)", border: "1px solid rgba(251,191,36,0.3)", borderRadius: 4, padding: "6px 8px", marginBottom: 10 }}>
            ⚠ No database is connected, so these are kept in memory and will be lost if the server restarts.
          </div>
        )}
        {err && <div style={{ fontSize: "0.7rem", color: "#F87171", marginBottom: 10 }}>{err}</div>}

        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 4 }}>
          <div style={{ fontSize: "0.62rem", letterSpacing: "1px", textTransform: "uppercase", color: "rgba(245,240,232,0.6)", fontWeight: 700 }}>
            Coming up ({waiting.length})
          </div>
          {openCount > 0 && (
            <button style={{ ...B, color: "#F87171", borderColor: "rgba(248,113,113,0.5)" }} disabled={busyId === "all"} onClick={cancelAll}>
              Cancel all waiting ({openCount})
            </button>
          )}
        </div>
        {!loaded ? <div style={{ fontSize: "0.72rem", color: "rgba(245,240,232,0.5)", padding: "14px 0" }}>Loading…</div>
          : waiting.length === 0 ? <div style={{ fontSize: "0.72rem", color: "rgba(245,240,232,0.5)", padding: "14px 0" }}>Nothing is scheduled.</div>
          : waiting.map(row)}

        {done.length > 0 && (
          <>
            <div style={{ fontSize: "0.62rem", letterSpacing: "1px", textTransform: "uppercase", color: "rgba(245,240,232,0.6)", fontWeight: 700, margin: "18px 0 4px" }}>
              Recent
            </div>
            {done.map(row)}
          </>
        )}
      </div>
    </div>
  );
}

// How many posts are still waiting to go out (for a badge).
export async function countWaitingPosts() {
  try {
    const data = await api("/api/instagram/scheduled");
    return (data.items || []).filter((x) => x.status === "pending" || x.status === "posting" || x.status === "missed").length;
  } catch {
    return 0;
  }
}
