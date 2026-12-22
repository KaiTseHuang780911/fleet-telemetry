// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ActiveDay, Position, StopEvent, Trip } from '../api/types';
import { formatTimestamp } from '../format';
import { dayWindow } from './route';
import { Vehicle } from './Vehicle';

// MapLibre needs a WebGL context that jsdom does not have, and its rendering
// is not what these tests are about. Stubbing the component keeps the subject
// the screen's own logic: which day is chosen, what is fetched for it, and
// what is shown around the map.
vi.mock('./RouteMap', () => ({
  RouteMap: ({ positions, stops }: { positions: Position[]; stops: StopEvent[] }) => (
    <div data-testid="route-map" data-fixes={positions.length} data-stops={stops.length} />
  ),
}));

const VEHICLE_ID = 'd499c7b6-ecb3-44cb-8099-736204abbd04';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function day(key: string, fixes: number): ActiveDay {
  // The server sends a naive local date stamped with a Z it has not earned —
  // see dayKeyOf. The fixtures reproduce that exactly.
  return { day: `${key}T00:00:00Z`, fixes, first: `${key}T08:00:00Z`, last: `${key}T17:00:00Z` };
}

function stop(id: string, arrived: string, departed: string | null, source: 'client' | 'derived'): StopEvent {
  return {
    id,
    vehicle_id: VEHICLE_ID,
    trip_id: null,
    source,
    arrived_at: arrived,
    departed_at: departed,
    lat: 49.05915,
    lon: -122.7809,
  };
}

function trip(id: string, started: string, ended: string | null, distanceM: number): Trip {
  return {
    id,
    vehicle_id: VEHICLE_ID,
    source: 'derived',
    started_at: started,
    ended_at: ended,
    distance_m: distanceM,
    received_at: '2026-11-12T13:32:43Z',
  };
}

interface Fixtures {
  days?: ActiveDay[];
  positions?: Position[];
  truncated?: boolean;
  stops?: StopEvent[];
  trips?: Trip[];
  /**
   * Endpoints to answer 500 for, by the fragment of their path.
   *
   * The screen asks four endpoints and they fail independently, which is the
   * whole point of the tests below: losing the day list costs the screen,
   * losing one day's positions costs that day.
   */
  fails?: readonly string[];
}

function renderVehicle(f: Fixtures = {}, urlDay: string | null = null): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn((input: unknown) => {
    const url = String(input);

    if (f.fails?.some((fragment) => url.includes(fragment)) === true) {
      return Promise.resolve(
        // Shaped like the API's real error body, so the assertions below read
        // the server's own words rather than a status line.
        new Response(JSON.stringify({ error: 'derivation is down' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        }),
      );
    }

    let body: unknown;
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
      body = f.days ?? [];
    } else if (url.includes('/positions')) {
      body = { positions: f.positions ?? [], truncated: f.truncated ?? false };
    } else if (url.includes('/trips')) {
      body = f.trips ?? [];
    } else {
      body = f.stops ?? [];
    }
    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
  });
  vi.stubGlobal('fetch', fetchMock);

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <Vehicle vehicleId={VEHICLE_ID} day={urlDay} />
    </QueryClientProvider>,
  );
  return fetchMock;
}

