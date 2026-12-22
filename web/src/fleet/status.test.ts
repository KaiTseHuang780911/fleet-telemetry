import { describe, expect, it } from 'vitest';

import type { FleetVehicle, Position, WorkerStatusValue } from '../api/types';
import {
  declaredSilenceTitle,
  inferredStatusTitle,
  motionOf,
  silenceIsDeclared,
  statusLabel,
  wasInferred,
} from './status';

describe('statusLabel', () => {
  it('spells every status as something a dispatcher reads, not as the wire value', () => {
    // `on_break` and `off_shift` are the wire's words, not English. The board is
    // read by people, so the snake case does not reach the screen.
    expect(statusLabel('working')).toBe('working');
    expect(statusLabel('on_break')).toBe('on break');
    expect(statusLabel('off_shift')).toBe('off shift');
    expect(statusLabel('privacy')).toBe('privacy');
  });

  it('shows an em dash rather than "unknown" when nothing was declared', () => {
    // Every vehicle registered before phase 7 is in this state, so it is the
    // common case. "Unknown" would imply the question was asked and refused.
    expect(statusLabel(null)).toBe('—');
  });

  it('survives an API older than this dashboard, which omits the key entirely', () => {
    // Not a hypothetical: the binary serving :8080 on the development machine
    // predates 7c, so `worker_status` is absent rather than null and the field
    // reads as undefined. Without this the cell rendered blank — React drops an
    // undefined child silently, so a missing label looks like a styling bug
    // rather than a version skew.
    expect(statusLabel(undefined)).toBe('—');
    expect(silenceIsDeclared(undefined)).toBe(false);
  });

  it('leaves no status without a label', () => {
    // The switch is exhaustive over WorkerStatusValue | null and TypeScript
    // enforces that at compile time, but a fifth status added to the database's
    // CHECK constraint would reach here as a run-time string. This asserts the
    // compile-time set is the whole set.
    const all: (WorkerStatusValue | null)[] = ['working', 'on_break', 'off_shift', 'privacy', null];
    for (const s of all) {
      expect(statusLabel(s)).not.toBe('');
    }
  });
});

describe('silenceIsDeclared', () => {
  it('is true only for privacy mode', () => {
    expect(silenceIsDeclared('privacy')).toBe(true);
  });

  it('is false for off shift, which keeps reporting on purpose', () => {
    // This is the asymmetry the function exists for. ADR-014 keeps location on
    // off shift for vehicle recovery, so an off-shift vehicle that has gone
    // quiet genuinely has a problem and must keep the fault styling. Treating
    // "declared something" as "declared silence" would hide it.
    expect(silenceIsDeclared('off_shift')).toBe(false);
    expect(silenceIsDeclared('working')).toBe(false);
    expect(silenceIsDeclared('on_break')).toBe(false);
  });

  it('is false when nothing was declared', () => {
    // A silent vehicle that has never declared anything is exactly the case the
    // red age exists for.
    expect(silenceIsDeclared(null)).toBe(false);
  });
});

describe('declaredSilenceTitle', () => {
  it('says the reporting was switched off rather than lost, and when', () => {
    const title = declaredSilenceTitle('privacy', '3 d ago');
    expect(title).toContain('switched off by the worker');
    expect(title).toContain('3 d ago');
    // The word "lost" appears as the thing being denied. A dispatcher reading
    // only the tooltip has to come away knowing this is not a fault.
    expect(title).toContain('not lost');
  });
});

/**
 * Moving status, slice 7d — ADR-014 §5.
 *
 * The server decides what "moving" means; this decides how to read its answer.
 * The case worth testing hardest is the boundary between "moving now" and
 * "parked", because it is a timestamp comparison rather than a flag and a
 * wrong inequality would report every parked vehicle as in motion.
 */

const AT = '2026-12-22T12:00:00.000Z';

function position(recordedAt: string): Position {
  return {
    reading_id: '01a28667-80c7-709f-9671-54936045ff3d',
    vehicle_id: '11111111-1111-7111-8111-111111111111',
    recorded_at: recordedAt,
    received_at: recordedAt,
    lat: 49.05915,
    lon: -122.7809,
  };
}

