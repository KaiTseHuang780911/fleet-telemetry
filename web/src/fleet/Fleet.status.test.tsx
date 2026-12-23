// @vitest-environment jsdom

/**
 * The Status column, slice 7c.
 *
 * A separate file from Fleet.test.tsx on purpose, and only for as long as it
 * has to be: the fleet board's load/empty/failure tests were written on the
 * `web-harden-failure-states` branch, which is in review as its own pull
 * request. Two branches each adding `Fleet.test.tsx` is an add/add conflict for
 * nothing. Fold this in once both have landed.
 *
 * What is worth asserting here is not that a word appears — `status.test.ts`
 * covers the words — but that declared silence takes the fault styling *off*
 * the row and that undeclared silence keeps it. That is the whole design
 * decision, and it lives in class names, so it is tested in the DOM.
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { FleetVehicle, WorkerStatusValue } from '../api/types';
import { Fleet } from './Fleet';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const QUIET = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString();

function vehicle(overrides: Partial<FleetVehicle> = {}): FleetVehicle {
  return {
    id: '11111111-1111-7111-8111-111111111111',
    external_id: 'device-a',
    label: 'device-a',
    created_at: '2026-09-16T00:00:00Z',
    last_reported_at: QUIET,
    latest: null,
    worker_status: null,
    worker_status_at: null,
    worker_status_source: null,
    last_moved_at: null,
    ...overrides,
  };
}

async function renderFleet(vehicles: FleetVehicle[]): Promise<void> {
  vi.stubGlobal(
    'fetch',
    vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify(vehicles), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    ),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <Fleet />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(screen.getByRole('table')).toBeDefined());
}

function row(id: string): HTMLElement {
  const el = screen.getByTestId(`vehicle-row-${id}`);
  return el;
}

describe('the fleet board Status column', () => {
  it('renders the declared status as a word', async () => {
    await renderFleet([
      vehicle({ worker_status: 'on_break', worker_status_at: QUIET }),
    ]);

    expect(
      within(row('11111111-1111-7111-8111-111111111111')).getByText('on break'),
    ).toBeDefined();
  });

  it('takes the fault styling off a row whose silence the worker declared', async () => {
    await renderFleet([
      vehicle({ worker_status: 'privacy', worker_status_at: QUIET }),
    ]);

    const tr = row('11111111-1111-7111-8111-111111111111');

    // Six hours quiet, so freshnessOf says 'stale' and without 7c the age cell
    // would be red and the dot filled. The declaration is the answer to the
    // question those colours ask, so they must not be asking it.
    expect(tr.querySelector('.age-declared')).not.toBeNull();
    expect(tr.querySelector('.age-stale')).toBeNull();
    expect(tr.querySelector('.freshness-dot-declared')).not.toBeNull();
    expect(tr.querySelector('.freshness-dot-stale')).toBeNull();
  });

  it('keeps the fault styling on a silent row that declared nothing', async () => {
    await renderFleet([vehicle()]);

    const tr = row('11111111-1111-7111-8111-111111111111');

    // The control for the test above. If this ever goes quiet too, 7c has
    // removed the board's only alarm rather than qualifying it.
    expect(tr.querySelector('.age-stale')).not.toBeNull();
    expect(tr.querySelector('.freshness-dot-stale')).not.toBeNull();
    expect(tr.querySelector('.freshness-dot-declared')).toBeNull();
  });

  it('keeps the fault styling on an off-shift row that has gone quiet', async () => {
    await renderFleet([
      vehicle({ worker_status: 'off_shift', worker_status_at: QUIET }),
    ]);

    const tr = row('11111111-1111-7111-8111-111111111111');

    // Off shift keeps location on, for vehicle recovery — ADR-014. So an
    // off-shift vehicle that stopped reporting really does have a problem, and
    // "has declared something" must not be mistaken for "has declared silence".
    expect(tr.querySelector('.age-stale')).not.toBeNull();
    expect(within(tr).getByText('off shift')).toBeDefined();
    expect(tr.querySelector('.freshness-dot-declared')).toBeNull();
  });

  it('says when privacy was declared, because the word alone cannot', async () => {
    await renderFleet([
      vehicle({
        worker_status: 'privacy',
        worker_status_at: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
      }),
    ]);

    const tr = row('11111111-1111-7111-8111-111111111111');
    const since = tr.querySelector('.status-since');
    expect(since).not.toBeNull();
    // Three days of declared privacy is a different situation from three
    // minutes of it, and the dispatcher needs to be able to tell.
    expect(since?.textContent).toMatch(/3d ago/);
  });

  it('does not claim an age for a status that was never declared', async () => {
    await renderFleet([vehicle()]);

    const tr = row('11111111-1111-7111-8111-111111111111');
    expect(within(tr).getByText('—')).toBeDefined();
    expect(tr.querySelector('.status-since')).toBeNull();
  });

  it('explains declared silence in text, not by colour alone', async () => {
    await renderFleet([
      vehicle({ worker_status: 'privacy', worker_status_at: QUIET }),
    ]);

    const tr = row('11111111-1111-7111-8111-111111111111');
    const dot = tr.querySelector('.freshness-dot-declared');
    // The ring is a shape difference rather than a fifth hue, but a shape still
    // needs a text alternative. Both the dot and the age carry the explanation,
    // so hovering either one answers the question.
    expect(dot?.getAttribute('title')).toMatch(/switched off by the worker/);
    expect(tr.querySelector('.age-declared')?.getAttribute('title')).toMatch(/not lost/);
  });

  it('shows a status for each vehicle without borrowing its neighbour’s', async () => {
    const other = '22222222-2222-7222-8222-222222222222';
    await renderFleet([
      vehicle({ worker_status: 'privacy', worker_status_at: QUIET }),
      vehicle({ id: other, external_id: 'device-b', label: 'device-b' }),
    ]);

    expect(
      within(row('11111111-1111-7111-8111-111111111111')).getByText('privacy'),
    ).toBeDefined();
    // device-b declared nothing. One worker's privacy greying out somebody
    // else's row is the worst failure available to a screen built to answer
    // "who is actually working".
    expect(within(row(other)).getByText('—')).toBeDefined();
    expect(row(other).querySelector('.freshness-dot-declared')).toBeNull();
  });

  it('heads the column so the table still reads as a table', async () => {
    await renderFleet([vehicle()]);
    const headers = screen.getAllByRole('columnheader').map((th) => th.textContent);
    // Status sits beside the vehicle, not at the far end: it is the second
    // thing a dispatcher wants after knowing which worker this is.
    expect(headers).toEqual([
      'Vehicle',
      'Status',
      'Last fix',
      'Position',
      'Speed',
      'Accuracy',
      'Battery',
      // "Moving", renamed from "Motion" in 7d when the source changed from the
      // device's coarse label to the server's own reading. ADR-014 §5.
      'Moving',
    ]);
  });

  it('explains in the footer that status is declared rather than inferred', async () => {
    await renderFleet([vehicle()]);
    // The distinction between declared and inferred silence is the product's
    // whole point, and a column of one-word values cannot carry it alone.
    const footer = screen.getByText(/Status is what the worker declared/);
    expect(footer.textContent).toMatch(/not what the data implies/);
  });
});

/**
 * Every status, and what the board must show for it.
 *
 * The array is also a compile-time check: if a fifth value joins
 * WorkerStatusValue it stops type-checking until someone has decided what the
 * board does with it.
 *
 * An earlier draft asserted only that the cell's text was not empty, which
 * passed against the pre-7c board — `querySelector('.status')` returned null
 * there, so `?.textContent` was `undefined`, and `undefined` is indeed not `''`.
 * A test that cannot fail is worse than no test, so this names the exact text.
 */
