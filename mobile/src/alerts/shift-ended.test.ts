/**
 * When the phone says the server ended a shift, and when it stays quiet.
 *
 * The rules are ADR-020's. Every date here is built from local components,
 * because the quiet hours are the phone's own clock: a test written in UTC
 * would pass on CI and fail on a laptop, or the other way round.
 */

import type { LocalStatus } from '../queue/sqlite';
import { shiftAlertFor, updateShiftAlert, type ShiftAlert, type ShiftAlerts } from './shift-ended';

/** December 2026, phone-local. The 21st is a Monday. */
function local(day: number, hour: number, minute = 0, second = 0): Date {
  return new Date(2026, 11, day, hour, minute, second);
}

const ENDED_AT = local(21, 17, 2);
const TUESDAY_MORNING = local(22, 9, 30);

function status(overrides: Partial<LocalStatus> = {}): LocalStatus {
  return {
    eventId: 's1',
    status: 'off_shift',
    recordedAt: ENDED_AT.toISOString(),
    source: 'server',
    ...overrides,
  };
}

/** Fails the test here rather than with a null dereference three lines later. */
function alertFor(current: LocalStatus | null, now: Date): ShiftAlert {
  const alert = shiftAlertFor(current, now);
  if (alert === null) throw new Error('expected an alert, got null');
  return alert;
}

describe('shiftAlertFor', () => {
  it('says the shift was ended, why, and what to do about it', () => {
    const alert = alertFor(status(), TUESDAY_MORNING);

    expect(alert.title).toBe('Your shift was ended for you');
    expect(alert.body.startsWith('Ended ')).toBe(true);
    expect(
      alert.body.endsWith(
        ', because your phone had not moved for a long time. ' +
          'If you are working, open the app and tap Start work.',
      ),
    ).toBe(true);
  });

  // The two can be a night or a weekend apart, and these are paid hours.
  it('gives the time the shift ended, not the time the phone heard', () => {
    const { body } = alertFor(status(), TUESDAY_MORNING);

    // Loose on purpose: 17:02 and 5:02 PM are both right. The weekday is what
    // catches UTC, which is already Tuesday at this moment in the Americas.
    const weekday = ENDED_AT.toLocaleDateString([], { weekday: 'short' });
    expect(body).toContain(weekday);
    expect(body).toMatch(/\b(17|0?5)\D02\b/);

    expect(alertFor(status(), local(23, 14, 45)).body).toBe(body);
    const otherClose = status({ recordedAt: local(20, 15, 41).toISOString() });
    expect(alertFor(otherClose, TUESDAY_MORNING).body).not.toBe(body);
  });

  const silent: { name: string; current: LocalStatus | null }[] = [
    { name: 'no status at all', current: null },
    { name: 'a shift the worker ended', current: status({ source: 'worker' }) },
    // Absent means the worker. See LocalStatus.
    { name: 'a shift ended with no source recorded', current: status({ source: undefined }) },
    { name: 'a close the server withdrew', current: status({ status: 'working' }) },
    { name: 'a break written by the server', current: status({ status: 'on_break' }) },
    { name: 'privacy written by the server', current: status({ status: 'privacy' }) },
    {
      name: 'work the worker started',
      current: status({ status: 'working', source: 'worker' }),
    },
  ];

  it.each(silent)('has nothing to say about $name', ({ current }) => {
    expect(shiftAlertFor(current, TUESDAY_MORNING)).toBeNull();
  });
});

describe('quiet hours', () => {
  const boundaries: { name: string; now: Date; quiet: boolean }[] = [
    { name: '20:59, the last loud minute', now: local(21, 20, 59, 59), quiet: false },
    { name: '21:00', now: local(21, 21, 0), quiet: true },
    { name: 'midnight', now: local(22, 0, 0), quiet: true },
    // The usual case: forgotten at 17:00, swept 8 hours later.
    { name: '01:02', now: local(22, 1, 2), quiet: true },
    { name: '06:59, the last quiet minute', now: local(22, 6, 59, 59), quiet: true },
    { name: '07:00', now: local(22, 7, 0), quiet: false },
  ];

  it.each(boundaries)('at $name, quiet is $quiet', ({ now, quiet }) => {
    expect(alertFor(status(), now).quiet).toBe(quiet);
  });

  it('goes by the time now, not the time the shift ended', () => {
    const endedAtNight = status({ recordedAt: local(21, 23, 30).toISOString() });
    expect(alertFor(endedAtNight, local(22, 10, 0)).quiet).toBe(false);
  });
});

describe('updateShiftAlert', () => {
  /** Records what the phone was told to do. `broken` makes that call reject. */
  function fakeAlerts(broken?: 'show' | 'clear') {
    const calls: ('clear' | ShiftAlert)[] = [];
    const alerts: ShiftAlerts = {
      show: async (alert) => {
        calls.push(alert);
        if (broken === 'show') throw new Error('notifications unavailable');
      },
      clear: async () => {
        calls.push('clear');
        if (broken === 'clear') throw new Error('notifications unavailable');
      },
    };
    return { alerts, calls };
  }

  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    warn.mockRestore();
  });

  it('shows the alert when the server ended the current shift', async () => {
    const { alerts, calls } = fakeAlerts();

    await updateShiftAlert(async () => status(), alerts, TUESDAY_MORNING);

    expect(calls).toEqual([shiftAlertFor(status(), TUESDAY_MORNING)]);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'the server withdrew the close', current: status({ status: 'working' }) },
    { name: 'the worker declared something newer', current: status({ source: 'worker' }) },
    { name: 'there is no status', current: null },
  ])('takes the alert down when $name', async ({ current }) => {
    const { alerts, calls } = fakeAlerts();

    await updateShiftAlert(async () => current, alerts, TUESDAY_MORNING);

    expect(calls).toEqual(['clear']);
  });

  // Not knowing the status is no reason to raise an alert, or to remove a true one.
  it('leaves the alert as it is when the status cannot be read', async () => {
    const { alerts, calls } = fakeAlerts();
    const read = async () => {
      throw new Error('database is locked');
    };

    await expect(updateShiftAlert(read, alerts, TUESDAY_MORNING)).resolves.toBeUndefined();

    expect(calls).toEqual([]);
    expect(warn).toHaveBeenCalled();
  });

  it.each([
    { broken: 'show' as const, current: status() },
    { broken: 'clear' as const, current: null },
  ])('logs a failing $broken instead of throwing', async ({ broken, current }) => {
    const { alerts, calls } = fakeAlerts(broken);

    await expect(
      updateShiftAlert(async () => current, alerts, TUESDAY_MORNING),
    ).resolves.toBeUndefined();

    expect(calls).toHaveLength(1);
    expect(warn).toHaveBeenCalled();
  });
});
