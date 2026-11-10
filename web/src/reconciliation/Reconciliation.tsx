import { useMemo, useState } from 'react';

import { useReconciliation, useReconciliationDetail } from '../api/queries';
import type { MatchedStopPair, StopEvent } from '../api/types';
import { formatCoords, formatTimestamp } from '../format';
import {
  byWorstAgreement,
  DEFAULT_WINDOW,
  formatDuration,
  formatSignedSeconds,
  signedMeanSeconds,
  stopDuration,
  WINDOW_LABELS,
  WINDOW_OPTIONS,
  windowFor,
  type WindowOption,
} from './stops';

/**
 * How well the two stop detectors agree.
 *
 * ADR-002 runs both: the phone decides it has stopped using its own dwell
 * detector, and the server derives stops independently from the raw position
 * stream. Neither is the authority. This screen is the evidence for how far
 * apart they are, which is the only thing that can tune either one — CLAUDE.md
 * lists the 90 s dwell and 50 m radius as untuned guesses.
 */
export function Reconciliation(): React.JSX.Element {
  const [option, setOption] = useState<WindowOption>(DEFAULT_WINDOW);

  // Memoised on the selection, not recomputed per render. windowFor ends the
  // window at `new Date()`, so an unmemoised call would produce a new `to` on
  // every render, which is a new query key, which is a new fetch, which
  // re-renders. A quiet infinite loop.
  const timeWindow = useMemo(() => windowFor(option, new Date()), [option]);

  const summary = useReconciliation(timeWindow);
  const detail = useReconciliationDetail(timeWindow);

  const matched = useMemo(
    () => [...(detail.data?.matched ?? [])].sort(byWorstAgreement),
    [detail.data],
  );
  const signedMean = useMemo(() => signedMeanSeconds(matched), [matched]);

  const error = summary.error ?? detail.error;

  return (
    <>
      <header>
        <h1>Reconciliation</h1>
        <p className="subtitle">
          The device and the server detect stops independently. These are the ones they agreed
          on, and the ones only one of them saw.
        </p>
      </header>

      <div className="window-picker" role="group" aria-label="Time window">
        {WINDOW_OPTIONS.map((value) => (
          <button
            key={value}
            type="button"
            className={value === option ? 'chip chip-active' : 'chip'}
            aria-pressed={value === option}
            onClick={() => {
              setOption(value);
            }}
          >
            {WINDOW_LABELS[value]}
          </button>
        ))}
      </div>

      {error !== null && error !== undefined && (
        <p className="error" role="alert">
          {error.message}
        </p>
      )}

      {summary.data !== undefined && (
        <>
          <div className="cards">
            <Card label="Client stops" value={summary.data.client_stops} />
            <Card label="Derived stops" value={summary.data.derived_stops} />
            <Card label="Matched" value={summary.data.matched} accent="good" />
            <Card label="Client only" value={summary.data.client_only} accent="warn" />
            <Card label="Derived only" value={summary.data.derived_only} accent="warn" />
            <Card
              label="Mean |Δt|"
              value={`${summary.data.mean_delta_seconds.toFixed(1)}s`}
            />
            <Card
              label="Mean Δdistance"
              value={`${summary.data.mean_delta_meters.toFixed(1)}m`}
            />
            <Card
              label="Mean signed Δt"
              value={signedMean === null ? '—' : formatSignedSeconds(signedMean)}
            />
          </div>

          <p className="note">
            {/* The distinction the signed mean exists to draw. Without it a
                large mean |Δt| is ambiguous between scatter and bias, and only
                one of those is a miscalibrated threshold. */}
            Mean <strong>|Δt|</strong> is how far apart the two detectors are; the{' '}
            <strong>signed</strong> mean is whether they are apart in a consistent direction.
            Positive means the device declared the stop later than the server derived it. A
            signed mean near zero with a large |Δt| is scatter; a signed mean close to |Δt| is
            systematic, and points at a threshold rather than at noisy data.
          </p>
        </>
      )}

      {detail.data?.truncated === true && (
        <p className="warn-banner" role="alert">
          The server capped this response at 1000 rows, so the tables below are incomplete and
          do not add up to the counts above. Narrow the window.
        </p>
      )}

      {detail.isPending ? (
        <p className="empty">Loading…</p>
      ) : (
        detail.data !== undefined && (
          <>
            <MatchedTable pairs={matched} />
            <UnmatchedTable
              title="Client only"
              caption="The device reported these; the server never derived them."
              stops={detail.data.client_only}
            />
            <UnmatchedTable
              title="Derived only"
              caption="The server derived these from the position stream; the device never reported them. They cluster on the days with holes in the position stream."
              stops={detail.data.derived_only}
            />
          </>
        )
      )}
    </>
  );
}

