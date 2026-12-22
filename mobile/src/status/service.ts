/**
 * Applying a status transition: enqueue the declaration, record it locally,
 * then bring tracking into line with the new state.
 *
 * The order is load-bearing and is the reason this is a module rather than
 * three calls in a component.
 */

import type { OutboxItem } from '../queue/types';
import type { LocalStatus } from '../queue/sqlite';
import { makeStatusItem } from '../telemetry/readings';
import type { WorkerStatus } from './transitions';
import { canTransition, tracksLocation } from './transitions';

export interface StatusDeps {
  /** Durable local record, so the screen can answer "since when" offline. */
  recordStatusLocal(event: LocalStatus): Promise<void>;
  /** The outbox. Enqueue only — delivery is the sync engine's problem. */
  enqueue(items: OutboxItem[]): Promise<void>;
  startTracking(): Promise<void>;
  stopTracking(): Promise<void>;
  /**
   * The worker's position, if one is already known. Must not block on a fresh
   * GPS fix: a declaration made in a basement still has to land immediately,
   * and a button that waits on a satellite reads as broken.
   */
  lastKnownPosition?(): { lat: number; lon: number } | null;
  now?(): Date;
}

export type DeclareResult =
  | { ok: true; status: WorkerStatus }
  | { ok: false; reason: string };

/**
 * Declares a new status.
 *
 * Steps, in this order, deliberately:
 *
 * 1. **Enqueue first.** For privacy mode this is the point of the whole
 *    feature. ADR-014 requires the device to announce that tracking stopped *by
 *    the worker's choice* rather than from a crash or a flat battery, and an
 *    announcement written after the radio goes quiet is an announcement that
 *    may never exist. Durable before silent.
 * 2. **Record locally.** So the screen survives a restart with no network.
 * 3. **Then move tracking.** Last, because it is the only step that can fail in
 *    a way the worker cannot see — and by then the declaration is already safe.
 *
 * Illegal transitions are refused here and only here. The server accepts them
 * on purpose (ADR-014 point 1), so that a bug on this side is visible in the
 * log rather than swallowed at the boundary — which makes this check the real
 * one, not a convenience duplicated server-side.
 */
export async function declare(deps: StatusDeps, from: WorkerStatus | null, to: WorkerStatus): Promise<DeclareResult> {
  if (!canTransition(from, to)) {
    return { ok: false, reason: `cannot go from ${from ?? 'no status'} to ${to}` };
  }

  const now = (deps.now ?? (() => new Date()))();

  // No position on a privacy declaration. The worker is asking not to be
  // located; attaching the coordinates of the moment they asked would be a
  // technically-defensible answer to a question nobody asked, and the wrong
  // instinct to encode. Every other transition carries one when it is free.
  const position = to === 'privacy' ? null : (deps.lastKnownPosition?.() ?? null);

  const item = makeStatusItem({
    status: to,
    recordedAt: now,
    lat: position?.lat,
    lon: position?.lon,
  });

  await deps.enqueue([item]);

  await deps.recordStatusLocal({
    // The outbox row id and the wire event_id are the same value for a status
    // event — see makeStatusItem — so this keeps the local record joinable to
    // what the server will hold.
    eventId: item.id,
    status: to,
    recordedAt: item.recordedAt,
    lat: position?.lat,
    lon: position?.lon,
  });

  if (tracksLocation(to)) {
    await deps.startTracking();
  } else {
    await deps.stopTracking();
  }

  return { ok: true, status: to };
}
