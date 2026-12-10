// @vitest-environment jsdom
//
// The Suspense boundary around the lazily-loaded activity chart. Separate file
// for the same reason as reconciliation/Reconciliation.suspense.test.tsx: the
// chart is mocked here with a component that never resolves, which the rest of
// Vehicle.test.tsx would hang on. RouteMap is mocked flat in both files — it
// needs a WebGL context jsdom does not have.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen } from '@testing-library/react';
import { use } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ActiveDay } from '../api/types';
import { Vehicle } from './Vehicle';

vi.mock('./RouteMap', () => ({
  RouteMap: (): React.JSX.Element => <div data-testid="route-map" />,
}));

vi.mock('./ActivityChart', () => {
  const never = new Promise<never>(() => {
    /* deliberately never settles */
  });

  return {
    ActivityChart: (): React.JSX.Element => {
      use(never);
      return <div data-testid="activity-chart" />;
    },
  };
});

const VEHICLE_ID = 'd499c7b6-ecb3-44cb-8099-736204abbd04';

const DAYS: ActiveDay[] = [
  { day: '2026-11-01T00:00:00Z', fixes: 138, first: '2026-11-01T08:00:00Z', last: '2026-11-01T17:00:00Z' },
];

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/**
 * One macrotask inside `act`: enough for fetch -> Response.json() -> the query
 * cache -> a re-render.
 *
 * Flushed by hand rather than with waitFor, because waitFor runs its own
 * synchronous act and a component suspending inside one of those warns.
 */
async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  });
}

describe('Vehicle, while the activity chart is still arriving', () => {
  it('renders a loading placeholder rather than a hole or a crash', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: unknown) => {
        const url = String(input);
        let body: unknown = [];
        if (url.includes('/fleet/latest')) {
          body = [
            {
              id: VEHICLE_ID,
              external_id: 'device-01a10449',
              label: 'device-01a10449',
              created_at: '2026-09-16T00:00:00Z',
              last_reported_at: '2026-11-01T02:58:04-07:00',
              latest: null,
            },
          ];
        } else if (url.includes('/days')) {
          body = DAYS;
        } else if (url.includes('/positions')) {
          body = { positions: [], truncated: false };
        }
        return Promise.resolve(
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
      }),
    );

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    // The first render is still pending, so nothing suspends inside render()'s
    // own synchronous act — the chart only mounts once the day list arrives,
    // which happens inside flush()'s awaited one.
    render(
      <QueryClientProvider client={client}>
        <Vehicle vehicleId={VEHICLE_ID} day={null} />
      </QueryClientProvider>,
    );
    // Three rounds: the fleet label and the day list, then the day's own three
    // queries, then the render that mounts the chart.
    await flush();
    await flush();
    await flush();

    // The day picker only renders once the day list has resolved, so the
    // screen is past its own "Loading…" by here.
    expect(screen.getByRole('group', { name: 'Day' })).toBeDefined();
    // And the map has arrived, so its own "Loading map…" fallback is gone and
    // cannot be what the next assertion matches.
    expect(screen.getByTestId('route-map')).toBeDefined();
    expect(screen.getAllByText(/loading/i).length).toBeGreaterThan(0);
    expect(screen.queryByTestId('activity-chart')).toBeNull();
  });
});
