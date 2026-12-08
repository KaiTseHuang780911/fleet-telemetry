import { describe, expect, it } from 'vitest';

import type { StopEvent, Trip } from './api/types';
import {
  formatAccuracy,
  formatAge,
  formatBattery,
  formatCoords,
  formatDuration,
  formatSpeed,
  formatTimestamp,
  freshnessOf,
  stopDuration,
  tripDuration,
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

// Its own `now`, not the one the freshness tests use: these assertions are
// against real timestamps from live data, and the expected values are
// distances from this instant.
const DURATION_NOW = new Date('2026-11-10T12:00:00.000Z');

function stop(
  arrivedAt: string,
  departedAt: string | null,
): Pick<StopEvent, 'arrived_at' | 'departed_at'> {
  return { arrived_at: arrivedAt, departed_at: departedAt };
}

function trip(
  startedAt: string,
  endedAt: string | null,
): Pick<Trip, 'started_at' | 'ended_at'> {
  return { started_at: startedAt, ended_at: endedAt };
}

describe('stopDuration', () => {
  it('measures a closed stop between its own timestamps', () => {
    const d = stopDuration(stop('2026-11-10T09:00:00Z', '2026-11-10T09:06:18Z'), DURATION_NOW);
    expect(d.open).toBe(false);
    expect(d.ms).toBe(((6 * 60) + 18) * 1000);
  });

  it('measures an open stop up to now, and says it is open', () => {
    const d = stopDuration(stop('2026-11-10T09:00:00Z', null), DURATION_NOW);
    expect(d.open).toBe(true);
    expect(d.ms).toBe(3 * 60 * 60 * 1000);
  });

  it('reports the real length of a stop that has never closed', () => {
    // Not hypothetical. Verified against live data on 2026-11-10: this client
    // stop arrived 2026-09-20 20:27:06 -07:00 and has no departure, so it
    // comes back from every query — an open stop overlaps every later window.
    const d = stopDuration(stop('2026-09-20T20:27:06.045-07:00', null), DURATION_NOW);
    expect(d.open).toBe(true);
    expect(formatDuration(d.ms)).toBe('50d 8h');
  });
});

describe('tripDuration', () => {
  it('measures a closed trip between its own timestamps', () => {
    // A real derived trip: 2026-10-31, 34.5 km in 27m 39s.
    const d = tripDuration(
      trip('2026-10-31T20:46:22.865-07:00', '2026-10-31T21:14:01.728-07:00'),
      DURATION_NOW,
    );
    expect(d.open).toBe(false);
    expect(formatDuration(d.ms)).toBe('27m 39s');
  });

  it('measures an open trip up to now, and says it is open', () => {
    // Derivation leaves ended_at null for a trip running at the window's edge.
    // Rendering that as a zero-length trip would hide it.
    const d = tripDuration(trip('2026-11-10T09:00:00Z', null), DURATION_NOW);
    expect(d.open).toBe(true);
    expect(d.ms).toBe(3 * 60 * 60 * 1000);
  });
});

describe('formatDuration', () => {
  it('keeps two significant units at every scale', () => {
    expect(formatDuration(45_000)).toBe('45s');
    expect(formatDuration(((6 * 60) + 18) * 1000)).toBe('6m 18s');
    expect(formatDuration(((2 * 60) + 14) * 60 * 1000)).toBe('2h 14m');
    expect(formatDuration(((9 * 24) + 16) * 60 * 60 * 1000)).toBe('9d 16h');
  });

  it('does not round a pathological duration into something reassuring', () => {
    // The 232h 38m client stop from the 207-hour coverage gap. Rendering this
    // as "over a week" would hide the thing the screen exists to show.
    const ms = ((232 * 60) + 38) * 60 * 1000;
    expect(formatDuration(ms)).toBe('9d 16h');
  });

  it('clamps a negative duration rather than rendering a negative', () => {
    expect(formatDuration(-5000)).toBe('0s');
  });
});
