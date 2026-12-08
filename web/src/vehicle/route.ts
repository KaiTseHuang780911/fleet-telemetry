/**
 * Pure helpers for the vehicle route screen. No MapLibre in here, so the
 * geometry and the date arithmetic can be tested without a canvas.
 */

// @types/geojson is a declared dependency of maplibre-gl, not a transitive
// accident, so importing from it adds nothing to package.json.
import type { Feature, LineString } from 'geojson';

import type { TimeWindow } from '../api/client';
import type { ActiveDay, Position, StopEvent, Trip } from '../api/types';

/** A calendar day as the URL carries it: "2026-10-20". */
export type DayKey = string;

/**
 * Reads a day key out of an ActiveDay.
 *
 * **This deliberately does not parse the value as a date, and that is the
 * whole point.** The server computes the field as
 * `date_trunc('day', recorded_at AT TIME ZONE $tz)`, which produces a *naive*
 * local timestamp, and it reaches the wire stamped with a `Z` it has not
 * earned. Verified against the live API on 2026-11-10: with
 * `tz=America/Vancouver` the day labelled `2026-11-01T00:00:00Z` holds fixes
 * beginning `2026-11-01T00:02:16-07:00`.
 *
 * So `new Date(day)` followed by local formatting renders the day before, and
 * the screen quietly draws the wrong day's route. Taking the date part as text
 * is correct precisely because the characters already say the local date.
 */
export function dayKeyOf(day: ActiveDay['day']): DayKey {
  return day.slice(0, 10);
}

/**
 * The window covering one local calendar day.
 *
 * Built from the date's parts rather than by adding 24 hours, which is wrong
 * twice a year: a day that gains or loses an hour to daylight saving is 23 or
 * 25 hours long. `new Date(y, m, d + 1)` normalises month and year rollover
 * and lands on the next local midnight whatever the offset does in between.
 */
export function dayWindow(key: DayKey): TimeWindow {
  const [year = 0, month = 0, day = 0] = key.split('-').map(Number);
  return {
    from: new Date(year, month - 1, day),
    to: new Date(year, month - 1, day + 1),
  };
}

/**
 * Which day to show: the one the URL asked for if it exists, else the most
 * recent with any data.
 *
 * Falling back rather than showing an empty screen matters because the URL is
 * shareable — a link to a day whose data has since been pruned should land on
 * something, the same way an unknown route lands on the fleet board.
 */
export function pickDay(days: readonly ActiveDay[], requested: DayKey | null): ActiveDay | null {
  if (days.length === 0) {
    return null;
  }
  if (requested !== null) {
    const match = days.find((d) => dayKeyOf(d.day) === requested);
    if (match !== undefined) {
      return match;
    }
  }
  // The server orders days newest first.
  return days[0] ?? null;
}

/** A GeoJSON LineString through the positions, in the order they were recorded. */
export function toRouteLine(positions: readonly Position[]): Feature<LineString> {
  return {
    type: 'Feature',
    properties: {},
    geometry: {
      type: 'LineString',
      // GeoJSON is [longitude, latitude] — the opposite order to how every
      // other part of this system writes a coordinate, and a silent source of
      // routes drawn in the Indian Ocean.
      coordinates: positions.map((p) => [p.lon, p.lat]),
    },
  };
}

/** South-west and north-east corners, or null when there is nothing to bound. */
export function boundsOf(
  positions: readonly Position[],
): [[number, number], [number, number]] | null {
  const first = positions[0];
  if (first === undefined) {
    return null;
  }

  let west = first.lon;
  let east = first.lon;
  let south = first.lat;
  let north = first.lat;

  for (const p of positions) {
    west = Math.min(west, p.lon);
    east = Math.max(east, p.lon);
    south = Math.min(south, p.lat);
    north = Math.max(north, p.lat);
  }

  return [
    [west, south],
    [east, north],
  ];
}

/** Metres travelled along the route, by great-circle distance between fixes. */
export function routeDistanceMeters(positions: readonly Position[]): number {
  let total = 0;
  for (let i = 1; i < positions.length; i++) {
    const a = positions[i - 1];
    const b = positions[i];
    if (a !== undefined && b !== undefined) {
      total += haversineMeters(a, b);
    }
  }
  return total;
}

const EARTH_RADIUS_M = 6_371_000;

function haversineMeters(
  a: Pick<Position, 'lat' | 'lon'>,
  b: Pick<Position, 'lat' | 'lon'>,
): number {
  const toRad = (deg: number): number => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);

  const h =
    Math.sin(dLat / 2) ** 2 + Math.sin(dLon / 2) ** 2 * Math.cos(lat1) * Math.cos(lat2);
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Kilometres, or metres below 1 km. */
export function formatDistance(meters: number): string {
  if (meters < 1000) {
    return `${Math.round(meters)} m`;
  }
  return `${(meters / 1000).toFixed(1)} km`;
}

/**
 * The browser's IANA zone, for the ?tz= the days endpoint groups by.
 *
 * It has to match the zone the client then does its own date arithmetic in, or
 * the day boundaries the server grouped by and the window dayWindow builds
 * disagree, and the last hour of a day goes missing from the map.
 */
export function browserTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/**
 * The day's stops, oldest first.
 *
 * Sorted here rather than trusted from the server. `/v1/vehicles/{id}/stops`
 * currently returns `ORDER BY arrived_at` and `/trips` returns
 * `ORDER BY started_at DESC`, but neither order is stated in the README,
 * pinned by contract_test.go, or asserted by a store test — so both are
 * implementation details that happen to be observable, not a contract. A
 * screen that needs an order should ask for the data and then sort it.
 */
export function stopsChronological(stops: readonly StopEvent[]): StopEvent[] {
  return [...stops].sort(
    (a, b) => Date.parse(a.arrived_at) - Date.parse(b.arrived_at),
  );
}

/** The day's trips, oldest first. See stopsChronological for why we sort. */
export function tripsChronological(trips: readonly Trip[]): Trip[] {
  return [...trips].sort(
    (a, b) => Date.parse(a.started_at) - Date.parse(b.started_at),
  );
}
