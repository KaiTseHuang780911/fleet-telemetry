import { useMemo } from 'react';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';

import type { MatchedStopPair } from '../api/types';
import { deltaBuckets } from './histogram';

/**
 * Mirrors the custom properties in styles.css.
 *
 * Recharts hands these to SVG as *presentation attributes* (`fill="..."`,
 * `stroke="..."`), and a CSS custom property is not valid there — `var(--live)`
 * in an attribute renders nothing at all. So the few colours the chart needs
 * are literals here, and have to be kept in step with the stylesheet by hand.
 */
const BAR = '#35c46b'; /* --live */
const AXIS = '#8b97a6'; /* --muted */
const GRID = '#262f3a'; /* --line */
const PANEL = '#171d24'; /* --panel */

/**
 * How |Δt| is distributed across the matched pairs.
 *
 * The three means above this chart cannot express its shape. Measured
 * 2026-11-12 over 75 pairs: 71 agreed to the millisecond and 4 sat at
 * 69–120 s, which averages to 5.3 s and describes neither group. A histogram
 * cannot hide that; a mean can, and did.
 *
 * Takes the raw pairs rather than pre-computed buckets. It is the only consumer
 * of `deltaBuckets`, so a prop whose sole purpose is moving the call up one
 * level would buy nothing.
 */
export function DeltaHistogram({ pairs }: { pairs: readonly MatchedStopPair[] }): React.JSX.Element {
  // Memoised on the array identity, which is TanStack Query's cached one and
  // only changes when the query refetches.
  const buckets = useMemo(() => deltaBuckets(pairs), [pairs]);

  return (
    <section>
      <h2>
        |Δt| distribution <span className="count">{pairs.length}</span>
      </h2>
      <p className="caption">
        Bars are on the <strong>absolute</strong> delta, so the direction is discarded here: a
        bar at 60–120 mixes the device declaring the stop late with it declaring it early, and
        the signed mean above is what keeps that apart. Buckets are half-open, so a pair at
        exactly 5 s lands in 5–15. The first is one second wide on purpose — &ldquo;the two
        detectors agreed&rdquo; is a different finding from &ldquo;they nearly agreed&rdquo;.
      </p>

      {pairs.length === 0 ? (
        <p className="empty">No matched pairs to plot in this window.</p>
      ) : (
        /* The sized parent ResponsiveContainer measures. It fills its box
           rather than taking a pixel height, so the width follows the page. */
        <div className="chart">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={buckets} margin={{ top: 8, right: 8, bottom: 4, left: 0 }}>
              <CartesianGrid stroke={GRID} vertical={false} />
              <XAxis dataKey="label" stroke={AXIS} tickLine={false} fontSize={12} />
              {/* allowDecimals=false: the axis counts pairs, and a tick at 2.5
                  pairs is meaningless on a small corpus. */}
              <YAxis stroke={AXIS} tickLine={false} fontSize={12} allowDecimals={false} />
              {/* Recharts types the tooltip label as ReactNode rather than
                  string, so the unit is added by wrapping the label in a
                  fragment instead of interpolating it and casting. */}
              <Tooltip
                contentStyle={{ background: PANEL, border: `1px solid ${GRID}`, fontSize: 12 }}
                labelStyle={{ color: AXIS }}
                labelFormatter={(label: React.ReactNode) => <>|Δt| {label} s</>}
              />
              <Bar dataKey="count" name="pairs" fill={BAR} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      )}
    </section>
  );
}
