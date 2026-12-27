/**
 * How a status is described on screen: word, colour, evidence line, sync line.
 *
 * Pure, and separate from the component, for the same reason
 * `route/selection.ts` is: these are the decisions worth asserting on, and a
 * test that drives them through a rendered tree is testing React rather than
 * the rules.
 */

import type { WorkerStatus } from './transitions';
import { tracksLocation } from './transitions';

/**
 * Palette keys, not colours.
 *
 * The literal hex values live in the screen's StyleSheet beside the rest of
 * App.tsx's GitHub-dark palette. Returning a key keeps this module free of
 * styling and lets the test assert intent ("working reads as good") rather
 * than pinning a hex string that a palette change would break for no reason.
 */
export type StatusTone = 'good' | 'warn' | 'info' | 'dim';

export interface StatusPresentation {
  /** The state, as the one word the banner shows. Never a verb. */
  word: string;
  tone: StatusTone;
  /** Whether GPS is running, as a fact about this state. */
  trackingOn: boolean;
  /**
   * One line explaining what tracking is doing, shown only where the state
   * makes it non-obvious. `null` where "Location tracking on" says everything
   * and a second sentence would be noise.
   */
  trackingNote: string | null;
}

export function present(status: WorkerStatus | null): StatusPresentation {
  switch (status) {
    case null:
      return {
        word: 'No status yet',
        tone: 'dim',
        trackingOn: false,
        trackingNote: 'Tracking starts when you start work.',
      };
    case 'working':
      return { word: 'Working', tone: 'good', trackingOn: true, trackingNote: null };
    case 'on_break':
      return { word: 'On break', tone: 'warn', trackingOn: true, trackingNote: null };
    case 'off_shift':
      return {
        word: 'Off shift',
        tone: 'info',
        trackingOn: true,
        // Says the quiet part out loud. A worker who believes tracking stopped
        // at the end of the day, and finds out otherwise later, has been
        // misled by the interface — so the interface says it first.
        trackingNote: 'Tracking continues off shift, for vehicle recovery.',
      };
    case 'privacy':
      return {
        word: 'Privacy mode',
        tone: 'dim',
        trackingOn: false,
        trackingNote:
          'No positions are being recorded. Your dispatcher can see that privacy mode is on, not where you are.',
      };
  }
}

/**
 * Explains a shift the worker did not end themselves, or null for any other
 * status.
 *
 * Without it the screen would say "Off shift" to somebody who never pressed the
 * button. Says why, what to do now, and what to do if the time is wrong, since
 * these are their paid hours. See ADR-016.
 */
export function endedForYouNote(
  status: WorkerStatus | null,
  source: 'worker' | 'server' | undefined,
): string | null {
  if (status !== 'off_shift' || source !== 'server') return null;
  return (
    'This shift was ended for you, because your phone had not moved for a long time. ' +
    'If you are working, tap Start work. If the end time is wrong, tell your dispatcher.'
  );
}

/**
 * Guards the presentation against disagreeing with the state machine.
 *
 * `trackingOn` is written out by hand above because the copy differs per state,
 * and a hand-written duplicate of a rule is exactly the thing that drifts. This
 * is asserted in the test rather than at runtime.
 */
export function presentationAgreesWithMachine(status: WorkerStatus | null): boolean {
  return present(status).trackingOn === tracksLocation(status);
}

/**
 * "6h 12m", "12m", "just now".
 *
 * Minutes, never seconds: this is read at a glance by someone holding a tool,
 * and a ticking seconds counter invites staring at it. Hours are not collapsed
 * into days — an "off shift for 3d" reading is useful, but a working period
 * measured in days is a defect worth seeing in full.
 */
export function formatElapsed(ms: number): string {
  if (ms < 0) return 'just now';
  const totalMinutes = Math.floor(ms / 60_000);
  if (totalMinutes < 1) return 'just now';
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${minutes}m`;
  return `${hours}h ${minutes}m`;
}

/**
 * The since-line under the banner: "since 08:04 · 6h 12m".
 *
 * The clock is formatted in device-local time deliberately. Everything is
 * stored UTC (ADR-014 point 7) and converted for display only — a worker reads
 * the time on their own wrist, not the server's.
 */
export function formatSince(since: Date, now: Date): string {
  const clock = since.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return `since ${clock} · ${formatElapsed(now.getTime() - since.getTime())}`;
}

export type SyncTone = 'dim' | 'good';

export interface SyncLine {
  text: string;
  tone: SyncTone;
}

/**
 * Honest sync state.
 *
 * Deliberately carries no clock, which is a correction to the design brief.
 * "Sent 14:32" would need a confirmation timestamp this side cannot honestly
 * produce: the outbox deletes a row once the server takes it and keeps no
 * record of when, and the screen only observes the row's absence at its next
 * poll — which is usually long after, and may be a session later. Writing the
 * observation time would be a clock that looks precise and is not, which is the
 * same failure as a premature tick wearing a different face.
 *
 * What is left is true: either there are declarations still queued, or there
 * are none. A queued event is `dim`, not `warn`, because offline is the normal
 * operating condition for this app — colouring it as a fault would train the
 * worker to ignore the one colour that should mean something.
 */
export function syncLine(pendingCount: number): SyncLine {
  if (pendingCount > 0) {
    const noun = pendingCount === 1 ? 'change' : 'changes';
    return { text: `Waiting to send · ${pendingCount} ${noun} queued`, tone: 'dim' };
  }
  return { text: 'All changes sent', tone: 'good' };
}
