/**
 * Pure helpers for the reconciliation screen, kept out of the components so
 * they can be tested without rendering — CLAUDE.md rule 4.
 */

import type { TimeWindow } from '../api/client';
import type { MatchedStopPair, StopEvent } from '../api/types';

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

/** How long a stop lasted, and whether it is still running. */
export interface StopDuration {
  ms: number;
  /** True when the vehicle arrived and the server never saw it leave. */
  open: boolean;
}

/**
 * A stop's duration.
 *
 * An open stop — `departed_at` null — is measured to now and flagged rather
 * than skipped. Those are not a rendering edge case here, they are the bug this
 * screen is meant to make visible: one derived stop has been open since
 * 2026-09-17, and because an open stop overlaps every later window it comes
 * back from every query. See the known gaps in CLAUDE.md.
 */
export function stopDuration(
  stop: Pick<StopEvent, 'arrived_at' | 'departed_at'>,
  now: Date,
): StopDuration {
  const arrived = new Date(stop.arrived_at).getTime();

  // Bound to a local so the null check narrows the type. Testing
  // `stop.departed_at` twice would not: TypeScript cannot know a property
  // access returns the same value on the second read, so the narrowing is
  // discarded and the only way out would be a cast.
  const departed = stop.departed_at;
  const end = departed === null ? now.getTime() : new Date(departed).getTime();

  return { ms: end - arrived, open: departed === null };
}

/**
 * A duration at two significant units: "45s", "6m 18s", "2h 14m", "9d 16h".
 *
 * Deliberately never collapses a large value into a vague one. A stop of
 * 232 hours is the signature of a coverage gap being absorbed into a stop, and
 * rendering it as "over a week" would hide exactly the thing worth seeing.
 *
 * Negative input is clamped to zero. It should be impossible — departure
 * before arrival — and if it ever happens, "0s" is a less confusing lie than
 * "-3m", while the row still appears for someone to notice.
 */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;

  if (days > 0) {
    return `${days}d ${hours}h`;
  }
  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }
  return `${seconds}s`;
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
