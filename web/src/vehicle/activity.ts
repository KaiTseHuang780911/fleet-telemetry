/**
 * Day-activity bars for the vehicle screen. Pure, so the calendar arithmetic is
 * tested without rendering — CLAUDE.md rule 4.
 *
 * ## Why this chart, and why it is a lead-in to phase 6
 *
 * `GET /v1/vehicles/{id}/days` returns only days that **have** fixes. A day the
 * phone spent silent is an *absent row*, not a row with `fixes: 0`. Plotted
 * straight, silence therefore renders as nothing at all — indistinguishable
 * from the end of the data — which is precisely the failure this chart is
 * supposed to make visible. Phase 6's whole premise is that a long stop is not
 * a defect and a *silent* one is; a coverage gap has to look like a gap.
 *
 * So the gaps are filled here, explicitly and visibly.
 */

import type { ActiveDay } from '../api/types';
import { dayKeyOf, type DayKey } from './route';

/** One bar. */
export interface DayBar {
  /** The local calendar day, "2026-10-20". */
  key: DayKey;
  fixes: number;
  /**
   * True when this day was **not** in the API's response and has been inserted
   * at zero. Carried so the chart can colour silence differently from a day
   * that genuinely reported once — the two mean opposite things.
   */
  filled: boolean;
}

/**
 * One bar per calendar day from the earliest day returned to the latest,
 * oldest first, with absent days inserted at `fixes: 0, filled: true`.
 *
 * Two constraints that are easy to get wrong and are both already documented
 * traps in this repo:
 *
 * 1. **Never `new Date(day)`.** `ActiveDay.day` is a naive local date wearing a
 *    `Z` it has not earned, so parsing it as an instant renders the previous day
 *    anywhere west of UTC. Take the text via `dayKeyOf` — see the comment on it
 *    in `route.ts`.
 * 2. **Step with `new Date(y, m - 1, d + 1)`**, not by adding 86 400 000 ms.
 *    A day that gains or loses an hour to daylight saving is 23 or 25 hours
 *    long, and millisecond arithmetic across one of those either repeats or
 *    skips a day. The parts constructor normalises month and year rollover too.
 *
 * The server orders days newest first; this returns them oldest first, because
 * that is left-to-right on a time axis.
 */
export function dayBars(days: readonly ActiveDay[]): DayBar[] {
  // Copied before sorting: Array.prototype.sort mutates in place, and this is
  // TanStack Query's cached array — the day picker reads the same entry.
  // Sorted on the key as text, which is safe because an ISO date sorts
  // lexicographically in calendar order, and reading it as text is the whole
  // point (trap 1 above).
  const sorted = [...days].sort((a, b) => dayKeyOf(a.day).localeCompare(dayKeyOf(b.day)));

  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  if (first === undefined || last === undefined) {
    return [];
  }

  // Fixes per day, so a filled gap is "no row for this key" rather than a
  // second pass over the array per calendar day.
  const fixesByKey = new Map<DayKey, number>();
  for (const day of sorted) {
    fixesByKey.set(dayKeyOf(day.day), day.fixes);
  }

  const bars: DayBar[] = [];
  const end = partsOf(dayKeyOf(last.day)).getTime();

  // The bound is on the instant, not on "the key matches the last one". Local
  // midnight always moves forward, so this terminates even if a day string
  // arrived malformed; a key comparison would spin forever on one that never
  // comes round, and an infinite loop in render hangs the tab.
  for (
    let cursor = partsOf(dayKeyOf(first.day));
    cursor.getTime() <= end;
    // Stepped through the parts constructor, not by adding 86 400 000 ms
    // (trap 2 above): a day that gains or loses an hour to daylight saving is
    // 23 or 25 hours long, and the parts constructor normalises month, year
    // and leap-day rollover for free.
    cursor = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate() + 1)
  ) {
    const key = keyOf(cursor);
    const fixes = fixesByKey.get(key);
    bars.push({ key, fixes: fixes ?? 0, filled: fixes === undefined });
  }

  return bars;
}

/** Local midnight of a day key, as a Date whose parts can be stepped. */
function partsOf(key: DayKey): Date {
  const [year = 0, month = 0, day = 0] = key.split('-').map(Number);
  return new Date(year, month - 1, day);
}

/** The inverse: a Date's *local* parts back to "2026-10-20". */
function keyOf(date: Date): DayKey {
  const year = String(date.getFullYear()).padStart(4, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}
