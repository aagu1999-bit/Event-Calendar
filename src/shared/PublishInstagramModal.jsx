import { useState, useMemo, useEffect, useRef } from "react";
import {
  IG_PUBLISH_BLOCKLIST,
  IG_MAX_TAGS_PER_SLIDE,
  buildPublishPlan,
  collectHandlesFromEvents,
  computeSlideSchedule,
  parseClockInput,
  SLIDE_SCHEDULE_DEFAULTS,
  formatScheduleTime,
  parseHandleInput,
  IG_CAROUSEL_MAX,
  IG_CAROUSEL_TRY_MAX,
  splitIntoCarousels,
  planScheduledPosts,
} from "./igPublish.js";
import { stripBlockedIgMentions, hasBlockedIgMention } from "./blockedAccounts.js";
import { makeStoryBlob } from "./storyImage.js";
import { makeThumbDataUrl } from "./imageThumb.js";
import { ScheduledPostsModal, countWaitingPosts } from "./ScheduledPostsModal.jsx";

// Modal that publishes the finished weekend carousel to Instagram.
//
// How it fits together:
//   1. Operator opens the modal from the Calendar page after slides are ready.
//   2. We compute the publish plan client-side — which handles get tagged on
//      which slides — and render it so there are no surprises.
//   3. Operator can edit the caption and pick which account to post from.
//   4. On Publish, each slide renders to a JPEG blob, the whole payload
//      goes to /api/instagram/publish-carousel, which calls Composio.
//   5. Success → we show the post permalink. Error → we show the server's
//      error message verbatim so the operator can decide whether to retry.

// Default accounts. Aliases match what Composio knows them as.
// Order matters: the first is the default pick.
// Alias → display label. Each alias must also exist in server.js's
// IG_ACCOUNT_IDS map (which carries the Composio org + connected
// account id). Adding a row here without the server side = a picker
// option that errors "bad_account" on publish.
//
// Grouped by `org` purely for UI clarity — the server is the source
// of truth for which Composio org an alias belongs to.
const IG_ACCOUNTS = [
  { alias: "cge",            label: "@centralgroupevents (CGE)", org: "primary" },
  // happyhourhqnj was under the old Adaobi Composio account — hidden
  // until it's reconnected under aagu1999 and the server has the new
  // connected_account_id.
  // { alias: "happyhourhqnj",  label: "@happyhourhqnj",         org: "primary" },
  // Secondary-org IG rows go here, e.g.:
  //   { alias: "personal",   label: "@personal", org: "secondary" },
];

