// @vitest-environment jsdom
//
// ## What is deliberately not asserted here
//
// Recharts does not render in jsdom. ResponsiveContainer measures its parent,
// jsdom reports 0 x 0 for everything, and the container renders no SVG at all —
// verified with Recharts 3.11.3 under jsdom 31: the DOM is
// `<div class="recharts-responsive-container" ...><div style="width: 0px"></div></div>`
// and nothing inside it. So there are no bars, no axis ticks and no labels to
// assert on, and a test that looked for them would be failing for a reason
// unrelated to the code being wrong.
//
// Mocking getBoundingClientRect or stubbing the container to force a size
// would make such a test pass, and it would be testing the mock. The bars'
// numbers are pinned where they are actually computed, in histogram.test.ts;
// what is tested here is the chrome around the chart, which is real DOM.

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import type { MatchedStopPair, StopEvent } from '../api/types';
import { DeltaHistogram } from './DeltaHistogram';

afterEach(cleanup);

function pair(deltaSeconds: number): MatchedStopPair {
  return {
    delta_seconds: deltaSeconds,
    delta_meters: 0,
    client: {} as StopEvent,
    derived: {} as StopEvent,
  };
}

describe('DeltaHistogram', () => {
  it('says there is nothing to plot rather than drawing an empty frame', () => {
    // An axis with no bars reads as "the detectors never agreed", which is the
    // opposite of what no data means.
    render(<DeltaHistogram pairs={[]} />);

    expect(screen.getByText(/no matched pairs/i)).toBeDefined();
  });

  it('titles itself by what it measures', () => {
    render(<DeltaHistogram pairs={[pair(0), pair(70)]} />);

    expect(screen.getByRole('heading', { name: /Δt/ })).toBeDefined();
  });

  it('drops the empty-state message once there are pairs', () => {
    render(<DeltaHistogram pairs={[pair(0)]} />);

    expect(screen.queryAllByText(/no matched pairs/i)).toHaveLength(0);
  });

  it('says in words that the bars discard the direction the signed mean keeps', () => {
    // Pinned as a claim, not as wording: a reader who does not know the bars
    // are on |Δt| will read a 60–120 bar as the device being late, when half
    // of it may be the device being early. The regex is loose on purpose — the
    // sentence can be rewritten, the statement cannot be dropped.
    render(<DeltaHistogram pairs={[pair(-70)]} />);

    // getAllByText: the sentence may be split across elements, and more than
    // one match is fine — none is not.
    expect(screen.getAllByText(/sign|direction|absolute/i).length).toBeGreaterThan(0);
  });
});
