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
import { declare, type StatusDeps } from './service';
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
