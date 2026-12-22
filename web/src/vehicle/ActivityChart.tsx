import { useMemo } from 'react';
import { Bar, BarChart, CartesianGrid, Cell, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';

import type { ActiveDay } from '../api/types';
import { dayBars } from './activity';

/**
 * Mirrors the custom properties in styles.css.
 *
 * Recharts hands these to SVG as presentation attributes (`fill="..."`), where
 * a CSS custom property is not valid — `var(--live)` in an attribute renders
 * nothing. So they are literals here, kept in step with the stylesheet by hand.
 */
const REPORTED = '#35c46b'; /* --live */
const SILENT = '#5a6675'; /* --silent, the same grey the fleet board uses for a
                             device that has never reported */
const AXIS = '#8b97a6'; /* --muted */
const GRID = '#262f3a'; /* --line */
const PANEL = '#171d24'; /* --panel */
const TEXT = '#e4e9ef'; /* --text */

/**
 * Fixes per calendar day, with the silent days drawn in.
 *
 * `GET /v1/vehicles/{id}/days` returns only days that *have* fixes, so a day
 * the phone spent silent is an absent row rather than a zero. Plotted straight,
 * silence renders as nothing and reads as the end of the data — which is the
 * exact failure this chart is meant to expose. `dayBars` inserts the missing
 * days; the grey bars are those insertions.
 *
 * Takes the raw day list rather than pre-computed bars: it is the only consumer
 * of `dayBars`, so lifting the call into the screen would buy nothing.
 */
export function ActivityChart({ days }: { days: readonly ActiveDay[] }): React.JSX.Element {
  // Memoised on the array identity, which is TanStack Query's cached one and
  // only changes when the query refetches.
  const bars = useMemo(() => dayBars(days), [days]);

  return (
    <section>
      <h2>
        Daily activity <span className="count">{bars.length}</span>
      </h2>
      <p className="caption">
        One bar per calendar day, oldest first. The days endpoint only returns days that have
        fixes, so every grey bar is a day inserted here with no row of its own:{' '}
        <strong>silence</strong>, not a reported zero. A day that reported once and a day that
        never reported are both a sliver at this scale, and they mean opposite things.
      </p>

      {bars.length === 0 ? (
        <p className="empty">No days with fixes for this vehicle.</p>
      ) : (
        /* The sized parent ResponsiveContainer measures. */
        <div className="chart">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={bars} margin={{ top: 8, right: 8, bottom: 4, left: 0 }}>
              <CartesianGrid stroke={GRID} vertical={false} />
              {/* preserveStartEnd: a two-month window is 54 bars, and 54 date
                  labels overlap into a grey smear. Recharts drops ticks it
                  cannot fit but always keeps the first and last. */}
              <XAxis
                dataKey="key"
                stroke={AXIS}
                tickLine={false}
                fontSize={12}
                interval="preserveStartEnd"
                tickFormatter={(key: string) => key.slice(5)}
              />
              <YAxis stroke={AXIS} tickLine={false} fontSize={12} allowDecimals={false} />
              {/* itemStyle is not optional here, unlike on the Δt histogram.
                  Recharts colours a tooltip's value from the series' own
                  `fill`, and this Bar has none — the colours are per-Cell, so
                  silent days can be grey. With no fill to read it falls back
                  to black, which on this panel is 1.24:1 and invisible. */}
              <Tooltip
                contentStyle={{ background: PANEL, border: `1px solid ${GRID}`, fontSize: 12 }}
                labelStyle={{ color: AXIS }}
                itemStyle={{ color: TEXT }}
              />
              {/* One Cell per bar is how Recharts colours bars individually —
                  `fill` on the Bar applies to all of them. */}
              <Bar dataKey="fixes" name="fixes">
                {bars.map((bar) => (
                  <Cell key={bar.key} fill={bar.filled ? SILENT : REPORTED} />
                ))}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </div>
      )}
    </section>
  );
}
