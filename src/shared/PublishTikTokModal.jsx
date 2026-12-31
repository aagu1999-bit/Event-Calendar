import { useState, useEffect } from "react";
import { stripBlockedIgMentions } from "./blockedAccounts.js";

// Post the finished slides to TikTok as a photo post (1-35 images).
//
//   Draft to inbox (default): TikTok puts the post in the account's inbox.
//     Open the TikTok app, pick music, tap Post.
//   Post now: TikTok publishes right away. TikTok only allows this for apps
//     it has audited; otherwise it must be "Only me".
//
// The server (/api/tiktok/post-photos) does the posting; secrets never reach
// the browser.

export const TIKTOK_MAX_SLIDES = 35;
const TITLE_MAX = 90;
const DESC_MAX = 4000;
// TikTok photo posts top out around 1080p, so slides are scaled down to this.
const TIKTOK_MAX_WIDTH = 1080;

const PRIVACY_LABELS = {
  SELF_ONLY: "Only me",
  MUTUAL_FOLLOW_FRIENDS: "Friends (mutual follows)",
  PUBLIC_TO_EVERYONE: "Everyone",
};

export function defaultTikTokTitle(caption) {
  const first = String(caption || "").split("\n").map((l) => l.trim()).find(Boolean) || "";
  return stripBlockedIgMentions(first).slice(0, TITLE_MAX);
}

