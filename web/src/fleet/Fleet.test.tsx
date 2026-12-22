// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { FleetVehicle } from '../api/types';
import { Fleet } from './Fleet';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const VEHICLE_ID = 'd499c7b6-ecb3-44cb-8099-736204abbd04';

function vehicle(): FleetVehicle {
  return {
    id: VEHICLE_ID,
    external_id: 'device-01a10449',
    label: 'device-01a10449',
    created_at: '2026-09-16T00:00:00Z',
    last_reported_at: '2026-12-21T02:58:04Z',
    latest: null,
  };
}

/** Renders the board, answering 500 when `fails`, and hands back the fetch spy. */
function renderFleet(
  vehicles: FleetVehicle[],
  fails = false,
): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(() =>
    Promise.resolve(
      fails
        ? new Response(JSON.stringify({ error: 'database is not accepting connections' }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          })
        : new Response(JSON.stringify(vehicles), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
    ),
  );
  vi.stubGlobal('fetch', fetchMock);

  // retry: false so a deliberate failure surfaces immediately rather than
  // after three backed-off attempts.
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <Fleet />
    </QueryClientProvider>,
  );
  return fetchMock;
}

describe('Fleet', () => {
  it('counts the vehicles it was given', async () => {
    renderFleet([vehicle()]);
    expect(await screen.findByText(/1 vehicle ·/)).toBeDefined();
  });

  it('says so plainly when no device has ever registered', async () => {
    renderFleet([]);
    expect(await screen.findByText(/no vehicles registered yet/i)).toBeDefined();
  });
});

/**
 * What the board shows when the server does not answer.
 *
 * The first of these is the defect: `dataUpdatedAt` is 0 until a response
 * lands, so the subtitle formatted the Unix epoch and the board read
 * "0 vehicles · updated 56 years ago" — a precise, confident claim about a
 * fleet the server had said nothing about. An empty fleet and an unreachable
 * one are the two states a dispatch board must never confuse.
 */
describe('Fleet, when the request fails', () => {
  it('does not date the board to the epoch before any response has landed', async () => {
    renderFleet([], true);

    await screen.findByText(/could not load the fleet board/i);
    const subtitle = screen.getByText('Never loaded');

    expect(subtitle).toBeDefined();
    expect(subtitle.textContent).not.toMatch(/ago/);
  });

  it('does not claim zero vehicles', async () => {
    renderFleet([], true);

    await screen.findByText(/could not load the fleet board/i);
    expect(screen.queryByText(/0 vehicles/)).toBeNull();
    expect(screen.queryByText(/no vehicles registered yet/i)).toBeNull();
  });

  it("carries the server's own message and a way to ask again", async () => {
    renderFleet([], true);

    expect(await screen.findByText('database is not accepting connections')).toBeDefined();
    expect(screen.getByRole('button', { name: /try again/i })).toBeDefined();
  });

  it('refetches when Try again is pressed', async () => {
    const fetchMock = renderFleet([], true);

    const retry = await screen.findByRole('button', { name: /try again/i });
    const before = fetchMock.mock.calls.length;

    fireEvent.click(retry);

    await waitFor(() => {
      expect(fetchMock.mock.calls.length).toBeGreaterThan(before);
    });
  });
});
