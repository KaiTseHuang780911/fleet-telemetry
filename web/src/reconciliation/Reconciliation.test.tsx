// @vitest-environment jsdom
//
// Only the component tests need a DOM. The default environment stays `node`
// so the pure tests, which are most of them, do not pay for jsdom's startup.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ReconciliationDetail, ReconciliationSummary, StopEvent } from '../api/types';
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
});
