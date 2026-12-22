import { lazy, Suspense, useMemo } from 'react';

import {
  useFleetLatest,
  useVehicleDays,
  useVehiclePositions,
  useVehicleStops,
  useVehicleTrips,
} from '../api/queries';
import type { ActiveDay, StopEvent, Trip } from '../api/types';
import { Failure } from '../Failure';
import {
  formatCoords,
  formatDuration,
  formatTimestamp,
  stopDuration,
  tripDuration,
} from '../format';
import { hrefFor } from '../routes';
/**
 * Loaded on demand, not with the app.
 *
 * MapLibre is by far the largest thing in this bundle — about 1 MB raw, 290 kB
 * gzipped — and neither the fleet board nor the reconciliation screen has a
 * map. Importing it statically made every visitor download it to look at a
 * table. Splitting it here takes the initial bundle from 374 kB gzipped back
 * to roughly 85 kB, and the map arrives when someone opens a vehicle.
 */
const RouteMap = lazy(() =>
  import('./RouteMap').then((module) => ({ default: module.RouteMap })),
);
/**
 * Loaded on demand too, for the same reason.
 *
 * Recharts is the second-largest dependency here after MapLibre, and the fleet
 * board draws no chart. A static import puts it in the initial bundle for every
 * visitor to every screen.
 */
const ActivityChart = lazy(() =>
  import('./ActivityChart').then((module) => ({ default: module.ActivityChart })),
);
import {
  browserTimeZone,
  dayKeyOf,
  dayWindow,
  formatDistance,
  pickDay,
  routeDistanceMeters,
  stopsChronological,
  tripsChronological,
  type DayKey,
} from './route';

/**
 * One vehicle's route for one day.
 *
 * The day lives in the URL rather than in state, so a particular day is a
 * link someone can be sent — see ADR-010.
 */
