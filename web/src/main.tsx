import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { App } from './App';
import './styles.css';

/**
 * How often the dashboard refetches. One number, in one place.
 *
 * 15 s is below the rate at which the data can actually change — the device
 * drains its outbox every 30 s — so the board is never more than one cycle
 * behind reality, and shortening it further would only add requests. See
 * ADR-009.
 */
const POLL_INTERVAL_MS = 15_000;

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchInterval: POLL_INTERVAL_MS,

      // Explicit although it is also the default: a hidden tab must stop
      // polling, or an abandoned dashboard quietly costs a request every 15 s
      // for as long as the browser is open.
      refetchIntervalInBackground: false,

      // Just under the poll interval, so a remount inside one cycle serves the
      // cache instead of firing a duplicate request.
      staleTime: POLL_INTERVAL_MS - 1_000,

      // A failed poll is retried twice and then surfaced. Retrying forever
      // would leave the board showing stale data with no indication anything
      // is wrong, which is the one thing a dispatch board must not do.
      retry: 2,
    },
  },
});

const container = document.getElementById('root');
if (container === null) {
  // Throwing beats a non-null assertion: if index.html ever loses the element,
  // this says why instead of failing somewhere inside React.
  throw new Error('#root is missing from index.html');
}

createRoot(container).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </StrictMode>,
);