function Card({
  label,
  value,
  accent,
}: {
  label: string;
  value: number | string;
  accent?: 'good' | 'warn';
}): React.JSX.Element {
  return (
    <div className={accent === undefined ? 'card' : `card card-${accent}`}>
      <div className="card-value">{value}</div>
      <div className="card-label">{label}</div>
    </div>
  );
}

function MatchedTable({ pairs }: { pairs: MatchedStopPair[] }): React.JSX.Element {
  const now = new Date();

  return (
    <section>
      <h2>
        Matched <span className="count">{pairs.length}</span>
      </h2>
      <p className="caption">
        Sorted by worst agreement first — a table sorted by time buries the disagreements, which
        are the only interesting rows.
      </p>

      {pairs.length === 0 ? (
        <p className="empty">No matched pairs in this window.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Δt</th>
              <th>Δdistance</th>
              <th>Client arrived</th>
              <th>Derived arrived</th>
              <th>Client duration</th>
              <th>Derived duration</th>
            </tr>
          </thead>
          <tbody>
            {pairs.map((pair) => (
              <tr key={`${pair.client.id}-${pair.derived.id}`}>
                <td className="num">{formatSignedSeconds(pair.delta_seconds)}</td>
                <td className="num">{pair.delta_meters.toFixed(1)}m</td>
                <td className="stamp">{formatTimestamp(pair.client.arrived_at)}</td>
                <td className="stamp">{formatTimestamp(pair.derived.arrived_at)}</td>
                <td>
                  <Duration stop={pair.client} now={now} />
                </td>
                <td>
                  <Duration stop={pair.derived} now={now} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function UnmatchedTable({
  title,
  caption,
  stops,
}: {
  title: string;
  caption: string;
  stops: StopEvent[];
}): React.JSX.Element {
  const now = new Date();

  return (
    <section>
      <h2>
        {title} <span className="count">{stops.length}</span>
      </h2>
      <p className="caption">{caption}</p>

      {stops.length === 0 ? (
        <p className="empty">None in this window.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Arrived</th>
              <th>Duration</th>
              <th>Position</th>
            </tr>
          </thead>
          <tbody>
            {stops.map((stop) => (
              <tr key={stop.id}>
                <td className="stamp">{formatTimestamp(stop.arrived_at)}</td>
                <td>
                  <Duration stop={stop} now={now} />
                </td>
                <td className="coords">{formatCoords(stop.lat, stop.lon)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

/**
 * A stop's duration, marked when the stop never closed.
 *
 * An open stop is not a rendering edge case, it is a known unhandled bug being
 * made visible: a stop the vehicle arrives at and never leaves stays open
 * forever and nothing notices, and because an open stop overlaps every later
 * window it comes back from every query. The duration is shown at full size
 * precisely so a 53-day "stop" looks as wrong as it is.
 */
function Duration({ stop, now }: { stop: StopEvent; now: Date }): React.JSX.Element {
  const { ms, open } = stopDuration(stop, now);

  if (!open) {
    return <span>{formatDuration(ms)}</span>;
  }
  return (
    <span className="open-stop" title="Never closed — the server has no departure for this stop">
      {formatDuration(ms)} · open
    </span>
  );
}