export function Vehicle({
  vehicleId,
  day,
}: {
  vehicleId: string;
  day: DayKey | null;
}): React.JSX.Element {
  // Resolved once rather than per render: it is a property of the browser, and
  // it ends up in a query key.
  const tz = useMemo(() => browserTimeZone(), []);

  // The fleet board's data is already cached from the board itself, so this is
  // a label lookup rather than a request in the common case.
  const fleet = useFleetLatest();
  const vehicle = fleet.data?.find((v) => v.id === vehicleId);

  const days = useVehicleDays(vehicleId, tz);
  const selected = useMemo(() => pickDay(days.data ?? [], day), [days.data, day]);

  // A window is only meaningful once a day is chosen, and the day list arrives
  // one request later. The placeholder keeps the hooks unconditional — hooks
  // cannot be called in a branch — while `enabled` stops the two queries from
  // firing a throwaway request against it.
  const hasDay = selected !== null;
  const timeWindow = useMemo(
    () => dayWindow(selected === null ? '1970-01-01' : dayKeyOf(selected.day)),
    [selected],
  );

  const positions = useVehiclePositions(vehicleId, timeWindow, hasDay);
  const stops = useVehicleStops(vehicleId, timeWindow, hasDay);
  const trips = useVehicleTrips(vehicleId, timeWindow, hasDay);

  const fixes = useMemo(() => positions.data?.positions ?? [], [positions.data]);
  const stopList = useMemo(() => stopsChronological(stops.data ?? []), [stops.data]);
  const tripList = useMemo(() => tripsChronological(trips.data ?? []), [trips.data]);
  const distance = useMemo(() => routeDistanceMeters(fixes), [fixes]);

  // Read once per render, not memoised on []: a frozen `now` would keep
  // rendering an open stop's running total from whenever the screen mounted.
  // One variable rather than one per table, so the stops and the trips are
  // measured against the same instant.
  const now = new Date();

  // Two failures, not one, because they cost different amounts.
  //
  // The day list decides which window the other three queries ask for, so
  // losing it loses the screen — there is no day to show and no picker to
  // choose another with. Losing a day's positions, stops or trips costs only
  // that day: the picker still works, and the activity chart below is drawn
  // from the day list, which arrived. Collapsing both into one `error` is what
  // let the old code print the message and then render the empty result
  // underneath it as though the server had answered.
  const dayError = positions.error ?? stops.error ?? trips.error;
  const dayRetrying = positions.isFetching || stops.isFetching || trips.isFetching;

  return (
    <>
      <header>
        <h1>{vehicle?.label ?? 'Vehicle'}</h1>
        <p className="subtitle">
          <a className="back" href={hrefFor({ name: 'fleet' })}>
            ← Fleet
          </a>
          {selected !== null && (
            <>
              {' · '}
              {selected.fixes} fixes · {formatDistance(distance)} · {stopList.length} stops
            </>
          )}
        </p>
      </header>

      {days.isError ? (
        <Failure
          what="this vehicle's reporting days"
          error={days.error}
          onRetry={() => {
            void days.refetch();
          }}
          retrying={days.isFetching}
        />
      ) : days.isPending ? (
        <p className="empty">Loading…</p>
      ) : days.data !== undefined && days.data.length === 0 ? (
        <p className="empty">This vehicle has never reported a position.</p>
      ) : (
        <>
          <DayPicker
            vehicleId={vehicleId}
            days={days.data ?? []}
            selected={selected === null ? null : dayKeyOf(selected.day)}
          />

          {dayError !== null && dayError !== undefined ? (
            // In place of the map and the tables, not above them. An empty map
            // and two absent tables are what a quiet day looks like, so drawing
            // them here would claim the vehicle sat still rather than that the
            // server did not answer.
            <Failure
              what={
                selected === null
                  ? "this day's route"
                  : `the route for ${dayKeyOf(selected.day)}`
              }
              error={dayError}
              onRetry={() => {
                void Promise.all([positions.refetch(), stops.refetch(), trips.refetch()]);
              }}
              retrying={dayRetrying}
            />
          ) : (
            <>
              {positions.data?.truncated === true && (
                <p className="warn-banner" role="alert">
                  This day held more than 5000 fixes, so the route below is cut short. A
                  truncated route looks exactly like a vehicle that stopped reporting — it is
                  not.
                </p>
              )}

              <Suspense fallback={<div className="map map-loading">Loading map…</div>}>
                <RouteMap positions={fixes} stops={stopList} />
              </Suspense>

              <p className="caption map-legend">
                <span className="freshness-dot freshness-dot-live" /> stop the device reported
                <span className="freshness-dot freshness-dot-recent legend-gap" /> stop the
                server derived. Where both appear a short distance apart, that gap is the
                disagreement the reconciliation screen measures.
              </p>

              <StopList stops={stopList} now={now} />
              <TripList trips={tripList} now={now} />

              {fixes.length === 0 && !positions.isPending && (
                <p className="empty">No fixes on this day.</p>
              )}
            </>
          )}

          {/* Last, and deliberately: everything above is the selected day, and
              this is the whole vehicle — which is also why it sits outside the
              day's failure branch. It is drawn from the day list, so a day
              whose positions failed to load still has a chart. One Suspense
              boundary per lazy component: a suspending import with no boundary
              above it throws instead of rendering a fallback. */}
          <Suspense fallback={<div className="chart chart-loading">Loading chart…</div>}>
            <ActivityChart days={days.data ?? []} />
          </Suspense>
        </>
      )}
    </>
  );
}

function DayPicker({
  vehicleId,
  days,
  selected,
}: {
  vehicleId: string;
  days: ActiveDay[];
  selected: DayKey | null;
}): React.JSX.Element {
  return (
    <div className="window-picker day-picker" role="group" aria-label="Day">
      {days.map((d) => {
        const key = dayKeyOf(d.day);
        const active = key === selected;
        return (
          // Anchors, not buttons: the day is part of the URL, so each of these
          // is a real link that can be copied or opened in a new tab.
          <a
            key={key}
            href={hrefFor({ name: 'vehicle', vehicleId, day: key })}
            className={active ? 'chip chip-active' : 'chip'}
            aria-current={active ? 'page' : undefined}
          >
            {key} <span className="chip-count">{d.fixes}</span>
          </a>
        );
      })}
    </div>
  );
}

