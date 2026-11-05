import { useQuery, type UseQueryResult } from '@tanstack/react-query';

import { apiGet } from './client';
import type { FleetVehicle } from './types';

/**
 * Query keys in one place so a later mutation or manual invalidation cannot
 * guess a key that no query actually uses — the usual way a cache stops
 * updating for no visible reason.
 */
export const queryKeys = {
  fleetLatest: ['fleet', 'latest'] as const,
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
