import { describe, expect, it } from 'vitest';

import {
  formatAccuracy,
  formatAge,
  formatBattery,
  formatCoords,
  formatSpeed,
  formatTimestamp,
  freshnessOf,
} from './format';

const NOW = new Date('2026-11-05T12:00:00.000Z');

function ago(ms: number): string {
  return new Date(NOW.getTime() - ms).toISOString();
}

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe('freshnessOf', () => {
  it('reports a vehicle that has never sent a fix as silent, not stale', () => {
    // These are different states a dispatcher acts on differently: silent means
    // "newly registered, nothing yet", stale means "it was reporting and
    // stopped".
    expect(freshnessOf(null, NOW)).toBe('silent');
  });

  it.each([
    { label: 'seconds old', age: 30 * SECOND, want: 'live' },
    { label: 'just inside the live band', age: 2 * MINUTE - SECOND, want: 'live' },
    // 52 s between stationary fixes (ADR-008) plus a 30 s drain means a gap of
    // a couple of minutes is normal and must not look like a fault.
    { label: 'on the live boundary', age: 2 * MINUTE, want: 'recent' },
    { label: 'a sparse stationary cadence', age: 4 * MINUTE, want: 'recent' },
    { label: 'on the recent boundary', age: 5 * MINUTE, want: 'stale' },
    { label: 'genuinely gone quiet', age: 2 * HOUR, want: 'stale' },
  ])('treats a fix $label as $want', ({ age, want }) => {
    expect(freshnessOf(ago(age), NOW)).toBe(want);
  });
});

describe('formatAge', () => {
  it.each([
    { age: 0, want: 'just now' },
    { age: 59 * SECOND, want: 'just now' },
    { age: MINUTE, want: '1m ago' },
    { age: 59 * MINUTE, want: '59m ago' },
    { age: HOUR, want: '1h ago' },
    { age: 23 * HOUR, want: '23h ago' },
    { age: DAY, want: '1d ago' },
    { age: 10 * DAY, want: '10d ago' },
  ])('formats $age ms as $want', ({ age, want }) => {
    expect(formatAge(ago(age), NOW)).toBe(want);
  });

  it('says never for a vehicle with no reports', () => {
    expect(formatAge(null, NOW)).toBe('never');
  });

  it('does not render a negative age when a device clock runs ahead', () => {
    // Real: the ingest path logs the device/server clock offset precisely
    // because device clocks are not trusted. "-4m ago" would be nonsense on
    // screen.
    const future = new Date(NOW.getTime() + 4 * MINUTE).toISOString();
    expect(formatAge(future, NOW)).toBe('just now');
  });

  it('says unknown rather than NaN for an unparseable timestamp', () => {
    expect(formatAge('not a date', NOW)).toBe('unknown');
  });
});

describe('formatSpeed', () => {
  it('converts m/s to km/h', () => {
    // 19.6 m/s is the fastest fix the real device test produced.
    expect(formatSpeed(19.6)).toBe('71 km/h');
    expect(formatSpeed(0)).toBe('0 km/h');
  });

  it('distinguishes "not measured" from "stationary"', () => {
    // Android omits speed on some fixes. Rendering that as 0 km/h would assert
    // the vehicle is still when nothing was actually measured.
    expect(formatSpeed(undefined)).toBe('—');
    expect(formatSpeed(0)).not.toBe('—');
  });
});

describe('the remaining optional sensor fields', () => {
  it('formats accuracy, falling back for an absent reading', () => {
    expect(formatAccuracy(13.809)).toBe('±14 m');
    // Every row the debug Record buttons minted has no accuracy — CLAUDE.md.
    expect(formatAccuracy(undefined)).toBe('—');
  });

  it('formats battery, falling back for an absent reading', () => {
    expect(formatBattery(41)).toBe('41%');
    expect(formatBattery(undefined)).toBe('—');
  });
});

describe('formatCoords', () => {
  it('rounds to about a metre, which is already finer than GPS', () => {
    expect(formatCoords(49.0591496, -122.7808977)).toBe('49.05915, -122.78090');
  });
});

describe('formatTimestamp', () => {
  it('renders a fixed-width local timestamp', () => {
    // Built from local components so the assertion holds in any timezone —
    // the function renders local time, so a UTC literal would not.
    const local = new Date(2026, 9, 20, 15, 44, 44);
    expect(formatTimestamp(local.toISOString())).toBe('2026-10-20 15:44:44');
  });

  it('zero-pads every field so columns line up', () => {
    const local = new Date(2026, 0, 2, 3, 4, 5);
    expect(formatTimestamp(local.toISOString())).toBe('2026-01-02 03:04:05');
  });

  it('says so rather than rendering NaN for an unparseable timestamp', () => {
    expect(formatTimestamp('not a date')).toBe('unknown');
  });
});
