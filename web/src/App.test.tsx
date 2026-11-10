// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from './App';

beforeEach(() => {
  window.location.hash = '';

  // Both screens fetch on mount. An empty payload is enough — these tests are
  // about which screen the hash selects, not about what it renders.
  vi.stubGlobal(
    'fetch',
    vi.fn((input: unknown) => {
      const url = String(input);
      const body = url.includes('/fleet/latest')
        ? []
        : url.includes('/reconciliation/matches')
          ? { matched: [], client_only: [], derived_only: [], truncated: false }
          : {
              client_stops: 0,
              derived_stops: 0,
              matched: 0,
              client_only: 0,
              derived_only: 0,
              mean_delta_seconds: 0,
              mean_delta_meters: 0,
            };
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderApp(): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>,
  );
}

describe('App routing', () => {
  it('shows the fleet board for an empty hash', () => {
    renderApp();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Fleet');
  });

  it('shows the reconciliation screen for its hash', () => {
    window.location.hash = '#/reconciliation';
    renderApp();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Reconciliation');
  });

  it('falls back to the fleet board for an unknown hash', () => {
    window.location.hash = '#/nonsense';
    renderApp();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Fleet');
  });

  it('swaps screens when the hash changes, without a remount', async () => {
    renderApp();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Fleet');

    // What clicking a nav link does. useSyncExternalStore is subscribed to
    // hashchange, so this is the whole navigation path.
    act(() => {
      window.location.hash = '#/reconciliation';
    });

    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Reconciliation');
    });
  });

  it('marks the current screen for assistive technology, not just with colour', () => {
    window.location.hash = '#/reconciliation';
    renderApp();

    const current = screen.getByRole('link', { current: 'page' });
    expect(current.textContent).toBe('Reconciliation');
  });

  it('links to both screens with hash hrefs, so they are copyable and middle-clickable', () => {
    renderApp();
    const hrefs = screen.getAllByRole('link').map((a) => a.getAttribute('href'));
    expect(hrefs).toEqual(['#/', '#/reconciliation']);
  });
});
