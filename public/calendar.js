// Pure date helpers. All dates are local "YYYY-MM-DD" strings.

export const MAX_SUGAR = 3;

const pad = (n) => String(n).padStart(2, "0");

export function toISO(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function todayISO(now = new Date()) {
  return toISO(now);
}

/** Weeks (arrays of 7) for a month grid, Monday first. Empty cells are null. */
export function monthGrid(year, month) {
  const first = new Date(year, month, 1);
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const lead = (first.getDay() + 6) % 7; // Mon=0 … Sun=6
  const cells = Array(lead).fill(null);
  for (let d = 1; d <= daysInMonth; d++) cells.push(toISO(new Date(year, month, d)));
  while (cells.length % 7) cells.push(null);
  const weeks = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
  return weeks;
}

/** Mark values: true = sugar, false = no sugar, "gift" = sugar day that was forgiven (costs no heart). */
export const GIFT = "gift";

// Lives are per calendar month: 3 hearts each month, fresh on the 1st. A 4th sugar day in a month
// locks the tracker for the rest of that month. `month` is "YYYY-MM" (see monthOf).

/** "2026-12-10" -> "2026-12" */
export const monthOf = (iso) => iso.slice(0, 7);

/** Sugar days (not forgiven) in the given month. */
export function sugarCount(marks, month) {
  return Object.entries(marks).filter(([iso, v]) => v === true && monthOf(iso) === month).length;
}

/** Is that month locked (more than MAX_SUGAR sugar days in it)? */
export function isLocked(marks, month) {
  return sugarCount(marks, month) > MAX_SUGAR;
}

export function chancesLeft(marks, month) {
  return Math.max(0, MAX_SUGAR - sugarCount(marks, month));
}

/** Can this day be marked? Only past days (today isn't over yet), not already marked, its month not locked. */
export function canMark(iso, marks, today) {
  return iso < today && !(iso in marks) && !isLocked(marks, monthOf(iso));
}

/**
 * Consecutive no-sugar days ending today — or ending yesterday if today isn't marked yet.
 * A sugar day or an unmarked day breaks the streak.
 */
export function currentStreak(marks, today) {
  const [y, m, d] = today.split("-").map(Number);
  const cursor = new Date(y, m - 1, d);
  if (!(today in marks)) cursor.setDate(cursor.getDate() - 1);
  let n = 0;
  for (;;) {
    const iso = toISO(cursor);
    if (marks[iso] !== false) return n;
    n++;
    cursor.setDate(cursor.getDate() - 1);
  }
}

export function formatDay(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, {
    weekday: "long", day: "numeric", month: "long", year: "numeric",
  });
}
