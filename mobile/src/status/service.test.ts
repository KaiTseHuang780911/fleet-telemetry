/**
 * Applying a transition.
 *
 * The ordering assertions here are the point. ADR-014 requires privacy mode to
 * *announce itself before GPS stops* — an announcement written after the radio
 * goes quiet is one that may never exist, because the app can be killed in
 * between. So these tests record the call order and assert on it rather than
 * only on the fact that each call happened.
 */

/**
 * `uuid` ships as ESM and jest-expo does not transform it, so importing
 * `readings.ts` — which the service depends on — fails to parse under Jest.
 * Mocked here rather than widening `transformIgnorePatterns`, which would
 * change how all 252 existing tests are compiled to fix one import. The
 * polyfill alongside it is imported for its side effect only and has nothing to
 * do on Node.
 *
 * The counter matters: these tests assert that one declaration carries one id
 * across three places, which a mock returning a constant would satisfy
 * vacuously.
 */

import type { OutboxItem } from '../queue/types';
import type { LocalStatus } from '../queue/sqlite';
import { declare, FLUSH_TIMEOUT_MS, type StatusDeps } from './service';
jest.mock('react-native-get-random-values', () => ({}));
jest.mock('uuid', () => {
  let n = 0;
  return { v7: () => `test-uuid-${++n}` };
});

interface Recorder {
  deps: StatusDeps;
  calls: string[];
  enqueued: OutboxItem[];
  recorded: LocalStatus[];
}

function recorder(overrides: Partial<StatusDeps> = {}): Recorder {
  const calls: string[] = [];
  const enqueued: OutboxItem[] = [];
  const recorded: LocalStatus[] = [];

  const deps: StatusDeps = {
    enqueue: async (items) => {
      calls.push('enqueue');
      enqueued.push(...items);
    },
    recordStatusLocal: async (event) => {
      calls.push('recordLocal');
      recorded.push(event);
    },
    startTracking: async () => {
      calls.push('startTracking');
    },
    stopTracking: async () => {
      calls.push('stopTracking');
    },
    now: () => new Date('2026-12-21T08:04:00.000Z'),
    ...overrides,
  };

  return { deps, calls, enqueued, recorded };
}