export function PublishTikTokModal({ open, onClose, slideCount, defaultCaption, onGenerateCaption, renderSlideToBlob }) {
  const [caption, setCaption] = useState("");
  const [title, setTitle] = useState("");
  const [mode, setMode] = useState("draft");
  const [privacy, setPrivacy] = useState("SELF_ONLY");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null); // { ok, text }

  useEffect(() => {
    if (!open) return;
    const c = stripBlockedIgMentions(defaultCaption || "");
    setCaption(c);
    setTitle(defaultTikTokTitle(c));
    setMsg(null);
    setBusy(false);
    // No caption yet: draft one the same way the Instagram window does.
    if (!c.trim() && typeof onGenerateCaption === "function") {
      let live = true;
      Promise.resolve(onGenerateCaption())
        .then((draft) => {
          if (!live || !draft) return;
          const d = stripBlockedIgMentions(String(draft));
          setCaption((cur) => (cur.trim() ? cur : d));
          setTitle((cur) => (cur.trim() ? cur : defaultTikTokTitle(d)));
        })
        .catch(() => {});
      return () => { live = false; };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  if (!open) return null;

  const tooMany = slideCount > TIKTOK_MAX_SLIDES;

  async function submit() {
    if (busy || tooMany || !slideCount) return;
    setBusy(true);
    setMsg(null);
    try {
      const slides = [];
      for (let i = 0; i < slideCount; i++) {
        const blob = await limitWidth(await renderSlideToBlob(i), TIKTOK_MAX_WIDTH);
        slides.push({ imageBase64: await blobToBase64(blob) });
      }
      const res = await fetch("/api/tiktok/post-photos", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ slides, title: title.trim() || defaultTikTokTitle(caption), caption, mode, privacy }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body?.message || `TikTok post failed (${res.status})`);
      const st = body.status ? ` TikTok status: ${body.status}.` : "";
      setMsg({
        ok: true,
        text: body.mode === "draft"
          ? `Sent ${body.photos} photo${body.photos === 1 ? "" : "s"} to the TikTok inbox. Open TikTok, check your notifications/inbox, add music and tap Post.${st}`
          : `Posted ${body.photos} photo${body.photos === 1 ? "" : "s"} to TikTok.${st}`,
      });
    } catch (err) {
      setMsg({ ok: false, text: String(err?.message || err) });
    } finally {
      setBusy(false);
    }
  }

  const lbl = { display: "block", fontSize: "0.65rem", letterSpacing: "1px", textTransform: "uppercase", color: "rgba(245,240,232,0.6)", margin: "14px 0 6px" };
  const field = { width: "100%", boxSizing: "border-box", background: "#0f0f12", color: "#F5F0E8", border: "1px solid rgba(245,240,232,0.15)", borderRadius: 6, padding: "8px 10px", fontSize: "0.85rem", fontFamily: "inherit" };

  return (
    <div
      onClick={busy ? undefined : onClose}
      style={{ position: "fixed", inset: 0, background: "rgba(14,14,16,0.82)", zIndex: 9000, display: "flex", justifyContent: "center", alignItems: "flex-start", padding: "40px 16px", overflowY: "auto" }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        data-testid="tiktok-modal"
        style={{ background: "#1a1a1e", color: "#F5F0E8", borderRadius: 10, maxWidth: 560, width: "100%", padding: 24, boxShadow: "0 20px 60px rgba(0,0,0,0.5)", border: "1px solid rgba(245,240,232,0.1)" }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <h2 style={{ margin: 0, fontSize: "1.05rem", letterSpacing: "0.5px" }}>🎵 Post to TikTok</h2>
          <button onClick={onClose} disabled={busy} title="Close" style={{ background: "none", border: "none", color: "rgba(245,240,232,0.5)", fontSize: "1.3rem", cursor: "pointer" }}>×</button>
        </div>
        <p style={{ margin: "8px 0 0", fontSize: "0.78rem", color: "rgba(245,240,232,0.65)" }}>
          {slideCount} photo{slideCount === 1 ? "" : "s"} · account: Central Group Events
        </p>
        {tooMany && (
          <p style={{ color: "#FCA5A5", fontSize: "0.8rem" }}>TikTok photo posts take at most {TIKTOK_MAX_SLIDES} images.</p>
        )}

        <label style={lbl}>What should happen</label>
        <div style={{ display: "grid", gap: 8 }}>
          <label style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: "0.82rem", cursor: "pointer" }}>
            <input type="radio" name="tt-mode" checked={mode === "draft"} onChange={() => setMode("draft")} data-testid="tt-mode-draft" />
            <span><b>Draft to TikTok inbox</b> (recommended)<br /><span style={{ color: "rgba(245,240,232,0.6)" }}>Finish it in the TikTok app: pick music, then tap Post.</span></span>
          </label>
          <label style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: "0.82rem", cursor: "pointer" }}>
            <input type="radio" name="tt-mode" checked={mode === "direct"} onChange={() => setMode("direct")} data-testid="tt-mode-direct" />
            <span><b>Post now</b><br /><span style={{ color: "rgba(245,240,232,0.6)" }}>Publishes right away. TikTok may only allow "Only me" until the app is audited.</span></span>
          </label>
        </div>

        {mode === "direct" && (
          <>
            <label style={lbl}>Who can see it</label>
            <select value={privacy} onChange={(e) => setPrivacy(e.target.value)} style={field} data-testid="tt-privacy">
              {Object.entries(PRIVACY_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </>
        )}

        <label style={lbl}>Title <span style={{ float: "right", textTransform: "none", letterSpacing: 0 }}>{title.length}/{TITLE_MAX}</span></label>
        <input value={title} maxLength={TITLE_MAX} onChange={(e) => setTitle(e.target.value)} style={field} data-testid="tt-title" placeholder="Leave blank to use the first line of the caption" />

        <label style={lbl}>Caption <span style={{ float: "right", textTransform: "none", letterSpacing: 0 }}>{caption.length}/{DESC_MAX}</span></label>
        <textarea value={caption} maxLength={DESC_MAX} onChange={(e) => setCaption(e.target.value)} rows={7} style={{ ...field, resize: "vertical" }} data-testid="tt-caption" />

        {msg && (
          <div data-testid="tt-msg" style={{ marginTop: 14, padding: "10px 12px", borderRadius: 6, fontSize: "0.82rem", background: msg.ok ? "rgba(34,197,94,0.12)" : "rgba(239,68,68,0.12)", color: msg.ok ? "#86EFAC" : "#FCA5A5", border: `1px solid ${msg.ok ? "rgba(34,197,94,0.4)" : "rgba(239,68,68,0.4)"}` }}>
            {msg.text}
          </div>
        )}

        <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, marginTop: 18 }}>
          <button onClick={onClose} disabled={busy} style={{ background: "none", color: "rgba(245,240,232,0.7)", border: "1px solid rgba(245,240,232,0.2)", borderRadius: 6, padding: "8px 14px", cursor: "pointer" }}>Close</button>
          <button
            onClick={submit}
            disabled={busy || tooMany || !slideCount}
            data-testid="tt-submit"
            style={{ background: "#25F4EE", color: "#0a0a0a", border: "none", borderRadius: 6, padding: "8px 16px", fontWeight: 800, cursor: busy ? "wait" : "pointer", opacity: busy || tooMany ? 0.6 : 1 }}
          >{busy ? "Sending…" : mode === "draft" ? "Send to TikTok inbox" : "Post to TikTok"}</button>
        </div>
      </div>
    </div>
  );
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => {
      const s = String(reader.result || "");
      const i = s.indexOf(",");
      resolve(i >= 0 ? s.slice(i + 1) : s);
    };
    reader.readAsDataURL(blob);
  });
}

// Scales a JPEG blob down so its width is at most maxW (never up).
async function limitWidth(blob, maxW) {
  const bmp = await createImageBitmap(blob);
  if (bmp.width <= maxW) { bmp.close?.(); return blob; }
  const scale = maxW / bmp.width;
  const cv = document.createElement("canvas");
  cv.width = maxW;
  cv.height = Math.round(bmp.height * scale);
  const ctx = cv.getContext("2d");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bmp, 0, 0, cv.width, cv.height);
  bmp.close?.();
  return await new Promise((r) => cv.toBlob(r, "image/jpeg", 0.92));
}
