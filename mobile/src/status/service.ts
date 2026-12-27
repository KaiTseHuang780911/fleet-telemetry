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
  /**
   * Best-effort push of the outbox, called only when the new status stops GPS.
   *
   * Enqueue-only is right for every other transition: the worker is still
   * reporting, so the next drain carries the declaration within seconds. It is
   * not right for privacy mode, which is the one transition that takes away the
   * thing that would otherwise deliver it — stop the radio and the flag can sit
   * in SQLite until the app is next opened, which is exactly the silence
   * ADR-014 §4 exists to distinguish from a flat battery.
   *
   * Must resolve rather than reject on a network failure where it can; a
   * rejection is tolerated and ignored. Optional, so a host that has no sync
   * engine still gets a working declaration.
   */
  flush?(): Promise<void>;
  /** Overridable for tests. Defaults to {@link FLUSH_TIMEOUT_MS}. */
  flushTimeoutMs?: number;
  startTracking(): Promise<void>;
  stopTracking(): Promise<void>;
  /**
   * The worker's position, if one is already known. Must not block on a fresh
   * GPS fix: a declaration made in a basement still has to land immediately,
   * and a button that waits on a satellite reads as broken.
   */
  lastKnownPosition?(): { lat: number; lon: number } | null;
  /** Takes down the "your shift was ended for you" alert. Best effort. */
  clearAlert?(): Promise<void>;
  now?(): Date;
}

export type DeclareResult =
  | { ok: true; status: WorkerStatus }
  | { ok: false; reason: string };

/**
 * How long a declaration waits on {@link StatusDeps.flush} before stopping GPS
 * anyway.
 *
 * A guess, like every other threshold in this project, and the tradeoff it
 * encodes is worth stating: longer delivers the announcement over more marginal
 * connections, shorter keeps the GPS from running past the moment the worker
 * believes they switched it off. Five seconds errs toward the second, because
 * privacy delayed is privacy denied and the worker is standing there watching.
 *
 * It costs nothing in *accuracy*: the event carries `recorded_at` from the
 * moment the button was pressed, so a late delivery still records the right
 * time. Only the dispatcher's view is stale, and only until the next drain.
 */
export const FLUSH_TIMEOUT_MS = 5_000;

/**
 * Give the outbox a bounded chance to deliver before the radio goes quiet.
 *
 * Never throws. A failed send is not a failed declaration — the event is
 * already durable in both the outbox and the local status table, and the
 * ordinary drain triggers will carry it when connectivity returns.
 */
async function flushBounded(deps: StatusDeps): Promise<void> {
  if (!deps.flush) return;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      deps.flush(),
      // Resolve, not reject: the timeout is not an error, it is the deadline
      // doing its job. The flush itself is deliberately left running — it has
      // nothing left to block and the queue still wants draining.
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, deps.flushTimeoutMs ?? FLUSH_TIMEOUT_MS);
      }),
    ]);
  } catch {
    // Swallowed on purpose. See above.
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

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
 * 3. **Flush, if the new state stops GPS.** Bounded by {@link FLUSH_TIMEOUT_MS}
 *    and best-effort. Only privacy mode reaches this step, and only because it
 *    removes the mechanism that would otherwise deliver the announcement.
 * 4. **Then move tracking.** Last, because it is the only step that can fail in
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

  // Not awaited: a stuck notification call must not delay privacy mode.
  void deps.clearAlert?.().catch((err: unknown) => {
    console.warn('[status] clear alert:', err instanceof Error ? err.message : String(err));
  });

  if (tracksLocation(to)) {
    await deps.startTracking();
  } else {
    // Announce, then go quiet. The flush sits inside this branch rather than
    // above the `if` so that every transition which keeps reporting pays
    // nothing for the one that does not.
    await flushBounded(deps);
    await deps.stopTracking();
  }

  return { ok: true, status: to };
}