const EVERY_STATUS: readonly [WorkerStatusValue, string][] = [
  ['working', 'working'],
  ['on_break', 'on break'],
  ['off_shift', 'off shift'],
  ['privacy', 'privacy'],
];

describe('every status reaches the board', () => {
  it.each(EVERY_STATUS)('renders %s as %s', async (status, label) => {
    await renderFleet([vehicle({ worker_status: status, worker_status_at: QUIET })]);
    const cell = row('11111111-1111-7111-8111-111111111111').querySelector('.status');
    expect(cell).not.toBeNull();
    expect(cell?.textContent).toContain(label);
  });
});

/**
 * The Moving column, slice 7d.
 *
 * The cell that used to render the device's own `motion_state` now renders the
 * server's reading of the position stream. ADR-014 §5 is explicit that the
 * device's label must not be what anything depends on, and a dispatcher reading
 * the cell was depending on it.
 */
describe('the fleet board Moving column', () => {
  const FIX_AT = new Date(Date.now() - 60 * 1000).toISOString();

  function withFix(lastMovedAt: string | null): FleetVehicle {
    return vehicle({
      last_reported_at: FIX_AT,
      last_moved_at: lastMovedAt,
      latest: {
        reading_id: '01a28667-80c7-709f-9671-54936045ff3d',
        vehicle_id: '11111111-1111-7111-8111-111111111111',
        recorded_at: FIX_AT,
        received_at: FIX_AT,
        lat: 49.05915,
        lon: -122.7809,
        motion_state: 'driving',
        speed_mps: 14,
      },
    });
  }

  it('says moving when the newest fix is a moving one', async () => {
    await renderFleet([withFix(FIX_AT)]);
    const tr = row('11111111-1111-7111-8111-111111111111');
    expect(within(tr).getByText('moving')).toBeDefined();
  });

  it('says how long a parked vehicle has been parked', async () => {
    const moved = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
    await renderFleet([withFix(moved)]);
    const tr = row('11111111-1111-7111-8111-111111111111');
    expect(tr.querySelector('.still')).not.toBeNull();
    expect(tr.querySelector('.still-since')?.textContent).toMatch(/3h ago/);
  });

  it('invents no duration past the server’s horizon', async () => {
    await renderFleet([withFix(null)]);
    const tr = row('11111111-1111-7111-8111-111111111111');
    const cell = tr.querySelector('.still');
    // The server stops looking at its horizon, so any number here would be
    // made up — and this is exactly the row a dispatcher must not be given
    // false precision about.
    expect(cell?.textContent).toBe('still, a while');
    expect(cell?.textContent).not.toMatch(/\d/);
    expect(cell?.getAttribute('title')).toMatch(/window the server looks back/);
  });

  it('ignores the device’s own motion_state entirely', async () => {
    // The fixture's latest fix says motion_state "driving" at 14 m/s, and the
    // server reports no movement inside the horizon. The server wins. If this
    // ever renders "driving", §5's ban has been quietly undone and the board is
    // back to reading a detector whose thresholds are 0.5 and 2.5 against the
    // server's 1.0.
    await renderFleet([withFix(null)]);
    const tr = row('11111111-1111-7111-8111-111111111111');
    expect(within(tr).queryByText('driving')).toBeNull();
  });
});

