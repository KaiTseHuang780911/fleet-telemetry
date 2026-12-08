import { describe, expect, it } from 'vitest';

import type { MatchedStopPair, StopEvent } from '../api/types';
import {
  byWorstAgreement,
  formatSignedSeconds,
  signedMeanSeconds,
  windowFor,
} from './stops';

const NOW = new Date('2026-11-10T12:00:00.000Z');

function pair(deltaSeconds: number, deltaMeters: number): MatchedStopPair {
  // Only the deltas matter to the functions under test; the two stops are
  // carried through untouched.
  return {
    delta_seconds: deltaSeconds,
    delta_meters: deltaMeters,
    client: {} as StopEvent,
    derived: {} as StopEvent,
  };
}

describe('windowFor', () => {
  it('measures the bounded windows back from now', () => {
    expect(windowFor('24h', NOW).from.toISOString()).toBe('2026-11-09T12:00:00.000Z');
    expect(windowFor('7d', NOW).from.toISOString()).toBe('2026-11-03T12:00:00.000Z');
    expect(windowFor('30d', NOW).from.toISOString()).toBe('2026-10-11T12:00:00.000Z');
  });

  it('reaches back to the epoch for all history', () => {
    // The whole corpus is the point of this screen, and the epoch is a
    // timestamp the Go side parses like any other rather than a special case.
    expect(windowFor('all', NOW).from.toISOString()).toBe('1970-01-01T00:00:00.000Z');
  });

  it('always ends at now', () => {
    for (const option of ['24h', '7d', '30d', 'all'] as const) {
      expect(windowFor(option, NOW).to).toEqual(NOW);
    }
  });
});

describe('formatSignedSeconds', () => {
  it('keeps the sign, which says which detector fired first', () => {
    expect(formatSignedSeconds(21)).toBe('+21s');
    expect(formatSignedSeconds(-18)).toBe('-18s');
    expect(formatSignedSeconds(0)).toBe('0s');
  });
});

describe('signedMeanSeconds', () => {
  it('is null with no pairs, rather than zero', () => {
    // Zero would read as "perfect agreement" on an empty screen.
    expect(signedMeanSeconds([])).toBeNull();
  });

  it('cancels symmetric scatter to near zero', () => {
    expect(signedMeanSeconds([pair(30, 10), pair(-30, 10)])).toBe(0);
  });

  it('preserves systematic bias that the abs mean would hide', () => {
    // The distinction the function exists for: both of these have a mean abs
    // delta of 30s, but only the second says a threshold is miscalibrated.
    expect(signedMeanSeconds([pair(30, 0), pair(-30, 0)])).toBe(0);
    expect(signedMeanSeconds([pair(30, 0), pair(30, 0)])).toBe(30);
  });
});

describe('byWorstAgreement', () => {
  it('sorts by absolute time delta, worst first, regardless of sign', () => {
    const sorted = [pair(5, 1), pair(-120, 1), pair(21, 1)].sort(byWorstAgreement);
    expect(sorted.map((p) => p.delta_seconds)).toEqual([-120, 21, 5]);
  });

  it('breaks ties on distance so the order is total and stable between polls', () => {
    const sorted = [pair(10, 5), pair(-10, 48.4), pair(10, 20)].sort(byWorstAgreement);
    expect(sorted.map((p) => p.delta_meters)).toEqual([48.4, 20, 5]);
  });
});
