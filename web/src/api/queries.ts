import { useQuery, type UseQueryResult } from '@tanstack/react-query';

import { apiGet, windowParams, type TimeWindow } from './client';
import type {
  ActiveDay,
  FleetVehicle,
  PositionPage,
  ReconciliationDetail,
  ReconciliationSummary,
  StopEvent,
  Trip,
} from './types';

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
  vehicleDays: (id: string, tz: string) => ['vehicle', id, 'days', tz] as const,
  vehiclePositions: (id: string, w: TimeWindow) =>
    ['vehicle', id, 'positions', w.from.toISOString(), w.to.toISOString()] as const,
  vehicleStops: (id: string, w: TimeWindow) =>
    ['vehicle', id, 'stops', w.from.toISOString(), w.to.toISOString()] as const,
  vehicleTrips: (id: string, w: TimeWindow) =>
    ['vehicle', id, 'trips', w.from.toISOString(), w.to.toISOString()] as const,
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

/**
 * The days this vehicle has any fixes on, newest first.
 *
 * `tz` decides where the day boundaries fall, and it must be the same zone the
 * caller then does its own date arithmetic in — see dayKeyOf in
 * vehicle/route.ts for the trap in the value that comes back.
 */
export function useVehicleDays(
  vehicleId: string,
  tz: string,
): UseQueryResult<ActiveDay[], Error> {
  return useQuery({
    queryKey: queryKeys.vehicleDays(vehicleId, tz),
    queryFn: () => apiGet<ActiveDay[]>(`/vehicles/${encodeURIComponent(vehicleId)}/days`, { tz }),
    ...historyQueryOptions,
  });
}

/**
 * Every fix in a window, capped server-side at 5000 with `truncated` set.
 *
 * `enabled` exists because the window is derived from the day list, which
 * arrives one request later. Without it, every page load fires a throwaway
 * request for a placeholder window before the real one is known.
 */
export function useVehiclePositions(
  vehicleId: string,
  timeWindow: TimeWindow,
  enabled: boolean,
): UseQueryResult<PositionPage, Error> {
  return useQuery({
    enabled,
    queryKey: queryKeys.vehiclePositions(vehicleId, timeWindow),
    queryFn: () =>
      apiGet<PositionPage>(
        `/vehicles/${encodeURIComponent(vehicleId)}/positions`,
        windowParams(timeWindow),
      ),
    ...historyQueryOptions,
  });
}

/**
 * Stops overlapping a window, from both detectors.
 *
 * Overlapping, not contained: a stop that began yesterday and is still open
 * comes back from today's query too. That is the server's semantics and the
 * map shows it rather than filtering it out.
 */
export function useVehicleStops(
  vehicleId: string,
  timeWindow: TimeWindow,
  enabled: boolean,
): UseQueryResult<StopEvent[], Error> {
  return useQuery({
    enabled,
    queryKey: queryKeys.vehicleStops(vehicleId, timeWindow),
    queryFn: () =>
      apiGet<StopEvent[]>(
        `/vehicles/${encodeURIComponent(vehicleId)}/stops`,
        windowParams(timeWindow),
      ),
    ...historyQueryOptions,
  });
}

/**
 * Trips overlapping a window.
 *
 * Overlapping like stops, so a trip that began before the window and is still
 * running comes back — which is what makes an open trip visible rather than
 * silently excluded.
 *
 * **The order this arrives in is not a promise.** The server happens to return
 * trips newest-first and stops oldest-first, and neither is documented in the
 * README, pinned by contract_test.go, or asserted by any store test. The
 * screen sorts what it gets rather than relying on either.
 */
export function useVehicleTrips(
  vehicleId: string,
  timeWindow: TimeWindow,
  enabled: boolean,
): UseQueryResult<Trip[], Error> {
  return useQuery({
    enabled,
    queryKey: queryKeys.vehicleTrips(vehicleId, timeWindow),
    queryFn: () =>
      apiGet<Trip[]>(
        `/vehicles/${encodeURIComponent(vehicleId)}/trips`,
        windowParams(timeWindow),
      ),
    ...historyQueryOptions,
  });
}
