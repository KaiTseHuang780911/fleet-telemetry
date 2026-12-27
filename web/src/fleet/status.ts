/**
 * How the board reads a worker's declared status.
 *
 * Pure, and in its own module beside the screen for the same reason
 * `reconciliation/histogram.ts` and `vehicle/activity.ts` are: the decisions
 * here are the part worth testing, and they are testable without rendering.
 *
 * The design decision this encodes is the one in ADR-014's Context. The board
 * already had a signal for "this vehicle has gone quiet" — the freshness dot
 * and the red age — and it meant *something is wrong*. Privacy mode produces an
 * identically quiet vehicle with nothing wrong at all. Painting that row with
 * the fault colours is the dashboard crying wolf about the one silence it fully
 * understands, so declared silence takes the alarm off and says why instead.
 */

import type { FleetVehicle, StatusSource, WorkerStatusValue } from '../api/types';

/**
 * What the position stream says about a vehicle's motion — ADR-014 §5.
 *
 * Four cases rather than the two the ADR names (`stationary`, `travelling`),
 * because the two it names are not separable from the two ways the answer can
 * be absent. A vehicle with no fixes at all and a vehicle parked since Tuesday
 * are both "stationary", and telling a dispatcher they are the same thing is
 * the mistake this whole phase is about.
 */
export type Motion =
  | { kind: 'moving' }
  /** Last moved at a known time inside the horizon. */
  | { kind: 'still'; since: string }
  /** Has fixes, but none of them moving inside the horizon. */
  | { kind: 'long-still' }
  /** No usable position at all. Not "stationary" — unknown. */
  | { kind: 'unknown' };

/**
 * Reads motion from a board row.
 *
 * `moving` is `last_moved_at` equal to the newest fix's `recorded_at`: the most
 * recent thing we heard was itself movement. Both values come from the same
 * `positions` row when that is true, so the comparison is exact rather than a
 * tolerance — but it is made on parsed milliseconds rather than on the strings,
 * because equal instants with different serialisations would otherwise read as
 * a parked vehicle.
 */
export function motionOf(v: FleetVehicle): Motion {
  if (v.latest === null) return { kind: 'unknown' };
  if (v.last_moved_at === null) return { kind: 'long-still' };

  const moved = new Date(v.last_moved_at).getTime();
  const newest = new Date(v.latest.recorded_at).getTime();
  if (moved >= newest) return { kind: 'moving' };

  return { kind: 'still', since: v.last_moved_at };
}

/**
 * The word shown in the Status column.
 *
 * Words, not a fifth dot colour. The 2026-12-22 critique of this screen found
 * the palette already overloaded — green means "fresh" here and "client source"
 * on the vehicle screen — and that two of its encodings were colour-only. A
 * label is unambiguous, survives greyscale, and needs no legend.
 *
 * An em dash for never-declared, not "unknown": every vehicle registered before
 * phase 7 is in that state, and "unknown" implies the question was asked.
 */
export function statusLabel(status: WorkerStatusValue | null | undefined): string {
  // `== null`, loosely, which in JavaScript is true for both null and
  // undefined and for nothing else — the one place loose equality is the
  // clearer tool. Both cases have to be handled and they mean the same thing on
  // screen, but they arise differently: null is the server saying "never
  // declared", undefined is an API older than this dashboard not sending the key
  // at all. The type says the key is always there and contract_test.go holds the
  // server to it, but a deployment where one is newer than the other is exactly
  // when a type is a claim rather than a fact.
  if (status == null) return '—';

  // No `default` branch, deliberately. The switch is exhaustive over
  // WorkerStatusValue, so adding a fifth status makes TypeScript report a
  // missing return here rather than silently rendering it as nothing.
  switch (status) {
    case 'working':
      return 'working';
    case 'on_break':
      return 'on break';
    case 'off_shift':
      return 'off shift';
    case 'privacy':
      return 'privacy';
  }
}

/**
 * Whether this status accounts for the vehicle being quiet.
 *
 * Only privacy mode does. `off_shift` keeps reporting on purpose — ADR-014
 * keeps location on off shift for vehicle recovery — so an off-shift vehicle
 * that has stopped reporting really has a problem, and must keep the alarm.
 * That asymmetry is the whole reason this is a function rather than a check for
 * `status !== null` at the call site.
 */
export function silenceIsDeclared(status: WorkerStatusValue | null | undefined): boolean {
  return status === 'privacy';
}

/**
 * The tooltip on a row whose silence was declared.
 *
 * Carries the "as of", because a privacy declaration made two minutes ago and
 * one made three days ago are different situations and the column's single word
 * cannot tell them apart.
 */
export function declaredSilenceTitle(label: string, age: string): string {
  return `Location reporting was switched off by the worker ${age}, not lost — ${label}.`;
}

/**
 * Whether this shift end is waiting for a person to confirm it — the backstop
 * in ADR-014 §6 closed a working period nobody ended.
 *
 * Both halves are needed. The server also writes `working`, when evidence that
 * arrived late shows a close was wrong; that restores the worker's own claim,
 * so there is nothing left to review.
 *
 * Unknown authorship reads as the worker's, for the same reason statusLabel
 * tolerates undefined: an API older than this dashboard omits the key, and
 * flagging a real declaration would be the more damaging error.
 */
export function needsReview(
  status: WorkerStatusValue | null | undefined,
  source: StatusSource | null | undefined,
): boolean {
  return status === 'off_shift' && source === 'server';
}

/**
 * The tooltip on a shift end that needs review.
 *
 * `age` is the last evidence of work, not when the worker stopped — the system
 * does not know that and must not imply it. The last sentence is there because
 * a phone out of coverage looks identical from here.
 */
export function needsReviewTitle(age: string): string {
  return (
    `The worker did not end this shift. The last evidence of work was ${age}, so the server ` +
    'ended it there. Confirm the real end time with the worker. If their phone was only ' +
    'offline, the shift reopens once its data arrives.'
  );
}
