import { describe, expect, it } from 'vitest';

import type { MatchedStopPair, StopEvent } from '../api/types';
import {
  BUCKET_EDGES,
  deltaBuckets,
  exactAgreementCount,
  medianAbsSeconds,
  type DeltaBucket,
} from './histogram';

function pair(deltaSeconds: number, deltaMeters = 0): MatchedStopPair {
  // Only the deltas matter to these functions; the two stops are carried
  // through untouched. Same shortcut as stops.test.ts, and a cast rather than
  // `any` so rule 1 still holds.
  return {
    delta_seconds: deltaSeconds,
    delta_meters: deltaMeters,
    client: {} as StopEvent,
    derived: {} as StopEvent,
  };
}

/** The bucket counts for a list of deltas, in BUCKET_EDGES order. */
function countsFor(deltas: readonly number[]): number[] {
  return deltaBuckets(deltas.map((d) => pair(d))).map((b) => b.count);
}

/** Which bucket a single delta falls in, by index. -1 if it fell in none. */
function bucketIndexOf(delta: number): number {
  return deltaBuckets([pair(delta)]).findIndex((b) => b.count === 1);
}

/** The seven bars, empty. Written out rather than generated, so it is a fixture. */
const EMPTY_BUCKETS: DeltaBucket[] = [
  { fromSeconds: 0, toSeconds: 1, label: '0–1', count: 0 },
  { fromSeconds: 1, toSeconds: 5, label: '1–5', count: 0 },
  { fromSeconds: 5, toSeconds: 15, label: '5–15', count: 0 },
  { fromSeconds: 15, toSeconds: 30, label: '15–30', count: 0 },
  { fromSeconds: 30, toSeconds: 60, label: '30–60', count: 0 },
  { fromSeconds: 60, toSeconds: 120, label: '60–120', count: 0 },
  { fromSeconds: 120, toSeconds: null, label: '120+', count: 0 },
];

describe('BUCKET_EDGES', () => {
  it('is a fixed ladder whose first bucket is one second wide', () => {
    // Fixed, not derived from the data: the bars have to stay comparable
    // between windows, and a quantile-derived edge would blur the one cut that
    // matters here — "the detectors agreed" against "they nearly agreed".
    expect([...BUCKET_EDGES]).toEqual([0, 1, 5, 15, 30, 60, 120]);
  });
});

describe('deltaBuckets', () => {
  it('returns all seven buckets at zero for no pairs, not an empty array', () => {
    // The whole point of the module. Dropping zero-count buckets compresses
    // the axis and makes a bimodal distribution look contiguous, which is the
    // exact illusion this chart exists to break.
    expect(deltaBuckets([])).toEqual(EMPTY_BUCKETS);
  });

  it('pins every label and edge, not just the counts', () => {
    const buckets = deltaBuckets([]);
    expect(buckets.map((b) => b.label)).toEqual([
      '0–1',
      '1–5',
      '5–15',
      '15–30',
      '30–60',
      '60–120',
      '120+',
    ]);
    expect(buckets.map((b) => b.fromSeconds)).toEqual([0, 1, 5, 15, 30, 60, 120]);
    expect(buckets.map((b) => b.toSeconds)).toEqual([1, 5, 15, 30, 60, 120, null]);
  });

  it('puts a value sitting exactly on an edge in the bucket that edge opens', () => {
    // Half-open [from, to): 5 s belongs to 5–15, not to 1–5. Every edge is
    // pinned because an off-by-one on the comparison is invisible in a chart.
    expect(bucketIndexOf(0)).toBe(0);
    expect(bucketIndexOf(1)).toBe(1);
    expect(bucketIndexOf(5)).toBe(2);
    expect(bucketIndexOf(15)).toBe(3);
    expect(bucketIndexOf(30)).toBe(4);
    expect(bucketIndexOf(60)).toBe(5);
    expect(bucketIndexOf(120)).toBe(6);
  });

  it('puts a value just under an edge in the bucket below it', () => {
    expect(bucketIndexOf(0.999)).toBe(0);
    expect(bucketIndexOf(4.999)).toBe(1);
    expect(bucketIndexOf(14.999)).toBe(2);
    expect(bucketIndexOf(29.999)).toBe(3);
    expect(bucketIndexOf(59.999)).toBe(4);
    expect(bucketIndexOf(119.999)).toBe(5);
  });

  it('counts a sub-second delta in the first bucket, exact zero included', () => {
    expect(countsFor([0, 0.4])).toEqual([2, 0, 0, 0, 0, 0, 0]);
  });

  it('buckets a negative delta on its absolute value, discarding the direction', () => {
    // The sign is real information — the server computes delta_seconds as
    // client.arrived_at - derived.arrived_at — and this chart deliberately
    // throws it away. The signed mean beside it is what keeps it.
    expect(bucketIndexOf(-70)).toBe(5);
    expect(bucketIndexOf(-0.4)).toBe(0);
    expect(bucketIndexOf(-120)).toBe(6);
    expect(countsFor([-70, 70])).toEqual([0, 0, 0, 0, 0, 2, 0]);
  });

  it('puts anything past the last edge in the open-ended final bucket', () => {
    const buckets = deltaBuckets([pair(999)]);
    const last = buckets[buckets.length - 1];
    expect(last?.count).toBe(1);
    expect(last?.toSeconds).toBeNull();
    expect(last?.label).toBe('120+');
  });

  it('loses no pair, whatever its sign or size', () => {
    // A pair falling through every comparison would quietly shrink the chart
    // rather than fail anything, so the totals are checked directly.
    const deltas = [0, -0, 0.4, -0.4, 1, -1, 4.9, 5, 14.9, 15, 29.9, 30, 59.9, 60, 119.9, 120, -999, 86_400];
    const counts = countsFor(deltas);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(deltas.length);
  });

  it('keeps a bimodal distribution visible as two separated bars', () => {
    // Shaped like the live measurement of 2026-11-12: 71 pairs agreeing to the
    // millisecond and 4 sitting at 69–120 s. The mean of that reads 5.3 s and
    // describes neither group; the histogram cannot hide the gap between them.
    const deltas = [
      ...Array.from({ length: 71 }, () => 0),
      69, 83, 101, 120,
    ];
    expect(countsFor(deltas)).toEqual([71, 0, 0, 0, 0, 3, 1]);
  });
});

