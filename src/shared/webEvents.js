// Event-Scout (Posh / Eventbrite / etc.) → Review queue.
// Event-Scout appends rows to the `Web_Events` tab of the same Google Sheet
// the Insta-Scraper uses. This module turns those rows into Review events:
// weekend filter, within-batch dedupe, CGE region rule, stable ids.
import { getEmoji, formatTime } from "./parseEvents.js";

// Union County is locally NORTH in CGE's convention (not Central).
const UNION_COUNTY = new Set([
  "elizabeth", "union", "hillside", "clark", "linden", "rahway", "kenilworth",
  "roselle", "roselle park", "cranford", "summit", "berkeley heights", "garwood",
  "mountainside", "new providence", "plainfield", "scotch plains", "springfield",
  "westfield", "fanwood", "winfield", "union township",
]);

const clean = (s) => String(s ?? "").trim();
const norm = (s) => clean(s).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

export function regionFor(city, scoutRegion) {
  if (UNION_COUNTY.has(norm(city))) return "North";
  const r = norm(scoutRegion).replace(/\s*nj$/, "");
  if (r === "north") return "North";
  if (r === "central") return "Central";
  if (r === "south") return "South";
  return ""; // unknown — Review flags it, we don't guess
}

// "Thursday, Mar 19, 2026" | "Mar 19, 2026" | "3/19/2026" | "2026-03-19" → local Date
export function parseScoutDate(s) {
  const str = clean(s).replace(/^(mon|tues?|wed(nes)?|thur?s?|fri|sat(ur)?|sun)[a-z]*,?\s*/i, "");
  if (!str || /^tbd$/i.test(str)) return null;
  let m = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return new Date(+m[1], +m[2] - 1, +m[3]);
  m = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (m) return new Date(m[3].length === 2 ? 2000 + +m[3] : +m[3], +m[1] - 1, +m[2]);
  const d = new Date(str);
  return isNaN(d) ? null : new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

const DAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

// Friday–Sunday of the weekend `offset` weekends ahead (0 = this/coming one;
// if today is Sat/Sun, 0 means the weekend already under way).
export function weekendRange(now = new Date(), offset = 0) {
  const t = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const wd = t.getDay();
  const toFri = wd === 0 ? -2 : wd === 6 ? -1 : 5 - wd;
  const fri = new Date(t.getFullYear(), t.getMonth(), t.getDate() + toFri + offset * 7);
  const sun = new Date(fri.getFullYear(), fri.getMonth(), fri.getDate() + 2);
  return { start: fri, end: sun };
}

function hash(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

export function stableId(row) {
  return "scout_" + hash(clean(row.link) || `${norm(row.name)}|${clean(row.date)}|${norm(row.venue)}`);
}

// Never send kinnect to anything downstream.
const BLOCKED = /kinnect/i;

export function rowToWebEvent(row) {
  const date = parseScoutDate(row.date);
  const type = clean(row.event_type);
  const time = clean(row.time).replace(/\s*(EST|EDT|ET)$/i, "");
  return {
    id: stableId(row),
    name: clean(row.name),
    day: date ? (["Fri", "Sat", "Sun"].includes(DAY[date.getDay()]) ? DAY[date.getDay()] : "") : "",
    date: date ? `${date.getMonth() + 1}/${date.getDate()}` : "",
    time: /^tbd$/i.test(time) ? "" : formatTime(time),
    venue: clean(row.venue),
    area: clean(row.city),
    region: regionFor(row.city, row.region),
    type,
    emoji: getEmoji(type),
    link: clean(row.link),
    igHandle: "",
    description: clean(row.newsletter_line),
    flyerUrl: "",
    _source: "event-scout",
    _sourceLabel: clean(row.source) || "Web",
    _scoutLink: clean(row.link),
    _when: date ? date.getTime() : null,
  };
}

// rows → { events, skipped:{outOfRange,noDate,blocked,duplicate,seen} }
export function prepareWebEvents(rows, { start, end, alreadyImported = new Set() }) {
  const skipped = { outOfRange: 0, noDate: 0, blocked: 0, duplicate: 0, seen: 0 };
  const out = [];
  const keys = new Set();
  for (const row of rows) {
    if (!clean(row.name)) continue;
    if (BLOCKED.test(`${row.name} ${row.venue} ${row.link}`)) { skipped.blocked++; continue; }
    const ev = rowToWebEvent(row);
    if (ev._when == null) { skipped.noDate++; continue; }
    if (ev._when < start.getTime() || ev._when > end.getTime()) { skipped.outOfRange++; continue; }
    if (alreadyImported.has(ev.id)) { skipped.seen++; continue; }
    const key = `${norm(ev.name)}|${ev.date}`; // same event listed by two sources
    if (keys.has(key) || keys.has(`${ev.id}`)) { skipped.duplicate++; continue; }
    keys.add(key); keys.add(ev.id);
    out.push(ev);
  }
  out.sort((a, b) => a._when - b._when || a.name.localeCompare(b.name));
  return { events: out, skipped };
}
