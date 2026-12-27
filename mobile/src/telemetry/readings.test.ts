/**
 * Outbox item construction.
 *
 * `uuid` is ESM and jest-expo does not transform it, which is why this module
 * had no test before slice 7b. Mocked rather than widening
 * `transformIgnorePatterns`, which would change how every other test compiles.
 * The counter is deliberate: the id-space assertions below would pass
 * vacuously against a mock returning a constant.
 */

import { makeStatusItem, makeStopItem, makePositionItem } from './readings';
jest.mock('react-native-get-random-values', () => ({}));
jest.mock('uuid', () => {
  let n = 0;
  return { v7: () => `uuid-${++n}` };
});

describe('makeStatusItem', () => {
  const at = new Date('2026-12-21T08:04:00.000Z');

  it('puts the status on the wire in snake_case', () => {
    const payload = makeStatusItem({ status: 'on_break', recordedAt: at }).payload as Record<
      string,
      unknown
    >;

    expect(payload.status).toBe('on_break');
    expect(payload.recorded_at).toBe('2026-12-21T08:04:00.000Z');
  });

  it('stores the timestamp in UTC', () => {
    // ADR-014 point 7. `.toISOString()` is UTC by definition, so this asserts
    // the exact string rather than a parsed value that could hide an offset.
    const item = makeStatusItem({ status: 'working', recordedAt: at });
    expect(item.recordedAt).toBe('2026-12-21T08:04:00.000Z');
    expect(item.recordedAt.endsWith('Z')).toBe(true);
  });

  /**
   * The subtle one. A status event is reported *once*, so one id serves as both
   * the outbox row id and the wire `event_id` — the same arrangement as a
   * position, and the opposite of a stop, which is reported twice under one
   * event_id and therefore needs two distinct row ids.
   *
   * Getting this backwards does not fail loudly. Reusing a row id would make
   * the outbox's INSERT OR IGNORE silently discard the second write.
   */
  it('uses one id for both the outbox row and the wire event', () => {
    const item = makeStatusItem({ status: 'working', recordedAt: at });
    expect((item.payload as { event_id: string }).event_id).toBe(item.id);
  });

  it('keeps a stop report`s row id distinct from its event id, unlike a status', () => {
    const stop = makeStopItem({ eventId: 'stop-event-1', arrivedAt: at, lat: 1, lon: 2 });
    expect((stop.payload as { event_id: string }).event_id).toBe('stop-event-1');
    expect(stop.id).not.toBe('stop-event-1');

    const position = makePositionItem({ lat: 1, lon: 2, recordedAt: at });
    expect((position.payload as { reading_id: string }).reading_id).toBe(position.id);
  });

  it('gives each declaration a fresh id, so a correction is a new event', () => {
    const first = makeStatusItem({ status: 'working', recordedAt: at });
    const second = makeStatusItem({ status: 'on_break', recordedAt: at });
    // Append-only: a correction is a second event, never a rewrite of the
    // first. Identical ids would make the server deduplicate the correction
    // away.
    expect(first.id).not.toBe(second.id);
  });

  it('omits lat and lon rather than sending nulls', () => {
    const payload = makeStatusItem({ status: 'privacy', recordedAt: at }).payload as Record<
      string,
      unknown
    >;
    // The server treats an absent optional field as "not reported". Sending an
    // explicit null means the same thing and costs bytes on a metered radio.
    expect('lat' in payload).toBe(false);
    expect('lon' in payload).toBe(false);
  });

  it('carries a position when one is supplied', () => {
    const payload = makeStatusItem({
      status: 'working',
      lat: 49.28,
      lon: -123.12,
      recordedAt: at,
    }).payload as Record<string, unknown>;

    expect(payload.lat).toBe(49.28);
    expect(payload.lon).toBe(-123.12);
  });

  it('marks the row as a status event so the transport routes it', () => {
    expect(makeStatusItem({ status: 'working', recordedAt: at }).kind).toBe('status_event');
  });

  it('starts with no attempts and no error', () => {
    const item = makeStatusItem({ status: 'working', recordedAt: at });
    expect(item.attempts).toBe(0);
    expect(item.lastError).toBeNull();
  });
});
