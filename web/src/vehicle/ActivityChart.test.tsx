// @vitest-environment jsdom
//
// Recharts renders no SVG under jsdom — see the long note in
// reconciliation/DeltaHistogram.test.tsx for why, and for why faking a size
// would only test the fake. The bars themselves are pinned in
// activity.test.ts, where they are computed. This file covers the chrome.

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import type { ActiveDay } from '../api/types';
import { ActivityChart } from './ActivityChart';

afterEach(cleanup);

/** A day as the server sends it: a naive local date wearing a Z. */
function activeDay(key: string, fixes: number): ActiveDay {
  return {
    day: `${key}T00:00:00Z`,
    fixes,
    first: `${key}T08:00:00Z`,
    last: `${key}T17:00:00Z`,
  };
}

describe('ActivityChart', () => {
  it('says there is nothing to plot rather than drawing an empty frame', () => {
    render(<ActivityChart days={[]} />);

    expect(screen.getByText(/no days/i)).toBeDefined();
  });

  it('titles itself by what it measures', () => {
    render(<ActivityChart days={[activeDay('2026-11-01', 138)]} />);

    expect(screen.getByRole('heading', { name: /activity/i })).toBeDefined();
  });

  it('drops the empty-state message once there is a day', () => {
    render(<ActivityChart days={[activeDay('2026-11-01', 138)]} />);

    expect(screen.queryAllByText(/no days/i)).toHaveLength(0);
  });

  it('says in words that the zero bars are inserted silence, not reported zeros', () => {
    // The whole point of the chart, and invisible without saying it: the days
    // endpoint returns only days that have fixes, so every zero bar here is an
    // absent row this code inserted. Pinned as a claim, not as wording.
    render(
      <ActivityChart days={[activeDay('2026-10-25', 412), activeDay('2026-10-21', 983)]} />,
    );

    // getAllByText: more than one match is fine, none is not.
    expect(screen.getAllByText(/silen|gap|did not report|no fixes/i).length).toBeGreaterThan(0);
  });

  it('renders a two-month range without falling over', () => {
    // 54 bars, 52 of them filled — the 2026-09-20 open-stop window. Thin, but
    // it is the one case where the fill loop runs long enough for an off-by-one
    // to become an infinite loop rather than a wrong bar.
    render(
      <ActivityChart days={[activeDay('2026-11-12', 42), activeDay('2026-09-20', 17)]} />,
    );

    expect(screen.getByRole('heading', { name: /activity/i })).toBeDefined();
  });
});
