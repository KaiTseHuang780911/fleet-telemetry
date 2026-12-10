/**
 * Bucketing for the Δt histogram on the reconciliation screen. Pure, so it is
 * tested without rendering — CLAUDE.md rule 4.
 *
 * ## Why this module exists
 *
 * The screen's three means are a bad summary of the distribution they describe.
 * Measured 2026-11-12 over 75 matched pairs: 71 agree to the millisecond and 4
 * sit at 69–120 s. Mean |Δt| and mean signed Δt are therefore both 5.3 s, and
 * the screen reads that equality as evidence of a systematic offset across all
 * pairs. It is not — it means every *outlier* points the same way, which is a
 * different and much more specific finding (see the `foldFix` entry in
 * CLAUDE.md's known gaps).
 *
 * A histogram cannot hide that shape. A mean can, and did.
 */

import type { MatchedStopPair } from '../api/types';

/**
 * Inclusive lower edges, in seconds of |Δt|.
 *
 * Fixed rather than computed from the data, for two reasons. The bars stay
 * comparable between windows, so narrowing from all-history to 7 days is a
 * change of counts and not a change of axis. And the first bucket is
 * deliberately one second wide: separating "the two detectors agreed" from
 * "they nearly agreed" is the single most informative cut in this data, and any
 * quantile- or range-derived edge would blur it.
 */
export const BUCKET_EDGES: readonly number[] = [0, 1, 5, 15, 30, 60, 120];

/** One bar. */
export interface DeltaBucket {
  /** Inclusive lower edge, seconds. */
  fromSeconds: number;
  /** Exclusive upper edge, or null for the open-ended final bucket. */
  toSeconds: number | null;
  /** Axis label, e.g. "0–1" or "120+". */
  label: string;
  count: number;
}

/**
 * Every bucket in `BUCKET_EDGES`, in order, **including empty ones**.
 *
 * Dropping zero-count buckets would compress the axis and make a bimodal
 * distribution look contiguous — which is the exact illusion this chart exists
 * to break. Buckets are half-open `[from, to)`, so a pair at exactly 5 s lands
 * in `5–15`, and the comparison is on `Math.abs(delta_seconds)`: direction is
 * what the signed mean is for.
 */
export function deltaBuckets(pairs: readonly MatchedStopPair[]): DeltaBucket[] {
  const buckets: DeltaBucket[] = BUCKET_EDGES.map((fromSeconds, i) => {
    // `?? null` rather than a bounds check: under noUncheckedIndexedAccess the
    // read one past the last edge is typed `number | undefined` already, and
    // that undefined *is* the open-ended final bucket.
    const toSeconds = BUCKET_EDGES[i + 1] ?? null;
    return {
      fromSeconds,
      toSeconds,
      // An en dash, not a hyphen: it is a numeric range, and the tests pin it.
      label: toSeconds === null ? `${fromSeconds}+` : `${fromSeconds}–${toSeconds}`,
      count: 0,
    };
  });

  for (const pair of pairs) {
    const abs = Math.abs(pair.delta_seconds);
    // Walked from the top down, so the first edge at or below |Δt| claims the
    // pair. That is what makes the buckets half-open [from, to) with one
    // comparison, and it cannot drop a pair: every magnitude is >= 0.
    for (let i = buckets.length - 1; i >= 0; i--) {
      const bucket = buckets[i];
      if (bucket !== undefined && abs >= bucket.fromSeconds) {
        bucket.count += 1;
        break;
      }
    }
  }

  return buckets;
}

/**
 * Pairs whose `delta_seconds` is exactly 0.
 *
 * Reported as a count beside the means because it is the number the means
 * cannot express: 71 of 75 is a different system from 75 pairs averaging 5.3 s.
 * Strictly zero, not "under a second" — the first bucket already covers that,
 * and conflating the two is how the distinction gets lost again.
 */
export function exactAgreementCount(pairs: readonly MatchedStopPair[]): number {
  // `=== 0` and not Object.is: JSON can carry -0, Object.is(-0, 0) is false,
  // and a pair that agreed to the millisecond would be silently dropped.
  return pairs.filter((pair) => pair.delta_seconds === 0).length;
}

/**
 * Median |Δt| in seconds, or null when there are no pairs.
 *
 * The median is the honest headline for this shape: with 71 of 75 at zero it
 * reads 0 s, while the mean reads 5.3 s. Even counts average the two middle
 * values, which is the ordinary convention and keeps the result continuous as
 * pairs arrive.
 */
export function medianAbsSeconds(pairs: readonly MatchedStopPair[]): number | null {
  if (pairs.length === 0) {
    return null;
  }

  // Mapped first, which also copies: Array.prototype.sort mutates in place and
  // this array is TanStack Query's cached one. An explicit comparator because
  // the default sorts lexicographically — 0, 120, 70.
  const abs = pairs.map((pair) => Math.abs(pair.delta_seconds)).sort((a, b) => a - b);

  const mid = Math.floor(abs.length / 2);
  const upper = abs[mid] ?? 0;
  if (abs.length % 2 === 1) {
    return upper;
  }
  return ((abs[mid - 1] ?? 0) + upper) / 2;
}