function row(latest: Position | null, lastMovedAt: string | null): FleetVehicle {
  return {
    id: '11111111-1111-7111-8111-111111111111',
    external_id: 'device-a',
    label: 'device-a',
    created_at: '2026-09-16T00:00:00Z',
    last_reported_at: latest?.recorded_at ?? null,
    latest,
    worker_status: null,
    worker_status_at: null,
    worker_status_source: null,
    last_moved_at: lastMovedAt,
  };
}

describe('motionOf', () => {
  it('is moving when the newest fix is itself a moving one', () => {
    // Same positions row on both sides, so the two timestamps are the same
    // instant. This is what "travelling" means in ADR-014 §5.
    expect(motionOf(row(position(AT), AT))).toEqual({ kind: 'moving' });
  });

  it('is still when the vehicle moved earlier but its newest fix did not', () => {
    const moved = '2026-12-22T09:30:00.000Z';
    expect(motionOf(row(position(AT), moved))).toEqual({ kind: 'still', since: moved });
  });

  it('compares instants, not strings', () => {
    // The same moment with a different offset. Postgres serialises timestamptz
    // in the session's zone, and the two laterals are free to render the same
    // instant differently; a string comparison would call this parked.
    expect(motionOf(row(position('2026-12-22T12:00:00.000Z'), '2026-12-22T04:00:00.000-08:00'))).toEqual({
      kind: 'moving',
    });
  });

  it('is long-still when nothing moving falls inside the horizon', () => {
    // The server returns null for both "never moved" and "not moved lately",
    // and the screen must not invent a duration for either.
    expect(motionOf(row(position(AT), null))).toEqual({ kind: 'long-still' });
  });

  it('is unknown, not stationary, for a vehicle with no fixes', () => {
    // A registered device that has never uploaded has not been observed to be
    // still — it has not been observed at all. Reporting it as stationary is
    // the same conflation ADR-014's Context complains about.
    expect(motionOf(row(null, null))).toEqual({ kind: 'unknown' });
  });

  it('does not read the device’s own motion_state', () => {
    // ADR-014 §5: the device's motionFrom uses 0.5 and 2.5 m/s against the
    // server's 1.0, so a fix at 0.7 m/s is "walking" there and stationary here.
    // The moment anything depends on it the two disagree by construction, which
    // is the failure ADR-012 was written about.
    const driving: Position = { ...position(AT), motion_state: 'driving', speed_mps: 14 };
    expect(motionOf(row(driving, null))).toEqual({ kind: 'long-still' });
  });
});

/**
 * Authorship, slice 7e — ADR-014 §6.
 *
 * The server closes a working period nobody ended. These two functions are the
 * difference between a dashboard that shows that honestly and one that passes
 * a machine's inference off as a person's word.
 */
describe('wasInferred', () => {
  it('is true only for a status the server authored', () => {
    expect(wasInferred('server')).toBe(true);
    expect(wasInferred('worker')).toBe(false);
  });

  it('treats unknown authorship as the worker’s', () => {
    // Null is a vehicle with no status at all; undefined is an API older than
    // this dashboard, which omits the key. Every status written before 7e was
    // genuinely a button press, and marking real declarations as inferred is
    // the more damaging of the two possible errors here — it would put a
    // provenance warning on a fact that has nothing wrong with it.
    expect(wasInferred(null)).toBe(false);
    expect(wasInferred(undefined)).toBe(false);
  });
});

describe('inferredStatusTitle', () => {
  it('says the server closed it, and declines to claim when work stopped', () => {
    const title = inferredStatusTitle('5h ago');
    expect(title).toContain('Nobody ended this shift');
    expect(title).toContain('5h ago');
    // The timestamp is the last evidence, not the moment work stopped — the
    // system does not know the latter and the tooltip must not imply it.
    expect(title).toContain('last evidence');
    expect(title).toContain('Not a declaration by the worker');
  });
});
