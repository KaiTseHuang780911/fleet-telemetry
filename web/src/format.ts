/**
 * Display formatting. Pure functions, kept out of the components so they can be
 * tested without rendering anything — CLAUDE.md rule 4.
 */

import type { StopEvent, Trip } from './api/types';

/** How stale a vehicle's newest fix is, as the board colours it. */
export type Freshness = 'live' | 'recent' | 'stale' | 'silent';

/**
 * Thresholds for the staleness bands.
 *
 * These come from measured device behaviour rather than taste: ADR-008 found
 * 52 s between stationary fixes, and the outbox drains every 30 s, so a gap of
 * a couple of minutes is normal operation and must not read as a fault. Five
 * minutes means something is actually wrong — the app was killed, or there is
 * no signal and the queue is filling.
 */
export const FRESHNESS_THRESHOLDS = {
  /** Under this, the vehicle is reporting as expected. */
  liveMs: 2 * 60 * 1000,
  /** Under this, plausibly just a sparse stationary cadence. */
  recentMs: 5 * 60 * 1000,
} as const;

export function freshnessOf(lastReportedAt: string | null, now: Date): Freshness {
  if (lastReportedAt === null) {
    return 'silent';
  }
  const ageMs = now.getTime() - new Date(lastReportedAt).getTime();
  if (ageMs < FRESHNESS_THRESHOLDS.liveMs) {
    return 'live';
  }
  if (ageMs < FRESHNESS_THRESHOLDS.recentMs) {
    return 'recent';
  }
  return 'stale';
}

/**
 * A compact age, like "3m ago" or "2d ago".
 *
 * Deliberately coarse: a dispatcher reading a board needs "minutes or days",
 * and a seconds-precision figure that changes on every poll draws the eye to
 * the wrong thing.
 *
 * A negative age — a device whose clock runs ahead of the server's — is
 * reported as "just now" rather than "-4m ago". The ingest path already logs
 * the clock offset, and this is real: the whole point of recorded_at versus
 * received_at is that device clocks are not trusted.
 */
export function formatAge(from: string | null, now: Date): string {
  if (from === null) {
    return 'never';
  }

  const ms = now.getTime() - new Date(from).getTime();
  if (Number.isNaN(ms)) {
    return 'unknown';
  }
  if (ms < 60 * 1000) {
    return 'just now';
  }

  const minutes = Math.floor(ms / (60 * 1000));
  if (minutes < 60) {
    return `${minutes}m ago`;
  }

  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${hours}h ago`;
  }

  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

/** Coordinates at roughly metre precision. More digits are false precision. */
export function formatCoords(lat: number, lon: number): string {
  return `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
}

/**
 * Speed in km/h, which is what a human reads a fleet board in.
 *
 * Undefined rather than zero when the sensor gave nothing: Android omits speed
 * on some fixes, and showing that as "0 km/h" asserts the vehicle is stationary
 * when the truth is that nothing was measured.
 */
export function formatSpeed(speedMps: number | undefined): string {
  if (speedMps === undefined) {
    return '—';
  }
  return `${(speedMps * 3.6).toFixed(0)} km/h`;
}

export function formatAccuracy(accuracyM: number | undefined): string {
  if (accuracyM === undefined) {
    return '—';
  }
  return `±${accuracyM.toFixed(0)} m`;
}

export function formatBattery(batteryPct: number | undefined): string {
  if (batteryPct === undefined) {
    return '—';
  }
  return `${batteryPct}%`;
}

/**
 * An absolute local timestamp: "2026-10-20 15:44:44".
 *
 * Local rather than UTC, because every question this dashboard answers is
 * about when something happened where the vehicle was. Formatted by hand
 * rather than with toLocaleString, which varies by the viewer's locale and
 * would make the column width jump between machines.
 */
export function formatTimestamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    return 'unknown';
  }
  const pad = (n: number): string => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  );
}

/** How long something lasted, and whether it is still running. */
export interface Duration {
  ms: number;
  /** True when it started and nothing ever recorded it ending. */
  open: boolean;
}

/**
 * The length of a span that may not have ended yet.
 *
 * Open spans — a stop with no `departed_at`, a trip with no `ended_at` — are
 * measured to `now` and flagged rather than skipped. Those are not a rendering
 * edge case, they are the bug the dashboard is meant to make visible: three
 * stops have been open since September and October, and because an open span
 * overlaps every later window it comes back from every query. See the known
 * gaps in CLAUDE.md.
 */
export function spanDuration(startIso: string, endIso: string | null, now: Date): Duration {
  const start = new Date(startIso).getTime();

  // endIso is bound to a parameter rather than read twice off an object, which
  // is what lets the null check narrow the type. Testing `stop.departed_at`
  // twice would not: TypeScript cannot know a property access returns the same
  // value on the second read, so the narrowing is discarded and the only way
  // out would be a cast.
  const end = endIso === null ? now.getTime() : new Date(endIso).getTime();

  return { ms: end - start, open: endIso === null };
}

/** A stop's duration. Open while the vehicle has not been seen to leave. */
export function stopDuration(
  stop: Pick<StopEvent, 'arrived_at' | 'departed_at'>,
  now: Date,
): Duration {
  return spanDuration(stop.arrived_at, stop.departed_at, now);
}

/**
 * A trip's duration. Open while the vehicle has not been seen to arrive.
 *
 * Same shape as a stop with different field names, which is the only reason
 * both adapters exist rather than one. Keeping the field mapping here means a
 * component never reaches for `ended_at` on one type and `departed_at` on the
 * other.
 */
export function tripDuration(
  trip: Pick<Trip, 'started_at' | 'ended_at'>,
  now: Date,
): Duration {
  return spanDuration(trip.started_at, trip.ended_at, now);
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
