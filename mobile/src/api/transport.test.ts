import { HttpTransport } from './transport';
import type { OutboxItem } from '../queue/types';
import { at } from '../testing';

function item(id: string, kind: OutboxItem['kind'] = 'position'): OutboxItem {
  return {
    id,
    kind,
    recordedAt: '2026-09-05T10:00:00.000Z',
    payload: { reading_id: id, lat: 49.28, lon: -123.12 },
    attempts: 0,
    lastError: null,
    createdAt: '2026-09-05T10:00:00.000Z',
  };
}

/**
 * A stop report, where the outbox row id and the wire id are deliberately
 * different values — one stop is reported twice under a single event_id.
 */
function stopReport(rowId: string, eventId: string, departed = false): OutboxItem {
  return {
    id: rowId,
    kind: 'stop_event',
    recordedAt: '2026-09-05T10:00:00.000Z',
    payload: {
      event_id: eventId,
      arrived_at: '2026-09-05T10:00:00.000Z',
      ...(departed ? { departed_at: '2026-09-05T10:20:00.000Z' } : {}),
      lat: 49.28,
      lon: -123.12,
    },
    attempts: 0,
    lastError: null,
    createdAt: '2026-09-05T10:00:00.000Z',
  };
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

describe('HttpTransport', () => {
  it('posts readings and stop events in one request', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return jsonResponse(202, { accepted: 1, accepted_stops: 1 });
    }) as unknown as typeof fetch;

    const transport = new HttpTransport({ baseUrl: 'http://api.test/', fetchImpl });
    await transport.send('device-1', [item('a'), item('b', 'stop_event')]);

    expect(calls).toHaveLength(1);
    expect(at(calls, 0, 'calls').url).toBe('http://api.test/v1/telemetry');

    const body = JSON.parse(at(calls, 0, 'calls').init.body as string);
    expect(body.device_id).toBe('device-1');
    expect(body.readings).toHaveLength(1);
    expect(body.stop_events).toHaveLength(1);
    // The device's send time is what lets the server compute clock offset.
    expect(typeof body.sent_at).toBe('string');
  });

  // The server reports which ids it refused, not which it took. Acceptance is
  // derived, so the server need not echo every id back.
  it('derives accepted ids from what was not rejected', async () => {
    const fetchImpl = (async () =>
      jsonResponse(202, {
        accepted: 2,
        accepted_stops: 0,
        rejected: [{ id: 'bad', reason: 'lat 991 out of range [-90, 90]' }],
      })) as unknown as typeof fetch;

    const transport = new HttpTransport({ baseUrl: 'http://api.test', fetchImpl });
    const outcome = await transport.send('d', [item('good1'), item('bad'), item('good2')]);

    expect(outcome).toEqual({
      kind: 'accepted',
      acceptedIds: ['good1', 'good2'],
      rejectedIds: ['bad'],
    });
  });

  // The server names ids from the payload; everything downstream of the
  // transport works in outbox row ids. For a position those are the same value
  // and the distinction is invisible. For a stop it is not: arrival and
  // departure are separate rows carrying one event_id, so a rejection has to be
  // matched on the wire id and translated back, or the refused rows are read as
  // accepted and deleted unreported.
  it('translates a rejected stop event back to every row that carried it', async () => {
    const fetchImpl = (async () =>
      jsonResponse(202, {
        accepted: 0,
        accepted_stops: 0,
        rejected_stops: [{ id: 'stop-event-1', reason: 'arrived_at is required' }],
      })) as unknown as typeof fetch;

    const transport = new HttpTransport({ baseUrl: 'http://api.test', fetchImpl });
    const outcome = await transport.send('d', [
      stopReport('row-a', 'stop-event-1'),
      stopReport('row-b', 'stop-event-1', true),
    ]);

    expect(outcome.kind).toBe('accepted');
    if (outcome.kind === 'accepted') {
      expect(outcome.rejectedIds.sort()).toEqual(['row-a', 'row-b']);
      expect(outcome.acceptedIds).toEqual([]);
    }
  });

  it('accepts both reports of a stop when the server refuses nothing', async () => {
    const fetchImpl = (async () =>
      jsonResponse(202, { accepted: 0, accepted_stops: 2 })) as unknown as typeof fetch;

    const transport = new HttpTransport({ baseUrl: 'http://api.test', fetchImpl });
    const outcome = await transport.send('d', [
      stopReport('row-a', 'stop-event-1'),
      stopReport('row-b', 'stop-event-1', true),
    ]);

    expect(outcome.kind).toBe('accepted');
    if (outcome.kind === 'accepted') {
      expect(outcome.acceptedIds.sort()).toEqual(['row-a', 'row-b']);
      expect(outcome.rejectedIds).toEqual([]);
    }
  });

  it('collects rejections from both readings and stop events', async () => {
    const fetchImpl = (async () =>
      jsonResponse(202, {
        accepted: 0,
        accepted_stops: 0,
        rejected: [{ id: 'r1', reason: 'bad reading' }],
        rejected_stops: [{ id: 's1', reason: 'bad stop' }],
      })) as unknown as typeof fetch;

    const transport = new HttpTransport({ baseUrl: 'http://api.test', fetchImpl });
    const outcome = await transport.send('d', [item('r1'), item('s1', 'stop_event')]);

    expect(outcome.kind).toBe('accepted');
    if (outcome.kind === 'accepted') {
      expect(outcome.rejectedIds.sort()).toEqual(['r1', 's1']);
      expect(outcome.acceptedIds).toEqual([]);
    }
  });

  describe('503 backpressure', () => {
    const cases: { name: string; header: string | null; expected: number }[] = [
      { name: 'seconds', header: '2', expected: 2000 },
      { name: 'zero', header: '0', expected: 0 },
      { name: 'missing', header: null, expected: 2000 },
      { name: 'nonsense', header: 'soon', expected: 2000 },
    ];

    it.each(cases)('reads Retry-After given as $name', async ({ header, expected }) => {
      const headers: Record<string, string> = header === null ? {} : { 'Retry-After': header };
      const fetchImpl = (async () =>
        new Response('{}', { status: 503, headers })) as unknown as typeof fetch;

      const transport = new HttpTransport({ baseUrl: 'http://api.test', fetchImpl });
      const outcome = await transport.send('d', [item('a')]);

      expect(outcome).toEqual({ kind: 'shed', retryAfterMs: expected });
    });
  });

  it('treats a 4xx as our bug rather than a transient fault', async () => {
    const fetchImpl = (async () =>
      new Response('{"error":"batch must contain readings or stop_events"}', {
        status: 400,
      })) as unknown as typeof fetch;

    const transport = new HttpTransport({ baseUrl: 'http://api.test', fetchImpl });
    const outcome = await transport.send('d', [item('a')]);

    expect(outcome.kind).toBe('rejected');
    if (outcome.kind === 'rejected') expect(outcome.reason).toMatch(/400/);
  });

  it('treats a 5xx as transient', async () => {
    const fetchImpl = (async () =>
      new Response('upstream exploded', { status: 502 })) as unknown as typeof fetch;

    const transport = new HttpTransport({ baseUrl: 'http://api.test', fetchImpl });
    const outcome = await transport.send('d', [item('a')]);

    expect(outcome.kind).toBe('unavailable');
  });

  it('treats a network failure as transient', async () => {
    const fetchImpl = (async () => {
      throw new TypeError('Network request failed');
    }) as unknown as typeof fetch;

    const transport = new HttpTransport({ baseUrl: 'http://api.test', fetchImpl });
    const outcome = await transport.send('d', [item('a')]);

    expect(outcome).toEqual({ kind: 'unavailable', reason: 'Network request failed' });
  });

  it('reports a timeout in terms a human reads', async () => {
    const fetchImpl = (async () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }) as unknown as typeof fetch;

    const transport = new HttpTransport({ baseUrl: 'http://api.test', fetchImpl });
    const outcome = await transport.send('d', [item('a')]);

    expect(outcome).toEqual({ kind: 'unavailable', reason: 'request timed out' });
  });

  // Accepted, but we cannot tell which items landed. Treating it as transient
  // means a resend, which the server's idempotency absorbs — the safe direction
  // to be wrong in, since assuming success would delete data on a guess.
  it('retries when a 202 body cannot be parsed', async () => {
    const fetchImpl = (async () =>
      new Response('not json at all', {
        status: 202,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch;

    const transport = new HttpTransport({ baseUrl: 'http://api.test', fetchImpl });
    const outcome = await transport.send('d', [item('a')]);

    expect(outcome.kind).toBe('unavailable');
  });

  it('does not double up slashes in the URL', async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      return jsonResponse(202, { accepted: 1, accepted_stops: 0 });
    }) as unknown as typeof fetch;

    for (const base of ['http://api.test', 'http://api.test/', 'http://api.test///']) {
      await new HttpTransport({ baseUrl: base, fetchImpl }).send('d', [item('a')]);
    }

    expect(urls).toEqual([
      'http://api.test/v1/telemetry',
      'http://api.test/v1/telemetry',
      'http://api.test/v1/telemetry',
    ]);
  });
});

