import { describe, expect, it } from 'vitest';

import { hrefFor, parseHash, type Route } from './routes';

describe('parseHash', () => {
  it('treats an empty hash as the fleet board', () => {
    expect(parseHash('')).toEqual({ name: 'fleet' });
    expect(parseHash('#')).toEqual({ name: 'fleet' });
    expect(parseHash('#/')).toEqual({ name: 'fleet' });
  });

  it('reads the reconciliation screen', () => {
    expect(parseHash('#/reconciliation')).toEqual({ name: 'reconciliation' });
  });

  it('reads a vehicle with no day chosen', () => {
    expect(parseHash('#/vehicle/abc-123')).toEqual({
      name: 'vehicle',
      vehicleId: 'abc-123',
      day: null,
    });
  });

  it('reads the day out of the query string', () => {
    expect(parseHash('#/vehicle/abc-123?day=2026-10-20')).toEqual({
      name: 'vehicle',
      vehicleId: 'abc-123',
      day: '2026-10-20',
    });
  });

  it('falls back to the fleet board rather than erroring on an unknown hash', () => {
    // A stale bookmark or a hand-typed URL lands somewhere useful.
    expect(parseHash('#/nonsense')).toEqual({ name: 'fleet' });
    expect(parseHash('#/vehicle')).toEqual({ name: 'fleet' });
    expect(parseHash('#/vehicle/a/b/c')).toEqual({ name: 'fleet' });
    expect(parseHash('#/reconciliation/extra')).toEqual({ name: 'fleet' });
  });

  it('tolerates a trailing slash and repeated separators', () => {
    expect(parseHash('#/reconciliation/')).toEqual({ name: 'reconciliation' });
    expect(parseHash('#//vehicle//abc-123//')).toEqual({
      name: 'vehicle',
      vehicleId: 'abc-123',
      day: null,
    });
  });
});

describe('hrefFor', () => {
  it('round-trips every route through parseHash', () => {
    // The two functions are inverses, and this is the property that matters:
    // a link built by one must be readable by the other, or navigation
    // silently lands on the fleet board.
    const routes: Route[] = [
      { name: 'fleet' },
      { name: 'reconciliation' },
      { name: 'vehicle', vehicleId: 'abc-123', day: null },
      { name: 'vehicle', vehicleId: 'abc-123', day: '2026-10-20' },
    ];

    for (const route of routes) {
      expect(parseHash(hrefFor(route))).toEqual(route);
    }
  });

  it('omits the query string entirely when no day is chosen', () => {
    // Not `?day=`, which would parse back as the empty string rather than null.
    expect(hrefFor({ name: 'vehicle', vehicleId: 'abc', day: null })).toBe('#/vehicle/abc');
  });

  it('survives a vehicle id that needs escaping', () => {
    const route: Route = { name: 'vehicle', vehicleId: 'a/b?c', day: null };
    expect(parseHash(hrefFor(route))).toEqual(route);
  });
});
