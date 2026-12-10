// @vitest-environment jsdom
//
// The Suspense boundary around the lazily-loaded chart, in its own file.
//
// It cannot live in Reconciliation.test.tsx: the chart module is mocked here
// with a component that suspends and never resolves, which every other test in
// that file would then hang on. Recharts is the second-largest dependency in
// this bundle after MapLibre, so it is loaded on demand the way RouteMap is —
// and a lazy chart with no boundary either crashes the screen or blanks it.
//
// Why a suspending mock rather than letting the real lazy import run: an
// ungated `import()` resolves on a microtask that render() already flushes, so
// the fallback would be gone before any assertion could see it. Timing is not
// what is being tested — the presence of the boundary is.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen } from '@testing-library/react';
import { use } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ReconciliationDetail, ReconciliationSummary } from '../api/types';
import { Reconciliation } from './Reconciliation';

vi.mock('./DeltaHistogram', () => {
  // Created once, inside the factory: the factory runs before this file's own
  // body, so it cannot reach a const declared up there.
  const never = new Promise<never>(() => {
    /* deliberately never settles */
  });

  return {
    DeltaHistogram: (): React.JSX.Element => {
      // `use` on a promise that never resolves is the supported way to hold a
      // component in the suspended state — the React 19 replacement for
      // throwing a promise.
      use(never);
      return <div data-testid="delta-histogram" />;
    },
  };
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const SUMMARY: ReconciliationSummary = {
  client_stops: 86,
  derived_stops: 78,
  matched: 75,
  client_only: 11,
  derived_only: 3,
  mean_delta_seconds: 5.3,
  mean_delta_meters: 1.2,
};

const EMPTY_DETAIL: ReconciliationDetail = {
  matched: [],
  client_only: [],
  derived_only: [],
  truncated: false,
};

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

describe('Reconciliation, while the chart is still arriving', () => {
  it('renders a loading placeholder rather than a hole or a crash', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: unknown) =>
        Promise.resolve(
          new Response(
            JSON.stringify(String(input).includes('/matches') ? EMPTY_DETAIL : SUMMARY),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        ),
      ),
    );

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    // The first render is still pending, so nothing suspends inside render()'s
    // own synchronous act — the chart only mounts once the data arrives, which
    // happens inside flush()'s awaited one.
    render(
      <QueryClientProvider client={client}>
        <Reconciliation />
      </QueryClientProvider>,
    );
    await flush();
    await flush();

    // This heading only renders once the detail request has resolved, so any
    // "loading" still on screen afterwards belongs to the chart's fallback and
    // not to the screen's own pending state.
    expect(screen.getByRole('heading', { name: /^Matched/ })).toBeDefined();
    expect(screen.getAllByText(/loading/i).length).toBeGreaterThan(0);
    expect(screen.queryByTestId('delta-histogram')).toBeNull();
  });
});
