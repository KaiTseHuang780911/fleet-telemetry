import { describe, expect, it } from 'vitest';

import type { ActiveDay } from '../api/types';
import { dayBars } from './activity';

/**
 * An ActiveDay as the server really sends one.
 *
 * `day` is a naive local date wearing a `Z` it has not earned — the server
 * builds it with date_trunc('day', recorded_at AT TIME ZONE $tz), which has no
 * zone, and serialises it as though it were UTC. The fixtures reproduce that
 * exactly, because a fixture that said `-07:00` would hide the trap.
 */
function activeDay(key: string, fixes: number): ActiveDay {
  return {
    day: `${key}T00:00:00Z`,
    fixes,
    first: `${key}T08:00:00Z`,
    last: `${key}T17:00:00Z`,
  };
}

/** Just the keys, which is what most of the calendar arithmetic is about. */
function keysOf(days: readonly ActiveDay[]): string[] {
  return dayBars(days).map((b) => b.key);
}

describe('dayBars', () => {
  it('returns nothing for a vehicle with no active days', () => {
    expect(dayBars([])).toEqual([]);
  });

  it('returns a single bar for a single day', () => {
    expect(dayBars([activeDay('2026-10-20', 983)])).toEqual([
      { key: '2026-10-20', fixes: 983, filled: false },
    ]);
  });

  it('returns the days oldest first, though the server sends them newest first', () => {
    // Left to right on a time axis. The server's own order is newest first and
    // is not part of the contract either way — see the 2026-11-26 amendment to
    // ADR-009 — so the order is produced here and pinned here.
    const bars = dayBars([
      activeDay('2026-11-03', 3),
      activeDay('2026-11-02', 2),
      activeDay('2026-11-01', 1),
    ]);

    expect(bars.map((b) => b.key)).toEqual(['2026-11-01', '2026-11-02', '2026-11-03']);
    expect(bars.map((b) => b.fixes)).toEqual([1, 2, 3]);
  });

  it('sorts whatever order the API sent, not just a reversed one', () => {
    expect(
      keysOf([activeDay('2026-11-02', 2), activeDay('2026-11-04', 4), activeDay('2026-11-03', 3)]),
    ).toEqual(['2026-11-02', '2026-11-03', '2026-11-04']);
  });

  it('inserts nothing between consecutive days', () => {
    const bars = dayBars([activeDay('2026-10-21', 7), activeDay('2026-10-20', 983)]);
    expect(bars).toHaveLength(2);
    expect(bars.every((b) => !b.filled)).toBe(true);
  });

  it('fills a three-day silence with three zero bars', () => {
    // The failure this chart exists to make visible: the days endpoint returns
    // only days that *have* fixes, so silence is an absent row and plots as
    // nothing at all — indistinguishable from the end of the data.
    const bars = dayBars([activeDay('2026-10-25', 412), activeDay('2026-10-21', 983)]);

    expect(bars).toEqual([
      { key: '2026-10-21', fixes: 983, filled: false },
      { key: '2026-10-22', fixes: 0, filled: true },
      { key: '2026-10-23', fixes: 0, filled: true },
      { key: '2026-10-24', fixes: 0, filled: true },
      { key: '2026-10-25', fixes: 412, filled: false },
    ]);
  });

  it('inserts exactly one bar for a one-day gap', () => {
    expect(keysOf([activeDay('2026-10-22', 5), activeDay('2026-10-20', 5)])).toEqual([
      '2026-10-20',
      '2026-10-21',
      '2026-10-22',
    ]);
  });

  it('distinguishes a day that reported once from a day that was silent', () => {
    // The two mean opposite things — one fix is a phone that was on and barely
    // moved, zero fixes is a phone that was not reporting — and at this scale
    // both are a bar of near-nothing. `filled` is the only thing that tells
    // them apart, so it is colour, not decoration.
    const bars = dayBars([activeDay('2026-10-22', 1), activeDay('2026-10-20', 1)]);

    expect(bars.map((b) => ({ fixes: b.fixes, filled: b.filled }))).toEqual([
      { fixes: 1, filled: false },
      { fixes: 0, filled: true },
      { fixes: 1, filled: false },
    ]);
  });

  it('steps across a month and a year boundary', () => {
    // What catches a `+ 86400000` implementation's cousin: month arithmetic
    // done by hand. new Date(y, m - 1, d + 1) normalises both rollovers.
    expect(keysOf([activeDay('2027-01-02', 9), activeDay('2026-12-30', 9)])).toEqual([
      '2026-12-30',
      '2026-12-31',
      '2027-01-01',
      '2027-01-02',
    ]);

    expect(keysOf([activeDay('2026-11-02', 9), activeDay('2026-10-31', 9)])).toEqual([
      '2026-10-31',
      '2026-11-01',
      '2026-11-02',
    ]);
  });

  it('inserts the leap day', () => {
    // 2028 is a leap year; 2026 is not. Hand-rolled month lengths get this
    // wrong, and the parts constructor cannot.
    expect(keysOf([activeDay('2028-03-01', 9), activeDay('2028-02-27', 9)])).toEqual([
      '2028-02-27',
      '2028-02-28',
      '2028-02-29',
      '2028-03-01',
    ]);
  });

  it('reads the day as text, so no zone can shift it back a day', () => {
    // The naive-Z trap, and this test is the only thing that catches it.
    // `new Date('2026-11-01T00:00:00Z')` is 2026-10-31 17:00 local in
    // America/Vancouver, so an implementation that parses the field and then
    // reads its local date parts emits 2026-10-31 and the whole chart slides
    // one day left. Taking the characters is correct because the characters
    // already say the local date — see dayKeyOf in route.ts.
    expect(keysOf([activeDay('2026-11-01', 138)])).toEqual(['2026-11-01']);

    const naive = new Date('2026-11-01T00:00:00Z');
    if (naive.getTimezoneOffset() > 0) {
      // Only west of UTC does the wrong reading actually differ; east of it
      // the assertion would be vacuous.
      expect(naive.getDate()).not.toBe(1);
    }
  });

  it('neither skips nor repeats a day across a daylight-saving transition', () => {
    // Stepping by 86 400 000 ms either repeats or skips a day here, because
    // the day that gains or loses an hour is 23 or 25 hours long.
    //
    // This test only has teeth where the machine's zone observes DST — the dev
    // machine and CI differ, and CI runs UTC — so treat it as a guard against
    // a millisecond-stepping implementation on a developer's machine rather
    // than as a proof. 2026-03-08 is spring forward and 2026-11-01 is fall
    // back in America/Vancouver.
    expect(keysOf([activeDay('2026-03-10', 9), activeDay('2026-03-06', 9)])).toEqual([
      '2026-03-06',
      '2026-03-07',
      '2026-03-08',
      '2026-03-09',
      '2026-03-10',
    ]);

    expect(keysOf([activeDay('2026-11-03', 9), activeDay('2026-10-30', 9)])).toEqual([
      '2026-10-30',
      '2026-10-31',
      '2026-11-01',
      '2026-11-02',
      '2026-11-03',
    ]);
  });

  it('spans a long silence without losing or duplicating a day', () => {
    // 2026-09-20 to 2026-11-12 is the open-stop window CLAUDE.md records: 53
    // days, most of them silent. 54 bars inclusive of both ends, all distinct.
    const bars = dayBars([activeDay('2026-11-12', 42), activeDay('2026-09-20', 17)]);

    expect(bars).toHaveLength(54);
    expect(new Set(bars.map((b) => b.key)).size).toBe(54);
    expect(bars[0]?.key).toBe('2026-09-20');
    expect(bars[bars.length - 1]?.key).toBe('2026-11-12');
    expect(bars.filter((b) => b.filled)).toHaveLength(52);
  });

  it('does not reorder the array it was handed', () => {
    // The caller passes TanStack Query's cached array straight in, and
    // Array.prototype.sort mutates in place. Sorting it would reorder the day
    // picker, which reads the same cache entry.
    const days = [activeDay('2026-11-03', 3), activeDay('2026-11-01', 1)];
    dayBars(days);
    expect(days.map((d) => d.day)).toEqual(['2026-11-03T00:00:00Z', '2026-11-01T00:00:00Z']);
  });
});