function StopList({
  stops,
  now,
}: {
  stops: StopEvent[];
  now: Date;
}): React.JSX.Element | null {
  if (stops.length === 0) {
    return null;
  }

  return (
    <section>
      <h2>
        Stops <span className="count">{stops.length}</span>
      </h2>
      <p className="caption">
        Both detectors, interleaved. A stop that began before this day or has not ended yet
        appears here too — the API windows on overlap, not containment, so an open stop comes
        back from every day after it.
      </p>
      <table>
        <thead>
          <tr>
            <th>Source</th>
            <th>Arrived</th>
            <th>Departed</th>
            <th>Duration</th>
            <th>Location</th>
          </tr>
        </thead>
        <tbody>
          {stops.map((s) => (
            <tr key={s.id}>
              <td>
                <span
                  className={
                    s.source === 'client'
                      ? 'freshness-dot freshness-dot-live'
                      : 'freshness-dot freshness-dot-recent'
                  }
                />
                {s.source}
              </td>
              <td className="stamp">{formatTimestamp(s.arrived_at)}</td>
              <td className="stamp">
                {s.departed_at === null ? (
                  <span className="open-stop">still open</span>
                ) : (
                  formatTimestamp(s.departed_at)
                )}
              </td>
              <td className="num">
                <Span duration={stopDuration(s, now)} />
              </td>
              <td className="coords">{formatCoords(s.lat, s.lon)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/**
 * The day's trips.
 *
 * No source column: every trip in the database is derived. The device reports
 * positions and stops, never trips — ADR-002 puts trip reconstruction entirely
 * on the server — so a column reading "derived" on every row would be noise.
 * The caption says it instead.
 */
function TripList({
  trips,
  now,
}: {
  trips: Trip[];
  now: Date;
}): React.JSX.Element | null {
  if (trips.length === 0) {
    return null;
  }

  return (
    <section>
      <h2>
        Trips <span className="count">{trips.length}</span>
      </h2>
      <p className="caption">
        Server-derived only — the device never reports trips. Distances come from the{' '}
        <strong>unfiltered</strong> position stream, so a low-accuracy fix that could not
        anchor a stop still contributes metres here. That is why very short trips appear:
        they are GPS scatter between two stops, not journeys. Deliberate, and pinned by a
        test — see ADR-012.
      </p>
      <table>
        <thead>
          <tr>
            <th>Started</th>
            <th>Ended</th>
            <th>Duration</th>
            <th>Distance</th>
          </tr>
        </thead>
        <tbody>
          {trips.map((t) => (
            <tr key={t.id}>
              <td className="stamp">{formatTimestamp(t.started_at)}</td>
              <td className="stamp">
                {t.ended_at === null ? (
                  <span className="open-stop">still running</span>
                ) : (
                  formatTimestamp(t.ended_at)
                )}
              </td>
              <td className="num">
                <Span duration={tripDuration(t, now)} />
              </td>
              <td className="num">{formatDistance(t.distance_m)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/**
 * A duration, marked when the span never closed.
 *
 * Shown at full size rather than hidden or greyed: an open stop or trip is a
 * known gap in the system, and a running total of 53 days is the clearest
 * statement of it. See the known gaps in CLAUDE.md.
 */
function Span({ duration }: { duration: { ms: number; open: boolean } }): React.JSX.Element {
  if (!duration.open) {
    return <span>{formatDuration(duration.ms)}</span>;
  }
  return (
    <span className="open-stop" title="Never closed — still counting">
      {formatDuration(duration.ms)} · open
    </span>
  );
}
