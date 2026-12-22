/**
 * The status state machine.
 *
 * Worth testing on its own because it is the *only* place transition legality
 * is enforced. ADR-014 has the server accept illegal transitions deliberately,
 * so that a bug here is visible in the log rather than swallowed at the
 * boundary — which means there is no second line of defence to catch a mistake
 * in this file.
 */

import {
  WORKER_STATUSES,
  actionsFor,
  canTransition,
  isWorkerStatus,
  privacyActionFor,
  tracksLocation,
  type WorkerStatus,
} from './transitions';

describe('isWorkerStatus', () => {
  it.each(WORKER_STATUSES)('accepts %s', (status) => {
    expect(isWorkerStatus(status)).toBe(true);
  });

  it.each([['on-break'], ['WORKING'], [''], ['offline']])('rejects %p', (value) => {
    expect(isWorkerStatus(value)).toBe(false);
  });

  it('rejects non-strings, which is how a stale SQLite row arrives', () => {
    expect(isWorkerStatus(null)).toBe(false);
    expect(isWorkerStatus(undefined)).toBe(false);
    expect(isWorkerStatus(3)).toBe(false);
  });
});

describe('actionsFor', () => {
  const cases: { from: WorkerStatus | null; expect: WorkerStatus[] }[] = [
    { from: null, expect: ['working'] },
    { from: 'working', expect: ['on_break', 'off_shift'] },
    { from: 'on_break', expect: ['working', 'off_shift'] },
    { from: 'off_shift', expect: ['working'] },
    { from: 'privacy', expect: ['working'] },
  ];

  it.each(cases)('from $from offers $expect', ({ from, expect: want }) => {
    expect(actionsFor(from).map((a) => a.to)).toEqual(want);
  });

  it('never offers privacy as a work action', () => {
    for (const from of [null, ...WORKER_STATUSES]) {
      expect(actionsFor(from).map((a) => a.to)).not.toContain('privacy');
    }
  });

  it('marks exactly one action as press-and-hold, and only ending work', () => {
    for (const from of [null, ...WORKER_STATUSES]) {
      const held = actionsFor(from).filter((a) => a.hold);
      expect(held.length).toBeLessThanOrEqual(1);
      for (const a of held) expect(a.to).toBe('off_shift');
    }
  });

  it('gives every action a verb label distinct from the status noun', () => {
    for (const from of [null, ...WORKER_STATUSES]) {
      for (const action of actionsFor(from)) {
        // A button reading "Working" cannot be told from a status readout.
        expect(action.label.toLowerCase()).not.toBe(action.to.replace('_', ' '));
        expect(action.label.length).toBeGreaterThan(0);
        expect(action.accessibilityLabel.length).toBeGreaterThan(0);
      }
    }
  });
});

describe('privacyActionFor', () => {
  it('is offered from off_shift and nowhere else', () => {
    expect(privacyActionFor('off_shift')?.to).toBe('privacy');
    expect(privacyActionFor(null)).toBeNull();
    expect(privacyActionFor('working')).toBeNull();
    expect(privacyActionFor('on_break')).toBeNull();
  });

  it('offers the way out while in privacy', () => {
    expect(privacyActionFor('privacy')?.to).toBe('off_shift');
  });
});

describe('canTransition', () => {
  /**
   * The rule the whole slice turns on. A worker may not go dark while on the
   * clock: marking off-shift first is what closes the working period at real
   * evidence rather than leaving an unaccountable gap.
   */
  it('allows privacy only from off_shift', () => {
    expect(canTransition('off_shift', 'privacy')).toBe(true);
    expect(canTransition(null, 'privacy')).toBe(false);
    expect(canTransition('working', 'privacy')).toBe(false);
    expect(canTransition('on_break', 'privacy')).toBe(false);
  });

  it('always allows starting work, from any state including privacy', () => {
    for (const from of [null, 'on_break', 'off_shift', 'privacy'] as const) {
      expect(canTransition(from, 'working')).toBe(true);
    }
  });

  it('refuses a transition to the state already held', () => {
    for (const s of WORKER_STATUSES) expect(canTransition(s, s)).toBe(false);
  });

  it('refuses going on break from anywhere but working', () => {
    expect(canTransition('working', 'on_break')).toBe(true);
    expect(canTransition(null, 'on_break')).toBe(false);
    expect(canTransition('off_shift', 'on_break')).toBe(false);
    expect(canTransition('privacy', 'on_break')).toBe(false);
  });

  it('refuses ending work when no work was started', () => {
    expect(canTransition(null, 'off_shift')).toBe(false);
  });

  it('agrees with what the screen offers, for every state and target', () => {
    // Guards the one failure mode a hand-written table would hide: a button
    // offered for a transition canTransition would then refuse.
    for (const from of [null, ...WORKER_STATUSES]) {
      const offered = new Set<WorkerStatus>([
        ...actionsFor(from).map((a) => a.to),
        ...(privacyActionFor(from) ? [privacyActionFor(from)!.to] : []),
      ]);
      for (const to of WORKER_STATUSES) {
        expect(canTransition(from, to)).toBe(offered.has(to) && from !== to);
      }
    }
  });
});

describe('tracksLocation', () => {
  /**
   * The project owner's hard guideline, recorded in ADR-014: GPS runs while
   * working, keeps running off shift for vehicle recovery, and stops only when
   * the worker chooses privacy mode.
   */
  it('runs while working and on break', () => {
    expect(tracksLocation('working')).toBe(true);
    expect(tracksLocation('on_break')).toBe(true);
  });

  it('keeps running off shift, for vehicle recovery', () => {
    expect(tracksLocation('off_shift')).toBe(true);
  });

  it('stops only in privacy mode', () => {
    expect(tracksLocation('privacy')).toBe(false);
  });

  it('is off before the first declaration, so a fresh install records nothing', () => {
    expect(tracksLocation(null)).toBe(false);
  });
});