/**
 * An inferred status on the board, slice 7e.
 *
 * The row for a shift the server closed looks identical to one a worker ended
 * themselves unless something says otherwise, and they are not the same fact.
 */
describe('the fleet board and inferred statuses', () => {
  it('marks a shift the server ended as needing review', async () => {
    await renderFleet([
      vehicle({
        worker_status: 'off_shift',
        worker_status_at: QUIET,
        worker_status_source: 'server',
      }),
    ]);

    const tr = row('11111111-1111-7111-8111-111111111111');
    expect(within(tr).getByText('off shift')).toBeDefined();
    const tag = tr.querySelector('.status-review');
    expect(tag).not.toBeNull();
    // A word, not only a colour or an icon. The critique of this screen found
    // two colour-only encodings already; a third would be worse here, because
    // this one qualifies a payroll fact.
    expect(tag?.textContent?.trim()).toBe('needs review');
    expect(tag?.getAttribute('title')).toMatch(/did not end this shift/);
  });

  it('leaves a status the worker declared unmarked', async () => {
    await renderFleet([
      vehicle({
        worker_status: 'off_shift',
        worker_status_at: QUIET,
        worker_status_source: 'worker',
      }),
    ]);

    const tr = row('11111111-1111-7111-8111-111111111111');
    // The control. A tag on every off-shift row would be noise, and noise is
    // how a real signal stops being read.
    expect(tr.querySelector('.status-review')).toBeNull();
    expect(within(tr).getByText('off shift')).toBeDefined();
  });

  it('drops the mark once the server withdraws its close', async () => {
    await renderFleet([
      vehicle({ worker_status: 'working', worker_status_at: QUIET, worker_status_source: 'server' }),
    ]);

    const tr = row('11111111-1111-7111-8111-111111111111');
    expect(within(tr).getByText('working')).toBeDefined();
    expect(tr.querySelector('.status-review')).toBeNull();
  });

  it('does not mark a status from an API that predates authorship', async () => {
    // worker_status_source absent entirely, which is what the binary serving
    // :8080 during development actually returns.
    const v = vehicle({ worker_status: 'off_shift', worker_status_at: QUIET });
    const legacy = { ...v } as Record<string, unknown>;
    delete legacy.worker_status_source;

    await renderFleet([legacy as unknown as FleetVehicle]);

    const tr = row('11111111-1111-7111-8111-111111111111');
    expect(tr.querySelector('.status-review')).toBeNull();
  });
});
