// @vitest-environment jsdom
//
// Only the component tests need a DOM. The default environment stays `node`
// so the pure tests, which are most of them, do not pay for jsdom's startup.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type {
  MatchedStopPair,
  ReconciliationDetail,
  ReconciliationSummary,
  StopEvent,
} from '../api/types';
import { Reconciliation } from './Reconciliation';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function stop(id: string, arrivedAt: string, departedAt: string | null): StopEvent {
  return {
    id,
    vehicle_id: 'v-1',
    trip_id: null,
    source: 'client',
    arrived_at: arrivedAt,
    departed_at: departedAt,
    lat: 49.05915,
    lon: -122.7809,
  };
}

const SUMMARY: ReconciliationSummary = {
  client_stops: 86,
  derived_stops: 91,
  matched: 68,
  client_only: 18,
  derived_only: 23,
  mean_delta_seconds: 21.4,
  mean_delta_meters: 18.4,
};

const EMPTY_DETAIL: ReconciliationDetail = {
  matched: [],
  client_only: [],
  derived_only: [],
  truncated: false,
};

/** Renders the screen against stubbed responses, and hands back the fetch spy. */
function renderScreen(
  detail: ReconciliationDetail,
  summary: ReconciliationSummary = SUMMARY,
): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn((input: unknown) => {
    const url = String(input);
    const body = url.includes('/reconciliation/matches') ? detail : summary;
    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
  });
  vi.stubGlobal('fetch', fetchMock);

  // retry: false so a deliberate failure surfaces immediately instead of
  // taking three timeouts to reach the assertion.
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

  render(
    <QueryClientProvider client={client}>
      <Reconciliation />
    </QueryClientProvider>,
  );
  return fetchMock;
}

/** A matched pair whose two stops are real but uninteresting. */
function matchedPair(id: string, deltaSeconds: number): MatchedStopPair {
  return {
    delta_seconds: deltaSeconds,
    delta_meters: 0,
    client: stop(`c-${id}`, '2026-10-01T00:00:00Z', '2026-10-01T00:10:00Z'),
    derived: stop(`d-${id}`, '2026-10-01T00:00:00Z', '2026-10-01T00:10:00Z'),
  };
}

/**
 * The value shown on the card carrying this label.
 *
 * Reads the card's own text and strips the label, rather than reaching for a
 * class name — the markup can be rearranged, the pairing of label and value
 * cannot.
 */
function cardValue(label: string): string {
  const card = screen.getByText(label).parentElement;
  if (card === null) {
    throw new Error(`card "${label}" has no container`);
  }
  return (card.textContent ?? '').replace(label, '').trim();
}

/** The whole screen as one whitespace-normalised string. */
function screenText(): string {
  return (document.body.textContent ?? '').replace(/\s+/g, ' ');
}

function sectionFor(name: RegExp): HTMLElement {
  const heading = screen.getByRole('heading', { name });
  const section = heading.closest('section');
  if (section === null) {
    throw new Error(`heading ${String(name)} is not inside a section`);
  }
  return section;
}

