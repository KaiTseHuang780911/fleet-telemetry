import { useFleetLatest } from '../api/queries';
import { Failure } from '../Failure';
import { hrefFor } from '../routes';
import type { FleetVehicle } from '../api/types';
import {
  formatAccuracy,
  formatAge,
  formatBattery,
  formatCoords,
  formatSpeed,
  freshnessOf,
} from '../format';

/**
 * The fleet board: every vehicle and where it last was.
 *
 * Deliberately the dullest possible first screen. Its job in slice 3a is to
 * prove the whole path works — Vite proxy, fetch wrapper, hand-written types,
 * polling — with nothing else in the frame that could be the thing that broke.
 * The map and the charts come later, once this is known good.
 */
export function Fleet(): React.JSX.Element {
  const { data, error, isPending, isFetching, dataUpdatedAt, refetch } = useFleetLatest();

  // Whether a response has ever landed, which is not the same as whether one
  // is in flight. `dataUpdatedAt` is 0 until the first success, and formatting
  // that as a timestamp dates the board to the Unix epoch — the subtitle read
  // "0 vehicles · updated 56 years ago" on a failed first load, which is a
  // confident statement about a fleet the server never described.
  const loaded = dataUpdatedAt !== 0;
  const count = data?.length ?? 0;

  return (
    <>
      <header>
        <h1>Fleet</h1>
        <p className="subtitle">
          {loaded
            ? `${count} vehicle${count === 1 ? '' : 's'} · updated ${formatAge(
                new Date(dataUpdatedAt).toISOString(),
                new Date(),
              )}`
            : isPending
              ? 'Loading…'
              : 'Never loaded'}
          {/* A visible marker for an in-flight poll. Without it, a board that
              has quietly stopped refreshing looks identical to one where
              nothing has changed. */}
          {isFetching && <span className="pulse" aria-label="refreshing" />}
        </p>
      </header>

      {/* Rendered alongside the table rather than instead of it when a poll
          fails after a good load: the rows on screen are real, they are just
          as old as the subtitle says. On a failed *first* load there is no
          table, and this is the whole screen. */}
      {error !== null && (
        <Failure
          what={loaded ? 'a fresher fleet board' : 'the fleet board'}
          error={error}
          onRetry={() => {
            void refetch();
          }}
          retrying={isFetching}
        />
      )}

      {!isPending && data !== undefined && data.length === 0 && (
        <p className="empty">
          No vehicles registered yet. A device registers itself the first time it uploads.
        </p>
      )}

      {data !== undefined && data.length > 0 && <FleetTable vehicles={data} />}

      <footer>
        <p>
          Positions come from the device&rsquo;s own outbox, which drains every 30 seconds, so a
          fix can be a minute old before it reaches this page. Polled every 15 s — ADR-009.
        </p>
      </footer>
    </>
  );
}

function FleetTable({ vehicles }: { vehicles: FleetVehicle[] }): React.JSX.Element {
  // One clock for the whole render, so every row's age is measured from the
  // same instant rather than drifting across the loop.
  const now = new Date();

  return (
    <table>
      <thead>
        <tr>
          <th>Vehicle</th>
          <th>Last fix</th>
          <th>Position</th>
          <th>Speed</th>
          <th>Accuracy</th>
          <th>Battery</th>
          <th>Motion</th>
        </tr>
      </thead>
      <tbody>
        {vehicles.map((v) => (
          <VehicleRow key={v.id} vehicle={v} now={now} />
        ))}
      </tbody>
    </table>
  );
}

function VehicleRow({
  vehicle,
  now,
}: {
  vehicle: FleetVehicle;
  now: Date;
}): React.JSX.Element {
  const freshness = freshnessOf(vehicle.last_reported_at, now);
  const latest = vehicle.latest;

  return (
    <tr data-testid={`vehicle-row-${vehicle.id}`}>
      <td>
        <span className={`freshness-dot freshness-dot-${freshness}`} title={freshness} />
        {/* A link, not a row click handler: the vehicle screen has a real URL,
            so this should be copyable and middle-clickable like any link. */}
        <a className="label" href={hrefFor({ name: 'vehicle', vehicleId: vehicle.id, day: null })}>
          {vehicle.label}
        </a>
      </td>
      <td className={`age age-${freshness}`}>{formatAge(vehicle.last_reported_at, now)}</td>

      {/* A registered device that has never uploaded is a real state, not an
          error — the row exists so it is visible rather than absent. */}
      {latest === null ? (
        <td colSpan={5} className="never">
          no fixes yet
        </td>
      ) : (
        <>
          <td className="coords">{formatCoords(latest.lat, latest.lon)}</td>
          <td>{formatSpeed(latest.speed_mps)}</td>
          <td>{formatAccuracy(latest.accuracy_m)}</td>
          <td>{formatBattery(latest.battery_pct)}</td>
          <td>{latest.motion_state ?? '—'}</td>
        </>
      )}
    </tr>
  );
}