describe('Vehicle', () => {
  it('names the vehicle from the fleet cache rather than a second lookup', async () => {
    renderVehicle({ days: [day('2026-11-01', 138)] });

    // waitFor, not findByRole: the heading exists immediately showing the
    // placeholder "Vehicle", so findByRole would resolve against that. What is
    // being waited on here is its text changing, not its appearance.
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('device-01a10449');
    });
  });

  it('says so plainly when a vehicle has never reported', async () => {
    renderVehicle({ days: [] });
    expect(await screen.findByText(/never reported a position/)).toBeDefined();
    expect(screen.queryByTestId('route-map')).toBeNull();
  });

  it('defaults to the most recent day and marks it current', async () => {
    renderVehicle({ days: [day('2026-11-01', 138), day('2026-10-31', 764)] });

    const current = await screen.findByRole('link', { current: 'page' });
    expect(current.textContent).toContain('2026-11-01');
  });

  it('honours the day in the URL over the most recent', async () => {
    renderVehicle({ days: [day('2026-11-01', 138), day('2026-10-31', 764)] }, '2026-10-31');

    const current = await screen.findByRole('link', { current: 'page' });
    expect(current.textContent).toContain('2026-10-31');
  });

  it('offers each day as a real link carrying the day in the URL', async () => {
    renderVehicle({ days: [day('2026-11-01', 138), day('2026-10-31', 764)] });

    await screen.findByRole('link', { current: 'page' });
    const picker = screen.getByRole('group', { name: 'Day' });
    const hrefs = within(picker)
      .getAllByRole('link')
      .map((a) => a.getAttribute('href'));

    expect(hrefs).toEqual([
      `#/vehicle/${VEHICLE_ID}?day=2026-11-01`,
      `#/vehicle/${VEHICLE_ID}?day=2026-10-31`,
    ]);
  });

  it('fetches the selected day as a local midnight-to-midnight window', async () => {
    // The guard against the naive-Z trap, end to end: the day label is text,
    // and the window is built from its parts in local time.
    const fetchMock = renderVehicle({ days: [day('2026-10-20', 983)] });

    await waitFor(() => {
      const urls = fetchMock.mock.calls.map((c) => String(c[0]));
      expect(urls.some((u) => u.includes('/positions'))).toBe(true);
    });

    const positionsUrl = fetchMock.mock.calls
      .map((c) => String(c[0]))
      .find((u) => u.includes('/positions'));
    const expected = dayWindow('2026-10-20');

    expect(positionsUrl).toContain(`from=${encodeURIComponent(expected.from.toISOString())}`);
    expect(positionsUrl).toContain(`to=${encodeURIComponent(expected.to.toISOString())}`);
  });

  it('warns when the position cap truncated the route', async () => {
    // A truncated route is indistinguishable from a vehicle that stopped
    // reporting, which is the whole reason the server reports the flag.
    renderVehicle({ days: [day('2026-10-20', 9000)], truncated: true });

    const banner = await screen.findByRole('alert');
    expect(banner.textContent).toMatch(/more than 5000 fixes/);
  });

  it('shows both detectors in the stop list and flags one that never closed', async () => {
    renderVehicle({
      days: [day('2026-10-20', 983)],
      stops: [
        stop('s1', '2026-10-20T09:00:00Z', '2026-10-20T09:06:18Z', 'client'),
        stop('s2', '2026-10-20T09:00:21Z', null, 'derived'),
      ],
    });

    expect(await screen.findByText('still open')).toBeDefined();
    expect(screen.getByText('client')).toBeDefined();
    expect(screen.getByText('derived')).toBeDefined();
  });

  it('renders the day trips oldest first, whatever order the API sent', async () => {
    // The server currently returns trips newest-first, and that order is not
    // documented, pinned by contract_test.go or asserted by any store test.
    // The fixture arrives newest-first; the table must still read forwards.
    renderVehicle({
      days: [day('2026-10-31', 764)],
      trips: [
        trip('t2', '2026-10-31T20:46:22Z', '2026-10-31T21:14:01Z', 34454.4),
        trip('t1', '2026-10-31T19:56:32Z', '2026-10-31T20:20:52Z', 2416.1),
      ],
    });

    const heading = await screen.findByRole('heading', { name: /Trips/ });
    const table = heading.parentElement?.querySelector('table');
    const started = Array.from(table?.querySelectorAll('tbody tr td:first-child') ?? []).map(
      (cell) => cell.textContent,
    );

    expect(started).toEqual([
      formatTimestamp('2026-10-31T19:56:32Z'),
      formatTimestamp('2026-10-31T20:46:22Z'),
    ]);
  });

  it('shows a trip distance and duration rather than raw metres', async () => {
    renderVehicle({
      days: [day('2026-10-31', 764)],
      trips: [trip('t1', '2026-10-31T20:46:22Z', '2026-10-31T21:14:01Z', 34454.4)],
    });

    expect(await screen.findByText('34.5 km')).toBeDefined();
    expect(screen.getByText('27m 39s')).toBeDefined();
  });

  it('flags a trip that never ended instead of rendering it as zero length', async () => {
    renderVehicle({
      days: [day('2026-10-31', 764)],
      trips: [trip('t1', '2026-10-31T20:46:22Z', null, 1200)],
    });

    expect(await screen.findByText('still running')).toBeDefined();
  });

  it('keeps the very short trips the unfiltered stream produces', async () => {
    // 30 m in 20 s is GPS scatter between two stops, not a journey. It is
    // shown anyway: filtering it here would make the table disagree with the
    // API and hide a gap CLAUDE.md records deliberately. See ADR-012.
    renderVehicle({
      days: [day('2026-10-31', 764)],
      trips: [trip('t1', '2026-10-31T19:17:32Z', '2026-10-31T19:17:52Z', 30.4)],
    });

    const heading = await screen.findByRole('heading', { name: /Trips/ });
    expect(heading.textContent).toContain('1');
    expect(screen.getByText('30 m')).toBeDefined();
  });

  it('omits the trips section entirely on a day with no trips', async () => {
    renderVehicle({ days: [day('2026-10-31', 764)], trips: [] });

    await screen.findByTestId('route-map');
    expect(screen.queryByRole('heading', { name: /Trips/ })).toBeNull();
  });

  it('gives a stop its duration and place, not just its timestamps', async () => {
    renderVehicle({
      days: [day('2026-10-20', 983)],
      stops: [stop('s1', '2026-10-20T09:00:00Z', '2026-10-20T09:06:18Z', 'client')],
    });

    expect(await screen.findByText('6m 18s')).toBeDefined();
    expect(screen.getByText('49.05915, -122.78090')).toBeDefined();
  });

  it('hands the day data to the map', async () => {
    renderVehicle({
      days: [day('2026-10-20', 2)],
      positions: [
        {
          reading_id: 'r1',
          vehicle_id: VEHICLE_ID,
          recorded_at: '2026-10-20T09:00:00Z',
          received_at: '2026-10-20T09:00:01Z',
          lat: 49.05,
          lon: -122.78,
        },
      ],
      stops: [stop('s1', '2026-10-20T09:00:00Z', null, 'client')],
    });

    await waitFor(() => {
      const map = screen.getByTestId('route-map');
      expect(map.getAttribute('data-fixes')).toBe('1');
      expect(map.getAttribute('data-stops')).toBe('1');
    });
  });

  it('puts the day-activity chart on the screen', async () => {
    // Only that it is mounted and titled: Recharts draws no SVG under jsdom,
    // so the bars and the filled gaps are pinned in activity.test.ts instead.
    // See the note at the top of ActivityChart.test.tsx.
    renderVehicle({ days: [day('2026-11-01', 138), day('2026-10-28', 764)] });

    expect(await screen.findByRole('heading', { name: /activity/i })).toBeDefined();
  });
});

