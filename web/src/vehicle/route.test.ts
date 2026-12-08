import { describe, expect, it } from 'vitest';

import type { ActiveDay, Position, StopEvent, Trip } from '../api/types';
import {
  boundsOf,
  dayKeyOf,
  dayWindow,
  formatDistance,
  pickDay,
  routeDistanceMeters,
  stopsChronological,
  toRouteLine,
  tripsChronological,
} from './route';

function at(lat: number, lon: number): Position {
  return {
    reading_id: `${lat},${lon}`,
    vehicle_id: 'v-1',
    recorded_at: '2026-10-20T08:00:00Z',
    received_at: '2026-10-20T08:00:01Z',
    lat,
    lon,
  };
}

function activeDay(day: string, fixes: number): ActiveDay {
  return { day, fixes, first: day, last: day };
}

describe('dayKeyOf', () => {
  it('takes the date as text, because the Z on the wire is not earned', () => {
    // The server computes this as date_trunc('day', recorded_at AT TIME ZONE
    // $tz) — a naive local timestamp that reaches the wire stamped Z.
    // Verified live 2026-11-10: with tz=America/Vancouver the day labelled
    // 2026-11-01T00:00:00Z holds fixes beginning 2026-11-01T00:02:16-07:00.
    expect(dayKeyOf('2026-11-01T00:00:00Z')).toBe('2026-11-01');
  });

  it('does not shift the day, which parsing it as an instant would', () => {
    // The bug this function exists to avoid: west of UTC, parsing then
    // formatting locally renders the previous day and draws the wrong route.
    const key = dayKeyOf('2026-11-01T00:00:00Z');
    const naive = new Date('2026-11-01T00:00:00Z');

    expect(key).toBe('2026-11-01');
    if (naive.getTimezoneOffset() > 0) {
      // Only west of UTC does the naive reading actually differ; east of it
      // the two agree and this assertion would be vacuous.
      expect(naive.getDate()).not.toBe(1);
    }
  });
});

describe('dayWindow', () => {
  it('spans local midnight to the next local midnight', () => {
    const w = dayWindow('2026-10-20');
    expect(w.from.getFullYear()).toBe(2026);
    expect(w.from.getMonth()).toBe(9);
    expect(w.from.getDate()).toBe(20);
    expect(w.from.getHours()).toBe(0);

    expect(w.to.getDate()).toBe(21);
    expect(w.to.getHours()).toBe(0);
  });

  it('rolls over a month end', () => {
    const w = dayWindow('2026-10-31');
    expect(w.to.getMonth()).toBe(10);
    expect(w.to.getDate()).toBe(1);
  });

  it('rolls over a year end', () => {
    const w = dayWindow('2026-12-31');
    expect(w.to.getFullYear()).toBe(2027);
    expect(w.to.getMonth()).toBe(0);
    expect(w.to.getDate()).toBe(1);
  });

  it('lands on local midnight even when the day is not 24 hours long', () => {
    // A DST transition makes the day 23 or 25 hours. Adding 24h would land an
    // hour either side of midnight and clip or overlap the day's fixes; going
    // through the date parts cannot.
    for (const key of ['2026-03-08', '2026-11-01']) {
      const w = dayWindow(key);
      expect(w.to.getHours()).toBe(0);
      expect(w.to.getMinutes()).toBe(0);
      const hours = (w.to.getTime() - w.from.getTime()) / 3_600_000;
      expect([23, 24, 25]).toContain(hours);
    }
  });
});

describe('pickDay', () => {
  const days = [activeDay('2026-11-01T00:00:00Z', 138), activeDay('2026-10-31T00:00:00Z', 764)];

  it('is null when the vehicle has no data at all', () => {
    expect(pickDay([], null)).toBeNull();
    expect(pickDay([], '2026-10-20')).toBeNull();
  });

  it('defaults to the most recent day', () => {
    expect(pickDay(days, null)?.fixes).toBe(138);
  });

  it('honours the day the URL asked for', () => {
    expect(pickDay(days, '2026-10-31')?.fixes).toBe(764);
  });

  it('falls back to the most recent when the requested day has no data', () => {
    // The URL is shareable, so a link to a pruned day must land somewhere.
    expect(pickDay(days, '2020-01-01')?.fixes).toBe(138);
  });
});

