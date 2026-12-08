/**
 * Pure helpers for the reconciliation screen, kept out of the components so
 * they can be tested without rendering — CLAUDE.md rule 4.
 */

import type { TimeWindow } from '../api/client';
import type { MatchedStopPair } from '../api/types';

/** The window the screen is looking at. */
export type WindowOption = '24h' | '7d' | '30d' | 'all';

/**
 * null means "from the beginning of time".
 *
 * A Record over a finite union rather than an array lookup: there is no
 * possible key outside the union, so no undefined branch to handle and no
 * runtime fallback that could silently pick the wrong window.
 */
const WINDOW_HOURS: Record<WindowOption, number | null> = {
  '24h': 24,
  '7d': 24 * 7,
  '30d': 24 * 30,
  all: null,
};

export const WINDOW_LABELS: Record<WindowOption, string> = {
  '24h': '24 hours',
  '7d': '7 days',
  '30d': '30 days',
  all: 'All history',
};

export const WINDOW_OPTIONS: readonly WindowOption[] = ['24h', '7d', '30d', 'all'];

/**
 * The default is all history, not the API's own 24-hour default.
 *
 * This screen measures agreement between two stop detectors over whatever data
 * exists; the whole corpus is the point. A 24-hour default would show an empty
 * screen any time the phone had not reported that day, which looks identical to
 * "reconciliation is broken".
 */
export const DEFAULT_WINDOW: WindowOption = 'all';

export function windowFor(option: WindowOption, now: Date): TimeWindow {
  const hours = WINDOW_HOURS[option];
  if (hours === null) {
    // The epoch as a sentinel. Go parses it as RFC 3339 like any other
    // timestamp, so no special case is needed on the server.
    return { from: new Date(0), to: now };
  }
  return { from: new Date(now.getTime() - hours * 60 * 60 * 1000), to: now };
}

/**
 * A signed delta, with the sign kept.
 *
 * The server computes delta_seconds as client.arrived_at - derived.arrived_at,
 * so the sign carries real information: positive means the device declared the
 * stop *later* than the server derived it. The aggregate endpoint averages
 * abs(), which throws that away.
 */
export function formatSignedSeconds(seconds: number): string {
  const rounded = Math.round(seconds);
  return rounded > 0 ? `+${rounded}s` : `${rounded}s`;
}

/**
 * The mean *signed* delta across the returned pairs, or null if there are none.
 *
 * Worth computing on top of the server's mean abs delta, because the two
 * answer different questions. A large abs mean with a signed mean near zero is
 * noise — the two detectors scatter either side of each other. A signed mean
 * close to the abs mean is systematic bias, which means a threshold is
 * miscalibrated rather than the data being messy. CLAUDE.md lists the 90 s
 * dwell and 50 m radius as untuned guesses; this is the number to tune them
 * against.
 */
export function signedMeanSeconds(pairs: readonly MatchedStopPair[]): number | null {
  if (pairs.length === 0) {
    return null;
  }
  const sum = pairs.reduce((acc, pair) => acc + pair.delta_seconds, 0);
  return sum / pairs.length;
}

/**
 * Sorts matched pairs worst agreement first.
 *
 * The interesting rows are the disagreements, and a table sorted by time buries
 * them. Ties on time break on distance so the ordering is total and the render
 * is stable between polls.
 */
export function byWorstAgreement(a: MatchedStopPair, b: MatchedStopPair): number {
  const byTime = Math.abs(b.delta_seconds) - Math.abs(a.delta_seconds);
  return byTime !== 0 ? byTime : b.delta_meters - a.delta_meters;
}