export function PublishInstagramModal({
  open,
  onClose,
  slideEvents,       // [[event,...], [event,...], ...] — events PER slide
  slideHandles,      // [["handle",...], ...] — alternative to slideEvents (Flyer/Media)
  editableTags,      // true → each slide gets a box to type/fix its tag handles
  slideLabels,       // optional ["Slide 1 · cover", ...] row labels
  slideDays,         // ["Fri", "Sat", "Sun", ...] — the day each slide belongs to
  friDate,           // "MM/DD" of the Friday this weekend starts on
  weekendLabel,
  defaultCaption,
  onGenerateCaption, // optional async () => string. Called on open when
                     // defaultCaption is empty — gives us the "modal is
                     // always pre-filled" behavior without the operator
                     // having to click Generate Caption separately.
  renderSlideToBlob, // async (slideIndex) => Blob  (JPEG)
}) {
  const [account, setAccount] = useState(IG_ACCOUNTS[0].alias);
  const [caption, setCaption] = useState("");
  const [captionBusy, setCaptionBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null); // { ok, text, permalink? }
  // Where the slides go: the feed only, the feed plus a Story per slide,
  // or Stories only (no feed post at all).
  const [postKind, setPostKind] = useState("feed");
  const alsoPostStory = postKind !== "feed";
  const storyOnly = postKind === "story";
  // Opt-in: try posting 11–20 slides as ONE carousel (the Instagram app allows
  // 20; the publishing API documents 10). If it's refused we split and turn
  // this off, so the choice sticks only when it actually works.
  const [tryOneCarousel, setTryOneCarousel] = useState(() => {
    try { return localStorage.getItem("cge_ig_try_one_carousel") === "1"; } catch { return false; }
  });
  const setTryOne = (on) => {
    setTryOneCarousel(on);
    try { localStorage.setItem("cge_ig_try_one_carousel", on ? "1" : "0"); } catch { /* storage unavailable */ }
  };
  const carouselMax = tryOneCarousel && !storyOnly ? IG_CAROUSEL_TRY_MAX : IG_CAROUSEL_MAX;
  // "now" = post everything as one carousel immediately (default).
  // "schedule" = each selected slide posts as its OWN feed post on the
  //              day it corresponds to (Fri 11a / Sat 9a / Sun 9a local).
  const [mode, setMode] = useState("now");
  // Per-slide picker. Index → boolean. Default all on. Operator can
  // uncheck slides they don't want to send in either mode.
  const [slideChecked, setSlideChecked] = useState({});
  const [tagInputs, setTagInputs] = useState([]); // editable mode: text per slide
  const captionTouchedRef = useRef(false);
  // "Schedule per day": one carousel per day, or every slide as its own post.
  const [scheduleStyle, setScheduleStyle] = useState("perDay");
  // Time of day for each weekend day, separately for the feed post and the
  // Stories. Remembered in this browser so you don't retype them every week.
  const TIMES_KEY = "cge_ig_post_times_v1";
  const defaultTimes = () => {
    const t = {};
    for (const [d, v] of Object.entries(SLIDE_SCHEDULE_DEFAULTS)) t[d] = `${String(v.hour).padStart(2, "0")}:${String(v.minute).padStart(2, "0")}`;
    return t;
  };
  const [feedTimes, setFeedTimes] = useState(() => {
    try { return { ...defaultTimes(), ...(JSON.parse(localStorage.getItem(TIMES_KEY) || "{}").feed || {}) }; } catch { return defaultTimes(); }
  });
  const [storyTimes, setStoryTimes] = useState(() => {
    try { return { ...defaultTimes(), ...(JSON.parse(localStorage.getItem(TIMES_KEY) || "{}").story || {}) }; } catch { return defaultTimes(); }
  });
  useEffect(() => {
    try { localStorage.setItem(TIMES_KEY, JSON.stringify({ feed: feedTimes, story: storyTimes })); } catch { /* ignore */ }
  }, [feedTimes, storyTimes]);
  // One place that turns picked slides into queued posts, so the preview and
  // the real queueing can never disagree.
  const buildSchedulePlan = (slides) => {
    const when = (times) => (day) => computeSlideSchedule({ day, friDate, now: new Date(), time: parseClockInput(times[String(day || "").slice(0, 3)]) });
    return planScheduledPosts({
      slides, style: storyOnly ? "perDay" : scheduleStyle,
      scheduleFor: when(storyOnly ? storyTimes : feedTimes),
      storyScheduleFor: alsoPostStory && !storyOnly ? when(storyTimes) : null,
    });
  };
  const [showScheduled, setShowScheduled] = useState(false);
  const [waitingCount, setWaitingCount] = useState(0);
  // Stop: asks the posting loop not to start the next post.
  const stopRef = useRef(false);
  const [stopping, setStopping] = useState(false);

  // The events (or bare handles) each slide starts with. Flyer/Media pass
  // handles directly; wrap them as {igHandle} so the same plan builder
  // validates, dedupes and applies the blocklist.
  const baseSlideEvents = useMemo(() => {
    if (Array.isArray(slideEvents)) return slideEvents;
    if (Array.isArray(slideHandles)) return slideHandles.map((hs) => (hs || []).map((h) => ({ igHandle: h })));
    return [];
  }, [slideEvents, slideHandles]);

  // Reset state when the modal opens — stale captions / errors / story
  // toggle / schedule mode shouldn't persist across opens.
  useEffect(() => {
    if (!open) return;
    captionTouchedRef.current = false;
    setCaption(defaultCaption || "");
    setMsg(null);
    setBusy(false);
    setPostKind("feed");
    setScheduleStyle("perDay");
    setShowScheduled(false);
    countWaitingPosts().then(setWaitingCount);
    setMode("now");
    // Every slide checked by default. Operator can uncheck what they
    // don't want to send.
    const checked = {};
    const count = baseSlideEvents.length;
    for (let i = 0; i < count; i++) checked[i] = true;
    setSlideChecked(checked);
    setTagInputs(baseSlideEvents.map((evs) => evs.map((e) => e?.igHandle).filter(Boolean).map((h) => `@${String(h).replace(/^@+/, "")}`).join(" ")));
    // Auto-generate the caption if none exists yet, so the modal always
    // opens with a usable draft. Mirrors the ZIP download's behavior.
    if (!defaultCaption && typeof onGenerateCaption === "function") {
      let cancelled = false;
      // Safety timeout — if the generator call hangs (Gemini API
      // flakiness, network stall), unlock the button after 45s so the
      // operator isn't frozen out of publishing. Separate hang-watch
      // because prior version had a case where the finally never
      // ran and captionBusy stayed stuck true forever.
      const hangTimeout = setTimeout(() => {
        if (!cancelled) setCaptionBusy(false);
      }, 45_000);
      (async () => {
        setCaptionBusy(true);
        try {
          const generated = await onGenerateCaption();
          if (!cancelled && !captionTouchedRef.current) {
            setCaption(String(generated || ""));
          }
        } catch (err) {
          if (!cancelled) {
            setMsg({ ok: false, text: `Caption auto-gen failed: ${err?.message || err}. Type one and publish anyway.` });
          }
        } finally {
          clearTimeout(hangTimeout);
          if (!cancelled) setCaptionBusy(false);
        }
      })();
      return () => { cancelled = true; clearTimeout(hangTimeout); };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Defense in depth — if a caption shows up in state for ANY reason
  // (auto-gen finished, operator typed, parent setCaptionText fired),
  // and captionBusy is somehow still true, flip it. Prevents the stuck-
  // busy case the operator just hit where the caption was visible but
  // the Publish button stayed disabled because the generator promise
  // never resolved its finally block cleanly.
  useEffect(() => {
    if (caption && captionBusy) setCaptionBusy(false);
  }, [caption, captionBusy]);

  // Keep caption in sync with upstream default UNTIL the operator types
  // in it. First keystroke marks it dirty and we stop auto-syncing.
  useEffect(() => {
    if (!open) return;
    if (captionTouchedRef.current) return;
    if (!defaultCaption) return;
    setCaption(defaultCaption);
  }, [defaultCaption, open]);

  // What actually gets tagged: the typed handles when editing is on,
  // otherwise whatever the caller passed in.
  const effectiveSlideEvents = useMemo(() => {
    if (!editableTags) return baseSlideEvents;
    return baseSlideEvents.map((_, i) => parseHandleInput(tagInputs[i]).map((h) => ({ igHandle: h })));
  }, [editableTags, baseSlideEvents, tagInputs]);

  const plan = useMemo(() => buildPublishPlan({
    slideEvents: effectiveSlideEvents,
    maxPerSlide: IG_MAX_TAGS_PER_SLIDE,
    exclude: IG_PUBLISH_BLOCKLIST,
  }), [effectiveSlideEvents]);

  // Per-day scheduling needs weekend days to hang the times on.
  const canSchedule = Array.isArray(slideDays) && slideDays.length > 0 && !!friDate;

  // For schedule mode: compute each slide's target time based on its
  // day. Recomputes when mode toggles to "schedule" so the operator
  // sees fresh "in N hours" math if the modal's been open a while.
  const schedules = useMemo(() => {
    if (mode !== "schedule") return [];
    const days = Array.isArray(slideDays) ? slideDays : [];
    return (plan.perSlide || []).map((_, i) =>
      computeSlideSchedule({ day: days[i], friDate, now: new Date() })
    );
  }, [mode, slideDays, friDate, plan.perSlide]);

  const flatSlideEvents = useMemo(
    () => effectiveSlideEvents.flat(),
    [effectiveSlideEvents]
  );
  const allHandles = useMemo(
    () => collectHandlesFromEvents(flatSlideEvents, { exclude: [] }),
    [flatSlideEvents]
  );
  const blockedCount = allHandles.filter((h) =>
    IG_PUBLISH_BLOCKLIST.includes(h)
  ).length;

  // Which slide indices are checked (operator-picked).
  const selectedIndices = useMemo(() =>
    (plan.perSlide || [])
      .map((_, i) => i)
      .filter((i) => slideChecked[i] !== false),
    [plan.perSlide, slideChecked]
  );

  // More than 10 picked → several balanced carousels, posted in order.
  const carouselGroups = useMemo(
    () => splitIntoCarousels(selectedIndices, carouselMax),
    [selectedIndices, carouselMax]
  );

  // Schedule mode: the posts that will actually be queued, so the operator
  // sees exactly what goes out when before committing.
  const scheduledPlan = useMemo(() => {
    if (mode !== "schedule") return [];
    const slides = selectedIndices.map((i) => ({ slideIndex: i, day: Array.isArray(slideDays) ? slideDays[i] || null : null }));
    return buildSchedulePlan(slides);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, selectedIndices, slideDays, friDate, scheduleStyle, storyOnly, alsoPostStory, feedTimes, storyTimes]);

  // Days in the picked slides, in weekend order, for the time pickers.
  const scheduleDays = useMemo(() => {
    const seen = new Set(selectedIndices.map((i) => String((Array.isArray(slideDays) ? slideDays[i] : "") || "").slice(0, 3)));
    return ["Fri", "Sat", "Sun"].filter((d) => seen.has(d));
  }, [selectedIndices, slideDays]);

  // Stories carry no caption, so only feed posts need one.
  const captionBlocked = !storyOnly && (caption.length > 2200 || !caption.trim());

  // Carousel requires 2+. If the operator picked just one in "now"
  // mode, we post a single-image feed post instead (server handles
  // both). In "schedule" mode EVERY slide fires as its own feed post,
  // so a single pick is fine there.
  const canSubmitNow = selectedIndices.length >= 1;
  const canSubmitSchedule = selectedIndices.length >= 1;

  const publish = async () => {
    if (busy) return;
    if (!canSubmitNow && mode === "now") {
      setMsg({ ok: false, text: "Pick at least one slide." });
      return;
    }
    if (!canSubmitSchedule && mode === "schedule") {
      setMsg({ ok: false, text: "Pick at least one slide to schedule." });
      return;
    }
    stopRef.current = false;
    setStopping(false);
    setBusy(true);
    setMsg(null);
    try {
      // Render each SELECTED slide to a JPEG blob. One at a time —
      // the renderer uses a shared canvas DOM element and parallelism
      // would race on it.
      const selected = [];
      for (const i of selectedIndices) {
        if (stopRef.current) { setMsg({ ok: true, text: "Stopped — nothing was posted." }); return; }
        const blob = await renderSlideToBlob(i);
        if (!blob) throw new Error(`slide ${i + 1} failed to render`);
        // Stories are 9:16, so they get their own image (the whole slide on a
        // blurred backdrop) instead of the feed image, which Instagram would
        // crop and zoom.
        const feedBase64 = await blobToBase64(blob);
        let storyBase64 = "";
        if (alsoPostStory) {
          const storyBlob = await makeStoryBlob(blob);
          if (!storyBlob) throw new Error(`slide ${i + 1} couldn't be prepared as a Story`);
          storyBase64 = await blobToBase64(storyBlob);
        }
        selected.push({
          slideIndex: i,
          imageBase64: storyOnly ? storyBase64 : feedBase64,
          storyImageBase64: storyOnly ? "" : storyBase64,
          userTags: plan.userTagsPerSlide[i] || [],
          thumb: mode === "schedule" ? await makeThumbDataUrl(blob) : "",
          day: Array.isArray(slideDays) ? slideDays[i] || null : null,
        });
      }

      if (mode === "schedule") {
        // Group the picked slides into posts (one carousel per day by default)
        // and queue them. The server keeps them in the database and posts each
        // at its time; the Scheduled posts screen can change or cancel them.
        const planned = buildSchedulePlan(selected);
        const posts = planned.map((p) => ({
          day: p.day, label: p.label, scheduledAt: p.scheduledAt, thumb: p.slides[0]?.thumb || "",
          ...(typeof p.storyOnly === "boolean" ? { alsoStory: p.alsoStory, storyOnly: p.storyOnly } : {}),
          slides: p.slides.map((x) => ({ imageBase64: x.imageBase64, storyImageBase64: x.storyImageBase64, userTags: x.userTags })),
        }));
        const res = await fetch("/api/instagram/schedule-posts", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            accountAlias: account,
            caption: stripBlockedIgMentions(caption),
            alsoPostStory,
            storyOnly,
            posts,
          }),
        });
        const text = await res.text();
        let data = null;
        try { data = JSON.parse(text); } catch {}
        if (!res.ok) {
          const detail = data?.message || data?.error || text?.slice(0, 500) || `HTTP ${res.status}`;
          throw new Error(detail);
        }
        const queued = Array.isArray(data?.queued) ? data.queued : [];
        const noun = storyOnly ? "Stories" : "slide";
        const parts = [];
        parts.push(`${queued.length} post${queued.length === 1 ? "" : "s"} scheduled: ${queued.map((x) => `${formatScheduleTime(x.scheduledAt)} (${x.slideCount} ${noun}${x.slideCount === 1 || storyOnly ? "" : "s"})`).join(" · ")}.`);
        const dueNow = queued.filter((x) => x.immediate).length;
        if (dueNow) parts.push(`${dueNow} ${dueNow === 1 ? "is" : "are"} already due and will go out within the minute.`);
        if (data?.durable === false) parts.push("⚠ No database is connected, so these won't survive a server restart.");
        parts.push("Open Scheduled posts to change or cancel any of them.");
        setMsg({ ok: true, text: parts.join(" "), openScheduled: true });
        countWaitingPosts().then(setWaitingCount);
      } else {
        // Immediate mode. A selection bigger than the carousel limit goes out
        // as several balanced carousels, in order. With one-carousel mode on,
        // 11–20 slides are attempted as one; if Instagram refuses (nothing is
        // live at that point) the group is split into carousels of 10 or fewer.
        const queue = splitIntoCarousels(selected, carouselMax);
        let totalGroups = queue.length;
        let fellBackFrom = 0;
        const results = [];
        let failure = null;
        let stopped = false;
        while (queue.length) {
          if (stopRef.current) { stopped = true; break; }
          const group = queue.shift();
          try {
            const res = await fetch("/api/instagram/publish-carousel", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                accountAlias: account,
                caption: stripBlockedIgMentions(caption),
                alsoPostStory,
                storyOnly,
                slides: group.map((s) => ({
                  imageBase64: s.imageBase64,
                  storyImageBase64: s.storyImageBase64,
                  userTags: s.userTags,
                })),
              }),
            });
            const text = await res.text();
            let data = null;
            try { data = JSON.parse(text); } catch {}
            if (res.status === 422 && data?.error === "carousel_too_large" && group.length > IG_CAROUSEL_MAX) {
              const smaller = splitIntoCarousels(group, IG_CAROUSEL_MAX);
              queue.unshift(...smaller);
              totalGroups += smaller.length - 1;
              fellBackFrom = Math.max(fellBackFrom, group.length);
              setTryOne(false);
              continue;
            }
            if (!res.ok) {
              const detail = data?.message || data?.error || text?.slice(0, 500) || `HTTP ${res.status}`;
              throw new Error(detail);
            }
            results.push(data);
          } catch (err) {
            failure = { index: results.length, message: String(err?.message || err) };
            break;
          }
        }
        // Nothing went live: show the error like a normal failed post.
        if (failure && results.length === 0) throw new Error(failure.message);
        if (stopped && results.length === 0) { setMsg({ ok: true, text: "Stopped — nothing was posted." }); return; }

        const storyCount = results.reduce((n, d) => n + (Array.isArray(d?.stories) ? d.stories.filter((s) => s?.ok).length : 0), 0);
        const storyFailed = results.reduce((n, d) => n + (Array.isArray(d?.stories) ? d.stories.filter((s) => !s?.ok).length : 0), 0);
        const dropped = [...new Set(results.flatMap((d) => (Array.isArray(d?.droppedTags) ? d.droppedTags : [])))];
        const permalinks = results.map((d) => d?.permalink).filter(Boolean);
        const parts = [];
        if (storyOnly) {
          parts.push(storyFailed
            ? `Posted ${storyCount} Stor${storyCount === 1 ? "y" : "ies"} to Instagram, ${storyFailed} failed.`
            : `Posted ${storyCount} Stor${storyCount === 1 ? "y" : "ies"} to Instagram.`);
        } else if (totalGroups === 1) {
          parts.push(permalinks.length ? "Posted to Instagram feed." : "Posted to feed (no permalink returned).");
        } else {
          parts.push(`Posted ${results.length} of ${totalGroups} carousels to Instagram feed.`);
        }
        if (alsoPostStory && !storyOnly) {
          if (storyCount && !storyFailed) parts.push(`+ ${storyCount} slide${storyCount === 1 ? "" : "s"} posted as Stories.`);
          else if (storyCount && storyFailed) parts.push(`+ ${storyCount} slide Stories posted, ${storyFailed} failed.`);
          else if (!failure) parts.push("Stories step failed — see server logs.");
        }
        if (fellBackFrom) {
          parts.push(`Instagram's publishing API wouldn't take a ${fellBackFrom}-slide carousel, so it was split into carousels of 10 or fewer. One-carousel mode is now off.`);
        } else if (!storyOnly && !failure && selected.length > IG_CAROUSEL_MAX && totalGroups === 1) {
          parts.push(`Instagram accepted all ${selected.length} slides in one carousel.`);
        }
        if (dropped.length) {
          parts.push(`Skipped tags Instagram couldn't find: ${dropped.map((h) => `@${h}`).join(", ")} — fix those handles in the calendar.`);
        }
        if (stopped) {
          parts.push(`Stopped after ${results.length} of ${totalGroups} — the rest were not posted.`);
        }
        if (failure) {
          parts.push(`${storyOnly ? "Stories batch" : "Carousel"} ${failure.index + 1} failed: ${failure.message} The ${results.length === 1 ? "first one is" : `first ${results.length} are`} already live, so don't re-post ${results.length === 1 ? "it" : "them"}.`);
        }
        setMsg({
          ok: !failure,
          text: parts.join(" "),
          permalink: permalinks[0] || null,
          permalinks,
        });
      }
    } catch (err) {
      setMsg({ ok: false, text: String(err?.message || err) });
    } finally {
      setBusy(false);
      setStopping(false);
    }
  };

  if (!open) return null;

  return (
    <>
    <div
      onClick={onClose}
      style={{
        position: "fixed", inset: 0, background: "rgba(14,14,16,0.82)", zIndex: 9000,
        display: "flex", justifyContent: "center", alignItems: "flex-start", padding: "40px 16px",
        overflowY: "auto",
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          background: "#1a1a1e", color: "#F5F0E8", borderRadius: 10, maxWidth: 560, width: "100%",
          padding: 24, boxShadow: "0 20px 60px rgba(0,0,0,0.5)", border: "1px solid rgba(245,240,232,0.1)",
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 18 }}>
          <h2 style={{ margin: 0, fontSize: "1.05rem", letterSpacing: "0.5px" }}>
            📱 Post to Instagram
          </h2>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <button
              onClick={() => setShowScheduled(true)}
              title="See, change or cancel posts that are scheduled"
              style={{ background: "rgba(99,179,237,0.12)", color: "#63B3ED", border: "1px solid rgba(99,179,237,0.4)", borderRadius: 4, padding: "4px 9px", fontSize: "0.68rem", fontWeight: 700, cursor: "pointer" }}
            >📅 Scheduled{waitingCount > 0 ? ` (${waitingCount})` : ""}</button>
            <button
              onClick={onClose}
              style={{ background: "none", border: "none", color: "rgba(245,240,232,0.5)", fontSize: "1.3rem", cursor: "pointer" }}
              title="Close"
            >×</button>
          </div>
        </div>

        {/* Account picker */}
        <label style={{ display: "block", fontSize: "0.65rem", letterSpacing: "1px", textTransform: "uppercase", color: "rgba(245,240,232,0.6)", marginBottom: 6 }}>
          Post as
        </label>
        <select
          value={account}
          onChange={(e) => setAccount(e.target.value)}
          disabled={busy}
          style={{
            width: "100%", padding: "8px 10px", background: "#0e0e10", color: "#F5F0E8",
            border: "1px solid rgba(245,240,232,0.15)", borderRadius: 4, fontSize: "0.85rem",
            marginBottom: 14,
          }}
        >
          {IG_ACCOUNTS.map((a) => (
            <option key={a.alias} value={a.alias}>{a.label}</option>
          ))}
        </select>

        {/* Mode toggle — either everything ships now as one carousel, or
            each selected slide fires as its own feed post on the day it
            corresponds to. */}
        {canSchedule && (<>
        <label style={{ display: "block", fontSize: "0.65rem", letterSpacing: "1px", textTransform: "uppercase", color: "rgba(245,240,232,0.6)", marginBottom: 6 }}>
          When
        </label>
        <div style={{ display: "flex", gap: 8, marginBottom: 14 }}>
          {[
            { key: "now", label: "📱 Post now (carousel)", title: "All picked slides post together as one feed carousel, immediately." },
            { key: "schedule", label: "📅 Schedule per day", title: "Each day's slides post together as one carousel at that day's time (Fri 11AM / Sat 9AM / Sun 9AM local)." },
          ].map((opt) => (
            <button
              key={opt.key}
              type="button"
              onClick={() => setMode(opt.key)}
              disabled={busy}
              title={opt.title}
              style={{
                flex: 1, padding: "8px 10px", borderRadius: 4, fontSize: "0.72rem", fontWeight: 700,
                letterSpacing: "0.3px", cursor: busy ? "wait" : "pointer",
                background: mode === opt.key ? "rgba(236,72,153,0.18)" : "rgba(245,240,232,0.04)",
                color: mode === opt.key ? "#F472B6" : "rgba(245,240,232,0.7)",
                border: `1px solid ${mode === opt.key ? "rgba(236,72,153,0.5)" : "rgba(245,240,232,0.1)"}`,
              }}
            >
              {opt.label}
            </button>
          ))}
        </div>
        {mode === "schedule" && (<>
          {!storyOnly && (
            <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
              {[
                { key: "perDay", label: "One post per day (carousel)" },
                { key: "perSlide", label: "Every slide separately" },
              ].map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  onClick={() => setScheduleStyle(opt.key)}
                  disabled={busy}
                  style={{
                    flex: 1, padding: "6px 6px", borderRadius: 4, fontSize: "0.66rem", fontWeight: 700, cursor: busy ? "wait" : "pointer",
                    background: scheduleStyle === opt.key ? "rgba(52,211,153,0.15)" : "rgba(245,240,232,0.04)",
                    color: scheduleStyle === opt.key ? "#34D399" : "rgba(245,240,232,0.7)",
                    border: `1px solid ${scheduleStyle === opt.key ? "rgba(52,211,153,0.45)" : "rgba(245,240,232,0.1)"}`,
                  }}
                >{opt.label}</button>
              ))}
            </div>
          )}
          {scheduleDays.length > 0 && (
            <div data-testid="time-pickers" style={{ display: "grid", gridTemplateColumns: `auto ${storyOnly ? "" : "1fr"} ${alsoPostStory ? "1fr" : ""}`, gap: "6px 10px", alignItems: "center", marginBottom: 8, fontSize: "0.68rem", color: "rgba(245,240,232,0.75)" }}>
              <span />
              {!storyOnly && <span style={{ fontWeight: 700, color: "#34D399" }}>Feed post time</span>}
              {alsoPostStory && <span style={{ fontWeight: 700, color: "#F472B6" }}>Story time</span>}
              {scheduleDays.map((d) => (
                <div key={d} style={{ display: "contents" }}>
                  <span style={{ fontWeight: 700 }}>{d}</span>
                  {!storyOnly && (
                    <input type="time" aria-label={`${d} feed time`} data-testid={`feed-time-${d}`} value={feedTimes[d] || ""} disabled={busy}
                      onChange={(e) => setFeedTimes((t) => ({ ...t, [d]: e.target.value }))}
                      style={{ background: "#0e0e10", color: "#F5F0E8", border: "1px solid rgba(245,240,232,0.15)", borderRadius: 4, padding: "4px 6px", fontSize: "0.72rem" }} />
                  )}
                  {alsoPostStory && (
                    <input type="time" aria-label={`${d} story time`} data-testid={`story-time-${d}`} value={storyTimes[d] || ""} disabled={busy}
                      onChange={(e) => setStoryTimes((t) => ({ ...t, [d]: e.target.value }))}
                      style={{ background: "#0e0e10", color: "#F5F0E8", border: "1px solid rgba(245,240,232,0.15)", borderRadius: 4, padding: "4px 6px", fontSize: "0.72rem" }} />
                  )}
                </div>
              ))}
            </div>
          )}
          <div data-testid="schedule-plan" style={{ background: "#0e0e10", border: "1px solid rgba(52,211,153,0.25)", borderRadius: 4, padding: "8px 10px", marginBottom: 14, fontSize: "0.7rem", lineHeight: 1.6 }}>
            {scheduledPlan.length === 0
              ? <em style={{ color: "rgba(245,240,232,0.4)" }}>Pick at least one slide.</em>
              : scheduledPlan.map((p, i) => (
                <div key={i} style={{ color: p.immediate ? "#FBBF24" : "rgba(245,240,232,0.85)" }}>
                  <span style={{ color: p.immediate ? "#FBBF24" : "#34D399", fontWeight: 700 }}>
                    {p.immediate ? "⚡ Right away" : `📅 ${formatScheduleTime(p.scheduledAt)}`}
                  </span>
                  {" — "}{p.label}{alsoPostStory && !storyOnly && typeof p.storyOnly !== "boolean" ? " + Stories" : ""}
                </div>
              ))}
          </div>
        </>)}
        </>)}

        {/* Tag + slide-picker plan. Each slide gets a checkbox so the
            operator can exclude any from the batch. Schedule mode also
            shows the computed target time per slide. */}
        <label style={{ display: "block", fontSize: "0.65rem", letterSpacing: "1px", textTransform: "uppercase", color: "rgba(245,240,232,0.6)", marginBottom: 6 }}>
          Slides ({selectedIndices.length} / {plan.perSlide.length} picked · {plan.uniqueAcrossSlides.length} unique accounts)
        </label>
        <div style={{
          background: "#0e0e10", border: "1px solid rgba(245,240,232,0.1)", borderRadius: 4,
          padding: "8px 10px", fontSize: "0.72rem", color: "rgba(245,240,232,0.75)",
          marginBottom: 6, maxHeight: 180, overflowY: "auto", lineHeight: 1.5,
        }}>
          {plan.perSlide.length === 0 ? (
            <em style={{ color: "rgba(245,240,232,0.4)" }}>No slides.</em>
          ) : plan.perSlide.map((slideTags, i) => {
            const day = Array.isArray(slideDays) ? slideDays[i] : null;
            const sched = mode === "schedule" ? schedules[i] : null;
            const isChecked = slideChecked[i] !== false;
            const rowLabel = Array.isArray(slideLabels) && slideLabels[i]
              ? slideLabels[i]
              : `Slide ${i + 1}${day ? ` · ${day}` : ""}`;
            return (
              <div key={i} style={{ marginBottom: 4 }}>
              <label
                style={{
                  display: "flex", alignItems: "flex-start", gap: 8,
                  cursor: busy ? "not-allowed" : "pointer", opacity: isChecked ? 1 : 0.4,
                }}
              >
                <input
                  type="checkbox"
                  checked={isChecked}
                  onChange={(e) => setSlideChecked((prev) => ({ ...prev, [i]: e.target.checked }))}
                  disabled={busy}
                  style={{ accentColor: "#F472B6", marginTop: 3 }}
                />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div>
                    <span style={{ color: "#E5BC4F", fontWeight: 700 }}>{rowLabel}:</span>{" "}
                    {slideTags.length ? slideTags.map((h) => `@${h}`).join(" · ") : (
                      <em style={{ color: "rgba(245,240,232,0.35)" }}>(no tags)</em>
                    )}
                  </div>
                  {sched && (
                    <div style={{ fontSize: "0.6rem", color: sched.immediate ? "#FBBF24" : "rgba(52,211,153,0.9)", marginTop: 2 }}>
                      {sched.immediate
                        ? "⚡ Past due — will post ASAP after scheduler picks it up"
                        : `📅 ${formatScheduleTime(sched.scheduledAt)}`}
                    </div>
                  )}
                </div>
              </label>
              {editableTags && (
                <input
                  type="text"
                  value={tagInputs[i] ?? ""}
                  onChange={(e) => setTagInputs((prev) => { const next = [...prev]; next[i] = e.target.value; return next; })}
                  disabled={busy || !isChecked}
                  placeholder="@handle @handle — accounts to tag on this slide"
                  style={{
                    width: "100%", boxSizing: "border-box", marginTop: 3, padding: "5px 8px",
                    background: "#161619", color: "#F5F0E8", border: "1px solid rgba(245,240,232,0.12)",
                    borderRadius: 4, fontSize: "0.68rem", fontFamily: "inherit",
                  }}
                />
              )}
              </div>
            );
          })}
        </div>
        <div style={{ fontSize: "0.6rem", color: "rgba(245,240,232,0.45)", marginBottom: 14, lineHeight: 1.4 }}>
          {editableTags
            ? `Type the Instagram handles to tag on each slide (up to ${plan.maxPerSlide} per slide — IG's hard cap).`
            : `Tags per slide come from the handles of events on that slide (up to ${plan.maxPerSlide} per slide — IG's hard cap).`}
          {blockedCount > 0 && ` ${blockedCount} blocked (${plan.blocked.join(", ")}).`}
          {mode === "now" && !storyOnly && selectedIndices.length === 1 && " Single-image feed post (not carousel)."}
          {storyOnly && " Stories only — nothing goes to the feed, and Stories don't carry a caption."}
          {mode === "now" && !storyOnly && carouselGroups.length > 1 && ` Instagram carousels hold ${carouselMax} slides${tryOneCarousel ? " in this mode" : ""}, so ${selectedIndices.length} slides post as ${carouselGroups.length} carousels (${carouselGroups.map((g) => g.length).join(" + ")}), one after another, with the same caption.`}
          {mode === "schedule" && " Posts go out at the times shown above; change or cancel them under Scheduled posts."}
        </div>

        {mode === "now" && !storyOnly && selectedIndices.length > IG_CAROUSEL_MAX && (
          <label style={{ display: "flex", alignItems: "flex-start", gap: 8, marginBottom: 14, fontSize: "0.68rem", lineHeight: 1.4, color: "rgba(245,240,232,0.8)", cursor: busy ? "not-allowed" : "pointer" }}>
            <input
              type="checkbox"
              checked={tryOneCarousel}
              onChange={(e) => setTryOne(e.target.checked)}
              disabled={busy}
              style={{ accentColor: "#F472B6", marginTop: 2 }}
            />
            <span>
              Try as one carousel (up to {IG_CAROUSEL_TRY_MAX} slides). The Instagram app allows {IG_CAROUSEL_TRY_MAX}, but its publishing API may only take {IG_CAROUSEL_MAX} — if it's refused, this splits automatically and turns itself off.
            </span>
          </label>
        )}

        {/* Where the slides go. Stories post one at a time (not a
            container) with each slide's mentions as stickers, so the
            status counts how many went through. */}
        <label style={{ display: "block", fontSize: "0.65rem", letterSpacing: "1px", textTransform: "uppercase", color: "rgba(245,240,232,0.6)", marginBottom: 6 }}>
          Where
        </label>
        <div style={{ display: "flex", gap: 8, marginBottom: 6 }}>
          {[
            { key: "feed", label: "Feed", title: "Post to the feed only." },
            { key: "both", label: "Feed + Stories", title: "Post to the feed, and also post each slide as its own Story with the same mentions." },
            { key: "story", label: "Stories only", title: "Skip the feed — post each slide as its own Story with the same mentions." },
          ].map((opt) => (
            <button
              key={opt.key}
              type="button"
              onClick={() => setPostKind(opt.key)}
              disabled={busy}
              title={opt.title}
              style={{
                flex: 1, padding: "8px 6px", borderRadius: 4, fontSize: "0.7rem", fontWeight: 700,
                letterSpacing: "0.3px", cursor: busy ? "wait" : "pointer",
                background: postKind === opt.key ? "rgba(236,72,153,0.18)" : "rgba(245,240,232,0.04)",
                color: postKind === opt.key ? "#F472B6" : "rgba(245,240,232,0.7)",
                border: `1px solid ${postKind === opt.key ? "rgba(236,72,153,0.5)" : "rgba(245,240,232,0.1)"}`,
              }}
            >
              {opt.label}
            </button>
          ))}
        </div>
        <div style={{ fontSize: "0.6rem", color: "rgba(245,240,232,0.45)", marginBottom: 14, minHeight: "0.9rem" }}>
          {alsoPostStory && `${selectedIndices.length} Stor${selectedIndices.length === 1 ? "y" : "ies"} · each slide's tags go on its Story`}
        </div>

        {/* Caption — pre-filled from the Calendar's current caption, fully
            editable. If no caption exists yet when the modal opens we
            auto-generate a draft so the box is never blank. First
            keystroke flips captionTouchedRef so later re-renders don't
            overwrite what the operator typed. */}
        <label style={{ display: "block", fontSize: "0.65rem", letterSpacing: "1px", textTransform: "uppercase", color: "rgba(245,240,232,0.6)", marginBottom: 6 }}>
          Caption {captionBusy && <span style={{ color: "#C084FC", textTransform: "none", letterSpacing: 0, fontSize: "0.6rem" }}>· ✨ drafting…</span>}
        </label>
        <textarea
          value={captionBusy && !caption ? "✨ drafting caption, hold on…" : caption}
          onChange={(e) => { captionTouchedRef.current = true; setCaption(e.target.value); }}
          disabled={busy || captionBusy}
          rows={8}
          style={{
            width: "100%", padding: "10px", background: "#0e0e10", color: "#F5F0E8",
            border: "1px solid rgba(245,240,232,0.15)", borderRadius: 4, fontSize: "0.82rem",
            fontFamily: "inherit", resize: "vertical", marginBottom: 6, lineHeight: 1.5,
            fontStyle: captionBusy && !caption ? "italic" : "normal",
            opacity: captionBusy && !caption ? 0.6 : 1,
          }}
        />
        <div style={{ fontSize: "0.6rem", color: "rgba(245,240,232,0.45)", marginBottom: 14 }}>
          {caption.length} / 2200 characters · hashtags still count{storyOnly ? " · not used for Stories-only posts" : ""}
        </div>
        {!storyOnly && hasBlockedIgMention(caption) && (
          <div style={{ fontSize: "0.65rem", color: "#FBBF24", marginBottom: 14 }}>
            ⚠ @kinnectnj is never tagged — it will post as plain text (no @) in the caption.
          </div>
        )}

        {/* Status */}
        {msg && (
          <div style={{
            padding: "8px 10px", borderRadius: 4, fontSize: "0.72rem", marginBottom: 14,
            background: msg.ok ? "rgba(52,211,153,0.12)" : "rgba(239,68,68,0.12)",
            color: msg.ok ? "#34D399" : "#F87171",
            border: `1px solid ${msg.ok ? "rgba(52,211,153,0.3)" : "rgba(239,68,68,0.3)"}`,
          }}>
            {msg.text}
            {(msg.permalinks && msg.permalinks.length ? msg.permalinks : (msg.permalink ? [msg.permalink] : [])).map((href, i, all) => (
              <div key={href} style={{ marginTop: 4 }}>
                <a href={href} target="_blank" rel="noreferrer" style={{ color: msg.ok ? "#34D399" : "#F87171" }}>
                  {all.length > 1 ? `Open post ${i + 1} →` : "Open post →"}
                </a>
              </div>
            ))}
            {msg.openScheduled && (
              <div style={{ marginTop: 6 }}>
                <button onClick={() => setShowScheduled(true)} style={{ background: "none", border: "none", padding: 0, color: "#34D399", textDecoration: "underline", fontSize: "0.72rem", cursor: "pointer" }}>
                  View scheduled posts →
                </button>
              </div>
            )}
          </div>
        )}

        <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
          {busy && mode === "now" && (
            <button
              onClick={() => { stopRef.current = true; setStopping(true); }}
              disabled={stopping}
              title="Stops before the next post goes out. A post that is already being sent to Instagram can't be recalled."
              style={{ padding: "8px 16px", background: "rgba(248,113,113,0.12)", color: "#F87171", border: "1px solid rgba(248,113,113,0.5)", borderRadius: 4, fontSize: "0.78rem", fontWeight: 700, cursor: stopping ? "wait" : "pointer" }}
            >
              {stopping ? "Stopping…" : "⏹ Stop"}
            </button>
          )}
          <button
            onClick={onClose}
            disabled={busy}
            style={{
              padding: "8px 16px", background: "transparent", color: "rgba(245,240,232,0.7)",
              border: "1px solid rgba(245,240,232,0.2)", borderRadius: 4, fontSize: "0.78rem",
              cursor: busy ? "wait" : "pointer", letterSpacing: "0.3px",
            }}
          >
            Cancel
          </button>
          <button
            onClick={publish}
            disabled={busy || captionBlocked || selectedIndices.length === 0}
            style={{
              padding: "8px 16px",
              background: busy ? "rgba(99,179,237,0.3)" : "#63B3ED",
              color: busy ? "rgba(14,14,16,0.6)" : "#0e0e10",
              border: "none", borderRadius: 4, fontSize: "0.78rem", fontWeight: 700,
              cursor: busy ? "wait" : (captionBlocked || selectedIndices.length === 0 ? "not-allowed" : "pointer"),
              letterSpacing: "0.3px",
            }}
          >
            {busy
              ? (mode === "schedule" ? "Scheduling…" : "Publishing…")
              : mode === "schedule"
                ? (storyOnly
                    ? `📅 Schedule ${selectedIndices.length} Stor${selectedIndices.length === 1 ? "y" : "ies"}`
                    : `📅 Schedule ${scheduledPlan.length} post${scheduledPlan.length === 1 ? "" : "s"}`)
                : storyOnly
                  ? `📱 Post ${selectedIndices.length} Stor${selectedIndices.length === 1 ? "y" : "ies"} now`
                : selectedIndices.length === 1
                  ? "📱 Post 1 slide now"
                  : carouselGroups.length > 1
                    ? `📱 Post ${carouselGroups.length} carousels now`
                    : `📱 Post carousel now`}
          </button>
        </div>
      </div>
    </div>
    <ScheduledPostsModal
      open={showScheduled}
      onClose={() => { setShowScheduled(false); countWaitingPosts().then(setWaitingCount); }}
    />
    </>
  );
}

// Convert a Blob to a base64 string (no data: prefix). We strip the
// prefix because server treats the field as raw payload. Server adds
// the mime type back from `image/jpeg` when it POSTs to Composio.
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