describe('toRouteLine', () => {
  it('emits lon,lat order, not lat,lon', () => {
    // GeoJSON is the opposite order to how the rest of this system writes a
    // coordinate. Getting it backwards draws the route in the Indian Ocean.
    const line = toRouteLine([at(49.05915, -122.7809)]);
    expect(line.geometry.coordinates).toEqual([[-122.7809, 49.05915]]);
  });

  it('keeps the recorded order', () => {
    const line = toRouteLine([at(1, 1), at(2, 2), at(3, 3)]);
    expect(line.geometry.coordinates).toEqual([
      [1, 1],
      [2, 2],
      [3, 3],
    ]);
  });

  it('produces an empty line rather than throwing on no positions', () => {
    expect(toRouteLine([]).geometry.coordinates).toEqual([]);
  });
});

describe('boundsOf', () => {
  it('is null with nothing to bound', () => {
    expect(boundsOf([])).toBeNull();
  });

  it('returns south-west then north-east', () => {
    const b = boundsOf([at(49.1, -122.9), at(49.3, -122.5), at(49.2, -122.7)]);
    expect(b).toEqual([
      [-122.9, 49.1],
      [-122.5, 49.3],
    ]);
  });

  it('degenerates to a point for a single fix', () => {
    expect(boundsOf([at(49, -122)])).toEqual([
      [-122, 49],
      [-122, 49],
    ]);
  });
});

describe('routeDistanceMeters', () => {
  it('is zero for fewer than two fixes', () => {
    expect(routeDistanceMeters([])).toBe(0);
    expect(routeDistanceMeters([at(49, -122)])).toBe(0);
  });

  it('measures a known distance to within a per-mille', () => {
    // One degree of latitude is about 111.19 km on a sphere of this radius.
    expect(routeDistanceMeters([at(49, -122), at(50, -122)])).toBeCloseTo(111_195, -2);
  });

  it('sums the legs rather than measuring end to end', () => {
    // There and back is twice the leg, not zero.
    const there = routeDistanceMeters([at(49, -122), at(49.1, -122)]);
    const andBack = routeDistanceMeters([at(49, -122), at(49.1, -122), at(49, -122)]);
    expect(andBack).toBeCloseTo(there * 2, 3);
  });
});

describe('formatDistance', () => {
  it('uses metres below a kilometre and kilometres above', () => {
    expect(formatDistance(0)).toBe('0 m');
    expect(formatDistance(999)).toBe('999 m');
    expect(formatDistance(1000)).toBe('1.0 km');
    expect(formatDistance(45_678)).toBe('45.7 km');
  });
});

describe('chronological sorting', () => {
  function someStop(id: string, arrivedAt: string): StopEvent {
    return {
      id,
      vehicle_id: 'v-1',
      trip_id: null,
      source: 'client',
      arrived_at: arrivedAt,
      departed_at: null,
      lat: 49.05,
      lon: -122.78,
    };
  }

  function someTrip(id: string, startedAt: string): Trip {
    return {
      id,
      vehicle_id: 'v-1',
      source: 'derived',
      started_at: startedAt,
      ended_at: null,
      distance_m: 0,
      received_at: '2026-11-12T13:32:43Z',
    };
  }

  // The two endpoints disagree today — stops come back ORDER BY arrived_at and
  // trips ORDER BY started_at DESC — and neither order is in the README,
  // pinned by contract_test.go, or asserted by a store test. Sorting here is
  // what makes the screen independent of an undocumented implementation
  // detail, so these assert against input in the wrong order on purpose.
  it('puts trips oldest first regardless of the order received', () => {
    const sorted = tripsChronological([
      someTrip('t3', '2026-10-31T20:46:22Z'),
      someTrip('t1', '2026-10-31T18:52:14Z'),
      someTrip('t2', '2026-10-31T19:56:32Z'),
    ]);

    expect(sorted.map((t) => t.id)).toEqual(['t1', 't2', 't3']);
  });

  it('puts stops oldest first regardless of the order received', () => {
    const sorted = stopsChronological([
      someStop('s2', '2026-10-20T09:06:00Z'),
      someStop('s1', '2026-10-20T09:00:00Z'),
    ]);

    expect(sorted.map((s) => s.id)).toEqual(['s1', 's2']);
  });

  it('does not mutate the array the query cache handed it', () => {
    // TanStack Query hands back the cached array itself. Sorting it in place
    // would reorder the cache under every other reader of the same key.
    const input = [someTrip('t2', '2026-10-31T20:46:22Z'), someTrip('t1', '2026-10-31T18:52:14Z')];
    tripsChronological(input);

    expect(input.map((t) => t.id)).toEqual(['t2', 't1']);
  });
});
