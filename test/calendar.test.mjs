import { test } from "node:test";
import assert from "node:assert/strict";
import {
  monthGrid, monthOf, sugarCount, isLocked, chancesLeft, canMark, toISO, currentStreak,
} from "../public/calendar.js";

test("currentStreak: counts back from today, or from yesterday if today is unmarked", () => {
  const today = "2026-11-05";
  assert.equal(currentStreak({}, today), 0);
  assert.equal(currentStreak({ "2026-11-05": false, "2026-11-04": false, "2026-11-03": true }, today), 2);
  assert.equal(currentStreak({ "2026-11-04": false, "2026-11-03": false }, today), 2);   // today not marked yet
  assert.equal(currentStreak({ "2026-11-05": true, "2026-11-04": false }, today), 0);    // sugar today
  assert.equal(currentStreak({ "2026-11-04": false, "2026-11-02": false }, today), 1);   // gap breaks it
  assert.equal(currentStreak({ "2026-11-01": false, "2026-10-31": false, "2026-10-30": false, "2026-11-02": false,
    "2026-11-03": false, "2026-11-04": false }, today), 6);                               // crosses month
});

test("monthGrid: Nov 2026 starts on Sunday, has 30 days, Monday-first", () => {
  const weeks = monthGrid(2026, 10);
  assert.equal(weeks[0].slice(0, 6).every((c) => c === null), true);
  assert.equal(weeks[0][6], "2026-11-01");
  const days = weeks.flat().filter(Boolean);
  assert.equal(days.length, 30);
  assert.equal(days.at(-1), "2026-11-30");
  assert.ok(weeks.every((w) => w.length === 7));
});

test("monthGrid: Feb in leap year", () => {
  assert.equal(monthGrid(2028, 1).flat().filter(Boolean).length, 29);
});

test("toISO pads", () => {
  assert.equal(toISO(new Date(2026, 0, 5)), "2026-01-05");
});

test("counts and lock: 3 sugar days ok, 4th locks (within a month)", () => {
  const m = { "2026-11-01": true, "2026-11-02": false, "2026-11-03": true, "2026-11-04": true };
  assert.equal(sugarCount(m, "2026-11"), 3);
  assert.equal(chancesLeft(m, "2026-11"), 0);
  assert.equal(isLocked(m, "2026-11"), false);
  m["2026-11-05"] = true;
  assert.equal(isLocked(m, "2026-11"), true);
  assert.equal(chancesLeft(m, "2026-11"), 0);
});

test("lives are per calendar month: a new month starts with 3 fresh hearts", () => {
  const m = { "2026-11-01": true, "2026-11-02": true, "2026-11-03": true, "2026-11-04": true, "2026-12-02": true };
  assert.equal(monthOf("2026-12-10"), "2026-12");
  assert.equal(isLocked(m, "2026-11"), true);       // November is out of hearts...
  assert.equal(isLocked(m, "2026-12"), false);      // ...December is not
  assert.equal(sugarCount(m, "2026-12"), 1);
  assert.equal(chancesLeft(m, "2026-12"), 2);
  assert.equal(chancesLeft({}, "2027-01"), 3);
});

test("canMark: past days only (not today, not future), no re-mark, not in a locked month", () => {
  const today = "2026-11-05";
  const m = { "2026-11-01": false };
  assert.equal(canMark("2026-11-04", m, today), true);
  assert.equal(canMark("2026-11-05", m, today), false);   // today isn't over yet
  assert.equal(canMark("2026-11-06", m, today), false);
  assert.equal(canMark("2026-11-01", m, today), false);
  const locked = { "2026-11-01": true, "2026-11-02": true, "2026-11-03": true, "2026-10-30": true, "2026-11-04": true };
  assert.equal(canMark("2026-10-31", locked, today), true);   // October has 1 sugar day: still open
  const nov = { "2026-11-01": true, "2026-11-02": true, "2026-11-03": true, "2026-11-04": true };
  assert.equal(canMark("2026-10-31", nov, today), true);      // November locked, October open
  assert.equal(canMark("2026-12-01", nov, "2026-12-03"), true); // and December is a fresh start
  const novFull = { ...nov, "2026-11-10": false };
  assert.equal(canMark("2026-11-20", novFull, "2026-11-25"), false); // November days stay locked
});

test("forgiven (gift) sugar days don't cost a heart", () => {
  const m = { "2026-11-01": true, "2026-11-02": "gift", "2026-11-03": "gift", "2026-11-04": false };
  assert.equal(sugarCount(m, "2026-11"), 1);
  assert.equal(chancesLeft(m, "2026-11"), 2);
  assert.equal(isLocked({ "2026-11-01": "gift", "2026-11-02": "gift", "2026-11-03": "gift", "2026-11-04": "gift" }, "2026-11"), false);
  assert.equal(currentStreak({ "2026-11-04": false, "2026-11-03": "gift" }, "2026-11-05"), 1); // still breaks a streak
});