/**
 * What the screen shows when the server does not answer.
 *
 * These exist because nothing here had an error-path test, and the bug they
 * pin was exactly that: the old code printed the message in a sibling
 * paragraph and then fell through to the branch below, which rendered a day
 * picker over an empty day list, a map with no route and a legend explaining
 * pins that were not there. Every assertion that something is *absent* is the
 * actual regression; the ones about the message are incidental.
 */
describe('Vehicle, when a request fails', () => {
  it('shows nothing but the failure when the day list does not load', async () => {
    renderVehicle({ days: [day('2026-11-01', 138)], fails: ['/days'] });

    expect(await screen.findByText(/could not load this vehicle's reporting days/i)).toBeDefined();
    expect(screen.getByText('derivation is down')).toBeDefined();

    // The fallthrough. None of these may appear on a screen with no day list.
    expect(screen.queryByRole('group', { name: 'Day' })).toBeNull();
    expect(screen.queryByTestId('route-map')).toBeNull();
    expect(screen.queryByRole('heading', { name: /activity/i })).toBeNull();
    expect(screen.queryByText(/stop the device reported/)).toBeNull();
  });

  it('keeps the day picker and the chart when only the day itself fails', async () => {
    renderVehicle({
      days: [day('2026-11-01', 138), day('2026-10-28', 764)],
      fails: ['/positions'],
    });

    expect(await screen.findByText(/could not load the route for 2026-11-01/i)).toBeDefined();

    // The day list arrived, so choosing another day is still possible and the
    // whole-vehicle chart is still true.
    expect(screen.getByRole('group', { name: 'Day' })).toBeDefined();
    expect(screen.getByRole('heading', { name: /activity/i })).toBeDefined();

    // But this day's route did not arrive, and an empty map would say it did.
    expect(screen.queryByTestId('route-map')).toBeNull();
    expect(screen.queryByText(/no fixes on this day/i)).toBeNull();
  });

  it('does not claim the vehicle never reported when the day list failed', async () => {
    // The two states are a world apart — one is a real, quiet vehicle and the
    // other is a broken server — and both used to render an absent route.
    renderVehicle({ fails: ['/days'] });

    expect(await screen.findByRole('button', { name: /try again/i })).toBeDefined();
    expect(screen.queryByText(/never reported a position/i)).toBeNull();
  });

  it('refetches the failed day list when Try again is pressed', async () => {
    const fetchMock = renderVehicle({ days: [day('2026-11-01', 138)], fails: ['/days'] });

    const retry = await screen.findByRole('button', { name: /try again/i });
    const before = fetchMock.mock.calls.filter((c) => String(c[0]).includes('/days')).length;

    fireEvent.click(retry);

    await waitFor(() => {
      const after = fetchMock.mock.calls.filter((c) => String(c[0]).includes('/days')).length;
      expect(after).toBeGreaterThan(before);
    });
  });
});
