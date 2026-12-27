/**
 * The sync engine: drains the outbox to the server.
 *
 * Holds no in-flight state. A row is deleted only once the server has confirmed
 * it, so a process killed mid-request simply resends — and the server's
 * `ON CONFLICT DO NOTHING` absorbs the duplicate. Writing "sending" to disk
 * before the request and "sent" after is the usual design, and it is precisely
 * that gap which loses data when the OS kills the app between the two.
 */

import { backoffMs, planForOutcome, shouldDrain } from './policy';
import {
  DEFAULT_SYNC_CONFIG,
  EMPTY_DRAIN,
  type DrainResult,
  type OutboxItem,
  type OutboxStore,
  type SyncConfig,
  type Transport,
} from './types';

export interface SyncDeps {
  /** Injected so tests control time instead of waiting for it. */
  now?: () => number;
  random?: () => number;
  onEvent?: (event: SyncEvent) => void;
  /** Called once for each new status from the server, after it is stored. */
  onServerStatus?: () => Promise<void>;
}

/** How long a drain waits for {@link SyncDeps.onServerStatus}. A guess. */
export const ANNOUNCE_TIMEOUT_MS = 5_000;

export type SyncEvent =
  | { type: 'drained'; result: DrainResult }
  | { type: 'dropped'; count: number }
  | { type: 'quarantined'; count: number; reason: string };

export class SyncEngine {
  /** The drain under way, or null. Holding the promise is what lets flush() wait. */
  private inFlight: Promise<DrainResult> | null = null;
  private nextAttemptAt: number | null = null;
  private consecutiveFailures = 0;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly onEvent: (event: SyncEvent) => void;
  private readonly onServerStatus: () => Promise<void>;

  constructor(
    private readonly store: OutboxStore,
    private readonly transport: Transport,
    private readonly deviceId: string,
    private readonly cfg: SyncConfig = DEFAULT_SYNC_CONFIG,
    deps: SyncDeps = {},
  ) {
    this.now = deps.now ?? Date.now;
    this.random = deps.random ?? Math.random;
    this.onEvent = deps.onEvent ?? (() => {});
    this.onServerStatus = deps.onServerStatus ?? (async () => {});
  }

  /**
   * Add items to the queue, enforcing the size cap.
   *
   * The cap is enforced here rather than only at drain time, because the
   * scenario that needs it — a device offline for days — is one where drains
   * never succeed and would otherwise never run the trim.
   */
  async enqueue(items: OutboxItem[]): Promise<void> {
    if (items.length === 0) return;
    await this.store.enqueue(items);

    const dropped = await this.store.trimToCap(this.cfg.maxQueueSize);
    if (dropped > 0) {
      // Data loss. Reported rather than swallowed: a queue quietly discarding
      // readings looks identical to a vehicle that never moved.
      this.onEvent({ type: 'dropped', count: dropped });
    }
  }

  /** Whether a drain would run right now. */
  async ready(online: boolean): Promise<boolean> {
    return shouldDrain({
      now: this.now(),
      queueDepth: await this.store.count(),
      nextAttemptAt: this.nextAttemptAt,
      online,
      draining: this.inFlight !== null,
    });
  }

