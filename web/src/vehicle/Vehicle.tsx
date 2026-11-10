import { lazy, Suspense, useMemo } from 'react';

import {
  useFleetLatest,
  useVehicleDays,
  useVehiclePositions,
  useVehicleStops,
} from '../api/queries';
import type { ActiveDay, StopEvent } from '../api/types';
import { formatTimestamp } from '../format';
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
import {
  browserTimeZone,
  dayKeyOf,
  dayWindow,
  formatDistance,
  pickDay,
  routeDistanceMeters,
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

  const fixes = useMemo(() => positions.data?.positions ?? [], [positions.data]);
  const stopList = useMemo(() => stops.data ?? [], [stops.data]);
  const distance = useMemo(() => routeDistanceMeters(fixes), [fixes]);

  const error = days.error ?? positions.error ?? stops.error;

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

      {error !== null && error !== undefined && (
        <p className="error" role="alert">
          {error.message}
        </p>
      )}

      {days.isPending ? (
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

          {positions.data?.truncated === true && (
            <p className="warn-banner" role="alert">
              This day held more than 5000 fixes, so the route below is cut short. A truncated
              route looks exactly like a vehicle that stopped reporting — it is not.
            </p>
          )}

          <Suspense fallback={<div className="map map-loading">Loading map…</div>}>
            <RouteMap positions={fixes} stops={stopList} />
          </Suspense>

          <p className="caption map-legend">
            <span className="freshness-dot freshness-dot-live" /> stop the device reported
            <span className="freshness-dot freshness-dot-recent legend-gap" /> stop the server
            derived. Where both appear a short distance apart, that gap is the disagreement the
            reconciliation screen measures.
          </p>

          <StopList stops={stopList} />

          {fixes.length === 0 && !positions.isPending && (
            <p className="empty">No fixes on this day.</p>
          )}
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
}: {
  stops: StopEvent[];
}): React.JSX.Element | null {
  if (stops.length === 0) {
    return null;
  }

  return (
    <section>
      <h2>
        Stops <span className="count">{stops.length}</span>
      </h2>
      <table>
        <thead>
          <tr>
            <th>Source</th>
            <th>Arrived</th>
            <th>Departed</th>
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
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