describe('Reconciliation', () => {
  it('defaults to all history rather than the API default of 24 hours', async () => {
    // A 24-hour default shows an empty screen whenever the phone did not
    // report that day, which looks exactly like reconciliation being broken.
    const fetchMock = renderScreen(EMPTY_DETAIL);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalled();
    });
    const urls = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(urls.every((u) => u.includes('from=1970-01-01'))).toBe(true);
  });

  it('shows the headline counts from the summary endpoint', async () => {
    renderScreen(EMPTY_DETAIL);

    expect(await screen.findByText('68')).toBeDefined();
    expect(screen.getByText('18')).toBeDefined();
    expect(screen.getByText('23')).toBeDefined();
    expect(screen.getByText('21.4s')).toBeDefined();
  });

  it('renders an unclosed stop as open, at its real length', async () => {
    // The bug this screen exists to expose. Three stops are open in live data
    // as of 2026-11-10, the oldest arriving 2026-09-20; each comes back from
    // every query, because an open stop overlaps every later window. The
    // duration must not be rounded away or hidden.
    renderScreen({
      ...EMPTY_DETAIL,
      client_only: [stop('s-open', '2026-09-20T20:27:06.045-07:00', null)],
    });

    const open = await screen.findByText(/· open$/);
    expect(open.textContent).toMatch(/^\d+d \d+h · open$/);
  });

  it('warns when the server truncated the detail, because the tables stop adding up', async () => {
    renderScreen({ ...EMPTY_DETAIL, truncated: true });

    const banner = await screen.findByRole('alert');
    expect(banner.textContent).toMatch(/capped this response at 1000 rows/);
  });

  it('does not warn when nothing was truncated', async () => {
    renderScreen(EMPTY_DETAIL);

    await screen.findByText('68');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('sorts matched pairs worst agreement first, not by time', async () => {
    renderScreen({
      ...EMPTY_DETAIL,
      matched: [
        { delta_seconds: 5, delta_meters: 2, client: stop('c1', '2026-10-01T00:00:00Z', '2026-10-01T00:10:00Z'), derived: stop('d1', '2026-10-01T00:00:05Z', '2026-10-01T00:10:00Z') },
        { delta_seconds: -120, delta_meters: 48.4, client: stop('c2', '2026-10-02T00:00:00Z', '2026-10-02T00:10:00Z'), derived: stop('d2', '2026-10-02T00:02:00Z', '2026-10-02T00:10:00Z') },
        { delta_seconds: 21, delta_meters: 18.4, client: stop('c3', '2026-10-03T00:00:00Z', '2026-10-03T00:10:00Z'), derived: stop('d3', '2026-10-03T00:00:21Z', '2026-10-03T00:10:00Z') },
      ],
      truncated: false,
    });

    await screen.findByText('-120s');
    const rows = within(sectionFor(/^Matched/)).getAllByRole('row').slice(1);
    const deltas = rows.map((row) => within(row).getAllByRole('cell')[0]?.textContent);
    expect(deltas).toEqual(['-120s', '+21s', '+5s']);
  });

  it('refetches a narrower window when a chip is clicked', async () => {
    const fetchMock = renderScreen(EMPTY_DETAIL);
    await screen.findByText('68');

    fireEvent.click(screen.getByRole('button', { name: '24 hours' }));

    await waitFor(() => {
      const urls = fetchMock.mock.calls.map((call) => String(call[0]));
      expect(urls.some((u) => !u.includes('from=1970-01-01'))).toBe(true);
    });
  });
  it('counts the pairs that agree exactly, which no mean can express', async () => {
    // 71 of 75 agreeing to the millisecond is a different system from 75 pairs
    // averaging 5.3 s, and the means cannot tell the two apart. Note this is
    // strictly delta_seconds === 0, not "under a second".
    renderScreen(
      {
        ...EMPTY_DETAIL,
        matched: [
          matchedPair('1', 0),
          matchedPair('2', 0),
          matchedPair('3', 0),
          matchedPair('4', 70),
        ],
      },
      { ...SUMMARY, matched: 4, mean_delta_seconds: 17.5 },
    );

    expect(await screen.findByText('Exact agreement')).toBeDefined();
    expect(cardValue('Exact agreement')).toMatch(/^3 of 4$/);
  });

  it('reports the median alongside the mean, which describes neither group', async () => {
    // Three pairs at zero and one at 70 s: the median says the detectors agree,
    // the mean says they are 17.5 s apart, and only the median describes the
    // distribution. This is the contrast the slice exists for.
    renderScreen(
      {
        ...EMPTY_DETAIL,
        matched: [
          matchedPair('1', 0),
          matchedPair('2', 0),
          matchedPair('3', 0),
          matchedPair('4', 70),
        ],
      },
      { ...SUMMARY, matched: 4, mean_delta_seconds: 17.5 },
    );

    expect(await screen.findByText('Median |Δt|')).toBeDefined();
    // Either "0s" or "0.0s" — the formatting is not the point, the zero is.
    expect(cardValue('Median |Δt|')).toMatch(/^0(\.0)?s$/);
    expect(cardValue('Mean |Δt|')).toBe('17.5s');
  });

  it('shows a dash, not a zero, for the median when there are no pairs', async () => {
    // A zero median on an empty window reads as perfect agreement. The signed
    // mean card already does this.
    renderScreen(EMPTY_DETAIL);

    expect(await screen.findByText('Median |Δt|')).toBeDefined();
    expect(cardValue('Median |Δt|')).toBe('—');
  });

  it('no longer claims the two means agreeing points at a threshold', async () => {
    // A decision record in a test. The sentence was true when written and is
    // now false: with 71 of 75 pairs at exactly zero, mean signed == mean abs
    // means every *outlier* points one way, not that all pairs are offset.
    // Restoring the old wording must fail loudly.
    renderScreen({ ...EMPTY_DETAIL, matched: [matchedPair('1', 0)] }, { ...SUMMARY, matched: 1 });

    // Anchored on a card that exists today, so this fails on the copy rather
    // than on the new cards not being there yet.
    await screen.findByText('Mean |Δt|');
    const text = screenText();

    expect(text).not.toContain(
      'systematic, and points at a threshold rather than at noisy data',
    );
    expect(text).toMatch(/outlier/i);
  });

  it('puts the Δt histogram on the screen', async () => {
    // Only that it is mounted and titled. Recharts draws no SVG in jsdom, so
    // the bars are pinned in histogram.test.ts instead — see the note at the
    // top of DeltaHistogram.test.tsx.
    renderScreen({ ...EMPTY_DETAIL, matched: [matchedPair('1', 0)] }, { ...SUMMARY, matched: 1 });

    expect(await screen.findByRole('heading', { name: /Δt/ })).toBeDefined();
  });
});