describe('declare', () => {
  it('queues the declaration before it stops tracking', async () => {
    const r = recorder({ lastKnownPosition: () => ({ lat: 49.1, lon: -122.8 }) });

    const result = await declare(r.deps, 'off_shift', 'privacy');

    expect(result).toEqual({ ok: true, status: 'privacy' });
    // Durable before silent. If this order ever inverts, a worker who enters
    // privacy mode and immediately loses the process looks to the dispatcher
    // exactly like a dead battery — which is the one thing ADR-014 exists to
    // prevent.
    expect(r.calls).toEqual(['enqueue', 'recordLocal', 'stopTracking']);
  });

  it('attaches no position to a privacy declaration', async () => {
    const r = recorder({ lastKnownPosition: () => ({ lat: 49.1, lon: -122.8 }) });

    await declare(r.deps, 'off_shift', 'privacy');

    // The worker is asking not to be located. Recording where they were when
    // they asked is a technically-available answer to a question nobody asked.
    const payload = r.enqueued[0]?.payload as Record<string, unknown>;
    expect(payload).not.toHaveProperty('lat');
    expect(payload).not.toHaveProperty('lon');
    expect(r.recorded[0]?.lat).toBeUndefined();
    expect(r.recorded[0]?.lon).toBeUndefined();
  });

  it('attaches the last known position to every other declaration', async () => {
    const r = recorder({ lastKnownPosition: () => ({ lat: 49.1, lon: -122.8 }) });

    await declare(r.deps, null, 'working');

    const payload = r.enqueued[0]?.payload as Record<string, unknown>;
    expect(payload.lat).toBe(49.1);
    expect(payload.lon).toBe(-122.8);
  });

  it('declares without a position rather than waiting for one', async () => {
    // A worker starting the day in a basement car park still has to be able to
    // press the button.
    const r = recorder({ lastKnownPosition: () => null });

    const result = await declare(r.deps, null, 'working');

    expect(result.ok).toBe(true);
    const payload = r.enqueued[0]?.payload as Record<string, unknown>;
    expect(payload).not.toHaveProperty('lat');
    expect(payload.status).toBe('working');
  });

  it('works when the host supplies no position source at all', async () => {
    const r = recorder();
    await expect(declare(r.deps, null, 'working')).resolves.toEqual({
      ok: true,
      status: 'working',
    });
  });

  it('starts tracking when the new state tracks', async () => {
    const r = recorder();
    await declare(r.deps, 'privacy', 'working');
    expect(r.calls).toEqual(['enqueue', 'recordLocal', 'startTracking']);
  });

  it('resumes tracking on the way out of privacy mode', async () => {
    const r = recorder();
    await declare(r.deps, 'privacy', 'off_shift');
    // Off shift still tracks, for vehicle recovery.
    expect(r.calls).toContain('startTracking');
    expect(r.calls).not.toContain('stopTracking');
  });

  it('refuses an illegal transition without touching the queue', async () => {
    const r = recorder();

    const result = await declare(r.deps, 'working', 'privacy');

    expect(result).toEqual({
      ok: false,
      reason: 'cannot go from working to privacy',
    });
    // Nothing enqueued, nothing recorded, tracking untouched. The server would
    // accept this event on purpose; refusing it here is what keeps the rule
    // real rather than advisory.
    expect(r.calls).toEqual([]);
    expect(r.enqueued).toHaveLength(0);
  });

  it('refuses re-declaring the state already held', async () => {
    const r = recorder();
    const result = await declare(r.deps, 'working', 'working');
    expect(result.ok).toBe(false);
    expect(r.calls).toEqual([]);
  });

  it('stamps the declaration with the injected clock, in UTC', async () => {
    const r = recorder();

    await declare(r.deps, null, 'working');

    // ADR-014 point 7: everything is stored UTC and converted for display only.
    // `.toISOString()` is UTC by definition, so the assertion is on the exact
    // string rather than on a parsed value that could hide an offset.
    expect(r.enqueued[0]?.recordedAt).toBe('2026-12-21T08:04:00.000Z');
    expect(r.recorded[0]?.recordedAt).toBe('2026-12-21T08:04:00.000Z');
  });

  it('records locally under the same id it put on the wire', async () => {
    const r = recorder();

    await declare(r.deps, null, 'working');

    const item = r.enqueued[0];
    const payload = item?.payload as { event_id?: string };
    // One id, three places: the outbox row, the wire event_id, and the local
    // record. That is what makes the local table joinable to what the server
    // will hold, and what makes a resend idempotent.
    expect(payload.event_id).toBe(item?.id);
    expect(r.recorded[0]?.eventId).toBe(item?.id);
  });

  it('propagates a queue failure instead of claiming success', async () => {
    const calls: string[] = [];
    const r = recorder({
      enqueue: async () => {
        calls.push('enqueue');
        throw new Error('disk full');
      },
      recordStatusLocal: async () => {
        calls.push('recordLocal');
      },
      startTracking: async () => {
        calls.push('startTracking');
      },
    });

    // The screen catches this and names it. What matters here is that the
    // service does not swallow it and report ok, and above all does not change
    // tracking on the strength of a declaration that was never stored — a
    // worker whose GPS switched off against a failed write would be invisible
    // with nothing on either side saying why.
    await expect(declare(r.deps, null, 'working')).rejects.toThrow('disk full');
    expect(calls).toEqual(['enqueue']);
  });
});

/**
 * The flush, slice 7c.
 *
 * ADR-014 §4 asks for the flag to be *sent* before the GPS stops, not merely
 * written. 7b queued it and left delivery to the sync engine, which is right for
 * every transition except the one that switches off the thing that does the
 * delivering. These tests pin that the flush happens only there, that it happens
 * after the durable writes and before the radio goes quiet, and that it can
 * never cost the worker their declaration.
 */
