import { useQuery, type UseQueryResult } from '@tanstack/react-query';

import { apiGet, windowParams, type TimeWindow } from './client';
import type { FleetVehicle, ReconciliationDetail, ReconciliationSummary } from './types';

/**
 * Query keys in one place so a later mutation or manual invalidation cannot
 * guess a key that no query actually uses — the usual way a cache stops
 * updating for no visible reason.
 *
 * The windowed keys take the window's two instants, so changing the selector
 * is a different key and refetches. The trap that comes with that: a window
 * ending at `new Date()` computed during render produces a new key on every
 * render, and a new key means a new fetch, which re-renders. Callers must
 * memoise the window on the selection it came from — see Reconciliation.tsx.
 */
export const queryKeys = {
  fleetLatest: ['fleet', 'latest'] as const,
  reconciliation: (w: TimeWindow) =>
    ['reconciliation', 'summary', w.from.toISOString(), w.to.toISOString()] as const,
  reconciliationDetail: (w: TimeWindow) =>
    ['reconciliation', 'detail', w.from.toISOString(), w.to.toISOString()] as const,
} as const;

/**
 * History does not change while you look at it, so these two do not poll.
 *
 * The fleet board polls because it answers "where is everything now".
 * Reconciliation answers "how well did the two detectors agree", over a window
 * that is usually weeks long and is re-derived at most once a minute. Polling
 * it every 15 s would refetch 50 days of stops to redraw an identical table.
 */
const historyQueryOptions = {
  refetchInterval: false,
  staleTime: 60_000,
} as const;

/**
 * Every vehicle with its newest position, polled.
 *
 * Polling rather than a push channel, decided in ADR-009: the device's outbox
 * drains on a 30 s timer and stationary fixes arrive about 52 s apart, so the
 * data cannot be fresher than roughly half a minute no matter how it is
 * delivered. The poll interval is set once on the QueryClient in main.tsx
 * rather than here, so there is a single place to change it.
 */
export function useFleetLatest(): UseQueryResult<FleetVehicle[], Error> {
  return useQuery({
    queryKey: queryKeys.fleetLatest,
    queryFn: () => apiGet<FleetVehicle[]>('/fleet/latest'),
  });
}

/**
 * The headline agreement numbers for a window.
 *
 * Note the asymmetry inherited from the server: a matched pair counts when its
 * *client* event falls in the window, so a pair whose derived half sits just
 * outside still reads as matched. The detail endpoint below windows identically
 * and deliberately, so the two always agree — see the commit that added them.
 */
export function useReconciliation(
  timeWindow: TimeWindow,
): UseQueryResult<ReconciliationSummary, Error> {
  return useQuery({
    queryKey: queryKeys.reconciliation(timeWindow),
    queryFn: () => apiGet<ReconciliationSummary>('/reconciliation', windowParams(timeWindow)),
    ...historyQueryOptions,
  });
}

/**
 * The pairs behind the aggregate, plus the unmatched stops on both sides.
 *
 * Capped server-side at 1000 rows, with `truncated` saying when the cap bit.
 * That flag has to reach the screen: a truncated detail table silently
 * disagreeing with the summary beside it is worse than no detail table.
 */
export function useReconciliationDetail(
  timeWindow: TimeWindow,
): UseQueryResult<ReconciliationDetail, Error> {
  return useQuery({
    queryKey: queryKeys.reconciliationDetail(timeWindow),
    queryFn: () =>
      apiGet<ReconciliationDetail>('/reconciliation/matches', windowParams(timeWindow)),
    ...historyQueryOptions,
  });
}