  /**
   * Send one batch.
   *
   * One batch per call, not a loop until empty. A device draining a long
   * backlog should yield between batches so the UI stays responsive and the
   * caller can stop on connectivity loss; the scheduler decides how eagerly to
   * come back.
   */
  async drain(): Promise<DrainResult> {
    if (this.inFlight) return { ...EMPTY_DRAIN, error: 'already draining' };

    // Cleared in a finally so a transport that throws cannot wedge the engine
    // into a permanently "draining" state, which would silently stop all
    // syncing for the rest of the process's life.
    this.inFlight = this.sendBatch().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  /**
   * Drain until the queue is empty or a send fails, waiting out any drain that
   * is already running.
   *
   * Waiting is the difference from calling drain() in a loop. A drain under way
   * picked its batch before the caller's item was queued, so "already draining"
   * does not mean "yours is being sent" — it means nobody has looked at yours
   * yet. Going into privacy mode depends on that distinction.
   *
   * Unbounded in time; the caller owns the deadline.
   */
  async flush(): Promise<DrainResult> {
    for (;;) {
      if (this.inFlight) {
        // Its failure belongs to whoever started it. This caller makes its own
        // attempt next and reports that one. `continue` rather than falling
        // through, because another waiter may have started a drain first.
        await this.inFlight.catch(() => undefined);
        continue;
      }

      const result = await this.drain();
      // Without the error and sent checks, a queue that cannot shrink would
      // loop forever.
      if (result.error !== null || result.remaining === 0 || result.sent === 0) return result;
    }
  }

  private async sendBatch(): Promise<DrainResult> {
    const dropped = await this.store.trimToCap(this.cfg.maxQueueSize);
    if (dropped > 0) this.onEvent({ type: 'dropped', count: dropped });

    const batch = await this.store.peek(this.cfg.batchSize);
    if (batch.length === 0) {
      this.nextAttemptAt = null;
      this.consecutiveFailures = 0;
      return { ...EMPTY_DRAIN, dropped, remaining: await this.store.count() };
    }

    // Read before the send so the number describes the backlog the server is
    // being told about, rather than what is left after this batch lands.
    const queueDepth = await this.store.count();
    const outcome = await this.transport.send(this.deviceId, batch, queueDepth);
    const plan = planForOutcome(batch, outcome, this.cfg);

    if (plan.removeIds.length) await this.store.remove(plan.removeIds);
    if (plan.failIds.length) {
      await this.store.recordFailure(plan.failIds, plan.error ?? 'unknown error');
    }
    if (plan.quarantineIds.length) {
      await this.store.quarantine(plan.quarantineIds, plan.error ?? 'unknown error');
      this.onEvent({
        type: 'quarantined',
        count: plan.quarantineIds.length,
        reason: plan.error ?? 'unknown error',
      });
    }

    this.scheduleNextAttempt(outcome.kind, plan.retryAfterMs);

    // Here rather than in a screen, because the background task drains through
    // its own engine and is usually the one that hears it. After the queue's
    // own bookkeeping, so a failure to store it cannot cost a delivery.
    if (outcome.kind === 'accepted' && outcome.serverStatus) {
      const isNew = await this.store.recordServerStatus(outcome.serverStatus);
      if (isNew) await this.announceServerStatus();
    }

    const result: DrainResult = {
      sent: batch.length,
      accepted: plan.acceptedCount,
      rejected: plan.rejectedCount,
      quarantined: plan.quarantineIds.length,
      dropped,
      remaining: await this.store.count(),
      retryAfterMs: plan.retryAfterMs,
      error: plan.error,
    };
    this.onEvent({ type: 'drained', result });
    return result;
  }

  /**
   * Awaited, because the background task closes its database after the drain.
   * Bounded, because a hook that never settles would block every later upload.
   */
  private async announceServerStatus(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // race also handles a hook that rejects after the deadline.
      await Promise.race([
        this.onServerStatus(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('timed out')), ANNOUNCE_TIMEOUT_MS);
        }),
      ]);
    } catch (err) {
      console.warn('[sync] server status hook:', err instanceof Error ? err.message : String(err));
    } finally {
      clearTimeout(timer);
    }
  }

  private scheduleNextAttempt(kind: string, retryAfterMs: number | null): void {
    if (kind === 'accepted') {
      this.consecutiveFailures = 0;
      this.nextAttemptAt = null;
      return;
    }

    if (retryAfterMs !== null) {
      // The server told us when to come back. Honour it, but add jitter so a
      // fleet released from one outage does not return in lockstep.
      const jitter = Math.floor(this.random() * (retryAfterMs / 2));
      this.nextAttemptAt = this.now() + retryAfterMs + jitter;
      return;
    }

    this.consecutiveFailures += 1;
    this.nextAttemptAt = this.now() + backoffMs(this.consecutiveFailures, this.cfg, this.random);
  }

  /** Snapshot for the debug screen. */
  async status(): Promise<{
    depth: number;
    dead: number;
    draining: boolean;
    nextAttemptAt: number | null;
    consecutiveFailures: number;
  }> {
    return {
      depth: await this.store.count(),
      dead: await this.store.deadCount(),
      draining: this.inFlight !== null,
      nextAttemptAt: this.nextAttemptAt,
      consecutiveFailures: this.consecutiveFailures,
    };
  }
}