describe('declare, flushing before the radio goes quiet', () => {
  it('flushes between recording the declaration and stopping GPS', async () => {
    const r = recorder({
      flush: async () => {
        r.calls.push('flush');
      },
    });

    await declare(r.deps, 'off_shift', 'privacy');

    // Durable, announced, then silent. A flush before `enqueue` would send an
    // empty queue; a flush after `stopTracking` is the bug 7c exists to fix.
    expect(r.calls).toEqual(['enqueue', 'recordLocal', 'flush', 'stopTracking']);
  });

  it('does not flush on a transition that keeps reporting', async () => {
    const r = recorder({
      flush: async () => {
        r.calls.push('flush');
      },
    });

    await declare(r.deps, 'working', 'on_break');

    // Still reporting, so the next ordinary drain carries it within seconds.
    // Forcing a send here would wake the radio on every button press.
    expect(r.calls).not.toContain('flush');
    expect(r.calls).toEqual(['enqueue', 'recordLocal', 'startTracking']);
  });

  it('stops GPS anyway when the flush fails', async () => {
    const r = recorder({
      flush: async () => {
        r.calls.push('flush');
        throw new Error('network unreachable');
      },
    });

    const result = await declare(r.deps, 'off_shift', 'privacy');

    // Offline is the normal case in the field. A worker standing in a basement
    // must still get privacy mode, and the event is already durable in both the
    // outbox and the local table — only its delivery is late.
    expect(result).toEqual({ ok: true, status: 'privacy' });
    expect(r.calls).toEqual(['enqueue', 'recordLocal', 'flush', 'stopTracking']);
  });

  it('stops GPS on the deadline rather than waiting out a hung flush', async () => {
    jest.useFakeTimers();
    try {
      let settle: (() => void) | undefined;
      const r = recorder({
        // Never resolves on its own. A captive portal that accepts the socket
        // and then says nothing looks exactly like this.
        flush: () =>
          new Promise<void>((resolve) => {
            settle = resolve;
          }),
        flushTimeoutMs: 5_000,
      });

      const pending = declare(r.deps, 'off_shift', 'privacy');

      // One millisecond short of the deadline, the race is still open and
      // tracking has not moved. The async variant lets pending promises settle
      // first, so this does not depend on how many awaits come before the race.
      await jest.advanceTimersByTimeAsync(4_999);
      expect(r.calls).toEqual(['enqueue', 'recordLocal']);

      await jest.advanceTimersByTimeAsync(1);

      await expect(pending).resolves.toEqual({ ok: true, status: 'privacy' });
      expect(r.calls).toEqual(['enqueue', 'recordLocal', 'stopTracking']);
      settle?.();
    } finally {
      jest.useRealTimers();
    }
  });

  it('declares normally when the host supplies no flush at all', async () => {
    const r = recorder();

    const result = await declare(r.deps, 'off_shift', 'privacy');

    // `flush` is optional so that a host without a sync engine — and every test
    // above this block — still gets a working declaration.
    expect(result).toEqual({ ok: true, status: 'privacy' });
    expect(r.calls).toEqual(['enqueue', 'recordLocal', 'stopTracking']);
  });

  it('defaults the deadline to five seconds', () => {
    // Pinned because it is the number a future reader will want to change, and
    // because the default living in the service rather than at each call site
    // is what keeps it one number.
    expect(FLUSH_TIMEOUT_MS).toBe(5_000);
  });
});

/**
 * Taking down the "your shift was ended for you" alert, slice 7g. Any button
 * press answers it, so any declaration removes it. See ADR-020.
 */
describe('declare, clearing the shift alert', () => {
  it.each([
    { from: 'off_shift' as const, to: 'working' as const },
    { from: 'working' as const, to: 'on_break' as const },
    { from: 'working' as const, to: 'off_shift' as const },
    { from: 'off_shift' as const, to: 'privacy' as const },
  ])('clears it after recording $from to $to', async ({ from, to }) => {
    const r = recorder({
      clearAlert: async () => {
        r.calls.push('clearAlert');
      },
    });

    expect(await declare(r.deps, from, to)).toEqual({ ok: true, status: to });

    // Recorded first: until then the server's close is still the current
    // status, and the alert is still true. Its place after that is left open.
    expect(r.calls.filter((c) => c === 'clearAlert')).toHaveLength(1);
    expect(r.calls.indexOf('clearAlert')).toBeGreaterThan(r.calls.indexOf('recordLocal'));
  });

  it('leaves it up when the transition is refused', async () => {
    const clearAlert = jest.fn().mockResolvedValue(undefined);
    const r = recorder({ clearAlert });

    const result = await declare(r.deps, 'working', 'privacy');

    expect(result.ok).toBe(false);
    expect(clearAlert).not.toHaveBeenCalled();
  });

  // Privacy delayed is privacy denied. The limit is the one the flush already
  // has: whatever is stuck, GPS stops within five seconds of the button.
  it('still goes into privacy mode when clearing it never finishes', async () => {
    jest.useFakeTimers();
    try {
      const clearAlert = jest.fn(() => new Promise<void>(() => undefined));
      const r = recorder({ clearAlert });

      // Not awaited, so a declare that hangs fails here and not as a timeout.
      const finished = jest.fn();
      void declare(r.deps, 'off_shift', 'privacy').then(finished);
      await jest.advanceTimersByTimeAsync(FLUSH_TIMEOUT_MS);

      expect(clearAlert).toHaveBeenCalledTimes(1);
      expect(r.calls).toEqual(['enqueue', 'recordLocal', 'stopTracking']);
      expect(finished).toHaveBeenCalledWith({ ok: true, status: 'privacy' });
    } finally {
      jest.useRealTimers();
    }
  });

  it('starts tracking even when clearing it fails', async () => {
    const clearAlert = jest.fn().mockRejectedValue(new Error('notifications unavailable'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const r = recorder({ clearAlert });

    const result = await declare(r.deps, 'off_shift', 'working');
    warn.mockRestore();

    // An alert that will not go away must not leave a worker untracked.
    expect(clearAlert).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ ok: true, status: 'working' });
    expect(r.calls).toEqual(['enqueue', 'recordLocal', 'startTracking']);
  });
});