describe('exactAgreementCount', () => {
  it('is zero with no pairs', () => {
    expect(exactAgreementCount([])).toBe(0);
  });

  it('counts only a delta of exactly zero, not the whole first bucket', () => {
    // The distinction both functions exist for, and the reason this is not
    // implemented as "the first bucket's count": 0.4 s is near-agreement, and
    // conflating it with agreement is how the 71-of-75 finding gets lost.
    const pairs = [pair(0), pair(0.4), pair(-0.4), pair(0)];

    expect(exactAgreementCount(pairs)).toBe(2);
    expect(deltaBuckets(pairs)[0]?.count).toBe(4);
  });

  it('counts a negative zero as agreement', () => {
    // JSON can carry -0, and -0 === 0 is true while Object.is(-0, 0) is false.
    // An Object.is implementation would silently drop such a pair.
    expect(exactAgreementCount([pair(-0)])).toBe(1);
  });

  it('is zero when every pair disagrees, however slightly', () => {
    expect(exactAgreementCount([pair(0.001), pair(-0.001)])).toBe(0);
  });
});

describe('medianAbsSeconds', () => {
  it('is null with no pairs, rather than zero', () => {
    // Zero would read as "the detectors agree perfectly" on an empty screen.
    expect(medianAbsSeconds([])).toBeNull();
  });

  it('takes the middle value of an odd count, whatever order they arrive in', () => {
    expect(medianAbsSeconds([pair(100), pair(1), pair(5)])).toBe(5);
  });

  it('averages the two middle values of an even count', () => {
    // The ordinary convention, and it keeps the answer continuous as pairs
    // arrive rather than jumping between two samples.
    expect(medianAbsSeconds([pair(0), pair(0), pair(70), pair(120)])).toBe(35);
    expect(medianAbsSeconds([pair(1), pair(4)])).toBe(2.5);
  });

  it('is the median of |Δt|, so the sign cannot move it', () => {
    // Folded before sorting. The signed median of these three is -1; the
    // median of their magnitudes is 5.
    expect(medianAbsSeconds([pair(-120), pair(-1), pair(5)])).toBe(5);
    expect(medianAbsSeconds([pair(-70), pair(-5)])).toBe(37.5);
  });

  it('orders the deltas numerically, not as strings', () => {
    // Array.prototype.sort with no comparator sorts lexicographically, which
    // orders these as 0, 120, 70 and reports 120. The failure is silent and
    // only shows on data spanning a digit boundary.
    expect(medianAbsSeconds([pair(0), pair(70), pair(120)])).toBe(70);
  });

  it('reads zero on the live shape where the mean reads 5.3 s', () => {
    // The reason the function exists. 71 of 75 pairs at zero: the median says
    // "the detectors agree", the mean says "they are 5 s apart", and only the
    // first describes the system.
    const pairs = [...Array.from({ length: 71 }, () => pair(0)), pair(69), pair(83), pair(101), pair(120)];
    const mean = pairs.reduce((acc, p) => acc + Math.abs(p.delta_seconds), 0) / pairs.length;

    expect(medianAbsSeconds(pairs)).toBe(0);
    expect(mean).toBeCloseTo(5.0, 1);
  });

  it('does not reorder the array it was handed', () => {
    // The caller passes TanStack Query's cached array straight in, and
    // Array.prototype.sort mutates in place. Sorting it would reorder the
    // matched table under React without a re-render to explain it.
    const pairs = [pair(100), pair(1), pair(5)];
    medianAbsSeconds(pairs);
    expect(pairs.map((p) => p.delta_seconds)).toEqual([100, 1, 5]);
  });
});
