/**
 * Whether to tell the worker that the server ended their shift, and in what
 * words. See ADR-020.
 */

import type { LocalStatus } from '../queue/sqlite';

export interface ShiftAlert {
  title: string;
  body: string;
  /** Night: no sound or vibration. */
  quiet: boolean;
}

export interface ShiftAlerts {
  show(alert: ShiftAlert): Promise<void>;
  clear(): Promise<void>;
}

// Phone-local hours. Guesses, and wrong for a night shift.
const QUIET_FROM_HOUR = 21;
const QUIET_UNTIL_HOUR = 7;

export function shiftAlertFor(current: LocalStatus | null, now: Date): ShiftAlert | null {
  if (current?.status !== 'off_shift' || current.source !== 'server') return null;

  const ended = new Date(current.recordedAt);
  const weekday = ended.toLocaleDateString([], { weekday: 'short' });
  const time = ended.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const hour = now.getHours();

  return {
    title: 'Your shift was ended for you',
    body:
      `Ended ${weekday} ${time}, because your phone had not moved for a long time. ` +
      'If you are working, open the app and tap Start work.',
    quiet: hour >= QUIET_FROM_HOUR || hour < QUIET_UNTIL_HOUR,
  };
}

/** Makes the alert match the current status. Never rejects: it must not cost a reading. */
export async function updateShiftAlert(
  readCurrent: () => Promise<LocalStatus | null>,
  alerts: ShiftAlerts,
  now: Date,
): Promise<void> {
  try {
    const alert = shiftAlertFor(await readCurrent(), now);
    await (alert ? alerts.show(alert) : alerts.clear());
  } catch (err) {
    console.warn('[shift alert]', err instanceof Error ? err.message : String(err));
  }
}
