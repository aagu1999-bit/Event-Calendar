import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { regionFor, parseScoutDate, weekendRange, prepareWebEvents, rowToWebEvent } from "./webEvents.js";

const row = (o) => ({ source: "Posh", name: "Brunch Party", venue: "Venue", city: "Newark", region: "North NJ",
  date: "Saturday, Mar 21, 2026", time: "7:00 PM", event_type: "Brunch", link: "https://posh.vip/e/1", newsletter_line: "", ...o });
const wk = { start: new Date(2026, 2, 20), end: new Date(2026, 2, 22) };

describe("webEvents", () => {
  it("Union County is North even if the scout says Central", () => {
    assert.equal(regionFor("Elizabeth", "Central NJ"), "North");
    assert.equal(regionFor("Plainfield", "Central NJ"), "North");
    assert.equal(regionFor("Trenton", "Central NJ"), "Central");
    assert.equal(regionFor("X", "Unknown"), "");
  });
  it("parses scout date formats", () => {
    for (const s of ["Saturday, Mar 21, 2026", "Mar 21, 2026", "3/21/2026", "2026-03-21"])
      assert.equal(parseScoutDate(s)?.getDate(), 21, s);
    assert.equal(parseScoutDate("TBD"), null);
  });
  it("weekend range runs Fri–Sun", () => {
    const r = weekendRange(new Date(2026, 2, 18)); // Wed
    assert.deepEqual([r.start.getDate(), r.end.getDate()], [20, 22]);
    const s = weekendRange(new Date(2026, 2, 21)); // Sat → this weekend
    assert.equal(s.start.getDate(), 20);
    assert.equal(weekendRange(new Date(2026, 2, 18), 1).start.getDate(), 27);
  });
  it("maps a row to a review event", () => {
    const e = rowToWebEvent(row({}));
    assert.equal(e.day, "Sat"); assert.equal(e.date, "3/21"); assert.equal(e.region, "North");
    assert.equal(e._source, "event-scout"); assert.ok(e.id.startsWith("scout_"));
  });
  it("filters range, no date, blocked, duplicates, already imported", () => {
    const rows = [row({}), row({ link: "https://posh.vip/e/2", name: "Out", date: "Mar 28, 2026" }),
      row({ link: "https://x/3", name: "Nodate", date: "TBD" }),
      row({ link: "https://x/4", name: "Kinnect Night" }),
      row({ link: "https://eventbrite.com/9", source: "Eventbrite" }), // same name+date, other source
      row({ link: "https://posh.vip/e/5", name: "Seen" })];
    const seen = new Set([rowToWebEvent(rows[5]).id]);
    const { events, skipped } = prepareWebEvents(rows, { ...wk, alreadyImported: seen });
    assert.deepEqual(events.map((e) => e.name), ["Brunch Party"]);
    assert.deepEqual(skipped, { outOfRange: 1, noDate: 1, blocked: 1, duplicate: 1, seen: 1 });
  });
});