/**
 * Status events and queue depth, added by slice 7b.
 *
 * Kept in their own block because they test a different property than the rest
 * of the file: not how a response is interpreted, but what the request says
 * about the device itself.
 */
describe('HttpTransport, worker status and queue depth', () => {
  function statusEvent(id: string, status = 'working'): OutboxItem {
    return {
      id,
      kind: 'status_event',
      recordedAt: '2026-12-21T08:04:00.000Z',
      // A status event's row id and wire id are the same value — it is reported
      // once, unlike a stop. See makeStatusItem.
      payload: { event_id: id, status, recorded_at: '2026-12-21T08:04:00.000Z' },
      attempts: 0,
      lastError: null,
      createdAt: '2026-12-21T08:04:00.000Z',
    };
  }

  function capture() {
    const calls: { init: RequestInit }[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      calls.push({ init });
      return jsonResponse(202, { accepted: 0, accepted_stops: 0, accepted_status: 1 });
    }) as unknown as typeof fetch;
    return { calls, fetchImpl };
  }

  it('posts status events in their own array', async () => {
    const { calls, fetchImpl } = capture();
    const transport = new HttpTransport({ baseUrl: 'http://api.test', fetchImpl });

    await transport.send('device-1', [statusEvent('s1'), item('p1')]);

    const body = JSON.parse(at(calls, 0, 'calls').init.body as string);
    expect(body.status_events).toHaveLength(1);
    expect(body.status_events[0].status).toBe('working');
    // Not mixed into readings: the server validates and stores them separately.
    expect(body.readings).toHaveLength(1);
  });

  it('reports queue depth when the caller supplies it', async () => {
    const { calls, fetchImpl } = capture();
    const transport = new HttpTransport({ baseUrl: 'http://api.test', fetchImpl });

    await transport.send('device-1', [statusEvent('s1')], 417);

    const body = JSON.parse(at(calls, 0, 'calls').init.body as string);
    expect(body.queue_depth).toBe(417);
  });

  it('reports a depth of zero as zero, not as absent', async () => {
    const { calls, fetchImpl } = capture();
    const transport = new HttpTransport({ baseUrl: 'http://api.test', fetchImpl });

    await transport.send('device-1', [statusEvent('s1')], 0);

    const body = JSON.parse(at(calls, 0, 'calls').init.body as string);
    // An empty queue is a real, useful measurement — it is the only state in
    // which a timesheet can be trusted as complete. Dropping it would make a
    // drained device indistinguishable from one that never reported.
    expect(body.queue_depth).toBe(0);
  });

  it('omits queue depth entirely when the caller does not know it', async () => {
    const { calls, fetchImpl } = capture();
    const transport = new HttpTransport({ baseUrl: 'http://api.test', fetchImpl });

    await transport.send('device-1', [statusEvent('s1')]);

    const body = JSON.parse(at(calls, 0, 'calls').init.body as string);
    // Absent, so the server stores NULL. "Not reported" must stay
    // distinguishable from "empty".
    expect('queue_depth' in body).toBe(false);
  });

  it('matches a rejected status event back to its outbox row', async () => {
    const fetchImpl = (async () =>
      jsonResponse(202, {
        accepted: 0,
        accepted_stops: 0,
        accepted_status: 0,
        rejected_status: [{ id: 's2', reason: 'unknown status' }],
      })) as unknown as typeof fetch;

    const transport = new HttpTransport({ baseUrl: 'http://api.test', fetchImpl });
    const outcome = await transport.send('device-1', [statusEvent('s1'), statusEvent('s2', 'nope')]);

    expect(outcome.kind).toBe('accepted');
    if (outcome.kind !== 'accepted') throw new Error('expected accepted');
    expect(outcome.rejectedIds).toEqual(['s2']);
    expect(outcome.acceptedIds).toEqual(['s1']);
  });
});

