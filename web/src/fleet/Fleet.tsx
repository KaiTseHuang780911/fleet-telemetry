import { useFleetLatest } from '../api/queries';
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
import {
  declaredSilenceTitle,
  motionOf,
  needsReview,
  needsReviewTitle,
  silenceIsDeclared,
  statusLabel,
} from './status';

/**
 * The fleet board: every vehicle and where it last was.
 *
 * Deliberately the dullest possible first screen. Its job in slice 3a is to
 * prove the whole path works — Vite proxy, fetch wrapper, hand-written types,
 * polling — with nothing else in the frame that could be the thing that broke.
 * The map and the charts come later, once this is known good.
 */
export function Fleet(): React.JSX.Element {
  const { data, error, isPending, isFetching, dataUpdatedAt } = useFleetLatest();

  return (
    <>
      <header>
        <h1>Fleet</h1>
        <p className="subtitle">
          {isPending
            ? 'Loading…'
            : `${data?.length ?? 0} vehicle${data?.length === 1 ? '' : 's'} · updated ${formatAge(
                new Date(dataUpdatedAt).toISOString(),
                new Date(),
              )}`}
          {/* A visible marker for an in-flight poll. Without it, a board that
              has quietly stopped refreshing looks identical to one where
              nothing has changed. */}
          {isFetching && <span className="pulse" aria-label="refreshing" />}
        </p>
      </header>

      {error !== null && (
        <p className="error" role="alert">
          {error.message}
        </p>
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
        <p>
          Status is what the worker declared, not what the data implies. A worker in{' '}
          <strong>privacy</strong> has switched location reporting off themselves, so their row
          goes quiet on purpose and is not marked stale — that distinction is the whole point of
          ADR-014. An em dash means they have never declared anything.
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
          <th>Status</th>
          <th>Last fix</th>
          <th>Position</th>
          <th>Speed</th>
          <th>Accuracy</th>
          <th>Battery</th>
          {/* "Moving", not "Motion": the old column showed the device's own
              coarse label, this one answers a yes/no the server decided. */}
          <th>Moving</th>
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

/**
 * Whether the vehicle is moving, from the server's reading of the position
 * stream — ADR-014 §5.
 *
 * Four outcomes, not two, because "stationary" hides the difference between a
 * vehicle parked ten minutes ago and one that has not moved for longer than the
 * server looks back. The first is a worker on a job; the second is the shape
 * that ADR-014 §6's backstop exists to close.
 */
function MotionCell({ vehicle, now }: { vehicle: FleetVehicle; now: Date }): React.JSX.Element {
  const motion = motionOf(vehicle);

  switch (motion.kind) {
    case 'moving':
      return <td className="moving">moving</td>;
    case 'still':
      return (
        <td className="still">
          still <span className="still-since">{formatAge(motion.since, now)}</span>
        </td>
      );
    case 'long-still':
      // Deliberately not a duration. The server stops looking at its horizon,
      // so any number here would be invented — and this is precisely the row a
      // dispatcher must not be given false precision about.
      return (
        <td className="still" title="No movement within the window the server looks back over.">
          still, a while
        </td>
      );
    case 'unknown':
      // Unreachable from VehicleRow, which renders the "no fixes yet" span
      // instead, but motionOf is a total function and this keeps it one.
      return <td className="never">unknown</td>;
  }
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

  // Declared silence, slice 7c. The dot and the age keep their fault styling
  // for every other row; this is the one case where the quiet is accounted for,
  // so the alarm comes off and the Status column carries the explanation.
  const declared = silenceIsDeclared(vehicle.worker_status);
  const label = statusLabel(vehicle.worker_status);
  const declaredAge = formatAge(vehicle.worker_status_at, now);
  const title = declared ? declaredSilenceTitle(label, declaredAge) : freshness;

  // The backstop ended this shift, not the worker, so a person has to confirm it.
  const review = needsReview(vehicle.worker_status, vehicle.worker_status_source);

  return (
    <tr data-testid={`vehicle-row-${vehicle.id}`}>
      <td>
        {/* The ring is a shape, not a fifth hue. The critique of this screen
            found its palette already carrying two meanings per colour and two
            colour-only encodings, so declared silence is distinguished by being
            hollow — which still reads in greyscale. */}
        <span
          className={declared ? 'freshness-dot freshness-dot-declared' : `freshness-dot freshness-dot-${freshness}`}
          title={title}
        />
        {/* A link, not a row click handler: the vehicle screen has a real URL,
            so this should be copyable and middle-clickable like any link. */}
        <a className="label" href={hrefFor({ name: 'vehicle', vehicleId: vehicle.id, day: null })}>
          {vehicle.label}
        </a>
      </td>
      {/* `== null` catches undefined too — an API older than this dashboard
          omits the key rather than sending null. See statusLabel. */}
      <td
        className={vehicle.worker_status == null ? 'status status-none' : 'status'}
        title={review ? needsReviewTitle(declaredAge) : undefined}
      >
        {label}
        {/* The "as of" only where it changes the reading. A worker who declared
            privacy two minutes ago and one who declared it three days ago are
            different situations and the word alone cannot tell them apart. */}
        {declared && <span className="status-since"> {declaredAge}</span>}
        {/* Slice 7e. The row looks identical to a worker who pressed off-shift
            themselves, and it is not the same fact: this one is the server
            saying it stopped seeing them. A dispatcher deciding whether to
            phone someone needs that, and a timesheet must never bill the
            second as the first. */}
        {review && (
          <span className="status-review" title={needsReviewTitle(declaredAge)}>
            {' '}
            needs review
          </span>
        )}
      </td>
      <td
        className={declared ? 'age age-declared' : `age age-${freshness}`}
        title={declared ? title : undefined}
      >
        {formatAge(vehicle.last_reported_at, now)}
      </td>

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
          {/* The server's answer, not the device's. This cell used to render
              `latest.motion_state`, which ADR-014 §5 forbids anything from
              depending on: its thresholds are 0.5 and 2.5 m/s against the
              server's 1.0, so a fix at 0.7 m/s is "walking" there and
              stationary here. A dispatcher reading the cell was depending on
              it. The column still exists; the source changed. */}
          <MotionCell vehicle={vehicle} now={now} />
        </>
      )}
    </tr>
  );
}