describe('server_status in the reply', () => {
  async function told(server_status: unknown) {
    const fetchImpl = (async () =>
      jsonResponse(202, { accepted: 1, accepted_stops: 0, accepted_status: 0, server_status })) as unknown as typeof fetch;
    const transport = new HttpTransport({ baseUrl: 'http://api.test', fetchImpl });
    const outcome = await transport.send('d', [item('a')]);
    if (outcome.kind !== 'accepted') throw new Error(`unexpected outcome ${outcome.kind}`);
    // Whatever the field holds, the delivery itself stands.
    expect(outcome.acceptedIds).toEqual(['a']);
    return outcome.serverStatus;
  }

  it('is read, with the timestamp in the local format', async () => {
    // Go drops trailing zeros. Compared as text, "…:00Z" would sort after
    // "…:00.500Z" and the wrong event would be the newest.
    expect(
      await told({ event_id: 'e1', status: 'off_shift', recorded_at: '2026-12-21T17:02:00Z' }),
    ).toEqual({ eventId: 'e1', status: 'off_shift', recordedAt: '2026-12-21T17:02:00.000Z' });
  });

  it.each([
    ['absent', undefined],
    ['null', null],
    ['a status this app does not know', { event_id: 'e', status: 'on_leave', recorded_at: '2026-12-21T17:02:00Z' }],
    ['an unreadable time', { event_id: 'e', status: 'off_shift', recorded_at: 'yesterday' }],
    ['a missing id', { status: 'off_shift', recorded_at: '2026-12-21T17:02:00Z' }],
  ])('is ignored when it is %s', async (_name, value) => {
    expect(await told(value)).toBeUndefined();
  });
});
